// 收尾交接（架构第 21 节，第 5 步）。
// 触发：组长 wrap；或者活全部做完、提醒了组长 2 次它都没加新活（自动收尾）；或者你在面板 / 命令行点“收尾”。
// 组进 wrapping 以后（中转每次扫描调 handoffTick，状态全记在数据库里，调度器重启不丢）：
//   1. 等组员手上的活跑完（在跑的、验收中、复核中、正在合进工作组分支的、排着队的；100% 时没开过工、不会再派的不等）；
//      预算用到 120% 时整体停住，等你加预算或者再点一次“收尾”（= 就这样结束）；
//   2. 给组长发一条 handoff_req（急事，按正常防抖叫醒），那一轮的提示词换成 handoffPrompt；
//      组长用 hive.mjs handoff --file 交（lead_handoff），或者写在最后回复的 ```markdown 块里；
//   3. 组长没交 / 交的是空的 / 那一轮没正常结束 / 等了 handoffWaitMinutes 分钟还没写 / 预算挡住了不能叫醒组长 →
//      调度器按问题清单和时间线写一份“机器版交接”，开头写明“组长没写，这是调度器按记录整理的”；
//   4. 先把组员隔间里没交的改动另存成 drop 分支（不然清理时会被收走）；
//      在临时副本（工作组分支最新提交）里写 docs/工作组交接/<编号>.md（本机绝对路径换成“<组目录>”这类说法）、以 team-lead 的名义提交、
//      update-ref（比对旧提交号）移动工作组分支，复制一份到 共享区\交接.md；只提交这一个文件，组长目录里改的别的东西一律不带；
//   5. 发一条合主干请求（requested_by = 'handoff'），走第 3b 步的合主干（先复检、打包、打标签）；改动大小照样受
//      mainMaxFiles / mainMaxLines 限制（不然组长用 wrap 就能绕过），次数 / 间隔不限（这是最后一次）；
//   6. 合成了（或者没东西可合）→ 组 done；做到一半调度器被关掉 → 自动再合（最多 2 次）；
//      别的没合成 → 组停在“需要你处理”，你点“继续”后回到收尾、再合一次。
// 同项目新建的组：组长第一轮附上主干里 docs/工作组交接/ 的最近 2 份全文 + 更早的标题和“没做完”一节（≤8000 字）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Config } from '../config.ts';
import { teamOf } from '../config.ts';
import type { Store, Task } from '../db.ts';
import { git } from '../git.ts';
import { dropTemp, serial, tempWorktree } from '../merge.ts';
import { run } from '../util.ts';
import { teamLayout } from './dirs.ts';
import type { TeamHub } from './hub.ts';
import { mergeWait, mergeWaitWhy, WAIT_USER, waitingUserMerges } from './main-merge.ts';
import type { MergeWait } from './main-merge.ts';
import { activeMergeTemps, checkedOutAt } from './merge-team.ts';
import { atomicWrite } from './paths.ts';
import { oneLine, taskLabel } from './plain.ts';
import type { HandoffCtx } from './prompts.ts';
import { SHUTDOWN_BY } from './pool.ts';
import type { MessageRow, TeamRow } from './store.ts';
import { finishTeamAudit, handoffAuditSection, queueAuditReviews } from './audit-team.ts';
import type { SavedLeftover } from './team-cleanup.ts';
import { saveTeamLeftovers } from './team-cleanup.ts';
import { endWake, getMessage, getTeam, insertMessage, issuesOf, listTeams, markDup, membersOf, openWake, seeNotices, setMessageData, setMessageState, teamTasks, tx, unfinishedReleases, updateMember, updateTeam } from './store.ts';

type Row = Record<string, unknown>;
const iso = (ms: number) => new Date(ms).toISOString();

// 交接文件在项目里的位置（组员的 readonly 默认加上这一层）
export const HANDOFF_DIR = 'docs/工作组交接';
export const HANDOFF_GLOB = `${HANDOFF_DIR}/**`;
export const handoffRel = (teamId: number): string => `${HANDOFF_DIR}/${teamId}.md`;
// 交接最长多少字（组长写得太长时截断，提示词里要求 ≤3000 字，这里放宽一些）
export const HANDOFF_MAX_CHARS = 12_000;
export const MACHINE_MARK = '> 组长没写，这是调度器按记录整理的。';
// 同项目新组组长第一轮附带的历史交接总长上限
export const PRIOR_MAX_CHARS = 8000;
// 关键时间线最多几行
export const TIMELINE_MAX = 60;

// 写交接那件后台工作的编号（负数，不和任务号、合主干等撞）
export const handoffJobKey = (teamId: number): number => -(900_000_000 + teamId);

const ENDED = ['merged', 'accepted', 'cancelled', 'rejected'];

// ---------- 什么时候算“组员手上的活都做完了” ----------

export function membersBusy(hub: TeamHub, team: TeamRow): boolean {
	const { store } = hub;
	const runner = hub.runner;
	const hold = team.budget_hold;
	const tasks = teamTasks(store, team.id).filter((t) => t.kind !== 'team-lead');
	const seats = membersOf(store, team.id).filter((m) => m.role === 'member');
	const canWork = seats.some((m) => !['stopped', 'handoff', 'quota', 'blocked'].includes(m.state));
	// 调度器退出时打断、还给原座位接着做的：座位停用 / 在交接也照样做完手上这件（第 5b 步挑错 安全 2）
	const finishable = (t: Task) => t.feedback_by === SHUTDOWN_BY && seats.some((m) => m.id === t.member_id && ['stopped', 'handoff'].includes(m.state));
	for (const t of tasks) {
		if (runner.active.has(t.id) || runner.active.has(-t.id)) return true;
		if (['running', 'gating'].includes(t.status)) return true;
		// 第 5d 步挑错（正确性 6）：停着等放行的（等组长、或组长转给你的）也算忙：那是一件还没决定的事，收尾不能把它悄悄关掉
		if (t.status === 'needs_human' && store.db.prepare(`select 1 from audit_records where task_id = ? and state = 'waiting' limit 1`).get(t.id)) return true;
		if (t.status === 'passed' && t.team_item === 1) return true;
		if (t.status === 'reviewing' && hold < 2) return true;
		// 排着队的：没被预算挡住就等；只到 100% 时，开过工的（attempts 表里有记录：120% 叫停后放回排队、被重启打断的，
		// 哪怕是第一轮）会接着做（db.ts claimNextQueued 同一个口径），也等。到 120% 的由 handoffTick 整体停住、等你决定
		if (t.status === 'queued' && (hold === 0 || (hold === 1 && startedBefore(store, t.id)))) return true;
		// 开过工、等着接着做的（收尾时照样会派）：有能干活的座位就等它
		if (t.status === 'pooled' && hold === 0 && !t.needs_reassign && (canWork || finishable(t)) && startedBefore(store, t.id)) return true;
	}
	if (store.db.prepare(`select 1 from team_messages where team_id = ? and kind in ('merge_main', 'rollback_req') and state = 'pending' and dst = 'dispatcher' and coalesce(json_extract(data, '$.by'), '') != 'handoff' limit 1`).get(team.id)) return true;
	if (unfinishedReleases(store).some((r) => r.team_id === team.id)) return true;
	return false;
}

