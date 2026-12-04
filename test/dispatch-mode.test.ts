// 带记忆的派单模式需要的几项：运行锁、守卫退出码 75 + regate、按任务关复核、项目只读目录
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { addTask } from '../src/actions.ts';
import type { Adapter, AgentRunInput, AgentRunResult } from '../src/adapters/types.ts';
import { auditShellCommand, auditToolCall } from '../src/audit.ts';
import type { Config } from '../src/config.ts';
import { CODE_ROOT } from '../src/config.ts';
import { Store } from '../src/db.ts';
import { git } from '../src/git.ts';
import { lockFile, pidAlive, tryLock } from '../src/lock.ts';
import { approvePlan } from '../src/plan.ts';
import { firstPrompt, reviewPrompt } from '../src/prompts.ts';
import { Runner } from '../src/runner.ts';

const GIT = process.env.DISPATCHER_GIT ?? (fs.existsSync('C:\\Program Files\\Git\\cmd\\git.exe') ? 'C:\\Program Files\\Git\\cmd\\git.exe' : 'git');
const PASS = { name: '守卫', cmd: 'node -e "process.exit(0)"', timeoutMinutes: 1 };
const HUMAN = { name: '守卫', cmd: 'node -e "process.exit(75)"', timeoutMinutes: 1 };
const BROKEN = { name: '守卫', cmd: 'node -e "process.exit(1)"', timeoutMinutes: 1 };

async function setup(extra: Partial<Config> = {}) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatcher-mode-'));
	const repo = path.join(root, 'repo');
	fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
	fs.writeFileSync(path.join(repo, 'src', 'a.js'), 'export const a = 1;\n');
	await git(GIT, repo, ['init', '-b', 'main']);
	await git(GIT, repo, ['add', '-A']);
	await git(GIT, repo, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'init']);
	await git(GIT, repo, ['config', 'user.name', 'tester']);
	await git(GIT, repo, ['config', 'user.email', 'tester@example.com']);
	const cfg: Config = {
		workRoot: path.join(root, 'work'),
		git: GIT,
		dashboard: { host: '127.0.0.1', port: 0 },
		agents: { dsh: { install: '', concurrency: 2, maxAttempts: 2, timeoutMinutes: 1, keyFile: 'secrets\\deepseek.key', dailyTokenBudget: 1e6 } },
		projects: { p: { repo, baseBranch: 'main', gates: [PASS] } },
		review: { enabled: false, agent: 'claude', fallback: true, scope: 'dsh', maxFixRounds: 1 },
		...extra,
	};
	fs.mkdirSync(cfg.workRoot, { recursive: true });
	const store = new Store(path.join(cfg.workRoot, 'dispatcher.db'));
	return { root, repo, cfg, store };
}

const ok = (finalText: string): AgentRunResult => ({ outcome: 'completed', errorCode: null, errorMessage: null, sessionId: 's', finalText, usage: { tokensIn: 0, tokensOut: 0, tokensCacheRead: 0, tokensCacheWrite: 0 }, violations: [], exitCode: 0 });
const json = (v: unknown) => '```json\n' + JSON.stringify(v) + '\n```';

// 假 AI：干活就改 src/a.js；复核一律通过。记下每次收到的说明和审计上下文
function fake(name: string) {
	const work: AgentRunInput[] = [];
	const reviews: AgentRunInput[] = [];
	const adapter: Adapter = {
		name,
		async run(i) {
			if (i.prompt.includes('代码复核员')) {
				reviews.push(i);
				return ok(json({ verdict: 'approve', summary: '没问题', issues: [] }));
			}
			work.push(i);
			fs.writeFileSync(path.join(i.worktree, 'src', 'a.js'), `export const a = ${work.length + 1};\n`);
			return ok(`${name} 完成`);
		},
	};
	return { adapter, work, reviews };
}

// 用临时配置跑命令行。TEMP / TMP 指到别处：面板版不许工作区放在临时目录里，测试的工作区恰好在系统临时目录下
function cliEnv(root: string, cfg: Config): NodeJS.ProcessEnv {
	const file = path.join(root, 'dispatcher.config.json');
	fs.writeFileSync(file, JSON.stringify(cfg, null, '\t'));
	const fakeTemp = path.join(root, 'fake-temp');
	fs.mkdirSync(fakeTemp, { recursive: true });
	const env: NodeJS.ProcessEnv = { ...process.env, DISPATCHER_CONFIG: file, TEMP: fakeTemp, TMP: fakeTemp };
	delete env.NODE_TEST_CONTEXT;
	return env;
}
const CLI = [`--disable-warning=ExperimentalWarning`, path.join(CODE_ROOT, 'src', 'cli.ts')];
const cli = (env: NodeJS.ProcessEnv, args: string[]) => spawnSync(process.execPath, [...CLI, ...args], { env, encoding: 'utf8', timeout: 60_000 });

