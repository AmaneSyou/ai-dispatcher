// 第 2b 步：什么时候叫醒组长（防抖 / 攒够 / 等太久 / 隔开 / 每小时上限）、组长正在跑时推送、漏答两次自动处理、
// 连续空转停下、重启时组长那一轮怎么接（第 20 节）、验收前的工作组检查、组规和提示词。全部假代理、临时目录
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { geminiNotes } from '../src/adapters/gemini.ts';
import { createTeam } from '../src/team/create.ts';
import { hivePaths } from '../src/team/dirs.ts';
import { teamPreGate } from '../src/team/gates.ts';
import { HIVE_VERSION } from '../src/team/hive.mjs';
import { leaderRules, memberRules, teamReminder } from '../src/team/prompts.ts';
import { recoverTeams } from '../src/team/recover.ts';
import { endWake, getMessage, getTeam, insertMessage, insertWake, issuesOf, membersOf, messagesOf, updateMember, updateTeam, wakesOf } from '../src/team/store.ts';
import { maybeWake } from '../src/team/wake.ts';
import type { TeamFixture } from './team-helpers.ts';
import { beat, openWindow, readReply, runHive, setupEnv, teamTask } from './team-helpers.ts';
import { draft, fastTeam, leadRunner, planText, pump, splitAdapter, until } from './team-lead-helpers.ts';

const iso = (ms: number) => new Date(ms).toISOString();

// 建好一个“进行中”的组：组长那件活 split（等叫醒），不启动调度器
async function running(over: Record<string, unknown> = {}) {
	const env = await setupEnv();
	fastTeam(env, over);
	const { runner } = leadRunner(env, {});
	const hub = runner.team;
	const { teamId, leaderTaskId } = await createTeam(env.cfg, env.store, { project: 'p', title: '叫醒', goal: 'g', leader: { agent: 'dsh' }, members: [{ agent: 'dsh' }, { agent: 'dsh' }] });
	updateTeam(env.store, teamId, { status: 'running' }, iso(Date.now()));
	env.store.updateTask(leaderTaskId, { status: 'split' });
	const seats = membersOf(env.store, teamId);
	return { env, hub, runner, teamId, leaderTaskId, lead: seats.find((m) => m.role === 'leader')!, m1: seats.find((m) => m.idx === 1)!, m2: seats.find((m) => m.idx === 2)! };
}

test('叫醒时机：非急事攒够 5 件或等满 2 分钟；急事过了防抖就叫；两次之间隔开；一小时叫太多次就停下等你', async () => {
	const { env, hub, teamId, leaderTaskId } = await running({ wakeDebounceSeconds: 5, wakeMinGapSeconds: 10, maxWakesPerHour: 3 });
	const team = () => getTeam(env.store, teamId)!;
	const lead = () => env.store.getTask(leaderTaskId)!;
	const msg = (kind: string, at: number) => insertMessage(env.store, teamId, { src: 'member:1', dst: 'leader', kind, state: kind === 'ask' ? 'open' : 'new', plain: `【${kind}】测试`, created_at: iso(at) });
	// 处理完一次叫醒：组长回 split，交给它的事算处理过
	const done = (at: number) => {
		const w = wakesOf(env.store, teamId).pop()!;
		env.store.db.prepare(`update team_messages set state = 'seen' where team_id = ? and dst = 'leader'`).run(teamId);
		endWake(env.store, w.id, 'ok', iso(at));
		env.store.updateTask(leaderTaskId, { status: 'split' });
	};
	const t0 = Date.now();
	for (let i = 0; i < 4; i++) msg('propose', t0);
	maybeWake(hub, team(), t0);
	assert.equal(lead().status, 'split', '4 件非急事、刚来：不叫');
	msg('propose', t0);
	maybeWake(hub, team(), t0);
	assert.equal(lead().status, 'queued', '攒够 5 件：叫醒');
	assert.equal(wakesOf(env.store, teamId).length, 1);
	assert.equal(wakesOf(env.store, teamId)[0].urgent, 0);
	assert.ok(messagesOf(env.store, teamId).some((m) => /【叫醒】调度器叫醒了组长（第 1 次）/.test(m.plain) && /提议加活/.test(m.plain)), '记了一条大白话');
	maybeWake(hub, team(), t0);
	assert.equal(wakesOf(env.store, teamId).length, 1, '已经排队了，不会再叫一次');
	done(t0 + 1000);
	// 急事：防抖 5 秒；上一次结束不到 10 秒也不叫
	msg('ask', t0 + 2000);
	maybeWake(hub, team(), t0 + 4000);
	assert.equal(lead().status, 'split', '防抖时间没到');
	maybeWake(hub, team(), t0 + 8000);
	assert.equal(lead().status, 'split', '离上一次叫醒结束不到 10 秒');
	maybeWake(hub, team(), t0 + 11_000);
	assert.equal(lead().status, 'queued');
	assert.equal(wakesOf(env.store, teamId)[1].urgent, 1);
	done(t0 + 12_000);
	// 一件非急事：等满 2 分钟才叫
	msg('say', t0 + 13_000);
	maybeWake(hub, team(), t0 + 13_000 + 60_000);
	assert.equal(lead().status, 'split');
	maybeWake(hub, team(), t0 + 13_000 + 120_000);
	assert.equal(lead().status, 'queued', '等满 2 分钟');
	done(t0 + 140_000);
	// 一小时里已经 3 次：不再叫，工作组停下等你
	msg('ask', t0 + 150_000);
	maybeWake(hub, team(), t0 + 170_000);
	assert.equal(lead().status, 'split');
	assert.equal(team().status, 'needs_you');
	assert.match(team().reason ?? '', /一小时里被叫醒了 3 次/);
	assert.equal(wakesOf(env.store, teamId).length, 3);
	// 组不在进行中：什么都不做
	maybeWake(hub, team(), t0 + 4000_000);
	assert.equal(wakesOf(env.store, teamId).length, 3);
});

