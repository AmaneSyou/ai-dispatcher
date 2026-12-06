// 工作组预算（架构第 22 节，第 5 步）。
// 花了多少：这个组所有活（含组长、复核）的每一轮加起来。美元只算真的按量付钱的那几轮（attempts.paid = 1，例如 Claude API）；
// token 算全部（订阅类 Claude / Codex / Gemini、DeepSeek 只按 token 算）。正在跑的那一轮，Runner 每 2 秒把实时 token 写进 attempts，
// 所以 token 含“正在跑的实时数”；美元（cost_usd）要等一轮结束才记（代理一轮跑完才报花了多少钱），所以美元这一头
// 一轮中途不会涨：只设了美元预算时，120% 的“立即叫停”要等那一轮结束、美元入账后才生效（挑错 正确性 6，按量付费的每轮
// 另有 paidMaxUsdPerRun 上限兜着）。
// 用了多少比例 = 美元比例和 token 比例里大的那个（两种预算都没设 = 不限）。
//   80%：组聊和通知里提醒一次（teams.budget_warned）；
//   100%：budget_hold = 1，不派新活、不叫醒组长（组状态 running → budget），在跑的让它跑完；
//   120%：budget_hold = 2，立即叫停全部：组员在跑的这一轮中止，放回排队（加了预算后同一会话接着做），组长这一轮也中止；
//         正在跑验收命令（gating，本机命令、不花 AI 的钱）的不叫停，验收完进复核时再叫停；
//   加预算（面板 / 命令行）后重新算，降到 100% 以下就解除，budget → running。
// 每家每天的上限（DSH 每日 token、付费每日美元）照样各管各的，和这里互不替代
import type { Config } from '../config.ts';
import { dispatchState } from '../quota.ts';
import { agentLabel, oneLine } from './plain.ts';
import type { TeamRow } from './store.ts';
import { getTeam, insertMessage, markDup, teamTasks, tx, updateTeam } from './store.ts';
import type { Store } from '../db.ts';

type Row = Record<string, unknown>;
const iso = (ms: number) => new Date(ms).toISOString();

// 预算叫停（120%）时写进 stop_note 的标记：applyStop 认出它以后不往说明里追加文字，改成“加了预算后接着做”
export const BUDGET_STOP_NOTE = '\u0000budget-stop';
export const isBudgetStop = (note: string | null | undefined): boolean => note === BUDGET_STOP_NOTE;

export const BUDGET_WARN = 0.8;
export const BUDGET_HOLD = 1;
export const BUDGET_KILL = 1.2;

export type TeamSpend = {
	usd: number;
	tokens: number;
	// 订阅类（没按量付钱）的那几轮用了多少 token（面板上注明“订阅额度，按 token 计”）
	subTokens: number;
	// 正在跑、还没结束的那几轮（实时数已经算在上面里）
	live: number;
};

export function teamSpend(store: Store, teamId: number): TeamSpend {
	const r = store.db
		.prepare(
			`select coalesce(sum(case when a.paid = 1 then coalesce(a.cost_usd, 0) else 0 end), 0) as usd,
			        coalesce(sum(a.tokens_in + a.tokens_out), 0) as tok,
			        coalesce(sum(case when a.paid = 1 then 0 else a.tokens_in + a.tokens_out end), 0) as sub,
			        coalesce(sum(case when a.ended_at is null then 1 else 0 end), 0) as live
			 from attempts a join tasks t on t.id = a.task_id where t.team_id = ?`,
		)
		.get(teamId) as Row;
	return { usd: Math.round(Number(r.usd ?? 0) * 10000) / 10000, tokens: Number(r.tok ?? 0), subTokens: Number(r.sub ?? 0), live: Number(r.live ?? 0) };
}

// 用了预算的多少（0.5 = 50%）；两种预算都没设返回 null（不限）
export function budgetRatio(team: Pick<TeamRow, 'budget_usd' | 'budget_tokens'>, s: TeamSpend): number | null {
	const parts: number[] = [];
	if (team.budget_usd != null && team.budget_usd > 0) parts.push(s.usd / team.budget_usd);
	if (team.budget_tokens != null && team.budget_tokens > 0) parts.push(s.tokens / team.budget_tokens);
	return parts.length ? Math.max(...parts) : null;
}

