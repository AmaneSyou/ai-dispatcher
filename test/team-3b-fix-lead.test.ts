// 第 3b 步挑错修正（组长命令、复核、派活这一块）：复核中叫停、提交期间被取消 / 叫停、叫停没赶上、这一轮里 renew、
// 收尾时只派开过工的活、组长命令的次要路径（stop 不带说明、cancel 没开工的、member stop 放回任务池、等改派的活 change / stop、
// diff main / diff #号、组长不能替你 remerge、有请求没做完时 merge-main）、remerge 端到端、被限流、额度中断时隔间有冲突不提交。
// 全部假代理、系统临时目录里新建的 git 仓库，不调用任何真实 AI、不碰真实仓库
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { AgentRunInput } from '../src/adapters/types.ts';
import { git } from '../src/git.ts';
import { remergeAsUser } from '../src/team/api.ts';
import type { PoolItem } from '../src/team/create.ts';
import { createTeam, insertPoolItems } from '../src/team/create.ts';
import { hivePaths } from '../src/team/dirs.ts';
import { applyStop, assignWork } from '../src/team/pool.ts';
import { getMember, getTeam, insertMessage, issuesOf, membersOf, messagesOf, openIssue, tx, updateMember } from '../src/team/store.ts';
import { roleAdapter } from './team-3b-helpers.ts';
import type { Env, TeamFixture } from './team-helpers.ts';
import { beat, fakeAdapter, GIT, makeTeam, openWindow, runHive, setupEnv, teamTask } from './team-helpers.ts';
import { fastTeam, leadRunner, pump, until } from './team-lead-helpers.ts';

const C = ['-c', 'user.name=t', '-c', 'user.email=t@t'];
const at = () => new Date().toISOString();
const write = (dir: string, rel: string, text: string) => {
	fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
	fs.writeFileSync(path.join(dir, rel), text);
};
const show = (env: Env, ref: string, file: string) => git(GIT, env.repo, ['show', `${ref}:${file}`]).then((s) => s.trim(), () => '');
const subjects = (env: Env, ref: string) => git(GIT, env.repo, ['log', '--format=%s', ref]).then((s) => s.split('\n').map((x) => x.trim()).filter(Boolean));
const events = (env: Env, id: number) => (env.store.db.prepare('select message from events where task_id = ? order by id').all(id) as { message: string }[]).map((r) => r.message);
const attemptsOf = (env: Env, id: number) => Number((env.store.db.prepare('select count(*) as n from attempts where task_id = ?').get(id) as { n: number }).n);

async function fixMain(env: Env): Promise<void> {
	write(env.repo, 'src/add.js', 'export const add = (a, b) => a + b;\n');
	await git(GIT, env.repo, [...C, 'commit', '-am', '修好 add']);
}

const item = (over: Partial<PoolItem> = {}): PoolItem => ({ title: '一件活', spec: 's', allow: ['src/**'], to: 1, agent: null, model: null, effort: null, depends_on: [], why: '', first: false, ...over });
const addItems = (env: Env, teamId: number, items: PoolItem[]) => tx(env.store, () => insertPoolItems(env.cfg, env.store, getTeam(env.store, teamId)!, items, 'leader', at()));

// 在某个座位的隔间里，从工作组分支开一个分支、提交几个文件（模拟这件活做过的提交），隔间回到分离 HEAD
async function branchWith(env: Env, dir: string, from: string, branch: string, files: Record<string, string>, msg: string): Promise<string> {
	await git(GIT, dir, ['checkout', '-B', branch, from]);
	for (const [f, c] of Object.entries(files)) write(dir, f, c);
	await git(GIT, dir, ['add', '-A', '--', ...Object.keys(files)]);
	await git(GIT, dir, [...C, 'commit', '-m', msg]);
	const s = (await git(GIT, dir, ['rev-parse', 'HEAD'])).trim();
	await git(GIT, dir, ['checkout', '--detach']);
	return s;
}

