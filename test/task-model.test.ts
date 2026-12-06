// 工作组模式第 1 步：每个任务单独选模型和思考强度。全部用假代理 / 假进程，不调用真的 AI、不花钱
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { addTask, checkTaskModel, retryTask } from '../src/actions.ts';
import { claudeApiJob, createClaudeApiAdapter } from '../src/adapters/claude-api.ts';
import { claudeArgs, createClaudeAdapter } from '../src/adapters/claude.ts';
import { codexArgs, createCodexAdapter } from '../src/adapters/codex.ts';
import { createDshAdapter, dshMcpGrants, gateLaunches, mcpPatch, workerPatch } from '../src/adapters/dsh.ts';
import { GATE_SCRIPT } from '../src/mcp-gate.ts';
import { zstdAvailable } from '../src/adapters/subagents.ts';
import { AGY_CLAUDE_DEFAULT_MODEL, createGeminiAdapter, geminiArgs } from '../src/adapters/gemini.ts';
import type { Adapter, AgentRunInput, AgentRunResult } from '../src/adapters/types.ts';
import { withTaskModel } from '../src/adapters/types.ts';
import type { CliAgentConfig, Config } from '../src/config.ts';
import { CODE_ROOT } from '../src/config.ts';
import { Store } from '../src/db.ts';
import { git } from '../src/git.ts';
import { effortChoices } from '../src/models.ts';
import { approvePlan, normalizePlan } from '../src/plan.ts';
import { planPrompt } from '../src/prompts.ts';
import { Runner } from '../src/runner.ts';
import type { AppContext } from '../src/server.ts';
import { startServer } from '../src/server.ts';

const GIT = process.env.DISPATCHER_GIT ?? (fs.existsSync('C:\\Program Files\\Git\\cmd\\git.exe') ? 'C:\\Program Files\\Git\\cmd\\git.exe' : 'git');
const CLI: CliAgentConfig = { enabled: true, concurrency: 1, maxAttempts: 1, timeoutMinutes: 1 };
const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), `dispatcher-taskmodel-${p}-`));
const audit = (wt: string) => ({ worktree: wt, sensitive: [], allowedRead: [], readOnly: [] });

// ---------- 适配器：把真正启动的程序换成一个只记下 stdin 的 node 小进程 ----------
// jsonl.ts 用的是 node:child_process 的 spawn；改掉 CJS 对象上的 spawn 再同步，ESM 里的引用也跟着变（只在这个测试进程里）
type Spawned = { exe: string; args: string[]; stdin: string; patch?: string };
async function captureSpawn<T>(fn: () => Promise<T>): Promise<{ calls: Spawned[]; value: T }> {
	const dir = tmp('spawn');
	const real = cp.spawn;
	const calls: { exe: string; args: string[]; file: string; patch?: string }[] = [];
	(cp as { spawn: unknown }).spawn = (exe: string, args: string[], opts: cp.SpawnOptions) => {
		const file = path.join(dir, `stdin-${calls.length}.txt`);
		// 补丁文件（DSH 的 --patch）在启动时读下来：带本机工具的那份跑完就删
		const pf = args.includes('--patch') ? args[args.indexOf('--patch') + 1] : undefined;
		calls.push({ exe, args: [...args], file, ...(pf && fs.existsSync(pf) ? { patch: fs.readFileSync(pf, 'utf8') } : {}) });
		const script = `let d='';process.stdin.on('data',(c)=>(d+=c));process.stdin.on('end',()=>require('fs').writeFileSync(${JSON.stringify(file)},d))`;
		return real(process.execPath, ['-e', script], opts);
	};
	syncBuiltinESMExports();
	let value: T;
	try {
		value = await fn();
	} finally {
		(cp as { spawn: unknown }).spawn = real;
		syncBuiltinESMExports();
	}
	return { value, calls: calls.map((c) => ({ exe: c.exe, args: c.args, stdin: fs.existsSync(c.file) ? fs.readFileSync(c.file, 'utf8') : '', ...(c.patch !== undefined ? { patch: c.patch } : {}) })) };
}

function runInput(wt: string, over: Partial<AgentRunInput> = {}): AgentRunInput {
	return { taskId: 1, worktree: wt, prompt: '做', sessionId: null, home: path.join(wt, '..', 'home'), logFile: path.join(wt, '..', `l-${Math.random()}.ndjson`), timeoutMs: 30_000, audit: audit(wt), allowCommands: ['node --test'], signal: new AbortController().signal, ...over };
}

