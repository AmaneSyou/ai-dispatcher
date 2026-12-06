// 第 3b 步挑错修正（合主干 / 退回这一块）：连退两版再合、请求和版本记录绑定（重启后不再做一次）、收尾出错由调度器接着补、
// 重启恢复按“是不是主干的祖先”判断、退回的几条出错分支、主干检出在别的工作区、组结束后还能退回、标签被占、备份少文件提醒、
// 你的退回作废组长等重试的合主干、组长合主干失败时叫醒组长。全部假代理、系统临时目录里新建的 git 仓库，不调用任何真实 AI、不碰真实仓库
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { CODE_ROOT, workPaths } from '../src/config.ts';
import { Store } from '../src/db.ts';
import { git } from '../src/git.ts';
import { requestMergeMain, requestResult, requestRollback, resumeTeam, TeamApiError } from '../src/team/api.ts';
import { teamLayout } from '../src/team/dirs.ts';
import { startEndedTeamJobs } from '../src/team/jobs.ts';
import { mergeMain, recoverReleases, releaseTestHooks, rollbackRelease, SimulatedCrash, tagName } from '../src/team/main-merge.ts';
import { recoverTeams } from '../src/team/recover.ts';
import { getMessage, getTeam, insertMessage, messagesOf, releasesOf } from '../src/team/store.ts';
import type { Env, TeamFixture } from './team-helpers.ts';
import { GIT, makeTeam, setupEnv, trackTemp } from './team-helpers.ts';
import { fastTeam, leadRunner } from './team-lead-helpers.ts';

const C = ['-c', 'user.name=t', '-c', 'user.email=t@t'];
const at = () => new Date().toISOString();
const write = (dir: string, rel: string, text: string) => {
	fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
	fs.writeFileSync(path.join(dir, rel), text);
};
const sha = (env: Env, ref: string) => git(GIT, env.repo, ['rev-parse', ref]).then((s) => s.trim());
const show = (env: Env, ref: string, file: string) => git(GIT, env.repo, ['show', `${ref}:${file}`]).then((s) => s.trim(), () => '');
const tagSha = (env: Env, name: string) => git(GIT, env.repo, ['rev-parse', '-q', '--verify', `refs/tags/${name}^{commit}`]).then((s) => s.trim(), () => '');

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

// 别人直接在项目主干上提交（你的项目文件夹检出着主干）
async function mainCommit(env: Env, files: Record<string, string>, msg: string): Promise<string> {
	for (const [f, c] of Object.entries(files)) write(env.repo, f, c);
	await git(GIT, env.repo, ['add', '-A', '--', ...Object.keys(files)]);
	await git(GIT, env.repo, [...C, 'commit', '-m', msg]);
	return sha(env, 'main');
}

const user = (env: Env, fx: TeamFixture, note: string | null = null) => mergeMain(env.cfg, env.store, fx.teamId, { by: 'user', note });
const back = (env: Env, fx: TeamFixture) => rollbackRelease(env.cfg, env.store, fx.teamId, { confirm: true });
const relN = (env: Env, fx: TeamFixture, n: number) => releasesOf(env.store, fx.teamId).find((r) => r.n === n)!;

// 在指定的一步模拟调度器被关掉（崩溃点只生效一次；不管走没走到都复原）
async function crashAt<T>(step: string, f: () => Promise<T>): Promise<void> {
	releaseTestHooks.failAt = step;
	try {
		await assert.rejects(f(), SimulatedCrash);
	} finally {
		releaseTestHooks.failAt = null;
	}
}
// 在指定的一步模拟 git 出错
async function errorAt<T>(step: string, f: () => Promise<T>): Promise<T> {
	releaseTestHooks.errorAt = step;
	try {
		return await f();
	} finally {
		releaseTestHooks.errorAt = null;
	}
}

