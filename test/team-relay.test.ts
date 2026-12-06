// 中转 TeamHub：收件窗口、幂等入库、回执、坏信、频率、组长命令的口子、快照、事件翻译、推送、等太久
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { CmdHandler } from '../src/team/commands.ts';
import { hivePaths, teamLayout } from '../src/team/dirs.ts';
import { estimateQuota } from '../src/team/quota-est.ts';
import { getMember, insertMessage, issuesOf, messagesOf, updateMember } from '../src/team/store.ts';
import { drop, makeHub, makeTeam, openWindow, readReply, setupEnv, teamTask } from './team-helpers.ts';

async function ready(opts: Parameters<typeof makeHub>[1] = {}) {
	const env = await setupEnv();
	const fx = await makeTeam(env, ['dsh', 'dsh']);
	const [m1, m2] = fx.members;
	const t1 = await teamTask(env, fx, m1);
	updateMember(env.store, m1.id, { current_task_id: t1 });
	openWindow(env, m1);
	const made = makeHub(env, opts);
	return { env, fx, m1, m2, t1, ...made };
}

test('中转：收下一封 say → 入库、回执、原信进 done、写进组聊记录.md；同一封再来不重复', async () => {
	const { env, fx, m1, hub } = await ready();
	drop(m1, '1700000000000-aaaa', { cmd: 'say', args: { to: 'all' }, body: '大家好' });
	hub.scanOnce();
	const rows = messagesOf(env.store, fx.teamId).filter((x) => x.kind === 'say');
	assert.equal(rows.length, 1);
	assert.equal(rows[0].src, 'member:1');
	assert.equal(rows[0].dst, 'all');
	assert.equal(readReply(m1, '1700000000000-aaaa')?.code, 'OK');
	assert.ok(fs.existsSync(path.join(hivePaths(m1.dir).outboxDone, '1700000000000-aaaa.json')));
	assert.match(fs.readFileSync(teamLayout(fx.teamDir).chatLog, 'utf8'), /【消息】1 号对全组说：大家好/);
	// 模拟“入库后、写回执前崩溃”：回执没写、信又出现在发件箱
	env.store.db.prepare('update team_messages set reply_written = 0 where id = ?').run(rows[0].id);
	fs.rmSync(path.join(hivePaths(m1.dir).inbox, 're-1700000000000-aaaa.json'));
	drop(m1, '1700000000000-aaaa', { cmd: 'say', args: { to: 'all' }, body: '大家好' });
	hub.scanOnce();
	assert.equal(messagesOf(env.store, fx.teamId).filter((x) => x.kind === 'say').length, 1, '只执行一次');
	assert.equal(readReply(m1, '1700000000000-aaaa')?.code, 'OK', '回执补上了');
	// 信里写的身份不算数：按目录认
	drop(m1, '1700000000001-bbbb', { cmd: 'say', body: '冒充', src: 'leader', from: 'leader' });
	hub.scanOnce();
	assert.equal(messagesOf(env.store, fx.teamId).find((x) => x.body === '冒充')?.src, 'member:1');
});

test('中转：.part 不碰；坏 JSON 连续 3 次才判坏信（挪进 bad 并写原因）', async () => {
	const { m1, hub } = await ready();
	const box = hivePaths(m1.dir).outbox;
	fs.writeFileSync(path.join(box, '1700000000000-cccc.json.part'), '{"cmd":"say"');
	drop(m1, '1700000000000-dddd', {}, '{"cmd": "say", ');
	hub.scanOnce();
	hub.scanOnce();
	assert.ok(fs.existsSync(path.join(box, '1700000000000-dddd.json')), '前两次可能刚好在改名，先不动');
	hub.scanOnce();
	assert.ok(fs.existsSync(path.join(hivePaths(m1.dir).outboxBad, '1700000000000-dddd.json')));
	assert.match(fs.readFileSync(path.join(hivePaths(m1.dir).outboxBad, '1700000000000-dddd.why.txt'), 'utf8'), /读不懂/);
	assert.equal(readReply(m1, '1700000000000-dddd')?.code, 'BAD_ARGS');
	assert.ok(fs.existsSync(path.join(box, '1700000000000-cccc.json.part')), '.part 留着不动');
});

test('中转：不在运行期间写的信不收（防冒充），一轮结束后 15 秒内的照收', async () => {
	const { env, fx, m1, m2, hub } = await ready();
	// 2 号从来没运行过
	drop(m2, '1700000000000-eeee', { cmd: 'say', body: '我没在跑' });
	// 1 号上一轮 1 分钟前就结束了
	updateMember(env.store, m1.id, { run_started_at: new Date(Date.now() - 120_000).toISOString(), run_ended_at: new Date(Date.now() - 60_000).toISOString() });
	drop(m1, '1700000000000-ffff', { cmd: 'say', body: '太晚了' });
	hub.scanOnce();
	assert.equal(readReply(m2, '1700000000000-eeee')?.code, 'BAD_ARGS');
	assert.match(String(readReply(m1, '1700000000000-ffff')?.text), /不是在你运行期间写的/);
	assert.equal(messagesOf(env.store, fx.teamId).filter((x) => x.kind === 'say').length, 0);
	// 刚结束 5 秒：照收
	updateMember(env.store, m1.id, { run_ended_at: new Date(Date.now() - 5_000).toISOString() });
	drop(m1, '1700000000001-ffff', { cmd: 'say', body: '刚结束' });
	hub.scanOnce();
	assert.equal(readReply(m1, '1700000000001-ffff')?.code, 'OK');
});

