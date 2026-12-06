// 第 3b 步：合进项目主干（复检、打标签、打包备份）、一键退回、重启恢复、你检出主干时不覆盖、上限只拦组长、
// git 出错自动再试 / 交给你。全部假代理、系统临时目录里新建的 git 仓库，不调用任何真实 AI、不碰真实仓库
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { CODE_ROOT, workPaths } from '../src/config.ts';
import { Store } from '../src/db.ts';
import { git } from '../src/git.ts';
import { requestMergeMain, requestResult, requestRollback, resumeTeam } from '../src/team/api.ts';
import type { PoolItem } from '../src/team/create.ts';
import { createTeam, insertPoolItems } from '../src/team/create.ts';
import { teamLayout } from '../src/team/dirs.ts';
import { dropBranches, mergeMain, recoverReleases, releaseTestHooks, rollbackRelease, SimulatedCrash, tagName } from '../src/team/main-merge.ts';
import { recoverTeams } from '../src/team/recover.ts';
import { getTeam, insertMessage, issuesOf, messagesOf, releasesOf, teamTasks, tx } from '../src/team/store.ts';
import type { Env, HiveRun, TeamFixture } from './team-helpers.ts';
import { GIT, makeTeam, runHive, setupEnv, trackTemp } from './team-helpers.ts';
import { roleAdapter } from './team-3b-helpers.ts';
import { fastTeam, leadRunner, planText, pump, until } from './team-lead-helpers.ts';

const C = ['-c', 'user.name=t', '-c', 'user.email=t@t'];
const at = () => new Date().toISOString();
const write = (dir: string, rel: string, text: string) => {
	fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
	fs.writeFileSync(path.join(dir, rel), text);
};
const sha = (env: Env, ref: string) => git(GIT, env.repo, ['rev-parse', ref]).then((s) => s.trim());
const show = (env: Env, ref: string, file: string) => git(GIT, env.repo, ['show', `${ref}:${file}`]).then((s) => s.trim(), () => '');
const tagSha = (env: Env, name: string) => git(GIT, env.repo, ['rev-parse', '-q', '--verify', `refs/tags/${name}^{commit}`]).then((s) => s.trim(), () => '');
const branchSha = (env: Env, name: string) => git(GIT, env.repo, ['rev-parse', '-q', '--verify', `refs/heads/${name}`]).then((s) => s.trim(), () => '');
const isAncestor = (env: Env, a: string, b: string) => git(GIT, env.repo, ['merge-base', '--is-ancestor', a, b]).then(() => true, () => false);
const fileHash = (f: string) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

// 项目主干先修好 add（不然单元测试本来就过不了）
async function fixMain(env: Env): Promise<void> {
	write(env.repo, 'src/add.js', 'export const add = (a, b) => a + b;\n');
	await git(GIT, env.repo, [...C, 'commit', '-am', '修好 add']);
}

// 直接往工作组分支上加一个提交（借 1 号的隔间，用完回到分离 HEAD）
async function teamCommit(env: Env, fx: TeamFixture, files: Record<string, string | null>, msg: string): Promise<string> {
	const dir = fx.members[0].dir;
	await git(GIT, dir, ['checkout', '--detach', fx.branch]);
	for (const [f, c] of Object.entries(files)) {
		if (c === null) fs.rmSync(path.join(dir, f), { force: true });
		else write(dir, f, c);
	}
	await git(GIT, dir, ['add', '-A', '--', ...Object.keys(files)]);
	await git(GIT, dir, [...C, 'commit', '-m', msg]);
	const s = (await git(GIT, dir, ['rev-parse', 'HEAD'])).trim();
	await git(GIT, env.repo, ['update-ref', `refs/heads/${fx.branch}`, s]);
	return s;
}

const item = (over: Partial<PoolItem> = {}): PoolItem => ({ title: '一件活', spec: 's', allow: ['src/**'], to: 1, agent: null, model: null, effort: null, depends_on: [], why: '', first: false, ...over });
const addItems = (env: Env, teamId: number, items: PoolItem[]) => tx(env.store, () => insertPoolItems(env.cfg, env.store, getTeam(env.store, teamId)!, items, 'leader', at()));

// 叫醒组长（测试里用：往它的待办里放一条急事）
const poke = (env: Env, teamId: number, text = '【测试】请看一下') => insertMessage(env.store, teamId, { src: 'dispatcher', dst: 'leader', kind: 'error', state: 'new', plain: text, created_at: at() });

const tarExe = ['C:\\Windows\\System32\\tar.exe'].find((f) => fs.existsSync(f)) ?? null;

