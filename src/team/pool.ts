// 任务池派活和组员持续接活（架构第 11 节、第 12 节冲突部分，第 3a 步）。
// - assignWork：Runner 每次 tick 调用。把任务池（pooled）里的活派给空闲的座位：指定了座位的给那个座位，"any" 的谁有空谁做
//   （同一家代理才接得了；派到座位时活自己没写模型 / 强度就用座位的）。同一座位同时只做一件；那家代理“在跑的（含组长）+ 已派出没开跑的”
//   到了同时运行数就先不派。座位连续做满 max_streak 件就换新会话。座位手上没活、池里也没它能做的 → 告诉组长“它空了”（会叫醒组长）。
// - prepareCubicle：Runner 开工前调用（活刚派出、还没定基准提交时）。隔间丢了就在原路径重建；上一件留下的改动先提交到它自己的分支；
//   再把隔间切到这件活的分支（新活：从工作组分支最新提交拉出；解决冲突：把工作组分支合进来，留着冲突给组员解决；接着做：检出原来的分支）。
//   项目主干全程不碰。
// - itemPassed：验收（和复核）通过后合进工作组分支（src/team/merge-team.ts）；成功就放掉认领、座位空出来接下一件；
//   冲突或合并后检查没过：停下，告诉组长，组长用 assign 派人在隔间里解决。
// - reassignItem：组长的 assign 命令（派给指定座位 / 改派 / 派人解决冲突 / 让人接着做停下的活）。
// 由任务池管的活 = 工作组的、team_item = 1（派出时写上）。第 2b 步那种手动指到隔间的活是 0，行为不变（停在待验收）；
// auto_merge（合进项目主干）对工作组的活一律不起作用。
// 挑错后补的保护（第 3a 步修正结果.md）：重启后只重跑验收 / 接着合并的活占着座位；同一个仓库的隔间准备排队做；
// 隔间里的东西一律先存好再清（存进 drop 分支），只有调度器自己准备到一半的（有准备标记）才直接丢；组员解决到一半的冲突原样保留；
// 让出分支只动本组座位的隔间、不动在跑的；git 标不出冲突的文件（二进制、一边改一边删）和锁文件一样先用工作组分支的版本；
// 依赖文件变了重跑准备命令；合并时 git 自己出错（不是冲突）隔几分钟自动再合，不交给 AI
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Config, ProjectConfig } from '../config.ts';
import { closeHoldsForReassign } from './audit-team.ts';
import { agentLimits, teamOf, workPaths } from '../config.ts';
import type { Store, Task } from '../db.ts';
import { branchExists, commitAll, git, stageAll } from '../git.ts';
import { matchAny } from '../glob.ts';
import type { Runner } from '../runner.ts';
import { run, timestampSlug } from '../util.ts';
import { releaseForTask } from './claims.ts';
import { TeamInputError } from './create.ts';
import { addCubicleWorktree } from './dirs.ts';
import { activeMergeTemps, checkedOutAt, mergeIntoTeam, TEAM_MERGE_PREFIX } from './merge-team.ts';
import { LOCK_GLOBS, recordedLocks } from './perms.ts';
import { oneLine, seatLabel, seatShort, taskLabel } from './plain.ts';
import type { ItemBrief, OtherChange } from './prompts.ts';
import { baseBy, MERGE_BY, RESUME_BY, STOP_BY, teamItemPrompt } from './prompts.ts';
import type { MemberRow, TeamRow } from './store.ts';
import { activeTeams, closeIssues, closeIssuesOfCancelled, getMember, getMessage, getTeam, insertMessage, issuesOf, membersOf, openIssue, setMessageData, tx, updateMember } from './store.ts';
import { startEndedTeamJobs } from './jobs.ts';
import { seatQuota } from './views.ts';
import { isBudgetStop } from './budget.ts';

type Row = Record<string, unknown>;
const iso = (ms: number) => new Date(ms).toISOString();

// 由任务池管的活（派出时 team_item 写成 1）：通过后合进工作组分支，座位接着做下一件
export const pooledItem = (t: Pick<Task, 'team_id' | 'team_item' | 'kind'> | null | undefined): boolean => Boolean(t?.team_id && t.team_item === 1 && t.kind !== 'team-lead');

// 座位停在这些状态时不派新活（额度、交接、停用、隔间准备失败）
const NO_NEW_WORK = ['quota', 'handoff', 'stopped', 'blocked'];
// 调度器退出时打断、放回任务池还给原座位接着做的活（第 5b 步，冒烟 K1）
const shutdownResume = (t: Task, m: MemberRow): boolean => t.member_id === m.id && t.feedback_by === SHUTDOWN_BY;

// 这个座位手上还有没做完的活（排队、在跑、验收、复核，或者做完了正在合进工作组分支），
// 或者有取消了、隔间还没清理完的活（第 3b 步：先把那件的改动另存成 drop 分支，再给它派新活，不然新活准备隔间时会抢先动它的现场）
export function seatBusy(store: Store, memberId: number): boolean {
	const r = store.db
		.prepare(
			`select 1 from tasks where member_id = ? and kind != 'team-lead' and (status in ('queued', 'running', 'gating', 'reviewing') or (status = 'passed' and team_item = 1) or (status = 'cancelled' and team_id is not null and worktree is not null) or (status = 'needs_human' and exists (select 1 from audit_records a where a.task_id = tasks.id and a.state = 'waiting'))) limit 1`,
		)
		.get(memberId);
	return Boolean(r);
}

// 第 5d 步（D.3）：有活停着等放行（记录 waiting）的座位也算忙：隔间、会话号留着，放行后能同一个会话接着做

// 这个座位有活正在调度器里跑（包括重启后只重跑验收、接着合并的：它们的状态可能是“需要处理”“做完了”，上面查不出来）
export function seatActive(runner: Runner, memberId: number): boolean {
	for (const id of runner.active.keys()) {
		const t = runner.opts.store.getTask(id);
		if (t && t.member_id === memberId && t.kind !== 'team-lead') return true;
	}
	return false;
}

// 有活正在调度器里用这个文件夹（隔间）
function dirActive(runner: Runner, dir: string): boolean {
	for (const id of runner.active.keys()) {
		const t = runner.opts.store.getTask(id);
		if (t?.worktree && samePath(t.worktree, dir)) return true;
	}
	return false;
}

// 池里这个座位能做的活：指定给它的优先，其次是“谁有空谁做”（agent 是 any 或者和座位同一家）；同一档按先后（pool_order）、编号
// startedOnly：组在收尾（wrapping）时只派已经开过工的活（改派、合并冲突、额度中断后接着做的），从没开工的新活不派
function candidates(store: Store, teamId: number, m: MemberRow, startedOnly = false): Task[] {
	const rows = store.db
		.prepare(
			`select id from tasks where team_id = ? and status = 'pooled' and kind != 'team-lead' and archived = 0 and needs_reassign = 0
			 and (member_id = ? or (member_id is null and (agent = 'any' or agent = ?)))
			 ${startedOnly ? 'and exists (select 1 from attempts a where a.task_id = tasks.id)' : ''}
			 order by (member_id is null), pool_order, id`,
		)
		.all(teamId, m.id, m.agent) as Row[];
	return rows.map((r) => store.getTask(Number(r.id))!).filter(Boolean);
}

// 这家代理已经派出去、还没开跑的工作组的活（tick 里接着就会被领走，先占着位置）
function queuedTeamItems(store: Store, agent: string): number {
	return Number((store.db.prepare(`select count(*) as n from tasks where status = 'queued' and agent = ? and team_id is not null and kind != 'team-lead'`).get(agent) as Row).n);
}

export function assignWork(runner: Runner): void {
	const { cfg, store } = runner.opts;
	if (runner.opts.team === false) return;
	// 调度器正在退出：不再派活（第 5b 步挑错 正确性 2 / 安全 1；tick 已经挡了，这里再挡一道）
	if (runner.stopping) return;
	// 第 5b 步（冒烟 K2）：取消了的活名下还开着的问题（验收没过等）关掉
	closeIssuesOfCancelled(store, iso(Date.now()));
	// 合并时 git 出错、到点再合的；合并临时副本的残留（每半小时顺带清一次）
	retryMerges(runner);
	maybeCleanMerges(runner);
	// 第 3b 步：组长叫停的（stop_note）去停；取消了的活清理隔间；要“只重新合”的活接着合
	applyStops(runner);
	cleanCancelledAll(runner);
	pickupPassed(runner);
	// 已经结束的组：你的退回请求也要处理（中转扫描只看还没结束的组）
	startEndedTeamJobs(runner.team, Date.now());
	if (!teamOf(cfg).autoAssign) return;
	for (const team of activeTeams(store)) {
		// 收尾（wrapping）的组：不派新活，但改派过的、手上那件停下后要人接着做的照样派（不然收尾永远收不完）
		if (team.status !== 'running' && team.status !== 'wrapping') continue;
		// 第 5 步：预算到了 100% 不派新活（收尾时开过工的也不派了：再派就要再花钱）
		if (team.budget_hold > 0) continue;
		for (const m of membersOf(store, team.id)) {
			if (m.role !== 'member') continue;
			try {
				assignSeat(runner, team, m);
			} catch (e) {
				runner.log(`工作组 #${team.id} 给 ${seatShort(m)}派活时出错：${e instanceof Error ? e.message : String(e)}`);
			}
		}
	}
}

function assignSeat(runner: Runner, team: TeamRow, m0: MemberRow): void {
	const { cfg, store } = runner.opts;
	const now = iso(Date.now());
	let m = m0;
	// 做到一半额度用完停下的座位：那家代理的暂停（调度器记下的）到期了就回到空闲，可以接新活（第 22A.4 节第 5 条）。
	// 没有暂停记录的（例如组长 / 别处直接标的）不自动改
	if (m.state === 'quota' && pauseExpired(store, m.agent)) {
		tx(store, () => {
			updateMember(store, m.id, { state: 'idle' });
			insertMessage(store, team.id, { src: 'dispatcher', dst: 'all', kind: 'system', state: 'logged', plain: `【额度】${seatLabel(m)}这家的额度暂停到期了，可以接新活`, created_at: now });
		});
		m = getMember(store, m.id)!;
	}
	// 组长停用 / 组员交接的座位“手上这件允许做完”：调度器退出时打断的那件（还是指给它的）照样还给它接着做，别的不派（第 5b 步挑错 安全 2）
	const finishOnly = ['stopped', 'handoff'].includes(m.state);
	if ((NO_NEW_WORK.includes(m.state) && !finishOnly) || seatBusy(store, m.id) || seatActive(runner, m.id)) return;
	const wrapping = team.status === 'wrapping';
	let list = candidates(store, team.id, m, wrapping);
	if (finishOnly) list = list.filter((t) => shutdownResume(t, m));
	// 收尾时座位空了是正常的，不再问组长“给它派什么”
	if (!list.length) return wrapping || finishOnly ? undefined : notifyIdle(store, team, m, now);
	const pick = list.find((t) => store.dependenciesMet(t));
	if (!pick) return;
	// 调度器退出时打断、还给原座位接着做的（第 5b 步挑错 正确性 3）：不算新派的一件——连续件数不加、不因为“连续做了 N 件”换会话、
	// 已经用掉的验收轮数不清零，派活消息写“接着做”
	const resume = shutdownResume(pick, m);
	if (!runner.opts.adapters[m.agent] || !runner.usable(m.agent)) return;
	// 正在跑的组长也算在那家的运行数里（Runner.activeCount 数的是所有在跑的，包括组长那一轮）
	if (runner.activeCount(m.agent) + queuedTeamItems(store, m.agent) >= agentLimits(cfg, m.agent).concurrency) return;
	// 派活前算一次额度（第 22A.3 节第 3 条）：预计不够就先不派，告诉组长和你（不打断别的组员）
	const est = seatQuota(store, cfg, team, m, Date.now(), runner.team.quotaSource, pick.member_id === m.id ? 0 : 1);
	if (est.verdict === 'not_enough') return warnQuota(runner, team, m, est.line, now);
	quotaWarned(runner).delete(m.id);
	let seat = m;
	if (!resume && seat.streak >= team.max_streak) {
		if (teamOf(cfg).streakAction === 'stop') {
			tx(store, () => {
				updateMember(store, seat.id, { state: 'stopped' });
				insertMessage(store, team.id, { src: 'dispatcher', dst: 'leader', kind: 'error', state: 'new', plain: `【系统】${seatLabel(seat)}已经连续做了 ${seat.streak} 件，按设置先停下，要不要换人由组长 / 你决定`, created_at: now });
			});
			return;
		}
		updateMember(store, seat.id, { session_id: null, streak: 0 });
		insertMessage(store, team.id, { src: 'dispatcher', dst: 'all', kind: 'system', state: 'logged', plain: `【系统】${seatLabel(seat)}已经连续做了 ${seat.streak} 件，下一件换新会话（会把前面做了什么交给新会话）`, created_at: now });
		seat = getMember(store, seat.id)!;
	}
	tx(store, () => {
		const r = store.db.prepare(`update tasks set status = 'queued', updated_at = ? where id = ? and status = 'pooled'`).run(now, pick.id);
		if (Number(r.changes) !== 1) return;
		// 活自己没写模型 / 强度：用座位的（指定了座位的活加进池时已经继承过；“谁有空谁做”的在这里补）
		const inherit = pick.model == null && pick.effort == null;
		const n = resume ? Math.max(seat.streak, 1) : seat.streak + 1;
		store.updateTask(pick.id, {
			member_id: seat.id,
			agent: seat.agent,
			model: inherit ? seat.model : pick.model,
			effort: inherit ? seat.effort : pick.effort,
			worktree: seat.dir,
			branch: pick.branch ?? `team/${team.id}/t${pick.id}`,
			base_sha: null,
			session_id: seat.session_id,
			dsh_home: seat.dsh_home || null,
			escalate: [],
			max_attempts: resume ? pick.max_attempts : agentLimits(cfg, seat.agent).maxAttempts,
			stage_attempts: resume ? pick.stage_attempts : 0,
			team_item: 1,
			// “谁有空谁做”的活记下派之前的样子：隔间准备失败放回任务池时还原，别的座位还能接
			pool_orig: pick.member_id ? null : JSON.stringify({ agent: pick.agent, model: pick.model, effort: pick.effort }),
			reason: resume ? `${seatLabel(seat)}接着做（调度器退出时打断的）` : `派给 ${seatLabel(seat)}`,
		});
		updateMember(store, seat.id, { state: finishOnly ? seat.state : 'working', current_task_id: pick.id, idle_notified: 0, streak: n });
		// 之前告诉组长“它空了”、组长还没看到的那条作废（它已经有活了）
		store.db.prepare(`update team_messages set state = 'done', done_at = ? where team_id = ? and kind = 'idle' and state = 'new' and json_extract(data, '$.member_id') = ?`).run(now, team.id, seat.id);
		const label = taskLabel(pick);
		insertMessage(store, team.id, {
			src: 'dispatcher',
			dst: 'all',
			kind: 'assign',
			state: 'logged',
			task_id: pick.id,
			data: { member_id: seat.id },
			plain: resume ? `【派活】${seatLabel(seat)}接着做 ${label}（调度器退出时打断的那一轮）` : `【派活】${seatLabel(seat)}开始做 ${label}（${n > 1 ? `同一个会话连续第 ${n} 件` : '新会话的第 1 件'}）`,
			created_at: now,
		});
		store.addEvent(pick.id, null, 'info', 'assign', resume ? `还给 ${seatLabel(seat)}接着做（调度器退出时打断的）` : `派给 ${seatLabel(seat)}${pick.member_id ? '' : '（谁有空谁做）'}${inherit && (seat.model || seat.effort) ? `，用座位的 ${[seat.model, seat.effort].filter(Boolean).join(' / ')}` : ''}`);
	});
	runner.log(`工作组 #${team.id}：#${pick.id} 派给 ${seatLabel(seat)}`);
}

