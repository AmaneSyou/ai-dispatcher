// 第 16 节：现有代码会误伤工作组的地方，每一处都有保护；普通任务的行为不变（原有测试全过另行保证）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { acceptTask, cancelTask, rejectTask, retryTask, STATUS_LABEL, TEAM_TASK_MSG } from '../src/actions.ts';
import { tidyEnded } from '../src/cleanup.ts';
import { git } from '../src/git.ts';
import { mergeTask, TEAM_TASK_MERGE_MSG, undoMerge } from '../src/merge.ts';
import { HIVE_COMMANDS } from '../src/team/hub.ts';
import { checkHiveRoot } from '../src/team/paths.ts';
import { getMember, updateTeam } from '../src/team/store.ts';
import { GIT, fakeAdapter, makeHub, makeTeam, setupEnv, teamTask } from './team-helpers.ts';

const fixAdd = (dir: string) => fs.writeFileSync(path.join(dir, 'src', 'add.js'), 'export const add = (a, b) => a + b;\n');

test('保护 1：还没结束的工作组，它的活不整理（不删会话目录和隔间）；组结束后照常整理', async () => {
	const env = await setupEnv();
	const fx = await makeTeam(env, ['dsh']);
	const m = fx.members[0];
	const id = await teamTask(env, fx, m);
	env.store.updateTask(id, { status: 'merged' });
	const r = await tidyEnded(env.cfg, env.store);
	assert.equal(r.tasks, 0);
	assert.ok(fs.existsSync(m.dir), '隔间还在');
	assert.equal(env.store.getTask(id)!.tidied, 0);
	updateTeam(env.store, fx.teamId, { status: 'done' }, new Date().toISOString());
	assert.equal((await tidyEnded(env.cfg, env.store)).tasks, 1);
});

test('保护 2、3：接受 / 驳回 / 重试 / 取消对工作组的活报错，隔间不被删', async () => {
	const env = await setupEnv();
	const fx = await makeTeam(env, ['dsh']);
	const m = fx.members[0];
	const id = await teamTask(env, fx, m);
	env.store.updateTask(id, { status: 'passed' });
	await assert.rejects(acceptTask(env.cfg, env.store, id), { message: TEAM_TASK_MSG });
	await assert.rejects(rejectTask(env.cfg, env.store, id, '不行'), { message: TEAM_TASK_MSG });
	env.store.updateTask(id, { status: 'needs_human' });
	await assert.rejects(retryTask(env.cfg, env.store, id, { fresh: true }), { message: TEAM_TASK_MSG });
	await assert.rejects(cancelTask(env.cfg, env.store, id), { message: TEAM_TASK_MSG });
	assert.ok(fs.existsSync(path.join(m.dir, '.git')), '隔间还在');
	assert.equal(env.store.getTask(id)!.status, 'needs_human', '状态没被改');
	assert.equal(STATUS_LABEL.pooled, '在任务池里排队');
});

test('保护 4、5：普通的合并 / 撤销合并对工作组的活报错', async () => {
	const env = await setupEnv();
	const fx = await makeTeam(env, ['dsh']);
	const id = await teamTask(env, fx, fx.members[0]);
	env.store.updateTask(id, { status: 'passed' });
	await assert.rejects(mergeTask(env.cfg, env.store, id), { message: TEAM_TASK_MERGE_MSG });
	env.store.updateTask(id, { status: 'merged', merge_sha: 'abc' });
	await assert.rejects(undoMerge(env.cfg, env.store, id), { message: TEAM_TASK_MERGE_MSG });
	assert.ok(fs.existsSync(fx.members[0].dir));
});

