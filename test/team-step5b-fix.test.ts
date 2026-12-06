// 第 5b 步挑错（正确性恢复 / 安全 Windows / 测试质量 / 面板体验）核实后修掉的问题：每条一项或几项测试，功能坏了测试会失败。
// 全部假代理、系统临时目录里新建的 git 仓库；不调用任何真实 AI、不碰真实仓库、不碰正式面板
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import type { AgentRunInput } from '../src/adapters/types.ts';
import { auditShellCommand } from '../src/audit.ts';
import { CODE_ROOT, workPaths } from '../src/config.ts';
import { Store } from '../src/db.ts';
import { git } from '../src/git.ts';
import type { Runner } from '../src/runner.ts';
import type { AppContext } from '../src/server.ts';
import { startServer } from '../src/server.ts';
import { cancelTeam, hideDups, listTeamsView, requestMergeMain, resumeTeam, teamView } from '../src/team/api.ts';
import { addCmdText } from '../src/team/budget.ts';
import { handoffRel, handoffRoundFailed, handoffTick } from '../src/team/handoff.ts';
import { startEndedTeamJobs, startReleaseJobs } from '../src/team/jobs.ts';
import { mergeMain, rollbackRelease, rolledBackLatest, WAIT_USER, waitingUserMerges, waitUserMergeRow } from '../src/team/main-merge.ts';
import { assignWork, SHUTDOWN_BY, shutdownStop } from '../src/team/pool.ts';
import { getMember, getMessage, getTeam, insertMessage, insertRelease, messagesOf, updateMember, updateRelease } from '../src/team/store.ts';
import { roleAdapter } from './team-3b-helpers.ts';
import type { Env, TeamFixture } from './team-helpers.ts';
import { beat, fakeAdapter, GIT, makeTeam, openWindow, runHive, setupEnv, teamTask, trackTemp } from './team-helpers.ts';
import { fastTeam, leadRunner, until } from './team-lead-helpers.ts';
import type { Fake } from './team-ui-helpers.ts';
import { loadUi } from './team-ui-helpers.ts';

const C = ['-c', 'user.name=t', '-c', 'user.email=t@t'];
const iso = (ms = Date.now()) => new Date(ms).toISOString();
const write = (dir: string, rel: string, text: string) => {
	fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
	fs.writeFileSync(path.join(dir, rel), text);
};
const show = (env: Env, ref: string, file: string) => git(GIT, env.repo, ['show', `${ref}:${file}`]).then((s) => s.replace(/\r\n/g, '\n').trim(), () => '');
const subjects = (env: Env, ref: string) => git(GIT, env.repo, ['log', '--format=%s', ref]).then((s) => s.split('\n').map((x) => x.trim()).filter(Boolean), () => [] as string[]);
const team = (env: Env, id: number) => getTeam(env.store, id)!;
const events = (env: Env, taskId: number) => env.store.recentEvents(100, taskId).map((e) => e.message);
const NESTED = '被打断的这一轮原本是按下面的意见修改';
const count = (s: string, x: string) => s.split(x).length - 1;

async function fixMain(env: Env): Promise<void> {
	write(env.repo, 'src/add.js', 'export const add = (a, b) => a + b;\n');
	await git(GIT, env.repo, [...C, 'commit', '-am', '修好 add']);
}

async function teamCommit(env: Env, fx: TeamFixture, files: Record<string, string>, msg: string): Promise<void> {
	const dir = fx.members[0].dir;
	await git(GIT, dir, ['checkout', '--detach', fx.branch]);
	for (const [f, c] of Object.entries(files)) write(dir, f, c);
	await git(GIT, dir, ['add', '-A', '--', ...Object.keys(files)]);
	await git(GIT, dir, [...C, 'commit', '-m', msg]);
	const s = (await git(GIT, dir, ['rev-parse', 'HEAD'])).trim();
	await git(GIT, env.repo, ['update-ref', `refs/heads/${fx.branch}`, s]);
}

async function mergedThenRolledBack(env: Env, fx: TeamFixture): Promise<void> {
	await teamCommit(env, fx, { 'src/e.js': 'export const e = 1;\n' }, '加 e');
	const r1 = await mergeMain(env.cfg, env.store, fx.teamId, { by: 'leader', note: '第一版' });
	assert.ok(r1.ok, r1.text);
	const back = await rollbackRelease(env.cfg, env.store, fx.teamId, { confirm: true });
	assert.ok(back.ok, back.text);
	assert.equal(rolledBackLatest(env.store, fx.teamId)?.n, 1);
}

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

// 这一轮一直等到被中止（调度器退出），最多 40 秒；after = 被中止以后再拖多久才返回（模拟 AI 进程退得慢）
const waitAbort = (i: AgentRunInput, after = 0) =>
	new Promise<void>((resolve) => {
		const done = () => setTimeout(resolve, after);
		if (i.signal.aborted) return done();
		const t = setTimeout(resolve, 40_000);
		i.signal.addEventListener(
			'abort',
			() => {
				clearTimeout(t);
				done();
			},
			{ once: true },
		);
	});

// 一件“正在跑”的任务池里的活：隔间检出这件活自己的分支（team/<组>/t<号>），座位记着它
async function runningItem(env: Env, fx: TeamFixture, seat: TeamFixture['members'][number], title: string, over: Record<string, unknown> = {}) {
	const id = await teamTask(env, fx, seat, { status: 'running', title });
	const branch = `team/${fx.teamId}/t${id}`;
	await git(GIT, seat.dir, ['checkout', '-B', branch]);
	env.store.updateTask(id, { team_item: 1, branch, ...over });
	updateMember(env.store, seat.id, { state: 'working', current_task_id: id });
	return { id, branch };
}

// 组长“写交接那一轮没正常结束”→ 调度器写机器版、提交进工作组分支、发收尾的合主干（照第 5b 步 K6 收尾那项测试）
async function wrapToDone(env: Env, fx: TeamFixture, runner: Runner, jobs: { key: number; job: () => Promise<void> }[]): Promise<void> {
	const hub = runner.team;
	const lead = env.store.createTask({ project: 'p', title: '组长', spec: '带组', allow: ['**'], readonly: [], agent: 'dsh', maxAttempts: 1, teamId: fx.teamId, memberId: fx.leader.id, status: 'queued', escalate: [], noReview: true });
	env.store.db.prepare(`update tasks set kind = 'team-lead', status = 'split' where id = ?`).run(lead);
	env.store.db.prepare(`update teams set status = 'wrapping', leader_task_id = ? where id = ?`).run(lead, fx.teamId);
	const req = insertMessage(env.store, fx.teamId, { src: 'dispatcher', dst: 'leader', kind: 'handoff_req', state: 'delivered', plain: '【收尾】请写收尾交接', created_at: iso() });
	handoffRoundFailed(env.store, req, iso());
	handoffTick(hub, team(env, fx.teamId), Date.now());
	await runJobs(jobs);
	startReleaseJobs(hub, team(env, fx.teamId), Date.now());
	await runJobs(jobs);
	handoffTick(hub, team(env, fx.teamId), Date.now());
	assert.equal(team(env, fx.teamId).status, 'done');
}

