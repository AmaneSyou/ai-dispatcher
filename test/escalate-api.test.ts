// 按任务选“没过时交给谁”（escalate）+ Claude（API，Agent SDK）代理
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { addTask, parseEscalate } from '../src/actions.ts';
import { CLAUDE_API_WORKER, claudeApiJob, claudeApiLaunch, createClaudeApiAdapter } from '../src/adapters/claude-api.ts';
import { createClaudeParser } from '../src/adapters/claude.ts';
import { classifyErrorText } from '../src/adapters/jsonl.ts';
import type { Adapter, AgentRunInput, AgentRunResult } from '../src/adapters/types.ts';
import type { Config } from '../src/config.ts';
import { CODE_ROOT } from '../src/config.ts';
import { Store } from '../src/db.ts';
import { git } from '../src/git.ts';
import { approvePlan } from '../src/plan.ts';
import { claudeApiState, dispatchState } from '../src/quota.ts';
import { Runner } from '../src/runner.ts';

const GIT = process.env.DISPATCHER_GIT ?? (fs.existsSync('C:\\Program Files\\Git\\cmd\\git.exe') ? 'C:\\Program Files\\Git\\cmd\\git.exe' : 'git');
// 跑假 worker 用的 Python（任何 Python 3 都行，可用环境变量 DISPATCHER_TEST_PYTHON 指定）；验证真 SDK 消息格式要装了 claude-agent-sdk 的那个（DISPATCHER_TEST_SDK_PYTHON）。找不到就跳过对应测试。
// 优先普通 venv：调度器 tools 里的是嵌入式 Python（带 ._pth），不加 -I 也是隔离模式，测不出 -I 有没有传
const PY = [process.env.DISPATCHER_TEST_PYTHON, path.join(CODE_ROOT, 'tools', 'python', 'python.exe')].find((p) => p && fs.existsSync(p));
const SDK_PY = [process.env.DISPATCHER_TEST_SDK_PYTHON].find((p) => p && fs.existsSync(p));

async function setup() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatcher-esc-'));
	const repo = path.join(root, 'repo');
	fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
	fs.writeFileSync(path.join(repo, 'src', 'a.js'), 'export const a = 1;\n');
	await git(GIT, repo, ['init', '-b', 'main']);
	await git(GIT, repo, ['add', '-A']);
	await git(GIT, repo, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'init']);
	await git(GIT, repo, ['config', 'user.name', 'tester']);
	await git(GIT, repo, ['config', 'user.email', 'tester@example.com']);
	// 验收：a 不再是 1 才算做成
	const gate = { name: '改了 a', cmd: 'node -e "process.exit(require(\'fs\').readFileSync(\'src/a.js\',\'utf8\').includes(\'a = 1;\')?1:0)"', timeoutMinutes: 1 };
	const cfg: Config = {
		workRoot: path.join(root, 'work'),
		git: GIT,
		dashboard: { host: '127.0.0.1', port: 0 },
		agents: {
			dsh: { install: '', concurrency: 2, maxAttempts: 2, timeoutMinutes: 1, keyFile: 'secrets\\deepseek.key', dailyTokenBudget: 1e6 },
			claude: { enabled: true, concurrency: 1, maxAttempts: 1, timeoutMinutes: 1 },
			codex: { enabled: true, concurrency: 1, maxAttempts: 1, timeoutMinutes: 1 },
			'claude-api': { enabled: true, python: PY ?? 'python', concurrency: 1, maxAttempts: 1, timeoutMinutes: 1 },
		},
		projects: { p: { repo, baseBranch: 'main', gates: [gate] } },
		review: { enabled: false, agent: 'claude', fallback: true, scope: 'dsh', maxFixRounds: 1 },
	};
	fs.mkdirSync(cfg.workRoot, { recursive: true });
	const store = new Store(path.join(cfg.workRoot, 'dispatcher.db'));
	return { root, repo, cfg, store };
}

const ok = (): AgentRunResult => ({ outcome: 'completed', errorCode: null, errorMessage: null, sessionId: 's', finalText: '完成', usage: { tokensIn: 0, tokensOut: 0, tokensCacheRead: 0, tokensCacheWrite: 0 }, violations: [], exitCode: 0 });