test('端到端：两家组员做完 → 组长 merge-main（临时副本复检、before / after 标签、备份\\v1.zip = 合并后的代码）→ 你合第 2 版 → 你退回：主干回到 v1，v2 的提交和标签都在；继续后组长收到退回通知', async () => {
	const env = await setupEnv();
	env.cfg.agents.claude = { enabled: true, concurrency: 1, maxAttempts: 2, timeoutMinutes: 1 };
	fastTeam(env, { mainMinGapMinutes: 0 });
	await fixMain(env);
	let wantMerge = false;
	let mergeOut: HiveRun | null = null;
	const dsh = roleAdapter(
		env,
		'dsh',
		async (i, n) => {
			if (n === 1)
				return {
					finalText: planText([
						{ title: '写 a 模块', spec: '新建 src/a.js', allow: ['src/a.js'], to: 1, why: '后面要用' },
						{ title: '写 d 模块', spec: '新建 src/d.js', allow: ['src/d.js'], to: 2, why: '后面要用' },
					]),
				};
			if (wantMerge && !mergeOut) mergeOut = await runHive(i.worktree, ['merge-main', '第一版：a 和 d'], null);
			return { finalText: '看过了' };
		},
		{
			'写 a 模块': [(i) => (write(i.worktree, 'src/a.js', 'export const a = 1;\n'), { finalText: '写好了 a' })],
			'写 e 模块': [(i) => (write(i.worktree, 'src/e.js', 'export const e = 5;\n'), { finalText: '写好了 e' })],
		},
	);
	const claude = roleAdapter(env, 'claude', null, { '写 d 模块': [(i) => (write(i.worktree, 'src/d.js', 'export const d = 4;\n'), { finalText: '写好了 d' })] });
	const { runner, logs } = leadRunner(env, { dsh, claude });
	const { teamId } = await createTeam(env.cfg, env.store, { project: 'p', title: '合主干', goal: '把 a d e 做好并合进主干', leader: { agent: 'dsh' }, members: [{ agent: 'dsh' }, { agent: 'claude' }], review: false });
	const team = getTeam(env.store, teamId)!;
	const items = () => teamTasks(env.store, teamId).filter((t) => t.kind !== 'team-lead');
	const rel = (n: number) => releasesOf(env.store, teamId).find((r) => r.n === n);
	const dbg = () => `\n${logs.slice(-30).join('\n')}\n${JSON.stringify(items().map((t) => [t.id, t.title, t.status, t.reason]))}\n${JSON.stringify(releasesOf(env.store, teamId))}`;
	const main0 = await sha(env, 'main');
	const stop = pump(runner);
	let v1Tree = '';
	try {
		await until(() => items().length === 2 && items().every((t) => t.status === 'merged'), `两件都合进工作组分支${dbg()}`, 90_000);
		assert.equal(await sha(env, 'main'), main0, '合进工作组分支不动主干');
		// 组长被叫醒后自己决定合主干（不等你）
		wantMerge = true;
		poke(env, teamId);
		await until(() => rel(1)?.state === 'done', `第 1 版合进主干${dbg()}`, 120_000);
		assert.equal(mergeOut?.code, 0, mergeOut?.out);
		assert.match(String(mergeOut?.out), /临时副本/);
		const r1 = rel(1)!;
		assert.equal(r1.requested_by, 'leader');
		assert.equal(r1.before_sha, main0);
		assert.deepEqual([...r1.tasks].sort(), items().map((t) => t.id).sort(), '这一版包含的两件活');
		// 主干前进到合并提交：第一个父提交是原来的主干，第二个是工作组分支
		assert.equal(await sha(env, 'main'), r1.merge_sha);
		assert.equal(await sha(env, 'main^1'), main0);
		assert.equal(await sha(env, 'main^2'), r1.team_sha);
		assert.equal(await show(env, 'main', 'src/a.js'), 'export const a = 1;');
		assert.equal(await show(env, 'main', 'src/d.js'), 'export const d = 4;');
		// 标签
		assert.equal(await tagSha(env, tagName(teamId, 1, 'before')), main0);
		assert.equal(await tagSha(env, tagName(teamId, 1, 'after')), r1.merge_sha);
		// 备份：zip 和用 git archive 打的同一个提交逐字节相同；json 记着哈希、提交号、标签
		const bk = teamLayout(team.dir).backup;
		const zip = path.join(bk, 'v1.zip');
		assert.ok(fs.existsSync(zip), 'v1.zip 在');
		assert.ok(!fs.existsSync(`${zip}.part`), '没有留下 .part');
		const ref = path.join(env.root, 'ref-v1.zip');
		await git(GIT, env.repo, ['archive', '--format=zip', '-o', ref, r1.merge_sha!]);
		assert.equal(fileHash(zip), fileHash(ref), 'zip 内容就是合并后的代码');
		assert.equal(r1.zip_sha256, fileHash(zip));
		const info = JSON.parse(fs.readFileSync(path.join(bk, 'v1.json'), 'utf8'));
		assert.equal(info.merge_sha, r1.merge_sha);
		assert.equal(info.before_sha, main0);
		assert.equal(info.sha256, fileHash(zip));
		assert.deepEqual(info.tags, { before: tagName(teamId, 1, 'before'), after: tagName(teamId, 1, 'after') });
		if (tarExe) {
			const out = path.join(env.root, '解开 v1');
			fs.mkdirSync(out);
			const x = spawnSync(tarExe, ['-xf', zip, '-C', out], { encoding: 'utf8' });
			assert.equal(x.status, 0, x.stderr);
			// git archive 按本机的换行设置输出（Windows 上可能是 CRLF），只比内容
			const txt = (f: string) => fs.readFileSync(path.join(out, 'src', f), 'utf8').replace(/\r\n/g, '\n');
			assert.equal(txt('a.js'), 'export const a = 1;\n');
			assert.equal(txt('d.js'), 'export const d = 4;\n');
		}
		// 组员、你都收到了合主干的消息
		const msgs = messagesOf(env.store, teamId);
		assert.ok(msgs.some((m) => m.kind === 'merge_main' && m.dst === 'all' && /第 1 版合进了项目主干/.test(m.plain)));
		assert.ok(msgs.some((m) => m.kind === 'notice_user' && m.dst === 'user' && /第 1 版合进了项目主干/.test(m.plain)));
		// 每件活自己的分支：已经合进去、没被检出的用 git branch -d 删掉了
		const wtList = await git(GIT, env.repo, ['worktree', 'list', '--porcelain']);
		for (const t of items()) {
			const b = `team/${teamId}/t${t.id}`;
			if (await branchSha(env, b)) assert.match(wtList, new RegExp(`branch refs/heads/${b.replace(/\//g, '\\/')}\\b`), `${b} 还在，只能是因为正被检出着`);
		}
		v1Tree = await sha(env, 'main^{tree}');

		// 第 2 版：再做一件，你自己合
		addItems(env, teamId, [item({ title: '写 e 模块', allow: ['src/e.js'], to: 1 })]);
		await until(() => items().length === 3 && items().every((t) => t.status === 'merged'), `第三件合进工作组分支${dbg()}`, 90_000);
		const q = requestMergeMain(env.store, teamId, '第二版：加上 e');
		await until(() => requestResult(env.store, q.id).done, `你要求的合主干做完${dbg()}`, 120_000);
		const res2 = requestResult(env.store, q.id);
		assert.ok(res2.ok, JSON.stringify(res2));
		const r2 = rel(2)!;
		assert.equal(r2.state, 'done');
		assert.equal(r2.requested_by, 'user');
		assert.equal(r2.before_sha, r1.merge_sha);
		assert.equal(await sha(env, 'main'), r2.merge_sha);
		assert.equal(await show(env, 'main', 'src/e.js'), 'export const e = 5;');
		assert.ok(fs.existsSync(path.join(bk, 'v2.zip')));

		// 你退回：先打标签记下现在的主干，再加反向提交
		const b = requestRollback(env.store, teamId, false);
		await until(() => requestResult(env.store, b.id).done, `退回做完${dbg()}`, 120_000);
		const rb = requestResult(env.store, b.id);
		assert.ok(rb.ok, JSON.stringify(rb));
	} finally {
		stop();
		await runner.stop();
	}
	const r1 = rel(1)!;
	const r2 = rel(2)!;
	assert.equal(r2.state, 'rolled_back');
	assert.equal(r1.state, 'done', '只退最近一版');
	assert.equal(await sha(env, 'main^{tree}'), v1Tree, '主干内容回到了 v1');
	assert.equal(await show(env, 'main', 'src/e.js'), '');
	assert.equal(await show(env, 'main', 'src/a.js'), 'export const a = 1;');
	// 不删提交、不改写历史：v2 的合并提交还在主干的历史里，反向提交是新加的
	assert.ok(await isAncestor(env, r2.merge_sha!, 'main'), 'v2 的合并提交还在');
	assert.equal(await sha(env, 'main^1'), r2.merge_sha, '反向提交直接接在 v2 后面');
	assert.equal(await sha(env, 'main'), r2.revert_sha);
	assert.equal(r2.rollback_from, r2.merge_sha);
	for (const k of ['before', 'after']) assert.ok(await tagSha(env, tagName(teamId, 2, k)), `v2 的 ${k} 标签还在`);
	assert.equal(await tagSha(env, tagName(teamId, 2, 'pre-rollback')), r2.merge_sha, '退回前先打了标签记下当时的主干');
	assert.equal(await tagSha(env, tagName(teamId, 2, 'reverted')), r2.revert_sha);
	assert.ok(fs.existsSync(path.join(teamLayout(team.dir).backup, 'v2.zip')), '备份不删');
	// 组暂停；你收到通知；组长有一条待看的“退回”
	assert.equal(getTeam(env.store, teamId)!.status, 'paused');
	const msgs = messagesOf(env.store, teamId);
	assert.ok(msgs.some((m) => m.dst === 'user' && m.kind === 'notice_user' && /退回了工作组的第 2 版/.test(m.plain)));
	assert.ok(msgs.some((m) => m.dst === 'leader' && m.kind === 'rollback' && m.state === 'new'));

	// 继续：组长被叫醒时看到退回
	const n0 = dsh.leaderInputs.length;
	resumeTeam(env.store, teamId);
	const { runner: r2nd } = leadRunner(env, { dsh, claude });
	const stop2 = pump(r2nd);
	try {
		await until(() => dsh.leaderInputs.length > n0, '继续后组长被叫醒', 60_000);
	} finally {
		stop2();
		await r2nd.stop();
	}
	assert.match(dsh.leaderInputs[n0].prompt, /退回/);
});

