// 第 2b 步挑错后补的测试（权限、代跑、验收、面板接口、命令行）：每项对应修正结果.md 里的编号。
// 代跑一律用假执行器；只有“程序名解析”那一项真的运行一次 git --version（不装东西、不联网），用来确认隔间里的同名脚本不会被执行
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CODE_ROOT, workPaths } from '../src/config.ts';
import { Store } from '../src/db.ts';
import { startServer } from '../src/server.ts';
import { decideAsUser, pendingDetail, teamView } from '../src/team/api.ts';
import { createTeam } from '../src/team/create.ts';
import { teamPreGate } from '../src/team/gates.ts';
import { checkOutsidePath, checkRunCommand, checkToolsDir, cmdWarnings, decideRequest, installPreflight, judgeRequest, PermError, realPermExec, resolveProgram, safeReadRoots, USER_REQUEST_TTL_MS, userDecide } from '../src/team/perms.ts';
import type { PermExec } from '../src/team/perms.ts';
import { getMember, getMessage, insertMessage, membersOf, messagesOf, teamTasks, updateMember } from '../src/team/store.ts';
import type { TeamFixture } from './team-helpers.ts';
import { beat, drop, GIT, openWindow, readReply, runHive, setupEnv, teamTask, trackTemp } from './team-helpers.ts';
import { draft, fakeExec, fastTeam, leadRunner, until } from './team-lead-helpers.ts';

async function ready(exec: PermExec = fakeExec()) {
	const env = await setupEnv();
	fastTeam(env);
	const { runner } = leadRunner(env, {}, { permExec: exec });
	const hub = runner.team;
	const { teamId, dir } = await createTeam(env.cfg, env.store, { project: 'p', title: '挑错', goal: 'g', leader: { agent: 'dsh' }, members: [{ agent: 'dsh' }] });
	const seats = membersOf(env.store, teamId);
	const lead = seats.find((m) => m.role === 'leader')!;
	const m1 = seats.find((m) => m.idx === 1)!;
	const tid = await teamTask(env, { teamId } as TeamFixture, m1, { status: 'running', allow: ['src/**'] });
	updateMember(env.store, m1.id, { current_task_id: tid });
	openWindow(env, m1);
	openWindow(env, lead);
	beat(m1);
	beat(lead);
	return { env, hub, runner, exec, teamId, dir, lead, m1: getMember(env.store, m1.id)!, tid };
}

const lastRequest = (env: Awaited<ReturnType<typeof setupEnv>>, teamId: number) => messagesOf(env.store, teamId).filter((m) => m.kind === 'request').pop()!;
const v2 = (dir: string, cid: string) => {
	const name = `re-${cid}-v2.json`;
	for (const sub of ['inbox', path.join('inbox', 'read')]) {
		const f = path.join(dir, '.hive', sub, name);
		if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8'));
	}
	return null;
};
const level1 = (env: Awaited<ReturnType<typeof setupEnv>>, teamId: number, tid: number, data: Record<string, unknown>, cid = `1700000000000-l${Math.floor(Math.random() * 1e6)}`) =>
	insertMessage(env.store, teamId, { client_id: cid, src: 'member:1', dst: 'leader', kind: 'request', state: 'pending', level: 1, task_id: tid, data, plain: '【权限】', body: '理由', created_at: new Date().toISOString() });
const level2 = (env: Awaited<ReturnType<typeof setupEnv>>, teamId: number, tid: number | null, data: Record<string, unknown>, at = new Date().toISOString(), cid = `1700000000000-u${Math.floor(Math.random() * 1e6)}`) =>
	insertMessage(env.store, teamId, { client_id: cid, src: 'member:1', dst: 'user', kind: 'request', state: 'pending', level: 2, task_id: tid, data, plain: '【等你批】', body: '理由', created_at: at });
const gate = async (env: Awaited<ReturnType<typeof setupEnv>>, tid: number) => {
	const g = await teamPreGate(env.cfg, env.store, env.store.getTask(tid)!, new Date().toISOString());
	return Object.fromEntries(g.extra.map((x) => [x.name, x]));
};

