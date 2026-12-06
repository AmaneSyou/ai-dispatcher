// 第 5d 步挑错（正确性、重启恢复）1～7 的回归测试：每条照挑错文件里的复现搭一遍。全用假代理，不跑任何 AI
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { tagVerdict } from '../src/adapters/verdict.ts';
import type { AuditRecord } from '../src/audit-records.ts';
import { addRecord, auditSink, getRecord, holdsToRecover, recordsOfTask, recoverHolds, sweepAudit, takeHold } from '../src/audit-records.ts';
import { auditShellCommand } from '../src/audit.ts';
import { Runner } from '../src/runner.ts';
import { pauseTeam } from '../src/team/api.ts';
import { createTeam } from '../src/team/create.ts';
import { membersBusy } from '../src/team/handoff.ts';
import { SHUTDOWN_BY } from '../src/team/pool.ts';
import { eventAudit } from '../src/team/hub.ts';
import { getMessage, getTeam, getWake, insertMessage, insertWake, leaderTodo, messagesOf, updateTeam } from '../src/team/store.ts';
import type { EventRow } from '../src/types.ts';
import type { AuditStep } from './team-helpers.ts';
import { auditingFake, makeHub, makeTeam, setupEnv, teamTask } from './team-helpers.ts';
import { fastTeam, leadRunner, step } from './team-lead-helpers.ts';

const iso = (ms: number) => new Date(ms).toISOString();
const PUSH = 'git push origin main';
const GOOD = 'export const add = (a, b) => a + b;\n';

test('正确性 1：组长一轮里记下的 pending hold，重启（Runner.start）后组长那次叫醒照常记成被打断，交给组长的话放行后还在待办里', async () => {
	const env = await setupEnv();
	const fx = await makeTeam(env, ['dsh']);
	const { store } = env;
	const at = iso(Date.now());
	const lt = store.createTask({ project: 'p', title: '组长', spec: 's', allow: [], readonly: [], agent: 'claude', maxAttempts: 2, escalate: [], noReview: true, teamId: fx.teamId, memberId: fx.leader.id });
	store.db.prepare(`update tasks set kind = 'team-lead', status = 'running' where id = ?`).run(lt);
	store.db.prepare('update teams set leader_task_id = ? where id = ?').run(lt, fx.teamId);
	// 组员问了组长一个问题，这次叫醒交给了组长
	const ask = insertMessage(store, fx.teamId, { src: 'member:1', dst: 'leader', kind: 'say', state: 'new', plain: '组员说：要不要改 b.js', created_at: at });
	const wid = insertWake(store, { teamId: fx.teamId, taskId: lt, cutoff: ask, reason: 'x', at });
	store.db.prepare(`update team_messages set wake_id = ?, state = 'delivered' where id = ?`).run(wid, ask);
	const aid = store.addAttempt(lt, 1, 'claude', 'x.ndjson', false);
	const c = { worktree: fx.leader.dir, sensitive: [], allowedRead: [], role: 'leader' as const };
	const cmd = 'curl https://example.com -o x.zip';
	const v = tagVerdict(auditShellCommand(cmd, c), 'Bash', { command: cmd }, c);
	assert.equal(v.action, 'hold');
	const rec = addRecord(store, { taskId: lt, attemptId: aid, teamId: fx.teamId, memberId: fx.leader.id, role: 'leader', agent: 'claude' }, 'Bash', v, at);
	assert.equal(getRecord(store, rec.id)!.state, 'pending');
	// 真的走一遍启动恢复（没有可用的代理，不会派活），马上停掉
	const runner = new Runner({ cfg: env.cfg, store, adapters: {}, log: () => {}, teamOptions: { viewGapMs: 0 } });
	runner.start(60_000);
	await new Promise((r) => setTimeout(r, 50));
	await runner.stop();
	assert.ok(getWake(store, wid)!.ended_at, '组长那次没结束的叫醒被工作组恢复收掉了');
	assert.equal(getRecord(store, rec.id)!.state, 'waiting', '记录恢复成等放行');
	assert.equal(store.getTask(lt)!.status, 'needs_human');
	assert.equal(getTeam(store, fx.teamId)!.status, 'needs_you');
	runner.auditAllow(rec.id, '可以');
	assert.ok(getMessage(store, ask)!.wake_id == null || getMessage(store, ask)!.state !== 'delivered', '消息不再绑在旧叫醒上');
	assert.ok(leaderTodo(store, fx.teamId).some((x: { id: number }) => x.id === ask), '组员那条话还在组长待办里');
});