async function waitFor(check: () => boolean, ms: number): Promise<boolean> {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (check()) return true;
		await new Promise((r) => setTimeout(r, 200));
	}
	return check();
}

// ---------- 运行锁 ----------

test('运行锁：同时只有一个拿得到；释放后别人能拿；释放时不删别人的锁', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatcher-lock-'));
	const alive = () => true;
	const a = tryLock(dir, 'once', { alive, pid: 111 });
	assert.ok(a.ok);
	const b = tryLock(dir, 'app', { alive, pid: 222 });
	assert.equal(b.ok, false);
	if (!b.ok) assert.deepEqual([b.holder.pid, b.holder.mode], [111, 'once']);
	if (a.ok) a.release();
	assert.equal(fs.existsSync(lockFile(dir)), false);
	const c = tryLock(dir, 'app', { alive, pid: 222 });
	assert.ok(c.ok);
	// a 再释放一次（例如退出时的兜底）不能删掉 c 的锁
	if (a.ok) a.release();
	assert.ok(fs.existsSync(lockFile(dir)), 'a 第二次释放时删掉了 c 的锁');
	assert.equal(JSON.parse(fs.readFileSync(lockFile(dir), 'utf8')).pid, 222);
	if (c.ok) c.release();
	// d 拿着锁时被误判成过期、锁被 e 接管：d 退出释放时不能删掉 e 的锁
	const d = tryLock(dir, 'once', { alive, pid: 333 });
	assert.ok(d.ok);
	const e = tryLock(dir, 'once', { alive: (pid) => pid !== 333, pid: 444 });
	assert.ok(e.ok);
	if (d.ok) d.release();
	assert.ok(fs.existsSync(lockFile(dir)), 'd 释放时删掉了 e 的锁');
	assert.equal(JSON.parse(fs.readFileSync(lockFile(dir), 'utf8')).pid, 444);
});

test('运行锁：持有者已经不在就当过期锁接管；刚建还没写完的锁不动', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatcher-lock-'));
	fs.writeFileSync(lockFile(dir), JSON.stringify({ pid: 111, mode: 'once', started: new Date().toISOString() }));
	const r = tryLock(dir, 'once', { alive: (pid) => pid !== 111, pid: 333 });
	assert.ok(r.ok, '过期锁应被接管');
	assert.equal(JSON.parse(fs.readFileSync(lockFile(dir), 'utf8')).pid, 333);
	// 空文件（别人刚建、还没写进内容）：不到 5 秒不抢
	fs.writeFileSync(lockFile(dir), '');
	assert.equal(tryLock(dir, 'once', { alive: () => false, pid: 444 }).ok, false);
	// 放久了的空文件当过期
	const old = new Date(Date.now() - 60_000);
	fs.utimesSync(lockFile(dir), old, old);
	assert.ok(tryLock(dir, 'once', { alive: () => false, pid: 444 }).ok);
});

test('pidAlive：自己（node）算活着，不存在的编号不算；编号被别的程序复用了也不算', { skip: process.platform !== 'win32' }, () => {
	assert.equal(pidAlive(process.pid), true);
	assert.equal(pidAlive(0), false);
	assert.equal(pidAlive(2_000_000_000), false);
	// 活着的 cmd.exe：相当于调度器崩溃后它的 PID 被别的程序用上了
	const other = spawn('cmd', ['/c', 'ping -n 4 127.0.0.1 >nul'], { stdio: 'ignore', windowsHide: true });
	try {
		assert.equal(pidAlive(other.pid!), false);
	} finally {
		other.kill();
	}
});

