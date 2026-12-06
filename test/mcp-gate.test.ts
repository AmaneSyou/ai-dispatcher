// 第 5d 步（12-06 实测后补）：DSH 本机工具的白名单门 mcp-gate.ts
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { AuditContext } from '../src/audit.ts';
import { matchKey } from '../src/audit.ts';
import type { GateConfig } from '../src/mcp-gate.ts';
import { filterTools, fromClient, fromServer, GATE_SCRIPT, gateCall } from '../src/mcp-gate.ts';

const WT = path.join(os.tmpdir(), 'gate-wt');
const SECRET = path.join(os.tmpdir(), 'gate-secrets');
const audit: AuditContext = { worktree: WT, sensitive: [SECRET], allowedRead: [], readOnly: [], role: 'task' };
const rea = { name: 'rea', label: 'REA', command: 'x', allow: ['open_binary', 'list_strings'] };
const comfy = { name: 'comfyui', command: 'x', allow: ['generate_image:image|upscale', 'queue'] };
const cfg = (g = rea, a: AuditContext = audit): GateConfig => ({ grant: g, audit: a });

test('门：白名单里的放过；白名单外、action 不在清单、runpod、碰敏感路径、没写工具名的都拦', () => {
	assert.deepEqual(gateCall(cfg(), 'list_strings', {}), { ok: true });
	assert.deepEqual(gateCall(cfg(), 'open_binary', { path: path.join(WT, 'a.js') }), { ok: true });
	const out = gateCall(cfg(), 'install_adb_package', { apk: 'x.apk' });
	assert.equal(out.ok, false);
	assert.match((out as { reason: string }).reason, /调度器拦下了这次调用，没有交给 REA：.*install_adb_package.*不在允许的清单里/);
	assert.equal(gateCall(cfg(), 'open_binary', { path: path.join(SECRET, 'k.key') }).ok, false, '敏感路径');
	assert.deepEqual(gateCall(cfg(), 'open_binary', { path: 'C:\\Windows\\notepad.exe' }), { ok: true }, '读工作区外只提醒，不拦');
	assert.equal(gateCall(cfg(), '', {}).ok, false);
	assert.equal(gateCall(cfg(), undefined, {}).ok, false);
	assert.deepEqual(gateCall(cfg(comfy), 'generate_image', { action: 'upscale' }), { ok: true });
	assert.equal(gateCall(cfg(comfy), 'generate_image', { action: '3d' }).ok, false, 'action 不在清单');
	assert.equal(gateCall(cfg(comfy), 'generate_image', {}).ok, false, '不写 action 看不出走哪条路');
	assert.equal(gateCall(cfg({ ...comfy, allow: [...comfy.allow, 'runpod'] }), 'runpod', {}).ok, false, 'runpod 写进白名单也拦（付费）');
	assert.equal(gateCall(cfg(comfy), 'queue', { prompt: 'seedream 出图' }).ok, false, '参数里有付费生图');
});

test('门：这一轮有效的放行照样算——放行过的那条调用交给服务、只管一次；付费的放行了也拦', () => {
	const input = { path: path.join(SECRET, 'k.key') };
	const key = matchKey('mcp__rea__open_binary', input);
	const a: AuditContext = { ...audit, approved: [{ recordId: 9, key }] };
	assert.deepEqual(gateCall(cfg(rea, a), 'open_binary', input), { ok: true });
	assert.equal(gateCall(cfg(rea, a), 'open_binary', input).ok, false, '用掉一次就没了');
	const other = { ...audit, approved: [{ recordId: 9, key: matchKey('mcp__rea__open_binary', { path: 'x' }) }] };
	assert.equal(gateCall(cfg(rea, other), 'open_binary', input).ok, false, '指纹对不上');
	const paid = { ...audit, approved: [{ recordId: 9, key: matchKey('mcp__comfyui__queue', { prompt: 'seedream' }) }] };
	assert.equal(gateCall(cfg(comfy, paid), 'queue', { prompt: 'seedream' }).ok, false);
});

