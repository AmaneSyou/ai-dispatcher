// 第 5 步：收尾交接（架构第 21 节）、新组组长看到以前的交接、drop 分支确认后才删（先打 archive 标签）、
// 清理结束了的组的文件夹（进回收站，不永久删除）。
// 全部假代理、系统临时目录里新建的 git 仓库，不调用任何真实 AI、不碰真实仓库；回收站用假的函数，不碰系统回收站
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { mock } from 'node:test';
import { git } from '../src/git.ts';
import { handoffText, TeamApiError, teamCleanupApi, teamDropsApi, teamTrayNotes, teamView, wrapTeam } from '../src/team/api.ts';
import { createTeam } from '../src/team/create.ts';
import { teamLayout } from '../src/team/dirs.ts';
import { HANDOFF_DIR, handoffRel, MACHINE_MARK, PRIOR_MAX_CHARS, PRIOR_OLDER, priorHandoffs } from '../src/team/handoff.ts';
import { getTeam, membersOf, messagesOf, releasesOf, teamTasks } from '../src/team/store.ts';
import { archiveTagName, CleanupError, cleanupTeam, deleteDropBranches, listDropBranches } from '../src/team/team-cleanup.ts';
import type { Env, HiveRun } from './team-helpers.ts';
import { GIT, makeTeam, runHive, setupEnv } from './team-helpers.ts';
import { roleAdapter } from './team-3b-helpers.ts';
import { draft, fastTeam, leadRunner, planText, pump, until } from './team-lead-helpers.ts';

const C = ['-c', 'user.name=t', '-c', 'user.email=t@t'];
const Q = ['-c', 'core.quotepath=false'];
const write = (dir: string, rel: string, text: string) => {
	fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
	fs.writeFileSync(path.join(dir, rel), text);
};
const show = (env: Env, ref: string, file: string) => git(GIT, env.repo, [...Q, 'show', `${ref}:${file}`]).then((s) => s.replace(/\r\n/g, '\n'), () => '');
const branchSha = (env: Env, name: string) => git(GIT, env.repo, ['rev-parse', '-q', '--verify', `refs/heads/${name}`]).then((s) => s.trim(), () => '');
const tagSha = (env: Env, name: string) => git(GIT, env.repo, ['rev-parse', '-q', '--verify', `refs/tags/${name}^{commit}`]).then((s) => s.trim(), () => '');

async function fixMain(env: Env): Promise<void> {
	write(env.repo, 'src/add.js', 'export const add = (a, b) => a + b;\n');
	await git(GIT, env.repo, [...C, 'commit', '-am', '修好 add']);
}

// 直接往主干上放几份交接（测“新组看以前的交接”用）
async function putHandoffs(env: Env, docs: Record<number, string>): Promise<void> {
	for (const [n, text] of Object.entries(docs)) write(env.repo, `${HANDOFF_DIR}/${n}.md`, text);
	await git(GIT, env.repo, [...Q, 'add', '-A', '--', HANDOFF_DIR]);
	await git(GIT, env.repo, [...C, 'commit', '-m', '放几份交接']);
}

const LEAD_TEXT = `# 工作组交接：a 模块

## 做了什么
- 写好了 src/a.js（标记 LEAD-WROTE-THIS）

## 重要决定和理由
- a 只导出一个常量

## 踩过的坑和最后怎么解决
- 没有

## 没做完 / 以后可以做的
- b 模块

## 给下一个组长的建议
- DeepSeek 适合这种小活
`;

const isHandoffRound = (prompt: string) => /这一轮只做一件事：写收尾交接/.test(prompt);

// 一个组：组长第一轮拆一件“写 a 模块”，组员写好；收尾那一轮按 onHandoff 做
function scenario(env: Env, onHandoff: (i: { worktree: string; prompt: string }) => Promise<{ finalText: string }>) {
	const firstPrompts: string[] = [];
	const dsh = roleAdapter(
		env,
		'dsh',
		async (i) => {
			if (isHandoffRound(i.prompt)) return onHandoff(i);
			// 第一轮（拆活）
			if (i.prompt.includes('当前目录是项目代码的一个独立副本')) {
				firstPrompts.push(i.prompt);
				return { finalText: planText([{ title: '写 a 模块', spec: '新建 src/a.js', allow: ['src/a.js'], to: 1, why: '要用' }]) };
			}
			return { finalText: '看过了' };
		},
		{ '写 a 模块': [(i) => (write(i.worktree, 'src/a.js', 'export const a = 1;\n'), { finalText: '写好了 a' })] },
	);
	return { dsh, firstPrompts };
}