const flag = (args: string[], name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

test('合并规则 withTaskModel：任务写了的优先，没写（null / 空）用设置里的，不改原设置', () => {
	const cfg = { ...CLI, model: 'sonnet', effort: 'medium' };
	assert.deepEqual([withTaskModel(cfg, { model: 'opus', effort: 'max' }).model, withTaskModel(cfg, { model: 'opus', effort: 'max' }).effort], ['opus', 'max']);
	assert.deepEqual([withTaskModel(cfg, { model: null, effort: null }).model, withTaskModel(cfg, {}).effort], ['sonnet', 'medium']);
	assert.equal(withTaskModel(cfg, { model: '' }).model, 'sonnet');
	assert.equal(cfg.model, 'sonnet', '原设置对象不变');
	// 只选了模型：不沿用设置里的强度（设置的强度配的是设置的模型，换了模型不一定支持），用这个模型自己的默认
	assert.deepEqual([withTaskModel(cfg, { model: 'haiku' }).model, withTaskModel(cfg, { model: 'haiku' }).effort], ['haiku', undefined]);
	// 只选了强度：模型仍用设置的
	assert.deepEqual([withTaskModel(cfg, { effort: 'high' }).model, withTaskModel(cfg, { effort: 'high' }).effort], ['sonnet', 'high']);
	assert.ok(!codexArgs(withTaskModel({ ...CLI, model: 'gpt-6', effort: 'ultra' }, { model: 'gpt-6-mini' }), 'G:/wt', null).join(' ').includes('model_reasoning_effort'), 'Codex 换了模型不带设置里的 ultra');
	assert.equal(flag(claudeArgs(withTaskModel({ ...CLI, model: 'opus', effort: 'max' }, { model: 'haiku' }), 's', false, []), '--effort'), undefined);
	// 纯参数函数：并进去之后就是任务的
	assert.equal(flag(claudeArgs(withTaskModel(cfg, { model: 'fable' }), 's', false, []), '--model'), 'fable');
	assert.ok(codexArgs(withTaskModel({ ...CLI, model: 'gpt-6' }, { model: 'gpt-6-luna', effort: 'ultra' }), 'G:/wt', 'sess').join(' ').includes('-m gpt-6-luna -c model_reasoning_effort="ultra" sess'), '续聊同样带 -m');
	assert.equal(flag(geminiArgs(withTaskModel({ ...CLI, model: 'gemini-4-neon-low' }, { model: 'gemini-4-neon-high' }), null, 'f', 60_000), '--model'), 'gemini-4-neon-high');
	const job = claudeApiJob({ enabled: true, python: 'py', concurrency: 1, maxAttempts: 1, timeoutMinutes: 1, model: 'claude-sonnet-5-5' }, { prompt: 'p', worktree: 'w', allowCommands: [], model: 'claude-opus-5-5', effort: 'high' }, 's', false);
	assert.deepEqual([job.model, job.effort], ['claude-opus-5-5', 'high']);
	const plain = claudeApiJob({ enabled: true, python: 'py', concurrency: 1, maxAttempts: 1, timeoutMinutes: 1, model: 'claude-sonnet-5-5' }, { prompt: 'p', worktree: 'w', allowCommands: [] }, 's', false);
	assert.deepEqual([plain.model, plain.effort], ['claude-sonnet-5-5', null], '没覆盖时和以前一样');
	const onlyModel = claudeApiJob({ enabled: true, python: 'py', concurrency: 1, maxAttempts: 1, timeoutMinutes: 1, model: 'claude-sonnet-5-5', effort: 'max' }, { prompt: 'p', worktree: 'w', allowCommands: [], model: 'claude-haiku-5-5' }, 's', false);
	assert.deepEqual([onlyModel.model, onlyModel.effort], ['claude-haiku-5-5', null], 'Claude（API）只选模型时也不沿用设置的强度');
});

test('Claude / Codex 适配器：run 时真正带上任务的模型和强度；没选时参数和以前完全一样', async () => {
	const root = tmp('cc');
	const wt = path.join(root, 'wt');
	fs.mkdirSync(wt);
	const claude = createClaudeAdapter({ ...CLI, model: 'sonnet', effort: 'low' }, 'X:\\claude.exe');
	const codex = createCodexAdapter({ ...CLI, model: 'gpt-6', effort: 'medium' }, 'X:\\codex.exe');
	const { calls } = await captureSpawn(async () => {
		await claude.run(runInput(wt, { model: 'opus', effort: 'max' }));
		await claude.run(runInput(wt));
		await codex.run(runInput(wt, { model: 'gpt-6-luna', effort: 'ultra' }));
		await codex.run(runInput(wt, { model: null, effort: null }));
		await claude.run(runInput(wt, { model: 'haiku' }));
		await codex.run(runInput(wt, { model: 'gpt-6-mini' }));
	});
	assert.equal(calls.length, 6);
	assert.deepEqual([flag(calls[0].args, '--model'), flag(calls[0].args, '--effort')], ['opus', 'max']);
	assert.deepEqual(calls[1].args, claudeArgs({ ...CLI, model: 'sonnet', effort: 'low' }, flag(calls[1].args, '--session-id')!, false, ['node --test']), '没选时参数一字不差');
	assert.deepEqual([flag(calls[2].args, '-m'), calls[2].args.includes('model_reasoning_effort="ultra"')], ['gpt-6-luna', true]);
	assert.deepEqual(calls[3].args, codexArgs({ ...CLI, model: 'gpt-6', effort: 'medium' }, wt, null));
	// 只选了模型：设置里的强度（low / medium）不跟过去
	assert.deepEqual([flag(calls[4].args, '--model'), flag(calls[4].args, '--effort')], ['haiku', undefined]);
	assert.deepEqual([flag(calls[5].args, '-m'), calls[5].args.some((a) => a.startsWith('model_reasoning_effort'))], ['gpt-6-mini', false]);
});

test('Claude（API）适配器：交给 worker 的任务里 model / effort 是任务选的；没选用设置的', async () => {
	const root = tmp('capi');
	const wt = path.join(root, 'wt');
	fs.mkdirSync(wt);
	const key = path.join(root, 'k.key');
	fs.writeFileSync(key, 'sk-test');
	const api = createClaudeApiAdapter({ enabled: true, python: 'X:\\py.exe', concurrency: 1, maxAttempts: 1, timeoutMinutes: 1, model: 'claude-sonnet-5-5', effort: 'low' }, key);
	const { calls } = await captureSpawn(async () => {
		await api.run(runInput(wt, { model: 'claude-opus-5-5', effort: 'xhigh' }));
		await api.run(runInput(wt));
	});
	const jobs = calls.map((c) => JSON.parse(c.stdin));
	assert.deepEqual([jobs[0].model, jobs[0].effort], ['claude-opus-5-5', 'xhigh']);
	assert.deepEqual([jobs[1].model, jobs[1].effort], ['claude-sonnet-5-5', 'low']);
	assert.deepEqual(Object.keys(jobs[0]).sort(), ['allowedTools', 'cwd', 'effort', 'maxBudgetUsd', 'model', 'prompt', 'resume', 'sessionId', 'tools'], '字段没变多');
});

test('DSH：任务选了别的模型时在任务自己的 home 里写补丁，不碰共用那份；没选 / 和设置一样时用共用补丁；强度忽略', async () => {
	const root = tmp('dsh');
	const wt = path.join(root, 'wt');
	fs.mkdirSync(wt);
	const key = path.join(root, 'k.key');
	fs.writeFileSync(key, 'sk-test-0123456789012345678901234567');
	const shared = path.join(root, 'worker.patch.yml');
	fs.writeFileSync(shared, workerPatch('deepseek-flash'));
	const sharedBefore = fs.readFileSync(shared, 'utf8');
	const dsh = createDshAdapter({ install: path.join(root, 'dsh'), concurrency: 1, maxAttempts: 1, timeoutMinutes: 1, keyFile: 'k', dailyTokenBudget: 1, model: 'deepseek-flash' }, { keyFile: key, patchFile: shared });
	const homeA = path.join(root, 'homeA');
	const homeB = path.join(root, 'homeB');
	const homeC = path.join(root, 'homeC');
	const { calls } = await captureSpawn(async () => {
		await dsh.run(runInput(wt, { home: homeA, model: 'deepseek-pro', effort: 'high' }));
		await dsh.run(runInput(wt, { home: homeB }));
		await dsh.run(runInput(wt, { home: homeC, model: 'deepseek-flash' }));
	});
	const own = path.join(homeA, 'worker.patch.yml');
	assert.equal(flag(calls[0].args, '--patch'), own);
	assert.match(fs.readFileSync(own, 'utf8'), /provider: deepseek-official\n {4}model: deepseek-pro\n/);
	assert.match(fs.readFileSync(own, 'utf8'), /- id: tool-subagent\n {2}disabled: true/, '安全补丁内容照旧');
	assert.equal(flag(calls[1].args, '--patch'), shared, '没选模型：和以前一样用共用补丁');
	assert.ok(!fs.existsSync(path.join(homeB, 'worker.patch.yml')));
	assert.equal(flag(calls[2].args, '--patch'), shared, '选的和设置一样：也不另写');
	assert.equal(fs.readFileSync(shared, 'utf8'), sharedBefore, '共用补丁没被改');
	assert.ok(!calls.some((c) => c.args.includes('--effort')), 'DSH 没有强度参数');
});

// 允许子代理时补丁本来就写在任务 home 里；这里确认任务选的模型也写进去了（以前这条路没测，改回 cfg.model 测试也照过）
test('DSH：允许子代理 + 任务选了模型时，子代理补丁里的模型是任务选的', { skip: zstdAvailable ? false : '当前 Node 读不了 zstd，DSH 会把子代理关掉，这条路走不到' }, async () => {
	const root = tmp('dshsub');
	const wt = path.join(root, 'wt');
	fs.mkdirSync(wt);
	const key = path.join(root, 'k.key');
	fs.writeFileSync(key, 'sk-test-0123456789012345678901234567');
	const shared = path.join(root, 'worker.patch.yml');
	fs.writeFileSync(shared, workerPatch('deepseek-flash'));
	const sharedBefore = fs.readFileSync(shared, 'utf8');
	const dsh = createDshAdapter({ install: path.join(root, 'dsh'), concurrency: 1, maxAttempts: 1, timeoutMinutes: 1, keyFile: 'k', dailyTokenBudget: 1, model: 'deepseek-flash' }, { keyFile: key, patchFile: shared });
	const homeA = path.join(root, 'homeA');
	const homeB = path.join(root, 'homeB');
	const { calls } = await captureSpawn(async () => {
		await dsh.run(runInput(wt, { home: homeA, model: 'deepseek-pro', subagents: 2 }));
		await dsh.run(runInput(wt, { home: homeB, subagents: 2 }));
	});
	const own = path.join(homeA, 'worker-subagents.patch.yml');
	assert.equal(flag(calls[0].args, '--patch'), own);
	const text = fs.readFileSync(own, 'utf8');
	assert.match(text, /provider: deepseek-official\n {4}model: deepseek-pro\n/, '任务选的模型');
	assert.match(text, /maxActiveSubagents: 2/, '子代理开关照旧');
	assert.doesNotMatch(text, /model: deepseek-flash/);
	// 没选模型：子代理补丁里是设置的模型（和以前一样）
	assert.match(fs.readFileSync(path.join(homeB, 'worker-subagents.patch.yml'), 'utf8'), /model: deepseek-flash\n/);
	assert.equal(fs.readFileSync(shared, 'utf8'), sharedBefore, '共用补丁没被改');
});

test('Gemini / Claude（Antigravity）：任务模型生效；agy-claude 没选仍用默认 Claude 模型；选了非 Claude 模型直接报 MODEL_UNAVAILABLE、不启动 agy', async () => {
	const root = tmp('agy');
	const wt = path.join(root, 'wt');
	fs.mkdirSync(wt);
	const gemini = createGeminiAdapter({ ...CLI, model: 'gemini-4-neon-low', effort: 'low' }, 'X:\\agy.exe');
	const agyClaude = createGeminiAdapter({ ...CLI }, 'X:\\agy.exe', { name: 'agy-claude' });
	const agyClaudeSet = createGeminiAdapter({ ...CLI, model: 'claude-sonnet-5-5-high' }, 'X:\\agy.exe', { name: 'agy-claude' });
	let bad: AgentRunResult | null = null;
	let badGemini: AgentRunResult | null = null;
	const { calls } = await captureSpawn(async () => {
		await gemini.run(runInput(wt, { model: 'gemini-4-neon-high', effort: 'high' }));
		await gemini.run(runInput(wt));
		await agyClaude.run(runInput(wt));
		await agyClaude.run(runInput(wt, { model: 'claude-opus-5-5-low' }));
		await agyClaudeSet.run(runInput(wt));
		bad = await agyClaude.run(runInput(wt, { model: 'gemini-4-neon-high' }));
		badGemini = await gemini.run(runInput(wt, { model: 'claude-opus-5-5-high' }));
	});
	assert.equal(calls.length, 5, '最后两次没有启动进程');
	const g = badGemini as unknown as AgentRunResult;
	assert.deepEqual([g.outcome, g.errorCode], ['error', 'MODEL_UNAVAILABLE'], 'Gemini 这家选了 Claude 模型：也不启动');
	assert.match(g.errorMessage ?? '', /Gemini 这家不能用 Claude 模型/);
	assert.deepEqual([flag(calls[0].args, '--model'), flag(calls[0].args, '--effort')], ['gemini-4-neon-high', 'high']);
	assert.deepEqual([flag(calls[1].args, '--model'), flag(calls[1].args, '--effort')], ['gemini-4-neon-low', 'low']);
	assert.equal(flag(calls[2].args, '--model'), AGY_CLAUDE_DEFAULT_MODEL, '任务没选、设置也没填：仍是默认 Claude 模型');
	assert.equal(flag(calls[3].args, '--model'), 'claude-opus-5-5-low');
	assert.equal(flag(calls[4].args, '--model'), 'claude-sonnet-5-5-high');
	const r = bad as unknown as AgentRunResult;
	assert.deepEqual([r.outcome, r.errorCode], ['error', 'MODEL_UNAVAILABLE']);
	assert.match(r.errorMessage ?? '', /只能用 Claude 模型/);
});

// ---------- 新建任务的校验 ----------

function bareCfg(): Config {
	return {
		workRoot: tmp('cfg'),
		git: GIT,
		dashboard: { host: '127.0.0.1', port: 0 },
		agents: {
			dsh: { install: '', concurrency: 1, maxAttempts: 1, timeoutMinutes: 1, keyFile: '', dailyTokenBudget: 1e6 },
			claude: { ...CLI },
			codex: { ...CLI },
			gemini: { ...CLI },
			'agy-claude': { ...CLI },
		},
		projects: { p: { repo: 'X:\\none', baseBranch: 'main', gates: [] } },
	};
}

test('新建任务的校验：模型名字符、auto 不许选、DSH 不许填强度、agy-claude 只能 Claude、强度按各家可选值', () => {
	const cfg = bareCfg();
	const store = new Store(path.join(cfg.workRoot, 'db.sqlite'));
	const add = (agent: string, model?: string | null, effort?: string | null) => addTask(cfg, store, { project: 'p', title: 't', spec: 's', agent, model, effort });
	const id = add('claude', ' opus ', 'HIGH');
	assert.deepEqual([store.getTask(id)!.model, store.getTask(id)!.effort], ['opus', 'high'], '去空格、强度统一小写');
	assert.match(store.recentEvents(5, id)[0].message, /单独用模型 opus、强度 high/);
	const plain = add('claude');
	assert.deepEqual([store.getTask(plain)!.model, store.getTask(plain)!.effort], [null, null]);
	assert.doesNotMatch(store.recentEvents(5, plain)[0].message, /单独用/, '没选时事件文字和以前一样');
	assert.equal(store.getTask(add('claude', 'default', ''))!.model, null, 'default / 空 = 跟设置一样');
	assert.equal(store.getTask(add('claude', 'claude-fable-5-1[1m]'))!.model, 'claude-fable-5-1[1m]', '方括号写法可以');
	assert.equal(store.getTask(add('codex', 'openai/gpt-6-luna', 'ultra'))!.effort, 'ultra', 'Codex 多两档强度、斜杠写法可以');
	assert.throws(() => add('claude', 'opus; rm -rf /'), /模型名“opus; rm -rf \/”不对/);
	assert.throws(() => add('claude', 'a'.repeat(81)), /不对/);
	assert.throws(() => add('claude', 'opus', 'ultra'), /claude 的思考强度只能是/);
	assert.throws(() => add('auto', 'opus'), /交给“自动”时/);
	assert.throws(() => add('auto', null, 'high'), /交给“自动”时/);
	assert.throws(() => add('dsh', null, 'high'), /dsh 没有思考强度/);
	assert.throws(() => add('dsh', 'deepseek/pro'), /DSH 的模型名/, 'DSH 补丁不认斜杠，提前拒绝');
	assert.equal(store.getTask(add('dsh', 'deepseek-pro'))!.model, 'deepseek-pro');
	assert.throws(() => add('agy-claude', 'gemini-4-neon-high'), /只能选 Claude 模型/);
	assert.equal(store.getTask(add('agy-claude', 'claude-opus-5-5-low'))!.model, 'claude-opus-5-5-low');
	// 以 - 开头的“模型名”会被当成命令行开关的风险：一律拒绝（DSH 那条也一样）
	assert.throws(() => add('claude', '--dangerously-skip-permissions'), /要以字母或数字开头/);
	assert.throws(() => add('codex', '-x'), /要以字母或数字开头/);
	assert.throws(() => add('dsh', '-deepseek'), /要以字母或数字开头/);
	assert.throws(() => add('claude', '[1m]'), /要以字母或数字开头/);
	// Gemini 这家不能选 Claude 模型（反过来的 agy-claude 已经拦了）
	assert.throws(() => add('gemini', 'claude-opus-5-5-high'), /Gemini 这家不能选 Claude 模型/);
	assert.equal(store.getTask(add('gemini', 'gemini-4-neon-high'))!.model, 'gemini-4-neon-high');
	// Antigravity 两家的强度写在模型名里，任务里不单独选
	assert.throws(() => add('gemini', null, 'high'), /gemini 的思考强度写在模型名里/);
	assert.throws(() => add('agy-claude', 'claude-opus-5-5-low', 'max'), /agy-claude 的思考强度写在模型名里/);
	// 强度可选值和设置页共用一份
	assert.deepEqual([effortChoices('dsh'), effortChoices('codex').includes('minimal'), effortChoices('gemini').includes('max')], [[], true, true]);
	assert.deepEqual(checkTaskModel('claude', '', null), { model: null, effort: null });
});

// ---------- 调度流程（假代理，记下每次收到的 model / effort） ----------

async function setupFlow(extra: Partial<Config> = {}) {
	const root = tmp('flow');
	const repo = path.join(root, 'repo');
	fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
	fs.writeFileSync(path.join(repo, 'package.json'), '{"type":"module"}\n');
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
		agents: { dsh: { install: '', concurrency: 2, maxAttempts: 1, timeoutMinutes: 1, keyFile: '', dailyTokenBudget: 1e6 }, claude: { ...CLI }, codex: { ...CLI } },
		projects: { p: { repo, baseBranch: 'main', gates: [gate] } },
		review: { enabled: false, agent: 'claude', fallback: false, scope: 'dsh', maxFixRounds: 0 },
		...extra,
	};
	fs.mkdirSync(cfg.workRoot, { recursive: true });
	const store = new Store(path.join(cfg.workRoot, 'db.sqlite'));
	return { cfg, store };
}