test('连着退回两版再合：两次退回都撤销，主干内容 = 工作组分支（挑错 C1）；之后再退、再合也对；带回来的版本记下 reapplied_by', async () => {
	const env = await setupEnv();
	fastTeam(env);
	await fixMain(env);
	const fx = await makeTeam(env, ['dsh']);
	const tree0 = await sha(env, 'main^{tree}');
	await teamCommit(env, fx, { 'src/a.js': 'export const a = 1;\n' }, '写 a');
	assert.ok((await user(env, fx, 'v1')).ok);
	await teamCommit(env, fx, { 'src/e.js': 'export const e = 5;\n' }, '写 e');
	assert.ok((await user(env, fx, 'v2')).ok);
	// 先退 v2，再退 v1（一版一版退）
	let r = await back(env, fx);
	assert.ok(r.ok, r.text);
	assert.equal(r.release?.n, 2);
	r = await back(env, fx);
	assert.ok(r.ok, r.text);
	assert.equal(r.release?.n, 1);
	assert.equal(await sha(env, 'main^{tree}'), tree0, '两版都退掉了');
	// 再合：两次退回都要撤销，a 和 e 都回来
	r = await user(env, fx, 'v3');
	assert.ok(r.ok, r.text);
	assert.equal(await show(env, 'main', 'src/a.js'), 'export const a = 1;');
	assert.equal(await show(env, 'main', 'src/e.js'), 'export const e = 5;');
	assert.equal(await sha(env, 'main^{tree}'), await sha(env, `${fx.branch}^{tree}`), '主干内容 = 工作组分支');
	assert.deepEqual(
		releasesOf(env.store, fx.teamId).map((x) => [x.n, x.state, x.reapplied_by]),
		[
			[1, 'rolled_back', 3],
			[2, 'rolled_back', 3],
			[3, 'done', null],
		],
	);
	// 再退 v3、再合 v4：已经带回来过的 v1、v2 不再撤销第二次
	r = await back(env, fx);
	assert.ok(r.ok, r.text);
	assert.equal(await sha(env, 'main^{tree}'), tree0, '退掉 v3 = 回到两版都退掉时的内容');
	r = await user(env, fx, 'v4');
	assert.ok(r.ok, r.text);
	assert.equal(await sha(env, 'main^{tree}'), await sha(env, `${fx.branch}^{tree}`));
	assert.deepEqual(
		releasesOf(env.store, fx.teamId).map((x) => [x.n, x.state, x.reapplied_by]),
		[
			[1, 'rolled_back', 3],
			[2, 'rolled_back', 3],
			[3, 'rolled_back', 4],
			[4, 'done', null],
		],
	);
});

test('请求和版本记录绑在一起（挑错 C2）：退回到一半被关掉，重启补完后请求回“已退回”、只退了一版；合主干在刚插入记录时被关掉，请求回 INTERRUPTED、不再自动合一次', async () => {
	const env = await setupEnv();
	fastTeam(env);
	await fixMain(env);
	const fx = await makeTeam(env, ['dsh']);
	await teamCommit(env, fx, { 'src/a.js': 'export const a = 1;\n' }, '写 a');
	assert.ok((await user(env, fx)).ok);
	await teamCommit(env, fx, { 'src/e.js': 'export const e = 5;\n' }, '写 e');
	assert.ok((await user(env, fx)).ok);
	const v1 = relN(env, fx, 1);
	// 你发退回请求，调度器移动了主干、还没写完记录就被关掉
	const q = requestRollback(env.store, fx.teamId, true);
	const first = leadRunner(env, {});
	releaseTestHooks.failAt = 'rb-after-advance';
	try {
		first.runner.team.scanOnce();
		await first.runner.drain();
	} finally {
		releaseTestHooks.failAt = null;
		await first.runner.stop();
	}
	assert.equal(relN(env, fx, 2).state, 'rolling_back');
	const m = getMessage(env.store, q.id)!;
	assert.equal(m.state, 'pending', '被关掉时请求还没回复');
	assert.equal(m.data?.attempt_release, relN(env, fx, 2).id, '请求记着当时做的是哪条版本记录');
	// 重启：恢复把退回补完；请求按记录的结果回复，不再退一次
	const { runner } = leadRunner(env, {});
	try {
		await recoverTeams(runner.team);
		assert.equal(relN(env, fx, 2).state, 'rolled_back');
		runner.team.scanOnce();
		await runner.drain();
		runner.team.scanOnce();
		await runner.drain();
	} finally {
		await runner.stop();
	}
	const res = requestResult(env.store, q.id);
	assert.ok(res.done && res.ok, JSON.stringify(res));
	assert.match(String(res.text), /已退回第 2 版/);
	assert.equal(relN(env, fx, 1).state, 'done', '第 1 版没被多退');
	assert.equal(await sha(env, 'main^1'), relN(env, fx, 2).merge_sha, '主干上只有一个反向提交');
	assert.equal(await show(env, 'main', 'src/a.js'), 'export const a = 1;');
	// 合主干：刚插入记录就被关掉
	resumeTeam(env.store, fx.teamId);
	await teamCommit(env, fx, { 'src/c.js': 'export const c = 3;\n' }, '写 c');
	const main1 = await sha(env, 'main');
	const q2 = requestMergeMain(env.store, fx.teamId, '要合 c');
	const second = leadRunner(env, {});
	releaseTestHooks.failAt = 'after-insert';
	try {
		second.runner.team.scanOnce();
		await second.runner.drain();
	} finally {
		releaseTestHooks.failAt = null;
		await second.runner.stop();
	}
	const n3 = releasesOf(env.store, fx.teamId).length;
	assert.equal(relN(env, fx, n3).state, 'preparing');
	const third = leadRunner(env, {});
	try {
		await recoverTeams(third.runner.team);
		assert.equal(relN(env, fx, n3).state, 'failed');
		for (let i = 0; i < 3; i++) {
			third.runner.team.scanOnce();
			await third.runner.drain();
		}
	} finally {
		await third.runner.stop();
	}
	const res2 = requestResult(env.store, q2.id);
	assert.ok(res2.done, JSON.stringify(res2));
	assert.equal(res2.code, 'INTERRUPTED', JSON.stringify(res2));
	assert.equal(releasesOf(env.store, fx.teamId).length, n3, '没有自动再合一次');
	assert.equal(await sha(env, 'main'), main1, '主干没动');
	assert.equal(v1.state, 'done');
});