test('退回：退回后验收没过要你确认（不确认主干不动、不留保存标签）；退回后再合先“撤销那次退回”，再退回时连同撤销一起退；没东西可合 / 没版本可退', async () => {
	const env = await setupEnv();
	fastTeam(env);
	// 主干的 add 是坏的（单元测试过不了），工作组把它修好
	const fx = await makeTeam(env, ['dsh']);
	const main0 = await sha(env, 'main');
	const tree0 = await sha(env, 'main^{tree}');
	assert.equal((await mergeMain(env.cfg, env.store, fx.teamId, { by: 'leader', note: null })).code, 'NOTHING', '工作组分支还没有新东西');
	assert.equal((await rollbackRelease(env.cfg, env.store, fx.teamId, { confirm: false })).code, 'NOTHING', '还没合过，没版本可退');
	await teamCommit(env, fx, { 'src/add.js': 'export const add = (a, b) => a + b;\n' }, '修好 add');
	const r1 = await mergeMain(env.cfg, env.store, fx.teamId, { by: 'leader', note: '修好 add' });
	assert.ok(r1.ok, r1.text);
	const v1 = r1.release!;
	assert.equal(await sha(env, 'main'), v1.merge_sha);
	// 退回会让单元测试重新失败：不确认就不退
	const no = await rollbackRelease(env.cfg, env.store, fx.teamId, { confirm: false });
	assert.equal(no.code, 'CONFIRM', no.text);
	assert.match(no.text, /--confirm/);
	assert.match(String(no.report), /单元测试/);
	assert.equal(await sha(env, 'main'), v1.merge_sha, '主干没动');
	assert.equal(await tagSha(env, tagName(fx.teamId, 1, 'pre-rollback')), '', '没退就不留保存标签');
	assert.equal(releasesOf(env.store, fx.teamId)[0].state, 'done');
	const yes = await rollbackRelease(env.cfg, env.store, fx.teamId, { confirm: true });
	assert.ok(yes.ok, yes.text);
	assert.equal(await sha(env, 'main^{tree}'), tree0, '回到合之前的内容');
	assert.equal(await sha(env, 'main^1'), v1.merge_sha, '反向提交，不改写历史');
	assert.equal(getTeam(env.store, fx.teamId)!.status, 'paused');
	assert.equal((await rollbackRelease(env.cfg, env.store, fx.teamId, { confirm: true })).code, 'NOTHING', '退过的不再退');
	// 再加一件，合第 2 版：先撤销那次退回（add 又是好的），再合新的 e
	await teamCommit(env, fx, { 'src/e.js': 'export const e = 5;\n' }, '加 e');
	const r2 = await mergeMain(env.cfg, env.store, fx.teamId, { by: 'user', note: '第二版' });
	assert.ok(r2.ok, r2.text);
	const v2 = r2.release!;
	assert.match(await show(env, 'main', 'src/add.js'), /a \+ b/, '撤销了那次退回');
	assert.equal(await show(env, 'main', 'src/e.js'), 'export const e = 5;');
	assert.notEqual(await sha(env, `${v2.merge_sha}^1`), v2.before_sha, '合并提交前面是“撤销退回”的提交');
	// 第 2 版也退回：合并和“撤销退回”一起退，主干回到第 2 版合之前（= 刚退回 v1 后）的内容
	const v2Before = await sha(env, `${v2.before_sha}^{tree}`);
	const y2 = await rollbackRelease(env.cfg, env.store, fx.teamId, { confirm: true });
	assert.ok(y2.ok, y2.text);
	assert.equal(await sha(env, 'main^{tree}'), v2Before);
	assert.equal(await show(env, 'main', 'src/e.js'), '');
	assert.doesNotMatch(await show(env, 'main', 'src/add.js'), /a \+ b/);
	// 第 3 版：没有新提交也能合（把退回的两版一起撤销回来），add 和 e 都回来了
	const r3 = await mergeMain(env.cfg, env.store, fx.teamId, { by: 'user', note: '第三版' });
	assert.ok(r3.ok, r3.text);
	assert.match(await show(env, 'main', 'src/add.js'), /a \+ b/);
	assert.equal(await show(env, 'main', 'src/e.js'), 'export const e = 5;');
	assert.equal(await sha(env, 'main^{tree}'), await sha(env, `${fx.branch}^{tree}`), '主干内容 = 工作组分支');
	assert.ok(await isAncestor(env, main0, 'main'));
	assert.deepEqual(releasesOf(env.store, fx.teamId).map((r) => [r.n, r.state]), [
		[1, 'rolled_back'],
		[2, 'rolled_back'],
		[3, 'done'],
	]);
});

