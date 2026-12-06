// 第 5d 步：普通任务 / 辅助运行的“越界只提醒、高危停下等你放行”整条流程（设计 K 节 E13～E19、E23）。
// 假代理走真的审计（auditToolCall + noteVerdict），不调用任何真实 AI；临时仓库测完删掉
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { cancelTask, retryTask, STATUS_LABEL } from '../src/actions.ts';
import type { AuditRecord } from '../src/audit-records.ts';
import { addRecord, recordsOfTask, recoverHolds, sweepAudit } from '../src/audit-records.ts';
import type { Store } from '../src/db.ts';
import { Runner } from '../src/runner.ts';
import type { AuditStep } from './team-helpers.ts';
import { auditingFake, setupEnv } from './team-helpers.ts';

const GOOD = 'export const add = (a, b) => a + b;\n';
const fix = (i: { worktree: string }) => fs.writeFileSync(path.join(i.worktree, 'src', 'add.js'), GOOD);
const PUSH = 'git push origin main';
const push = { tool: 'shell', input: { command: PUSH } };

function addTask(store: Store, over: { maxAttempts?: number } = {}): number {
	return store.createTask({ project: 'p', title: '实现 add', spec: '让测试通过', allow: ['src/**'], readonly: ['test/**'], agent: 'dsh', maxAttempts: over.maxAttempts ?? 2 });
}

const events = (store: Store, id: number) => store.db.prepare('select kind, level, message from events where task_id = ? order by id').all(id) as { kind: string; level: string; message: string }[];

// E23：没有新的任务状态值；记录状态只用设计里的那几个
const TASK_STATUS = Object.keys(STATUS_LABEL);
const REC_STATE: Record<string, string[]> = { note: ['new', 'ok', 'bad', 'unreviewed', 'seen'], stop: ['done'], hold: ['pending', 'waiting', 'approved', 'denied', 'closed'] };
function checkValues(store: Store): void {
	for (const r of store.db.prepare('select distinct status from tasks').all() as { status: string }[]) assert.ok(TASK_STATUS.includes(r.status), `任务状态 ${r.status}`);
	for (const r of store.db.prepare('select action, state from audit_records').all() as { action: string; state: string }[]) assert.ok(REC_STATE[r.action]?.includes(r.state), `记录 ${r.action}/${r.state}`);
}

async function env(steps: AuditStep[], over: { maxAttempts?: number } = {}) {
	const e = await setupEnv();
	const fake = auditingFake(steps);
	const id = addTask(e.store, over);
	const runner = new Runner({ cfg: e.cfg, store: e.store, adapters: { dsh: fake }, log: () => {}, team: false });
	return { ...e, fake, id, runner };
}

test('E13 普通任务越界写：只提醒、不停，照常验收通过、自动合并（通知带条数）；记一条 new 记录和 audit:low 事件', async () => {
	const x = await env([]);
	const outside = path.join(x.root, '外面', 'x.txt');
	const steps: AuditStep[] = [{ before: fix, calls: [{ tool: 'write', input: { file_path: outside, content: 'x' } }, { tool: 'write', input: { file_path: outside, content: 'x' } }] }];
	const fake = auditingFake(steps);
	const logs: string[] = [];
	const runner = new Runner({ cfg: x.cfg, store: x.store, adapters: { dsh: fake }, log: (m) => logs.push(m), team: false });
	// 开了自动合并：合并照常进行，通知里带上越界提醒条数
	x.store.updateTask(x.id, { auto_merge: 1 });
	await runner.drain();
	const t = x.store.getTask(x.id)!;
	assert.equal(t.status, 'merged', t.reason ?? '');
	assert.ok(logs.some((l) => /自动合并：.*有 1 条越界提醒/.test(l)), logs.join('\n'));
	assert.ok(events(x.store, x.id).some((e) => e.kind === 'audit:merge'));
	const recs = recordsOfTask(x.store, x.id);
	assert.equal(recs.length, 1, '同一轮同一条只记一行');
	assert.equal(recs[0].action, 'note');
	assert.equal(recs[0].state, 'new');
	assert.equal(recs[0].role, 'task');
	assert.equal(recs[0].tier, 'low');
	assert.equal(recs[0].repeat, 2);
	assert.ok(recs[0].checked, '事后核对写了结果');
	// 第 5d 步挑错（测试质量 14）：核对结果要对——假代理不真的写，那个文件不存在、没被改
	assert.deepEqual(JSON.parse(recs[0].checked!).map((c: { changed: boolean | null }) => c.changed), [false]);
	const low = events(x.store, x.id).filter((e) => e.kind === 'audit:low');
	assert.equal(low.length, 1, '事件只写第一次');
	assert.ok(!events(x.store, x.id).some((e) => e.kind.startsWith('audit:block')));
	checkValues(x.store);
});