test('run --once：别的 run --once 在跑就退出（码 2）；面板版在跑就交给它（码 0）；过期锁照常跑完并释放', async () => {
	const { root, cfg, store } = await setup();
	store.close();
	const env = cliEnv(root, cfg);
	const file = lockFile(cfg.workRoot);
	// 用本测试进程当“活着的持有者”
	fs.writeFileSync(file, JSON.stringify({ pid: process.pid, mode: 'once', started: new Date().toISOString() }));
	let r = cli(env, ['run', '--once']);
	assert.equal(r.status, 2, r.stdout + r.stderr);
	assert.match(r.stdout, /已有 ?run --once.*本次不处理/);
	fs.writeFileSync(file, JSON.stringify({ pid: process.pid, mode: 'app', started: new Date().toISOString() }));
	r = cli(env, ['run', '--once']);
	assert.equal(r.status, 0, r.stdout + r.stderr);
	assert.match(r.stdout, /面板版调度器.*队列由它处理/);
	// 第二个面板版直接拒绝
	r = cli(env, ['run', '--no-tray']);
	assert.equal(r.status, 1);
	assert.match(r.stderr, /已有面板版调度器.*不再启动第二个/);
	// 持有者不在了：照常跑（队列是空的），跑完锁文件删掉
	fs.writeFileSync(file, JSON.stringify({ pid: 2_000_000_000, mode: 'once', started: new Date().toISOString() }));
	r = cli(env, ['run', '--once']);
	assert.equal(r.status, 0, r.stdout + r.stderr);
	assert.match(r.stdout, /可用代理/);
	assert.equal(fs.existsSync(file), false);
});

test('run --once --wait：等前一个 run --once 结束后接着跑', async () => {
	const { root, cfg, store } = await setup();
	store.close();
	const env = cliEnv(root, cfg);
	// 一个 3 秒后退出的 node 进程当持有者（它退出时不会删锁，正好也测了过期锁）
	const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 3000)'], { stdio: 'ignore' });
	fs.writeFileSync(lockFile(cfg.workRoot), JSON.stringify({ pid: holder.pid, mode: 'once', started: new Date().toISOString() }));
	const started = Date.now();
	const r = await new Promise<{ code: number | null; out: string }>((resolve) => {
		const c = spawn(process.execPath, [...CLI, 'run', '--once', '--wait'], { env });
		let out = '';
		c.stdout.on('data', (d) => (out += d));
		c.stderr.on('data', (d) => (out += d));
		c.on('close', (code) => resolve({ code, out }));
	});
	assert.equal(r.code, 0, r.out);
	assert.match(r.out, /等它结束后接着跑/);
	assert.match(r.out, /可用代理/);
	assert.ok(Date.now() - started >= 2500, '应该等到持有者退出');
});

test('面板版：run --once 拿着锁时先开面板、不派发，它结束后才开始', async () => {
	const { root, cfg, store } = await setup();
	// 一个“运行中”的任务代表 run --once 那边正在跑的活：面板一开始派发就会把它标成被中断，所以拿到锁之前必须保持原样
	const busy = addTask(cfg, store, { project: 'p', title: '那边正在跑', spec: 's', agent: 'dsh' });
	store.updateTask(busy, { status: 'running' });
	store.close();
	const status = () => {
		const s = new Store(path.join(cfg.workRoot, 'dispatcher.db'));
		const v = s.getTask(busy)!.status;
		s.close();
		return v;
	};
	const env = cliEnv(root, cfg);
	const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 3000)'], { stdio: 'ignore' });
	fs.writeFileSync(lockFile(cfg.workRoot), JSON.stringify({ pid: holder.pid, mode: 'once', started: new Date().toISOString() }));
	const panel = spawn(process.execPath, [...CLI, 'run', '--no-tray'], { env, stdio: 'ignore' });
	const log = path.join(cfg.workRoot, 'logs', 'dispatcher.log');
	const read = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '');
	try {
		assert.ok(await waitFor(() => /正在处理队列：面板先打开/.test(read()), 20_000), read());
		assert.doesNotMatch(read(), /另一个调度器已结束/);
		// 额度刷新之类在 1～2 秒内就完成了，再等一会儿确认面板确实没开始
		await new Promise((r) => setTimeout(r, 1500));
		assert.equal(status(), 'running', '拿到锁之前不该动那边的任务');
		assert.ok(await waitFor(() => /另一个调度器已结束，开始派发/.test(read()), 20_000), read());
		assert.equal(JSON.parse(fs.readFileSync(lockFile(cfg.workRoot), 'utf8')).mode, 'app');
		assert.ok(await waitFor(() => status() === 'needs_human', 10_000), '拿到锁后照常处理上次中断的任务');
	} finally {
		panel.kill();
		holder.kill();
	}
});