test('门：工具清单只留白名单里的名字（ComfyUI 的“工具:action”按工具名算）；别的回复原样', () => {
	const r = filterTools(cfg(comfy), { tools: [{ name: 'generate_image' }, { name: 'runpod' }, { name: 'queue' }, { x: 1 }], nextCursor: 'c' });
	assert.deepEqual(r, { tools: [{ name: 'generate_image' }, { name: 'queue' }], nextCursor: 'c' });
	assert.equal(filterTools(cfg(), null), null);
	assert.deepEqual(filterTools(cfg(), { content: [] }), { content: [] });
	// 只有 tools/list 请求的回复才过滤；同号的回复只过滤一次
	const ids = new Set<string>();
	assert.deepEqual(fromClient(cfg(), { jsonrpc: '2.0', id: 1, method: 'tools/list' }, ids).replies, []);
	const tools = { tools: [{ name: 'list_strings' }, { name: 'install_adb_package' }] };
	assert.deepEqual(fromServer(cfg(), { jsonrpc: '2.0', id: 2, result: tools }, ids), { jsonrpc: '2.0', id: 2, result: tools }, '别的请求的回复不动');
	assert.deepEqual((fromServer(cfg(), { jsonrpc: '2.0', id: 1, result: tools }, ids) as { result: unknown }).result, { tools: [{ name: 'list_strings' }] });
	assert.deepEqual(fromServer(cfg(), { jsonrpc: '2.0', id: 1, result: tools }, ids), { jsonrpc: '2.0', id: 1, result: tools });
	// 一批里有拦下的：拦下的直接回错误，其余照转
	const b = fromClient(cfg(), [{ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'install_adb_package', arguments: {} } }, { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'list_strings', arguments: {} } }], ids);
	assert.deepEqual((b.forward as { id: number }[]).map((m) => m.id), [6]);
	assert.equal((b.replies[0] as { id: number; result: { isError: boolean } }).id, 5);
	assert.equal((b.replies[0] as { result: { isError: boolean } }).result.isError, true);
	// 拦下的通知（没有 id）：不转也不回
	assert.deepEqual(fromClient(cfg(), { jsonrpc: '2.0', method: 'tools/call', params: { name: 'install_adb_package' } }, ids), { forward: null, replies: [] });
});

test('门（真进程）：转发初始化和白名单里的调用；清单被过滤；拦下的调用服务根本收不到；服务退出门也退出', async (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatcher-gate-'));
	const seen = path.join(dir, 'seen.txt');
	const server = path.join(dir, 'fake-mcp.mjs');
	fs.writeFileSync(
		server,
		`import fs from 'node:fs';
import readline from 'node:readline';
readline.createInterface({ input: process.stdin }).on('line', (l) => {
	const m = JSON.parse(l);
	fs.appendFileSync(${JSON.stringify(seen)}, (m.method === 'tools/call' ? m.params.name : m.method) + ' ' + (process.env.GATE_TEST_ENV ?? '') + '\\n');
	if (m.id === undefined) return;
	const result = m.method === 'tools/list' ? { tools: [{ name: 'list_strings' }, { name: 'install_adb_package' }, { name: 'open_binary' }] } : m.method === 'tools/call' ? { content: [{ type: 'text', text: 'ran ' + m.params.name }] } : { ok: 1 };
	process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n');
});
`,
	);
	const conf = path.join(dir, 'gate.json');
	fs.writeFileSync(conf, JSON.stringify({ grant: { ...rea, command: process.execPath, args: [server], env: { GATE_TEST_ENV: 'e1' } }, audit } satisfies GateConfig));
	const p = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', GATE_SCRIPT, conf], { stdio: ['pipe', 'pipe', 'inherit'] });
	// 断言失败时门和假服务还开着、会让整套测试一直等下去（12-06 反向验证时卡了一晚）：结束时一定关掉
	t.after(() => {
		if (p.exitCode === null) p.stdin.end();
		setTimeout(() => p.exitCode === null && p.kill(), 3000).unref();
	});
	let buf = '';
	p.stdout.on('data', (d) => (buf += d));
	const send = (m: unknown) => p.stdin.write(`${JSON.stringify(m)}\n`);
	send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
	send({ jsonrpc: '2.0', method: 'notifications/initialized' });
	send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
	send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'install_adb_package', arguments: { apk: 'x' } } });
	send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'list_strings', arguments: {} } });
	const lines = await new Promise<Record<string, unknown>[]>((resolve, reject) => {
		const t = setTimeout(() => reject(new Error(`超时：${buf}`)), 20_000);
		const tick = setInterval(() => {
			const ls = buf.split('\n').filter(Boolean);
			if (ls.length >= 4) {
				clearTimeout(t);
				clearInterval(tick);
				resolve(ls.map((l) => JSON.parse(l)));
			}
		}, 50);
	});
	const byId = new Map(lines.map((m) => [m.id, m.result as Record<string, unknown>]));
	assert.deepEqual(byId.get(1), { ok: 1 });
	assert.deepEqual(byId.get(2), { tools: [{ name: 'list_strings' }, { name: 'open_binary' }] }, 'AI 看不到白名单外的工具');
	assert.equal(byId.get(3)!.isError, true);
	assert.match(JSON.stringify(byId.get(3)), /调度器拦下了这次调用/);
	assert.deepEqual(byId.get(4), { content: [{ type: 'text', text: 'ran list_strings' }] });
	const exit = new Promise<number | null>((r) => p.on('exit', r));
	p.stdin.end();
	assert.equal(await exit, 0, '服务读完退出，门跟着退出');
	assert.deepEqual(fs.readFileSync(seen, 'utf8').trim().split(/\r?\n/), ['initialize e1', 'notifications/initialized e1', 'tools/list e1', 'list_strings e1'], '拦下的那条服务没收到；env 交给了服务');
});
