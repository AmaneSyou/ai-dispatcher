// 第 2b 步：三级权限。级别由调度器算；1 级组长批；2 级你批（组员先做别的）；批准安装后原样代跑（假执行器，绝不真的装、联网）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CODE_ROOT, workPaths } from '../src/config.ts';
import { decideAsUser } from '../src/team/api.ts';
import { createTeam } from '../src/team/create.ts';
import { hivePaths, teamLayout } from '../src/team/dirs.ts';
import { checkRunCommand, judgeRequest, USER_REQUEST_TTL_MS } from '../src/team/perms.ts';
import { getMember, insertMessage, issuesOf, membersOf, messagesOf, setMessageData, updateMember } from '../src/team/store.ts';
import type { TeamFixture } from './team-helpers.ts';
import { beat, openWindow, runHive, setupEnv, teamTask } from './team-helpers.ts';
import { draft, fakeExec, fastTeam, leadRunner, until } from './team-lead-helpers.ts';

async function ready(exec = fakeExec()) {
	const env = await setupEnv();
	fastTeam(env);
	const { runner } = leadRunner(env, {}, { permExec: exec });
	const hub = runner.team;
	const { teamId, dir } = await createTeam(env.cfg, env.store, { project: 'p', title: '权限', goal: 'g', leader: { agent: 'dsh' }, members: [{ agent: 'dsh' }] });
	const seats = membersOf(env.store, teamId);
	const lead = seats.find((m) => m.role === 'leader')!;
	const m1 = seats.find((m) => m.idx === 1)!;
	const tid = await teamTask(env, { teamId } as TeamFixture, m1, { status: 'running', allow: ['src/**'] });
	updateMember(env.store, m1.id, { current_task_id: tid });
	openWindow(env, m1);
	openWindow(env, lead);
	beat(m1);
	beat(lead);
	return { env, hub, runner, exec, teamId, dir, lead, m1, tid };
}

const lastRequest = (env: Awaited<ReturnType<typeof setupEnv>>, teamId: number) => messagesOf(env.store, teamId).filter((m) => m.kind === 'request').pop()!;
const replyFile = (dir: string, cid: string, v = 1) => {
	const h = hivePaths(dir);
	const name = v > 1 ? `re-${cid}-v${v}.json` : `re-${cid}.json`;
	for (const f of [path.join(h.inbox, name), path.join(h.inboxRead, name)]) if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8'));
	return null;
};

test('权限 0 / 1 级：范围内回“不用申请”；范围外的项目文件组长批，批完放开这件活的 allow', async () => {
	const { env, hub, teamId, lead, m1, tid } = await ready();
	const why = draft(m1.dir, 'why.md', '要加一个测试文件');
	let r = await runHive(m1.dir, ['request', '--kind', 'files', '--paths', 'src/add.js', '--file', why], hub);
	assert.equal(r.code, 0, r.out);
	assert.match(r.out, /不用申请/);
	// 1 级：等 1 秒没批下来 → 2（先做别的）
	r = await runHive(m1.dir, ['request', '--kind', 'files', '--paths', 'test/new.test.js', '--wait', '1', '--file', draft(m1.dir, 'why2.md', '要加测试')], hub);
	assert.equal(r.code, 2, r.out);
	const req = lastRequest(env, teamId);
	assert.equal(req.level, 1);
	assert.equal(req.dst, 'leader');
	assert.equal(getMember(env.store, m1.id)!.state, 'waiting_perm');
	assert.ok(issuesOf(env.store, teamId, 'open').some((i) => i.kind === 'perm_wait' && i.owner === 'leader'));
	// 组长批
	r = await runHive(lead.dir, ['decide', `R${req.id}`, '批准'], hub);
	assert.equal(r.code, 0, r.out);
	hub.scanOnce();
	assert.equal(replyFile(m1.dir, req.client_id!)?.code, 'GRANTED');
	assert.ok(env.store.getTask(tid)!.allow.includes('test/new.test.js'), '这件活的 allow 放开了');
	assert.equal(getMember(env.store, m1.id)!.state, 'working', '不再等批准');
	assert.equal(issuesOf(env.store, teamId, 'open').filter((i) => i.kind === 'perm_wait').length, 0);
	assert.ok(messagesOf(env.store, teamId).some((m) => /【权限】组长批准了 1 号/.test(m.plain)));
	// 再批一次：已经处理过 → 3
	r = await runHive(lead.dir, ['decide', `R${req.id}`, '拒绝', '不要了'], hub);
	assert.equal(r.code, 3, r.out);
	// 组长拒绝另一个
	await runHive(m1.dir, ['request', '--kind', 'files', '--paths', 'test/other.js', '--wait', '1', '--file', draft(m1.dir, 'why3.md', 'x')], hub);
	const req2 = lastRequest(env, teamId);
	r = await runHive(lead.dir, ['decide', `R${req2.id}`, '拒绝', '测试先别动'], hub);
	assert.equal(r.code, 0, r.out);
	hub.scanOnce();
	assert.equal(replyFile(m1.dir, req2.client_id!)?.code, 'DENIED');
	assert.match(replyFile(m1.dir, req2.client_id!)?.text, /测试先别动/);
	assert.ok(!env.store.getTask(tid)!.allow.includes('test/other.js'));
});

