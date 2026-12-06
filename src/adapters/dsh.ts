import fs from 'node:fs';
import path from 'node:path';
import type { AuditContext, AuditVerdict, LocalToolGrant } from '../audit.ts';
import { auditToolCall, verdictOf } from '../audit.ts';
import type { DshConfig } from '../config.ts';
import type { GateConfig } from '../mcp-gate.ts';
import { GATE_SCRIPT } from '../mcp-gate.ts';
import { withTools } from '../tools.ts';
import type { JsonlRunOutput } from './jsonl.ts';
import { classifyErrorText, runJsonl } from './jsonl.ts';
import { SubagentWatcher, zstdAvailable } from './subagents.ts';
import type { Adapter, AgentRunInput, AgentRunResult, Usage } from './types.ts';
import { addUsage, emptyResult } from './types.ts';
import { noteVerdict } from './verdict.ts';

// 关掉内置子代理（并发统一由调度器控制）和网页工具（减少提示注入入口、省钱）。
// 换模型时要连 provider 一起写：补丁会整段替换原配置（实测），只写 model 会把 provider 丢掉
// 第 5d 步（H.1）：web = 打开了“联网查资料”：不输出关掉 tool-web 的那段（只写进这个任务自己的补丁文件；
// 共用的补丁文件照旧关着，PATCHED_IDS 的核对查的是共用那份，不受影响）
const TOOL_WEB_OFF = '- id: tool-web\n  disabled: true\n';

// 第 5d 步（12-05 用户定“按建议改”）：本机工具。DSH 的 MCP 是插件 @deepseek-ai/dsh-mcp-client，
// 在补丁里用 “- insert:” 加一条（用户自己的 ~\.dsh\cordis.patch.yml 就是这么挂 REA 的；调度器用独立的 DSH_HOME，不读那份）。
// 12-05 实测：和上面 “- id: … disabled” 写在同一个补丁里能用；工具名是 mcp__<服务名>__<工具名>，和审计认的一样。
// 这个插件没有“只开放某几个工具”的设置，审计看到再停又太晚（12-06 实测：白名单外的工具在停下前已经执行完），
// 所以挂的不是真正的服务，而是调度器的白名单门 mcp-gate.ts（见 gateLaunches）：AI 只看得到白名单里的工具，拦下的调用不交给服务。
// 服务名只能是 [A-Za-z0-9_-]{1,32}（插件的要求），不合规的不挂。字符串都用 JSON 写法（YAML 认），Windows 路径的反斜杠不会出问题
const DSH_SERVER_NAME = /^[A-Za-z0-9_-]{1,32}$/;
export function dshMcpGrants(grants: LocalToolGrant[] | undefined): LocalToolGrant[] {
	return (grants ?? []).filter((g) => g.allow.length && DSH_SERVER_NAME.test(g.name));
}
// 每个服务写一份门的配置（真正的启动命令、env、白名单、这一轮的审计范围），返回补丁里要写的启动方式（node mcp-gate.ts 配置文件）。
// 配置带 env，所以和补丁一样放 secrets\mcp（AI 读不到），跑完删
export function gateLaunches(grants: LocalToolGrant[], audit: AuditContext, dir: string, stem: string): { launches: LocalToolGrant[]; files: string[] } {
	const files: string[] = [];
	const launches = dshMcpGrants(grants).map((g) => {
		const file = path.join(dir, `${stem}.gate-${g.name}.json`);
		const cfg: GateConfig = { grant: g, audit: { ...audit, localTools: undefined } };
		fs.writeFileSync(file, JSON.stringify(cfg), 'utf8');
		files.push(file);
		return { name: g.name, label: g.label, command: process.execPath, args: ['--disable-warning=ExperimentalWarning', GATE_SCRIPT, file], allow: g.allow };
	});
	return { launches, files };
}
export function mcpPatch(grants: LocalToolGrant[]): string {
	const items = dshMcpGrants(grants).map((g) => {
		const env = g.env && Object.keys(g.env).length ? `        env: ${JSON.stringify(g.env)}\n` : '';
		return `    - id: dispatcher-mcp-${g.name}\n      name: "@deepseek-ai/dsh-mcp-client"\n      config:\n        serverName: ${g.name}\n        transport: stdio\n        command: ${JSON.stringify(g.command)}\n        args: ${JSON.stringify(g.args ?? [])}\n${env}        startupTimeoutMs: 120000\n`;
	});
	return items.length ? `- insert:\n${items.join('')}` : '';
}

