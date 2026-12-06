// 第 5d 步（设计 A.4）：各适配器统一的审计写法。以前每家自己写“推进 violations、调 onAudit、block 就返回 stop”，
// 现在都调这里：先按“谁在跑”贴上动作，命中这一轮的放行就降成只提醒
import type { ApprovedCall, AuditContext, AuditVerdict } from '../audit.ts';
import { approvableOf, auditAction, describeCall, hitsOf, matchKey, tierAtMost, tierOf, worst } from '../audit.ts';

export type AuditSink = (v: AuditVerdict, tool: string) => void;

// 这条结论要不要让这一轮停下（stop / hold；没贴动作的旧结论 block / escalation 按 stop）
export const stopsRound = (v: AuditVerdict): boolean => (v.action ? v.action === 'stop' || v.action === 'hold' : v.level === 'block' || v.level === 'escalation');

// 贴标签：原文、放行指纹、能不能放行、动作。ok 原样返回
export function tagVerdict(v0: AuditVerdict, tool: string, input: unknown, ctx: AuditContext): AuditVerdict {
	if (v0.level === 'ok') return v0;
	const detail = describeCall(tool, input);
	const key = matchKey(tool, input);
	let v = v0;
	let wholeBy: number | undefined;
	// DSH 提权申请的放行整轮有效（wholeRound），但只抵掉“申请提权”那一条命中；
	// 同一条调用里别的命中（付费生图、碰密钥、联网……）照常按档位处理（第 5d 步挑错 安全 5 / 测试质量 1）
	if (ctx.approved?.length && hitsOf(v).some((h) => h.rule === 'escalation')) {
		const whole = ctx.approved.find((x) => x.wholeRound);
		if (whole) {
			v = worst(hitsOf(v).filter((h) => h.rule !== 'escalation'));
			wholeBy = whole.recordId;
		}
	}
	const approvable = v0.approvable === false ? false : approvableOf(v, detail);
	const out: AuditVerdict = v.level === 'ok' ? { ...v0, detail, key, approvable } : { ...v, detail, key, approvable };
	const a = auditAction(v, ctx);
	if ((a.action === 'stop' || a.action === 'hold') && ctx.approved?.length && (v.tier ?? tierOf(v.rule)) !== 'forbid') {
		// 命中这一轮有效的放行：整条调用降成 note（放行覆盖的是整条调用，它命中的规则都算覆盖）。只管一次：用掉就从这一轮的清单里拿掉。
		// 第 5d 步挑错（安全 4）：这次的档位比当初停下时高、或命中了当初没有的规则，不算同一件事（例如组长放行的“联网”被拿去加提权申请）
		const i = ctx.approved.findIndex((x) => !x.wholeRound && x.key === key && covers(x, v));
		if (i >= 0) {
			const x = ctx.approved[i];
			ctx.approved.splice(i, 1);
			return { ...out, action: 'note', approvedBy: x.recordId };
		}
	}
	if (wholeBy !== undefined && a.action !== 'stop' && a.action !== 'hold') return { ...out, action: 'note', approvedBy: wholeBy };
	return { ...out, action: a.action, ...(a.waitFor ? { waitFor: a.waitFor } : {}) };
}

// 放行记录管不管得住这次的结论：没写当初的规则（旧数据、测试里手写的）照旧只按指纹算
function covers(x: ApprovedCall, v: AuditVerdict): boolean {
	if (!x.rules) return true;
	if (x.tier && !tierAtMost(v.tier ?? tierOf(v.rule), x.tier)) return false;
	return hitsOf(v)
		.filter((h) => h.level !== 'warn')
		.every((h) => x.rules!.includes(h.rule));
}

// 记一条结论：贴标签、推进 violations、交给 onAudit；要停下的返回 'stop'（适配器据此结束进程）。
// 联网查资料打开时的联网工具（ok + rule net_tool）也交给 onAudit，由它记一条 info 事件
export function noteVerdict(result: { violations: AuditVerdict[] }, v: AuditVerdict, tool: string, input: unknown, ctx: AuditContext, onAudit?: AuditSink): 'stop' | undefined {
	if (v.level === 'ok') {
		if (v.rule === 'net_tool') onAudit?.(v, tool);
		return undefined;
	}
	const t = tagVerdict(v, tool, input, ctx);
	result.violations.push(t);
	onAudit?.(t, tool);
	return stopsRound(t) ? 'stop' : undefined;
}