const holdFor = (ratio: number | null): number => (ratio == null ? 0 : ratio >= BUDGET_KILL ? 2 : ratio >= BUDGET_HOLD ? 1 : 0);
const pct = (x: number) => `${Math.round(x * 100)}%`;
const money = (x: number) => (Math.round(x * 100) / 100).toFixed(2);

// 一句话说清花了多少（“花到 1.20 / 5.00 美元，token 30 万 / 400 万”）
// 满了的那一头写在前面（挑错 面板 2：以前 token 满了却先写“0.00 / 5.00 美元”，看着像一分钱没花就停了）
export const wan = (n: number): string => (n >= 10_000 ? `${Math.round(n / 1000) / 10} 万` : String(n));
export function spendText(team: Pick<TeamRow, 'budget_usd' | 'budget_tokens'>, s: TeamSpend): string {
	const hasUsd = team.budget_usd != null && team.budget_usd > 0;
	const hasTok = team.budget_tokens != null && team.budget_tokens > 0;
	if (!hasUsd && !hasTok) return `没设预算（不限花费）：按量付费花了 ${money(s.usd)} 美元，token ${wan(s.tokens)}`;
	const usdPart = hasUsd ? `花到 ${money(s.usd)} / ${money(team.budget_usd!)} 美元` : `按量付费花了 ${money(s.usd)} 美元（没设美元预算）`;
	const tokPart = hasTok ? `token ${wan(s.tokens)} / ${wan(team.budget_tokens!)}` : `token ${wan(s.tokens)}（没设 token 预算）`;
	return fullSide(team, s) === 'tokens' ? `${tokPart}，${usdPart}` : `${usdPart}，${tokPart}`;
}

// 哪一头用得多（比例大的那个；都没设返回 null）。面板据此给卡片起标题、给按钮起名
export function fullSide(team: Pick<TeamRow, 'budget_usd' | 'budget_tokens'>, s: TeamSpend): 'usd' | 'tokens' | null {
	const u = team.budget_usd != null && team.budget_usd > 0 ? s.usd / team.budget_usd : null;
	const t = team.budget_tokens != null && team.budget_tokens > 0 ? s.tokens / team.budget_tokens : null;
	if (u == null && t == null) return null;
	if (u == null) return 'tokens';
	if (t == null) return 'usd';
	return t > u ? 'tokens' : 'usd';
}

export type BudgetChange = { warned: boolean; hold: number; prevHold: number; ratio: number | null };