const ok = (finalText = '完成'): AgentRunResult => ({ outcome: 'completed', errorCode: null, errorMessage: null, sessionId: 's', finalText, usage: { tokensIn: 1, tokensOut: 1, tokensCacheRead: 0, tokensCacheWrite: 0 }, violations: [], exitCode: 0 });

type Seen = { agent: string; kind: string; model: string | null | undefined; effort: string | null | undefined };
// 假代理：判断难度 / 复核按说明回答；干活时 good=true 就改对，否则原样交回（验收不过）
function fake(name: string, seen: Seen[], opts: { good?: boolean; result?: () => Partial<AgentRunResult> } = {}): Adapter {
	return {
		name,
		async run(i: AgentRunInput) {
			const kind = i.prompt.includes('判断任务难度') ? 'judge' : i.prompt.includes('代码复核员') ? 'review' : 'work';
			seen.push({ agent: name, kind, model: i.model, effort: i.effort });
			if (kind === 'judge') return ok('```json\n{"agent":"dsh","difficulty":"简单","reason":"小改"}\n```');
			if (kind === 'review') return ok('```json\n{"verdict":"approve","summary":"没问题","issues":[]}\n```');
			if (opts.result) return { ...ok(), ...opts.result() };
			if (opts.good !== false) fs.writeFileSync(path.join(i.worktree, 'src', 'a.js'), 'export const a = 2;\n');
			return ok();
		},
	};
}