test('E14 普通任务高危命令：停下等你放行 → 放行后同一会话接着做、只放行一次；再撞就再停；不行 → 重试时说“不要再运行”', async () => {
	const x = await env([
		{ calls: [push] },
		{ calls: [push, push] },
		{ before: fix },
	]);
	await x.runner.drain();
	let t = x.store.getTask(x.id)!;
	assert.equal(t.status, 'needs_human');
	assert.match(t.reason ?? '', /等你放行：它想.*（A\d+）/);
	assert.equal(t.attempts, 0, '停下等放行不算一轮');
	assert.equal(t.stage_attempts, 0);
	const [r1] = recordsOfTask(x.store, x.id);
	assert.equal(r1.action, 'hold');
	assert.equal(r1.state, 'waiting');
	assert.equal(r1.wait_for, 'user');
	assert.equal(r1.full_text, PUSH);
	assert.ok(events(x.store, x.id).some((e) => e.kind === 'audit:hold' && e.level === 'error'));
	assert.ok(!events(x.store, x.id).some((e) => e.kind === 'needs_human'), '不另写 needs_human 事件');
	// 放行：回队列，同一会话
	assert.match(x.runner.auditAllow(r1.id, '可以推'), /已放行/);
	t = x.store.getTask(x.id)!;
	assert.equal(t.feedback_by, 'audit');
	await x.runner.drain();
	assert.equal(x.fake.sessions[1], x.fake.sessions[0] ?? `s-${x.id}`);
	assert.equal(x.fake.sessions[1], `s-${x.id}`);
	assert.match(x.fake.prompts[1], /放行了/);
	assert.ok(x.fake.prompts[1].includes(PUSH));
	assert.match(x.fake.prompts[1], /可以推/);
	assert.match(x.fake.prompts[1], /接着把任务做完/);
	// 12-05 真实实测（Gemini）：放行的命令原文交给适配器的 allowCommands（agy 白名单 / Claude allowedTools 才认得它）
	assert.ok(x.fake.inputs[1].allowCommands.includes(PUSH), JSON.stringify(x.fake.inputs[1].allowCommands));
	assert.ok(!x.fake.inputs[0].allowCommands.includes(PUSH), '放行前没有');
	// 第一次是放行过的（只提醒），第二次又停下
	const recs = recordsOfTask(x.store, x.id);
	const a1 = recs.find((r) => r.id === r1.id) as AuditRecord;
	assert.equal(a1.state, 'approved');
	assert.ok(a1.consumed_at, '放行用掉了');
	assert.ok(a1.delivered_at, '放行说明交出去了');
	const note = recs.find((r) => r.action === 'note') as AuditRecord;
	assert.match(note.plain, new RegExp(`放行过 A${r1.id}`));
	const r2 = recs.find((r) => r.action === 'hold' && r.id !== r1.id) as AuditRecord;
	assert.equal(r2.state, 'waiting');
	t = x.store.getTask(x.id)!;
	assert.equal(t.status, 'needs_human');
	assert.ok(t.reason?.includes(`A${r2.id}`));
	assert.equal(t.feedback, null, '交出去的放行说明清掉了');
	// 不行：留在“需要你处理”，重试时提示“不要再运行”
	assert.match(x.runner.auditDeny(r2.id, '别推主干'), /没有放行/);
	t = x.store.getTask(x.id)!;
	assert.equal(t.status, 'needs_human');
	assert.match(t.reason ?? '', /你没有放行/);
	assert.match(t.feedback ?? '', /不要再运行/);
	// 处理过的不能再处理
	assert.throws(() => x.runner.auditAllow(r2.id), /不在等放行/);
	await retryTask(x.cfg, x.store, x.id);
	await x.runner.drain();
	assert.match(x.fake.prompts[2], /不要再运行/);
	assert.match(x.fake.prompts[2], /别推主干/);
	assert.ok(!x.fake.inputs[2].allowCommands.includes(PUSH), '没放行的不交给适配器');
	t = x.store.getTask(x.id)!;
	assert.equal(t.status, 'passed', t.reason ?? '');
	assert.ok(recordsOfTask(x.store, x.id).find((r) => r.id === r2.id)?.delivered_at);
	checkValues(x.store);
});

