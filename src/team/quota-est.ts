// 组员额度估计（架构第 22A.1 节）：组员自己查不到额度，由调度器算好写进它的快照，hive quota / tasks / team 显示。
// 纯函数：输入由中转收集（quota.ts 的额度窗口、DSH 每日 token、Claude（API）每日美元、这个座位前几件活的花费）。
// 第 2a 步先给出“够 / 紧 / 不够 / 不确定”和一句大白话；派活前自动检查、额度中断改派在第 3 步接
import { agentLabel } from './plain.ts';

export type QuotaVerdict = 'ok' | 'tight' | 'not_enough' | 'unknown';
export type QuotaEstimate = { verdict: QuotaVerdict; line: string };

export type QuotaInput = {
	agent: string;
	// 订阅类（Claude / Codex / Gemini / agy-claude）的额度窗口：utilization 0~1；没有就是查不到
	windows?: Record<string, { utilization: number; resetsAt: string }> | null;
	// 为你保留的比例（%），到了这条线调度器就自动暂停这家
	reserve?: { fiveHour: number; weekly: number };
	// 按量的（DSH 每日 token、Claude（API）每日美元）：上限和今天已用
	budget?: { unit: 'tokens' | 'usd'; limit: number; used: number } | null;
	// 这个座位最近几件做完的活，每件花了多少（单位同 budget；订阅类是 token）
	history: number[];
	// 没有自己的历史时，用全组同一家的平均
	teamHistory?: number[];
	// 手上 + 排队的活有几件
	remaining: number;
	now: number;
};

const avg = (xs: number[]): number | null => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

export function fmtAmount(n: number, unit: 'tokens' | 'usd'): string {
	if (unit === 'usd') return `$${n.toFixed(2)}`;
	if (n >= 10_000) return `约 ${(n / 10_000).toFixed(n >= 1_000_000 ? 0 : 1)} 万 token`;
	return `约 ${Math.round(n)} token`;
}

const WINDOW_CN: Record<string, string> = { five_hour: '5 小时', seven_day: '每周' };

export function estimateQuota(q: QuotaInput): QuotaEstimate {
	const who = `你这家（${agentLabel(q.agent)}）`;
	const own = q.history.slice(0, 3);
	const base = own.length ? own : (q.teamHistory ?? []).slice(0, 3);
	const per = avg(base);
	const basis = own.length ? `按你前 ${own.length} 件的平均` : base.length ? `按全组同一家前 ${base.length} 件的平均` : '';

	if (q.budget) {
		const { unit, limit, used } = q.budget;
		const left = Math.max(0, limit - used);
		const leftText = `今天${unit === 'usd' ? '的美元上限' : '的 token 预算'}还剩 ${fmtAmount(left, unit)}`;
		if (q.remaining <= 0) return { verdict: left > 0 ? 'ok' : 'not_enough', line: `${who}${leftText}；手上没有排着的活` };
		if (per == null || per <= 0) return { verdict: left > 0 ? 'unknown' : 'not_enough', line: `${who}${leftText}；还没有做完的活可以估算每件要花多少，先照常做` };
		const need = per * q.remaining;
		const verdict: QuotaVerdict = left >= need * 1.3 ? 'ok' : left >= need ? 'tight' : 'not_enough';
		const tail = verdict === 'ok' ? '够用' : verdict === 'tight' ? '刚好够，有点紧' : '可能不够';
		return { verdict, line: `${who}${leftText}，${basis}（每件${fmtAmount(per, unit)}），剩下 ${q.remaining} 件大约要${fmtAmount(need, unit)}，${tail}` };
	}

	const live = Object.entries(q.windows ?? {}).filter(([, w]) => Date.parse(w.resetsAt) > q.now);
	if (!live.length) return { verdict: 'unknown', line: `${who}的额度现在查不到（有的家拿不到），调度器到了保留线会自动暂停这家，先照常做` };
	const reserve = q.reserve ?? { fiveHour: 15, weekly: 15 };
	// 余量按“保留线以上还能用多少”算，不是按 0
	let worst: { name: string; left: number; usable: number } | null = null;
	for (const [name, w] of live) {
		const left = Math.max(0, Math.min(100, Math.round((1 - w.utilization) * 100)));
		const usable = left - (name === 'five_hour' ? reserve.fiveHour : reserve.weekly);
		if (!worst || usable < worst.usable) worst = { name, left, usable };
	}
	const w = worst!;
	const label = WINDOW_CN[w.name] ?? w.name;
	const perText = per != null ? `，${basis}每件约用 ${fmtAmount(per, 'tokens')}` : '';
	if (w.usable <= 0) return { verdict: 'not_enough', line: `${who}${label}额度只剩约 ${w.left}%，已经到了保留线，接不了新活` };
	if (q.remaining <= 0) return { verdict: 'ok', line: `${who}${label}额度还剩约 ${w.left}%（保留线以上还能用约 ${w.usable}%）；手上没有排着的活` };
	// 订阅额度没法把 token 换算成百分比，只按余量粗分：保留线以上不到 10% 又还有 2 件以上就算紧
	const verdict: QuotaVerdict = w.usable < 10 && q.remaining >= 2 ? 'tight' : 'ok';
	return {
		verdict,
		line: `${who}${label}额度还剩约 ${w.left}%（保留线以上还能用约 ${w.usable}%）${perText}；还有 ${q.remaining} 件，${verdict === 'tight' ? '有点紧，做完手上这件先看看' : '应该够'}（订阅额度换算不准，只作参考）`,
	};
}
