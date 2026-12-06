// 第 5b 步（真实 AI 冒烟发现的问题 K1～K8 + 第 5 步遗留）：每条一项或几项测试，功能坏了测试会失败。
// 全部假代理、系统临时目录里新建的 git 仓库；不调用任何真实 AI、不碰真实仓库、不碰正式面板
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { AgentRunInput } from '../src/adapters/types.ts';
import { auditShellCommand } from '../src/audit.ts';
import { git } from '../src/git.ts';
import type { Runner } from '../src/runner.ts';
import { decideWaitingMerge, doneUnmerged, hideDups, requestMergeMain, requestRollback, teamView } from '../src/team/api.ts';
import { addCmd, addCmdText, applyBudget, teamSpend, TOKENS_PER_USD } from '../src/team/budget.ts';
import { createTeam } from '../src/team/create.ts';
import { forRepo, handoffRel, handoffRoundFailed, handoffTick } from '../src/team/handoff.ts';
import { startEndedTeamJobs, startReleaseJobs } from '../src/team/jobs.ts';
import { mergeMain, rollbackRelease, rolledBackLatest, WAIT_USER, waitingUserMerges } from '../src/team/main-merge.ts';
import { assignWork, SHUTDOWN_BY } from '../src/team/pool.ts';
import { getMessage, getTeam, insertMessage, issuesOf, membersOf, messagesOf, openIssue, releasesOf, teamTasks, tx } from '../src/team/store.ts';
import { roleAdapter } from './team-3b-helpers.ts';
import type { Env, TeamFixture } from './team-helpers.ts';
import { beat, GIT, makeTeam, openWindow, runHive, setupEnv, teamTask } from './team-helpers.ts';
import { fastTeam, leadRunner, planText, pump, until } from './team-lead-helpers.ts';

const C = ['-c', 'user.name=t', '-c', 'user.email=t@t'];
const iso = (ms = Date.now()) => new Date(ms).toISOString();
const write = (dir: string, rel: string, text: string) => {
	fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
	fs.writeFileSync(path.join(dir, rel), text);
};
const show = (env: Env, ref: string, file: string) => git(GIT, env.repo, ['show', `${ref}:${file}`]).then((s) => s.replace(/\r\n/g, '\n').trim(), () => '');
const sha = (env: Env, ref: string) => git(GIT, env.repo, ['rev-parse', ref]).then((s) => s.trim());
const subjects = (env: Env, ref: string) => git(GIT, env.repo, ['log', '--format=%s', ref]).then((s) => s.split('\n').map((x) => x.trim()).filter(Boolean), () => [] as string[]);
const team = (env: Env, id: number) => getTeam(env.store, id)!;

// 项目主干先修好 add（不然单元测试本来就过不了）
async function fixMain(env: Env): Promise<void> {
	write(env.repo, 'src/add.js', 'export const add = (a, b) => a + b;\n');
	await git(GIT, env.repo, [...C, 'commit', '-am', '修好 add']);
}

// 直接往工作组分支上加一个提交（借 1 号的隔间，用完回到分离 HEAD）
async function teamCommit(env: Env, fx: TeamFixture, files: Record<string, string>, msg: string): Promise<void> {
	const dir = fx.members[0].dir;
	await git(GIT, dir, ['checkout', '--detach', fx.branch]);
	for (const [f, c] of Object.entries(files)) write(dir, f, c);
	await git(GIT, dir, ['add', '-A', '--', ...Object.keys(files)]);
	await git(GIT, dir, [...C, 'commit', '-m', msg]);
	const s = (await git(GIT, dir, ['rev-parse', 'HEAD'])).trim();
	await git(GIT, env.repo, ['update-ref', `refs/heads/${fx.branch}`, s]);
}

// 这一轮一直等到被中止（调度器退出），最多 40 秒
const waitAbort = (i: AgentRunInput) =>
	new Promise<void>((resolve) => {
		if (i.signal.aborted) return resolve();
		const t = setTimeout(resolve, 40_000);
		i.signal.addEventListener(
			'abort',
			() => {
				clearTimeout(t);
				resolve();
			},
			{ once: true },
		);
	});