test('流程：任务选的模型 / 强度只在干活的那一轮传给代理；没选的任务收到 null', async () => {
	const { cfg, store } = await setupFlow();
	const seen: Seen[] = [];
	const a = addTask(cfg, store, { project: 'p', title: '甲', spec: 's', agent: 'claude', model: 'opus', effort: 'max' });
	const b = addTask(cfg, store, { project: 'p', title: '乙', spec: 's', agent: 'dsh' });
	await new Runner({ cfg, store, adapters: { dsh: fake('dsh', seen), claude: fake('claude', seen) }, log: () => {} }).drain();
	assert.equal(store.getTask(a)!.status, 'passed', store.getTask(a)!.reason ?? '');
	assert.equal(store.getTask(b)!.status, 'passed', store.getTask(b)!.reason ?? '');
	assert.deepEqual(seen.find((s) => s.agent === 'claude'), { agent: 'claude', kind: 'work', model: 'opus', effort: 'max' });
	assert.deepEqual(seen.find((s) => s.agent === 'dsh'), { agent: 'dsh', kind: 'work', model: null, effort: null });
});

test('流程：没过升级给下一家时清掉模型（模型名跟着代理走），事件里写明', async () => {
	const { cfg, store } = await setupFlow();
	const seen: Seen[] = [];
	const id = addTask(cfg, store, { project: 'p', title: '改 a', spec: 's', agent: 'dsh', model: 'deepseek-pro', maxAttempts: 1 });
	await new Runner({ cfg, store, adapters: { dsh: fake('dsh', seen, { good: false }), claude: fake('claude', seen) }, log: () => {} }).drain();
	const t = store.getTask(id)!;
	assert.equal(t.status, 'passed', t.reason ?? '');
	assert.equal(t.agent, 'claude');
	assert.deepEqual([t.model, t.effort], [null, null]);
	assert.deepEqual(seen.map((s) => `${s.agent}:${s.model}`), ['dsh:deepseek-pro', 'claude:null']);
	assert.ok(store.recentEvents(50, id).some((e) => e.kind === 'escalate' && /模型改用 claude 的默认设置/.test(e.message)));
});

test('流程：额度不够转给别家（takeovers）时清掉模型；没选模型的任务事件文字和以前一样', async () => {
	const { cfg, store } = await setupFlow();
	const mk = (model: string | null) => store.createTask({ project: 'p', title: 't', spec: 's', allow: [], readonly: [], agent: 'claude', maxAttempts: 1, model });
	const withModel = mk('opus');
	const plain = mk(null);
	const never: Adapter = { name: 'x', run: async () => { throw new Error('不该运行'); } };
	new Runner({ cfg, store, adapters: { dsh: never, claude: never, codex: never }, log: () => {}, quotaBlock: (a) => (a === 'claude' ? '额度保护' : null) }).takeovers();
	const t = store.getTask(withModel)!;
	assert.deepEqual([t.agent, t.model, t.effort], ['codex', null, null]);
	assert.match(store.recentEvents(5, withModel)[0].message, /改由 codex 接手；模型改用 codex 的默认设置/);
	assert.equal(store.recentEvents(5, plain)[0].message, 'claude 额度保护，改由 codex 接手');
});

