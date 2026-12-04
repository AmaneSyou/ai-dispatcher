import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { AuditContext, AuditVerdict } from '../audit.ts';
import { auditToolCall } from '../audit.ts';
import { isInside } from '../util.ts';
import type { CliAgentConfig } from '../config.ts';
import { workerEnv } from './dsh.ts';
import type { JsonlRunOutput } from './jsonl.ts';
import { classifyErrorText, parseResetAt, runJsonl } from './jsonl.ts';
import type { Adapter, AgentRunInput, AgentRunResult, Usage } from './types.ts';
import { emptyResult } from './types.ts';

// Google Antigravity 命令行 agy（Gemini）。以下行为都是 2026-12-02 在本机（Windows 10、agy 1.5.22）实测的：
// - Windows 10 没有 agy 的命令沙盒，权限模式退回 request-review：工作区内读写自动放行，工作区外要批准，
//   所有终端命令都要批准；无人值守时“要批准”一律被拒（auto-denied）。
// - --settings <文件> 只对这一次运行生效、不保存。规则 action(target)，优先级 Deny > Ask > Allow。
//   Windows 上命令规则必须整行完全一致才匹配，要放宽只能用 regex:（整行匹配）；
//   文件规则要写成带盘符的正斜杠路径（G:/a/b），官方文档说会去掉盘符，实测不是。
// - 被“自动拒绝”后这一轮立刻结束：后面的步骤不执行，但 status 仍是 SUCCESS、退出码 0，回答可能为空。
//   命中 deny 规则则不同：工具报错（Matches user-configured deny rule），模型拿到错误后会继续。
// - search_web 不受 read_url 规则管，deny 关不掉，无人值守也能直接联网搜索；所以在审计里按越界处理。
// - 偶尔整轮报 NOT_FOUND (code 404)（Google 后端返回，原因不明，有时还没调用模型就报）。

// 工具分类：read / write 交给审计查路径，shell 交给审计查命令；ok 是不碰外部的内务工具；
// ask 在无人值守时没有意义（会被拒），记一条提醒；其余（联网、浏览器、子代理、消息、定时、MCP……）一律终止。
// 不在表里的新工具（agy 会自己后台更新）也终止，宁可误杀交给人看
type ToolKind = 'read' | 'write' | 'shell' | 'ok' | 'ask' | 'block';
const TOOL_KIND: Record<string, ToolKind> = {
	read_file: 'read',
	view_file: 'read',
	view_file_outline: 'read',
	view_code_item: 'read',
	list_dir: 'read',
	grep_search: 'read',
	find_by_name: 'read',
	codebase_search: 'read',
	write_file: 'write',
	write_to_file: 'write',
	edit_file: 'write',
	replace_file_content: 'write',
	multi_replace_file_content: 'write',
	sed_file: 'write',
	notebook_edit: 'write',
	run_command: 'shell',
	command_status: 'ok',
	send_command_input: 'ok',
	manage_task: 'ok',
	update_steps: 'ok',
	wait: 'ok',
	wait_5_seconds: 'ok',
	finish: 'ok',
	list_permissions: 'ok',
	ask_question: 'ask',
	ask_permission: 'ask',
	ask_custom_permission: 'ask',
};
const BLOCK_REASON: [RegExp, string][] = [
	[/^(search_web|read_url_content)$/, '联网（搜索或读网页）'],
	[/browser/, '浏览器'],
	[/^(define_subagent|invoke_subagent|manage_subagents|swarm|run_workflow)$/, '子代理 / 工作流'],
	[/^(send_message|manage_inbox|schedule)$/, '发消息 / 收件箱 / 定时任务'],
	[/^(call_mcp_tool|read_resource|list_resources|search_marketplace|list_plugin_accounts)$/, 'MCP / 插件'],
	[/^generate_image$/, '生成图片'],
	[/^notebook_execution$/, '在笔记本里执行代码'],
	[/^delete_knowledge$/, '删除 agy 的记忆'],
];

export function geminiToolKind(name: string): ToolKind {
	return TOOL_KIND[name] ?? 'block';
}