test('复核中被叫停（挑错 C3）：不再开新复核，直接改回排队、说明里追加新要求（C10）；提交 / 复核期间被取消或叫停（C4）不改成“做完了”；叫停没赶上时告诉组长', async () => {
	const env = await setupEnv();
	fastTeam(env);
	await fixMain(env);
	const fx: TeamFixture = await makeTeam(env, ['dsh']);
	const [m1] = fx.members;
	const { runner } = leadRunner(env, {});
	try {
		// 复核中 + 叫停
		const r1 = await teamTask(env, fx, m1, { title: '复核中的活' });
		env.store.updateTask(r1, { status: 'reviewing', stop_note: '改成导出 r = 2' });
		runner.startReviews();
		assert.ok(!runner.active.has(r1), '有叫停的不开复核');
		assert.equal(attemptsOf(env, r1), 0);
		assignWork(runner);
		let t = env.store.getTask(r1)!;
		assert.equal(t.status, 'queued', '改回排队按新说明返工');
		assert.equal(t.stop_note, null);
		assert.match(t.spec, /^让测试通过\n\n【组长 \d\d:\d\d 叫停，改成下面的要求，以这里为准】\n改成导出 r = 2$/);
		assert.equal(t.feedback, '改成导出 r = 2');
		// 验收通过、提交期间组长取消了（runner 手上的还是取消前的样子）：不改成“做完了”
		const c1 = await teamTask(env, fx, m1, { title: '提交期间被取消' });
		env.store.updateTask(c1, { status: 'gating' });
		const snap = env.store.getTask(c1)!;
		env.store.updateTask(c1, { status: 'cancelled', reason: '组长取消了：不要了' });
		await runner.finishPassed(snap, null);
		assert.equal(env.store.getTask(c1)!.status, 'cancelled', '取消不被“做完了”覆盖');
		// 同样的窗口里被叫停：改回排队，不改成“做完了”
		const s1 = await teamTask(env, fx, m1, { title: '提交期间被叫停' });
		env.store.updateTask(s1, { status: 'gating' });
		const snap2 = env.store.getTask(s1)!;
		env.store.updateTask(s1, { stop_note: '换个写法' });
		await runner.finishPassed(snap2, null);
		t = env.store.getTask(s1)!;
		assert.equal(t.status, 'queued');
		assert.match(t.spec, /换个写法/);
		// 叫停没赶上（已经合进去了）：清掉叫停，告诉组长
		const d1 = await teamTask(env, fx, m1, { title: '已经合进去的' });
		env.store.updateTask(d1, { status: 'merged', stop_note: '晚了' });
		assert.equal(applyStop(runner, env.store.getTask(d1)!), false);
		assert.equal(env.store.getTask(d1)!.stop_note, null);
		assert.ok(messagesOf(env.store, fx.teamId).some((m) => m.dst === 'leader' && m.state === 'new' && m.task_id === d1 && /叫停没赶上/.test(m.plain)));
	} finally {
		await runner.stop();
	}
});

test('这一轮里组长 member renew（挑错 C6）：这一轮结束时不把旧会话号写回座位，下一件用新会话；之后照常记新会话', async () => {
	const env = await setupEnv();
	fastTeam(env);
	await fixMain(env);
	const fx = await makeTeam(env, ['dsh']);
	const [m1] = fx.members;
	const dsh = roleAdapter(env, 'dsh', null, {
		'第一件': [
			(i) => {
				write(i.worktree, 'src/one.js', 'export const one = 1;\n');
				// 这一轮还在跑，组长 member renew 1（和 leader.ts 里 renew 做的一样）
				updateMember(env.store, m1.id, { session_id: null, streak: 0 });
				return { finalText: '写好了', sessionId: 'old-sess' };
			},
		],
		'第二件': [(i) => (write(i.worktree, 'src/two.js', 'export const two = 2;\n'), { finalText: '写好了', sessionId: 'new-sess' })],
	});
	const { runner } = leadRunner(env, { dsh });
	const [a] = addItems(env, fx.teamId, [item({ title: '第一件', allow: ['src/one.js'] })]);
	const stop = pump(runner);
	try {
		await until(() => env.store.getTask(a)!.status === 'merged', '第一件合进去', 60_000);
		assert.equal(getMember(env.store, m1.id)!.session_id, null, '旧会话号没写回座位');
		const [b] = addItems(env, fx.teamId, [item({ title: '第二件', allow: ['src/two.js'] })]);
		await until(() => env.store.getTask(b)!.status === 'merged', '第二件合进去', 60_000);
	} finally {
		stop();
		await runner.stop();
	}
	assert.ok(!dsh.itemInputs['第二件'][0].sessionId, '第二件是新会话');
	assert.equal(getMember(env.store, m1.id)!.session_id, 'new-sess');
});