test('中转：频率限制、同时最多 2 个没回的问题、组员发组长命令', async () => {
	const { env, fx, m1, hub } = await ready();
	const at = new Date().toISOString();
	for (let i = 0; i < 30; i++) insertMessage(env.store, fx.teamId, { src: 'member:1', dst: 'leader', kind: 'say', state: 'logged', plain: 'x', client_id: `old-${i}`, created_at: at });
	drop(m1, '1700000000000-gggg', { cmd: 'say', body: '第 31 封' });
	hub.scanOnce();
	assert.equal(readReply(m1, '1700000000000-gggg')?.code, 'RATE_LIMIT');
	env.store.db.prepare(`delete from team_messages where kind = 'say'`).run();
	drop(m1, '1700000000001-q001', { cmd: 'ask', body: '问题一' });
	drop(m1, '1700000000002-q002', { cmd: 'ask', body: '问题二' });
	hub.scanOnce();
	assert.equal(getMember(env.store, m1.id)?.state, 'asking');
	assert.ok(fs.existsSync(path.join(hivePaths(m1.dir).inbox, 'ack-1700000000001-q001.json')), '问题先给编号');
	drop(m1, '1700000000003-q003', { cmd: 'ask', body: '问题三' });
	hub.scanOnce();
	assert.equal(readReply(m1, '1700000000003-q003')?.code, 'RATE_LIMIT');
	drop(m1, '1700000000004-hhhh', { cmd: 'merge-main', body: '合吧' });
	hub.scanOnce();
	assert.equal(readReply(m1, '1700000000004-hhhh')?.code, 'NOT_LEADER');
	assert.match(messagesOf(env.store, fx.teamId).at(-1)!.plain, /1 号发了组长命令 merge-main，没执行/);
});

test('中转：给第 2b 步留的口子——组长命令、权限申请、叫醒组长都能挂上', async () => {
	const { env, fx, m1, hub } = await ready();
	const seen: string[] = [];
	const answer: CmdHandler = (ctx) => {
		seen.push(`${ctx.member.role}:${ctx.msg.cmd}:${(ctx.msg.args.pos as string[]).join(',')}`);
		return { row: { dst: 'all', kind: 'answer', state: 'logged', plain: '【回答】组长答了' }, reply: { ok: true, code: 'OK', text: '已收下' } };
	};
	let woke = 0;
	hub.hooks = {
		leader: { answer },
		request: (ctx) => ({ row: { dst: 'leader', kind: 'request', state: 'done', plain: '【申请】自动批了' }, reply: { ok: true, code: 'GRANTED', text: '批了' } }),
		maybeWake: () => {
			woke++;
		},
	};
	openWindow(env, fx.leader);
	drop(fx.leader, '1700000000000-l001', { cmd: 'answer', args: { pos: ['Q1'] }, body: '答案' });
	drop(fx.leader, '1700000000001-l002', { cmd: 'request', args: { kind: 'files' }, body: '组长也想改' });
	drop(m1, '1700000000002-r001', { cmd: 'request', args: { kind: 'files', paths: ['src/b.js'] }, body: '理由' });
	hub.scanOnce();
	assert.deepEqual(seen, ['leader:answer:Q1']);
	assert.equal(readReply(fx.leader, '1700000000000-l001')?.code, 'OK');
	assert.equal(readReply(fx.leader, '1700000000001-l002')?.code, 'DENIED', '组长不用申请权限');
	assert.equal(readReply(m1, '1700000000002-r001')?.code, 'GRANTED');
	assert.ok(woke >= 1);
	assert.ok(messagesOf(env.store, fx.teamId).some((x) => x.src === 'leader' && x.kind === 'answer'));
});

test('中转：快照（me / tasks / team / claims）和共享区认领表；删了会重建', async () => {
	const { fx, m1, m2, t1, hub } = await ready();
	hub.scanOnce();
	const st = hivePaths(m1.dir).state;
	const tasks = JSON.parse(fs.readFileSync(path.join(st, 'tasks.json'), 'utf8'));
	assert.equal(tasks.current.id, t1);
	assert.equal(tasks.me.idx, 1);
	const team = JSON.parse(fs.readFileSync(path.join(hivePaths(m2.dir).state, 'team.json'), 'utf8'));
	assert.equal(team.seats.length, 3);
	assert.ok(fs.existsSync(path.join(st, 'me.json')) && fs.existsSync(path.join(st, 'claims.json')));
	assert.ok(fs.existsSync(teamLayout(fx.teamDir).claimsJson));
	fs.rmSync(path.join(st, 'tasks.json'));
	hub.scanOnce();
	assert.ok(fs.existsSync(path.join(st, 'tasks.json')), '删了下次扫描重建');
});