test('Runner.hold：暂停时 tick 不领任务，放开后照常处理', async () => {
	const { cfg, store } = await setup();
	const w = fake('dsh');
	const id = addTask(cfg, store, { project: 'p', title: '改 a', spec: 's', agent: 'dsh' });
	const runner = new Runner({ cfg, store, adapters: { dsh: w.adapter }, log: () => {} });
	runner.hold = true;
	runner.tick();
	assert.equal(runner.active.size, 0);
	assert.equal(store.getTask(id)!.status, 'queued');
	runner.hold = false;
	await runner.drain();
	assert.equal(store.getTask(id)!.status, 'passed');
});

// ---------- 守卫退出码 75 + regate ----------

test('验收守卫退出码 75：直接交给人，不重试、不升级、不交回 AI；其他退出码照常重试', async () => {
	const { cfg, store } = await setup();
	cfg.projects.p.gates = [HUMAN];
	cfg.agents.claude = { enabled: true, concurrency: 1, maxAttempts: 1, timeoutMinutes: 1 };
	const dsh = fake('dsh');
	const claude = fake('claude');
	const id = addTask(cfg, store, { project: 'p', title: '改 a', spec: 's', agent: 'dsh' });
	await new Runner({ cfg, store, adapters: { dsh: dsh.adapter, claude: claude.adapter }, log: () => {} }).drain();
	const t = store.getTask(id)!;
	assert.equal(t.status, 'needs_human');
	assert.equal(t.agent, 'dsh');
	assert.equal(dsh.work.length, 1, '不该交回 DSH 重试');
	assert.equal(claude.work.length, 0, '不该升级给 Claude');
	assert.match(t.reason ?? '', /人工检查.*regate/);
	assert.match(t.last_report ?? '', /退出码 75（要求人工检查）/);
	// 改动留在工作区，没提交
	assert.equal((await git(cfg.git, t.worktree!, ['log', '--format=%s', '-1'])).trim(), 'init');
	assert.match(fs.readFileSync(path.join(t.worktree!, 'src', 'a.js'), 'utf8'), /a = 2/);

	// 对照：普通失败（退出码 1）照旧重试，用完轮次再升级
	cfg.projects.p.gates = [BROKEN];
	const dsh2 = fake('dsh');
	const claude2 = fake('claude');
	const id2 = addTask(cfg, store, { project: 'p', title: '改 a', spec: 's', agent: 'dsh' });
	await new Runner({ cfg, store, adapters: { dsh: dsh2.adapter, claude: claude2.adapter }, log: () => {} }).drain();
	assert.equal(dsh2.work.length, 2);
	assert.equal(claude2.work.length, 1);
	assert.equal(store.getTask(id2)!.status, 'needs_human');
});

