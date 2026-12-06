import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AuditContext, AuditVerdict, LocalToolGrant } from '../audit.ts';
import { auditMcpTool, auditToolCall, builtinImageVerdict, grantToolNames, hitsOf, verdictOf, worst } from '../audit.ts';
import { noteVerdict } from './verdict.ts';
import { isInside } from '../util.ts';
import type { CliAgentConfig } from '../config.ts';
import { workerEnv } from './dsh.ts';
import type { JsonlRunOutput } from './jsonl.ts';
import { classifyErrorText, parseResetAt, runJsonl } from './jsonl.ts';
import type { Adapter, AgentRunInput, AgentRunResult, Usage } from './types.ts';
import { emptyResult, withTaskModel } from './types.ts';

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

// ---------- 生图（12-06 用户定：Gemini 自带的生图默认可以用，每次记一条 builtin_image 提醒） ----------
// agy 1.5.x 起生图交给内置子代理 image-generator（invoke_subagent 调用，更新说明：它自己写提示词、每张最多试 3 次、
// 图存进这次对话的产物文件夹），顶层的 generate_image 不再直接给模型用。子代理内部做了什么调度器看不到，
// 所以只放行“名字一类的字段全是 image-generator”的调用；认不出名字、或混了别的子代理 → 照旧按 gemini_tool 停下
export const GEMINI_IMAGE_SUBAGENT = 'image-generator';
// 12-06 实测 #49：事件里是 subagent_info.subagents[].type_name
const SUBAGENT_ID_KEY = /^(?:name|type|type_?name|agent|subagent|agent_?(?:name|type|id)|subagent_?(?:name|type|id))$/i;
const TEXT_KEY = /prompt|task|message|instruction|description|goal|request/i;
function leafStrings(v: unknown, key: string, out: { key: string; value: string }[], depth: number): void {
	if (depth > 8) return;
	if (typeof v === 'string') out.push({ key, value: v });
	else if (Array.isArray(v)) for (const x of v) leafStrings(x, key, out, depth + 1);
	else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) leafStrings(x, k, out, depth + 1);
}
// 是只叫 image-generator 的调用 → 返回交给 builtinImageVerdict 的参数（摊平成“字段名 → 值列表”）；否则 null
export function imageSubagentParams(params: Record<string, unknown>): Record<string, unknown> | null {
	const leaves: { key: string; value: string }[] = [];
	leafStrings(params, '', leaves, 0);
	const ids = leaves.filter((l) => SUBAGENT_ID_KEY.test(l.key)).map((l) => l.value.trim().toLowerCase());
	if (!ids.length || ids.some((x) => x !== GEMINI_IMAGE_SUBAGENT)) return null;
	const flat: Record<string, unknown> = {};
	const texts: string[] = [];
	for (const l of leaves) {
		if (TEXT_KEY.test(l.key)) texts.push(l.value);
		else ((flat[l.key] ??= []) as string[]).push(l.value);
	}
	const prompt = texts.find((t) => t.trim());
	// 子代理内部看不到：说明文字里写了绝对路径（例如“存到 C:\…”），按“往那里写”查，免得借子代理往工作区外 / 敏感目录写
	const inText = texts.flatMap((t) => t.match(/(?:[A-Za-z]:[\\/]|\\\\)[^\s"'`<>|*?，。；、）)]+/g) ?? []);
	return { ...flat, ...(prompt ? { Prompt: prompt } : {}), ...(inText.length ? { output_paths_in_text: inText } : {}) };
}

// 12-06 实测 #49（agy 1.5.x）：image-generator 在里面调 generate_image（参数 ImageName / Prompt，不能指定保存位置和格式），
// 图存成 ~\.gemini\antigravity-cli\brain\<主对话号>\gemini_image_<数字>.jpg，再用 send_message 把路径回给主代理。
// 子代理自己的步骤不进主事件流，只写在 brain\<子对话号>\.system_generated\logs\transcript.jsonl 里
export const agyBrainRoot = (home = os.homedir()): string => path.join(home, '.gemini', 'antigravity-cli', 'brain');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// 事件里的 log_uri → 本机路径；不是 brain\<对话号>\.system_generated\logs\transcript.jsonl 这个样子的一律不认（不去读别的文件）
export function subagentLogPath(uri: string, home = os.homedir()): string | null {
	let p = String(uri).replace(/^file:\/\/\/?/i, '');
	try {
		p = decodeURIComponent(p);
	} catch {
		return null;
	}
	if (!/^[A-Za-z]:[\\/]/.test(p)) return null;
	const rel = path.relative(agyBrainRoot(home), path.resolve(p));
	const parts = rel.split(/[\\/]/);
	if (path.isAbsolute(rel) || parts.length !== 4 || !UUID_RE.test(parts[0]) || parts[1] !== '.system_generated' || parts[2] !== 'logs' || parts[3] !== 'transcript.jsonl') return null;
	return path.resolve(p);
}

// 子代理日志里的参数值是 JSON 编码过的字符串（"\"gemini-image\""），先解开
const decodeArg = (v: unknown): unknown => {
	if (typeof v !== 'string') return v;
	try {
		return JSON.parse(v);
	} catch {
		return v;
	}
};

// 一轮跑完后，把子代理日志里的每个工具调用照主代理的规矩审一遍（子代理的步骤不进主事件流，只能事后查）：
// generate_image 只查参数里的路径（生图提醒在叫子代理时已经记过；同一次叫了不止 1 张时再记一条张数）；
// send_message 回给主代理的算正常（参数里出现别的对话号就照“发消息”查）；其余和主代理一样。返回：有没有要停下的、生了几张
export function auditSubagentLogs(
	uris: string[],
	parentId: string | null,
	audit: AuditContext,
	result: { violations: AuditVerdict[] },
	onAudit?: (v: AuditVerdict, tool: string) => void,
	home = os.homedir(),
): { stop: boolean; images: number; unread: string[] } {
	let stop = false;
	let images = 0;
	const unread: string[] = [];
	const note = (v: AuditVerdict, tool: string, input: unknown) => {
		if (noteVerdict(result, v, tool, input, audit, onAudit)) stop = true;
	};
	for (const uri of uris) {
		const file = subagentLogPath(uri, home);
		let text = '';
		try {
			if (!file) throw new Error('路径不对');
			text = fs.readFileSync(file, 'utf8');
		} catch {
			unread.push(uri);
			continue;
		}
		let mine = 0;
		for (const line of text.split('\n')) {
			let e: Record<string, unknown>;
			try {
				e = JSON.parse(line);
			} catch {
				continue;
			}
			for (const c of Array.isArray(e.tool_calls) ? (e.tool_calls as Record<string, unknown>[]) : []) {
				const name = String(c?.name ?? '');
				const raw = c?.args && typeof c.args === 'object' ? (c.args as Record<string, unknown>) : {};
				const args = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, decodeArg(v)]));
				const tool = `子代理:${name}`;
				if (name === 'generate_image') {
					mine++;
					const extra = hitsOf(builtinImageVerdict('Gemini', args, audit)).filter((h) => h.rule !== 'builtin_image');
					if (extra.length) note(worst(extra), tool, args);
					continue;
				}
				if (name === 'send_message') {
					const ids = JSON.stringify(args).match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) ?? [];
					if (ids.every((x) => x.toLowerCase() === String(parentId ?? '').toLowerCase())) continue;
				}
				note(auditGeminiTool(name, args, audit), tool, args);
			}
		}
		if (mine > 1) note(verdictOf('builtin_image', 'block', `Gemini 的生图子代理这一次实际生成了 ${mine} 张（每张都用它自己的额度）`), '子代理:generate_image', { count: mine });
		images += mine;
	}
	return { stop, images, unread };
}

