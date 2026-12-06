// 第 5d 步第三段（设计 D.4、D.6、I 节）：审计记录给人看的样子——面板卡片、“越界记录”页签、看板标签、顶栏计数、
// 托盘提醒、命令行 dispatch audit 共用这里，保证几处写法一样。只读数据库（托盘提醒例外：要记下提醒过几次）
import type { AuditRecord } from './audit-records.ts';
import { checkedText, DELETE_VERB, getRecord, OUTSIDE_RULES, whyOf } from './audit-records.ts';
import type { Store } from './db.ts';
import { agentLabel, oneLine, safeText, seatLabel, taskLabel } from './team/plain.ts';
import { getMember, getTeam } from './team/store.ts';

// 放行时“太长看不全”的线（和 audit.ts approvableOf 同一个数）
export const ALLOW_MAX_CHARS = 4000;
export const ALLOW_MAX_LINES = 50;

const TIER_TEXT: Record<string, string> = { low: '越界（只提醒）', leader: '组长能放行的高危', user: '只有你能放行的高危', forbid: '禁止' };

// 记录现在的状态，写给人看
function stateText(r: AuditRecord): string {
	switch (r.state) {
		case 'new':
			return r.role === 'member' ? '组长还没看' : '还没看';
		case 'ok':
			return '组长看过 · 正常';
		case 'bad':
			return '组长看过 · 不正常';
		case 'unreviewed':
			return '组长没复查（交给你看）';
		case 'seen':
			return '你看过了';
		case 'done':
			return '已终止';
		case 'pending':
			return '正在停下';
		case 'waiting':
			return r.wait_for === 'leader' ? '等组长放行' : '等你放行';
		case 'approved':
			return `已放行（${r.review_by === 'leader' ? '组长' : '你'}）`;
		case 'denied':
			return `没放行（${r.review_by === 'leader' ? '组长' : '你'}）`;
		case 'closed':
			return '已关掉（没被放行）';
		default:
			return r.state;
	}
}

// 联网类规则（放行后能不能做成要看沙盒断不断网）
const NET_RULES = new Set(['bypass:network', 'unc_net', 'net_tool', 'codex_web_search', 'mcp_tool']);

// D.6：放行后在各家能不能做成（卡片上“放行后能不能做成”那一行）
export function afterAllowText(agent: string, rule: string): string {
	if (rule === 'agy_auto_mode') return '这是 agy 自己的设置问题，放行也没用。点“不行”后可以换别家接手。';
	if (rule === 'escalation' || rule === 'bypass:sandbox') return '放行也不会真的给它更高权限，只是让它接着做。';
	if (agent === 'claude' || agent === 'claude-api') return 'Claude 自己只允许跑验收命令和调度器工具，这条命令多半会被它自己拒绝；放行只是让它接着做别的。';
	// 第 5d 步挑错（面板 7）：按规则分开写——联网类说断不断网，读写文件类说会不会真的读写（原来一律说断网，读钥匙的卡片答非所问）
	const net = NET_RULES.has(rule);
	if (agent === 'codex') return net ? 'Codex 的沙盒断网，联网命令放行了也连不上（没有实测过）。' : 'Codex 读文件多半照样读得到；写工作区以外多半会被沙盒挡住（没有实测过）。';
	if (agent === 'dsh') return net ? '调度器不再拦；DeepSeek 的沙盒断不断网没有核实过，可能真的会联网。' : '调度器不再拦，DeepSeek 会真的照做（读写那个位置、运行那条命令）。';
	if (agent === 'gemini' || agent === 'agy-claude') return 'Gemini 自己会拒绝白名单外的命令，放行后这一轮很可能直接结束，算一轮失败。';
	return '调度器这一步不再拦，它自己的限制有没有用没有核实过。';
}

