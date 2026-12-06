// 第 5d 步（12-06 实测后补）：本机工具的“白名单门”。
// DSH 的 MCP 插件没有工具白名单，白名单外的工具 AI 看得到、调得动；审计看到 tool_call 再停下时，MCP 调用往往已经做完了
// （12-06 实测：list_cutter_sessions 在停下前就返回了结果）。付费的 runpod、装插件、往手机装包这类做一次就有后果，
// 所以给 DSH 挂的不是真正的服务，而是这个门：
//   - 门启动真正的服务（stdio），中间逐行转发 JSON-RPC；
//   - 服务回的 tools/list 只留白名单里的工具名（AI 根本看不到别的）；
//   - AI 发的 tools/call 先过和调度器一样的审计（auditMcpTool：白名单 + action、付费生图、敏感路径、受保护位置），
//     判成停下的直接回一个错误结果，不交给真正的服务。读工作区外这类只提醒的照常放过（调度器那边照样记录）。
// 用法（调度器自己生成、AI 看不到）：node mcp-gate.ts <配置文件>；配置文件放 secrets\mcp，跑完删
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import type { AuditContext, LocalToolGrant } from './audit.ts';
import { auditMcpTool, grantToolNames } from './audit.ts';
import { stopsRound, tagVerdict } from './adapters/verdict.ts';

export type GateConfig = { grant: LocalToolGrant; audit: AuditContext };

export const GATE_SCRIPT = fileURLToPath(import.meta.url);

// 一次 tools/call 能不能交给真正的服务：和调度器同一套判法（auditMcpTool + tagVerdict）——会让这一轮停下的就不交。
// 这一轮有效的放行（audit.approved）照样算：用户放行过的那条调用（例如碰敏感路径）这次交给服务，用掉一次就没了
export function gateCall(c: GateConfig, tool: unknown, args: unknown): { ok: true } | { ok: false; reason: string } {
	const name = typeof tool === 'string' ? tool : '';
	if (!name) return { ok: false, reason: '调度器：没写工具名，不转发' };
	const full = `mcp__${c.grant.name}__${name}`;
	const input = args && typeof args === 'object' ? args : {};
	const ctx: AuditContext = { ...c.audit, localTools: [c.grant] };
	const v = tagVerdict(auditMcpTool(full, input, ctx), full, input, ctx);
	if (v.level === 'ok' || !stopsRound(v)) return { ok: true };
	return { ok: false, reason: `调度器拦下了这次调用，没有交给 ${c.grant.label || c.grant.name}：${v.reason}` };
}

// 服务回的工具清单只留白名单里的名字
export function filterTools(c: GateConfig, result: unknown): unknown {
	if (!result || typeof result !== 'object' || !Array.isArray((result as { tools?: unknown }).tools)) return result;
	const ok = new Set(grantToolNames(c.grant));
	const r = result as { tools: { name?: unknown }[] };
	return { ...r, tools: r.tools.filter((t) => t && typeof t.name === 'string' && ok.has(t.name)) };
}

type Msg = { jsonrpc?: string; id?: string | number | null; method?: string; params?: { name?: unknown; arguments?: unknown }; result?: unknown };
const idKey = (id: unknown) => JSON.stringify(id);

// 处理 AI → 服务的一条消息（或一批）：返回要转给服务的部分、和要直接回给 AI 的错误
export function fromClient(c: GateConfig, msg: unknown, listIds: Set<string>): { forward: unknown | null; replies: unknown[] } {
	const one = (m: Msg): { fwd: Msg | null; reply: unknown | null } => {
		if (!m || typeof m !== 'object') return { fwd: m, reply: null };
		if (m.method === 'tools/list' && m.id !== undefined) listIds.add(idKey(m.id));
		if (m.method === 'tools/call') {
			const g = gateCall(c, m.params?.name, m.params?.arguments);
			if (!g.ok) return { fwd: null, reply: m.id === undefined ? null : { jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: g.reason }], isError: true } } };
		}
		return { fwd: m, reply: null };
	};
	if (Array.isArray(msg)) {
		const done = msg.map((m) => one(m as Msg));
		const fwd = done.map((d) => d.fwd).filter((x) => x !== null);
		return { forward: fwd.length ? fwd : null, replies: done.map((d) => d.reply).filter((x) => x !== null) };
	}
	const d = one(msg as Msg);
	return { forward: d.fwd, replies: d.reply === null ? [] : [d.reply] };
}

// 处理服务 → AI 的一条消息：是 tools/list 的回复就过滤
export function fromServer(c: GateConfig, msg: unknown, listIds: Set<string>): unknown {
	const one = (m: Msg): Msg => {
		if (!m || typeof m !== 'object' || m.method !== undefined || m.id === undefined || !listIds.has(idKey(m.id))) return m;
		listIds.delete(idKey(m.id));
		return m.result === undefined ? m : { ...m, result: filterTools(c, m.result) };
	};
	return Array.isArray(msg) ? msg.map((m) => one(m as Msg)) : one(msg as Msg);
}

export function runGate(cfgFile: string): void {
	const c = JSON.parse(fs.readFileSync(cfgFile, 'utf8')) as GateConfig;
	const child = spawn(c.grant.command, c.grant.args ?? [], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, ...(c.grant.env ?? {}) }, windowsHide: true });
	const listIds = new Set<string>();
	const out = (x: unknown) => process.stdout.write(`${JSON.stringify(x)}\n`);
	readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', (line) => {
		let msg: unknown;
		try {
			msg = JSON.parse(line);
		} catch {
			// 不是 JSON（空行之类）：原样转，服务自己处理
			child.stdin.write(`${line}\n`);
			return;
		}
		const r = fromClient(c, msg, listIds);
		for (const x of r.replies) out(x);
		if (r.forward !== null) child.stdin.write(`${JSON.stringify(r.forward)}\n`);
	});
	process.stdin.on('end', () => child.stdin.end());
	readline.createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => {
		let msg: unknown;
		try {
			msg = JSON.parse(line);
		} catch {
			process.stdout.write(`${line}\n`);
			return;
		}
		out(fromServer(c, msg, listIds));
	});
	child.on('error', (e) => {
		process.stderr.write(`调度器的本机工具门：启动 ${c.grant.name} 失败：${String(e)}\n`);
		process.exit(1);
	});
	// 服务退出：等已经写出去的回复送完再退
	child.on('exit', (code) => process.stdout.write('', () => process.exit(code ?? 1)));
	// 门自己被结束时（DSH 退出）把服务也结束
	for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => child.kill());
}

const same = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
if (process.argv[1] && process.argv[2] && same(GATE_SCRIPT, process.argv[1])) runGate(process.argv[2]);
