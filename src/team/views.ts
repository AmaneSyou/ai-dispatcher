// 给组员看的快照（.hive\state\*.json，hive tasks / team / quota 直接读它）、共享区的组聊记录.md 和认领表.json。
// 全部从数据库算出来，删了也能重建；写失败不影响任何判断（第 8.2 节第 4 步）
import fs from 'node:fs';
import path from 'node:path';
import type { Config } from '../config.ts';
import { DEFAULT_CLAUDE_API_USD_PER_DAY } from '../config.ts';
import type { Store, Task } from '../db.ts';
import { DEFAULT_GUARD } from '../quota.ts';
import type { ClaimRow } from './claims.ts';
import { liveClaims } from './claims.ts';
import { teamLayout } from './dirs.ts';
import { agentLabel, hhmm, MEMBER_STATE_LABEL, oneLine, seatLabel } from './plain.ts';
import type { QuotaEstimate } from './quota-est.ts';
import { estimateQuota } from './quota-est.ts';
import type { MemberRow, TeamRow } from './store.ts';
import { messagesOf, teamTasks, updateTeam } from './store.ts';

const STATUS_CN: Record<string, string> = {
	queued: '排队',
	running: '在做',
	gating: '验收中',
	reviewing: '复核中',
	passed: '做完了，等验收',
	needs_human: '停下了，等组长 / 你处理',
	failed: '失败',
	accepted: '已接受',
	rejected: '已驳回',
	cancelled: '已取消',
	merged: '已合进工作组分支',
	pooled: '在任务池里排队',
};
const ACTIVE = ['queued', 'running', 'gating', 'reviewing', 'needs_human'];
const ENDED = ['merged', 'accepted', 'passed', 'cancelled', 'rejected', 'failed'];

// 额度数据从哪来：订阅类的窗口（测试里注入；默认读数据库里最近一次看到的，Codex 读不到就算不确定）
export type QuotaSource = (agent: string) => Record<string, { utilization: number; resetsAt: string }> | null;

type Row = Record<string, unknown>;

// 这个座位前几件做完的活每件花了多少（同一家）：DSH / 订阅按 token，Claude（API）按美元
function perItemCost(store: Store, where: 'member' | 'team', id: number, agent: string): number[] {
	const unitUsd = agent === 'claude-api';
	const col = where === 'member' ? 't.member_id' : 't.team_id';
	const rows = store.db
		.prepare(
			`select t.id, sum(a.tokens_in + a.tokens_out) as tok, sum(coalesce(a.cost_usd, 0)) as usd from tasks t join attempts a on a.task_id = t.id and a.agent = ?
			 where ${col} = ? and t.status in ('passed', 'accepted', 'merged', 'reviewing') group by t.id order by t.id desc limit 3`,
		)
		.all(agent, id) as Row[];
	return rows.map((r) => Number(unitUsd ? r.usd : r.tok)).filter((n) => n > 0);
}

export function memberQuota(store: Store, cfg: Config, team: TeamRow, m: MemberRow, remaining: number, now: number, source: QuotaSource): QuotaEstimate {
	const guard = { ...DEFAULT_GUARD, ...(cfg.quotaGuard ?? {}) };
	let budget: { unit: 'tokens' | 'usd'; limit: number; used: number } | null = null;
	if (m.agent === 'dsh') {
		const u = store.usageToday('dsh');
		budget = { unit: 'tokens', limit: cfg.agents.dsh.dailyTokenBudget, used: u.tokensIn + u.tokensOut };
	} else if (m.agent === 'claude-api') {
		budget = { unit: 'usd', limit: cfg.agents['claude-api']?.dailyMaxUsd ?? DEFAULT_CLAUDE_API_USD_PER_DAY, used: store.paidCostToday('claude-api') };
	}
	return estimateQuota({
		agent: m.agent,
		windows: budget ? null : source(m.agent),
		reserve: { fiveHour: guard.fiveHourReservePercent, weekly: guard.weeklyReservePercent },
		budget,
		history: perItemCost(store, 'member', m.id, m.agent),
		teamHistory: perItemCost(store, 'team', team.id, m.agent),
		remaining,
		now,
	});
}