test('中转：事件翻译成大白话、开 / 关问题清单；推送给座位只写一次', async () => {
	const { env, fx, m1, t1, hub } = await ready();
	hub.scanOnce();
	env.store.addEvent(t1, null, 'warn', 'gates', '✘ 单元测试：1 个失败\n✔ 有改动：1 个文件');
	hub.scanOnce();
	const err = messagesOf(env.store, fx.teamId).find((x) => x.event_id);
	assert.match(err!.plain, /【报错】#\d+「实现 add」这一轮验收单元测试没过/);
	assert.equal(issuesOf(env.store, fx.teamId, 'open').filter((i) => i.kind === 'gate_fail').length, 1);
	env.store.addEvent(t1, null, 'info', 'gates-ok', 'dsh 验收通过');
	hub.scanOnce();
	assert.equal(issuesOf(env.store, fx.teamId, 'open').filter((i) => i.kind === 'gate_fail').length, 0, '验收通过后关掉');
	// 不是本组的事件不翻译
	const other = env.store.createTask({ project: 'p', title: '普通任务', spec: 'x', allow: ['src/**'], readonly: [], agent: 'dsh', maxAttempts: 1 });
	env.store.addEvent(other, null, 'warn', 'gates', '✘ 单元测试：失败');
	hub.scanOnce();
	assert.equal(messagesOf(env.store, fx.teamId).filter((x) => x.task_id === other).length, 0);
	// 推送
	const id = insertMessage(env.store, fx.teamId, { src: 'leader', dst: 'member:1', kind: 'tell', state: 'new', plain: '【消息】组长对 1 号说：先做加法', body: '先做加法', created_at: new Date().toISOString() });
	hub.scanOnce();
	hub.scanOnce();
	const name = `n-${String(id).padStart(6, '0')}.json`;
	assert.ok(fs.existsSync(path.join(hivePaths(m1.dir).inbox, name)));
	fs.renameSync(path.join(hivePaths(m1.dir).inbox, name), path.join(hivePaths(m1.dir).inboxRead, name));
	env.store.db.prepare(`update team_messages set state = 'new' where id = ?`).run(id);
	hub.scanOnce();
	assert.equal(fs.existsSync(path.join(hivePaths(m1.dir).inbox, name)), false, '看过的不再推一遍');
});

test('中转：问题等太久，发问的人先回去干活，记一条“组长还没回”的问题', async () => {
	// 建环境（git、建组）在机器忙时可能超过 1 秒：时钟在建好以后再取，不然会早于组员这一轮的开始时间
	let clock = 0;
	const { env, fx, m1, hub } = await ready({ now: () => clock });
	clock = Date.now();
	drop(m1, '1700000000000-wait', { cmd: 'ask', args: { wait: 5 }, body: '要不要做减法？' });
	hub.scanOnce();
	assert.equal(getMember(env.store, m1.id)?.state, 'asking');
	clock += 10_000;
	hub.scanOnce();
	assert.equal(getMember(env.store, m1.id)?.state, 'working');
	assert.ok(messagesOf(env.store, fx.teamId).some((x) => /等了 5 秒组长还没回/.test(x.plain)));
	assert.equal(issuesOf(env.store, fx.teamId, 'open').filter((i) => i.kind === 'ask_unanswered').length, 1);
	hub.scanOnce();
	assert.equal(messagesOf(env.store, fx.teamId).filter((x) => /组长还没回/.test(x.plain)).length, 1, '只记一次');
});

test('额度估算：按预算 / 窗口给“够 / 紧 / 不够 / 不确定”', () => {
	const base = { agent: 'dsh', windows: null, reserve: { fiveHour: 10, weekly: 10 }, history: [1000, 1000], teamHistory: [], remaining: 2, now: Date.now() };
	assert.equal(estimateQuota({ ...base, budget: { unit: 'tokens', limit: 10_000, used: 0 } }).verdict, 'ok');
	assert.equal(estimateQuota({ ...base, budget: { unit: 'tokens', limit: 10_000, used: 7_500 } }).verdict, 'tight');
	assert.equal(estimateQuota({ ...base, budget: { unit: 'tokens', limit: 10_000, used: 9_000 } }).verdict, 'not_enough');
	assert.equal(estimateQuota({ ...base, history: [], budget: { unit: 'tokens', limit: 10_000, used: 0 } }).verdict, 'unknown');
	assert.equal(estimateQuota({ ...base, agent: 'codex', budget: null }).verdict, 'unknown');
	const later = new Date(Date.now() + 3_600_000).toISOString();
	assert.equal(estimateQuota({ ...base, agent: 'claude', budget: null, windows: { five_hour: { utilization: 0.95, resetsAt: later } } }).verdict, 'not_enough');
	assert.equal(estimateQuota({ ...base, agent: 'claude', budget: null, windows: { five_hour: { utilization: 0.2, resetsAt: later } } }).verdict, 'ok');
});