// 等你批的组长合主干（和组长发 merge-main 时写的一样）
const waitRow = (env: Env, teamId: number, note: string | null = null) => insertMessage(env.store, teamId, { src: 'leader', ...waitUserMergeRow({ kind: 'rolled', n: 1 }, note), created_at: iso() });

// ---------- 正确性 1：开工前的准备阶段被退出打断，不当成“打断了一轮” ----------

test('挑错 正确性 1：调度器退出时这件活还在开工前的准备（AI 没开工）：放回队列（不写“接着做”、不提交 [未完成]、不告诉组长“半成品在分支上”），重启后按原来的接活说明直接开工', async () => {
	const env = await setupEnv();
	fastTeam(env);
	await fixMain(env);
	const fx = await makeTeam(env, ['dsh']);
	const id = await teamTask(env, fx, fx.members[0], { status: 'pooled', title: 'P 活', allow: ['src/p.js'] });
	const prompts: string[] = [];
	const dsh = roleAdapter(env, 'dsh', null, {
		'P 活': [
			(i) => {
				prompts.push(i.prompt);
				write(i.worktree, 'src/p.js', 'export const p = 1;\n');
				return { finalText: '做完了', sessionId: 's-p' };
			},
		],
	});
	const { runner } = leadRunner(env, { dsh });
	// 准备命令（不看中止信号的那一步）跑到一半，你点了退出
	let stopping: Promise<void> | null = null;
	const orig = (runner as unknown as { prepare: (...a: unknown[]) => Promise<string | null> }).prepare.bind(runner);
	(runner as unknown as { prepare: (...a: unknown[]) => Promise<string | null> }).prepare = async (...a: unknown[]) => {
		stopping = runner.stop();
		return orig(...a);
	};
	runner.tick();
	await until(() => stopping != null, '开工前的准备开始了');
	await stopping;
	const t = env.store.getTask(id)!;
	assert.equal(t.status, 'queued', `放回队列：${t.status} ${t.reason}`);
	assert.ok(t.base_sha, '隔间已经准备好，基准提交留着');
	assert.equal(t.feedback, null, '不写“接着做”的说明');
	assert.notEqual(t.feedback_by, SHUTDOWN_BY);
	assert.equal(prompts.length, 0, 'AI 没开工');
	assert.equal(messagesOf(env.store, fx.teamId).some((m) => m.data?.shutdown === 1), false, '不告诉组长“半成品在分支上”');
	assert.equal((await subjects(env, `team/${fx.teamId}/t${id}`)).some((s) => s.startsWith('[未完成]')), false, '没有 [未完成] 提交');
	// 重启：按原来的接活说明开工（不是“调度器退出时打断了你上一轮”），做完合进工作组分支
	const second = leadRunner(env, { dsh });
	second.runner.start(30);
	try {
		await until(() => env.store.getTask(id)!.status === 'merged', `重启后开工做完：${JSON.stringify(env.store.getTask(id))}\n${second.logs.slice(-20).join('\n')}`, 90_000);
	} finally {
		await second.runner.stop();
	}
	assert.equal(prompts.length, 1);
	assert.doesNotMatch(prompts[0], /调度器退出时打断/);
	assert.match(prompts[0], /P 活/, '提示词里有这件活的说明');
});

// ---------- 正确性 2 / 安全 1：退出过程中不再派活 ----------

test('挑错 正确性 2 / 安全 1：退出过程中（还在等别的活收尾）有人触发 tick：刚放回任务池的活不会被再派出去、不新开一轮', async () => {
	const env = await setupEnv();
	env.cfg.agents.claude = { enabled: true, concurrency: 1, maxAttempts: 2, timeoutMinutes: 1 };
	fastTeam(env);
	await fixMain(env);
	const fx = await makeTeam(env, ['dsh']);
	const id = await teamTask(env, fx, fx.members[0], { status: 'pooled', title: 'S 活' });
	let rounds = 0;
	const dsh = roleAdapter(env, 'dsh', null, {
		'S 活': [
			async (i) => {
				rounds++;
				write(i.worktree, 'src/s.js', 'export const s = 1; // 做到一半\n');
				await waitAbort(i);
				return { outcome: 'cancelled', finalText: '被中止了', sessionId: 's-1' };
			},
			() => {
				rounds++;
				return { finalText: '不该有第二轮' };
			},
		],
	});
	// 普通任务：被中止后要等测试点完 tick 才退出（stop() 要等它）。
	// 第 5d 步第三段改：以前是固定拖 3 秒，机器忙时“放回任务池”那一步要 5 秒多，stop() 已经结束，测试就失败了（期望没改）
	let normalStarted = false;
	let release!: () => void;
	const released = new Promise<void>((r) => (release = r));
	const claude = roleAdapter(env, 'claude', null, {
		慢活: [
			async (i) => {
				normalStarted = true;
				await waitAbort(i);
				// 第 5d 步挑错（测试质量 13）：兜底计时器用完就清掉，免得测试文件多拖 40 秒才退出
				let timer: NodeJS.Timeout | undefined;
				await Promise.race([released, new Promise((r) => (timer = setTimeout(r, 40_000)))]);
				clearTimeout(timer);
				return { outcome: 'cancelled', finalText: '被中止了' };
			},
		],
	});
	const { runner } = leadRunner(env, { dsh, claude });
	env.store.createTask({ project: 'p', title: '慢活', spec: 's', allow: ['src/**'], readonly: [], agent: 'claude', maxAttempts: 1 });
	runner.tick();
	await until(() => rounds === 1 && normalStarted, 'S 活和普通活都开工了');
	const stopping = runner.stop();
	await until(() => env.store.getTask(id)!.status === 'pooled' && !runner.active.has(id), 'S 活放回了任务池');
	// 这时面板上点了个按钮
	runner.tick();
	release();
	await stopping;
	assert.equal(env.store.getTask(id)!.status, 'pooled', '还在任务池里，没被再派出去');
	assert.equal(runner.active.has(id), false);
	assert.equal(rounds, 1, '没有新开一轮');
});