test('权限 2 级：安装要你批，组员马上回“先做别的”、照常干活；组长批不算；你批准后调度器原样代跑（假执行器），结果是第二次回复', async () => {
	const { env, hub, teamId, dir, lead, m1, tid, exec } = await ready();
	let r = await runHive(m1.dir, ['request', '--kind', 'install', '--cmd', 'pnpm add dayjs', '--file', draft(m1.dir, 'why.md', '要处理日期')], hub);
	assert.equal(r.code, 2, r.out);
	assert.match(r.out, /要用户在面板上批/);
	const req = lastRequest(env, teamId);
	assert.equal(req.level, 2);
	assert.equal(req.dst, 'user');
	assert.notEqual(getMember(env.store, m1.id)!.state, 'waiting_perm', '组员不用停下来等');
	// 等的同时照常干活
	r = await runHive(m1.dir, ['say', '--progress', '先写不依赖 dayjs 的部分'], hub);
	assert.equal(r.code, 0, r.out);
	assert.ok(issuesOf(env.store, teamId, 'open').some((i) => i.kind === 'perm_wait' && i.owner === 'user'));
	assert.ok(messagesOf(env.store, teamId).some((m) => m.id === req.id && /【等你批】1 号申请安装依赖或工具：pnpm add dayjs/.test(m.plain) && /R\d+/.test(m.plain)));
	// 组长批 2 级的 → 3（NEED_USER），什么都没跑
	r = await runHive(lead.dir, ['decide', `R${req.id}`, '批准'], hub);
	assert.equal(r.code, 3, r.out);
	assert.match(r.out, /要用户/);
	hub.scanOnce();
	assert.equal(exec.calls.length, 0);
	// 你批准：只写数据库；持有运行锁的中转接着代跑
	assert.match(decideAsUser(env.cfg, env.store, teamId, req.id, 'grant', '可以'), /批准/);
	hub.scanOnce();
	await until(() => replyFile(m1.dir, req.client_id!, 2) !== null || (hub.scanOnce(), false), '第二次回复');
	assert.deepEqual(exec.calls, [{ cmd: 'pnpm add dayjs', cwd: m1.dir }], '原样代跑、在组员隔间里');
	const v2 = replyFile(m1.dir, req.client_id!, 2);
	assert.equal(v2.code, 'GRANTED');
	assert.match(v2.text, /成功/);
	assert.equal(replyFile(m1.dir, req.client_id!)?.code, 'TO_USER', '第一次回复还在');
	const t = env.store.getTask(tid)!;
	assert.ok(t.allow.includes('package.json'));
	assert.ok(!t.exempt.some((x) => x.includes('*')), '锁文件不再整类放开（代跑没改到锁文件，受保护例外里什么锁文件都没有）');
	assert.match(fs.readFileSync(path.join(teamLayout(dir).raw, `R${req.id}-输出.txt`), 'utf8'), /装好了 dayjs/);
	hub.scanOnce();
	assert.equal(exec.calls.length, 1, '不会跑第二次');
	assert.equal(issuesOf(env.store, teamId, 'open').filter((i) => i.kind === 'perm_wait').length, 0);
});