test('收尾出错（挑错 C5 / W3）：合主干已经更新主干、打标签时出错 → 回 PARTIAL、告诉你和组长，调度器自己接着补完；退回在临时副本里出错 → GIT、不留保存标签；退回收尾出错 → PARTIAL、恢复补完', async () => {
	const env = await setupEnv();
	fastTeam(env);
	await fixMain(env);
	const fx = await makeTeam(env, ['dsh']);
	await teamCommit(env, fx, { 'src/a.js': 'export const a = 1;\n' }, '写 a');
	const q = requestMergeMain(env.store, fx.teamId, null);
	const { runner } = leadRunner(env, {});
	try {
		await errorAt('finish', async () => {
			runner.team.scanOnce();
			await runner.drain();
		});
		const res = requestResult(env.store, q.id);
		assert.equal(res.code, 'PARTIAL', JSON.stringify(res));
		assert.match(String(res.text), /不要再合一次/);
		const rel = relN(env, fx, 1);
		assert.equal(rel.state, 'advanced');
		assert.equal(await sha(env, 'main'), rel.merge_sha, '主干已经更新');
		assert.ok(fs.existsSync(rel.zip_path!), '备份在');
		const msgs = messagesOf(env.store, fx.teamId);
		assert.ok(msgs.some((x) => x.dst === 'user' && x.kind === 'notice_user' && /收尾/.test(x.plain)));
		assert.ok(msgs.some((x) => x.dst === 'leader' && /收尾/.test(x.plain)));
		// 不等重启：下一次扫描发现卡住的记录，接着补完
		runner.team.scanOnce();
		await runner.drain();
		assert.equal(relN(env, fx, 1).state, 'done');
		assert.equal(await tagSha(env, tagName(fx.teamId, 1, 'after')), rel.merge_sha);
	} finally {
		await runner.stop();
	}
	// 退回：在临时副本里 git 出错
	const main1 = await sha(env, 'main');
	const r = await errorAt('rb-temp', () => back(env, fx));
	assert.equal(r.code, 'GIT', r.text);
	assert.equal(await sha(env, 'main'), main1);
	assert.equal(await tagSha(env, tagName(fx.teamId, 1, 'pre-rollback')), '', '没退就不留保存标签');
	assert.equal(relN(env, fx, 1).state, 'done');
	// 退回：主干已经加了反向提交，打标签时出错
	const p = await errorAt('rb-finish', () => back(env, fx));
	assert.equal(p.code, 'PARTIAL', p.text);
	const mid = relN(env, fx, 1);
	assert.equal(mid.state, 'rolling_back');
	assert.equal(await sha(env, 'main'), mid.revert_sha);
	assert.equal((await back(env, fx)).code, 'BUSY', '没补完之前不能再退');
	await recoverReleases(env.cfg, env.store, fx.teamId);
	assert.equal(relN(env, fx, 1).state, 'rolled_back');
	assert.equal(await tagSha(env, tagName(fx.teamId, 1, 'reverted')), mid.revert_sha);
});

