// 工作组的数据库读写（表结构在 src/db.ts 的 TEAM_SCHEMA）。函数都接 Store，直接用 store.db，免得 db.ts 继续变长
import type { DatabaseSync } from 'node:sqlite';
import type { Store, Task } from '../db.ts';

type Row = Record<string, unknown>;

// 还在进行的组（中转要扫它们的发件箱）
export const ACTIVE_TEAM_STATUSES = ['forming', 'running', 'paused', 'budget', 'needs_you', 'wrapping'];

export type TeamRow = {
	id: number;
	project: string;
	title: string;
	goal: string;
	status: string;
	reason: string | null;
	dir: string;
	team_branch: string;
	start_sha: string;
	leader_task_id: number | null;
	// 1 = 按全局复核设置；0 = 这个组的活不复核
	review: number;
	auto_merge_main: number;
	// 1 = 组长第一批活先给你看，你批准后才进任务池
	approve_first: number;
	budget_usd: number | null;
	budget_tokens: number | null;
	budget_warned: number;
	// 第 5 步：0 没挡 / 1 到了预算 100%（不派新活、不叫醒组长）/ 2 到了 120%（全部叫停）
	budget_hold: number;
	handoff_path: string | null;
	handoff_at: string | null;
	// 第 5d 步：联网查资料 / 本机工具两个开关（0 / 1）
	net_read: number;
	local_tools: number;
	finished_at: string | null;
	max_items: number;
	max_streak: number;
	max_members: number;
	event_cursor: number;
	chat_cursor: number;
	beat_at: string | null;
	created_at: string;
	updated_at: string;
};

export type MemberRow = {
	id: number;
	team_id: number;
	idx: number;
	role: 'leader' | 'member';
	agent: string;
	model: string | null;
	effort: string | null;
	dir: string;
	session_id: string | null;
	dsh_home: string;
	state: string;
	current_task_id: number | null;
	streak: number;
	done_count: number;
	read_roots: string[];
	last_progress: string | null;
	last_progress_at: string | null;
	run_started_at: string | null;
	run_ended_at: string | null;
	agent_pid: number | null;
	// 第 3a 步：上一件活开工时的工作组分支提交（算“别人最近改了哪些文件”的起点）；1 = 已经通知过组长“它空了”
	last_base_sha: string | null;
	idle_notified: number;
};

export type MessageRow = {
	id: number;
	team_id: number;
	client_id: string | null;
	src: string;
	dst: string;
	kind: string;
	task_id: number | null;
	ref_id: number | null;
	state: string | null;
	level: number | null;
	data: Record<string, unknown> | null;
	plain: string;
	body: string | null;
	reply: Reply | null;
	reply_written: number;
	// 在哪次叫醒交给了组长（team_wakes.id）；组长漏答了几次
	wake_id: number | null;
	skip_count: number;
	created_at: string;
	done_at: string | null;
};

// 回执 / 回复：写进发件人的 inbox/re-<client_id>.json。同一封信的第二次回复（例如先“转给用户”、之后批 / 拒）
// ver = 2、3…，写成 re-<client_id>-v2.json，不和已经看过的第一次回复撞名
export type Reply = { v: 1; client_id: string; ok: boolean; code: string; text: string; data?: Record<string, unknown>; ver?: number };

export type NewMessage = {
	client_id?: string | null;
	src: string;
	dst: string;
	kind: string;
	task_id?: number | null;
	ref_id?: number | null;
	state?: string | null;
	level?: number | null;
	data?: Record<string, unknown> | null;
	plain: string;
	body?: string | null;
	event_id?: number | null;
	reply?: Reply | null;
	created_at: string;
};

const json = (v: unknown, empty: unknown) => (v == null || v === '' ? empty : JSON.parse(String(v)));

const toTeam = (r: Row): TeamRow => r as unknown as TeamRow;
const toMember = (r: Row): MemberRow => ({ ...(r as unknown as MemberRow), read_roots: json(r.read_roots, []) });
const toMessage = (r: Row): MessageRow => ({ ...(r as unknown as MessageRow), data: json(r.data, null), reply: json(r.reply, null) });

