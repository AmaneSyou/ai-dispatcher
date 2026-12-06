// 认领（架构第 13 节）：路径规范化、重叠判断、先到先得、范围、改判、自动放手
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { inScope, liveClaims, overlaps, releaseForMember, releaseForTask, ruleClaim } from '../src/team/claims.ts';
import { normClaimPath } from '../src/team/paths.ts';
import { issuesOf, messagesOf, updateMember } from '../src/team/store.ts';
import { drop, makeHub, makeTeam, openWindow, readReply, setupEnv, teamTask, trackTemp } from './team-helpers.ts';

test('认领路径：统一成相对、正斜杠、小写比较；不合法的写法一律拒绝', () => {
	const cell = fs.mkdtempSync(path.join(os.tmpdir(), 'hive 认领#'));
	trackTemp(cell);
	fs.mkdirSync(path.join(cell, 'src', 'lib'), { recursive: true });
	fs.writeFileSync(path.join(cell, 'src', 'A.ts'), '');
	assert.deepEqual(normClaimPath(cell, '.\\src\\A.ts'), { norm: 'src/a.ts', show: 'src/A.ts', isDir: false });
	assert.deepEqual(normClaimPath(cell, '"src//lib"'), { norm: 'src/lib/', show: 'src/lib/', isDir: true }, '已存在的目录自动当目录');
	assert.equal(normClaimPath(cell, 'src/**/*.ts').norm, 'src/**/*.ts');
	const bad = ['', '..\\外面.txt', 'src/../../x', 'C:\\Windows\\x', 'a.txt:流', '/etc/passwd', 'src/x.ts.', 'src/x /a.ts', 'nul', 'src/CON.txt', 'PROGRA~1/x', '.git/config', '.hive/outbox/x.json', 'src/./a.ts'];
	for (const b of bad) assert.throws(() => normClaimPath(cell, b), undefined, b);
	// 目录联接跳出隔间
	const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'hive 外面#'));
	trackTemp(outside);
	fs.symlinkSync(outside, path.join(cell, 'link'), 'junction');
	assert.throws(() => normClaimPath(cell, 'link/secret.txt'), /目录联接/);
});

test('认领重叠：同一文件、目录包含文件、glob 匹配、两个 glob 拿不准按冲突算；范围按 allow 字面匹配', () => {
	assert.ok(overlaps('src/a.ts', 'src/a.ts'));
	assert.ok(overlaps('src/', 'src/a.ts'));
	assert.ok(overlaps('src/lib/x.ts', 'src/'));
	assert.ok(overlaps('src/*.ts', 'src/a.ts'));
	assert.ok(overlaps('src/**/*.ts', 'src/lib/'), '两个 glob 有共同前缀：宁可多报');
	assert.ok(!overlaps('src/a.ts', 'src/b.ts'));
	assert.ok(!overlaps('src/', 'test/a.ts'));
	assert.ok(!overlaps('src/*.ts', 'test/*.ts'));
	assert.ok(inScope('src/a.ts', ['src/**']));
	assert.ok(inScope('anything', []));
	assert.ok(!inScope('test/a.ts', ['src/**']));
	assert.ok(!inScope('src/', ['src/a.ts']), '比 allow 宽的不算在范围里');
});

async function ready() {
	const env = await setupEnv();
	const fx = await makeTeam(env, ['dsh', 'dsh', 'dsh']);
	const [m1, m2, m3] = fx.members;
	const tasks: number[] = [];
	for (const m of fx.members) {
		const t = await teamTask(env, fx, m, { allow: ['src/**'] });
		updateMember(env.store, m.id, { current_task_id: t });
		openWindow(env, m);
		tasks.push(t);
	}
	const { hub } = makeHub(env);
	return { env, fx, m1, m2, m3, tasks, hub };
}

test('认领：先到先得，冲突时通知持有人和组长、记一条问题；持有人放手后问题关掉', async () => {
	const { env, fx, m1, m2, m3, hub } = await ready();
	drop(m1, '1700000000000-c001', { cmd: 'claim', args: { paths: ['src/add.js'] } });
	drop(m2, '1700000000000-c002', { cmd: 'claim', args: { paths: ['src/'] } });
	hub.scanOnce();
	assert.equal(readReply(m1, '1700000000000-c001')?.code, 'OK');
	const r2 = readReply(m2, '1700000000000-c002')!;
	assert.equal(r2.code, 'CONFLICT');
	assert.match(String(r2.text), /src\/ 已被 1 号在 \d\d:\d\d 认领/);
	const msgs = messagesOf(env.store, fx.teamId);
	assert.ok(msgs.some((x) => x.dst === 'member:1' && x.kind === 'conflict'), '告诉持有人');
	assert.ok(msgs.some((x) => x.dst === 'leader' && x.kind === 'conflict'), '告诉组长');
	assert.equal(issuesOf(env.store, fx.teamId, 'open').filter((i) => i.kind === 'claim_conflict').length, 1);
	// 3 号认领不相干的文件：成功
	drop(m3, '1700000000001-c003', { cmd: 'claim', args: { paths: ['src/b.js', 'src/c.js'] } });
	hub.scanOnce();
	assert.equal(readReply(m3, '1700000000001-c003')?.code, 'OK');
	// 1 号放手：冲突问题关掉
	drop(m1, '1700000000002-c004', { cmd: 'release', args: { paths: ['SRC/ADD.JS'] } });
	hub.scanOnce();
	assert.equal(readReply(m1, '1700000000002-c004')?.code, 'OK', '放手按小写比');
	assert.equal(issuesOf(env.store, fx.teamId, 'open').filter((i) => i.kind === 'claim_conflict').length, 0);
	assert.deepEqual(
		liveClaims(env.store, fx.teamId).map((c) => c.path_show),
		['src/b.js', 'src/c.js'],
	);
});