test('你检出着主干、而且有未提交的改动：合主干不覆盖（主干、你的文件都不动，before 标签和备份清掉）；经调度器排队时按 git 出错自动再试，试满交给你', async () => {
	const env = await setupEnv();
	fastTeam(env, { mergeRetries: 1, mergeRetryMinutes: 0 });
	await fixMain(env);
	const fx = await makeTeam(env, ['dsh']);
	await teamCommit(env, fx, { 'src/a.js': 'export const a = 1;\n' }, '写 a');
	const main0 = await sha(env, 'main');
	assert.equal((await git(GIT, env.repo, ['symbolic-ref', '--short', 'HEAD'])).trim(), 'main', '你的项目文件夹检出着主干');
	write(env.repo, 'src/b.js', 'export const b = 99; // 你还没提交的改动\n');
	const r = await mergeMain(env.cfg, env.store, fx.teamId, { by: 'user', note: null });
	assert.equal(r.code, 'GIT', r.text);
	assert.match(r.text, /未提交的改动/);
	assert.equal(await sha(env, 'main'), main0, '主干没动');
	assert.equal(fs.readFileSync(path.join(env.repo, 'src', 'b.js'), 'utf8'), 'export const b = 99; // 你还没提交的改动\n', '你的文件没被覆盖');
	assert.equal(await tagSha(env, tagName(fx.teamId, 1, 'before')), '', 'before 标签删掉了');
	assert.ok(!fs.existsSync(path.join(teamLayout(fx.teamDir).backup, 'v1.zip')), '没生效的备份删掉了');
	assert.equal(releasesOf(env.store, fx.teamId)[0].state, 'failed');
	// 经调度器：组长要求合主干 → git 出错，过一会儿自动再试 → 还不行开 merge_error 问题交给你
	const { runner } = leadRunner(env, {});
	const id = insertMessage(env.store, fx.teamId, { src: 'leader', dst: 'dispatcher', kind: 'merge_main', state: 'pending', plain: '【合主干】测试', data: { by: 'leader', tries: 0 }, created_at: at() });
	try {
		runner.team.scanOnce();
		await runner.drain();
		let m = messagesOf(env.store, fx.teamId).find((x) => x.id === id)!;
		assert.equal(m.state, 'pending', '第一次出错：请求还留着，等着再试');
		assert.equal(m.data?.tries, 1);
		assert.ok(messagesOf(env.store, fx.teamId).some((x) => x.dst === 'leader' && /自动再试/.test(x.plain)));
		runner.team.scanOnce();
		await runner.drain();
		m = messagesOf(env.store, fx.teamId).find((x) => x.id === id)!;
		assert.equal(m.state, 'done');
		assert.equal(m.data?.code, 'GIT');
	} finally {
		await runner.stop();
	}
	assert.ok(issuesOf(env.store, fx.teamId, 'open').some((i) => i.kind === 'merge_error' && i.owner === 'user'));
	assert.ok(messagesOf(env.store, fx.teamId).some((x) => x.dst === 'user' && x.kind === 'notice_user' && /git 出错/.test(x.plain)));
	assert.equal(await sha(env, 'main'), main0, '主干始终没动');
	assert.equal(fs.readFileSync(path.join(env.repo, 'src', 'b.js'), 'utf8'), 'export const b = 99; // 你还没提交的改动\n');
	// 你提交 / 暂存好以后再合就行（没检出主干时用旧提交号做并发保护直接移动）
	await git(GIT, env.repo, ['checkout', '--', 'src/b.js']);
	await git(GIT, env.repo, ['checkout', '--detach']);
	const ok = await mergeMain(env.cfg, env.store, fx.teamId, { by: 'user', note: null });
	assert.ok(ok.ok, ok.text);
	assert.equal(await show(env, 'main', 'src/a.js'), 'export const a = 1;');
});