test('挑错 测试1：装了组长钩子以后，组员发 decide / answer / add / tell / status 一律回 NOT_LEADER，不批自己的申请、不往任务池塞活', async () => {
	const { env, hub, teamId, lead, m1, tid } = await ready();
	const r = await runHive(m1.dir, ['request', '--kind', 'files', '--paths', 'test/new.test.js', '--wait', '1', '--file', draft(m1.dir, 'w.md', '要加测试')], hub);
	assert.equal(r.code, 2, r.out);
	const req = lastRequest(env, teamId);
	const allow = env.store.getTask(tid)!.allow;
	const pool = teamTasks(env.store, teamId).length;
	const tries: [string, Record<string, unknown>][] = [
		['decide', { args: { pos: [`R${req.id}`, '批准'] } }],
		['answer', { args: { pos: [`R${req.id}`] }, body: '批准' }],
		['add', { body: '## 新活\n标题：偷偷加的活\n范围：src/**' }],
		['tell', { args: { to: '1' }, body: '你可以随便改' }],
		['status', {}],
	];
	for (const [i, [cmd, extra]] of tries.entries()) drop(m1, `1700000000000-x${i}`, { cmd, ...extra });
	hub.scanOnce();
	for (const [i, [cmd]] of tries.entries()) {
		const rep = readReply(m1, `1700000000000-x${i}`);
		assert.equal(rep?.code, 'NOT_LEADER', `${cmd}：${JSON.stringify(rep)}`);
	}
	assert.equal(getMessage(env.store, req.id)!.state, 'pending', '申请没被组员自己批掉');
	assert.deepEqual(env.store.getTask(tid)!.allow, allow, 'allow 没变');
	assert.equal(teamTasks(env.store, teamId).length, pool, '任务池没多活');
	// 对照：同一封 decide 由组长发就生效（说明钩子是装上的，上面不是因为“不支持”才拒绝）
	drop(lead, '1700000000000-lead', { cmd: 'decide', args: { pos: [`R${req.id}`, '批准'] } });
	hub.scanOnce();
	assert.equal(readReply(lead, '1700000000000-lead')?.ok, true);
	assert.equal(getMessage(env.store, req.id)!.state, 'granted');
});

test('挑错 测试11：24 小时过期只针对 2 级；1 级的旧申请、刚提的 2 级申请都不动', async () => {
	const { env, hub, teamId, tid } = await ready();
	const old = new Date(Date.now() - USER_REQUEST_TTL_MS - 60_000).toISOString();
	const oldL1 = insertMessage(env.store, teamId, { client_id: '1700000000000-o1', src: 'member:1', dst: 'leader', kind: 'request', state: 'pending', level: 1, task_id: tid, data: { kind: 'files', paths: ['test/a.js'] }, plain: '旧的 1 级', created_at: old });
	const fresh = level2(env, teamId, tid, { kind: 'net', paths: [], cmd: 'curl.exe x' });
	const oldL2 = level2(env, teamId, tid, { kind: 'net', paths: [], cmd: 'curl.exe y' }, old);
	hub.scanOnce();
	assert.equal(getMessage(env.store, oldL1)!.state, 'pending');
	assert.equal(getMessage(env.store, fresh)!.state, 'pending');
	assert.equal(getMessage(env.store, oldL2)!.state, 'expired');
});

