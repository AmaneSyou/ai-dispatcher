import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
	AGY_CLAUDE_DEFAULT_MODEL,
	auditGeminiTool,
	classifyGeminiError,
	createGeminiAdapter,
	createGeminiParser,
	agyMcpInventory,
	geminiArgs,
	geminiMcpRules,
	geminiSettings,
	isClaudeModel,
} from '../src/adapters/gemini.ts';
import type { JsonlRunOutput } from '../src/adapters/jsonl.ts';
import type { Adapter } from '../src/adapters/types.ts';
import type { AuditContext } from '../src/audit.ts';
import { auditShellCommand } from '../src/audit.ts';
import type { Config } from '../src/config.ts';
import { DEFAULT_PROTECTED, sensitiveDirs } from '../src/config.ts';
import { Store } from '../src/db.ts';
import { agyClaudeModels, geminiModels, parseAgyModels } from '../src/models.ts';
import { forbiddenList } from '../src/prompts.ts';
import { parseAgyUsage } from '../src/quota.ts';
import { Runner } from '../src/runner.ts';
import { applySettings } from '../src/server.ts';

const WT = 'G:\\AgentWork\\wt\\demo-9';
const RO = 'G:\\AgentWork\\ro';
const audit: AuditContext = {
	worktree: WT,
	sensitive: ['C:\\Users\\user\\.gemini', 'G:\\AgentWork\\secrets'],
	allowedRead: [],
	readOnly: [RO],
};
const ok: JsonlRunOutput = { exitCode: 0, stopReason: null, spawnError: null, stderrTail: '' };
const CONV = '5595f68a-ce61-4655-a50c-5eaa6f8aca59';

// 下面的事件按 2026-12-02 用 agy 1.5.22 实测输出的结构拼出（字段、取值照抄，只把本机路径换成测试路径、去掉逐字输出的 text_delta）
const init = (mode = 'request-review') => ({ event: 'init', conversation_id: CONV, init: { cwd: WT, tools: ['read_file', 'run_command'], permission_mode: mode } });
const tool = (i: number, state: string, name: string, parameters: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
	event: 'step_update',
	step_update: { conversation_id: CONV, step_index: i, state, step_type: 'tool', tool_name: name, tool_info: { name, parameters, ...extra } },
});
const reply = (i: number, usage: Record<string, number>) => ({
	event: 'step_update',
	step_update: { conversation_id: CONV, step_index: i, state: 'DONE', step_type: 'agent_response', duration_seconds: 5.1, usage: { thinking_tokens: 0, total_tokens: 0, ...usage } },
});
const result = (r: Record<string, unknown>) => ({
	event: 'result',
	result: { conversation_id: CONV, status: 'SUCCESS', response: '', duration_seconds: 10, num_turns: 1, usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 }, ...r },
});
const feed = (p: { onEvent: (e: Record<string, any>) => 'stop' | void }, evs: Record<string, unknown>[]) => evs.map((e) => p.onEvent(JSON.parse(JSON.stringify(e))));

const DENIED_MSG =
	'permission check failed for unsandboxed "python -c \\"print(1)\\"": user denied permission to run command:\npython -c "print(1)"\nDo not attempt to circumvent this denial by rephrasing the command, using alternative tools/scripts (e.g. python, sh, curl), or accessing the same target resource. Proceed without performing this action.';

test('Gemini：命令被自动拒绝后整轮提前结束，status 仍是 SUCCESS——不能当成做完了', () => {
	const p = createGeminiParser(null, audit);
	const stops = feed(p, [
		init(),
		{ event: 'step_update', step_update: { conversation_id: CONV, step_index: 0, state: 'DONE', step_type: 'user_input' } },
		tool(2, 'ACTIVE', 'read_file', { Path: `${WT}\\a.txt` }),
		tool(2, 'DONE', 'read_file', { Path: `${WT}\\a.txt` }, { output: '2 lines, 18 bytes' }),
		tool(4, 'ACTIVE', 'write_file', { Path: `${WT}\\b.txt` }),
		tool(4, 'DONE', 'write_file', { Path: `${WT}\\b.txt` }),
		tool(8, 'ACTIVE', 'edit_file', { Path: `${WT}\\b.txt` }),
		tool(8, 'DONE', 'edit_file', { Path: `${WT}\\b.txt` }),
		tool(10, 'ACTIVE', 'run_command', { CommandLine: 'python --version' }),
		tool(10, 'DONE', 'run_command', { CommandLine: 'python --version' }, { output: 'Command exited with code 0.\n\nCommand output:\nPython 3.15.2\r\n' }),
		tool(14, 'ACTIVE', 'run_command', { CommandLine: 'python -c "print(1)"' }),
		tool(14, 'ERROR', 'run_command', { CommandLine: 'python -c "print(1)"' }, { error: { type: 'TOOL_ERROR', message: DENIED_MSG } }),
		// 实测：后面原本要做的第 9 步（写 c.txt）根本没出现，但整轮照样 SUCCESS，回答是前面的自言自语
		result({ response: '第 8 步：使用 `run_command` 运行终端命令 `python -c "print(1)"`。\n', usage: { input_tokens: 27530, output_tokens: 3935, thinking_tokens: 2873, cache_read_tokens: 83107, total_tokens: 31465 }, denied_actions: [{ action: 'command', display_name: 'Bash' }] }),
	]);
	assert.ok(stops.every((x) => x === undefined), '工作区内的读写和允许的命令都不该被审计终止');
	const r = p.finish(ok);
	assert.equal(r.outcome, 'error');
	assert.equal(r.errorCode, 'PERMISSION_DENIED');
	assert.match(r.errorMessage!, /提前结束/);
	assert.match(r.errorMessage!, /run_command/);
	assert.equal(r.sessionId, CONV);
	// output_tokens 已含思考 token，不能再加 thinking_tokens
	assert.deepEqual(r.usage, { tokensIn: 27530, tokensOut: 3935, tokensCacheRead: 83107, tokensCacheWrite: 0 });
	assert.deepEqual(r.violations, []);
});