test('收尾（wrap）时（挑错 C7 / 测试 2）：只派开过工的活（例如改派的），从没开工的新活不派；座位空着也不再问组长', async () => {
	const env = await setupEnv();
	fastTeam(env);
	await fixMain(env);
	const fx = await makeTeam(env, ['dsh']);
	const dsh = roleAdapter(env, 'dsh', null, { 开过工的: [(i) => (write(i.worktree, 'src/w.js', 'export const w = 1;\n'), { finalText: '接着做完了' })] });
	const { runner } = leadRunner(env, { dsh });
	const [fresh, started] = addItems(env, fx.teamId, [item({ title: '从没开工的', allow: ['src/n.js'] }), item({ title: '开过工的', allow: ['src/w.js'] })]);
	// 开过工（attempts 里有记录），之后被改派回任务池
	env.store.addAttempt(started, 1, 'dsh', path.join(env.root, 'x.log'));
	env.store.db.prepare(`update teams set status = 'wrapping' where id = ?`).run(fx.teamId);
	const stop = pump(runner);
	try {
		await until(() => env.store.getTask(started)!.status === 'merged', '开过工的那件接着做完、合进工作组分支', 60_000);
		// 再泵一会儿：没开工的那件始终不派
		await new Promise((r) => setTimeout(r, 600));
	} finally {
		stop();
		await runner.stop();
	}
	assert.equal(env.store.getTask(fresh)!.status, 'pooled', '没开工的新活不派');
	assert.equal(dsh.itemInputs['从没开工的'], undefined);
	assert.equal(await show(env, fx.branch, 'src/w.js'), 'export const w = 1;');
	assert.ok(!messagesOf(env.store, fx.teamId).some((m) => m.kind === 'idle'), '收尾时座位空了不问组长');
});