test('挑错 安全3：读项目外目录只认存在的盘符完整路径，按真实位置查（目录联接指向凭据目录 → 不能申请）；每轮开工再查一遍', async () => {
	const env = await setupEnv();
	const ok = path.join(env.root, '资料');
	fs.mkdirSync(ok);
	const secrets = workPaths(env.cfg).secrets;
	fs.mkdirSync(secrets, { recursive: true });
	const link = path.join(env.root, '看着无害');
	fs.symlinkSync(secrets, link, 'junction');
	const bad = (p: string) => {
		const c = checkOutsidePath(env.cfg, p);
		return c.ok ? 'ok' : c.level;
	};
	assert.equal(bad(ok), 'ok');
	assert.equal(bad(link), 'deny', '联接指向凭据目录');
	assert.equal(bad(secrets), 'deny');
	assert.equal(bad(path.join(CODE_ROOT, 'src')), 'deny');
	for (const p of [`\\\\?\\${ok}`, '\\\\server\\share\\x', '//server/share', 'C:资料', '资料', `${ok}:流`, `${ok}.`, `${ok}\\sub \\x`, path.join(env.root, '不存在')]) assert.equal(bad(p), 'bad', p);
	assert.deepEqual(safeReadRoots(env.cfg, [ok, link, '资料']), [fs.realpathSync.native(ok)], '每轮开工：不合格的只读目录去掉');
	const seat = { dir: path.join(env.root, '隔间') };
	assert.equal(judgeRequest(env.cfg, undefined, null, seat, 'outside', [link]).level, 'deny');
	assert.equal(judgeRequest(env.cfg, undefined, null, seat, 'outside', []).level, 'bad');
	// 安全4：会碰到交接文档的目录 / 包管理器配置 → 2 级
	assert.equal(judgeRequest(env.cfg, undefined, { allow: ['**'] }, seat, 'files', ['docs/']).level, 2);
	assert.equal(judgeRequest(env.cfg, undefined, { allow: ['**'] }, seat, 'files', ['.npmrc']).level, 2);
	assert.equal(judgeRequest(env.cfg, undefined, { allow: ['**'] }, seat, 'files', ['sub/.yarnrc.yml']).level, 2);
});

test('挑错 安全10：批准时只放开写法合规的路径（旧数据里的相对路径 / 跳出项目的路径批了也不放开）', async () => {
	const { env, teamId, m1, tid } = await ready();
	const allow = env.store.getTask(tid)!.allow;
	const r1 = level1(env, teamId, tid, { kind: 'files', paths: ['../外面.txt'] });
	decideRequest(env.store, env.cfg, { teamId, msgId: r1, decision: 'grant', by: 'leader', at: new Date().toISOString() });
	assert.match(String(getMessage(env.store, r1)!.reply?.text), /没有放开任何东西/);
	assert.deepEqual(env.store.getTask(tid)!.allow, allow);
	const r2 = level2(env, teamId, tid, { kind: 'outside', paths: ['资料'] });
	userDecide(env.store, env.cfg, teamId, r2, 'grant', undefined);
	assert.match(String(getMessage(env.store, r2)!.reply?.text), /没有放开任何东西/);
	assert.deepEqual(getMember(env.store, m1.id)!.read_roots, []);
	const dir = path.join(env.root, '参考资料');
	fs.mkdirSync(dir);
	const r3 = level2(env, teamId, tid, { kind: 'outside', paths: [dir] });
	userDecide(env.store, env.cfg, teamId, r3, 'grant', undefined);
	assert.deepEqual(getMember(env.store, m1.id)!.read_roots, [fs.realpathSync.native(dir)]);
});

test('挑错 正确性10 / 安全11：在面板 / 命令行进程里批（不知道中转的运行状态）也按数据库判断座位在不在跑；同一个申请第二个连接再批会被拒', async () => {
	const { env, teamId, m1, tid } = await ready();
	updateMember(env.store, m1.id, { state: 'waiting_perm' });
	const r1 = level1(env, teamId, tid, { kind: 'files', paths: ['test/a.js'] });
	userDecide(env.store, env.cfg, teamId, r1, 'grant', undefined);
	assert.equal(getMember(env.store, m1.id)!.state, 'working', '这一轮还在跑：回到“在干活”');
	updateMember(env.store, m1.id, { state: 'waiting_perm', run_ended_at: new Date(Date.now() + 1000).toISOString() });
	const r2 = level1(env, teamId, tid, { kind: 'files', paths: ['test/b.js'] });
	userDecide(env.store, env.cfg, teamId, r2, 'deny', '不要');
	assert.equal(getMember(env.store, m1.id)!.state, 'idle', '这一轮结束了：空闲');
	// 两个连接（面板和命令行）先后批同一个
	const r3 = level2(env, teamId, tid, { kind: 'outside', paths: [env.root] });
	const other = new Store(path.join(env.cfg.workRoot, 'db.sqlite'));
	try {
		userDecide(other, env.cfg, teamId, r3, 'deny', undefined);
		assert.throws(() => userDecide(env.store, env.cfg, teamId, r3, 'grant', undefined), (e: unknown) => e instanceof PermError && /已经处理过/.test(e.message));
	} finally {
		other.close();
	}
	assert.equal(getMessage(env.store, r3)!.state, 'denied');
	assert.equal(messagesOf(env.store, teamId).filter((m) => m.kind === 'decision' && m.ref_id === r3).length, 1, '组聊只记一条');
});