test('regate：只重跑验收；仍是 75 就留在“需要你处理”，通过就提交进入待验收；状态不对时拒绝', async () => {
	const { cfg, store } = await setup();
	cfg.projects.p.gates = [HUMAN];
	const dsh = fake('dsh');
	const id = addTask(cfg, store, { project: 'p', title: '改 a', spec: 's', agent: 'dsh' });
	const runner = new Runner({ cfg, store, adapters: { dsh: dsh.adapter }, log: () => {} });
	await runner.drain();
	assert.equal(store.getTask(id)!.status, 'needs_human');

	let msg = await runner.regate(id);
	assert.match(msg, /仍要求人工检查/);
	assert.equal(store.getTask(id)!.status, 'needs_human');
	assert.match(store.getTask(id)!.reason ?? '', /仍要求人工检查/);

	cfg.projects.p.gates = [BROKEN];
	msg = await runner.regate(id);
	assert.match(msg, /重新验收没有通过/);
	assert.equal(store.getTask(id)!.status, 'needs_human');

	cfg.projects.p.gates = [PASS];
	msg = await runner.regate(id);
	assert.match(msg, /重新验收通过/);
	const t = store.getTask(id)!;
	assert.equal(t.status, 'passed');
	assert.match((await git(cfg.git, t.worktree!, ['log', '--format=%s', '-1'])).trim(), /^\[dsh\] #\d+ 改 a/);
	assert.equal(dsh.work.length, 1, 'regate 不该叫 AI');
	await assert.rejects(runner.regate(id), /只有“需要你处理”的任务/);
	await assert.rejects(runner.regate(9999), /找不到任务/);
});

test('regate 命令行：能从命令行跑，通过后进入待验收', async () => {
	const { root, cfg, store } = await setup();
	cfg.projects.p.gates = [HUMAN];
	const id = addTask(cfg, store, { project: 'p', title: '改 a', spec: 's', agent: 'dsh' });
	await new Runner({ cfg, store, adapters: { dsh: fake('dsh').adapter }, log: () => {} }).drain();
	assert.equal(store.getTask(id)!.status, 'needs_human');
	store.close();
	// 复核关着，通过后直接待验收（复核的分支在上面的进程内测试和下面的 no-review 测试里）
	cfg.projects.p.gates = [PASS];
	const r = cli(cliEnv(root, cfg), ['regate', String(id)]);
	assert.equal(r.status, 0, r.stdout + r.stderr);
	assert.match(r.stdout, /重新验收通过/);
	const s2 = new Store(path.join(cfg.workRoot, 'dispatcher.db'));
	assert.equal(s2.getTask(id)!.status, 'passed');
	s2.close();
});

test('合并后复检遇到 75：提示要人确认，不说“让 AI 重做”', async () => {
	const { cfg, store } = await setup();
	const id = addTask(cfg, store, { project: 'p', title: '改 a', spec: 's', agent: 'dsh' });
	await new Runner({ cfg, store, adapters: { dsh: fake('dsh').adapter }, log: () => {} }).drain();
	assert.equal(store.getTask(id)!.status, 'passed');
	cfg.projects.p.gates = [HUMAN];
	const { mergeTask } = await import('../src/merge.ts');
	const m = await mergeTask(cfg, store, id);
	assert.equal(m.ok, false);
	assert.match(m.message, /要求人工确认/);
	assert.doesNotMatch(m.message, /让 AI/);
});

// ---------- 按任务关复核 ----------

test('关了复核的任务验收通过后直接待验收；没关的照常复核', async () => {
	const { cfg, store } = await setup({ review: { enabled: true, agent: 'claude', fallback: false, scope: 'dsh', maxFixRounds: 1 } });
	cfg.agents.claude = { enabled: true, concurrency: 1, maxAttempts: 1, timeoutMinutes: 1 };
	const dsh = fake('dsh');
	const claude = fake('claude');
	const quiet = addTask(cfg, store, { project: 'p', title: '不复核', spec: 's', agent: 'dsh', noReview: true });
	const normal = addTask(cfg, store, { project: 'p', title: '要复核', spec: 's', agent: 'dsh' });
	await new Runner({ cfg, store, adapters: { dsh: dsh.adapter, claude: claude.adapter }, log: () => {} }).drain();
	const q = store.getTask(quiet)!;
	const n = store.getTask(normal)!;
	assert.equal(q.no_review, 1);
	assert.equal(q.status, 'passed');
	assert.equal(q.review, null);
	assert.equal(n.no_review, 0);
	assert.equal(n.status, 'passed');
	assert.equal(JSON.parse(n.review!).by, 'claude');
	assert.equal(claude.reviews.length, 1);
	assert.ok(claude.reviews[0].prompt.includes('要复核'));
});

test('拆分任务关了复核，拆出的子任务也不复核', async () => {
	const { cfg, store } = await setup();
	const id = addTask(cfg, store, { project: 'p', title: '大任务', spec: 's', agent: 'dsh', split: {}, noReview: true });
	store.updateTask(id, { status: 'planned', plan_json: JSON.stringify({ summary: '', items: [{ title: '一', spec: 's' }, { title: '二', spec: 's' }] }) });
	approvePlan(cfg, store, id);
	const kids = store.childrenOf(id);
	assert.equal(kids.length, 2);
	assert.deepEqual(
		kids.map((k) => k.no_review),
		[1, 1],
	);
});

test('add --no-review 从命令行传进来；不写就是要复核', async () => {
	const { root, cfg, store } = await setup();
	store.close();
	const env = cliEnv(root, cfg);
	let r = cli(env, ['add', '--project', 'p', '--title', '甲', '--spec', 's', '--no-review']);
	assert.equal(r.status, 0, r.stdout + r.stderr);
	r = cli(env, ['add', '--project', 'p', '--title', '乙', '--spec', 's']);
	assert.equal(r.status, 0, r.stdout + r.stderr);
	const s2 = new Store(path.join(cfg.workRoot, 'dispatcher.db'));
	const byTitle = Object.fromEntries(s2.listTasks().map((t) => [t.title, t.no_review]));
	s2.close();
	assert.deepEqual(byTitle, { 甲: 1, 乙: 0 });
	r = cli(env, ['show', '1']);
	assert.match(r.stdout, /这个任务不要 AI 复核/);
});

test('旧数据库没有 no_review 列：打开时补上，旧任务默认要复核', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatcher-mig-'));
	const file = path.join(dir, 'old.db');
	const s1 = new Store(file);
	s1.createTask({ project: 'p', title: '旧', spec: 's', allow: [], readonly: [], agent: 'dsh', maxAttempts: 1 });
	s1.db.exec('alter table tasks drop column no_review');
	s1.close();
	const s2 = new Store(file);
	assert.equal(s2.getTask(1)!.no_review, 0);
	s2.close();
});