test('组长正在跑：新来的事直接推进组长收件箱、算进这一次叫醒（不再排一次）', async () => {
	const { env, hub, teamId, leaderTaskId, lead } = await running();
	env.store.updateTask(leaderTaskId, { status: 'running' });
	const wid = insertWake(env.store, { teamId, taskId: leaderTaskId, cutoff: 0, reason: '测试', urgent: true, at: iso(Date.now()) });
	openWindow(env, lead);
	const id = insertMessage(env.store, teamId, { src: 'member:2', dst: 'leader', kind: 'ask', state: 'open', plain: '【提问】2 号问了个问题', body: '要不要支持负数？', created_at: iso(Date.now()) });
	const say = insertMessage(env.store, teamId, { src: 'member:1', dst: 'leader', kind: 'say', state: 'new', plain: '【消息】1 号说', created_at: iso(Date.now()) });
	maybeWake(hub, getTeam(env.store, teamId)!, Date.now());
	const f = path.join(hivePaths(lead.dir).inbox, `n-${String(id).padStart(6, '0')}.json`);
	assert.ok(fs.existsSync(f), '推进了组长收件箱');
	assert.equal(JSON.parse(fs.readFileSync(f, 'utf8')).text, '要不要支持负数？');
	assert.equal(getMessage(env.store, id)!.wake_id, wid);
	assert.equal(getMessage(env.store, id)!.state, 'open', '问题还等组长回答');
	assert.equal(getMessage(env.store, say)!.state, 'delivered');
	assert.equal(wakesOf(env.store, teamId).length, 1);
	assert.equal(env.store.getTask(leaderTaskId)!.status, 'running');
});