// 为什么不能放行（能放行返回空串）
export function cantAllowWhy(r: Pick<AuditRecord, 'approvable' | 'full_len' | 'full_lines' | 'rule' | 'tier'>): string {
	if (r.rule === 'paid_image' || r.tier === 'forbid') return '付费生图规定不让 AI 跑，只能点“不行”';
	if (r.rule === 'agy_auto_mode') return '放行也没用：这是 agy 自己的设置问题';
	if (r.full_len > ALLOW_MAX_CHARS || r.full_lines > ALLOW_MAX_LINES) return `太长了（${r.full_len} 字 / ${r.full_lines} 行），看不全就不让放行`;
	if (!r.approvable) return '这条不能放行，只能点“不行”';
	return '';
}

// 谁在跑：“2 号（DeepSeek）”“组长（Claude）”“DeepSeek”
function whoOf(store: Store, r: AuditRecord): string {
	if (r.member_id) {
		const m = getMember(store, r.member_id);
		if (m) return seatLabel(m);
	}
	if (r.role === 'leader') return `组长（${agentLabel(r.agent)}）`;
	return agentLabel(r.agent);
}

// 命中的那几段原文（面板标黄用；按原文里找得到的为准）
function marksOf(r: AuditRecord): string[] {
	const out = new Set<string>();
	for (const h of r.hits) {
		if (h.level === 'ok' || !h.text) continue;
		if (r.full_text.toLowerCase().includes(h.text.toLowerCase())) out.add(safeText(h.text));
	}
	return [...out].slice(0, 10);
}

// 这一轮 AI 最后说的话（卡片上“AI 自己写的理由（不一定可信）”）
function aiTextOf(store: Store, r: AuditRecord): string {
	if (!r.attempt_id) return '';
	const a = store.db.prepare('select final_text from attempts where id = ?').get(r.attempt_id) as { final_text: string | null } | undefined;
	return a?.final_text ? safeText(oneLine(a.final_text, 600)) : '';
}

// D.6：DSH 写工作区外被沙盒挡住后紧跟着申请提权——同一轮先有越界、再有 escalation
function escalationAfterOutside(store: Store, r: AuditRecord): boolean {
	if (r.rule !== 'escalation' || r.attempt_id == null) return false;
	return Boolean(store.db.prepare(`select 1 from audit_records where attempt_id = ? and id < ? and action = 'note' and rule in ('outside_write', 'tool_outside', 'readonly_write', 'readonly_redirect', 'tool_readonly') limit 1`).get(r.attempt_id, r.id));
}

export type AuditRecordView = ReturnType<typeof recordView>;

// 原文是“工具名 {参数 JSON}”（describeCall 对非命令类工具的写法）时，拆出工具名和要碰的文件；是命令就返回 null
export function callOf(full: string): { tool: string; file: string | null } | null {
	const m = /^(\S+) (\{[\s\S]*\})$/.exec(full);
	if (!m) return null;
	try {
		const o = JSON.parse(m[2]) as Record<string, unknown>;
		const pick = [o.file_path, o.path, o.notebook_path, o.filePath, o.absolute_path, Array.isArray(o.paths) ? o.paths[0] : undefined].find((x) => typeof x === 'string' && x);
		return { tool: m[1], file: typeof pick === 'string' ? safeText(pick) : null };
	} catch {
		return null;
	}
}