test('重启恢复按“是不是主干的祖先”判断（挑错 C8 / W1 / W2）：主干移动后被关掉、之后你又提交了 → 照样补完（备份不删）；打包完被关掉、主干被别人改过 → 作废；退回已生效后你又提交 → 补完；退回没生效、主干被改过 → 回到 done', async () => {
	const env = await setupEnv();
	fastTeam(env);
	await fixMain(env);
	const fx = await makeTeam(env, ['dsh']);
	const bk = teamLayout(fx.teamDir).backup;
	// 主干已经移动、还没记成 advanced 就被关掉（mid-advance）
	await teamCommit(env, fx, { 'src/a.js': 'export const a = 1;\n' }, '写 a');
	await crashAt('mid-advance', () => user(env, fx));
	let rel = relN(env, fx, 1);
	assert.equal(rel.state, 'zipped');
	assert.equal(await sha(env, 'main'), rel.merge_sha, '主干已经移动了');
	const yours = await mainCommit(env, { 'docs/x.md': '你后来提交的\n' }, '你又提交了一个');
	await recoverReleases(env.cfg, env.store);
	rel = relN(env, fx, 1);
	assert.equal(rel.state, 'done', '已经生效：补完，不作废');
	assert.equal(await tagSha(env, tagName(fx.teamId, 1, 'after')), rel.merge_sha);
	assert.ok(fs.existsSync(path.join(bk, 'v1.zip')) && fs.existsSync(path.join(bk, 'v1.json')), '备份还在');
	assert.equal(await tagSha(env, tagName(fx.teamId, 1, 'before')), rel.before_sha, 'before 标签还在');
	assert.equal(await sha(env, 'main'), yours, '主干不动');
	// 打包完、还没移动主干就被关掉；之后主干被别人改过 → 作废
	await teamCommit(env, fx, { 'src/c.js': 'export const c = 3;\n' }, '写 c');
	await crashAt('after-zip', () => user(env, fx));
	const other = await mainCommit(env, { 'docs/y.md': '别人改的\n' }, '别人改了主干');
	await recoverReleases(env.cfg, env.store);
	rel = relN(env, fx, 2);
	assert.equal(rel.state, 'failed');
	assert.equal(await sha(env, 'main'), other, '主干不动');
	assert.ok(!fs.existsSync(path.join(bk, 'v2.zip')), '没生效的备份删掉了');
	assert.ok(messagesOf(env.store, fx.teamId).some((x) => x.dst === 'user' && /被别人改动过/.test(x.plain)));
	// 退回：主干已经加了反向提交、还没记完就被关掉；之后你又提交了 → 补完
	await crashAt('rb-after-advance', () => back(env, fx));
	const rb = relN(env, fx, 1);
	assert.equal(rb.state, 'rolling_back');
	const yours2 = await mainCommit(env, { 'docs/z.md': '退回后你又提交了\n' }, '又一个');
	await recoverReleases(env.cfg, env.store);
	assert.equal(relN(env, fx, 1).state, 'rolled_back', '退回已经生效');
	assert.equal(await tagSha(env, tagName(fx.teamId, 1, 'reverted')), rb.revert_sha);
	assert.equal(await sha(env, 'main'), yours2);
	// 再合：会撤销这次退回（说明恢复记对了）
	resumeTeam(env.store, fx.teamId);
	let r = await user(env, fx);
	assert.ok(r.ok, r.text);
	assert.equal(await show(env, 'main', 'src/a.js'), 'export const a = 1;');
	assert.equal(await show(env, 'main', 'src/c.js'), 'export const c = 3;');
	// 退回：记下“正在退回”后、移动主干前被关掉；之后主干被别人改过 → 回到 done，写明被改过
	const n = r.release!.n;
	await crashAt('rb-after-mark', () => back(env, fx));
	const changed = await mainCommit(env, { 'docs/w.md': '别人又改了\n' }, '别人又改');
	await recoverReleases(env.cfg, env.store);
	const fin = relN(env, fx, n);
	assert.equal(fin.state, 'done');
	assert.equal(fin.revert_sha, null);
	assert.match(String(fin.error), /被别人改动过/);
	assert.equal(await sha(env, 'main'), changed);
	r = await back(env, fx);
	assert.ok(r.ok, `还能正常再退：${r.text}`);
});