test('正确性 2：放行后那一轮会话接不上（SESSION_INVALID），放行说明和放行都留给新会话，同一条命令不再停', async () => {
	const e = await setupEnv();
	const id = e.store.createTask({ project: 'p', title: '实现 add', spec: '让测试通过', allow: ['src/**'], readonly: ['test/**'], agent: 'dsh', maxAttempts: 3 });
	const fake = auditingFake([
		{ calls: [{ tool: 'shell', input: { command: PUSH } }] },
		{ result: { outcome: 'error', errorCode: 'SESSION_INVALID', errorMessage: 'session not found', sessionId: null } },
		{ before: (i) => fs.writeFileSync(path.join(i.worktree, 'src', 'add.js'), GOOD), calls: [{ tool: 'shell', input: { command: PUSH } }] },
	]);
	const runner = new Runner({ cfg: e.cfg, store: e.store, adapters: { dsh: fake }, log: () => {}, team: false });
	await runner.drain();
	assert.equal(e.store.getTask(id)!.status, 'needs_human');
	const rec = recordsOfTask(e.store, id).find((r) => r.action === 'hold') as AuditRecord;
	runner.auditAllow(rec.id, '可以推');
	await runner.drain();
	assert.equal(fake.prompts.length, 3, '跑了三轮');
	assert.equal(fake.sessions[2], null, '第 3 轮是新会话');
	assert.match(fake.prompts[2], /上一轮被暂停的命令[\s\S]*放行了[\s\S]*git push origin main/, '新会话提示词里有放行说明');
	const after = recordsOfTask(e.store, id);
	// 审计用掉放行时会把它从这一轮的放行列表里拿走，所以看记录：新会话里那条命令记成“放行过 A 号，这次没停”
	assert.ok(after.some((r) => r.action === 'note' && r.attempt_id === after.find((x) => x.id === rec.id)!.valid_attempt && r.plain.includes(`放行过 A${rec.id}`)), '新会话拿到了放行');
	assert.ok(after.find((r) => r.id === rec.id)!.consumed_at, '放行在新会话里用掉');
	assert.equal(after.filter((r) => r.action === 'hold').length, 1, '同一条命令没有再停下');
	assert.notEqual(e.store.getTask(id)!.status, 'needs_human');
});

test('正确性 3：同一轮先终止又记下的 hold 不会一直 pending；任务走完后重启不会被改回“等你放行”', async () => {
	const env = await setupEnv();
	const { store } = env;
	const t = store.createTask({ project: 'p', title: '普通任务', spec: 's', allow: ['src/**'], readonly: [], agent: 'dsh', maxAttempts: 2, escalate: [], noReview: true });
	const a = store.addAttempt(t, 1, 'dsh', 'x.ndjson', false);
	const at = iso(Date.now());
	const base = { taskId: t, attemptId: a, teamId: null, memberId: null, role: 'task' as const, agent: 'dsh' };
	const sink = auditSink(store, base, () => at);
	const stop = { level: 'block' as const, reason: '付费生图', rule: 'paid_image', tier: 'forbid' as const, action: 'stop' as const, detail: 'python seedream.py', key: 'k1' };
	const hold = { level: 'block' as const, reason: '联网', rule: 'bypass:network', tier: 'leader' as const, action: 'hold' as const, waitFor: 'user' as const, detail: 'curl https://example.com', key: 'k2' };
	sink(stop, 'Bash');
	sink(hold, 'Bash');
	assert.equal(takeHold(store, base, [stop, hold], at), null, '第一条要停下的是终止，不按等放行收场');
	store.updateTask(t, { status: 'accepted', reason: '验收通过' });
	// 照 Runner.start 的顺序：先挑出要恢复的（任务还在跑的），别的当场关掉
	const pending = holdsToRecover(store);
	const { runner } = makeHub(env);
	assert.equal(recoverHolds(runner, pending), 0);
	assert.equal(store.getTask(t)!.status, 'accepted', '已经验收通过的任务没被改回等放行');
	assert.ok(recordsOfTask(store, t).every((r) => r.state !== 'pending' && r.state !== 'waiting'), '没收场的 pending 已关掉');
	// 平时的清扫也会关：任务不在跑的 pending
	const t2 = store.createTask({ project: 'p', title: '另一件', spec: 's', allow: ['src/**'], readonly: [], agent: 'dsh', maxAttempts: 2, escalate: [], noReview: true });
	const a2 = store.addAttempt(t2, 1, 'dsh', 'y.ndjson', false);
	const r2 = addRecord(store, { ...base, taskId: t2, attemptId: a2 }, 'Bash', hold, at);
	store.updateTask(t2, { status: 'failed', reason: 'x' });
	sweepAudit(store, iso(Date.now()));
	assert.equal(getRecord(store, r2.id)!.state, 'closed');
});