// 一条记录给面板 / 命令行看的样子（命令原文过 safeText；面板一律按纯文本显示）
export function recordView(store: Store, r: AuditRecord) {
	const t = store.getTask(r.task_id);
	const no = cantAllowWhy(r);
	const escal = escalationAfterOutside(store, r);
	const attemptNo = r.attempt_id ? (store.db.prepare('select n from attempts where id = ?').get(r.attempt_id) as { n: number } | undefined)?.n ?? null : null;
	// 卡片标题分三种（D.4）：等你放行（普通任务 / 组长）、组长转给你的、只有你能放行的（组员的用户档）
	const kind = r.state !== 'waiting' ? null : r.wait_for === 'leader' ? 'leader' : r.role === 'member' ? (r.tier === 'user' && !r.review_note ? 'userOnly' : 'asked') : 'you';
	const title = t ? `『${oneLine(t.title, 40)}』` : `#${r.task_id}`;
	// 第 5d 步挑错（面板 9）：组长那件活的标题自带“组长：”，卡片标题改用组名
	const team = r.team_id ? getTeam(store, r.team_id) : null;
	const teamTitle = team ? `工作组 #${team.id}『${oneLine(team.title, 40)}』` : title;
	// 第 5d 步挑错（面板 10）：文件类工具不写成“命令”：原文是“工具名 + 参数 JSON”时取出路径单独显示
	const call = callOf(r.full_text);
	return {
		id: r.id,
		ref: `A${r.id}`,
		taskId: r.task_id,
		taskTitle: t?.title ?? '',
		taskLabel: t ? taskLabel(t) : `#${r.task_id}`,
		taskStatus: t?.status ?? null,
		teamId: r.team_id,
		role: r.role,
		who: whoOf(store, r),
		agent: r.agent,
		attemptNo,
		tool: r.tool,
		rule: r.rule,
		tier: r.tier,
		tierText: TIER_TEXT[r.tier] ?? r.tier,
		action: r.action,
		state: r.state,
		stateText: stateText(r),
		waitFor: r.wait_for,
		// 卡片用的标题
		kind,
		cardTitle:
			kind === 'asked'
				? `组长转给你的：${title}${whoOf(store, r)}的一条命令`
				: kind === 'userOnly'
					? `只有你能放行的：${title}${whoOf(store, r)}的一条命令`
					: kind === 'leader'
						? `${title}${whoOf(store, r)}的一条命令在等组长放行`
						: r.role === 'leader'
							? `组长的命令等你放行：${teamTitle}`
							: `${title}停下来等你放行`,
		userOnlyWhy: r.tier === 'user' ? '这类会动登录凭据 / 电脑权限 / 只有你能用的命令，规定只能你自己决定' : '',
		plain: r.plain,
		why: whyOf(r.rule),
		snippet: safeText(r.snippet),
		fullText: safeText(r.full_text),
		fullLen: r.full_len,
		fullLines: r.full_lines,
		marks: marksOf(r),
		repeat: r.repeat,
		checked: checkedText(r),
		callTool: call?.tool ?? null,
		callFile: call?.file ?? null,
		approvable: !no,
		cantAllow: no,
		afterAllow: afterAllowText(r.agent, r.rule),
		escalationNote: escal ? `它是因为写工作区以外被沙盒挡住才自动申请的；放行也不会真的给它更高权限，通常直接点“${r.role === 'task' ? '不行' : r.role === 'leader' ? '不行，让组长换个做法（工作组继续）' : '不行，换个做法'}”就好` : '',
		recommendDeny: escal,
		aiText: r.state === 'waiting' ? aiTextOf(store, r) : '',
		reviewBy: r.review_by,
		reviewNote: r.review_note ? safeText(r.review_note) : null,
		createdAt: r.created_at,
		updatedAt: r.updated_at,
	};
}

const rowsToRecords = (store: Store, rows: { id: number }[]): AuditRecord[] => rows.map((x) => getRecord(store, Number(x.id))).filter((x): x is AuditRecord => Boolean(x));

// GET /api/audit?task=N|team=N、dispatch audit：列表 + 按活分组（越界记录页签“以活的标题 + 谁打头”）
export function auditList(store: Store, o: { task?: number; team?: number; limit?: number }) {
	const limit = Math.max(1, Math.min(2000, o.limit ?? 500));
	const rows =
		o.task != null
			? (store.db.prepare('select id from audit_records where task_id = ? order by id desc limit ?').all(o.task, limit) as { id: number }[])
			: o.team != null
				? (store.db.prepare('select id from audit_records where team_id = ? order by id desc limit ?').all(o.team, limit) as { id: number }[])
				: (store.db.prepare('select id from audit_records order by id desc limit ?').all(limit) as { id: number }[]);
	const records = rowsToRecords(store, rows.reverse()).map((r) => recordView(store, r));
	const groups = new Map<string, { taskId: number; taskLabel: string; who: string; records: AuditRecordView[] }>();
	for (const r of records) {
		const key = `${r.taskId}|${r.who}`;
		if (!groups.has(key)) groups.set(key, { taskId: r.taskId, taskLabel: r.taskLabel, who: r.who, records: [] });
		groups.get(key)!.records.push(r);
	}
	return { records, groups: [...groups.values()] };
}