test('上限只拦组长：改动太大、两次间隔太短、次数到顶都回 LIMIT（主干不动、不留记录）；你自己合不受限；合并冲突 / 验收没过不动主干', async () => {
	const env = await setupEnv();
	fastTeam(env, { mainMaxFiles: 1, mainMinGapMinutes: 10, mainMaxPerTeam: 1 });
	await fixMain(env);
	const fx = await makeTeam(env, ['dsh']);
	await teamCommit(env, fx, { 'src/a.js': 'export const a = 1;\n', 'src/c.js': 'export const c = 3;\n' }, '两个文件');
	const main0 = await sha(env, 'main');
	let r = await mergeMain(env.cfg, env.store, fx.teamId, { by: 'leader', note: null });
	assert.equal(r.code, 'LIMIT', r.text);
	assert.match(r.text, /2 个文件/);
	assert.equal(releasesOf(env.store, fx.teamId).length, 0, '被拦下的不留记录');
	assert.equal(await sha(env, 'main'), main0);
	env.cfg.team = { ...env.cfg.team, mainMaxFiles: 200 };
	r = await mergeMain(env.cfg, env.store, fx.teamId, { by: 'leader', note: null });
	assert.ok(r.ok, r.text);
	await teamCommit(env, fx, { 'src/d.js': 'export const d = 4;\n' }, 'd');
	r = await mergeMain(env.cfg, env.store, fx.teamId, { by: 'leader', note: null });
	assert.equal(r.code, 'LIMIT');
	assert.match(r.text, /上限（1 次）/);
	env.cfg.team = { ...env.cfg.team, mainMaxPerTeam: 10 };
	r = await mergeMain(env.cfg, env.store, fx.teamId, { by: 'leader', note: null });
	assert.equal(r.code, 'LIMIT');
	assert.match(r.text, /不到 10 分钟/);
	// 你自己合：不受这几个上限
	r = await mergeMain(env.cfg, env.store, fx.teamId, { by: 'user', note: null });
	assert.ok(r.ok, r.text);
	// 冲突：主干上别人改了同一行
	await teamCommit(env, fx, { 'src/b.js': 'export const b = 2;\n' }, '组里改 b');
	write(env.repo, 'src/b.js', 'export const b = 3;\n');
	await git(GIT, env.repo, [...C, 'commit', '-am', '主干上别人改 b']);
	const mainX = await sha(env, 'main');
	r = await mergeMain(env.cfg, env.store, fx.teamId, { by: 'user', note: null });
	assert.equal(r.code, 'CONFLICT', r.text);
	assert.match(r.text, /src\/b\.js/);
	assert.equal(await sha(env, 'main'), mainX);
	assert.equal(await tagSha(env, tagName(fx.teamId, 3, 'before')), '');
	// 验收没过：组里把 add 改坏了
	await teamCommit(env, fx, { 'src/b.js': 'export const b = 3;\n', 'src/add.js': 'export const add = () => 0;\n' }, '改坏 add');
	r = await mergeMain(env.cfg, env.store, fx.teamId, { by: 'user', note: null });
	assert.equal(r.code, 'GATES', r.text);
	assert.match(String(r.report), /单元测试/);
	assert.equal(await sha(env, 'main'), mainX, '验收没过不动主干');
	assert.deepEqual(releasesOf(env.store, fx.teamId).map((x) => x.state), ['done', 'done', 'failed', 'failed']);
	// 失败的版本号照样占着（备份文件名不会和以前的撞）
	assert.ok(!fs.existsSync(path.join(teamLayout(fx.teamDir).backup, 'v4.zip')));
});