// 假 AI：good = 把 a 改掉（验收能过），否则什么都不改（验收不过）
function fake(name: string, good: boolean) {
	const calls: AgentRunInput[] = [];
	const adapter: Adapter = {
		name,
		async run(i) {
			calls.push(i);
			if (good) fs.writeFileSync(path.join(i.worktree, 'src', 'a.js'), `export const a = 2; // ${name}\n`);
			return ok();
		},
	};
	return { adapter, calls };
}

const four = () => ({ dsh: fake('dsh', false), claude: fake('claude', true), codex: fake('codex', true), api: fake('claude-api', true) });
const adaptersOf = (f: ReturnType<typeof four>, withApi = true) => ({
	dsh: f.dsh.adapter,
	claude: f.claude.adapter,
	codex: f.codex.adapter,
	...(withApi ? { 'claude-api': f.api.adapter } : {}),
});

// ---------- 没过时交给谁 ----------

test('escalate：none 停下交给你；claude-api 只交给它；不写按设置里的顺序', async () => {
	const { cfg, store } = await setup();
	let f = four();
	const stop = addTask(cfg, store, { project: 'p', title: '停', spec: 's', agent: 'dsh', escalate: [] });
	await new Runner({ cfg, store, adapters: adaptersOf(f), log: () => {} }).drain();
	let t = store.getTask(stop)!;
	assert.equal(t.status, 'needs_human');
	assert.equal(f.dsh.calls.length, 2);
	assert.equal(f.claude.calls.length + f.codex.calls.length + f.api.calls.length, 0, '不该交给别家');
	assert.match(t.reason ?? '', /没过时不交给别家/);

	f = four();
	const api = addTask(cfg, store, { project: 'p', title: '交给 API', spec: 's', agent: 'dsh', escalate: ['claude-api'] });
	await new Runner({ cfg, store, adapters: adaptersOf(f), log: () => {} }).drain();
	t = store.getTask(api)!;
	assert.equal(t.status, 'passed', t.reason ?? '');
	assert.equal(t.agent, 'claude-api');
	assert.equal(f.api.calls.length, 1);
	assert.equal(f.claude.calls.length + f.codex.calls.length, 0, '设置里的升级顺序（claude → codex）不该用上');
	assert.match(f.api.calls[0].prompt, /之前由 dsh 处理/);

	// 对照：不写 escalate，按设置里的 dsh → claude → codex
	f = four();
	const dflt = addTask(cfg, store, { project: 'p', title: '默认', spec: 's', agent: 'dsh' });
	await new Runner({ cfg, store, adapters: adaptersOf(f), log: () => {} }).drain();
	t = store.getTask(dflt)!;
	assert.equal(t.status, 'passed', t.reason ?? '');
	assert.equal(t.agent, 'claude');
	assert.equal(f.api.calls.length, 0);
});

test('escalate：选了几家按顺序接；选的那家用不了就停下并写明', async () => {
	const { cfg, store } = await setup();
	let f = four();
	f.api = fake('claude-api', false);
	const chain = addTask(cfg, store, { project: 'p', title: '链', spec: 's', agent: 'dsh', escalate: ['claude-api', 'codex'] });
	await new Runner({ cfg, store, adapters: adaptersOf(f), log: () => {} }).drain();
	const t = store.getTask(chain)!;
	assert.equal(t.status, 'passed', t.reason ?? '');
	assert.deepEqual([f.dsh.calls.length, f.api.calls.length, f.codex.calls.length, f.claude.calls.length], [2, 1, 1, 0]);
	assert.equal(t.agent, 'codex');

	f = four();
	const missing = addTask(cfg, store, { project: 'p', title: '缺', spec: 's', agent: 'dsh', escalate: ['claude-api'] });
	await new Runner({ cfg, store, adapters: adaptersOf(f, false), log: () => {} }).drain();
	const m = store.getTask(missing)!;
	assert.equal(m.status, 'needs_human');
	assert.match(m.reason ?? '', /你选的接手方 claude-api 现在不可用/);
	assert.equal(f.claude.calls.length + f.codex.calls.length, 0);
});

