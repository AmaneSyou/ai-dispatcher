// 第 20 节（第 2a 步的部分）：调度器重启后接上工作组；外加一条端到端：真的 Runner + 假代理在隔间里跑 hive.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { git } from '../src/git.ts';
import { Runner } from '../src/runner.ts';
import { HIVE_COMMANDS } from '../src/team/hub.ts';
import { hivePaths, teamLayout } from '../src/team/dirs.ts';
import { MAX_INTERRUPTS } from '../src/team/recover.ts';
import { liveClaims } from '../src/team/claims.ts';
import { getMember, getTeam, insertMessage, messagesOf, setReply, updateMember, updateTeam } from '../src/team/store.ts';
import { GIT, drop, fakeAdapter, makeHub, makeTeam, readReply, runHive, setupEnv, teamTask } from './team-helpers.ts';

const fixAdd = (dir: string) => fs.writeFileSync(path.join(dir, 'src', 'add.js'), 'export const add = (a, b) => a + b;\n');

// 模拟“调度器跑到一半被关掉”：活在 running、座位在干活、隔间里有做了一半的改动、发件箱里留着一封信
async function crashed() {
	const env = await setupEnv();
	const fx = await makeTeam(env, ['dsh']);
	const m = fx.members[0];
	const id = await teamTask(env, fx, m);
	const started = new Date(Date.now() - 30_000).toISOString();
	env.store.updateTask(id, { status: 'running', session_id: 'sess-1', attempts: 1, stage_attempts: 1 });
	updateMember(env.store, m.id, { state: 'working', current_task_id: id, run_started_at: started, run_ended_at: null });
	fixAdd(m.dir);
	fs.writeFileSync(hivePaths(m.dir).heartbeat, new Date(Date.now() - 20_000).toISOString());
	drop(m, '1700000000000-left', { cmd: 'say', args: { progress: true }, body: '崩溃前写的进展' });
	return { env, fx, m, id };
}