// ---------- 测试质量 8：不是退出时被中止的，照旧算取消 ----------

test('挑错 测试质量 8：任务池里的活这一轮返回“已取消”、但调度器不是在退出（没调 stop）：照旧标成已取消，不会被当成退出打断放回任务池', async () => {
	const env = await setupEnv();
	fastTeam(env);
	const fx = await makeTeam(env, ['dsh']);
	const id = await teamTask(env, fx, fx.members[0], { status: 'pooled', title: 'C 活' });
	const dsh = roleAdapter(env, 'dsh', null, { 'C 活': [() => ({ outcome: 'cancelled', finalText: '被中止了' })] });
	const { runner } = leadRunner(env, { dsh });
	runner.tick();
	await until(() => !['queued', 'running'].includes(env.store.getTask(id)!.status), '这一轮结束');
	assert.equal(env.store.getTask(id)!.status, 'cancelled');
	assert.notEqual(env.store.getTask(id)!.feedback_by, SHUTDOWN_BY);
	await runner.stop();
});

// ---------- 安全 2 / 正确性 3 / 测试质量 1 / 安全 7 / 安全 8 ----------

test('挑错 安全 2 / 正确性 3 / 测试质量 1 / 安全 7：停用的座位被退出打断，状态保留“停用”；返工意见原样带上、再打断一次不叠两层；代存不跑项目的提交钩子；重启后只把手上这件还给它（不算新的一件、不清验收轮数、不换会话），别的活不派', async () => {
	const env = await setupEnv();
	const fx = await makeTeam(env, ['dsh']);
	const seat = fx.members[0];
	const { runner } = leadRunner(env, { dsh: fakeAdapter([]) });
	const { id, branch } = await runningItem(env, fx, seat, 'A 活', { feedback: '复核意见：把 x 改成 y', feedback_by: 'review', stage_attempts: 1, max_attempts: 3 });
	write(seat.dir, 'src/a.js', 'export const a = 1; // 做到一半\n');
	// 组长在这一轮里停用了这个座位（手上这件允许做完）
	updateMember(env.store, seat.id, { state: 'stopped', streak: 3, session_id: 's-1' });
	// 项目装了一定失败的提交钩子：调度器退出时代存不跑钩子
	const hook = path.join(env.repo, '.git', 'hooks', 'pre-commit');
	fs.mkdirSync(path.dirname(hook), { recursive: true });
	fs.writeFileSync(hook, '#!/bin/sh\necho 钩子拦下了\nexit 1\n');
	try {
		await shutdownStop(runner, env.store.getTask(id)!);
	} finally {
		fs.rmSync(hook, { force: true });
	}
	assert.match((await subjects(env, branch))[0] ?? '', /^\[未完成\] #\d+ A 活/, `代存提交没被钩子挡住：${events(env, id).join('\n')}`);
	assert.equal(await show(env, branch, 'src/a.js'), 'export const a = 1; // 做到一半');
	const m1 = getMember(env.store, seat.id)!;
	assert.equal(m1.state, 'stopped', '停用状态保留，不被改回空闲');
	assert.equal(m1.current_task_id, null);
	const t1 = env.store.getTask(id)!;
	assert.equal(t1.status, 'pooled');
	assert.equal(t1.needs_reassign, 0);
	assert.match(String(t1.feedback), /已经由调度器提交在这件活的分支/);
	assert.match(String(t1.feedback), /复核意见：把 x 改成 y/, '原来的返工意见原样带上');
	assert.equal(count(String(t1.feedback), NESTED), 1);
	// 再被退出打断一次（这次隔间里没有新改动）：意见还在、不叠两层；说明按实际写“没有没提交的改动”
	env.store.updateTask(id, { status: 'running' });
	updateMember(env.store, seat.id, { current_task_id: id });
	await shutdownStop(runner, env.store.getTask(id)!);
	const t2 = env.store.getTask(id)!;
	assert.match(String(t2.feedback), /复核意见：把 x 改成 y/);
	assert.equal(count(String(t2.feedback), NESTED), 1, '不叠两层');
	assert.match(String(t2.feedback), /没有没提交的改动/);
	assert.doesNotMatch(String(t2.feedback), /已经由调度器提交/);
	const told = messagesOf(env.store, fx.teamId).filter((m) => m.dst === 'leader' && m.data?.shutdown === 1);
	assert.equal(told.length, 2);
	assert.match(told[0].plain, /半成品提交在分支/);
	assert.match(told[1].plain, /没有没提交的改动/);
	// 重启后派活：停用的座位只接回手上这件，不派别的；不算新的一件
	const other = await teamTask(env, fx, seat, { status: 'pooled', title: 'B 活' });
	// B 排在 A 前面：要是停用的座位不只接手上那件，会先领走 B
	env.store.db.prepare('update tasks set pool_order = -1 where id = ?').run(other);
	env.store.db.prepare('update teams set max_streak = 3 where id = ?').run(fx.teamId);
	assignWork(runner);
	const t3 = env.store.getTask(id)!;
	assert.equal(t3.status, 'queued', '还给原座位接着做');
	assert.equal(t3.stage_attempts, 1, '已经用掉的验收轮数不清零');
	assert.equal(t3.max_attempts, 3);
	assert.equal(t3.session_id, 's-1', '接着用原来的会话（没因为“连续做了 3 件”换新会话）');
	assert.equal(env.store.getTask(other)!.status, 'pooled', '停用的座位不接新活');
	const m3 = getMember(env.store, seat.id)!;
	assert.equal(m3.state, 'stopped');
	assert.equal(m3.streak, 3, '连续件数不加');
	assert.equal(m3.session_id, 's-1');
	assert.equal(m3.current_task_id, id);
	assert.ok(messagesOf(env.store, fx.teamId).some((m) => m.kind === 'assign' && /接着做/.test(m.plain) && m.task_id === id));
	await runner.stop();
});

// ---------- 测试质量 2 / 安全 8：K1 的出错分支，说明按实际情况写 ----------

test('挑错 测试质量 2 / 安全 8：退出打断时隔间正在合并（不提交，原样留着）、隔间不在这件活的分支上（不提交）、提交失败（index.lock）：活照样放回任务池，说明和给组长的话按实际情况写', async () => {
	const env = await setupEnv();
	const fx = await makeTeam(env, ['dsh', 'dsh', 'dsh']);
	const { runner } = leadRunner(env, { dsh: fakeAdapter([]) });
	const [s1, s2, s3] = fx.members;
	// 1. 没解决完的合并
	const a = await runningItem(env, fx, s1, '合并中');
	write(s1.dir, 'src/m.js', 'mine\n');
	await git(GIT, s1.dir, ['add', 'src/m.js']);
	await git(GIT, s1.dir, [...C, 'commit', '-m', '我这边']);
	await git(GIT, s1.dir, ['checkout', '-b', `other-${a.id}`, 'HEAD~1']);
	write(s1.dir, 'src/m.js', 'theirs\n');
	await git(GIT, s1.dir, ['add', 'src/m.js']);
	await git(GIT, s1.dir, [...C, 'commit', '-m', '那边']);
	await git(GIT, s1.dir, ['checkout', a.branch]);
	await git(GIT, s1.dir, [...C, 'merge', `other-${a.id}`]).catch(() => '');
	await shutdownStop(runner, env.store.getTask(a.id)!);
	assert.equal(env.store.getTask(a.id)!.status, 'pooled');
	assert.equal((await subjects(env, a.branch))[0], '我这边', '冲突标记没被提交成 [未完成]');
	assert.ok((await git(GIT, s1.dir, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).trim(), '合并原样留在隔间里');
	assert.ok(events(env, a.id).some((x) => /没有提交成 \[未完成\]/.test(x)));
	assert.match(String(env.store.getTask(a.id)!.feedback), /没解决完的合并/);
	assert.doesNotMatch(String(env.store.getTask(a.id)!.feedback), /已经由调度器提交/);
	// 2. 隔间不在这件活的分支上（组员自己切走了）
	const b = await runningItem(env, fx, s2, '切走了');
	await git(GIT, s2.dir, ['checkout', '--detach']);
	write(s2.dir, 'src/b.js', 'x\n');
	await shutdownStop(runner, env.store.getTask(b.id)!);
	assert.equal(env.store.getTask(b.id)!.status, 'pooled');
	assert.match(String(env.store.getTask(b.id)!.feedback), /不在这件活的分支/);
	assert.equal((await subjects(env, b.branch)).some((x) => x.startsWith('[未完成]')), false);
	// 3. 提交失败：隔间的 git 被锁住（例如 AI 被强杀时留下的 index.lock）
	const c = await runningItem(env, fx, s3, '提交失败');
	write(s3.dir, 'src/c.js', 'x\n');
	const gitDir = path.resolve(s3.dir, (await git(GIT, s3.dir, ['rev-parse', '--git-dir'])).trim());
	const lock = path.join(gitDir, 'index.lock');
	fs.writeFileSync(lock, '');
	try {
		await shutdownStop(runner, env.store.getTask(c.id)!);
	} finally {
		fs.rmSync(lock, { force: true });
	}
	const tc = env.store.getTask(c.id)!;
	assert.equal(tc.status, 'pooled', '提交失败也照样放回任务池');
	assert.ok(events(env, c.id).some((x) => /提交半成品失败/.test(x)));
	assert.match(String(tc.feedback), /没提交成功，改动还留在隔间里/);
	assert.ok(fs.existsSync(path.join(s3.dir, 'src', 'c.js')), '改动还在隔间里');
	const told = messagesOf(env.store, fx.teamId).filter((m) => m.dst === 'leader' && m.data?.shutdown === 1);
	assert.match(told.find((m) => m.task_id === a.id)!.plain, /没解决完的合并/);
	assert.match(told.find((m) => m.task_id === b.id)!.plain, /不在这件活的分支/);
	assert.match(told.find((m) => m.task_id === c.id)!.plain, /没提交成功/);
	await runner.stop();
});

// ---------- 正确性 5：空退回不触发等你批 ----------

test('挑错 正确性 5：“空退回”（那一版合进主干时本来就没改文件）不算“退回过”：组长照常自己合主干，不用等你批', async () => {
	const env = await setupEnv();
	fastTeam(env, { mainMinGapMinutes: 0 });
	await fixMain(env);
	const fx = await makeTeam(env, ['dsh']);
	const rel = insertRelease(env.store, { teamId: fx.teamId, teamSha: 'a', beforeSha: 'b', by: 'leader', note: null, tasks: [], at: iso() });
	updateRelease(env.store, rel.id, { state: 'rolled_back', revert_sha: null }, iso());
	assert.equal(rolledBackLatest(env.store, fx.teamId), null);
	await teamCommit(env, fx, { 'src/e.js': 'export const e = 1;\n' }, '加 e');
	const r = await mergeMain(env.cfg, env.store, fx.teamId, { by: 'leader', note: null });
	assert.notEqual(r.code, WAIT_USER);
	assert.ok(r.ok, r.text);
});

// ---------- 测试质量 9：取消了的组一律不合 ----------

test('挑错 测试质量 9：取消了的组，你、组长、收尾都不能合主干', async () => {
	const env = await setupEnv();
	fastTeam(env, { mainMinGapMinutes: 0 });
	const fx = await makeTeam(env, ['dsh']);
	env.store.db.prepare(`update teams set status = 'cancelled' where id = ?`).run(fx.teamId);
	for (const by of ['user', 'leader', 'handoff'] as const) assert.equal((await mergeMain(env.cfg, env.store, fx.teamId, { by, note: null })).code, 'BAD_ARGS', by);
});

// ---------- 测试质量 5 / 面板 6：转成等批时不重复写，告诉组长的那条在“全部”里合成一条 ----------

test('挑错 测试质量 5 / 面板 6：已经有一条等你批时，排着的组长请求轮到了不再写第二条；告诉组长的话在时间线“全部”里只显示一条；你批准 / 不合时告诉组长的话也一样', async () => {
	const env = await setupEnv();
	fastTeam(env, { mainMinGapMinutes: 0 });
	await fixMain(env);
	const { runner } = leadRunner(env, {});
	const jobs = captureJobs(runner);
	const fx = await makeTeam(env, ['dsh']);
	await mergedThenRolledBack(env, fx);
	env.store.db.prepare(`update teams set status = 'running' where id = ?`).run(fx.teamId);
	const w = waitRow(env, fx.teamId);
	insertMessage(env.store, fx.teamId, { src: 'leader', dst: 'dispatcher', kind: 'merge_main', state: 'pending', plain: '【合主干】组长要合', data: { by: 'leader', tries: 0 }, created_at: iso() });
	startReleaseJobs(runner.team, team(env, fx.teamId), Date.now());
	await runJobs(jobs);
	assert.deepEqual(waitingUserMerges(env.store, fx.teamId), [w], '还是那一条，没写第二条');
	const toLeader = messagesOf(env.store, fx.teamId).filter((m) => m.dst === 'leader' && /已经转给用户在面板上批/.test(m.plain));
	assert.equal(toLeader.length, 1);
	assert.equal(toLeader[0].data?.dup_of, w, '和等批那条是同一件事');
	const all = () => hideDups(teamView(env.store, fx.teamId, 0, env.cfg).messages as { id: number; plain: string; dupOf: number | null }[]);
	assert.equal(all().some((m) => m.id === toLeader[0].id), false, '“全部”里只显示等批那条');
	// 不合：告诉组长的话由调度器转告（不署成你说的）、带上你写的原因，在“全部”里和等批那条合成一条
	const api = await import('../src/team/api.ts');
	api.decideWaitingMerge(env.store, fx.teamId, w, false, '先把 e 改成 2 再来');
	const deny = messagesOf(env.store, fx.teamId).filter((m) => m.dst === 'leader' && /用户没批准这次合主干/.test(m.plain));
	assert.equal(deny.length, 1);
	assert.equal(deny[0].src, 'dispatcher');
	assert.match(deny[0].plain, /用户说：先把 e 改成 2 再来/);
	assert.equal(deny[0].state, 'new', '叫醒组长');
	assert.equal(all().some((m) => m.id === deny[0].id), false);
	// 你自己合：告诉组长“算批准了”的那条在“全部”里和你的合主干请求合成一条
	const w2 = waitRow(env, fx.teamId);
	const mine = requestMergeMain(env.store, fx.teamId, null);
	const ok = messagesOf(env.store, fx.teamId).filter((m) => m.dst === 'leader' && /等批的请求就算批准了/.test(m.plain));
	assert.equal(ok.length, 1);
	assert.equal(ok[0].data?.dup_of, mine.id);
	assert.equal(getMessage(env.store, w2)!.data?.decision, 'approve');
	await runner.stop();
});

// ---------- 正确性 4 / 安全 9 / 面板 1 / 面板 3 / 面板 4 / 面板 5 / 面板 8 / 安全 3（全组消息不带命令） ----------

test('挑错 正确性 4 / 安全 9 / 面板 1·3·4·5·8：退回过的组挂着等批请求时收尾完成——等批请求作废、清理文件夹不被挡、计数不多算；通知写明合主干会带回退回的那一版、给全组的不带命令行；请求列表写“收尾时调度器”；旧的退回卡片收起；你合进去以后“没合主干”的卡片也收起', async () => {
	const env = await setupEnv();
	fastTeam(env, { mainMinGapMinutes: 0, handoffWaitMinutes: 30 });
	await fixMain(env);
	const { runner } = leadRunner(env, {});
	const jobs = captureJobs(runner);
	const fx = await makeTeam(env, ['dsh']);
	await mergedThenRolledBack(env, fx);
	const rollbackCard = () => (teamView(env.store, fx.teamId, 0, env.cfg).alerts as { type: string; title?: string }[]).some((a) => a.type === 'notice' && /工作组先暂停了/.test(String(a.title)));
	assert.equal(rollbackCard(), true, '退回后有“工作组先暂停了”的卡片');
	const w = waitRow(env, fx.teamId, '改好了');
	await wrapToDone(env, fx, runner, jobs);
	// 等批请求作废
	assert.equal(waitingUserMerges(env.store, fx.teamId).length, 0);
	assert.equal(getMessage(env.store, w)!.data?.code, 'SUPERSEDED');
	const v = teamView(env.store, fx.teamId, 0, env.cfg);
	assert.equal((v.alerts as { type: string }[]).some((a) => a.type === 'merge_wait'), false, '完成后不挂等批卡片');
	assert.equal(rollbackCard(), false, '旧的退回卡片收起了');
	// 顶栏计数：只算“没合主干”那张要你决定的卡片之外的事（等批的不再算）
	assert.equal(listTeamsView(env.store).find((t) => t.id === fx.teamId)!.needsYou, 0);
	// 通知：给你的写明合主干会把退回的那一版一起带回；给全组的不带命令行
	const mine = messagesOf(env.store, fx.teamId).find((m) => m.dst === 'user' && m.data?.unmerged === 1)!;
	assert.match(mine.plain, /点“合主干”会连它一起合回主干/);
	const toAll = messagesOf(env.store, fx.teamId).find((m) => m.dst === 'all' && m.kind === 'wrap' && m.data?.unmerged === 1)!;
	assert.doesNotMatch(toAll.plain, /dispatch team/, '给全组的不写只有用户能用的命令');
	assert.equal(v.rolledBack, 1, '面板知道退回过第 1 版（合主干按钮会再确认）');
	// 交接写好的那句不说“接着合进主干”
	assert.ok(messagesOf(env.store, fx.teamId).some((m) => /收尾交接写好了/.test(m.plain) && /这次不自动合进主干/.test(m.plain)));
	// 请求列表：收尾那条写“收尾时调度器”、说明不说“转成了等你批”
	const hreq = (v.requests as { by: string; code: string | null; codeText: string | null }[]).find((r) => r.code === WAIT_USER)!;
	assert.equal(hreq.by, '收尾时调度器');
	assert.match(String(hreq.codeText), /交接留在工作组分支里/);
	// 清理文件夹：还挂着一条“等你批”的（dst = user）也不算“合主干 / 退回还在处理”（临时目录里的组，真的清理）
	waitRow(env, fx.teamId);
	const { cleanupTeam } = await import('../src/team/team-cleanup.ts');
	const err = await cleanupTeam(env.cfg, env.store, fx.teamId, { recycle: () => {} }).then(() => null, (e: Error) => e.message);
	assert.doesNotMatch(String(err), /合主干 \/ 退回还在处理/, '等你批的那种不挡清理');
	await runner.stop();
});

test('挑错 面板 1：完成了、交接没合的组，你点合主干合进去以后，“完成了，但没有合进主干”的置顶卡片自动收起', async () => {
	const env = await setupEnv();
	fastTeam(env, { mainMinGapMinutes: 0, handoffWaitMinutes: 30 });
	await fixMain(env);
	const { runner } = leadRunner(env, {});
	const jobs = captureJobs(runner);
	const fx = await makeTeam(env, ['dsh']);
	await mergedThenRolledBack(env, fx);
	await wrapToDone(env, fx, runner, jobs);
	const card = () => (teamView(env.store, fx.teamId, 0, env.cfg).alerts as { type: string; title?: string }[]).some((a) => a.type === 'notice' && /没有合进主干/.test(String(a.title)));
	assert.equal(card(), true);
	const m = requestMergeMain(env.store, fx.teamId, null);
	startEndedTeamJobs(runner.team, Date.now());
	await runJobs(jobs);
	assert.equal(getMessage(env.store, m.id)!.data?.code, 'OK', JSON.stringify(getMessage(env.store, m.id)!.data));
	assert.equal(card(), false, '合进去以后卡片收起');
	assert.ok((await show(env, 'main', handoffRel(fx.teamId))).length > 0);
	assert.equal(teamView(env.store, fx.teamId, 0, env.cfg).rolledBack, null);
	await runner.stop();
});

// ---------- 面板 8：退回卡片在“继续”以后收起 ----------

test('挑错 面板 8：退回后“工作组先暂停了，要继续就点继续”的卡片，点了继续以后收起', async () => {
	const env = await setupEnv();
	fastTeam(env, { mainMinGapMinutes: 0 });
	await fixMain(env);
	const fx = await makeTeam(env, ['dsh']);
	await mergedThenRolledBack(env, fx);
	const card = () => (teamView(env.store, fx.teamId, 0, env.cfg).alerts as { type: string; title?: string }[]).some((a) => a.type === 'notice' && /工作组先暂停了/.test(String(a.title)));
	assert.equal(team(env, fx.teamId).status, 'paused');
	assert.equal(card(), true);
	resumeTeam(env.store, fx.teamId);
	assert.equal(card(), false);
});

// ---------- 测试质量 6 / 面板 2：等批卡片的内容、计数、取消了的组、HTTP 接口 ----------

test('挑错 测试质量 6 / 面板 2：等批卡片写清这次要合什么（组长没写说明就明说、退回以后做完的活）和批 / 不批的后果；顶栏计数多一件；取消了的组不挂、不算；接口 approve 必须是真假值，不合可以带原因', async () => {
	const env0 = await setupEnv();
	const env: Env = { ...env0 };
	fastTeam(env, { mainMinGapMinutes: 0 });
	await fixMain(env);
	const fx = await makeTeam(env, ['dsh']);
	await mergedThenRolledBack(env, fx);
	env.store.db.prepare(`update teams set status = 'running' where id = ?`).run(fx.teamId);
	// 退回以后做完一件
	const done = await teamTask(env, fx, fx.members[0], { status: 'pooled', title: '把 e 改成 2' });
	await new Promise((r) => setTimeout(r, 5));
	env.store.updateTask(done, { status: 'merged' });
	const needs = () => listTeamsView(env.store).find((t) => t.id === fx.teamId)!.needsYou;
	const before = needs();
	const w = waitRow(env, fx.teamId);
	assert.equal(needs(), before + 1, '顶栏“要你处理”多一件');
	const card = (teamView(env.store, fx.teamId, 0, env.cfg).alerts as { type: string; msgId: number; note: string | null; since: string[]; hint: string }[]).find((a) => a.type === 'merge_wait')!;
	assert.equal(card.msgId, w);
	assert.equal(card.note, null);
	assert.deepEqual(card.since, [`#${done} 把 e 改成 2`]);
	assert.match(card.hint, /你退回的第 1 版内容会一起回到主干/);
	assert.match(card.hint, /组长会收到通知，按你的意思改好后再来问你/);
	assert.doesNotMatch(card.hint, /复检/);
	// HTTP 接口
	const TOKEN = 'tok-step5b-fix';
	const ctx: AppContext = { cfg: env.cfg, store: env.store, token: TOKEN, startedAt: iso() };
	const server = await startServer(ctx, 0);
	const port = (server.address() as { port: number }).port;
	const post = (p: string, body: unknown) =>
		new Promise<{ status: number; body: any }>((resolve, reject) => {
			const data = JSON.stringify(body);
			const req = http.request({ host: '127.0.0.1', port, path: p, method: 'POST', headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json', 'x-dispatcher-token': TOKEN } }, (res) => {
				let s = '';
				res.setEncoding('utf8');
				res.on('data', (c) => (s += c));
				res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(s || '{}') }));
			});
			req.on('error', reject);
			req.end(data);
		});
	try {
		const bad = await post(`/api/team/${fx.teamId}/merge-wait/${w}`, { approve: 'true' });
		assert.equal(bad.status, 400, '写成字符串不算');
		assert.equal(getMessage(env.store, w)!.state, 'pending', '没被当成“不合”');
		const no = await post(`/api/team/${fx.teamId}/merge-wait/${w}`, {});
		assert.equal(no.status, 400, '漏传也不算');
		const deny = await post(`/api/team/${fx.teamId}/merge-wait/${w}`, { approve: false, reason: '先把 e 改成 3' });
		assert.equal(deny.status, 200, JSON.stringify(deny.body));
		assert.equal(getMessage(env.store, w)!.data?.code, 'DENIED');
		assert.ok(messagesOf(env.store, fx.teamId).some((m) => m.dst === 'leader' && /用户说：先把 e 改成 3/.test(m.plain)));
		assert.equal(needs(), before);
	} finally {
		server.close();
	}
	// 取消了的组：等批的不挂、不算
	waitRow(env, fx.teamId);
	cancelTeam(env.cfg, env.store, fx.teamId);
	assert.equal(waitingUserMerges(env.store, fx.teamId).length, 0, '取消时作废');
	waitRow(env, fx.teamId);
	assert.equal((teamView(env.store, fx.teamId, 0, env.cfg).alerts as { type: string }[]).some((a) => a.type === 'merge_wait'), false, '取消了的组不挂');
	assert.equal(listTeamsView(env.store).find((t) => t.id === fx.teamId)!.needsYou, 0, '取消了的组不算');
});