// 重新算一次、按结果改组的状态（中转每次扫描调一次；加预算后也调）。返回这次有没有变化，叫停在跑的由调用方做（要 Runner）
export function applyBudget(store: Store, teamId: number, now: number): BudgetChange | null {
	return tx(store, () => {
		const team = getTeam(store, teamId);
		if (!team || ['done', 'cancelled'].includes(team.status)) return null;
		const s = teamSpend(store, team.id);
		const ratio = budgetRatio(team, s);
		const hold = holdFor(ratio);
		const at = iso(now);
		let warned = false;
		if (ratio != null && ratio >= BUDGET_WARN && !team.budget_warned && hold === 0) {
			warned = true;
			updateTeam(store, team.id, { budget_warned: 1 }, at);
			const plain = `【预算】工作组 #${team.id}「${team.title}」已经用了预算的 ${pct(ratio)}（${spendText(team, s)}）。到 100% 会停止派新活，到 120% 会立即叫停全部`;
			const all = insertMessage(store, team.id, { src: 'dispatcher', dst: 'all', kind: 'system', state: 'logged', plain, created_at: at });
			const mine = insertMessage(store, team.id, { src: 'dispatcher', dst: 'user', kind: 'notice_user', state: 'logged', plain: `${plain}。要多给一些就点工作组页上的“${addLabel(team, s)}”`, data: { tray: '工作组预算快用完了', trayBody: `「${oneLine(team.title, 30)}」用了预算的 ${pct(ratio)}，到 100% 就不派新活了`, budget: true }, created_at: at });
			markDup(store, all, mine);
		}
		if (hold === team.budget_hold) {
			// 还被预算挡着、组却在“在干活”（例如暂停后点了继续）：状态改回“预算用完”，面板上看得出为什么不派活
			if (hold > 0 && team.status === 'running') updateTeam(store, team.id, { status: 'budget', reason: hold === 2 ? '预算用到 120%，已经叫停全部' : '预算用完了，不再派新活' }, at);
			return warned ? { warned, hold, prevHold: hold, ratio } : null;
		}
		const prevHold = team.budget_hold;
		const fields: Record<string, string | number | null> = { budget_hold: hold };
		if (hold > 0 && team.status === 'running') {
			fields.status = 'budget';
			fields.reason = hold === 2 ? '预算用到 120%，已经叫停全部' : '预算用完了，不再派新活';
		}
		if (hold === 0 && team.status === 'budget') {
			fields.status = 'running';
			fields.reason = null;
		}
		// 降回 80% 以下（加了不少预算）：以后再到 80% 重新提醒一次
		if (hold === 0 && (ratio == null || ratio < BUDGET_WARN)) fields.budget_warned = 0;
		updateTeam(store, team.id, fields, at);
		if (hold > prevHold) {
			const plain =
				hold === 2
					? `【预算】工作组 #${team.id}「${team.title}」用到了预算的 ${pct(ratio ?? 0)}（${spendText(team, s)}），超过 120%：立即叫停全部，在跑的这一轮停下（加了预算后接着做）`
					: `【预算】工作组 #${team.id}「${team.title}」的预算用完了（${spendText(team, s)}）：不再派新活、不再叫醒组长，在跑的让它跑完`;
			const all = insertMessage(store, team.id, { src: 'dispatcher', dst: 'all', kind: 'system', state: 'logged', plain, created_at: at });
			const side = fullSide(team, s) === 'tokens' ? 'token' : '美元预算';
			const trayBody = hold === 2 ? `「${oneLine(team.title, 30)}」的${side}超了 120%，在跑的都停了。点开面板决定加不加` : `「${oneLine(team.title, 30)}」的${side}用完了，不派新活了。点开面板决定加不加`;
			// 第 5b 步（冒烟 K7）：括号里的命令行和按钮一致（按 token 满的给 --add-tokens，数值和按钮一样）
			const mine = insertMessage(store, team.id, { src: 'dispatcher', dst: 'user', kind: 'notice_user', state: 'logged', plain: `${plain}。要继续就在工作组页上点“${addLabel(team, s)}”（命令行：${addCmdText(team.id, fullSide(team, s))}），不想继续就点“收尾”`, data: { tray: hold === 2 ? '工作组预算超了，已叫停' : '工作组预算用完了', trayBody, budget: true }, created_at: at });
			markDup(store, all, mine);
		} else if (hold < prevHold) {
			// 预算恢复了：之前“预算用完 / 超了”的通知标成看过（挑错 面板 3：以前恢复了卡片还挂着）
			for (const r of store.db.prepare(`select id, data from team_messages where team_id = ? and kind = 'notice_user' and json_extract(data, '$.budget') = 1 and json_extract(data, '$.seen_at') is null`).all(team.id) as Row[]) {
				let d: Record<string, unknown> = {};
				try {
					d = JSON.parse(String(r.data ?? '{}'));
				} catch {}
				store.db.prepare('update team_messages set data = ? where id = ?').run(JSON.stringify({ ...d, seen_at: at }), Number(r.id));
			}
			insertMessage(store, team.id, { src: 'dispatcher', dst: 'all', kind: 'system', state: 'logged', plain: `【预算】加了预算（${spendText(team, s)}），${hold === 0 ? '工作组恢复派活' : '解除了“立即叫停”，在跑的可以接着做，但还不派新活'}`, created_at: at });
		}
		return { warned, hold, prevHold, ratio };
	});
}

