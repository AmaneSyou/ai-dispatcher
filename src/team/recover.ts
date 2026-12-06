// 调度器重启后接上工作组（架构第 20 节，第 2a 步做的部分）。原则：工作组的状态全在数据库和隔间里，
// 重启后照常扫一遍就接上。Runner.start() 里先于 recoverInterrupted 调用（那个现在跳过工作组的活）。
// 第 2a 步做：组员的活 running / gating、座位状态、收件窗口、视图重写、工作组分支不在了；
// 第 2b 步做：组长那一轮被打断（回 split、这次交给它的事放回待办、叫醒记“被打断”）、代跑的命令被打断；
// 第 3a 步做：派到一半（活已派出、隔间还没准备好 / 准备好了还没开跑）、合进工作组分支到一半（还是“做完了”）、隔间准备失败卡住的座位、
// 合并临时副本的残留；隔间更新到一半（切分支、合并中途）的由下次准备隔间时按准备标记清掉重来（src/team/pool.ts）；
// 第 3b 步做：合主干 / 退回做到一半（team_releases 的 preparing / zipped / advanced / rolling_back，src/team/main-merge.ts）、
// 额度用完停下后半成品还没提交的（补提交）；改派到一半、取消后清理到一半的由准备标记 / 下一次 tick 接着做
import fs from 'node:fs';
import path from 'node:path';
import { branchExists } from '../git.ts';
import { pidAlive } from '../lock.ts';
import { tail } from '../util.ts';
import { hivePaths, hiveUnsafe } from './dirs.ts';
import type { TeamHub } from './hub.ts';
import { failTeamFiles, itemCount, pendingPlan, prepareTeamFiles } from './create.ts';
import { interruptRuns } from './perms.ts';
import { RECOVER_RELEASES_KEY } from './jobs.ts';
import { recoverReleases } from './main-merge.ts';
import { cleanMergeLeftovers, pooledItem, recoverQuotaStops, resumeMerges, SHUTDOWN_BY } from './pool.ts';
import { hhmm, seatShort, taskLabel } from './plain.ts';
import { restartFields } from './prompts.ts';
import type { MemberRow, TeamRow } from './store.ts';
import type { Store, Task } from '../db.ts';
import { ACTIVE_TEAM_STATUSES, activeTeams, endWake, insertMessage, membersOf, openAsks, openWake, teamTasks, tx, updateMember, updateTeam } from './store.ts';

// 这件活这一次有没有开始过一轮（Runner 开一轮前先记一条 attempts，编号 = 已做轮数 + 1）。
// 复核也按同样的编号记，所以开着复核时可能误判成“开始过”，那只是退回原来的“被打断、接着做”处理
function roundStarted(store: Store, t: Task): boolean {
	return store.attemptsFor(t.id).some((a) => a.n > t.attempts);
}

// 合主干记录的重启恢复放进 Runner.active 用的编号（定义在 jobs.ts：卡住检查要认得它）
export { RECOVER_RELEASES_KEY };

// 重启打断超过这么多次就不再自动接着做，交给组长
export const MAX_INTERRUPTS = 2;
// 建组的文件那一步多久没动静，重启时才当成“做到一半被打断”接着做（太新的可能是命令行进程正在建）
export const FORMING_STALE_MS = 5 * 60_000;

// 最后一次心跳（各隔间里最新的那个）：用来写“上次在 13:20 停下”
function lastBeat(dirs: string[]): string | null {
	let best: string | null = null;
	for (const d of dirs) {
		try {
			const s = fs.readFileSync(hivePaths(d).heartbeat, 'utf8').trim();
			if (!Number.isNaN(Date.parse(s)) && (!best || s > best)) best = s;
		} catch {
			// 没有就算了
		}
	}
	return best;
}

// 上一轮没记到结束（调度器崩溃）：结束时间按“中转最后一次心跳”算（数据库里的，组员改不了），不按重启的时刻，
// 不然调度器停了几个小时，这几个小时里塞进发件箱的信都会被当成这个组员写的。没有心跳记录才按现在算
function crashEnd(hub: TeamHub, team: TeamRow, m: MemberRow, now: number): number {
	const start = Date.parse(m.run_started_at!);
	const beat = team.beat_at ? Date.parse(team.beat_at) : Number.NaN;
	if (Number.isNaN(beat)) return now;
	return Math.max(start, Math.min(now, beat + hub.heartbeatMs));
}

