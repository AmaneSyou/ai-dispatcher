import type { AuditContext, AuditVerdict, LocalToolGrant } from '../audit.ts';

export type Usage = { tokensIn: number; tokensOut: number; tokensCacheRead: number; tokensCacheWrite: number };

export type AgentRunInput = {
	taskId: number;
	worktree: string;
	prompt: string;
	sessionId: string | null;
	// 同一任务的多轮共用一个 home，才能用 session 续聊并命中缓存（DSH 用）
	home: string;
	logFile: string;
	timeoutMs: number;
	audit: AuditContext;
	// 项目的验收/自查命令，Claude 只被允许执行这些命令
	allowCommands: string[];
	// 这一轮是否在用付费额度（Claude 的 api_key 方式会据此换成 API Key 运行）
	paid?: boolean;
	// 允许 DSH 内部派几个子代理（0 = 不允许；其他代理忽略）
	subagents?: number;
	signal: AbortSignal;
	onAudit?: (v: AuditVerdict, tool: string) => void;
	// 跑的过程中本轮到目前为止的累计用量（给面板实时显示，Claude 的是估算）；本轮最终用量仍以 result.usage 为准
	onUsage?: (u: Usage) => void;
	// 这个任务单独选的模型和思考强度；没写（null / 空）就用设置里这家的。判断难度、复核这类辅助运行不传
	model?: string | null;
	effort?: string | null;
	// 第 5d 步（H.4）：联网查资料、本机工具两个开关（按这家的能力传；普通任务、辅助运行不传 = 关）
	web?: boolean;
	localTools?: LocalToolGrant[];
	// 放这一轮 MCP 配置文件的目录（调度器的 secrets\mcp，敏感目录）；不给就不挂本机工具
	mcpDir?: string;
};

// 把任务单独选的模型 / 强度并进这家代理的设置：任务写了的优先，没写的用设置里的。不改原来的设置对象。
// 例外：任务单独选了模型、没选强度时，不沿用设置里的强度（设置里的强度是配设置里的模型的，换了模型不一定支持，
// 例如设置是 Codex 大模型 + ultra、任务换成不支持 ultra 的小模型），交给代理用这个模型自己的默认强度
export function withTaskModel<T extends { model?: string; effort?: string }>(cfg: T, input: { model?: string | null; effort?: string | null }): T {
	return { ...cfg, model: input.model || cfg.model, effort: input.effort || (input.model ? undefined : cfg.effort) };
}

// completed：本轮正常结束（不代表任务做对了，那由验收决定）
// error：模型或环境报错；killed：审计越界被杀；timeout / cancelled 字面意思
export type AgentOutcome = 'completed' | 'error' | 'killed' | 'timeout' | 'cancelled';

export type AgentRunResult = {
	outcome: AgentOutcome;
	errorCode: string | null;
	errorMessage: string | null;
	sessionId: string | null;
	finalText: string;
	usage: Usage;
	violations: AuditVerdict[];
	exitCode: number | null;
	// 额度用完时的恢复时间（能解析出来的话）
	resetAt?: string | null;
	// 订阅额度窗口的使用情况（Claude 的 rate_limit_event 会带上），例如 five_hour / seven_day
	quota?: QuotaWindows | null;
	// 付费额度状态（Claude 的 rate_limit_event 里有 overageStatus）
	paid?: { available: boolean; note: string } | null;
	// 本轮花费（美元，Claude 的 result.total_cost_usd）
	costUsd?: number | null;
	// DSH 子代理的情况（用量已经并进 usage）
	subagents?: { count: number; lines: string[] } | null;
};

export type QuotaWindows = Record<string, { utilization: number; resetsAt: string }>;

export type Adapter = {
	name: string;
	run(input: AgentRunInput): Promise<AgentRunResult>;
};

// 这些错误是环境问题（凭据、额度、网络），不应计入 worker 的失败次数
export const ENV_ERROR_CODES = new Set([
	'INVALID_CREDENTIAL',
	'UNAUTHORIZED',
	'INSUFFICIENT_BALANCE',
	'RATE_LIMITED',
	'QUOTA_EXHAUSTED',
	'MODEL_UNAVAILABLE',
	'NETWORK',
	'SPAWN_FAILED',
]);

export function addUsage(a: Usage, b: Usage): Usage {
	return {
		tokensIn: a.tokensIn + b.tokensIn,
		tokensOut: a.tokensOut + b.tokensOut,
		tokensCacheRead: a.tokensCacheRead + b.tokensCacheRead,
		tokensCacheWrite: a.tokensCacheWrite + b.tokensCacheWrite,
	};
}

export function emptyResult(sessionId: string | null): AgentRunResult {
	return {
		outcome: 'error',
		errorCode: null,
		errorMessage: null,
		sessionId,
		finalText: '',
		usage: { tokensIn: 0, tokensOut: 0, tokensCacheRead: 0, tokensCacheWrite: 0 },
		violations: [],
		exitCode: null,
		resetAt: null,
	};
}