// 加预算（面板“加 2 美元继续”、命令行 team budget）：
//   - 设了美元预算的：美元加上去；也设了 token 预算的，token 按同样比例加（每 1 美元算 80 万 token），不然 token 那一头还是满的；
//   - 没设美元预算的（只设了 token）：“加美元”只换算成 token 加上去，不新建美元预算（挑错 正确性 5：以前从 0 起算，
//     新美元预算比已经花的还少，加了反而超 120%、立即叫停）；
//   - 两种都没设（不限）：不用加，报错说明。
export const TOKENS_PER_USD = 800_000;
// 面板按钮文字：按哪一头满了起名（挑错 面板 2）
export const addLabel = (team: Pick<TeamRow, 'budget_usd' | 'budget_tokens'>, s: TeamSpend, usd = 2): string =>
	fullSide(team, s) === 'tokens' ? `加 ${wan(usd * TOKENS_PER_USD)} token 继续` : `加 ${usd} 美元继续`;
// 和上面按钮一样的命令行（第 5b 步，冒烟 K7：以前一律写 --add-usd 2，只按 token 记账的组看着矛盾）
export const addCmd = (teamId: number, team: Pick<TeamRow, 'budget_usd' | 'budget_tokens'>, s: TeamSpend, usd = 2): string => addCmdFor(teamId, fullSide(team, s), usd);
// 按“哪一头满了”给命令行（命令行 team budget 的提示也用它，和面板按钮、通知一致）
export const addCmdFor = (teamId: number, side: string | null, usd = 2): string =>
	side === 'tokens' ? `dispatch team budget ${teamId} --add-tokens ${usd * TOKENS_PER_USD}` : `dispatch team budget ${teamId} --add-usd ${usd}`;
// 命令行里的 token 数是一长串数字，后面用大白话再说一遍是多少（第 5b 步挑错 面板 9）
export const addCmdText = (teamId: number, side: string | null, usd = 2): string =>
	`${addCmdFor(teamId, side, usd)}${side === 'tokens' ? `（${usd * TOKENS_PER_USD} 就是 ${wan(usd * TOKENS_PER_USD)}）` : ''}`;
export function addBudget(store: Store, teamId: number, add: { usd?: number | null; tokens?: number | null }, now: number = Date.now()): { team: TeamRow; text: string; change: BudgetChange | null } {
	const usd = Number(add.usd ?? 0);
	const tok = Number(add.tokens ?? 0);
	if (!(usd >= 0) || !(tok >= 0) || !Number.isFinite(usd) || !Number.isFinite(tok) || (usd <= 0 && tok <= 0)) throw new BudgetError('要加的预算不对：美元或 token 至少一个要大于 0');
	if (usd > 1000 || tok > 1_000_000_000) throw new BudgetError('一次加太多了（最多 1000 美元 / 10 亿 token）');
	const at = iso(now);
	tx(store, () => {
		const team = getTeam(store, teamId);
		if (!team) throw new BudgetError(`没有工作组 #${teamId}`, 404);
		if (['done', 'cancelled'].includes(team.status)) throw new BudgetError(`工作组 #${teamId} 已经结束了，不用再加预算`);
		const hasUsd = team.budget_usd != null && team.budget_usd > 0;
		const hasTok = team.budget_tokens != null && team.budget_tokens > 0;
		if (!hasUsd && !hasTok) throw new BudgetError(`工作组 #${teamId} 没设预算（不限花费），不用加`);
		const fields: Record<string, number | null> = {};
		const usdAdd = usd > 0 && hasUsd ? usd : 0;
		if (usdAdd > 0) fields.budget_usd = Math.round((team.budget_usd! + usdAdd) * 10000) / 10000;
		// token 预算：写了就加；只加了美元、又设了 token 预算的，token 按同样比例加（不然 token 那一头还是满的，加了美元也恢复不了）
		const tokAdd = tok > 0 ? tok : hasTok ? Math.round(usd * TOKENS_PER_USD) : 0;
		if (tokAdd > 0) {
			if (!hasTok && usd <= 0) {
				// 只设了美元预算、只加 token：新建 token 预算会比已经花的还少（和上面美元那条一样的坑），不新建
				throw new BudgetError('这个组没设 token 预算（只按美元管），加 token 没有用；要加就加美元');
			}
			if (hasTok) fields.budget_tokens = team.budget_tokens! + tokAdd;
		}
		const tokReal = hasTok ? tokAdd : 0;
		updateTeam(store, team.id, fields, at);
		insertMessage(store, team.id, { src: 'user', dst: 'all', kind: 'system', state: 'logged', plain: `【预算】用户给工作组加了预算：${[usdAdd > 0 ? `+${money(usdAdd)} 美元` : '', tokReal > 0 ? `+${wan(tokReal)} token` : ''].filter(Boolean).join('、')}`, created_at: at });
	});
	const change = applyBudget(store, teamId, now);
	const team = getTeam(store, teamId)!;
	const s = teamSpend(store, teamId);
	const ratio = budgetRatio(team, s);
	// 加了还不够：说清还差多少（挑错 面板 2）
	const short = team.budget_hold && ratio != null ? needMore(team, s) : '';
	const text = `工作组 #${teamId} 加了预算，现在${spendText(team, s)}${ratio != null ? `（用了 ${pct(ratio)}）` : ''}${team.budget_hold ? `，还是超过预算，没有恢复${short ? `：${short}` : ''}` : team.status === 'running' ? '，恢复派活' : ''}`;
	return { team, text, change };
}