test('组长命令的次要路径（测试 7 / 8、挑错 C11 / C12 / W14）：stop 不带说明 = 取消；cancel 没开工的（清 pool_orig）；等改派的活 change / stop 追加说明；member stop 不写 --to 放回任务池、等改派的不跟着转；diff main / diff #号；组长不能替你 remerge 要人看的；有请求没做完时 merge-main 回 BUSY', async () => {
	const env = await setupEnv();
	fastTeam(env);
	await fixMain(env);
	const { runner } = leadRunner(env, {});
	const hub = runner.team;
	const { teamId } = await createTeam(env.cfg, env.store, { project: 'p', title: '命令', goal: 'g', leader: { agent: 'dsh' }, members: [{ agent: 'dsh', model: 'deepseek-chat' }, { agent: 'dsh' }] });
	env.store.db.prepare(`update teams set status = 'running' where id = ?`).run(teamId);
	const seats = membersOf(env.store, teamId);
	const lead = seats.find((m) => m.role === 'leader')!;
	const [m1, m2] = seats.filter((m) => m.role === 'member');
	openWindow(env, lead);
	beat(lead);
	const L = lead.dir;
	const tb = getTeam(env.store, teamId)!.team_branch;
	try {
		const [x, y, z, w] = addItems(env, teamId, [
			item({ title: 'X', to: 1, agent: 'dsh' }),
			item({ title: 'Y', to: null, agent: 'any' }),
			item({ title: 'Z', to: 1, agent: 'dsh' }),
			item({ title: 'W', spec: '原来的说明', to: 1, agent: 'dsh' }),
		]);
		// stop 不带说明 = 取消
		let r = await runHive(L, ['stop', String(x)], hub);
		assert.equal(r.code, 0, r.out);
		assert.equal(env.store.getTask(x)!.status, 'cancelled');
		assert.match(String(env.store.getTask(x)!.reason), /没写新说明/);
		// cancel 没开工的（“谁有空谁做”派出过、带 pool_orig 的）：清掉 pool_orig，不另存分支
		env.store.updateTask(y, { pool_orig: JSON.stringify({ agent: 'any', model: null, effort: null }) });
		r = await runHive(L, ['cancel', String(y), '不要了'], hub);
		assert.equal(r.code, 0, r.out);
		assert.doesNotMatch(r.out, /drop-t/);
		const yt = env.store.getTask(y)!;
		assert.equal(yt.status, 'cancelled');
		assert.equal(yt.pool_orig, null);
		assert.equal(yt.worktree, null);
		// 等改派（额度中断）的活：分支上已经有半成品，change / stop 都是追加说明，不整个换掉
		const base = (await git(GIT, env.repo, ['rev-parse', tb])).trim();
		await branchWith(env, m1.dir, tb, `team/${teamId}/t${w}`, { 'src/w.js': 'export const w = 0; // 做到一半\n' }, '[未完成] W');
		env.store.updateTask(w, { needs_reassign: 1, branch: `team/${teamId}/t${w}`, base_sha: base });
		r = await runHive(L, ['change', String(w), '改成导出 w = 1'], hub);
		assert.equal(r.code, 0, r.out);
		assert.doesNotMatch(r.out, /还没开工/);
		assert.match(env.store.getTask(w)!.spec, /^原来的说明\n\n【组长 .*以这里为准】\n改成导出 w = 1$/);
		r = await runHive(L, ['stop', String(w), '再加一个 w2'], hub);
		assert.equal(r.code, 0, r.out);
		const wt = env.store.getTask(w)!;
		assert.match(wt.spec, /改成导出 w = 1[\s\S]*再加一个 w2$/);
		assert.equal(wt.stop_note, null, '等改派的活没在跑，叫停 = 改说明');
		assert.equal(wt.needs_reassign, 1);
		// member stop 1（不写 --to）：排着的 Z 放回任务池谁有空谁做（清掉模型 / 座位），等改派的 W 不跟着动、提醒用 assign
		r = await runHive(L, ['member', 'stop', '1'], hub);
		assert.equal(r.code, 0, r.out);
		assert.match(r.out, /放回任务池/);
		assert.match(r.out, new RegExp(`#${w} 是额度中断等改派的`));
		const zt = env.store.getTask(z)!;
		assert.deepEqual([zt.member_id, zt.agent, zt.model, zt.status], [null, 'any', null, 'pooled']);
		assert.equal(env.store.getTask(w)!.member_id, m1.id, '等改派的不跟着转');
		r = await runHive(L, ['member', 'start', '1'], hub);
		assert.equal(r.code, 0, r.out);
		// diff main：工作组分支相对主干
		const q = await branchWith(env, m2.dir, tb, `team/${teamId}/m2-tmp`, { 'src/q.js': 'export const q = 7;\n' }, '加 q');
		await git(GIT, env.repo, ['update-ref', `refs/heads/${tb}`, q]);
		r = await runHive(L, ['diff', 'main'], hub);
		assert.equal(r.code, 0, r.out);
		const pm = fs.readFileSync(path.join(hivePaths(L).state, 'diff-main.patch'), 'utf8');
		assert.match(pm, /\+export const q = 7;/);
		assert.match(r.out, /相对主干/);
		// diff #号：这件活分支上相对开工时的提交
		r = await runHive(L, ['diff', `#${w}`], hub);
		assert.equal(r.code, 0, r.out);
		assert.match(fs.readFileSync(path.join(hivePaths(L).state, `diff-t${w}.patch`), 'utf8'), /\+export const w = 0; \/\/ 做到一半/);
		r = await runHive(L, ['diff', `#${z}`], hub);
		assert.notEqual(r.code, 0, '没开工的没有改动可看');
		assert.match(r.out, /还没开工/);
		// 合并前检查要人看（归你）的：组长不能 remerge，你可以
		const [c] = addItems(env, teamId, [item({ title: '要人看的', to: 2 })]);
		env.store.updateTask(c, { status: 'needs_human', branch: `team/${teamId}/t${c}`, reason: '合并前检查要人看' });
		tx(env.store, () => openIssue(env.store, teamId, { kind: 'merge_conflict', owner: 'user', title: '合并前检查要人看', taskId: c, at: at() }));
		r = await runHive(L, ['remerge', String(c)], hub);
		assert.notEqual(r.code, 0, r.out);
		assert.match(r.out, /要用户看过/);
		assert.equal(env.store.getTask(c)!.status, 'needs_human');
		assert.match(remergeAsUser(env.store, teamId, c), /不跑 AI/);
		assert.equal(env.store.getTask(c)!.status, 'passed');
		// 有合主干请求没做完（git 出错、一小时后才再试，调度器在这之前不会去做）：组长再 merge-main 回 BUSY
		const retryAt = new Date(Date.now() + 3600_000).toISOString();
		insertMessage(env.store, teamId, { src: 'leader', dst: 'dispatcher', kind: 'merge_main', state: 'pending', plain: '【合主干】上一次', data: { by: 'leader', tries: 1, retry_at: retryAt }, created_at: at() });
		r = await runHive(L, ['merge-main', '想合'], hub);
		assert.notEqual(r.code, 0, r.out);
		assert.match(r.out, /还在处理/);
		assert.equal(messagesOf(env.store, teamId).filter((m) => m.kind === 'merge_main' && m.src === 'leader').length, 1, '没有写新的合主干请求');
	} finally {
		await runner.stop();
	}
});