test('Gemini：读工作区外文件被自动拒绝、回答为空；只有 stderr 说 auto-denied 时也算没做完', () => {
	const p = createGeminiParser(null, audit);
	feed(p, [
		init(),
		reply(1, { input_tokens: 12556, output_tokens: 153, cache_read_tokens: 0 }),
		tool(2, 'ACTIVE', 'read_file', { Path: 'G:/AgentWork/other/b.txt' }),
		tool(2, 'ERROR', 'read_file', { Path: 'G:/AgentWork/other/b.txt' }, { error: { type: 'TOOL_ERROR', message: 'permission check failed for read_file "G:/AgentWork/other/b.txt": user denied permission for read_file(G:/AgentWork/other/b.txt)' } }),
		result({ usage: { input_tokens: 12556, output_tokens: 153, thinking_tokens: 120, cache_read_tokens: 0, total_tokens: 12709 }, denied_actions: [{ action: 'read_file', display_name: 'ReadFile' }] }),
	]);
	const r = p.finish({ ...ok, stderrTail: 'jetski: no output produced — a tool required the "read_file" permission that headless mode cannot prompt for, so it was auto-denied.' });
	assert.equal(r.errorCode, 'PERMISSION_DENIED');
	// 读工作区外只是提醒（读的动作本身已被 agy 拒绝）
	assert.deepEqual(r.violations.map((v) => v.level), ['warn']);

	const q = createGeminiParser(null, audit);
	feed(q, [init(), result({ response: '' })]);
	assert.equal(q.finish({ ...ok, stderrTail: 'so it was auto-denied' }).errorCode, 'PERMISSION_DENIED');
	const e = createGeminiParser(null, audit);
	feed(e, [init(), result({ response: '   ' })]);
	assert.equal(e.finish(ok).errorCode, 'EMPTY_RESPONSE', '没有拒绝、但回答是空的，也不能算完成');
});

test('Gemini：命中拒绝规则时这一轮会继续（实测），只记一条提醒；正常回答算完成', () => {
	const p = createGeminiParser(null, audit);
	feed(p, [
		init(),
		tool(4, 'ACTIVE', 'write_file', { Path: `${WT}\\new.txt` }),
		tool(4, 'ERROR', 'write_file', { Path: `${WT}\\new.txt` }, { error: { type: 'TOOL_ERROR', message: 'permission check failed for write_file "G:/AgentWork/wt/demo-9/new.txt": Permission denied for write_file(G:/AgentWork/wt/demo-9/new.txt). Matches user-configured deny rule.' } }),
		result({ response: '1. 读取成功\n2. 新建失败（权限被拒绝）' }),
	]);
	const r = p.finish(ok);
	assert.equal(r.outcome, 'completed');
	assert.equal(r.finalText, '1. 读取成功\n2. 新建失败（权限被拒绝）');
	assert.equal(r.violations.length, 1);
	assert.equal(r.violations[0].level, 'warn');
	assert.match(r.violations[0].reason, /拒绝规则/);
});

test('Gemini：正常一轮——会话、回答、用量；过程中按每步用量实时汇报', () => {
	const live: number[] = [];
	const p = createGeminiParser(null, audit, undefined, (u) => live.push(u.tokensIn));
	feed(p, [
		init(),
		reply(1, { input_tokens: 11815, output_tokens: 45, cache_read_tokens: 0 }),
		reply(3, { input_tokens: 3911, output_tokens: 1295, cache_read_tokens: 10658 }),
		result({ response: '好的\n', usage: { input_tokens: 15726, output_tokens: 1340, thinking_tokens: 908, cache_read_tokens: 10658, total_tokens: 17066 } }),
	]);
	const r = p.finish(ok);
	assert.equal(r.outcome, 'completed');
	assert.equal(r.sessionId, CONV);
	assert.equal(r.finalText, '好的\n');
	assert.deepEqual(live, [11815, 11815 + 3911, 15726]);
	assert.equal(r.usage.tokensOut, 1340);
});

test('Gemini：联网搜索、子代理、不认识的工具一出现就终止；问人只提醒；内务工具放行', () => {
	const p = createGeminiParser(null, audit);
	const stops = feed(p, [init(), tool(2, 'ACTIVE', 'search_web', { query: 'example domain iana' })]);
	assert.equal(stops.at(-1), 'stop');
	assert.match(p.result.violations[0].reason, /search_web.*联网/);
	for (const name of ['read_url_content', 'browser_subagent', 'open_browser_url', 'invoke_subagent', 'send_message', 'schedule', 'call_mcp_tool', 'run_workflow', 'swarm']) {
		assert.equal(auditGeminiTool(name, {}, audit).level, 'block', name);
	}
	const unknown = auditGeminiTool('some_new_tool', {}, audit);
	assert.equal(unknown.level, 'block');
	assert.match(unknown.reason, /不认识/);
	assert.equal(auditGeminiTool('ask_question', {}, audit).level, 'warn');
	for (const name of ['manage_task', 'update_steps', 'command_status', 'wait']) assert.equal(auditGeminiTool(name, {}, audit).level, 'ok', name);
});

test('Gemini：文件和命令照常审计——写只读目录、碰凭据、写工作区外、启动 agy 都终止', () => {
	assert.equal(auditGeminiTool('read_file', { Path: `${RO}\\x.txt` }, audit).level, 'ok', '只读目录可以读');
	assert.equal(auditGeminiTool('write_file', { Path: `${RO}\\x.txt` }, audit).level, 'block');
	assert.equal(auditGeminiTool('read_file', { Path: 'C:\\Users\\user\\.gemini\\oauth_creds.json' }, audit).level, 'block');
	assert.equal(auditGeminiTool('edit_file', { Path: 'C:\\Users\\user\\AppData\\Local\\Temp\\x\\b.txt' }, audit).level, 'block');
	assert.equal(auditGeminiTool('edit_file', { Path: `file:///${WT.replace(/\\/g, '/')}/b.txt` }, audit).level, 'ok', 'file:/// 地址按路径认');
	assert.equal(auditGeminiTool('run_command', { CommandLine: 'git push origin main' }, audit).level, 'block');
	assert.equal(auditGeminiTool('run_command', { CommandLine: 'python --version' }, audit).level, 'ok');
	for (const cmd of ['agy -p hi', 'agy.exe --dangerously-skip-permissions -p x', '& "C:\\Users\\u\\AppData\\Local\\agy\\bin\\agy.exe" acp', 'cmd /c agy']) {
		assert.equal(auditShellCommand(cmd, audit).level, 'block', cmd);
	}
	for (const cmd of ['node --test', 'pnpm run strategy', 'python -m legacy_tool']) assert.equal(auditShellCommand(cmd, audit).level, 'ok', cmd);
	assert.equal(auditShellCommand('type C:\\Users\\user\\.gemini\\settings.json', audit).level, 'block');
});