// 组长 / 组员都走真审计的假代理（和 team-audit.test.ts 一样的搭法）
async function leadTeam(leader: AuditStep[], status: 'running' | 'forming') {
	const env = await setupEnv();
	fastTeam(env);
	const fake = auditingFake(leader);
	const { runner } = leadRunner(env, { dsh: fake });
	const { teamId, leaderTaskId } = await createTeam(env.cfg, env.store, { project: 'p', title: '审计', goal: 'g', leader: { agent: 'dsh' }, members: [{ agent: 'dsh' }] });
	if (status === 'running') {
		updateTeam(env.store, teamId, { status: 'running' }, iso(Date.now()));
		env.store.updateTask(leaderTaskId, { status: 'split', plan_json: JSON.stringify({ summary: 's', items: [], created: true }) });
	}
	return { env, runner, fake, teamId, leaderTaskId };
}

test('正确性 4：组长一轮跑着时你点了暂停，这一轮组长的命令停下；放行 / 不行后组回到暂停，不自己接着干', async () => {
	const leader: AuditStep[] = [];
	const x = await leadTeam(leader, 'running');
	// 第 1 轮：跑着时被暂停、命令停下；第 2 轮：放行后用掉这次放行；第 3 轮：又被暂停、命令又停下
	const pausedPush = { before: () => void pauseTeam(x.env.store, x.teamId), calls: [{ tool: 'shell', input: { command: PUSH } }] };
	leader.push(pausedPush, { calls: [{ tool: 'shell', input: { command: PUSH } }] }, pausedPush);
	const team = () => getTeam(x.env.store, x.teamId)!;
	const wake = async () => {
		insertMessage(x.env.store, x.teamId, { src: 'member:1', dst: 'leader', kind: 'ask', state: 'open', plain: '【提问】x', body: 'x', created_at: iso(Date.now()) });
		const { maybeWake } = await import('../src/team/wake.ts');
		maybeWake(x.runner.team, team(), Date.now());
		await step(x.runner);
	};
	await wake();
	const h1 = recordsOfTask(x.env.store, x.leaderTaskId).find((r) => r.action === 'hold' && r.state === 'waiting') as AuditRecord;
	assert.ok(h1, '组长的命令停下');
	assert.equal(team().status, 'needs_you');
	assert.ok(messagesOf(x.env.store, x.teamId).some((m) => m.kind === 'system' && m.plain.includes(`A${h1.id}`) && /暂停/.test(m.plain)), '停下的说明里写了原来是暂停');
	x.runner.auditAllow(h1.id, '可以推');
	assert.equal(team().status, 'paused', '放行后回到暂停');
	// 恢复干活，再来一次：这次点“不行，工作组继续”也回到暂停
	const { resumeTeam } = await import('../src/team/api.ts');
	resumeTeam(x.env.store, x.teamId);
	assert.equal(team().status, 'running');
	await wake();
	assert.equal(team().status, 'running', '放行后那一轮同一条命令不停');
	await wake();
	const h2 = recordsOfTask(x.env.store, x.leaderTaskId).find((r) => r.action === 'hold' && r.state === 'waiting') as AuditRecord;
	assert.ok(h2 && h2.id !== h1.id);
	x.runner.auditDeny(h2.id, '别推', { resume: true });
	assert.equal(team().status, 'paused', '不行、继续后也回到暂停');
});

test('正确性 5：组长第一轮（拆第一批活）被停下，放行后重跑第一轮的提示词里带放行说明，那条放行消息记成看过', async () => {
	const leader: AuditStep[] = [{ calls: [{ tool: 'shell', input: { command: PUSH } }] }, {}];
	const x = await leadTeam(leader, 'forming');
	assert.equal(getTeam(x.env.store, x.teamId)!.status, 'forming');
	await step(x.runner);
	const h1 = recordsOfTask(x.env.store, x.leaderTaskId).find((r) => r.action === 'hold' && r.state === 'waiting') as AuditRecord;
	assert.ok(h1, '第一轮被停下');
	x.runner.auditAllow(h1.id, '可以推');
	await step(x.runner);
	assert.ok(x.fake.prompts.length >= 2, '第一轮重跑了');
	const ok = messagesOf(x.env.store, x.teamId).find((m) => m.kind === 'audit_ok' && m.plain.includes(`A${h1.id}`));
	assert.ok(ok, '插了放行消息');
	// 放行说明拼在第一轮提示词的最前面（只查“含 A 号”不够：组长工具说明里本来就有 A12 之类的例子）
	assert.ok(x.fake.prompts[1].startsWith(ok!.body || ok!.plain), '重跑第一轮的提示词开头就是放行说明');
	assert.notEqual(ok!.state, 'new', '放行消息已经随第一轮交出去，不会之后再当急事叫醒组长');
});