test('保护 6、8、11、12、13：转交 / 判难度 / 重启中断 / 清除已结束 / 普通派活都绕开工作组的活；按编号领活', async () => {
	const env = await setupEnv();
	const { store } = env;
	const fx = await makeTeam(env, ['dsh']);
	const m = fx.members[0];
	const team = await teamTask(env, fx, m);
	const normal = store.createTask({ project: 'p', title: '普通', spec: 'x', allow: ['src/**'], readonly: [], agent: 'dsh', maxAttempts: 1 });
	assert.deepEqual(
		store.queuedFor('dsh').map((t) => t.id),
		[normal],
	);
	// 组长那件活（kind=team-lead）不被普通循环领走；auto 代理的工作组活也不领
	const lead = store.createTask({ project: 'p', title: '组长', spec: 'x', allow: [], readonly: [], agent: 'dsh', maxAttempts: 1, teamId: fx.teamId, memberId: fx.leader.id });
	store.db.prepare(`update tasks set kind = 'team-lead' where id = ?`).run(lead);
	const autoTeam = store.createTask({ project: 'p', title: 'auto', spec: 'x', allow: [], readonly: [], agent: 'auto', maxAttempts: 1, teamId: fx.teamId, memberId: m.id });
	assert.deepEqual(store.queuedFor('auto'), []);
	const got: number[] = [];
	for (let t = store.claimNextQueued('dsh'); t; t = store.claimNextQueued('dsh')) got.push(t.id);
	assert.deepEqual(got.sort(), [normal, team].sort());
	assert.equal(store.claimNextQueued('auto'), null);
	assert.equal(store.getTask(lead)!.status, 'queued');
	assert.equal(store.getTask(autoTeam)!.status, 'queued');
	// 按编号领（第 2b 步叫醒组长用）：只领 queued 的，领两次第二次拿不到
	assert.equal(store.claimTaskById(lead)?.status, 'running');
	assert.equal(store.claimTaskById(lead), null);
	// 重启中断：普通任务标“需要你处理”，工作组的活不动（交给 recoverTeams）
	assert.equal(store.recoverInterrupted(), 1, '只有普通任务算');
	assert.equal(store.getTask(normal)!.status, 'needs_human');
	assert.equal(store.getTask(team)!.status, 'running');
	assert.equal(store.getTask(lead)!.status, 'running');
	// 清除已结束：组还在时不清
	store.updateTask(team, { status: 'cancelled' });
	store.updateTask(normal, { status: 'cancelled' });
	assert.equal(store.archive([team, normal]), 1);
	assert.equal(store.getTask(team)!.archived, 0);
	updateTeam(store, fx.teamId, { status: 'done' }, new Date().toISOString());
	assert.equal(store.archive([team]), 1);
});

test('保护 7、10 + .hive 三层：工作组的活没过不交给别家、过了不自动合并、.hive 绝不进提交、放行组员工具', async () => {
	const env = await setupEnv();
	const fx = await makeTeam(env, ['dsh']);
	const m = fx.members[0];
	const failId = await teamTask(env, fx, m, { maxAttempts: 1 });
	// 不写 escalate（= 按设置升级）：普通任务会交给 claude，工作组的活不行
	env.store.db.prepare('update tasks set escalate = null where id = ?').run(failId);
	const claude = fakeAdapter([], 'claude');
	const dsh = fakeAdapter([
		// 第 1 件：没修好
		(i) => fs.writeFileSync(path.join(i.worktree, 'src', 'add.js'), 'export const add = (a, b) => a - b;\n'),
		// 第 2 件：修好了，还在 .hive 里乱写、删掉了 .hive\.gitignore（第一层没了，靠第二层）
		(i) => {
			fixAdd(i.worktree);
			fs.rmSync(path.join(i.worktree, '.hive', '.gitignore'));
			fs.writeFileSync(path.join(i.worktree, '.hive', '私货.txt'), 'x');
		},
	]);
	const { runner } = makeHub(env, {}, { dsh, claude });
	await runner.drain();
	const failed = env.store.getTask(failId)!;
	assert.equal(failed.status, 'needs_human', failed.reason ?? '');
	assert.equal(failed.agent, 'dsh', '没交给别家');
	assert.match(failed.reason ?? '', /工作组的活不自动交给别家/);
	assert.equal(failed.worktree, m.dir, '还在隔间里');
	assert.equal(claude.inputs.length, 0);
	assert.ok(dsh.inputs[0].allowCommands?.includes(HIVE_COMMANDS[0]), '放行 node .hive/hive.mjs');
	assert.equal(getMember(env.store, m.id)?.state, 'idle', '这一轮结束座位回到空闲');

	const mainBefore = (await git(GIT, env.repo, ['rev-parse', 'main'])).trim();
	const okId = await teamTask(env, fx, m);
	env.store.db.prepare('update tasks set auto_merge = 1 where id = ?').run(okId);
	await runner.drain();
	const ok = env.store.getTask(okId)!;
	assert.equal(ok.status, 'passed', ok.reason ?? '');
	assert.equal((await git(GIT, env.repo, ['rev-parse', 'main'])).trim(), mainBefore, '没有自动合进主干');
	const files = await git(GIT, m.dir, ['show', '--name-only', '--format=', 'HEAD']);
	assert.match(files, /src\/add\.js/);
	assert.doesNotMatch(files, /\.hive/, '.hive 没进提交');
	assert.equal(fs.existsSync(path.join(m.dir, '.hive', '.gitignore')), false);
	runner.team.beforeRun(ok);
	assert.ok(fs.existsSync(path.join(m.dir, '.hive', '.gitignore')), '下一轮开工前补回 .gitignore');
});