test('流程：判断难度、复核（runAux）不传任务的模型；判断完分配时清模型', async () => {
	const { cfg, store } = await setupFlow({ review: { enabled: true, agent: 'claude', fallback: false, scope: 'dsh', maxFixRounds: 0 }, triage: { agent: 'codex', dshFallback: false } });
	const seen: Seen[] = [];
	const adapters = { dsh: fake('dsh', seen), claude: fake('claude', seen), codex: fake('codex', seen) };
	// 复核：DSH 用自己选的模型干活，Claude 复核时收不到这个模型
	const id = addTask(cfg, store, { project: 'p', title: '改 a', spec: 's', agent: 'dsh', model: 'deepseek-pro' });
	await new Runner({ cfg, store, adapters, log: () => {} }).drain();
	assert.equal(store.getTask(id)!.status, 'passed', store.getTask(id)!.reason ?? '');
	assert.deepEqual(seen.map((s) => `${s.agent}:${s.kind}:${s.model}`), ['dsh:work:deepseek-pro', 'claude:review:undefined']);
	// 判断难度：判断者收不到模型；直接在库里塞一个带模型的 auto 任务（正常入口不让），分配后也被清掉
	seen.length = 0;
	const auto = store.createTask({ project: 'p', title: '自动', spec: 's', allow: [], readonly: [], agent: 'auto', maxAttempts: 1, model: 'opus', effort: 'high' });
	await new Runner({ cfg, store, adapters, log: () => {} }).drain();
	const t = store.getTask(auto)!;
	assert.deepEqual(seen.slice(0, 2).map((s) => `${s.agent}:${s.kind}:${s.model}`), ['codex:judge:undefined', 'dsh:work:null']);
	assert.deepEqual([t.agent, t.model, t.effort], ['dsh', null, null]);
});

test('流程：任务选的模型 / 强度不可用时，报错说清楚是“这个任务单独选的”并告诉面板里怎么改回；设置里的模型不可用时照旧', async () => {
	const { cfg, store } = await setupFlow();
	const seen: Seen[] = [];
	const unavailable = () => ({ outcome: 'error' as const, errorCode: 'MODEL_UNAVAILABLE', errorMessage: 'unknown model' });
	const a = addTask(cfg, store, { project: 'p', title: '甲', spec: 's', agent: 'claude', model: 'opus-old' });
	const b = addTask(cfg, store, { project: 'p', title: '乙', spec: 's', agent: 'claude' });
	// 只单独选了强度：也算这个任务自己的选择，不能让人去改“设置”
	const c = addTask(cfg, store, { project: 'p', title: '丙', spec: 's', agent: 'claude', effort: 'max' });
	await new Runner({ cfg, store, adapters: { dsh: fake('dsh', seen), claude: fake('claude', seen, { result: unavailable }) }, log: () => {} }).drain();
	assert.match(store.getTask(a)!.reason ?? '', /这个任务单独选的模型 opus-old 在 claude 不可用/);
	assert.match(store.getTask(a)!.reason ?? '', /改回默认模型再重试/, '告诉用户面板里能点的按钮');
	assert.match(store.getTask(b)!.reason ?? '', /claude 设置的模型不可用/);
	assert.match(store.getTask(c)!.reason ?? '', /这个任务单独选的强度 max 在 claude 不可用/);
	assert.doesNotMatch(store.getTask(c)!.reason ?? '', /在“设置”里换/);
});

test('重试：同一家保留模型；换人清掉；可以重新选；default 改回跟设置一样；新代理不认的强度被拒', async () => {
	const { cfg, store } = await setupFlow();
	const id = addTask(cfg, store, { project: 'p', title: '改 a', spec: 's', agent: 'claude', model: 'opus', effort: 'max' });
	store.updateTask(id, { status: 'needs_human' });
	const again = async (opts: Parameters<typeof retryTask>[3]) => {
		await retryTask(cfg, store, id, opts);
		const t = store.getTask(id)!;
		store.updateTask(id, { status: 'needs_human' });
		return [t.agent, t.model, t.effort];
	};
	assert.deepEqual(await again({}), ['claude', 'opus', 'max'], '同一家：保留');
	assert.deepEqual(await again({ agent: 'codex' }), ['codex', null, null], '换人：清掉');
	assert.match(store.recentEvents(1, id)[0].message, /模型改用 codex 的默认设置/);
	assert.deepEqual(await again({ model: 'gpt-6-luna', effort: 'ultra' }), ['codex', 'gpt-6-luna', 'ultra'], '重新选');
	assert.deepEqual(await again({ agent: 'claude', model: 'sonnet' }), ['claude', 'sonnet', null], '换人同时选新模型');
	assert.deepEqual(await again({ model: 'default' }), ['claude', null, null], 'default = 跟设置一样');
	assert.deepEqual(await again({ model: 'sonnet', effort: 'low' }), ['claude', 'sonnet', 'low']);
	// 面板“改回默认模型再重试”发的是空字符串
	assert.deepEqual(await again({ model: '', effort: '' }), ['claude', null, null], '空字符串 = 改回跟设置一样');
	assert.deepEqual(await again({ model: 'sonnet', effort: 'low' }), ['claude', 'sonnet', 'low']);
	// 被拒：状态、代理、模型、强度都不变，也不多出“重新排队”的事件
	const retries = () => store.recentEvents(200, id).filter((e) => e.kind === 'retry').length;
	const before = retries();
	await assert.rejects(retryTask(cfg, store, id, { agent: 'dsh', effort: 'high' }), /dsh 没有思考强度/);
	const t = store.getTask(id)!;
	assert.deepEqual([t.status, t.agent, t.model, t.effort], ['needs_human', 'claude', 'sonnet', 'low'], '被拒时什么都没改');
	assert.equal(retries(), before, '没有多出重新排队的事件');
});

// ---------- 拆分方案 ----------

test('拆分方案：每项可选模型 / 强度并传给子任务；没写的项和以前一模一样；写错时说清楚第几项', async () => {
	const ok1 = normalizePlan({ items: [{ title: 'a', spec: 'x', agent: 'claude', model: 'opus', effort: 'HIGH' }, { title: 'b', spec: 'y', model: null, effort: '' }] }, ['dsh', 'claude']);
	assert.deepEqual(ok1.items[0], { title: 'a', spec: 'x', allow: [], agent: 'claude', depends_on: [], model: 'opus', effort: 'high' });
	assert.deepEqual(ok1.items[1], { title: 'b', spec: 'y', allow: [], agent: null, depends_on: [] }, '没写模型就没有这两个字段');
	const bad = (it: Record<string, unknown>, re: RegExp) => assert.throws(() => normalizePlan({ items: [{ title: 'a', spec: 'x' }, { title: 'b', spec: 'y', ...it }] }, ['dsh', 'claude']), re);
	bad({ model: 'a b' }, /第 2 项的模型名/);
	bad({ agent: 'dsh', effort: 'high' }, /第 2 项：dsh 没有思考强度/);
	bad({ agent: 'claude', effort: 'ultra' }, /第 2 项：claude 的思考强度/);

	const { cfg, store } = await setupFlow();
	const id = addTask(cfg, store, { project: 'p', title: '大', spec: 's', agent: 'claude', model: 'opus', split: { childAgent: 'dsh' } });
	assert.equal(store.getTask(id)!.model, 'opus', '拆分任务自己的模型给负责拆分的 AI');
	store.updateTask(id, { status: 'planned', plan_json: JSON.stringify({ summary: '', items: [{ title: '一', spec: 'x' }] }) });
	// 用默认代理（dsh）的一项选了强度：批准时按 dsh 检查，报第几项，一个子任务都不建
	assert.throws(() => approvePlan(cfg, store, id, { items: [{ title: '一', spec: 'x' }, { title: '二', spec: 'y', effort: 'high' }] }), /第 2 项：dsh 没有思考强度/);
	assert.equal(store.childrenOf(id).length, 0);
	approvePlan(cfg, store, id, { items: [{ title: '一', spec: 'x', agent: 'claude', model: 'sonnet', effort: 'low' }, { title: '二', spec: 'y', model: 'deepseek-pro' }, { title: '三', spec: 'z' }] });
	const kids = store.childrenOf(id).map((k) => [k.title, k.agent, k.model, k.effort]);
	assert.deepEqual(kids, [
		['一', 'claude', 'sonnet', 'low'],
		['二', 'dsh', 'deepseek-pro', null],
		['三', 'dsh', null, null],
	]);
	// 给拆分 AI 的说明里有这两个字段，并说明一般写 null
	const prompt = planPrompt(store.getTask(id)!, cfg.projects.p, [], { agents: ['dsh', 'claude'] });
	assert.match(prompt, /"model": null, "effort": null/);
	assert.match(prompt, /model \/ effort 是这一项单独用的模型名和思考强度/);
});