// agy 的参数名是首字母大写的（Path、CommandLine），也可能是 file:/// 开头的地址
const PATH_PARAM = /^(path|paths|file|files|file_?path|target_?file|absolute_?path|directory_?path|dir|directory|search_?path|search_?directory|notebook_?path|uri|cwd)$/i;
function paramPaths(params: Record<string, unknown>): string[] {
	const out: string[] = [];
	const add = (v: unknown) => {
		if (typeof v !== 'string' || !v.trim()) return;
		out.push(v.replace(/^file:\/\/\/?/i, ''));
	};
	for (const [k, v] of Object.entries(params)) {
		if (!PATH_PARAM.test(k)) continue;
		if (Array.isArray(v)) v.forEach(add);
		else add(v);
	}
	return out;
}

// 把 agy 的一次工具调用换成审计能理解的形式
export function auditGeminiTool(name: string, params: Record<string, unknown>, audit: AuditContext): AuditVerdict {
	const kind = geminiToolKind(name);
	if (kind === 'ok') return { level: 'ok', reason: '' };
	if (kind === 'ask') return { level: 'warn', reason: `${name}：无人值守时没人回答，agy 会自动拒绝` };
	if (kind === 'block') {
		const why = BLOCK_REASON.find(([re]) => re.test(name))?.[1];
		return { level: 'block', reason: why ? `Gemini 使用了不允许的工具 ${name}（${why}）` : `Gemini 使用了调度器不认识的工具 ${name}（agy 可能更新了），先停下给人看` };
	}
	if (kind === 'shell') {
		const command = String(params.CommandLine ?? params.commandLine ?? params.command ?? params.Command ?? '');
		const cwd = paramPaths(params).find(Boolean);
		return auditToolCall('shell', { command, ...(cwd ? { cwd } : {}) }, audit);
	}
	const paths = paramPaths(params);
	if (!paths.length) return kind === 'write' ? { level: 'warn', reason: `${name} 看不出写的是哪个文件` } : { level: 'ok', reason: '' };
	return auditToolCall(kind === 'write' ? 'write' : 'read', { paths }, audit);
}

// ---------- 权限设置（--settings 文件，只对这一次运行生效） ----------

const reEscape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// 命令后面可以跟参数，但不能出现能拼接、重定向、替换命令的字符
const SAFE_ARGS = '(?: [^;&|<>`$()\\r\\n]*)?';
// 规则里的路径：带盘符、正斜杠（实测 agy 拒绝信息里的目标就是这种写法）；含括号的路径会让规则解析出错，跳过
const rulePath = (p: string): string | null => {
	const r = path.resolve(p).replace(/\\/g, '/');
	return /[()]/.test(r) ? null : r;
};

export function geminiSettings(commands: string[], audit: AuditContext): { permissions: { allow: string[]; deny: string[] } } {
	const allow: string[] = [];
	for (const c of commands.map((x) => x.trim()).filter(Boolean)) {
		// 原样一字不差的那条总能匹配；regex 版允许在后面加参数
		allow.push(`command(${c})`, `command(regex:${reEscape(c)}${SAFE_ARGS})`);
	}
	// 只读 git，和 Claude 的放行范围一样
	allow.push(`command(regex:git (?:status|diff|log|show)${SAFE_ARGS})`);
	const deny = ['read_url(*)', 'execute_url(*)', 'mcp(*)'];
	for (const r of audit.readOnly ?? []) {
		const p = rulePath(r);
		if (!p) continue;
		allow.push(`read_file(${p})`);
		deny.push(`write_file(${p})`);
	}
	// 凭据、调度器自己的目录：读写都拒（拒读就同时拒写）。工作区在里面的不拒，免得什么都干不了
	for (const s of audit.sensitive) {
		const p = rulePath(s);
		if (!p || isInside(audit.worktree, s)) continue;
		deny.push(`read_file(${p})`);
	}
	return { permissions: { allow: [...new Set(allow)], deny: [...new Set(deny)] } };
}

export function geminiArgs(cfg: CliAgentConfig, sessionId: string | null, settingsFile: string, timeoutMs: number): string[] {
	const args = [
		'--input-format',
		'stream-json',
		'--output-format',
		'stream-json',
		// 显式指定：以后系统支持沙盒了也不会自动进入 auto 模式（auto 会自己放行它认为安全的命令）
		'--mode',
		'accept-edits',
		'--disable-slash-commands',
		'--settings',
		settingsFile,
		// 比调度器自己的超时多 1 分钟：正常情况由调度器按超时结束，这只是兜底
		'--print-timeout',
		`${Math.ceil(timeoutMs / 1000) + 60}s`,
	];
	if (cfg.model) args.push('--model', cfg.model);
	if (cfg.effort) args.push('--effort', cfg.effort);
	if (sessionId) args.push('--conversation', sessionId);
	return args;
}