// “先查再写”的地方都包在事务里：面板、命令行可能是别的进程。begin immediate 一开始就拿写锁；
// 已经在事务里（同一个连接）就用 savepoint 嵌套
const depth = new WeakMap<DatabaseSync, number>();
export function tx<T>(store: Store, fn: () => T): T {
	const db = store.db;
	const d = depth.get(db) ?? 0;
	const sp = `sp${d}`;
	db.exec(d === 0 ? 'begin immediate' : `savepoint ${sp}`);
	depth.set(db, d + 1);
	try {
		const out = fn();
		db.exec(d === 0 ? 'commit' : `release ${sp}`);
		return out;
	} catch (e) {
		db.exec(d === 0 ? 'rollback' : `rollback to ${sp}; release ${sp}`);
		throw e;
	} finally {
		depth.set(db, d);
	}
}

// ---------- 组 ----------

export function insertTeam(
	store: Store,
	t: {
		project: string;
		title: string;
		goal: string;
		status?: string;
		dir: string;
		teamBranch: string;
		startSha: string;
		maxItems?: number;
		maxStreak?: number;
		maxMembers?: number;
		review?: boolean;
		autoMergeMain?: boolean;
		approveFirst?: boolean;
		budgetUsd?: number | null;
		budgetTokens?: number | null;
		at: string;
	},
): number {
	const r = store.db
		.prepare(
			`insert into teams (project, title, goal, status, dir, team_branch, start_sha, max_items, max_streak, max_members, review, auto_merge_main, approve_first, budget_usd, budget_tokens, created_at, updated_at)
			 values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		.run(
			t.project,
			t.title,
			t.goal,
			t.status ?? 'forming',
			t.dir,
			t.teamBranch,
			t.startSha,
			t.maxItems ?? 40,
			t.maxStreak ?? 15,
			t.maxMembers ?? 4,
			t.review === false ? 0 : 1,
			t.autoMergeMain === false ? 0 : 1,
			t.approveFirst ? 1 : 0,
			t.budgetUsd ?? null,
			t.budgetTokens ?? null,
			t.at,
			t.at,
		);
	return Number(r.lastInsertRowid);
}

export function listTeams(store: Store): TeamRow[] {
	return (store.db.prepare('select * from teams order by id desc').all() as Row[]).map(toTeam);
}

export function getTeam(store: Store, id: number): TeamRow | null {
	const r = store.db.prepare('select * from teams where id = ?').get(id) as Row | undefined;
	return r ? toTeam(r) : null;
}

export function activeTeams(store: Store): TeamRow[] {
	const marks = ACTIVE_TEAM_STATUSES.map(() => '?').join(', ');
	return (store.db.prepare(`select * from teams where status in (${marks}) order by id`).all(...ACTIVE_TEAM_STATUSES) as Row[]).map(toTeam);
}

// 组还没结束（done / cancelled 以外）的编号；清理、归档要绕开这些组的活
export function unfinishedTeamIds(store: Store): Set<number> {
	return new Set((store.db.prepare(`select id from teams where status not in ('done', 'cancelled')`).all() as Row[]).map((r) => Number(r.id)));
}

const TEAM_FIELDS = new Set(['status', 'reason', 'event_cursor', 'chat_cursor', 'leader_task_id', 'finished_at', 'beat_at', 'dir', 'team_branch', 'start_sha', 'budget_usd', 'budget_tokens', 'budget_warned', 'budget_hold', 'handoff_path', 'handoff_at']);
export function updateTeam(store: Store, id: number, fields: Partial<Record<string, string | number | null>>, at: string): void {
	const keys = Object.keys(fields).filter((k) => TEAM_FIELDS.has(k));
	if (!keys.length) return;
	store.db.prepare(`update teams set ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? where id = ?`).run(...keys.map((k) => fields[k] ?? null), at, id);
}

// ---------- 座位 ----------

export function insertMember(
	store: Store,
	m: { teamId: number; idx: number; role: 'leader' | 'member'; agent: string; model?: string | null; effort?: string | null; dir: string; dshHome: string },
): number {
	const r = store.db
		.prepare('insert into team_members (team_id, idx, role, agent, model, effort, dir, dsh_home) values (?, ?, ?, ?, ?, ?, ?, ?)')
		.run(m.teamId, m.idx, m.role, m.agent, m.model ?? null, m.effort ?? null, m.dir, m.dshHome);
	return Number(r.lastInsertRowid);
}

export function getMember(store: Store, id: number): MemberRow | null {
	const r = store.db.prepare('select * from team_members where id = ?').get(id) as Row | undefined;
	return r ? toMember(r) : null;
}

export function membersOf(store: Store, teamId: number): MemberRow[] {
	return (store.db.prepare('select * from team_members where team_id = ? order by idx').all(teamId) as Row[]).map(toMember);
}

const MEMBER_FIELDS = new Set([
	'state',
	'current_task_id',
	'session_id',
	'streak',
	'done_count',
	'last_base_sha',
	'read_roots',
	'last_progress',
	'last_progress_at',
	'run_started_at',
	'run_ended_at',
	'agent_pid',
	'dir',
	'idle_notified',
	// 第 3b 步：组长 member 命令换座位的模型 / 强度
	'model',
	'effort',
]);
export function updateMember(store: Store, id: number, fields: Partial<Record<string, unknown>>): void {
	const keys = Object.keys(fields).filter((k) => MEMBER_FIELDS.has(k));
	if (!keys.length) return;
	const values = keys.map((k) => {
		const v = fields[k];
		return (v !== null && typeof v === 'object' ? JSON.stringify(v) : v) as string | number | null;
	});
	store.db.prepare(`update team_members set ${keys.map((k) => `${k} = ?`).join(', ')} where id = ?`).run(...values, id);
}

// ---------- 消息 ----------

export function insertMessage(store: Store, teamId: number, m: NewMessage): number {
	const r = store.db
		.prepare(
			`insert into team_messages (team_id, client_id, src, dst, kind, task_id, ref_id, state, level, data, plain, body, event_id, reply, created_at)
			 values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		.run(
			teamId,
			m.client_id ?? null,
			m.src,
			m.dst,
			m.kind,
			m.task_id ?? null,
			m.ref_id ?? null,
			m.state ?? null,
			m.level ?? null,
			m.data ? JSON.stringify(m.data) : null,
			m.plain,
			m.body ?? null,
			m.event_id ?? null,
			m.reply ? JSON.stringify(m.reply) : null,
			m.created_at,
		);
	return Number(r.lastInsertRowid);
}

export function getMessage(store: Store, id: number): MessageRow | null {
	const r = store.db.prepare('select * from team_messages where id = ?').get(id) as Row | undefined;
	return r ? toMessage(r) : null;
}

export function messageByClient(store: Store, teamId: number, src: string, clientId: string): MessageRow | null {
	const r = store.db.prepare('select * from team_messages where team_id = ? and src = ? and client_id = ?').get(teamId, src, clientId) as Row | undefined;
	return r ? toMessage(r) : null;
}

export function messagesOf(store: Store, teamId: number, afterId = 0, limit = 1000): MessageRow[] {
	return (store.db.prepare('select * from team_messages where team_id = ? and id > ? order by id limit ?').all(teamId, afterId, limit) as Row[]).map(toMessage);
}

// 给某条消息写上回复（例如组长回答了问题）；之后中转会把它写进发件人的收件箱
// 组长回答 / 批申请（第 2b 步调用）。这封信之前已经有过回复（例如先回了 TO_USER），新的回复版本号加 1，
// 中转会写成另一个文件，组员的收件箱里能看到最终结果
export function setReply(store: Store, id: number, reply: Reply, fields: { state?: string; done_at?: string } = {}): void {
	const old = getMessage(store, id)?.reply ?? null;
	const ver = old ? (old.ver ?? 1) + 1 : 1;
	const next: Reply = ver > 1 ? { ...reply, ver } : reply;
	store.db
		.prepare('update team_messages set reply = ?, reply_written = 0, state = coalesce(?, state), done_at = coalesce(?, done_at) where id = ?')
		.run(JSON.stringify(next), fields.state ?? null, fields.done_at ?? null, id);
}

// 改消息的数据（JSON 整个替换）
export function setMessageData(store: Store, id: number, data: Record<string, unknown>): void {
	store.db.prepare('update team_messages set data = ? where id = ?').run(JSON.stringify(data), id);
}

// 第 5b 步（冒烟 K3）：同一件事给你和给组长 / 全组各写了一条时，把不是给你的那条标成“和 ofId 是同一件事”。
// 面板时间线里两条都在当前过滤结果里时只显示给你的那条（data.dup_of；数据库里两条都留着，组长照样收得到）
export function markDup(store: Store, id: number, ofId: number): void {
	const m = getMessage(store, id);
	if (!m || id === ofId) return;
	setMessageData(store, id, { ...(m.data ?? {}), dup_of: ofId });
}

// 第 5b 步挑错（面板 1 / 面板 8）：给你的通知里带某个标记（data.<key> = 1）、还没看过的，标成看过（置顶卡片收起，时间线里照样在）。
// 用在“事情已经过去了”的时候：合主干成功后收起“完成了但没合主干”，组继续 / 完成后收起“退回了，工作组先暂停了”
export function seeNotices(store: Store, teamId: number, key: string, at: string): number {
	const rows = store.db.prepare(`select id from team_messages where team_id = ? and kind = 'notice_user' and json_extract(data, '$.' || ?) = 1 and json_extract(data, '$.seen_at') is null`).all(teamId, key) as { id: number }[];
	for (const r of rows) {
		const m = getMessage(store, Number(r.id));
		if (m) setMessageData(store, m.id, { ...(m.data ?? {}), seen_at: at });
	}
	return rows.length;
}

export function setMessageState(store: Store, id: number, state: string, doneAt?: string): void {
	store.db.prepare('update team_messages set state = ?, done_at = coalesce(?, done_at) where id = ?').run(state, doneAt ?? null, id);
}

// 有回复还没写成文件的消息
export function pendingReplies(store: Store, teamId: number): MessageRow[] {
	return (store.db.prepare('select * from team_messages where team_id = ? and reply is not null and reply_written = 0 order by id').all(teamId) as Row[]).map(toMessage);
}

export function markReplyWritten(store: Store, id: number): void {
	store.db.prepare('update team_messages set reply_written = 1 where id = ?').run(id);
}

// 要推送进组员收件箱的消息：发给某个座位或全组、状态还是 new
export function pendingPushes(store: Store, teamId: number): MessageRow[] {
	return (
		store.db.prepare(`select * from team_messages where team_id = ? and state = 'new' and (dst = 'all' or dst like 'member:%') order by id`).all(teamId) as Row[]
	).map(toMessage);
}

export function countFromSince(store: Store, teamId: number, src: string, sinceIso: string): number {
	const r = store.db.prepare('select count(*) as n from team_messages where team_id = ? and src = ? and client_id is not null and created_at >= ?').get(teamId, src, sinceIso) as Row;
	return Number(r.n);
}

// 发件人还在等的问题 / 申请
export function openAsks(store: Store, teamId: number, src?: string): MessageRow[] {
	const sql = `select * from team_messages where team_id = ? and ((kind = 'ask' and state = 'open') or (kind = 'request' and state = 'pending'))${src ? ' and src = ?' : ''} order by id`;
	const args: (string | number)[] = src ? [teamId, src] : [teamId];
	return (store.db.prepare(sql).all(...args) as Row[]).map(toMessage);
}

// ---------- 问题清单 ----------

export type IssueRow = { id: number; team_id: number; task_id: number | null; member_id: number | null; kind: string; title: string; owner: string; state: string; ref: string | null; opened_at: string };

// 同一件事（同组、同种类、同 ref，或同一件活的同种类）已经开着就不重复开
export function openIssue(store: Store, teamId: number, i: { kind: string; title: string; owner: string; taskId?: number | null; memberId?: number | null; ref?: string | null; msgId?: number | null; at: string }): number {
	const existing = store.db
		.prepare(`select id from team_issues where team_id = ? and kind = ? and state = 'open' and coalesce(ref, '') = ? and coalesce(task_id, 0) = ?`)
		.get(teamId, i.kind, i.ref ?? '', i.taskId ?? 0) as Row | undefined;
	if (existing) return Number(existing.id);
	const r = store.db
		.prepare('insert into team_issues (team_id, task_id, member_id, kind, title, owner, ref, opened_msg, opened_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)')
		.run(teamId, i.taskId ?? null, i.memberId ?? null, i.kind, i.title, i.owner, i.ref ?? null, i.msgId ?? null, i.at);
	return Number(r.lastInsertRowid);
}

// 关掉问题：按种类 + （这件活 或 ref）。返回关了几条
export function closeIssues(store: Store, teamId: number, f: { kinds: string[]; taskId?: number | null; ref?: string | null; msgId?: number | null; at: string }): number {
	const marks = f.kinds.map(() => '?').join(', ');
	const cond = f.ref != null ? 'ref = ?' : 'task_id = ?';
	const r = store.db
		.prepare(`update team_issues set state = 'resolved', resolved_msg = ?, resolved_at = ? where team_id = ? and state = 'open' and kind in (${marks}) and ${cond}`)
		.run(f.msgId ?? null, f.at, teamId, ...f.kinds, (f.ref ?? f.taskId ?? null) as string | number | null);
	return Number(r.changes);
}

// 第 5b 步（冒烟 K2）：工作组的活取消了（组长 cancel、你在面板上取消、整个组取消、组结束时没合完的……），
// 它名下归组长 / 归你的“这件活出了什么事”一类问题（验收没过、这一轮出错、合并冲突 / 出错、额度中断、认领冲突）一起关掉，
// 不然问题清单里一直挂着一件已经不做的活。审计拦截、环境问题（只能你点“知道了”）、等批的申请 / 问题（跟着消息走）不在这里关。
// 每次 tick 扫一遍（一条 update），所有取消的路径都管得到
export const CANCEL_CLOSES = ['gate_fail', 'agent_error', 'merge_conflict', 'merge_error', 'quota_stop', 'claim_conflict'];
export function closeIssuesOfCancelled(store: Store, at: string): number {
	const marks = CANCEL_CLOSES.map(() => '?').join(', ');
	const r = store.db
		.prepare(
			`update team_issues set state = 'resolved', resolved_at = ? where state = 'open' and kind in (${marks}) and owner in ('leader', 'user')
			 and task_id in (select id from tasks where status = 'cancelled' and team_id is not null)`,
		)
		.run(at, ...CANCEL_CLOSES);
	return Number(r.changes);
}

export function issuesOf(store: Store, teamId: number, state?: string): IssueRow[] {
	const sql = `select * from team_issues where team_id = ?${state ? ' and state = ?' : ''} order by id`;
	const args: (string | number)[] = state ? [teamId, state] : [teamId];
	return store.db.prepare(sql).all(...args) as unknown as IssueRow[];
}

// ---------- 这个组的活 ----------

export function teamTasks(store: Store, teamId: number): Task[] {
	return (store.db.prepare('select id from tasks where team_id = ? order by id').all(teamId) as Row[]).map((r) => store.getTask(Number(r.id))!).filter(Boolean);
}

// ---------- 叫醒组长（team_wakes，第 2b 步） ----------

export type WakeRow = {
	id: number;
	team_id: number;
	task_id: number;
	cutoff_msg_id: number;
	reason: string;
	first: number;
	urgent: number;
	started_at: string;
	ended_at: string | null;
	outcome: string | null;
	actions: number;
};

export function insertWake(store: Store, w: { teamId: number; taskId: number; cutoff: number; reason: string; first?: boolean; urgent?: boolean; at: string }): number {
	const r = store.db
		.prepare('insert into team_wakes (team_id, task_id, cutoff_msg_id, reason, first, urgent, started_at) values (?, ?, ?, ?, ?, ?, ?)')
		.run(w.teamId, w.taskId, w.cutoff, w.reason, w.first ? 1 : 0, w.urgent ? 1 : 0, w.at);
	return Number(r.lastInsertRowid);
}

export function getWake(store: Store, id: number): WakeRow | null {
	return (store.db.prepare('select * from team_wakes where id = ?').get(id) as unknown as WakeRow | undefined) ?? null;
}

// 这个组还没结束的那次叫醒（同时只会有一次）
export function openWake(store: Store, teamId: number): WakeRow | null {
	return (store.db.prepare('select * from team_wakes where team_id = ? and ended_at is null order by id desc limit 1').get(teamId) as unknown as WakeRow | undefined) ?? null;
}

export function wakesOf(store: Store, teamId: number): WakeRow[] {
	return store.db.prepare('select * from team_wakes where team_id = ? order by id').all(teamId) as unknown as WakeRow[];
}

export function endWake(store: Store, id: number, outcome: string, at: string): void {
	store.db.prepare('update team_wakes set ended_at = coalesce(ended_at, ?), outcome = ? where id = ?').run(at, outcome, id);
}

// 组长这一轮发了一条有效命令
export function bumpWakeActions(store: Store, teamId: number): void {
	const w = openWake(store, teamId);
	if (w) store.db.prepare('update team_wakes set actions = actions + 1 where id = ?').run(w.id);
}

// 组长待办（架构 9.1）：发给组长、还没处理的消息。交给过某次叫醒、那次叫醒还没结束的不算（组长正在处理）
export function leaderTodo(store: Store, teamId: number, upTo = Number.MAX_SAFE_INTEGER): MessageRow[] {
	return (
		store.db
			.prepare(
				`select m.* from team_messages m left join team_wakes w on w.id = m.wake_id
				 where m.team_id = ? and m.dst = 'leader' and m.state in ('open', 'pending', 'new', 'delivered') and m.id <= ?
				 and (m.wake_id is null or w.ended_at is not null) order by m.id`,
			)
			.all(teamId, upTo) as Row[]
	).map(toMessage);
}

export function maxMessageId(store: Store, teamId: number): number {
	return Number((store.db.prepare('select coalesce(max(id), 0) as m from team_messages where team_id = ?').get(teamId) as Row).m);
}

// ---------- 合进项目主干的每一版（第 3b 步） ----------

export type ReleaseRow = {
	id: number;
	team_id: number;
	n: number;
	state: string;
	team_sha: string;
	before_sha: string;
	merge_sha: string | null;
	zip_path: string | null;
	zip_sha256: string | null;
	rollback_from: string | null;
	revert_sha: string | null;
	requested_by: string;
	note: string | null;
	tasks: number[];
	reapplied_by: number | null;
	error: string | null;
	created_at: string;
	updated_at: string;
};

const toRelease = (r: Row): ReleaseRow => ({
	...(r as unknown as ReleaseRow),
	id: Number(r.id),
	team_id: Number(r.team_id),
	n: Number(r.n),
	tasks: JSON.parse(String(r.tasks ?? '[]')),
	reapplied_by: r.reapplied_by == null ? null : Number(r.reapplied_by),
});

export function insertRelease(store: Store, r: { teamId: number; teamSha: string; beforeSha: string; by: string; note: string | null; tasks: number[]; at: string }): ReleaseRow {
	const n = Number((store.db.prepare('select coalesce(max(n), 0) as m from team_releases where team_id = ?').get(r.teamId) as Row).m) + 1;
	const res = store.db
		.prepare(`insert into team_releases (team_id, n, state, team_sha, before_sha, requested_by, note, tasks, created_at, updated_at) values (?, ?, 'preparing', ?, ?, ?, ?, ?, ?, ?)`)
		.run(r.teamId, n, r.teamSha, r.beforeSha, r.by, r.note, JSON.stringify(r.tasks), r.at, r.at);
	return getRelease(store, Number(res.lastInsertRowid))!;
}

export function getRelease(store: Store, id: number): ReleaseRow | null {
	const r = store.db.prepare('select * from team_releases where id = ?').get(id) as Row | undefined;
	return r ? toRelease(r) : null;
}

export function releasesOf(store: Store, teamId: number): ReleaseRow[] {
	return (store.db.prepare('select * from team_releases where team_id = ? order by n').all(teamId) as Row[]).map(toRelease);
}

// 还没走完的（重启恢复用）：所有组
export function unfinishedReleases(store: Store): ReleaseRow[] {
	return (store.db.prepare(`select * from team_releases where state in ('preparing', 'zipped', 'advanced', 'rolling_back') order by id`).all() as Row[]).map(toRelease);
}

const RELEASE_FIELDS = new Set(['state', 'merge_sha', 'zip_path', 'zip_sha256', 'rollback_from', 'revert_sha', 'error', 'tasks', 'reapplied_by']);
export function updateRelease(store: Store, id: number, fields: Partial<Record<string, string | number | null | number[]>>, at: string): void {
	const keys = Object.keys(fields).filter((k) => RELEASE_FIELDS.has(k));
	if (!keys.length) return;
	const values = keys.map((k) => {
		const v = fields[k];
		return (Array.isArray(v) ? JSON.stringify(v) : v) as string | number | null;
	});
	store.db.prepare(`update team_releases set ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? where id = ?`).run(...values, at, id);
}