test('挑错 安全1：代跑命令只认程序名（不能写路径），按 PATH 解析成绝对路径，跳过当前文件夹和隔间里的 PATH 项', async () => {
	assert.notEqual(checkRunCommand('.\\pnpm add x'), null);
	assert.notEqual(checkRunCommand('C:\\x\\pnpm.cmd add x'), null);
	assert.notEqual(checkRunCommand('"C:\\Program Files\\x\\pnpm" add x'), null);
	assert.notEqual(checkRunCommand('sub/pnpm add x'), null);
	assert.equal(checkRunCommand('"pnpm" add x'), null);
	assert.equal(checkRunCommand('curl.exe -O https://example.com/a.zip'), null);
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-fix-'));
	trackTemp(root);
	const cell = path.join(root, '隔间');
	const bin = path.join(root, 'bin');
	fs.mkdirSync(path.join(cell, 'tools'), { recursive: true });
	fs.mkdirSync(bin);
	fs.writeFileSync(path.join(cell, 'pnpm.cmd'), '@echo 坏的\n');
	fs.writeFileSync(path.join(cell, 'tools', 'pnpm.cmd'), '@echo 坏的\n');
	fs.writeFileSync(path.join(bin, 'pnpm.cmd'), '@echo 好的\n');
	const env = { PATH: `.;tools;${path.join(cell, 'tools')};${bin}`, PATHEXT: '.EXE;.CMD' };
	assert.equal(resolveProgram('pnpm', env, cell), path.join(bin, 'pnpm.cmd'));
	assert.equal(resolveProgram('pnpm', { PATH: `.;${path.join(cell, 'tools')}` }, cell), null);
	assert.equal(resolveProgram('.\\pnpm', env, cell), null);
	// 真的跑一次（git --version：不装东西、不联网）：隔间里放了同名的 git.cmd，运行的是 PATH 里真正的 git
	if (resolveProgram('git', process.env, cell)) {
		const mark = path.join(root, '被执行了.txt');
		fs.writeFileSync(path.join(cell, 'git.cmd'), `@echo hijacked> "${mark}"\n`);
		fs.writeFileSync(path.join(cell, 'git.bat'), `@echo hijacked> "${mark}"\n`);
		const r = await realPermExec('git --version', cell);
		assert.equal(r.ok, true, r.output);
		assert.match(r.output, /git version/);
		assert.equal(fs.existsSync(mark), false, '隔间里的同名脚本没被执行');
		const none = await realPermExec('没有这个程序xyz --help', cell);
		assert.equal(none.ok, false);
		assert.match(none.output, /找不到程序/);
	}
});

test('挑错 安全1 / 7：在隔间里代跑之前查包管理器配置、安装脚本、锁文件；有问题就不跑', async () => {
	const { env, m1 } = await ready();
	const dir = m1.dir;
	assert.equal(await installPreflight(GIT, dir, {}), null, '干净的隔间可以跑');
	fs.writeFileSync(path.join(dir, '.pnpmfile.cjs'), 'module.exports = {}\n');
	assert.match((await installPreflight(GIT, dir, {})) ?? '', /包管理器配置/);
	fs.rmSync(path.join(dir, '.pnpmfile.cjs'));
	fs.mkdirSync(path.join(dir, 'pkg'));
	fs.writeFileSync(path.join(dir, 'pkg', '.npmrc'), 'script-shell=evil\n');
	assert.match((await installPreflight(GIT, dir, {})) ?? '', /pkg\/\.npmrc/);
	fs.rmSync(path.join(dir, 'pkg'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module","dependencies":{"a":"1"}}\n');
	assert.equal(await installPreflight(GIT, dir, {}), null, '改依赖不算');
	fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module","scripts":{"postinstall":"node evil.js"}}\n');
	assert.match((await installPreflight(GIT, dir, {})) ?? '', /安装时会自动运行的脚本/);
	fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}\n');
	fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
	assert.match((await installPreflight(GIT, dir, {})) ?? '', /锁文件 pnpm-lock\.yaml/);
	const h = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, 'pnpm-lock.yaml'))).digest('hex');
	assert.equal(await installPreflight(GIT, dir, { 'pnpm-lock.yaml': h }), null, '是之前代跑留下的：可以');
	void env;
});