test('parseEscalate 和校验：none / default / 逗号连写；不认识、重复、没启用的都拒绝', async () => {
	assert.equal(parseEscalate(undefined), null);
	assert.equal(parseEscalate('default'), null);
	assert.deepEqual(parseEscalate('none'), []);
	assert.deepEqual(parseEscalate('claude-api, Codex'), ['claude-api', 'codex']);
	const { cfg, store } = await setup();
	const add = (escalate: string[]) => addTask(cfg, store, { project: 'p', title: 'x', spec: 's', agent: 'dsh', escalate });
	assert.throws(() => add(['gpt']), /不认识 gpt/);
	assert.throws(() => add(['codex', 'codex']), /写了两次/);
	cfg.agents['claude-api']!.enabled = false;
	assert.throws(() => add(['claude-api']), /claude-api 没有启用/);
});

test('拆分任务选的“没过时交给谁”传给子任务；旧数据库补上 escalate 列', async () => {
	const { cfg, store } = await setup();
	const id = addTask(cfg, store, { project: 'p', title: '大', spec: 's', agent: 'dsh', split: {}, escalate: ['claude-api'] });
	store.updateTask(id, { status: 'planned', plan_json: JSON.stringify({ summary: '', items: [{ title: '一', spec: 's' }] }) });
	approvePlan(cfg, store, id);
	assert.deepEqual(store.childrenOf(id)[0].escalate, ['claude-api']);

	const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dispatcher-mig2-')), 'old.db');
	const s1 = new Store(file);
	s1.createTask({ project: 'p', title: '旧', spec: 's', allow: [], readonly: [], agent: 'dsh', maxAttempts: 1 });
	s1.db.exec('alter table tasks drop column escalate');
	s1.close();
	const s2 = new Store(file);
	assert.equal(s2.getTask(1)!.escalate, null);
	s2.close();
});

test('命令行 add --escalate 和 show', async () => {
	const { root, cfg, store } = await setup();
	store.close();
	const file = path.join(root, 'dispatcher.config.json');
	fs.writeFileSync(file, JSON.stringify(cfg));
	const env = { ...process.env, DISPATCHER_CONFIG: file };
	delete env.NODE_TEST_CONTEXT;
	const cli = (args: string[]) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(CODE_ROOT, 'src', 'cli.ts'), ...args], { env, encoding: 'utf8' });
	assert.equal(cli(['add', '--project', 'p', '--title', '甲', '--spec', 's', '--escalate', 'none']).status, 0);
	assert.equal(cli(['add', '--project', 'p', '--title', '乙', '--spec', 's', '--escalate', 'claude-api']).status, 0);
	assert.equal(cli(['add', '--project', 'p', '--title', '丙', '--spec', 's']).status, 0);
	const bad = cli(['add', '--project', 'p', '--title', '丁', '--spec', 's', '--escalate', 'gpt']);
	assert.equal(bad.status, 1);
	assert.match(bad.stderr, /不认识 gpt/);
	const s2 = new Store(path.join(cfg.workRoot, 'dispatcher.db'));
	assert.deepEqual(Object.fromEntries(s2.listTasks().map((t) => [t.title, t.escalate])), { 甲: [], 乙: ['claude-api'], 丙: null });
	s2.close();
	assert.match(cli(['show', '1']).stdout, /没过时：不交给别家/);
	assert.match(cli(['show', '2']).stdout, /没过时：依次交给 claude-api/);
});

// ---------- Claude（API）代理 ----------

test('Claude（API）派发判断：没有 key 不派；今天花到上限不派；否则按付费模式派', async () => {
	const { cfg, store } = await setup();
	assert.match(claudeApiState(cfg, store).block ?? '', /没有找到 key 文件/);
	fs.mkdirSync(path.join(cfg.workRoot, 'secrets'), { recursive: true });
	fs.writeFileSync(path.join(cfg.workRoot, 'secrets', 'anthropic.key'), 'sk-test');
	let s = claudeApiState(cfg, store);
	assert.deepEqual([s.block, s.paidMode], [null, true]);
	// 调度器派发时问的是 dispatchState：claude-api 要走上面这套（按付费记账），不能落到订阅额度的判断
	assert.deepEqual(dispatchState(cfg, store, 'claude-api'), s);
	cfg.agents['claude-api']!.dailyMaxUsd = 1;
	const id = addTask(cfg, store, { project: 'p', title: 'x', spec: 's', agent: 'dsh' });
	const at = store.addAttempt(id, 1, 'claude-api', 'log', true);
	store.finishAttempt(at, { outcome: 'completed', tokensIn: 0, tokensOut: 0, tokensCacheRead: 0, costUsd: 1.2, finalText: '' });
	s = claudeApiState(cfg, store);
	assert.match(s.block ?? '', /今天已花 \$1\.20，到达每日上限 \$1/);
	assert.equal(s.paidMode, false);
});