// D.4 的出现条件：记录 waiting 且等你，并且任务仍是“需要你处理”（组长的：组仍是 needs_you）
const SHOWN_WAITING = `a.state = 'waiting' and a.wait_for = 'user' and exists (select 1 from tasks t where t.id = a.task_id and t.status = 'needs_human')
	and (a.role != 'leader' or exists (select 1 from teams g where g.id = a.team_id and g.status = 'needs_you'))`;

// 等你放行的（卡片会出现的那些）
export function waitingForUser(store: Store, teamId?: number): AuditRecord[] {
	const rows = (teamId == null
		? store.db.prepare(`select a.id from audit_records a where ${SHOWN_WAITING} order by a.id`).all()
		: store.db.prepare(`select a.id from audit_records a where a.team_id = ? and ${SHOWN_WAITING} order by a.id`).all(teamId)) as { id: number }[];
	return rowsToRecords(store, rows);
}

// 删除 / 移动动词、越界写的规则名和 audit-records.ts 共用一份
// C.1-4：普通任务 / 组长自己的越界“异常多”（同一轮 5 条以上）或者删除类碰到工作区以外——面板置顶标“注意”
export const ALERT_MANY = 5;
export const TRAY_MANY = 20;

// alertWhy：标“注意”的原因（第 5d 步挑错 面板 5：详情里要写清楚为什么标）
export type TaskAudit = { hold: { id: number; plain: string; waitFor: string | null } | null; notes: number; alert: boolean; alertWhy: string[] };

// /api/state 用：每件任务的审计摘要（一次分组查询；没有记录的任务不在里面）
export function auditBrief(store: Store): { byTask: Map<number, TaskAudit>; waitingUser: number; waitingTasks: number } {
	const out = new Map<number, TaskAudit>();
	const get = (id: number): TaskAudit => {
		let x = out.get(id);
		if (!x) out.set(id, (x = { hold: null, notes: 0, alert: false, alertWhy: [] }));
		return x;
	};
	for (const r of store.db.prepare(`select id, task_id, plain, wait_for from audit_records where state = 'waiting' order by id`).all() as { id: number; task_id: number; plain: string; wait_for: string | null }[]) {
		get(Number(r.task_id)).hold = { id: Number(r.id), plain: r.plain, waitFor: r.wait_for };
	}
	for (const r of store.db.prepare(`select task_id, count(*) as n, max(rule in ('outside_write', 'tool_outside')) as outside from audit_records where action = 'note' and state = 'new' group by task_id`).all() as { task_id: number; n: number; outside: number }[]) {
		const x = get(Number(r.task_id));
		x.notes = Number(r.n);
	}
	// 异常多：同一轮里 5 条以上；删除类：越界写的原文里有删除 / 移动命令（只看还没人看过的）
	for (const r of store.db.prepare(`select task_id from audit_records where action = 'note' and state = 'new' and attempt_id is not null group by task_id, attempt_id having count(*) >= ?`).all(ALERT_MANY) as { task_id: number }[]) {
		const x = get(Number(r.task_id));
		x.alert = true;
		if (!x.alertWhy.includes('many')) x.alertWhy.push('many');
	}
	for (const r of store.db.prepare(`select task_id, rule, full_text from audit_records where action = 'note' and state = 'new' and rule in ('outside_write', 'tool_outside')`).all() as { task_id: number; rule: string; full_text: string }[]) {
		if (OUTSIDE_RULES.has(r.rule) && DELETE_VERB.test(r.full_text)) {
			const x = get(Number(r.task_id));
			x.alert = true;
			if (!x.alertWhy.includes('delete')) x.alertWhy.push('delete');
		}
	}
	const waitingUser = Number((store.db.prepare(`select count(*) as n from audit_records a where ${SHOWN_WAITING}`).get() as { n: number }).n);
	// 第 5d 步挑错（面板 1）：顶栏红按钮只数普通任务的（工作组的由“工作组有事等你处理”那个按钮负责，免得同一件事算两遍）
	const waitingTasks = Number((store.db.prepare(`select count(*) as n from audit_records a where a.team_id is null and ${SHOWN_WAITING}`).get() as { n: number }).n);
	return { byTask: out, waitingUser, waitingTasks };
}

