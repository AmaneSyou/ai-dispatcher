// 第 5 步挑错修正（设计\第5步\修正结果.md）：预算 / 收尾交接 / 清理 / 托盘 / 审计这几处挑错指出的问题，每条一项小测试。
// 全部假代理、系统临时目录里新建的 git 仓库；回收站用假的函数（只有“只检查”那一项真跑 PowerShell 读设置，不动文件夹）；
// 不调用任何真实 AI、不碰真实仓库、不碰正式面板
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { auditShellCommand } from '../src/audit.ts';
import { git } from '../src/git.ts';
import type { Runner } from '../src/runner.ts';
import { listTeamsView, resumeTeam, teamTrayNotes, teamView, wrapTeam } from '../src/team/api.ts';
import { addBudget, applyBudget, BUDGET_STOP_NOTE, BudgetError, seatLimitText, TOKENS_PER_USD } from '../src/team/budget.ts';
import { createTeam, insertPoolItems, seatHome } from '../src/team/create.ts';
import { teamLayout } from '../src/team/dirs.ts';
import {
	allDoneTick,
	BUDGET_WRAP_WAIT,
	budgetWrapForced,
	extractMarkdown,
	forRepo,
	HANDOFF_GLOB,
	HANDOFF_MERGE_RESUMES,
	handoffJobKey,
	handoffRel,
	handoffRoundFailed,
	handoffTick,
	MACHINE_MARK,
	MACHINE_MAX_CHARS,
	machineHandoff,
	membersBusy,
} from '../src/team/handoff.ts';
import { budgetTick } from '../src/team/leader.ts';
import { mergeMain } from '../src/team/main-merge.ts';
import { applyStop, assignWork } from '../src/team/pool.ts';
import { getMessage, getTeam, insertMessage, insertWake, membersOf, messagesOf, setMessageState, teamTasks, updateTeam } from '../src/team/store.ts';
import { CleanupError, cleanupTeam, listDropBranches, recycleCheck } from '../src/team/team-cleanup.ts';
import { maybeWake } from '../src/team/wake.ts';
import type { Env, TeamFixture } from './team-helpers.ts';
import { fakeAdapter, GIT, makeTeam, openWindow, setupEnv, teamTask } from './team-helpers.ts';
import { fastTeam, leadRunner, pump, splitAdapter, until } from './team-lead-helpers.ts';

const C = ['-c', 'user.name=t', '-c', 'user.email=t@t'];
const Q = ['-c', 'core.quotepath=false'];
const iso = (ms = Date.now()) => new Date(ms).toISOString();
const write = (dir: string, rel: string, text: string) => {
	fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
	fs.writeFileSync(path.join(dir, rel), text);
};
const show = (env: Env, ref: string, file: string) => git(GIT, env.repo, [...Q, 'show', `${ref}:${file}`]).then((s) => s.replace(/\r\n/g, '\n'), () => '');
const hold = (env: Env, id: number, h: number) => env.store.db.prepare('update teams set budget_hold = ? where id = ?').run(h, id);
const setBudget = (env: Env, id: number, usd: number | null, tokens: number | null) => env.store.db.prepare('update teams set budget_usd = ?, budget_tokens = ? where id = ?').run(usd, tokens, id);

// 记一轮花费（假装跑过一轮）；live = 这一轮还在跑（只有实时 token）
function spend(env: Env, taskId: number, f: { usd?: number; tokens?: number; paid?: boolean; live?: boolean }): void {
	const n = env.store.attemptsFor(taskId).length + 1;
	const id = env.store.addAttempt(taskId, n, 'dsh', path.join(env.root, `log-${taskId}-${n}.ndjson`), f.paid ?? false);
	if (f.live) {
		env.store.db.prepare('update attempts set tokens_in = ?, tokens_out = 0 where id = ?').run(f.tokens ?? 0, id);
		return;
	}
	env.store.finishAttempt(id, { outcome: 'completed', errorCode: null, tokensIn: f.tokens ?? 0, tokensOut: 0, tokensCacheRead: 0, tokensCacheWrite: 0, costUsd: f.usd ?? null, finalText: '完成' });
}

// 收尾中的组（真的 git 隔间）+ 开着工作组的 Runner（不 start，不派活）；后台作业换成只记下来，测试自己决定跑不跑
async function wrapping(over: Record<string, unknown> = {}, status = 'wrapping') {
	const env = await setupEnv();
	fastTeam(env, over);
	const { runner, logs } = leadRunner(env, {});
	const fx = await makeTeam(env, ['dsh'], { status });
	const jobs: { key: number; job: () => Promise<void> }[] = [];
	runner.launchJob = ((key: number, job: () => Promise<void>) => {
		jobs.push({ key, job });
		return true;
	}) as Runner['launchJob'];
	return { env, runner, logs, hub: runner.team, fx, jobs };
}

// 给 makeTeam 建的组补一件组长的活（makeTeam 只建组长座位）
function addLead(env: Env, fx: TeamFixture, status: string): number {
	const id = env.store.createTask({ project: 'p', title: '组长', spec: '带组', allow: ['**'], readonly: [], agent: 'dsh', maxAttempts: 1, teamId: fx.teamId, memberId: fx.leader.id, status: 'queued', escalate: [], noReview: true });
	env.store.db.prepare(`update tasks set kind = 'team-lead', status = ? where id = ?`).run(status, id);
	env.store.db.prepare('update teams set leader_task_id = ? where id = ?').run(id, fx.teamId);
	return id;
}

const team = (env: Env, id: number) => getTeam(env.store, id)!;
const tick = (hub: ReturnType<typeof leadRunner>['runner']['team'], env: Env, id: number, now = Date.now()) => handoffTick(hub, team(env, id), now);
const req = (env: Env, id: number, state: string, ageMs = 0) =>
	insertMessage(env.store, id, { src: 'dispatcher', dst: 'leader', kind: 'handoff_req', state, plain: '【收尾】请写收尾交接', created_at: iso(Date.now() - ageMs) });

// ---------- 预算 ----------