test('组长漏答：同一个问题两次叫醒都没回答 → 让组员自己判断；连续 3 次急事叫醒都没做事 → 工作组停下等你', async () => {
	const env = await setupEnv();
	fastTeam(env);
	const adapter = splitAdapter(
		[() => ({ finalText: planText([{ title: '实现 add', spec: '让 add 返回两数之和', allow: ['src/**'], to: 1, why: '基础' }]) }), () => ({ finalText: '看过了' }), () => ({ finalText: '看过了' }), () => ({ finalText: '看过了' })],
		[],
	);
	const { runner } = leadRunner(env, { dsh: adapter });
	const { teamId } = await createTeam(env.cfg, env.store, { project: 'p', title: '漏答', goal: 'g', leader: { agent: 'dsh' }, members: [{ agent: 'dsh' }] });
	const stop = pump(runner);
	try {
		await until(() => getTeam(env.store, teamId)!.status === 'running', '第一轮拆完活');
		const m1 = membersOf(env.store, teamId).find((m) => m.idx === 1)!;
		const tid = await teamTask(env, { teamId } as TeamFixture, m1, { status: 'running' });
		updateMember(env.store, m1.id, { current_task_id: tid });
		openWindow(env, m1);
		beat(m1);
		const r = await runHive(m1.dir, ['ask', '--wait', '1', '--file', draft(m1.dir, 'q.md', '要不要支持负数？')], null);
		// 叫醒不防抖，1 秒内可能已经自动处理完（0），也可能还在等（2）
		assert.ok([0, 2].includes(r.code), r.out);
		const q = messagesOf(env.store, teamId).filter((m) => m.kind === 'ask').pop()!;
		await until(() => getMessage(env.store, q.id)!.state === 'expired', '两次没回答后自动处理');
		// 回复文件由中转下一次扫描时写进收件箱
		await until(() => readReply(m1, q.client_id!) !== null, '自动回答写进收件箱');
		assert.equal(adapter.leaderInputs.length, 3, '第一轮 + 两次叫醒');
		assert.match(adapter.leaderInputs[1].prompt, new RegExp(`Q${q.id}`), '叫醒时把问题交给组长');
		assert.match(String(readReply(m1, q.client_id!)?.text), /按你自己的判断做/);
		assert.ok(issuesOf(env.store, teamId, 'open').some((i) => i.kind === 'ask_unanswered' && i.owner === 'user'));
		assert.ok(messagesOf(env.store, teamId).some((m) => m.ref_id === q.id && m.kind === 'system' && m.dst === 'all'), '大白话记了一条');
		// 第三次急事叫醒也没做事 → 停下
		beat(m1);
		await runHive(m1.dir, ['ask', '--wait', '1', '--file', draft(m1.dir, 'q2.md', '还有一个问题')], null);
		await until(() => getTeam(env.store, teamId)!.status === 'needs_you', '连续空转停下');
		assert.match(getTeam(env.store, teamId)!.reason ?? '', /连续 3 次/);
		assert.equal(adapter.leaderInputs.length, 4);
	} finally {
		stop();
		await runner.stop();
	}
});

test('重启恢复（第 20 节）：组长这一轮被打断 → 交给它的事放回待办、活回 split；第一轮被打断 → 重新排队；AI 进程还在 → 停下等你', async () => {
	// 进行中的组
	{
		const { env, hub, teamId, leaderTaskId, lead } = await running();
		env.store.updateTask(leaderTaskId, { status: 'running' });
		updateMember(env.store, lead.id, { run_started_at: iso(Date.now() - 5000), run_ended_at: null });
		const wid = insertWake(env.store, { teamId, taskId: leaderTaskId, cutoff: 0, reason: '测试', urgent: true, at: iso(Date.now() - 5000) });
		const ask = insertMessage(env.store, teamId, { src: 'member:1', dst: 'leader', kind: 'ask', state: 'open', plain: '【提问】', created_at: iso(Date.now() - 6000) });
		const say = insertMessage(env.store, teamId, { src: 'member:1', dst: 'leader', kind: 'say', state: 'delivered', plain: '【消息】', created_at: iso(Date.now() - 6000) });
		env.store.db.prepare('update team_messages set wake_id = ? where id in (?, ?)').run(wid, ask, say);
		const notes = await recoverTeams(hub);
		assert.match(notes.join('\n'), /组长这一轮被打断/);
		assert.equal(env.store.getTask(leaderTaskId)!.status, 'split');
		assert.equal(getMessage(env.store, say)!.state, 'new', '推给组长、它没处理的放回待办');
		assert.equal(getMessage(env.store, say)!.wake_id, null);
		assert.equal(getMessage(env.store, ask)!.state, 'open');
		const w = wakesOf(env.store, teamId)[0];
		assert.equal(w.outcome, 'interrupted');
		assert.ok(w.ended_at);
		assert.equal(getTeam(env.store, teamId)!.status, 'running');
		// 接着会再叫醒（快速配置不防抖）
		maybeWake(hub, getTeam(env.store, teamId)!, Date.now());
		assert.equal(env.store.getTask(leaderTaskId)!.status, 'queued');
	}
	// 第一轮被打断（组还在 forming）
	{
		const env = await setupEnv();
		fastTeam(env);
		const { runner } = leadRunner(env, {});
		const { teamId, leaderTaskId } = await createTeam(env.cfg, env.store, { project: 'p', title: '第一轮', goal: 'g', leader: { agent: 'dsh' }, members: [{ agent: 'dsh' }] });
		env.store.updateTask(leaderTaskId, { status: 'running' });
		insertWake(env.store, { teamId, taskId: leaderTaskId, cutoff: 0, reason: '第一批', first: true, at: iso(Date.now()) });
		await recoverTeams(runner.team);
		assert.equal(env.store.getTask(leaderTaskId)!.status, 'queued', '重新拆活');
		assert.equal(getTeam(env.store, teamId)!.status, 'forming');
	}
	// 上一轮的 AI 进程好像还在（用测试进程自己的进程号）
	{
		const { env, hub, teamId, leaderTaskId, lead } = await running();
		env.store.updateTask(leaderTaskId, { status: 'running' });
		updateMember(env.store, lead.id, { agent_pid: process.pid });
		insertWake(env.store, { teamId, taskId: leaderTaskId, cutoff: 0, reason: '测试', at: iso(Date.now()) });
		await recoverTeams(hub);
		assert.equal(env.store.getTask(leaderTaskId)!.status, 'needs_human');
		assert.equal(getTeam(env.store, teamId)!.status, 'needs_you');
		assert.match(getTeam(env.store, teamId)!.reason ?? '', /还在运行/);
		assert.equal(membersOf(env.store, teamId).find((m) => m.role === 'leader')!.agent_pid, null, '进程号清掉');
	}
});

