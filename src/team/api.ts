// 工作组的面板接口 / 命令行共用的处理函数（架构第 19 节；第 4 步补全了面板“工作组”页要的数据和操作）。
// 只写数据库：面板和命令行可能是别的进程，真正的执行（代跑命令、叫醒组长、写收件箱）由持有运行锁的调度器做
import fs from 'node:fs';
import path from 'node:path';
import type { Config } from '../config.ts';
import type { Store, Task } from '../db.ts';
import { closeLeaderHoldsOnResume, finishTeamAudit } from './audit-team.ts';
import { markSeen } from '../audit-records.ts';
import { auditList, teamHoldCards, waitingForUser } from '../audit-view.ts';
import { localToolLabels, switchesOf, switchUseful } from '../caps.ts';
import { liveClaims } from './claims.ts';
import type { CmdCtx } from './commands.ts';
import type { NewTeam } from './create.ts';
import { approveTeamPlan, createTeam, pendingPlan, poolLines, TeamInputError } from './create.ts';
import { teamLayout } from './dirs.ts';
import { statusText, USER_COMMANDS } from './leader.ts';
import { mergeWait, rolledBackLatest, tagName, waitingUserMerges } from './main-merge.ts';
import { checkToolsDir, PermError, runDir, userDecide } from './perms.ts';
import type { Decision } from './perms.ts';
import { agentLabel, MEMBER_STATE_LABEL, oneLine, partyLabel, REQUEST_KIND_LABEL, safeText, seatLabel, seatShort } from './plain.ts';
import { remergeItem } from './pool.ts';
import type { IssueRow, MemberRow, MessageRow, ReleaseRow, TeamRow } from './store.ts';
import { closeIssues, getMessage, getTeam, insertMessage, issuesOf, listTeams, markDup, membersOf, messagesOf, openAsks, releasesOf, seeNotices, setMessageData, setMessageState, teamTasks, tx, unfinishedReleases, updateMember, updateTeam } from './store.ts';
import type { QuotaSource } from './views.ts';
import { seatQuota } from './views.ts';
import { addBudget, addLabel, BUDGET_WARN, BudgetError, budgetRatio, fullSide, seatLimitText, spendText, teamSpend, TOKENS_PER_USD, wan } from './budget.ts';
import { handoffRel } from './handoff.ts';
import type { RecycleFn } from './team-cleanup.ts';
import { canCleanup, CleanupError, cleanupTargets, cleanupTeam, deleteDropBranches, dropBranchInfo } from './team-cleanup.ts';

// 每一轮都按量扣钱的代理
const PAY_PER_USE_AGENTS = ['claude-api'];

