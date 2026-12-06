// 合主干、退回的请求（第 3b 步）：组长的 merge-main、你在命令行 / 面板上的 merge-main、rollback 都只往 team_messages 里写一条
// （kind = merge_main / rollback_req，state = pending，dst = dispatcher），由持有运行锁的调度器在中转扫描的最后（teamTick）
// 排队一件件做，结果写回那条消息（data.result / data.code），再告诉组长和你。
// 合主干时 git 出错（不是冲突、验收没过）：沿用第 3a 步合并出错那一套，隔 team.mergeRetryMinutes 分钟自动再试，
// 试满 team.mergeRetries 次还不行就停下、开 merge_error 问题交给你。次数记在那条消息的 data 里（重启不丢）
// 第 3b 步挑错后：
// - 请求和版本记录绑在一起（data.attempt_release = 这次开始做时的版本记录号）。做到一半调度器被关掉，重启恢复把那条记录走完后，
//   按记录的结果回复请求，不会再做一次（不然一次退回请求会退掉两版、通知说“没生效”却又自动合一次）；
// - 做的时候抛出的意外错误按 git 出错处理（不再一直 pending、每次扫描都重来）；
// - 收尾出错（主干已经动了，只差标签 / 记录）不当成“过几分钟再合”，由这里发现卡住的记录后接着补；
// - 组已经结束（done / cancelled）也能处理你的退回请求
import type { TeamHub } from './hub.ts';
import { mergeMain, mergeWaitWhy, recoverReleases, releaseBusy, rollbackRelease, SimulatedCrash, WAIT_USER, waitingUserMerges, waitUserMergeRow } from './main-merge.ts';
import type { MainOutcome, MergeWait } from './main-merge.ts';
import { teamOf } from '../config.ts';
import { oneLine } from './plain.ts';
import type { MessageRow, ReleaseRow, TeamRow } from './store.ts';
import { getMessage, getRelease, getTeam, insertMessage, markDup, openIssue, setMessageData, setMessageState, tx, unfinishedReleases } from './store.ts';

const iso = (ms: number) => new Date(ms).toISOString();

// 同一个组同时只做一件（合主干 / 退回）；放进 Runner.active 的负数编号，drain / stop 会等它
export const releaseJobKey = (teamId: number): number => -(1_000_000 + teamId);
// 重启时恢复合主干记录的那件后台工作的编号（负数，不会和任务号撞）
export const RECOVER_RELEASES_KEY = -999_999;

export function pendingReleaseJobs(hub: TeamHub, teamId: number): MessageRow[] {
	const rows = hub.store.db.prepare(`select id from team_messages where team_id = ? and kind in ('merge_main', 'rollback_req') and state = 'pending' and dst = 'dispatcher' order by id`).all(teamId) as { id: number }[];
	return rows.map((r) => getMessage(hub.store, Number(r.id))).filter((m): m is MessageRow => Boolean(m));
}

// 卡住的记录（收尾出错）多久再试一次接着补；同一个组只告诉你一次
const stuckNext = new WeakMap<TeamHub, Map<number, number>>();
const stuckTold = new WeakMap<TeamHub, Set<number>>();
function book<T>(map: WeakMap<TeamHub, T>, hub: TeamHub, make: () => T): T {
	let v = map.get(hub);
	if (!v) map.set(hub, (v = make()));
	return v;
}

export function startReleaseJobs(hub: TeamHub, team: TeamRow, now: number): void {
	const runner = hub.runner;
	if (runner.opts.team === false) return;
	const key = releaseJobKey(team.id);
	if (runner.active.has(key)) return;
	// 上一次合主干 / 退回还没走完：重启恢复正在接着做，或本进程正在做，就等它；
	// 都不是（收尾时出错卡住了）就由这里接着补（和重启恢复同一套），隔几分钟试一次
	const unfinished = unfinishedReleases(hub.store).filter((r) => r.team_id === team.id);
	if (unfinished.length) {
		if (runner.active.has(RECOVER_RELEASES_KEY) || unfinished.every((r) => releaseBusy(r.id))) return;
		const next = book(stuckNext, hub, () => new Map<number, number>());
		if ((next.get(team.id) ?? 0) > now) return;
		next.set(team.id, now + Math.max(1, teamOf(hub.cfg).mergeRetryMinutes) * 60_000);
		runner.launchJob(key, () => resumeStuck(hub, team.id));
		return;
	}
	book(stuckNext, hub, () => new Map<number, number>()).delete(team.id);
	book(stuckTold, hub, () => new Set<number>()).delete(team.id);
	for (const msg of pendingReleaseJobs(hub, team.id)) {
		// 上次做到一半调度器被关掉（或出了意外）：记录已经由恢复走完了，按记录的结果回复，不再做一次
		if (typeof msg.data?.attempt_release === 'number') {
			answerFromRelease(hub, team.id, msg);
			continue;
		}
		const at = typeof msg.data?.retry_at === 'string' ? Date.parse(msg.data.retry_at) : 0;
		if (at && at > now) continue;
		runner.launchJob(key, () => runJob(hub, team.id, msg.id));
		return;
	}
}