test('退回的出错分支（挑错 C9 / 测试 6）：要人看（HUMAN）的合主干占了号；退回冲突时提示真实存在的那版备份、删掉保存标签；你检出主干且有改动时退回被拒、记录回到 done；“撤销那次退回”冲突', async () => {
	const env = await setupEnv();
	fastTeam(env);
	await fixMain(env);
	const fx = await makeTeam(env, ['dsh']);
	const bk = teamLayout(fx.teamDir).backup;
	await teamCommit(env, fx, { 'src/a.js': 'export const a = 1;\n' }, '写 a');
	assert.ok((await user(env, fx)).ok);
	// 第 2 版：验收守卫要人看（退出码 75）→ HUMAN，主干不动，号照样占着
	const gates = env.cfg.projects.p.gates;
	env.cfg.projects.p.gates = [{ name: '守卫', cmd: 'node -e "process.exit(75)"', timeoutMinutes: 1 }];
	await teamCommit(env, fx, { 'src/b.js': 'export const b = 2;\n' }, '改 b');
	const main1 = await sha(env, 'main');
	let r = await user(env, fx);
	env.cfg.projects.p.gates = gates;
	assert.equal(r.code, 'HUMAN', r.text);
	assert.match(String(r.report), /守卫/);
	assert.equal(await sha(env, 'main'), main1);
	assert.equal(relN(env, fx, 2).state, 'failed');
	assert.ok(!fs.existsSync(path.join(bk, 'v2.zip')));
	// 第 3 版合进去；之后主干上又改了它带进来的文件 → 退回冲突
	await teamCommit(env, fx, { 'src/c.js': 'export const c = 3;\n' }, '写 c');
	r = await user(env, fx);
	assert.ok(r.ok, r.text);
	assert.equal(r.release!.n, 3);
	const mainX = await mainCommit(env, { 'src/c.js': 'export const c = 4;\n' }, '主干上改 c');
	r = await back(env, fx);
	assert.equal(r.code, 'CONFLICT', r.text);
	assert.ok(r.text.includes(path.join(bk, 'v1.zip')), `提示的是真的存在的第 1 版备份：${r.text}`);
	assert.doesNotMatch(r.text, /v2\.zip/);
	assert.equal(await sha(env, 'main'), mainX, '主干没动');
	assert.equal(await tagSha(env, tagName(fx.teamId, 3, 'pre-rollback')), '', '冲突时保存标签删掉了');
	assert.equal(relN(env, fx, 3).state, 'done');
	// 把 c 改回去，退回就不冲突了；但你检出着主干、还有没提交的改动 → 更新主干被拒，记录回到 done
	const mainY = await mainCommit(env, { 'src/c.js': 'export const c = 3;\n' }, '主干上把 c 改回去');
	write(env.repo, 'src/b.js', 'export const b = 99; // 你还没提交\n');
	r = await back(env, fx);
	assert.equal(r.code, 'GIT', r.text);
	assert.match(r.text, /未提交的改动/);
	assert.equal(await sha(env, 'main'), mainY);
	assert.equal(fs.readFileSync(path.join(env.repo, 'src', 'b.js'), 'utf8'), 'export const b = 99; // 你还没提交\n', '你的文件没动');
	const v3 = relN(env, fx, 3);
	assert.equal(v3.state, 'done');
	assert.equal(v3.revert_sha, null);
	assert.equal(await tagSha(env, tagName(fx.teamId, 3, 'pre-rollback')), '');
	// 收拾好以后正常退回
	await git(GIT, env.repo, ['checkout', '--', 'src/b.js']);
	r = await back(env, fx);
	assert.ok(r.ok, r.text);
	assert.equal(await show(env, 'main', 'src/c.js'), '');
	// 退回之后主干上又加了同名文件 → 再合时“撤销那次退回”冲突，主干不动
	resumeTeam(env.store, fx.teamId);
	const mainZ = await mainCommit(env, { 'src/c.js': 'export const c = 5;\n' }, '主干上又加 c');
	r = await user(env, fx);
	assert.equal(r.code, 'CONFLICT', r.text);
	assert.match(r.text, /撤销那次退回/);
	assert.equal(await sha(env, 'main'), mainZ);
	assert.equal(releasesOf(env.store, fx.teamId).at(-1)!.state, 'failed');
});