test('拆分方案：AI 写得不合规的模型 / 强度只去掉这两个字段并记下原因，整份方案照样可用；default 当没写', () => {
	const dropped: string[] = [];
	const items = [
		{ title: '1', spec: 'x', agent: 'agy-claude', model: 'opus' },
		{ title: '2', spec: 'x', agent: 'dsh', effort: 'high' },
		{ title: '3', spec: 'x', agent: 'claude', effort: 'none' },
		{ title: '4', spec: 'x', agent: 'codex', model: 'Claude Opus' },
		{ title: '5', spec: 'x', effort: 'high' }, // 没写交给谁：按小任务默认代理（这里是 dsh）查
		{ title: '6', spec: 'x', agent: 'claude', model: 'default', effort: 'Default' },
		{ title: '7', spec: 'x', agent: 'claude', model: ' opus ', effort: 'HIGH' }, // 合规的照收
		{ title: '8', spec: 'x', agent: 'codex', model: '--dangerously-skip-permissions' },
	];
	const agents = ['dsh', 'claude', 'codex', 'agy-claude'];
	const p = normalizePlan({ items }, agents, { defaultAgent: 'dsh', dropped });
	assert.equal(p.items.length, 8, '整份方案没有作废');
	for (const i of [0, 1, 2, 3, 4, 5, 7]) assert.ok(!('model' in p.items[i]) && !('effort' in p.items[i]), `第 ${i + 1} 项去掉了模型 / 强度`);
	assert.deepEqual([p.items[6].model, p.items[6].effort], ['opus', 'high']);
	assert.equal(dropped.length, 6, dropped.join('\n'));
	assert.match(dropped[0], /^第 1 项：Claude（Antigravity）只能选 Claude 模型.*已去掉/);
	assert.match(dropped[1], /^第 2 项：dsh 没有思考强度/);
	assert.match(dropped[4], /^第 5 项：dsh 没有思考强度/);
	assert.match(dropped[5], /^第 8 项的模型名/);
	// 小任务默认交给“自动”：AI 给没写代理的项选了模型 → 去掉（还不知道交给谁）
	const d2: string[] = [];
	assert.ok(!('model' in normalizePlan({ items: [{ title: 'a', spec: 'x', model: 'opus' }] }, agents, { defaultAgent: 'auto', dropped: d2 }).items[0]));
	assert.match(d2[0], /交给“自动”时/);
	// 严格（人改过后批准）：照样报错；default 当没写
	assert.throws(() => normalizePlan({ items: [items[1]] }, agents), /第 1 项：dsh 没有思考强度/);
	assert.deepEqual(normalizePlan({ items: [items[5]] }, agents).items[0], { title: '6', spec: 'x', allow: [], agent: 'claude', depends_on: [] }, 'default 不存进方案');
	// 没写交给谁的项：严格检查时要等批准才按默认代理查，这里也不能把 default 原样存进方案（面板会显示成“default（不在列表里）”）
	assert.deepEqual(normalizePlan({ items: [{ title: 'a', spec: 'x', model: 'default', effort: 'default' }] }, agents).items[0], { title: 'a', spec: 'x', allow: [], agent: null, depends_on: [] });
});

test('拆分流程：AI 交来的方案里模型 / 强度写错，方案照样等你批准，原因记成警告；小任务默认“自动”时批准带模型的项整体回滚', async () => {
	const { cfg, store } = await setupFlow();
	const planText = '```json\n' + JSON.stringify({ summary: 's', items: [{ title: '一', spec: 'x', agent: 'dsh', effort: 'high' }, { title: '二', spec: 'y', agent: 'claude', model: 'sonnet' }] }) + '\n```';
	const planner: Adapter = { name: 'claude', run: async () => ok(planText) };
	const id = addTask(cfg, store, { project: 'p', title: '大', spec: 's', agent: 'claude', split: { childAgent: 'dsh' } });
	await new Runner({ cfg, store, adapters: { dsh: planner, claude: planner }, log: () => {} }).drain();
	const t = store.getTask(id)!;
	assert.equal(t.status, 'planned', t.reason ?? '');
	assert.equal(t.attempts, 1, '没有因为模型字段白算一轮');
	const plan = JSON.parse(t.plan_json!);
	assert.deepEqual([plan.items[0].effort, plan.items[1].model], [undefined, 'sonnet']);
	assert.ok(store.recentEvents(50, id).some((e) => e.kind === 'plan' && e.level === 'warn' && /第 1 项：dsh 没有思考强度/.test(e.message)));

	// 小任务默认交给“自动”、人提交的方案里没写代理的第 2 项带了模型：报第 2 项，一个子任务都不建
	const big = addTask(cfg, store, { project: 'p', title: '大2', spec: 's', agent: 'claude', split: { childAgent: 'auto' } });
	store.updateTask(big, { status: 'planned', plan_json: JSON.stringify({ summary: '', items: [{ title: '一', spec: 'x' }] }) });
	assert.throws(() => approvePlan(cfg, store, big, { items: [{ title: '一', spec: 'x' }, { title: '二', spec: 'y', model: 'opus' }] }), /第 2 项：交给“自动”时/);
	assert.equal(store.childrenOf(big).length, 0);
	assert.equal(store.getTask(big)!.status, 'planned');
});

// ---------- 面板接口和页面 ----------