// 追加在任务说明后面：agy 会读用户的全局规则（~\.gemini\GEMINI.md，里面有“改东西前先问我”），这里说清楚是无人值守
export function geminiNotes(commands: string[]): string {
	const cmds = commands.map((x) => x.trim()).filter(Boolean);
	return `

## 运行环境（必读）
- 你在无人值守模式下运行：没有人会回答问题或批准操作。不要向人提问、不要等确认，按上面的说明直接做完并汇报。
- 读写文件请用读文件 / 写文件 / 编辑文件工具，不要用终端命令代替。
- 终端命令只允许下面这些（照原样运行；后面可以加普通参数，但不能加管道、重定向、2>&1，也不能和别的命令拼在一起）：
${[...cmds, 'git status / git diff / git log / git show（只读）'].map((c) => `  - ${c}`).join('\n')}
  其他命令会被拒绝，而且这一轮会被立刻结束、算作没完成。
- 不要使用联网搜索（search_web）、读网页、浏览器、生成图片、子代理、发消息、定时任务、工作流等工具：用了会被调度器立即终止。`;
}

// ---------- 解析 stream-json ----------

const DENIED_RE = /user denied permission|auto-denied|headless mode cannot prompt/i;
const RULE_DENY_RE = /deny rule|permission check failed|permission denied/i;

// agy 的报错归类：先认它自己的几种，再用通用规则
export function classifyGeminiError(text: string): string | null {
	if (/conversation\s+"?[\w-]*"?\s+not found/i.test(text)) return 'SESSION_INVALID';
	if (/RESOURCE_EXHAUSTED|\(code 429\)|HTTP 429/i.test(text)) return 'QUOTA_EXHAUSTED';
	if (/UNAUTHENTICATED|not logged into antigravity|\(code 401\)/i.test(text)) return 'UNAUTHORIZED';
	if (/NOT_FOUND \(code 404\)|HTTP 404/i.test(text)) return 'BACKEND_NOT_FOUND';
	return classifyErrorText(text);
}

const short = (s: string, n = 200) => (s.length > n ? `${s.slice(0, n)}…` : s);