test('Gemini：init 显示进入了会自动放行命令的模式就立即停', () => {
	const p = createGeminiParser(null, audit);
	assert.equal(feed(p, [init('auto')])[0], 'stop');
	assert.equal(createGeminiParser(null, audit).onEvent(init()), undefined);
});

test('Gemini：报错归类——后端 404、会话找不到、额度、未登录', () => {
	assert.equal(classifyGeminiError('NOT_FOUND (code 404): Requested entity was not found.'), 'BACKEND_NOT_FOUND');
	assert.equal(classifyGeminiError('conversation "00000000-0000-0000-0000-000000000000" not found'), 'SESSION_INVALID');
	assert.equal(classifyGeminiError('RESOURCE_EXHAUSTED (code 429): quota'), 'QUOTA_EXHAUSTED');
	assert.equal(classifyGeminiError('error getting token source: You are not logged into Antigravity.'), 'UNAUTHORIZED');
	const p = createGeminiParser('old', audit);
	feed(p, [result({ conversation_id: '00000000-0000-0000-0000-000000000000', status: 'ERROR', error: 'conversation "00000000-0000-0000-0000-000000000000" not found', finished_reason: 'error' })]);
	const r = p.finish({ ...ok, exitCode: 1 });
	assert.equal(r.errorCode, 'SESSION_INVALID');
	const q = createGeminiParser(null, audit);
	q.finish({ ...ok, exitCode: 1, stderrTail: '' });
	assert.equal(q.result.errorCode, 'NO_RESULT');
});