export function workerPatch(model?: string, subagents = 0, web = false, mcp: LocalToolGrant[] = []): string {
	const m = `${model && /^[\w.:-]{1,60}$/.test(model) ? `- id: agent-default-model\n  config:\n    provider: deepseek-official\n    model: ${model}\n` : ''}${mcpPatch(mcp)}`;
	if (!(subagents > 0)) return `${web ? WORKER_PATCH.replace(TOOL_WEB_OFF, '') : WORKER_PATCH}${m}`;
	// 允许子代理时：只开 subagent（派出）、control（send_message）、list-agents（查看进度）。
	// fork 会复制整段对话，token 翻倍，仍然关闭；子代理不能再派子代理（maxDepth 1）
	const n = Math.max(1, Math.min(6, Math.floor(subagents)));
	return `# 由调度器生成，供 DSH headless worker 使用（本任务允许最多 ${n} 个子代理）
- id: tool-subagent-fork
  disabled: true
- id: tool-workflow
  disabled: true
${web ? '' : TOOL_WEB_OFF}- id: subagent
  config:
    maxDepth: 1
    maxActiveSubagents: ${n}
${m}`;
}

export const WORKER_PATCH = `# 由调度器生成，供 DSH headless worker 使用
- id: tool-subagent
  disabled: true
- id: tool-subagent-fork
  disabled: true
- id: tool-subagent-control
  disabled: true
- id: tool-subagent-list-agents
  disabled: true
- id: tool-workflow
  disabled: true
- id: tool-web
  disabled: true
`;

export const PATCHED_IDS = ['tool-subagent', 'tool-subagent-fork', 'tool-workflow', 'tool-web'];

export function dshPaths(install: string) {
	const asar = path.join(install, 'resources', 'app.asar');
	return {
		exe: path.join(install, 'DeepSeek Harness.exe'),
		// app.asar 是归档文件，只有 Electron 自己能读里面的路径，普通 fs 检查要看归档本身
		asar,
		cli: path.join(asar, 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js'),
	};
}

// DSH 的 key 必须是纯 ASCII；粘贴时混进来的换行、全角字符会让请求头非法
export function readKey(file: string): string {
	return fs.readFileSync(file, 'utf8').replace(/[^\x21-\x7E]/g, '');
}

// 只传运行所需的系统变量，避免把其他工具的令牌带进 worker
const PASS_ENV = [
	'SystemRoot',
	'SystemDrive',
	'windir',
	'ComSpec',
	'PATH',
	'Path',
	'PATHEXT',
	'USERPROFILE',
	'USERNAME',
	'USERDOMAIN',
	'HOMEDRIVE',
	'HOMEPATH',
	'APPDATA',
	'LOCALAPPDATA',
	'ProgramData',
	'ProgramFiles',
	'ProgramFiles(x86)',
	'ProgramW6432',
	'CommonProgramFiles',
	'NUMBER_OF_PROCESSORS',
	'PROCESSOR_ARCHITECTURE',
	'OS',
	'PSModulePath',
	'TEMP',
	'TMP',
];

// 调度器派出去的 AI 进程带着这个环境变量
export const AI_WORKER_ENV = 'DISPATCHER_AI_WORKER';

export function workerEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const k of PASS_ENV) if (process.env[k] !== undefined) env[k] = process.env[k];
	// 标明“这是调度器派出去的 AI”：调度器命令行里只有用户能做的事（合主干、退回、批准申请等）看到它就拒绝（第 3b 步挑错）
	env[AI_WORKER_ENV] = '1';
	// AI 也能直接用调度器 tools 目录里的 pnpm、Rust 等（只读）
	return withTools({ ...env, ...extra }, 'worker');
}