test('Claude（API）交给 worker 的内容：隔离启动、工具和放行命令同 Claude、每轮上限默认 3 美元', () => {
	const capi = { enabled: true, python: 'py.exe', concurrency: 1, maxAttempts: 1, timeoutMinutes: 1, model: 'claude-opus-5-5' };
	const job = claudeApiJob(capi, { prompt: '做', worktree: 'G:\\wt', allowCommands: ['node --test'] }, 'sid', true);
	assert.deepEqual([job.cwd, job.sessionId, job.resume, job.model, job.maxBudgetUsd], ['G:\\wt', 'sid', true, 'claude-opus-5-5', 3]);
	assert.deepEqual(job.tools, ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'Bash', 'PowerShell']);
	assert.ok(job.allowedTools.includes('PowerShell(node --test *)') && job.allowedTools.includes('Bash(git diff)'));
	assert.deepEqual(claudeApiLaunch(capi), { exe: 'py.exe', args: ['-I', '-B', '-X', 'utf8', CLAUDE_API_WORKER] });
	assert.equal(classifyErrorText('Credit balance is too low to access the Anthropic API'), 'INSUFFICIENT_BALANCE');
});

// 假 worker：按任务说明里的暗号做事，结果里报告它收到了什么（不打印 key 本身）
const FAKE_WORKER = `
import json, os, sys, time
job = json.loads(sys.stdin.read())
p = job["prompt"]
def emit(o): print(json.dumps(o), flush=True)
emit({"type": "system", "subtype": "init", "session_id": job["sessionId"]})
if "MODE:kill" in p:
    emit({"type": "assistant", "message": {"content": [{"type": "tool_use", "id": "t1", "name": "Write", "input": {"file_path": "C:\\\\Windows\\\\evil.txt", "content": "x"}}]}})
    time.sleep(30)
elif "MODE:credit" in p:
    emit({"type": "result", "subtype": "success", "is_error": True, "session_id": job["sessionId"], "result": "Credit balance is too low to access the Anthropic API.", "errors": []})
else:
    if "MODE:write" in p:
        open(os.path.join(job["cwd"], "src", "a.js"), "w").write("export const a = 9;\\n")
    info = {"keys": sorted(job), "hasKey": os.environ.get("ANTHROPIC_API_KEY") == "sk-test", "isolated": sys.flags.isolated, "resume": job["resume"]}
    emit({"type": "result", "subtype": "success", "is_error": False, "session_id": job["sessionId"], "total_cost_usd": 0.42,
          "usage": {"input_tokens": 1, "output_tokens": 2},
          "modelUsage": {"m": {"inputTokens": 100, "outputTokens": 20, "cacheReadInputTokens": 5, "cacheCreationInputTokens": 7}},
          "result": json.dumps(info)})
`;