test('退回在临时副本里做到一半被关掉（测试 10）：记录还是 done、主干没动，重启后能正常再退（保存标签复用）；有没走完的记录时请求先等着', async () => {
	const env = await setupEnv();
	fastTeam(env);
	await fixMain(env);
	const fx = await makeTeam(env, ['dsh']);
	await teamCommit(env, fx, { 'src/a.js': 'export const a = 1;\n' }, '写 a');
	assert.ok((await user(env, fx)).ok);
	const main1 = await sha(env, 'main');
	await crashAt('rb-mid', () => back(env, fx));
	assert.equal(relN(env, fx, 1).state, 'done', '还没记成“正在退回”');
	assert.equal(await sha(env, 'main'), main1);
	assert.equal(await tagSha(env, tagName(fx.teamId, 1, 'pre-rollback')), main1, '保存标签留着（指向当时的主干，不碍事）');
	assert.deepEqual(await recoverReleases(env.cfg, env.store), [], '没有要恢复的记录');
	const wt = await git(GIT, env.repo, ['worktree', 'list', '--porcelain']);
	assert.doesNotMatch(wt, /rollback-v1/, '临时副本不在 git 的工作区列表里');
	let r = await back(env, fx);
	assert.ok(r.ok, r.text);
	assert.equal(await tagSha(env, tagName(fx.teamId, 1, 'pre-rollback')), main1);
	// 有没走完的记录（合主干刚插入就被关掉）时，新请求先等着，等恢复把记录走完再做
	resumeTeam(env.store, fx.teamId);
	await teamCommit(env, fx, { 'src/c.js': 'export const c = 3;\n' }, '写 c');
	await crashAt('after-insert', () => user(env, fx));
	const q = requestMergeMain(env.store, fx.teamId, null);
	const { runner } = leadRunner(env, {});
	try {
		runner.team.scanOnce();
		await runner.drain();
		assert.equal(getMessage(env.store, q.id)!.state, 'pending', '先补完卡住的记录，请求等着');
		assert.equal(relN(env, fx, 2).state, 'failed');
		runner.team.scanOnce();
		await runner.drain();
	} finally {
		await runner.stop();
	}
	const res = requestResult(env.store, q.id);
	assert.ok(res.ok, JSON.stringify(res));
	assert.equal(await show(env, 'main', 'src/c.js'), 'export const c = 3;');
});

test('主干检出在别的 git 工作区（挑错 W4）：那边有没提交的改动时不更新主干、文件不动；干净时那边也跟着快进', async () => {
	const env = await setupEnv();
	fastTeam(env);
	await fixMain(env);
	const fx = await makeTeam(env, ['dsh']);
	await git(GIT, env.repo, ['checkout', '--detach']);
	const other = path.join(env.root, '另一个工作区');
	await git(GIT, env.repo, ['worktree', 'add', other, 'main']);
	await teamCommit(env, fx, { 'src/a.js': 'export const a = 1;\n' }, '写 a');
	const main0 = await sha(env, 'main');
	write(other, 'src/b.js', 'export const b = 7; // 那边没提交的改动\n');
	let r = await user(env, fx);
	assert.equal(r.code, 'GIT', r.text);
	assert.match(r.text, /未提交的改动/);
	assert.equal(await sha(env, 'main'), main0);
	assert.equal(fs.readFileSync(path.join(other, 'src', 'b.js'), 'utf8'), 'export const b = 7; // 那边没提交的改动\n');
	await git(GIT, other, ['checkout', '--', 'src/b.js']);
	r = await user(env, fx);
	assert.ok(r.ok, r.text);
	assert.equal(fs.readFileSync(path.join(other, 'src', 'a.js'), 'utf8').replace(/\r\n/g, '\n'), 'export const a = 1;\n', '那边的文件也是新的');
	assert.equal((await git(GIT, other, ['status', '--porcelain', '--untracked-files=no'])).trim(), '', '那边没有凭空多出改动');
	// 退回同理
	r = await back(env, fx);
	assert.ok(r.ok, r.text);
	assert.ok(!fs.existsSync(path.join(other, 'src', 'a.js')), '退回后那边的文件也跟着回去了');
});