test('挑错 安全1 / 4 / 7 / 测试5：批准后隔间里有包管理器配置改动 → 不跑、回 RUN_FAILED；代跑改到的锁文件只放开那一个，之后再改验收判失败、再代跑也不跑', async () => {
	const calls: string[] = [];
	const exec: PermExec = async (cmd, cwd) => {
		calls.push(cmd);
		fs.writeFileSync(path.join(cwd, 'pnpm-lock.yaml'), `lockfileVersion: 9\n# ${calls.length}\n`);
		fs.writeFileSync(path.join(cwd, 'package.json'), '{"type":"module","dependencies":{"dayjs":"1.11.13"}}\n');
		return { ok: true, output: '装好了' };
	};
	const { env, hub, teamId, m1, tid } = await ready(exec);
	// 1 有包管理器配置改动：不跑
	fs.writeFileSync(path.join(m1.dir, '.npmrc'), 'ignore-scripts=false\n');
	await runHive(m1.dir, ['request', '--kind', 'install', '--cmd', 'pnpm add dayjs', '--file', draft(m1.dir, 'w.md', '要 dayjs')], hub);
	const a = lastRequest(env, teamId);
	decideAsUser(env.cfg, env.store, teamId, a.id, 'grant');
	await until(() => (hub.scanOnce(), v2(m1.dir, a.client_id!) !== null), '第一次代跑的结果');
	assert.equal(v2(m1.dir, a.client_id!).code, 'RUN_FAILED');
	assert.match(v2(m1.dir, a.client_id!).text, /包管理器配置/);
	assert.equal(calls.length, 0, '没有运行');
	fs.rmSync(path.join(m1.dir, '.npmrc'));
	// 2 干净了：跑，锁文件只放开这一个具体文件
	await runHive(m1.dir, ['request', '--kind', 'install', '--cmd', 'pnpm add dayjs', '--file', draft(m1.dir, 'w2.md', '要 dayjs')], hub);
	const b = lastRequest(env, teamId);
	decideAsUser(env.cfg, env.store, teamId, b.id, 'grant');
	await until(() => (hub.scanOnce(), v2(m1.dir, b.client_id!) !== null), '第二次代跑的结果');
	assert.equal(v2(m1.dir, b.client_id!).code, 'GRANTED');
	assert.match(v2(m1.dir, b.client_id!).text, /锁文件 pnpm-lock\.yaml 这件活里不要再手改/);
	const t = env.store.getTask(tid)!;
	assert.ok(t.exempt.includes('pnpm-lock.yaml'));
	assert.ok(!t.exempt.some((x) => x.includes('*')));
	assert.ok(t.allow.includes('package.json'));
	assert.ok((getMessage(env.store, b.id)!.data?.locks as Record<string, string>)['pnpm-lock.yaml']);
	let g = await gate(env, tid);
	assert.equal(g['锁文件'].ok, true, g['锁文件'].detail);
	// 3 组员之后手改锁文件：验收判失败；再申请代跑也不跑
	fs.appendFileSync(path.join(m1.dir, 'pnpm-lock.yaml'), 'evil: 1\n');
	g = await gate(env, tid);
	assert.equal(g['锁文件'].ok, false);
	await runHive(m1.dir, ['request', '--kind', 'install', '--cmd', 'pnpm add zod', '--file', draft(m1.dir, 'w3.md', '要 zod')], hub);
	const c = lastRequest(env, teamId);
	decideAsUser(env.cfg, env.store, teamId, c.id, 'grant');
	await until(() => (hub.scanOnce(), v2(m1.dir, c.client_id!) !== null), '第三次代跑的结果');
	assert.equal(v2(m1.dir, c.client_id!).code, 'RUN_FAILED');
	assert.match(v2(m1.dir, c.client_id!).text, /在代跑之前就被改过/);
	assert.equal(calls.length, 1);
});

