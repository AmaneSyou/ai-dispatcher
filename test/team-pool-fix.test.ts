// 第 3a 步挑错后补的测试（第3a步\修正结果.md）：重启后重跑验收和派活抢同一个隔间、重跑验收少了工作组检查、
// 解决冲突做到一半被丢、改派时让出分支、二进制 / 锁文件冲突、你的项目文件夹不被动、准备失败还原“谁有空谁做”、
// 合并时 git 出错不交给 AI、依赖变了重跑准备命令、上一件停下的提示词、改派放认领、准备好没开跑的重启、
// 解决冲突改了别人的文件提醒；以及测试质量挑错列的漏测路径。
// 全部假代理、系统临时目录里新建的 git 仓库，不调用任何真实 AI、不碰真实仓库
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { AgentRunInput } from '../src/adapters/types.ts';
import { DEFAULT_TEAM, workPaths } from '../src/config.ts';
import { git } from '../src/git.ts';
import { liveClaims } from '../src/team/claims.ts';
import type { PoolItem } from '../src/team/create.ts';
import { insertPoolItems } from '../src/team/create.ts';
import { teamPreGate } from '../src/team/gates.ts';
import { activeMergeTemps, mergeIntoTeam } from '../src/team/merge-team.ts';
import { assignWork, cleanMergeLeftovers, depsFingerprint, itemPassed, itemPrompt, prepareCubicle, reassignItem, retryMerges } from '../src/team/pool.ts';
import { recoverTeams } from '../src/team/recover.ts';
import type { MemberRow } from '../src/team/store.ts';
import { getMember, getTeam, insertMessage, issuesOf, membersOf, messagesOf, tx, updateMember } from '../src/team/store.ts';
import { fakeAdapter, GIT, makeTeam, runHive, setupEnv } from './team-helpers.ts';
import type { Env, TeamFixture } from './team-helpers.ts';
import { fastTeam, leadRunner, pump, until } from './team-lead-helpers.ts';