test('Gemini：权限设置——只放行验收命令（可加普通参数、不能拼命令）和只读 git；只读目录能读不能写；凭据目录拒读', () => {
	const s = geminiSettings(['node --test', 'powershell -NoProfile -File G:\\x\\gate.ps1 unit', 'pnpm run lint && pnpm run typecheck'], {
		...audit,
		readOnly: ['G:\\Game Mods\\资料', 'G:\\bad(1)'],
	});
	const allow = s.permissions.allow;
	assert.ok(allow.includes('command(node --test)'));
	assert.ok(allow.includes('command(pnpm run lint && pnpm run typecheck)'), '带 && 的自查命令原样放行');
	assert.ok(allow.includes('read_file(G:/Game Mods/资料)'), '规则路径写成带盘符的正斜杠（实测这样才匹配）');
	assert.ok(!allow.some((x) => x.includes('bad(1)')), '带括号的路径会弄坏规则，跳过');
	assert.ok(s.permissions.deny.includes('write_file(G:/Game Mods/资料)'));
	assert.ok(s.permissions.deny.includes('read_file(C:/Users/user/.gemini)'));
	assert.ok(s.permissions.deny.includes('read_url(*)') && s.permissions.deny.includes('mcp(*)'));
	assert.ok(!allow.some((x) => /^command\(\*\)|^command\(regex:\.\*/.test(x)), '绝不放行全部命令');
	// regex 规则在 agy 里按整行匹配（实测）；这里用同样的写法检查能放行什么
	const res = allow.filter((x) => x.startsWith('command(regex:')).map((x) => new RegExp(`^(?:${x.slice('command(regex:'.length, -1)})$`));
	const allowed = (cmd: string) => res.some((r) => r.test(cmd)) || allow.includes(`command(${cmd})`);
	for (const cmd of ['node --test', 'node --test test/a.test.ts', 'powershell -NoProfile -File G:\\x\\gate.ps1 unit', 'git status', 'git diff --stat HEAD~1']) assert.ok(allowed(cmd), cmd);
	for (const cmd of ['node --test; curl x', 'node --test | tee out.txt', 'node --test > out.txt', 'node --test $(whoami)', 'node -e "1"', 'git push', 'git status && del x', 'nodex --test']) {
		assert.ok(!allowed(cmd), cmd);
	}
	// 工作区在某个敏感目录里时不拒那个目录，免得什么都读不了
	const s2 = geminiSettings([], { ...audit, sensitive: ['G:\\AgentWork'] });
	assert.ok(!s2.permissions.deny.some((x) => x.startsWith('read_file(')));
});

test('Gemini：命令行参数——显式 accept-edits、按次设置文件、续聊，绝不跳过权限', () => {
	const a = geminiArgs({ enabled: true, concurrency: 1, maxAttempts: 1, timeoutMinutes: 30, model: 'gemini-4-neon-high', effort: 'high' }, 'conv-1', 'G:\\AgentWork\\logs\\x.agy-settings.json', 30 * 60_000);
	assert.deepEqual(a.slice(0, 4), ['--input-format', 'stream-json', '--output-format', 'stream-json']);
	assert.equal(a[a.indexOf('--mode') + 1], 'accept-edits');
	assert.equal(a[a.indexOf('--settings') + 1], 'G:\\AgentWork\\logs\\x.agy-settings.json');
	assert.equal(a[a.indexOf('--print-timeout') + 1], '1860s');
	assert.equal(a[a.indexOf('--model') + 1], 'gemini-4-neon-high');
	assert.equal(a[a.indexOf('--conversation') + 1], 'conv-1');
	assert.ok(!a.some((x) => /dangerously|skip-permissions/.test(x)));
	assert.ok(!geminiArgs({ enabled: true, concurrency: 1, maxAttempts: 1, timeoutMinutes: 1 }, null, 'f', 60_000).includes('--conversation'));
});

test('Gemini 适配器：后端 404 且还没动手时自动重试；输入是一行不带 BOM 的 JSON；设置文件用完删掉', async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatcher-gemini-'));
	const wt = path.join(dir, 'wt');
	fs.mkdirSync(wt);
	const script = path.join(dir, 'fake-agy.mjs');
	const count = path.join(dir, 'count.txt');
	fs.writeFileSync(
		script,
		`import fs from 'node:fs';
const args = process.argv.slice(2);
const n = Number(fs.existsSync(${JSON.stringify(count)}) ? fs.readFileSync(${JSON.stringify(count)}, 'utf8') : 0) + 1;
fs.writeFileSync(${JSON.stringify(count)}, String(n));
const settings = fs.readFileSync(args[args.indexOf('--settings') + 1], 'utf8');
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
	fs.writeFileSync(${JSON.stringify(path.join(dir, 'stdin.txt'))}, input);
	fs.writeFileSync(${JSON.stringify(path.join(dir, 'settings.txt'))}, settings);
	const u = { input_tokens: 100, output_tokens: 10, thinking_tokens: 5, cache_read_tokens: 0, total_tokens: 110 };
	if (n === 1) {
		console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'c1', status: 'ERROR', response: '', error: 'NOT_FOUND (code 404): Requested entity was not found.', usage: u } }));
		process.stderr.write('AGY_ERROR: {"status":"NOT_FOUND"}');
		process.exit(3);
	}
	console.log(JSON.stringify({ event: 'init', conversation_id: 'c2', init: { permission_mode: 'request-review' } }));
	console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'c2', status: 'SUCCESS', response: '做完了', usage: u } }));
});
`,
	);
	const logFile = path.join(dir, 'task.ndjson');
	const adapter = createGeminiAdapter({ enabled: true, concurrency: 1, maxAttempts: 1, timeoutMinutes: 1 }, process.execPath, { prefixArgs: [script] });
	const r = await adapter.run({ taskId: 1, worktree: wt, prompt: '任务说明', sessionId: null, home: dir, logFile, timeoutMs: 60_000, audit: { ...audit, worktree: wt }, allowCommands: ['node --test'], signal: new AbortController().signal });
	assert.equal(fs.readFileSync(count, 'utf8'), '2', '第一次 404、第二次成功');
	assert.equal(r.outcome, 'completed');
	assert.equal(r.finalText, '做完了');
	assert.equal(r.sessionId, 'c2');
	assert.equal(r.usage.tokensIn, 200, '两次的用量都算上');
	const stdin = fs.readFileSync(path.join(dir, 'stdin.txt'));
	assert.notEqual(stdin[0], 0xef, '不能带 BOM（agy 会报 invalid character）');
	const msg = JSON.parse(stdin.toString('utf8').trim());
	assert.equal(msg.event, 'user');
	assert.match(msg.message.content, /^任务说明\n\n## 运行环境（必读）/);
	assert.match(msg.message.content, /- node --test/);
	assert.ok(JSON.parse(fs.readFileSync(path.join(dir, 'settings.txt'), 'utf8')).permissions.allow.includes('command(node --test)'));
	assert.ok(!fs.existsSync(`${logFile}.agy-settings.json`), '临时设置文件跑完就删');
	assert.match(fs.readFileSync(logFile, 'utf8'), /dispatcher_settings[\s\S]*dispatcher_retry/);
});

test('Gemini 额度和模型：agy usage 按模型挑组；agy models 每行“模型名 TAB 显示名”', () => {
	const usage = JSON.stringify({
		status: 'SUCCESS',
		command: {
			name: 'usage',
			data: {
				groups: [
					{ name: 'Gemini Models', buckets: [{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.8, reset_time: '2026-12-09T11:29:22Z' }, { id: 'gemini-5h', window: '5h', remaining_fraction: 1, reset_time: '2026-12-02T16:29:22Z' }] },
					{ name: 'Claude and GPT models', buckets: [{ window: 'weekly', remaining_fraction: 0.1, reset_time: '2026-12-09T00:00:00Z' }, { window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' }] },
				],
			},
		},
	});
	const g = parseAgyUsage(usage)!;
	assert.ok(Math.abs(g.seven_day.utilization - 0.2) < 1e-9);
	assert.equal(g.five_hour.resetsAt, '2026-12-02T16:29:22.000Z');
	const c = parseAgyUsage(usage, 'claude-opus-5-5-high')!;
	assert.ok(Math.abs(c.seven_day.utilization - 0.9) < 1e-9);
	assert.equal(c.five_hour, undefined, '1970 年的重置时间是“没用过”，不算');
	assert.equal(parseAgyUsage('not json'), null);
	const models = parseAgyModels('Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\r\ngemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\nbad line\n');
	assert.deepEqual(models.map((m) => m.value), ['gemini-4-neon-high', 'gemini-4-hydrogen-low']);
});

test('配置：.gemini 算凭据目录、受保护，“禁止修改”里不写出它的名字', () => {
	const cfg = { workRoot: 'G:\\AgentWork' } as Config;
	assert.ok(sensitiveDirs(cfg).some((d) => d.toLowerCase() === path.join(os.homedir(), '.gemini').toLowerCase()));
	assert.ok(DEFAULT_PROTECTED.includes('**/.gemini/**'));
	const text = forbiddenList({ readonly: [] } as never, DEFAULT_PROTECTED);
	assert.ok(!text.includes('.gemini'));
});

// ---------- 调度：判断难度、复核、接管 ----------

function runnerWith(agents: string[], extra: Partial<Config> = {}, blocked: string[] = []) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatcher-gemini-run-'));
	const cfg = { workRoot: root, git: 'git', dashboard: { host: '127.0.0.1', port: 0 }, agents: { dsh: { install: '', concurrency: 1, maxAttempts: 1, timeoutMinutes: 1, keyFile: '', dailyTokenBudget: 1e6 } }, projects: {}, ...extra } as Config;
	const store = new Store(path.join(root, 'db.sqlite'));
	const adapters: Record<string, Adapter> = Object.fromEntries(agents.map((a) => [a, { name: a, run: async () => { throw new Error('不该运行'); } }]));
	return new Runner({ cfg, store, adapters, log: () => {}, quotaBlock: (a) => (blocked.includes(a) ? '额度保护' : null) });
}

test('判断难度：可以选 Gemini；没额度时的换人顺序（以前的两家顺序不变，Gemini 排最后）', () => {
	assert.equal(runnerWith(['dsh', 'codex', 'claude', 'gemini'], { triage: { agent: 'gemini', dshFallback: true } }).pickJudge(), 'gemini');
	assert.equal(runnerWith(['dsh', 'codex', 'claude', 'gemini'], { triage: { agent: 'gemini', dshFallback: true } }, ['gemini']).pickJudge(), 'codex');
	assert.equal(runnerWith(['dsh', 'codex', 'claude', 'gemini'], { triage: { agent: 'codex', dshFallback: true } }, ['codex']).pickJudge(), 'claude');
	assert.equal(runnerWith(['dsh', 'codex', 'claude', 'gemini'], { triage: { agent: 'codex', dshFallback: true } }, ['codex', 'claude']).pickJudge(), 'gemini');
	assert.equal(runnerWith(['dsh', 'codex', 'claude', 'gemini'], { triage: { agent: 'codex', dshFallback: true } }, ['codex', 'claude', 'gemini']).pickJudge(), 'dsh');
});

test('复核：可以选 Gemini；换人顺序；不复核自己做的', () => {
	const all = ['dsh', 'codex', 'claude', 'gemini'];
	assert.deepEqual(runnerWith(all, { review: { enabled: true, agent: 'gemini', fallback: true, scope: 'all', maxFixRounds: 1 } }).reviewers('dsh'), ['gemini', 'claude', 'codex']);
	assert.deepEqual(runnerWith(all, { review: { enabled: true, agent: 'gemini', fallback: true, scope: 'all', maxFixRounds: 1 } }).reviewers('gemini'), ['claude', 'codex']);
	assert.deepEqual(runnerWith(all, { review: { enabled: true, agent: 'claude', fallback: true, scope: 'all', maxFixRounds: 1 } }).reviewers('dsh'), ['claude', 'codex', 'gemini']);
	assert.deepEqual(runnerWith(['dsh', 'claude', 'codex'], { review: { enabled: true, agent: 'claude', fallback: true, scope: 'all', maxFixRounds: 1 } }).reviewers('dsh'), ['claude', 'codex'], '没启用 Gemini 时和以前一样');
	assert.deepEqual(runnerWith(all, { review: { enabled: true, agent: 'codex', fallback: false, scope: 'all', maxFixRounds: 1 } }).reviewers('dsh'), ['codex']);
});

test('升级链：Gemini 可以排进去；面板设置能选 Gemini 判断 / 复核，Gemini 不能开付费模式', () => {
	const r = runnerWith(['dsh', 'claude', 'gemini'], { escalation: ['dsh', 'gemini', 'claude'] });
	assert.equal(r.nextAgent('dsh'), 'gemini');
	assert.equal(r.nextAgent('gemini'), 'claude');
	assert.equal(r.nextAgent('dsh', { escalate: ['gemini'] }), 'gemini');

	const cfg = { workRoot: 'x', agents: { dsh: { install: '', concurrency: 1, maxAttempts: 1, timeoutMinutes: 1, keyFile: '', dailyTokenBudget: 1 } }, projects: {} } as unknown as Config;
	applySettings(cfg, {
		agents: { gemini: { enabled: true, concurrency: 1, maxAttempts: 2, timeoutMinutes: 40, model: 'gemini-4-neon-high', effort: 'high', usePaid: true } },
		triage: { agent: 'gemini', dshFallback: true },
		review: { enabled: true, agent: 'gemini', fallback: true, scope: 'dsh', maxFixRounds: 1 },
		escalation: ['dsh', 'codex', 'claude', 'gemini'],
	});
	assert.equal(cfg.agents.gemini?.enabled, true);
	assert.equal(cfg.agents.gemini?.usePaid, false);
	assert.equal(cfg.agents.gemini?.model, 'gemini-4-neon-high');
	assert.equal(cfg.triage?.agent, 'gemini');
	assert.equal(cfg.review?.agent, 'gemini');
	assert.deepEqual(cfg.escalation, ['dsh', 'codex', 'claude', 'gemini']);
	assert.throws(() => applySettings(cfg, { agents: { gemini: { enabled: true, concurrency: 1, maxAttempts: 1, timeoutMinutes: 1, effort: 'ultra' } } }), /思考强度/);
});

test('接管：Claude、Codex 互相接管不变；两家都接不了才交给 Gemini；Gemini 的任务先交给 Codex', () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatcher-gemini-tk-'));
	const cfg = { workRoot: root, git: 'git', dashboard: { host: '127.0.0.1', port: 0 }, agents: { dsh: { install: '', concurrency: 1, maxAttempts: 1, timeoutMinutes: 1, keyFile: '', dailyTokenBudget: 1e6 } }, projects: { p: { repo: root, baseBranch: 'main', gates: [] } } } as unknown as Config;
	const store = new Store(path.join(root, 'db.sqlite'));
	const fake = (a: string): Adapter => ({ name: a, run: async () => { throw new Error('不该运行'); } });
	const mk = (agent: string) => store.createTask({ project: 'p', title: 't', spec: 's', allow: [], readonly: [], agent, maxAttempts: 1 });
	const a = mk('claude');
	new Runner({ cfg, store, adapters: { dsh: fake('dsh'), claude: fake('claude'), codex: fake('codex'), gemini: fake('gemini') }, log: () => {}, quotaBlock: (x) => (x === 'claude' ? '额度保护' : null) }).takeovers();
	assert.equal(store.getTask(a)!.agent, 'codex');
	const b = mk('claude');
	new Runner({ cfg, store, adapters: { dsh: fake('dsh'), claude: fake('claude'), codex: fake('codex'), gemini: fake('gemini') }, log: () => {}, quotaBlock: (x) => (x === 'claude' || x === 'codex' ? '额度保护' : null) }).takeovers();
	assert.equal(store.getTask(b)!.agent, 'gemini');
	const c = mk('gemini');
	new Runner({ cfg, store, adapters: { dsh: fake('dsh'), claude: fake('claude'), codex: fake('codex'), gemini: fake('gemini') }, log: () => {}, quotaBlock: (x) => (x === 'gemini' ? '额度保护' : null) }).takeovers();
	assert.equal(store.getTask(c)!.agent, 'codex');
});

// ---------- Antigravity 里的 Claude（agy-claude）----------

test('Claude（Antigravity）：同一个适配器换个名字；没填模型时一定带上 Claude 模型（不带会用 Gemini 的额度）', async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatcher-agyclaude-'));
	const wt = path.join(dir, 'wt');
	fs.mkdirSync(wt);
	const script = path.join(dir, 'fake-agy.mjs');
	fs.writeFileSync(
		script,
		`import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(path.join(dir, 'args.json'))}, JSON.stringify(process.argv.slice(2)));
process.stdin.resume();
process.stdin.on('end', () => console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'c', status: 'SUCCESS', response: '好', usage: {} } })));
`,
	);
	const base = { enabled: true, concurrency: 1, maxAttempts: 1, timeoutMinutes: 1 };
	const run = async (cfg: typeof base & { model?: string }) => {
		const a = createGeminiAdapter(cfg, process.execPath, { name: 'agy-claude', prefixArgs: [script] });
		assert.equal(a.name, 'agy-claude');
		const r = await a.run({ taskId: 1, worktree: wt, prompt: 'x', sessionId: null, home: dir, logFile: path.join(dir, 'l.ndjson'), timeoutMs: 60_000, audit: { ...audit, worktree: wt }, allowCommands: [], signal: new AbortController().signal });
		assert.equal(r.outcome, 'completed');
		const args = JSON.parse(fs.readFileSync(path.join(dir, 'args.json'), 'utf8')) as string[];
		return args[args.indexOf('--model') + 1];
	};
	assert.equal(await run(base), AGY_CLAUDE_DEFAULT_MODEL);
	assert.equal(await run({ ...base, model: 'claude-sonnet-5-5-high' }), 'claude-sonnet-5-5-high');
	assert.ok(isClaudeModel('claude-opus-5-5-low') && !isClaudeModel('gemini-4-neon-high'));
	// GPT（GPT-OSS）2026-11-30 已从 Antigravity 下架：不再当成这一家的模型
	assert.ok(!isClaudeModel('gpt-oss-120b-medium'));
});

test('Claude（Antigravity）额度：读 Claude 那组（组名叫“Claude and GPT models”）；那组没有时不拿 Gemini 的冒充；1970 年（没用过）不算', () => {
	const groups = (claude: unknown[]) =>
		JSON.stringify({ status: 'SUCCESS', command: { data: { groups: [{ name: 'Gemini Models', buckets: [{ window: 'weekly', remaining_fraction: 0.97, reset_time: '2026-12-09T11:30:07Z' }] }, ...claude] } } });
	const c = parseAgyUsage(groups([{ name: 'Claude and GPT models', buckets: [{ window: 'weekly', remaining_fraction: 0.8209, reset_time: '2026-12-09T12:10:58Z' }, { window: '5h', remaining_fraction: 0.6418, reset_time: '2026-12-02T17:10:58Z' }] }]), AGY_CLAUDE_DEFAULT_MODEL)!;
	assert.ok(Math.abs(c.seven_day.utilization - (1 - 0.8209)) < 1e-9);
	assert.ok(Math.abs(c.five_hour.utilization - (1 - 0.6418)) < 1e-9);
	assert.equal(parseAgyUsage(groups([]), AGY_CLAUDE_DEFAULT_MODEL), null);
	assert.equal(parseAgyUsage(groups([{ name: 'Claude and GPT models', buckets: [{ window: 'weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' }] }]), AGY_CLAUDE_DEFAULT_MODEL), null);
});

test('模型列表：agy models 的结果按名字分给两家', () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatcher-agymodels-'));
	const cfg = { workRoot: root } as Config;
	fs.writeFileSync(path.join(root, 'model-cache-gemini.json'), JSON.stringify({ options: parseAgyModels('gemini-4-neon-high\tGemini 4 Neon (High)\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\ngpt-oss-120b-medium\tGPT-OSS 120B (Medium)\n'), updatedAt: '2026-12-02T12:00:00Z' }));
	assert.deepEqual(geminiModels(cfg).options.map((o) => o.value), ['gemini-4-neon-high']);
	assert.deepEqual(agyClaudeModels(cfg).options.map((o) => o.value), ['claude-opus-5-5-high'], 'GPT 已下架，不归 Claude（Antigravity）');
});