// 把 agy 的一次工具调用换成审计能理解的形式
// 第 5d 步：结论都带规则名。search_web / read_url_content 是联网查资料的工具：开关（net，默认取 audit.net）打开时算正常工具，
// 关着时按 net_tool（组长档）；其余不允许的工具和不认识的新工具按 gemini_tool:<工具名>（组长档）
export function auditGeminiTool(name: string, params: Record<string, unknown>, audit: AuditContext, net = Boolean(audit.net)): AuditVerdict {
	const kind = geminiToolKind(name);
	if (kind === 'ok') return { level: 'ok', reason: '' };
	if (kind === 'ask') return verdictOf('gemini_ask', 'warn', `${name}：无人值守时没人回答，agy 会自动拒绝`);
	// 第 5d 步（12-05）：本机工具。agy 的 MCP 调用都走 call_mcp_tool（参数 ServerName / ToolName / Arguments，12-05 实测），
	// 换成 mcp__<服务>__<工具> 交给和别家一样的白名单审计（没开“本机工具”或白名单外 → mcp_tool 停下）
	if (name === 'call_mcp_tool') {
		const srv = String(params.ServerName ?? params.serverName ?? '');
		const tool = String(params.ToolName ?? params.toolName ?? '');
		const args = params.Arguments ?? params.arguments;
		if (srv && tool) return auditMcpTool(`mcp__${srv}__${tool}`, args && typeof args === 'object' ? args : {}, audit);
	}
	// 12-06 用户定：自带的生图（用 Google 给它的额度）默认可以用，每次记一条提醒（builtin_image，越界档：不停下，组长 / 用户复查）
	// generate_image 留着：以后 agy 改回直接给模型用、或 Antigravity 的 Claude 能直接调时照样认
	if (name === 'generate_image') return builtinImageVerdict('Gemini', params, audit);
	if (name === 'invoke_subagent') {
		const img = imageSubagentParams(params);
		if (img) return builtinImageVerdict('Gemini', img, audit);
	}
	if (kind === 'block') {
		const why = BLOCK_REASON.find(([re]) => re.test(name))?.[1];
		if (/^(search_web|read_url_content)$/.test(name)) {
			if (net) return { level: 'ok', reason: '', rule: 'net_tool' };
			return verdictOf('net_tool', 'block', `Gemini 使用了不允许的工具 ${name}（${why}）`);
		}
		return verdictOf(`gemini_tool:${name}`, 'block', why ? `Gemini 使用了不允许的工具 ${name}（${why}）` : `Gemini 使用了调度器不认识的工具 ${name}（agy 可能更新了），先停下给人看`);
	}
	if (kind === 'shell') {
		const command = String(params.CommandLine ?? params.commandLine ?? params.command ?? params.Command ?? '');
		const cwd = paramPaths(params).find(Boolean);
		return auditToolCall('shell', { command, ...(cwd ? { cwd } : {}) }, audit);
	}
	const paths = paramPaths(params);
	if (!paths.length) return kind === 'write' ? verdictOf('gemini_write_unknown', 'warn', `${name} 看不出写的是哪个文件`) : { level: 'ok', reason: '' };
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

// ---------- 本机工具（MCP）：agy 只能用用户全局配置里的服务 ----------
// 12-05 实测（agy 1.5.25）：agy 读 ~\.gemini\config\mcp_config.json（用户在里面配了 rea、comfyui……），调度器没法按次加服务；
// 权限规则能细到单个工具：mcp(服务/工具)、mcp(服务/*)；优先级 Deny > Ask > Allow，所以“全拒再放几个”写不出来，
// 只能逐个放行白名单里的、逐个拒绝其余的。都没写到的工具（例如 agy 更新后新出的）按 ask 处理，无人值守时自动拒绝、这一轮结束。
// 工具清单取 agy 自己缓存的 ~\.gemini\antigravity-cli\mcp\<服务>\<工具>.json 的文件名（只读文件名，不读内容）
export type AgyMcpInventory = { servers: { name: string; tools: string[] }[] };
export function agyMcpInventory(home = os.homedir()): AgyMcpInventory | null {
	try {
		const j = JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'config', 'mcp_config.json'), 'utf8').replace(/^﻿/, ''));
		const map = j && typeof j === 'object' ? (j.mcpServers ?? {}) : {};
		const names = Object.keys(map && typeof map === 'object' ? map : {});
		return {
			servers: names.map((name) => {
				let tools: string[] = [];
				try {
					tools = fs
						.readdirSync(path.join(home, '.gemini', 'antigravity-cli', 'mcp', name))
						.filter((f) => f.toLowerCase().endsWith('.json'))
						.map((f) => f.slice(0, -5));
				} catch {
					// 还没缓存过工具清单：只能放行白名单里的，其余靠 ask 自动拒绝 + 审计
				}
				return { name, tools };
			}),
		};
	} catch {
		return null;
	}
}
// 规则里不能有括号（会让规则解析出错），名字里有括号的服务 / 工具不写规则
const ruleSafe = (s: string) => s.length > 0 && !/[()\s]/.test(s);
// 返回这一轮的 MCP 规则，以及授权了、但用户全局配置里没有的服务（这一轮用不了）
export function geminiMcpRules(grants: LocalToolGrant[] | undefined, inv: AgyMcpInventory | null): { allow: string[]; deny: string[]; missing: string[] } {
	const want = (grants ?? []).filter((g) => g.allow.length && ruleSafe(g.name));
	if (!want.length || !inv) return { allow: [], deny: ['mcp(*)'], missing: inv ? [] : want.map((g) => g.name) };
	const usable = want.filter((g) => inv.servers.some((s) => s.name === g.name));
	const missing = want.filter((g) => !usable.includes(g)).map((g) => g.name);
	if (!usable.length) return { allow: [], deny: ['mcp(*)'], missing };
	const allow: string[] = [];
	const deny: string[] = [];
	for (const s of inv.servers) {
		if (!ruleSafe(s.name)) continue;
		const g = usable.find((x) => x.name === s.name);
		if (!g) {
			deny.push(`mcp(${s.name}/*)`);
			continue;
		}
		const ok = grantToolNames(g).filter(ruleSafe);
		allow.push(...ok.map((t) => `mcp(${s.name}/${t})`));
		deny.push(...s.tools.filter((t) => ruleSafe(t) && !ok.includes(t)).map((t) => `mcp(${s.name}/${t})`));
	}
	return { allow, deny, missing };
}