test('面板接口：/api/tasks 读 model / effort 并校验；/api/task/:id/retry 能改模型；面板页面有模型下拉', async (t) => {
	const cfg = bareCfg();
	process.env.DISPATCHER_CONFIG = path.join(cfg.workRoot, 'cfg.json');
	const store = new Store(path.join(cfg.workRoot, 'db.sqlite'));
	const ctx: AppContext = { cfg, store, token: 'tk', startedAt: new Date().toISOString() };
	const server = await startServer(ctx, 0);
	t.after(() => server.close());
	const port = (server.address() as { port: number }).port;
	const post = async (p: string, body: unknown) => {
		const r = await fetch(`http://127.0.0.1:${port}${p}`, { method: 'POST', headers: { 'x-dispatcher-token': 'tk', 'content-type': 'application/json' }, body: JSON.stringify(body) });
		return { status: r.status, body: (await r.json()) as any };
	};
	const r1 = await post('/api/tasks', { project: 'p', title: 't', spec: 's', agent: 'codex', model: 'gpt-6-luna', effort: 'ultra' });
	assert.equal(r1.status, 200, JSON.stringify(r1.body));
	assert.deepEqual([store.getTask(r1.body.id)!.model, store.getTask(r1.body.id)!.effort], ['gpt-6-luna', 'ultra']);
	const r2 = await post('/api/tasks', { project: 'p', title: 't', spec: 's', agent: 'dsh', model: '', effort: '' });
	assert.equal(r2.status, 200);
	assert.equal(store.getTask(r2.body.id)!.model, null, '面板“跟设置一样”传空字符串');
	const r3 = await post('/api/tasks', { project: 'p', title: 't', spec: 's', agent: 'auto', model: 'opus' });
	assert.equal(r3.status, 400);
	assert.match(r3.body.error, /交给“自动”时/);
	store.updateTask(r1.body.id, { status: 'needs_human' });
	const r4 = await post(`/api/task/${r1.body.id}/retry`, { model: 'gpt-6' });
	assert.equal(r4.status, 200, JSON.stringify(r4.body));
	assert.deepEqual([store.getTask(r1.body.id)!.model, store.getTask(r1.body.id)!.effort], ['gpt-6', 'ultra'], '只改模型，强度保留');
	const state = await fetch(`http://127.0.0.1:${port}/api/task/${r1.body.id}`, { headers: { 'x-dispatcher-token': 'tk' } }).then((r) => r.json() as Promise<any>);
	assert.equal(state.task.model, 'gpt-6', '任务详情接口带上模型');
	// 面板“改回默认模型再重试”：发空字符串，同一家、改回跟设置一样
	store.updateTask(r1.body.id, { status: 'needs_human' });
	const r5 = await post(`/api/task/${r1.body.id}/retry`, { model: '', effort: '' });
	assert.equal(r5.status, 200, JSON.stringify(r5.body));
	assert.deepEqual([store.getTask(r1.body.id)!.agent, store.getTask(r1.body.id)!.model, store.getTask(r1.body.id)!.effort], ['codex', null, null]);

	// 页面：新建任务表单有模型 / 强度下拉并随“交给谁”变；拆分方案每项也有；提交时带上
	const ui = (f: string) => fs.readFileSync(path.join(import.meta.dirname, '..', 'ui', f), 'utf8');
	const html = ui('index.html');
	const js = ui('app.js');
	for (const id of ['f-model', 'f-model-custom', 'f-effort', 'f-effort-wrap']) assert.match(html, new RegExp(`id="${id}"`));
	assert.match(js, /model: \$\('f-model'\)\.disabled \? '' : pickedModel\(\$\('f-model'\), \$\('f-model-custom'\)\)/);
	assert.match(js, /for \(const id of \['f-agent', 'f-planner', 'f-split', 'f-model'\]\) \$\(id\)\.addEventListener\('change', syncNewTaskModel\)/);
	assert.match(js, /class="pi-model"/);
	assert.match(js, /\.\.\.planItemModel\(el\)/);
	assert.match(js, /（这个任务单独选的）/);
	assert.match(js, /if \(name === 'new'\) ensureModelLists\(\)\.then\(syncNewTaskModel\)/);
	// 单独选了模型的任务，详情里有“改回默认模型再重试”，发的是空字符串
	assert.match(js, /btn\('retry_default_model', '改回默认模型再重试'\)/);
	assert.match(js, /a === 'retry_default_model'\) r = await act\(\(\) => api\(`\/api\/task\/\$\{id\}\/retry`, \{ model: '', effort: '' \}\)\)/);
	// 前端的强度可选值要和后端一致：Antigravity 两家、DSH 不单独选强度
	assert.match(js, /const TASK_EFFORTS = \{ dsh: \[\], gemini: \[\], 'agy-claude': \[\], codex: \[/);
});

// ---------- 命令行 ----------

test('命令行：add / retry 的 --model --effort、show 的显示；--model 漏写值时报错', () => {
	const cfg = bareCfg();
	const file = path.join(cfg.workRoot, 'dispatcher.config.json');
	fs.writeFileSync(file, JSON.stringify(cfg));
	const env = { ...process.env, DISPATCHER_CONFIG: file };
	delete env.NODE_TEST_CONTEXT;
	const cli = (args: string[]) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(CODE_ROOT, 'src', 'cli.ts'), ...args], { env, encoding: 'utf8' });
	const add = (title: string, extra: string[]) => cli(['add', '--project', 'p', '--title', title, '--spec', 's', ...extra]);
	assert.equal(add('甲', ['--agent', 'claude', '--model', 'opus', '--effort', 'max']).status, 0);
	assert.equal(add('乙', ['--agent', 'claude']).status, 0);
	const noEffort = add('丙', ['--agent', 'dsh', '--effort', 'high']);
	assert.equal(noEffort.status, 1);
	assert.match(noEffort.stderr, /dsh 没有思考强度/);
	// 漏写值：parseArgs 会给 'true'，不能当成模型名存进去
	const missing = add('丁', ['--model', '--agent', 'claude']);
	assert.equal(missing.status, 1);
	assert.match(missing.stderr, /--model 后面要写模型名/);
	const readTasks = () => {
		const s = new Store(path.join(cfg.workRoot, 'dispatcher.db'));
		const out = Object.fromEntries(s.listTasks().map((t) => [t.title, [t.agent, t.model, t.effort, t.status]]));
		s.close();
		return out;
	};
	assert.deepEqual(readTasks(), { 甲: ['claude', 'opus', 'max', 'queued'], 乙: ['claude', null, null, 'queued'] });
	assert.match(cli(['show', '1']).stdout, /模型：opus，强度 max（这个任务单独选的）/);
	assert.doesNotMatch(cli(['show', '2']).stdout, /模型：/, '没选的任务不显示');
	// retry：先把任务放到“需要你处理”
	const s = new Store(path.join(cfg.workRoot, 'dispatcher.db'));
	s.updateTask(1, { status: 'needs_human' });
	s.close();
	const bad = cli(['retry', '1', '--model']);
	assert.equal(bad.status, 1);
	assert.match(bad.stderr, /--model 后面要写模型名/);
	assert.equal(readTasks().甲[3], 'needs_human', '漏写值时没有重新排队');
	assert.equal(cli(['retry', '1', '--model', 'default', '--effort', 'default']).status, 0);
	assert.deepEqual(readTasks().甲, ['claude', null, null, 'queued'], 'default 改回跟设置一样');
});

// ---------- 旧数据库 ----------