// 还要再加多少才能降到 100% 以下
function needMore(team: Pick<TeamRow, 'budget_usd' | 'budget_tokens'>, s: TeamSpend): string {
	const out: string[] = [];
	if (team.budget_usd != null && team.budget_usd > 0 && s.usd >= team.budget_usd) out.push(`美元至少再加 ${money(s.usd - team.budget_usd + 0.01)}`);
	if (team.budget_tokens != null && team.budget_tokens > 0 && s.tokens >= team.budget_tokens) out.push(`token 至少再加 ${wan(s.tokens - team.budget_tokens + 1)}`);
	return out.join('，');
}

export class BudgetError extends Error {
	status: number;
	constructor(message: string, status = 400) {
		super(message);
		this.status = status;
	}
}

// 120%：这个组在跑的活写上“预算叫停”的标记（任务池那边会中止这一轮、放回排队），组长这一轮直接中止
export function stopForBudget(store: Store, teamId: number, active: Map<number, { abort: AbortController }>): number[] {
	const team = getTeam(store, teamId);
	if (!team) return [];
	const out: number[] = [];
	for (const t of teamTasks(store, teamId)) {
		if (t.kind === 'team-lead') {
			const a = active.get(t.id);
			if (a && !a.abort.signal.aborted) {
				a.abort.abort();
				out.push(t.id);
			}
			continue;
		}
		// 验收（gating）是本机命令、不花 AI 的钱：不叫停（叫停了组员要整轮重做）；验收完进复核（花钱）时下一次扫描再叫停
		if (!['running', 'reviewing'].includes(t.status) || t.stop_note) continue;
		store.updateTask(t.id, { stop_note: BUDGET_STOP_NOTE });
		out.push(t.id);
	}
	return out;
}

// 面板座位卡片：这个座位现在被哪个上限挡住（工作组预算 / DSH 每日 token / 付费每日美元）；没挡返回 null
export function seatLimitText(cfg: Config, store: Store, team: TeamRow, agent: string): string | null {
	if (team.budget_hold === 2) return '被挡住：工作组预算用到 120%，已叫停';
	if (team.budget_hold === 1) return '被挡住：工作组预算用完（不派新活）';
	if (agent === 'dsh') {
		const budget = cfg.agents.dsh.dailyTokenBudget;
		if (budget && budget > 0) {
			const u = store.usageToday('dsh');
			if (u.tokensIn + u.tokensOut >= budget) return `被挡住：DeepSeek 每天的 token 上限（${wan(budget)}）今天用完了`;
		}
		return null;
	}
	// 订阅额度保护、付费每日轮数 / 美元上限（和调度器派活时用的同一个判断）。block 自己带名字的不再重复拼（挑错 面板 9）
	const block = dispatchState(cfg, store, agent).block;
	if (!block) return null;
	const name = agentLabel(agent);
	const text = oneLine(block, 160);
	return `被挡住：${text.startsWith(name) ? text : `${name}的${text}`}`;
}

export const budgetLine = (team: TeamRow, s: TeamSpend): string => oneLine(spendText(team, s), 200);