export function launchArgs(install: string, patchFile: string, sessionId: string | null): { exe: string; args: string[] } {
	const p = dshPaths(install);
	const args = ['--expose-internals', p.cli, '--profile', 'headless', '--patch', patchFile, '--json'];
	if (sessionId) args.push('--session-id', sessionId);
	// 任务文本走 stdin，避免命令行转义和中文编码问题
	args.push('-');
	return { exe: p.exe, args };
}

// 事件解析与进程管理分开，便于用真实日志做测试
export function createDshParser(
	sessionId: string | null,
	audit: AuditContext,
	onAudit?: (v: AuditVerdict, tool: string) => void,
	onUsage?: (u: Usage) => void,
) {
	const result = emptyResult(sessionId);
	let sawFinal = false;
	return {
		result,
		onEvent(ev: Record<string, any>): 'stop' | void {
			switch (ev.type) {
				case 'session':
					result.sessionId = ev.sessionId ?? result.sessionId;
					return;
				case 'tool_call': {
					const tool = String(ev.tool);
					return noteVerdict(result, auditToolCall(tool, ev.input, audit), tool, ev.input, audit, onAudit);
				}
				case 'status':
					if (ev.phase === 'step_end' && ev.usage) {
						// DSH 的 inputTokens 不含缓存命中部分
						result.usage.tokensIn += Number(ev.usage.inputTokens) || 0;
						result.usage.tokensOut += Number(ev.usage.outputTokens) || 0;
						result.usage.tokensCacheRead += Number(ev.usage.cacheReadTokens) || 0;
						result.usage.tokensCacheWrite += Number(ev.usage.cacheWriteTokens) || 0;
						onUsage?.({ ...result.usage });
					}
					// 失败原因在 turn_end.reason 里，不一定有单独的 error 事件
					if (ev.phase === 'turn_end' && ev.reason?.kind && ev.reason.kind !== 'completed') {
						result.errorCode = ev.reason.error?.code ?? String(ev.reason.kind).toUpperCase();
						result.errorMessage = ev.reason.error?.message ?? null;
						// DSH 自己的错误码里没有“模型下线”这一类，按报错文字补判
						if (classifyErrorText(`${result.errorCode} ${result.errorMessage ?? ''}`) === 'MODEL_UNAVAILABLE') result.errorCode = 'MODEL_UNAVAILABLE';
					}
					return;
				case 'error':
					result.errorCode ??= classifyErrorText(String(ev.message ?? '')) ?? ev.code ?? 'ERROR';
					result.errorMessage ??= ev.message ?? null;
					return;
				case 'final':
					sawFinal = true;
					result.finalText = String(ev.text ?? '');
					return;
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
			} else if (sawFinal && !result.errorCode) {
				result.outcome = 'completed';
			} else {
				result.outcome = 'error';
				result.errorCode ??= 'NO_FINAL';
				result.errorMessage ??= out.stderrTail.trim() || '进程结束但没有输出 final 事件';
			}
			return result;
		},
	};
}