// ---------- 项目只读目录 ----------

const RO = 'G:\\资料\\只读';
const ctx = { worktree: 'G:\\AgentWork\\wt\\p-1', sensitive: ['G:\\资料\\只读\\.codex', 'G:\\调度器'], allowedRead: [], readOnly: [RO] };

test('只读目录：读放行，写拦下；敏感目录在只读目录里也照样拦', () => {
	assert.equal(auditToolCall('read', { path: `${RO}\\笔记.md` }, ctx).level, 'ok');
	assert.equal(auditToolCall('grep', { path: RO, pattern: 'x' }, ctx).level, 'ok');
	// DSH 的看图工具也是只读（11-30 #22 看只读目录里的效果图被误杀）
	assert.equal(auditToolCall('read_image', { file_path: `${RO}\\效果图\\HC4.png` }, ctx).level, 'ok');
	assert.equal(auditToolCall('write', { file_path: `${RO}\\笔记.md`, content: 'x' }, ctx).level, 'block');
	assert.equal(auditToolCall('edit', { path: `${RO}\\a.txt` }, ctx).level, 'block');
	assert.equal(auditToolCall('read', { path: `${RO}\\.codex\\auth.json` }, ctx).level, 'block');
	assert.equal(auditShellCommand(`Get-Content ${RO}\\笔记.md`, ctx).level, 'ok');
	assert.equal(auditShellCommand(`Set-Content ${RO}\\笔记.md x`, ctx).level, 'block');
	// 读只读目录、输出写到工作区：允许（11-30 试跑时 DeepSeek 用 venv 里的 python 跑测试、把结果存进工作区被误杀）
	assert.equal(auditShellCommand(`type ${RO}\\a.txt > out.txt`, ctx).level, 'ok');
	assert.equal(auditShellCommand(`& '${RO}\\venv\\Scripts\\python.exe' -I -B -m unittest discover -s tests *> '_full_unit.log'`, ctx).level, 'ok');
	assert.equal(auditShellCommand(`& ${RO}\\python.exe -m x 2>&1 > out.txt`, ctx).level, 'ok');
	// 输出写进只读目录：拦（绝对路径、追加、相对路径绕进去都算）
	assert.equal(auditShellCommand(`type out.txt > ${RO}\\a.txt`, ctx).level, 'block');
	assert.equal(auditShellCommand(`echo x >> '${RO}\\a.txt'`, ctx).level, 'block');
	assert.equal(auditShellCommand('echo x > ..\\..\\..\\资料\\只读\\a.txt', ctx).level, 'block');
	// 相对路径要按工作区（不是调度器自己的当前目录）解析：只有从工作区出发，..\shared-ro 才落进只读目录
	const sibling = { ...ctx, readOnly: [RO, 'G:\\AgentWork\\wt\\shared-ro'] };
	assert.equal(auditShellCommand('echo x > ..\\shared-ro\\a.txt', sibling).level, 'block');
	// 写文件的命令分不清写哪个路径：同一分句里碰到只读目录就拦，哪怕看起来是从里面复制出来
	assert.equal(auditShellCommand(`Copy-Item ${RO}\\a.txt .`, ctx).level, 'block');
	assert.equal(auditShellCommand(`Get-Content a.txt | Set-Content ${RO}\\b.txt`, ctx).level, 'block');
	assert.equal(auditShellCommand(`Copy-Item a.txt \`\n  ${RO}\\b.txt`, ctx).level, 'block');
	// 不同分句：先在工作区建文件夹，再运行只读目录里的 python（11-30 试跑 #17 第二次被误杀的原命令）
	const real17 = `$d = Join-Path (Get-Location) '.testtmp'; New-Item -ItemType Directory -Force -Path $d | Out-Null; $env:TEMP = $d; $env:TMP = $d; & '${RO}\\venv\\Scripts\\python.exe' -I -B -X utf8 -m unittest discover -s tests *> '_full_unit2.log'; "exit=$LASTEXITCODE"`;
	assert.equal(auditShellCommand(real17, ctx).level, 'ok');
	assert.equal(auditShellCommand(`Get-Content ${RO}\\a.txt | Set-Content out.txt`, ctx).level, 'ok');
	// 对照：没登记只读目录时，读是“提醒”、写是“拦下”（原来的行为）
	const plain = { ...ctx, readOnly: [] };
	assert.equal(auditToolCall('read', { path: `${RO}\\笔记.md` }, plain).level, 'warn');
	assert.equal(auditShellCommand(`Get-Content ${RO}\\笔记.md`, plain).level, 'warn');
	assert.equal(auditShellCommand(`Copy-Item ${RO}\\笔记.md G:\\别处\\`, plain).level, 'block');
});