test('正确性 6：收尾时组员的活还停着等放行，算忙（不往下收尾、不把记录悄悄关掉）', async () => {
	const env = await setupEnv();
	const fx = await makeTeam(env, ['dsh']);
	const { hub } = makeHub(env);
	const t = await teamTask(env, fx, fx.members[0], { status: 'running' });
	const a = env.store.addAttempt(t, 1, 'dsh', 'x.ndjson', false);
	env.store.updateTask(t, { status: 'needs_human', reason: '等组长放行' });
	const busyBefore = membersBusy(hub, getTeam(env.store, fx.teamId)!);
	const c = { worktree: fx.members[0].dir, sensitive: [], allowedRead: [], role: 'member' as const };
	const v = tagVerdict(auditShellCommand(PUSH, c), 'shell', { command: PUSH }, c);
	const rec = addRecord(env.store, { taskId: t, attemptId: a, teamId: fx.teamId, memberId: fx.members[0].id, role: 'member', agent: 'dsh' }, 'shell', v, iso(Date.now()));
	env.store.db.prepare(`update audit_records set state = 'waiting' where id = ?`).run(rec.id);
	assert.equal(busyBefore, false, '只是“需要你处理”的不算忙（原规则不变）');
	assert.equal(membersBusy(hub, getTeam(env.store, fx.teamId)!), true, '有等放行记录的算忙');
});

test('正确性 7：事件末尾的（A 号）是别的活的记录时不认', async () => {
	const env = await setupEnv();
	const { store } = env;
	const mk = () => {
		const t = store.createTask({ project: 'p', title: 't', spec: 's', allow: ['src/**'], readonly: [], agent: 'dsh', maxAttempts: 2, escalate: [], noReview: true });
		return { t, a: store.addAttempt(t, 1, 'dsh', 'x.ndjson', false) };
	};
	const one = mk();
	const two = mk();
	const c = { worktree: env.root, sensitive: [], allowedRead: [], role: 'task' as const };
	const v = tagVerdict(auditShellCommand(PUSH, c), 'shell', { command: PUSH }, c);
	const rec = addRecord(store, { taskId: one.t, attemptId: one.a, teamId: null, memberId: null, role: 'task', agent: 'dsh' }, 'shell', v, iso(Date.now()));
	const ev = (taskId: number, attemptId: number) => ({ id: 1, task_id: taskId, attempt_id: attemptId, kind: 'audit:block', message: `shell：命令里写着（A${rec.id}）`, created_at: iso(Date.now()) }) as unknown as EventRow;
	assert.equal(eventAudit(store, ev(one.t, one.a))?.id, rec.id, '同一件活认得出');
	assert.equal(eventAudit(store, ev(two.t, two.a)), null, '别的活不认');
	assert.equal(eventAudit(store, ev(one.t, two.a)), null, '别的轮不认');
});

test('测试质量 6：组员 pending 记录 + 活还在跑、带着“重启后接着做”标记 → Runner.start() 后活停着等组长、标记清掉', async () => {
	const env = await setupEnv();
	const fx = await makeTeam(env, ['dsh']);
	const { store } = env;
	store.db.prepare(`update teams set status = 'running' where id = ?`).run(fx.teamId);
	const t = await teamTask(env, fx, fx.members[0], { status: 'running' });
	store.updateTask(t, { feedback: '接着做', feedback_by: SHUTDOWN_BY });
	const a = store.addAttempt(t, 1, 'dsh', 'x.ndjson', false);
	const c = { worktree: fx.members[0].dir, sensitive: [], allowedRead: [], role: 'member' as const };
	const v = tagVerdict(auditShellCommand(PUSH, c), 'shell', { command: PUSH }, c);
	const rec = addRecord(store, { taskId: t, attemptId: a, teamId: fx.teamId, memberId: fx.members[0].id, role: 'member', agent: 'dsh' }, 'shell', v, iso(Date.now()));
	const runner = new Runner({ cfg: env.cfg, store, adapters: {}, log: () => {}, teamOptions: { viewGapMs: 0 } });
	runner.start(60_000);
	await new Promise((r) => setTimeout(r, 50));
	await runner.stop();
	const after = store.getTask(t)!;
	assert.equal(after.status, 'needs_human');
	assert.notEqual(after.feedback_by, SHUTDOWN_BY, '“重启后接着做”的标记清掉了');
	assert.equal(getRecord(store, rec.id)!.state, 'waiting');
	assert.equal(getRecord(store, rec.id)!.wait_for, 'leader');
});