// 座位手上没活、池里也没它能做的：告诉组长一次（组长看到后，或座位接到新活之前不重复）
function notifyIdle(store: Store, team: TeamRow, m: MemberRow, at: string): void {
	if (m.idle_notified) return;
	tx(store, () => {
		updateMember(store, m.id, { idle_notified: 1 });
		insertMessage(store, team.id, {
			src: 'dispatcher',
			dst: 'leader',
			kind: 'idle',
			state: 'new',
			data: { member_id: m.id },
			plain: `【空闲】${seatLabel(m)}空了，任务池里没有它能做的活，给它派什么？（add 加活，或 assign 把别的活改派给它；不用派就不用管）`,
			created_at: at,
		});
	});
}

// ---------- 开工前准备隔间 ----------

export type CubiclePrep = { others: OtherChange[] };

// 隔间里的改动（.hive 不算）
async function dirtyFiles(gitBin: string, dir: string): Promise<string[]> {
	const out = await git(gitBin, dir, ['status', '--porcelain', '--untracked-files=all']);
	return out
		.split('\n')
		.filter((l) => l.length > 3)
		.map((l) => l.slice(3).replace(/^"|"$/g, '').replace(/\\/g, '/'))
		.filter((f) => !f.startsWith('.hive/') && f !== '.hive');
}

// 隔间里有没做完的合并类操作（merge / cherry-pick / revert）或者还有没解决的冲突（例如 git stash pop 冲突了）：
// 这时不能把工作区直接 git add -A 提交（会把带冲突标记的文件当成解决好了），要原样另存（第 3b 步挑错：原来只认 MERGE_HEAD）
const merging = async (gitBin: string, dir: string): Promise<boolean> => {
	for (const ref of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD']) if ((await run(gitBin, ['-C', dir, 'rev-parse', '-q', '--verify', ref], {})).code === 0) return true;
	const u = await run(gitBin, ['-C', dir, 'ls-files', '-u'], {});
	return u.code === 0 && u.stdout.trim() !== '';
};

async function currentBranch(gitBin: string, dir: string): Promise<string> {
	return (await run(gitBin, ['-C', dir, 'symbolic-ref', '--quiet', '--short', 'HEAD'], {})).stdout.trim();
}

const samePath = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

// 准备标记：调度器开始改隔间（切分支、合并）前写进隔间自己的 git 目录（不在工作区文件里），准备完、组员开工前删掉。
// 下次准备时还看到它 = 上次是调度器自己准备到一半（组员没动过），可以直接丢掉重来；看不到的现场一律不丢
const PREP_MARK = 'dispatcher-prep';
const gitDirOf = async (gitBin: string, dir: string) => (await git(gitBin, dir, ['rev-parse', '--absolute-git-dir'])).trim();
async function hasPrepMark(gitBin: string, dir: string): Promise<boolean> {
	return fs.existsSync(path.join(await gitDirOf(gitBin, dir), PREP_MARK));
}
async function writePrepMark(gitBin: string, dir: string, taskId: number): Promise<void> {
	fs.writeFileSync(path.join(await gitDirOf(gitBin, dir), PREP_MARK), `${taskId}\n${new Date().toISOString()}\n`);
}
// 删不掉就抛错（准备算失败）：标记留着组员却开工了，下次准备会把组员的改动当成调度器的丢掉
async function clearPrepMark(gitBin: string, dir: string): Promise<void> {
	fs.rmSync(path.join(await gitDirOf(gitBin, dir), PREP_MARK), { force: true });
}

// 隔间清回干净（不动 HEAD）。只用在“已经存好了”或“调度器自己准备到一半”的现场
async function discardScene(gitBin: string, dir: string): Promise<void> {
	if (await merging(gitBin, dir)) await git(gitBin, dir, ['merge', '--abort']).catch(() => '');
	await git(gitBin, dir, ['reset', '-q', '--hard']);
	await git(gitBin, dir, ['clean', '-fdq', '-e', '.hive']);
	// cherry-pick / revert 做到一半留下的记录也清掉（--quit 只忘掉这次操作，不动 HEAD；现场已经存好或本来就要丢）
	for (const op of ['cherry-pick', 'revert']) await run(gitBin, ['-C', dir, op, '--quit'], {});
}

// 存放现场的分支名：team/<组>/drop-m<座位>-<时间>-<随机>（同一秒存两次也不撞名）
const dropName = (team: TeamRow, seat: MemberRow) => `team/${team.id}/drop-m${seat.idx}-${timestampSlug()}-${crypto.randomBytes(2).toString('hex')}`;

// 把隔间现场（改动、新文件、没合完的合并和里面解决到一半的冲突）原样存进一个新分支，再把隔间清回干净。HEAD 不动。
// 存不了就抛错（准备失败），绝不先丢
async function archiveScene(gitBin: string, dir: string, branch: string, message: string): Promise<string> {
	await stageAll(gitBin, dir, ['.hive']);
	const tree = (await git(gitBin, dir, ['write-tree'])).trim();
	const parents = ['-p', 'HEAD'];
	const mh = await run(gitBin, ['-C', dir, 'rev-parse', '-q', '--verify', 'MERGE_HEAD'], {});
	if (mh.code === 0) parents.push('-p', mh.stdout.trim());
	const sha = (await git(gitBin, dir, ['-c', 'user.name=dispatcher', '-c', 'user.email=worker@dispatcher.local', 'commit-tree', tree, ...parents, '-m', message])).trim();
	await git(gitBin, dir, ['branch', branch, sha]);
	await discardScene(gitBin, dir);
	return sha;
}

// 开工前清点隔间。返回 true = 这件活自己的现场原样留着接着用（“接着做”，或“解决冲突”时合并还没提交）。
// - 调度器自己上次准备到一半留下的（有准备标记）：丢掉重来；
// - 另一件活的分支上普通的没提交改动：提交到那件活自己的分支上（[未完成]），不丢；
// - 别的情况（没合完的合并、不在任何活的分支上、新开工却已经在这件活的分支上有改动）：整个现场存进 drop 分支再清干净
async function saveLeftovers(runner: Runner, team: TeamRow, seat: MemberRow, t: Task, mode: string): Promise<boolean> {
	const { cfg, store } = runner.opts;
	const dir = seat.dir;
	if (await hasPrepMark(cfg.git, dir)) {
		await discardScene(cfg.git, dir);
		await clearPrepMark(cfg.git, dir);
		store.addEvent(t.id, null, 'info', 'team', `${seatShort(seat)}的隔间里是调度器上次准备到一半留下的状态（组员没动过），清掉重来`);
		return false;
	}
	const inMerge = await merging(cfg.git, dir);
	if (!inMerge && !(await dirtyFiles(cfg.git, dir)).length) return false;
	const cur = await currentBranch(cfg.git, dir);
	if (cur && cur === t.branch && (mode === 'resume' || (mode === 'merge' && inMerge))) return true;
	const own = new RegExp(`^team/${team.id}/t(\\d+)$`).exec(cur);
	if (own && !inMerge && cur !== t.branch) {
		const sha = await commitAll(cfg.git, dir, `[未完成] ${seatShort(seat)}隔间里留下的改动（换下一件之前由调度器保存）`, 'dispatcher', ['.hive']);
		const line = `${seatShort(seat)}的隔间里有上一件留下的改动，已经提交到分支 ${cur}${sha ? `（${sha.slice(0, 8)}）` : ''}，没有丢`;
		store.addEvent(t.id, null, 'warn', 'team', line);
		store.addEvent(Number(own[1]), null, 'warn', 'team', line);
		return false;
	}
	const target = dropName(team, seat);
	const sha = await archiveScene(cfg.git, dir, target, `[未完成] ${seatShort(seat)}隔间里留下的${inMerge ? '没合完的合并和' : ''}改动（原来在 ${cur || '分离 HEAD'}，换下一件之前由调度器保存）`);
	const line = `${seatShort(seat)}的隔间里有${inMerge ? '没合完的合并（可能有解决到一半的冲突）和' : ''}没提交的改动（原来在 ${cur || '分离 HEAD'}），已经原样存到分支 ${target}（${sha.slice(0, 8)}），隔间清干净了，没有丢`;
	store.addEvent(t.id, null, 'warn', 'team', line);
	if (own && Number(own[1]) !== t.id) store.addEvent(Number(own[1]), null, 'warn', 'team', line);
	return false;
}

// 这件活的分支检出在别的文件夹里：只有本组组员的隔间、而且那边没在跑，才让它让出来（没提交的改动先存好）；
// 你的项目文件夹或别的文件夹一律不动，准备失败并说清楚。返回要告诉接手的人的话
async function freeBranch(runner: Runner, team: TeamRow, t: Task, repo: string, branch: string, myDir: string, members: MemberRow[]): Promise<string[]> {
	const { cfg, store } = runner.opts;
	const wt = await checkedOutAt(cfg.git, repo, branch);
	if (!wt || samePath(wt, myDir)) return [];
	const holder = members.find((m) => m.role === 'member' && samePath(m.dir, wt));
	if (!holder) throw new Error(`分支 ${branch} 正检出在 ${wt}（不是本组哪个组员的隔间，可能是你自己的文件夹），调度器不动它。请在那个文件夹里切到别的分支后，再让组长 assign 一次`);
	if (runner.team.isRunning(holder) || dirActive(runner, holder.dir)) throw new Error(`分支 ${branch} 还检出在 ${seatLabel(holder)}的隔间里，它那边正在跑，等它结束再派`);
	const notes: string[] = [];
	if (await hasPrepMark(cfg.git, holder.dir)) {
		await discardScene(cfg.git, holder.dir);
		await clearPrepMark(cfg.git, holder.dir);
	} else if (await merging(cfg.git, holder.dir)) {
		// 上一个人解决冲突解决到一半：不把带冲突标记的半成品提交到这件活的分支上，原样存进 drop 分支给接手的人参考
		const target = dropName(team, holder);
		const sha = await archiveScene(cfg.git, holder.dir, target, `[未完成] ${seatShort(holder)}在 ${branch} 上没合完的合并（改派之前由调度器保存）`);
		notes.push(`上一个人（${seatLabel(holder)}）解决到一半的冲突原样存在分支 ${target}（${sha.slice(0, 8)}），可以用 git show ${target} 参考`);
	} else if ((await dirtyFiles(cfg.git, holder.dir)).length) {
		await commitAll(cfg.git, holder.dir, `[未完成] ${seatShort(holder)}隔间里留下的改动（改派之前由调度器保存）`, 'dispatcher', ['.hive']);
	}
	await git(cfg.git, holder.dir, ['checkout', '--detach']);
	store.addEvent(t.id, null, 'info', 'team', `${seatShort(holder)}的隔间原来检出着 ${branch}，已经让出来（它的隔间改成分离 HEAD，改动都存好了）`);
	return notes;
}

// 这件活代跑时记下的锁文件哈希，按现在隔间里的内容重记（合并时调度器自己改了锁文件，不能算组员手改）
function rerecordLocks(store: Store, taskId: number, dir: string): string[] {
	const locks = recordedLocks(store, taskId);
	const files = Object.keys(locks);
	if (!files.length) return [];
	const last = store.db.prepare(`select id from team_messages where task_id = ? and kind = 'request' and json_extract(data, '$.locks') is not null order by id desc limit 1`).get(taskId) as Row | undefined;
	if (!last) return [];
	const next: Record<string, string> = {};
	const changed: string[] = [];
	for (const f of files) {
		let h = '';
		try {
			h = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, ...f.split('/')))).digest('hex');
		} catch {
			h = '';
		}
		next[f] = h;
		if (h !== locks[f]) changed.push(f);
	}
	const msg = getMessage(store, Number(last.id));
	if (msg && changed.length) setMessageData(store, msg.id, { ...(msg.data ?? {}), locks: next });
	return changed;
}