test('命令里的路径：带空格的引号路径整段认；路径里的 .md 不算写入；引号里藏重定向照样拦', () => {
	const spaced = { ...ctx, readOnly: ['G:\\Darkest Dungeon Mod Manager\\交接资料'] };
	assert.equal(auditShellCommand('Get-Content "G:\\Darkest Dungeon Mod Manager\\交接资料\\README.md"', spaced).level, 'ok');
	assert.equal(auditShellCommand("Get-Content 'G:\\Darkest Dungeon Mod Manager\\交接资料\\知识\\a.md' -Encoding utf8", spaced).level, 'ok');
	// 同名前缀但不在只读目录里：按工作区外的路径算（读 = 提醒）
	assert.equal(auditShellCommand('Get-Content "G:\\Darkest Dungeon Mod Manager\\暗黑地牢mod管理器\\data\\x.md"', spaced).level, 'warn');
	assert.equal(auditShellCommand('type "G:\\Darkest Dungeon Mod Manager\\交接资料\\a b.txt" > out.txt', spaced).level, 'ok');
	assert.equal(auditShellCommand('type a.txt > "G:\\Darkest Dungeon Mod Manager\\交接资料\\b c.txt"', spaced).level, 'block');
	assert.equal(auditShellCommand('Remove-Item "G:\\Darkest Dungeon Mod Manager\\交接资料\\README.md"', spaced).level, 'block');
	// 引号里夹着 > 的不当成一条路径，重定向照样认出来
	assert.equal(auditShellCommand('cmd /c "C:\\tools\\x.exe > G:\\Darkest Dungeon Mod Manager\\交接资料\\y"', spaced).level, 'block');
	assert.equal(auditShellCommand('Set-Content G:\\别处\\rm\\a.txt x', ctx).level, 'block');
});

test('相对路径的扩展名（.md / .copy）不算写文件命令；真的 md / Remove-Item 照样拦（11-30 #18 第 3 轮误杀）', () => {
	const ro = { ...ctx, readOnly: ['D:\\work\\tools\\venv'] };
	const py = "& 'D:\\work\\tools\\venv\\Scripts\\python.exe' -X utf8 -c ";
	// 原样复现：读工作区里的 .md 报告
	assert.equal(auditShellCommand(py + `"p='docs/reports/白-隐藏问题-20261130.md'; ls=open(p,encoding='utf-8').read().splitlines(); print(len(ls))"`, ro).level, 'ok');
	assert.equal(auditShellCommand(py + `"print(open('a.copy').read())"`, ro).level, 'ok');
	// 真的写入命令和只读目录在同一句：照拦
	assert.equal(auditShellCommand('md D:\\work\\tools\\venv\\x', ro).level, 'block');
	assert.equal(auditShellCommand('Remove-Item D:\\work\\tools\\venv\\x.md', ro).level, 'block');
	assert.equal(auditShellCommand('cmd /c "md D:\\work\\tools\\venv\\y"', ro).level, 'block');
	assert.equal(auditShellCommand(py + '"x" & md D:\\work\\tools\\venv\\z', ro).level, 'block');
});