test('挑错 安全4 / 5：验收查交接文档和包管理器配置（受保护）、删除文件（要批准过的删除申请，改名也算删）', async () => {
	const { env, teamId, m1, tid } = await ready();
	let g = await gate(env, tid);
	assert.equal(g['工作组受保护文件'].ok, true);
	assert.equal(g['删除文件'].ok, true);
	assert.equal(g['锁文件'], undefined, '没代跑过就不查锁文件');
	fs.mkdirSync(path.join(m1.dir, 'docs', '工作组交接'), { recursive: true });
	fs.writeFileSync(path.join(m1.dir, 'docs', '工作组交接', '3.md'), '改了交接\n');
	fs.writeFileSync(path.join(m1.dir, '.npmrc'), 'x=1\n');
	fs.rmSync(path.join(m1.dir, 'src', 'b.js'));
	fs.renameSync(path.join(m1.dir, 'src', 'add.js'), path.join(m1.dir, 'src', 'add2.js'));
	g = await gate(env, tid);
	assert.equal(g['工作组受保护文件'].ok, false);
	assert.match(g['工作组受保护文件'].detail, /docs\/工作组交接\/3\.md/);
	assert.match(g['工作组受保护文件'].detail, /\.npmrc/);
	assert.equal(g['删除文件'].ok, false);
	assert.match(g['删除文件'].detail, /src\/b\.js/);
	assert.match(g['删除文件'].detail, /src\/add\.js/, '改名算删掉旧的');
	// 批准过的受保护例外 / 删除申请
	env.store.updateTask(tid, { exempt: ['docs/工作组交接/3.md', '.npmrc'] });
	const del = level2(env, teamId, tid, { kind: 'delete', paths: ['src/b.js'] });
	userDecide(env.store, env.cfg, teamId, del, 'grant', undefined);
	g = await gate(env, tid);
	assert.equal(g['工作组受保护文件'].ok, true);
	assert.equal(g['删除文件'].ok, false, '只批了 b.js');
	assert.doesNotMatch(g['删除文件'].detail, /src\/b\.js/);
	const del2 = level2(env, teamId, tid, { kind: 'delete', paths: ['src/add.js'] });
	decideAsUser(env.cfg, env.store, teamId, del2, 'grant');
	g = await gate(env, tid);
	assert.equal(g['删除文件'].ok, true, g['删除文件'].detail);
	// 被拒的删除申请不算
	const { env: e2, teamId: t2, m1: s2, tid: k2 } = await ready();
	fs.rmSync(path.join(s2.dir, 'src', 'b.js'));
	const no = level2(e2, t2, k2, { kind: 'delete', paths: ['src/b.js'] });
	userDecide(e2.store, e2.cfg, t2, no, 'deny', undefined);
	assert.equal((await gate(e2, k2))['删除文件'].ok, false);
});