const startedBefore = (store: Store, taskId: number): boolean => Boolean(store.db.prepare('select 1 from attempts where task_id = ? limit 1').get(taskId));

export function leaderBusy(hub: TeamHub, team: TeamRow): boolean {
	const lead = team.leader_task_id ? hub.store.getTask(team.leader_task_id) : null;
	if (lead && ['running', 'queued'].includes(lead.status)) return true;
	if (lead && hub.runner.active.has(lead.id)) return true;
	return Boolean(openWake(hub.store, team.id));
}

const latest = (store: Store, teamId: number, where: string): MessageRow | null => {
	const r = store.db.prepare(`select id from team_messages where team_id = ? and ${where} order by id desc limit 1`).get(teamId) as Row | undefined;
	return r ? getMessage(store, Number(r.id)) : null;
};
const latestReq = (store: Store, teamId: number) => latest(store, teamId, `kind = 'handoff_req'`);
const latestMerge = (store: Store, teamId: number) => latest(store, teamId, `kind = 'merge_main' and json_extract(data, '$.by') = 'handoff'`);
export const latestLeadHandoff = (store: Store, teamId: number) => latest(store, teamId, `kind = 'lead_handoff'`);

// 这次叫醒是不是“写交接”的那一轮（绑着 handoff_req）
export function handoffReqOfWake(store: Store, wakeId: number): MessageRow | null {
	const r = store.db.prepare(`select id from team_messages where wake_id = ? and kind = 'handoff_req' order by id desc limit 1`).get(wakeId) as Row | undefined;
	return r ? getMessage(store, Number(r.id)) : null;
}

// 写交接那一轮没正常结束（被审计终止、环境出错、连续出错）：不让组停下，直接改写机器版
export function handoffRoundFailed(store: Store, reqId: number, at: string): void {
	setMessageState(store, reqId, 'failed', at);
}

// ---------- 中转每次扫描：收尾的组往下推一步 ----------

const nextTry = new WeakMap<TeamHub, Map<number, number>>();

export function handoffTick(hub: TeamHub, team0: TeamRow, now: number): void {
	const { store } = hub;
	const team = getTeam(store, team0.id);
	if (!team || team.status !== 'wrapping') return;
	if (hub.runner.opts.team === false) return;
	const key = handoffJobKey(team.id);
	if (hub.runner.active.has(key)) return;
	let tries = nextTry.get(hub);
	if (!tries) nextTry.set(hub, (tries = new Map()));
	if ((tries.get(team.id) ?? 0) > now) return;
	// 交接已经写好提交了：只差合主干
	if (team.handoff_path) return afterWritten(hub, team, now);
	// 预算用到 120%（挑错 正确性 4 / 安全 1）：收尾整体停住——不写交接、不合主干，被叫停的活也不会被当成“没做”收掉。
	// 等你加预算（降下来就接着收尾），或者你再点一次“收尾”（= 就这样结束：做到一半的另存成 drop 分支，交接由调度器整理）
	if (team.budget_hold === 2 && !budgetWrapForced(store, team.id)) {
		if (team.reason !== BUDGET_WRAP_WAIT) updateTeam(store, team.id, { reason: BUDGET_WRAP_WAIT }, iso(now));
		return;
	}
	if (team.reason === BUDGET_WRAP_WAIT) updateTeam(store, team.id, { reason: mergeWait(store, team) ? '在收尾：等手上的做完，然后写交接（不自动合主干，等你决定）' : '在收尾：等手上的做完，然后写交接、合进主干' }, iso(now));
	if (membersBusy(hub, team)) {
		if (team.handoff_at) updateTeam(store, team.id, { handoff_at: null }, iso(now));
		return;
	}
	const at = iso(now);
	const since = team.handoff_at ? Date.parse(team.handoff_at) : now;
	if (!team.handoff_at) updateTeam(store, team.id, { handoff_at: at }, at);
	const waitMs = Math.max(0, teamOf(hub.cfg).handoffWaitMinutes) * 60_000;
	const req = latestReq(store, team.id);
	// 组长这一轮正在跑（不管是不是写交接那一轮）：等它跑完再说。一轮最长是那家的超时（最多 30 分钟），跑完后按 seen / failed 往下走。
	// 挑错 正确性 2、3：以前预算到 100% 或者“从请求发出算起满 30 分钟”就直接改写机器版，组长这一轮白跑、结果被扔
	const lead0 = team.leader_task_id ? store.getTask(team.leader_task_id) : null;
	const leadRunning = Boolean(lead0 && (hub.runner.active.has(lead0.id) || lead0.status === 'running'));
	const write = (why: string) => {
		// 组长那件还排着队（例如额度用完在等）：放回“等叫醒”，组结束后不会再跑
		const lead = team.leader_task_id ? store.getTask(team.leader_task_id) : null;
		if (lead?.status === 'queued') {
			store.updateTask(lead.id, { status: 'split', reason: '工作组收尾了，交接由调度器整理' });
			// 那次叫醒没开成：交给它的事放回待办、叫醒记成取消（和 wake.ts 的 releaseWake 一样）
			const w = openWake(store, team.id);
			if (w) {
				store.db.prepare(`update team_messages set state = case when state = 'delivered' then 'new' else state end, wake_id = null where wake_id = ?`).run(w.id);
				endWake(store, w.id, 'cancelled', at);
			}
		}
		if (req && ['new', 'delivered'].includes(req.state ?? '')) setMessageState(store, req.id, 'expired', at);
		hub.runner.launchJob(key, () => writeHandoffJob(hub, team.id, why));
	};
	if (leadRunning) return;
	if (!req) {
		if (team.budget_hold > 0) return write('预算用完了，不能再叫醒组长');
		if (leaderBusy(hub, team)) {
			// 组长排着队起不来（额度等）：等够 handoffWaitMinutes 就改写机器版
			if (now - since >= waitMs) write(`等组长有空等了 ${teamOf(hub.cfg).handoffWaitMinutes} 分钟`);
			return;
		}
		tx(store, () => {
			// 第 5d 步（C.5）：还有没复查的组员越界记录 → 随交接请求一起交给组长
			queueAuditReviews(store, team.id, at, true);
			insertMessage(store, team.id, { src: 'dispatcher', dst: 'leader', kind: 'handoff_req', state: 'new', plain: '【收尾】组员手上的活都做完了：请写收尾交接（这一轮的说明里写了怎么写、怎么交）', created_at: at });
			insertMessage(store, team.id, { src: 'dispatcher', dst: 'all', kind: 'system', state: 'logged', plain: '【收尾】组员手上的活都做完了，调度器叫组长写收尾交接', created_at: at });
		});
		return;
	}
	if (['new', 'delivered'].includes(req.state ?? '')) {
		if (team.budget_hold > 0) return write('预算用完了，不能再叫醒组长');
		// 组长没在跑、请求发出去这么久还没开工（额度用完排着队、一直叫不醒）：改写机器版
		if (now - Date.parse(req.created_at) >= waitMs) write(`组长 ${teamOf(hub.cfg).handoffWaitMinutes} 分钟还没写交接`);
		return;
	}
	// 组长那一轮结束了（seen）、没正常结束（failed）或等太久作废了（expired）：交了就用它的，没交就写机器版
	if (leaderBusy(hub, team) && req.state === 'seen' && !latestLeadHandoff(store, team.id)) {
		// 组长又被别的事叫醒了（还没交）：等它这一轮结束再看最后回复
		if (now - since < waitMs) return;
	}
	write(req.state === 'failed' ? '组长写交接那一轮没正常结束' : '');
}