// 把 launchJob 换成“记下来、测试自己跑”（不起后台）
function captureJobs(runner: Runner): { key: number; job: () => Promise<void> }[] {
	const jobs: { key: number; job: () => Promise<void> }[] = [];
	runner.launchJob = ((key: number, job: () => Promise<void>) => {
		jobs.push({ key, job });
		return true;
	}) as Runner['launchJob'];
	return jobs;
}
async function runJobs(jobs: { key: number; job: () => Promise<void> }[]): Promise<void> {
	while (jobs.length) await jobs.shift()!.job();
}

// 时间线“全部”那一格的去重：用代码里真的那个函数（命令行 team show 用它；面板 drawTimeline 同一个规则，
// 在 team-step5b-fix.test.ts 里用假 DOM 真跑。第 5b 步挑错 测试质量 3：以前这里是测试自己抄的一份）
const timelineAll = hideDups;

// 合一版、你退回：之后有一版退回过、还没被带回主干
async function mergedThenRolledBack(env: Env, fx: TeamFixture): Promise<void> {
	await teamCommit(env, fx, { 'src/e.js': 'export const e = 1;\n' }, '加 e');
	const r1 = await mergeMain(env.cfg, env.store, fx.teamId, { by: 'leader', note: '第一版' });
	assert.ok(r1.ok, r1.text);
	const back = await rollbackRelease(env.cfg, env.store, fx.teamId, { confirm: true });
	assert.ok(back.ok, back.text);
	assert.equal(rolledBackLatest(env.store, fx.teamId)?.n, 1);
}

// ---------- K1：调度器退出时打断的任务池里的活，不算取消 ----------