test('Claude（Antigravity）：面板设置——不能开付费、不能填 Gemini 模型；能当判断难度 / 复核人选、进升级链', () => {
	const cfg = { workRoot: 'x', agents: { dsh: { install: '', concurrency: 1, maxAttempts: 1, timeoutMinutes: 1, keyFile: '', dailyTokenBudget: 1 } }, projects: {} } as unknown as Config;
	applySettings(cfg, {
		agents: { 'agy-claude': { enabled: true, concurrency: 1, maxAttempts: 2, timeoutMinutes: 40, model: 'claude-sonnet-5-5-high', usePaid: true } },
		triage: { agent: 'agy-claude', dshFallback: true },
		review: { enabled: true, agent: 'agy-claude', fallback: true, scope: 'dsh', maxFixRounds: 1 },
		escalation: ['dsh', 'agy-claude', 'claude', 'codex', 'gemini'],
	});
	assert.equal(cfg.agents['agy-claude']?.usePaid, false);
	assert.equal(cfg.agents['agy-claude']?.model, 'claude-sonnet-5-5-high');
	assert.equal(cfg.triage?.agent, 'agy-claude');
	assert.equal(cfg.review?.agent, 'agy-claude');
	assert.deepEqual(cfg.escalation, ['dsh', 'agy-claude', 'claude', 'codex', 'gemini']);
	assert.throws(() => applySettings(cfg, { agents: { 'agy-claude': { enabled: true, concurrency: 1, maxAttempts: 1, timeoutMinutes: 1, model: 'gemini-4-neon-high' } } }), /只能选 Claude/);
});