// 重启时发件箱里已经有的信：记下各自所属座位上一轮的时间段，中转第一次看到它们时按修改时间判断收不收（第 20 节：
// “收件窗口按那一轮 attempts 的开始时间算”）。之后新出现的信都按中转看到它的时间判断
function noteLeftovers(hub: TeamHub, m: MemberRow, end: number | null): void {
	if (!m.run_started_at || end == null || hiveUnsafe(m.dir)) return;
	const box = hivePaths(m.dir).outbox;
	let names: string[];
	try {
		names = fs.readdirSync(box);
	} catch {
		return;
	}
	for (const name of names) {
		if (!/^[\w.-]+\.json$/.test(name)) continue;
		const full = path.join(box, name);
		hub.seen.delete(full);
		hub.leftover.set(full, { start: Date.parse(m.run_started_at), end });
	}
}

// 同步部分在第一次 await 之前就做完（async 函数在第一个 await 前是同步执行的）：
// 调用方 Runner.start() 紧接着就会 tick 派活，这时候数据库必须已经改好
export async function recoverTeams(hub: TeamHub): Promise<string[]> {
	const { store, cfg, runner } = hub;
	const now = hub.now();
	const at = new Date(now).toISOString();
	const notes: string[] = [];
	const regate: number[] = [];
	const branches: { teamId: number; repo: string; branch: string }[] = [];
	const unfinished: TeamRow[] = [];
	for (const team of activeTeams(store)) {
		const members = membersOf(store, team.id);
		const lines: string[] = [];
		const beat = team.beat_at ?? lastBeat(members.map((m) => m.dir));
		tx(store, () => {
			for (const t of teamTasks(store, team.id)) {
				// 组长的活（第 20 节）：登记在组上的那件按组长的规矩接；没登记的（不该有）留给下面的兜底
				if (t.kind === 'team-lead') {
					if (t.id === team.leader_task_id) recoverLead(store, team, t, members.find((m) => m.id === t.member_id) ?? null, at, lines);
					continue;
				}
				const seat = members.find((m) => m.id === t.member_id);
				const who = seat ? seatShort(seat) : '组员';
				// 任务池里的活派出后、隔间还没准备好（基准提交还没定）就被打断：组员还没开工，放回队列重新准备就行（不算“接着做”）
				if (t.status === 'running' && pooledItem(t) && !t.base_sha) {
					store.updateTask(t.id, { status: 'queued', interrupt_count: t.interrupt_count + 1, reason: '调度器重启时正在准备隔间，重新准备' });
					store.addEvent(t.id, null, 'warn', 'restart', '调度器重启时这件活正在准备隔间（组员还没开工），重新准备');
					lines.push(`${who}的 ${taskLabel(t)}隔间准备到一半，会重新准备`);
					continue;
				}
				// 隔间已经准备好（基准提交定了），这件活这一次一轮都还没开始（例如正在跑准备命令）：直接放回队列开工，
				// 不当成“被打断的一轮”（不加打断次数、不换成“接着做”的提示词；解决冲突 / 接着做的说明原样留着）
				if (t.status === 'running' && pooledItem(t) && t.base_sha && !roundStarted(store, t)) {
					store.updateTask(t.id, { status: 'queued', reason: '调度器重启时隔间已经准备好、组员还没开工，直接开工' });
					store.addEvent(t.id, null, 'warn', 'restart', '调度器重启时这件活的隔间已经准备好、组员还没开工，放回队列直接开工');
					lines.push(`${who}的 ${taskLabel(t)}还没开工，会直接开工`);
					continue;
				}
				if (t.status === 'passed' && pooledItem(t)) lines.push(`${who}的 ${taskLabel(t)}合进工作组分支到一半，会接着合`);
				// 第 5b 步（冒烟 K1）：上次调度器正常退出时被打断、已经放回任务池的（半成品提交在它的分支上）：同一个座位接着做
				if (t.status === 'pooled' && t.feedback_by === SHUTDOWN_BY && t.member_id) lines.push(`${who}的 ${taskLabel(t)}上次调度器退出时做到一半（半成品存在它的分支上），${who}会接着做`);
				if (t.status === 'running') {
					const n = t.interrupt_count + 1;
					const pid = seat?.agent_pid ?? null;
					if (pid && pidAlive(pid)) {
						// 调度器被直接结束时，Windows 不会顺带结束它启动的 AI：上一轮的 AI 可能还在隔间里改。
						// 这时再开一个会变成两个 AI 同时改同一批文件，所以不自动接着做（进程号被别的程序重用时会误判，误判也只是多停一次）
						const why = `上一轮的 AI 进程（进程号 ${pid}）在调度器重启后好像还在运行，为了不让两个 AI 同时改同一个隔间，没有自动接着做。确认它结束后交给组长决定`;
						store.updateTask(t.id, { status: 'needs_human', interrupt_count: n, reason: why });
						store.addEvent(t.id, null, 'warn', 'restart', why);
						insertMessage(store, team.id, { src: 'dispatcher', dst: 'leader', kind: 'error', state: 'new', task_id: t.id, plain: `【报错】${taskLabel(t)}：${why}`, created_at: at });
						lines.push(`${who}的 ${taskLabel(t)}上一轮的 AI 可能还在跑，停下交给组长`);
					} else if (n <= MAX_INTERRUPTS) {
						// 保留会话和隔间里做到一半的改动，放回队列接着做；下一轮的提示词换成“接着做”（原来的复核 / 驳回意见一起带上）
						store.updateTask(t.id, { status: 'queued', interrupt_count: n, ...restartFields(t), reason: `调度器重启打断了这一轮（第 ${n} 次），接着做` });
						store.addEvent(t.id, null, 'warn', 'restart', `调度器重启打断了这一轮（第 ${n} 次），保留会话和工作区里的改动，接着做`);
						lines.push(`${who}的 ${taskLabel(t)}被打断，会接着做`);
					} else {
						store.updateTask(t.id, { status: 'needs_human', interrupt_count: n, reason: `调度器重启已经打断这件活 ${n} 次，不再自动接着做，交给组长决定` });
						store.addEvent(t.id, null, 'warn', 'restart', `调度器重启已经打断这件活 ${n} 次，停下交给组长`);
						insertMessage(store, team.id, { src: 'dispatcher', dst: 'leader', kind: 'error', state: 'new', task_id: t.id, plain: `【报错】${taskLabel(t)}被调度器重启打断了 ${n} 次，停下了，交给组长决定（取消、改说明或换人）`, created_at: at });
						lines.push(`${who}的 ${taskLabel(t)}被打断太多次，停下交给组长`);
					}
				} else if (t.status === 'gating') {
					// 只重跑验收，不让 AI 再跑一轮（省钱）：regate 只接受“需要你处理”的活
					store.updateTask(t.id, { status: 'needs_human', reason: '调度器重启时这件活正在验收，自动只重跑一次验收（不花 AI 的钱）' });
					regate.push(t.id);
					lines.push(`${who}的 ${taskLabel(t)}验收被打断，只重跑验收`);
				}
			}
			for (const m of members) {
				const fields: Record<string, unknown> = { agent_pid: null };
				// 上一轮没记到结束：按中转最后一次心跳算结束；崩溃前写进发件箱的信按这一轮的时间段收（会被正常处理一次）
				let end = m.run_ended_at ? Date.parse(m.run_ended_at) : null;
				if (hub.isRunning(m)) {
					end = crashEnd(hub, team, m, now);
					fields.run_ended_at = new Date(end).toISOString();
				}
				noteLeftovers(hub, m, end);
				const cur = m.current_task_id ? store.getTask(m.current_task_id) : null;
				const active = Boolean(cur && ['queued', 'running', 'gating', 'reviewing'].includes(cur.status));
				if (['working', 'asking', 'waiting_perm'].includes(m.state)) fields.state = active ? 'working' : 'idle';
				// 隔间准备失败卡住的座位：重启后再试一次
				if (m.state === 'blocked') fields.state = 'idle';
				updateMember(store, m.id, fields);
			}
			// 卡在“建组中”：组长那件活停在 split，又没有等你批的方案、也还没有活（第一轮被打断后回了 split，或者建组做到一半被关掉）。
			// 正常情况下这时没有任何路径会再叫醒它（叫醒只看进行中的组）。文件都建好了就放回队列重跑第一轮；没建完的接着建（下面，不在事务里）
			const lt = team.leader_task_id ? store.getTask(team.leader_task_id) : null;
			if (team.status === 'forming' && lt?.status === 'split' && !pendingPlan(store, team) && itemCount(store, team.id) === 0) {
				if (team.start_sha) {
					store.updateTask(lt.id, { status: 'queued', reason: '调度器重启时组长第一轮没跑完，重新拆活' });
					store.addEvent(lt.id, null, 'warn', 'restart', '工作组还在“建组中”，组长第一轮没跑完，重新叫醒它拆活');
					lines.push('组长第一轮没跑完，会重新拆活');
				} else if (now - Date.parse(team.updated_at) >= FORMING_STALE_MS) {
					unfinished.push(team);
					lines.push('建组做到一半被打断了，接着建文件夹和分支');
				}
			}
			const runs = interruptRuns(store, team.id, at);
			if (runs) lines.push(`${runs} 条替组员运行的命令被打断，结果不确定，没有自动再跑`);
			const waiting = openAsks(store, team.id).filter((x) => x.kind === 'ask').length;
			if (waiting) lines.push(`还有 ${waiting} 个问题在等组长`);
			insertMessage(store, team.id, {
				src: 'dispatcher',
				dst: 'all',
				kind: 'system',
				state: 'logged',
				plain: `【系统】调度器重启了（上次在 ${beat ? `${hhmm(beat)} ` : '不详的时间'}停下）。${lines.length ? `${lines.join('；')}。` : '没有被打断的活。'}`,
				created_at: at,
			});
		});
		const project = cfg.projects[team.project];
		if (team.team_branch && project) branches.push({ teamId: team.id, repo: project.repo, branch: team.team_branch });
		notes.push(`工作组 #${team.id}：${lines.join('；') || '没有被打断的活'}`);
	}
	// 兜底：上面没管到的工作组的活（没登记在组上的组长活；组已经不在进行时还在跑的活）。recoverInterrupted 跳过所有工作组的活，
	// 这里不管就会一直显示“运行中”。一律停下等处理（登记在进行中的组上的组长活已经在上面按第 20 节接上了）
	const marks = ACTIVE_TEAM_STATUSES.map(() => '?').join(', ');
	const orphans = store.db
		.prepare(
			`select id, kind from tasks where team_id is not null and status in ('running', 'gating')
			 and ((kind = 'team-lead' and id not in (select leader_task_id from teams where status in (${marks}) and leader_task_id is not null))
			      or team_id not in (select id from teams where status in (${marks})))`,
		)
		.all(...ACTIVE_TEAM_STATUSES, ...ACTIVE_TEAM_STATUSES) as { id: number; kind: string }[];
	for (const o of orphans) {
		const why =
			o.kind === 'team-lead'
				? '调度器重启时组长这一轮被打断了，这件组长活没有登记在进行中的工作组上，没有自动接着叫醒，需要处理'
				: '调度器重启时这件活被打断了，它所在的工作组已经不在进行，没有自动接着做，需要处理';
		store.updateTask(Number(o.id), { status: 'needs_human', reason: why });
		store.addEvent(Number(o.id), null, 'warn', 'restart', why);
		notes.push(`#${o.id}：${why}`);
	}
	// 合进工作组分支到一半的接着合（合并能重做）；只重跑验收的也在这里登记。
	// 这两样都必须在第一个 await 之前 launch（登记进 runner.active）：Runner.start() 紧接着就 tick 派活，
	// 派活看到座位上有活在跑才不会把新活派到同一个隔间（第 3a 步挑错：重跑验收和新活同时动一个隔间）
	const merges = resumeMerges(runner);
	if (merges) notes.push(`${merges} 件活合进工作组分支到一半，接着合`);
	// 合主干 / 退回做到一半的接着做（在这件做完之前，新的合主干请求不会开始：startReleaseJobs 看到没走完的记录就等）
	const relLines: string[] = [];
	runner.launchJob(RECOVER_RELEASES_KEY, async () => {
		relLines.push(...(await recoverReleases(cfg, store)));
		for (const l of relLines) runner.log(l);
	});
	const relDone = runner.active.get(RECOVER_RELEASES_KEY)?.done;
	const quota = recoverQuotaStops(runner);
	if (quota) notes.push(`${quota} 件额度用完停下的活检查半成品有没有存好`);
	for (const id of regate) {
		const t = store.getTask(id);
		if (!t) continue;
		runner.launch(t, 'none', async () => {
			const msg = await runner.regate(id);
			runner.log(msg);
		});
	}
	// 建组做到一半被打断：接着建（每一步都能重做），建好了组长那件活放回队列；还是不行就停下等你
	for (const team of unfinished) {
		try {
			await prepareTeamFiles(cfg, store, team.id, hub.now);
			notes.push(`工作组 #${team.id}：建组做到一半被打断，已经接着建完`);
		} catch (e) {
			failTeamFiles(store, team.id, team.leader_task_id, e, hub.now);
			notes.push(`工作组 #${team.id}：建组做到一半被打断，接着建也失败了，停下等你`);
		}
	}
	// 合并临时副本的残留清掉
	const repos = activeTeams(store)
		.map((t) => cfg.projects[t.project]?.repo)
		.filter((r): r is string => Boolean(r));
	const cleaned = await cleanMergeLeftovers(cfg, repos, now);
	if (cleaned) notes.push(`清掉了 ${cleaned} 个合并留下的临时副本`);
	await relDone;
	notes.push(...relLines);
	// 工作组分支不在了：不自动重建（可能是你有意删的），停下来说清楚
	for (const b of branches) {
		const ok = await branchExists(cfg.git, b.repo, b.branch).catch(() => false);
		if (ok) continue;
		const why = `工作组分支 ${b.branch} 不在了（可能被手动删了），没有自动重建，需要你看一下`;
		updateTeam(store, b.teamId, { status: 'needs_you', reason: why }, new Date(hub.now()).toISOString());
		insertMessage(store, b.teamId, { src: 'dispatcher', dst: 'user', kind: 'system', state: 'logged', plain: `【系统】${tail(why, 200)}`, created_at: new Date(hub.now()).toISOString() });
		notes.push(`工作组 #${b.teamId}：${why}`);
	}
	return notes;
}