// 某个座位现在的额度估计（派活前自动检查、组长 assign / add 的回执、叫醒组长时的座位行用）。extra = 这次要多派的件数
export function seatQuota(store: Store, cfg: Config, team: TeamRow, m: MemberRow, now: number, source: QuotaSource, extra = 0): QuotaEstimate {
	const n = Number(
		(store.db.prepare(`select count(*) as n from tasks where member_id = ? and kind != 'team-lead' and status in ('pooled', 'queued', 'running', 'gating', 'reviewing')`).get(m.id) as Row).n,
	);
	return memberQuota(store, cfg, team, m, n + extra, now, source);
}

export type Snapshots = { files: Map<string, string>; shared: Map<string, string> };

const taskBrief = (t: Task | null | undefined) => (t ? { id: t.id, title: t.title, status: t.status, statusLabel: STATUS_CN[t.status] ?? t.status } : null);

// 算出这个组所有要写的视图文件：路径 → 内容（内容里不放“现在几点”这种每次都变的东西，没变化就不重写）
export function buildViews(store: Store, cfg: Config, team: TeamRow, members: MemberRow[], now: number, source: QuotaSource): Map<string, string> {
	const out = new Map<string, string>();
	const tasks = teamTasks(store, team.id);
	const byId = new Map(tasks.map((t) => [t.id, t]));
	const claims = liveClaims(store, team.id);
	const seatOf = (id: number) => members.find((m) => m.id === id);
	const claimView = (c: ClaimRow) => {
		const m = seatOf(c.member_id);
		return { path: c.path_show, seat: m?.idx ?? null, label: m ? seatLabel(m) : '?', task_id: c.task_id, at: c.created_at, byRuling: c.by_ruling === 1 };
	};
	const currentOf = (m: MemberRow): Task | null => {
		const t = m.current_task_id ? byId.get(m.current_task_id) : undefined;
		if (t) return t;
		return tasks.find((x) => x.member_id === m.id && ACTIVE.includes(x.status)) ?? null;
	};
	const queuedOf = (m: MemberRow, cur: Task | null) => tasks.filter((t) => t.member_id === m.id && t.id !== cur?.id && (t.status === 'pooled' || t.status === 'queued'));
	const quotas = new Map<number, QuotaEstimate>();
	for (const m of members) {
		if (m.role !== 'member') continue;
		const cur = currentOf(m);
		const remaining = queuedOf(m, cur).length + (cur && ACTIVE.includes(cur.status) ? 1 : 0);
		quotas.set(m.id, memberQuota(store, cfg, team, m, remaining, now, source));
	}
	const pool = {
		total: tasks.length,
		merged: tasks.filter((t) => t.status === 'merged').length,
		running: tasks.filter((t) => ['running', 'gating', 'reviewing'].includes(t.status)).length,
		waiting: tasks.filter((t) => t.status === 'queued' || t.status === 'pooled').length,
		done: tasks.filter((t) => ENDED.includes(t.status)).length,
	};
	const seats = members.map((m) => {
		const cur = currentOf(m);
		return {
			idx: m.idx,
			role: m.role,
			label: seatLabel(m),
			agent: m.agent,
			agentLabel: agentLabel(m.agent),
			model: m.model,
			state: m.state,
			stateLabel: MEMBER_STATE_LABEL[m.state] ?? m.state,
			task: taskBrief(cur),
			progress: m.last_progress ? oneLine(m.last_progress, 200) : null,
			progressAt: m.last_progress_at ? hhmm(m.last_progress_at) : null,
			claims: claims.filter((c) => c.member_id === m.id).map((c) => c.path_show),
			quota: quotas.get(m.id) ?? null,
		};
	});
	// 第 3a 步：最近的派活和合并（hive team 显示“队友动态”）
	const recent = (
		store.db.prepare(`select plain, created_at from team_messages where team_id = ? and kind in ('assign', 'merge_team') order by id desc limit 8`).all(team.id) as Row[]
	)
		.reverse()
		.map((r) => ({ at: hhmm(String(r.created_at)), text: oneLine(String(r.plain), 160) }));
	const teamJson = JSON.stringify({ v: 1, team: team.id, title: team.title, status: team.status, seats, pool, recent }, null, '\t');
	const claimsJson = JSON.stringify({ v: 1, team: team.id, claims: claims.map(claimView) }, null, '\t');
	for (const m of members) {
		const state = path.join(m.dir, '.hive', 'state');
		if (!fs.existsSync(path.join(m.dir, '.hive'))) continue;
		const cur = currentOf(m);
		const me = { idx: m.idx, role: m.role, label: seatLabel(m), agent: m.agent, agentLabel: agentLabel(m.agent), model: m.model, effort: m.effort, state: m.state, stateLabel: MEMBER_STATE_LABEL[m.state] ?? m.state };
		const quota = quotas.get(m.id) ?? null;
		const current = cur
			? { ...taskBrief(cur), attempts: cur.attempts, maxAttempts: cur.max_attempts, allow: cur.allow, readonly: cur.readonly, spec: oneLine(cur.spec, 300) }
			: null;
		const next = queuedOf(m, cur).map((t) => ({
			...taskBrief(t),
			waitFor: t.depends_on.filter((d) => byId.get(d)?.status !== 'merged' && store.getTask(d)?.status !== 'merged'),
		}));
		out.set(path.join(state, 'me.json'), JSON.stringify({ v: 1, ...me, quota }, null, '\t'));
		// “谁有空谁做”的、这家能接的活有几件；自己最近合进工作组分支的几件
		const anyFree = tasks.filter((t) => t.status === 'pooled' && t.member_id == null && (t.agent === 'any' || t.agent === m.agent)).length;
		const done = tasks
			.filter((t) => t.member_id === m.id && t.status === 'merged')
			.slice(-5)
			.map((t) => taskBrief(t));
		out.set(path.join(state, 'tasks.json'), JSON.stringify({ v: 1, me, current, next, anyFree, done, claims: claims.filter((c) => c.member_id === m.id).map((c) => c.path_show), pool, quota }, null, '\t'));
		out.set(path.join(state, 'team.json'), teamJson);
		out.set(path.join(state, 'claims.json'), claimsJson);
	}
	out.set(teamLayout(team.dir).claimsJson, claimsJson);
	return out;
}