test('验收前的工作组检查：个人日志挪进杂物、冲突标记判失败、改了别人认领的文件只提醒', async () => {
	const { env, hub, teamId, m1, m2 } = await running();
	const tid = await teamTask(env, { teamId } as TeamFixture, m1, { status: 'running', allow: ['src/**'] });
	updateMember(env.store, m1.id, { current_task_id: tid });
	// 2 号认领了 src/add.js
	const t2 = await teamTask(env, { teamId } as TeamFixture, m2, { status: 'running', allow: ['src/**'] });
	updateMember(env.store, m2.id, { current_task_id: t2 });
	openWindow(env, m2);
	beat(m2);
	const c = await runHive(m2.dir, ['claim', 'src/add.js'], hub);
	assert.equal(c.code, 0, c.out);
	fs.writeFileSync(path.join(m1.dir, 'task-log.md'), '组员照全局说明写的日志\n');
	fs.mkdirSync(path.join(m1.dir, 'docs'), { recursive: true });
	fs.writeFileSync(path.join(m1.dir, 'docs', '工作日志-1.md'), 'x\n');
	fs.writeFileSync(path.join(m1.dir, 'notes.md'), '别的超范围文件照常算\n');
	fs.writeFileSync(path.join(m1.dir, 'src', 'add.js'), '<<<<<<< HEAD\nexport const add = (a, b) => a + b;\n=======\nexport const add = (a, b) => b + a;\n>>>>>>> other\n');
	const g = await teamPreGate(env.cfg, env.store, env.store.getTask(tid)!, iso(Date.now()));
	assert.deepEqual(g.moved.sort(), ['docs/工作日志-1.md', 'task-log.md']);
	assert.ok(!fs.existsSync(path.join(m1.dir, 'task-log.md')));
	assert.ok(fs.readdirSync(hivePaths(m1.dir).misc).some((f) => f.endsWith('task-log.md')), '挪进了 .hive\\杂物');
	assert.ok(fs.existsSync(path.join(m1.dir, 'notes.md')), '不是日志名字的不挪');
	const mark = g.extra.find((x) => x.name === '冲突标记')!;
	assert.equal(mark.ok, false);
	assert.match(mark.detail, /冲突标记/);
	assert.equal(g.warnings.length, 1);
	assert.match(g.warnings[0], /2 号.*认领的 src\/add\.js/);
	assert.ok(messagesOf(env.store, teamId).some((m) => m.dst === 'member:2' && /【冲突】/.test(m.plain)), '告诉了认领的人');
	assert.ok(messagesOf(env.store, teamId).some((m) => m.dst === 'leader' && /【冲突】/.test(m.plain)), '告诉了组长');
	// 改好以后冲突标记这一项通过
	fs.writeFileSync(path.join(m1.dir, 'src', 'add.js'), 'export const add = (a, b) => a + b;\n');
	const g2 = await teamPreGate(env.cfg, env.store, env.store.getTask(tid)!, iso(Date.now()));
	assert.equal(g2.extra.find((x) => x.name === '冲突标记')!.ok, true);
	// 组长那件活不查
	const lead = await teamPreGate(env.cfg, env.store, env.store.getTask(getTeam(env.store, teamId)!.leader_task_id!)!, iso(Date.now()));
	assert.deepEqual(lead, { moved: [], extra: [], warnings: [] });
});