const C = ['-c', 'user.name=t', '-c', 'user.email=t@t'];
const at = () => new Date().toISOString();
const write = (dir: string, rel: string, text: string | Buffer) => {
	fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
	fs.writeFileSync(path.join(dir, rel), text);
};
const read = (dir: string, rel: string) => (fs.existsSync(path.join(dir, rel)) ? fs.readFileSync(path.join(dir, rel), 'utf8') : null);
const sha = (env: Env, ref: string) => git(GIT, env.repo, ['rev-parse', ref]).then((s) => s.trim());
const show = (env: Env, ref: string, file: string) => git(GIT, env.repo, ['show', `${ref}:${file}`]).then((s) => s.trim(), () => '');
const isMerging = async (dir: string) => (await git(GIT, dir, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']).catch(() => '')).trim() !== '';
const branchOf = async (dir: string) => (await git(GIT, dir, ['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => '')).trim();
const gitDir = async (dir: string) => (await git(GIT, dir, ['rev-parse', '--absolute-git-dir'])).trim();

const item = (over: Partial<PoolItem> = {}): PoolItem => ({ title: '一件活', spec: 's', allow: ['src/**'], to: 1, agent: null, model: null, effort: null, depends_on: [], why: '', first: false, ...over });
const addItems = (env: Env, fx: TeamFixture, items: PoolItem[]) => tx(env.store, () => insertPoolItems(env.cfg, env.store, getTeam(env.store, fx.teamId)!, items, 'leader', at()));

// 项目主干先修好 add（不然单元测试本来就过不了）
async function fixMain(env: Env): Promise<void> {
	write(env.repo, 'src/add.js', 'export const add = (a, b) => a + b;\n');
	await git(GIT, env.repo, [...C, 'commit', '-am', '修好 add']);
}

// 在隔间里从 from 拉出分支 br，写几个文件提交，然后让隔间回到分离 HEAD（不占着分支）
async function commitOn(dir: string, br: string, from: string, files: Record<string, string | Buffer>, msg: string, detach = true): Promise<string> {
	await git(GIT, dir, ['checkout', '-B', br, from]);
	for (const [f, c] of Object.entries(files)) write(dir, f, c);
	await git(GIT, dir, ['add', '-A', '--', ...Object.keys(files)]);
	await git(GIT, dir, [...C, 'commit', '-m', msg]);
	const s = (await git(GIT, dir, ['rev-parse', 'HEAD'])).trim();
	if (detach) await git(GIT, dir, ['checkout', '--detach']);
	return s;
}

// 一件 1 号的活 X（把 b 改成 10、二进制文件改成 0,1,2,3,10，已提交），之后别人先合进工作组分支（b 改成 20、二进制改成 0,9,9,9,10）
async function clashBase(opts: { lock?: boolean } = {}) {
	const env = await setupEnv();
	fastTeam(env);
	await fixMain(env);
	if (opts.lock) {
		write(env.repo, 'package-lock.json', '{\n  "v": 0\n}\n');
		await git(GIT, env.repo, ['add', 'package-lock.json']);
		await git(GIT, env.repo, [...C, 'commit', '-m', '锁文件']);
	}
	const fx = await makeTeam(env, ['dsh', 'dsh']);
	const team = getTeam(env.store, fx.teamId)!;
	const [id] = addItems(env, fx, [item({ title: '改 b', allow: ['src/**', 'img.bin', 'package-lock.json'] })]);
	const [m1, m2] = fx.members;
	const X = `team/${fx.teamId}/t${id}`;
	const start = await sha(env, fx.branch);
	const mine: Record<string, string | Buffer> = { 'src/b.js': 'export const b = 10;\n', 'img.bin': Buffer.from([0, 1, 2, 3, 10]) };
	const theirs: Record<string, string | Buffer> = { 'src/b.js': 'export const b = 20;\n', 'img.bin': Buffer.from([0, 9, 9, 9, 10]) };
	if (opts.lock) {
		mine['package-lock.json'] = '{\n  "v": 1\n}\n';
		theirs['package-lock.json'] = '{\n  "v": 2\n}\n';
	}
	await commitOn(m1.dir, X, fx.branch, mine, '本活');
	await commitOn(m2.dir, 'other', fx.branch, theirs, '别人');
	await git(GIT, env.repo, ['branch', '-f', fx.branch, 'other']);
	const tip = await sha(env, fx.branch);
	return { env, fx, team, id, m1, m2, X, tip, start };
}

// 让 1 号的隔间停在“这件活的分支 + 调度器把工作组分支合进来（冲突）”的状态
async function startResolving(env: Env, fx: TeamFixture, dir: string, X: string): Promise<void> {
	await git(GIT, dir, ['checkout', X]);
	await git(GIT, dir, ['merge', '--no-commit', '--no-ff', fx.branch]).catch(() => '');
	assert.ok(await isMerging(dir), '合并中');
}

// 组长把停下的活交出去，再像调度器领走一样改成 running
function assignAndClaim(env: Env, fx: TeamFixture, id: number, seatIdx: number | null): void {
	tx(env.store, () => reassignItem(env.store, env.cfg, getTeam(env.store, fx.teamId)!, membersOf(env.store, fx.teamId), id, seatIdx, false, at()));
	env.store.updateTask(id, { status: 'running' });
}

const seatOf = (env: Env, m: MemberRow) => getMember(env.store, m.id)!;

test('重启时验收被打断的活：先登记重跑验收，同一座位不会马上被派新活；重跑验收也做工作组检查，带冲突标记的不会合进工作组分支', async () => {
	const { env, fx, id, m1, X, tip } = await clashBase();
	await startResolving(env, fx, m1.dir, X);
	env.store.updateTask(id, { status: 'gating', team_item: 1, member_id: m1.id, agent: 'dsh', worktree: m1.dir, branch: X, base_sha: tip, allow: ['src/**', 'img.bin'] });
	updateMember(env.store, m1.id, { current_task_id: id, state: 'working' });
	const [y] = addItems(env, fx, [item({ title: '下一件' })]);
	const { runner } = leadRunner(env, { dsh: fakeAdapter([]) });
	// 和 Runner.start() 一样：恢复（不等它做完）后马上派活
	const p = recoverTeams(runner.team);
	assignWork(runner);
	assert.equal(env.store.getTask(y)!.status, 'pooled', '重跑验收还在用 1 号的隔间，不派新活给 1 号');
	await p;
	await until(() => runner.active.size === 0, '重跑验收结束');
	const t = env.store.getTask(id)!;
	assert.equal(t.status, 'needs_human', t.reason ?? '');
	assert.match(t.last_report ?? '', /✘ 冲突标记/);
	assert.equal(await show(env, fx.branch, 'src/b.js'), 'export const b = 20;', '工作组分支没动');
	assert.equal(await sha(env, fx.branch), tip);
	// 重跑完了，座位空出来照常派活
	assignWork(runner);
	assert.equal(env.store.getTask(y)!.status, 'queued');
	assert.equal(env.store.getTask(y)!.member_id, m1.id);
});

test('解决冲突做到一半停下、交回同一个人：现场原样保留（解决好的、新建的都在），不重新合；调度器自己准备到一半的（有准备标记）才清掉重来', async () => {
	const { env, fx, id, m1, X, tip } = await clashBase();
	await startResolving(env, fx, m1.dir, X);
	write(m1.dir, 'src/b.js', 'export const b = 30; // 组员手工解决\n');
	write(m1.dir, 'src/helper.js', 'export const h = 1;\n');
	env.store.updateTask(id, { status: 'needs_human', team_item: 1, member_id: m1.id, agent: 'dsh', worktree: m1.dir, branch: X, base_sha: tip, feedback: '合进工作组分支时冲突：src/b.js', feedback_by: 'merge', reason: '环境问题' });
	const { runner } = leadRunner(env, {});
	assignAndClaim(env, fx, id, null);
	assert.ok(await prepareCubicle(runner, env.store.getTask(id)!), '准备成功');
	assert.equal(read(m1.dir, 'src/b.js'), 'export const b = 30; // 组员手工解决\n');
	assert.ok(fs.existsSync(path.join(m1.dir, 'src', 'helper.js')));
	assert.ok(await isMerging(m1.dir), '合并还没提交，接着解决');
	const t = env.store.getTask(id)!;
	assert.equal(t.base_sha, tip, '基准是当时合进来的工作组分支提交');
	assert.match(t.feedback ?? '', /解决到一半的现场还在隔间里/);
	assert.ok(!fs.existsSync(path.join(await gitDir(m1.dir), 'dispatcher-prep')), '准备完标记删掉了');

	// 调度器自己准备到一半（留着准备标记）：是调度器做的，清掉重来（重新合出冲突标记）
	fs.writeFileSync(path.join(await gitDir(m1.dir), 'dispatcher-prep'), `${id}\n`);
	env.store.updateTask(id, { status: 'running', base_sha: null });
	assert.ok(await prepareCubicle(runner, env.store.getTask(id)!));
	assert.match(read(m1.dir, 'src/b.js') ?? '', /<<<<<<<[\s\S]*>>>>>>>/);
	assert.ok(!fs.existsSync(path.join(m1.dir, 'src', 'helper.js')));
});

test('改派给别人解决冲突：原来那人解决到一半的原样存进 drop 分支（不把冲突标记提交到活的分支上）；新人隔间里重新合；二进制冲突先用工作组分支的版本', async () => {
	const { env, fx, id, m1, m2, X, tip } = await clashBase();
	await startResolving(env, fx, m1.dir, X);
	write(m1.dir, 'src/b.js', 'export const b = 30; // 一号解决到一半\n');
	write(m1.dir, 'src/helper.js', 'export const h = 1;\n');
	env.store.updateTask(id, { status: 'needs_human', team_item: 1, member_id: m1.id, agent: 'dsh', worktree: m1.dir, branch: X, base_sha: tip, feedback: '合进工作组分支时冲突：src/b.js', feedback_by: 'merge', reason: '冲突' });
	const xHead = await sha(env, X);
	const { runner } = leadRunner(env, {});
	assignAndClaim(env, fx, id, 2);
	assert.ok(await prepareCubicle(runner, env.store.getTask(id)!), '准备成功');
	// 1 号的隔间：让出分支、清干净；解决到一半的存在 drop 分支
	assert.equal(await branchOf(m1.dir), '', '1 号改成分离 HEAD');
	assert.ok(!(await isMerging(m1.dir)));
	const drops = (await git(GIT, env.repo, ['branch', '--list', `team/${fx.teamId}/drop-m1-*`, '--format=%(refname:short)'])).trim().split('\n').filter(Boolean);
	assert.equal(drops.length, 1, '存了一个 drop 分支');
	assert.match(await show(env, drops[0], 'src/b.js'), /一号解决到一半/);
	assert.match(await show(env, drops[0], 'src/helper.js'), /h = 1/);
	assert.equal(await sha(env, X), xHead, '活的分支上没有多出带冲突标记的提交');
	// 2 号的隔间：在这件活的分支上，重新合出冲突
	assert.equal(await branchOf(m2.dir), X);
	assert.match(read(m2.dir, 'src/b.js') ?? '', /<<<<<<<[\s\S]*10[\s\S]*=======[\s\S]*20[\s\S]*>>>>>>>/);
	// 二进制文件 git 标不出冲突：先用工作组分支（别人已经合进去的）那版
	assert.deepEqual([...fs.readFileSync(path.join(m2.dir, 'img.bin'))], [0, 9, 9, 9, 10]);
	const t = env.store.getTask(id)!;
	assert.equal(t.base_sha, tip);
	assert.match(t.feedback ?? '', new RegExp(`存在分支 ${drops[0].replace(/[/]/g, '\\/')}`));
	assert.match(t.feedback ?? '', /git 标不出冲突[\s\S]*img\.bin[\s\S]*工作组分支上的版本/);
	assert.match(t.feedback ?? '', /冲突的文件：src\/b\.js/);
	// 验收前查冲突：b.js 里还有标记就判失败；二进制那个已经解决，不算
	const g = await teamPreGate(env.cfg, env.store, t, at());
	const mark = g.extra.find((x) => x.name === '冲突标记')!;
	assert.equal(mark.ok, false);
	assert.match(mark.detail, /src\/b\.js/);
	assert.doesNotMatch(mark.detail, /img\.bin/);
});

test('上一件留下的改动：在它自己活的分支上的提交到那件活的分支；不在任何活的分支上的存进 drop 分支；新活的隔间是干净的', async () => {
	const env = await setupEnv();
	fastTeam(env);
	const fx = await makeTeam(env, ['dsh', 'dsh']);
	const [m1, m2] = fx.members;
	const [p, q, r] = addItems(env, fx, [item({ title: 'P' }), item({ title: 'Q' }), item({ title: 'R', to: 2 })]);
	const P = `team/${fx.teamId}/t${p}`;
	await commitOn(m1.dir, P, fx.branch, { 'src/p.js': 'p1\n' }, 'P 第一版', false);
	write(m1.dir, 'src/p.js', 'p2 没提交\n');
	env.store.updateTask(p, { status: 'needs_human', team_item: 1, member_id: m1.id, worktree: m1.dir, branch: P, base_sha: await sha(env, fx.branch), reason: '用完轮数' });
	const { runner } = leadRunner(env, {});
	env.store.updateTask(q, { status: 'running', team_item: 1, branch: `team/${fx.teamId}/t${q}`, worktree: m1.dir });
	assert.ok(await prepareCubicle(runner, env.store.getTask(q)!));
	assert.equal(await show(env, P, 'src/p.js'), 'p2 没提交', '提交到了 P 自己的分支');
	assert.match((await git(GIT, env.repo, ['log', '-1', '--format=%s', P])).trim(), /\[未完成\]/);
	assert.equal(await branchOf(m1.dir), `team/${fx.teamId}/t${q}`);
	assert.equal((await git(GIT, m1.dir, ['status', '--porcelain'])).trim(), '', '新活的隔间是干净的');
	assert.equal(env.store.getTask(p)!.worktree, null, '旧活不再指着这个隔间');
	assert.equal(env.store.getTask(p)!.last_worktree, m1.dir);
	// 2 号在自己的初始分支上留了改动（不是哪件活的）：存进 drop 分支
	write(m2.dir, 'src/loose.js', 'loose\n');
	env.store.updateTask(r, { status: 'running', team_item: 1, branch: `team/${fx.teamId}/t${r}`, worktree: m2.dir });
	assert.ok(await prepareCubicle(runner, env.store.getTask(r)!));
	const drops = (await git(GIT, env.repo, ['branch', '--list', `team/${fx.teamId}/drop-m2-*`, '--format=%(refname:short)'])).trim().split('\n').filter(Boolean);
	assert.equal(drops.length, 1);
	assert.equal(await show(env, drops[0], 'src/loose.js'), 'loose');
	assert.ok(!fs.existsSync(path.join(m2.dir, 'src', 'loose.js')));
	assert.equal(await branchOf(m2.dir), `team/${fx.teamId}/t${r}`);
});

test('组长让人接着做：检出原来的分支、之前的提交还在、基准是分叉点；解决冲突中途停下的接着做：不切分支、基准是合进来的工作组分支提交', async () => {
	const env = await setupEnv();
	fastTeam(env);
	const fx = await makeTeam(env, ['dsh', 'dsh']);
	const [m1] = fx.members;
	const [s] = addItems(env, fx, [item({ title: 'S' })]);
	const S = `team/${fx.teamId}/t${s}`;
	const start = await sha(env, fx.branch);
	const c1 = await commitOn(m1.dir, S, fx.branch, { 'src/s.js': 's1\n' }, 'S 做了一半');
	// 之后工作组分支前进了（别人的活）
	await commitOn(fx.members[1].dir, 'other', fx.branch, { 'src/o.js': 'o\n' }, '别人');
	await git(GIT, env.repo, ['branch', '-f', fx.branch, 'other']);
	env.store.updateTask(s, { status: 'needs_human', team_item: 1, member_id: m1.id, worktree: null, branch: S, base_sha: start, reason: '2 轮没过验收' });
	const { runner } = leadRunner(env, {});
	assignAndClaim(env, fx, s, null);
	assert.equal(env.store.getTask(s)!.feedback_by, 'resume');
	assert.ok(await prepareCubicle(runner, env.store.getTask(s)!));
	assert.equal(await branchOf(m1.dir), S);
	assert.equal((await git(GIT, m1.dir, ['rev-parse', 'HEAD'])).trim(), c1, '之前的提交还在，没有从工作组分支重新拉');
	assert.equal(env.store.getTask(s)!.base_sha, start, '基准是这件活的分叉点');

	// 解决冲突那一轮被守卫叫停（意见已清空、合并没提交、改动已暂存）：组长交回 → 走“接着做”，但不切分支、基准是 MERGE_HEAD
	const b = await clashBase();
	await startResolving(b.env, b.fx, b.m1.dir, b.X);
	write(b.m1.dir, 'src/b.js', 'export const b = 30;\n');
	await git(GIT, b.m1.dir, ['add', '-A', '--', 'src', 'img.bin']);
	b.env.store.updateTask(b.id, { status: 'needs_human', team_item: 1, member_id: b.m1.id, agent: 'dsh', worktree: b.m1.dir, branch: b.X, base_sha: b.tip, feedback: null, feedback_by: null, reason: '验收守卫要求人工检查' });
	const r2 = leadRunner(b.env, {}).runner;
	assignAndClaim(b.env, b.fx, b.id, null);
	assert.ok(await prepareCubicle(r2, b.env.store.getTask(b.id)!), '准备成功（不再因为“先解决索引”失败）');
	const t = b.env.store.getTask(b.id)!;
	assert.equal(t.base_sha, b.tip, '基准是工作组分支提交，别人的改动不算这件活的');
	assert.ok(await isMerging(b.m1.dir));
	assert.equal(read(b.m1.dir, 'src/b.js'), 'export const b = 30;\n');
	assert.match(t.feedback ?? '', /没合完的合并/);
});

test('这件活的分支检出在你的项目文件夹里：调度器不动你的文件夹（不提交、不切走），准备失败并说清楚', async () => {
	const { env, fx, id, m1, X, tip } = await clashBase();
	env.store.updateTask(id, { status: 'needs_human', team_item: 1, member_id: m1.id, agent: 'dsh', worktree: null, branch: X, base_sha: tip, reason: '2 轮没过' });
	await git(GIT, env.repo, ['checkout', X]);
	write(env.repo, 'README.md', '我自己写的笔记\n');
	const before = await sha(env, X);
	const { runner } = leadRunner(env, {});
	assignAndClaim(env, fx, id, 2);
	assert.equal(await prepareCubicle(runner, env.store.getTask(id)!), null);
	assert.equal(await branchOf(env.repo), X, '你的文件夹还在原来的分支上');
	assert.match((await git(GIT, env.repo, ['status', '--porcelain'])).trim(), /README\.md/, '你的改动还在、没被提交');
	assert.equal(await sha(env, X), before, '没有替你提交');
	const t = env.store.getTask(id)!;
	assert.equal(t.status, 'pooled');
	assert.match(t.reason ?? '', /不是本组哪个组员的隔间/);
	await git(GIT, env.repo, ['checkout', '-f', 'main']);
});

test('隔间准备失败：“谁有空谁做”的活还原成谁都能接（别的座位接得到）；偶尔一次不停用座位、给出锁文件的处理办法；30 分钟里连着 3 次才停用并告诉你', async () => {
	const env = await setupEnv();
	fastTeam(env);
	const fx = await makeTeam(env, ['dsh', 'dsh']);
	const [m1, m2] = fx.members;
	const [a] = addItems(env, fx, [item({ title: '谁有空谁做', to: null })]);
	const orig = env.store.getTask(a)!;
	const { runner } = leadRunner(env, { dsh: fakeAdapter([]) });
	assignWork(runner);
	assert.equal(env.store.getTask(a)!.member_id, m1.id);
	// 1 号隔间里有 git 锁文件残留：切分支会失败
	const lock = path.join(await gitDir(m1.dir), 'index.lock');
	fs.writeFileSync(lock, '');
	env.store.updateTask(a, { status: 'running' });
	assert.equal(await prepareCubicle(runner, env.store.getTask(a)!), null);
	const A = env.store.getTask(a)!;
	assert.deepEqual([A.status, A.member_id, A.agent, A.model, A.effort, A.pool_orig], ['pooled', null, orig.agent, orig.model, orig.effort, null], '还原成派之前的样子');
	assert.equal(seatOf(env, m1).state, 'idle', '偶尔一次不停用');
	const msg = messagesOf(env.store, fx.teamId).filter((m) => m.task_id === a && /准备隔间失败/.test(m.plain));
	assert.equal(msg.length, 1);
	assert.match(msg[0].plain, /锁文件/);
	assert.equal(msg[0].state, 'logged', '第一次不急着叫醒组长');
	// 1 号暂时不接活：2 号能接到这件
	updateMember(env.store, m1.id, { state: 'quota' });
	assignWork(runner);
	assert.equal(env.store.getTask(a)!.member_id, m2.id, '没有钉在 1 号身上');
	updateMember(env.store, m1.id, { state: 'idle' });
	// 指定给 1 号的活连着失败：第 3 次停用 1 号，叫醒组长、告诉你
	const [b] = addItems(env, fx, [item({ title: '指定 1 号' })]);
	for (let i = 0; i < 2; i++) {
		env.store.updateTask(b, { status: 'running', member_id: m1.id, worktree: m1.dir, branch: `team/${fx.teamId}/t${b}`, base_sha: null });
		assert.equal(await prepareCubicle(runner, env.store.getTask(b)!), null);
		assert.equal(env.store.getTask(b)!.member_id, m1.id, '指定了座位的还是那个座位');
	}
	assert.equal(seatOf(env, m1).state, 'blocked');
	const last = messagesOf(env.store, fx.teamId).filter((m) => /准备隔间失败/.test(m.plain));
	assert.ok(last.some((m) => m.dst === 'leader' && m.kind === 'error' && m.state === 'new' && /连着失败了 3 次/.test(m.plain)));
	assert.ok(last.some((m) => m.dst === 'user'));
	fs.rmSync(lock);
});

test('合进工作组分支时 git 自己出错（分支锁文件残留）：不当成冲突、不交给 AI；隔几分钟自动再合，还不行才停下交给你；工作组分支被别的文件夹检出着也不移动', async () => {
	const env = await setupEnv();
	fastTeam(env, { mergeRetries: 1, mergeRetryMinutes: 0 });
	await fixMain(env);
	const fx = await makeTeam(env, ['dsh']);
	const [m1] = fx.members;
	const [a] = addItems(env, fx, [item({ title: 'A' })]);
	const A = `team/${fx.teamId}/t${a}`;
	const base = await sha(env, fx.branch);
	await commitOn(m1.dir, A, fx.branch, { 'src/a.js': 'export const a = 1;\n' }, 'A', false);
	env.store.updateTask(a, { status: 'passed', team_item: 1, member_id: m1.id, agent: 'dsh', worktree: m1.dir, branch: A, base_sha: base });
	updateMember(env.store, m1.id, { state: 'working', current_task_id: a });
	const common = (await git(GIT, env.repo, ['rev-parse', '--git-common-dir'])).trim();
	const lock = `${path.resolve(env.repo, common, 'refs', 'heads', ...fx.branch.split('/'))}.lock`;
	fs.writeFileSync(lock, '');
	const { runner } = leadRunner(env, {});
	await itemPassed(runner, env.store.getTask(a)!);
	let t = env.store.getTask(a)!;
	assert.equal(t.status, 'passed', '还是做完了，等着再合');
	assert.equal(t.feedback_by, null, '不是冲突');
	assert.match(t.reason ?? '', /git 出错（不是冲突）[\s\S]*锁文件[\s\S]*自动再合/);
	assert.equal(seatOf(env, m1).current_task_id, a, '座位等着（下一件要在它合进去之后开工）');
	assert.ok(!messagesOf(env.store, fx.teamId).some((m) => m.dst === 'leader' && m.kind === 'error'), '没让组长派人');
	// 到点再合，还是不行：停下交给你
	assert.equal(retryMerges(runner), 1);
	await until(() => runner.active.size === 0, '再合一次');
	t = env.store.getTask(a)!;
	assert.equal(t.status, 'needs_human');
	assert.equal(t.feedback_by, null);
	assert.match(t.reason ?? '', /已经自动再合了 1 次/);
	assert.ok(issuesOf(env.store, fx.teamId, 'open').some((i) => i.kind === 'merge_error' && i.owner === 'user' && i.task_id === a));
	assert.ok(messagesOf(env.store, fx.teamId).some((m) => m.dst === 'user' && /没有丢/.test(m.plain)));
	assert.ok(!messagesOf(env.store, fx.teamId).some((m) => m.dst === 'leader' && m.kind === 'error'));
	assert.equal(seatOf(env, m1).state, 'idle');
	assert.equal(await sha(env, fx.branch), base, '工作组分支没动');
	fs.rmSync(lock);
	// 工作组分支被你另开的文件夹检出着：不移动它
	env.store.updateTask(a, { status: 'passed' });
	const look = path.join(env.root, '看看');
	await git(GIT, env.repo, ['worktree', 'add', look, fx.branch]);
	const res = await mergeIntoTeam(env.cfg, env.store, a);
	assert.equal(res.ok, false);
	assert.ok(!res.ok && res.kind === 'error' && /正检出在/.test(res.message), JSON.stringify(res));
	assert.equal(await sha(env, fx.branch), base);
	await git(GIT, env.repo, ['worktree', 'remove', '--force', look]);
	// 处理好后再合：合进去
	const ok = await mergeIntoTeam(env.cfg, env.store, a);
	assert.ok(ok.ok, JSON.stringify(ok));
});

test('依赖文件变了（别人合进来新的 package.json）：开工前删掉“准备好了”的标记重跑准备命令；没变不重跑；准备命令跑完记下依赖指纹', async () => {
	const env = await setupEnv();
	fastTeam(env);
	env.cfg.projects.p.setup = [{ name: '准备', cmd: 'node -e "0"', timeoutMinutes: 1 }];
	const fx = await makeTeam(env, ['dsh']);
	const [m1] = fx.members;
	const [a, b] = addItems(env, fx, [item({ title: 'A' }), item({ title: 'B' })]);
	const { runner } = leadRunner(env, {});
	const marker = path.join(await gitDir(m1.dir), 'dispatcher-setup-ok');
	// 准备命令跑完：标记里记了依赖指纹
	env.store.updateTask(a, { status: 'running', worktree: m1.dir });
	assert.equal(await runner.prepare(env.store.getTask(a)!, env.cfg.projects.p, m1.dir), null);
	assert.match(fs.readFileSync(marker, 'utf8'), new RegExp(`deps=${await depsFingerprint(GIT, m1.dir)}`));
	// 别人改了 package.json 合进工作组分支
	await commitOn(m1.dir, 'other', fx.branch, { 'package.json': '{"type":"module","dependencies":{"x":"1"}}\n' }, '加依赖');
	await git(GIT, env.repo, ['branch', '-f', fx.branch, 'other']);
	env.store.updateTask(a, { branch: `team/${fx.teamId}/t${a}` });
	assert.ok(await prepareCubicle(runner, env.store.getTask(a)!));
	assert.ok(!fs.existsSync(marker), '依赖变了：标记删掉，开工前会重跑准备命令');
	assert.ok(env.store.recentEvents(50, a).some((e) => /重跑一次准备命令/.test(e.message)));
	// 重跑完（记下新指纹），下一件依赖没变：不重跑
	assert.equal(await runner.prepare(env.store.getTask(a)!, env.cfg.projects.p, m1.dir), null);
	env.store.updateTask(a, { status: 'merged' });
	env.store.updateTask(b, { status: 'running', worktree: m1.dir, branch: `team/${fx.teamId}/t${b}` });
	assert.ok(await prepareCubicle(runner, env.store.getTask(b)!));
	assert.ok(fs.existsSync(marker), '依赖没变，不重跑');
});

test('同一会话的下一件：上一件停下了（没合进去）时，提示词照实说它停下了、不用管，不冒充“已经合进去”', async () => {
	const env = await setupEnv();
	fastTeam(env);
	const fx = await makeTeam(env, ['dsh']);
	const [m1] = fx.members;
	const [p] = addItems(env, fx, [item({ title: '上一件' })]);
	const { runner } = leadRunner(env, { dsh: fakeAdapter([]) });
	assignWork(runner);
	env.store.updateTask(p, { status: 'needs_human', reason: 'DeepSeek 2 轮未通过验收，交给组长决定' });
	updateMember(env.store, m1.id, { session_id: 's1', state: 'idle', current_task_id: null });
	const [q] = addItems(env, fx, [item({ title: '这一件' })]);
	assignWork(runner);
	const Q = env.store.getTask(q)!;
	assert.equal(Q.session_id, 's1');
	const text = itemPrompt(runner, Q, env.cfg.projects.p, [], null);
	assert.match(text, new RegExp(`上一件 #${p}「上一件」没有合进工作组分支，停下交给组长处理了（DeepSeek 2 轮未通过验收`));
	assert.doesNotMatch(text, /已经验收通过/);
});

test('组长把活改派给别的座位：原来那人在这件活上的认领放掉；交回同一个人时认领留着', async () => {
	const env = await setupEnv();
	fastTeam(env);
	const fx = await makeTeam(env, ['dsh', 'dsh']);
	const [m1] = fx.members;
	const [p, q] = addItems(env, fx, [item({ title: 'P' }), item({ title: 'Q' })]);
	const claim = (taskId: number, f: string) =>
		env.store.db.prepare('insert into team_claims (team_id, member_id, task_id, path_norm, path_show, by_ruling, created_at) values (?, ?, ?, ?, ?, 0, ?)').run(fx.teamId, m1.id, taskId, f, f, at());
	claim(p, 'src/a.js');
	claim(q, 'src/q.js');
	for (const id of [p, q]) env.store.updateTask(id, { status: 'needs_human', team_item: 1, member_id: m1.id, branch: `team/${fx.teamId}/t${id}`, base_sha: 'x', reason: '停下' });
	tx(env.store, () => reassignItem(env.store, env.cfg, getTeam(env.store, fx.teamId)!, membersOf(env.store, fx.teamId), p, 2, false, at()));
	tx(env.store, () => reassignItem(env.store, env.cfg, getTeam(env.store, fx.teamId)!, membersOf(env.store, fx.teamId), q, null, false, at()));
	const live = liveClaims(env.store, fx.teamId);
	assert.ok(!live.some((c) => c.task_id === p), '改派给 2 号：放掉');
	assert.ok(live.some((c) => c.task_id === q), '交回同一个人：留着');
});

test('重启恢复：隔间已经准备好、组员还没开工（一轮都没开始）的，直接放回队列开工，不算被打断、不换成“接着做”', async () => {
	const env = await setupEnv();
	fastTeam(env);
	const fx = await makeTeam(env, ['dsh', 'dsh']);
	const [m1, m2] = fx.members;
	const [a, b] = addItems(env, fx, [item({ title: 'A' }), item({ title: 'B', to: 2 })]);
	const tip = await sha(env, fx.branch);
	env.store.updateTask(a, { status: 'running', team_item: 1, member_id: m1.id, worktree: m1.dir, branch: `team/${fx.teamId}/t${a}`, base_sha: tip, feedback: '冲突说明', feedback_by: 'merge' });
	// 对照：B 已经开始过一轮（有 attempts 记录）→ 照旧按“被打断、接着做”
	env.store.updateTask(b, { status: 'running', team_item: 1, member_id: m2.id, worktree: m2.dir, branch: `team/${fx.teamId}/t${b}`, base_sha: tip });
	env.store.addAttempt(b, 1, 'dsh', path.join(env.root, 'b.log'));
	const { runner } = leadRunner(env, {});
	await recoverTeams(runner.team);
	const A = env.store.getTask(a)!;
	assert.deepEqual([A.status, A.feedback_by, A.feedback, A.interrupt_count, A.base_sha], ['queued', 'merge', '冲突说明', 0, tip]);
	const B = env.store.getTask(b)!;
	assert.equal(B.status, 'queued');
	assert.equal(B.interrupt_count, 1);
	assert.match(B.feedback_by ?? '', /^restart/);
});

test('解决冲突时改了这件活本来没改过的文件（别人合进去的）：不判失败，但提醒组长确认没有把别人的改动改回去', async () => {
	const { env, fx, id, m1, X, tip } = await clashBase();
	await startResolving(env, fx, m1.dir, X);
	write(m1.dir, 'src/b.js', 'export const b = 30;\n');
	await git(GIT, m1.dir, ['checkout', '--theirs', '--', 'img.bin']);
	write(m1.dir, 'src/add.js', 'export const add = () => 0; // 改回去了\n');
	env.store.updateTask(id, { status: 'gating', team_item: 1, member_id: m1.id, worktree: m1.dir, branch: X, base_sha: tip });
	const g = await teamPreGate(env.cfg, env.store, env.store.getTask(id)!, at());
	assert.ok(g.warnings.some((w) => /本来没改过的文件：src\/add\.js/.test(w)), g.warnings.join('\n'));
	assert.ok(!g.warnings.some((w) => /本来没改过的文件：[^（]*src\/b\.js/.test(w)), 'b.js 是这件活自己改的，不算');
	assert.ok(messagesOf(env.store, fx.teamId).some((m) => m.dst === 'leader' && m.state === 'new' && /src\/add\.js/.test(m.plain)));
	assert.equal(g.extra.find((x) => x.name === '冲突标记')!.ok, true);
});

test('锁文件冲突：解决冲突时调度器用工作组分支的版本、按现在的内容重记代跑时的锁文件哈希，验收不把它当成组员手改', async () => {
	const { env, fx, id, m1, X, tip } = await clashBase({ lock: true });
	const hash = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
	const reqId = insertMessage(env.store, fx.teamId, {
		src: 'member:1',
		dst: 'leader',
		kind: 'request',
		state: 'done',
		task_id: id,
		data: { kind: 'install', locks: { 'package-lock.json': hash('{\n  "v": 1\n}\n') } },
		plain: '代跑安装',
		created_at: at(),
	});
	env.store.updateTask(id, { status: 'needs_human', team_item: 1, member_id: m1.id, agent: 'dsh', worktree: m1.dir, branch: X, base_sha: tip, feedback: '冲突', feedback_by: 'merge', reason: '冲突' });
	const { runner } = leadRunner(env, {});
	assignAndClaim(env, fx, id, null);
	assert.ok(await prepareCubicle(runner, env.store.getTask(id)!));
	// 检出时 git 可能按本机设置把换行改成 CRLF：比内容时去掉 \r，比哈希用隔间里实际的文件
	const now = read(m1.dir, 'package-lock.json') ?? '';
	assert.equal(now.replace(/\r/g, ''), '{\n  "v": 2\n}\n', '用工作组分支上的版本');
	const msg = messagesOf(env.store, fx.teamId).find((m) => m.id === reqId)!;
	assert.equal((msg.data as { locks: Record<string, string> }).locks['package-lock.json'], hash(now), '按现在的内容重记');
	const t = env.store.getTask(id)!;
	assert.match(t.feedback ?? '', /package-lock\.json[\s\S]*request --kind install/);
	// 组员解决 b.js 后验收：锁文件那项通过
	write(m1.dir, 'src/b.js', 'export const b = 30;\n');
	const g = await teamPreGate(env.cfg, env.store, t, at());
	assert.equal(g.extra.find((x) => x.name === '锁文件')?.ok, true, JSON.stringify(g.extra));
});

test('合并后检查没过 / 守卫要人看 / 复核没放行：各自停下、座位空出来；前者交给组长（再派回去时说明“没有文本冲突”），后两者分别交给你、组长', async () => {
	// 合并后检查没过：项目主干的单元测试本来就过不了（add 没修好），合进去后再跑必然失败
	const env = await setupEnv();
	fastTeam(env);
	const fx = await makeTeam(env, ['dsh']);
	const [m1] = fx.members;
	const [a, b, c] = addItems(env, fx, [item({ title: 'A' }), item({ title: 'B' }), item({ title: 'C' })]);
	const base = await sha(env, fx.branch);
	const A = `team/${fx.teamId}/t${a}`;
	await commitOn(m1.dir, A, fx.branch, { 'src/a.js': 'export const a = 1;\n' }, 'A');
	env.store.updateTask(a, { status: 'passed', team_item: 1, member_id: m1.id, agent: 'dsh', worktree: m1.dir, branch: A, base_sha: base });
	updateMember(env.store, m1.id, { state: 'working', current_task_id: a });
	const { runner } = leadRunner(env, {});
	await itemPassed(runner, env.store.getTask(a)!);
	let t = env.store.getTask(a)!;
	assert.equal(t.status, 'needs_human');
	assert.equal(t.feedback_by, 'merge');
	assert.match(t.feedback ?? '', /检查没通过/);
	assert.equal(await sha(env, fx.branch), base, '工作组分支没动');
	assert.deepEqual([seatOf(env, m1).state, seatOf(env, m1).current_task_id], ['idle', null]);
	assert.ok(issuesOf(env.store, fx.teamId, 'open').some((i) => i.kind === 'merge_conflict' && i.owner === 'leader' && /合并后检查没过/.test(i.title)));
	assert.ok(messagesOf(env.store, fx.teamId).some((m) => m.dst === 'leader' && m.kind === 'error' && m.state === 'new' && /检查没通过/.test(m.plain)));
	assignAndClaim(env, fx, a, null);
	assert.ok(await prepareCubicle(runner, env.store.getTask(a)!));
	assert.match(env.store.getTask(a)!.feedback ?? '', /没有文本冲突（之前没过的可能是合并后的检查）/);

	// 守卫要人看（退出码 75）：交给你
	env.cfg.projects.p.gates = [{ name: '守卫', cmd: 'node -e "process.exit(75)"', timeoutMinutes: 1 }];
	const B = `team/${fx.teamId}/t${b}`;
	await git(GIT, m1.dir, ['checkout', '--detach']);
	await commitOn(m1.dir, B, fx.branch, { 'src/bb.js': 'export const bb = 1;\n' }, 'B');
	env.store.updateTask(b, { status: 'passed', team_item: 1, member_id: m1.id, agent: 'dsh', worktree: m1.dir, branch: B, base_sha: base });
	updateMember(env.store, m1.id, { state: 'working', current_task_id: b });
	await itemPassed(runner, env.store.getTask(b)!);
	t = env.store.getTask(b)!;
	assert.equal(t.status, 'needs_human');
	assert.notEqual(t.feedback_by, 'merge');
	assert.ok(issuesOf(env.store, fx.teamId, 'open').some((i) => i.task_id === b && i.owner === 'user'));
	assert.ok(messagesOf(env.store, fx.teamId).some((m) => m.task_id === b && m.dst === 'user'));
	assert.equal(seatOf(env, m1).current_task_id, null);

	// 复核没放行（普通任务会“交给你验收、不自动合并”）：工作组的活停下交给组长
	env.store.updateTask(c, { status: 'gating', team_item: 1, member_id: m1.id, agent: 'dsh', worktree: m1.dir, branch: B, base_sha: base });
	updateMember(env.store, m1.id, { state: 'working', current_task_id: c });
	await runner.finishPassed(env.store.getTask(c)!, '复核用完返工次数', { noAutoMerge: true });
	t = env.store.getTask(c)!;
	assert.equal(t.status, 'needs_human');
	assert.deepEqual([seatOf(env, m1).state, seatOf(env, m1).current_task_id], ['idle', null]);
	assert.ok(messagesOf(env.store, fx.teamId).some((m) => m.task_id === c && m.dst === 'leader' && /没有自动合进工作组分支/.test(m.plain)));
	assert.equal(await sha(env, fx.branch), base);
});

test('派活规则补测：活自己写了模型 / 强度不被座位覆盖（只写一半也按活的）；依赖没合进去的跳过、先派能做的；同一家“已派出没开跑的”占着运行数', async () => {
	const env = await setupEnv();
	fastTeam(env);
	env.cfg.agents.claude = { enabled: true, concurrency: 2, maxAttempts: 2, timeoutMinutes: 1 };
	const fx = await makeTeam(env, ['claude', 'dsh', 'dsh']);
	const [sc, s1, s2] = fx.members;
	env.store.db.prepare(`update team_members set model = 'claude-seat', effort = 'xhigh' where id = ?`).run(sc.id);
	const [x, y] = addItems(env, fx, [item({ title: '写全了', to: null, agent: 'claude', model: 'claude-x', effort: 'low' }), item({ title: '只写模型', to: null, agent: 'claude', model: 'claude-y' })]);
	const { runner } = leadRunner(env, { dsh: fakeAdapter([]), claude: fakeAdapter([], 'claude') });
	// DeepSeek 两个座位先占着（下面再测），这里只看 Claude 座位
	updateMember(env.store, s1.id, { state: 'quota' });
	updateMember(env.store, s2.id, { state: 'quota' });
	assignWork(runner);
	assert.deepEqual([env.store.getTask(x)!.member_id, env.store.getTask(x)!.model, env.store.getTask(x)!.effort], [sc.id, 'claude-x', 'low']);
	env.store.updateTask(x, { status: 'merged' });
	assignWork(runner);
	assert.deepEqual([env.store.getTask(y)!.member_id, env.store.getTask(y)!.model, env.store.getTask(y)!.effort], [sc.id, 'claude-y', null], '只写了模型：强度不用座位的 xhigh');

	// 依赖：1 号只有一件“要等 #A 合进去”的活 + 一件谁有空谁做：先派后者
	updateMember(env.store, s1.id, { state: 'idle' });
	const [pa] = addItems(env, fx, [item({ title: 'A', to: 3 })]);
	updateMember(env.store, s2.id, { state: 'quota' });
	const [pb, pc] = addItems(env, fx, [item({ title: 'B 等 A', to: 2, depends_on: [pa] }), item({ title: '谁有空谁做', to: null })]);
	assignWork(runner);
	assert.equal(env.store.getTask(pb)!.status, 'pooled', '依赖没合进去，不派');
	assert.equal(env.store.getTask(pc)!.member_id, s1.id, '先派能做的');
	assert.equal(env.store.getTask(pa)!.status, 'pooled', '3 号暂时不接活');

	// 同一家两个座位、同时运行数 1：一次只派出一件（已派出没开跑的也占位置）
	env.store.updateTask(pc, { status: 'merged' });
	env.store.updateTask(pb, { status: 'cancelled' });
	env.cfg.agents.dsh.concurrency = 1;
	updateMember(env.store, s2.id, { state: 'idle' });
	const [q1, q2] = addItems(env, fx, [item({ title: 'Q1', to: 2 }), item({ title: 'Q2', to: 3 })]);
	env.store.updateTask(pa, { status: 'cancelled' });
	assignWork(runner);
	assert.equal([q1, q2].filter((id) => env.store.getTask(id)!.status === 'queued').length, 1);
});

test('会话接不上：座位上的会话一起清掉、这件算新会话的第 1 件；默认连续上限 15；streakAction=stop 时座位停用并告诉组长', async () => {
	assert.equal(DEFAULT_TEAM.maxStreak, 15, '用户定的数字');
	const env = await setupEnv();
	fastTeam(env);
	await fixMain(env);
	const fx = await makeTeam(env, ['dsh']);
	const [m1] = fx.members;
	updateMember(env.store, m1.id, { session_id: 'old', streak: 3 });
	const [p] = addItems(env, fx, [item({ title: 'P' })]);
	const adapter = fakeAdapter([
		() => ({ outcome: 'error', errorCode: 'SESSION_INVALID', errorMessage: '会话不在了', sessionId: null }),
		(i: AgentRunInput) => {
			write(i.worktree, 'src/p.js', 'export const p = 1;\n');
			return { sessionId: 'new' };
		},
	]);
	const { runner, logs } = leadRunner(env, { dsh: adapter });
	const stop = pump(runner);
	try {
		await until(() => env.store.getTask(p)!.status === 'merged', `P 合进去\n${logs.join('\n')}`, 60_000);
	} finally {
		stop();
		await runner.stop();
	}
	assert.equal(adapter.inputs[0].sessionId, 'old');
	assert.equal(adapter.inputs[1].sessionId, null, '换新会话');
	assert.equal(seatOf(env, m1).session_id, 'new');
	assert.equal(seatOf(env, m1).streak, 1, '新会话的第 1 件');

	// 连续上限到了、设置是 stop：座位停用、急消息给组长、活还在池里
	env.cfg.team = { ...env.cfg.team, streakAction: 'stop' };
	env.store.db.prepare('update teams set max_streak = 2 where id = ?').run(fx.teamId);
	updateMember(env.store, m1.id, { streak: 2, state: 'idle' });
	const [q] = addItems(env, fx, [item({ title: 'Q' })]);
	const r2 = leadRunner(env, { dsh: fakeAdapter([]) }).runner;
	assignWork(r2);
	assert.equal(seatOf(env, m1).state, 'stopped');
	assert.equal(env.store.getTask(q)!.status, 'pooled');
	assert.ok(messagesOf(env.store, fx.teamId).some((m) => m.dst === 'leader' && m.kind === 'error' && m.state === 'new' && /连续做了 2 件/.test(m.plain)));
});

test('合并临时副本清理只删超过 1 小时的 _merge-team…（正在用的、合进主干用的都不动）；hive tasks 显示“谁有空谁做”的件数和最近做完的', async () => {
	const env = await setupEnv();
	fastTeam(env);
	const root = workPaths(env.cfg).worktrees;
	const mk = (name: string, ageMs: number) => {
		const d = path.join(root, name);
		fs.mkdirSync(d, { recursive: true });
		fs.writeFileSync(path.join(d, 'x.txt'), 'x');
		const t = new Date(Date.now() - ageMs);
		fs.utimesSync(d, t, t);
		return d;
	};
	const old = mk('_merge-team1-t1-old', 2 * 3600_000);
	const fresh = mk('_merge-team1-t2-new', 0);
	const main = mk('_merge-12-x', 2 * 3600_000);
	const busy = mk('_merge-team1-t3-busy', 2 * 3600_000);
	activeMergeTemps.add(busy);
	try {
		assert.equal(await cleanMergeLeftovers(env.cfg, [], Date.now()), 1);
	} finally {
		activeMergeTemps.delete(busy);
	}
	assert.deepEqual([old, fresh, main, busy].map((d) => fs.existsSync(d)), [false, true, true, true]);

	const fx = await makeTeam(env, ['dsh']);
	const [m1] = fx.members;
	const [done] = addItems(env, fx, [item({ title: '做完的' })]);
	env.store.updateTask(done, { status: 'merged', team_item: 1 });
	addItems(env, fx, [item({ title: '谁有空谁做', to: null })]);
	const { runner } = leadRunner(env, {});
	runner.team.writeViews(getTeam(env.store, fx.teamId)!, membersOf(env.store, fx.teamId), Date.now(), true);
	const r = await runHive(m1.dir, ['tasks'], null);
	assert.equal(r.code, 0, r.out);
	assert.match(r.out, /任务池里还有 1 件“谁有空谁做”的活你也能接/);
	assert.match(r.out, new RegExp(`你最近做完（已合进工作组分支）：#${done}「做完的」`));
});

test('隔间被别的操作切走 / 还在跑时：验收通过也不提交到别处、停下交给组长；分支还检出在正在跑的隔间里时，不抢过来', async () => {
	const env = await setupEnv();
	fastTeam(env);
	const fx = await makeTeam(env, ['dsh', 'dsh']);
	const [m1, m2] = fx.members;
	const [a, z] = addItems(env, fx, [item({ title: 'A' }), item({ title: 'Z', to: 2 })]);
	const A = `team/${fx.teamId}/t${a}`;
	const base = await sha(env, fx.branch);
	const before = await commitOn(m1.dir, A, fx.branch, { 'src/a.js': 'a1\n' }, 'A 第一版', false);
	// 1 号隔间正在跑别的活（调度器里有它）：A 改派给 2 号，不把 A 的分支从 1 号那里抢过来
	env.store.updateTask(z, { status: 'running', team_item: 1, member_id: m1.id, worktree: m1.dir, branch: `team/${fx.teamId}/tz` });
	env.store.updateTask(a, { status: 'needs_human', team_item: 1, member_id: m1.id, worktree: null, branch: A, base_sha: base, reason: '停下' });
	const { runner } = leadRunner(env, {});
	runner.active.set(z, { agent: 'dsh', abort: new AbortController(), done: Promise.resolve() });
	try {
		assignAndClaim(env, fx, a, 2);
		assert.equal(await prepareCubicle(runner, env.store.getTask(a)!), null);
		assert.match(env.store.getTask(a)!.reason ?? '', /正在跑，等它结束再派/);
		assert.equal(await branchOf(m1.dir), A, '1 号隔间没被切走');
	} finally {
		runner.active.delete(z);
	}
	// 隔间不在这件活的分支上（被切成分离 HEAD）时验收通过：不提交、停下交给组长
	await git(GIT, m1.dir, ['checkout', '--detach']);
	write(m1.dir, 'src/a.js', 'a2\n');
	env.store.updateTask(a, { status: 'gating', member_id: m1.id, worktree: m1.dir, branch: A, base_sha: base });
	updateMember(env.store, m1.id, { state: 'working', current_task_id: a });
	await runner.gatesPassed(env.store.getTask(a)!, 'dsh', null, { ok: true, changed: ['src/a.js'], lines: 1, results: [], warnings: [] }, '通过');
	const t = env.store.getTask(a)!;
	assert.equal(t.status, 'needs_human');
	assert.match(t.reason ?? '', /不在这件活的分支上/);
	assert.equal(await sha(env, A), before, '没有提交');
	assert.equal((await git(GIT, m1.dir, ['rev-parse', 'HEAD'])).trim(), before, '分离 HEAD 上也没提交');
	assert.deepEqual([seatOf(env, m1).state, seatOf(env, m1).current_task_id], ['idle', null]);
	assert.ok(messagesOf(env.store, fx.teamId).some((m) => m.task_id === a && m.dst === 'leader'));
});