// 交接写好以后：发合主干请求、看结果
function afterWritten(hub: TeamHub, team: TeamRow, now: number): void {
	const { store } = hub;
	const at = iso(now);
	const m = latestMerge(store, team.id);
	if (!m || m.data?.handled === true) {
		// 还没发过（写完交接时调度器被关掉了），或者上次没合成、你点了“继续”：再发一次
		requestHandoffMerge(store, team.id, at);
		return;
	}
	if (m.state === 'pending') return;
	const code = String(m.data?.code ?? '');
	// PARTIAL：主干已经更新、只差打标签 / 写记录（调度器在接着补）：等补完再算完成
	if (code === 'PARTIAL' && unfinishedReleases(store).some((r) => r.team_id === team.id)) return;
	if (code === 'OK' || code === 'NOTHING' || code === 'PARTIAL') return finishTeam(hub, team, m, at);
	// 第 5b 步（冒烟 K6）：你退回过（之后还没有新版本合进去）：收尾不自动合主干、也不停下等你批（收尾要能结束）。
	// 交接已经提交进工作组分支了；组照样完成，告诉你“交接在工作组分支里，要合就点合主干”
	// v0.4.1：建组时没勾“组长可以自己合主干”的组也一样（交接留在工作组分支里，由你决定）
	if (code === WAIT_USER) return finishTeam(hub, team, m, at, mergeWait(store, team) ?? (m.data?.wait === 'manual' ? { kind: 'manual' } : { kind: 'rolled', n: 0 }));
	// 合到一半调度器被关掉（重启后记成 INTERRUPTED）：不是出错，自动再合（最多 HANDOFF_MERGE_RESUMES 次），不用你点（挑错 正确性 11）。
	// 真有问题的（冲突、验收没过）再合一次会拿到真正的原因，照下面停下交给你
	if (code === 'INTERRUPTED' && interruptedMerges(store, team.id) <= HANDOFF_MERGE_RESUMES) {
		tx(store, () => {
			setMessageData(store, m.id, { ...(m.data ?? {}), handled: true });
			insertMessage(store, team.id, { src: 'dispatcher', dst: 'all', kind: 'system', state: 'logged', plain: '【收尾】上次合主干做到一半调度器被关掉了，自动再合一次', created_at: at });
			requestHandoffMerge(store, team.id, at);
		});
		return;
	}
	tx(store, () => {
		setMessageData(store, m.id, { ...(m.data ?? {}), handled: true });
		const why = `收尾交接写好了，但合进主干没成功：${oneLine(String(m.data?.result ?? ''), 200)}`;
		updateTeam(store, team.id, { status: 'needs_you', reason: `${why}。处理好后点“继续”，调度器会再合一次` }, at);
		insertMessage(store, team.id, { src: 'dispatcher', dst: 'user', kind: 'notice_user', state: 'logged', plain: `【收尾】工作组 #${team.id}「${team.title}」${why}。处理好后点工作组页上的“继续”（命令行：dispatch team resume ${team.id}），调度器会再合一次`, data: { tray: '工作组合主干没成功', trayBody: `「${oneLine(team.title, 30)}」收尾时合主干没成功，组停下了；点开面板看原因` }, created_at: at });
	});
}

// 收尾的合主干做到一半被关掉以后，最多自动再合几次
export const HANDOFF_MERGE_RESUMES = 2;
const interruptedMerges = (store: Store, teamId: number): number =>
	Number((store.db.prepare(`select count(*) as n from team_messages where team_id = ? and kind = 'merge_main' and json_extract(data, '$.by') = 'handoff' and json_extract(data, '$.code') = 'INTERRUPTED'`).get(teamId) as Row).n ?? 0);

// 预算用到 120%、收尾停住时组的说明（面板上看得到为什么不往下走）
export const BUDGET_WRAP_WAIT = '预算用到 120%，收尾先停住：加了预算就接着收尾；不想加就再点一次“收尾”，就这样结束（做到一半的改动另存成 drop 分支，交接由调度器按记录整理）';

// 你在预算挡着的时候点了“收尾”（= 不加预算、就这样结束）：收尾不再等被预算叫停的活
export const budgetWrapForced = (store: Store, teamId: number): boolean =>
	Boolean(store.db.prepare(`select 1 from team_messages where team_id = ? and kind = 'wrap' and json_extract(data, '$.budget_force') = 1 limit 1`).get(teamId));