test('remerge 端到端（测试 4）：合并时 git 出错停下的活，你让它再合 → 调度器不跑 AI 直接合进工作组分支、问题关掉', async () => {
	const env = await setupEnv();
	fastTeam(env);
	await fixMain(env);
	const fx = await makeTeam(env, ['dsh']);
	const [m1] = fx.members;
	const dsh = fakeAdapter([]);
	const { runner, logs } = leadRunner(env, { dsh });
	const [c] = addItems(env, fx.teamId, [item({ title: '合并出错的', allow: ['src/r.js'] })]);
	const base = (await git(GIT, env.repo, ['rev-parse', fx.branch])).trim();
	const branch = `team/${fx.teamId}/t${c}`;
	await branchWith(env, m1.dir, fx.branch, branch, { 'src/r.js': 'export const r = 3;\n' }, '[dsh] 写好 r');
	// 派出去做过的活（team_item = 1），合进工作组分支时 git 出错停下
	env.store.updateTask(c, { status: 'needs_human', team_item: 1, member_id: m1.id, branch, base_sha: base, worktree: m1.dir, reason: '合并时 git 出错' });
	tx(env.store, () => openIssue(env.store, fx.teamId, { kind: 'merge_error', owner: 'user', title: 'git 出错', taskId: c, at: at() }));
	assert.match(remergeAsUser(env.store, fx.teamId, c), /不跑 AI/);
	try {
		assignWork(runner);
		await runner.drain();
		await until(() => env.store.getTask(c)!.status === 'merged', `再合进工作组分支：${env.store.getTask(c)!.status} ${env.store.getTask(c)!.reason} ${events(env, c).join(' | ')} ${logs.join(' | ')}`, 30_000);
	} finally {
		await runner.stop();
	}
	assert.equal(await show(env, fx.branch, 'src/r.js'), 'export const r = 3;');
	assert.equal(dsh.inputs.length, 0, '没有跑 AI');
	assert.ok(!issuesOf(env.store, fx.teamId, 'open').some((i) => i.task_id === c), 'merge_error 问题关掉了');
});

