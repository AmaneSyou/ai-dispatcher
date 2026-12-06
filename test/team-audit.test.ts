// 第 5d 步：工作组里的“越界只提醒、高危停下等放行”（设计 K 节 E10～E12 组长；E5 / E15 / E16 组员的基本部分）。
// 组长 / 组员都是走真审计的假代理；组长决定组员的命令（hive audit）是下一段的内容，这里只测用户在面板上决定
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import type { Adapter, AgentRunInput } from '../src/adapters/types.ts';
import type { AuditRecord } from '../src/audit-records.ts';
import { addRecord, recordsOfTask, recoverHolds } from '../src/audit-records.ts';
import { resumeTeam } from '../src/team/api.ts';
import { createTeam } from '../src/team/create.ts';
import { getMember, getTeam, insertMessage, membersOf, messagesOf, updateTeam } from '../src/team/store.ts';
import { maybeWake } from '../src/team/wake.ts';
import type { AuditStep } from './team-helpers.ts';
import { runAuditStep, setupEnv, teamTask } from './team-helpers.ts';
import { fastTeam, leadRunner, step } from './team-lead-helpers.ts';

const iso = (ms: number) => new Date(ms).toISOString();
const PUSH = 'git push origin main';
const push = { tool: 'shell', input: { command: PUSH } };

// 组长目录（…\组长）里跑的走 leader 剧本，别的走 member 剧本；剧本用完了就是“什么都没做、正常结束”
function auditSplit(leader: AuditStep[], member: AuditStep[]): Adapter & { leaderInputs: AgentRunInput[]; memberInputs: AgentRunInput[] } {
	const leaderInputs: AgentRunInput[] = [];
	const memberInputs: AgentRunInput[] = [];
	return {
		name: 'dsh',
		leaderInputs,
		memberInputs,
		async run(input) {
			const isLeader = path.basename(input.worktree) === '组长';
			const list = isLeader ? leaderInputs : memberInputs;
			list.push(input);
			return runAuditStep((isLeader ? leader : member)[list.length - 1], input);
		},
	};
}

async function running(leader: AuditStep[], member: AuditStep[]) {
	const env = await setupEnv();
	fastTeam(env);
	const fake = auditSplit(leader, member);
	const { runner, logs } = leadRunner(env, { dsh: fake });
	const { teamId, leaderTaskId } = await createTeam(env.cfg, env.store, { project: 'p', title: '审计', goal: 'g', leader: { agent: 'dsh' }, members: [{ agent: 'dsh' }] });
	updateTeam(env.store, teamId, { status: 'running' }, iso(Date.now()));
	env.store.updateTask(leaderTaskId, { status: 'split' });
	const seats = membersOf(env.store, teamId);
	return { env, runner, logs, fake, teamId, leaderTaskId, m1: seats.find((m) => m.idx === 1)! };
}

// 让组长醒一次：插一件急事 → 叫醒 → 跑完这一轮
async function wakeLeader(x: Awaited<ReturnType<typeof running>>, text = '有个问题'): Promise<void> {
	insertMessage(x.env.store, x.teamId, { src: 'member:1', dst: 'leader', kind: 'ask', state: 'open', plain: `【提问】${text}`, body: text, created_at: iso(Date.now()) });
	maybeWake(x.runner.team, getTeam(x.env.store, x.teamId)!, Date.now());
	assert.equal(x.env.store.getTask(x.leaderTaskId)!.status, 'queued', '组长被叫醒了');
	await step(x.runner);
}