// 组长那一轮被打断（第 20 节）：回 split，这次交给它的事放回待办（delivered → new、清掉 wake_id），叫醒记“被打断”，
// 下一次扫描按第 9 节重新叫醒。第一批活还没定（建组中）的直接放回队列重跑第一轮（没有待办也要接着拆活）。
// 上一轮的 AI 进程好像还活着：不自动接着叫（两个组长同时在一个目录里），停下等你
function recoverLead(store: Store, team: TeamRow, t: Task, seat: MemberRow | null, at: string, lines: string[]): void {
	if (!['running', 'gating'].includes(t.status)) return;
	const w = openWake(store, team.id);
	const release = (outcome: string) => {
		if (!w) return;
		store.db.prepare(`update team_messages set state = case when state = 'delivered' then 'new' else state end, wake_id = null where wake_id = ?`).run(w.id);
		endWake(store, w.id, outcome, at);
	};
	const pid = seat?.agent_pid ?? null;
	if (pid && pidAlive(pid)) {
		const why = `组长上一轮的 AI 进程（进程号 ${pid}）在调度器重启后好像还在运行，没有自动再叫醒组长。确认它结束后在面板上处理`;
		store.updateTask(t.id, { status: 'needs_human', reason: why });
		store.addEvent(t.id, null, 'warn', 'restart', why);
		updateTeam(store, team.id, { status: 'needs_you', reason: why }, at);
		release('interrupted');
		lines.push('组长上一轮的 AI 可能还在跑，停下等你');
		return;
	}
	release('interrupted');
	const first = team.status === 'forming';
	store.updateTask(t.id, { status: first ? 'queued' : 'split', reason: first ? '调度器重启打断了组长第一轮，重新拆活' : '调度器重启打断了组长这一轮，有事会再叫醒' });
	store.addEvent(t.id, null, 'warn', 'restart', first ? '调度器重启打断了组长第一轮，重新叫醒它拆活' : '调度器重启打断了组长这一轮，没处理完的事放回待办，之后重新叫醒');
	lines.push(first ? '组长第一轮被打断，会重新拆活' : '组长这一轮被打断，没处理完的事会重新交给它');
}