async function isAncestor(gitBin: string, repo: string, a: string, b: string): Promise<boolean> {
	return (await run(gitBin, ['-C', repo, 'merge-base', '--is-ancestor', a, b], {})).code === 0;
}

// 还没解决的冲突文件（git 的暂存区里还是“没合并”）
async function unmergedFiles(gitBin: string, dir: string): Promise<string[]> {
	const out = (await run(gitBin, ['-C', dir, '-c', 'core.quotepath=false', 'diff', '--name-only', '--diff-filter=U'], {})).stdout;
	return [...new Set(out.split('\n').map((x) => x.trim()).filter(Boolean))];
}

// 冲突文件在暂存区里有哪几份：2 = 这件活这边，3 = 工作组分支那边（少了哪份 = 那边把它删了）
async function conflictStages(gitBin: string, dir: string, f: string): Promise<Set<string>> {
	const out = (await run(gitBin, ['-C', dir, 'ls-files', '-u', '--', f], {})).stdout;
	return new Set(out.split('\n').map((l) => /^\d+ [0-9a-f]+ (\d)\t/.exec(l.trim())?.[1] ?? '').filter(Boolean));
}

// git 没往文件里写冲突标记的冲突：二进制文件两边都改了、或者一边改一边删。这种工作区里留的是这件活那一版，
// 不处理的话验收看不出来，合进去就把别人已经合进工作组分支的那版盖掉了
async function markerless(gitBin: string, dir: string, f: string): Promise<boolean> {
	const st = await conflictStages(gitBin, dir, f);
	if (!st.has('2') || !st.has('3')) return true;
	try {
		const s = fs.readFileSync(path.join(dir, ...f.split('/')), 'latin1');
		return !(/^<{7}( |$)/m.test(s) && /^>{7}( |$)/m.test(s));
	} catch {
		return true;
	}
}

// 冲突文件用工作组分支上的版本（别人已经合进去的；那边删了就删掉）
async function takeTheirs(gitBin: string, dir: string, f: string): Promise<void> {
	if ((await conflictStages(gitBin, dir, f)).has('3')) {
		await git(gitBin, dir, ['checkout', '--theirs', '--', f]);
		await git(gitBin, dir, ['add', '--', f]);
	} else {
		await git(gitBin, dir, ['rm', '-q', '-f', '--', f]);
	}
}

// 依赖文件（清单和锁文件）：变了就要重跑项目的准备命令（架构 11.2 第 5 条）
const DEP_GLOBS = [...LOCK_GLOBS, '**/package.json', '**/requirements*.txt', '**/pyproject.toml', '**/Cargo.toml', '**/go.mod', '**/go.sum', '**/Gemfile', '**/composer.json', '**/pnpm-workspace.yaml', '**/.npmrc'];

// 依赖文件的指纹：按暂存区里的版本（提交了的内容）算，准备命令自己改工作区里的文件不影响。算不出来返回空
export async function depsFingerprint(gitBin: string, dir: string): Promise<string> {
	try {
		const out = await git(gitBin, dir, ['-c', 'core.quotepath=false', 'ls-files', '-s']);
		const lines = out
			.split('\n')
			.map((l) => l.trim())
			.filter((l) => l && matchAny(l.slice(l.indexOf('\t') + 1), DEP_GLOBS))
			.sort();
		return crypto.createHash('sha256').update(lines.join('\n')).digest('hex').slice(0, 16);
	} catch {
		return '';
	}
}

// 隔间更新后依赖文件和上次跑准备命令时不一样（别人装了新依赖合进来了）：删掉“准备好了”的标记，开工前 Runner.prepare 会重跑
async function recheckSetup(runner: Runner, project: ProjectConfig, t: Task, dir: string): Promise<void> {
	const { cfg, store } = runner.opts;
	if (!project.setup?.length) return;
	const marker = path.join(await gitDirOf(cfg.git, dir), 'dispatcher-setup-ok');
	let text: string;
	try {
		text = fs.readFileSync(marker, 'utf8');
	} catch {
		return;
	}
	const had = /^deps=(.*)$/m.exec(text)?.[1]?.trim() ?? '';
	const now = await depsFingerprint(cfg.git, dir);
	if (had && had === now) return;
	fs.rmSync(marker, { force: true });
	store.addEvent(t.id, null, 'info', 'setup', '依赖文件（package.json、锁文件等）和上次跑准备命令时不一样了，开工前重跑一次准备命令');
}