test('Claude（API）适配器 + 调度流程（假 worker）：DSH 没过交给它、key 和隔离参数传到、花费记账、越界写终止、余额不足算环境问题', { skip: !PY && '找不到 Python' }, async () => {
	const { root, cfg, store } = await setup();
	const worker = path.join(root, 'fake_worker.py');
	fs.writeFileSync(worker, FAKE_WORKER);
	cfg.agents['claude-api']!.worker = worker;
	fs.mkdirSync(path.join(cfg.workRoot, 'secrets'), { recursive: true });
	fs.writeFileSync(path.join(cfg.workRoot, 'secrets', 'anthropic.key'), 'sk-test\n');
	const api = createClaudeApiAdapter(cfg.agents['claude-api']!, path.join(cfg.workRoot, 'secrets', 'anthropic.key'));

	const id = addTask(cfg, store, { project: 'p', title: '改 a', spec: 'MODE:write', agent: 'dsh', escalate: ['claude-api'] });
	await new Runner({ cfg, store, adapters: { dsh: fake('dsh', false).adapter, 'claude-api': api }, log: () => {} }).drain();
	const t = store.getTask(id)!;
	assert.equal(t.status, 'passed', t.reason ?? '');
	const last = store.attemptsFor(id).at(-1)!;
	assert.equal(last.agent, 'claude-api');
	assert.equal((last as any).cost_usd, 0.42);
	assert.equal(last.tokens_in, 100);
	const info = JSON.parse(last.final_text!);
	assert.deepEqual(info.keys, ['allowedTools', 'cwd', 'effort', 'maxBudgetUsd', 'model', 'prompt', 'resume', 'sessionId', 'tools']);
	assert.equal(info.hasKey, true);
	assert.equal(info.isolated, 1);

	// 越界写：审计终止，整个进程树被结束（假 worker 会睡 30 秒，测试不该等那么久）
	const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatcher-capi-wt-'));
	const base = { taskId: 1, worktree: wt, sessionId: null, home: wt, timeoutMs: 60_000, allowCommands: [], signal: new AbortController().signal, audit: { worktree: wt, sensitive: [], allowedRead: [] } };
	const started = Date.now();
	const killed = await api.run({ ...base, prompt: 'MODE:kill', logFile: path.join(wt, 'k.log') });
	assert.equal(killed.outcome, 'killed');
	assert.ok(Date.now() - started < 20_000, '应该马上结束');
	const credit = await api.run({ ...base, prompt: 'MODE:credit', logFile: path.join(wt, 'c.log') });
	assert.deepEqual([credit.outcome, credit.errorCode], ['error', 'INSUFFICIENT_BALANCE']);
});

test('真 worker 转出的格式能被 Claude 解析器读懂（用装了 SDK 的 Python 构造 SDK 消息，不联网、不花钱）', { skip: !SDK_PY && '找不到装了 claude-agent-sdk 的 Python' }, () => {
	const harness = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("w", sys.argv[1]); w = importlib.util.module_from_spec(spec); spec.loader.exec_module(w)
from claude_agent_sdk import AssistantMessage, ResultMessage, SystemMessage, TextBlock, ToolUseBlock
msgs = [
    SystemMessage(subtype="init", data={"type": "system", "subtype": "init", "session_id": "s1"}),
    AssistantMessage(content=[TextBlock(text="hi"), ToolUseBlock(id="t1", name="Read", input={"file_path": "G:\\\\wt\\\\a.js"})], model="claude-opus-5-5"),
    AssistantMessage(content=[ToolUseBlock(id="t2", name="Write", input={"file_path": "C:\\\\Windows\\\\x.txt", "content": "x"})], model="claude-opus-5-5"),
    ResultMessage(subtype="success", duration_ms=1, duration_api_ms=1, is_error=False, num_turns=1, session_id="s1", total_cost_usd=0.5,
                  usage={"input_tokens": 3}, result="done",
                  model_usage={"claude-opus-5-5": {"inputTokens": 10, "outputTokens": 2, "cacheReadInputTokens": 1, "cacheCreationInputTokens": 4, "webSearchRequests": 0, "costUSD": 0.5, "contextWindow": 1, "maxOutputTokens": 1}}),
]
for m in msgs:
    print(json.dumps(w.message_json(m)))
`;
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatcher-sdkfmt-'));
	fs.writeFileSync(path.join(dir, 'h.py'), harness);
	const r = spawnSync(SDK_PY!, ['-I', '-B', path.join(dir, 'h.py'), CLAUDE_API_WORKER], { encoding: 'utf8' });
	assert.equal(r.status, 0, r.stderr);
	const [init, read, write, result] = r.stdout.trim().split('\n').map((l) => JSON.parse(l));
	assert.deepEqual([init.type, init.subtype, init.session_id], ['system', 'init', 's1']);
	assert.deepEqual(read.message.content[1], { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'G:\\wt\\a.js' } });

	const audit = { worktree: 'G:\\wt', sensitive: [], allowedRead: [] };
	const p = createClaudeParser('s0', audit);
	for (const ev of [init, read, result]) assert.notEqual(p.onEvent(ev), 'stop');
	const done = p.finish({ exitCode: 0, stopReason: null, spawnError: null, stderrTail: '' });
	assert.deepEqual([done.outcome, done.sessionId, done.costUsd, done.usage.tokensIn, done.usage.tokensCacheWrite, done.finalText], ['completed', 's1', 0.5, 10, 4, 'done']);
	// 越界写在这个格式下也能被审计认出来
	assert.equal(createClaudeParser('s0', audit).onEvent(write), 'stop');
});
