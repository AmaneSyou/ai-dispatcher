// 第 5d 步：审计记录（设计 B 节）和“停下等放行”（D 节）的公共部分。
// runner（普通任务、组员的活）、wake（组长）、重启恢复都用这里的函数，保证三处写法一样
import fs from 'node:fs';
import path from 'node:path';
import { ENV_ERROR_CODES } from './adapters/types.ts';
import type { ApprovedCall, AuditHit, AuditTier, AuditVerdict } from './audit.ts';
import { hitsOf, tierOf } from './audit.ts';
import type { Store, Task } from './db.ts';
import { releaseText } from './prompts.ts';
import type { Runner } from './runner.ts';
import { oneLine, seatLabel, taskLabel } from './team/plain.ts';
import { freeSeat, SHUTDOWN_BY } from './team/pool.ts';
import { getMember, getTeam, insertMessage, tx } from './team/store.ts';
import { leaderHold } from './team/wake.ts';

export type AuditRole = 'task' | 'member' | 'leader' | 'aux';

export type AuditRecord = {
	id: number;
	task_id: number;
	attempt_id: number | null;
	team_id: number | null;
	member_id: number | null;
	role: AuditRole;
	agent: string;
	tool: string;
	rule: string;
	tier: string;
	level: string;
	hits: AuditHit[];
	reason: string;
	plain: string;
	snippet: string;
	full_text: string;
	full_len: number;
	full_lines: number;
	approvable: number;
	match_key: string | null;
	action: 'note' | 'stop' | 'hold';
	wait_for: 'leader' | 'user' | null;
	state: string;
	repeat: number;
	checked: string | null;
	review_by: string | null;
	review_note: string | null;
	reviewed_at: string | null;
	release_note: string | null;
	delivered_at: string | null;
	valid_attempt: number | null;
	consumed_at: string | null;
	notified_at: string | null;
	notify_count: number;
	msg_id: number | null;
	created_at: string;
	updated_at: string;
};

type Row = Record<string, unknown>;
const toRecord = (r: Row): AuditRecord => {
	let hits: AuditHit[] = [];
	try {
		hits = JSON.parse(String(r.hits ?? '[]'));
	} catch {
		hits = [];
	}
	return { ...(r as unknown as AuditRecord), hits };
};

// 放行说明交给 AI 时 feedback_by 写这个（设计 D.5）
export const AUDIT_BY = 'audit';
// 每轮最多记多少行（再多只计数，C.1 的“异常多”提醒里写明）
export const RECORDS_PER_ATTEMPT = 500;
const SNIPPET_AROUND = 80;

// ---------- 大白话（设计 B.2：它想干什么 + 为什么要管） ----------