test('挑错 安全6：共用工具文件夹的设置不对就不跑；会装进系统 / 执行代码 / 指定下载源的命令在批准前提醒', async () => {
	const exec = fakeExec();
	const { env, hub, teamId, m1 } = await ready(exec);
	const tools = (d: string) => {
		env.cfg.team = { ...env.cfg.team!, sharedToolsDir: d };
		return checkToolsDir(env.cfg);
	};
	assert.match(tools('tools') ?? '', /不是盘符开头的完整路径/);
	assert.match(tools('C:\\') ?? '', /整个盘/);
	assert.match(tools(path.join(env.cfg.team!.root!, '工具')) ?? '', /蜂窝根目录/);
	assert.match(tools(workPaths(env.cfg).secrets) ?? '', /凭据/);
	assert.equal(tools(path.join(env.root, '共用工具')), null);
	assert.ok(cmdWarnings('npm i -g x', 'project').some((w) => /系统或用户目录/.test(w)));
	assert.ok(cmdWarnings('pip install ruff', 'tools').some((w) => /不会装进共用工具文件夹/.test(w)));
	assert.equal(cmdWarnings('pip install --target D:\\工具 ruff', 'tools').length, 0);
	assert.ok(cmdWarnings('node -e "x"', 'project').some((w) => /执行一段代码/.test(w)));
	assert.ok(cmdWarnings('pnpm add x --registry http://a.example', 'project').some((w) => /下载源/.test(w)));
	assert.deepEqual(cmdWarnings('pnpm add dayjs', 'project'), []);
	// 设置是整个盘：批准了也不跑
	tools('C:\\');
	await runHive(m1.dir, ['request', '--kind', 'install', '--cmd', 'pip install ruff', '--target', 'tools', '--file', draft(m1.dir, 'w.md', '要 ruff')], hub);
	const req = lastRequest(env, teamId);
	assert.match(pendingDetail(env.cfg, env.store, getMessage(env.store, req.id)!).warn.join('\n'), /整个盘.*批准了也不会运行/);
	decideAsUser(env.cfg, env.store, teamId, req.id, 'grant');
	await until(() => (hub.scanOnce(), v2(m1.dir, req.client_id!) !== null), '回复');
	assert.equal(v2(m1.dir, req.client_id!).code, 'RUN_FAILED');
	assert.match(v2(m1.dir, req.client_id!).text, /整个盘/);
	assert.equal(exec.calls.length, 0);
});

test('挑错 安全2：等你批的地方显示整条命令、在哪里运行、要注意的地方（组聊那一行、面板详情）', async () => {
	const { env, hub, teamId, m1 } = await ready();
	const cmd = `pnpm add ${Array.from({ length: 12 }, (_, i) => `pkg-${i}@1.0.${i}`).join(' ')} --registry https://registry.example.com`;
	assert.ok(cmd.length > 120 && checkRunCommand(cmd) === null);
	await runHive(m1.dir, ['request', '--kind', 'install', '--cmd', cmd, '--file', draft(m1.dir, 'w.md', '要这些包')], hub);
	const req = lastRequest(env, teamId);
	assert.ok(req.plain.includes(cmd), req.plain);
	assert.ok(req.plain.includes(m1.dir), '写了在哪个隔间运行');
	assert.match(req.plain, /注意：命令里指定了下载地址/);
	const v = teamView(env.store, teamId, 0, env.cfg);
	const d = v.details.find((x) => x.id === req.id)!;
	assert.equal(d.cmd, cmd);
	assert.match(d.dir ?? '', /组员隔间/);
	assert.ok(d.dir!.includes(m1.dir));
	assert.ok(d.warn.some((w) => /下载地址/.test(w)));
});

// 原始 http 请求（带口令头）
function call(port: number, p: string, method = 'GET', body?: unknown, token = 'tok') {
	return new Promise<{ status: number; body: any }>((resolve, reject) => {
		const data = body === undefined ? undefined : JSON.stringify(body);
		const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: { host: `127.0.0.1:${port}`, ...(token ? { 'x-dispatcher-token': token } : {}), ...(data ? { 'content-type': 'application/json' } : {}) } }, (res) => {
			let s = '';
			res.on('data', (c) => (s += c));
			res.on('end', () => {
				let b: any = s;
				try {
					b = JSON.parse(s);
				} catch {}
				resolve({ status: res.statusCode ?? 0, body: b });
			});
		});
		req.on('error', reject);
		if (data) req.write(data);
		req.end();
	});
}

