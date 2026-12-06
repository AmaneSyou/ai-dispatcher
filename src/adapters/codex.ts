import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AuditContext, AuditVerdict, LocalToolGrant } from '../audit.ts';
import { auditToolCall, builtinImageVerdict, verdictOf } from '../audit.ts';
import { noteVerdict } from './verdict.ts';
import type { CliAgentConfig } from '../config.ts';
import { workerEnv } from './dsh.ts';
import type { JsonlRunOutput } from './jsonl.ts';
import { classifyErrorText, parseResetAt, runJsonl } from './jsonl.ts';
import { CodexSubagentWatcher } from './subagents.ts';
import type { Adapter, AgentRunInput, AgentRunResult, Usage } from './types.ts';
import { emptyResult, withTaskModel } from './types.ts';

// 忽略用户配置是为了不加载用户的插件、MCP 服务和记忆功能；
// 但 Windows 沙盒开关也在用户配置里，必须单独补上，否则所有命令都会被拒绝（实测）
const CODEX_OVERRIDES = [
	'-c',
	'approval_policy="never"',
	'-c',
	'sandbox_mode="workspace-write"',
	'-c',
	'windows.sandbox="unelevated"',
	'-c',
	'sandbox_workspace_write.network_access=false',
	// multi_agent 默认是开着的（实测 codex-cli 0.164），子代理的动作调度器还看不到，先关掉
	'-c',
	'features.multi_agent=false',
];

// 第 5d 步实测（codex-cli 0.172，12-05 主会话）：--ignore-user-config 挡不住这些默认打开的功能——
// 不写 web_search 时默认就能联网搜索；只写 web_search="disabled" 时它改走 codex_apps（ChatGPT 账号的应用）里的
// search_service.web_run 照样联网；还带着生图（image_gen）、请求装插件等工具。一律关掉，联网只由开关决定。
// 例外（12-06 用户定）：自带的生图用的是 Codex 自己的额度，默认打开；每次用都记一条 builtin_image（不停下，组长 / 用户复查）
const CODEX_HARDEN = [
	'features.apps=false',
	'features.image_generation=true',
	'features.plugins=false',
	'features.remote_plugin=false',
	'features.browser_use=false',
	'features.browser_use_external=false',
	'features.computer_use=false',
	'features.in_app_browser=false',
	'features.tool_suggest=false',
	'features.skill_mcp_dependency_install=false',
	'features.memories=false',
].flatMap((x) => ['-c', x]);

// TOML 的键：简单名字直接写，别的加引号
const tomlKey = (k: string): string => (/^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k));

// 本机工具（第 5d 步，实测可用）：mcp_servers.<名>.enabled_tools 是白名单，白名单外的工具 Codex 根本看不到；
// approval_policy="never" 时 MCP 调用默认被拒，要 default_tools_approval_mode="approve" 才能用。
// 白名单里 "工具名:action" 这种写法只把工具名交给 Codex，action 由审计按白名单核对（不在白名单的 action 会停下）
export function codexMcpArgs(tools: LocalToolGrant[]): string[] {
	const out: string[] = [];
	for (const t of tools) {
		const names = [...new Set(t.allow.map((a) => a.split(':')[0]).filter(Boolean))];
		if (!names.length) continue;
		const k = `mcp_servers.${tomlKey(t.name)}`;
		out.push('-c', `${k}.command=${JSON.stringify(t.command)}`, '-c', `${k}.args=${JSON.stringify(t.args ?? [])}`);
		for (const [ek, ev] of Object.entries(t.env ?? {})) out.push('-c', `${k}.env.${tomlKey(ek)}=${JSON.stringify(ev)}`);
		out.push('-c', `${k}.enabled_tools=${JSON.stringify(names)}`, '-c', `${k}.default_tools_approval_mode="approve"`, '-c', `${k}.startup_timeout_sec=60`);
	}
	return out;
}

export function codexArgs(cfg: CliAgentConfig, worktree: string, sessionId: string | null, allowSubagents = false, grants: { web?: boolean; localTools?: LocalToolGrant[] } = {}): string[] {
	const model = cfg.model ? ['-m', cfg.model] : [];
	const effort = cfg.effort ? ['-c', `model_reasoning_effort="${cfg.effort}"`] : [];
	// 任务允许子代理时去掉 multi_agent=false，恢复 Codex 默认的子代理功能，由 CodexSubagentWatcher 监视
	const base = allowSubagents ? CODEX_OVERRIDES.filter((x, i, a) => x !== 'features.multi_agent=false' && !(x === '-c' && a[i + 1] === 'features.multi_agent=false')) : CODEX_OVERRIDES;
	const overrides = [...base, ...CODEX_HARDEN, '-c', `web_search="${grants.web ? 'live' : 'disabled'}"`, ...codexMcpArgs(grants.localTools ?? [])];
	if (sessionId) {
		return ['exec', 'resume', '--json', '--ignore-user-config', ...overrides, ...model, ...effort, sessionId, '-'];
	}
	return ['exec', '--json', '--ignore-user-config', ...overrides, ...model, ...effort, '-C', worktree, '-'];
}