// git 出错时给人看的处理办法（锁文件残留、文件被占用、磁盘满）；认不出来返回空
export function gitHint(msg: string): string {
	if (/index\.lock|\.lock'?:? File exists|Unable to create .*\.lock|cannot lock ref|Another git process/i.test(msg))
		return '处理办法：有 git 的锁文件留着（上次 git 被中途结束时会留下）。确认没有 git、调度器以外的程序在用这个仓库后，删掉报错里提到的 .lock 文件';
	if (/Permission denied|unable to unlink|Access is denied|being used by another process|Device or resource busy|拒绝访问|另一个程序正在使用/i.test(msg))
		return '处理办法：有程序占着隔间里的文件（开发服务器、编辑器、杀毒软件、上一轮没退出的 AI），关掉它再试';
	if (/No space left|disk full|磁盘空间不足/i.test(msg)) return '处理办法：磁盘满了，腾出空间再试';
	return '';
}

// 座位上一件开工（from）以后、这件开工（to）以前，别的座位合进工作组分支的活各改了哪些文件
async function othersSince(cfg: Config, store: Store, repo: string, team: TeamRow, seat: MemberRow, members: MemberRow[], from: string | null, to: string): Promise<OtherChange[]> {
	if (!from || from === to) return [];
	const rows = store.db
		.prepare(`select id from tasks where team_id = ? and status = 'merged' and merge_sha is not null and (member_id is null or member_id != ?) and kind != 'team-lead' order by id desc limit 20`)
		.all(team.id, seat.id) as Row[];
	const out: OtherChange[] = [];
	for (const r of rows.reverse()) {
		const d = store.getTask(Number(r.id));
		if (!d?.merge_sha) continue;
		if (!(await isAncestor(cfg.git, repo, d.merge_sha, to)) || (await isAncestor(cfg.git, repo, d.merge_sha, from))) continue;
		const files = (await git(cfg.git, repo, ['diff', '--name-only', `${d.merge_sha}^1`, d.merge_sha]).catch(() => '')).split('\n').map((x) => x.trim()).filter(Boolean);
		const m = members.find((x) => x.id === d.member_id);
		out.push({ who: m ? seatLabel(m) : '组员', id: d.id, title: d.title, files: files.slice(0, 20) });
	}
	return out.slice(-8);
}

// 同一个仓库的隔间准备排队一个个来：改派时一个座位的准备会去动另一个座位的隔间（让出分支），两个同时做会互相踩
const prepQueues = new Map<string, Promise<unknown>>();
function inRepoQueue<T>(repo: string, fn: () => Promise<T>): Promise<T> {
	const key = path.resolve(repo || '.').toLowerCase();
	const next = (prepQueues.get(key) ?? Promise.resolve()).then(fn, fn);
	const tail = next.catch(() => {});
	prepQueues.set(key, tail);
	void tail.then(() => {
		if (prepQueues.get(key) === tail) prepQueues.delete(key);
	});
	return next;
}

type Orig = { agent: string; model: string | null; effort: string | null };
function parseOrig(s: string | null): Orig | null {
	if (!s) return null;
	try {
		const o = JSON.parse(s) as Partial<Orig>;
		return typeof o.agent === 'string' ? { agent: o.agent, model: o.model ?? null, effort: o.effort ?? null } : null;
	} catch {
		return null;
	}
}

// 同一个座位 30 分钟里连着准备失败几次就先停用（偶尔一次 git 出错下一轮自动再试）
const PREP_FAILS_TO_BLOCK = 3;
const PREP_FAIL_WINDOW_MS = 30 * 60_000;

// 活刚派出、还没开工（base_sha 为空）时调用。成功返回给提示词用的信息；失败时活放回任务池（“谁有空谁做”的还原成谁都能接）、告诉组长，返回 null
export function prepareCubicle(runner: Runner, t0: Task): Promise<CubiclePrep | null> {
	const team = t0.team_id ? getTeam(runner.opts.store, t0.team_id) : null;
	const repo = team ? (runner.opts.cfg.projects[team.project]?.repo ?? '') : '';
	return inRepoQueue(repo, () => doPrepare(runner, t0.id));
}

async function doPrepare(runner: Runner, taskId: number): Promise<CubiclePrep | null> {
	const { cfg, store } = runner.opts;
	const t0 = store.getTask(taskId);
	// 排队等的时候被取消 / 改了：以那边为准
	if (!t0 || t0.status !== 'running') return null;
	const team = t0.team_id ? getTeam(store, t0.team_id) : null;
	const seat = t0.member_id ? getMember(store, t0.member_id) : null;
	const project = team ? cfg.projects[team.project] : null;
	const at = () => iso(Date.now());
	const giveUp = (why: string): null => {
		const hint = gitHint(why);
		const orig = parseOrig(t0.pool_orig);
		tx(store, () => {
			const r = store.db.prepare(`update tasks set status = 'pooled', base_sha = null, reason = ?, updated_at = ? where id = ? and status = 'running'`).run(`隔间准备失败，放回任务池：${oneLine(why, 200)}`, at(), t0.id);
			if (Number(r.changes) !== 1) return;
			// “谁有空谁做”的活：还原成派之前的样子（谁都能接），不钉在这个座位上
			if (orig) store.updateTask(t0.id, { member_id: null, agent: orig.agent, model: orig.model, effort: orig.effort, worktree: null, session_id: null, pool_orig: null });
			store.addEvent(t0.id, null, 'warn', 'team', `隔间准备失败，这件活放回任务池${orig ? '（还原成谁有空谁做）' : ''}：${why}`);
			if (!seat || !team) return;
			const since = iso(Date.now() - PREP_FAIL_WINDOW_MS);
			const before = Number(
				(store.db.prepare(`select count(*) as n from team_messages where team_id = ? and json_extract(data, '$.prep_fail') = ? and created_at >= ?`).get(team.id, seat.id, since) as Row).n,
			);
			const block = before + 1 >= PREP_FAILS_TO_BLOCK;
			updateMember(store, seat.id, { state: block ? 'blocked' : seat.state === 'working' ? 'idle' : seat.state, current_task_id: null });
			const plain = `【报错】给 ${seatLabel(seat)}准备隔间失败（${oneLine(why, 100)}）。${hint ? `${hint}。` : ''}${taskLabel(t0)}放回任务池${orig ? '，谁有空谁接' : ''}。${
				block ? `这个座位 30 分钟里连着失败了 ${before + 1} 次，先不派活（处理好后调度器重启或组长 assign 给它时会再试）` : '下一轮自动再试'
			}。也可以用 assign ${t0.id} <座位号> 交给别人`;
			insertMessage(store, team.id, { src: 'dispatcher', dst: 'leader', kind: block ? 'error' : 'system', state: block ? 'new' : 'logged', task_id: t0.id, data: { member_id: seat.id, prep_fail: seat.id }, plain, body: why, created_at: at() });
			if (block) insertMessage(store, team.id, { src: 'dispatcher', dst: 'user', kind: 'system', state: 'logged', task_id: t0.id, plain, body: why, created_at: at() });
		});
		runner.log(`#${t0.id} 准备隔间失败：${why}`);
		return null;
	};
	if (!team || !seat || !project) return giveUp('工作组、座位或项目不在了');
	const repo = project.repo;
	const mode = baseBy(t0.feedback_by) === MERGE_BY ? 'merge' : baseBy(t0.feedback_by) === RESUME_BY ? 'resume' : 'new';
	const members = membersOf(store, team.id);
	try {
		let t = t0;
		const branch = t.branch ?? `team/${team.id}/t${t.id}`;
		const dir = seat.dir;
		// 1 隔间丢了：在原路径重建（会话按目录绑定，必须原路径；旧会话接不上，换新的）
		if (!fs.existsSync(path.join(dir, '.git'))) {
			await addCubicleWorktree(cfg.git, repo, dir, `team/${team.id}/m${seat.idx}`, team.team_branch);
			store.updateTask(t.id, { session_id: null });
			updateMember(store, seat.id, { session_id: null, streak: 1 });
			store.addEvent(t.id, null, 'warn', 'team', `${seatShort(seat)}的隔间不在了，已经在原路径重建（换新会话）`);
			t = store.getTask(t.id)!;
		}
		// 2 上一件留下的东西先存好（这件活自己的现场留着接着用）
		const kept = await saveLeftovers(runner, team, seat, { ...t, branch }, mode);
		// 3 这件活的分支在别的隔间里：让出来
		const notes: string[] = kept ? [] : await freeBranch(runner, team, t, repo, branch, dir, members);
		const tip = (await git(cfg.git, repo, ['rev-parse', '--verify', `${team.team_branch}^{commit}`])).trim();
		let base = tip;
		const has = await branchExists(cfg.git, repo, branch);
		// 4 切到这件活的分支。动隔间之前写准备标记：这中间被打断，下次准备时知道是调度器自己留下的
		if (!kept) await writePrepMark(cfg.git, dir, t.id);
		if (mode === 'new' || (mode === 'resume' && !has)) {
			await git(cfg.git, dir, ['checkout', '-B', branch, tip]);
		} else if (mode === 'resume') {
			if (kept && (await merging(cfg.git, dir))) {
				// 解决冲突做到一半停下的（合并还没提交）：不切分支，基准是当时合进来的工作组分支提交，别人的改动不算这件活的
				base = (await git(cfg.git, dir, ['rev-parse', 'MERGE_HEAD'])).trim();
				notes.push('隔间里还有上次没合完的合并（工作组分支的代码已经合进来了，还没提交）：先确认冲突都解决了（文件里没有 <<<<<<< ======= >>>>>>>），再接着做');
			} else {
				if (!kept) await git(cfg.git, dir, ['checkout', branch]);
				base = (await git(cfg.git, dir, ['merge-base', branch, tip])).trim();
			}
		} else {
			if (!has) throw new Error(`这件活的分支 ${branch} 不在了，没法在上面解决冲突`);
			const lockTaken: string[] = [];
			if (kept) {
				// 组员解决到一半的现场（合并还没提交）：原样留着接着解决，不重新合（重新合会把解决好的又变回冲突）
				base = (await git(cfg.git, dir, ['rev-parse', 'MERGE_HEAD'])).trim();
				const left = await unmergedFiles(cfg.git, dir);
				for (const f of left.filter((x) => matchAny(x, LOCK_GLOBS))) {
					await takeTheirs(cfg.git, dir, f);
					lockTaken.push(f);
				}
				notes.push(`上次把工作组分支合进来、解决到一半的现场还在隔间里（没提交），接着解决就行${left.length ? `；git 里还标着没解决的文件：${left.join('、')}` : ''}`);
				if (base !== tip) notes.push('这之后工作组分支又合进了别的活，这次先不再合；你交了以后合进工作组分支时如果又冲突，会再交回来');
			} else {
				await git(cfg.git, dir, ['checkout', branch]);
				const m = await run(cfg.git, ['-C', dir, '-c', 'core.quotepath=false', 'merge', '--no-commit', '--no-ff', tip], { timeoutMs: 120_000 });
				const conflicts = await unmergedFiles(cfg.git, dir);
				if (m.code !== 0 && !conflicts.length) throw new Error(`把工作组分支合进隔间失败：${(m.stderr || m.stdout).trim().slice(0, 300)}`);
				// 锁文件（不能手改）和 git 标不出冲突的文件（二进制、一边改一边删）：先用工作组分支上的版本，不让这件活的版本悄悄盖掉别人的
				const taken: string[] = [];
				for (const f of conflicts) {
					if (matchAny(f, LOCK_GLOBS)) {
						await takeTheirs(cfg.git, dir, f);
						lockTaken.push(f);
					} else if (await markerless(cfg.git, dir, f)) {
						await takeTheirs(cfg.git, dir, f);
						taken.push(f);
					}
				}
				const left = conflicts.filter((f) => !lockTaken.includes(f) && !taken.includes(f));
				if (left.length) notes.push(`调度器把工作组分支合进来时冲突的文件：${left.join('、')}`);
				else if (!conflicts.length) notes.push('这次把工作组分支合进来时没有文本冲突（之前没过的可能是合并后的检查），请重新跑检查、修好');
				if (taken.length)
					notes.push(`这些文件 git 标不出冲突（二进制文件，或者一边改了一边删了）：${taken.join('、')}。调度器先用了工作组分支上的版本（别人已经合进去的）。如果这件活一定要改它们，在汇报里写清楚，交给组长决定`);
			}
			const moved = rerecordLocks(store, t.id, dir);
			if (lockTaken.length || moved.length) notes.push(`锁文件（${[...new Set([...lockTaken, ...moved])].join('、')}）用的是工作组分支上的版本：这件活要装的依赖如果因此没了，用 request --kind install 重新申请代跑，不要手改锁文件`);
		}
		// 新活的说明不看 feedback（有 feedback 就会换成返工的提示词），只在解决冲突 / 接着做时写进去
		if (notes.length && mode !== 'new') store.updateTask(t.id, { feedback: `${(t.feedback ?? '').trim()}\n\n${notes.join('\n')}`.trim() });
		else if (notes.length) store.addEvent(t.id, null, 'info', 'team', notes.join('\n'));
		// 5 依赖文件变了：开工前重跑准备命令
		await recheckSetup(runner, project, t, dir);
		// 6 别人最近改了什么（从这个座位上一件开工时的工作组分支，到现在）
		const others = mode === 'new' ? await othersSince(cfg, store, repo, team, seat, members, seat.last_base_sha, tip) : [];
		// 准备完了：先删标记再写基准提交（反过来的话，中间被打断时组员会带着标记开工，下次准备会把它的改动当成调度器的丢掉）
		await clearPrepMark(cfg.git, dir);
		tx(store, () => {
			store.updateTask(t.id, { base_sha: base, branch, worktree: dir, last_worktree: null });
			updateMember(store, seat.id, { last_base_sha: tip });
			// 还指着这个隔间的、停下了的旧活：隔间已经给别的活用了，它们的改动在各自的分支上
			store.db
				.prepare(`update tasks set last_worktree = worktree, worktree = null, updated_at = ? where member_id = ? and id != ? and worktree = ? and status in ('needs_human', 'failed')`)
				.run(at(), seat.id, t.id, dir);
		});
		store.addEvent(
			t.id,
			null,
			'info',
			'worktree',
			mode === 'merge'
				? kept
					? `${seatShort(seat)}的隔间里留着这件活解决到一半的合并，接着解决`
					: `在 ${seatShort(seat)}的隔间里检出 ${branch}，合进了工作组分支最新的代码，等组员解决冲突`
				: `${seatShort(seat)}的隔间切到 ${branch}（从工作组分支 ${tip.slice(0, 8)} 开始）`,
		);
		return { others };
	} catch (e) {
		return giveUp(e instanceof Error ? e.message : String(e));
	}
}

// ---------- 提示词 ----------

function lastReport(store: Store, taskId: number): string | null {
	return (
		store
			.attemptsFor(taskId)
			.reverse()
			.find((x) => x.final_text?.trim())?.final_text ?? null
	);
}

// 这件活要不要用“任务池接活”的提示词：由任务池管的、没有返工意见、不是自动重试、不是从别家转来的
export const wantsItemPrompt = (t: Task): boolean => pooledItem(t) && !t.feedback && !(t.session_id && t.last_report) && !t.handoff_from;

export function itemPrompt(runner: Runner, t: Task, project: ProjectConfig, protectedGlobs: string[], prep: CubiclePrep | null): string {
	const { store } = runner.opts;
	const team = getTeam(store, t.team_id!)!;
	const members = membersOf(store, team.id);
	const seat = members.find((m) => m.id === t.member_id) ?? null;
	const mine = (store.db.prepare(`select id from tasks where member_id = ? and status = 'merged' and id != ? and kind != 'team-lead' order by updated_at desc, id desc limit 5`).all(t.member_id ?? 0, t.id) as Row[]).map((r) =>
		store.getTask(Number(r.id))!,
	);
	const brief = (x: Task): ItemBrief => ({ id: x.id, title: x.title, report: lastReport(store, x.id) });
	const mode: 'first' | 'next' | 'takeover' = t.session_id ? 'next' : (seat?.done_count ?? 0) > 0 || mine.length ? 'takeover' : 'first';
	const mates = members
		.filter((m) => m.role === 'member' && m.id !== seat?.id)
		.map((m) => {
			const cur = m.current_task_id ? store.getTask(m.current_task_id) : null;
			return `${seatLabel(m)}：${cur && !['merged', 'cancelled'].includes(cur.status) ? `在做 ${taskLabel(cur)}` : '手上没活'}`;
		});
	const queue = (store.db.prepare(`select id from tasks where member_id = ? and status = 'pooled' and id != ? order by pool_order, id limit 5`).all(t.member_id ?? 0, t.id) as Row[]).map((r) => taskLabel(store.getTask(Number(r.id))!));
	// 上一件 = 这个座位上一次被派的活（会话里刚做过的那件），按它现在的样子写：合进去了，还是停下交给组长了
	const lastAssigned = store.db
		.prepare(`select task_id from team_messages where team_id = ? and kind = 'assign' and task_id is not null and task_id != ? and json_extract(data, '$.member_id') = ? order by id desc limit 1`)
		.get(team.id, t.id, t.member_id ?? 0) as Row | undefined;
	const prevTask = lastAssigned ? store.getTask(Number(lastAssigned.task_id)) : null;
	const prev: ItemBrief | null = prevTask
		? { ...brief(prevTask), stopped: prevTask.status === 'merged' ? null : prevTask.reason?.trim() || `现在的状态：${prevTask.status}` }
		: mine[0]
			? brief(mine[0])
			: null;
	return teamItemPrompt(t, project, protectedGlobs, {
		mode,
		rules: runner.memberRulesFor(t),
		goal: team.goal,
		seat: seat ? seatLabel(seat) : '组员',
		prev: mode === 'next' ? prev : null,
		history: mode === 'takeover' ? mine.slice().reverse().map(brief) : [],
		others: prep?.others ?? [],
		mates,
		queue,
	});
}

// ---------- 通过后合进工作组分支 ----------

// 和这件活冲突的是谁：它开工以后合进工作组分支、改过冲突文件的那几件
async function whoClashed(cfg: Config, store: Store, repo: string, t: Task, files: string[], members: MemberRow[]): Promise<string[]> {
	if (!t.base_sha || !files.length) return [];
	const rows = store.db.prepare(`select id from tasks where team_id = ? and status = 'merged' and merge_sha is not null and id != ? order by id desc limit 20`).all(t.team_id, t.id) as Row[];
	const out: string[] = [];
	for (const r of rows) {
		const d = store.getTask(Number(r.id));
		if (!d?.merge_sha || (await isAncestor(cfg.git, repo, d.merge_sha, t.base_sha))) continue;
		const touched = (await git(cfg.git, repo, ['diff', '--name-only', `${d.merge_sha}^1`, d.merge_sha]).catch(() => '')).split('\n').map((x) => x.trim());
		if (!touched.some((f) => files.includes(f))) continue;
		const m = members.find((x) => x.id === d.member_id);
		out.push(`${taskLabel(d)}（${m ? seatShort(m) : '组员'}）`);
	}
	return out;
}

// 座位手上的这件结束了（合进去了、或停下交给组长）：空出来接下一件
export function freeSeat(store: Store, memberId: number | null, taskId: number, extra: Record<string, unknown> = {}): void {
	if (!memberId) return;
	const m = getMember(store, memberId);
	if (!m) return;
	updateMember(store, m.id, { ...extra, current_task_id: m.current_task_id === taskId ? null : m.current_task_id, state: m.state === 'working' ? 'idle' : m.state });
}

// 合并时 git 自己出错（不是冲突）的活：第几次了、什么时候再合。只记在内存里：调度器重启时这件活还是“做完了”，会被 resumeMerges 接着合
const mergeRetries = new WeakMap<Runner, Map<number, { n: number; at: number }>>();
function retryBook(runner: Runner): Map<number, { n: number; at: number }> {
	let m = mergeRetries.get(runner);
	if (!m) mergeRetries.set(runner, (m = new Map()));
	return m;
}

// tick 里调用：到点的再合一次（不交给 AI、不花钱）
export function retryMerges(runner: Runner, now = Date.now()): number {
	const book = retryBook(runner);
	let n = 0;
	for (const [id, r] of book) {
		if (r.at > now || runner.active.has(id)) continue;
		const t = runner.opts.store.getTask(id);
		if (!t || t.status !== 'passed' || !pooledItem(t)) {
			book.delete(id);
			continue;
		}
		r.at = Number.POSITIVE_INFINITY;
		runner.launch(t, 'none', () => itemPassed(runner, t));
		n++;
	}
	return n;
}

// 合并临时副本的残留：运行中每半小时顺带清一次（原来只在重启时清）
const lastClean = new WeakMap<Runner, number>();
function maybeCleanMerges(runner: Runner): void {
	const now = Date.now();
	if (now - (lastClean.get(runner) ?? 0) < 30 * 60_000) return;
	lastClean.set(runner, now);
	const { cfg, store } = runner.opts;
	const repos = activeTeams(store)
		.map((t) => cfg.projects[t.project]?.repo)
		.filter((r): r is string => Boolean(r));
	cleanMergeLeftovers(cfg, repos, now).then(
		(n) => {
			if (n) runner.log(`清掉了 ${n} 个合并留下的临时副本`);
		},
		() => {},
	);
}

// Runner.finishPassed 遇到由任务池管的活时调用（状态已经是 passed）
export async function itemPassed(runner: Runner, t0: Task): Promise<void> {
	const { cfg, store } = runner.opts;
	const res = await mergeIntoTeam(cfg, store, t0.id);
	const t = store.getTask(t0.id);
	const book = retryBook(runner);
	// 合并期间被取消 / 改派了：以那边为准
	if (!t || t.status !== 'passed' || !t.team_id) {
		book.delete(t0.id);
		return;
	}
	const team = getTeam(store, t.team_id)!;
	// 组已经结束（取消）了、这次又没合成（第 4 步挑错）：不再开问题、不再到点重合，标成取消（分支保留，不丢）
	if (!res.ok && ENDED_TEAM_STATUSES.includes(team.status)) {
		book.delete(t.id);
		dropPassedOfEndedTeam(store, t, `工作组已经结束，这次合进工作组分支没成功：${oneLine(res.message, 200)}`);
		return;
	}
	const members = membersOf(store, team.id);
	const seat = members.find((m) => m.id === t.member_id) ?? null;
	const who = seat ? seatLabel(seat) : '组员';
	const at = iso(Date.now());
	if (res.ok) {
		book.delete(t.id);
		tx(store, () => {
			store.updateTask(t.id, { status: 'merged', merge_sha: res.sha, reason: null, feedback: null, feedback_by: null });
			releaseForTask(store, team.id, t.id, '这件活合进工作组分支了', at);
			if (seat) freeSeat(store, seat.id, t.id, { done_count: seat.done_count + 1 });
			closeIssues(store, team.id, { kinds: ['gate_fail', 'merge_conflict', 'merge_error', 'agent_error'], taskId: t.id, at });
			insertMessage(store, team.id, {
				src: 'dispatcher',
				dst: 'all',
				kind: 'merge_team',
				state: 'logged',
				task_id: t.id,
				data: { member_id: seat?.id ?? null },
				plain: `【合并】${who}做的 ${taskLabel(t)} 合进了工作组分支${res.sha ? `（提交 ${res.sha.slice(0, 8)}）` : '（没有改动）'}`,
				created_at: at,
			});
			store.addEvent(t.id, null, 'info', 'team-merge', `${res.already ? '已经在' : '已合进'}工作组分支 ${team.team_branch}${res.sha ? `（合并提交 ${res.sha.slice(0, 8)}）` : '（这件活没有改动）'}${teamOf(cfg).mergeGates && !res.already ? '，合并后检查通过' : ''}`);
		});
		runner.log(`#${t.id} 合进了工作组 #${team.id} 的分支`);
		// 组员每做完一件查一次自己的额度（第 22A.3 节第 2 条的调度器兜底）：后面的活预计不够就告诉组长和你
		const now = getMember(store, seat?.id ?? 0);
		if (now && now.state !== 'quota') {
			const est = seatQuota(store, cfg, team, now, Date.now(), runner.team.quotaSource);
			if (est.verdict === 'not_enough') warnQuota(runner, team, now, est.line, iso(Date.now()));
		}
		return;
	}
	if (res.kind === 'human') {
		const why = `${res.message}。工作组分支没有被改动；请看报告，确认没问题后在面板上处理`;
		tx(store, () => {
			store.updateTask(t.id, { status: 'needs_human', reason: why, last_report: res.report ?? t.last_report });
			if (seat) freeSeat(store, seat.id, t.id);
			openIssue(store, team.id, { kind: 'merge_conflict', owner: 'user', title: `${taskLabel(t)}合进工作组分支前的检查要你确认`, taskId: t.id, memberId: seat?.id ?? null, at });
			insertMessage(store, team.id, { src: 'dispatcher', dst: 'user', kind: 'system', state: 'logged', task_id: t.id, plain: `【等你看】${taskLabel(t)}（${who}）合进工作组分支前的检查要求人工确认，先停下`, body: res.report, created_at: at });
			store.addEvent(t.id, null, 'warn', 'team-conflict', `${why}\n${res.report ?? ''}`);
		});
		return;
	}
	if (res.kind === 'error') {
		// git 自己出错（锁文件残留、文件被占用、临时副本建不出来、工作组分支被检出着等），不是冲突：AI 解决不了，
		// 不交给组长派人。这件活还是“做完了”（座位等着，下一件要在它合进去之后开工），隔几分钟自动再合；再合几次还不行才停下交给你
		const tc = teamOf(cfg);
		const r = book.get(t.id) ?? { n: 0, at: 0 };
		const hint = gitHint(res.message);
		const msg = `合进工作组分支时 git 出错（不是冲突）：${oneLine(res.message, 300)}${hint ? `。${hint}` : ''}`;
		if (r.n < tc.mergeRetries) {
			r.n++;
			r.at = Date.now() + tc.mergeRetryMinutes * 60_000;
			book.set(t.id, r);
			store.updateTask(t.id, { reason: `${msg}；${tc.mergeRetryMinutes} 分钟后自动再合（第 ${r.n} 次）` });
			store.addEvent(t.id, null, 'warn', 'team-merge-error', `${msg}\n${tc.mergeRetryMinutes} 分钟后自动再合（第 ${r.n}/${tc.mergeRetries} 次）`);
			runner.log(`#${t.id} 合进工作组分支时 git 出错，${tc.mergeRetryMinutes} 分钟后再合：${res.message}`);
			return;
		}
		book.delete(t.id);
		const why = `${msg}${r.n ? `（已经自动再合了 ${r.n} 次）` : ''}`;
		tx(store, () => {
			store.updateTask(t.id, { status: 'needs_human', reason: why, feedback_by: null });
			if (seat) freeSeat(store, seat.id, t.id);
			openIssue(store, team.id, { kind: 'merge_error', owner: 'user', title: `${taskLabel(t)}合进工作组分支时 git 出错`, taskId: t.id, memberId: seat?.id ?? null, at });
			insertMessage(store, team.id, {
				src: 'dispatcher',
				dst: 'user',
				kind: 'system',
				state: 'logged',
				task_id: t.id,
				plain: `【等你看】${taskLabel(t)}（${who}）${why}。这件活的改动都在分支 ${t.branch} 上，没有丢；处理好后让组长 assign ${t.id} 交回原来的人检查一遍再交，就会再合`,
				body: res.message,
				created_at: at,
			});
			insertMessage(store, team.id, { src: 'dispatcher', dst: 'leader', kind: 'system', state: 'logged', task_id: t.id, plain: `【系统】${taskLabel(t)}合进工作组分支时 git 出错（不是冲突，不用派人解决），已经交给用户处理`, created_at: at });
			store.addEvent(t.id, null, 'warn', 'team-merge-error', why);
		});
		runner.log(`#${t.id} 合进工作组分支时 git 出错，停下交给你：${res.message}`);
		return;
	}
	book.delete(t.id);
	// 冲突 / 合并后检查没过：停下交给组长，组长 assign 派人在隔间里解决（工作组分支和项目主干都没动）
	const clash = res.kind === 'conflict' ? await whoClashed(cfg, store, cfg.projects[t.project]!.repo, t, res.conflicts, members).catch(() => []) : [];
	const what =
		res.kind === 'conflict'
			? `合进工作组分支时和别人的改动冲突：${res.conflicts.join('、')}${clash.length ? `（撞上的是 ${clash.join('、')}）` : ''}`
			: '和工作组分支上别人的改动放在一起后，检查没通过';
	const feedback = `${taskLabel(t)}验收通过了，但${what}。工作组分支没有被改动。${res.report ? `\n合并后的检查结果：\n${oneLine(res.report, 1500)}` : ''}`;
	tx(store, () => {
		store.updateTask(t.id, { status: 'needs_human', reason: `${what}，交给组长`, feedback, feedback_by: MERGE_BY, last_report: res.report ?? t.last_report });
		if (seat) freeSeat(store, seat.id, t.id);
		openIssue(store, team.id, { kind: 'merge_conflict', owner: 'leader', title: `${taskLabel(t)}${res.kind === 'conflict' ? '合并冲突' : '合并后检查没过'}`, taskId: t.id, memberId: seat?.id ?? null, at });
		insertMessage(store, team.id, {
			src: 'dispatcher',
			dst: 'leader',
			kind: 'error',
			state: 'new',
			task_id: t.id,
			plain: `【冲突】${who}做的 ${taskLabel(t)}${what}。用 assign ${t.id} 交回${seat ? seatShort(seat) : '原来的人'}在隔间里解决，或 assign ${t.id} <座位号> 换人`,
			body: res.report ?? null,
			created_at: at,
		});
		store.addEvent(t.id, null, 'warn', 'team-conflict', feedback);
	});
	runner.log(`#${t.id} 合进工作组分支没成功：${what}`);
}

// 复核用完返工次数、复核被拦下等（普通任务会“交给你验收、不自动合并”）：工作组的活停下交给组长决定
export function itemStopped(runner: Runner, t: Task, why: string): void {
	const { store } = runner.opts;
	const team = t.team_id ? getTeam(store, t.team_id) : null;
	if (!team) return;
	const seat = t.member_id ? getMember(store, t.member_id) : null;
	const at = iso(Date.now());
	tx(store, () => {
		store.updateTask(t.id, { status: 'needs_human', reason: why });
		if (seat) freeSeat(store, seat.id, t.id);
		insertMessage(store, team.id, { src: 'dispatcher', dst: 'leader', kind: 'error', state: 'new', task_id: t.id, plain: `【报错】${taskLabel(t)}没有自动合进工作组分支：${oneLine(why, 100)}。可以 assign ${t.id} 让人接着改`, created_at: at });
		store.addEvent(t.id, null, 'warn', 'team', why);
	});
}

// ---------- 组长的 assign ----------

// 组长把一件活派给某个座位（seatIdx 为空 = 原来的座位）。在中转的事务里调用；不对就抛 TeamInputError
export function reassignItem(store: Store, cfg: Config, team: TeamRow, members: MemberRow[], taskId: number, seatIdx: number | null, first: boolean, at: string): { text: string; line: string } {
	const t = store.getTask(taskId);
	if (!t || t.team_id !== team.id || t.kind === 'team-lead') throw new TeamInputError('NOT_FOUND', `本组没有 #${taskId} 这件活`);
	const old = members.find((m) => m.id === t.member_id) ?? null;
	let target: MemberRow | null = old;
	if (seatIdx != null) {
		target = members.find((m) => m.role === 'member' && m.idx === seatIdx) ?? null;
		if (!target) throw new TeamInputError('NOT_FOUND', `组里没有 ${seatIdx} 号组员`);
	}
	if (target && ['stopped', 'handoff'].includes(target.state)) throw new TeamInputError('BAD_ARGS', `${seatLabel(target)}已经${target.state === 'stopped' ? '停用' : '在交接'}，不接新活`);
	const seatFields = (m: MemberRow): Partial<Task> => {
		// 换了一家：模型 / 强度跟着换成新座位的；同一家：活自己写了的保留，没写的用座位的
		const same = m.agent === t.agent;
		const own = t.model != null || t.effort != null;
		return {
			member_id: m.id,
			agent: m.agent,
			model: same && own ? t.model : m.model,
			effort: same && own ? t.effort : m.effort,
			max_attempts: agentLimits(cfg, m.agent).maxAttempts,
		};
	};
	const label = taskLabel(t);
	// 做到一半额度用完停下的活（第 22A.4 节第 4 条）：接手的人在自己的隔间里检出这件活的分支（上面有原来那个人提交的半成品），接着做
	if (t.status === 'pooled' && t.needs_reassign) {
		if (!target) throw new TeamInputError('BAD_ARGS', `要写派给几号：assign ${taskId} <座位号>`);
		const handoff = store.db.prepare(`select body from team_messages where team_id = ? and task_id = ? and kind = 'quota_stop' order by id desc limit 1`).get(team.id, t.id) as Row | undefined;
		const report = t.last_report?.trim() ? oneLine(t.last_report, 1500) : '';
		const fromWho = old ? seatLabel(old) : '原来的组员';
		const feedback = [
			`这件活原来是 ${fromWho}在做，做到一半它那家的额度用完了。它做了的改动已经提交在这件活的分支 ${t.branch ?? `team/${team.id}/t${t.id}`} 上，调度器会把这个分支检出到你的隔间。`,
			report ? `它最后的汇报：\n${report}` : '',
			handoff?.body ? `它留下的交接说明 / 停下时的情况：\n${String(handoff.body)}` : '',
			'先用 git log 和 git diff 看它做到哪了，再接着把这件活做完；它没做完的部分照原来的说明做。',
		]
			.filter(Boolean)
			.join('\n\n');
		store.updateTask(t.id, {
			...seatFields(target),
			base_sha: null,
			worktree: null,
			session_id: null,
			stage_attempts: 0,
			interrupt_count: 0,
			team_item: 1,
			pool_order: 10,
			pool_orig: null,
			needs_reassign: 0,
			feedback,
			feedback_by: RESUME_BY,
			reason: `组长派给 ${seatLabel(target)}接着做（原来的人额度用完）`,
		});
		if (target.state === 'blocked') updateMember(store, target.id, { state: 'idle' });
		if (old && old.id !== target.id) releaseForTask(store, team.id, t.id, `组长把这件活改派给了 ${seatLabel(target)}`, at);
		closeIssues(store, team.id, { kinds: ['quota_stop'], taskId: t.id, at });
		store.addEvent(t.id, null, 'info', 'assign', `组长派给 ${seatLabel(target)}接着做（${fromWho}额度用完停下的）`);
		return {
			text: `#${taskId} 交给了 ${seatLabel(target)}，从分支上的半成品接着做（它空了就开工）`,
			line: `【派活】组长把 ${label}交给 ${seatLabel(target)}接着做（${fromWho}额度用完停下的）`,
		};
	}
	const notStarted = t.status === 'queued' && !t.base_sha && pooledItem(t);
	if (t.status === 'pooled' || notStarted) {
		if (!target) {
			if (!first) throw new TeamInputError('BAD_ARGS', `要写派给几号：assign ${taskId} <座位号>`);
			store.updateTask(t.id, { pool_order: 10 });
			return { text: `#${taskId} 排到了任务池最前面`, line: `【派活】组长把 ${label} 排到了任务池最前面` };
		}
		if (notStarted) {
			const r = store.db.prepare(`update tasks set status = 'pooled', updated_at = ? where id = ? and status = 'queued' and base_sha is null`).run(at, t.id);
			if (Number(r.changes) !== 1) throw new TeamInputError('BAD_ARGS', `#${taskId} 刚刚开工了，在做的不能改派`);
			if (old) freeSeat(store, old.id, t.id);
		}
		store.updateTask(t.id, { ...seatFields(target), ...(first ? { pool_order: 10 } : {}), worktree: null, session_id: null, pool_orig: null, reason: `组长派给 ${seatLabel(target)}` });
		if (target.state === 'blocked') updateMember(store, target.id, { state: 'idle' });
		if (old && old.id !== target.id) releaseForTask(store, team.id, t.id, `组长把这件活改派给了 ${seatLabel(target)}`, at);
		return { text: `#${taskId} 派给了 ${seatLabel(target)}（它空了就开工）`, line: `【派活】组长把 ${label} 派给了 ${seatLabel(target)}` };
	}
	if (t.status === 'needs_human' || t.status === 'failed') {
		if (!target) throw new TeamInputError('BAD_ARGS', `#${taskId} 没有原来的座位，要写派给几号：assign ${taskId} <座位号>`);
		const conflict = baseBy(t.feedback_by) === MERGE_BY && Boolean(t.feedback);
		// 第 5d 步（D.3-7）：停着等放行的（或被“禁止”终止过的）：记录关掉（当作没放行），说明里加一句“不要再运行同样的命令”
		const held = closeHoldsForReassign(store, t, `组长把这件活交给了 ${seatLabel(target)}（assign），这条命令没被放行`, at);
		const fields: Partial<Task> = {
			...seatFields(target),
			status: 'pooled',
			base_sha: null,
			worktree: null,
			session_id: null,
			stage_attempts: 0,
			interrupt_count: 0,
			team_item: 1,
			pool_order: 10,
			pool_orig: null,
			feedback: [conflict ? t.feedback : `组长让你接着做这件活。上次停下的原因：${t.reason ?? '（没写）'}`, held].filter(Boolean).join('\n'),
			feedback_by: conflict ? MERGE_BY : RESUME_BY,
			reason: `组长派给 ${seatLabel(target)}${conflict ? '解决合并冲突' : '接着做'}`,
		};
		store.updateTask(t.id, fields);
		if (target.state === 'blocked') updateMember(store, target.id, { state: 'idle' });
		// 换了人：原来那个人的认领放掉（不然接手的人改这些文件会被当成“改了别人认领的”）
		if (old && old.id !== target.id) releaseForTask(store, team.id, t.id, `组长把这件活改派给了 ${seatLabel(target)}`, at);
		store.addEvent(t.id, null, 'info', 'assign', `组长派给 ${seatLabel(target)}${conflict ? '在隔间里解决合并冲突' : '接着做'}`);
		return {
			text: `#${taskId} 交给了 ${seatLabel(target)}${conflict ? '解决合并冲突' : '接着做'}（它空了就开工）`,
			line: `【派活】组长把 ${label}交给 ${seatLabel(target)}${conflict ? '解决合并冲突' : '接着做'}`,
		};
	}
	if (['queued', 'running', 'gating', 'reviewing'].includes(t.status)) throw new TeamInputError('BAD_ARGS', `#${taskId} 正在做（${t.status}），在做的不能改派；要停下它等下一版的 stop`);
	if (t.status === 'passed') throw new TeamInputError('BAD_ARGS', `#${taskId} 已经做完，正在合进工作组分支`);
	throw new TeamInputError('BAD_ARGS', `#${taskId} 已经结束（${t.status}），不能再派`);
}

// ---------- 重启恢复（第 20 节里和派活、合并、换会话有关的部分） ----------

// 合到一半被打断的（状态还是 passed）：重新合一次（合并能重做：已经合进去的直接认）
export function resumeMerges(runner: Runner): number {
	const { store } = runner.opts;
	const rows = store.db.prepare(`select id from tasks where status = 'passed' and team_item = 1 and team_id is not null and kind != 'team-lead'`).all() as Row[];
	let n = 0;
	for (const r of rows) {
		const t = store.getTask(Number(r.id));
		if (!t || !pooledItem(t) || runner.active.has(t.id)) continue;
		const team = getTeam(store, t.team_id!);
		if (!team || !['running', 'paused', 'budget', 'needs_you', 'wrapping'].includes(team.status)) continue;
		runner.launch(t, 'none', () => itemPassed(runner, t));
		n++;
	}
	return n;
}

// 合并用的临时副本（_merge-team…）调度器崩溃、或 Windows 上文件被占用删不掉时会留下：超过 1 小时的删掉（重启时和运行中每半小时各清一次）
export async function cleanMergeLeftovers(cfg: Config, repos: string[], now = Date.now()): Promise<number> {
	const dir = workPaths(cfg).worktrees;
	let names: string[];
	try {
		names = fs.readdirSync(dir);
	} catch {
		return 0;
	}
	let n = 0;
	for (const name of names) {
		if (!name.startsWith(TEAM_MERGE_PREFIX)) continue;
		const full = path.join(dir, name);
		// 正在合并用的不动（合并后检查可能跑得久）
		if ([...activeMergeTemps].some((x) => samePath(x, full))) continue;
		try {
			if (now - fs.statSync(full).mtimeMs < 60 * 60_000) continue;
			fs.rmSync(full, { recursive: true, force: true });
			n++;
		} catch {
			// 删不掉下次再试
		}
	}
	if (n) for (const repo of new Set(repos)) await git(cfg.git, repo, ['worktree', 'prune']).catch(() => '');
	return n;
}

// ---------- 额度（第 22A 节，第 3b 步） ----------

// 这家代理调度器记过暂停、而且已经到期了
function pauseExpired(store: Store, agent: string): boolean {
	const r = store.db.prepare('select paused_until from agent_state where agent = ?').get(agent) as Row | undefined;
	return Boolean(r?.paused_until) && !store.agentPause(agent);
}

// 已经告诉过组长“它额度可能不够”的座位（只记在内存里：同一个座位不反复刷；派出去一件就清掉，下次不够再说）
const quotaWarns = new WeakMap<Runner, Map<number, string>>();
function quotaWarned(runner: Runner): Map<number, string> {
	let m = quotaWarns.get(runner);
	if (!m) quotaWarns.set(runner, (m = new Map()));
	return m;
}

// 预计额度不够：告诉组长（进它的待办）和你（通知，不打断别的组员）
function warnQuota(runner: Runner, team: TeamRow, m: MemberRow, line: string, at: string): void {
	const book = quotaWarned(runner);
	if (book.has(m.id)) return;
	book.set(m.id, line);
	const { store } = runner.opts;
	tx(store, () => {
		insertMessage(store, team.id, {
			src: 'dispatcher',
			dst: 'leader',
			kind: 'quota_low',
			state: 'new',
			data: { member_id: m.id },
			plain: `【额度】${seatLabel(m)}的额度可能不够：${oneLine(line, 160)}。调度器先不给它派新活；要换人做就 assign 改派给别的座位，并用 notify 告诉用户`,
			created_at: at,
		});
		insertMessage(store, team.id, { src: 'dispatcher', dst: 'user', kind: 'notice_user', state: 'logged', data: { member_id: m.id, tray: '工作组座位额度不够', trayBody: `${seatLabel(m)}的额度可能不够，先不给它派新活` }, plain: `【额度】${seatLabel(m)}的额度可能不够，先不给它派新活（别的组员照常干活）：${oneLine(line, 160)}`, created_at: at });
	});
	runner.log(`工作组 #${team.id}：${seatShort(m)}额度可能不够，先不派新活`);
}

// 做到一半额度用完 / 被限流，被动停下（第 22A.4 节）：先在数据库里记好（活放回任务池等组长改派、座位标成额度用完），
// 再把隔间里的半成品提交到这件活自己的分支上（[未完成]，不合进工作组分支）。顺序是故意的：提交前被打断，
// 隔间里的改动还在，改派时让出分支（freeBranch）或重启恢复会照样提交，不会丢
export async function quotaStop(runner: Runner, t: Task, agent: string, r: { errorCode: string | null; errorMessage: string | null; resetAt?: string | null }, untilIso: string): Promise<void> {
	const { cfg, store } = runner.opts;
	const team = t.team_id ? getTeam(store, t.team_id) : null;
	const seat = t.member_id ? getMember(store, t.member_id) : null;
	if (!team) return;
	const at = iso(Date.now());
	const why = r.errorCode === 'RATE_LIMITED' ? '请求太频繁被限流' : '额度用完';
	const when = new Date(untilIso).toLocaleString();
	let handoff = '';
	if (seat) {
		try {
			handoff = fs.readFileSync(path.join(seat.dir, '.hive', 'handoff.txt'), 'utf8').trim().slice(0, 4000);
		} catch {
			handoff = '';
		}
	}
	const who = seat ? seatLabel(seat) : '组员';
	const branch = t.branch ?? `team/${team.id}/t${t.id}`;
	tx(store, () => {
		store.updateTask(t.id, { status: 'pooled', needs_reassign: 1, reason: `${who}做到一半${why}，等组长改派（半成品在分支 ${branch}）`, stop_note: null });
		if (seat) updateMember(store, seat.id, { state: 'quota', current_task_id: null });
		openIssue(store, team.id, { kind: 'quota_stop', owner: 'leader', title: `${taskLabel(t)}做到一半${why}，等改派`, taskId: t.id, memberId: seat?.id ?? null, at });
		const plain = `【额度中断】${who}做 ${taskLabel(t)}做到一半${why}（预计 ${when} 恢复）。半成品提交在分支 ${branch}，没有合进工作组分支。用 assign ${t.id} <座位号> 交给别人从这个分支接着做，并用 notify 告诉用户`;
		insertMessage(store, team.id, { src: 'dispatcher', dst: 'leader', kind: 'quota_stop', state: 'new', task_id: t.id, data: { member_id: seat?.id ?? null }, plain, body: handoff || r.errorMessage || null, created_at: at });
		// 托盘也弹一条（第 5 步挑错 面板 6：做到一半额度用完比“派活前估计不够”更要紧）
		insertMessage(store, team.id, { src: 'dispatcher', dst: 'user', kind: 'notice_user', state: 'logged', task_id: t.id, data: { tray: '工作组有人额度用完了', trayBody: `${who}做到一半${why}，预计 ${when} 恢复；半成品已保存，组长会改派` }, plain: `【额度中断】${who}做 ${taskLabel(t)}做到一半${why}，预计 ${when} 恢复；半成品已保存，组长会改派给别人（别的组员照常干活）`, created_at: at });
		store.addEvent(t.id, null, 'warn', 'quota', `${agent} ${why}，做到一半停下：${r.errorMessage ?? ''}`);
	});
	if (seat && t.worktree && fs.existsSync(path.join(t.worktree, '.git'))) {
		try {
			const cur = await currentBranch(cfg.git, t.worktree);
			if (cur === branch && (await merging(cfg.git, t.worktree))) {
				// 有没解决完的冲突（合并 / cherry-pick / stash pop 做到一半）：不提交（会把冲突标记当成解决好了），原样留在隔间；
				// 改派给别人时让出分支那一步会把现场原样存进 drop 分支给接手的人参考
				store.addEvent(t.id, null, 'warn', 'team', `隔间里有没解决完的冲突，没有提交成 [未完成]（改派时会原样另存成 drop 分支）`);
			} else if (cur === branch) {
				const sha = await commitAll(cfg.git, t.worktree, `[未完成] #${t.id} ${t.title}（${seatShort(seat)}${why}，做到一半由调度器保存）`, 'dispatcher', ['.hive']);
				store.addEvent(t.id, null, 'info', 'team', sha ? `半成品提交到了分支 ${branch}（${sha.slice(0, 8)}）` : '隔间里没有没提交的改动');
			}
		} catch (e) {
			store.addEvent(t.id, null, 'warn', 'team', `提交半成品失败（改动还留在 ${seatShort(seat)}的隔间里，改派时会再存）：${e instanceof Error ? e.message : String(e)}`);
		}
	}
	runner.log(`#${t.id} ${who}${why}，做到一半停下，等组长改派`);
}

// ---------- 调度器退出时打断（冒烟测试 K1，第 5b 步） ----------

// 调度器退出（面板“退出调度器”、关机、Ctrl+C）时 Runner.stop() 中止了组员正在跑的这一轮：
// 以前统一标成“已取消”，重启后要组长重开、半成品进 drop 分支。现在照“额度中断”的做法：
// 先在数据库里记好（活放回任务池、仍给原来的座位、排在它的最前面，不用组长改派），再把隔间里的半成品提交到这件活自己的分支（[未完成]）。
// 重启后同一个座位领走，准备隔间时按“接着做”检出这件活的分支（上面有半成品），同一个会话接着做完。
// feedback_by 写 restart:resume：提示词换成“调度器重启打断了你上一轮”那一套，准备隔间按“接着做”。普通任务不走这里（行为不变）
export const SHUTDOWN_BY = `restart:${RESUME_BY}`;

export async function shutdownStop(runner: Runner, t: Task): Promise<void> {
	const { cfg, store } = runner.opts;
	const team = t.team_id ? getTeam(store, t.team_id) : null;
	const seat = t.member_id ? getMember(store, t.member_id) : null;
	if (!team) return;
	const who = seat ? seatLabel(seat) : '组员';
	const branch = t.branch ?? `team/${team.id}/t${t.id}`;
	// 第 5b 步挑错（安全 8）：先看清半成品在哪（只读、很快），说明里按实际情况写，不一律写“已经提交在分支上”
	let where: ShutdownWhere = 'none';
	let cur: string | null = null;
	if (seat && t.worktree && fs.existsSync(path.join(t.worktree, '.git'))) {
		try {
			cur = await currentBranch(cfg.git, t.worktree);
			where = cur !== branch ? 'elsewhere' : (await merging(cfg.git, t.worktree)) ? 'merging' : 'saving';
		} catch {
			where = 'saving';
		}
	}
	// 被打断的这一轮原本是按别人的意见改的（复核意见、合并冲突、组长叫停的新说明……）：意见原样带上（已经是“接着做”的说明就不叠两层）
	const old = innerFeedback(t.feedback);
	const noteOf = (w: ShutdownWhere) => shutdownNote(t, branch, cur, w, old);
	tx(store, () => {
		store.updateTask(t.id, {
			status: 'pooled',
			needs_reassign: 0,
			base_sha: null,
			feedback: noteOf(where),
			feedback_by: SHUTDOWN_BY,
			stop_note: null,
			// 排在这个座位所有活的最前面：重启后先接着做这件
			pool_order: 0,
			reason: `调度器退出时打断了 ${who}这一轮，重启后 ${who}接着做（这件活的分支 ${branch}）`,
		});
		// 第 5b 步挑错（安全 2）：只把“在干活”改回空闲；组长停用（stopped）/ 组员交接（handoff）等状态原样保留。
		// 停用、交接的座位“手上这件允许做完”：重启后这件照样还给它接着做（assignSeat），但不再派新活
		if (seat && seat.current_task_id === t.id) updateMember(store, seat.id, { state: seat.state === 'working' ? 'idle' : seat.state, current_task_id: null });
		store.addEvent(t.id, null, 'warn', 'restart', `调度器退出时打断了这一轮：放回任务池，重启后 ${who}接着做`);
	});
	let done: ShutdownWhere = where;
	if (where === 'saving') {
		try {
			// 不跑项目的提交钩子：退出时等不起（Windows 关机只给几秒），调度器自己的 [未完成] 提交也不需要钩子检查（下一轮验收照样全查）
			const sha = await commitAll(cfg.git, t.worktree!, `[未完成] #${t.id} ${t.title}（调度器退出时做到一半，由调度器保存）`, 'dispatcher', ['.hive'], { noVerify: true });
			done = sha ? 'committed' : 'clean';
			store.addEvent(t.id, null, 'info', 'team', sha ? `半成品提交到了分支 ${branch}（${sha.slice(0, 8)}）` : '隔间里没有没提交的改动');
		} catch (e) {
			// 提交不了：改动还留在隔间里，重启后准备隔间时按“接着做”原样留着用，不会丢
			done = 'failed';
			store.addEvent(t.id, null, 'warn', 'team', `提交半成品失败（改动还留在 ${seatShort(seat)}的隔间里，重启后接着用）：${e instanceof Error ? e.message : String(e)}`);
		}
	} else if (where === 'merging') {
		// 有没解决完的合并：不提交（会把冲突标记当成解决好了），原样留在隔间；重启后同一个座位按“接着做”原样接着解决
		store.addEvent(t.id, null, 'warn', 'team', '隔间里有没解决完的合并，没有提交成 [未完成]，原样留在隔间里接着做');
	} else if (where === 'elsewhere') {
		store.addEvent(t.id, null, 'warn', 'team', `被打断时隔间不在这件活的分支 ${branch} 上（在 ${cur ?? '分离的 HEAD'} 上），没有提交；重启准备隔间时没提交的改动会另存`);
	}
	const at = iso(Date.now());
	tx(store, () => {
		// 提交的结果和一开始写的说明不一样（没改动 / 提交失败）：说明换成实际情况
		if (done !== where) store.updateTask(t.id, { feedback: noteOf(done) });
		insertMessage(store, team.id, {
			src: 'dispatcher',
			dst: 'leader',
			kind: 'system',
			state: 'logged',
			task_id: t.id,
			data: { member_id: seat?.id ?? null, shutdown: 1 },
			plain: `【系统】调度器退出时打断了 ${who}做的 ${taskLabel(t)}。${SHUTDOWN_LEADER[done](branch)}，重启后 ${who}接着做（不用改派）`,
			created_at: at,
		});
	});
	runner.log(`#${t.id} 调度器退出时打断了 ${who}这一轮，放回任务池，重启后接着做`);
}

// 半成品在哪：saving = 在这件活的分支上、正要提交（提交完变成 committed / clean / failed）；merging = 有没解决完的合并；
// elsewhere = 隔间不在这件活的分支上；none = 找不到隔间
type ShutdownWhere = 'saving' | 'committed' | 'clean' | 'failed' | 'merging' | 'elsewhere' | 'none';
const SHUTDOWN_LEADER: Record<ShutdownWhere, (branch: string) => string> = {
	saving: (b) => `半成品正在提交到分支 ${b}`,
	committed: (b) => `半成品提交在分支 ${b}`,
	clean: () => '隔间里没有没提交的改动（这一轮可能还没改文件）',
	failed: () => '半成品没提交成功，改动还留在隔间里',
	merging: () => '隔间里有没解决完的合并，原样留着',
	elsewhere: (b) => `被打断时隔间不在这件活的分支 ${b} 上，没提交的改动重启时另存`,
	none: () => '没找到隔间，调度器没有保存改动',
};
function shutdownNote(t: Task, branch: string, cur: string | null, w: ShutdownWhere, old: string): string {
	const where: Record<ShutdownWhere, string> = {
		saving: `调度器退出时正在把你做到一半的改动提交到这件活的分支 ${branch} 上（提交说明以 [未完成] 开头；没提交上的话改动还留在隔间里）。先用 git status、git log -3 看看做到哪了`,
		committed: `你做到一半的改动已经由调度器提交在这件活的分支 ${branch} 上（提交说明以 [未完成] 开头）。先用 git log -3 和 git show --stat HEAD 看看做到哪了`,
		clean: `被打断时隔间里没有没提交的改动（这一轮可能还没改文件）。先用 git status 和 git log -3 看看做到哪了`,
		failed: `调度器想把你做到一半的改动提交到分支 ${branch} 上，但没提交成功，改动还留在隔间里。先用 git status 和 git diff 看看做到哪了`,
		merging: `被打断时隔间里有没解决完的合并，调度器没有动它（没提交），原样留在隔间里。先用 git status 看看哪些冲突还没解决，解决完接着做`,
		elsewhere: `被打断时你的隔间不在这件活的分支 ${branch} 上（在 ${cur ?? '分离的 HEAD'} 上），调度器没有提交；重启准备隔间时没提交的改动会另存（drop 分支），这件活在分支 ${branch} 上接着做。先用 git log -3 看看做到哪了`,
		none: `被打断时没找到你的隔间，调度器没有保存改动。先用 git status 和 git log -3 看看做到哪了`,
	};
	return [
		`调度器退出时打断了你上一轮。${where[w]}，再运行 node .hive/hive.mjs inbox 和 node .hive/hive.mjs tasks 看有没有新消息，然后接着把 #${t.id} 做完。`,
		old ? `${NESTED_MARK}${old}` : '',
	]
		.filter(Boolean)
		.join('\n');
}

// 第 5b 步挑错（正确性 1）：调度器退出时这件活还在开工前的准备（准备隔间、跑准备命令），AI 还没开工。
// 不算“打断了一轮”：放回队列（隔间已经准备好、基准提交留着），原来的说明 / 意见原样留着；重启后直接开工（和重启恢复里“隔间准备好、还没开工”一样）
export function shutdownBeforeStart(runner: Runner, t: Task): void {
	const { store } = runner.opts;
	store.updateTask(t.id, { status: 'queued', reason: '调度器退出时这件活还没开工（隔间已经准备好），重启后直接开工' });
	store.addEvent(t.id, null, 'warn', 'restart', '调度器退出时这件活还在开工前的准备，AI 还没开工：放回队列，重启后直接开工（不算被打断）');
	runner.log(`#${t.id} 调度器退出时还没开工，重启后直接开工`);
}

// 原来的意见：已经是“被重启 / 退出打断、接着做”的说明时，只取里面带着的那段原意见（再被打断一次不叠两层）
const NESTED_MARK = '被打断的这一轮原本是按下面的意见修改，意见仍然有效：\n';
function innerFeedback(s: string | null): string {
	const text = (s ?? '').trim();
	if (!/^调度器(重启|退出时)打断了你上一轮/.test(text)) return text;
	const i = text.indexOf(NESTED_MARK);
	return i >= 0 ? text.slice(i + NESTED_MARK.length).trim() : '';
}

// ---------- 组长叫停 / 取消（第 12.1、12.2 节，第 3b 步） ----------

// 叫停：还在跑的去中止（Runner 的这一轮结束时接着处理）；没在跑的直接改回排队，同一会话按新说明返工
function applyStops(runner: Runner): void {
	const { store } = runner.opts;
	const rows = store.db.prepare(`select id from tasks where stop_note is not null and team_id is not null`).all() as Row[];
	for (const r of rows) {
		const id = Number(r.id);
		const a = runner.active.get(id);
		if (a) {
			if (!a.abort.signal.aborted) a.abort.abort();
			continue;
		}
		const t = store.getTask(id);
		if (t) applyStop(runner, t);
	}
}

// 把记着的新说明变成返工意见。返回 true = 处理了（这一轮不再往下走）
export function applyStop(runner: Runner, t0: Task): boolean {
	const { store } = runner.opts;
	const t = store.getTask(t0.id);
	if (!t?.stop_note) return false;
	const note = t.stop_note;
	// 第 5 步：预算到了 120% 被调度器叫停的：不往说明里追加，放回排队，加了预算后同一会话接着做
	if (isBudgetStop(note)) {
		if (!['queued', 'running', 'gating', 'reviewing'].includes(t.status)) {
			store.updateTask(t.id, { stop_note: null });
			return false;
		}
		tx(store, () => {
			store.updateTask(t.id, {
				status: 'queued',
				feedback: '工作组的预算用超了，调度器把你这一轮叫停了。现在加了预算，接着做：先看看自己已经改了什么（git status / git diff），从停下的地方继续，做完照常结束。',
				feedback_by: RESUME_BY,
				stop_note: null,
				stage_attempts: 0,
				reason: '预算用超了被叫停，加了预算后接着做',
			});
			store.addEvent(t.id, null, 'warn', 'team', '工作组预算用到 120%，这一轮被叫停；加了预算后同一会话接着做');
		});
		runner.log(`#${t.id} 预算超了，叫停，等加预算`);
		return true;
	}
	if (!['queued', 'running', 'gating', 'reviewing'].includes(t.status)) {
		// 叫停没赶上（这一件刚好做完合进去了 / 已经停下）：告诉组长，别让它以为在按新说明返工
		tx(store, () => {
			store.updateTask(t.id, { stop_note: null });
			if (t.team_id)
				insertMessage(store, t.team_id, {
					src: 'dispatcher',
					dst: 'leader',
					kind: 'system',
					state: 'new',
					task_id: t.id,
					plain: `【叫停】叫停没赶上：${taskLabel(t)}现在是 ${t.status}（叫停的新说明没用上）。还要按新说明改的话，add 一件新的活，或者用 change / assign`,
					created_at: iso(Date.now()),
				});
		});
		return false;
	}
	const at = iso(Date.now());
	const hhmm = new Date(at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
	tx(store, () => {
		// 新说明也追加进活的说明里：之后验收没过、改派、换新会话时提示词里都还看得到（返工意见会被别的意见换掉）
		store.db.prepare('update tasks set spec = ?, updated_at = ? where id = ?').run(`${t.spec}\n\n【组长 ${hhmm} 叫停，改成下面的要求，以这里为准】\n${note}`, at, t.id);
		store.updateTask(t.id, { status: 'queued', feedback: note, feedback_by: STOP_BY, stop_note: null, stage_attempts: 0, reason: '组长叫停了这一轮，按新说明返工' });
		store.addEvent(t.id, null, 'warn', 'team', `组长叫停了这一轮，同一个会话按新说明返工：${oneLine(note, 300)}`);
	});
	runner.log(`#${t.id} 组长叫停，按新说明返工`);
	return true;
}

// 第 5d 步（D.0 第 2 步）：这一轮同时因为一条命令停下等放行时，把叫停说明（组长 stop、预算 120%）照 applyStop 的写法
// 转成返工意见，但不改状态（之后放行时按叫停说明 + 放行说明接着做）
export function absorbStopNote(runner: Runner, t0: Task): void {
	const { store } = runner.opts;
	const t = store.getTask(t0.id);
	if (!t?.stop_note) return;
	const note = t.stop_note;
	if (isBudgetStop(note)) {
		store.updateTask(t.id, {
			feedback: '工作组的预算用超了，调度器把你这一轮叫停了。现在加了预算，接着做：先看看自己已经改了什么（git status / git diff），从停下的地方继续，做完照常结束。',
			feedback_by: RESUME_BY,
			stop_note: null,
		});
		return;
	}
	const at = iso(Date.now());
	const hhmm = new Date(at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
	store.db.prepare('update tasks set spec = ?, updated_at = ? where id = ?').run(`${t.spec}\n\n【组长 ${hhmm} 叫停，改成下面的要求，以这里为准】\n${note}`, at, t.id);
	store.updateTask(t.id, { feedback: note, feedback_by: STOP_BY, stop_note: null, stage_attempts: 0 });
	store.addEvent(t.id, null, 'warn', 'team', `组长叫停了这一轮；这一轮同时因为一条命令停下等放行，放行后同一个会话按新说明接着做：${oneLine(note, 300)}`);
}

// 取消了的活：隔间里这件活的改动提交后另存成 team/<组>/drop-t<号>（不删，留证据），隔间回到工作组分支（分离 HEAD）
function cleanCancelledAll(runner: Runner): void {
	const { store } = runner.opts;
	const rows = store.db.prepare(`select id from tasks where status = 'cancelled' and team_id is not null and worktree is not null and kind != 'team-lead'`).all() as Row[];
	for (const r of rows) {
		const id = Number(r.id);
		if (runner.active.has(id) || runner.active.has(-id)) continue;
		const t = store.getTask(id);
		if (!t?.worktree) continue;
		const team = t.team_id ? getTeam(store, t.team_id) : null;
		const repo = team ? (runner.opts.cfg.projects[team.project]?.repo ?? '') : '';
		runner.launchJob(-id, () => inRepoQueue(repo, () => cleanCancelled(runner, id)));
	}
}

async function cleanCancelled(runner: Runner, id: number): Promise<void> {
	const { store } = runner.opts;
	const t = store.getTask(id);
	if (!t || t.status !== 'cancelled' || !t.worktree || !t.team_id) return;
	const team = getTeam(store, t.team_id);
	const seat = t.member_id ? getMember(store, t.member_id) : null;
	const dir = t.worktree;
	// 这个座位还在跑（被中止的那一轮还没完全退出）：下一次再清
	if (seat && (runner.team.isRunning(seat) || dirActive(runner, dir))) return;
	const lines: string[] = [];
	try {
		await saveCancelled(runner, t, team, dir, lines);
	} catch (e) {
		// 清理出错：不卡住座位（改动还留在隔间里，下一件活准备隔间时会按“上一件留下的改动”另存，不会丢）
		lines.push(`另存改动时出错（改动还留在隔间里，下一件准备隔间时会另存）：${e instanceof Error ? e.message : String(e)}`);
	}
	tx(store, () => {
		store.updateTask(t.id, { worktree: null, last_worktree: dir });
		if (lines.length) store.addEvent(t.id, null, 'info', 'team', `取消后清理隔间：${lines.join('；')}`);
	});
}

async function saveCancelled(runner: Runner, t: Task, team: TeamRow | null, dir: string, lines: string[]): Promise<void> {
	const { cfg } = runner.opts;
	if (team && t.base_sha && t.branch && fs.existsSync(path.join(dir, '.git')) && (await currentBranch(cfg.git, dir)) === t.branch) {
		let target = `team/${team.id}/drop-t${t.id}`;
		const repo = cfg.projects[team.project]?.repo ?? dir;
		if (await branchExists(cfg.git, repo, target)) target = `${target}-${timestampSlug()}`;
		if (await merging(cfg.git, dir)) {
			const sha = await archiveScene(cfg.git, dir, target, `[已取消] #${t.id} ${t.title}（隔间里没合完的合并和改动，取消时由调度器保存）`);
			lines.push(`隔间里没合完的合并和改动存到了分支 ${target}（${sha.slice(0, 8)}）`);
		} else {
			const sha = await commitAll(cfg.git, dir, `[已取消] #${t.id} ${t.title}（取消时由调度器保存）`, 'dispatcher', ['.hive']);
			// 上次清理到一半（另存了分支、还没切走）被打断：已经存好的就不再另存一份
			const head = (await git(cfg.git, dir, ['rev-parse', 'HEAD'])).trim();
			const plain = `team/${team.id}/drop-t${t.id}`;
			const had = (await run(cfg.git, ['-C', dir, 'rev-parse', '-q', '--verify', `refs/heads/${plain}`], {})).stdout.trim();
			if (had === head) target = plain;
			else await git(cfg.git, dir, ['branch', target, 'HEAD']);
			lines.push(`这件活的改动${sha ? `提交了（${sha.slice(0, 8)}）并` : ''}另存在分支 ${target}`);
		}
		await git(cfg.git, dir, ['checkout', '--detach', team.team_branch]);
		lines.push('隔间回到了工作组分支');
	}
}

// ---------- 只重新合、不跑 AI（第 3b 步） ----------

// 合进工作组分支时 git 出错（重试用完）、或合并前检查要人看、你确认过的活：改回“做完了”，调度器接着合（不交给 AI、不花钱）。
// 只认这两种（有对应的问题清单条目 = 当初验收已经通过）；冲突、验收没过的要派人改，不能直接合
// 组长只能对“git 出错”的用；“合并前检查要人看”的归你（检查和当时的环境有关，要你看过才算数），只有你能让它再合
export function remergeItem(store: Store, team: TeamRow, taskId: number, by: string, at: string): string {
	const t = store.getTask(taskId);
	if (!t || t.team_id !== team.id || t.kind === 'team-lead') throw new TeamInputError('NOT_FOUND', `本组没有 #${taskId} 这件活`);
	if (t.status === 'passed') return `#${taskId} 已经是“做完了、等合进工作组分支”，调度器会接着合`;
	if (t.status !== 'needs_human') throw new TeamInputError('BAD_ARGS', `#${taskId} 现在是 ${t.status}，只有合并时 git 出错、或合并前检查要人看而停下的活能只重新合`);
	const open = issuesOf(store, team.id, 'open').filter((i) => i.task_id === t.id);
	if (by !== 'user' && !open.some((i) => i.kind === 'merge_error') && open.some((i) => i.kind === 'merge_conflict' && i.owner === 'user'))
		throw new TeamInputError('BAD_ARGS', `#${taskId} 是合并前检查要人看而停下的，要用户看过后自己让它再合，组长不能替用户确认（可以用 notify 告诉用户）`);
	const issue = open.find((i) => i.kind === 'merge_error' || (by === 'user' && i.kind === 'merge_conflict' && i.owner === 'user'));
	if (!issue || baseBy(t.feedback_by) === MERGE_BY) throw new TeamInputError('BAD_ARGS', `#${taskId} 不是因为合并时 git 出错 / 检查要人看而停下的（冲突、验收没过的要用 assign 派人改）`);
	if (!t.branch) throw new TeamInputError('BAD_ARGS', `#${taskId} 没有分支，没法合`);
	store.updateTask(t.id, { status: 'passed', reason: `${by === 'user' ? '你' : '组长'}要求只重新合一次（不跑 AI）`, feedback_by: null });
	store.addEvent(t.id, null, 'info', 'team-merge', `${by === 'user' ? '用户' : '组长'}要求只重新合一次（不跑 AI）`);
	return `#${taskId} 改回了“做完了”，调度器马上再合一次（不跑 AI、不花钱）`;
}

// 做完了（passed）、由任务池管、没在合、也不在“到点再合”名单里的：接着合（remerge 之后、或别的进程改的）
function pickupPassed(runner: Runner): void {
	const { store } = runner.opts;
	const book = retryBook(runner);
	const rows = store.db.prepare(`select id from tasks where status = 'passed' and team_item = 1 and team_id is not null and kind != 'team-lead'`).all() as Row[];
	for (const r of rows) {
		const id = Number(r.id);
		if (runner.active.has(id) || book.has(id)) continue;
		const t = store.getTask(id);
		if (!t || !pooledItem(t)) continue;
		const team = getTeam(store, t.team_id!);
		if (!team) continue;
		// 组取消了、这件活当时“让它合完”，可它没在合（调度器在它合完之前被关掉了）：不再合，标成取消、分支保留
		// （第 4 步挑错：以前重启后一直卡在“正在合进工作组分支”。取消了的组不能再合主干，合进工作组分支也没用了）
		if (ENDED_TEAM_STATUSES.includes(team.status)) {
			dropPassedOfEndedTeam(store, t, '工作组取消时它正在合进工作组分支，调度器在合完之前被关掉了，组已经结束，就不再合了');
			continue;
		}
		if (!['running', 'paused', 'budget', 'needs_you', 'wrapping'].includes(team.status)) continue;
		runner.launch(t, 'none', () => itemPassed(runner, t));
	}
}

const ENDED_TEAM_STATUSES = ['done', 'cancelled'];

// 结束了的组里还停在“做完了”的活：标成取消（分支保留，不删东西）
function dropPassedOfEndedTeam(store: Store, t: Task, why: string): void {
	tx(store, () => {
		const cur = store.getTask(t.id);
		if (!cur || cur.status === 'cancelled' || ['merged', 'accepted'].includes(cur.status)) return;
		store.updateTask(t.id, { status: 'cancelled', reason: `${why}${t.branch ? `（改动在分支 ${t.branch} 上，没有丢）` : ''}` });
		store.addEvent(t.id, null, 'warn', 'cancelled', why);
		if (t.team_id) releaseForTask(store, t.team_id, t.id, '工作组结束了', iso(Date.now()));
	});
}

// 重启恢复（第 20 节“额度交接到一半”）：活已经标成“等改派”，但隔间里的半成品还没提交（提交前调度器被关掉）——
// 在原来的隔间里补提交到这件活的分支上。和准备隔间排同一条队，不会和改派后的准备同时动隔间
export function recoverQuotaStops(runner: Runner): number {
	const { cfg, store } = runner.opts;
	const rows = store.db.prepare(`select id from tasks where needs_reassign = 1 and status = 'pooled' and team_id is not null and worktree is not null and branch is not null`).all() as Row[];
	let n = 0;
	for (const r of rows) {
		const t = store.getTask(Number(r.id));
		const team = t?.team_id ? getTeam(store, t.team_id) : null;
		if (!t || !team || !t.worktree) continue;
		const repo = cfg.projects[team.project]?.repo ?? '';
		const dir = t.worktree;
		const ok = runner.launchJob(-t.id, () =>
			inRepoQueue(repo, async () => {
				if (!fs.existsSync(path.join(dir, '.git')) || (await currentBranch(cfg.git, dir)) !== t.branch || (await merging(cfg.git, dir))) return;
				if (!(await dirtyFiles(cfg.git, dir)).length) return;
				const sha = await commitAll(cfg.git, dir, `[未完成] #${t.id} ${t.title}（额度用完停下后、调度器重启时补存）`, 'dispatcher', ['.hive']);
				store.addEvent(t.id, null, 'warn', 'restart', `调度器重启时这件活的半成品还没提交，补提交到了分支 ${t.branch}${sha ? `（${sha.slice(0, 8)}）` : ''}`);
			}),
		);
		if (ok) n++;
	}
	return n;
}