// 组聊记录.md：每条消息一行“- 13:05 【提问】3 号问组长：……”，按日期分小标题。
// 文件不在就从头重建；在就只追加 chat_cursor 之后的。返回追加了几条
export function appendChatLog(store: Store, team: TeamRow, at: string): number {
	const file = teamLayout(team.dir).chatLog;
	if (!fs.existsSync(path.dirname(file))) return 0;
	const rebuild = !fs.existsSync(file);
	const after = rebuild ? 0 : team.chat_cursor;
	const rows = messagesOf(store, team.id, after, 2000);
	if (!rows.length && !rebuild) return 0;
	const dateOf = (iso: string) => new Date(iso).toLocaleDateString('sv-SE');
	let lastDate = '';
	if (!rebuild && after > 0) {
		const prev = store.db.prepare('select created_at from team_messages where id = ?').get(after) as Row | undefined;
		if (prev) lastDate = dateOf(String(prev.created_at));
	}
	let text = rebuild ? `# 工作组 #${team.id} 组聊记录：${team.title}\n\n这份文件由调度器自动写，和面板上的组聊是同一份内容。改它不会影响任何东西。\n` : '';
	for (const r of rows) {
		const d = dateOf(r.created_at);
		if (d !== lastDate) {
			text += `\n## ${d}\n\n`;
			lastDate = d;
		}
		text += `- ${hhmm(r.created_at)} ${oneLine(r.plain, 400)}\n`;
	}
	fs.mkdirSync(path.dirname(file), { recursive: true });
	if (rebuild) {
		fs.writeFileSync(file, text, 'utf8');
	} else {
		fs.appendFileSync(file, text, 'utf8');
	}
	const last = rows.length ? rows[rows.length - 1].id : after;
	updateTeam(store, team.id, { chat_cursor: last }, at);
	return rows.length;
}