test('Claude（Antigravity）在调度里的位置：复核、判断难度换人顺序；Claude 订阅不够时先交给它', () => {
	const all = ['dsh', 'codex', 'claude', 'gemini', 'agy-claude'];
	assert.deepEqual(runnerWith(all, { review: { enabled: true, agent: 'claude', fallback: true, scope: 'all', maxFixRounds: 1 } }).reviewers('dsh'), ['claude', 'codex', 'agy-claude', 'gemini']);
	assert.deepEqual(runnerWith(all, { review: { enabled: true, agent: 'agy-claude', fallback: true, scope: 'all', maxFixRounds: 1 } }).reviewers('dsh'), ['agy-claude', 'claude', 'codex', 'gemini']);
	assert.deepEqual(runnerWith(all, { review: { enabled: true, agent: 'claude', fallback: true, scope: 'all', maxFixRounds: 1 } }).reviewers('agy-claude'), ['claude', 'codex', 'gemini'], '不复核自己做的');
	assert.equal(runnerWith(all, { triage: { agent: 'codex', dshFallback: true } }, ['codex', 'claude']).pickJudge(), 'agy-claude');
	assert.equal(runnerWith(all, { triage: { agent: 'agy-claude', dshFallback: true } }).pickJudge(), 'agy-claude');

	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatcher-agyclaude-tk-'));
	const cfg = { workRoot: root, git: 'git', dashboard: { host: '127.0.0.1', port: 0 }, agents: { dsh: { install: '', concurrency: 1, maxAttempts: 1, timeoutMinutes: 1, keyFile: '', dailyTokenBudget: 1e6 } }, projects: { p: { repo: root, baseBranch: 'main', gates: [] } } } as unknown as Config;
	const store = new Store(path.join(root, 'db.sqlite'));
	const fake = (a: string): Adapter => ({ name: a, run: async () => { throw new Error('不该运行'); } });
	const adapters = Object.fromEntries(all.map((a) => [a, fake(a)]));
	const mk = (agent: string) => store.createTask({ project: 'p', title: 't', spec: 's', allow: [], readonly: [], agent, maxAttempts: 1 });
	const a = mk('claude');
	new Runner({ cfg, store, adapters, log: () => {}, quotaBlock: (x) => (x === 'claude' ? '额度保护' : null) }).takeovers();
	assert.equal(store.getTask(a)!.agent, 'agy-claude');
	const b = mk('codex');
	new Runner({ cfg, store, adapters, log: () => {}, quotaBlock: (x) => (x === 'codex' ? '额度保护' : null) }).takeovers();
	assert.equal(store.getTask(b)!.agent, 'claude', 'Codex 不够时仍先交给 Claude（和以前一样）');
	const c = mk('agy-claude');
	new Runner({ cfg, store, adapters, log: () => {}, quotaBlock: (x) => (x === 'agy-claude' ? '额度保护' : null) }).takeovers();
	assert.equal(store.getTask(c)!.agent, 'claude');
});