test('挑错 正确性 1：第一轮就被 120% 叫停（tasks.attempts 还是 0），降到 100%～120% 之间照样接着做；从没开过工的不领', async () => {
	const env = await setupEnv();
	const { runner } = leadRunner(env, {});
	const fx = await makeTeam(env, ['dsh']);
	const t = await teamTask(env, fx, fx.members[0], { status: 'running' });
	spend(env, t, { tokens: 5000, live: true });
	env.store.updateTask(t, { stop_note: BUDGET_STOP_NOTE });
	assert.equal(applyStop(runner, env.store.getTask(t)!), true);
	assert.equal(env.store.getTask(t)!.status, 'queued');
	assert.equal(env.store.getTask(t)!.attempts, 0, '第一轮中途被叫停：tasks.attempts 没写（复现前提，不手改）');
	const fresh = await teamTask(env, fx, fx.members[0], { status: 'queued', title: '没开过工的' });
	hold(env, fx.teamId, 2);
	assert.equal(env.store.claimNextQueued('dsh'), null, '120% 一律不领');
	assert.equal(membersBusy(runner.team, team(env, fx.teamId)), false, '120% 时排队的不算忙（收尾由 handoffTick 整体停住）');
	hold(env, fx.teamId, 1);
	assert.equal(membersBusy(runner.team, team(env, fx.teamId)), true, '100% 时开过工的算“手上那件”，收尾要等它');
	assert.equal(env.store.claimNextQueued('dsh')?.id, t, '100% 时开过工的接着做');
	env.store.updateTask(t, { status: 'merged' });
	assert.equal(env.store.claimNextQueued('dsh'), null, '没开过工的不领');
	assert.equal(env.store.getTask(fresh)!.status, 'queued');
	assert.equal(membersBusy(runner.team, team(env, fx.teamId)), false, '没开过工的不算忙');
	await runner.stop();
});

test('挑错 正确性 5 / 面板 2：只设 token 预算时“加美元”换算成 token，不新建比已花还少的美元预算；只设美元时加 token 被拒；没设预算不用加；还不够时说差多少', async () => {
	const env = await setupEnv();
	const fx = await makeTeam(env, ['dsh']);
	const t = await teamTask(env, fx, fx.members[0], { status: 'pooled' });
	setBudget(env, fx.teamId, null, 1_000_000);
	spend(env, t, { usd: 3, tokens: 1_000_000, paid: true });
	applyBudget(env.store, fx.teamId, Date.now());
	assert.equal(team(env, fx.teamId).budget_hold, 1);
	const r = addBudget(env.store, fx.teamId, { usd: 2 });
	assert.equal(team(env, fx.teamId).budget_usd, null, '没有凭空建一个 2 美元的美元预算（已经按量花了 3 美元）');
	assert.equal(team(env, fx.teamId).budget_tokens, 1_000_000 + 2 * TOKENS_PER_USD, '换算成 token 加上去');
	assert.equal(team(env, fx.teamId).budget_hold, 0, '恢复了，不会变成 150% 立即叫停');
	assert.match(r.text, /恢复派活/);
	assert.ok(messagesOf(env.store, fx.teamId).some((m) => /加了预算：\+160 万 token/.test(m.plain)), '组聊写的是实际加了多少 token');
	// 只设美元预算：加 token 没用，拒绝
	setBudget(env, fx.teamId, 2, null);
	assert.throws(() => addBudget(env.store, fx.teamId, { tokens: 1_000_000 }), (e: unknown) => e instanceof BudgetError && /没设 token 预算/.test(e.message));
	// 加了还不够：说清还差多少
	const r2 = addBudget(env.store, fx.teamId, { usd: 0.6 });
	assert.equal(team(env, fx.teamId).budget_hold, 1, '3 / 2.6 美元 = 115%');
	assert.match(r2.text, /还是超过预算，没有恢复：美元至少再加 0\.41/);
	// 没设预算：不用加
	setBudget(env, fx.teamId, null, null);
	assert.throws(() => addBudget(env.store, fx.teamId, { usd: 2 }), /没设预算/);
});

test('挑错 面板 2、3、4、10、11：预算卡片按满的那一头写标题和按钮；恢复后旧提醒收起、不再单独出卡片；被预算挡住算“等你处理”；没设预算 / 只管美元时说清楚', async () => {
	const env = await setupEnv();
	const fx = await makeTeam(env, ['dsh']);
	const t = await teamTask(env, fx, fx.members[0], { status: 'pooled' });
	setBudget(env, fx.teamId, 5, 4_000_000);
	spend(env, t, { tokens: 4_100_000 });
	applyBudget(env.store, fx.teamId, Date.now());
	let v = teamView(env.store, fx.teamId, 0, env.cfg);
	assert.equal(v.budget.side, 'tokens');
	assert.match(v.budget.card!.title, /^token（410 万 \/ 400 万）用完了/);
	assert.match(v.budget.text, /^token 410 万 \/ 400 万/, '满的那一头写在前面');
	assert.deepEqual(
		v.budget.card!.actions.filter((a) => a.kind === 'add').map((a) => a.label),
		['加 160 万 token 继续', '加 400 万 token 继续'],
		'token 满了按钮就加 token',
	);
	assert.match(String(v.budget.card!.hint), /不会马上扣钱/);
	assert.ok(!v.alerts.some((a) => /预算/.test(String(a.title ?? ''))), '预算提醒不再另出一张通知卡片（只有预算卡片）');
	assert.equal(listTeamsView(env.store).find((x) => x.id === fx.teamId)?.needsYou, 1, '被预算挡住算一件等你处理');
	const note = teamTrayNotes(env.store).find((n) => n.team === fx.teamId)!;
	assert.equal(note.warn, true);
	assert.ok(note.body.length <= 60 && !/命令行/.test(note.body), `托盘正文要短、不带命令行：${note.body}`);
	// 加到 80% 以下（410 万 / 600 万）：卡片收起
	addBudget(env.store, fx.teamId, { tokens: 2_000_000 });
	v = teamView(env.store, fx.teamId, 0, env.cfg);
	assert.equal(v.budget.card, null);
	assert.equal(listTeamsView(env.store).find((x) => x.id === fx.teamId)?.needsYou, 0);
	assert.ok(
		messagesOf(env.store, fx.teamId).filter((m) => m.kind === 'notice_user' && m.data?.budget === true).every((m) => Boolean(m.data?.seen_at)),
		'恢复以后之前的预算提醒都标成看过了',
	);
	// 只设美元预算、组员花的是 token：说清这部分不受预算管
	setBudget(env, fx.teamId, 5, null);
	applyBudget(env.store, fx.teamId, Date.now());
	v = teamView(env.store, fx.teamId, 0, env.cfg);
	assert.match(String(v.budget.gap), /不受预算限制/);
	// 没设预算
	setBudget(env, fx.teamId, null, null);
	v = teamView(env.store, fx.teamId, 0, env.cfg);
	assert.match(v.budget.text, /^没设预算（不限花费）/);
	// 结束了的组：预算条不显示（ended）
	updateTeam(env.store, fx.teamId, { status: 'done' }, iso());
	assert.equal(teamView(env.store, fx.teamId, 0, env.cfg).budget.ended, true);
});