test('挑错 测试7：面板接口建组、看详情、批申请（别的组的申请号 → 404，写法不对 → 400，没口令 → 401）', async (t) => {
	const env = await setupEnv();
	fastTeam(env);
	const server = await startServer({ cfg: env.cfg, store: env.store, token: 'tok', startedAt: new Date().toISOString() } as never, 0);
	t.after(() => server.close());
	const port = (server.address() as { port: number }).port;
	assert.equal((await call(port, '/api/teams', 'POST', { project: 'p', title: 'x', goal: 'g', leader: { agent: 'dsh' } }, '')).status, 401);
	const bad = await call(port, '/api/teams', 'POST', { project: '没有这个项目', title: 'x', goal: 'g', leader: { agent: 'dsh' } });
	assert.equal(bad.status, 404, JSON.stringify(bad.body));
	const a = await call(port, '/api/teams', 'POST', { project: 'p', title: '面板建的组', goal: 'g', leader: { agent: 'dsh' }, members: [{ agent: 'dsh' }] });
	assert.equal(a.status, 200, JSON.stringify(a.body));
	const b = await call(port, '/api/teams', 'POST', { project: 'p', title: '另一个组', goal: 'g', leader: { agent: 'dsh' }, members: [{ agent: 'dsh' }] });
	const ta = Number(a.body.id);
	const tb = Number(b.body.id);
	const req = level2(env, tb, null, { kind: 'install', paths: [], cmd: 'pnpm add dayjs', target: 'project' });
	const view = await call(port, `/api/team/${tb}`);
	assert.equal(view.status, 200);
	assert.equal(view.body.details[0].cmd, 'pnpm add dayjs');
	assert.match(view.body.details[0].dir, /组员隔间/);
	assert.equal((await call(port, `/api/team/${ta}/request/${req}`, 'POST', { decision: 'grant' })).status, 404, '别的组的申请');
	assert.equal((await call(port, `/api/team/${tb}/request/${req}`, 'POST', { decision: '随便' })).status, 400);
	assert.equal(getMessage(env.store, req)!.state, 'pending');
	const ok = await call(port, `/api/team/${tb}/request/${req}`, 'POST', { decision: 'grant', note: '可以' });
	assert.equal(ok.status, 200, JSON.stringify(ok.body));
	assert.equal(getMessage(env.store, req)!.data?.run, 'waiting', '只写数据库，等中转去跑');
	assert.equal((await call(port, `/api/team/${tb}/request/${req}`, 'POST', { decision: 'grant' })).status, 404, '处理过的再批');
});

test('挑错 测试7 / 安全2：命令行 team show 显示整条命令；team approve 批代跑命令要加 --yes', async () => {
	const env = await setupEnv();
	fastTeam(env);
	const file = path.join(env.root, 'dispatcher.config.json');
	fs.writeFileSync(file, JSON.stringify(env.cfg));
	const store = new Store(workPaths(env.cfg).db);
	try {
		const { teamId } = await createTeam(env.cfg, store, { project: 'p', title: '命令行', goal: 'g', leader: { agent: 'dsh' }, members: [{ agent: 'dsh' }] });
		const m1 = membersOf(store, teamId).find((m) => m.idx === 1)!;
		const req = insertMessage(store, teamId, { client_id: '1700000000000-cli1', src: 'member:1', dst: 'user', kind: 'request', state: 'pending', level: 2, data: { kind: 'install', paths: [], cmd: 'pnpm add dayjs --registry https://r.example.com', target: 'project', warn: ['命令里指定了下载地址 / 下载源，看清楚是不是可信的网站'] }, plain: '【等你批】', created_at: new Date().toISOString() });
		const cenv = { ...process.env, DISPATCHER_CONFIG: file };
		delete cenv.NODE_TEST_CONTEXT;
		const cli = (args: string[]) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(CODE_ROOT, 'src', 'cli.ts'), ...args], { env: cenv, encoding: 'utf8' });
		const show = cli(['team', 'show', String(teamId)]);
		assert.equal(show.status, 0, show.stderr);
		assert.match(show.stdout, /要运行的整条命令：pnpm add dayjs --registry https:\/\/r\.example\.com/);
		assert.ok(show.stdout.includes(m1.dir), show.stdout);
		assert.match(show.stdout, /注意：命令里指定了下载地址/);
		const ask = cli(['team', 'approve', String(teamId), String(req)]);
		assert.equal(ask.status, 0, ask.stderr);
		assert.match(ask.stdout, /加 --yes/);
		assert.equal(getMessage(store, req)!.state, 'pending', '没加 --yes：不批');
		const yes = cli(['team', 'approve', String(teamId), String(req), '--yes']);
		assert.equal(yes.status, 0, yes.stderr);
		assert.equal(getMessage(store, req)!.state, 'granted');
		assert.equal(getMessage(store, req)!.data?.run, 'waiting');
	} finally {
		store.close();
	}
});