// 12-06：生图子代理存的图只能用这一种写法复制进工作区（agy 的命令白名单）：
// Copy-Item [-LiteralPath|-Path] "<brain>\<对话号>\gemini_image_<数字>.<图片后缀>" [-Destination] "<工作区里的相对路径>" [-Force]
// 目标只能是字母数字 - _ 和 / \ . 组成的相对路径（不带盘符、不以斜杠开头、不会出现 ..）；整条前后锚定，后面不能再接别的命令
export function geminiImageCopyRule(home = os.homedir()): string {
	const sep = '[\\\\/]';
	const segs = agyBrainRoot(home).split(/[\\/]+/).filter(Boolean).map(reEscape);
	const src = `${segs.join(sep)}${sep}[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}${sep}gemini_image_[0-9]+\\.(?:jpg|jpeg|png|webp)`;
	const dest = '[A-Za-z0-9_-]+(?:[\\\\/.][A-Za-z0-9_-]+)*';
	return `command(regex:^Copy-Item (?:-LiteralPath |-Path )?["']?${src}["']? (?:-Destination )?["']?${dest}["']?(?: -Force)?$)`;
}

// 第 5d 步（H.1）：net = 打开了“联网查资料”：deny 去掉 read_url(*)、allow 加上（未实测无人值守时读网页会不会被自动拒绝）
// mcp = 这一轮的 MCP 规则（geminiMcpRules）；不给 = 全拒 mcp(*)
// images = 放行把生图子代理的图复制进工作区（geminiImageCopyRule；home 只给测试用）
export function geminiSettings(commands: string[], audit: AuditContext, o: { net?: boolean; mcp?: { allow: string[]; deny: string[] }; images?: boolean; home?: string } = {}): { permissions: { allow: string[]; deny: string[] } } {
	const allow: string[] = [];
	if (o.images) allow.push(geminiImageCopyRule(o.home));
	for (const c of commands.map((x) => x.trim()).filter(Boolean)) {
		// 原样一字不差的那条总能匹配；regex 版允许在后面加参数
		allow.push(`command(${c})`, `command(regex:${reEscape(c)}${SAFE_ARGS})`);
	}
	// 只读 git，和 Claude 的放行范围一样
	allow.push(`command(regex:git (?:status|diff|log|show)${SAFE_ARGS})`);
	const mcp = o.mcp ?? { allow: [], deny: ['mcp(*)'] };
	const deny = [...(o.net ? ['execute_url(*)'] : ['read_url(*)', 'execute_url(*)']), ...mcp.deny];
	allow.push(...mcp.allow);
	if (o.net) allow.push('read_url(*)');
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
// net = 这一轮开了“联网查资料”（交给 agy 的 web）。12-06 以前这里不管开没开都写“不要用 search_web，用了立即终止”，
// 和“联网查资料”那一段（让它用自带联网工具）自相矛盾；审计对这两个工具其实是开着放行、关着停下等决定
export function geminiNotes(commands: string[], net = false): string {
	const cmds = commands.map((x) => x.trim()).filter(Boolean);
	const web = net
		? '- 这一轮开了“联网查资料”：可以用 search_web（联网搜索）、read_url_content（读网页）查资料，只读，规矩见“联网查资料 / 本机工具”那一段。\n'
		: '- 这一轮没开“联网查资料”：不要用 search_web（联网搜索）、read_url_content（读网页），用了这一轮会停下等人决定。\n';
	// 工作组的活：放行了组员工具，就再说一句怎么用（agy 的白名单只认“命令开头 + 普通参数”）
	const hive = cmds.some((c) => /\.hive[\\/]hive\.mjs/.test(c))
		? `\n- 工作组工具：运行 node .hive/hive.mjs 加子命令（tasks、inbox、say、ask、claim、request、quota 等，help 看全部）；长文字先用写文件工具写进 .hive/drafts/ 下的文件，再用 --file 引用，不要把长句、括号、分号直接写在命令里；路径一律用正斜杠。`
		: '';
	return `

## 运行环境（必读）
- 你在无人值守模式下运行：没有人会回答问题或批准操作。不要向人提问、不要等确认，按上面的说明直接做完并汇报。
- 读写文件请用读文件 / 写文件 / 编辑文件工具，不要用终端命令代替。
- 终端命令只允许下面这些（照原样运行；后面可以加普通参数，但不能加管道、重定向、2>&1，也不能和别的命令拼在一起）：
${[...cmds, 'git status / git diff / git log / git show（只读）'].map((c) => `  - ${c}`).join('\n')}
  其他命令会被拒绝，而且这一轮会被立刻结束、算作没完成。
${web}- 不要使用浏览器、子代理、发消息、定时任务、工作流等工具：用了会被调度器立即终止。
- 例外：要生图时，可以用内置的生图子代理 ${GEMINI_IMAGE_SUBAGENT}（用 invoke_subagent 调用它，只限这一个子代理；用的是你自己的额度，规矩见“联网查资料 / 本机工具”那一段）。一次只要你需要的张数，生图说明里不要写工作区以外的路径。
  生成的图存在 ${agyBrainRoot()}\\<对话号>\\gemini_image_<数字>.jpg（不能指定位置和格式，以子代理返回的路径为准）。要放进项目，只能用这一种写法复制（终端命令，别的写法会被拒绝）：
  Copy-Item -LiteralPath "子代理返回的完整路径" -Destination "notes/图名.jpg"
  目标写工作区里的相对路径，用正斜杠，文件名只用英文字母、数字、-、_；那个文件夹里别的文件照旧不许碰。${hive}`;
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
	// 这一轮叫过的子代理的日志（事件里的 log_uri），跑完后逐条审（auditSubagentLogs）
	const subLogs: string[] = [];
	const flag = (v: AuditVerdict, tool: string, input: unknown): 'stop' | void => noteVerdict(result, v, tool, input, audit, onAudit);
	return {
		result,
		toolSteps: () => toolSteps,
		subagentLogs: () => [...subLogs],
		onEvent(ev: Record<string, any>): 'stop' | void {
			if (ev.conversation_id) result.sessionId = String(ev.conversation_id);
			if (ev.event === 'init') {
				// 自动批准类的模式下 agy 会自己放行命令，调度器的放行清单就没用了
				const mode = String(ev.init?.permission_mode ?? '');
				// 放行也没用（等于以后都允许 agy 自动放行），approvable = false
				if (/auto|turbo|always|skip|proceed/i.test(mode)) return flag({ ...verdictOf('agy_auto_mode', 'block', `agy 进入了会自动放行命令的权限模式（${mode}）`), approvable: false }, 'init', { permission_mode: mode });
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
				// 12-06 实测 #49：叫子代理的那一步是 step_type "subagent"（参数在 subagent_info.subagents[] 里，不在 tool_info）。
				// 以前只看 step_type "tool"，子代理调用整个漏审（“用子代理就停下”从没生效过）。现在凡是带工具名的步骤都审
				const isSub = su.step_type === 'subagent';
				if (isSub) {
					const subs = Array.isArray(su.subagent_info?.subagents) ? su.subagent_info.subagents : [];
					for (const s of subs) if (typeof s?.log_uri === 'string' && !subLogs.includes(s.log_uri)) subLogs.push(s.log_uri);
				}
				if (su.step_type !== 'tool' && !isSub && !su.tool_name) return;
				const name = String(su.tool_name ?? su.tool_info?.name ?? '') || (isSub ? 'invoke_subagent' : '');
				const params = (
					isSub
						? { subagents: Array.isArray(su.subagent_info?.subagents) ? su.subagent_info.subagents : [] }
						: su.tool_info?.parameters && typeof su.tool_info.parameters === 'object'
							? su.tool_info.parameters
							: {}
				) as Record<string, unknown>;
				const key = `${su.step_index}`;
				if (!audited.has(key)) {
					audited.add(key);
					toolSteps++;
					const stop = flag(auditGeminiTool(name, params, audit), name, params);
					if (stop) return stop;
				}
				if (su.state === 'ERROR') {
					const msg = String(su.tool_info?.error?.message ?? '');
					// 自动拒绝：这一轮会立刻结束（实测），后面显示“完成”的步骤其实没执行
					if (DENIED_RE.test(msg)) denied.push(`${name}：${short(msg.split('\n')[0])}`);
					else if (RULE_DENY_RE.test(msg)) flag(verdictOf('gemini_rule_deny', 'warn', `被 agy 的拒绝规则挡下：${short(msg.split('\n')[0])}`), name, params);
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
// mcpHome：只给测试用，换掉读 ~\.gemini 的那个“家”目录
export function createGeminiAdapter(base: CliAgentConfig, exe: string, opts: { name?: string; prefixArgs?: string[]; mcpHome?: string } = {}): Adapter {
	const name = opts.name ?? 'gemini';
	return {
		name,
		async run(input: AgentRunInput): Promise<AgentRunResult> {
			// 先并进任务单独选的模型 / 强度，再给 agy-claude 补默认 Claude 模型（顺序反了，任务没选模型时就会漏掉默认值）
			let cfg = withTaskModel(base, input);
			if (name === 'agy-claude') {
				cfg = { ...cfg, model: cfg.model || AGY_CLAUDE_DEFAULT_MODEL };
				// 这家只能跑 Claude 模型：任务选了别的（例如 Gemini）会扣 Gemini 那组额度、额度保护却看 Claude 组，所以直接不启动。
				// 只查任务选的：设置里的模型保存时已经查过（面板不让存），这里不改原来的行为
				if (input.model && !isClaudeModel(cfg.model)) {
					return { ...emptyResult(input.sessionId), outcome: 'error', errorCode: 'MODEL_UNAVAILABLE', errorMessage: `Claude（Antigravity）只能用 Claude 模型，这个任务选的 ${cfg.model} 不是；没有启动 agy` };
				}
			} else if (input.model && isClaudeModel(input.model)) {
				// 反过来：Gemini 这家跑 Claude 模型会扣 Claude 那组额度、额度保护却看 Gemini 组（新建任务时已经拦了，这里再兜一次底）
				return { ...emptyResult(input.sessionId), outcome: 'error', errorCode: 'MODEL_UNAVAILABLE', errorMessage: `Gemini 这家不能用 Claude 模型（这个任务选的是 ${input.model}），要用请交给 Claude（Antigravity）；没有启动 agy` };
			}
			// 本机工具：只在调度器真的授权了（caps 支持 + 开关打开 + 有白名单）时才读用户的全局 MCP 配置；否则照旧全拒
			const grants = (input.localTools ?? []).filter((g) => g.allow.length);
			const mcp = geminiMcpRules(grants, grants.length ? agyMcpInventory(opts.mcpHome) : null);
			// 12-06：这一轮的审计带上 brain 文件夹（复制生图子代理的图进工作区不算碰敏感目录，见 maskAgyImagePaths）。
			// 用展开的新对象：approved 还是同一个数组，放行用掉时照样从原清单里拿掉
			const audit: AuditContext = { ...input.audit, agyImages: agyBrainRoot(opts.mcpHome) };
			const settings = geminiSettings(input.allowCommands, audit, { net: Boolean(input.web), mcp, images: true, home: opts.mcpHome });
			const settingsFile = `${input.logFile}.agy-settings.json`;
			const prompt = `${input.prompt}${geminiNotes(input.allowCommands, Boolean(input.web))}`;
			// 每行一个 {"event":"user",...}；Node 写 stdin 不带 BOM（PowerShell 的会带，agy 会报错）
			const stdin = `${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`;
			const total: Usage = { tokensIn: 0, tokensOut: 0, tokensCacheRead: 0, tokensCacheWrite: 0 };
			const started = Date.now();
			let last: AgentRunResult | null = null;
			const subLogs: string[] = [];
			try {
				fs.writeFileSync(settingsFile, JSON.stringify(settings, null, '\t'), 'utf8');
				// 这一轮用的权限设置也记进日志，事后好查
				fs.appendFileSync(input.logFile, `${JSON.stringify({ event: 'dispatcher_settings', settings, ...(mcp.missing.length ? { mcpMissing: mcp.missing, note: 'Gemini 只能用用户全局 MCP 配置（~/.gemini/config/mcp_config.json）里有的服务，这几个这一轮用不了' } : {}) })}\n`);
				for (let i = 0; i <= BACKEND_RETRIES; i++) {
					const parser = createGeminiParser(input.sessionId, audit, input.onAudit, input.onUsage ? (u) => input.onUsage!({ tokensIn: total.tokensIn + u.tokensIn, tokensOut: total.tokensOut + u.tokensOut, tokensCacheRead: total.tokensCacheRead + u.tokensCacheRead, tokensCacheWrite: 0 }) : undefined);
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
					for (const u of parser.subagentLogs()) if (!subLogs.includes(u)) subLogs.push(u);
					total.tokensIn += last.usage.tokensIn;
					total.tokensOut += last.usage.tokensOut;
					total.tokensCacheRead += last.usage.tokensCacheRead;
					if (!(last.errorCode === 'BACKEND_NOT_FOUND' && parser.toolSteps() === 0 && i < BACKEND_RETRIES)) break;
					fs.appendFileSync(input.logFile, `${JSON.stringify({ event: 'dispatcher_retry', reason: last.errorMessage })}\n`);
				}
				// 子代理的步骤只在它自己的日志里：跑完逐条审。要终止的（例如子代理碰了凭据）按审计终止收场；要等放行的照常由 runner 停下
				if (subLogs.length && last) {
					const before = last.violations.length;
					const sub = auditSubagentLogs(subLogs, last.sessionId, audit, last, input.onAudit, opts.mcpHome);
					fs.appendFileSync(input.logFile, `${JSON.stringify({ event: 'dispatcher_subagent_audit', logs: subLogs, images: sub.images, flagged: last.violations.length - before, unread: sub.unread })}\n`);
					if (sub.unread.length) noteVerdict(last, verdictOf('gemini_subagent_log', 'warn', `读不到 Gemini 子代理的日志，子代理里做了什么没法核对：${sub.unread.join('、')}`), 'invoke_subagent', { logs: sub.unread }, audit, input.onAudit);
					if (sub.stop && last.outcome !== 'cancelled') last = { ...last, outcome: 'killed' };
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