test('标签被占（W11）回 TAGS、不留记录；备份少了 export-ignore 的文件（W10）有提醒；组取消后还能退回（W8）、不能再合', async () => {
	const env = await setupEnv();
	fastTeam(env);
	await fixMain(env);
	const fx = await makeTeam(env, ['dsh']);
	await teamCommit(env, fx, { 'src/a.js': 'export const a = 1;\n', '.gitattributes': 'secret.txt export-ignore\n', 'secret.txt': '不进备份\n' }, '写 a');
	await git(GIT, env.repo, ['tag', tagName(fx.teamId, 1, 'after'), 'main~1']);
	const main0 = await sha(env, 'main');
	let r = await user(env, fx);
	assert.equal(r.code, 'TAGS', r.text);
	assert.ok(r.text.includes(tagName(fx.teamId, 1, 'after')));
	assert.equal(releasesOf(env.store, fx.teamId).length, 0);
	assert.equal(await sha(env, 'main'), main0);
	await git(GIT, env.repo, ['tag', '-d', tagName(fx.teamId, 1, 'after')]);
	r = await user(env, fx);
	assert.ok(r.ok, r.text);
	const info = JSON.parse(fs.readFileSync(path.join(teamLayout(fx.teamDir).backup, 'v1.json'), 'utf8'));
	assert.equal(info.files - info.zip_files, 1, JSON.stringify(info));
	assert.ok(info.warnings.some((w: string) => /export-ignore/.test(w)));
	assert.ok(messagesOf(env.store, fx.teamId).some((m) => m.dst === 'user' && m.kind === 'notice_user' && /注意：.*export-ignore/.test(m.plain)));
	// 发给全组的消息里不写退回命令（只有用户能退回）
	assert.ok(!messagesOf(env.store, fx.teamId).some((m) => m.dst === 'all' && /team rollback/.test(m.plain)));
	// 组取消了：不能再合，但能退回
	env.store.db.prepare(`update teams set status = 'cancelled' where id = ?`).run(fx.teamId);
	assert.throws(() => requestMergeMain(env.store, fx.teamId, null), (e: unknown) => e instanceof TeamApiError && /已经结束/.test(e.message));
	const q = requestRollback(env.store, fx.teamId, true);
	const { runner } = leadRunner(env, {});
	try {
		startEndedTeamJobs(runner.team, Date.now());
		await runner.drain();
	} finally {
		await runner.stop();
	}
	const res = requestResult(env.store, q.id);
	assert.ok(res.ok, JSON.stringify(res));
	assert.equal(await show(env, 'main', 'src/a.js'), '');
	assert.equal(getTeam(env.store, fx.teamId)!.status, 'cancelled', '结束的组不改成暂停');
	assert.ok(messagesOf(env.store, fx.teamId).some((m) => m.dst === 'user' && /已经结束了/.test(m.plain)));
});