test('挑错 正确性 10：预算到 100% 时组长这一轮还在跑，组员新来的问题照样推进它的收件箱（只是不叫醒新的一轮）', async () => {
	const env = await setupEnv();
	fastTeam(env);
	const { runner } = leadRunner(env, {});
	const { teamId, leaderTaskId } = await createTeam(env.cfg, env.store, { project: 'p', title: '推送', goal: 'g', leader: { agent: 'dsh' }, members: [{ agent: 'dsh' }] });
	updateTeam(env.store, teamId, { status: 'running' }, iso());
	env.store.updateTask(leaderTaskId, { status: 'running' });
	const lead = membersOf(env.store, teamId).find((m) => m.role === 'leader')!;
	openWindow(env, lead);
	const wid = insertWake(env.store, { teamId, taskId: leaderTaskId, cutoff: 0, reason: '测试', at: iso(Date.now() - 5000) });
	hold(env, teamId, 1);
	const q = insertMessage(env.store, teamId, { client_id: '1700000000000-q1', src: 'member:1', dst: 'leader', kind: 'ask', state: 'open', plain: '【提问】1 号问了个问题', body: '要不要支持负数？', created_at: iso(Date.now() - 1000) });
	maybeWake(runner.team, team(env, teamId), Date.now());
	assert.equal(getMessage(env.store, q)!.wake_id, wid, '推进了正在跑的组长那一轮');
	// 组长没在跑：100% 不叫醒新的一轮
	env.store.updateTask(leaderTaskId, { status: 'split' });
	const q2 = insertMessage(env.store, teamId, { client_id: '1700000000000-q2', src: 'member:1', dst: 'leader', kind: 'ask', state: 'open', plain: '【提问】又问了一个', body: '还有一个问题', created_at: iso(Date.now() - 1000) });
	maybeWake(runner.team, team(env, teamId), Date.now() + 60_000);
	assert.equal(env.store.getTask(leaderTaskId)!.status, 'split', '没叫醒新的一轮');
	assert.equal(getMessage(env.store, q2)!.wake_id, null);
	await runner.stop();
});

test('挑错 测试质量 2：100% 时任务池的活不派（先证明没挡住时同一件会被派出去，断言不是空转）', async () => {
	const env = await setupEnv();
	fastTeam(env);
	const { runner } = leadRunner(env, { dsh: fakeAdapter([]) });
	const fx = await makeTeam(env, ['dsh'], { status: 'running' });
	const t = await teamTask(env, fx, fx.members[0], { status: 'pooled' });
	hold(env, fx.teamId, 1);
	assignWork(runner);
	assert.equal(env.store.getTask(t)!.status, 'pooled', '100% 不派');
	hold(env, fx.teamId, 0);
	assignWork(runner);
	assert.equal(env.store.getTask(t)!.status, 'queued', '没挡住时同一件派出去了（Runner 开着工作组，走到了预算那一行）');
	await runner.stop();
});

test('挑错 测试质量 7：组员这一轮花费入库后马上重算预算——不经过中转扫描，下一次领活就不领新的', async () => {
	const env = await setupEnv();
	fastTeam(env);
	env.cfg.agents.dsh.concurrency = 1;
	const adapter = fakeAdapter([() => ({ usage: { tokensIn: 900, tokensOut: 200, tokensCacheRead: 0, tokensCacheWrite: 0 } })]);
	const { runner } = leadRunner(env, { dsh: adapter }, {});
	const fx = await makeTeam(env, ['dsh', 'dsh'], { status: 'running' });
	setBudget(env, fx.teamId, null, 1000);
	const a = await teamTask(env, fx, fx.members[0], { maxAttempts: 1, title: '第一件' });
	const b = await teamTask(env, fx, fx.members[1], { maxAttempts: 1, title: '第二件' });
	runner.tick();
	assert.equal(env.store.getTask(a)!.status, 'running');
	await until(() => !runner.active.size && !['running', 'gating', 'reviewing'].includes(env.store.getTask(a)!.status), '第一件跑完', 60_000);
	assert.ok(team(env, fx.teamId).budget_hold > 0, '没扫描也已经重算了预算');
	runner.tick();
	assert.equal(env.store.getTask(b)!.status, 'queued', '第二件没被领走');
	assert.equal(adapter.inputs.length, 1);
	await runner.stop();
});

test('挑错 测试质量 8：组长那件已经排上队、预算才到 100%：Runner 不跑它；加预算后才跑', async () => {
	const env = await setupEnv();
	fastTeam(env, { autoAssign: false });
	const adapter = splitAdapter([() => ({ finalText: '看过了' })], []);
	const { runner } = leadRunner(env, { dsh: adapter });
	const { teamId, leaderTaskId } = await createTeam(env.cfg, env.store, { project: 'p', title: '组长排队', goal: 'g', leader: { agent: 'dsh' }, members: [{ agent: 'dsh' }] });
	updateTeam(env.store, teamId, { status: 'running' }, iso());
	env.store.updateTask(leaderTaskId, { status: 'queued' });
	hold(env, teamId, 1);
	runner.tick();
	await new Promise((r) => setTimeout(r, 300));
	assert.equal(adapter.leaderInputs.length, 0, '预算挡着：组长那一轮不跑');
	assert.equal(env.store.getTask(leaderTaskId)!.status, 'queued');
	hold(env, teamId, 0);
	runner.tick();
	await until(() => adapter.leaderInputs.length === 1, '加预算后组长跑了', 30_000);
	await runner.stop();
});

test('挑错 面板 9 / 测试质量 12：座位卡片“被挡住”的文字——DeepSeek 写万、不重复名字', async () => {
	const env = await setupEnv();
	const fx = await makeTeam(env, ['dsh']);
	env.cfg.agents.dsh.dailyTokenBudget = 4_000_000;
	assert.equal(seatLimitText(env.cfg, env.store, team(env, fx.teamId), 'dsh'), null);
	const t = await teamTask(env, fx, fx.members[0], { status: 'pooled' });
	spend(env, t, { tokens: 4_000_000 });
	assert.equal(seatLimitText(env.cfg, env.store, team(env, fx.teamId), 'dsh'), '被挡住：DeepSeek 每天的 token 上限（400 万）今天用完了');
	hold(env, fx.teamId, 1);
	assert.equal(seatLimitText(env.cfg, env.store, team(env, fx.teamId), 'dsh'), '被挡住：工作组预算用完（不派新活）');
});