test('重启恢复（第 20 节）：合主干到一半——还在合并 / 打 before 标签后 / 打包到一半的作废（标签、.part 清掉，主干没动）；打包完的接着合；主干已移动的补上标签；备份被改过的不合；退回到一半：没移动的作废、移动了的补上标签', async () => {
	const env = await setupEnv();
	fastTeam(env);
	await fixMain(env);
	const fx = await makeTeam(env, ['dsh']);
	const bk = teamLayout(fx.teamDir).backup;
	const last = () => releasesOf(env.store, fx.teamId).at(-1)!;
	const crash = async (step: string) => {
		releaseTestHooks.failAt = step;
		try {
			await assert.rejects(mergeMain(env.cfg, env.store, fx.teamId, { by: 'user', note: step }), SimulatedCrash);
		} finally {
			releaseTestHooks.failAt = null;
		}
	};
	await teamCommit(env, fx, { 'src/a.js': 'export const a = 1;\n' }, '写 a');
	const main0 = await sha(env, 'main');
	for (const step of ['after-insert', 'after-before-tag', 'mid-zip']) {
		await crash(step);
		const rel = last();
		assert.equal(rel.state, 'preparing', step);
		if (step !== 'after-insert') assert.equal(await tagSha(env, tagName(fx.teamId, rel.n, 'before')), main0, `${step}：before 标签已经打了`);
		if (step === 'mid-zip') assert.ok(fs.existsSync(path.join(bk, `v${rel.n}.zip.part`)), '打包到一半留下 .part');
		// 没走完时不能再开一次
		assert.equal((await mergeMain(env.cfg, env.store, fx.teamId, { by: 'user', note: null })).code, 'BUSY');
		const lines = await recoverReleases(env.cfg, env.store);
		assert.ok(lines.some((l) => /被关掉了/.test(l)), lines.join('\n'));
		const after = last();
		assert.equal(after.state, 'failed', step);
		assert.equal(await sha(env, 'main'), main0, `${step}：主干没动`);
		assert.equal(await tagSha(env, tagName(fx.teamId, rel.n, 'before')), '', `${step}：before 标签清掉了`);
		assert.deepEqual(
			fs.readdirSync(bk).filter((f) => f.startsWith(`v${rel.n}.`)),
			[],
			`${step}：备份 / .part 清掉了`,
		);
	}
	const msgs = messagesOf(env.store, fx.teamId);
	assert.ok(msgs.some((m) => m.dst === 'leader' && m.kind === 'error' && m.state === 'new' && /被关掉了/.test(m.plain)), '组长会知道这次没合成');
	assert.ok(msgs.some((m) => m.dst === 'user' && m.kind === 'notice_user' && /被关掉了/.test(m.plain)));
	// 打包完、还没移动主干：备份没问题就接着合
	await crash('after-zip');
	let rel = last();
	assert.equal(rel.state, 'zipped');
	assert.equal(await sha(env, 'main'), main0);
	await recoverReleases(env.cfg, env.store);
	rel = last();
	assert.equal(rel.state, 'done');
	assert.equal(await sha(env, 'main'), rel.merge_sha);
	assert.equal(await tagSha(env, tagName(fx.teamId, rel.n, 'after')), rel.merge_sha);
	// 主干已经移动、还没打 after 标签：走真正的重启恢复（recoverTeams），补上标签和记录
	await teamCommit(env, fx, { 'src/c.js': 'export const c = 3;\n' }, '写 c');
	await crash('after-advance');
	rel = last();
	assert.equal(rel.state, 'advanced');
	assert.equal(await sha(env, 'main'), rel.merge_sha, '主干已经移动了');
	assert.equal(await tagSha(env, tagName(fx.teamId, rel.n, 'after')), '');
	const { runner } = leadRunner(env, {});
	try {
		await recoverTeams(runner.team);
	} finally {
		await runner.stop();
	}
	rel = last();
	assert.equal(rel.state, 'done');
	assert.equal(await tagSha(env, tagName(fx.teamId, rel.n, 'after')), rel.merge_sha);
	assert.ok(messagesOf(env.store, fx.teamId).some((m) => m.kind === 'merge_main' && new RegExp(`第 ${rel.n} 版合进了项目主干`).test(m.plain)));
	// 打包完后备份被改过：为了安全不合
	await teamCommit(env, fx, { 'src/d.js': 'export const d = 4;\n' }, '写 d');
	const mainD = await sha(env, 'main');
	await crash('after-zip');
	rel = last();
	fs.writeFileSync(rel.zip_path!, '被改坏的备份');
	await recoverReleases(env.cfg, env.store);
	assert.equal(last().state, 'failed');
	assert.match(String(last().error), /对不上/);
	assert.equal(await sha(env, 'main'), mainD);
	// 退回到一半：记下“正在退回”后、移动主干前被关掉 → 作废，主干没动，告诉你再退一次
	const done = releasesOf(env.store, fx.teamId).filter((r) => r.state === 'done').at(-1)!;
	const crashRb = async (step: string) => {
		releaseTestHooks.failAt = step;
		try {
			await assert.rejects(rollbackRelease(env.cfg, env.store, fx.teamId, { confirm: true }), SimulatedCrash);
		} finally {
			releaseTestHooks.failAt = null;
		}
	};
	await crashRb('rb-after-mark');
	assert.equal(releasesOf(env.store, fx.teamId).find((r) => r.id === done.id)!.state, 'rolling_back');
	await recoverReleases(env.cfg, env.store);
	const back = releasesOf(env.store, fx.teamId).find((r) => r.id === done.id)!;
	assert.equal(back.state, 'done');
	assert.equal(back.revert_sha, null);
	assert.equal(await sha(env, 'main'), mainD, '退回没生效，主干没动');
	assert.ok(messagesOf(env.store, fx.teamId).some((m) => m.dst === 'user' && /退回没生效/.test(m.plain)));
	// 退回已经移动主干、还没打标签 → 补上标签和记录，组暂停
	await crashRb('rb-after-advance');
	const mid = releasesOf(env.store, fx.teamId).find((r) => r.id === done.id)!;
	assert.equal(mid.state, 'rolling_back');
	assert.equal(await sha(env, 'main'), mid.revert_sha);
	await recoverReleases(env.cfg, env.store);
	const fin = releasesOf(env.store, fx.teamId).find((r) => r.id === done.id)!;
	assert.equal(fin.state, 'rolled_back');
	assert.equal(await tagSha(env, tagName(fx.teamId, fin.n, 'reverted')), fin.revert_sha);
	assert.equal(getTeam(env.store, fx.teamId)!.status, 'paused');
	assert.equal(await show(env, 'main', 'src/c.js'), '', '退掉的是带 c 的那一版');
	assert.equal(await show(env, 'main', 'src/a.js'), 'export const a = 1;');
});