test('E10～E12 组长：越界只提醒；高危停下、整个组等你 → 放行后马上叫醒组长、只放行一次 → 再撞再停 → 不行（组先停着）→ 点“继续”时还在等的按不行处理', async () => {
	const outside = (x: { env: { root: string } }) => ({ tool: 'write', input: { file_path: path.join(x.env.root, '外面', 'l.md'), content: 'x' } });
	const leader: AuditStep[] = [];
	const x = await running(leader, []);
	leader.push({ calls: [outside(x), push] }, { calls: [push] }, { calls: [push] }, { calls: [push] });
	// 第一批活已经建好了（“继续”时回到“在干活”，不回到“组长在拆第一批活”）
	x.env.store.updateTask(x.leaderTaskId, { plan_json: JSON.stringify({ summary: 's', items: [], created: true }) });
	const team = () => getTeam(x.env.store, x.teamId)!;
	const lt = () => x.env.store.getTask(x.leaderTaskId)!;
	await wakeLeader(x);
	assert.equal(x.fake.leaderInputs[0].audit.role, 'leader');
	let recs = recordsOfTask(x.env.store, x.leaderTaskId);
	const note = recs.find((r) => r.action === 'note') as AuditRecord;
	assert.equal(note.role, 'leader');
	assert.equal(note.state, 'new');
	const h1 = recs.find((r) => r.action === 'hold') as AuditRecord;
	assert.equal(h1.state, 'waiting');
	assert.equal(h1.wait_for, 'user');
	assert.equal(lt().status, 'needs_human');
	assert.equal(team().status, 'needs_you');
	assert.match(team().reason ?? '', new RegExp(`组长有一条命令等你放行.*A${h1.id}`));
	assert.ok(messagesOf(x.env.store, x.teamId).some((m) => m.kind === 'system' && m.plain.includes(`A${h1.id}`)));
	// 放行：组继续、马上叫醒组长，叫醒内容带放行说明；这一轮同一条命令只提醒
	assert.match(x.runner.auditAllow(h1.id, '可以推'), /已放行/);
	assert.equal(team().status, 'running');
	const ok = messagesOf(x.env.store, x.teamId).find((m) => m.kind === 'audit_ok');
	assert.ok(ok, '插了 audit_ok');
	assert.match(ok!.body ?? '', /放行了/);
	maybeWake(x.runner.team, team(), Date.now());
	assert.equal(lt().status, 'queued', 'audit_ok 马上叫醒组长');
	await step(x.runner);
	assert.ok(x.fake.leaderInputs[1].prompt.includes(`A${h1.id}`), '叫醒内容提到这条放行');
	assert.match(x.fake.leaderInputs[1].prompt, /开关（只有用户能改）：联网查资料 关；本机工具 关/);
	recs = recordsOfTask(x.env.store, x.leaderTaskId);
	assert.ok(recs.find((r) => r.id === h1.id)!.consumed_at, '放行用掉了');
	assert.ok(recs.some((r) => r.action === 'note' && r.plain.includes(`放行过 A${h1.id}`)));
	assert.equal(team().status, 'running');
	// 再撞：又停下
	await wakeLeader(x, '第二个问题');
	recs = recordsOfTask(x.env.store, x.leaderTaskId);
	const h2 = recs.find((r) => r.action === 'hold' && r.state === 'waiting') as AuditRecord;
	assert.ok(h2 && h2.id !== h1.id);
	assert.equal(team().status, 'needs_you');
	// 不行（不继续）：组先停着，组长收到 audit_no
	assert.match(x.runner.auditDeny(h2.id, '别推'), /先停着/);
	assert.equal(team().status, 'needs_you');
	assert.match(team().reason ?? '', /你没有放行组长的命令/);
	const no = messagesOf(x.env.store, x.teamId).find((m) => m.kind === 'audit_no');
	assert.match(no?.plain ?? '', /不要再运行它/);
	assert.match(no?.body ?? '', /不要再运行/);
	// 点继续：组回到干活
	resumeTeam(x.env.store, x.teamId);
	assert.equal(team().status, 'running');
	// 第三次停下后直接点“继续”：还在等的那条按“不行”处理
	await wakeLeader(x, '第三个问题');
	const h3 = recordsOfTask(x.env.store, x.leaderTaskId).find((r) => r.action === 'hold' && r.state === 'waiting') as AuditRecord;
	assert.ok(h3);
	resumeTeam(x.env.store, x.teamId);
	assert.equal(recordsOfTask(x.env.store, x.leaderTaskId).find((r) => r.id === h3.id)!.state, 'closed');
	assert.ok(messagesOf(x.env.store, x.teamId).filter((m) => m.kind === 'audit_no').some((m) => m.plain.includes(`A${h3.id}`) && /直接让工作组继续/.test(m.plain)));
	assert.throws(() => x.runner.auditAllow(h3.id), /不在等放行/);
	// 新消息只用 new / logged
	for (const m of messagesOf(x.env.store, x.teamId).filter((m) => m.kind.startsWith('audit_'))) assert.ok(['new', 'logged', 'seen', 'delivered'].includes(m.state), m.state);
});

