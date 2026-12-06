// 12-06 用户要：面板里能从零新建项目（以前只能登记已有的 git 仓库）
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createEmptyProject, emptyProjectProblem } from '../src/actions.ts';
import type { Config } from '../src/config.ts';
import { CODE_ROOT, workPaths } from '../src/config.ts';
import { Store } from '../src/db.ts';
import { startServer } from '../src/server.ts';

const tmp = (tag: string) => fs.mkdtempSync(path.join(os.tmpdir(), `dispatcher-newproj-${tag}-`));

function makeCfg(): Config {
	const root = tmp('work');
	process.env.DISPATCHER_CONFIG = path.join(root, 'cfg.json');
	return {
		workRoot: root,
		git: 'git',
		dashboard: { host: '127.0.0.1', port: 0 },
		agents: { dsh: { install: '', concurrency: 1, maxAttempts: 1, timeoutMinutes: 1, keyFile: 'k', dailyTokenBudget: 1 } },
		projects: {},
	};
}

const g = (cwd: string, ...args: string[]) => {
	const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true });
	assert.equal(r.status, 0, `git ${args.join(' ')} 失败：${r.stderr}`);
	return r.stdout.trim();
};

function assertFreshRepo(dir: string) {
	assert.equal(g(dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
	assert.equal(g(dir, 'rev-list', '--count', 'main'), '1', '只有一次提交');
	assert.deepEqual(g(dir, 'ls-files').split('\n').sort(), ['.gitignore', 'README.md']);
	assert.equal(g(dir, 'status', '--porcelain'), '', '工作区是干净的');
	assert.equal(path.resolve(g(dir, 'rev-parse', '--show-toplevel')).toLowerCase(), path.resolve(dir).toLowerCase(), '自己就是仓库根，不是借了外层的仓库');
}

test('不填位置：建在工作目录的 projects 下，git 初始化 + 第一次提交 + 登记（没有验收命令）并写进配置文件', async () => {
	const cfg = makeCfg();
	const r = await createEmptyProject(cfg, { name: 'alpha' });
	const dir = path.join(workPaths(cfg).projects, 'alpha');
	assert.equal(r.name, 'alpha');
	assert.match(r.message, /已新建项目 alpha/);
	assert.match(r.message, /还没有验收命令/);
	assertFreshRepo(dir);
	assert.deepEqual(cfg.projects.alpha, { repo: path.resolve(dir), baseBranch: 'main', gates: [], protected: [] });
	const saved = JSON.parse(fs.readFileSync(process.env.DISPATCHER_CONFIG!, 'utf8'));
	assert.equal(saved.projects.alpha.repo, path.resolve(dir), '配置文件里也登记了');
	assert.match(fs.readFileSync(path.join(dir, 'README.md'), 'utf8'), /^# alpha/);
});

test('自定义位置：上层文件夹不存在也一起建；已经存在的空文件夹也能用', async () => {
	const cfg = makeCfg();
	const base = tmp('custom');
	const deep = path.join(base, 'a', 'b', 'beta');
	await createEmptyProject(cfg, { name: 'beta', dir: deep });
	assertFreshRepo(deep);
	const empty = path.join(base, 'empty');
	fs.mkdirSync(empty);
	await createEmptyProject(cfg, { name: 'gamma', dir: empty });
	assertFreshRepo(empty);
	assert.deepEqual(Object.keys(cfg.projects).sort(), ['beta', 'gamma']);
});

test('拒绝：名字不合法、重名、相对路径、磁盘根、调度器 / 蜂窝目录、和已登记项目重叠、非空文件夹、是文件、在别的仓库里；被拒时什么都不建', async () => {
	const cfg = makeCfg();
	const hive = tmp('hive');
	cfg.team = { root: hive };
	const base = tmp('reject');
	const existing = path.join(base, 'existing');
	fs.mkdirSync(existing);
	g(existing, 'init', '-q', '-b', 'main');
	cfg.projects.old = { repo: existing, baseBranch: 'main', gates: [] };
	const full = path.join(base, 'full');
	fs.mkdirSync(full);
	fs.writeFileSync(path.join(full, 'keep.txt'), '用户的文件');
	const file = path.join(base, 'afile');
	fs.writeFileSync(file, 'x');
	const outerRepo = path.join(base, 'outer');
	fs.mkdirSync(outerRepo);
	g(outerRepo, 'init', '-q');

	const ok = path.join(base, 'fine');
	const cases: [string, string, RegExp][] = [
		['', ok, /项目名只能用/],
		['..', ok, /项目名只能用/],
		['.hidden', ok, /项目名只能用/],
		['a b', ok, /项目名只能用/],
		['name.', ok, /项目名只能用/],
		['中文', ok, /项目名只能用/],
		['x'.repeat(65), ok, /项目名只能用/],
		['a/b', ok, /项目名只能用/],
		['CON', ok, /Windows 保留/],
		['nul.txt', ok, /Windows 保留/],
		['old', ok, /已经有叫 old 的项目/],
		['p1', 'relative\\dir', /完整路径/],
		['p2', path.parse(base).root, /磁盘根目录/],
		['p3', path.join(cfg.workRoot, 'wt', 'x'), /调度器的工作目录/],
		['p4', cfg.workRoot, /调度器的工作目录/],
		['p5', workPaths(cfg).projects, /projects 文件夹本身/],
		['p6', path.join(CODE_ROOT, 'sub'), /调度器自己的代码/],
		['p7', path.join(hive, 'x'), /蜂窝目录/],
		['p8', path.join(existing, 'inner'), /和已登记的项目 old/],
		['p9', base, /和已登记的项目 old/],
		['p10', full, /已经存在而且里面有东西/],
		['p11', file, /是一个文件/],
		['p12', path.join(outerRepo, 'sub', 'deeper'), /在另一个 git 仓库里面/],
	];
	for (const [name, dir, re] of cases) {
		const before = fs.existsSync(dir);
		await assert.rejects(createEmptyProject(cfg, { name, dir }), re, `名字 ${JSON.stringify(name)}、位置 ${dir} 应被拒绝`);
		assert.equal(emptyProjectProblem(cfg, name, dir) !== null, true);
		assert.equal(fs.existsSync(dir), before, `被拒时不能建出 ${dir}`);
	}
	assert.deepEqual(Object.keys(cfg.projects), ['old'], '一个都没登记');
	assert.equal(fs.readFileSync(path.join(full, 'keep.txt'), 'utf8'), '用户的文件', '非空文件夹里的东西没被碰');
	assert.ok(!fs.existsSync(path.join(full, '.git')));
	assert.ok(!fs.existsSync(path.join(outerRepo, 'sub')));
	assert.equal(emptyProjectProblem(cfg, 'fine', ok), null, '对照：正常的名字和位置不报问题');
});

// 12-06 独立复核查出的三类绕过 / 卡死
test('盘符不存在：很快报错，不会卡死（以前往上找已存在的文件夹会在根目录死循环）', { timeout: 15_000 }, async () => {
	const cfg = makeCfg();
	const letter = 'QRSTUVWXYZJKLMNOP'.split('').find((l) => !fs.existsSync(`${l}:\\`));
	if (!letter) return; // 这台电脑这些盘都有，测不了
	const t0 = Date.now();
	assert.match(emptyProjectProblem(cfg, 'nodrive', `${letter}:\\code\\x`) ?? '', /这个盘不存在/);
	await assert.rejects(createEmptyProject(cfg, { name: 'nodrive', dir: `${letter}:\\a\\b` }), /这个盘不存在/);
	assert.ok(Date.now() - t0 < 5000, '要很快返回');
	assert.deepEqual(cfg.projects, {});
});

test('网络路径、\\\\?\\ 和 \\\\.\\ 前缀一律不收（以前能绕过工作目录 / 蜂窝目录检查）', { timeout: 15_000 }, () => {
	const cfg = makeCfg();
	const logs = path.join(cfg.workRoot, 'logs', 'x');
	for (const dir of ['\\\\nosuchhost\\share\\x', `\\\\?\\${logs}`, `\\\\.\\${logs}`, `\\\\?\\${workPaths(cfg).projects}`, 'C:relative', '/no-drive/x']) {
		assert.match(emptyProjectProblem(cfg, 'pfx', dir) ?? '', /带盘符的完整路径/, dir);
	}
	assert.ok(!fs.existsSync(path.join(cfg.workRoot, 'logs')), '什么都没建');
});

test('换写法也绕不过：工作目录下以“..”开头的文件夹名、指向工作目录 / 蜂窝目录的联接点、8.3 短名', { timeout: 30_000 }, () => {
	const cfg = makeCfg();
	const hive = tmp('hive2');
	cfg.team = { root: hive };
	assert.match(emptyProjectProblem(cfg, 'dots', path.join(cfg.workRoot, '..x')) ?? '', /调度器的工作目录/);
	assert.match(emptyProjectProblem(cfg, 'dots', path.join(hive, '..y')) ?? '', /蜂窝目录/);
	// 联接点（Windows 不要管理员就能建）：外面的路径实际指进工作目录 / 蜂窝目录
	const outside = tmp('junction');
	fs.mkdirSync(path.join(cfg.workRoot, 'logs'));
	fs.symlinkSync(cfg.workRoot, path.join(outside, 'jw'), 'junction');
	fs.symlinkSync(hive, path.join(outside, 'jh'), 'junction');
	assert.match(emptyProjectProblem(cfg, 'jn', path.join(outside, 'jw', 'logs', 'x')) ?? '', /调度器的工作目录/);
	assert.match(emptyProjectProblem(cfg, 'jn', path.join(outside, 'jh', 'x')) ?? '', /蜂窝目录/);
	assert.equal(emptyProjectProblem(cfg, 'jn', path.join(outside, 'jw', 'projects', 'ok')), null, '对照：联接点指进 projects 下面是可以的');
	// 8.3 短名：这块盘关了短名就测不了
	const r = spawnSync('powershell', ['-NoProfile', '-Command', `(New-Object -ComObject Scripting.FileSystemObject).GetFolder('${cfg.workRoot}').ShortPath`], { encoding: 'utf8', windowsHide: true });
	const short = r.stdout.trim();
	if (r.status === 0 && short && short.toLowerCase() !== cfg.workRoot.toLowerCase()) {
		assert.match(emptyProjectProblem(cfg, 'sn', path.join(short, 'logs', 'x')) ?? '', /调度器的工作目录/, `短名 ${short}`);
	}
	// 临时文件夹多半没有短名（这台电脑 C 盘新建的文件夹没有）；Program Files 装系统时就有 PROGRA~1，用它当蜂窝目录只做检查、不写入
	const pf = 'C:\\Program Files';
	if (fs.existsSync('C:\\PROGRA~1') && fs.realpathSync.native('C:\\PROGRA~1').toLowerCase() === pf.toLowerCase()) {
		const c2 = makeCfg();
		c2.team = { root: pf };
		assert.match(emptyProjectProblem(c2, 'sn', 'C:\\PROGRA~1\\new-x') ?? '', /蜂窝目录/, '8.3 短名写法也要被拦下');
	}
});

test('git 失败：没有登记，只收拾这次建的东西（新建的上层文件夹整个删掉，原来就有的空文件夹保留、恢复成空的）', async () => {
	const cfg = makeCfg();
	cfg.git = path.join(tmp('nogit'), 'no-such-git.exe');
	const base = tmp('fail');
	const top = path.join(base, 'new-top');
	await assert.rejects(createEmptyProject(cfg, { name: 'f1', dir: path.join(top, 'mid', 'f1') }), /新建项目失败（没有登记）/);
	assert.ok(!fs.existsSync(top), '这次新建的最上层文件夹被收拾掉了');
	assert.ok(fs.existsSync(base), '原来就有的上层没动');
	const empty = path.join(base, 'was-empty');
	fs.mkdirSync(empty);
	await assert.rejects(createEmptyProject(cfg, { name: 'f2', dir: empty }), /新建项目失败/);
	assert.ok(fs.existsSync(empty), '原来就有的空文件夹保留');
	assert.deepEqual(fs.readdirSync(empty), [], '恢复成空的');
	assert.deepEqual(cfg.projects, {});
});

function request(port: number, p: string, opts: { method?: string; token?: boolean; body?: unknown } = {}) {
	return new Promise<{ status: number; body: any }>((resolve, reject) => {
		const data = opts.body === undefined ? undefined : JSON.stringify(opts.body);
		const req = http.request(
			{
				host: '127.0.0.1',
				port,
				path: p,
				method: opts.method ?? 'GET',
				headers: { host: `127.0.0.1:${port}`, ...(data ? { 'content-type': 'application/json' } : {}), ...(opts.token === false ? {} : { 'x-dispatcher-token': 'tk' }) },
			},
			(res) => {
				let s = '';
				res.on('data', (c) => (s += c));
				res.on('end', () => {
					let body: any = s;
					try {
						body = JSON.parse(s);
					} catch {}
					resolve({ status: res.statusCode ?? 0, body });
				});
			},
		);
		req.on('error', reject);
		if (data) req.write(data);
		req.end();
	});
}

test('面板接口 /api/projects/new：要口令；建好马上出现在项目列表里；出错把原因带回面板', async (t) => {
	const cfg = makeCfg();
	const store = new Store(path.join(cfg.workRoot, 'db.sqlite'));
	const server = await startServer({ cfg, store, token: 'tk', startedAt: new Date().toISOString() }, 0);
	t.after(() => {
		server.close();
		store.db.close();
	});
	const port = (server.address() as { port: number }).port;
	const noTok = await request(port, '/api/projects/new', { method: 'POST', token: false, body: { name: 'web1' } });
	assert.ok(noTok.status === 401 || noTok.status === 403, `没口令应被拒，实际 ${noTok.status}`);
	assert.ok(!fs.existsSync(path.join(workPaths(cfg).projects, 'web1')), '没口令时什么都没建');
	const r = await request(port, '/api/projects/new', { method: 'POST', body: { name: 'web1' } });
	assert.equal(r.status, 200, JSON.stringify(r.body));
	assert.equal(r.body.name, 'web1');
	assertFreshRepo(path.join(workPaths(cfg).projects, 'web1'));
	const st = await request(port, '/api/state');
	assert.ok(st.body.projects.includes('web1'), '状态接口的项目列表里有它（下拉框马上能选）');
	const bad = await request(port, '/api/projects/new', { method: 'POST', body: { name: 'web1' } });
	assert.ok(bad.status >= 400, '重名要报错');
	assert.match(JSON.stringify(bad.body), /已经有叫 web1 的项目/);
});

test('面板：设置页、新建任务、建工作组三处都有新建入口；Gemini 说明不再写“联网搜索、子代理一用就终止”', () => {
	const ui = path.join(import.meta.dirname, '..', 'ui');
	const app = fs.readFileSync(path.join(ui, 'app.js'), 'utf8');
	const html = fs.readFileSync(path.join(ui, 'index.html'), 'utf8');
	const help = fs.readFileSync(path.join(ui, 'help.html'), 'utf8');
	assert.match(html, /id="f-newProject"/);
	// 按钮放在 label 里时 label 要用 for 指向下拉框，否则点“项目”两个字也会弹出新建框
	assert.match(html, /<label for="f-project">项目 <button[^>]*id="f-newProject"/);
	assert.match(app, /h\('label', \{ for: 'tm-project' \}, '项目 ', newProj, project\)/);
	assert.match(app, /h\('select', \{ id: 'tm-project' \}/);
	assert.match(app, /\$\('f-newProject'\)\.addEventListener/);
	assert.match(app, /id="newProject"/);
	assert.match(app, /\$\('newProject'\)\.onclick/);
	assert.equal((app.match(/quickNewProject\(\)/g) ?? []).length, 3, '定义一处 + 两个表单各调用一处');
	assert.ok(app.includes("'/api/projects/new'"));
	assert.ok(!app.includes('联网搜索、浏览器、子代理等工具一用就终止'));
	assert.match(app, /勾“联网查资料”才能用/);
	assert.match(help, /新建空项目/);
});