test('组规和提示词：组员版写清退出码 5 和“最终结果看 inbox”；组长版有命令表；Gemini 放行组员工具时多一行用法；工具版本 3b-1', () => {
	const ctx = { teamId: 3, seat: 1, agent: 'dsh', model: 'deepseek-v4', leader: 'Claude', others: ['2 号：Gemini'], waitSec: 300, goal: '修 add', seats: ['1 号：DeepSeek'] };
	const m = memberRules(ctx);
	assert.match(m, /5 信没发出去/);
	assert.match(m, /原样再运行一次/);
	assert.match(m, /第二次的最终结果.*inbox/);
	assert.match(m, /request --kind install --cmd/);
	assert.match(m, /--target tools/);
	assert.match(m, /不要写任务日志/);
	assert.match(m, /约 5 分钟/);
	assert.match(teamReminder(), /inbox/);
	const l = leaderRules(ctx);
	assert.match(l, /工作组 #3 的组长/);
	assert.match(l, /5 信没发出去/);
	for (const cmd of ['answer', 'decide', 'add', 'tell', 'status']) assert.match(l, new RegExp(`hive\\.mjs ${cmd}`), `组长命令 ${cmd}`);
	assert.match(geminiNotes(['node .hive/hive.mjs']), /工作组工具：运行 node \.hive\/hive\.mjs/);
	assert.doesNotMatch(geminiNotes(['node --test']), /工作组工具/);
	assert.equal(HIVE_VERSION, '3b-1');
});

test('组长目录的 .hive 被换成联接：中转不往外面写；叫醒组长那一轮先修回真文件夹再开工', async () => {
	const env = await setupEnv();
	fastTeam(env);
	let wasLink: boolean | null = null;
	const adapter = splitAdapter(
		[
			() => ({ finalText: planText([{ title: '实现 add', spec: '让 add 返回两数之和', allow: ['src/**'], to: 1, why: '基础' }]) }),
			(i) => {
				wasLink = fs.lstatSync(path.join(i.worktree, '.hive')).isSymbolicLink();
				return { finalText: '看过了' };
			},
		],
		[],
	);
	const { runner } = leadRunner(env, { dsh: adapter });
	const { teamId, leaderTaskId } = await createTeam(env.cfg, env.store, { project: 'p', title: '联接', goal: 'g', leader: { agent: 'dsh' }, members: [{ agent: 'dsh' }] });
	const stop = pump(runner);
	try {
		await until(() => getTeam(env.store, teamId)!.status === 'running' && env.store.getTask(leaderTaskId)!.status === 'split', '第一轮拆完活');
		const lead = membersOf(env.store, teamId).find((m) => m.role === 'leader')!;
		const victim = path.join(env.root, '受害目录');
		fs.mkdirSync(victim);
		fs.writeFileSync(path.join(victim, '.gitignore'), 'node_modules/\n');
		const before = fs.readdirSync(victim).sort();
		fs.rmSync(path.join(lead.dir, '.hive'), { recursive: true, force: true });
		fs.symlinkSync(victim, path.join(lead.dir, '.hive'), 'junction');
		insertMessage(env.store, teamId, { src: 'member:1', dst: 'leader', kind: 'ask', state: 'open', plain: '【提问】1 号问了个问题', body: '要不要支持负数？', created_at: iso(Date.now()) });
		await until(() => adapter.leaderInputs.length === 2 && env.store.getTask(leaderTaskId)!.status === 'split', '叫醒组长那一轮跑完');
		assert.equal(wasLink, false, '开工时 .hive 已经是真文件夹');
		assert.ok(fs.existsSync(hivePaths(lead.dir).script));
		assert.deepEqual(fs.readdirSync(victim).sort(), before, '外面的目录一个文件都没多');
		assert.equal(fs.readFileSync(path.join(victim, '.gitignore'), 'utf8'), 'node_modules/\n');
	} finally {
		stop();
		await runner.stop();
	}
});
