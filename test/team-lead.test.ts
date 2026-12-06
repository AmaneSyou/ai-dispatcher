// 第 2b 步：建组、组长第一轮、叫醒组长、组长命令（answer / add / tell / status）。全部假代理、临时目录
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { approveFirstBatch } from '../src/team/api.ts';
import { createTeam, TeamInputError } from '../src/team/create.ts';
import { hivePaths, teamLayout } from '../src/team/dirs.ts';
import { getTeam, issuesOf, membersOf, messagesOf, teamTasks, updateMember, wakesOf } from '../src/team/store.ts';
import { git } from '../src/git.ts';
import { beat, GIT, openWindow, readReply, runHive, setupEnv } from './team-helpers.ts';
import { draft, fastTeam, leadRunner, planText, pump, splitAdapter, until } from './team-lead-helpers.ts';

const item = (over: Record<string, unknown> = {}) => ({ title: '实现 add', spec: '让 add 返回两数之和，node --test 要通过', allow: ['src/**'], to: 1, why: '最基础的一件', ...over });

// 模拟第 3 步的派活：把任务池里的一件交给座位、指到它的隔间
async function hand(env: Awaited<ReturnType<typeof setupEnv>>, taskId: number, seatIdx: number) {
	const t = env.store.getTask(taskId)!;
	const seat = membersOf(env.store, t.team_id!).find((m) => m.role === 'member' && m.idx === seatIdx)!;
	const sha = (await git(GIT, seat.dir, ['rev-parse', 'HEAD'])).trim();
	const branch = (await git(GIT, seat.dir, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
	env.store.updateTask(taskId, { status: 'queued', worktree: seat.dir, base_sha: sha, branch, member_id: seat.id, agent: seat.agent });
	updateMember(env.store, seat.id, { current_task_id: taskId });
	return seat;
}

test('端到端：建组 → 组长第一轮拆活进任务池 → 组员 ask → 叫醒组长（假代理）→ 组长 answer → 组员收到回答、做完、待你验收', async () => {
	const env = await setupEnv();
	// 这条测的是第 2b 步的过渡行为（活停在任务池里、由 hand() 手动派）：关掉第 3a 步的自动派活。自动派活的端到端见 team-pool.test.ts
	fastTeam(env, { autoAssign: false });
	let ask = { code: -1, out: '' };
	let answer = { code: -1, out: '' };
	const adapter = splitAdapter(
		[
			() => ({ finalText: planText([item()]) }),
			async (i) => {
				const qid = Number(/### Q(\d+)/.exec(i.prompt)?.[1]);
				const f = draft(i.worktree, 'a.md', '要支持负数，直接 return a + b');
				answer = await runHive(i.worktree, ['answer', `Q${qid}`, '--file', f], null);
				// 组长在自己目录里乱改的东西会被丢掉
				fs.writeFileSync(path.join(i.worktree, 'src', 'add.js'), '组长不该改这里\n');
				return { finalText: '回答了 1 号的问题' };
			},
		],
		[
			async (i) => {
				const f = draft(i.worktree, 'q.md', 'add 要不要支持负数？');
				ask = await runHive(i.worktree, ['ask', '--file', f], null);
				fs.writeFileSync(path.join(i.worktree, 'src', 'add.js'), 'export const add = (a, b) => a + b;\n');
				return { finalText: '做完了：add 返回 a + b，node --test 通过' };
			},
		],
	);
	const { runner, logs } = leadRunner(env, { dsh: adapter });
	const { teamId, leaderTaskId, dir } = await createTeam(env.cfg, env.store, { project: 'p', title: '修 add', goal: '把 add 做对', leader: { agent: 'dsh' }, members: [{ agent: 'dsh' }] });
	// 建好了：组长目录（分离 HEAD）、组员隔间、工作组分支、组长那件活排队等第一轮
	assert.ok(fs.existsSync(path.join(teamLayout(dir).leader, '.git')));
	assert.ok(fs.existsSync(path.join(teamLayout(dir).leader, '.hive', 'hive.mjs')));
	const seat1 = membersOf(env.store, teamId).find((m) => m.idx === 1)!;
	assert.ok(fs.existsSync(path.join(seat1.dir, '.git')), '组员隔间建好了');
	assert.equal((await git(GIT, env.repo, ['rev-parse', '--verify', `team/${teamId}/main`])).trim().length, 40);
	assert.equal(env.store.getTask(leaderTaskId)!.status, 'queued');
	assert.equal(env.store.getTask(leaderTaskId)!.kind, 'team-lead');
	const stop = pump(runner);
	let itemId = 0;
	try {
		await until(() => getTeam(env.store, teamId)!.status === 'running' && env.store.getTask(leaderTaskId)!.status === 'split', `组长第一轮结束\n${logs.join('\n')}`);
		const pool = teamTasks(env.store, teamId).filter((t) => t.kind !== 'team-lead');
		assert.equal(pool.length, 1);
		assert.equal(pool[0].status, 'pooled');
		assert.equal(pool[0].member_id, seat1.id, '按方案里的 to 交给 1 号');
		assert.equal(pool[0].origin, 'leader');
		assert.equal(pool[0].parent_id, leaderTaskId);
		assert.match(adapter.leaderInputs[0].prompt, /拆出第一批活/);
		assert.match(adapter.leaderInputs[0].prompt, /answer --file/);
		itemId = pool[0].id;
		await hand(env, itemId, 1);
		await until(() => ['passed', 'needs_human', 'failed'].includes(env.store.getTask(itemId)!.status), `组员做完\n${logs.join('\n')}`);
	} finally {
		stop();
		await runner.stop();
	}
	assert.equal(answer.code, 0, answer.out);
	assert.equal(ask.code, 0, ask.out);
	assert.match(ask.out, /要支持负数/, '组员在等的过程中收到了组长的回答');
	const t = env.store.getTask(itemId)!;
	assert.equal(t.status, 'passed', `${t.reason}\n${t.last_report}`);
	// 组员第一轮的提示词带完整组规（简体中文、退出码 5、结果看 inbox、不写任务日志）
	const mp = adapter.memberInputs[0].prompt;
	assert.match(mp, /你在一个工作组里/);
	assert.match(mp, /简体中文大白话/);
	assert.match(mp, /5 信没发出去/);
	assert.match(mp, /用 inbox 看/);
	assert.match(mp, /不要写任务日志/);
	assert.match(mp, /say --progress/);
	assert.match(mp, /quota/);
	// 叫醒：第一轮 + 因为问题叫醒一次；第二次是同一会话续聊（只给要处理的事）
	const wakes = wakesOf(env.store, teamId);
	assert.equal(wakes.length, 2);
	assert.equal(wakes[0].first, 1);
	assert.ok(wakes.every((w) => w.outcome === 'ok'));
	assert.ok(wakes[1].actions >= 1, '组长这次做了事（answer）');
	assert.equal(adapter.leaderInputs[1].sessionId, 'fake-session');
	assert.match(adapter.leaderInputs[1].prompt, /调度器第 2 次叫醒你/);
	assert.ok(adapter.leaderInputs[1].allowCommands.some((c) => /hive\.mjs/.test(c)));
	const msgs = messagesOf(env.store, teamId);
	assert.ok(msgs.some((m) => /【叫醒】调度器叫醒了组长（第 2 次）/.test(m.plain)));
	assert.ok(msgs.some((m) => /【回答】组长回答了 1 号.*的 Q\d+/.test(m.plain)));
	assert.ok(msgs.some((m) => /【开工】你建了工作组/.test(m.plain)));
	assert.equal(msgs.find((m) => m.kind === 'ask')!.state, 'answered');
	// 组长目录里的改动被丢掉了
	assert.equal((await git(GIT, teamLayout(dir).leader, ['status', '--porcelain'])).trim(), '');
	assert.equal(getTeam(env.store, teamId)!.status, 'running');
});

test('建组：组长可以是 DeepSeek，组员混用不同家 / 模型；同一家座位比同时运行数多时提示轮流；输入不对不留记录', async () => {
	const env = await setupEnv();
	env.cfg.agents.claude = { enabled: true, concurrency: 1, maxAttempts: 2, timeoutMinutes: 1 };
	const r = await createTeam(env.cfg, env.store, {
		project: 'p',
		title: '混合',
		goal: '试试',
		leader: { agent: 'dsh', model: 'deepseek-chat' },
		members: [{ agent: 'dsh' }, { agent: 'dsh' }, { agent: 'dsh' }, { agent: 'claude', model: 'claude-opus-5-5' }],
	});
	const seats = membersOf(env.store, r.teamId);
	assert.deepEqual(
		seats.map((m) => [m.role, m.agent, m.model]),
		[
			['leader', 'dsh', 'deepseek-chat'],
			['member', 'dsh', null],
			['member', 'dsh', null],
			['member', 'dsh', null],
			['member', 'claude', 'claude-opus-5-5'],
		],
	);
	assert.equal(env.store.getTask(r.leaderTaskId)!.model, 'deepseek-chat');
	assert.ok(messagesOf(env.store, r.teamId).some((m) => /DeepSeek有 3 个座位，但同时只能跑 2 个/.test(m.plain)));
	const before = env.store.db.prepare('select count(*) as n from teams').get() as { n: number };
	const bad = async (over: Record<string, unknown>, re: RegExp) => {
		await assert.rejects(createTeam(env.cfg, env.store, { project: 'p', title: 't', goal: 'g', leader: { agent: 'dsh' }, ...over }), (e: unknown) => e instanceof TeamInputError && re.test(e.message));
	};
	await bad({ project: 'nope' }, /没有项目/);
	await bad({ leader: { agent: 'codex' } }, /没有启用/);
	await bad({ members: Array.from({ length: 5 }, () => ({ agent: 'dsh' })) }, /最多 4 个/);
	await bad({ leader: { agent: 'dsh', effort: 'high' } }, /DSH|强度/);
	await bad({ goal: '' }, /都要写/);
	assert.equal((env.store.db.prepare('select count(*) as n from teams').get() as { n: number }).n, before.n, '输入不对时一个组都没建');
});

test('第一批先给你看：没指定组员时组长在方案里提议，你批准后建座位和隔间、活进任务池', async () => {
	const env = await setupEnv();
	fastTeam(env);
	const adapter = splitAdapter([() => ({ finalText: planText([item(), item({ title: '补测试', to: 'any', allow: ['src/b.js'] })], { members: [{ agent: 'dsh', why: '便宜' }] }) })], []);
	const { runner } = leadRunner(env, { dsh: adapter });
	const { teamId, leaderTaskId } = await createTeam(env.cfg, env.store, { project: 'p', title: '先看方案', goal: '把 add 做对', leader: { agent: 'dsh' }, approveFirst: true });
	await runner.drain();
	assert.match(adapter.leaderInputs[0].prompt, /members/, '没组员时提示词让组长提议组员');
	const team = getTeam(env.store, teamId)!;
	assert.equal(team.status, 'forming', '等你批准');
	assert.equal(env.store.getTask(leaderTaskId)!.status, 'split');
	assert.equal(teamTasks(env.store, teamId).filter((t) => t.kind !== 'team-lead').length, 0, '还没进任务池');
	assert.ok(issuesOf(env.store, teamId, 'open').some((i) => i.kind === 'plan_wait' && i.owner === 'user'));
	assert.ok(messagesOf(env.store, teamId).some((m) => /等你看过、批准后才进任务池/.test(m.plain)));
	const msg = await approveFirstBatch(env.cfg, env.store, teamId);
	assert.match(msg, /2 件/);
	const seats = membersOf(env.store, teamId).filter((m) => m.role === 'member');
	assert.equal(seats.length, 1);
	assert.ok(fs.existsSync(path.join(seats[0].dir, '.git')), '批准时建了隔间');
	const pool = teamTasks(env.store, teamId).filter((t) => t.kind !== 'team-lead');
	assert.deepEqual(
		pool.map((t) => [t.status, t.member_id]),
		[
			['pooled', seats[0].id],
			['pooled', null],
		],
	);
	assert.equal(getTeam(env.store, teamId)!.status, 'running');
	assert.equal(issuesOf(env.store, teamId, 'open').filter((i) => i.kind === 'plan_wait').length, 0);
	await assert.rejects(approveFirstBatch(env.cfg, env.store, teamId), /没有等你批准/);
});

test('组长第一轮交的方案不能用：带着问题再叫一次；连续不行就停下等你', async () => {
	const env = await setupEnv();
	fastTeam(env);
	const adapter = splitAdapter([() => ({ finalText: '我觉得先这样吧（没有 json）' }), () => ({ finalText: planText([item({ allow: [] })]) }), () => ({ finalText: planText([item()]) })], []);
	const { runner } = leadRunner(env, { dsh: adapter });
	const { teamId, leaderTaskId } = await createTeam(env.cfg, env.store, { project: 'p', title: '重来', goal: 'g', leader: { agent: 'dsh' }, members: [{ agent: 'dsh' }] });
	await runner.drain();
	// 第二轮：提示词带上上一轮的问题；allow 是空的也不行 → dsh 最多 2 轮 → 停下
	assert.match(adapter.leaderInputs[1].prompt, /上一轮的问题[\s\S]*json/);
	assert.equal(adapter.leaderInputs.length, 2);
	assert.equal(env.store.getTask(leaderTaskId)!.status, 'needs_human');
	assert.match(String(env.store.getTask(leaderTaskId)!.reason), /allow/);
	assert.equal(getTeam(env.store, teamId)!.status, 'needs_you');
});

test('组长命令：add 进任务池（--first 排前面）、写错 / 超上限回执；tell 推给组员；status 看概况；answer 批量', async () => {
	const env = await setupEnv();
	fastTeam(env);
	const { runner } = leadRunner(env, {});
	const hub = runner.team;
	const { teamId, leaderTaskId } = await createTeam(env.cfg, env.store, { project: 'p', title: '命令', goal: 'g', leader: { agent: 'dsh' }, members: [{ agent: 'dsh' }, { agent: 'dsh' }] });
	// 第 5c 步（冒烟 K9）：组还在拆第一批活（forming）时组长的 add / assign 不收。这条测的是开工以后的组长命令：先当第一批已经批准、组在干活
	env.store.db.prepare(`update teams set status = 'running' where id = ?`).run(teamId);
	const seats = membersOf(env.store, teamId);
	const lead = seats.find((m) => m.role === 'leader')!;
	const [m1, m2] = seats.filter((m) => m.role === 'member');
	openWindow(env, lead);
	beat(lead);
	const L = lead.dir;
	// add
	let r = await runHive(L, ['add', '--file', draft(L, 'add.json', JSON.stringify({ items: [item(), item({ title: '第二件', to: 'any', depends_on: [] })] }))], hub);
	assert.equal(r.code, 0, r.out);
	let pool = teamTasks(env.store, teamId).filter((t) => t.kind !== 'team-lead');
	assert.deepEqual(
		pool.map((t) => [t.status, t.member_id, t.origin, t.pool_order, t.parent_id]),
		[
			['pooled', m1.id, 'leader', 100, leaderTaskId],
			['pooled', null, 'leader', 100, leaderTaskId],
		],
	);
	r = await runHive(L, ['add', '--first', '--file', draft(L, 'add2.json', JSON.stringify([item({ title: '急的', to: 2, depends_on: [pool[0].id] })]))], hub);
	assert.equal(r.code, 0, r.out);
	pool = teamTasks(env.store, teamId).filter((t) => t.kind !== 'team-lead');
	assert.equal(pool[2].pool_order, 10);
	assert.equal(pool[2].member_id, m2.id);
	assert.deepEqual(pool[2].depends_on, [pool[0].id]);
	// 写错：没 allow → 1；依赖不是本组的活 → 3；座位不存在 → 3；不是 json → 1
	r = await runHive(L, ['add', '--file', draft(L, 'bad1.json', JSON.stringify([item({ allow: [] })]))], hub);
	assert.equal(r.code, 1, r.out);
	assert.match(r.out, /allow/);
	r = await runHive(L, ['add', '--file', draft(L, 'bad2.json', JSON.stringify([item({ depends_on: [99999] })]))], hub);
	assert.equal(r.code, 3, r.out);
	r = await runHive(L, ['add', '--file', draft(L, 'bad3.json', JSON.stringify([item({ to: 7 })]))], hub);
	assert.equal(r.code, 3, r.out);
	r = await runHive(L, ['add', '--file', draft(L, 'bad4.json', '{不是 json')], hub);
	assert.equal(r.code, 1, r.out);
	// 超过组的上限
	env.store.db.prepare('update teams set max_items = 4 where id = ?').run(teamId);
	r = await runHive(L, ['add', '--file', draft(L, 'lim.json', JSON.stringify([item(), item()]))], hub);
	assert.equal(r.code, 3, r.out);
	assert.match(r.out, /最多 4 件/);
	assert.equal(teamTasks(env.store, teamId).filter((t) => t.kind !== 'team-lead').length, 3, '超上限的一件都没加');
	// tell：推进 1 号的收件箱
	r = await runHive(L, ['tell', '1', '先做 add，测试放最后'], hub);
	assert.equal(r.code, 0, r.out);
	hub.scanOnce();
	const inbox = fs.readdirSync(hivePaths(m1.dir).inbox).filter((f) => f.startsWith('n-'));
	assert.ok(inbox.some((f) => /先做 add/.test(fs.readFileSync(path.join(hivePaths(m1.dir).inbox, f), 'utf8'))));
	assert.equal(fs.readdirSync(hivePaths(m2.dir).inbox).filter((f) => f.startsWith('n-')).length, 0, '没发给 2 号');
	r = await runHive(L, ['tell', '9', '你好'], hub);
	assert.equal(r.code, 3);
	// status
	r = await runHive(L, ['status'], hub);
	assert.equal(r.code, 0, r.out);
	assert.match(r.out, /任务池/);
	assert.match(r.out, /急的/);
	// answer 一次答多个：一个问题 + 一个不存在的
	updateMember(env.store, m1.id, { run_started_at: new Date(Date.now() - 1000).toISOString(), run_ended_at: null });
	fs.mkdirSync(hivePaths(m1.dir).outbox, { recursive: true });
	fs.writeFileSync(path.join(hivePaths(m1.dir).outbox, '1700000000000-qqqq.json'), JSON.stringify({ v: 1, client_id: '1700000000000-qqqq', cmd: 'ask', body: '要不要写测试？' }));
	hub.scanOnce();
	const q = messagesOf(env.store, teamId).find((m) => m.kind === 'ask')!;
	r = await runHive(L, ['answer', '--file', draft(L, 'ans.md', `## Q${q.id}\n要写，放 test/add.test.js\n\n## Q99999\n这个不存在\n`)], hub);
	assert.equal(r.code, 0, r.out);
	assert.match(r.out, /Q\d+ 已回答/);
	assert.match(r.out, /Q99999/);
	hub.scanOnce();
	assert.equal(readReply(m1, '1700000000000-qqqq')?.code, 'ANSWERED');
	assert.match(String(readReply(m1, '1700000000000-qqqq')?.text), /放 test\/add\.test\.js/);
	// 都不对 → 3
	r = await runHive(L, ['answer', 'Q99999', '--file', draft(L, 'ans2.md', '没有这个')], hub);
	assert.equal(r.code, 3, r.out);
	// 组长的 handoff 第 5 步接上了：不在收尾时交 → 被拒（退出码 3），说明只在收尾时交（以前断言“不支持”，第 5 步改）
	r = await runHive(L, ['handoff', '--file', draft(L, 'h.md', '交接')], hub);
	assert.equal(r.code, 3);
	assert.match(r.out, /只在收尾时交/);
});