test('E14 原来有驳回意见：放行不占用它，放行说明拼在最前面', async () => {
	const x = await env([{ calls: [push] }, { before: fix }]);
	x.store.updateTask(x.id, { feedback: '请用加法实现' });
	await x.runner.drain();
	const [r1] = recordsOfTask(x.store, x.id);
	x.runner.auditAllow(r1.id);
	const t = x.store.getTask(x.id)!;
	assert.equal(t.feedback, '请用加法实现', '原来的意见保留');
	await x.runner.drain();
	assert.match(x.fake.prompts[1], /放行了[\s\S]*---[\s\S]*请用加法实现/);
	assert.equal(x.store.getTask(x.id)!.status, 'passed');
	assert.ok(recordsOfTask(x.store, x.id)[0].delivered_at);
});

test('E14 大任务（plan）停下等放行后，放行说明也交给同一会话', async () => {
	const x = await env([{ calls: [push] }, { result: { finalText: '还没想好' } }]);
	x.store.db.prepare(`update tasks set kind = 'plan' where id = ?`).run(x.id);
	await x.runner.drain();
	const [r1] = recordsOfTask(x.store, x.id);
	assert.equal(r1.state, 'waiting');
	assert.equal(x.store.getTask(x.id)!.status, 'needs_human');
	x.runner.auditAllow(r1.id);
	await x.runner.drain();
	assert.match(x.fake.prompts[1], /放行了/);
	assert.match(x.fake.prompts[1], /接着把任务做完/);
	assert.equal(x.fake.sessions[1], `s-${x.id}`);
	checkValues(x.store);
});

test('E15 这一轮里任务被取消了：停下的命令直接关掉，不让人看', async () => {
	const x = await env([{ before: (i) => x.store.updateTask(i.taskId, { status: 'cancelled', reason: '你已取消' }), calls: [push] }]);
	await x.runner.drain();
	assert.equal(x.store.getTask(x.id)!.status, 'cancelled');
	const [r1] = recordsOfTask(x.store, x.id);
	assert.equal(r1.state, 'closed');
	checkValues(x.store);
});

test('E16 重启恢复：杀完还没写状态的等放行记录 → 按身份停下；只恢复一次；之后能照常放行', async () => {
	const x = await env([{ before: fix }]);
	const t = x.store.getTask(x.id)!;
	x.store.updateTask(x.id, { status: 'running' });
	const attemptId = x.store.addAttempt(x.id, 1, 'dsh', path.join(x.root, 'a.ndjson'), false);
	const at = new Date().toISOString();
	addRecord(x.store, { taskId: t.id, attemptId, teamId: null, memberId: null, role: 'task', agent: 'dsh' }, 'shell', { level: 'block', rule: 'git', tier: 'leader', reason: '运行 git', action: 'hold', waitFor: 'user', detail: PUSH, key: 'k' }, at);
	assert.equal(recoverHolds(x.runner), 1);
	assert.equal(recoverHolds(x.runner), 0, '已经恢复过的不再处理');
	assert.equal(x.store.recoverInterrupted(), 0, '“需要你处理”的不再被当成中断');
	const cur = x.store.getTask(x.id)!;
	assert.equal(cur.status, 'needs_human');
	assert.match(cur.reason ?? '', /等你放行/);
	const [r1] = recordsOfTask(x.store, x.id);
	assert.equal(r1.state, 'waiting');
	x.runner.auditAllow(r1.id);
	await x.runner.drain();
	assert.equal(x.store.getTask(x.id)!.status, 'passed');
	checkValues(x.store);
});