test('组长合主干经请求队列（测试 3 / 9、W13）：冲突 → 组长收到急事、你也收到；超行数上限 → 组长收到普通消息、你收到通知；你的退回作废组长等重试的合主干', async () => {
	const env = await setupEnv();
	fastTeam(env, { mainMinGapMinutes: 0, mainMaxLines: 1, mergeRetries: 1, mergeRetryMinutes: 10 });
	await fixMain(env);
	const fx = await makeTeam(env, ['dsh']);
	const ask = () => insertMessage(env.store, fx.teamId, { src: 'leader', dst: 'dispatcher', kind: 'merge_main', state: 'pending', plain: '【合主干】组长要合', data: { by: 'leader', tries: 0 }, created_at: at() });
	const { runner } = leadRunner(env, {});
	const run = async () => {
		runner.team.scanOnce();
		await runner.drain();
	};
	try {
		// 超行数上限（两行 > 1 行）
		await teamCommit(env, fx, { 'src/a.js': 'export const a = 1;\nexport const a2 = 2;\n' }, '写 a');
		let id = ask();
		await run();
		let m = getMessage(env.store, id)!;
		assert.equal(m.data?.code, 'LIMIT');
		assert.match(String(m.data?.result), /2 行/);
		let msgs = messagesOf(env.store, fx.teamId).filter((x) => x.id > id);
		assert.ok(msgs.some((x) => x.dst === 'leader' && x.kind === 'system' && x.state === 'new' && /没有做/.test(x.plain)));
		assert.ok(msgs.some((x) => x.dst === 'user' && x.kind === 'notice_user' && /组长要求的合主干没有做/.test(x.plain)));
		// 冲突：主干上别人改了同一个文件
		env.cfg.team = { ...env.cfg.team, mainMaxLines: 100_000 };
		await mainCommit(env, { 'src/a.js': 'export const a = 9;\n' }, '主干上也写了 a');
		id = ask();
		await run();
		m = getMessage(env.store, id)!;
		assert.equal(m.data?.code, 'CONFLICT');
		msgs = messagesOf(env.store, fx.teamId).filter((x) => x.id > id);
		assert.ok(msgs.some((x) => x.dst === 'leader' && x.kind === 'error' && x.state === 'new' && /src\/a\.js/.test(x.plain)), '组长收到急事（会被叫醒去安排解决冲突）');
		assert.ok(msgs.some((x) => x.dst === 'user' && x.kind === 'notice_user'));
		// 组长那条 git 出错、等着再试的合主干：你要退回时作废它
		// （这一版要真有改动：合并提交本身没改东西的话，退回时 git 会说“没东西可撤销”）
		await teamCommit(env, fx, { 'src/a.js': 'export const a = 9;\n', 'src/f.js': 'export const f = 6;\n' }, '照主干改 a，再加 f');
		assert.ok((await user(env, fx)).ok);
		await git(GIT, env.repo, ['checkout', '--detach']);
		await teamCommit(env, fx, { 'src/d.js': 'export const d = 4;\n' }, '写 d');
		id = ask();
		await errorAt('after-before-tag', run);
		m = getMessage(env.store, id)!;
		assert.equal(m.state, 'pending');
		assert.ok(typeof m.data?.retry_at === 'string', '等着再试');
		const q = requestRollback(env.store, fx.teamId, true);
		m = getMessage(env.store, id)!;
		assert.equal(m.state, 'done');
		assert.equal(m.data?.code, 'SUPERSEDED');
		assert.ok(messagesOf(env.store, fx.teamId).some((x) => x.dst === 'leader' && x.state === 'new' && /作废/.test(x.plain)));
		await run();
		assert.ok(requestResult(env.store, q.id).ok, JSON.stringify(requestResult(env.store, q.id)));
		// 组长刚发、还没开始做的请求挡着时：照旧 409
		resumeTeam(env.store, fx.teamId);
		ask();
		assert.throws(() => requestRollback(env.store, fx.teamId, true), (e: unknown) => e instanceof TeamApiError && e.status === 409);
	} finally {
		await runner.stop();
	}
});

test('命令行（W6）：调度器派出去的 AI 的环境里，team merge-main / rollback / resume 等只有用户能做的命令被拒（退出码 3），只读的 show 照常', async () => {
	const env0 = await setupEnv();
	const store = new Store(workPaths(env0.cfg).db);
	trackTemp(env0.root, store);
	const env: Env = { ...env0, store };
	const fx = await makeTeam(env, ['dsh']);
	const file = path.join(env.root, 'dispatcher.config.json');
	fs.writeFileSync(file, JSON.stringify(env.cfg));
	const cli = (args: string[], extra: NodeJS.ProcessEnv) =>
		new Promise<{ code: number; out: string }>((resolve) => {
			const e: NodeJS.ProcessEnv = { ...process.env, DISPATCHER_CONFIG: file, ...extra };
			delete e.NODE_TEST_CONTEXT;
			const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(CODE_ROOT, 'src', 'cli.ts'), ...args], { env: e, windowsHide: true });
			let out = '';
			child.stdout.on('data', (d) => (out += d.toString('utf8')));
			child.stderr.on('data', (d) => (out += d.toString('utf8')));
			child.on('close', (c) => resolve({ code: c ?? -1, out }));
		});
	const ai = { DISPATCHER_AI_WORKER: '1' };
	for (const args of [
		['team', 'merge-main', String(fx.teamId)],
		['team', 'rollback', String(fx.teamId), '--confirm'],
		['team', 'resume', String(fx.teamId)],
	]) {
		const r = await cli(args, ai);
		assert.equal(r.code, 3, `${args.join(' ')}：${r.out}`);
		assert.match(r.out, /只有用户自己能运行/);
	}
	assert.equal(messagesOf(store, fx.teamId).filter((m) => m.dst === 'dispatcher').length, 0, '一条请求都没写');
	const show = await cli(['team', 'show', String(fx.teamId)], ai);
	assert.equal(show.code, 0, show.out);
});