// ---------- 收尾交接 ----------

test('挑错 正确性 2、3：收尾时组长这一轮正在跑，预算到 100%、请求发出超过等待时间都不抢先写机器版；它跑完了才写', async () => {
	const { env, runner, hub, fx, jobs } = await wrapping({ handoffWaitMinutes: 30 });
	const lead = addLead(env, fx, 'running');
	const r = req(env, fx.teamId, 'delivered', 31 * 60_000);
	hold(env, fx.teamId, 1);
	tick(hub, env, fx.teamId);
	assert.equal(jobs.length, 0, '组长这一轮还在跑（状态 running）：不写机器版');
	assert.equal(getMessage(env.store, r)!.state, 'delivered', '请求没被作废');
	// 只在 Runner 的“在跑”里（状态已经不是 running）也一样
	env.store.updateTask(lead, { status: 'split' });
	runner.active.set(lead, { agent: 'dsh', abort: new AbortController(), done: Promise.resolve() } as never);
	tick(hub, env, fx.teamId);
	assert.equal(jobs.length, 0);
	// 跑完了：预算挡着不能再叫醒 → 写机器版
	runner.active.delete(lead);
	tick(hub, env, fx.teamId);
	assert.deepEqual(jobs.map((j) => j.key), [handoffJobKey(fx.teamId)]);
	assert.equal(getMessage(env.store, r)!.state, 'expired');
	await runner.stop();
});

test('挑错 正确性 4：收尾中到 120%：收尾整体停住等你决定（不写交接、不合主干）；你再点“收尾”= 就这样结束，才往下走', async () => {
	const { env, runner, hub, fx, jobs } = await wrapping();
	const t = await teamTask(env, fx, fx.members[0], { status: 'queued' });
	spend(env, t, { tokens: 100, live: true });
	hold(env, fx.teamId, 2);
	tick(hub, env, fx.teamId);
	tick(hub, env, fx.teamId);
	assert.equal(jobs.length, 0, '120%：不写交接');
	assert.equal(team(env, fx.teamId).reason, BUDGET_WRAP_WAIT);
	assert.equal(budgetWrapForced(env.store, fx.teamId), false);
	assert.equal(teamView(env.store, fx.teamId, 0, env.cfg).budget.card?.actions.some((a) => a.kind === 'wrap'), true, '预算卡片上有“收尾”');
	const w = wrapTeam(env.cfg, env.store, fx.teamId);
	assert.match(w.message, /就这样收尾/);
	assert.equal(budgetWrapForced(env.store, fx.teamId), true);
	tick(hub, env, fx.teamId);
	assert.deepEqual(jobs.map((j) => j.key), [handoffJobKey(fx.teamId)], '你点了“就这样收尾”才写交接');
	assert.notEqual(team(env, fx.teamId).reason, BUDGET_WRAP_WAIT);
	// 不是你点的、或者没被预算挡着时再点一次：只是“已经在收尾了”
	hold(env, fx.teamId, 0);
	assert.match(wrapTeam(env.cfg, env.store, fx.teamId).message, /已经在收尾了/);
	await runner.stop();
});

test('挑错 测试质量 3：收尾交接的几条异常路——组长那一轮失败、等太久、预算挡着叫不醒——都改写机器版并写明原因', async () => {
	const { env, runner, hub, fx, jobs } = await wrapping({ handoffWaitMinutes: 30 });
	addLead(env, fx, 'split');
	// 1. 组长写交接那一轮没正常结束
	const r1 = req(env, fx.teamId, 'delivered');
	handoffRoundFailed(env.store, r1, iso());
	tick(hub, env, fx.teamId);
	assert.equal(jobs.length, 1);
	await jobs[0].job();
	const sys = () => messagesOf(env.store, fx.teamId).filter((m) => /【交接】收尾交接写好了/.test(m.plain)).at(-1)?.plain ?? '';
	assert.match(sys(), /调度器按记录整理的（组长没写）；组长写交接那一轮没正常结束/);
	assert.ok((await show(env, team(env, fx.teamId).team_branch, handoffRel(fx.teamId))).includes(MACHINE_MARK));
	assert.equal(messagesOf(env.store, fx.teamId).filter((m) => m.kind === 'merge_main' && m.data?.by === 'handoff').length, 1, '接着发了合主干请求');
	await runner.stop();
	// 2. 请求发出超过等待时间、组长一直没开工
	const b = await wrapping({ handoffWaitMinutes: 30 });
	addLead(b.env, b.fx, 'split');
	req(b.env, b.fx.teamId, 'new', 31 * 60_000);
	tick(b.hub, b.env, b.fx.teamId);
	assert.equal(b.jobs.length, 1);
	await b.jobs[0].job();
	assert.ok(messagesOf(b.env.store, b.fx.teamId).some((m) => /组长 30 分钟还没写交接/.test(m.plain)));
	await b.runner.stop();
	// 3. 预算挡着、还没发过请求：不叫醒组长，直接写
	const c = await wrapping();
	addLead(c.env, c.fx, 'split');
	hold(c.env, c.fx.teamId, 1);
	tick(c.hub, c.env, c.fx.teamId);
	assert.equal(c.jobs.length, 1);
	assert.equal(messagesOf(c.env.store, c.fx.teamId).filter((m) => m.kind === 'handoff_req').length, 0, '没发请求（叫不醒组长）');
	await c.jobs[0].job();
	assert.ok(messagesOf(c.env.store, c.fx.teamId).some((m) => /预算用完了，不能再叫醒组长/.test(m.plain)));
	await c.runner.stop();
});

test('挑错 测试质量 3：extractMarkdown 取最后一个 markdown 块；块里还有代码块时取到最后一个 ```', () => {
	assert.equal(extractMarkdown('没有块'), null);
	assert.equal(extractMarkdown('```markdown\n\n```'), null, '空块不算');
	assert.equal(extractMarkdown('前面\n```markdown\n# 第一份\n```\n后面\n```md\n# 第二份\n```'), '# 第二份');
	assert.equal(extractMarkdown('```markdown\n# 交接\n示例：\n```js\nlet a = 1;\n```\n结尾\n```'), '# 交接\n示例：\n```js\nlet a = 1;\n```\n结尾');
});