export function createDshAdapter(cfg: DshConfig, opts: { keyFile: string; patchFile: string }): Adapter {
	return {
		name: 'dsh',
		async run(input: AgentRunInput): Promise<AgentRunResult> {
			let key: string;
			try {
				key = readKey(opts.keyFile);
			} catch {
				return { ...emptyResult(input.sessionId), errorCode: 'INVALID_CREDENTIAL', errorMessage: `读不到 DeepSeek key 文件 ${opts.keyFile}` };
			}
			fs.mkdirSync(input.home, { recursive: true });
			const tmp = path.join(input.home, 'tmp');
			fs.mkdirSync(tmp, { recursive: true });
			// 实时用量 = 主代理到目前的累计 + 子代理监视器已读到的（watcher 在下面才建，回调里再取）
			let watcherRef: SubagentWatcher | null = null;
			const parser = createDshParser(
				input.sessionId,
				input.audit,
				input.onAudit,
				input.onUsage ? (u) => input.onUsage?.(watcherRef ? addUsage(u, watcherRef.summary().usage) : u) : undefined,
			);

			// 允许子代理时：本任务单独生成补丁打开子代理工具，并启动会话文件监视。
			// 读不了 zstd（Node 太旧）就看不到子代理在做什么，宁可不开
			let subN = Math.max(0, Math.floor(input.subagents ?? 0));
			if (subN > 0 && !zstdAvailable) {
				input.onAudit?.(verdictOf('subagent_zstd', 'warn', '当前 Node 不支持读取 zstd，无法监视子代理，本轮按不允许子代理运行'), 'subagent');
				subN = 0;
			}
			// 共用的补丁文件（opts.patchFile）按设置里的模型写；这个任务允许子代理、或单独选了别的模型时，
			// 在任务自己的 home 里另写一份，不碰共用那份（两个不同模型的任务同时跑也不会互相覆盖）。
			// DSH 没有“思考强度”设置，任务里的 effort 不用（新建任务时就不让填）
			const model = input.model || cfg.model;
			const ownModel = Boolean(input.model) && input.model !== cfg.model;
			let patchFile = opts.patchFile;
			// 本机工具：补丁里带启动命令和 env，放调度器的 secrets\mcp（敏感目录，AI 读不到），跑完删掉；和 Claude 的 MCP 配置同一个地方
			const mcp = input.mcpDir ? dshMcpGrants(input.localTools) : [];
			let mcpPatchFile: string | null = null;
			let gateFiles: string[] = [];
			if (mcp.length && input.mcpDir) {
				fs.mkdirSync(input.mcpDir, { recursive: true });
				const stem = `task-${input.taskId}-${path.basename(input.logFile).replace(/\.ndjson$/i, '')}`;
				mcpPatchFile = path.join(input.mcpDir, `${stem}.dsh.patch.yml`);
				patchFile = mcpPatchFile;
				const gate = gateLaunches(mcp, input.audit, input.mcpDir, stem);
				gateFiles = gate.files;
				fs.writeFileSync(patchFile, workerPatch(model, subN, Boolean(input.web), gate.launches), 'utf8');
			} else if (subN > 0) {
				patchFile = path.join(input.home, 'worker-subagents.patch.yml');
				fs.writeFileSync(patchFile, workerPatch(model, subN, Boolean(input.web)), 'utf8');
			} else if (ownModel || input.web) {
				patchFile = path.join(input.home, input.web ? 'worker-web.patch.yml' : 'worker.patch.yml');
				fs.writeFileSync(patchFile, workerPatch(model, 0, Boolean(input.web)), 'utf8');
			}
			const watcher =
				subN > 0
					? new SubagentWatcher({
							home: input.home,
							since: Date.now(),
							audit: input.audit,
							onViolation: (v, tool) => {
								parser.result.violations.push(v);
								input.onAudit?.(v, tool);
							},
						})
					: null;
			watcherRef = watcher;
			let poll: NodeJS.Timeout | null = null;

			const { exe, args } = launchArgs(cfg.install, patchFile, input.sessionId);
			let out: JsonlRunOutput;
			try {
				out = await runJsonl({
					exe,
					args,
					cwd: input.worktree,
					env: workerEnv({
						ELECTRON_RUN_AS_NODE: '1',
						DSH_HOME: input.home,
						DSH_PERMISSION_MODE: 'workspace-write',
						DEEPSEEK_API_KEY: key,
						TEMP: tmp,
						TMP: tmp,
					}),
					stdin: input.prompt,
					logFile: input.logFile,
					timeoutMs: input.timeoutMs,
					signal: input.signal,
					onEvent: (ev) => {
						if (watcher && ev.type === 'session' && ev.sessionId) watcher.mainSessionId = String(ev.sessionId);
						return parser.onEvent(ev);
					},
					onStart: (stop) => {
						if (!watcher) return;
						// 每秒查一次子代理的会话文件；发现越界立即结束整个 DSH（子代理和主代理在同一进程里）
						poll = setInterval(() => {
							if (watcher.scan()) stop('killed');
						}, 1000);
					},
				});
			} finally {
				if (poll) clearInterval(poll);
				if (mcpPatchFile) fs.rmSync(mcpPatchFile, { force: true });
				for (const f of gateFiles) fs.rmSync(f, { force: true });
			}
			const result = parser.finish(out);
			if (watcher) {
				// 进程结束后再扫一遍，补上最后一秒的记录，并把子代理的 token 并进本轮用量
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