// ---------- 测试质量 3 / 面板 2·3：面板代码本身（假 DOM） ----------

test('挑错 测试质量 3：面板时间线“全部”里，标了 dupOf 的那条和给你的那条只显示一条；只看组长那一类时照样显示给组长的那条', () => {
	const { ui, reg } = loadUi();
	const m = (id: number, plain: string, cats: string[], dupOf: number | null = null) => ({ id, plain, cats, dupOf, created_at: iso(), hasRaw: false });
	ui.teamUi.msgs = [m(1, '【预算】给你的那条', ['user']), m(2, '【预算】给全组的那条', ['leader'], 1), m(3, '【进展】别的', ['leader'])];
	ui.teamUi.filter = 'all';
	ui.drawTimeline({});
	const text = () => (reg.get('tmTl') as Fake).textContent;
	assert.match(text(), /给你的那条/);
	assert.doesNotMatch(text(), /给全组的那条/, '“全部”里不重复');
	assert.match(text(), /别的/);
	ui.teamUi.filter = 'leader';
	ui.drawTimeline({});
	assert.match(text(), /给全组的那条/, '只看组长那一类时给你的那条不在，照样显示');
});

test('挑错 面板 2·3：等批卡片——组长没写说明就明说，列出退回以后做完的活；“不合”可以写原因发给接口；退回过时点“合主干”先确认会带回退回的那一版，点取消就不发', async () => {
	const calls: { url: string; body: any }[] = [];
	let promptAnswer: string | null = '先别合';
	const confirms: string[] = [];
	let confirmAnswer = true;
	const { ui } = loadUi({
		// 只记按钮发的请求（带请求体的）；点完按钮刷新页面时拉组列表，给一个空列表
		api: async (url: string, body?: unknown) => {
			if (body === undefined) return [];
			calls.push({ url, body });
			return {};
		},
		prompt: () => promptAnswer,
		confirm: (s: string) => {
			confirms.push(s);
			return confirmAnswer;
		},
	});
	ui.teamUi.drawnId = 7;
	const el = ui.alertCard({ type: 'merge_wait', key: 'k', msgId: 42, title: '组长要把工作组分支合进主干（你退回过第 1 版）', note: null, since: [], hint: '批准：……不合：……' }, {}) as Fake;
	assert.match(el.textContent, /组长没写说明/);
	assert.match(el.textContent, /你退回以后组员没有新做完的活/);
	const btns: Fake[] = [];
	const find = (x: unknown) => {
		if (!x || typeof x !== 'object') return;
		const f = x as Fake;
		if (f.tag === 'button') btns.push(f);
		for (const k of f.kids) find(k);
	};
	find(el);
	const no = btns.find((b) => b.textContent === '不合')!;
	for (const f of no.listeners.click ?? []) f({});
	await new Promise((r) => setTimeout(r, 0));
	assert.deepEqual(JSON.parse(JSON.stringify(calls[0])), { url: '/api/team/7/merge-wait/42', body: { approve: false, reason: '先别合' } }, '假 DOM 里建的对象原型不同，转一次 JSON 再比');
	// 点“不合”后在原因框点取消：什么都不发
	promptAnswer = null;
	for (const f of no.listeners.click ?? []) f({});
	await new Promise((r) => setTimeout(r, 0));
	assert.equal(calls.length, 1);
	const el2 = ui.alertCard({ type: 'merge_wait', key: 'k2', msgId: 43, title: 't', note: '改好了', since: ['#5 把 e 改成 2'], hint: '' }, {}) as Fake;
	assert.match(el2.textContent, /组长写的说明：改好了/);
	assert.match(el2.textContent, /#5 把 e 改成 2/);
	// 合主干按钮：退回过时先确认
	confirmAnswer = false;
	promptAnswer = '';
	await ui.mergeMainFlow({ rolledBack: 2 });
	assert.match(confirms.at(-1) ?? '', /第 2 版的内容一起合回主干/);
	assert.equal(calls.length, 1, '点了取消就不发');
	confirmAnswer = true;
	ui.teamUi.drawnId = 7; // 上面点完“不合”刷新了页面（假接口给的是空列表），组号要重新设
	await ui.mergeMainFlow({ rolledBack: 2 });
	await new Promise((r) => setTimeout(r, 0));
	assert.equal(calls.at(-1)!.url, '/api/team/7/merge-main');
	// 没退回过：不多问
	const n = confirms.length;
	await ui.mergeMainFlow({ rolledBack: null });
	assert.equal(confirms.length, n);
});

// ---------- 测试质量 4：收尾、组完成这两种纯通知 ----------

test('挑错 测试质量 4：组长 wrap 的收尾通知、正常完成（合了主干）的完成通知都不是置顶卡片，时间线“全部”里各只显示一条', async () => {
	const env = await setupEnv();
	fastTeam(env, { mainMinGapMinutes: 0, handoffWaitMinutes: 30 });
	await fixMain(env);
	const { runner } = leadRunner(env, {});
	const jobs = captureJobs(runner);
	const fx = await makeTeam(env, ['dsh']);
	await teamCommit(env, fx, { 'src/e.js': 'export const e = 1;\n' }, '加 e');
	// 组长 wrap
	openWindow(env, fx.leader);
	beat(fx.leader);
	const r = await runHive(fx.leader.dir, ['wrap'], runner.team);
	assert.equal(r.code, 0, r.out);
	const cards = () => (teamView(env.store, fx.teamId, 0, env.cfg).alerts as { type: string; title?: string }[]).filter((a) => a.type === 'notice').map((a) => String(a.title));
	const all = () => hideDups(teamView(env.store, fx.teamId, 0, env.cfg).messages as { id: number; plain: string; dupOf: number | null }[]);
	assert.equal(cards().some((c) => /【收尾】/.test(c)), false, '收尾通知不是置顶卡片');
	assert.equal(all().filter((m) => /^【收尾】组长说没有新活了/.test(m.plain)).length, 1, '收尾在“全部”里只显示一条');
	// 收尾完成：交接合进主干
	env.store.db.prepare(`update teams set status = 'running' where id = ?`).run(fx.teamId);
	await wrapToDone(env, fx, runner, jobs);
	assert.ok((await show(env, 'main', handoffRel(fx.teamId))).length > 0, '交接合进了主干');
	assert.equal(cards().some((c) => /【完成】/.test(c)), false, '完成通知不是置顶卡片');
	assert.equal(all().filter((m) => /^【完成】/.test(m.plain)).length, 1, '完成在“全部”里只显示一条');
	await runner.stop();
});

// ---------- 测试质量 7 / 面板 9：命令行提示、去重 ----------

test('挑错 测试质量 7 / 面板 9：预算命令行和按钮同一个数（后面用大白话说是多少）；命令行 team budget 的提示和 team show 的去重用的是同一套函数（真跑一次命令行）', async () => {
	assert.equal(addCmdText(3, 'tokens'), 'dispatch team budget 3 --add-tokens 1600000（1600000 就是 160 万）');
	assert.equal(addCmdText(3, 'usd'), 'dispatch team budget 3 --add-usd 2');
	assert.deepEqual(hideDups([{ id: 1, dupOf: null }, { id: 2, dupOf: 1 }, { id: 3, dupOf: 99 }]).map((x) => x.id), [1, 3], '指向的那条不在列表里时照样显示');
	// 真跑命令行（读工作区里的 dispatcher.db）
	const env0 = await setupEnv();
	const env: Env = { ...env0, store: new Store(workPaths(env0.cfg).db) };
	trackTemp(env.root, env.store);
	const fx = await makeTeam(env, ['dsh']);
	env.store.db.prepare('update teams set budget_usd = null, budget_tokens = 1000 where id = ?').run(fx.teamId);
	const t = await teamTask(env, fx, fx.members[0], { status: 'pooled' });
	const att = env.store.addAttempt(t, 1, 'dsh', path.join(env.root, 'log.ndjson'), false);
	env.store.finishAttempt(att, { outcome: 'completed', errorCode: null, tokensIn: 2000, tokensOut: 0, tokensCacheRead: 0, tokensCacheWrite: 0, costUsd: null, finalText: '完成' });
	const a = insertMessage(env.store, fx.teamId, { src: 'dispatcher', dst: 'user', kind: 'notice_user', state: 'logged', plain: '【测试】给你的那条', created_at: iso() });
	const b = insertMessage(env.store, fx.teamId, { src: 'dispatcher', dst: 'all', kind: 'system', state: 'logged', plain: '【测试】给全组的那条', data: { dup_of: a }, created_at: iso() });
	void b;
	const file = path.join(env.root, 'dispatcher.config.json');
	fs.writeFileSync(file, JSON.stringify(env.cfg));
	const base: NodeJS.ProcessEnv = { ...process.env, DISPATCHER_CONFIG: file };
	delete base.NODE_TEST_CONTEXT;
	delete base.DISPATCHER_AI_WORKER;
	const cli = (args: string[]) =>
		new Promise<string>((resolve) => {
			const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(CODE_ROOT, 'src', 'cli.ts'), ...args], { env: base, windowsHide: true });
			let out = '';
			child.stdout.setEncoding('utf8');
			child.stderr.setEncoding('utf8');
			child.stdout.on('data', (d) => (out += d));
			child.stderr.on('data', (d) => (out += d));
			child.on('close', () => resolve(out));
		});
	const budget = await cli(['team', 'budget', String(fx.teamId)]);
	assert.match(budget, /要加预算：dispatch team budget \d+ --add-tokens 1600000（1600000 就是 160 万）/, budget);
	const shown = await cli(['team', 'show', String(fx.teamId)]);
	assert.match(shown, /给你的那条/, shown);
	assert.doesNotMatch(shown, /给全组的那条/, 'team show 也只打一条');
});