test('权限 2 级：装命令行工具在共用工具文件夹里跑；跑失败回 RUN_FAILED、开环境问题；拒绝；重启时正在跑的标“被打断”不再跑', async () => {
	const exec = fakeExec(false, 'ERR! 网络不通');
	const { env, hub, teamId, m1 } = await ready(exec);
	await runHive(m1.dir, ['request', '--kind', 'install', '--cmd', 'pip install ruff', '--target', 'tools', '--file', draft(m1.dir, 'w.md', '要 ruff')], hub);
	const req = lastRequest(env, teamId);
	decideAsUser(env.cfg, env.store, teamId, req.id, 'grant');
	await until(() => (hub.scanOnce(), replyFile(m1.dir, req.client_id!, 2) !== null), '跑完回复');
	assert.equal(exec.calls[0].cwd, env.cfg.team!.sharedToolsDir, '工具装进共用工具文件夹（team.sharedToolsDir）');
	assert.equal(replyFile(m1.dir, req.client_id!, 2).code, 'RUN_FAILED');
	assert.ok(issuesOf(env.store, teamId, 'open').some((i) => i.kind === 'env'));
	assert.ok(messagesOf(env.store, teamId).some((m) => m.kind === 'error' && m.dst === 'leader' && /失败/.test(m.plain)));
	// 你拒绝
	await runHive(m1.dir, ['request', '--kind', 'net', '--cmd', 'curl.exe -O https://example.com/a.zip', '--file', draft(m1.dir, 'w2.md', '下资料')], hub);
	const req2 = lastRequest(env, teamId);
	decideAsUser(env.cfg, env.store, teamId, req2.id, 'deny', '不用下');
	hub.scanOnce();
	assert.equal(replyFile(m1.dir, req2.client_id!, 2).code, 'DENIED');
	assert.equal(exec.calls.length, 1);
	assert.throws(() => decideAsUser(env.cfg, env.store, teamId, req2.id, 'grant'), /已经处理过/);
	// 重启时还标着“正在运行”的：不再跑，告诉组员和你
	await runHive(m1.dir, ['request', '--kind', 'install', '--cmd', 'pnpm add zod', '--file', draft(m1.dir, 'w3.md', 'zod')], hub);
	const req3 = lastRequest(env, teamId);
	decideAsUser(env.cfg, env.store, teamId, req3.id, 'grant');
	setMessageData(env.store, req3.id, { ...lastRequest(env, teamId).data, run: 'running' });
	await hub.recover();
	hub.scanOnce();
	assert.equal(exec.calls.length, 1, '没有再跑');
	assert.equal(replyFile(m1.dir, req3.client_id!, 2).code, 'RUN_FAILED');
	assert.match(replyFile(m1.dir, req3.client_id!, 2).text, /重启打断/);
});

test('权限：写法不对 / 不能申请的直接回；2 级 24 小时没人批就过期（不会自动批准）', async () => {
	const { env, hub, teamId, m1 } = await ready();
	const w = draft(m1.dir, 'w.md', '理由');
	let r = await runHive(m1.dir, ['request', '--kind', 'install', '--cmd', 'pnpm add x && del /q *', '--file', w], hub);
	assert.equal(r.code, 1, r.out);
	assert.match(r.out, /不能有/);
	r = await runHive(m1.dir, ['request', '--kind', 'install', '--file', draft(m1.dir, 'w2.md', '理由')], hub);
	assert.equal(r.code, 1, r.out);
	r = await runHive(m1.dir, ['request', '--kind', 'outside', '--paths', workPaths(env.cfg).secrets, '--file', draft(m1.dir, 'w3.md', '理由')], hub);
	assert.equal(r.code, 3, r.out);
	assert.match(r.out, /不能申请/);
	// 过期
	const at = new Date(Date.now() - USER_REQUEST_TTL_MS - 60_000).toISOString();
	const id = insertMessage(env.store, teamId, { client_id: '1700000000000-old1', src: 'member:1', dst: 'user', kind: 'request', state: 'pending', level: 2, data: { kind: 'net', paths: [], cmd: 'curl.exe x' }, plain: '旧申请', created_at: at });
	hub.scanOnce();
	const row = messagesOf(env.store, teamId).find((m) => m.id === id)!;
	assert.equal(row.state, 'expired');
	assert.equal(row.reply?.code, 'DENIED');
	assert.ok(messagesOf(env.store, teamId).some((m) => /24 小时没人处理，过期了/.test(m.plain)));
});

