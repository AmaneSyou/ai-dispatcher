// Claude（API）：用 Anthropic API Key 经 Claude Agent SDK 跑（scripts\claude_api_worker.py），按 API 计费。
// 和 claude（Claude Code 命令行）分开的原因：Max 送的促销 API 额度适用于 Agent SDK，不适用于 Claude Code（2026-11-30 查实）。
// worker 把 SDK 的消息转成和 claude -p 一样的 stream-json，所以审计、用量、花费、报错分类直接沿用 Claude 适配器的解析器
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ClaudeApiConfig } from '../config.ts';
import { grantToolNames } from '../audit.ts';
import { CODE_ROOT, DEFAULT_CLAUDE_API_USD_PER_RUN } from '../config.ts';
import { allowedToolPatterns, CLAUDE_TOOLS, createClaudeParser, mcpServersOf } from './claude.ts';
import { workerEnv } from './dsh.ts';
import { runJsonl } from './jsonl.ts';
import type { Adapter, AgentRunInput, AgentRunResult } from './types.ts';

export const CLAUDE_API_WORKER = path.join(CODE_ROOT, 'scripts', 'claude_api_worker.py');

// 交给 worker 的一轮任务。不给子代理（Agent 工具），工具和放行的命令与 claude 适配器一致。
// 模型 / 强度：任务单独选了就用任务的，没选用设置里的
// 第 5d 步（H.1）：联网查资料 → tools / allowedTools 加 WebSearch、WebFetch；本机工具 → mcpServers 只含授权的服务，
// allowedTools 只加白名单里的 mcp__<服务>__<工具>（都未实测）
export function claudeApiJob(cfg: ClaudeApiConfig, input: Pick<AgentRunInput, 'prompt' | 'worktree' | 'allowCommands' | 'model' | 'effort' | 'web' | 'localTools'>, sessionId: string, resume: boolean) {
	const web = input.web ? ['WebSearch', 'WebFetch'] : [];
	const grants = (input.localTools ?? []).filter((g) => g.allow.length);
	return {
		prompt: input.prompt,
		cwd: input.worktree,
		sessionId,
		resume,
		model: input.model || (cfg.model ?? null),
		// 和其他几家一样（见 types.ts 的 withTaskModel）：任务单独选了模型、没选强度时，不沿用设置里的强度
		effort: input.effort || (input.model ? null : (cfg.effort ?? null)),
		tools: [...CLAUDE_TOOLS.split(','), ...web],
		allowedTools: [...allowedToolPatterns(input.allowCommands), ...web, ...grants.flatMap((g) => grantToolNames(g).map((t) => `mcp__${g.name}__${t}`))],
		...(grants.length ? { mcpServers: mcpServersOf(grants) } : {}),
		maxBudgetUsd: cfg.maxUsdPerRun ?? DEFAULT_CLAUDE_API_USD_PER_RUN,
	};
}

// -I：不把当前目录（任务工作区）放进模块搜索路径、不读 PYTHON* 环境变量，工作区里放个同名 .py 也劫持不了 worker
export function claudeApiLaunch(cfg: ClaudeApiConfig): { exe: string; args: string[] } {
	return { exe: cfg.python, args: ['-I', '-B', '-X', 'utf8', cfg.worker ?? CLAUDE_API_WORKER] };
}

export function createClaudeApiAdapter(cfg: ClaudeApiConfig, keyFile: string): Adapter {
	return {
		name: 'claude-api',
		async run(input: AgentRunInput): Promise<AgentRunResult> {
			const resume = Boolean(input.sessionId);
			const sessionId = input.sessionId ?? randomUUID();
			const parser = createClaudeParser(sessionId, input.audit, input.onAudit, 0, input.onUsage);
			if (!fs.existsSync(keyFile)) {
				return { ...parser.result, outcome: 'error', errorCode: 'INVALID_CREDENTIAL', errorMessage: `Claude（API）需要 Anthropic API Key，请把 key 单独保存到 ${keyFile}` };
			}
			const key = fs.readFileSync(keyFile, 'utf8').replace(/[^\x21-\x7E]/g, '');
			const { exe, args } = claudeApiLaunch(cfg);
			const out = await runJsonl({
				exe,
				args,
				cwd: input.worktree,
				env: workerEnv({ ANTHROPIC_API_KEY: key }),
				stdin: JSON.stringify(claudeApiJob(cfg, input, sessionId, resume)),
				logFile: input.logFile,
				timeoutMs: input.timeoutMs,
				signal: input.signal,
				onEvent: parser.onEvent,
			});
			const r = parser.finish(out);
			// worker 自己报“没装 SDK”：算环境问题
			if (r.errorMessage?.includes('找不到 claude-agent-sdk')) r.errorCode = 'SPAWN_FAILED';
			return r;
		},
	};
}