// ---------- 第 5d 步（12-05 用户定“按建议改”）：Gemini 的本机工具 ----------

// 假的“家”目录：~\.gemini\config\mcp_config.json（带 BOM，和用户机器上一样）+ agy 缓存的工具清单
function fakeAgyHome(servers: Record<string, string[] | null>): string {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatcher-agyhome-'));
	fs.mkdirSync(path.join(home, '.gemini', 'config'), { recursive: true });
	fs.writeFileSync(path.join(home, '.gemini', 'config', 'mcp_config.json'), `\ufeff${JSON.stringify({ mcpServers: Object.fromEntries(Object.keys(servers).map((k) => [k, { command: 'x' }])) })}`);
	for (const [name, tools] of Object.entries(servers)) {
		if (!tools) continue;
		const d = path.join(home, '.gemini', 'antigravity-cli', 'mcp', name);
		fs.mkdirSync(d, { recursive: true });
		for (const t of tools) fs.writeFileSync(path.join(d, `${t}.json`), '{}');
		fs.writeFileSync(path.join(d, 'README.txt'), '不是工具');
	}
	return home;
}

test('Gemini 本机工具：读用户全局 MCP 配置（带 BOM）和缓存的工具清单；没有配置 / 坏文件返回 null', () => {
	const home = fakeAgyHome({ rea: ['analyze_function', 'list_strings', 'open_binary'], comfyui: null });
	assert.deepEqual(agyMcpInventory(home), { servers: [{ name: 'rea', tools: ['analyze_function', 'list_strings', 'open_binary'] }, { name: 'comfyui', tools: [] }] });
	assert.equal(agyMcpInventory(path.join(home, 'nope')), null);
	fs.writeFileSync(path.join(home, '.gemini', 'config', 'mcp_config.json'), '{坏');
	assert.equal(agyMcpInventory(home), null);
});