test('python -c 里的 Python 代码（import copy、shutil.move）不算写文件命令；引号外的写命令照样拦（12-01）', () => {
	const ro = { ...ctx, readOnly: ['D:\\work\\tools\\venv'] };
	const py = "& 'D:\\work\\tools\\venv\\Scripts\\python.exe' -I -B -X utf8 -c ";
	assert.equal(auditShellCommand(py + '"import copy, json; d=copy.deepcopy({}); print(d)"', ro).level, 'ok');
	assert.equal(auditShellCommand(py + "'import copy; print(1)'", ro).level, 'ok');
	assert.equal(auditShellCommand(py + '"import shutil; shutil.move(\'a\', \'out/b\')" > out\\log.txt', ro).level, 'ok');
	// 代码里带 ; 也不会被从引号中间切开、把后半段当成另一句
	assert.equal(auditShellCommand(py + '"x=1; del x; print(2)"', ro).level, 'ok');
	// 引号外面真的写命令 / 重定向进只读目录：照拦
	assert.equal(auditShellCommand(py + '"import copy" ; copy out\\a D:\\work\\tools\\venv\\a', ro).level, 'block');
	assert.equal(auditShellCommand(py + '"print(1)" > D:\\work\\tools\\venv\\x.txt', ro).level, 'block');
	assert.equal(auditShellCommand('cmd /c "copy out\\a D:\\work\\tools\\venv\\a"', ro).level, 'block');
	// 不是 python 的 -c 不受影响
	assert.equal(auditShellCommand('pwsh -c "Copy-Item out\\a D:\\work\\tools\\venv\\a"', ro).level, 'block');
	assert.equal(auditShellCommand('bash -c "rm D:/work/tools/venv/x"', ro).level, 'block');
});

test('只读目录写进给 AI 的规则；没登记时规则不变；审计上下文带上只读目录', async () => {
	const { cfg, store } = await setup();
	const id = addTask(cfg, store, { project: 'p', title: '改 a', spec: 's', agent: 'dsh' });
	const t = store.getTask(id)!;
	const plain = firstPrompt(t, cfg.projects.p, []);
	assert.match(plain, /只在当前目录内读写文件，不要读取当前目录以外的任何文件/);
	cfg.projects.p.readRoots = [RO, 'Y:\\游戏'];
	const p = firstPrompt(t, cfg.projects.p, []);
	assert.match(p, /只在当前目录内写文件。除当前目录外，只可以读取下面这些目录/);
	assert.match(p, /可以运行里面的程序、把输出重定向到当前目录/);
	assert.ok(p.includes(`    - ${RO}`) && p.includes('    - Y:\\游戏'));
	assert.doesNotMatch(p, /不要读取当前目录以外的任何文件/);
	const rv = reviewPrompt(t, cfg.projects.p, [], { worker: 'dsh', diff: '', gateReport: null, workerReport: null });
	assert.match(rv, /不要修改任何文件。\n- 除当前目录外，只可以读取下面这些目录/);

	const w = fake('dsh');
	await new Runner({ cfg, store, adapters: { dsh: w.adapter }, log: () => {} }).drain();
	assert.deepEqual(w.work[0].audit.readOnly, [RO, 'Y:\\游戏']);
	assert.equal(store.getTask(id)!.status, 'passed');
});

test('reject --reason-file：经 bin\dispatch.cmd 也能把多行意见完整存下（11-30 #18 三次驳回都只剩第一句）', { skip: process.platform !== 'win32' }, async () => {
	const { root, cfg, store } = await setup();
	const id = addTask(cfg, store, { project: 'p', title: '改 a', spec: 's', agent: 'dsh' });
	store.updateTask(id, { status: 'passed' });
	store.close();
	const file = path.join(root, '意见.md');
	const text = '第一句。\n\n一、第二段\n- 第三行：带 “引号” 和 & | > 符号\n二、最后一段';
	fs.writeFileSync(file, `\ufeff${text}\r\n`, 'utf8');
	const r = spawnSync('cmd.exe', ['/d', '/c', path.join(CODE_ROOT, 'bin', 'dispatch.cmd'), 'reject', String(id), '--reason-file', file], { env: cliEnv(root, cfg), encoding: 'utf8', timeout: 60_000 });
	assert.equal(r.status, 0, r.stderr);
	const again = new Store(path.join(cfg.workRoot, 'dispatcher.db'));
	const t = again.getTask(id)!;
	assert.equal(t.status, 'rejected');
	assert.equal(t.feedback, text.replace(/\r/g, ''));
	again.close();
});