function requestHandoffMerge(store: Store, teamId: number, at: string): void {
	insertMessage(store, teamId, { src: 'dispatcher', dst: 'dispatcher', kind: 'merge_main', state: 'pending', body: '收尾交接', data: { by: 'handoff', tries: 0 }, plain: '【合主干】收尾：调度器把工作组分支（连同收尾交接）合进项目主干', created_at: at });
}

// 组完成：组长、组员都不再续；没开工的活留在任务池（不删）
// wait = 收尾为什么没合主干：你退回过第几版（第 5b 步，冒烟 K6），或建组时没勾“组长可以自己合主干”（v0.4.1）；null = 照常（合了或者没东西可合）
function finishTeam(hub: TeamHub, team: TeamRow, m: MessageRow, at: string, wait: MergeWait | null = null): void {
	const { store } = hub;
	tx(store, () => {
		const cur = getTeam(store, team.id);
		if (!cur || cur.status !== 'wrapping') return;
		updateTeam(store, team.id, { status: 'done', reason: null, finished_at: at, handoff_at: null }, at);
		const lead = cur.leader_task_id ? store.getTask(cur.leader_task_id) : null;
		if (lead && lead.status === 'queued') store.updateTask(lead.id, { status: 'split', reason: '工作组完成了' });
		for (const s of membersOf(store, team.id)) updateMember(store, s.id, { state: 'stopped' });
		// 第 5d 步（C.5）：组长到最后也没复查的越界记录改成“没复查”，给你一张卡片列全
		finishTeamAudit(store, team.id, at);
		// 派出去了、还没做完的（例如被预算挡住的）：放回任务池，不会再被领走。做到一半的，隔间里的改动写交接前已经另存成 drop 分支
		store.db.prepare(
			`update tasks set status = 'pooled', updated_at = ?,
			   reason = case when exists (select 1 from attempts a where a.task_id = tasks.id) then '工作组完成了，这件做了一半没做完（隔间里的改动另存成了 drop 分支）' else '工作组完成了，这件没做' end
			 where team_id = ? and kind != 'team-lead' and status = 'queued'`,
		).run(at, team.id);
		// 第 5b 步挑错（正确性 4 / 安全 9 / 面板 4）：组完成了，还在等你批的组长合主干作废——组长不会再醒，
		// 留着会挡住“清理文件夹”、顶栏计数也一直多一件。要合就点完成通知里说的“合主干”（这种组完成后你还能合）
		for (const wid of waitingUserMerges(store, team.id)) {
			const w = getMessage(store, wid);
			setMessageData(store, wid, { ...(w?.data ?? {}), decision: 'superseded', result: '工作组完成了，这条等你批的合主干作废了；要合就点工作组页上的“合主干”', code: 'SUPERSEDED' });
			setMessageState(store, wid, 'done', at);
		}
		// 退回时“工作组先暂停了，要继续就点继续”的卡片：组都完成了，收起来（第 5b 步挑错 面板 8）
		seeNotices(store, team.id, 'rollback', at);
		if (wait != null) {
			// 没合主干：交接在工作组分支里。这条是要你决定的事（要不要合），做成置顶卡片（不是纯通知）。
			// 第 5b 步挑错（安全 3）：给全组的那条不写命令行（只有用户能合）；（安全 4 / 面板 3）给你的那条写明合主干会把你退回的那一版一起带回主干
			const head = `【完成】工作组 #${team.id}「${team.title}」完成了，但没有合进主干：${mergeWaitWhy(wait, '你')}，收尾时调度器不自动合。收尾交接提交在工作组分支 ${team.team_branch} 的 ${handoffRel(team.id)}（共享区\\交接.md 有一份）。`;
			const all = insertMessage(store, team.id, { src: 'dispatcher', dst: 'all', kind: 'wrap', state: 'logged', plain: `${head}要不要合主干由用户决定`, data: { unmerged: 1, ...(wait.kind === 'rolled' ? { rolled: wait.n } : { manual: 1 }) }, created_at: at });
			const how = `要合就点工作组页上的“合主干”（命令行：dispatch team merge-main ${team.id}）；只想看交接，打开共享区\\交接.md 就行，不用合`;
			const plainU =
				wait.kind === 'rolled'
					? `${head}注意：工作组分支里还带着你退回的第 ${wait.n} 版，点“合主干”会连它一起合回主干（不只是交接）。${how}；不合的话主干保持你退回后的样子`
					: `${head}${how}；不合的话主干保持现在的样子`;
			const mine = insertMessage(store, team.id, { src: 'dispatcher', dst: 'user', kind: 'notice_user', state: 'logged', plain: plainU, data: { unmerged: 1, tray: '工作组完成了（没合主干）', trayBody: `「${oneLine(team.title, 30)}」完成了：交接在工作组分支里，要合就点合主干` }, created_at: at });
			markDup(store, all, mine);
			return;
		}
		const merged = String(m.data?.code) !== 'NOTHING';
		const plain = `【完成】工作组 #${team.id}「${team.title}」完成了：收尾交接在 ${handoffRel(team.id)}（共享区\\交接.md 有一份）${merged ? '，已经连同交接一起合进了主干' : '，工作组分支没有新东西要合进主干'}。隔间、分支、标签、备份都还在；不要了可以点“清理这个组的文件夹”`;
		const all = insertMessage(store, team.id, { src: 'dispatcher', dst: 'all', kind: 'wrap', state: 'logged', plain, created_at: at });
		// 第 5b 步（冒烟 K3）：纯通知（card: false），只进时间线和托盘，不做成要点“知道了”的置顶卡片；时间线里和给全组的那条合成一条
		const mine = insertMessage(store, team.id, { src: 'dispatcher', dst: 'user', kind: 'notice_user', state: 'logged', plain, data: { tray: '工作组完成了', trayBody: `「${oneLine(team.title, 30)}」完成了：交接写好了${merged ? '，已合进主干' : ''}`, card: false }, created_at: at });
		markDup(store, all, mine);
	});
	hub.runner.log(`工作组 #${team.id} 完成了`);
}

// ---------- 写交接 ----------