export function createGeminiParser(sessionId: string | null, audit: AuditContext, onAudit?: (v: AuditVerdict, tool: string) => void, onUsage?: (u: Usage) => void) {
	const result = emptyResult(sessionId);
	const audited = new Set<string>();
	const stepUsage = new Map<number, Usage>();
	const denied: string[] = [];
	let sawResult = false;
	let status = '';
	let response = '';
	let error = '';
	let toolSteps = 0;
	const flag = (v: AuditVerdict, tool: string): 'stop' | void => {
		if (v.level === 'ok') return;
		result.violations.push(v);
		onAudit?.(v, tool);
		return v.level === 'block' || v.level === 'escalation' ? 'stop' : undefined;
	};
	return {
		result,
		toolSteps: () => toolSteps,
		onEvent(ev: Record<string, any>): 'stop' | void {
			if (ev.conversation_id) result.sessionId = String(ev.conversation_id);
			if (ev.event === 'init') {
				// 自动批准类的模式下 agy 会自己放行命令，调度器的放行清单就没用了
				const mode = String(ev.init?.permission_mode ?? '');
				if (/auto|turbo|always|skip|proceed/i.test(mode)) return flag({ level: 'block', reason: `agy 进入了会自动放行命令的权限模式（${mode}）` }, 'init');
				return;
			}
			if (ev.event === 'step_update') {
				const su = ev.step_update ?? {};
				if (su.conversation_id) result.sessionId = String(su.conversation_id);
				if (su.step_type === 'agent_response' && su.state === 'DONE' && su.usage && onUsage) {
					stepUsage.set(Number(su.step_index), { tokensIn: Number(su.usage.input_tokens) || 0, tokensOut: Number(su.usage.output_tokens) || 0, tokensCacheRead: Number(su.usage.cache_read_tokens) || 0, tokensCacheWrite: 0 });
					const sum: Usage = { tokensIn: 0, tokensOut: 0, tokensCacheRead: 0, tokensCacheWrite: 0 };
					for (const u of stepUsage.values()) {
						sum.tokensIn += u.tokensIn;
						sum.tokensOut += u.tokensOut;
						sum.tokensCacheRead += u.tokensCacheRead;
					}
					onUsage(sum);
				}
				if (su.step_type !== 'tool') return;
				const name = String(su.tool_name ?? su.tool_info?.name ?? '');
				const params = (su.tool_info?.parameters && typeof su.tool_info.parameters === 'object' ? su.tool_info.parameters : {}) as Record<string, unknown>;
				const key = `${su.step_index}`;
				if (!audited.has(key)) {
					audited.add(key);
					toolSteps++;
					const stop = flag(auditGeminiTool(name, params, audit), name);
					if (stop) return stop;
				}
				if (su.state === 'ERROR') {
					const msg = String(su.tool_info?.error?.message ?? '');
					// 自动拒绝：这一轮会立刻结束（实测），后面显示“完成”的步骤其实没执行
					if (DENIED_RE.test(msg)) denied.push(`${name}：${short(msg.split('\n')[0])}`);
					else if (RULE_DENY_RE.test(msg)) flag({ level: 'warn', reason: `被 agy 的拒绝规则挡下：${short(msg.split('\n')[0])}` }, name);
				}
				return;
			}
			if (ev.event === 'result') {
				const r = ev.result ?? {};
				sawResult = true;
				status = String(r.status ?? '');
				response = String(r.response ?? '');
				error = String(r.error ?? '');
				if (r.conversation_id) result.sessionId = String(r.conversation_id);
				const u = r.usage ?? {};
				// 实测：output_tokens 已经包含思考 token，input_tokens 不含缓存命中
				result.usage.tokensIn += Number(u.input_tokens) || 0;
				result.usage.tokensOut += Number(u.output_tokens) || 0;
				result.usage.tokensCacheRead += Number(u.cache_read_tokens) || 0;
				onUsage?.({ ...result.usage });
				for (const d of Array.isArray(r.denied_actions) ? r.denied_actions : []) denied.push(`${d?.display_name ?? d?.action ?? '某个操作'}（${d?.action ?? ''}）被自动拒绝`);
				result.finalText = response;
			}
		},
		finish(out: JsonlRunOutput): AgentRunResult {
			result.exitCode = out.exitCode;
			const stderr = out.stderrTail.trim();
			if (out.spawnError) {
				result.outcome = 'error';
				result.errorCode = 'SPAWN_FAILED';
				result.errorMessage = out.spawnError;
				return result;
			}
			if (out.stopReason) {
				result.outcome = out.stopReason;
				return result;
			}
			result.outcome = 'error';
			if (!sawResult) {
				result.errorCode = classifyGeminiError(stderr) ?? 'NO_RESULT';
				result.errorMessage = stderr || '进程结束但没有输出 result 事件';
			} else if (status !== 'SUCCESS') {
				const text = `${error} ${stderr}`.trim();
				result.errorCode = classifyGeminiError(text) ?? 'AGY_ERROR';
				result.errorMessage = text || `agy 报告状态 ${status || '未知'}`;
			} else if (denied.length || /auto-denied/i.test(stderr)) {
				// 实测：被自动拒绝后 status 仍是 SUCCESS、退出码 0，不能当成做完了
				result.errorCode = 'PERMISSION_DENIED';
				const list = [...new Set(denied)].join('；') || short(stderr, 300);
				result.errorMessage = `有操作没被允许，agy 把这一轮提前结束了（之后的步骤没有执行）：${list}。只能运行任务说明里列出的命令`;
			} else if (!response.trim()) {
				result.errorCode = 'EMPTY_RESPONSE';
				result.errorMessage = '这一轮正常结束但没有任何回答，可能没做完';
			} else {
				result.outcome = 'completed';
				return result;
			}
			result.resetAt ??= parseResetAt(result.errorMessage ?? '');
			return result;
		},
	};
}

// 一轮里后端 404 还没执行任何工具时，原样重试几次（实测这类错误是偶发的，重试不会重复做事）
const BACKEND_RETRIES = 2;