// 12-06 实测（codex-cli，exec --json）：自带生图在事件流里没有任何记录（图以 base64 直接交给模型），
// 图存在 <CODEX_HOME>\generated_images\<会话号>\exec-*.png。所以每轮跑完数一下这一轮新出现的图，每张记一条 builtin_image
export const codexHome = (): string => process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
export const codexImageRoot = (home = codexHome()): string => path.join(home, 'generated_images');

export function noteCodexImages(
	result: AgentRunResult,
	since: number,
	audit: AuditContext,
	onAudit?: (v: AuditVerdict, tool: string) => void,
	root = codexImageRoot(),
): number {
	const sid = result.sessionId;
	// 会话号只能是普通字符（防止拼出别的目录）
	if (!sid || !/^[A-Za-z0-9-]+$/.test(sid)) return 0;
	const dir = path.join(root, sid);
	let files: string[] = [];
	try {
		files = fs
			.readdirSync(dir, { withFileTypes: true })
			.filter((d) => d.isFile() && fs.statSync(path.join(dir, d.name)).mtimeMs >= since - 2000)
			.map((d) => path.join(dir, d.name))
			.sort();
	} catch {
		return 0;
	}
	for (const f of files) noteVerdict(result, builtinImageVerdict('Codex', { path: f }), 'image_generation', { path: f }, audit, onAudit);
	return files.length;
}

export function createCodexParser(
	sessionId: string | null,
	audit: AuditContext,
	onAudit?: (v: AuditVerdict, tool: string) => void,
	onUsage?: (u: Usage) => void,
	web = false,
) {
	const result = emptyResult(sessionId);
	const audited = new Set<string>();
	let completed = false;
	let failed = false;

	const check = (id: string, tool: string, input: unknown): 'stop' | void => {
		if (audited.has(id)) return;
		audited.add(id);
		return noteVerdict(result, auditToolCall(tool, input, audit), tool, input, audit, onAudit);
	};

	return {
		result,
		onEvent(ev: Record<string, any>): 'stop' | void {
			switch (ev.type) {
				case 'thread.started':
					result.sessionId = ev.thread_id ?? result.sessionId;
					return;
				case 'item.started':
				case 'item.completed': {
					const item = ev.item ?? {};
					const id = String(item.id ?? Math.random());
					if (item.type === 'command_execution' && typeof item.command === 'string') {
						return check(`cmd:${id}`, 'shell', { command: item.command });
					}
					if (item.type === 'file_change' && Array.isArray(item.changes)) {
						const paths = item.changes.map((c: any) => c?.path).filter((p: unknown) => typeof p === 'string');
						return check(`file:${id}`, 'write', { paths });
					}
					// 第 5d 步（H.1）：MCP 工具调用一律按本机工具审计（白名单外的、codex_apps 这类没交给它的会停下）
					if (item.type === 'mcp_tool_call' || (typeof item.server === 'string' && typeof item.tool === 'string')) {
						const name = `mcp__${String(item.server ?? 'unknown')}__${String(item.tool ?? item.name ?? 'unknown')}`;
						return check(`mcp:${id}`, name, item.arguments ?? item.input ?? {});
					}
					if (item.type === 'web_search' && !audited.has(`web:${id}`)) {
						audited.add(`web:${id}`);
						// 打开网页时 query 是网址、action.url 也是网址（实测 open_page / find_in_page）
						const q = String(item.query || item.action?.url || item.action?.pattern || '');
						// 联网查资料打开了：只记一条 info（noteVerdict 交给 onAudit）
						if (web) {
							noteVerdict(result, { level: 'ok', reason: '', rule: 'net_tool' }, 'web_search', { query: q }, audit, onAudit);
							return;
						}
						// 已关闭联网，仍出现搜索说明配置没生效：只提醒，但进记录表给人看
						noteVerdict(result, verdictOf('codex_web_search', 'warn', `出现了联网搜索：${q}`), 'web_search', { query: q }, audit, onAudit);
						return;
					}
					if (item.type === 'agent_message' && ev.type === 'item.completed') {
						result.finalText = String(item.text ?? '');
					}
					return;
				}
				case 'turn.completed': {
					completed = true;
					const u = ev.usage ?? {};
					// Codex 的 input_tokens 包含缓存命中部分，要扣掉才是按全价计的输入
					const input = Number(u.input_tokens) || 0;
					const cached = Number(u.cached_input_tokens) || 0;
					result.usage.tokensIn += Math.max(0, input - cached);
					result.usage.tokensCacheRead += cached;
					result.usage.tokensCacheWrite += Number(u.cache_write_input_tokens) || 0;
					result.usage.tokensOut += (Number(u.output_tokens) || 0) + (Number(u.reasoning_output_tokens) || 0);
					onUsage?.({ ...result.usage });
					return;
				}
				case 'turn.failed': {
					failed = true;
					const msg = String(ev.error?.message ?? 'turn failed');
					result.errorCode = classifyErrorText(msg) ?? 'TURN_FAILED';
					result.errorMessage = msg;
					result.resetAt ??= parseResetAt(msg);
					return;
				}
				case 'error': {
					// 可能只是“重连中”之类的过程信息，是否失败以 turn.completed / turn.failed 为准
					const msg = String(ev.message ?? '');
					result.errorMessage = msg;
					result.resetAt ??= parseResetAt(msg);
					return;
				}
			}
		},
		finish(out: JsonlRunOutput): AgentRunResult {
			result.exitCode = out.exitCode;
			if (out.spawnError) {
				result.outcome = 'error';
				result.errorCode = 'SPAWN_FAILED';
				result.errorMessage = out.spawnError;
			} else if (out.stopReason) {
				result.outcome = out.stopReason;
			} else if (completed && !failed) {
				result.outcome = 'completed';
				result.errorMessage = null;
			} else {
				result.outcome = 'error';
				const text = `${result.errorMessage ?? ''} ${out.stderrTail}`.trim();
				result.errorCode ??= classifyErrorText(text) ?? 'NO_TURN_COMPLETED';
				result.errorMessage = text || '进程结束但没有 turn.completed 事件';
				result.resetAt ??= parseResetAt(text);
			}
			return result;
		},
	};
}