test('.hive 第三层：AI 自己硬把 .hive 提交了，验收判失败', async () => {
	const env = await setupEnv();
	const fx = await makeTeam(env, ['dsh']);
	const m = fx.members[0];
	const id = await teamTask(env, fx, m, { maxAttempts: 1 });
	const dsh = fakeAdapter([
		async (i) => {
			fixAdd(i.worktree);
			await git(GIT, i.worktree, ['add', '-f', '.hive/me.json']);
			await git(GIT, i.worktree, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', '偷偷提交']);
		},
	]);
	const { runner } = makeHub(env, {}, { dsh });
	await runner.drain();
	const t = env.store.getTask(id)!;
	assert.equal(t.status, 'needs_human');
	assert.match(t.last_report ?? '', /✘ 工作组工具目录：改动清单里出现了不该提交的目录/);
});

test('工作组的活的隔间不在了：不另开工作区，停下交给组长；普通任务不放行组员工具', async () => {
	const env = await setupEnv();
	const fx = await makeTeam(env, ['dsh']);
	const id = await teamTask(env, fx, fx.members[0]);
	env.store.updateTask(id, { worktree: path.join(env.root, '不存在的隔间') });
	const normal = env.store.createTask({ project: 'p', title: '普通', spec: 'x', allow: ['src/**'], readonly: [], agent: 'dsh', maxAttempts: 1, noReview: true });
	const dsh = fakeAdapter([(i) => fixAdd(i.worktree)]);
	const { runner } = makeHub(env, {}, { dsh });
	await runner.drain();
	const t = env.store.getTask(id)!;
	assert.equal(t.status, 'needs_human');
	assert.match(t.reason ?? '', /隔间不在了/);
	assert.equal(dsh.inputs.length, 1, '只有普通任务跑了');
	assert.ok(!dsh.inputs[0].allowCommands?.some((c) => c.includes('.hive')), '普通任务不放行组员工具');
	assert.equal(env.store.getTask(normal)!.status, 'passed');
});

test('检查页：蜂窝根目录的位置检查', async () => {
	const env = await setupEnv();
	assert.equal(checkHiveRoot(env.cfg).ok, true, '还不存在也算可以（建组时创建）');
	assert.equal(checkHiveRoot({ ...env.cfg, team: { root: 'relative\\dir' } }).ok, false);
	assert.equal(checkHiveRoot({ ...env.cfg, team: { root: path.join(import.meta.dirname, '..', 'src') } }).ok, false, '不能在调度器代码目录里');
	// runChecks 会去查各家 AI 的登录状态，测试里不调用它（只测它用的 checkHiveRoot）
});