async function runToDone(env: Env, dsh: ReturnType<typeof roleAdapter>, title: string): Promise<number> {
	const { runner, logs } = leadRunner(env, { dsh });
	const { teamId } = await createTeam(env.cfg, env.store, { project: 'p', title, goal: '把 a 做好', leader: { agent: 'dsh' }, members: [{ agent: 'dsh' }], review: false });
	const items = () => teamTasks(env.store, teamId).filter((t) => t.kind !== 'team-lead');
	const dbg = () => `\n${logs.slice(-30).join('\n')}\n${JSON.stringify(items().map((t) => [t.id, t.title, t.status, t.reason]))}\n${JSON.stringify(getTeam(env.store, teamId))}\n${messagesOf(env.store, teamId).slice(-12).map((m) => `${m.kind}/${m.state}: ${m.plain}`).join('\n')}`;
	const stop = pump(runner);
	try {
		await until(() => items().length === 1 && items().every((t) => t.status === 'merged'), `活合进工作组分支${dbg()}`, 120_000);
		wrapTeam(env.cfg, env.store, teamId);
		await until(() => getTeam(env.store, teamId)!.status === 'done', `组完成${dbg()}`, 180_000);
	} finally {
		stop();
		await runner.stop();
	}
	return teamId;
}

test('收尾交接端到端：全部合进工作组分支 → 收尾 → 组长交交接 → 进主干 docs/工作组交接/<编号>.md、共享区有副本、组完成；组长顺手改的别的文件被丢掉', async () => {
	const env = await setupEnv();
	fastTeam(env, { mainMinGapMinutes: 0 });
	await fixMain(env);
	let handoffOut: HiveRun | null = null;
	let leaderDir = '';
	const { dsh } = scenario(env, async (i) => {
		leaderDir = i.worktree;
		// 顺手改了别的文件：不该进任何分支
		write(i.worktree, 'src/evil.js', 'export const evil = 1;\n');
		const f = draft(i.worktree, '交接.md', LEAD_TEXT);
		handoffOut = await runHive(i.worktree, ['handoff', '--file', f], null);
		return { finalText: '交好了' };
	});
	const teamId = await runToDone(env, dsh, '交接');
	const team = getTeam(env.store, teamId)!;
	assert.equal(handoffOut?.code, 0, handoffOut?.out);
	assert.ok(dsh.leaderInputs.some((i) => isHandoffRound(i.prompt)), '组长被叫醒写交接');
	const rel = handoffRel(teamId);
	assert.equal(rel, `docs/工作组交接/${teamId}.md`);
	// 主干上有交接（组长写的那份，原样）
	const onMain = await show(env, 'main', rel);
	assert.match(onMain, /LEAD-WROTE-THIS/);
	assert.doesNotMatch(onMain, new RegExp(MACHINE_MARK.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
	assert.equal(await show(env, 'main', 'src/a.js'), 'export const a = 1;\n', '活本身也合进了主干');
	// 共享区副本
	assert.equal(team.handoff_path, teamLayout(team.dir).handoff);
	assert.ok(fs.existsSync(team.handoff_path!));
	assert.equal(fs.readFileSync(team.handoff_path!, 'utf8'), onMain);
	assert.match(handoffText(env.store, teamId).text, /LEAD-WROTE-THIS/);
	// 组长顺手改的文件：主干、工作组分支都没有，组长目录里也被丢掉了
	assert.equal(await show(env, 'main', 'src/evil.js'), '');
	assert.equal(await show(env, team.team_branch, 'src/evil.js'), '');
	assert.ok(leaderDir && !fs.existsSync(path.join(leaderDir, 'src', 'evil.js')), '组长目录里的改动丢掉了');
	// 交接那个提交只动了交接这一个文件
	const hsha = (await git(GIT, env.repo, [...Q, 'log', '-1', '--format=%H', team.team_branch, '--', rel])).trim();
	const files = (await git(GIT, env.repo, [...Q, 'show', '--name-only', '--format=', hsha])).split('\n').map((x) => x.trim()).filter(Boolean);
	assert.deepEqual(files, [rel]);
	// 组完成：通知你（托盘也弹），合主干那一版是“收尾时调度器”要求的
	assert.equal(team.status, 'done');
	assert.ok(team.finished_at);
	const rels = releasesOf(env.store, teamId);
	assert.equal(rels.at(-1)?.state, 'done');
	assert.equal(rels.at(-1)?.requested_by, 'handoff');
	const msgs = messagesOf(env.store, teamId);
	assert.ok(msgs.some((m) => m.kind === 'lead_handoff'), '组长交的交接记了下来');
	assert.ok(msgs.some((m) => m.kind === 'notice_user' && m.data?.tray === '工作组完成了'));
	assert.ok(teamTrayNotes(env.store).some((n) => n.team === teamId && /工作组完成了/.test(n.title)));
	const v = teamView(env.store, teamId, 0, env.cfg);
	assert.equal(v.handoff.exists, true);
	assert.equal(v.handoff.rel, rel);
	assert.equal(v.budget.card, null, '结束的组不显示预算卡片');
	// 组员座位都停了；组长那件不再排队
	assert.ok(membersOf(env.store, teamId).every((m) => m.state === 'stopped'));
	assert.notEqual(env.store.getTask(team.leader_task_id!)?.status, 'queued');
});

test('组长没写交接 → 调度器写机器版；同项目第二组组长第一轮提示词里有前一组的交接', async () => {
	const env = await setupEnv();
	fastTeam(env, { mainMinGapMinutes: 0 });
	await fixMain(env);
	const { dsh, firstPrompts } = scenario(env, async () => ({ finalText: '不想写' }));
	const first = await runToDone(env, dsh, '没写交接');
	const onMain = await show(env, 'main', handoffRel(first));
	assert.ok(onMain.includes(MACHINE_MARK), onMain);
	assert.match(onMain, /## 做了什么\n- #\d+「写 a 模块」（合进了工作组分支）/);
	assert.match(onMain, /## 没做完 \/ 以后可以做的/);
	assert.ok(messagesOf(env.store, first).some((m) => /调度器按记录整理的/.test(m.plain)));
	const n0 = firstPrompts.length;
	// 第二组：组长第一轮就看到第一组的交接
	const { runner } = leadRunner(env, { dsh });
	const { teamId: second } = await createTeam(env.cfg, env.store, { project: 'p', title: '第二组', goal: '接着做 b', leader: { agent: 'dsh' }, members: [{ agent: 'dsh' }], review: false });
	const stop = pump(runner);
	try {
		await until(() => firstPrompts.length > n0, '第二组组长第一轮', 60_000);
	} finally {
		stop();
		await runner.stop();
	}
	const p = firstPrompts[n0];
	assert.match(p, /<<<交接开始>>>/);
	assert.match(p, new RegExp(`工作组 #${first} 的交接（全文）`));
	assert.ok(p.includes(MACHINE_MARK));
	assert.ok(messagesOf(env.store, second).some((m) => m.data?.prior === 1 && /看了前 1 个组的交接/.test(m.plain)));
});

test('以前的交接三份以上：最近 2 份全文，更早的只给“没做完”；太长按顺序降级（更早的只给标题 → 最近 2 份截短），都不超过上限', async () => {
	const env = await setupEnv();
	const fx = await makeTeam(env, ['dsh']);
	const doc = (n: number, pad = 0) => `# 工作组 #${n} 交接：第 ${n} 组\n\n## 做了什么\n- DONE-${n}${'。'.repeat(pad)}\n\n## 没做完 / 以后可以做的\n- LEFT-${n}\n\n## 给下一个组长的建议\n- TIP-${n}\n`;
	await putHandoffs(env, { 101: doc(101), 102: doc(102), 103: doc(103), 104: doc(104) });
	const team = getTeam(env.store, fx.teamId)!;
	const p = (await priorHandoffs(env.cfg, env.store, team))!;
	assert.deepEqual(p.teams, [104, 103], '全文给最近的 2 份');
	for (const n of [104, 103]) for (const k of ['DONE', 'LEFT', 'TIP']) assert.ok(p.text.includes(`${k}-${n}`), `${k}-${n}`);
	for (const n of [102, 101]) {
		assert.ok(p.text.includes(`LEFT-${n}`), `更早的 #${n} 给“没做完”`);
		assert.ok(!p.text.includes(`DONE-${n}`) && !p.text.includes(`TIP-${n}`), `更早的 #${n} 只给“没做完”`);
	}
	assert.ok(p.text.length <= PRIOR_MAX_CHARS);
	// 第 5 步修正（挑错 正确性 7）：以前一超上限就整体退成标题清单，最近 2 份全文也没了；改成按顺序降级
	// 降级 2：最近 2 份放得下全文、更早的“没做完”放不下 → 更早的只给标题，最近 2 份仍是全文
	const longLeft = (n: number) => `# 工作组 #${n} 交接：第 ${n} 组\n\n## 做了什么\n- DONE-${n}\n\n## 没做完 / 以后可以做的\n- LEFT-${n}${'、'.repeat(900)}\n`;
	await putHandoffs(env, { 101: longLeft(101), 102: longLeft(102), 103: doc(103, 3400), 104: doc(104, 3400) });
	const q2 = (await priorHandoffs(env.cfg, env.store, team))!;
	assert.ok(q2.text.length <= PRIOR_MAX_CHARS, String(q2.text.length));
	assert.deepEqual(q2.teams, [104, 103]);
	for (const n of [104, 103]) for (const k of ['DONE', 'LEFT', 'TIP']) assert.ok(q2.text.includes(`${k}-${n}`), `降级 2 仍有 ${k}-${n} 全文`);
	assert.match(q2.text, /### 工作组 #104 的交接（全文）/);
	assert.match(q2.text, /### 更早的交接（只列标题）/);
	for (const n of [101, 102]) {
		assert.match(q2.text, new RegExp(`- ${n}\\.md：工作组 #${n} 交接`));
		assert.ok(!q2.text.includes(`LEFT-${n}`), `降级 2 不给 #${n} 的“没做完”`);
	}
	// 降级 3：最近 2 份全文也放不下 → 两份按比例截短（留开头和“没做完”一节），不再整体退成标题清单
	await putHandoffs(env, { 101: doc(101), 102: doc(102), 103: doc(103, 5000), 104: doc(104, 5000) });
	const q = (await priorHandoffs(env.cfg, env.store, team))!;
	assert.ok(q.text.length <= PRIOR_MAX_CHARS, String(q.text.length));
	assert.deepEqual(q.teams, [104, 103], '截短了也算给了这两份');
	for (const n of [104, 103]) {
		assert.match(q.text, new RegExp(`### 工作组 #${n} 的交接（太长，截短了）`));
		assert.ok(q.text.includes(`DONE-${n}`), `#${n} 留了开头`);
		assert.ok(q.text.includes(`LEFT-${n}`), `#${n} 留了“没做完”一节`);
		assert.ok(q.text.includes(`全文在主干的 docs/工作组交接/${n}.md`), `#${n} 写了全文在哪`);
	}
	for (const n of [101, 102]) assert.match(q.text, new RegExp(`- ${n}\\.md：工作组 #${n} 交接`));
	// 份数很多：更早的最多列 PRIOR_OLDER 份，再早的只说还有几份
	const many: Record<number, string> = {};
	for (let n = 201; n <= 230; n++) many[n] = doc(n);
	await putHandoffs(env, many);
	const m = (await priorHandoffs(env.cfg, env.store, team))!;
	assert.ok(m.text.length <= PRIOR_MAX_CHARS, String(m.text.length));
	assert.deepEqual(m.teams, [230, 229]);
	assert.match(m.text, new RegExp(`再早的还有 ${30 + 4 - 2 - PRIOR_OLDER} 份`));
	// 自己这组的交接不算“以前的”
	await putHandoffs(env, { [fx.teamId]: doc(fx.teamId) });
	const r = (await priorHandoffs(env.cfg, env.store, team))!;
	assert.ok(!r.teams.includes(fx.teamId));
});

test('drop 分支：不确认不删；确认后只删这个组的 drop-…，删之前打 archive 标签，删了也能用标签找回', async () => {
	const env = await setupEnv();
	const fx = await makeTeam(env, ['dsh'], { status: 'running' });
	const id = fx.teamId;
	const base = (await git(GIT, env.repo, ['rev-parse', 'main'])).trim();
	// 半成品提交（drop 分支指向它）
	const d1 = fx.members[0].dir;
	await git(GIT, d1, ['checkout', '--detach', fx.branch]);
	write(d1, 'src/half.js', 'export const half = 1;\n');
	await git(GIT, d1, ['add', '-A']);
	await git(GIT, d1, [...C, 'commit', '-m', '[未完成] 半成品']);
	const halfSha = (await git(GIT, d1, ['rev-parse', 'HEAD'])).trim();
	await git(GIT, env.repo, ['branch', `team/${id}/drop-t5-1`, halfSha]);
	await git(GIT, env.repo, ['branch', `team/${id}/drop-x`, base]);
	await git(GIT, env.repo, ['branch', `team/${id + 1}/drop-y`, base]);
	const team = () => getTeam(env.store, id)!;
	assert.deepEqual(listDropBranches(env.cfg, team()).sort(), [`team/${id}/drop-t5-1`, `team/${id}/drop-x`]);
	// 组还在干活：不让删
	await assert.rejects(deleteDropBranches(env.cfg, env.store, id, [`team/${id}/drop-x`], true), CleanupError);
	env.store.db.prepare(`update teams set status = 'done' where id = ?`).run(id);
	// 不确认：什么都不删
	await assert.rejects(deleteDropBranches(env.cfg, env.store, id, [`team/${id}/drop-t5-1`], false), /确认/);
	await assert.rejects(teamDropsApi(env.cfg, env.store, id, { branches: [`team/${id}/drop-t5-1`] }), (e: unknown) => e instanceof TeamApiError && e.status === 400);
	assert.equal(await branchSha(env, `team/${id}/drop-t5-1`), halfSha);
	// 确认：只删这个组的 drop 分支；别的名字一律不删
	const r = await teamDropsApi(env.cfg, env.store, id, { branches: [`team/${id}/drop-t5-1`, `team/${id}/m1`, `team/${id + 1}/drop-y`, `team/${id}/drop-../x`], confirm: true });
	assert.deepEqual(r.deleted, [`team/${id}/drop-t5-1`]);
	assert.equal(r.refused.length, 3);
	assert.equal(await branchSha(env, `team/${id}/drop-t5-1`), '');
	assert.ok(await branchSha(env, `team/${id}/m1`), '组员分支没删');
	assert.ok(await branchSha(env, `team/${id + 1}/drop-y`), '别的组的 drop 分支没删');
	assert.ok(await branchSha(env, `team/${id}/drop-x`), '没勾选的没删');
	const tag = archiveTagName(id, `team/${id}/drop-t5-1`);
	assert.equal(tag, `archive/team-${id}/drop-t5-1`);
	assert.equal(await tagSha(env, tag), halfSha, '删之前打了 archive 标签');
	// 用标签找回来
	await git(GIT, env.repo, ['branch', `team/${id}/drop-t5-1`, tag]);
	assert.equal(await branchSha(env, `team/${id}/drop-t5-1`), halfSha);
	assert.equal(await show(env, `team/${id}/drop-t5-1`, 'src/half.js'), 'export const half = 1;\n');
	assert.ok(messagesOf(env.store, id).some((m) => /【分支】用户删了 1 个 drop 分支/.test(m.plain)));
	// 同名标签被别的提交占着：换个名字打，不覆盖
	await git(GIT, env.repo, ['branch', '-f', `team/${id}/drop-t5-1`, base]);
	const r2 = await deleteDropBranches(env.cfg, env.store, id, [`team/${id}/drop-t5-1`], true);
	assert.equal(r2.deleted.length, 1);
	assert.notEqual(r2.deleted[0].tag, tag);
	assert.equal(await tagSha(env, tag), halfSha, '原来的标签没被改');
	assert.equal(await tagSha(env, r2.deleted[0].tag), base);
});

test('清理：组没结束被拒；不确认被拒；确认后文件夹交给回收站函数（没有用 rmSync 永久删除），分支、标签、共享区不动', async () => {
	const env = await setupEnv();
	const fx = await makeTeam(env, ['dsh', 'dsh'], { status: 'running' });
	const id = fx.teamId;
	const recycled: string[] = [];
	const bin = path.join(env.root, '假回收站');
	fs.mkdirSync(bin);
	// 假回收站：把文件夹挪进临时目录里的“回收站”（和真的回收站一样，原来的位置就没有了）
	const recycle = (dir: string) => {
		recycled.push(dir);
		fs.renameSync(dir, path.join(bin, `${recycled.length}-${path.basename(dir)}`));
	};
	await assert.rejects(teamCleanupApi(env.cfg, env.store, id, { confirm: true }, recycle), (e: unknown) => e instanceof TeamApiError && e.status === 400 && /还没结束/.test(e.message));
	assert.equal(recycled.length, 0);
	assert.equal(teamView(env.store, id, 0, env.cfg).canCleanup, false, '没结束不显示清理按钮');
	env.store.db.prepare(`update teams set status = 'done' where id = ?`).run(id);
	await assert.rejects(teamCleanupApi(env.cfg, env.store, id, {}, recycle), (e: unknown) => e instanceof TeamApiError && e.status === 400 && /确认/.test(e.message));
	const v = teamView(env.store, id, 0, env.cfg);
	assert.equal(v.canCleanup, true);
	const dirs = membersOf(env.store, id).map((m) => m.dir);
	for (const d of dirs) assert.ok(v.cleanupDirs.includes(d), d);
	const shared = teamLayout(fx.teamDir).shared;
	const rm = mock.method(fs, 'rmSync');
	let r: Awaited<ReturnType<typeof teamCleanupApi>>;
	try {
		r = await teamCleanupApi(env.cfg, env.store, id, { confirm: true }, recycle);
	} finally {
		const calls = rm.mock.calls.map((c) => path.resolve(String(c.arguments[0])).toLowerCase());
		rm.mock.restore();
		for (const d of dirs) {
			const k = path.resolve(d).toLowerCase();
			assert.ok(!calls.some((c) => c === k || c.startsWith(`${k}${path.sep}`)), `没有用 rmSync 删 ${d}`);
		}
	}
	assert.deepEqual([...r.recycled].sort(), [...dirs].sort());
	assert.deepEqual(recycled.sort(), [...dirs].sort(), '每个文件夹都交给了回收站函数');
	for (const d of dirs) assert.ok(!fs.existsSync(d));
	// 仓库里的副本登记清掉了（prune），分支还在
	const wt = await git(GIT, env.repo, [...Q, 'worktree', 'list', '--porcelain']);
	for (const d of dirs) assert.ok(!wt.includes(path.basename(d)), `${d} 的登记清掉了`);
	assert.ok(await branchSha(env, fx.branch), '工作组分支还在');
	assert.ok(await branchSha(env, `team/${id}/m1`), '组员分支还在');
	assert.ok(fs.existsSync(shared), '共享区没动');
	assert.ok(messagesOf(env.store, id).some((m) => /【清理】/.test(m.plain) && /放进了回收站/.test(m.plain)));
	// 再点一次：没有要清理的了
	assert.equal(teamView(env.store, id, 0, env.cfg).canCleanup, false);
	const again = await cleanupTeam(env.cfg, env.store, id, { recycle });
	assert.equal(again.recycled.length, 0);
	assert.match(again.message, /已经清理过了/);
});