test('分支清理：合进主干后每件活自己的分支只用 git branch -d 删（没合进去的、正被隔间检出的不删）；drop 分支一律不删，只列出来给你', async () => {
	const env = await setupEnv();
	fastTeam(env);
	await fixMain(env);
	const fx = await makeTeam(env, ['dsh', 'dsh']);
	const [m1, m2] = fx.members;
	const tip = await teamCommit(env, fx, { 'src/a.js': 'export const a = 1;\n' }, '写 a');
	const mk = (title: string) => {
		const id = env.store.createTask({ project: 'p', title, spec: 's', allow: ['src/**'], readonly: [], agent: 'dsh', maxAttempts: 2, teamId: fx.teamId, memberId: m1.id, status: 'queued', escalate: [], noReview: true });
		env.store.updateTask(id, { status: 'merged', branch: `team/${fx.teamId}/t${id}`, merge_sha: tip, team_item: 1 });
		return id;
	};
	const [t1, t2, t3] = [mk('合进去了'), mk('分支上还有没合的提交'), mk('正被检出')];
	const B = (id: number) => `team/${fx.teamId}/t${id}`;
	await git(GIT, env.repo, ['branch', B(t1), tip]);
	await git(GIT, m1.dir, ['checkout', '-B', B(t2), tip]);
	write(m1.dir, 'src/z.js', 'export const z = 0;\n');
	await git(GIT, m1.dir, ['add', 'src/z.js']);
	await git(GIT, m1.dir, [...C, 'commit', '-m', '没合进去的']);
	await git(GIT, m1.dir, ['checkout', '--detach']);
	await git(GIT, m2.dir, ['checkout', '-B', B(t3), tip]);
	const drop = `team/${fx.teamId}/drop-t${t2}`;
	await git(GIT, env.repo, ['branch', drop, B(t2)]);
	const r = await mergeMain(env.cfg, env.store, fx.teamId, { by: 'user', note: null });
	assert.ok(r.ok, r.text);
	assert.match(r.text, new RegExp(`删掉了已经合进主干的分支 ${B(t1)}`));
	assert.equal(await branchSha(env, B(t1)), '', '合进主干的删了');
	assert.ok(await branchSha(env, B(t2)), '还有没合进去的提交：git branch -d 不删');
	assert.ok(await branchSha(env, B(t3)), '正被隔间检出着：不删');
	assert.ok(await branchSha(env, drop), 'drop 分支不删');
	assert.deepEqual(await dropBranches(env.cfg, getTeam(env.store, fx.teamId)!), [drop]);
	assert.ok(messagesOf(env.store, fx.teamId).some((m) => m.dst === 'user' && m.kind === 'notice_user' && m.plain.includes(drop) && /不自动删/.test(m.plain)), '合完主干把 drop 分支列给你');
});