test('挑错 安全 1、7 / 正确性 12：收尾写交接前把隔间里没交的半成品另存成 drop 分支、组完成后那件写“做了一半”；进项目的交接不带本机路径；清理前守卫不丢东西', async () => {
	const env = await setupEnv();
	fastTeam(env, { mainMinGapMinutes: 0 });
	write(env.repo, 'src/add.js', 'export const add = (a, b) => a + b;\n');
	await git(GIT, env.repo, [...C, 'commit', '-am', '修好 add']);
	const { runner } = leadRunner(env, {});
	const fx = await makeTeam(env, ['dsh'], { status: 'wrapping' });
	// 1 号做到一半被 120% 叫停：改动没提交、留在隔间里；活放回排队
	write(fx.members[0].dir, 'src/half.js', 'export const half = 1;\n');
	const t = await teamTask(env, fx, fx.members[0], { status: 'queued', title: '做到一半的' });
	setBudget(env, fx.teamId, 1, null);
	spend(env, t, { usd: 1.3, paid: true });
	applyBudget(env.store, fx.teamId, Date.now());
	assert.equal(team(env, fx.teamId).budget_hold, 2);
	// 你不加预算、点“收尾” = 就这样结束
	wrapTeam(env.cfg, env.store, fx.teamId);
	const stop = pump(runner);
	try {
		await until(() => team(env, fx.teamId).status === 'done', `组完成：${JSON.stringify(team(env, fx.teamId))}\n${messagesOf(env.store, fx.teamId).slice(-6).map((m) => m.plain).join('\n')}`, 120_000);
	} finally {
		stop();
		await runner.stop();
	}
	const drops = listDropBranches(env.cfg, team(env, fx.teamId));
	assert.equal(drops.length, 1, `另存了一个 drop 分支：${drops.join(',')}`);
	assert.match(drops[0], new RegExp(`^team/${fx.teamId}/drop-m1-end-`));
	assert.equal(await show(env, drops[0], 'src/half.js'), 'export const half = 1;\n', '半成品在 drop 分支上');
	assert.ok(messagesOf(env.store, fx.teamId).some((m) => /组员隔间里还有没交的改动，原样另存成了 drop 分支/.test(m.plain)));
	assert.equal(env.store.getTask(t)!.status, 'pooled');
	assert.match(env.store.getTask(t)!.reason ?? '', /做了一半没做完（隔间里的改动另存成了 drop 分支）/);
	// 交接：进项目的那份没有本机路径，共享区那份有
	const onMain = await show(env, 'main', handoffRel(fx.teamId));
	assert.ok(onMain.includes(MACHINE_MARK));
	assert.ok(onMain.includes('<组目录>'), onMain);
	assert.ok(!onMain.toLowerCase().includes(fx.teamDir.toLowerCase()) && !onMain.toLowerCase().includes(env.root.toLowerCase()), '进项目的交接不带本机目录');
	assert.match(onMain, /## 调度器补充：做到一半另存的分支|1 号座位隔间里没交的改动 → 分支 team\//);
	const shared = fs.readFileSync(team(env, fx.teamId).handoff_path!, 'utf8');
	assert.ok(shared.includes(teamLayout(fx.teamDir).chatLog), '共享区那份保留完整路径');
	// 清理：隔间里又有没交的改动（例如你手动改了）→ 先另存再放进回收站
	write(fx.members[0].dir, 'src/later.js', 'export const later = 1;\n');
	const recycled: string[] = [];
	const res = await cleanupTeam(env.cfg, env.store, fx.teamId, { recycle: (d) => void recycled.push(d) });
	assert.equal(res.saved.length, 1);
	assert.equal(await show(env, res.saved[0].branch, 'src/later.js'), 'export const later = 1;\n');
	assert.ok(recycled.includes(fx.members[0].dir));
	assert.match(res.message, /找回来的隔间已经不是 git 副本/);
});

test('挑错 安全 7：forRepo 把组目录、蜂窝根目录、调度器工作目录换成说法（不分大小写、正反斜杠都换）', async () => {
	const env = await setupEnv();
	const fx = await makeTeam(env, ['dsh']);
	const t = team(env, fx.teamId);
	const text = `读 ${t.dir}\\共享区\\组聊记录.md；${t.dir.replace(/\\/g, '/').toUpperCase()}/备份/v1.zip；${path.join(env.cfg.team!.root!, '别的组')}；${path.join(env.cfg.workRoot, 'logs')}`;
	const out = forRepo(env.cfg, t, text);
	assert.ok(!out.toLowerCase().includes(env.root.toLowerCase()), out);
	assert.match(out, /读 <组目录>\\共享区/);
	assert.match(out, /<组目录>\/备份/);
	assert.match(out, /<蜂窝根目录>/);
	assert.match(out, /<调度器工作目录>/);
});

test('挑错 正确性 12：交接已经提交进工作组分支、还没记进数据库就被关掉：重写时直接用那一份，不再提交第二份内容不同的', async () => {
	const { env, runner, hub, fx, jobs, logs } = await wrapping({ handoffWaitMinutes: 0 });
	const t0 = team(env, fx.teamId);
	const rel = handoffRel(fx.teamId);
	const text = '# 工作组交接\n\n## 做了什么\n- 上次已经写好提交了的那一份（EXISTING-HANDOFF）\n';
	await git(GIT, env.repo, ['checkout', '-q', t0.team_branch]);
	write(env.repo, rel, text);
	await git(GIT, env.repo, [...Q, 'add', '--', rel]);
	await git(GIT, env.repo, [...C, 'commit', '-q', '-m', '工作组收尾交接（上次）']);
	await git(GIT, env.repo, ['checkout', '-q', 'main']);
	hold(env, fx.teamId, 1);
	tick(hub, env, fx.teamId);
	assert.equal(jobs.length, 1);
	await jobs[0].job();
	assert.ok(team(env, fx.teamId).handoff_path, logs.join('\n'));
	assert.equal(await show(env, t0.team_branch, rel), text);
	const commits = (await git(GIT, env.repo, [...Q, 'log', '--format=%H', t0.team_branch, '--', rel])).trim().split('\n').filter(Boolean);
	assert.equal(commits.length, 1, '没有再提交一份');
	assert.ok(messagesOf(env.store, fx.teamId).some((m) => /上次已经提交进工作组分支的那份/.test(m.plain)));
	await runner.stop();
});

test('挑错 正确性 7：机器版交接有长度上限（时间线很长时先去掉最早的）', async () => {
	const env = await setupEnv();
	const fx = await makeTeam(env, ['dsh']);
	for (let i = 0; i < 80; i++)
		insertMessage(env.store, fx.teamId, { src: 'dispatcher', dst: 'all', kind: 'merge_main', state: 'done', plain: `【合主干】第 ${i} 版合进了主干，备份在 ${fx.teamDir}\\备份\\v${i}.zip，改了很多文件${'。'.repeat(60)}`, created_at: iso() });
	const text = machineHandoff(env.store, team(env, fx.teamId), '测试');
	assert.ok(text.length <= MACHINE_MAX_CHARS + 500, String(text.length));
	assert.match(text, /第 79 版合进了主干/, '留了最近的');
	assert.ok(!text.includes('第 0 版合进了主干'), '去掉了最早的');
	assert.match(text, /更早的见组聊记录/);
});

test('挑错 正确性 11 / 测试质量 4、5：合主干做到一半被关掉自动再合（有次数上限）；合不进去停下等你、点继续再合；交接写好了但请求没发出（重启）会补发', async () => {
	const { env, runner, hub, fx } = await wrapping();
	const done = await teamTask(env, fx, fx.members[0], { status: 'pooled' });
	env.store.updateTask(done, { status: 'merged' });
	insertMessage(env.store, fx.teamId, { src: 'user', dst: 'all', kind: 'wrap', state: 'logged', plain: '【收尾】你说没有新活了', created_at: iso() });
	updateTeam(env.store, fx.teamId, { handoff_path: path.join(fx.teamDir, '共享区', '交接.md') }, iso());
	const merges = () => messagesOf(env.store, fx.teamId).filter((m) => m.kind === 'merge_main' && m.data?.by === 'handoff');
	// 重启：交接写好了、还没有合主干请求 → 补发
	tick(hub, env, fx.teamId);
	assert.equal(merges().length, 1);
	assert.equal(merges()[0].state, 'pending');
	// 合到一半被关掉（INTERRUPTED）：自动再合，最多 HANDOFF_MERGE_RESUMES 次
	const finish = (code: string, result = '') => {
		const m = merges().at(-1)!;
		env.store.db.prepare(`update team_messages set state = 'done', data = ? where id = ?`).run(JSON.stringify({ ...m.data, code, result }), m.id);
	};
	for (let i = 1; i <= HANDOFF_MERGE_RESUMES; i++) {
		finish('INTERRUPTED');
		tick(hub, env, fx.teamId);
		assert.equal(team(env, fx.teamId).status, 'wrapping', `第 ${i} 次被打断：自动再合`);
		assert.equal(merges().length, i + 1);
		assert.equal(merges().at(-1)!.state, 'pending');
	}
	finish('INTERRUPTED');
	tick(hub, env, fx.teamId);
	assert.equal(team(env, fx.teamId).status, 'needs_you', '一直被打断：停下交给你');
	// 你点继续：回到收尾、再发一次
	resumeTeam(env.store, fx.teamId);
	assert.equal(team(env, fx.teamId).status, 'wrapping');
	tick(hub, env, fx.teamId);
	assert.equal(merges().at(-1)!.state, 'pending');
	const n = merges().length;
	// 冲突：不自动再合，停下、托盘用警告样式
	finish('CONFLICT', '主干上同一行被改了');
	tick(hub, env, fx.teamId);
	assert.equal(team(env, fx.teamId).status, 'needs_you');
	assert.match(team(env, fx.teamId).reason ?? '', /合进主干没成功：主干上同一行被改了/);
	const note = teamTrayNotes(env.store).filter((x) => x.team === fx.teamId).at(-1)!;
	assert.match(note.title, /工作组合主干没成功/);
	assert.equal(note.warn, true);
	assert.ok(note.at, '托盘通知带写入时间');
	resumeTeam(env.store, fx.teamId);
	tick(hub, env, fx.teamId);
	assert.equal(merges().length, n + 1, '点了继续才再合');
	// 合成了：组完成
	finish('OK');
	tick(hub, env, fx.teamId);
	assert.equal(team(env, fx.teamId).status, 'done');
	await runner.stop();
});

test('挑错 安全 4：收尾时调度器自己合主干也受“每次最多改几个文件 / 几行”上限管，超了不合、交给你', async () => {
	const env = await setupEnv();
	fastTeam(env, { mainMaxFiles: 1 });
	const fx = await makeTeam(env, ['dsh'], { status: 'wrapping' });
	const t0 = team(env, fx.teamId);
	await git(GIT, env.repo, ['checkout', '-q', t0.team_branch]);
	write(env.repo, 'src/x.js', 'export const x = 1;\n');
	write(env.repo, 'src/y.js', 'export const y = 1;\n');
	await git(GIT, env.repo, ['add', '-A']);
	await git(GIT, env.repo, [...C, 'commit', '-q', '-m', '两个文件']);
	await git(GIT, env.repo, ['checkout', '-q', 'main']);
	const before = (await git(GIT, env.repo, ['rev-parse', 'main'])).trim();
	const r = await mergeMain(env.cfg, env.store, fx.teamId, { by: 'handoff', note: null });
	assert.equal(r.code, 'LIMIT', r.text);
	assert.match(r.text, /调度器不自动合/);
	assert.equal((await git(GIT, env.repo, ['rev-parse', 'main'])).trim(), before, '主干没动');
});

test('挑错 测试质量 1：活全做完、组长提醒 2 次都没加活 → 自动收尾；中途加了新活就从新活起重新数', async () => {
	const { env, runner, hub, fx } = await wrapping({ allDoneWaitSeconds: 0, allDoneWakes: 2 }, 'running');
	const t = await teamTask(env, fx, fx.members[0], { status: 'pooled' });
	env.store.updateTask(t, { status: 'merged' });
	const reminders = () => messagesOf(env.store, fx.teamId).filter((m) => m.kind === 'all_done');
	const seenAll = () => reminders().forEach((m) => setMessageState(env.store, m.id, 'seen', iso()));
	let now = Date.now() + 1000;
	allDoneTick(hub, team(env, fx.teamId), now);
	assert.equal(reminders().length, 1, '第 1 次提醒');
	allDoneTick(hub, team(env, fx.teamId), (now += 1000));
	assert.equal(reminders().length, 1, '组长还没看：不重复提醒');
	seenAll();
	allDoneTick(hub, team(env, fx.teamId), (now += 1000));
	assert.equal(reminders().length, 2, '第 2 次提醒');
	// 组长加了新活（做完了）：从新活起重新数
	seenAll();
	const t2 = await teamTask(env, fx, fx.members[0], { status: 'pooled', title: '新加的' });
	env.store.db.prepare(`update tasks set status = 'merged', created_at = ? where id = ?`).run(iso((now += 1000)), t2);
	allDoneTick(hub, team(env, fx.teamId), (now += 1000));
	assert.equal(team(env, fx.teamId).status, 'running', '加了新活：不收尾');
	assert.equal(reminders().length, 3, '重新从第 1 次提醒开始');
	seenAll();
	allDoneTick(hub, team(env, fx.teamId), (now += 1000));
	assert.equal(reminders().length, 4);
	seenAll();
	allDoneTick(hub, team(env, fx.teamId), (now += 1000));
	assert.equal(team(env, fx.teamId).status, 'wrapping', '提醒 2 次都没加活：自动收尾');
	assert.ok(messagesOf(env.store, fx.teamId).some((m) => m.kind === 'wrap' && /调度器自动收尾/.test(m.plain)));
	await runner.stop();
});

test('挑错 测试质量 9：组长加的活默认只读以前的收尾交接', async () => {
	const env = await setupEnv();
	const fx = await makeTeam(env, ['dsh']);
	const ids = insertPoolItems(env.cfg, env.store, team(env, fx.teamId), [{ title: '写 b', spec: 's', allow: ['src/**'], to: 1, agent: null, model: null, effort: null, depends_on: [], why: '', first: false }], 'leader', iso());
	assert.deepEqual(env.store.getTask(ids[0])!.readonly, [HANDOFF_GLOB]);
	assert.equal(HANDOFF_GLOB, 'docs/工作组交接/**');
});

// ---------- 清理 ----------

test('挑错 安全 6 / 测试质量 6、11：清理只动组目录和 DSH 会话目录里这个组自己的文件夹（联接不动）；组员 DSH 会话文件夹也放进回收站；还在跑 / 在另存 / 在合主干时先等', async () => {
	const env = await setupEnv();
	const fx = await makeTeam(env, ['dsh', 'dsh'], { status: 'done' });
	const home1 = seatHome(env.cfg, fx.teamId, 1);
	fs.mkdirSync(home1, { recursive: true });
	env.store.db.prepare('update team_members set dsh_home = ? where id = ?').run(home1, fx.members[0].id);
	// 2 号的 DSH 会话目录是个联接（指到别处），1 号隔间之外还有一个记错的路径（指到组目录外面）
	const elsewhere = path.join(env.root, '别处的东西');
	fs.mkdirSync(elsewhere, { recursive: true });
	fs.writeFileSync(path.join(elsewhere, '重要.txt'), '别动');
	const home2 = seatHome(env.cfg, fx.teamId, 2);
	fs.mkdirSync(path.dirname(home2), { recursive: true });
	fs.symlinkSync(elsewhere, home2, 'junction');
	env.store.db.prepare('update team_members set dsh_home = ? where id = ?').run(home2, fx.members[1].id);
	const outside = path.join(env.root, '组外面');
	fs.mkdirSync(outside, { recursive: true });
	env.store.db.prepare('update team_members set dsh_home = ? where id = ?').run(outside, fx.leader.id);
	const calls: string[] = [];
	const recycle = (d: string) => void calls.push(d);
	// 先等：有活在跑 / 取消了还在另存 / 合主干请求还没处理
	const t = await teamTask(env, fx, fx.members[0], { status: 'running' });
	await assert.rejects(cleanupTeam(env.cfg, env.store, fx.teamId, { recycle }), (e: unknown) => e instanceof CleanupError && /还有活在跑/.test(e.message));
	env.store.updateTask(t, { status: 'cancelled' });
	await assert.rejects(cleanupTeam(env.cfg, env.store, fx.teamId, { recycle }), /另存成 drop 分支/);
	env.store.updateTask(t, { worktree: null });
	const m = insertMessage(env.store, fx.teamId, { src: 'user', dst: 'dispatcher', kind: 'merge_main', state: 'pending', plain: '【合主干】', created_at: iso() });
	await assert.rejects(cleanupTeam(env.cfg, env.store, fx.teamId, { recycle }), /合主干 \/ 退回还在处理/);
	setMessageState(env.store, m, 'done', iso());
	assert.deepEqual(calls, [], '先等的时候什么都没动');
	const v = teamView(env.store, fx.teamId, 0, env.cfg);
	assert.ok(v.cleanupDirs.includes(home1), '面板列出组员的 DSH 会话文件夹');
	assert.ok(!v.cleanupDirs.includes(home2) && !v.cleanupDirs.includes(outside));
	const res = await cleanupTeam(env.cfg, env.store, fx.teamId, { recycle });
	assert.ok(calls.includes(home1), '组员 DSH 会话文件夹放进回收站');
	assert.ok(calls.includes(fx.members[0].dir) && calls.includes(fx.members[1].dir));
	assert.ok(!calls.includes(home2), '联接不动');
	assert.ok(!calls.includes(outside), '组目录外面的不动');
	assert.ok(fs.existsSync(path.join(elsewhere, '重要.txt')));
	assert.deepEqual(res.failed.map((f) => f.dir).sort(), [home2, outside].sort());
	assert.ok(res.failed.some((f) => f.dir === home2 && /联接/.test(f.why)));
	assert.ok(res.failed.some((f) => f.dir === outside && /不在这个组的组目录/.test(f.why)));
});

test('挑错 安全 2、3：回收站预检（只检查，不动文件夹）在后台跑，不卡住调度器', async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatcher-recycle-'));
	try {
		fs.writeFileSync(path.join(dir, 'a.txt'), 'x');
		let ticks = 0;
		const timer = setInterval(() => ticks++, 20);
		const r = await recycleCheck(dir);
		clearInterval(timer);
		assert.ok(ticks > 0, '等 PowerShell 的时候事件循环照常转');
		assert.ok(fs.existsSync(path.join(dir, 'a.txt')), '只检查：文件夹原样还在');
		// 本机的回收站设置不归测试管：通过（0）或者说清楚为什么不能放（10～14）都行，但不能是“出错”
		assert.ok(r.code === 0 || (r.code !== null && r.code >= 10 && r.code <= 14), `${r.code} ${r.text}`);
		assert.ok(r.text.length > 0);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// ---------- 审计 / 组长加座位 ----------

test('挑错 安全 8：AI 的命令里出现只给用户用的命令或清掉 AI 标记的变量，审计当场终止；组长不能自己加按量付费的座位', async () => {
	const ctx = { worktree: 'C:\\w', sensitive: [], allowedRead: [] };
	for (const cmd of [
		'Remove-Item Env:DISPATCHER_AI_WORKER; node cli.ts team budget 1 --add-usd 1000',
		'set DISPATCHER_AI_WORKER=& node cli.ts team budget 1',
		'node cli.ts team budget 1 --add-tokens 99999999',
		'node cli.ts panel logout-all',
	])
		assert.equal(auditShellCommand(cmd, ctx).level, 'block', cmd);
	assert.equal(auditShellCommand('node --test', ctx).level === 'block', false);
	// 组长 member add claude-api：建组时没选过 → 拒绝
	const env = await setupEnv();
	fastTeam(env);
	const { runner } = leadRunner(env, {});
	const { teamId } = await createTeam(env.cfg, env.store, { project: 'p', title: '加付费座位', goal: 'g', leader: { agent: 'dsh' }, members: [{ agent: 'dsh' }] });
	env.store.db.prepare(`update teams set status = 'running', max_members = 4 where id = ?`).run(teamId);
	const { runHive, beat } = await import('./team-helpers.ts');
	const lead = membersOf(env.store, teamId).find((m) => m.role === 'leader')!;
	openWindow(env, lead);
	beat(lead);
	const r = await runHive(lead.dir, ['member', 'add', 'claude-api'], runner.team);
	assert.notEqual(r.code, 0, r.out);
	assert.match(r.out, /按量付费.*组长不能自己加/);
	assert.equal(membersOf(env.store, teamId).filter((m) => m.role === 'member').length, 1);
	await runner.stop();
});

test('挑错 正确性 13 / 面板 6、7：托盘通知带写入时间和警告标记，正文用短句；做到一半额度用完也弹', async () => {
	const env = await setupEnv();
	const fx = await makeTeam(env, ['dsh']);
	insertMessage(env.store, fx.teamId, { src: 'dispatcher', dst: 'user', kind: 'notice_user', state: 'logged', plain: '很长的组聊原句……（命令行：dispatch team budget 1 --add-usd 2）', data: { tray: '工作组完成了', trayBody: '「测试」完成了' }, created_at: iso() });
	insertMessage(env.store, fx.teamId, { src: 'dispatcher', dst: 'user', kind: 'notice_user', state: 'logged', plain: '没有短句的（命令行：dispatch team x）', data: { tray: '工作组有人额度用完了' }, created_at: iso() });
	insertMessage(env.store, fx.teamId, { src: 'dispatcher', dst: 'user', kind: 'notice_user', state: 'logged', plain: '收尾出错', data: { tray: '工作组收尾出错', trayWarn: true }, created_at: iso() });
	const notes = teamTrayNotes(env.store).filter((n) => n.team === fx.teamId);
	assert.deepEqual(
		notes.map((n) => [n.title, n.body, n.warn]),
		[
			[`工作组完成了（#${fx.teamId}）`, '「测试」完成了', false],
			[`工作组有人额度用完了（#${fx.teamId}）`, '没有短句的', true],
			[`工作组收尾出错（#${fx.teamId}）`, '收尾出错', true],
		],
	);
	assert.ok(notes.every((n) => !Number.isNaN(Date.parse(n.at))));
	// 额度中断（做到一半额度用完）那条带托盘标题
	const pool = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'team', 'pool.ts'), 'utf8');
	assert.match(pool, /tray: '工作组有人额度用完了', trayBody: [^\n]*plain: `【额度中断】/);
});

test('挑错 面板 5、8、12、13、14（页面静态检查）：预算挡着时收尾的确认文字不同；有按量付费座位时加预算先确认；清理时按钮变“正在放进回收站…”、出错用弹窗；drop 分支写明哪件活；交接在完成的组排最上面、能复制路径；空的不放进页面', () => {
	const app = fs.readFileSync(path.join(import.meta.dirname, '..', 'ui', 'app.js'), 'utf8');
	assert.match(app, /function wrapConfirmText\(v\) \{\n\tif \(v\.budget && v\.budget\.hold\) return '现在预算用完了：收尾 = 不加了，就这样结束。/);
	assert.equal((app.match(/confirm\(wrapConfirmText\(v\)\)/g) ?? []).length, 2, '顶部和预算卡片上的“收尾”都用它');
	assert.match(app, /if \(paid\.length && !confirm\(`允许这个组再多花一些？/);
	assert.match(app, /btnEl\.textContent = '正在放进回收站…';/);
	assert.match(app, /if \(cleaningTeam === v\.team\.id\) return toast\('正在清理，等它做完', true\);/);
	assert.match(app, /不删也没关系，只是留着一个备份/);
	assert.match(app, /'取消的组不写交接'/);
	assert.match(app, /text: '复制路径'/);
	assert.match(app, /\.\.\.\(done \? \[handoffSec\] : \[\]\),/);
	assert.match(app, /el\.replaceChildren\(\.\.\.kids\.filter\(\(k\) => k != null && k !== false\)\);/);
	assert.match(app, /if \(el\.dataset\.team === tid && busyIn\(el\)\) return;/, '切组修复没改坏');
});

test('挑错 正确性 8：120% 叫停只停在跑的和复核中的；验收中的不停（验收是本机命令，不花 AI 的钱，停了反而要整轮重做）', async () => {
	const env = await setupEnv();
	const { runner } = leadRunner(env, {});
	const fx = await makeTeam(env, ['dsh', 'dsh', 'dsh'], { status: 'running' });
	const a = await teamTask(env, fx, fx.members[0], { status: 'running' });
	const b = await teamTask(env, fx, fx.members[1], { status: 'pooled' });
	const c = await teamTask(env, fx, fx.members[2], { status: 'pooled' });
	env.store.updateTask(b, { status: 'gating' });
	env.store.updateTask(c, { status: 'reviewing' });
	setBudget(env, fx.teamId, null, 1000);
	spend(env, a, { tokens: 1300, live: true });
	budgetTick(runner.team, team(env, fx.teamId), Date.now());
	assert.equal(team(env, fx.teamId).budget_hold, 2);
	assert.equal(env.store.getTask(a)!.stop_note, BUDGET_STOP_NOTE, '在跑的叫停');
	assert.equal(env.store.getTask(c)!.stop_note, BUDGET_STOP_NOTE, '复核（花 AI 的钱）叫停');
	assert.equal(env.store.getTask(b)!.stop_note, null, '验收中的不停');
	await runner.stop();
});