async function writeHandoffJob(hub: TeamHub, teamId: number, why: string): Promise<void> {
	const { store, cfg } = hub;
	const team = getTeam(store, teamId);
	if (!team || team.status !== 'wrapping' || team.handoff_path) return;
	const project = cfg.projects[team.project];
	if (!project) return;
	const at = () => iso(hub.now());
	try {
		// 组员隔间里还没另存的东西（被预算叫停、卡住的活做到一半的改动、新文件、没合完的合并）：先原样另存成 drop 分支，
		// 不然组结束后“清理”会把它们连同隔间一起收走（挑错 安全 1）。存不了就抛错、过一会儿再试，绝不先丢
		const saved = await saveTeamLeftovers(cfg, store, team);
		if (saved.length)
			tx(store, () =>
				insertMessage(store, teamId, { src: 'dispatcher', dst: 'all', kind: 'system', state: 'logged', data: { drops: saved.map((s) => s.branch) }, plain: `【收尾】组员隔间里还有没交的改动，原样另存成了 drop 分支（不丢）：${saved.map((s) => `${s.idx} 号 → ${s.branch}`).join('；')}`, created_at: at() }),
			);
		// 上次已经提交进工作组分支、还没记进数据库就被关掉了：直接用那一份，不再提交一份内容不同的（挑错 正确性 12）
		const existing = await committedHandoff(cfg, team);
		const content: HandoffContent = existing ? { text: existing, source: 'existing' } : composeHandoff(store, team, why, saved);
		// 提交进项目的那份把本机的绝对路径换成“<组目录>”这类说法（项目可能推到 GitHub；挑错 安全 7）；共享区那份保留完整路径
		const repoText = existing ?? forRepo(cfg, team, content.text);
		await commitHandoff(cfg, team, repoText);
		const shared = teamLayout(team.dir).handoff;
		fs.mkdirSync(path.dirname(shared), { recursive: true });
		atomicWrite(shared, content.text);
		tx(store, () => {
			const cur = getTeam(store, teamId);
			if (!cur || cur.status !== 'wrapping') return;
			updateTeam(store, teamId, { handoff_path: shared }, at());
			const src = { leader: '组长交的', reply: '组长写在最后回复里的', machine: '调度器按记录整理的（组长没写）', existing: '上次已经提交进工作组分支的那份' }[content.source];
			// 你退回过（第 5b 步挑错 面板 5）：收尾时不自动合主干，这里就别写“接着合进主干”
			const wait = mergeWait(store, cur);
			const next = wait ? `${mergeWaitWhy(wait, '你')}，这次不自动合进主干（交接留在工作组分支里，要不要合由用户决定）` : '接着合进主干';
			insertMessage(store, teamId, { src: 'dispatcher', dst: 'all', kind: 'system', state: 'logged', plain: `【交接】收尾交接写好了（${src}${why ? `；${why}` : ''}）：提交进了工作组分支的 ${handoffRel(teamId)}，共享区\\交接.md 有一份。${next}`, body: content.text, created_at: at() });
			requestHandoffMerge(store, teamId, at());
		});
		nextTry.get(hub)?.delete(teamId);
	} catch (e) {
		const text = e instanceof Error ? e.message : String(e);
		hub.runner.log(`工作组 #${teamId} 写收尾交接出错：${text}`);
		// 过几分钟再试；连着出错交给你
		const n = (failures.get(teamId) ?? 0) + 1;
		failures.set(teamId, n);
		let tries = nextTry.get(hub);
		if (!tries) nextTry.set(hub, (tries = new Map()));
		tries.set(teamId, hub.now() + Math.max(1, teamOf(cfg).mergeRetryMinutes) * 60_000);
		if (n > teamOf(cfg).mergeRetries) {
			failures.delete(teamId);
			tries.delete(teamId);
			tx(store, () => {
				updateTeam(store, teamId, { status: 'needs_you', reason: `写收尾交接时出错：${oneLine(text, 200)}。处理好后点“继续”再写一次` }, at());
				insertMessage(store, teamId, { src: 'dispatcher', dst: 'user', kind: 'notice_user', state: 'logged', plain: `【收尾】工作组 #${teamId} 写收尾交接时出错（已经自动再试了几次）：${oneLine(text, 200)}。处理好后点“继续”`, data: { tray: '工作组收尾出错', trayBody: '写收尾交接时出错，组停下了；点开面板看原因' }, created_at: at() });
			});
		}
	}
}
const failures = new Map<number, number>();

// 工作组分支上已经有这个组提交的交接（相对建组时的主干改过这个文件）：返回内容；没有返回 null
async function committedHandoff(cfg: Config, team: TeamRow): Promise<string | null> {
	const repo = cfg.projects[team.project]!.repo;
	const rel = handoffRel(team.id);
	const changed = await run(cfg.git, ['-C', repo, '-c', 'core.quotepath=false', 'diff', '--quiet', team.start_sha, team.team_branch, '--', rel], {});
	if (changed.code !== 1) return null;
	const r = await run(cfg.git, ['-C', repo, '-c', 'core.quotepath=false', 'show', `${team.team_branch}:${rel}`], {});
	return r.code === 0 && meaningful(r.stdout) ? r.stdout : null;
}