test('被限流（测试 5）和额度用完一样处理：半成品提交成 [未完成]、活标“等改派”、提示写“被限流”；隔间里有没解决完的冲突时（挑错 W12）不提交、原样留着', async () => {
	const env = await setupEnv();
	fastTeam(env);
	await fixMain(env);
	const fx = await makeTeam(env, ['dsh', 'dsh']);
	const [m1, m2] = fx.members;
	const conflictIn = async (i: AgentRunInput) => {
		// 做 cherry-pick 做到一半：两边都新建了 src/k.js，内容不同 → 冲突，留下 CHERRY_PICK_HEAD
		const here = (await git(GIT, i.worktree, ['symbolic-ref', '--short', 'HEAD'])).trim();
		const other = await branchWith(env, i.worktree, here, `team/${fx.teamId}/other-k`, { 'src/k.js': 'export const k = 1;\n' }, '别处的 k');
		await git(GIT, i.worktree, ['checkout', here]);
		write(i.worktree, 'src/k.js', 'export const k = 2;\n');
		await git(GIT, i.worktree, ['add', 'src/k.js']);
		await git(GIT, i.worktree, [...C, 'commit', '-m', '这边的 k']);
		await git(GIT, i.worktree, [...C, 'cherry-pick', other]).catch(() => '');
	};
	const dsh = roleAdapter(env, 'dsh', null, {
		被限流的: [(i) => (write(i.worktree, 'src/l.js', 'export const l = 0; // 做到一半\n'), { outcome: 'error', errorCode: 'RATE_LIMITED', errorMessage: '429 Too Many Requests', finalText: '' })],
		有冲突的: [async (i) => (await conflictIn(i), { outcome: 'error', errorCode: 'RATE_LIMITED', errorMessage: '429', finalText: '' })],
	});
	const { runner } = leadRunner(env, { dsh });
	const [l, k] = addItems(env, fx.teamId, [item({ title: '被限流的', allow: ['src/l.js'], to: 1 }), item({ title: '有冲突的', allow: ['src/k.js'], to: 2 })]);
	const stop = pump(runner);
	try {
		await until(() => env.store.getTask(l)!.needs_reassign === 1 && env.store.getTask(k)!.needs_reassign === 1, '两件都停下等改派', 60_000);
		await until(() => events(env, l).some((e) => /半成品提交到了分支/.test(e)) && events(env, k).some((e) => /没解决完的冲突/.test(e)), '提交那一步做完', 30_000);
	} finally {
		stop();
		await runner.stop();
	}
	const lt = env.store.getTask(l)!;
	assert.equal(lt.status, 'pooled');
	assert.match(String(lt.reason), /被限流/);
	assert.match((await subjects(env, lt.branch!))[0], /\[未完成\]/);
	assert.equal(await show(env, lt.branch!, 'src/l.js'), 'export const l = 0; // 做到一半');
	assert.equal(getMember(env.store, m1.id)!.state, 'quota');
	assert.ok(messagesOf(env.store, fx.teamId).some((m) => m.dst === 'leader' && m.kind === 'quota_stop' && m.state === 'new' && m.task_id === l && /被限流/.test(m.plain)));
	// 有冲突的：没提交（分支最新的还是“这边的 k”），冲突现场原样在隔间里
	const kt = env.store.getTask(k)!;
	assert.ok(!(await subjects(env, kt.branch!)).some((s) => /\[未完成\]/.test(s)), '有冲突时不提交 [未完成]');
	assert.ok(fs.existsSync(path.join(m2.dir, '.git')), '隔间在');
	assert.match(await git(GIT, m2.dir, ['ls-files', '-u']), /src\/k\.js/, '冲突原样留着');
});