export class TeamApiError extends Error {
	status: number;
	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

const statusOf = (code: string): number => (code === 'NOT_FOUND' ? 404 : code === 'ENV' ? 500 : 400);
function wrapErr(e: unknown): never {
	if (e instanceof TeamInputError || e instanceof PermError) throw new TeamApiError(statusOf(e.code), e.message);
	throw e;
}

export function listTeamsView(store: Store) {
	return listTeams(store).map((t) => ({
		id: t.id,
		project: t.project,
		title: t.title,
		status: t.status,
		statusText: teamStatusText(store, t),
		reason: t.reason,
		seats: membersOf(store, t.id).filter((m) => m.role === 'member').length,
		// 等你处理：2 级申请、等你批的第一批活、给你的问题清单（第 4 步：同一个申请既有问题又有申请的只算一次）
		needsYou: needsYouCount(store, t.id),
		progress: progressOf(store, t.id),
		created_at: t.created_at,
		finished_at: (t as TeamRow & { finished_at?: string | null }).finished_at ?? null,
	}));
}

// 等你批的申请给你看的全部细节（第 26A 节：批准的地方显示整条命令）：要运行的整条命令、在哪个文件夹运行、要注意的地方
export type PendingDetail = { id: number; who: string; kind: string; what: string; cmd: string | null; dir: string | null; paths: string[]; warn: string[] };

export function pendingDetail(cfg: Config, store: Store, m: MessageRow): PendingDetail {
	const d = m.data ?? {};
	const members = membersOf(store, m.team_id);
	const seat = members.find((x) => `member:${x.idx}` === m.src) ?? null;
	const cmd = typeof d.cmd === 'string' ? d.cmd : null;
	const tools = d.target === 'tools';
	const toolsBad = cmd && tools ? checkToolsDir(cfg) : null;
	// 给你看的都过一遍 safeText（第 4 步挑错）：看不见的控制字符换成 \x1b、\u202e 这种写法，显示的和实际运行的对得上
	return {
		id: m.id,
		who: seat ? seatShort(seat) : safeText(m.src),
		kind: safeText(String(d.kind ?? '')),
		what: REQUEST_KIND_LABEL[String(d.kind ?? '')] ?? safeText(String(d.kind ?? '')),
		cmd: cmd == null ? null : safeText(cmd),
		dir: cmd ? `${tools ? '共用工具文件夹' : '组员隔间'} ${runDir(cfg, m, seat) ?? '（找不到）'}` : null,
		paths: Array.isArray(d.paths) ? (d.paths as unknown[]).map((x) => safeText(String(x))) : [],
		warn: [...(Array.isArray(d.warn) ? (d.warn as unknown[]).map((x) => safeText(String(x))) : []), ...(toolsBad ? [`${toolsBad}，批准了也不会运行`] : [])],
	};
}

// 给你看的几行（命令行 team show / team approve 用）
export function pendingText(p: PendingDetail): string {
	return [
		`R${p.id} ${p.who}申请${p.what}`,
		...(p.cmd ? [`  要运行的整条命令：${p.cmd}`, `  在哪里运行：${p.dir}`] : []),
		...(p.paths.length ? [`  路径：${p.paths.join('、')}`] : []),
		...p.warn.map((w) => `  注意：${w}`),
	].join('\n');
}

export async function newTeam(cfg: Config, store: Store, body: Record<string, unknown>): Promise<{ id: number; message: string }> {
	const seat = (v: unknown) => {
		const o = (v ?? {}) as Record<string, unknown>;
		return { agent: String(o.agent ?? ''), model: o.model == null ? null : String(o.model), effort: o.effort == null ? null : String(o.effort) };
	};
	const input: NewTeam = {
		project: String(body.project ?? ''),
		title: String(body.title ?? ''),
		goal: String(body.goal ?? ''),
		allow: Array.isArray(body.allow) ? body.allow.map(String) : [],
		leader: seat(body.leader),
		members: Array.isArray(body.members) ? body.members.map(seat) : undefined,
		review: body.review === undefined ? undefined : Boolean(body.review),
		autoMergeMain: body.autoMergeMain === undefined ? undefined : Boolean(body.autoMergeMain),
		approveFirst: Boolean(body.approveFirst),
		budgetUsd: body.budgetUsd === undefined ? undefined : body.budgetUsd === null ? null : Number(body.budgetUsd),
		budgetTokens: body.budgetTokens === undefined ? undefined : body.budgetTokens === null ? null : Number(body.budgetTokens),
		// 第 5d 步：联网查资料 / 本机工具两个开关（默认关，建组后不能改）
		netRead: body.netRead === true,
		localTools: body.localTools === true,
	};
	try {
		const r = await createTeam(cfg, store, input);
		return { id: r.teamId, message: `已建工作组 #${r.teamId}，组长会先拆第一批活（文件夹 ${r.dir}）` };
	} catch (e) {
		return wrapErr(e);
	}
}

// 你批 2 级申请（也能批 1 级的：替组长批）。decision = grant / deny / done
export function decideAsUser(cfg: Config, store: Store, teamId: number, msgId: number, decision: string, note?: string): string {
	if (!['grant', 'deny', 'done'].includes(decision)) throw new TeamApiError(400, 'decision 只能是 grant（批准）、deny（拒绝）、done（我已经自己处理了）');
	const m = getMessage(store, msgId);
	if (!m || m.team_id !== teamId || m.kind !== 'request') throw new TeamApiError(404, `工作组 #${teamId} 没有申请 R${msgId}`);
	try {
		return userDecide(store, cfg, teamId, msgId, decision as Decision, note);
	} catch (e) {
		return wrapErr(e);
	}
}

// 你批准组长的第一批活（approve_first 的组）
export async function approveFirstBatch(cfg: Config, store: Store, teamId: number): Promise<string> {
	const team = getTeam(store, teamId);
	if (!team) throw new TeamApiError(404, `没有工作组 #${teamId}`);
	const plan = pendingPlan(store, team);
	if (!plan) throw new TeamApiError(400, '这个组没有等你批准的第一批活');
	try {
		const ids = await approveTeamPlan(cfg, store, teamId, plan, 'user');
		closeIssues(store, teamId, { kinds: ['plan_wait'], ref: 'plan', at: new Date().toISOString() });
		return `已批准第一批 ${ids.length} 件活，进了任务池`;
	} catch (e) {
		return wrapErr(e);
	}
}

// ---------- 合主干、退回、只重新合、继续（第 3b 步；只有你能退回） ----------
// 合主干和退回要动 git，由持有运行锁的调度器做：这里只写一条请求（team_messages，kind = merge_main / rollback_req，
// state = pending），返回请求的消息号；做完后结果写回那条消息（requestResult 读）

function userRequest(store: Store, teamId: number, kind: 'merge_main' | 'rollback_req', body: string | null, data: Record<string, unknown>, plain: string): number {
	const team = getTeam(store, teamId);
	if (!team) throw new TeamApiError(404, `没有工作组 #${teamId}`);
	// 组结束了也能退回（一键退回是你的安全网，组收尾 / 取消以后最可能用到）；合主干只在组还在时做。
	// 第 5b 步（冒烟 K6）：完成了的组，收尾交接因为你退回过而留在工作组分支里没合的，你还能自己合
	if (kind === 'merge_main' && (team.status === 'cancelled' || (team.status === 'done' && !doneUnmerged(store, teamId))))
		throw new TeamApiError(400, `工作组 #${teamId} 已经结束（${TEAM_STATUS_LABEL[team.status]}），调度器不再替它合主干`);
	return tx(store, () => {
		const now = Date.now();
		// 第 5b 步（冒烟 K6）：组长那条“等你批”的合主干：你自己合 = 就当批准了；你要退回 = 那条作废、告诉组长
		const told: number[] = [];
		for (const wid of waitingUserMerges(store, teamId)) {
			const w = getMessage(store, wid)!;
			const approved = kind === 'merge_main';
			setMessageData(store, wid, { ...(w.data ?? {}), decision: approved ? 'approve' : 'superseded', result: approved ? '用户自己发了合主干（就当批准了）' : '用户要退回，这条等批的合主干请求作废了', code: approved ? 'OK' : 'SUPERSEDED' });
			setMessageState(store, wid, 'done', new Date(now).toISOString());
			told.push(insertMessage(store, teamId, { src: 'dispatcher', dst: 'leader', kind: 'system', state: 'logged', plain: approved ? '【合主干】用户批准了合主干（或者自己发了合主干），组长那条等批的请求就算批准了，调度器去合' : '【合主干】用户要退回上一版，组长那条等批的合主干请求作废了', created_at: new Date(now).toISOString() }));
		}
		const busy = store.db.prepare(`select id from team_messages where team_id = ? and kind in ('merge_main', 'rollback_req') and state = 'pending' and dst = 'dispatcher' order by id limit 1`).get(teamId) as { id: number } | undefined;
		if (busy) {
			const m = getMessage(store, Number(busy.id));
			const d = m?.data ?? {};
			const retryAt = typeof d.retry_at === 'string' ? Date.parse(d.retry_at) : 0;
			// 你要退回、挡在前面的是组长那条“git 出错、等几分钟再试”的合主干（现在没在做）：作废它，先退回（组长之后可以再要求合）
			if (kind === 'rollback_req' && m?.kind === 'merge_main' && m.src !== 'user' && typeof d.attempt_release !== 'number' && retryAt > now + 5_000) {
				setMessageData(store, m.id, { ...d, retry_at: null, result: '用户要退回，这条等着再试的合主干请求作废了', code: 'SUPERSEDED' });
				setMessageState(store, m.id, 'done', new Date(now).toISOString());
				insertMessage(store, teamId, { src: 'dispatcher', dst: 'leader', kind: 'system', state: 'new', plain: '【合主干】用户要退回上一版，你那条等着再试的合主干请求作废了。退回做完以后组会暂停；继续后再决定要不要合', created_at: new Date(now).toISOString() });
			} else throw new TeamApiError(409, `上一次合主干 / 退回的请求（消息 ${busy.id}）还在处理，等它有结果再说`);
		}
		const id = insertMessage(store, teamId, { src: 'user', dst: 'dispatcher', kind, state: 'pending', body, data, plain, created_at: new Date(now).toISOString() });
		// 告诉组长的那几条和你这条请求是同一件事：时间线“全部”里只显示你这条（第 5b 步挑错 面板 6）
		for (const x of told) markDup(store, x, id);
		return id;
	});
}

// 第 5b 步（冒烟 K6）：组长那条“等你批”的合主干（你退回过以后，组长的 merge-main 不自动做）。
// approve = 批准：调度器替你发一条你自己的合主干请求（照样先复检、打包备份、打标签）；不批：那条作废，告诉组长（会叫醒它）
export function decideWaitingMerge(store: Store, teamId: number, msgId: number, approve: boolean, reason: string | null = null): { id: number | null; message: string } {
	const m = getMessage(store, msgId);
	if (!m || m.team_id !== teamId || m.kind !== 'merge_main' || m.dst !== 'user') throw new TeamApiError(404, `工作组 #${teamId} 没有等你批的合主干请求 ${msgId}`);
	if (m.state !== 'pending') throw new TeamApiError(409, '这条合主干请求已经处理过了');
	const team = getTeam(store, teamId);
	// 完成 / 取消了的组：等批的请求在结束时已经作废；万一还挂着也不再处理（组长不会再醒，第 5b 步挑错 面板 4）
	if (team && ENDED_TEAM.includes(team.status)) throw new TeamApiError(409, `工作组 #${teamId} 已经结束，这条等批的合主干不再处理${team.status === 'done' && doneUnmerged(store, teamId) ? '；要合就点工作组页上的“合主干”' : ''}`);
	if (approve) {
		// 这一步在 userRequest 的事务里把这条标成“批准了”，同时发你的合主干请求（失败就都不改）
		const r = requestMergeMain(store, teamId, m.body ?? null);
		return { id: r.id, message: `批准了：${r.message}` };
	}
	const at = new Date().toISOString();
	const n = typeof m.data?.rolled === 'number' ? m.data.rolled : null;
	// v0.4.1：建组时没勾“组长可以自己合主干”转来的（不是因为退回）：不提“退回过的内容”
	const rolledText = n ? `（用户退回过第 ${n} 版）` : m.data?.manual ? '（建组时用户没让组长自己合主干）' : '';
	const rolledTail = m.data?.manual ? '要合就按用户的意思改好' : '退回过的内容不要原样再合；要合就先按用户的意思改好';
	// 第 5b 步挑错（面板 2）：“不合”可以写一句原因（不写也行），原样转给组长
	const why = (reason ?? '').trim().slice(0, 2000);
	tx(store, () => {
		setMessageData(store, msgId, { ...(m.data ?? {}), decision: 'deny', result: why ? `用户没批准：${oneLine(why, 200)}` : '用户没批准', code: 'DENIED' });
		setMessageState(store, msgId, 'done', at);
		// 调度器转告（不是你亲口说的话，第 5b 步挑错 面板 6）；时间线“全部”里和那条等批的请求合成一条
		const toLeader = insertMessage(store, teamId, {
			src: 'dispatcher',
			dst: 'leader',
			kind: 'system',
			state: 'new',
			body: why || null,
			plain: `【合主干】用户没批准这次合主干${rolledText}：主干没动。${why ? `用户说：${oneLine(why, 300)}。` : '用户没写原因。'}${rolledTail}，用 notify 跟用户说清楚改了什么，再 merge-main`,
			created_at: at,
		});
		markDup(store, toLeader, msgId);
	});
	return { id: null, message: '没批准：主干没动，告诉了组长（组长会按你的意思改好再来问你）' };
}

// 同一件事给你和给组长 / 全组各写了一条（dupOf 指向给你的那条）：两条都在这次的列表里时只留给你的那条（第 5b 步，冒烟 K3）。
// 命令行 team show 用它；面板 ui/app.js 的 drawTimeline 是同一个规则（浏览器里另写一份，测试里两边都测）
export function hideDups<T extends { id: number; dupOf: number | null }>(list: T[]): T[] {
	const shown = new Set(list.map((m) => m.id));
	return list.filter((m) => !(m.dupOf != null && shown.has(m.dupOf)));
}

// 收尾时调度器自己发的合主干拿到 WAIT_USER：没有转成等批卡片，交接留在工作组分支里（第 5b 步挑错 面板 5）
// v0.4.1：建组时没勾“组长可以自己合主干”（data.wait = 'manual'）的另写一句
const HANDOFF_WAIT_TEXT = '你退回过一版：收尾时不自动合主干，交接留在工作组分支里；要合就点“合主干”（主干没动）';
const HANDOFF_WAIT_MANUAL = '建组时你没让组长自己合主干：收尾时不自动合主干，交接留在工作组分支里；要合就点“合主干”（主干没动）';
const WAIT_USER_MANUAL = '建组时你没让组长自己合主干：组长要的这次合主干没有自动做，转成了红框里等你批的卡片（主干没动）';
const waitUserText = (d: Record<string, unknown>): string => (d.by === 'handoff' ? (d.wait === 'manual' ? HANDOFF_WAIT_MANUAL : HANDOFF_WAIT_TEXT) : d.wait === 'manual' ? WAIT_USER_MANUAL : RESULT_CODE_LABEL.WAIT_USER);

// 等批卡片上“这次要合的是什么”（第 5b 步挑错 面板 2）：你退回过 → 退回以后做完、合进工作组分支的活；
// 建组时没让组长自己合（v0.4.1）→ 上次合进主干以后（没合过就是建组以来）做完的活。空 = 那之后组员没有新做完的活
function sinceRollback(store: Store, teamId: number, manual = false): string[] {
	const rel = rolledBackLatest(store, teamId);
	let after: string;
	if (rel && !manual) after = rel.updated_at;
	else if (manual) after = [...releasesOf(store, teamId)].reverse().find((r) => r.state === 'done')?.updated_at ?? '';
	else return [];
	return teamTasks(store, teamId)
		.filter((t) => t.kind !== 'team-lead' && ['merged', 'accepted'].includes(t.status) && t.updated_at > after)
		.slice(0, 8)
		.map((t) => `#${t.id} ${oneLine(t.title, 60)}`);
}
// 等批卡片上“批了会怎样、不批会怎样”（最要紧的后果写在卡片正文，不只藏在确认框里）
const mergeWaitHint = (n: number | null, manual = false): string =>
	manual
		? '批准：调度器先在临时副本里合并、跑全部验收、打包备份、打标签，都过了才更新主干。不合：主干不动，组长会收到通知，按你的意思改好后再来问你'
		: `批准：调度器先在临时副本里合并、跑全部验收、打包备份、打标签，都过了才更新主干——你退回的第 ${n ?? '?'} 版内容会一起回到主干（组长改过的地方按改过的）。不合：主干保持退回后的样子，组长会收到通知，按你的意思改好后再来问你`;

// 完成了的组：收尾交接因为你退回过而没合进主干（finishTeam 记了 data.unmerged），之后也还没有哪一版合进去
export function doneUnmerged(store: Store, teamId: number): boolean {
	const w = store.db.prepare(`select created_at from team_messages where team_id = ? and kind = 'wrap' and json_extract(data, '$.unmerged') = 1 order by id desc limit 1`).get(teamId) as { created_at: string } | undefined;
	if (!w) return false;
	return !store.db.prepare(`select 1 from team_releases where team_id = ? and state = 'done' and updated_at >= ? limit 1`).get(teamId, w.created_at);
}

// 你自己把工作组分支合进主干（不受组长那几个上限限制：你看过了）。照样先复检、打包备份、打标签
export function requestMergeMain(store: Store, teamId: number, note: string | null): { id: number; message: string } {
	const id = userRequest(store, teamId, 'merge_main', note?.trim() || null, { by: 'user', tries: 0 }, `【合主干】用户要把工作组分支合进项目主干${note?.trim() ? `：${note.trim().slice(0, 80)}` : ''}`);
	return { id, message: '已交给调度器：在临时副本里合并、跑全部验收、打包备份、打标签后再更新主干' };
}

// 一键退回上一版（只有你能做）。confirm = 退回后验收没过也要退。
// release = 你确认时看到的“要退的那一版”的版本号（第 4 步挑错）：确认框开着时组长又合进一版的话，
// 调度器不会去退那个你没看过的新版本，而是回 STALE 让你重新确认。不写 = 退最近一版（老的调用方式）
export function requestRollback(store: Store, teamId: number, confirm: boolean, release: number | null = null): { id: number; message: string } {
	const n = release != null && Number.isInteger(release) && release > 0 ? release : null;
	const id = userRequest(store, teamId, 'rollback_req', null, { by: 'user', confirm, ...(n ? { expect: n } : {}) }, `【退回】用户要退回${n ? `第 ${n} 版` : '最近合进主干的一版'}${confirm ? '（验收没过也退）' : ''}`);
	return { id, message: `已交给调度器：先打标签记下现在的主干，再用反向提交退回${n ? `第 ${n} 版` : '最近一版'}（不删提交、不改写历史）` };
}

// 现在能退回的那一版（最近合进主干、还没退回的）；没有就 null
export function rollbackTarget(store: Store, teamId: number): ReleaseRow | null {
	return [...releasesOf(store, teamId)].reverse().find((r) => r.state === 'done' && r.merge_sha) ?? null;
}

// 请求的结果：done = 调度器做完了（不管成没成）
export function requestResult(store: Store, msgId: number): { done: boolean; ok: boolean; code: string | null; text: string | null; report: string | null } {
	const m = getMessage(store, msgId);
	if (!m) throw new TeamApiError(404, `没有消息 ${msgId}`);
	const d = m.data ?? {};
	return { done: m.state === 'done', ok: d.code === 'OK', code: typeof d.code === 'string' ? d.code : null, text: typeof d.result === 'string' ? d.result : null, report: typeof d.report === 'string' ? d.report : null };
}

// 合进工作组分支时 git 出错停下的活：只重新合一次（不跑 AI）
export function remergeAsUser(store: Store, teamId: number, taskId: number): string {
	const team = getTeam(store, teamId);
	if (!team) throw new TeamApiError(404, `没有工作组 #${teamId}`);
	// 结束的组不再合进工作组分支（第 4 步挑错：改回“做完了”以后没人接着合，会一直卡着）
	if (ENDED_TEAM.includes(team.status)) throw new TeamApiError(400, `工作组 #${teamId} 已经结束（${TEAM_STATUS_LABEL[team.status]}），不再合进工作组分支；这件活的改动在它自己的分支上，没有丢`);
	try {
		return tx(store, () => {
			const text = remergeItem(store, team, taskId, 'user', new Date().toISOString());
			insertMessage(store, teamId, { src: 'user', dst: 'all', kind: 'system', state: 'logged', task_id: taskId, plain: `【合并】用户让调度器把 #${taskId} 再合一次（不跑 AI）`, created_at: new Date().toISOString() });
			return text;
		});
	} catch (e) {
		return wrapErr(e);
	}
}

// 暂停的组（例如你退回了一版）继续：组长下次被叫醒时会看到“用户退回了第几版”。
// 第 4 步挑错：“停下了，要你处理”（needs_you：组长连续出错、一小时被叫醒太多次、转信连续出错、重启时发现异常等）
// 以前没有任何办法让它接着干，只能取消。现在也能继续：组长那件活从“停下要人看”放回去，
// 第一批活还没定的重新拆活；“一小时叫醒太多次”从你点继续的这一刻重新数（wake.ts 看 data.resumed）
export function resumeTeam(store: Store, teamId: number): string {
	const at = new Date().toISOString();
	return tx(store, () => {
		// 在事务里查状态（第 4 步挑错：命令行和调度器是两个进程，先查后改中间可能被改掉）
		const team = getTeam(store, teamId);
		if (!team) throw new TeamApiError(404, `没有工作组 #${teamId}`);
		if (team.status === 'needs_you') {
			if (!team.start_sha) throw new TeamApiError(400, `工作组 #${teamId} 建组时准备文件夹 / 分支就失败了（原因见状态旁边），这种组没法直接继续：处理好原因后取消这个组、重新建一个`);
			// 第 5d 步（D.7）：组长还有等你放行的命令：按“不行”处理（告诉组长、记录关掉）
			closeLeaderHoldsOnResume(store, teamId, at);
			const lt = team.leader_task_id ? store.getTask(team.leader_task_id) : null;
			const items = teamTasks(store, teamId).filter((t) => t.kind !== 'team-lead').length;
			const plan = lt?.plan_json ? (JSON.parse(lt.plan_json) as { created?: unknown }) : null;
			// 第一批活还没定：回到“组长在拆第一批活”；方案交了、等你批的：回到等你批
			const forming = items === 0 && !plan?.created;
			const redo = forming && !plan;
			if (lt && ['needs_human', 'failed'].includes(lt.status)) store.updateTask(lt.id, { status: redo ? 'queued' : 'split', reason: redo ? '用户让组长重新拆第一批活' : '用户让工作组继续：有事会再叫醒组长' });
			// 收尾时停下的（写交接 / 合主干出错、组长停下）：回到收尾，不回到“在干活”（第 5 步）
			const wrapping = !forming && Boolean(store.db.prepare(`select 1 from team_messages where team_id = ? and kind = 'wrap' limit 1`).get(teamId));
			updateTeam(store, teamId, { status: forming ? 'forming' : wrapping ? 'wrapping' : 'running', reason: null }, at);
			insertMessage(store, teamId, { src: 'user', dst: 'all', kind: 'system', state: 'logged', data: { resumed: true }, plain: `【系统】用户看过了“${oneLine(team.reason ?? '停下了', 80)}”，让工作组继续${redo ? '：组长重新拆第一批活' : ''}`, created_at: at });
			return `工作组 #${teamId} 继续了${redo ? '（组长重新拆第一批活）' : '（有事会叫醒组长）'}。如果马上又停下，看停下的原因，可能要先处理那件事`;
		}
		if (team.status !== 'paused') throw new TeamApiError(400, `工作组 #${teamId} 现在是“${TEAM_STATUS_LABEL[team.status] ?? team.status}”，只有暂停了、或停下等你处理的组能继续`);
		updateTeam(store, teamId, { status: 'running', reason: null }, at);
		// 退回时“工作组先暂停了，要继续就点继续”的卡片：继续了，收起来（第 5b 步挑错 面板 8）
		seeNotices(store, teamId, 'rollback', at);
		insertMessage(store, teamId, { src: 'user', dst: 'all', kind: 'system', state: 'logged', data: { resumed: true }, plain: '【系统】用户让工作组继续了', created_at: at });
		return `工作组 #${teamId} 继续了`;
	});
}

// ---------- 第 4 步：面板“工作组”页要的数据 ----------
// 所有 AI 写的内容（组员 / 组长的话、任务标题、问题、报告）都原样当文字返回，页面一律按纯文本显示，不当 HTML

const ENDED_TEAM = ['done', 'cancelled'];

export const TEAM_STATUS_LABEL: Record<string, string> = {
	forming: '组长在拆第一批活',
	running: '在干活',
	paused: '暂停了（不派新活、不叫醒组长）',
	budget: '预算用完了，不派新活（加了预算自动恢复）',
	needs_you: '停下了，要你处理',
	wrapping: '在收尾（不派新活，等手上的做完，然后组长写交接、合进主干）',
	done: '结束了',
	cancelled: '取消了',
};

// v0.4.1：要等你批的组（退回过 / 建组时没勾“组长可以自己合主干”）收尾时不自动合主干，状态说明跟着改
export function teamStatusText(store: Store, team: TeamRow): string {
	if (team.status === 'wrapping' && mergeWait(store, team)) return '在收尾（不派新活，等手上的做完，然后组长写交接；不自动合主干，等你决定）';
	return TEAM_STATUS_LABEL[team.status] ?? team.status;
}

export const TASK_STATUS_LABEL: Record<string, string> = {
	pooled: '在任务池里排队',
	queued: '派给了组员，等开工',
	running: '在做',
	gating: '在跑验收',
	reviewing: '在复核',
	passed: '做完了，正在合进工作组分支',
	merged: '已合进工作组分支',
	accepted: '已接受',
	needs_human: '停下了，要人看',
	failed: '没做成',
	cancelled: '取消了',
	rejected: '驳回了',
	split: '组长在工作',
};

// 合主干 / 退回请求的结果代码 → 大白话（第 3b 步修正结果第六节第 3 条：TAGS / PARTIAL / INTERRUPTED / SUPERSEDED 也要有）
export const RESULT_CODE_LABEL: Record<string, string> = {
	OK: '做成了',
	PARTIAL: '主干那一步已经做了，只差收尾（打标签 / 写记录）；调度器会隔几分钟自动接着补，补完之前这个组不再合主干 / 退回',
	INTERRUPTED: '做到一半调度器被关掉了；重启后按当时的记录收了尾，结果见下面一行的说明',
	STALE: '没有退：你确认的那一版已经不是最新的了（确认框开着时组长又合进了一版）。看过新的那一版再决定要不要退',
	SUPERSEDED: '这条等着再试（或者等你批）的合主干请求被你后来的退回顶掉，作废了',
	// 第 5b 步（冒烟 K6）
	WAIT_USER: '你退回过一版：组长要的这次合主干没有自动做，转成了红框里等你批的卡片（主干没动）',
	DENIED: '你没批准这次合主干，主干没动（已经告诉组长）',
	TAGS: '仓库里已经有同名的标签（多半是以前的调度器数据库留下的），调度器不改别人的标签，这一版没有合',
	CONFIRM: '退回以后验收没通过，还没退。看过报告确定仍要退回，就点上面红框里的“看过了，仍要退回”；红框点了“不退了”会收起，之后想退就重新点“退回上一版”',
	CONFLICT: '有冲突，主干没有被改动',
	GATES: '放在一起后验收没通过，主干没有被改动',
	HUMAN: '验收要求人工确认，主干没有被改动',
	GIT: 'git 出错（不是冲突）',
	LIMIT: '超过了设置里组长自己合主干的上限（大小 / 次数 / 间隔），要你来合或者拆小',
	NOTHING: '没有可做的（没有新东西可合，或者没有可以退回的版本）',
	BUSY: '上一次合主干 / 退回还没走完',
	BAD_ARGS: '请求不对，没做',
	NOT_FOUND: '找不到这个组',
	// 第 5c 步（冒烟 K9）：组长的 add / assign / member 在组还在拆第一批活时不收
	FORMING: '工作组还在拆第一批活：组长这时加活 / 派活 / 改座位不收，活和组员要写进第一批方案，批准后才生效',
};

export const RELEASE_STATE_LABEL: Record<string, string> = {
	preparing: '在准备：临时副本里合并、跑全部验收',
	zipped: '验收过了、备份包打好了，正在更新主干',
	advanced: '主干已经更新，正在收尾（打标签、写记录）',
	done: '已合进主干',
	failed: '没合成（主干没动；这个版本号作废，下次用下一个号）',
	rolling_back: '正在退回',
	rolled_back: '已退回（主干加了反向提交，原来的提交还在）',
};

// 版本号的意思（第 3b 步修正结果第六节第 4 条：要写明）
export const RELEASE_NOTE = '版本号（v1、v2…）是“第几次尝试合主干”，不是“第几个合进去的版本”：没合成的那次也占一个号，所以可能看到 v1 没合成、v2 合进去了。';

export const ISSUE_KIND_LABEL: Record<string, string> = {
	plan_wait: '第一批活等你批准',
	perm_wait: '申请等批准',
	env: '命令要你处理',
	merge_error: '合并时 git 出错',
	merge_conflict: '合并要确认 / 有冲突',
	audit_block: '被调度器审计拦下',
	ask_unanswered: '组长没回答的问题',
	claim_conflict: '两个组员要改同一个文件',
	gate_fail: '验收没过',
	agent_error: 'AI 出错',
	quota_stop: '额度用完停下，等改派',
};

// 红框卡片上“看完以后怎么办”的一句话（第 4 步挑错：只点“关掉提醒”不等于处理好了）
export const ISSUE_HINT: Record<string, string> = {
	env: '多半是项目环境的问题（准备命令、依赖、工具）：修好以后在任务池里叫停这件活、写“环境修好了，接着做”。',
	merge_error: 'git 自己出错（不是冲突）：常见原因是文件被别的程序占着、仓库里有残留的锁文件。处理好以后点“只重新合一次”；版本合主干出错的，处理好后点“合主干”。',
	merge_conflict: '先点“看 #号”看报告；确认没问题就点“只重新合一次”，有问题就在任务池里叫停这件活、写清楚怎么改。',
	// 第 5d 步（E 节）：现在只剩“禁止”的（付费生图）和辅助运行会这样终止；组员的高危改成等组长放行，不再开这种问题
	audit_block: '这件活被终止了，组长会处理（让它换做法接着做或取消）；你看一眼知道发生了什么就行。觉得这个组员不可信，可以在座位上点停用。',
	gate_fail: '验收没过：点“看 #号”看哪项没过，一般交给组长派人改就行。',
	agent_error: 'AI 这一轮没正常结束：调度器会自动重试；一直不行就看日志，必要时取消这件活。',
	claim_conflict: '两个组员要改同一个文件：一般由组长判给谁，你也可以在“给工作组提要求”里告诉组长。',
	quota_stop: '这个组员额度用完了，组长会改派给别人；不用你做什么，除非想换模型。',
};
// 时间线过滤：按开头的【标签】分类
const TAG_CATS: Record<string, string[]> = {
	提问: ['qa'],
	回答: ['qa'],
	权限: ['perm'],
	等你批: ['perm', 'you'],
	等你看: ['you'],
	报错: ['error'],
	冲突: ['conflict'],
	加活: ['work'],
	派活: ['work'],
	改需求: ['work'],
	叫停: ['work'],
	取消: ['work'],
	合并: ['merge'],
	合主干: ['merge'],
	退回: ['merge'],
	分支: ['merge'],
	标签: ['merge'],
	额度中断: ['error'],
	通知: ['you'],
	// 第 5d 步：审计分级（越界提醒、越界复查、暂停等放行、放行 / 不行、被拦下）
	提醒: ['audit'],
	注意: ['audit', 'you'],
	越界复查: ['audit'],
	暂停: ['audit'],
	放行: ['audit'],
	不行: ['audit'],
	拦下: ['audit', 'error'],
};

const tagOf = (plain: string): string => /^【([^】]{1,10})】/.exec(plain)?.[1] ?? '';

function msgCats(m: MessageRow): string[] {
	const tag = tagOf(m.plain);
	const cats = [...(TAG_CATS[tag] ?? [])];
	if ((m.dst === 'user' || m.kind === 'notice_user' || (m.kind === 'request' && m.level === 2)) && !cats.includes('you')) cats.push('you');
	if (['progress', 'claim', 'release'].includes(m.kind) || tag === '进展' || tag === '认领') cats.push('fold');
	return cats;
}

type SpendRow = { tok: number | null; usd: number | null };
function spendOf(store: Store, where: string, ...args: (number | string)[]): { tokens: number; usd: number; subscription: boolean } {
	// 第 5 步：美元只算真的按量付钱的那几轮（paid = 1）；订阅类只按 token 算（和预算同一个口径）
	const r = store.db.prepare(`select sum(a.tokens_in + a.tokens_out) as tok, sum(case when a.paid = 1 then coalesce(a.cost_usd, 0) else 0 end) as usd, sum(case when a.paid = 1 then 0 else 1 end) as sub from attempts a join tasks t on t.id = a.task_id where ${where}`).get(...args) as (SpendRow & { sub?: number }) | undefined;
	return { tokens: Number(r?.tok ?? 0), usd: Math.round(Number(r?.usd ?? 0) * 10000) / 10000, subscription: Number(r?.sub ?? 0) > 0 };
}

const QUIET_MS = 10 * 60_000;

function seatDot(m: MemberRow, quiet: boolean): string {
	if (['blocked', 'quota'].includes(m.state) || quiet) return 'red';
	if (['asking', 'waiting_perm', 'handoff'].includes(m.state)) return 'yellow';
	if (m.state === 'working') return 'green';
	return 'gray';
}

function memberView(store: Store, team: TeamRow, m: MemberRow, members: MemberRow[], now: number, cfg?: Config, quota?: QuotaSource) {
	const cur = m.role === 'leader' ? (team.leader_task_id ? store.getTask(team.leader_task_id) : null) : m.current_task_id ? store.getTask(m.current_task_id) : null;
	const since = Math.max(Date.parse(m.last_progress_at ?? '') || 0, Date.parse(m.run_started_at ?? '') || 0);
	const quiet = m.role === 'member' && m.state === 'working' && since > 0 && now - since > QUIET_MS;
	const src = m.role === 'leader' ? 'leader' : `member:${m.idx}`;
	// 在等什么：大白话（第 4 步挑错：以前写“在等：Q12、R14”，页面上没说 Q / R 是什么）
	const open = openAsks(store, team.id, src);
	const qs = open.filter((x) => x.kind === 'ask').length;
	const toUser = open.filter((x) => x.kind === 'request' && x.dst === 'user').length;
	const toLead = open.filter((x) => x.kind === 'request' && x.dst !== 'user').length;
	const asks = [qs ? `组长回答 ${qs} 个问题` : '', toLead ? `组长批 ${toLead} 个申请` : '', toUser ? `你批 ${toUser} 个申请（见上面红框）` : ''].filter(Boolean);
	let quotaLine: string | null = null;
	if (cfg && quota && m.role === 'member') {
		try {
			quotaLine = seatQuota(store, cfg, team, m, now, quota).line;
		} catch {
			quotaLine = null;
		}
	}
	const spend = m.role === 'leader' ? spendOf(store, 't.id = ?', team.leader_task_id ?? 0) : spendOf(store, 't.member_id = ? and t.kind != ?', m.id, 'team-lead');
	return {
		...m,
		label: seatLabel(m),
		short: seatShort(m),
		stateText: MEMBER_STATE_LABEL[m.state] ?? m.state,
		dot: seatDot(m, quiet),
		quiet,
		modelText: [agentLabel(m.agent), m.model ?? '默认模型', m.effort ?? '默认强度'].join(' · '),
		current: cur && m.role === 'member' ? { id: cur.id, title: cur.title, status: cur.status, statusText: TASK_STATUS_LABEL[cur.status] ?? cur.status } : null,
		waiting: asks,
		spend,
		// 没按量付钱的那几轮：花费只按 token 算（第 5 步）。第 5b 步（冒烟 K8）：DeepSeek 不是订阅（按量付费、只是不回报美元），分开写
		// 第 5b 步挑错（面板 9）：同一个座位也有按量付费的美元时，补半句，免得“订阅额度”和美元数看着矛盾
		spendNote: spend.subscription ? `${m.agent === 'dsh' ? 'DeepSeek 不回报美元，按 token 计' : '订阅额度，按 token 计'}${spend.usd > 0 ? '；美元是按量付费那几轮的' : ''}` : null,
		// 现在被哪个上限挡住（工作组预算 / DSH 每天的 token / 付费每天的美元 / 订阅额度保护）
		limitText: cfg && !['done', 'cancelled'].includes(team.status) ? seatLimitText(cfg, store, team, m.agent) : null,
		quota: quotaLine,
		peers: members.length,
	};
}

function itemCol(t: Task): string {
	if (t.status === 'pooled' && !t.needs_reassign) return 'pool';
	if (['queued', 'running', 'gating', 'reviewing'].includes(t.status)) return 'doing';
	if (['needs_human', 'failed'].includes(t.status) || (t.status === 'pooled' && t.needs_reassign)) return 'stuck';
	if (['passed', 'merged', 'accepted'].includes(t.status)) return 'done';
	return 'dropped';
}
export const ITEM_COLS: Record<string, string> = { pool: '排队（任务池）', doing: '在做', stuck: '卡住 / 等处理', done: '做完了', dropped: '取消 / 驳回' };

function itemsView(store: Store, teamId: number, members: MemberRow[], inMain: Set<number>) {
	const tasks = teamTasks(store, teamId).filter((t) => t.kind !== 'team-lead');
	const byId = new Map(tasks.map((t) => [t.id, t]));
	return tasks.map((t) => {
		const seat = members.find((m) => m.id === t.member_id) ?? null;
		const col = itemCol(t);
		const ended = ['merged', 'accepted', 'cancelled', 'rejected'].includes(t.status);
		return {
			id: t.id,
			title: t.title,
			status: t.status,
			statusText: t.needs_reassign ? '做到一半额度用完，等组长改派' : (TASK_STATUS_LABEL[t.status] ?? t.status),
			col,
			seat: seat ? seatShort(seat) : '谁有空谁做',
			seatIdx: seat?.idx ?? null,
			origin: t.origin ? partyLabel(t.origin, members) : '组长',
			round: t.attempts,
			waitFor: t.depends_on.filter((d) => !['merged', 'accepted'].includes(byId.get(d)?.status ?? 'merged')),
			needsReassign: Boolean(t.needs_reassign),
			stopNote: Boolean(t.stop_note),
			reason: t.reason ? oneLine(t.reason, 200) : null,
			inMain: inMain.has(t.id),
			canStop: !ended && t.status !== 'passed',
			canCancel: !ended && t.status !== 'passed',
			updated_at: t.updated_at,
		};
	});
}

function releaseView(r: ReleaseRow, teamId: number) {
	// 空的一版退回（第 5 步：合并提交本身没改文件）主干没动，不打 pre-rollback / reverted 标签
	const tags = r.state === 'failed' || r.state === 'preparing' ? [] : r.state === 'rolled_back' && r.revert_sha ? ['before', 'after', 'pre-rollback', 'reverted'] : ['before', 'after'];
	return {
		...r,
		stateText: RELEASE_STATE_LABEL[r.state] ?? r.state,
		tagNames: tags.filter((k) => k !== 'after' || ['advanced', 'done', 'rolling_back', 'rolled_back'].includes(r.state)).map((k) => tagName(teamId, r.n, k)),
		byText: r.requested_by === 'user' ? '你' : r.requested_by === 'handoff' ? '收尾交接时调度器' : '组长',
	};
}

function requestsView(store: Store, teamId: number) {
	// 只列发给调度器的请求：合完以后调度器写给全组的“第几版合进主干了 / 退回了”日志 kind 也是 merge_main（state = logged），不算请求
	const rows = (store.db.prepare(`select id from team_messages where team_id = ? and kind in ('merge_main', 'rollback_req') and dst = 'dispatcher' order by id desc limit 10`).all(teamId) as { id: number }[])
		.map((r) => getMessage(store, Number(r.id))!)
		.filter(Boolean);
	return rows.map((m) => {
		const d = m.data ?? {};
		const code = typeof d.code === 'string' ? d.code : null;
		return {
			id: m.id,
			kind: m.kind,
			kindText: m.kind === 'rollback_req' ? '退回' : '合主干',
			// 收尾时调度器自己发的合主干，不写成“组长”（第 5b 步挑错 面板 5）
			by: m.src === 'user' ? '你' : d.by === 'handoff' ? '收尾时调度器' : '组长',
			state: m.state,
			done: m.state === 'done',
			code,
			codeText: code ? (code === 'WAIT_USER' ? waitUserText(d) : (RESULT_CODE_LABEL[code] ?? code)) : m.state === 'pending' ? (typeof d.retry_at === 'string' ? '出错了，等一会儿自动再试' : '调度器在排队 / 在做') : null,
			result: typeof d.result === 'string' ? d.result : null,
			report: typeof d.report === 'string' ? d.report : null,
			release: typeof d.release === 'number' ? d.release : null,
			needConfirm: code === 'CONFIRM',
			created_at: m.created_at,
		};
	});
}

// 置顶的红框卡片：要你动手的事
function alertsView(cfg: Config | undefined, store: Store, team: TeamRow, members: MemberRow[], issues: IssueRow[], pending: MessageRow[]) {
	const out: Record<string, unknown>[] = [];
	// 组停下了、要你处理（第 4 步挑错：以前只在状态旁边写一句，没有卡片、顶栏也不提示，只能取消）
	// 第 5d 步（D.4）：等你放行的命令（组长的、组长转给你的、只有你能放行的组员命令）。组长的放行卡片代替通用的“工作组停下了”
	const holds = teamHoldCards(store, team.id);
	for (const r of holds) out.push({ type: 'audit_hold', key: `audit-${r.id}`, record: r });
	if (team.status === 'needs_you' && !holds.some((r) => r.role === 'leader')) out.push({ type: 'team', key: `team-${team.id}-${team.updated_at}`, title: '工作组停下了，等你处理', reason: team.reason ?? '', canResume: Boolean(team.start_sha) });
	for (const m of pending) {
		out.push({ type: 'perm', key: `perm-${m.id}`, msgId: m.id, tag: `R${m.id}`, title: m.plain, detail: cfg ? pendingDetail(cfg, store, m) : null, reason: m.body ?? '' });
	}
	// 第 5b 步（冒烟 K6）：你退回过以后，组长要合主干等你批
	// 结束了的组（完成 / 取消）不挂：组长不会再醒，完成时这条已经作废（第 5b 步挑错 面板 4）
	for (const wid of ENDED_TEAM.includes(team.status) ? [] : waitingUserMerges(store, team.id)) {
		const w = getMessage(store, wid);
		if (!w) continue;
		const n = typeof w.data?.rolled === 'number' ? w.data.rolled : null;
		// v0.4.1：建组时没勾“组长可以自己合主干”转来的（manual）：标题、“这次要合的是什么”、后果都不提退回
		const manual = Boolean(w.data?.manual);
		out.push({ type: 'merge_wait', key: `merge-wait-${w.id}`, msgId: w.id, manual, title: `组长要把工作组分支合进主干（${manual ? '建组时你没让组长自己合主干' : `你退回过第 ${n ?? '?'} 版`}）`, note: w.body ?? null, since: sinceRollback(store, team.id, manual), hint: mergeWaitHint(n, manual) });
	}
	const plan = pendingPlan(store, team);
	if (plan) out.push({ type: 'plan', key: 'plan', title: '组长的第一批活等你看', summary: plan.summary, items: plan.items.map((x) => (x && typeof x === 'object' ? String((x as Record<string, unknown>).title ?? '') : String(x))) });
	for (const i of issues) {
		if (i.owner !== 'user' || ['plan_wait', 'perm_wait'].includes(i.kind)) continue;
		const ask = i.kind === 'ask_unanswered' && i.ref?.startsWith('ask:') ? getMessage(store, Number(i.ref.slice(4))) : null;
		const t = i.task_id ? store.getTask(i.task_id) : null;
		out.push({
			type: i.kind === 'ask_unanswered' ? 'ask' : 'issue',
			key: `issue-${i.id}`,
			issueId: i.id,
			kind: i.kind,
			kindText: ISSUE_KIND_LABEL[i.kind] ?? i.kind,
			title: i.title,
			hint: ISSUE_HINT[i.kind] ?? null,
			taskId: i.task_id,
			// 结束的组不再合进工作组分支（第 4 步挑错）
			canRemerge: !ENDED_TEAM.includes(team.status) && Boolean(t && ['merge_error', 'merge_conflict'].includes(i.kind) && t.status === 'needs_human'),
			askId: ask?.id ?? null,
			askFrom: ask ? partyLabel(ask.src, members) : null,
			question: ask ? (ask.body ?? ask.plain) : null,
		});
	}
	const notices = (store.db.prepare(`select id from team_messages where team_id = ? and kind = 'notice_user' order by id desc limit 30`).all(team.id) as { id: number }[])
		.map((r) => getMessage(store, Number(r.id))!)
		// 预算的通知不再单独出卡片：置顶的预算卡片已经写了，恢复后也不会留着旧的（挑错 面板 3）；
		// 纯通知（收尾、合主干成功、组完成，data.card = false）只进时间线和托盘，不要你点“知道了”（第 5b 步，冒烟 K3）
		.filter((m) => m && !m.data?.seen_at && m.data?.budget !== true && m.data?.card !== false)
		.reverse();
	for (const m of notices) out.push({ type: 'notice', key: `notice-${m.id}`, msgId: m.id, title: m.plain, body: m.body && m.body !== m.plain ? m.body : null });
	return out;
}

const RAW_LATER = ['ask', 'request', 'diff'];

function messagesView(store: Store, team: TeamRow, members: MemberRow[], after: number, limit = 200) {
	const rows = messagesOf(store, team.id, after, limit);
	const raw = teamLayout(team.dir).raw;
	const list = rows
		.filter((m) => !m.data?.copy_of)
		.map((m) => ({
			id: m.id,
			src: m.src,
			dst: m.dst,
			from: partyLabel(m.src, members),
			to: partyLabel(m.dst, members),
			kind: m.kind,
			state: m.state,
			level: m.level,
			task_id: m.task_id,
			plain: m.plain,
			tag: tagOf(m.plain),
			cats: msgCats(m),
			// 和另一条（给你的那条）是同一件事：面板时间线里两条都在时只显示给你的那条（第 5b 步，冒烟 K3）
			dupOf: typeof m.data?.dup_of === 'number' ? m.data.dup_of : null,
			// 提问 / 申请 / 看改动的回执是之后才写的（面板只增量拉新行，拉到时可能还没有）：这几种一律给“▸原文”，点开时再取（第 4 步挑错）
			hasRaw: Boolean(RAW_LATER.includes(m.kind) || (m.body && m.body.trim() !== m.plain.trim()) || m.reply || fs.existsSync(path.join(raw, `${m.id}.txt`))),
			created_at: m.created_at,
		}));
	return { messages: list, next: rows.length ? rows[rows.length - 1].id : after, more: rows.length >= limit };
}

export function teamView(store: Store, id: number, after = 0, cfg?: Config, quota?: QuotaSource) {
	const team = getTeam(store, id);
	if (!team) throw new TeamApiError(404, `没有工作组 #${id}`);
	const after0 = Number.isFinite(after) && after > 0 ? Math.floor(after) : 0;
	const members = membersOf(store, id);
	const pending = openAsks(store, id).filter((m) => m.kind === 'request' && m.dst === 'user');
	const releases = releasesOf(store, id);
	const inMain = new Set<number>();
	for (const r of releases) if (r.state === 'done') for (const t of r.tasks) inMain.add(t);
	const items = itemsView(store, id, members, inMain);
	const issuesAll = issuesOf(store, id);
	const open = issuesAll.filter((i) => i.state === 'open');
	const reqs = requestsView(store, id);
	// 忙：有请求还在排队 / 在做，或者某一版还没走完（PARTIAL：请求已经有结果，但版本停在“正在收尾 / 正在退回”，
	// 调度器会接着补；这时点合主干 / 退回只会得到 BUSY）。和 main-merge.ts 的 unfinishedReleases 同一个判断（第 4 步挑错）
	const busy = reqs.some((r) => r.state === 'pending') || unfinishedReleases(store).some((r) => r.team_id === id);
	const target = rollbackTarget(store, id);
	const ended = ENDED_TEAM.includes(team.status);
	const now = Date.now();
	const msgs = messagesView(store, team, members, after0);
	const live = items.filter((t) => t.col !== 'dropped');
	return {
		team,
		statusText: teamStatusText(store, team),
		ended,
		members: members.map((m) => memberView(store, team, m, members, now, cfg, quota)),
		pool: poolLines(store, id, 200),
		items,
		cols: ITEM_COLS,
		issues: open,
		issueLog: issuesAll.slice(-60).map((i) => ({ ...i, kindText: ISSUE_KIND_LABEL[i.kind] ?? i.kind, ownerText: i.owner === 'user' ? '你' : '组长', canAck: i.state === 'open' && i.owner === 'user' && !['plan_wait', 'perm_wait'].includes(i.kind) })),
		claims: liveClaims(store, id).map((c) => ({ id: c.id, path: c.path_show, seat: partyLabel(`member:${members.find((m) => m.id === c.member_id)?.idx ?? 0}`, members), task_id: c.task_id, byRuling: Boolean(c.by_ruling), created_at: c.created_at })),
		asks: openAsks(store, id)
			.filter((m) => m.kind === 'ask')
			.map((m) => ({ id: m.id, from: partyLabel(m.src, members), text: m.body ?? m.plain, skip: m.skip_count, created_at: m.created_at })),
		// 等你批的 2 级申请（details：整条命令、运行位置、要注意的地方）
		pending,
		details: cfg ? pending.map((m) => pendingDetail(cfg, store, m)) : [],
		plan: pendingPlan(store, team),
		alerts: alertsView(cfg, store, team, members, open, pending),
		// 合进主干的每一版（第 3b 步）
		releases: releases.map((r) => releaseView(r, id)),
		releaseNote: RELEASE_NOTE,
		requests: reqs,
		// 结束的组不显示合主干按钮，但照样能退回（第 3b 步修正结果第六节第 5 条）。
		// 第 5b 步（冒烟 K6）：完成了的组，收尾交接因为你退回过而留在工作组分支里没合的，你还能自己合
		canMergeMain: (!ended || (team.status === 'done' && doneUnmerged(store, id))) && !busy,
		doneUnmerged: team.status === 'done' && doneUnmerged(store, id),
		canRollback: !busy && Boolean(target),
		// 你退回过、还没带回主干的那一版：现在点“合主干”会把它一起合回去（面板确认框里提醒，第 5b 步挑错 安全 4 / 面板 3）
		rolledBack: rolledBackLatest(store, id)?.n ?? null,
		// v0.4.1：建组时勾没勾“组长可以自己合主干”（面板“完成但没合”的说明按它写原因）
		autoMergeMain: Boolean(Number(team.auto_merge_main)),
		// 现在点“退回”会退的那一版（确认框里写的就是它；发请求时带上它的版本号，后台核对，第 4 步挑错）
		rollbackTarget: target ? target.n : null,
		progress: { total: live.length, inTeam: live.filter((t) => ['merged', 'accepted'].includes(t.status)).length, inMain: live.filter((t) => t.inMain).length },
		spend: spendOf(store, 't.team_id = ? or t.id = ?', id, team.leader_task_id ?? 0),
		budget: budgetView(store, team, ended),
		// 第 5d 步（H.4）：两个开关（建组时定，只有用户能改）、每个座位那家开了有没有用、配置里登记的本机工具（只给名字）
		switches: switchesView(cfg, team, members),
		// 第 5d 步：“越界记录”页签（按活分组：活的标题 + 谁打头；最近 300 条）
		auditGroups: auditList(store, { team: id, limit: 300 }).groups,
		// 收尾交接（第 5 步）：共享区那份的路径、提交进项目里的位置
		handoff: { path: team.handoff_path, rel: handoffRel(id), exists: Boolean(team.handoff_path && fs.existsSync(team.handoff_path)) },
		// 组员没交的半成品分支：收尾时、结束以后列出来，你勾选确认后才删
		drops: cfg && (ended || team.status === 'wrapping') ? dropBranchInfo(cfg, team, store).map((d) => d.branch) : [],
		// 每个 drop 分支的说明（哪件活、谁、什么时候存的；挑错 面板 12）
		dropInfo: cfg && (ended || team.status === 'wrapping') ? dropBranchInfo(cfg, team, store) : [],
		canCleanup: Boolean(cfg && ended && canCleanup(cfg, store, team)),
		cleanupDirs: cfg && ended ? cleanupTargets(cfg, store, team) : [],
		messages: msgs.messages,
		next: msgs.next,
		more: msgs.more,
		// 给你看的全组概况（大白话版；组长 status 命令看到的那份带英文状态码和 Q / R 编号，是给 AI 看的）
		summary: humanSummary(store, team, members, items),
		leaderSummary: statusText(store, team, members),
	};
}

function switchesView(cfg: Config | undefined, team: TeamRow, members: MemberRow[]) {
	const sw = switchesOf(team);
	return {
		netRead: sw.netRead,
		localTools: sw.localTools,
		seats: members.map((m) => ({ id: m.id, role: m.role, idx: m.idx, agent: m.agent, ...switchUseful(m.agent, sw) })),
		tools: cfg ? localToolLabels(cfg) : [],
	};
}

function humanSummary(store: Store, team: TeamRow, members: MemberRow[], items: ReturnType<typeof itemsView>): string {
	const asks = openAsks(store, team.id);
	const issues = issuesOf(store, team.id, 'open');
	const qs = asks.filter((a) => a.kind === 'ask').length;
	const toUser = asks.filter((a) => a.kind === 'request' && a.dst === 'user').length;
	const toLead = asks.filter((a) => a.kind === 'request' && a.dst !== 'user').length;
	return [
		`工作组 #${team.id}「${team.title}」：${teamStatusText(store, team)}${team.reason ? `（${team.reason}）` : ''}`,
		'座位：',
		...members.filter((m) => m.role === 'member').map((m) => `- ${seatLabel(m)}：${MEMBER_STATE_LABEL[m.state] ?? m.state}${m.current_task_id ? `，在做 #${m.current_task_id}` : ''}${m.last_progress ? `，${oneLine(m.last_progress, 60)}` : ''}`),
		'任务池：',
		...(items.length ? items.slice(-30).map((t) => `- #${t.id}「${oneLine(t.title, 60)}」${t.statusText} · ${t.seat}${t.waitFor.length ? ` · 等 ${t.waitFor.map((d) => `#${d}`).join('、')}` : ''}`) : ['- （还没有活）']),
		`在等的：${[qs ? `${qs} 个问题等组长回答` : '', toLead ? `${toLead} 个申请等组长批` : '', toUser ? `${toUser} 个申请等你批` : ''].filter(Boolean).join('，') || '无'}`,
		`问题清单：${issues.length ? issues.map((i) => i.title).join('；') : '无'}`,
	].join('\n');
}

// state() 里给顶栏用的轻量版：没结束的组，各有几件等你处理
export function teamsBrief(store: Store) {
	return listTeams(store)
		.filter((t) => !ENDED_TEAM.includes(t.status))
		.map((t) => ({ id: t.id, title: t.title, project: t.project, status: t.status, statusText: teamStatusText(store, t), needsYou: needsYouCount(store, t.id), progress: progressOf(store, t.id) }));
}

function needsYouCount(store: Store, teamId: number): number {
	const userIssues = issuesOf(store, teamId, 'open').filter((i) => i.owner === 'user');
	const refs = new Set(userIssues.map((i) => i.ref ?? ''));
	const pending = openAsks(store, teamId).filter((m) => m.kind === 'request' && m.dst === 'user' && !refs.has(`req:${m.id}`)).length;
	// 组自己停下了、等你处理，也算一件（第 4 步挑错：以前顶栏不亮，你可能根本不知道它停了）
	const team = getTeam(store, teamId);
	const stopped = team?.status === 'needs_you' ? 1 : 0;
	// 被预算挡住（用完 / 超了）也算一件：等你决定加不加（挑错 面板 4）
	const budget = team && !ENDED_TEAM.includes(team.status) && team.budget_hold > 0 ? 1 : 0;
	// 组长要合主干、等你批（第 5b 步，冒烟 K6）；结束了的组不算（和红框卡片一致）
	const merges = team && !ENDED_TEAM.includes(team.status) ? waitingUserMerges(store, teamId).length : 0;
	// 第 5d 步：组员的命令等你放行（组长转给你的、只有你能放行的）也算一件；组长的已经算在“组停下了”里
	const holds = waitingForUser(store, teamId).filter((r) => r.role !== 'leader').length;
	return userIssues.length + pending + stopped + budget + merges + holds;
}

function progressOf(store: Store, teamId: number): { total: number; done: number } {
	const r = store.db
		.prepare(`select count(*) as n, sum(case when status in ('merged', 'accepted') then 1 else 0 end) as d from tasks where team_id = ? and kind != 'team-lead' and status not in ('cancelled', 'rejected')`)
		.get(teamId) as { n: number; d: number | null };
	return { total: Number(r.n), done: Number(r.d ?? 0) };
}

// 一条消息的原文（▸原文）：正文全文（太长的从 共享区\原文 读）、回执、关联的事件
export function rawMessage(store: Store, teamId: number, msgId: number) {
	const team = getTeam(store, teamId);
	const m = getMessage(store, msgId);
	if (!team || !m || m.team_id !== teamId) throw new TeamApiError(404, `工作组 #${teamId} 没有消息 ${msgId}`);
	let body = m.body;
	const file = path.join(teamLayout(team.dir).raw, `${m.id}.txt`);
	try {
		if (fs.existsSync(file)) body = fs.readFileSync(file, 'utf8');
	} catch {
		// 读不到就用库里那一份
	}
	const ev = (m as MessageRow & { event_id?: number | null }).event_id;
	const event = ev ? (store.db.prepare('select id, kind, level, message, created_at from events where id = ?').get(ev) as Record<string, unknown> | undefined) ?? null : null;
	const d = m.data ?? {};
	return { id: m.id, plain: m.plain, body, reply: m.reply ? { ok: m.reply.ok, code: m.reply.code, text: m.reply.text } : null, report: typeof d.report === 'string' ? d.report : null, event, from: partyLabel(m.src, membersOf(store, teamId)), created_at: m.created_at };
}

// ---------- 第 4 步：你在面板 / 命令行上对工作组做的事 ----------

const SAY_MAX = 8000;

// 给工作组提要求：to = leader（只给组长，叫醒它）/ all（全组，组长也收到一份）/ 座位号
export function sayToTeam(store: Store, teamId: number, text: string, to: string | number = 'leader'): { id: number; message: string } {
	const body = String(text ?? '').trim();
	if (!body) throw new TeamApiError(400, '要说的话是空的');
	if (body.length > SAY_MAX) throw new TeamApiError(400, `太长了（${body.length} 字），最多 ${SAY_MAX} 字`);
	const at = new Date().toISOString();
	const dest = String(to ?? 'leader').trim().toLowerCase();
	return tx(store, () => {
		// 在事务里查组状态（第 4 步挑错：命令行和调度器是两个进程，先查后改中间可能被改掉）
		const team = getTeam(store, teamId);
		if (!team) throw new TeamApiError(404, `没有工作组 #${teamId}`);
		if (ENDED_TEAM.includes(team.status)) throw new TeamApiError(400, `工作组 #${teamId} 已经结束（${TEAM_STATUS_LABEL[team.status]}），没人收了`);
		const members = membersOf(store, teamId);
		// 组长现在会不会被叫醒（第 4 步挑错：暂停 / 停下的组以前也说“调度器会叫醒它”）
		const wakes = ['running', 'wrapping'].includes(team.status);
		const later = wakes ? '' : `。注意：组现在是“${TEAM_STATUS_LABEL[team.status] ?? team.status}”，组长要等组继续以后才会处理`;
		if (dest === 'leader' || dest === '组长' || dest === '0') {
			const id = insertMessage(store, teamId, { src: 'user', dst: 'leader', kind: 'user_req', state: 'new', body, plain: `【消息】用户对组长说：${oneLine(body, 120)}`, created_at: at });
			return { id, message: wakes ? '已发给组长（调度器会叫醒它处理）' : `已发给组长${later}` };
		}
		if (dest === 'all' || dest === '全组') {
			const id = insertMessage(store, teamId, { src: 'user', dst: 'all', kind: 'say', state: 'new', body, plain: `【消息】用户对全组说：${oneLine(body, 120)}`, created_at: at });
			// 组长也要知道（全组推送不含组长）：另给它一份，时间线里不重复显示
			insertMessage(store, teamId, { src: 'user', dst: 'leader', kind: 'user_req', state: 'new', body, data: { copy_of: id }, plain: `【消息】用户对全组说：${oneLine(body, 120)}`, created_at: at });
			return { id, message: `已发给全组（组员下次看收件箱时收到，组长也会收到一份）${later}` };
		}
		const n = Number(dest.replace(/号$/, ''));
		const seat = members.find((m) => m.role === 'member' && m.idx === n);
		if (!Number.isInteger(n) || !seat) throw new TeamApiError(400, `发给谁写 leader、all 或座位号；这个组没有“${String(to)}”`);
		if (seat.state === 'stopped') throw new TeamApiError(400, `${seatLabel(seat)}已经停用，收不到`);
		const id = insertMessage(store, teamId, { src: 'user', dst: `member:${seat.idx}`, kind: 'say', state: 'new', body, plain: `【消息】用户对${seatLabel(seat)}说：${oneLine(body, 120)}`, created_at: at });
		return { id, message: `已发给${seatLabel(seat)}（它下次看收件箱时收到）` };
	});
}

// 你替组长执行几个组长命令（answer / stop / cancel / wrap）：和组长发命令走同一套处理，时间线里写“用户……”
function asUser(cfg: Config, store: Store, teamId: number, cmd: string, pos: string[], body: string | null, args: Record<string, unknown> = {}): { id: number; message: string } {
	const handler = USER_COMMANDS[cmd];
	if (!handler) throw new TeamApiError(400, `不支持 ${cmd}`);
	try {
		return tx(store, () => {
			// 组状态在事务里查（第 4 步挑错：先查后改中间可能被别的进程改掉）
			const team = getTeam(store, teamId);
			if (!team) throw new TeamApiError(404, `没有工作组 #${teamId}`);
			if (ENDED_TEAM.includes(team.status)) throw new TeamApiError(400, `工作组 #${teamId} 已经结束（${TEAM_STATUS_LABEL[team.status]}）`);
			const members = membersOf(store, teamId);
			const leader = members.find((m) => m.role === 'leader');
			if (!leader) throw new TeamApiError(400, '这个组没有组长座位');
			const at = new Date().toISOString();
			const ctx: CmdCtx = { store, cfg, team, member: leader, members, task: null, msg: { client_id: '', cmd, args: { ...args, pos }, body, encoding_note: null }, at, now: Date.now(), by: 'user' };
			const out = handler(ctx);
			if (!out.reply?.ok) throw new TeamApiError(statusOf(out.reply?.code ?? 'BAD_ARGS'), out.reply?.text ?? '没处理成');
			const id = insertMessage(store, teamId, { ...out.row, src: 'user', created_at: at });
			out.after?.(id);
			return { id, message: out.reply.text };
		});
	} catch (e) {
		return wrapErr(e);
	}
}

// 替组长回答组员的问题（组长两次没回答、已经让组员自己判断的那种也能答：回答照样送过去）
export function answerAsUser(cfg: Config, store: Store, teamId: number, askId: number, text: string): { id: number; message: string } {
	const body = String(text ?? '').trim();
	if (!body) throw new TeamApiError(400, '回答是空的');
	if (body.length > SAY_MAX) throw new TeamApiError(400, `太长了，最多 ${SAY_MAX} 字`);
	// “组长两次没回答”的提醒由回答的处理一起关掉
	return asUser(cfg, store, teamId, 'answer', [`Q${askId}`], body);
}

// 叫停（带新说明 = 停下按新说明返工；不带 = 取消）/ 取消一件活
export function itemAsUser(cfg: Config, store: Store, teamId: number, taskId: number, what: 'stop' | 'cancel', text?: string | null): { id: number; message: string } {
	const note = String(text ?? '').trim();
	if (note.length > SAY_MAX) throw new TeamApiError(400, `太长了，最多 ${SAY_MAX} 字`);
	const t = store.getTask(taskId);
	if (!t || t.team_id !== teamId || t.kind === 'team-lead') throw new TeamApiError(404, `工作组 #${teamId} 没有 #${taskId} 这件活`);
	if (what === 'stop') return asUser(cfg, store, teamId, 'stop', [String(taskId)], note || null);
	return asUser(cfg, store, teamId, 'cancel', [String(taskId)], null, { why: note || '用户在面板上取消' });
}

// 收尾：不再派新活，等手上的做完（和组长的 wrap 一样）
export function wrapTeam(cfg: Config, store: Store, teamId: number): { id: number; message: string } {
	return asUser(cfg, store, teamId, 'wrap', [], null);
}

// 暂停：不派新活、不叫醒组长；正在做的这一轮照样做完（只对在干活的组）
export function pauseTeam(store: Store, teamId: number): string {
	const at = new Date().toISOString();
	tx(store, () => {
		const team = getTeam(store, teamId);
		if (!team) throw new TeamApiError(404, `没有工作组 #${teamId}`);
		if (team.status !== 'running' && team.status !== 'budget') throw new TeamApiError(400, `工作组 #${teamId} 现在是“${TEAM_STATUS_LABEL[team.status] ?? team.status}”，只有在干活的组能暂停`);
		updateTeam(store, teamId, { status: 'paused', reason: '用户暂停了' }, at);
		insertMessage(store, teamId, { src: 'user', dst: 'all', kind: 'system', state: 'logged', plain: '【系统】用户暂停了工作组：不派新活、不叫醒组长，正在做的这一轮照样做完', created_at: at });
	});
	return `工作组 #${teamId} 暂停了（正在做的这一轮照样做完）。要继续就点“继续”`;
}

// 取消整个组：没结束的活都取消（在跑的这一轮会停下，隔间里的改动另存成 drop 分支，不丢），组长不再被叫醒。
// 已经合进主干的版本不动（要退回另外点“退回”，组取消以后也能退）
export function cancelTeam(cfg: Config, store: Store, teamId: number, why?: string | null): string {
	const reason = oneLine(String(why ?? '').trim() || '用户取消了工作组', 300);
	const at = new Date().toISOString();
	let n = 0;
	const left: number[] = [];
	tx(store, () => {
		// 组状态、组长那件活在事务里读（第 4 步挑错：先查后改中间可能被调度器改掉）
		const team = getTeam(store, teamId);
		if (!team) throw new TeamApiError(404, `没有工作组 #${teamId}`);
		if (ENDED_TEAM.includes(team.status)) throw new TeamApiError(400, `工作组 #${teamId} 已经结束（${TEAM_STATUS_LABEL[team.status]}）`);
		const members = membersOf(store, teamId);
		const leader = members.find((m) => m.role === 'leader')!;
		for (const t of teamTasks(store, teamId)) {
			if (t.kind === 'team-lead' || ['merged', 'accepted', 'cancelled', 'rejected'].includes(t.status)) continue;
			// 正在合进工作组分支的（passed）取消不了，让它合完。调度器在它合完之前被关掉的话，重启后就不合了、标成取消
			// （分支保留，第 4 步挑错：以前会一直卡在“正在合进工作组分支”），见 pool.ts 的 pickupPassed
			if (t.status === 'passed') {
				left.push(t.id);
				continue;
			}
			const ctx: CmdCtx = { store, cfg, team: getTeam(store, teamId)!, member: leader, members: membersOf(store, teamId), task: null, msg: { client_id: '', cmd: 'cancel', args: { pos: [String(t.id)], why: reason }, body: null, encoding_note: null }, at, now: Date.now(), by: 'user' };
			const out = USER_COMMANDS.cancel(ctx);
			if (out.reply?.ok) {
				n++;
				const id = insertMessage(store, teamId, { ...out.row, src: 'user', created_at: at });
				out.after?.(id);
			}
		}
		// 组长：没结束的那一轮停下（调度器下次 tick 时中止）
		const lt = team.leader_task_id ? store.getTask(team.leader_task_id) : null;
		if (lt && !['merged', 'accepted', 'cancelled', 'rejected'].includes(lt.status)) store.updateTask(lt.id, { status: 'cancelled', reason: `工作组取消了：${reason}` });
		for (const m of membersOf(store, teamId)) updateMember(store, m.id, { state: 'stopped' });
		// 没人再处理的问题、申请：作废
		store.db.prepare(`update team_messages set state = 'expired', done_at = ? where team_id = ? and ((kind = 'ask' and state = 'open') or (kind = 'request' and state = 'pending'))`).run(at, teamId);
		// 组长那条还没开始做的合主干请求作废（你的退回请求不动，组取消以后照样处理）
		for (const r of store.db.prepare(`select id from team_messages where team_id = ? and kind = 'merge_main' and state = 'pending'`).all(teamId) as { id: number }[]) {
			const m = getMessage(store, Number(r.id))!;
			if (typeof m.data?.attempt_release === 'number') continue;
			setMessageData(store, m.id, { ...(m.data ?? {}), retry_at: null, result: '工作组取消了，这条合主干请求作废', code: 'SUPERSEDED' });
			setMessageState(store, m.id, 'done', at);
		}
		store.db.prepare(`update team_issues set state = 'resolved', resolved_at = ? where team_id = ? and state = 'open'`).run(at, teamId);
		updateTeam(store, teamId, { status: 'cancelled', reason, finished_at: at }, at);
		// 第 5d 步（C.5）：等着放行的记录关掉；组长没复查的越界记录改成“没复查”，给你一张卡片列全
		finishTeamAudit(store, teamId, at, true);
		insertMessage(store, teamId, { src: 'user', dst: 'all', kind: 'wrap', state: 'logged', plain: `【收尾】用户取消了工作组：${reason}。取消了 ${n} 件没做完的活${left.length ? `（${left.map((x) => `#${x}`).join('、')} 正在合进工作组分支，让它合完）` : ''}；隔间里做到一半的改动另存成 drop 分支，不丢`, created_at: at });
	});
	return `工作组 #${teamId} 取消了：${n} 件没做完的活取消了${left.length ? `，${left.length} 件正在合进工作组分支的让它合完` : ''}。已经合进主干的版本不动，要退回就点“退回上一版”`;
}

// 停用的组员座位重新启用（例如连续做完几件后自动停下的）
export function continueMember(store: Store, teamId: number, memberId: number): string {
	const at = new Date().toISOString();
	return tx(store, () => {
		const team = getTeam(store, teamId);
		if (!team) throw new TeamApiError(404, `没有工作组 #${teamId}`);
		if (ENDED_TEAM.includes(team.status)) throw new TeamApiError(400, `工作组 #${teamId} 已经结束（${TEAM_STATUS_LABEL[team.status]}）`);
		const m = membersOf(store, teamId).find((x) => x.id === memberId);
		if (!m || m.role !== 'member') throw new TeamApiError(404, `工作组 #${teamId} 没有这个组员座位`);
		if (m.state !== 'stopped') throw new TeamApiError(400, `${seatLabel(m)}现在是“${MEMBER_STATE_LABEL[m.state] ?? m.state}”，不是停用`);
		updateMember(store, m.id, { state: 'idle', streak: 0, session_id: null, idle_notified: 0 });
		insertMessage(store, teamId, { src: 'user', dst: 'all', kind: 'member', state: 'logged', plain: `【座位】用户重新启用了 ${seatLabel(m)}（换新会话，连续件数清零）`, created_at: at });
		return `${seatLabel(m)}重新启用了，空着就会接活`;
	});
}

// 问题清单里归你的那条：点“知道了”关掉（等你批的申请、第一批活要用批 / 拒按钮，不能这样关）
export function ackIssue(store: Store, teamId: number, issueId: number): string {
	const i = issuesOf(store, teamId).find((x) => x.id === issueId);
	if (!i) throw new TeamApiError(404, `工作组 #${teamId} 没有问题 ${issueId}`);
	if (i.state !== 'open') throw new TeamApiError(400, '这条已经关了');
	if (i.owner !== 'user') throw new TeamApiError(400, '这条归组长处理，不能由你关');
	if (['plan_wait', 'perm_wait'].includes(i.kind)) throw new TeamApiError(400, '这条要用批准 / 拒绝按钮处理');
	const at = new Date().toISOString();
	tx(store, () => {
		const id = insertMessage(store, teamId, { src: 'user', dst: 'all', kind: 'system', state: 'logged', task_id: i.task_id, plain: `【系统】用户看过了：${oneLine(i.title, 100)}`, created_at: at });
		store.db.prepare(`update team_issues set state = 'resolved', resolved_msg = ?, resolved_at = ? where id = ?`).run(id, at, i.id);
	});
	return '知道了，这条关掉了';
}

// 给你的通知点“知道了”：不再置顶（时间线里还在）
export function noticeSeen(store: Store, teamId: number, msgId: number): string {
	const m = getMessage(store, msgId);
	if (!m || m.team_id !== teamId || m.kind !== 'notice_user') throw new TeamApiError(404, `工作组 #${teamId} 没有通知 ${msgId}`);
	const at = new Date().toISOString();
	setMessageData(store, m.id, { ...(m.data ?? {}), seen_at: at });
	// 第 5d 步：组结束时“没复查的越界记录”那张卡片：点“知道了”= 这些记录你看过了
	const ids = Array.isArray(m.data?.audit_unreviewed) ? (m.data.audit_unreviewed as unknown[]).map(Number).filter(Number.isInteger) : [];
	if (ids.length) markSeen(store, ids, at);
	return '好的';
}

// ---------- 第 5 步：预算、清理、drop 分支、托盘通知 ----------

// 面板上的预算条和置顶卡片
export function budgetView(store: Store, team: TeamRow, ended: boolean) {
	const s = teamSpend(store, team.id);
	const ratio = budgetRatio(team, s);
	const hold = team.budget_hold ?? 0;
	const show = !ended && (hold > 0 || (ratio != null && ratio >= BUDGET_WARN));
	const side = fullSide(team, s);
	const sideText = side === 'tokens' ? `token（${wan(s.tokens)} / ${wan(team.budget_tokens ?? 0)}）` : `美元预算（${s.usd.toFixed(2)} / ${(team.budget_usd ?? 0).toFixed(2)} 美元）`;
	// 组里有按量付费的座位（每一轮都扣真钱）：点“加预算”前要你确认一次（挑错 面板 14）
	const paidSeats = membersOf(store, team.id).filter((m) => PAY_PER_USE_AGENTS.includes(m.agent)).map((m) => seatLabel(m));
	// 加的按钮按满了的那一头起名：token 满了就加 token（不加美元），美元满了才加美元（挑错 面板 2）
	const adds = side === 'tokens' ? [2, 5].map((u) => ({ kind: 'add', tokens: u * TOKENS_PER_USD, label: addLabel(team, s, u) })) : [2, 5].map((u) => ({ kind: 'add', usd: u, label: addLabel(team, s, u) }));
	return {
		usd: team.budget_usd,
		tokens: team.budget_tokens,
		spentUsd: s.usd,
		spentTokens: s.tokens,
		subTokens: s.subTokens,
		ratio,
		pct: ratio == null ? null : Math.round(ratio * 100),
		hold,
		// 满了（或快满了）的是哪一头：usd / tokens（面板按它写标题和按钮）
		side,
		sideText,
		text: spendText(team, s),
		note: '美元只算按量付费的轮次（一轮结束才入账）；不按美元记账的（订阅、DeepSeek）只算 token',
		// 只设了美元预算、却有不按美元记账的花费：这部分不受预算管，写清楚（挑错 面板 11）
		gap: team.budget_usd != null && team.budget_usd > 0 && !(team.budget_tokens != null && team.budget_tokens > 0) && s.subTokens > 0 ? '这个组只设了美元预算：订阅 / DeepSeek 用的 token 不受预算限制' : null,
		ended,
		paidSeats,
		// 置顶卡片：到 80% 以后（或已经被预算挡住）才显示
		card: show
			? {
					title: hold === 2 ? `${sideText}超了 120%，已经叫停全部` : hold === 1 ? `${sideText}用完了，不再派新活（在跑的让它跑完）` : `${sideText}快用完了（用了 ${Math.round((ratio ?? 0) * 100)}%）`,
					text: spendText(team, s),
					hint: `加预算只是放宽这个组的花费上限，不会马上扣钱${paidSeats.length ? `；但组里有按量付费的座位（${paidSeats.join('、')}），放宽后它们会接着花真钱` : ''}。${hold ? '“收尾”= 不加了，就这样结束：组长不会再被叫醒，交接由调度器按记录整理。' : ''}`,
					actions: [...adds, { kind: 'wrap', label: '收尾' }, { kind: 'pause', label: '暂停' }],
				}
			: null,
	};
}

const numOrNull = (v: unknown): number | null => {
	if (v == null || v === '') return null;
	const n = Number(v);
	return Number.isFinite(n) ? n : NaN;
};

// POST /api/team/:id/budget  { addUsd?: number, addTokens?: number }
export function teamBudgetApi(store: Store, teamId: number, body: Record<string, unknown>): { message: string; budget: ReturnType<typeof budgetView> } {
	const usd = numOrNull(body.addUsd ?? body.add_usd ?? body.usd);
	const tokens = numOrNull(body.addTokens ?? body.add_tokens ?? body.tokens);
	if (Number.isNaN(usd) || Number.isNaN(tokens)) throw new TeamApiError(400, '要加的预算不是数字');
	try {
		const r = addBudget(store, teamId, { usd, tokens });
		return { message: r.text, budget: budgetView(store, r.team, ENDED_TEAM.includes(r.team.status)) };
	} catch (e) {
		if (e instanceof BudgetError) throw new TeamApiError(e.status, e.message);
		throw e;
	}
}

// POST /api/team/:id/cleanup  { confirm: true }：文件夹进回收站（只对完成 / 取消了的组）
export async function teamCleanupApi(cfg: Config, store: Store, teamId: number, body: Record<string, unknown>, recycle?: RecycleFn): Promise<{ message: string; recycled: string[]; failed: string[]; saved: string[] }> {
	if (body.confirm !== true) throw new TeamApiError(400, '清理要先确认（confirm: true）。清理会把这个组的隔间、组长目录、DSH 会话文件夹放进回收站；分支、标签、备份不动');
	try {
		const r = await cleanupTeam(cfg, store, teamId, recycle ? { recycle } : {});
		return { message: r.message, recycled: r.recycled, failed: r.failed.map((f) => f.dir), saved: r.saved.map((x) => x.branch) };
	} catch (e) {
		if (e instanceof CleanupError) throw new TeamApiError(e.status, e.message);
		throw e;
	}
}

// POST /api/team/:id/drops  { branches: string[], confirm: true }：删勾选的 drop 分支（先打 archive 标签）
export async function teamDropsApi(cfg: Config, store: Store, teamId: number, body: Record<string, unknown>): Promise<{ message: string; deleted: string[]; refused: string[] }> {
	const names = Array.isArray(body.branches) ? body.branches.map((x) => String(x)) : [];
	try {
		const r = await deleteDropBranches(cfg, store, teamId, names, body.confirm === true);
		return { message: r.message, deleted: r.deleted.map((d) => d.branch), refused: r.refused.map((d) => d.branch) };
	} catch (e) {
		if (e instanceof CleanupError) throw new TeamApiError(e.status, e.message);
		throw e;
	}
}

// 托盘要弹的工作组通知（data 里带 tray 标题的那些：合主干成功 / 失败、预算、组完成、额度不够）。
// 托盘记住看过的最大编号，只弹比它新的；第一次拉到时只记不弹
// at：这条通知是什么时候写的（托盘刚启动时只弹启动以后来的；挑错 正确性 13）；warn：要不要用警告样式（看 data 里的字段，不靠标题里的字眼）；
// body：优先用给托盘写的短句 trayBody（气泡只显示前几行，挑错 面板 7），没有才用组聊那句
const TRAY_WARN = ['工作组合主干没成功', '工作组预算用完了', '工作组预算超了，已叫停', '工作组座位额度不够', '工作组有人额度用完了', '工作组收尾出错', '工作组预算快用完了'];
export function teamTrayNotes(store: Store, limit = 20): { id: number; team: number; title: string; body: string; at: string; warn: boolean }[] {
	const rows = store.db
		.prepare(`select id, team_id, plain, data, created_at from team_messages where kind = 'notice_user' and data like '%"tray"%' order by id desc limit ?`)
		.all(limit) as { id: number; team_id: number; plain: string; data: string | null; created_at: string }[];
	const out: { id: number; team: number; title: string; body: string; at: string; warn: boolean }[] = [];
	for (const r of rows) {
		let d: Record<string, unknown> = {};
		try {
			d = r.data ? JSON.parse(r.data) : {};
		} catch {
			continue;
		}
		if (typeof d.tray !== 'string' || !d.tray) continue;
		const body = typeof d.trayBody === 'string' && d.trayBody ? d.trayBody : String(r.plain ?? '').replace(/（命令行：[^）]*）/g, '');
		out.push({ id: r.id, team: r.team_id, title: `${d.tray}（#${r.team_id}）`, body: oneLine(body, 240), at: r.created_at, warn: d.trayWarn === true || TRAY_WARN.includes(d.tray) });
	}
	return out.reverse();
}

// GET /api/team/:id/handoff：面板上“看交接”（读共享区那份；最多 200KB）
export function handoffText(store: Store, teamId: number): { path: string; rel: string; text: string } {
	const team = getTeam(store, teamId);
	if (!team) throw new TeamApiError(404, `没有工作组 #${teamId}`);
	if (!team.handoff_path || !fs.existsSync(team.handoff_path)) throw new TeamApiError(404, `工作组 #${teamId} 还没有交接`);
	const buf = fs.readFileSync(team.handoff_path);
	const text = buf.subarray(0, 200_000).toString('utf8').replace(/^\uFEFF/, '');
	return { path: team.handoff_path, rel: handoffRel(teamId), text: safeText(text) };
}