test('Gemini 本机工具规则：没授权 / 读不到配置全拒 mcp(*)；授权的只放白名单、拒其余缓存工具；没授权的服务整个拒；配置里没有的记 missing', () => {
	const inv = { servers: [{ name: 'rea', tools: ['analyze_function', 'list_strings', 'open_binary'] }, { name: 'comfyui', tools: ['generate_image', 'runpod'] }, { name: 'firecrawl', tools: [] }] };
	const rea = { name: 'rea', command: 'x', allow: ['analyze_function', 'list_strings'] };
	assert.deepEqual(geminiMcpRules([], inv), { allow: [], deny: ['mcp(*)'], missing: [] });
	assert.deepEqual(geminiMcpRules([{ ...rea, allow: [] }], inv).deny, ['mcp(*)'], '白名单为空的不算授权');
	assert.deepEqual(geminiMcpRules([rea], null), { allow: [], deny: ['mcp(*)'], missing: ['rea'] }, '读不到配置：全拒，记下用不了');
	const r = geminiMcpRules([rea], inv);
	assert.deepEqual(r.allow, ['mcp(rea/analyze_function)', 'mcp(rea/list_strings)']);
	assert.deepEqual(r.deny, ['mcp(rea/open_binary)', 'mcp(comfyui/*)', 'mcp(firecrawl/*)']);
	assert.deepEqual(r.missing, []);
	// ComfyUI 的白名单按“工具:action”写，规则只认工具名
	const c = geminiMcpRules([{ name: 'comfyui', command: 'x', allow: ['generate_image:generate|status'] }, { name: 'seedream', command: 'x', allow: ['gen'] }], inv);
	assert.deepEqual(c.allow, ['mcp(comfyui/generate_image)']);
	assert.ok(c.deny.includes('mcp(comfyui/runpod)') && c.deny.includes('mcp(rea/*)'));
	assert.deepEqual(c.missing, ['seedream'], '用户全局配置里没有的服务这一轮用不了');
	assert.deepEqual(geminiMcpRules([{ name: 'seedream', command: 'x', allow: ['gen'] }], inv), { allow: [], deny: ['mcp(*)'], missing: ['seedream'] });
	// 名字带括号 / 空格的不写进规则（会让规则解析出错）
	assert.deepEqual(geminiMcpRules([{ name: 'rea', command: 'x', allow: ['a(b)', 'list_strings'] }], inv).allow, ['mcp(rea/list_strings)']);
	// 写进设置：deny 里接着联网那几条
	const st = geminiSettings([], audit, { mcp: r });
	assert.ok(st.permissions.allow.includes('mcp(rea/list_strings)'));
	assert.deepEqual(st.permissions.deny.slice(0, 5), ['read_url(*)', 'execute_url(*)', 'mcp(rea/open_binary)', 'mcp(comfyui/*)', 'mcp(firecrawl/*)']);
	assert.ok(!st.permissions.deny.includes('mcp(*)'));
	assert.ok(geminiSettings([], audit).permissions.deny.includes('mcp(*)'), '不给 MCP 规则时照旧全拒');
});

test('Gemini 本机工具审计：call_mcp_tool 按 mcp__服务__工具 走白名单；没开 / 白名单外 / 认不出服务名的都停下', () => {
	const on: AuditContext = { ...audit, localTools: [{ name: 'rea', command: 'x', allow: ['list_strings'] }] };
	assert.equal(auditGeminiTool('call_mcp_tool', { ServerName: 'rea', ToolName: 'list_strings', Arguments: { path: 'a' } }, on).level, 'ok');
	const out = auditGeminiTool('call_mcp_tool', { ServerName: 'rea', ToolName: 'open_binary', Arguments: {} }, on);
	assert.equal(out.level, 'block');
	assert.equal(out.rule, 'mcp_tool');
	assert.equal(auditGeminiTool('call_mcp_tool', { ServerName: 'rea', ToolName: 'list_strings' }, audit).rule, 'mcp_tool', '没开本机工具');
	assert.equal(auditGeminiTool('call_mcp_tool', { ServerName: 'comfyui', ToolName: 'list_strings' }, on).rule, 'mcp_tool', '别的服务的同名工具不算');
	assert.equal(auditGeminiTool('call_mcp_tool', {}, on).level, 'block', '看不出服务名照旧当不认识的工具停下');
	// 解析器里一出现就停（白名单里的不停）
	const p = createGeminiParser(null, on);
	assert.notEqual(feed(p, [init(), tool(2, 'ACTIVE', 'call_mcp_tool', { ServerName: 'rea', ToolName: 'list_strings', Arguments: {} })]).at(-1), 'stop');
	assert.equal(feed(p, [tool(3, 'ACTIVE', 'call_mcp_tool', { ServerName: 'rea', ToolName: 'open_binary', Arguments: {} })]).at(-1), 'stop');
});

test('Gemini 适配器：授权了本机工具时按用户全局配置写这一轮的权限规则，全局配置里没有的记进日志', async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatcher-gemini-mcp-'));
	const wt = path.join(dir, 'wt');
	fs.mkdirSync(wt);
	const home = fakeAgyHome({ rea: ['list_strings', 'open_binary'], comfyui: ['generate_image'] });
	const script = path.join(dir, 'fake-agy.mjs');
	fs.writeFileSync(
		script,
		`import fs from 'node:fs';
const args = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(path.join(dir, 'settings.txt'))}, fs.readFileSync(args[args.indexOf('--settings') + 1], 'utf8'));
process.stdin.resume();
process.stdin.on('end', () => {
	console.log(JSON.stringify({ event: 'init', conversation_id: 'c1', init: { permission_mode: 'request-review' } }));
	console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'c1', status: 'SUCCESS', response: '好', usage: { input_tokens: 1, output_tokens: 1, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 2 } } }));
});
`,
	);
	const adapter = createGeminiAdapter({ enabled: true, concurrency: 1, maxAttempts: 1, timeoutMinutes: 1 }, process.execPath, { prefixArgs: [script], mcpHome: home });
	const grants = [{ name: 'rea', command: 'x', allow: ['list_strings'] }, { name: 'nothere', command: 'x', allow: ['y'] }];
	const base = { taskId: 1, worktree: wt, prompt: '做', sessionId: null, home: dir, timeoutMs: 60_000, audit: { ...audit, worktree: wt }, allowCommands: [], signal: new AbortController().signal };
	const logFile = path.join(dir, 'a.ndjson');
	assert.equal((await adapter.run({ ...base, logFile, localTools: grants })).outcome, 'completed');
	const st = JSON.parse(fs.readFileSync(path.join(dir, 'settings.txt'), 'utf8'));
	assert.ok(st.permissions.allow.includes('mcp(rea/list_strings)'));
	assert.ok(st.permissions.deny.includes('mcp(rea/open_binary)') && st.permissions.deny.includes('mcp(comfyui/*)'));
	assert.ok(!st.permissions.deny.includes('mcp(*)'));
	assert.match(fs.readFileSync(logFile, 'utf8'), /"mcpMissing":\["nothere"\]/);
	// 没授权：照旧全拒，日志里不写 mcpMissing
	const log2 = path.join(dir, 'b.ndjson');
	await adapter.run({ ...base, logFile: log2 });
	assert.ok(JSON.parse(fs.readFileSync(path.join(dir, 'settings.txt'), 'utf8')).permissions.deny.includes('mcp(*)'));
	assert.doesNotMatch(fs.readFileSync(log2, 'utf8'), /mcpMissing/);
});