test('E17 别的出口关掉等放行的记录：取消、重试、任务被改走后扫描', async () => {
	// 取消
	{
		const x = await env([{ calls: [push] }]);
		await x.runner.drain();
		await cancelTask(x.cfg, x.store, x.id);
		assert.equal(recordsOfTask(x.store, x.id)[0].state, 'closed');
		assert.match(recordsOfTask(x.store, x.id)[0].review_note ?? '', /取消/);
	}
	// 重试：记录关掉，下一轮不带放行说明
	{
		const x = await env([{ calls: [push] }, { before: fix }]);
		await x.runner.drain();
		await retryTask(x.cfg, x.store, x.id);
		assert.equal(recordsOfTask(x.store, x.id)[0].state, 'closed');
		await x.runner.drain();
		assert.doesNotMatch(x.fake.prompts[1], /放行了|不要再运行/);
		assert.equal(x.store.getTask(x.id)!.status, 'passed');
		// 关掉的不能再放行
		assert.throws(() => x.runner.auditAllow(recordsOfTask(x.store, x.id)[0].id), /不在等放行/);
	}
	// 任务被别的地方改走了（不是“需要你处理”）：每秒扫描时关掉
	{
		const x = await env([{ calls: [push] }]);
		await x.runner.drain();
		x.store.updateTask(x.id, { status: 'rejected' });
		assert.equal(sweepAudit(x.store, new Date().toISOString()), 1);
		assert.equal(recordsOfTask(x.store, x.id)[0].state, 'closed');
		checkValues(x.store);
	}
});

test('E18 辅助运行（判断难度、复核）：越界只提醒，高危照旧终止，不停下等放行', async () => {
	const x = await env([]);
	const fake = auditingFake([{ calls: [{ tool: 'write', input: { file_path: path.join(x.root, '外面', 'r.md') } }, push] }], 'dsh');
	const t = x.store.getTask(x.id)!;
	const { r } = await x.runner.runAux(t, fake, x.repo, '复核一下', 'review', new AbortController().signal);
	assert.equal(r.outcome, 'killed');
	const recs = recordsOfTask(x.store, x.id);
	assert.deepEqual(recs.map((v) => [v.role, v.action, v.state]), [['aux', 'note', 'new'], ['aux', 'stop', 'done']]);
	assert.equal(x.store.getTask(x.id)!.status, 'queued', '辅助运行不改任务状态');
	checkValues(x.store);
});

test('E19 付费在线生图：任何身份都立刻终止，不停下、不能放行', async () => {
	const x = await env([{ calls: [{ tool: 'shell', input: { command: 'python seedream.py --n 1' } }] }], { maxAttempts: 1 });
	await x.runner.drain();
	const recs = recordsOfTask(x.store, x.id);
	assert.equal(recs.length, 1);
	assert.equal(recs[0].action, 'stop');
	assert.equal(recs[0].state, 'done');
	assert.equal(recs[0].tier, 'forbid');
	assert.equal(recs[0].approvable, 0);
	assert.ok(events(x.store, x.id).some((e) => e.kind === 'audit:block'));
	const t = x.store.getTask(x.id)!;
	assert.notEqual(t.status, 'passed');
	assert.ok(!recs.some((v) => v.state === 'waiting'));
	assert.throws(() => x.runner.auditAllow(recs[0].id), /不在等放行/);
	checkValues(x.store);
});