test('权限：级别由调度器算（AI 写的级别不看）；代跑命令只能是单独一条', () => {
	const cfg = { workRoot: 'C:\\tmp-work', git: 'git', agents: {}, projects: {} } as never;
	const cell = path.join(os.tmpdir(), 'hive-judge-不存在的隔间');
	const seat = { dir: cell };
	const task = { allow: ['src/**'] };
	const j = (kind: string, paths: string[], project: Record<string, unknown> | undefined = undefined, t: { allow: string[] } | null = task) => judgeRequest(cfg, project as never, t, seat, kind, paths).level;
	assert.equal(j('files', ['src/a.ts']), 0);
	assert.equal(j('files', ['test/a.ts']), 1);
	assert.equal(j('files', ['src/a.ts'], undefined, null), 1, '手上没活 = 范围外');
	assert.equal(j('files', ['.env']), 2, '默认受保护');
	assert.equal(j('files', ['config/prod.json'], { protected: ['config/**'] }), 2, '项目的受保护规则');
	assert.equal(j('files', ['docs/工作组交接/3.md']), 2, '交接文档');
	assert.equal(j('files', ['../外面.txt']), 2, '跳出项目');
	assert.equal(j('files', []), 2);
	assert.equal(j('delete', ['src/a.ts']), 2);
	assert.equal(j('protected', ['src/a.ts']), 2);
	assert.equal(j('install', []), 2);
	assert.equal(j('outside', [os.tmpdir()]), 2, '存在的盘符完整路径');
	assert.equal(j('outside', ['资料']), 'bad', '相对路径：写法不对，让组员改');
	assert.equal(j('outside', [path.join(os.tmpdir(), 'hive-不存在的目录-xyz')]), 'bad', '不存在的目录');
	assert.equal(j('outside', [path.join(CODE_ROOT, 'src')]), 'deny', '调度器自己的目录');
	assert.equal(checkRunCommand('pnpm add dayjs'), null);
	for (const bad of ['', 'a | b', 'a & b', 'a; b', 'a > f', 'echo %PATH%', 'x $(y)', 'a\nb', 'x'.repeat(301), 'a ^& b']) assert.notEqual(checkRunCommand(bad), null, bad);
});

test('权限 2 级：设置成不代跑（installMode=manual）时，批准后不跑命令，回“由用户自己运行”，问题清单里记一条', async () => {
	const exec = fakeExec();
	const { env, hub, teamId, m1 } = await ready(exec);
	env.cfg.team = { ...env.cfg.team!, installMode: 'manual' };
	await runHive(m1.dir, ['request', '--kind', 'install', '--cmd', 'pnpm add dayjs', '--file', draft(m1.dir, 'w.md', '要 dayjs')], hub);
	const req = lastRequest(env, teamId);
	assert.match(decideAsUser(env.cfg, env.store, teamId, req.id, 'grant'), /要你自己运行/);
	for (let i = 0; i < 3; i++) hub.scanOnce();
	assert.equal(exec.calls.length, 0, '没有代跑');
	const v2 = replyFile(m1.dir, req.client_id!, 2);
	assert.equal(v2.code, 'GRANTED');
	assert.match(v2.text, /不替你运行.*installMode=manual/);
	assert.ok(issuesOf(env.store, teamId, 'open').some((i) => i.kind === 'env' && /要你自己运行：pnpm add dayjs/.test(i.title)));
	assert.equal(issuesOf(env.store, teamId, 'open').filter((i) => i.kind === 'perm_wait').length, 0);
});