test('挑错 面板 9：同一个 Claude 座位既有订阅轮次又有按量付费的美元时，说明补半句“美元是按量付费那几轮的”', async () => {
	const env = await setupEnv();
	const fx = await makeTeam(env, ['claude']);
	const m = fx.members[0];
	const t = await teamTask(env, fx, m, { status: 'pooled' });
	const a1 = env.store.addAttempt(t, 1, 'claude', path.join(env.root, 'l1.ndjson'), false);
	env.store.finishAttempt(a1, { outcome: 'completed', errorCode: null, tokensIn: 1000, tokensOut: 0, tokensCacheRead: 0, tokensCacheWrite: 0, costUsd: null, finalText: '完成' });
	const a2 = env.store.addAttempt(t, 2, 'claude', path.join(env.root, 'l2.ndjson'), true);
	env.store.finishAttempt(a2, { outcome: 'completed', errorCode: null, tokensIn: 1000, tokensOut: 0, tokensCacheRead: 0, tokensCacheWrite: 0, costUsd: 0.35, finalText: '完成' });
	const seat = (teamView(env.store, fx.teamId, 0, env.cfg).members as { role: string; spendNote: string | null }[]).find((s) => s.role === 'member')!;
	assert.equal(seat.spendNote, '订阅额度，按 token 计；美元是按量付费那几轮的');
});