test('重启：做到一半的活放回队列接着做（保留会话和改动），提示词换成“接着做”，不强制必须有新改动', async () => {
	const { env, fx, m, id } = await crashed();
	const dsh = fakeAdapter([() => {}]);
	const { runner, hub } = makeHub(env, {}, { dsh });
	const notes = await hub.recover();
	assert.match(notes.join('\n'), /被打断，会接着做/);
	const t = env.store.getTask(id)!;
	assert.equal(t.status, 'queued');
	assert.equal(t.interrupt_count, 1);
	assert.equal(t.session_id, 'sess-1');
	assert.equal(t.feedback_by, 'restart');
	const seat = getMember(env.store, m.id)!;
	assert.ok(seat.run_ended_at, '上一轮按现在算结束');
	assert.equal(seat.state, 'working');
	const sys = messagesOf(env.store, fx.teamId).find((x) => x.kind === 'system')!;
	assert.match(sys.plain, /^【系统】调度器重启了（上次在 \d\d:\d\d 停下）。1 号的 #\d+「实现 add」被打断，会接着做/);
	// 崩溃前写的信照常处理一次
	hub.scanOnce();
	hub.scanOnce();
	assert.equal(messagesOf(env.store, fx.teamId).filter((x) => x.body === '崩溃前写的进展').length, 1);
	// 视图删了会按数据库重建
	fs.rmSync(hivePaths(m.dir).state, { recursive: true, force: true });
	fs.rmSync(teamLayout(fx.teamDir).chatLog, { force: true });
	hub.resetViews();
	hub.scanOnce();
	assert.ok(fs.existsSync(path.join(hivePaths(m.dir).state, 'tasks.json')));
	assert.match(fs.readFileSync(teamLayout(fx.teamDir).chatLog, 'utf8'), /调度器重启了[\s\S]*崩溃前写的进展/);
	// 接着做：同一会话、提示词是“接着做”，AI 这一轮什么都没改也照常验收（改动是上一轮留下的）
	await runner.drain();
	assert.equal(dsh.inputs[0].sessionId, 'sess-1');
	assert.match(dsh.inputs[0].prompt, /调度器重启打断了你上一轮/);
	const done = env.store.getTask(id)!;
	assert.equal(done.status, 'passed', done.reason ?? '');
});

test(`重启：同一件活被打断超过 ${MAX_INTERRUPTS} 次就停下交给组长；正在验收的只重跑验收`, async () => {
	const { env, fx, id } = await crashed();
	env.store.updateTask(id, { interrupt_count: MAX_INTERRUPTS });
	const { hub } = makeHub(env);
	await hub.recover();
	const t = env.store.getTask(id)!;
	assert.equal(t.status, 'needs_human');
	assert.equal(t.interrupt_count, MAX_INTERRUPTS + 1);
	assert.ok(messagesOf(env.store, fx.teamId).some((x) => x.dst === 'leader' && x.kind === 'error' && /打断了 3 次/.test(x.plain)));

	// 正在验收（gating）时被打断：不让 AI 再跑一轮，只重跑验收
	env.store.updateTask(id, { status: 'gating' });
	const dsh = fakeAdapter([]);
	const again = makeHub(env, {}, { dsh });
	await again.hub.recover();
	await Promise.all([...again.runner.active.values()].map((a) => a.done));
	assert.equal(env.store.getTask(id)!.status, 'passed');
	assert.equal(dsh.inputs.length, 0, '没花 AI 的钱');
});

test('重启：工作组分支被人删了，不自动重建，组停下等你看', async () => {
	const { env, fx } = await crashed();
	await git(GIT, env.repo, ['branch', '-D', fx.branch]);
	const { hub } = makeHub(env);
	const notes = await hub.recover();
	assert.match(notes.join('\n'), /工作组分支 team\/\d+\/main 不在了/);
	assert.equal(getTeam(env.store, fx.teamId)!.status, 'needs_you');
});

test('端到端：Runner 派工作组的活，假组员在隔间里真的跑 hive.mjs 报进展、认领、看任务，验收通过后停在“待验收”', async () => {
	const env = await setupEnv();
	const fx = await makeTeam(env, ['dsh']);
	const m = fx.members[0];
	const id = await teamTask(env, fx, m, { allow: ['src/**'] });
	const outs: string[] = [];
	let hubRef: ReturnType<typeof makeHub>['hub'] | null = null;
	const dsh = fakeAdapter([
		async (i) => {
			for (const args of [['tasks'], ['say', '--progress', '开工了'], ['claim', 'src/add.js']]) {
				const r = await runHive(i.worktree, args, hubRef);
				outs.push(`${r.code}|${r.out.split('\n')[0]}`);
			}
			fixAdd(i.worktree);
		},
	]);
	const { runner, hub } = makeHub(env, {}, { dsh });
	hubRef = hub;
	await runner.drain();
	hub.scanOnce();
	assert.match(outs[0], new RegExp(`^0\\|你是 1 号（DeepSeek）。【正在做】#${id}「实现 add」`));
	assert.equal(outs[1], '0|进展已记下（组长和队友能在 team 里看到）');
	assert.equal(outs[2], '0|认领成功：src/add.js');
	assert.ok(dsh.inputs[0].allowCommands?.includes(HIVE_COMMANDS[0]));
	const t = env.store.getTask(id)!;
	assert.equal(t.status, 'passed', t.reason ?? '');
	const log = fs.readFileSync(teamLayout(fx.teamDir).chatLog, 'utf8');
	assert.match(log, /【进展】1 号：开工了/);
	assert.match(log, /【认领】1 号认领了 src\/add\.js/);
	assert.match(log, /【解决】#\d+「实现 add」第 1 轮验收通过/);
	assert.equal(liveClaims(env.store, fx.teamId).length, 1, '认领留到合并时放（第 3 步），超时也会自动放');
	const seat = getMember(env.store, m.id)!;
	assert.ok(seat.run_ended_at, '这一轮结束时记下了结束时间');
	assert.equal(hub.isRunning(seat), false, '收件窗口关上了');
	assert.equal(seat.agent_pid, null);
	const committed = await git(GIT, m.dir, ['show', '--name-only', '--format=', 'HEAD']);
	assert.doesNotMatch(committed, /\.hive/);
});

const minutesAgo = (min: number) => new Date(Date.now() - min * 60_000);

test('重启（真的 Runner.start）：先收遗留的信再派活——崩溃前写的进展收一次，已入库的问题不被判冒充、组长回答能送到，伪造的旧信不收', async () => {
	const { env, fx, m, id } = await crashed();
	// 一个已经入库、ack 也写了、但还没挪进 done 的问题
	const q = insertMessage(env.store, fx.teamId, { client_id: '1700000000001-ask1', src: 'member:1', dst: 'leader', kind: 'ask', state: 'open', task_id: id, plain: '【问题】1 号问：要不要支持负数？', body: '要不要支持负数？', created_at: new Date().toISOString() });
	drop(m, '1700000000001-ask1', { cmd: 'ask', body: '要不要支持负数？' });
	// 修改时间在这一轮开始之前的信：不是这一轮写的
	const forged = drop(m, '1600000000000-forg', { cmd: 'say', body: '伪造的旧信' });
	fs.utimesSync(forged, minutesAgo(60), minutesAgo(60));
	const dsh = fakeAdapter([() => {}]);
	const logs: string[] = [];
	const runner = new Runner({ cfg: env.cfg, store: env.store, adapters: { dsh }, log: (x) => logs.push(x), teamOptions: { viewGapMs: 0 } });
	runner.start(50);
	try {
		for (let i = 0; i < 400 && env.store.getTask(id)!.status !== 'passed'; i++) await new Promise((r) => setTimeout(r, 50));
		assert.equal(env.store.getTask(id)!.status, 'passed', `${env.store.getTask(id)!.reason}\n${logs.join('\n')}`);
		assert.ok(runner.team.timer, '中转在跑');
		const msgs = messagesOf(env.store, fx.teamId);
		assert.equal(msgs.filter((x) => x.body === '崩溃前写的进展').length, 1);
		assert.equal(readReply(m, '1700000000000-left')?.code, 'OK');
		assert.equal(readReply(m, '1700000000001-ask1'), null, '已入库的问题没有收到 BAD_ARGS');
		assert.equal(msgs.filter((x) => x.kind === 'ask').length, 1);
		assert.equal(readReply(m, '1600000000000-forg')?.code, 'BAD_ARGS');
		assert.equal(msgs.filter((x) => x.body === '伪造的旧信').length, 0);
		setReply(env.store, q, { v: 1, client_id: '1700000000001-ask1', ok: true, code: 'ANSWERED', text: '要支持' }, { state: 'answered' });
		for (let i = 0; i < 60 && !readReply(m, '1700000000001-ask1'); i++) await new Promise((r) => setTimeout(r, 50));
		assert.equal(readReply(m, '1700000000001-ask1')?.code, 'ANSWERED', '组长的回答送到了');
	} finally {
		await runner.stop();
	}
	assert.equal(runner.team.timer, null, 'stop() 停掉中转');
});

test('重启：上一轮的结束时间按数据库里的最后一次心跳算（停机期间塞进发件箱的信不收）', async () => {
	const { env, fx, m } = await crashed();
	updateMember(env.store, m.id, { run_started_at: minutesAgo(20).toISOString() });
	env.store.db.prepare('update teams set beat_at = ? where id = ?').run(minutesAgo(10).toISOString(), fx.teamId);
	fs.utimesSync(path.join(hivePaths(m.dir).outbox, '1700000000000-left.json'), minutesAgo(12), minutesAgo(12));
	const late = drop(m, '1700000000002-late', { cmd: 'say', body: '停机期间塞进来的' });
	fs.utimesSync(late, minutesAgo(1), minutesAgo(1));
	const { hub } = makeHub(env);
	await hub.recover();
	const end = Date.parse(getMember(env.store, m.id)!.run_ended_at!);
	assert.ok(Math.abs(end - (minutesAgo(10).getTime() + hub.heartbeatMs)) < 5000, '结束时间 ≈ 最后一次心跳 + 心跳间隔');
	hub.scanOnce();
	assert.equal(readReply(m, '1700000000000-left')?.code, 'OK');
	assert.equal(readReply(m, '1700000000002-late')?.code, 'BAD_ARGS');
});

test(`重启：第 ${MAX_INTERRUPTS} 次打断仍接着做；上一轮的 AI 进程还活着就不接着做；原来的复核意见续做时带上`, async () => {
	// 边界：已经被打断过 MAX-1 次，这次是第 MAX 次 → 还接着做
	{
		const { env, id } = await crashed();
		env.store.updateTask(id, { interrupt_count: MAX_INTERRUPTS - 1 });
		await makeHub(env).hub.recover();
		const t = env.store.getTask(id)!;
		assert.equal(t.status, 'queued');
		assert.equal(t.interrupt_count, MAX_INTERRUPTS);
	}
	// 上一轮的 AI 还活着（用测试进程自己的进程号模拟）
	{
		const { env, fx, m, id } = await crashed();
		updateMember(env.store, m.id, { agent_pid: process.pid });
		const notes = await makeHub(env).hub.recover();
		const t = env.store.getTask(id)!;
		assert.equal(t.status, 'needs_human');
		assert.match(String(t.reason), new RegExp(`进程号 ${process.pid}`));
		assert.ok(messagesOf(env.store, fx.teamId).some((x) => x.dst === 'leader' && /两个 AI 同时改同一个隔间/.test(x.plain)));
		assert.match(notes.join('\n'), /可能还在跑/);
		assert.equal(getMember(env.store, m.id)!.agent_pid, null);
	}
	// 进程已经结束：照常接着做
	{
		const { env, m, id } = await crashed();
		const dead = spawnSync(process.execPath, ['-e', '0']).pid!;
		updateMember(env.store, m.id, { agent_pid: dead });
		await makeHub(env).hub.recover();
		assert.equal(env.store.getTask(id)!.status, 'queued');
	}
	// 被打断的是按复核意见返工的一轮：意见留着、提示词里有；“必须有新改动”照样检查
	{
		const { env, m, id } = await crashed();
		env.store.updateTask(id, { feedback: '复核意见：add 要处理负数', feedback_by: 'claude' });
		const dsh = fakeAdapter([() => {}, () => {}]);
		const { runner, hub } = makeHub(env, {}, { dsh });
		await hub.recover();
		const t = env.store.getTask(id)!;
		assert.equal(t.feedback_by, 'restart:claude');
		assert.match(String(t.feedback), /调度器重启打断了你上一轮[\s\S]*复核意见：add 要处理负数/);
		// 隔间里做到一半的改动也没了：续做这一轮什么都没改 → 按“没有新改动”处理
		await git(GIT, m.dir, ['checkout', '--', '.']);
		await runner.drain();
		assert.match(dsh.inputs[0].prompt, /复核意见：add 要处理负数/);
		assert.ok(env.store.recentEvents(100, id).some((e) => /没有产生任何新改动/.test(e.message)));
	}
});

test('重启兜底：组长那件活、已经不在进行的组里还在跑的活，标成“需要处理”，不会一直显示运行中', async () => {
	const { env, fx, id } = await crashed();
	const lead = env.store.createTask({ project: 'p', title: '组长', spec: 'x', allow: [], readonly: [], agent: 'claude', maxAttempts: 1, teamId: fx.teamId, memberId: fx.leader.id, status: 'running' });
	env.store.db.prepare(`update tasks set kind = 'team-lead' where id = ?`).run(lead);
	const notes = await makeHub(env).hub.recover();
	assert.equal(env.store.getTask(lead)!.status, 'needs_human');
	assert.match(notes.join('\n'), /组长这一轮被打断了/);
	assert.equal(env.store.getTask(id)!.status, 'queued', '组员的活照常接着做');
	// 组已经结束，活还在跑
	env.store.updateTask(id, { status: 'running' });
	updateTeam(env.store, fx.teamId, { status: 'done' }, new Date().toISOString());
	await makeHub(env).hub.recover();
	assert.equal(env.store.getTask(id)!.status, 'needs_human');
	assert.match(String(env.store.getTask(id)!.reason), /工作组已经不在进行/);
});