test('K1：调度器退出（runner.stop）中止任务池里的活：不标已取消，半成品 [未完成] 提交到这件活的分支，放回任务池给原座位、告诉组长；重启后同一座位接着做完并合入。普通任务照旧取消', async () => {
	const env = await setupEnv();
	env.cfg.agents.claude = { enabled: true, concurrency: 1, maxAttempts: 2, timeoutMinutes: 1 };
	fastTeam(env);
	await fixMain(env);
	const started = new Set<string>();
	const seen: string[] = [];
	const dsh = roleAdapter(
		env,
		'dsh',
		(_i, n) => (n === 1 ? { finalText: planText([{ title: 'S 活', spec: '新建 src/s.js，导出 s = 2', allow: ['src/s.js'], to: 1, why: '要用' }]) } : { finalText: '好的' }),
		{
			'S 活': [
				async (i) => {
					write(i.worktree, 'src/s.js', 'export const s = 1; // 做到一半\n');
					started.add('S');
					await waitAbort(i);
					return { outcome: 'cancelled', finalText: '被中止了', sessionId: 's-1' };
				},
				(i) => {
					// 重启后：同一个隔间、上一轮的半成品还在
					seen.push(fs.readFileSync(path.join(i.worktree, 'src', 's.js'), 'utf8'));
					seen.push(i.prompt);
					write(i.worktree, 'src/s.js', 'export const s = 2;\n');
					return { finalText: '接着做完了', sessionId: 's-2' };
				},
			],
		},
	);
	const claude = roleAdapter(env, 'claude', null, {
		普通活: [
			async (i) => {
				started.add('N');
				await waitAbort(i);
				return { outcome: 'cancelled', finalText: '被中止了' };
			},
		],
	});
	const { runner, logs } = leadRunner(env, { dsh, claude });
	const { teamId } = await createTeam(env.cfg, env.store, { project: 'p', title: '退出', goal: 'g', leader: { agent: 'dsh' }, members: [{ agent: 'dsh' }], review: false });
	const [m1] = membersOf(env.store, teamId).filter((m) => m.role === 'member');
	const normal = env.store.createTask({ project: 'p', title: '普通活', spec: 's', allow: ['src/**'], readonly: [], agent: 'claude', maxAttempts: 1 });
	const S = () => teamTasks(env.store, teamId).find((t) => t.title === 'S 活');
	const dbg = () => `\n${logs.slice(-30).join('\n')}\n${JSON.stringify(teamTasks(env.store, teamId).map((t) => [t.id, t.title, t.status, t.reason]))}`;
	const stopPump = pump(runner);
	try {
		await until(() => started.has('S') && started.has('N'), `S 和普通活都开工了${dbg()}`, 60_000);
	} finally {
		stopPump();
	}
	const s0 = S()!;
	await runner.stop();
	// 普通任务照旧取消
	assert.equal(env.store.getTask(normal)!.status, 'cancelled', '普通任务：照旧标“已取消”');
	// 任务池里的活：不是“已取消”，放回任务池给原座位
	const s1 = env.store.getTask(s0.id)!;
	assert.notEqual(s1.status, 'cancelled', `不该标已取消${dbg()}`);
	assert.equal(s1.status, 'pooled');
	assert.equal(s1.member_id, m1.id, '还是原来的座位');
	assert.equal(s1.needs_reassign, 0, '不用改派');
	assert.equal(s1.feedback_by, SHUTDOWN_BY);
	assert.match(String(s1.feedback), /调度器退出时打断/);
	// 半成品 [未完成] 提交在这件活的分支上
	const branch = `team/${teamId}/t${s0.id}`;
	assert.equal(s1.branch, branch);
	assert.match((await subjects(env, branch))[0] ?? '', /^\[未完成\] #\d+ S 活（调度器退出时做到一半/);
	assert.equal(await show(env, branch, 'src/s.js'), 'export const s = 1; // 做到一半');
	// 告诉组长（记录，不叫醒）
	const note = messagesOf(env.store, teamId).find((m) => m.dst === 'leader' && m.data?.shutdown === 1);
	assert.ok(note, '有给组长的说明');
	assert.match(note!.plain, /调度器退出时打断了.*#\d+.*重启后.*接着做/);
	assert.equal(note!.state, 'logged');
	// 重启：同一座位从分支接着做完，合进工作组分支
	// 第 5b 步挑错（测试质量 11）：走真实的启动顺序 runner.start（恢复不等完就开始派活），不再手动 recover + 泵
	const second = leadRunner(env, { dsh, claude });
	second.runner.start(30);
	try {
		await until(() => env.store.getTask(s0.id)!.status === 'merged', `重启后接着做完合进去${dbg()}\n${second.logs.slice(-20).join('\n')}`, 90_000);
	} finally {
		await second.runner.stop();
	}
	assert.ok(second.logs.some((x) => /上次调度器退出时做到一半/.test(x)), second.logs.join('\n'));
	assert.equal(seen[0], 'export const s = 1; // 做到一半\n', '接着做的那一轮看到了上一轮的半成品');
	assert.match(seen[1], /调度器退出时打断/, '提示词里写明是接着做');
	assert.equal(env.store.getTask(s0.id)!.member_id, m1.id, '同一个座位做完');
	assert.equal(await show(env, team(env, teamId).team_branch, 'src/s.js'), 'export const s = 2;');
});

// ---------- K2：组的活取消后，它的失败提醒一起关掉 ----------

test('K2：组的活变成已取消后，它挂着的、归组长或归你的失败问题（验收没过 / 出错 / 合并冲突等）自动关掉；别的种类、别的活的不动', async () => {
	const env = await setupEnv();
	const { runner } = leadRunner(env, {});
	const fx = await makeTeam(env, ['dsh']);
	const a = await teamTask(env, fx, fx.members[0], { status: 'pooled', title: 'A' });
	const b = await teamTask(env, fx, fx.members[0], { status: 'pooled', title: 'B' });
	const at = iso();
	const ids = tx(env.store, () => [
		openIssue(env.store, fx.teamId, { kind: 'gate_fail', owner: 'leader', title: 'A 验收没过', taskId: a, at }),
		openIssue(env.store, fx.teamId, { kind: 'merge_conflict', owner: 'user', title: 'A 合并冲突', taskId: a, at }),
		openIssue(env.store, fx.teamId, { kind: 'audit_block', owner: 'user', title: 'A 审计', taskId: a, at }),
		openIssue(env.store, fx.teamId, { kind: 'gate_fail', owner: 'leader', title: 'B 验收没过', taskId: b, at }),
	]);
	env.store.updateTask(a, { status: 'cancelled', reason: '组长取消了' });
	await assignWork(runner, Date.now());
	const open = new Set(issuesOf(env.store, fx.teamId, 'open').map((i) => i.id));
	assert.equal(open.has(ids[0]), false, 'A 的验收没过关掉了');
	assert.equal(open.has(ids[1]), false, 'A 的合并冲突关掉了');
	assert.equal(open.has(ids[2]), true, '审计拦下的不在这几种里，留着');
	assert.equal(open.has(ids[3]), true, 'B 没取消，留着');
	await runner.stop();
});

// ---------- K3：同一件事给你和给全组各写一条：时间线“全部”只显示一条；纯通知不做置顶卡片 ----------

test('K3：80% 提醒 / 合主干成功各写给你和给全组两条：时间线“全部”只留一条；合主干成功这类纯通知不再是置顶卡片，出错的通知照样是', async () => {
	const env = await setupEnv();
	fastTeam(env, { mainMinGapMinutes: 0 });
	await fixMain(env);
	const fx = await makeTeam(env, ['dsh']);
	env.store.db.prepare('update teams set budget_usd = 1 where id = ?').run(fx.teamId);
	const t = await teamTask(env, fx, fx.members[0], { status: 'pooled' });
	const att = env.store.addAttempt(t, 1, 'dsh', path.join(env.root, 'log.ndjson'), true);
	env.store.finishAttempt(att, { outcome: 'completed', errorCode: null, tokensIn: 100, tokensOut: 0, tokensCacheRead: 0, tokensCacheWrite: 0, costUsd: 0.85, finalText: '完成' });
	assert.equal(applyBudget(env.store, fx.teamId, Date.now())?.warned, true);
	await teamCommit(env, fx, { 'src/e.js': 'export const e = 1;\n' }, '加 e');
	const r = await mergeMain(env.cfg, env.store, fx.teamId, { by: 'leader', note: '第一版' });
	assert.ok(r.ok, r.text);
	const v = teamView(env.store, fx.teamId, 0, env.cfg);
	const msgs = v.messages as { id: number; plain: string; dupOf: number | null }[];
	const warn = msgs.filter((m) => /已经用了预算的 85%/.test(m.plain));
	assert.equal(warn.length, 2, '库里两条都在（给你的和给全组的）');
	assert.equal(timelineAll(msgs).filter((m) => /已经用了预算的 85%/.test(m.plain)).length, 1, '时间线“全部”只显示一条');
	const merged = msgs.filter((m) => /第 1 版合进了项目主干/.test(m.plain));
	assert.ok(merged.length >= 2, JSON.stringify(merged));
	assert.equal(timelineAll(msgs).filter((m) => merged.some((x) => x.id === m.id)).length, 1, '合主干成功只显示一条');
	// 合主干成功：给你的那条不是置顶卡片
	const cards = (v.alerts as { type: string; title?: string }[]).filter((a) => a.type === 'notice');
	assert.equal(cards.some((c) => /合进了项目主干/.test(String(c.title))), false, JSON.stringify(cards));
	// 出错的通知（没写 card: false）照样是置顶卡片
	insertMessage(env.store, fx.teamId, { src: 'dispatcher', dst: 'user', kind: 'notice_user', state: 'logged', plain: '【合主干】组长要求的合主干没有做：有冲突', created_at: iso() });
	const cards2 = (teamView(env.store, fx.teamId, 0, env.cfg).alerts as { type: string; title?: string }[]).filter((a) => a.type === 'notice');
	assert.ok(cards2.some((c) => /有冲突/.test(String(c.title))));
	// 面板脚本里的去重：在 team-step5b-fix.test.ts（测试质量 3）用假 DOM 真跑 drawTimeline，不再只查源码里有没有 dupOf 这个词
});

// ---------- K6：你退回过以后，组长合主干等你批 ----------

test('K6：你退回过以后，组长的 merge-main 不自动做（退出码 2、写一条等你批的请求、置顶卡片）；之前排着的组长请求也转成等你批；不合 → 告诉组长；批准 → 按你的合主干去合；带回主干后组长又能自己合', async () => {
	const env = await setupEnv();
	fastTeam(env, { mainMinGapMinutes: 0 });
	await fixMain(env);
	const { runner } = leadRunner(env, {});
	const jobs = captureJobs(runner);
	const hub = runner.team;
	const fx = await makeTeam(env, ['dsh']);
	await mergedThenRolledBack(env, fx);
	// 组长收到的退回通知里写了规矩
	assert.ok(messagesOf(env.store, fx.teamId).some((m) => m.dst === 'leader' && /不要原样再合/.test(m.plain) && /notify/.test(m.plain)));
	// 组长提示词里也写了
	const { leaderCommands } = await import('../src/team/prompts.ts');
	assert.match(leaderCommands(), /用户退回过的内容不要原样再合，先用 notify 问用户/);
	env.store.db.prepare(`update teams set status = 'running' where id = ?`).run(fx.teamId);
	const main1 = await sha(env, 'main');
	// 合主干本身统一挡住
	assert.equal((await mergeMain(env.cfg, env.store, fx.teamId, { by: 'leader', note: null })).code, WAIT_USER);
	assert.equal((await mergeMain(env.cfg, env.store, fx.teamId, { by: 'handoff', note: null })).code, WAIT_USER);
	assert.equal(releasesOf(env.store, fx.teamId).length, 1, '没有新版本记录');
	// 组长发 merge-main：退出码 2，写一条给你的等批请求
	openWindow(env, fx.leader);
	beat(fx.leader);
	const r = await runHive(fx.leader.dir, ['merge-main', '改好了再合'], hub);
	assert.equal(r.code, 2, r.out);
	assert.match(r.out, /等用户在面板上批准/);
	const waits = waitingUserMerges(env.store, fx.teamId);
	assert.equal(waits.length, 1);
	assert.equal(getMessage(env.store, waits[0])!.dst, 'user');
	assert.equal(await sha(env, 'main'), main1, '主干没动');
	// 再发一次：已经在等你批，不重复写
	const r2 = await runHive(fx.leader.dir, ['merge-main', '再来'], hub);
	assert.notEqual(r2.code, 0);
	assert.equal(waitingUserMerges(env.store, fx.teamId).length, 1);
	// 置顶卡片
	const card = (teamView(env.store, fx.teamId, 0, env.cfg).alerts as { type: string; title: string; msgId: number }[]).find((a) => a.type === 'merge_wait');
	assert.ok(card);
	assert.equal(card!.title, '组长要把工作组分支合进主干（你退回过第 1 版）');
	// 不合：请求关掉、告诉组长（叫醒）
	assert.match(decideWaitingMerge(env.store, fx.teamId, card!.msgId, false).message, /没批准/);
	assert.equal(waitingUserMerges(env.store, fx.teamId).length, 0);
	assert.equal(getMessage(env.store, card!.msgId)!.data?.code, 'DENIED');
	const told = messagesOf(env.store, fx.teamId).filter((m) => m.dst === 'leader' && /用户没批准这次合主干/.test(m.plain));
	assert.equal(told.length, 1);
	assert.equal(told[0].state, 'new', '叫醒组长');
	assert.throws(() => decideWaitingMerge(env.store, fx.teamId, card!.msgId, true), /处理过了/);
	// 退回之前就排着的组长请求（直接写进去）：调度器轮到它时转成等你批，不合
	const old = insertMessage(env.store, fx.teamId, { src: 'leader', dst: 'dispatcher', kind: 'merge_main', state: 'pending', plain: '【合主干】组长要合', data: { by: 'leader', tries: 0 }, created_at: iso() });
	startReleaseJobs(hub, team(env, fx.teamId), Date.now());
	await runJobs(jobs);
	assert.equal(getMessage(env.store, old)!.state, 'done');
	assert.equal(getMessage(env.store, old)!.data?.code, WAIT_USER);
	const w2 = waitingUserMerges(env.store, fx.teamId);
	assert.equal(w2.length, 1, '转成了一条等你批的请求');
	assert.equal(await sha(env, 'main'), main1);
	// 你要退回 / 合主干时等批的请求不挡你（不回“还在处理”）。批准 → 发你的合主干请求 → 调度器去合
	const ok = decideWaitingMerge(env.store, fx.teamId, w2[0], true);
	assert.ok(ok.id);
	assert.equal(getMessage(env.store, w2[0])!.data?.decision, 'approve');
	const mine = getMessage(env.store, ok.id!)!;
	assert.equal(mine.src, 'user');
	assert.equal(mine.dst, 'dispatcher');
	startReleaseJobs(hub, team(env, fx.teamId), Date.now());
	await runJobs(jobs);
	assert.equal(getMessage(env.store, ok.id!)!.data?.code, 'OK', JSON.stringify(getMessage(env.store, ok.id!)!.data));
	assert.equal(await show(env, 'main', 'src/e.js'), 'export const e = 1;', '批准后合回主干');
	assert.equal(rolledBackLatest(env.store, fx.teamId), null, '退回的那一版已经带回主干');
	// 之后组长又能自己合（不再等你批）
	await teamCommit(env, fx, { 'src/f.js': 'export const f = 1;\n' }, '加 f');
	const r3 = await mergeMain(env.cfg, env.store, fx.teamId, { by: 'leader', note: '第三版' });
	assert.ok(r3.ok, r3.text);
	await runner.stop();
});

test('K6：等你批的组长请求不挡你自己的合主干 / 退回：你直接合 = 就当批准；你退回 = 那条作废、告诉组长', async () => {
	const env = await setupEnv();
	fastTeam(env, { mainMinGapMinutes: 0 });
	await fixMain(env);
	const fx = await makeTeam(env, ['dsh']);
	await mergedThenRolledBack(env, fx);
	const w = () => insertMessage(env.store, fx.teamId, { src: 'leader', dst: 'user', kind: 'merge_main', state: 'pending', plain: '【等你批】', data: { by: 'leader', wait_user: 1, rolled: 1 }, created_at: iso() });
	const a = w();
	const r = requestRollback(env.store, fx.teamId, true);
	assert.ok(r.id, '不回“上一次还在处理”');
	assert.equal(getMessage(env.store, a)!.data?.code, 'SUPERSEDED');
	assert.ok(messagesOf(env.store, fx.teamId).some((m) => m.dst === 'leader' && /等批的合主干请求作废了/.test(m.plain)));
	env.store.db.prepare(`update team_messages set state = 'done' where id = ?`).run(r.id);
	const b = w();
	const m = requestMergeMain(env.store, fx.teamId, null);
	assert.ok(m.id);
	assert.equal(getMessage(env.store, b)!.data?.decision, 'approve');
});

test('K6：收尾时你退回过：不自动合主干也不停下等批——交接照样提交进工作组分支，组完成，告诉你“交接在工作组分支里，要合就点合主干”；你之后还能合（组已经完成）', async () => {
	const env = await setupEnv();
	fastTeam(env, { mainMinGapMinutes: 0, handoffWaitMinutes: 30 });
	await fixMain(env);
	const { runner } = leadRunner(env, {});
	const jobs = captureJobs(runner);
	const hub = runner.team;
	const fx = await makeTeam(env, ['dsh']);
	await mergedThenRolledBack(env, fx);
	const lead = env.store.createTask({ project: 'p', title: '组长', spec: '带组', allow: ['**'], readonly: [], agent: 'dsh', maxAttempts: 1, teamId: fx.teamId, memberId: fx.leader.id, status: 'queued', escalate: [], noReview: true });
	env.store.db.prepare(`update tasks set kind = 'team-lead', status = 'split' where id = ?`).run(lead);
	env.store.db.prepare(`update teams set status = 'wrapping', leader_task_id = ? where id = ?`).run(lead, fx.teamId);
	const main1 = await sha(env, 'main');
	// 组长写交接那一轮没正常结束 → 调度器写机器版、提交进工作组分支、发收尾的合主干
	const req = insertMessage(env.store, fx.teamId, { src: 'dispatcher', dst: 'leader', kind: 'handoff_req', state: 'delivered', plain: '【收尾】请写收尾交接', created_at: iso() });
	handoffRoundFailed(env.store, req, iso());
	handoffTick(hub, team(env, fx.teamId), Date.now());
	await runJobs(jobs);
	const rel = handoffRel(fx.teamId);
	assert.ok((await show(env, fx.branch, rel)).length > 0, '交接提交进了工作组分支');
	// 收尾的合主干：轮到它时等你批 → 不合
	startReleaseJobs(hub, team(env, fx.teamId), Date.now());
	await runJobs(jobs);
	const hm = messagesOf(env.store, fx.teamId).find((m) => m.kind === 'merge_main' && m.data?.by === 'handoff')!;
	assert.equal(hm.data?.code, WAIT_USER);
	handoffTick(hub, team(env, fx.teamId), Date.now());
	assert.equal(team(env, fx.teamId).status, 'done', '组照样完成（收尾要能结束）');
	assert.equal(await sha(env, 'main'), main1, '主干没动');
	assert.equal(await show(env, 'main', rel), '', '交接没进主干');
	const notice = messagesOf(env.store, fx.teamId).filter((m) => m.dst === 'user' && /交接提交在工作组分支/.test(m.plain));
	assert.equal(notice.length, 1);
	assert.match(notice[0].plain, /要合就点工作组页上的“合主干”/);
	assert.match(notice[0].plain, /你退回过第 1 版/);
	const v = teamView(env.store, fx.teamId, 0, env.cfg);
	assert.ok((v.alerts as { type: string; msgId?: number }[]).some((a) => a.type === 'notice' && a.msgId === notice[0].id), '这条要你决定，做成置顶卡片');
	assert.equal(v.canMergeMain, true, '完成了、交接没合的组：你还能合');
	assert.equal(doneUnmerged(env.store, fx.teamId), true);
	// 你点合主干：完成了的组也由调度器去合
	const m = requestMergeMain(env.store, fx.teamId, null);
	startEndedTeamJobs(hub, Date.now());
	await runJobs(jobs);
	assert.equal(getMessage(env.store, m.id)!.data?.code, 'OK', JSON.stringify(getMessage(env.store, m.id)!.data));
	assert.ok((await show(env, 'main', rel)).length > 0, '交接合进了主干');
	assert.equal(await show(env, 'main', 'src/e.js'), 'export const e = 1;');
	assert.equal(doneUnmerged(env.store, fx.teamId), false);
	assert.equal(teamView(env.store, fx.teamId, 0, env.cfg).canMergeMain, false, '合进去以后不再显示合主干');
	assert.throws(() => requestMergeMain(env.store, fx.teamId, null), /已经结束/);
	await runner.stop();
});

test('K6：没退回过的组照旧——组长 merge-main 直接合；完成了的组（交接已经合了）你也不能再合', async () => {
	const env = await setupEnv();
	fastTeam(env, { mainMinGapMinutes: 0 });
	await fixMain(env);
	const fx = await makeTeam(env, ['dsh']);
	await teamCommit(env, fx, { 'src/e.js': 'export const e = 1;\n' }, '加 e');
	assert.equal(rolledBackLatest(env.store, fx.teamId), null);
	const r = await mergeMain(env.cfg, env.store, fx.teamId, { by: 'leader', note: null });
	assert.ok(r.ok, r.text);
	env.store.db.prepare(`update teams set status = 'done' where id = ?`).run(fx.teamId);
	assert.equal(doneUnmerged(env.store, fx.teamId), false);
	assert.throws(() => requestMergeMain(env.store, fx.teamId, null), /已经结束/);
	assert.equal((await mergeMain(env.cfg, env.store, fx.teamId, { by: 'leader', note: null })).code, 'BAD_ARGS', '结束的组组长不能合');
});

// ---------- K7：预算通知里的命令行和按钮一致 ----------

test('K7：预算用完的通知里，只按 token 记账的组给 --add-tokens（和按钮同一个数），有美元预算的给 --add-usd 2', async () => {
	const env = await setupEnv();
	const fx = await makeTeam(env, ['dsh']);
	const t = await teamTask(env, fx, fx.members[0], { status: 'pooled' });
	const att = env.store.addAttempt(t, 1, 'dsh', path.join(env.root, 'log.ndjson'), false);
	env.store.finishAttempt(att, { outcome: 'completed', errorCode: null, tokensIn: 900_000, tokensOut: 0, tokensCacheRead: 0, tokensCacheWrite: 0, costUsd: null, finalText: '完成' });
	env.store.db.prepare('update teams set budget_usd = null, budget_tokens = 800000 where id = ?').run(fx.teamId);
	assert.equal(applyBudget(env.store, fx.teamId, Date.now())?.hold, 1);
	const n = messagesOf(env.store, fx.teamId).filter((m) => m.dst === 'user' && /预算用完了/.test(m.plain)).at(-1)!;
	assert.match(n.plain, new RegExp(`--add-tokens ${2 * TOKENS_PER_USD}`));
	assert.doesNotMatch(n.plain, /--add-usd/);
	assert.match(n.plain, /加 160 万 token 继续/);
	// 有美元预算、美元那头满了
	const s = teamSpend(env.store, fx.teamId);
	assert.equal(addCmd(fx.teamId, { budget_usd: 1, budget_tokens: null }, { ...s, usd: 1.2, tokens: 0 }), `dispatch team budget ${fx.teamId} --add-usd 2`);
	// 命令行 team budget 的提示也一样：两边用同一个 addCmdText（第 5b 步挑错 测试质量 7：以前查 cli.ts 源码里的一段字，
	// 现在 cli.ts 改用 addCmdText；team-step5b-fix.test.ts 里真跑一次命令行 team budget 核对输出）
	assert.equal(addCmdText(fx.teamId, 'tokens'), `dispatch team budget ${fx.teamId} --add-tokens ${2 * TOKENS_PER_USD}（${2 * TOKENS_PER_USD} 就是 160 万）`);
});

// ---------- K8：座位卡片上的说明 ----------

test('K8：座位卡片——DeepSeek 写“DeepSeek 不回报美元，按 token 计”，Claude / Codex / Gemini 订阅写“订阅额度，按 token 计”', async () => {
	const env = await setupEnv();
	const fx = await makeTeam(env, ['dsh', 'claude', 'codex']);
	for (const m of fx.members) {
		const t = await teamTask(env, fx, m, { status: 'pooled', title: `活 ${m.idx}` });
		const att = env.store.addAttempt(t, 1, m.agent, path.join(env.root, `log-${m.idx}.ndjson`), false);
		env.store.finishAttempt(att, { outcome: 'completed', errorCode: null, tokensIn: 1000, tokensOut: 0, tokensCacheRead: 0, tokensCacheWrite: 0, costUsd: null, finalText: '完成' });
	}
	// 组长座位也是 claude（makeTeam 建的），只看组员
	const seats = (teamView(env.store, fx.teamId, 0, env.cfg).members as { role: string; agent: string; spendNote: string | null }[]).filter((s) => s.role === 'member');
	assert.equal(seats.find((s) => s.agent === 'dsh')!.spendNote, 'DeepSeek 不回报美元，按 token 计');
	assert.equal(seats.find((s) => s.agent === 'claude')!.spendNote, '订阅额度，按 token 计');
	assert.equal(seats.find((s) => s.agent === 'codex')!.spendNote, '订阅额度，按 token 计');
});

// ---------- 第 5 步遗留：只有你能用的清理命令进审计敏感词 ----------

test('第 5 步遗留：AI 跑 team cleanup、team drop-branches --delete 和 team rollback 一样被审计拦下；只列出（不带 --delete）、看组、搜这几个字不拦', () => {
	const ctx = { worktree: 'C:\\w', sensitive: [], allowedRead: [] };
	const block = (cmd: string) => auditShellCommand(cmd, ctx).level === 'block';
	assert.equal(block('dispatch team rollback 3 --confirm'), true);
	assert.equal(block('dispatch team cleanup 3 --yes'), true);
	assert.equal(block('node src/cli.ts team cleanup 3'), true);
	assert.equal(block('dispatch team drop-branches 3 --delete all --yes'), true);
	assert.equal(block('dispatch.cmd team drop-branches 3 --delete team/3/drop-1'), true);
	assert.equal(block('dispatch team drop-branches 3'), false, '只列出不拦');
	assert.equal(block('dispatch team show 3'), false);
	assert.equal(block('git log --oneline'), false);
});

// ---------- 第 5 步遗留：交接进仓库时换掉项目目录和用户目录 ----------

test('第 5 步遗留（forRepo）：提交进项目的交接里，项目仓库目录换成 <项目目录>、用户目录换成 <用户目录>（组目录等原来的照旧）', async () => {
	const env = await setupEnv();
	const fx = await makeTeam(env, ['dsh']);
	const t = team(env, fx.teamId);
	const home = os.homedir();
	const text = `仓库在 ${env.repo}\\src；配置在 ${path.join(home, '.claude', 'x.json')}；组目录 ${t.dir}\\共享区`;
	const out = forRepo(env.cfg, t, text);
	assert.match(out, /仓库在 <项目目录>\\src/);
	assert.match(out, /配置在 <用户目录>\\\.claude/);
	assert.match(out, /组目录 <组目录>\\共享区/);
	assert.ok(!out.toLowerCase().includes(home.toLowerCase()), out);
});