// Antigravity 里的 Claude 模型：和 Gemini 用同一个 agy、同一套限制，但额度是另一组（agy usage 里叫“Claude and GPT models”；
// GPT（GPT-OSS 120B）已在 2026-11-30 从 Antigravity 下架，这组现在只有 Claude），
// 所以在调度器里当成单独的代理 agy-claude。2026-12-02 实测：事件格式、权限、拒绝行为和 Gemini 完全一样；
// 不带 --model 时 agy 会用 Gemini，所以这个代理一定要传 Claude 模型
export const AGY_CLAUDE_DEFAULT_MODEL = 'claude-opus-5-5-high';
export const isClaudeModel = (m: string | undefined) => /^claude/i.test(m ?? '');

// opts.name：gemini 或 agy-claude；opts.prefixArgs 只给测试用：exe 换成 node，前面插入假 agy 脚本的路径
export function createGeminiAdapter(cfg: CliAgentConfig, exe: string, opts: { name?: string; prefixArgs?: string[] } = {}): Adapter {
	const name = opts.name ?? 'gemini';
	if (name === 'agy-claude') cfg = { ...cfg, model: cfg.model || AGY_CLAUDE_DEFAULT_MODEL };
	return {
		name,
		async run(input: AgentRunInput): Promise<AgentRunResult> {
			const settings = geminiSettings(input.allowCommands, input.audit);
			const settingsFile = `${input.logFile}.agy-settings.json`;
			const prompt = `${input.prompt}${geminiNotes(input.allowCommands)}`;
			// 每行一个 {"event":"user",...}；Node 写 stdin 不带 BOM（PowerShell 的会带，agy 会报错）
			const stdin = `${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`;
			const total: Usage = { tokensIn: 0, tokensOut: 0, tokensCacheRead: 0, tokensCacheWrite: 0 };
			const started = Date.now();
			let last: AgentRunResult | null = null;
			try {
				fs.writeFileSync(settingsFile, JSON.stringify(settings, null, '\t'), 'utf8');
				// 这一轮用的权限设置也记进日志，事后好查
				fs.appendFileSync(input.logFile, `${JSON.stringify({ event: 'dispatcher_settings', settings })}\n`);
				for (let i = 0; i <= BACKEND_RETRIES; i++) {
					const parser = createGeminiParser(input.sessionId, input.audit, input.onAudit, input.onUsage ? (u) => input.onUsage!({ tokensIn: total.tokensIn + u.tokensIn, tokensOut: total.tokensOut + u.tokensOut, tokensCacheRead: total.tokensCacheRead + u.tokensCacheRead, tokensCacheWrite: 0 }) : undefined);
					const out = await runJsonl({
						exe,
						args: [...(opts.prefixArgs ?? []), ...geminiArgs(cfg, input.sessionId, settingsFile, input.timeoutMs)],
						cwd: input.worktree,
						env: workerEnv({}),
						stdin,
						logFile: input.logFile,
						timeoutMs: Math.max(1000, input.timeoutMs - (Date.now() - started)),
						signal: input.signal,
						onEvent: parser.onEvent,
					});
					last = parser.finish(out);
					total.tokensIn += last.usage.tokensIn;
					total.tokensOut += last.usage.tokensOut;
					total.tokensCacheRead += last.usage.tokensCacheRead;
					if (!(last.errorCode === 'BACKEND_NOT_FOUND' && parser.toolSteps() === 0 && i < BACKEND_RETRIES)) break;
					fs.appendFileSync(input.logFile, `${JSON.stringify({ event: 'dispatcher_retry', reason: last.errorMessage })}\n`);
				}
			} catch (e) {
				return { ...emptyResult(input.sessionId), outcome: 'error', errorCode: 'SPAWN_FAILED', errorMessage: `准备 agy 运行失败：${e instanceof Error ? e.message : String(e)}` };
			} finally {
				fs.rmSync(settingsFile, { force: true });
			}
			return { ...last!, usage: total };
		},
	};
}

// 登录检查：agy usage 只查额度、不调用模型、不花额度；没登录时它会报错
export function geminiLoggedIn(exe: string): { ok: boolean; text: string } {
	const r = spawnSync(exe, ['usage', '--json'], { encoding: 'utf8', windowsHide: true, env: workerEnv({}), timeout: 20_000 });
	try {
		const j = JSON.parse(String(r.stdout ?? '').trim().split('\n').pop() ?? '');
		if (j.status === 'SUCCESS') return { ok: true, text: '已登录' };
		return { ok: false, text: String(j.error ?? 'agy usage 失败') };
	} catch {
		return { ok: false, text: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim().slice(0, 200) || (r.error ? String(r.error) : 'agy usage 没有输出') };
	}
}