// 已经结束的组（done / cancelled）不在中转扫描里：你的退回请求在这里处理（每次 tick 调一次）。
// 第 5b 步（冒烟 K6）：完成了的组，收尾交接因为你退回过而没合主干的，你自己发的合主干也在这里处理
export function startEndedTeamJobs(hub: TeamHub, now: number): void {
	if (hub.runner.opts.team === false) return;
	const rows = hub.store.db
		.prepare(`select distinct m.team_id as id from team_messages m join teams t on t.id = m.team_id where m.state = 'pending' and m.dst = 'dispatcher' and ((m.kind = 'rollback_req' and t.status in ('done', 'cancelled')) or (m.kind = 'merge_main' and m.src = 'user' and t.status = 'done'))`)
		.all() as { id: number }[];
	for (const r of rows) {
		const team = getTeam(hub.store, Number(r.id));
		if (team) startReleaseJobs(hub, team, now);
	}
}

async function resumeStuck(hub: TeamHub, teamId: number): Promise<void> {
	const lines = await recoverReleases(hub.cfg, hub.store, teamId);
	for (const l of lines) hub.runner.log(l);
	const left = unfinishedReleases(hub.store).filter((r) => r.team_id === teamId && !releaseBusy(r.id));
	const told = book(stuckTold, hub, () => new Set<number>());
	if (!left.length || told.has(teamId)) return;
	told.add(teamId);
	const r = left[0];
	insertMessage(hub.store, teamId, {
		src: 'dispatcher',
		dst: 'user',
		kind: 'notice_user',
		state: 'logged',
		plain: `【合主干】第 ${r.n} 版的${r.state === 'rolling_back' ? '退回' : '合主干'}主干那一步可能已经做了，但收尾（打标签 / 写记录）一直没做完：${oneLine(r.error ?? '', 200)}。调度器每隔几分钟会再试；在这之前这个组不会再合主干 / 退回`,
		created_at: iso(hub.now()),
	});
}

// 按版本记录的最终结果回复请求（请求开始做以后调度器被关掉，重启恢复已经把记录走完）
function answerFromRelease(hub: TeamHub, teamId: number, msg: MessageRow): void {
	const rel = getRelease(hub.store, Number(msg.data?.attempt_release));
	if (rel && ['preparing', 'zipped', 'advanced', 'rolling_back'].includes(rel.state)) return;
	const out = outcomeOf(msg.kind, rel);
	tx(hub.store, () => {
		setMessageData(hub.store, msg.id, { ...(msg.data ?? {}), attempt_release: null, result: out.text, code: out.code, report: null, release: rel?.n ?? null });
		setMessageState(hub.store, msg.id, 'done', iso(hub.now()));
	});
	hub.runner.log(`工作组 #${teamId} ${msg.kind === 'rollback_req' ? '退回' : '合主干'}请求（重启前做到一半）：${out.text}`);
}

function outcomeOf(kind: string, rel: ReleaseRow | null): MainOutcome {
	if (!rel) return { ok: false, code: 'INTERRUPTED', text: '做到一半调度器被关掉了，找不到当时的记录', release: null };
	if (kind === 'rollback_req') {
		if (rel.state === 'rolled_back') return { ok: true, code: 'OK', text: `已退回第 ${rel.n} 版（调度器重启后补完的）`, release: rel };
		return { ok: false, code: 'INTERRUPTED', text: `退回第 ${rel.n} 版时调度器被关掉了，退回没生效；要退回请再来一次`, release: rel };
	}
	if (rel.state === 'done' || rel.state === 'rolled_back') return { ok: true, code: 'OK', text: `第 ${rel.n} 版合进了主干（调度器重启后补完的）`, release: rel };
	return { ok: false, code: 'INTERRUPTED', text: `第 ${rel.n} 版没合成：${rel.error ?? '做到一半调度器被关掉了'}`, release: rel };
}