// ---------- 托盘（D.4 最后一条、C.1-4） ----------

const HOUR = 3600_000;
// 等你放行的：新出现时弹一次，之后 2 小时、再之后每 24 小时各提醒一次
export function nextNotifyDue(count: number, notifiedAt: string | null): number {
	if (!count || !notifiedAt) return 0;
	return new Date(notifiedAt).getTime() + (count === 1 ? 2 * HOUR : 24 * HOUR);
}

export type AuditTrayNote = { key: string; title: string; body: string; at: string; warn: boolean };

// /api/state 的 auditNotes：托盘按 key 去重（同一条记录每次提醒的 key 不同：A12#1、A12#2）。
// 到了该提醒的时候在这里记下 notified_at / notify_count（面板和托盘谁先拉到都一样）；
// 气泡只放调度器生成的文字（大白话、任务标题），不放命令原文
export function auditTrayNotes(store: Store, nowMs = Date.now()): AuditTrayNote[] {
	const out: AuditTrayNote[] = [];
	const nowIso = new Date(nowMs).toISOString();
	const bump = store.db.prepare('update audit_records set notified_at = ?, notify_count = notify_count + 1 where id = ? and notify_count = ?');
	for (const r of waitingForUser(store)) {
		let count = r.notify_count;
		let at = r.notified_at;
		if (!count || nowMs >= nextNotifyDue(count, at)) {
			if (Number(bump.run(nowIso, r.id, count).changes)) {
				count += 1;
				at = nowIso;
			}
		}
		if (!count || !at) continue;
		const t = store.getTask(r.task_id);
		const who = whoOf(store, r);
		const head = r.role === 'leader' ? '组长有一条命令等你放行' : r.role === 'member' ? '组员有一条命令等你放行' : '有一条命令等你放行';
		out.push({
			key: `A${r.id}#${count}`,
			title: `${head}（A${r.id}${count > 1 ? `，第 ${count} 次提醒` : ''}）`,
			body: safeText(oneLine(`${t ? taskLabel(t) : `#${r.task_id}`} ${who}：它想${r.plain}。在面板上点“放行”或“不行”`, 200)),
			at,
			warn: true,
		});
	}
	// 普通任务 / 组长自己一轮里越界到 20 条：托盘提醒一次（只看最近一天的）
	const since = new Date(nowMs - 24 * HOUR).toISOString();
	for (const g of store.db
		.prepare(`select attempt_id, task_id, count(*) as n, max(created_at) as at from audit_records where role in ('task', 'leader') and action = 'note' and attempt_id is not null and created_at >= ? group by attempt_id having count(*) >= ?`)
		.all(since, TRAY_MANY) as { attempt_id: number; task_id: number; n: number; at: string }[]) {
		const t = store.getTask(Number(g.task_id));
		out.push({
			key: `N${g.attempt_id}`,
			title: '越界记录异常多',
			body: oneLine(`${t ? taskLabel(t) : `#${g.task_id}`} 这一轮已经有 ${g.n} 条碰了工作区以外的地方（只记下、没停下），在面板上看一眼`, 200),
			at: g.at,
			warn: true,
		});
	}
	return out;
}

// 工作组页置顶：组长的命令等你放行 / 组长转给你的 / 只有你能放行的（D.4）。组的预算挡着时加一句
export function teamHoldCards(store: Store, teamId: number): (AuditRecordView & { budgetNote: string; leaderNote: string })[] {
	const team = getTeam(store, teamId);
	return waitingForUser(store, teamId).map((r) => {
		const v = recordView(store, r);
		return {
			...v,
			budgetNote: team && team.budget_hold > 0 ? '预算用完了，放行后组长要等你加预算才会接着做' : '',
			leaderNote:
				r.role === 'leader'
					? '你处理之前组长不会醒；组员手上正在做的活会做完、做完的会照常合进工作组分支，但不会派新活'
					: '这件活停着，那个座位也不接新活，等你决定',
		};
	});
}