test('旧数据库：打开时补上 model / effort 两列，旧任务读出来是 null，照旧能改', () => {
	const file = path.join(tmp('mig'), 'old.db');
	const s1 = new Store(file);
	s1.createTask({ project: 'p', title: '旧', spec: 's', allow: [], readonly: [], agent: 'claude', maxAttempts: 1 });
	s1.db.exec('alter table tasks drop column model');
	s1.db.exec('alter table tasks drop column effort');
	const cols = () => new Set((s1.db.prepare('pragma table_info(tasks)').all() as { name: string }[]).map((c) => c.name));
	assert.ok(!cols().has('model') && !cols().has('effort'), '模拟旧库：两列确实没了');
	s1.close();
	const s2 = new Store(file);
	const t = s2.getTask(1)!;
	assert.deepEqual([t.title, t.model, t.effort], ['旧', null, null]);
	s2.updateTask(1, { model: 'opus', effort: 'high' });
	assert.deepEqual([s2.getTask(1)!.model, s2.getTask(1)!.effort], ['opus', 'high']);
	s2.close();
});

// ---------- 第 5d 步（12-05 用户定“按建议改”）：DeepSeek 的本机工具 ----------

test('DSH 本机工具补丁：每个有白名单的服务 insert 一个 dsh-mcp-client；服务名不合 DSH 规则的、白名单空的不给；带 env', () => {
	const rea = { name: 'rea', command: 'C:\\Program Files\\nodejs\\node.exe', args: ['G:/rea/rea.mjs', 'mcp'], allow: ['list_strings'] };
	assert.equal(mcpPatch([]), '');
	assert.deepEqual(dshMcpGrants([rea, { ...rea, name: 'bad name' }, { ...rea, name: 'x'.repeat(33) }, { ...rea, name: 'empty', allow: [] }]).map((g) => g.name), ['rea']);
	const p = mcpPatch([rea, { name: 'comfyui', command: 'node', allow: ['queue'], env: { COMFY_URL: 'http://127.0.0.1:8188' } }]);
	assert.match(p, /^- insert:\n {4}- id: dispatcher-mcp-rea\n {6}name: "@deepseek-ai\/dsh-mcp-client"\n {6}config:\n {8}serverName: rea\n {8}transport: stdio\n/);
	assert.ok(p.includes('command: "C:\\\\Program Files\\\\nodejs\\\\node.exe"'), '反斜杠转义成两个');
	assert.ok(p.includes(`command: ${JSON.stringify(rea.command)}`), '路径里的反斜杠按 JSON 转义（YAML 双引号串同一套）');
	assert.ok(p.includes('args: ["G:/rea/rea.mjs","mcp"]'));
	assert.ok(p.includes('env: {"COMFY_URL":"http://127.0.0.1:8188"}'));
	assert.equal((p.match(/env:/g) ?? []).length, 1, '没有 env 的不写');
	// 和模型、安全补丁一起写：模型那段在前，安全补丁照旧
	const w = workerPatch('deepseek-pro', 0, false, [rea]);
	assert.match(w, /model: deepseek-pro\n- insert:\n {4}- id: dispatcher-mcp-rea/);
	assert.match(w, /- id: tool-subagent\n {2}disabled: true/);
	assert.equal(workerPatch('deepseek-pro', 0, false, []), workerPatch('deepseek-pro'), '不给本机工具时和以前一样');
});

test('DSH 适配器：授权了本机工具时补丁写进 secrets\\mcp（AI 读不到），带上服务；跑完删掉；没授权照旧', async () => {
	const root = tmp('dshmcp');
	const wt = path.join(root, 'wt');
	fs.mkdirSync(wt);
	const key = path.join(root, 'k.key');
	fs.writeFileSync(key, 'sk-test-0123456789012345678901234567');
	const shared = path.join(root, 'worker.patch.yml');
	fs.writeFileSync(shared, workerPatch('deepseek-flash'));
	const mcpDir = path.join(root, 'secrets', 'mcp');
	const dsh = createDshAdapter({ install: path.join(root, 'dsh'), concurrency: 1, maxAttempts: 1, timeoutMinutes: 1, keyFile: 'k', dailyTokenBudget: 1, model: 'deepseek-flash' }, { keyFile: key, patchFile: shared });
	const rea = { name: 'rea', command: 'node', args: ['rea.mjs', 'mcp'], allow: ['list_strings'] };
	const { calls } = await captureSpawn(async () => {
		await dsh.run(runInput(wt, { home: path.join(root, 'h1'), localTools: [rea], mcpDir, model: 'deepseek-pro' }));
		await dsh.run(runInput(wt, { home: path.join(root, 'h2') }));
		await dsh.run(runInput(wt, { home: path.join(root, 'h3'), localTools: [{ ...rea, name: 'bad name' }], mcpDir }));
	});
	const pf = flag(calls[0].args, '--patch')!;
	assert.equal(path.dirname(pf), mcpDir, '补丁带启动命令，放 secrets\\mcp');
	assert.match(calls[0].patch!, /serverName: rea/);
	// 12-06：挂的是白名单门（node mcp-gate.ts 门配置），不是真正的服务；真正的启动命令和白名单在门配置里
	assert.ok(calls[0].patch!.includes(`command: ${JSON.stringify(process.execPath)}`));
	assert.ok(calls[0].patch!.includes(JSON.stringify(GATE_SCRIPT)));
	assert.ok(!/rea\.mjs/.test(calls[0].patch!), '补丁里没有真正的服务命令');
	const gateFile = path.join(mcpDir, `${path.basename(pf).replace(/\.dsh\.patch\.yml$/, '')}.gate-rea.json`);
	assert.ok(calls[0].patch!.includes(JSON.stringify(gateFile)));
	assert.ok(!fs.existsSync(gateFile), '门配置跑完也删掉');
	assert.match(calls[0].patch!, /model: deepseek-pro/, '任务选的模型照样写进去');
	assert.match(calls[0].patch!, /- id: tool-subagent\n {2}disabled: true/, '安全补丁照旧');
	assert.ok(!fs.existsSync(pf), '跑完删掉');
	assert.deepEqual(fs.readdirSync(mcpDir), []);
	assert.equal(flag(calls[1].args, '--patch'), shared, '没授权：共用补丁');
	assert.equal(flag(calls[2].args, '--patch'), shared, '服务名 DSH 不认的：不挂，也不另写补丁');
});

test('DSH 白名单门的配置：每个服务一份，带真正的启动命令、env、白名单和这一轮的审计范围（含放行）；补丁里只写门', () => {
	const dir = tmp('gatecfg');
	const a = { ...audit(dir), role: 'task' as const, approved: [{ recordId: 3, key: 'k' }] };
	const g = { name: 'rea', label: 'REA', command: 'node', args: ['rea.mjs', 'mcp'], env: { K: 'v' }, allow: ['list_strings'] };
	const { launches, files } = gateLaunches([g, { ...g, name: 'bad name' }], a, dir, 'task-1-x');
	assert.equal(files.length, 1);
	assert.deepEqual(launches.map((l) => [l.name, l.command, l.args, l.allow]), [['rea', process.execPath, ['--disable-warning=ExperimentalWarning', GATE_SCRIPT, files[0]], ['list_strings']]]);
	assert.equal(launches[0].env, undefined, 'env 不进补丁，只在门配置里');
	const c = JSON.parse(fs.readFileSync(files[0], 'utf8'));
	assert.deepEqual(c.grant, g);
	assert.equal(c.audit.worktree, dir);
	assert.equal(c.audit.role, 'task');
	assert.deepEqual(c.audit.approved, [{ recordId: 3, key: 'k' }]);
	assert.ok(!('localTools' in c.audit), '门自己按 grant 补上');
});