async function runJob(hub: TeamHub, teamId: number, msgId: number): Promise<void> {
	const { store, cfg } = hub;
	const msg = getMessage(store, msgId);
	if (!msg || msg.state !== 'pending') return;
	const d = msg.data ?? {};
	const byUser = msg.src === 'user';
	// 第 5 步：收尾交接写好后调度器自己发的合主干（不受组长那几道上限限制；结果由 handoff.ts 接着处理，不叫醒组长）
	const byHandoff = !byUser && d.by === 'handoff';
	const who = byUser ? '你' : byHandoff ? '收尾时调度器' : '组长';
	// 开始做时把版本记录号记进请求（和插入 / 改版本记录在同一个事务里）
	const onStart = (rel: ReleaseRow) => setMessageData(store, msgId, { ...(getMessage(store, msgId)?.data ?? d), attempt_release: rel.id });
	const finish = (out: MainOutcome, extra: Record<string, unknown> = {}) => {
		setMessageData(store, msgId, { ...d, ...extra, attempt_release: null, result: out.text, code: out.code, report: out.report ?? null, release: out.release?.n ?? null, ...(out.wait ? { wait: out.wait.kind } : {}) });
		setMessageState(store, msgId, 'done', iso(hub.now()));
	};
	// 做的时候抛出的意外错误（不是“模拟调度器被关掉”）：按 git 出错处理
	const guard = async (f: () => Promise<MainOutcome>): Promise<MainOutcome> => {
		try {
			return await f();
		} catch (e) {
			if (e instanceof SimulatedCrash) throw e;
			return { ok: false, code: 'GIT', text: `调度器出错：${e instanceof Error ? e.message : String(e)}`, release: null };
		}
	};
	if (msg.kind === 'rollback_req') {
		// expect：你确认时看到的“要退的那一版”（第 4 步挑错：确认框开着时组长又合进一版，就不退那个你没看过的）
		const expect = typeof d.expect === 'number' ? d.expect : null;
		const out = await guard(() => rollbackRelease(cfg, store, teamId, { confirm: d.confirm === true, expect, onStart }));
		tx(store, () => {
			finish(out);
			if (out.code === 'PARTIAL') insertMessage(store, teamId, { src: 'dispatcher', dst: 'user', kind: 'notice_user', state: 'logged', plain: `【退回】${oneLine(out.text, 300)}`, created_at: iso(hub.now()) });
			else if (!out.ok) insertMessage(store, teamId, { src: 'dispatcher', dst: 'user', kind: 'notice_user', state: 'logged', plain: `【退回】没有退回：${oneLine(out.text, 200)}`, body: out.report ?? null, created_at: iso(hub.now()) });
		});
		hub.runner.log(`工作组 #${teamId} 退回：${out.text}`);
		return;
	}
	const note = msg.body ?? (typeof d.note === 'string' ? d.note : null);
	const out = await guard(() => mergeMain(cfg, store, teamId, { by: byUser ? 'user' : byHandoff ? 'handoff' : 'leader', note, onStart }));
	const at = iso(hub.now());
	// 第 5b 步（冒烟 K6）：你退回过以后组长的合主干（组长发请求时还没退回、轮到它时已经退回了）：这条不做，改成一条等你批的请求。
	// 收尾时调度器自己发的照常写结果（WAIT_USER），由 handoff.ts 处理（交接留在工作组分支里、不合主干，组照样完成）
	if (out.code === WAIT_USER && !byUser && !byHandoff) {
		const why: MergeWait = out.wait ?? { kind: 'manual' };
		tx(store, () => {
			finish(out);
			// 已经有一条在等你批就不再写（面板上不会出两张一样的卡片）
			const wait = waitingUserMerges(store, teamId)[0] ?? insertMessage(store, teamId, { src: msg.src, ...waitUserMergeRow(why, note), created_at: at });
			// 告诉组长的这条和等你批的那条是同一件事：时间线“全部”里只显示一条（第 5b 步挑错 面板 6）
			const tail = why.kind === 'rolled' ? '用户退回过的内容不要原样再合，先用 notify 问用户' : '可以用 notify 跟用户说明这一版改了什么';
			markDup(store, insertMessage(store, teamId, { src: 'dispatcher', dst: 'leader', kind: 'system', state: 'logged', plain: `【合主干】${out.text}：已经转给用户在面板上批，批了调度器才合。${tail}`, created_at: at }), wait);
		});
		hub.runner.log(`工作组 #${teamId} 组长要合主干，${mergeWaitWhy(why, '用户')}，改成等用户批`);
		return;
	}
	const tc = teamOf(cfg);
	const tries = Number(d.tries ?? 0) + 1;
	if (out.code === 'GIT' && tries <= tc.mergeRetries) {
		// git 出错：过几分钟自动再试（这条请求还是 pending）
		tx(store, () => {
			setMessageData(store, msgId, { ...d, attempt_release: null, tries, retry_at: iso(hub.now() + tc.mergeRetryMinutes * 60_000), result: out.text, code: out.code });
			insertMessage(store, teamId, { src: 'dispatcher', dst: byHandoff ? 'all' : 'leader', kind: 'system', state: 'logged', plain: `【合主干】合主干时 git 出错（不是冲突）：${oneLine(out.text, 200)}。${tc.mergeRetryMinutes} 分钟后自动再试（第 ${tries} 次）`, created_at: at });
		});
		hub.runner.log(`工作组 #${teamId} 合主干时 git 出错，${tc.mergeRetryMinutes} 分钟后再试：${out.text}`);
		return;
	}
	tx(store, () => {
		finish(out, { tries });
		// 合成了：之前“合主干时 git 出错”的提醒一起关掉（第 4 步挑错：以前事情解决了卡片还挂着）
		if (out.ok) return void store.db.prepare(`update team_issues set state = 'resolved', resolved_at = ? where team_id = ? and state = 'open' and kind = 'merge_error' and ref like 'main-merge:%'`).run(at, teamId);
		// 收尾交接的合主干：成没成由 handoff.ts 看结果处理（组完成 / 停下等你），这里不再叫醒组长、不重复通知
		if (byHandoff) return;
		if (out.code === 'PARTIAL') {
			// 主干已经动了，只差收尾：不再合一次，调度器会接着补
			const mine = insertMessage(store, teamId, { src: 'dispatcher', dst: 'user', kind: 'notice_user', state: 'logged', plain: `【合主干】${oneLine(out.text, 300)}`, created_at: at });
			markDup(store, insertMessage(store, teamId, { src: 'dispatcher', dst: 'leader', kind: 'system', state: 'logged', plain: `【合主干】${oneLine(out.text, 300)}`, created_at: at }), mine);
			return;
		}
		const plain = `【合主干】${who}要求的合主干没有做：${oneLine(out.text, 300)}`;
		if (out.code === 'GIT') {
			const why = `【合主干】${who}要求的合主干 git 出错（不是冲突），已经自动再试了 ${tries - 1} 次还是不行：${oneLine(out.text, 300)}`;
			openIssue(store, teamId, { kind: 'merge_error', owner: 'user', title: `第 ${out.release?.n ?? '?'} 版合主干时 git 出错`, ref: `main-merge:v${out.release?.n ?? 0}`, at });
			const mine = insertMessage(store, teamId, { src: 'dispatcher', dst: 'user', kind: 'notice_user', state: 'logged', plain: `${why}。处理好后点工作组页上的“合主干”按钮再合（命令行：dispatch team merge-main ${teamId}）`, data: { tray: '工作组合主干没成功', trayBody: 'git 出错，自动再试了几次还是不行；点开面板看原因' }, created_at: at });
			markDup(store, insertMessage(store, teamId, { src: 'dispatcher', dst: 'leader', kind: 'system', state: 'logged', plain: `${why}，已经交给用户处理`, created_at: at }), mine);
			return;
		}
		// 冲突、验收没过、要人看：急事，叫醒组长（可以 add 一件解决的活）；超过上限、标签被占、没东西可合：告诉组长，也通知你
		const urgent = ['CONFLICT', 'GATES', 'HUMAN'].includes(out.code);
		const first = insertMessage(store, teamId, { src: 'dispatcher', dst: byUser ? 'user' : 'leader', kind: byUser ? 'notice_user' : urgent ? 'error' : 'system', state: byUser ? 'logged' : 'new', plain, body: out.report ?? null, created_at: at });
		if (!byUser && (urgent || out.code === 'LIMIT' || out.code === 'TAGS')) markDup(store, first, insertMessage(store, teamId, { src: 'dispatcher', dst: 'user', kind: 'notice_user', state: 'logged', plain, data: urgent ? { tray: '工作组合主干没成功', trayBody: `${out.code === 'CONFLICT' ? '有冲突' : out.code === 'GATES' ? '验收没过' : '要人看'}，主干没动；组长会处理，点开面板看详情` } : null, created_at: at }));
	});
	hub.runner.log(`工作组 #${teamId} 合主干：${out.text}`);
}