// ---------- 正确性 6 / 安全 3 / 安全 5 / 测试质量 10：审计只认真的调用命令行 ----------

test('挑错 正确性 6 / 安全 3 / 安全 5 / 测试质量 10：审计只拦真的在调用调度器命令行的“只给用户用的 team 子命令”（含 merge-main、引号里交给 shell 跑的、反引号续行）和清空环境变量再运行；消息正文、写文档、git log --grep、别的项目的同名命令不拦', () => {
	const ctx = { worktree: 'C:\\w', sensitive: [], allowedRead: [] };
	const level = (cmd: string) => auditShellCommand(cmd, ctx).level;
	for (const cmd of [
		'dispatch team merge-main 3',
		'dispatch team approve 3 12',
		'& "C:\\Program Files\\x\\dispatch.cmd" team merge-main 3',
		'cmd /c "dispatch team merge-main 3"',
		'dispatch team drop-branches 3 `\n --delete all',
		'dispatch team "rollback" 3',
		'env -i PATH="$PATH" dispatch team show 3',
		'Start-Process dispatch.cmd -ArgumentList "team show 3" -UseNewEnvironment -Wait',
	])
		assert.equal(level(cmd), 'block', cmd);
	for (const cmd of [
		'node .hive/hive.mjs notify "全部做完了，不要的话可以运行 dispatch team cleanup 3 清理文件夹"',
		'node .hive/hive.mjs say "用户说不满意可以 team rollback"',
		'python manage.py team rollback --dry-run',
		"git log --oneline --grep='team rollback'",
		'git log -S "team cleanup"',
		"sed -n '/team rollback/p' docs/help.md",
		'echo "用 dispatch team rollback 3 退回" >> docs/使用说明.md',
		"node -e \"console.log('team cleanup')\"",
		'npm run my-team cleanup',
		'rg "team cleanup" src',
		'grep -rn "dispatch team merge-main" docs',
		'dispatch team show 3',
		'dispatch team drop-branches 3',
	])
		assert.notEqual(level(cmd), 'block', cmd);
});