// 提交进项目的交接：本机的绝对路径（组目录、蜂窝根目录、调度器工作目录）换成说法，免得推到 GitHub 时把本机目录结构带出去
export function forRepo(cfg: Config, team: TeamRow, text: string): string {
	const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	let out = text;
	for (const [p, label] of [
		[team.dir, '<组目录>'],
		[teamOf(cfg).root, '<蜂窝根目录>'],
		[cfg.workRoot, '<调度器工作目录>'],
		// 第 5b 步（第 5 步修正结果第六节“forRepo 只换三个已知目录”）：再换项目仓库目录和用户目录（用户目录最后换：它常是别的目录的上层）
		[cfg.projects[team.project]?.repo ?? '', '<项目目录>'],
		[os.homedir(), '<用户目录>'],
	] as const) {
		if (!p || p.length < 4) continue;
		const forms = new Set([p, p.replace(/\\/g, '/'), p.replace(/\//g, '\\')].map((x) => x.replace(/[\\/]+$/, '')));
		for (const f of [...forms].sort((a, b) => b.length - a.length)) out = out.replace(new RegExp(esc(f), 'gi'), label);
	}
	return out;
}

// 在临时副本里只写这一个文件、以 team-lead 的名义提交，再比对旧提交号移动工作组分支（别的改动一概不带）。内容一样就不提交
async function commitHandoff(cfg: Config, team: TeamRow, text: string): Promise<void> {
	const repo = cfg.projects[team.project]!.repo;
	await serial(async () => {
		const tip = (await git(cfg.git, repo, ['rev-parse', '--verify', `${team.team_branch}^{commit}`])).trim();
		const where = await checkedOutAt(cfg.git, repo, team.team_branch);
		if (where) throw new Error(`工作组分支 ${team.team_branch} 正检出在 ${where}，调度器不移动它（不然那边的工作区会乱）。先在那边切走再继续`);
		const tmp = await tempWorktree(cfg, repo, tip, `team${team.id}-handoff`);
		activeMergeTemps.add(tmp);
		try {
			const rel = handoffRel(team.id);
			const file = path.join(tmp, ...rel.split('/'));
			// 比较时不管换行符：git 设了 autocrlf 时，检出来的文件是 CRLF，内容其实一样（以前会去提交一个“没改动”的提交而出错）
			const lf = (s: string) => s.replace(/\r\n/g, '\n');
			const old = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
			if (old != null && lf(old) === lf(text)) return;
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.writeFileSync(file, text, 'utf8');
			// -f：项目的 .gitignore 万一忽略了 docs/ 也照样提交这一个文件
			await git(cfg.git, tmp, ['-c', 'core.quotepath=false', 'add', '-f', '--', rel]);
			// 加进暂存区以后 git 认为没变化（例如只差换行符）：不提交
			if ((await run(cfg.git, ['-C', tmp, '-c', 'core.quotepath=false', 'diff', '--cached', '--quiet', '--', rel], {})).code === 0) return;
			await git(cfg.git, tmp, ['-c', 'user.name=team-lead', '-c', 'user.email=team-lead@dispatcher.local', 'commit', '-m', `工作组 #${team.id} 收尾交接`, '--', rel]);
			const sha = (await git(cfg.git, tmp, ['rev-parse', 'HEAD'])).trim();
			await git(cfg.git, repo, ['update-ref', `refs/heads/${team.team_branch}`, sha, tip]);
		} finally {
			await dropTemp(cfg, repo, tmp);
			activeMergeTemps.delete(tmp);
		}
	});
}

// 最后回复里的 ```markdown 代码块（和取 json 方案同样的取法：取最后一个；块里还有代码块时取到最后一个 ``` 为止）
export function extractMarkdown(text: string): string | null {
	const re = /```(?:markdown|md)[ \t]*\r?\n/gi;
	let start = -1;
	for (const m of text.matchAll(re)) start = (m.index ?? 0) + m[0].length;
	if (start < 0) return null;
	const end = text.lastIndexOf('```');
	if (end < start) return null;
	const body = text.slice(start, end).trim();
	return body || null;
}

const meaningful = (s: string | null | undefined): s is string => Boolean(s && s.replace(/[#>\-\s]/g, '').length >= 20);

export type HandoffContent = { text: string; source: 'leader' | 'reply' | 'machine' | 'existing' };

// saved：收尾时调度器另存的 drop 分支（组员隔间里做到一半的改动），附在交接最后，下一个组长知道去哪找
export function composeHandoff(store: Store, team: TeamRow, why = '', saved: SavedLeftover[] = []): HandoffContent {
	const lead = latestLeadHandoff(store, team.id);
	let text: string | null = lead?.body ?? null;
	let source: HandoffContent['source'] = 'leader';
	if (!meaningful(text)) {
		text = leaderReply(store, team);
		source = 'reply';
	}
	if (!meaningful(text)) return { text: machineHandoff(store, team, why, saved), source: 'machine' };
	let t = text!.replace(/\r\n/g, '\n').trim();
	if (!/^#\s/.test(t)) t = `# 工作组 #${team.id} 交接：${team.title}\n\n${t}`;
	if (t.length > HANDOFF_MAX_CHARS) t = `${t.slice(0, HANDOFF_MAX_CHARS)}\n\n（交接太长，后面截掉了）`;
	if (saved.length) t += `\n\n## 调度器补充：做到一半另存的分支\n${savedLines(saved)}`;
	// 第 5d 步（C.5）：组长没复查的越界记录（组长写的交接里找不准“踩过的坑”那一节，放在最后）
	const audit = handoffAuditSection(store, team.id);
	if (audit) t += `\n\n${audit.trim()}`;
	return { text: `${t}\n`, source };
}

const savedLines = (saved: SavedLeftover[]): string => saved.map((s) => `- ${s.idx} 号座位隔间里没交的改动 → 分支 ${s.branch}`).join('\n');

// 组长最后一轮（写交接那一轮之后的）回复里的 markdown 块
function leaderReply(store: Store, team: TeamRow): string | null {
	if (!team.leader_task_id) return null;
	const req = latestReq(store, team.id);
	const since = req ? req.created_at : team.handoff_at ?? '';
	const atts = store.attemptsFor(team.leader_task_id).filter((a) => String(a.started_at ?? '') >= since);
	for (const a of [...atts].reverse()) {
		const md = extractMarkdown(String(a.final_text ?? ''));
		if (md) return md;
	}
	return null;
}

const DONE_TEXT: Record<string, string> = { merged: '合进了工作组分支', accepted: '验收通过' };

export function handoffCtx(store: Store, team: TeamRow, chatLog: string): HandoffCtx {
	const tasks = teamTasks(store, team.id).filter((t) => t.kind !== 'team-lead');
	const done = tasks.filter((t) => ['merged', 'accepted'].includes(t.status)).map((t) => `${taskLabel(t)}（${DONE_TEXT[t.status]}）`);
	const left = tasks.filter((t) => !['merged', 'accepted'].includes(t.status)).map((t) => `${taskLabel(t)}（${leftText(t)}）`);
	// 第 5d 步（验收 K16）：“第一批活等你批准”是正常流程，不是踩过的坑
	const issues = issuesOf(store, team.id).filter((i) => i.kind !== 'plan_wait');
	return {
		teamId: team.id,
		title: team.title,
		goal: team.goal,
		done,
		left,
		issuesSolved: issues.filter((i) => i.state !== 'open').map((i) => oneLine(i.title, 120)),
		issuesOpen: issues.filter((i) => i.state === 'open').map((i) => oneLine(i.title, 120)),
		timeline: keyTimeline(store, team.id),
		chatLog,
		// v0.4.1：要等用户批的组收尾时不自动合主干（提示词里照实说）
		noMerge: (() => {
			const w = mergeWait(store, team);
			return w ? mergeWaitWhy(w, '用户') : null;
		})(),
	};
}

const leftText = (t: Task): string =>
	t.status === 'cancelled'
		? '取消了'
		: t.status === 'rejected'
			? '驳回了'
			: t.status === 'pooled'
				? '还在任务池里没做'
				: t.status === 'queued'
					? '排着队没做完'
					: ['needs_human', 'failed'].includes(t.status)
						? '卡住了，要人处理'
						: t.status;

// 关键时间线：加活、改需求、冲突、报错、解决、合主干、退回、你的要求（≤60 行，取最近的）
export function keyTimeline(store: Store, teamId: number, max = TIMELINE_MAX): string[] {
	const rows = store.db
		.prepare(
			`select plain, created_at from team_messages where team_id = ? and (
			   kind in ('change', 'conflict', 'error', 'merge_main', 'rollback', 'user_req', 'resolved')
			   or plain like '【加活】%' or plain like '【解决】%' or plain like '【退回】%' or plain like '【合主干】%'
			 ) and dst != 'leader' and json_extract(data, '$.dup_of') is null order by id desc limit ?`,
		)
		.all(teamId, max) as Row[];
	return rows.reverse().map((r) => `${String(r.created_at).slice(5, 16).replace('T', ' ')} ${oneLine(String(r.plain), 160)}`);
}

// 机器版交接最长多少字（和提示词里给组长的要求一样是 3000 字左右；挑错 正确性 7：以前时间线满了能到 1 万多字，
// 新组组长的历史交接只能退成标题清单）。先少放时间线（留最近的），还超就每个清单只留前几条
export const MACHINE_MAX_CHARS = 3500;

// 机器版交接：组长没写时调度器按记录整理（一定会有一份）
export function machineHandoff(store: Store, team: TeamRow, why = '', saved: SavedLeftover[] = []): string {
	const c = handoffCtx(store, team, teamLayout(team.dir).chatLog);
	const list = (xs: string[], max = Infinity) => (xs.length ? [...xs.slice(0, max).map((x) => `- ${x}`), ...(xs.length > max ? [`- ……还有 ${xs.length - max} 条（见组聊记录）`] : [])].join('\n') : '- （没有）');
	const seats = membersOf(store, team.id)
		.filter((m) => m.role === 'member')
		.map((m) => `- ${m.idx} 号（${m.agent}${m.model ? `，${m.model}` : ''}）：做完 ${m.done_count} 件`);
	const left = [...c.left, ...c.issuesOpen.map((x) => `没解决：${x}`)];
	const audit = handoffAuditSection(store, team.id);
	const build = (timeline: string[], max: number) => `# 工作组 #${team.id} 交接：${team.title}

${MACHINE_MARK}${why ? `（${oneLine(why, 120)}）` : ''}

目标：${oneLine(team.goal, 400)}

## 做了什么
${list(c.done, max)}

## 重要决定和理由
- 调度器整理不出来（组长没写）。要看当时怎么定的，读组聊记录：${c.chatLog}

## 踩过的坑和最后怎么解决
${list(c.issuesSolved, max)}
${audit ? `\n${audit}` : ''}
## 没做完 / 以后可以做的
${list(left, max)}${saved.length ? `\n${savedLines(saved)}` : ''}

## 给下一个组长的建议
${seats.slice(0, 12).join('\n') || '- （没有组员记录）'}

## 关键时间线
${list(timeline)}
`;
	let tl = c.timeline;
	let text = build(tl, 30);
	// 时间线从最早的开始去掉（至少留最近 5 条）
	while (text.length > MACHINE_MAX_CHARS && tl.length > 5) {
		tl = tl.slice(Math.max(1, Math.ceil(tl.length / 5)));
		text = build([`（更早的见组聊记录）`, ...tl], 30);
	}
	for (const max of [15, 8, 4]) if (text.length > MACHINE_MAX_CHARS) text = build(tl.length < c.timeline.length ? ['（更早的见组聊记录）', ...tl] : tl, max);
	return text.length > MACHINE_MAX_CHARS + 500 ? `${text.slice(0, MACHINE_MAX_CHARS)}\n\n（太长，后面截掉了，见组聊记录）\n` : text;
}

// ---------- 新组组长第一轮：附上以前的交接 ----------

export type PriorHandoffs = { text: string; teams: number[] } | null;

// 主干上 docs/工作组交接/ 里别的组的交接（按编号倒序）：最近 2 份全文，更早的只给标题和“没做完”一节，总长 ≤8000 字；
// 超了只给标题清单。再附上旧组的组聊记录路径（只读参考）
export async function priorHandoffs(cfg: Config, store: Store, team: TeamRow): Promise<PriorHandoffs> {
	const project = cfg.projects[team.project];
	if (!project) return null;
	const repo = project.repo;
	const ls = await run(cfg.git, ['-C', repo, '-c', 'core.quotepath=false', 'ls-tree', '--name-only', `${project.baseBranch}:${HANDOFF_DIR}`], {});
	const nums = ls.code === 0 ? ls.stdout.split('\n').map((x) => /^(\d+)\.md$/.exec(x.trim())?.[1]).filter((x): x is string => Boolean(x)).map(Number).filter((n) => n !== team.id) : [];
	nums.sort((a, b) => b - a);
	const docs: { n: number; text: string }[] = [];
	for (const n of nums) {
		const r = await run(cfg.git, ['-C', repo, '-c', 'core.quotepath=false', 'show', `${project.baseBranch}:${HANDOFF_DIR}/${n}.md`], {});
		if (r.code === 0 && r.stdout.trim()) docs.push({ n, text: r.stdout.replace(/\r\n/g, '\n').trim() });
	}
	const chats = listTeams(store)
		.filter((t) => t.project === team.project && t.id !== team.id && ['done', 'cancelled'].includes(t.status))
		.map((t) => ({ id: t.id, file: teamLayout(t.dir).chatLog }))
		.filter((x) => fs.existsSync(x.file));
	if (!docs.length && !chats.length) return null;
	const title = (d: { n: number; text: string }) => oneLine(d.text.split('\n')[0].replace(/^#+\s*/, ''), 120) || `工作组 #${d.n}`;
	const leftPart = (text: string) => {
		const m = /^##\s*没做完[^\n]*\n([\s\S]*?)(?=^##\s|$(?![\s\S]))/m.exec(text);
		return m ? m[1].trim() : '';
	};
	// 旧组聊记录只列最近几个组（组很多时这一段自己就能超过上限）
	const chatList = chats.sort((a, b) => b.id - a.id).slice(0, PRIOR_CHATS);
	const chatText = chatList.length ? `\n\n以前的组聊记录（只读参考${chats.length > chatList.length ? `，只列最近 ${chatList.length} 个组` : ''}）：\n${chatList.map((c) => `- #${c.id}：${c.file}`).join('\n')}` : '';
	const room = PRIOR_MAX_CHARS - chatText.length;
	const full = docs.slice(0, 2);
	const older = docs.slice(2, 2 + PRIOR_OLDER);
	const more = docs.length - 2 - older.length;
	const moreLine = more > 0 ? [`（再早的还有 ${more} 份，全文在主干的 ${HANDOFF_DIR}/）`] : [];
	const fullPart = (d: { n: number; text: string }, max: number) => `### 工作组 #${d.n} 的交接（${d.text.length <= max ? '全文' : '太长，截短了'}）\n${shorten(d, max)}`;
	// 按顺序降级（挑错 正确性 7：以前一超就整体退成标题清单，最近 2 份全文也没了）：
	// 1. 最近 2 份全文 + 更早的“没做完”；2. 更早的只给标题；3. 最近 2 份按比例截短（留开头和“没做完”一节）；4. 只给标题清单
	const olderLeft = older.map((d) => `### ${title(d)}（更早的，只列“没做完”）\n${oneLine(leftPart(d.text), 600) || '（没写）'}`);
	const olderTitles = older.length ? [`### 更早的交接（只列标题）\n${older.map((d) => `- ${d.n}.md：${title(d)}`).join('\n')}`] : [];
	const tries: (() => string)[] = [
		() => [...full.map((d) => fullPart(d, Infinity)), ...olderLeft, ...moreLine].join('\n\n'),
		() => [...full.map((d) => fullPart(d, Infinity)), ...olderTitles, ...moreLine].join('\n\n'),
		() => {
			const rest = [...olderTitles, ...moreLine].join('\n\n');
			const each = Math.floor((room - rest.length - 200) / Math.max(1, full.length));
			return each < 600 ? '' : [...full.map((d) => fullPart(d, each)), ...olderTitles, ...moreLine].join('\n\n');
		},
	];
	let text = '';
	let teams: number[] = [];
	for (const t of docs.length ? tries : []) {
		const x = t();
		if (x && x.length <= room) {
			text = x;
			teams = full.map((d) => d.n);
			break;
		}
	}
	if (docs.length && !text) {
		text = `以前的交接（太多太长，只列标题；全文在主干的 ${HANDOFF_DIR}/，需要就自己读，你的目录里就有）：\n${docs.slice(0, 40).map((d) => `- ${d.n}.md：${title(d)}`).join('\n')}`;
		if (text.length > room) text = `${text.slice(0, Math.max(0, room - 20))}\n……`;
	}
	return { text: `${text}${chatText}`.trim(), teams };
}

// 一份交接截短到 max 字：留开头和“没做完”一节（下一个组长最需要的两块）
function shorten(d: { n: number; text: string }, max: number): string {
	if (d.text.length <= max) return d.text;
	const m = /^##\s*没做完[^\n]*\n([\s\S]*?)(?=^##\s|$(?![\s\S]))/m.exec(d.text);
	const left = m ? m[0].trim().slice(0, Math.floor(max / 2)) : '';
	const note = `\n\n……（中间省略，全文在主干的 ${HANDOFF_DIR}/${d.n}.md）\n\n`;
	const head = d.text.slice(0, Math.max(0, max - left.length - note.length));
	return `${head}${note}${left}`.slice(0, max);
}
// 历史交接里“更早的”最多列几份、旧组聊记录最多列几个组
export const PRIOR_OLDER = 8;
export const PRIOR_CHATS = 5;

// ---------- 自动收尾：活全部做完、提醒组长 2 次都没加活 ----------

const allDoneSince = new WeakMap<TeamHub, Map<number, number>>();

export function allDoneTick(hub: TeamHub, team0: TeamRow, now: number): void {
	const { store, cfg } = hub;
	const team = getTeam(store, team0.id);
	if (!team || team.status !== 'running' || team.budget_hold > 0) return;
	const tc = teamOf(cfg);
	let book = allDoneSince.get(hub);
	if (!book) allDoneSince.set(hub, (book = new Map()));
	const tasks = teamTasks(store, team.id).filter((t) => t.kind !== 'team-lead');
	const allDone = tasks.length > 0 && tasks.every((t) => ENDED.includes(t.status)) && !tasks.some((t) => hub.runner.active.has(t.id));
	if (!allDone || membersBusy(hub, team)) {
		book.delete(team.id);
		return;
	}
	if (!book.has(team.id)) book.set(team.id, now);
	if (now - book.get(team.id)! < tc.allDoneWaitSeconds * 1000) return;
	// 最近一次加活以后发过几次“都做完了”、组长处理过几次
	const lastAdd = tasks.reduce((a, t) => (t.created_at > a ? t.created_at : a), '');
	const sent = store.db.prepare(`select id, state, created_at from team_messages where team_id = ? and kind = 'all_done' and created_at >= ? order by id`).all(team.id, lastAdd) as Row[];
	const at = iso(now);
	const pending = sent.some((r) => ['new', 'delivered'].includes(String(r.state)));
	if (pending) return;
	if (tc.allDoneWakes > 0 && sent.length >= tc.allDoneWakes) {
		tx(store, () => {
			const cur = getTeam(store, team.id);
			if (!cur || cur.status !== 'running') return;
			updateTeam(store, team.id, { status: 'wrapping', reason: `活都做完了，提醒了组长 ${sent.length} 次它都没加新活：调度器自动收尾` }, at);
			insertMessage(store, team.id, { src: 'dispatcher', dst: 'all', kind: 'wrap', state: 'logged', plain: `【收尾】活都做完了，提醒了组长 ${sent.length} 次它都没加新活：调度器自动收尾（${mergeWait(store, cur) ? '组长写完交接、提交进工作组分支后组就完成了；不自动合主干，等你决定' : '组长写完交接后合进主干，组就完成了'}）`, created_at: at });
		});
		return;
	}
	if (tc.allDoneWakes <= 0 && sent.length) return;
	insertMessage(store, team.id, {
		src: 'dispatcher',
		dst: 'leader',
		kind: 'all_done',
		state: 'new',
		plain: `【没活了】任务池里的 ${tasks.length} 件活都结束了，组员都空着。还要做什么就 add；确实没有了就 wrap 收尾${tc.allDoneWakes > 0 ? `（提醒 ${tc.allDoneWakes} 次都没加活，调度器会自动收尾）` : ''}`,
		created_at: at,
	});
}