test('E5 组员高危命令：停下等组长（座位空出来、组长待办里有 audit_hold）→ 你直接放行：活回队列、告诉组长不用管、同一会话接着做', async () => {
	const member: AuditStep[] = [{ calls: [{ tool: 'write', input: { file_path: 'D:\\外面\\m.txt' } }, push] }, { calls: [push] }];
	const x = await running([], member);
	const id = await teamTask(x.env, { teamId: x.teamId } as never, x.m1);
	await x.runner.drain();
	assert.equal(x.fake.memberInputs[0].audit.role, 'member');
	const t = x.env.store.getTask(id)!;
	assert.equal(t.status, 'needs_human');
	assert.match(t.reason ?? '', /等组长放行：它想/);
	assert.equal(t.attempts, 0);
	const recs = recordsOfTask(x.env.store, id);
	assert.equal(recs.find((r) => r.action === 'note')?.state, 'new', '越界只提醒');
	const h = recs.find((r) => r.action === 'hold') as AuditRecord;
	assert.equal(h.state, 'waiting');
	assert.equal(h.wait_for, 'leader');
	assert.ok(h.msg_id);
	const hold = messagesOf(x.env.store, x.teamId).find((m) => m.kind === 'audit_hold')!;
	assert.equal(hold.id, h.msg_id);
	assert.equal(hold.state, 'new');
	assert.equal(hold.dst, 'leader');
	assert.equal(getMember(x.env.store, x.m1.id)!.task_id ?? null, null, '座位空出来了');
	// 用户直接放行（等组长的也能放）
	assert.match(x.runner.auditAllow(h.id, '可以'), /已放行/);
	assert.equal(x.env.store.getTask(id)!.status === 'queued' || x.env.store.getTask(id)!.status === 'running', true);
	const decided = messagesOf(x.env.store, x.teamId).find((m) => m.kind === 'audit_decided');
	assert.match(decided?.plain ?? '', /你不用再处理/);
	assert.notEqual(messagesOf(x.env.store, x.teamId).find((m) => m.id === hold.id)!.state, 'new', '组长待办里那条收起来了');
	await x.runner.drain();
	assert.match(x.fake.memberInputs[1].prompt, /放行了/);
	assert.equal(x.fake.memberInputs[1].sessionId, `s-${id}`, '同一会话');
	assert.ok(recordsOfTask(x.env.store, id).find((r) => r.id === h.id)!.consumed_at);
});

test('E15 / E16 组员：这一轮里活被取消 → 记录关掉；重启恢复 pending 的 → 停下等组长、组长收到 audit_hold', async () => {
	const member: AuditStep[] = [];
	const x = await running([], member);
	const id = await teamTask(x.env, { teamId: x.teamId } as never, x.m1);
	member.push({ before: () => x.env.store.updateTask(id, { status: 'cancelled' }), calls: [push] });
	await x.runner.drain();
	assert.equal(x.env.store.getTask(id)!.status, 'cancelled');
	assert.equal(recordsOfTask(x.env.store, id)[0].state, 'closed');
	assert.ok(!messagesOf(x.env.store, x.teamId).some((m) => m.kind === 'audit_hold'));
	// 重启恢复
	const id2 = await teamTask(x.env, { teamId: x.teamId } as never, x.m1, { title: '第二件', status: 'running' });
	const attemptId = x.env.store.addAttempt(id2, 1, 'dsh', path.join(x.env.root, 'b.ndjson'), false);
	addRecord(x.env.store, { taskId: id2, attemptId, teamId: x.teamId, memberId: x.m1.id, role: 'member', agent: 'dsh' }, 'shell', { level: 'block', rule: 'git', tier: 'leader', reason: '运行 git', action: 'hold', waitFor: 'leader', detail: PUSH, key: 'k' }, iso(Date.now()));
	assert.equal(recoverHolds(x.runner), 1);
	assert.equal(recoverHolds(x.runner), 0);
	assert.equal(x.env.store.getTask(id2)!.status, 'needs_human');
	const r = recordsOfTask(x.env.store, id2)[0];
	assert.equal(r.state, 'waiting');
	assert.ok(messagesOf(x.env.store, x.teamId).some((m) => m.kind === 'audit_hold' && m.id === r.msg_id));
});