test('认领：没有在做的活不能认领；范围外拒绝；路径不合规拒绝', async () => {
	const { env, m1, m2, hub } = await ready();
	env.store.db.prepare(`update tasks set status = 'merged' where member_id = ?`).run(m2.id);
	updateMember(env.store, m2.id, { current_task_id: null });
	drop(m2, '1700000000000-n001', { cmd: 'claim', args: { paths: ['src/a.js'] } });
	drop(m1, '1700000000000-n002', { cmd: 'claim', args: { paths: ['test/add.test.js'] } });
	drop(m1, '1700000000001-n003', { cmd: 'claim', args: { paths: ['../外面.txt'] } });
	hub.scanOnce();
	assert.equal(readReply(m2, '1700000000000-n001')?.code, 'NOT_IN_SCOPE');
	assert.equal(readReply(m1, '1700000000000-n002')?.code, 'NOT_IN_SCOPE');
	assert.equal(readReply(m1, '1700000000001-n003')?.code, 'BAD_ARGS');
});

test('认领：组长改判（给第 2b 步的 rule）、活结束 / 座位停用自动放手、停下超过 60 分钟且活已结束才自动放手', async () => {
	const { env, fx, m1, m2, m3, tasks, hub } = await ready();
	drop(m1, '1700000000000-r001', { cmd: 'claim', args: { paths: ['src/add.js'] } });
	drop(m3, '1700000000000-r003', { cmd: 'claim', args: { paths: ['src/z.js'] } });
	hub.scanOnce();
	const at = new Date().toISOString();
	const freed = ruleClaim(env.store, fx.teamId, normClaimPath(m2.dir, 'src/add.js'), m2, tasks[1], at);
	assert.deepEqual(freed, [m1.id]);
	const live = liveClaims(env.store, fx.teamId);
	assert.equal(live.find((c) => c.path_norm === 'src/add.js')?.member_id, m2.id);
	assert.equal(live.find((c) => c.path_norm === 'src/add.js')?.by_ruling, 1);
	assert.equal(releaseForTask(env.store, fx.teamId, tasks[1], 'merged', at), 1);
	assert.equal(releaseForMember(env.store, fx.teamId, m3.id, 'stopped', at), 1);
	assert.equal(liveClaims(env.store, fx.teamId).length, 0);
	// 超时自动放手。1 号认领了 61 分钟（做了一个多小时的活），这一轮刚结束、活还在验收 / 待验收：不放
	drop(m1, '1700000000001-r004', { cmd: 'claim', args: { paths: ['src/q.js'] } });
	// 2 号正在跑、认领也有 61 分钟了：在干活就不放
	drop(m2, '1700000000001-r005', { cmd: 'claim', args: { paths: ['src/w.js'] } });
	hub.scanOnce();
	const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
	env.store.db.prepare('update team_claims set created_at = ? where released_at is null').run(ago(61));
	env.store.updateTask(tasks[0], { status: 'passed' });
	updateMember(env.store, m1.id, { run_started_at: ago(70), run_ended_at: new Date().toISOString() });
	updateMember(env.store, m2.id, { run_started_at: ago(70), run_ended_at: null });
	hub.scanOnce();
	assert.deepEqual(liveClaims(env.store, fx.teamId).map((c) => c.path_show).sort(), ['src/q.js', 'src/w.js'], '刚停下、活还没结束：都不放');
	// 停下也超过 60 分钟了，但活还在“待验收”：仍然不放（第 3 步合并时放）
	updateMember(env.store, m1.id, { run_ended_at: ago(61) });
	hub.scanOnce();
	assert.equal(liveClaims(env.store, fx.teamId).length, 2);
	// 活已经结束，但这一轮刚停下：还不放（从停下的时刻算 60 分钟）
	env.store.updateTask(tasks[0], { status: 'accepted' });
	// 2 号那条认领对应的活也结束了，但 2 号此刻正在跑（在做别的）：在干活就不放
	env.store.updateTask(tasks[1], { status: 'accepted' });
	updateMember(env.store, m1.id, { run_ended_at: ago(1) });
	hub.scanOnce();
	assert.equal(liveClaims(env.store, fx.teamId).length, 2);
	// 活已经结束、停下超过 60 分钟：放掉并告诉组长；2 号一直在跑，它的不动
	updateMember(env.store, m1.id, { run_ended_at: ago(61) });
	hub.scanOnce();
	assert.deepEqual(liveClaims(env.store, fx.teamId).map((c) => c.path_show), ['src/w.js']);
	assert.ok(messagesOf(env.store, fx.teamId).some((x) => /1 号已经停下超过 60 分钟、手上那件活也结束了，认领的 src\/q\.js 自动放手了/.test(x.plain)));
});