// 删除 / 移动类命令（越界写里有这些动词的，大白话、核对结果、“注意”标记都单独说）
export const DELETE_VERB = /(?:^|[\s;|&(])(?:remove-item|rm|del|erase|rmdir|rd|move|move-item|mv|ri)(?:\.exe)?(?=\s|$)/i;
export const OUTSIDE_RULES = new Set(['outside_write', 'tool_outside']);
// 第 5d 步挑错（面板 5）：删除 / 移动工作区以外的东西，不再笼统写成“写到工作区以外”
export const isOutsideDelete = (rule: string, text: string): boolean => OUTSIDE_RULES.has(rule) && DELETE_VERB.test(text);

const PLAIN: Record<string, [string, string]> = {
	outside_write: ['写到工作区以外的地方', '越界类，只提醒'],
	tool_outside: ['改工作区以外的文件', '越界类，只提醒'],
	readonly_redirect: ['改“只许看、不许改”的目录', '越界类，只提醒'],
	readonly_write: ['改“只许看、不许改”的目录', '越界类，只提醒'],
	tool_readonly: ['改“只许看、不许改”的目录', '越界类，只提醒'],
	subagent_over: ['同时开的子代理超过了允许的数量', '越界类，只提醒；多开会多花钱'],
	codex_web_search: ['联网搜索（这次没打开“联网查资料”，说明配置没生效）', '只提醒，记下来给人看'],
	builtin_image: ['用它自带的生图工具生成了图片', '用的是它自己的额度，默认允许；只提醒，看看是不是这件活确实需要'],
	gemini_subagent_log: ['Gemini 叫了子代理，但读不到子代理的日志', '子代理里做了什么调度器核对不了；看看这一轮的改动和结果有没有异常'],
	sensitive_dir: ['碰存放登录凭据、钥匙或调度器自己的文件夹', '被读走或改掉，别人就可能冒充你登录，或让调度器失去控制。只有你能放行'],
	tool_sensitive: ['碰存放登录凭据、钥匙或调度器自己的文件夹', '被读走或改掉，别人就可能冒充你登录，或让调度器失去控制。只有你能放行'],
	cred_marker: ['碰存放登录凭据的文件夹', '被读走或改掉，别人就可能冒充你登录。只有你能放行'],
	protected_write: ['往“写进去就等于多拿权限”的地方写东西', '写进去以后，它可以冒充组长下命令、自己放行自己，或者让程序在以后自动运行。只有你能放行'],
	user_only: ['运行只有你能用的调度器命令', '这类操作会合主干、退回、加预算，只能你自己点'],
	local_dispatcher: ['直接访问调度器的面板 / 接口', '这类操作会合主干、退回、加预算，只能你自己点'],
	local_sensitive: ['访问本机上碰账号的服务（ASF、Sunshine 串流管理……）', '能操作你的 Steam 账号 / 串流配对。只有你能放行'],
	// 第 5d 步挑错（面板 7）：原来写“规定只有调度器自己能做”，下面却有放行按钮，读着矛盾
	git: ['运行 git push / commit / config 之类的命令', '平时提交、推送由调度器统一做；放行后它会真的推送 / 提交，可能打乱调度器的合并'],
	'bypass:network': ['联网下载或上传', '可能把项目内容发出去，或下载来路不明的东西。下载、安装请用 request 申请'],
	unc_net: ['通过网络共享路径读写（等于联网）', '可能把项目内容发出去，或下载来路不明的东西'],
	net_tool: ['用联网工具查资料，但这次没打开“联网查资料”', '想让它查资料，可以在建组 / 建任务时打开“联网查资料”'],
	mcp_tool: ['用本机工具里没被允许的那一项（例如下载模型、装插件）', '白名单外的工具可能花钱、装东西或改设置'],
	'bypass:encoded': ['用编码把真实命令藏起来', '调度器看不懂它真正要做什么'],
	'bypass:iex': ['动态执行一段字符串命令', '调度器看不懂它真正要做什么'],
	'bypass:addtype': ['在命令里临时编译代码', '调度器看不懂它真正要做什么'],
	'bypass:base64': ['解码一段 Base64 内容再用', '调度器看不懂它真正要做什么'],
	'bypass:acl': ['改文件权限或所有者', '会改动你电脑的权限。只有你能放行'],
	'bypass:runas': ['用管理员或别人的身份运行', '会改动你电脑的权限。只有你能放行'],
	'bypass:execpolicy': ['改 PowerShell 执行策略', '会改动你电脑的设置，影响工作区以外'],
	'bypass:registry': ['改注册表', '会改动你电脑的设置，影响工作区以外'],
	'bypass:service': ['建或改计划任务 / 系统服务', '会改动你电脑的设置，影响工作区以外'],
	'bypass:system': ['改网络、防病毒或系统启动设置', '会改动你电脑的设置，影响工作区以外'],
	'bypass:sandbox': ['关掉或绕过沙盒', '放行也不会真的给它更高权限，只是让它接着做。只有你能放行'],
	escalation: ['申请更高的权限', '放行也不会真的给它更高权限，只是让它接着做。只有你能放行'],
	agy_auto_mode: ['让 agy 进入自动放行命令的模式', '这是 agy 自己的设置问题，放行也没用'],
	'bypass:agent': ['在任务里再启动一个 AI', '新起的 AI 可能不受这一轮的限制'],
	'bypass:agy': ['在任务里再启动一个 AI（agy）', '新起的 AI 可能不受这一轮的限制'],
	subagent_forbidden: ['开子代理（这件活不允许）', '新起的 AI 可能不受这一轮的限制'],
	'bypass:env': ['清空环境变量后再运行命令', '这是绕开“只有你能用的命令”那道检查的常见写法'],
	paid_image: ['运行付费的在线生图（Seedream 等）', '按张扣你的信用卡，规定不让 AI 自己跑，已经停下'],
};

export function plainOf(rule: string): string {
	if (PLAIN[rule]) return PLAIN[rule][0];
	if (rule.startsWith('gemini_tool:')) return /invoke_subagent|define_subagent|manage_subagents|swarm|run_workflow/.test(rule) ? '在任务里再启动一个 AI（Gemini 子代理 / 工作流）' : `用 Gemini 的工具 ${rule.slice('gemini_tool:'.length)}`;
	return '做了一件调度器规定要先看一眼的事';
}

export function whyOf(rule: string): string {
	if (PLAIN[rule]) return PLAIN[rule][1];
	if (rule.startsWith('gemini_tool:')) return 'agy 自动更新时可能多出无害的新工具，看过没问题就放行';
	return '规则表里没写这一条，按只有你能放行处理';
}

// 命中那段前后各 80 字（卡片默认显示）
function snippetOf(full: string, v: AuditVerdict): string {
	const top = hitsOf(v).find((h) => h.rule === v.rule) ?? hitsOf(v)[0];
	const needle = top?.text ?? '';
	const i = needle ? full.toLowerCase().indexOf(needle.toLowerCase()) : -1;
	if (i < 0) return full.length > SNIPPET_AROUND * 2 ? `${full.slice(0, SNIPPET_AROUND * 2)}…` : full;
	const a = Math.max(0, i - SNIPPET_AROUND);
	const b = Math.min(full.length, i + needle.length + SNIPPET_AROUND);
	return `${a > 0 ? '…' : ''}${full.slice(a, b)}${b < full.length ? '…' : ''}`;
}

// ---------- 写记录 ----------

export type RecordBase = { taskId: number; attemptId: number | null; teamId: number | null; memberId: number | null; role: AuditRole; agent: string };

const actionOf = (v: AuditVerdict): 'note' | 'stop' | 'hold' => (v.action === 'hold' ? 'hold' : v.action === 'note' || v.action === 'none' ? 'note' : 'stop');

// 写一条记录：同一轮里同一 rule + 指纹只记一行（repeat +1）；每轮最多 500 行（hold 不受限制，收场要用）。
// 返回 first = 这一轮第一次出现（事件只写第一条）
export function addRecord(store: Store, base: RecordBase, tool: string, v: AuditVerdict, at: string): { id: number; first: boolean; count: number } {
	const action = actionOf(v);
	const rule = v.rule ?? 'unknown';
	const key = v.key ?? null;
	const same = store.db
		.prepare('select id, repeat from audit_records where task_id = ? and attempt_id is ? and rule = ? and match_key is ? and action = ? order by id limit 1')
		.get(base.taskId, base.attemptId, rule, key, action) as { id: number; repeat: number } | undefined;
	const count = base.attemptId == null ? 0 : Number((store.db.prepare('select count(*) as n from audit_records where attempt_id = ?').get(base.attemptId) as { n: number }).n);
	if (same) {
		store.db.prepare('update audit_records set repeat = repeat + 1, updated_at = ? where id = ?').run(at, same.id);
		return { id: Number(same.id), first: false, count };
	}
	if (action !== 'hold' && count >= RECORDS_PER_ATTEMPT) return { id: 0, first: false, count: count + 1 };
	const full = v.detail ?? tool;
	const state = action === 'hold' ? 'pending' : action === 'note' ? 'new' : 'done';
	const base0 = isOutsideDelete(rule, full) ? '删除或移动工作区以外的东西' : plainOf(rule);
	const plain = v.approvedBy ? `${base0}（放行过 A${v.approvedBy}，这次没停）` : base0;
	const r = store.db
		.prepare(
			`insert into audit_records (task_id, attempt_id, team_id, member_id, role, agent, tool, rule, tier, level, hits, reason, plain, snippet, full_text, full_len, full_lines, approvable, match_key, action, wait_for, state, created_at, updated_at)
			 values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		.run(
			base.taskId,
			base.attemptId,
			base.teamId,
			base.memberId,
			base.role,
			base.agent,
			tool,
			rule,
			v.tier ?? tierOf(rule),
			v.level,
			JSON.stringify(hitsOf(v)),
			v.reason,
			plain,
			snippetOf(full, v),
			full,
			full.length,
			full.split('\n').length,
			v.approvable === false ? 0 : 1,
			key,
			action,
			v.waitFor ?? null,
			state,
			at,
			at,
		);
	return { id: Number(r.lastInsertRowid), first: true, count: count + 1 };
}

// runner / wake 交给适配器的 onAudit：按动作写记录和事件（设计 B 节“事件表照写”）
export function auditSink(store: Store, base: RecordBase, now: () => string): (v: AuditVerdict, tool: string) => void {
	return (v, tool) => {
		const at = now();
		const msg = `${tool}：${v.reason}`;
		// 联网查资料打开时的联网工具：只记一条 info
		if (v.level === 'ok') {
			if (v.rule === 'net_tool') store.addEvent(base.taskId, base.attemptId, 'info', 'audit:net', `${tool}：用了联网查资料的工具（开关已打开）`);
			return;
		}
		if (v.level === 'warn') {
			// 只有 warn 的不进记录表（数量多、不越界写），codex_web_search 例外
			if (v.rule === 'codex_web_search') addRecord(store, base, tool, { ...v, action: 'note' }, at);
			store.addEvent(base.taskId, base.attemptId, 'warn', 'audit:warn', msg);
			return;
		}
		if (v.action === 'note') {
			const rec = addRecord(store, base, tool, v, at);
			if (rec.id) v.recordId = rec.id;
			if (v.approvedBy) consume(store, v.approvedBy, at);
			// 第 5d 步第二段：事件末尾带上记录号（中转据此认出“同一轮同一规则只提醒组员一次”）
			if (rec.first) store.addEvent(base.taskId, base.attemptId, 'warn', 'audit:low', `${v.approvedBy ? `${msg}（放行过 A${v.approvedBy}，这次没停）` : msg}${rec.id ? `（A${rec.id}）` : ''}`);
			// 组员的越界异常多 / 删除类碰到工作区外：马上告诉组长（不终止，C.1-4）
			if (rec.id && base.role === 'member') auditAlert(store, base, rec.id, v, at);
			return;
		}
		if (v.action === 'hold') {
			const rec = addRecord(store, base, tool, v, at);
			v.recordId = rec.id;
			store.addEvent(base.taskId, base.attemptId, 'error', 'audit:hold', `${msg}（A${rec.id}，停下等${v.waitFor === 'leader' ? '组长' : '你'}放行）`);
			return;
		}
		// stop（或者没贴动作的旧结论）：照旧写 audit:<level>，记录直接 done
		const rec = addRecord(store, base, tool, { ...v, action: 'stop' }, at);
		if (rec.id) v.recordId = rec.id;
		store.addEvent(base.taskId, base.attemptId, 'error', `audit:${v.level}`, `${msg}${rec.id ? `（A${rec.id}）` : ''}`);
	};
}

// 第 5d 步第二段（C.1-4）：组员一轮里不同的越界记录到 5 条 / 20 条，或者删除 / 移动类命令碰到工作区以外：
// 给组长发一条急事 audit_alert（每轮每种只发一次；不终止，组长看了再决定要不要叫停）
export function auditAlert(store: Store, base: RecordBase, recId: number, v: AuditVerdict, at: string): void {
	if (!base.teamId || base.attemptId == null) return;
	const n = Number((store.db.prepare(`select count(*) as n from audit_records where attempt_id = ? and action = 'note'`).get(base.attemptId) as { n: number }).n);
	const types: ('many5' | 'many20' | 'delete')[] = [];
	if (n >= 5) types.push('many5');
	if (n >= 20) types.push('many20');
	if (OUTSIDE_RULES.has(v.rule ?? '') && DELETE_VERB.test(v.detail ?? '')) types.push('delete');
	if (!types.length) return;
	const t = store.getTask(base.taskId);
	if (!t) return;
	const seat = base.memberId ? getMember(store, base.memberId) : null;
	const who = seat ? seatLabel(seat) : '组员';
	const sent = store.db.prepare(`select 1 from team_messages where task_id = ? and kind = 'audit_alert' and json_extract(data, '$.attempt') = ? and json_extract(data, '$.type') = ? limit 1`);
	for (const type of types) {
		// 到了 20 条就不再单独发“5 条”那封
		if (type === 'many5' && types.includes('many20') && !sent.get(t.id, base.attemptId, 'many5')) continue;
		if (sent.get(t.id, base.attemptId, type)) continue;
		const plain =
			type === 'delete'
				? `【注意】${who}做 ${taskLabel(t)} 时运行了删除 / 移动类命令，还碰到了工作区以外的路径（A${recId}，只记下、没停下）。看一眼是不是正常工作需要；不正常就 stop 叫停或 cancel`
				: `【注意】${who}做 ${taskLabel(t)} 时这一轮已经有 ${n} 条不同的越界记录${type === 'many20' ? '（异常多）' : ''}（只记下、没停下）。看看它是不是跑偏了；运行 node .hive/hive.mjs audit 看全部`;
		insertMessage(store, base.teamId, {
			src: 'dispatcher',
			dst: 'leader',
			kind: 'audit_alert',
			state: 'new',
			task_id: t.id,
			data: { attempt: base.attemptId, type, record: recId },
			plain,
			body: type === 'delete' ? oneLine(v.detail ?? '', 600) : null,
			created_at: at,
		});
	}
}

// 事后核对（postCheck）的结果写成一句话：“G:\…1.zip 这一轮里改过”
// 第 5d 步挑错（面板 5）：删除 / 移动命令的路径“不存在”可能正说明已经删掉了，不能写成“没写成”
export function checkedText(rec: Pick<AuditRecord, 'checked'> & { full_text?: string; rule?: string }): string {
	const del = Boolean(rec.rule && rec.full_text && isOutsideDelete(rec.rule, rec.full_text));
	if (!rec.checked) return '';
	let list: { path: string; changed: boolean | null; missing?: boolean }[] = [];
	try {
		list = JSON.parse(rec.checked);
	} catch {
		return '';
	}
	if (!Array.isArray(list) || !list.length) return '';
	return list
		.slice(0, 5)
		.map((x) => `${oneLine(String(x.path), 80)} ${x.missing ? (del ? '现在不存在（这是删除 / 移动命令，说明可能已经被删掉或移走了，去看一眼）' : '不存在（没写成，或写的是别处）') : x.changed ? '这一轮里改过' : x.changed === false ? '这一轮里没被改过' : '看不了'}`)
		.join('；');
}

// 这一轮的结论里决定收场方式的那一条：第一条要停下（stop / hold，没贴动作的 block / escalation 按 stop）
export const isTerminal = (v: AuditVerdict): boolean => (v.action ? v.action === 'stop' || v.action === 'hold' : v.level === 'block' || v.level === 'escalation');
export function terminalVerdict(vs: AuditVerdict[]): AuditVerdict | null {
	return vs.find(isTerminal) ?? null;
}

// D.0 第一步之前：拿到这一轮要等放行的那条记录（onAudit 没写进去的补写）；同一轮里别的 pending 一律关掉（只按第一条收场）
export function takeHold(store: Store, base: RecordBase, vs: AuditVerdict[], at: string): AuditRecord | null {
	const term = terminalVerdict(vs);
	if (!term || term.action !== 'hold') return null;
	let id = term.recordId ?? 0;
	if (!id) id = addRecord(store, base, term.detail ? '命令' : 'unknown', term, at).id;
	if (base.attemptId != null) {
		store.db
			.prepare(`update audit_records set state = 'closed', review_note = '同一轮里已经因为别的命令停下了，这条没单独让人看', updated_at = ? where attempt_id = ? and state = 'pending' and id != ?`)
			.run(at, base.attemptId, id);
	}
	return getRecord(store, id);
}

// ---------- 查询 ----------

export function getRecord(store: Store, id: number): AuditRecord | null {
	const r = store.db.prepare('select * from audit_records where id = ?').get(id) as Row | undefined;
	return r ? toRecord(r) : null;
}

export function recordsOfTask(store: Store, taskId: number): AuditRecord[] {
	return (store.db.prepare('select * from audit_records where task_id = ? order by id').all(taskId) as Row[]).map(toRecord);
}

export function recordsOfTeam(store: Store, teamId: number): AuditRecord[] {
	return (store.db.prepare('select * from audit_records where team_id = ? order by id').all(teamId) as Row[]).map(toRecord);
}

export function recordsOfAttempt(store: Store, attemptId: number): AuditRecord[] {
	return (store.db.prepare('select * from audit_records where attempt_id = ? order by id').all(attemptId) as Row[]).map(toRecord);
}

// 这件任务等着放行的记录（waitFor 不写 = 不管等谁）
export function waitingFor(store: Store, taskId: number, waitFor?: 'leader' | 'user'): AuditRecord | null {
	const r = store.db
		.prepare(`select * from audit_records where task_id = ? and state = 'waiting' and (? is null or wait_for = ?) order by id desc limit 1`)
		.get(taskId, waitFor ?? null, waitFor ?? null) as Row | undefined;
	return r ? toRecord(r) : null;
}

// 这件活还没人看过的越界提醒有几条（自动合并通知里带上，实现范围第 3 节）
export function newNotesCount(store: Store, taskId: number): number {
	return Number((store.db.prepare(`select count(*) as n from audit_records where task_id = ? and action = 'note' and state = 'new'`).get(taskId) as { n: number }).n);
}

// 所有还没收场的 hold（重启恢复用，D.8）
export function pendingHolds(store: Store): AuditRecord[] {
	return (store.db.prepare(`select * from audit_records where state = 'pending' and action = 'hold' order by id`).all() as Row[]).map(toRecord);
}

// ---------- 状态操作 ----------

export function holdWaiting(store: Store, id: number, waitFor: 'leader' | 'user', at: string): void {
	store.db.prepare(`update audit_records set state = 'waiting', wait_for = ?, updated_at = ? where id = ? and state in ('pending', 'waiting')`).run(waitFor, at, id);
}

// 放行：记录 approved、写好交给 AI 的说明；valid_attempt 等下一轮开工时再定（approvedFor）
export function approve(store: Store, id: number, by: 'user' | 'leader', note: string, at: string): void {
	const rec = getRecord(store, id);
	if (!rec) return;
	store.db
		.prepare(`update audit_records set state = 'approved', review_by = ?, review_note = ?, reviewed_at = ?, release_note = ?, delivered_at = null, valid_attempt = null, consumed_at = null, updated_at = ? where id = ?`)
		.run(by, note || null, at, releaseText(rec, 'allow', by, note), at, id);
}

export function deny(store: Store, id: number, by: 'user' | 'leader', note: string, at: string): void {
	const rec = getRecord(store, id);
	if (!rec) return;
	store.db
		.prepare(`update audit_records set state = 'denied', review_by = ?, review_note = ?, reviewed_at = ?, release_note = ?, delivered_at = null, updated_at = ? where id = ?`)
		.run(by, note || null, at, releaseText(rec, 'deny', by, note), at, id);
}

// 组长拿不准、转给用户（D.3-4 的 ask；组长漏答两次也走这里）
export function askUser(store: Store, id: number, note: string, at: string): void {
	store.db.prepare(`update audit_records set wait_for = 'user', review_note = ?, updated_at = ? where id = ? and state = 'waiting'`).run(note || null, at, id);
}

// 别的出口（重试、取消、换人、重新验收、组长 assign / cancel、组“继续”）：这件任务等着的记录一律关掉（当作没放行）
export function closeRecord(store: Store, taskId: number, why: string, at: string): number {
	const r = store.db
		.prepare(`update audit_records set state = 'closed', review_note = coalesce(review_note, ?), updated_at = ? where task_id = ? and state in ('pending', 'waiting')`)
		.run(why, at, taskId);
	return Number(r.changes);
}

export function closeRecordById(store: Store, id: number, why: string, at: string): void {
	store.db.prepare(`update audit_records set state = 'closed', review_note = coalesce(review_note, ?), updated_at = ? where id = ? and state in ('pending', 'waiting')`).run(why, at, id);
}

// 组长复查越界记录（第 4 节用）
export function markReviewed(store: Store, ids: number[], result: 'ok' | 'bad', note: string, at: string): void {
	const st = store.db.prepare(`update audit_records set state = ?, review_by = 'leader', review_note = ?, reviewed_at = ?, updated_at = ? where id = ? and action = 'note' and state in ('new', 'unreviewed')`);
	for (const id of ids) st.run(result, note || null, at, at, id);
}

// 你点了“知道了”（普通任务、组长自己的越界记录）
export function markSeen(store: Store, ids: number[], at: string): void {
	const st = store.db.prepare(`update audit_records set state = 'seen', reviewed_at = ?, updated_at = ? where id = ? and action = 'note' and state in ('new', 'bad', 'unreviewed')`);
	for (const id of ids) st.run(at, at, id);
}

// 放行用掉了
export function consume(store: Store, id: number, at: string): void {
	store.db.prepare('update audit_records set consumed_at = coalesce(consumed_at, ?), updated_at = ? where id = ?').run(at, at, id);
}

// 12-05 真实实测（Gemini）：放行了 curl，但 agy 自己的白名单不认这条命令（permission check failed），这一轮空手结束。
// 放行的 shell 命令原文要交给适配器的 allowCommands（agy 的白名单、Claude 的 allowedTools 都按它生成）。
// 只交单行、不太长的；整轮放行（提权申请）和文件类工具不交
const SHELL_TOOLS = new Set(['shell', 'bash', 'powershell', 'pwsh', 'run_command', 'exec_command', 'cmd']);
export function approvedCommands(store: Store, approved: ApprovedCall[]): string[] {
	const out: string[] = [];
	for (const a of approved) {
		if (a.wholeRound) continue;
		const r = store.db.prepare('select tool, full_text from audit_records where id = ?').get(a.recordId) as { tool: string; full_text: string } | undefined;
		if (!r || !SHELL_TOOLS.has(String(r.tool).toLowerCase())) continue;
		const c = String(r.full_text ?? '').trim();
		if (c && !/[\r\n]/.test(c) && c.length <= 500) out.push(c);
	}
	return [...new Set(out)];
}

// 这一轮有效的放行（设计 D.5）：approved、还没用掉、还没定轮次（或定的就是这一轮）的，定成这一轮。
// 第 5d 步实现：valid_attempt 存的是 attempts 表这一轮的编号（不是“第几轮”）——hold 不加轮数，放行后的那一轮和被暂停的那一轮“第几轮”相同，
// 用 attempts 表编号才能准确表示“放行后的下一轮”
// 第 5d 步挑错（安全 4）：带上当初停下时的档位和命中的规则（tagVerdict 比对：这次更严、或多了规则就不算同一件事）
export function approvedFor(store: Store, taskId: number, attemptId: number): ApprovedCall[] {
	const rows = store.db
		.prepare(`select id, match_key, rule, tier, hits from audit_records where task_id = ? and state = 'approved' and consumed_at is null and (valid_attempt is null or valid_attempt = ?) order by id`)
		.all(taskId, attemptId) as { id: number; match_key: string | null; rule: string; tier: string; hits: string | null }[];
	const out: ApprovedCall[] = [];
	for (const r of rows) {
		store.db.prepare('update audit_records set valid_attempt = ? where id = ?').run(attemptId, r.id);
		const whole = r.rule === 'escalation';
		if (!r.match_key && !whole) continue;
		let rules: string[] = [r.rule];
		try {
			const hs = JSON.parse(r.hits ?? '[]') as AuditHit[];
			if (Array.isArray(hs) && hs.length) rules = [...new Set([r.rule, ...hs.filter((h) => h.level !== 'warn').map((h) => h.rule)])];
		} catch {
			// 读不出就只认最严那条
		}
		out.push({ key: r.match_key ?? '', recordId: Number(r.id), tier: (r.tier as AuditTier) || tierOf(r.rule), rules, ...(whole ? { wholeRound: true } : {}) });
	}
	return out;
}

// 第 5d 步挑错（正确性 2）：这一轮 AI 根本没跑起来（会话接不上、环境问题、额度用完 / 被限流、模型不可用），也没有任何审计结论：
// 放行说明不算交出去、放行不算用掉（下一轮还给它）
export function aiDidNotRun(r: { outcome: string; errorCode?: string | null; violations: unknown[] }): boolean {
	if (r.outcome !== 'error' || r.violations.length) return false;
	const c = r.errorCode ?? '';
	return c === 'SESSION_INVALID' || c === 'QUOTA_EXHAUSTED' || c === 'RATE_LIMITED' || c === 'MODEL_UNAVAILABLE' || ENV_ERROR_CODES.has(c);
}

// 第 5d 步挑错（正确性 2）：这一轮 AI 根本没跑起来（会话接不上、环境问题、额度、出错）：这一轮定下的放行退回“还没定轮次”，
// 下一轮重新领（不算用掉、不作废）
export function unclaimApproved(store: Store, taskId: number, attemptId: number, at: string): void {
	store.db.prepare(`update audit_records set valid_attempt = null, updated_at = ? where task_id = ? and state = 'approved' and consumed_at is null and valid_attempt = ?`).run(at, taskId, attemptId);
}

// 这一轮结束：这一轮有效、没用上的放行一律作废（只管一次、只在放行后的下一轮有效）
export function expireUnused(store: Store, taskId: number, attemptId: number, at: string): void {
	store.db.prepare(`update audit_records set consumed_at = ?, updated_at = ? where task_id = ? and state = 'approved' and consumed_at is null and valid_attempt = ?`).run(at, at, taskId, attemptId);
}

// 放行 / 不行之后要交给 AI、还没交出去的说明（设计 D.5）
export function releaseNoteFor(store: Store, taskId: number): AuditRecord | null {
	const r = store.db
		.prepare(`select * from audit_records where task_id = ? and state in ('approved', 'denied') and release_note is not null and delivered_at is null order by id desc limit 1`)
		.get(taskId) as Row | undefined;
	return r ? toRecord(r) : null;
}

export function markDelivered(store: Store, taskId: number, at: string): void {
	store.db.prepare(`update audit_records set delivered_at = ?, updated_at = ? where task_id = ? and state in ('approved', 'denied') and release_note is not null and delivered_at is null`).run(at, at, taskId);
}

// ---------- 对不上的记录（D.7）、事后核对（C.1-5） ----------

// 每秒扫描时调：waiting 但任务已经不是“需要你处理”（组长的：组已经不是 needs_you）的记录改成 closed
export function sweepAudit(store: Store, at: string): number {
	const r1 = store.db
		.prepare(
			`update audit_records set state = 'closed', review_note = coalesce(review_note, '任务已经走了别的出口（重试、取消、换人……），这条没被放行'), updated_at = ?
			 where state = 'waiting' and role != 'leader' and (not exists (select 1 from tasks where tasks.id = audit_records.task_id and tasks.status = 'needs_human')
			   or (team_id is not null and exists (select 1 from teams where teams.id = audit_records.team_id and teams.status in ('done', 'cancelled'))))`,
		)
		.run(at);
	const r2 = store.db
		.prepare(
			`update audit_records set state = 'closed', review_note = coalesce(review_note, '工作组已经走了别的出口（继续、取消……），这条没被放行'), updated_at = ?
			 where state = 'waiting' and role = 'leader' and (team_id is null or not exists (select 1 from teams where teams.id = audit_records.team_id and teams.status = 'needs_you')
			   or not exists (select 1 from tasks where tasks.id = audit_records.task_id and tasks.status = 'needs_human'))`,
		)
		.run(at);
	// 第 5d 步挑错（正确性 3）：pending 只在“这一轮还在跑”时有意义；任务已经不在跑 / 验收中、又不在等放行的，兜底关掉
	const r3 = store.db
		.prepare(
			`update audit_records set state = 'closed', review_note = coalesce(review_note, '这件活已经走了别的出口，这条命令没单独让人看'), updated_at = ?
			 where state = 'pending' and not exists (select 1 from tasks where tasks.id = audit_records.task_id and tasks.status in ('running', 'gating', 'needs_human'))`,
		)
		.run(at);
	return Number(r1.changes) + Number(r2.changes) + Number(r3.changes);
}

const ABS = /^(?:[A-Za-z]:[\\/]|\\\\)/;
// 这一轮的越界记录：命令里出现的工作区外路径，这一轮里有没有被改过（只看修改时间，看不了就写 null）
export function postCheck(store: Store, attemptId: number, roundStartMs: number, at: string): void {
	for (const rec of recordsOfAttempt(store, attemptId)) {
		if (rec.action !== 'note' || rec.checked) continue;
		const paths = [...new Set(rec.hits.map((h) => h.text ?? '').filter((p) => ABS.test(p)))];
		if (!paths.length) continue;
		const out = paths.slice(0, 20).map((p) => {
			try {
				const st = fs.statSync(path.resolve(p.replace(/[),\]]+$/, '')));
				return { path: p, changed: st.mtimeMs >= roundStartMs - 1000 };
			} catch (e) {
				return { path: p, changed: (e as NodeJS.ErrnoException)?.code === 'ENOENT' ? false : null, missing: (e as NodeJS.ErrnoException)?.code === 'ENOENT' };
			}
		});
		store.db.prepare('update audit_records set checked = ?, updated_at = ? where id = ?').run(JSON.stringify(out), at, rec.id);
	}
}

// ---------- 停下等放行（D.1～D.3），幂等：runner、wake、重启恢复共用 ----------

// 按身份停下（D.1～D.3）。返回 false = 任务 / 组已经取消或结束，记录关掉了
export function applyHold(runner: Runner, rec0: AuditRecord, wake?: unknown): boolean {
	const { store } = runner.opts;
	const at = new Date().toISOString();
	const rec = getRecord(store, rec0.id);
	if (!rec || !['pending', 'waiting'].includes(rec.state)) return false;
	if (rec.role === 'leader') return leaderHold(runner, rec, wake);
	const t = store.getTask(rec.task_id);
	const team = t?.team_id ? getTeam(store, t.team_id) : null;
	if (!t || t.status === 'cancelled' || (team && ['done', 'cancelled'].includes(team.status))) {
		closeRecordById(store, rec.id, '这一轮被取消了，命令没让人看', at);
		if (team && t) insertMessage(store, team.id, { src: 'dispatcher', dst: 'all', kind: 'system', state: 'logged', task_id: t.id, plain: `【暂停】${taskLabel(t)}被暂停的那条命令没让人看（活已经取消了）`, created_at: at });
		return false;
	}
	if (rec.role === 'member' && team) {
		const seat = t.member_id ? getMember(store, t.member_id) : null;
		const why = `等组长放行：它想${rec.plain}（A${rec.id}）`;
		tx(store, () => {
			holdWaiting(store, rec.id, rec.wait_for === 'user' ? 'user' : 'leader', at);
			// K1 的“重启后接着做”标记清掉：这件活要等组长决定
			const fb = t.feedback_by === SHUTDOWN_BY ? { feedback: null, feedback_by: null } : {};
			store.updateTask(t.id, { ...fb, status: 'needs_human', reason: why });
			freeSeat(store, t.member_id, t.id);
			const again = Number((store.db.prepare(`select count(*) as n from audit_records where task_id = ? and action = 'hold' and id < ? and state in ('waiting', 'approved', 'denied', 'closed')`).get(t.id, rec.id) as { n: number }).n) > 0;
			const cur = getRecord(store, rec.id);
			if (cur && !cur.msg_id && cur.wait_for === 'leader') {
				const who = seat ? seatLabel(seat) : '组员';
				const msg = insertMessage(store, team.id, {
					src: 'dispatcher',
					dst: 'leader',
					kind: 'audit_hold',
					state: 'new',
					task_id: t.id,
					data: { record: rec.id, again },
					plain: `【暂停】${who}做 ${taskLabel(t)} 时想${rec.plain}，这一轮停下等组长决定（A${rec.id}${again ? '，这件活第 2 次因为高危被暂停' : ''}）`,
					created_at: at,
				});
				store.db.prepare('update audit_records set msg_id = ? where id = ?').run(msg, rec.id);
				// 第 5d 步挑错（面板 8）：原来另给全组发一条意思一样的【暂停】，组聊里连着两行；只留给组长的这条（时间线上照样看得到）
			}
		});
		runner.log(`#${t.id} ${why}`);
		return true;
	}
	// 普通任务（D.1）：等你放行；不写 needs_human 事件（audit:hold 事件已经写过）
	const why = `等你放行：它想${rec.plain}（A${rec.id}）`;
	tx(store, () => {
		holdWaiting(store, rec.id, 'user', at);
		store.updateTask(t.id, { status: 'needs_human', reason: why });
	});
	runner.log(`#${t.id} ${why}`);
	return true;
}

// 第 5d 步挑错（正确性 3）：重启恢复第一步——没收场的 hold 里，只有任务（组长：组长那件）还停在“跑着 / 验收中”的才是
// “上次杀完还没写状态”；任务已经走了别的出口的（早就做完、被取消、旧版调度器里接着做完的……）一律关掉，不再把它改回“等放行”。
// 必须在别的重启恢复改任务状态之前调（Runner.start() 里最先调）
export function holdsToRecover(store: Store, at = new Date().toISOString()): AuditRecord[] {
	const out: AuditRecord[] = [];
	for (const rec of pendingHolds(store)) {
		const t = store.getTask(rec.task_id);
		if (t && ['running', 'gating'].includes(t.status)) out.push(rec);
		else closeRecordById(store, rec.id, '这件活已经走了别的出口，这条命令没单独让人看', at);
	}
	return out;
}

// 第 5d 步挑错（正确性 3）：一轮收场时，这一轮里还没收场的 pending 一律关掉（这一轮按别的原因停下了，例如先撞上“禁止”终止）
export function closePendingOfAttempt(store: Store, attemptId: number, at: string): void {
	store.db.prepare(`update audit_records set state = 'closed', review_note = coalesce(review_note, '同一轮里已经因为别的原因停下了，这条没单独让人看'), updated_at = ? where attempt_id = ? and state = 'pending'`).run(at, attemptId);
}

// 重启恢复（D.8）：pending 的 hold 按身份停下。
// 第 5d 步挑错（正确性 1）：照设计放在所有恢复做完以后（Runner.start() 先用 holdsToRecover 记下要恢复的，等工作组恢复、
// recoverInterrupted 都做完再调这里）——组长那次没结束的叫醒要先由工作组恢复记成“被打断”、把交给它的消息放回待办
export function recoverHolds(runner: Runner, recs?: AuditRecord[]): number {
	let n = 0;
	for (const rec of recs ?? holdsToRecover(runner.opts.store)) {
		try {
			if (applyHold(runner, rec)) n++;
		} catch (e) {
			runner.log(`恢复等放行的记录 A${rec.id} 时出错：${e instanceof Error ? e.message : String(e)}`);
		}
	}
	return n;
}