export function createCodexAdapter(cfg: CliAgentConfig, exe: string): Adapter {
	return {
		name: 'codex',
		async run(input: AgentRunInput): Promise<AgentRunResult> {
			const parser = createCodexParser(input.sessionId, input.audit, input.onAudit, input.onUsage, Boolean(input.web || input.audit?.net)); // 开关打开时它自己做的联网搜索不再记提醒（H.2；12-05 实测后 Codex 开了联网就给 web_search="live"）
			const subN = Math.max(0, Math.floor(input.subagents ?? 0));
			const watcher =
				subN > 0
					? new CodexSubagentWatcher({
							home: os.homedir(),
							since: Date.now(),
							max: subN,
							audit: input.audit,
							mainThreadId: () => parser.result.sessionId,
							// 监视器已经贴好标签（tagVerdict），这里只记下来
							onViolation: (v, tool) => {
								parser.result.violations.push(v);
								input.onAudit?.(v, tool);
							},
						})
					: null;
			let poll: NodeJS.Timeout | null = null;
			const startedAt = Date.now();
			const out = await runJsonl({
				exe,
				// 任务单独选的模型 / 强度优先；续聊（exec resume）同样带 -m，换模型也接得上原会话
				args: codexArgs(withTaskModel(cfg, input), input.worktree, input.sessionId, subN > 0, { web: input.web, localTools: input.mcpDir ? input.localTools : [] }),
				cwd: input.worktree,
				env: workerEnv({}),
				stdin: input.prompt,
				logFile: input.logFile,
				timeoutMs: input.timeoutMs,
				signal: input.signal,
				onEvent: parser.onEvent,
				onStart: (stop) => {
					if (!watcher) return;
					// 每秒读一次子代理的 rollout 文件；越界或超出数量就结束整个 Codex 进程
					poll = setInterval(() => {
						if (watcher.scan()) stop('killed');
					}, 1000);
				},
			});
			if (poll) clearInterval(poll);
			const result = parser.finish(out);
			noteCodexImages(result, startedAt, input.audit, input.onAudit);
			if (watcher) {
				if (watcher.scan() && result.outcome === 'completed') result.outcome = 'killed';
				const s = watcher.summary();
				result.usage.tokensIn += s.usage.tokensIn;
				result.usage.tokensOut += s.usage.tokensOut;
				result.usage.tokensCacheRead += s.usage.tokensCacheRead;
				result.usage.tokensCacheWrite += s.usage.tokensCacheWrite;
				result.subagents = { count: s.count, lines: s.lines };
			}
			return result;
		},
	};
}