test('命令行：team merge-main / team rollback 只写请求，由正在运行的调度器做，命令行等结果；没东西可退时退出码 1；team resume 让暂停的组继续', async () => {
	const env0 = await setupEnv();
	fastTeam(env0);
	await fixMain(env0);
	// 命令行打开的是设置里的数据库：这个测试的调度器也用同一个
	const store = new Store(workPaths(env0.cfg).db);
	trackTemp(env0.root, store);
	const env: Env = { ...env0, store };
	const fx = await makeTeam(env, ['dsh']);
	await teamCommit(env, fx, { 'src/a.js': 'export const a = 1;\n' }, '写 a');
	const file = path.join(env.root, 'dispatcher.config.json');
	fs.writeFileSync(file, JSON.stringify(env.cfg));
	const cenv: NodeJS.ProcessEnv = { ...process.env, DISPATCHER_CONFIG: file };
	delete cenv.NODE_TEST_CONTEXT;
	const cli = (args: string[]) =>
		new Promise<{ code: number; out: string }>((resolve) => {
			const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(CODE_ROOT, 'src', 'cli.ts'), ...args], { env: cenv, windowsHide: true });
			let out = '';
			child.stdout.on('data', (d) => (out += d.toString('utf8')));
			child.stderr.on('data', (d) => (out += d.toString('utf8')));
			child.on('close', (c) => resolve({ code: c ?? -1, out }));
		});
	const { runner } = leadRunner(env, {});
	const stop = pump(runner, 50);
	try {
		const m = await cli(['team', 'merge-main', String(fx.teamId), '--note', '命令行合的', '--wait', '120']);
		assert.equal(m.code, 0, m.out);
		assert.match(m.out, /✔ 第 1 版合进了主干/);
		const r1 = releasesOf(store, fx.teamId)[0];
		assert.equal(r1.requested_by, 'user');
		assert.equal(r1.note, '命令行合的');
		assert.equal(await sha(env, 'main'), r1.merge_sha);
		const b = await cli(['team', 'rollback', String(fx.teamId), '--wait', '120']);
		assert.equal(b.code, 0, b.out);
		assert.match(b.out, /✔ 已退回第 1 版/);
		assert.equal(await show(env, 'main', 'src/a.js'), '');
		assert.equal(getTeam(store, fx.teamId)!.status, 'paused');
		const again = await cli(['team', 'rollback', String(fx.teamId), '--wait', '120']);
		assert.equal(again.code, 1, again.out);
		assert.match(again.out, /没有可以退回的版本/);
		const res = await cli(['team', 'resume', String(fx.teamId)]);
		assert.equal(res.code, 0, res.out);
		assert.equal(getTeam(store, fx.teamId)!.status, 'running');
	} finally {
		stop();
		await runner.stop();
	}
});
