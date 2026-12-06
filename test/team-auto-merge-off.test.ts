// v0.4.1：建组页“组长可以自己合主干”勾选框（teams.auto_merge_main）以前只存进数据库、没有代码读它，取消勾选组长照样能自己合。
// 现在没勾的组：组长的 merge-main、排着的组长请求、收尾时调度器自己发的合主干都不自动做，改成等你批（和“你退回过以后”同一套）；
// 你自己合、你批准以后合照常。全部假代理、系统临时目录里新建的 git 仓库；不调用任何真实 AI、不碰真实仓库、不碰正式面板
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { git } from '../src/git.ts';
import type { Runner } from '../src/runner.ts';
import { decideWaitingMerge, doneUnmerged, requestMergeMain, teamView } from '../src/team/api.ts';
import { handoffCtx, handoffRel, handoffRoundFailed, handoffTick } from '../src/team/handoff.ts';
import { startEndedTeamJobs, startReleaseJobs } from '../src/team/jobs.ts';
import { mergeMain, mergeWait, rollbackRelease, WAIT_USER, waitingUserMerges } from '../src/team/main-merge.ts';
import { handoffPrompt, leaderCommands, leaderRules } from '../src/team/prompts.ts';
import { getMessage, getTeam, insertMessage, membersOf, messagesOf, releasesOf } from '../src/team/store.ts';
import { rulesCtx } from '../src/team/wake.ts';
import type { Env, TeamFixture } from './team-helpers.ts';
import { beat, GIT, makeTeam, openWindow, runHive, setupEnv } from './team-helpers.ts';
import { fastTeam, leadRunner } from './team-lead-helpers.ts';

const C = ['-c', 'user.name=t', '-c', 'user.email=t@t'];
const iso = (ms = Date.now()) => new Date(ms).toISOString();
const write = (dir: string, rel: string, text: string) => {
	fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
	fs.writeFileSync(path.join(dir, rel), text);
};
const show = (env: Env, ref: string, file: string) => git(GIT, env.repo, ['show', `${ref}:${file}`]).then((s) => s.replace(/\r\n/g, '\n').trim(), () => '');
const sha = (env: Env, ref: string) => git(GIT, env.repo, ['rev-parse', ref]).then((s) => s.trim());
const team = (env: Env, id: number) => getTeam(env.store, id)!;
const noAuto = (env: Env, id: number) => env.store.db.prepare('update teams set auto_merge_main = 0 where id = ?').run(id);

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
type Card = { type: string; title: string; msgId: number; manual?: boolean; hint?: string; since?: string[] };
const waitCard = (env: Env, id: number) => (teamView(env.store, id, 0, env.cfg).alerts as Card[]).find((a) => a.type === 'merge_wait');

test('勾选框没勾：mergeWait 判成 manual；勾了、没退回过 → 不用等；两条都有时按“你退回过”算', async () => {
	const env = await setupEnv();
	fastTeam(env, { mainMinGapMinutes: 0 });
	await fixMain(env);
	const fx = await makeTeam(env, ['dsh']);
	assert.equal(team(env, fx.teamId).auto_merge_main, 1, '默认勾上');
	assert.equal(mergeWait(env.store, team(env, fx.teamId)), null);
	noAuto(env, fx.teamId);
	assert.deepEqual(mergeWait(env.store, team(env, fx.teamId)), { kind: 'manual' });
	// 你自己合不受影响；合一版再退回 → 两条都有，按退回算（提醒更要紧）
	await teamCommit(env, fx, { 'src/e.js': 'export const e = 1;\n' }, '加 e');
	const mine = await mergeMain(env.cfg, env.store, fx.teamId, { by: 'user', note: null });
	assert.ok(mine.ok, mine.text);
	assert.ok((await rollbackRelease(env.cfg, env.store, fx.teamId, { confirm: true })).ok);
	assert.deepEqual(mergeWait(env.store, team(env, fx.teamId)), { kind: 'rolled', n: 1 });
});

test('勾选框没勾：组长 merge-main 不自动合（退出码 2、写等你批的卡片，卡片不提退回）；不合 → 告诉组长；批准 → 按你的合主干去合；之后组长再合照样要等你批', async () => {
	const env = await setupEnv();
	fastTeam(env, { mainMinGapMinutes: 0 });
	await fixMain(env);
	const { runner } = leadRunner(env, {});
	const jobs = captureJobs(runner);
	const hub = runner.team;
	const fx = await makeTeam(env, ['dsh']);
	noAuto(env, fx.teamId);
	await teamCommit(env, fx, { 'src/e.js': 'export const e = 1;\n' }, '加 e');
	const main0 = await sha(env, 'main');
	// 合主干本身统一挡住（组长、收尾都挡），结果里写了原因
	const byLeader = await mergeMain(env.cfg, env.store, fx.teamId, { by: 'leader', note: null });
	assert.equal(byLeader.code, WAIT_USER);
	assert.deepEqual(byLeader.wait, { kind: 'manual' });
	assert.match(byLeader.text, /建组时用户没让组长自己合主干/);
	assert.equal((await mergeMain(env.cfg, env.store, fx.teamId, { by: 'handoff', note: null })).code, WAIT_USER);
	assert.equal(releasesOf(env.store, fx.teamId).length, 0, '没有新版本记录');
	assert.equal(await sha(env, 'main'), main0, '主干没动');
	// 组长发 merge-main：退出码 2，写一条给你的等批请求（data.manual，不写 rolled）
	openWindow(env, fx.leader);
	beat(fx.leader);
	const r = await runHive(fx.leader.dir, ['merge-main', '这一版加了 e'], hub);
	assert.equal(r.code, 2, r.out);
	assert.match(r.out, /建组时用户没让组长自己合主干/);
	assert.doesNotMatch(r.out, /退回/);
	const waits = waitingUserMerges(env.store, fx.teamId);
	assert.equal(waits.length, 1);
	const w = getMessage(env.store, waits[0])!;
	assert.equal(w.dst, 'user');
	assert.equal(w.data?.manual, 1);
	assert.equal(w.data?.rolled, undefined);
	assert.match(w.plain, /建组时你没让组长自己合主干/);
	// 置顶卡片：标题、后果、“这次要合的是什么”都不提退回
	const card = waitCard(env, fx.teamId)!;
	assert.ok(card);
	assert.equal(card.title, '组长要把工作组分支合进主干（建组时你没让组长自己合主干）');
	assert.equal(card.manual, true);
	assert.doesNotMatch(card.hint ?? '', /退回/);
	assert.ok(Array.isArray(card.since));
	// 卡片还在等你时组长再发：BUSY，写明为什么等
	const again = await runHive(fx.leader.dir, ['merge-main'], hub);
	assert.match(again.out, /还在等用户批（建组时用户没让组长自己合主干）/);
	assert.equal(waitingUserMerges(env.store, fx.teamId).length, 1, '没有多出一张卡片');
	// 不合：告诉组长，不提“退回过的内容”
	assert.match(decideWaitingMerge(env.store, fx.teamId, card.msgId, false, '先别合').message, /没批准/);
	const told = messagesOf(env.store, fx.teamId).filter((m) => m.dst === 'leader' && /用户没批准这次合主干/.test(m.plain));
	assert.equal(told.length, 1);
	assert.match(told[0].plain, /建组时用户没让组长自己合主干/);
	assert.doesNotMatch(told[0].plain, /退回过的内容/);
	assert.equal(await sha(env, 'main'), main0);
	// 之前排着的组长请求（直接写进去）：轮到它时转成等你批，结果文字写明原因
	const old = insertMessage(env.store, fx.teamId, { src: 'leader', dst: 'dispatcher', kind: 'merge_main', state: 'pending', plain: '【合主干】组长要合', data: { by: 'leader', tries: 0 }, created_at: iso() });
	startReleaseJobs(hub, team(env, fx.teamId), Date.now());
	await runJobs(jobs);
	assert.equal(getMessage(env.store, old)!.data?.code, WAIT_USER);
	assert.equal(getMessage(env.store, old)!.data?.wait, 'manual');
	const req = (teamView(env.store, fx.teamId, 0, env.cfg).requests as { id: number; codeText: string | null }[]).find((x) => x.id === old)!;
	assert.match(req.codeText ?? '', /建组时你没让组长自己合主干/);
	const toLeader = messagesOf(env.store, fx.teamId).filter((m) => m.dst === 'leader' && /已经转给用户在面板上批/.test(m.plain)).at(-1)!;
	assert.doesNotMatch(toLeader.plain, /退回/);
	const w2 = waitingUserMerges(env.store, fx.teamId);
	assert.equal(w2.length, 1);
	assert.equal(getMessage(env.store, w2[0])!.data?.manual, 1);
	assert.equal(await sha(env, 'main'), main0);
	// 批准 → 发你的合主干请求 → 调度器去合
	const ok = decideWaitingMerge(env.store, fx.teamId, w2[0], true);
	assert.ok(ok.id);
	startReleaseJobs(hub, team(env, fx.teamId), Date.now());
	await runJobs(jobs);
	assert.equal(getMessage(env.store, ok.id!)!.data?.code, 'OK', JSON.stringify(getMessage(env.store, ok.id!)!.data));
	assert.equal(await show(env, 'main', 'src/e.js'), 'export const e = 1;', '批准后合进主干');
	// 之后组长再合：照样要等你批（没勾就一直这样，不像“退回过”带回主干后就恢复）
	await teamCommit(env, fx, { 'src/f.js': 'export const f = 1;\n' }, '加 f');
	assert.equal((await mergeMain(env.cfg, env.store, fx.teamId, { by: 'leader', note: null })).code, WAIT_USER);
	await runner.stop();
});

test('勾选框没勾：收尾时不自动合主干，组照样完成，告诉你“交接在工作组分支里”（不提退回）；你之后还能合', async () => {
	const env = await setupEnv();
	fastTeam(env, { mainMinGapMinutes: 0, handoffWaitMinutes: 30 });
	await fixMain(env);
	const { runner } = leadRunner(env, {});
	const jobs = captureJobs(runner);
	const hub = runner.team;
	const fx = await makeTeam(env, ['dsh']);
	noAuto(env, fx.teamId);
	await teamCommit(env, fx, { 'src/e.js': 'export const e = 1;\n' }, '加 e');
	const lead = env.store.createTask({ project: 'p', title: '组长', spec: '带组', allow: ['**'], readonly: [], agent: 'dsh', maxAttempts: 1, teamId: fx.teamId, memberId: fx.leader.id, status: 'queued', escalate: [], noReview: true });
	env.store.db.prepare(`update tasks set kind = 'team-lead', status = 'split' where id = ?`).run(lead);
	env.store.db.prepare(`update teams set status = 'wrapping', leader_task_id = ? where id = ?`).run(lead, fx.teamId);
	const main0 = await sha(env, 'main');
	// 收尾时的状态说明、叫组长写交接的提示词都照实说“不自动合主干”
	assert.match(teamView(env.store, fx.teamId, 0, env.cfg).statusText, /不自动合主干，等你决定/);
	const hc = handoffCtx(env.store, team(env, fx.teamId), 'x');
	assert.equal(hc.noMerge, '建组时用户没让组长自己合主干');
	assert.match(handoffPrompt(hc), /提交在工作组分支上；建组时用户没让组长自己合主干，收尾时不自动合进主干/);
	assert.doesNotMatch(handoffPrompt(hc), /再把工作组分支合进主干/);
	const req = insertMessage(env.store, fx.teamId, { src: 'dispatcher', dst: 'leader', kind: 'handoff_req', state: 'delivered', plain: '【收尾】请写收尾交接', created_at: iso() });
	handoffRoundFailed(env.store, req, iso());
	handoffTick(hub, team(env, fx.teamId), Date.now());
	await runJobs(jobs);
	const rel = handoffRel(fx.teamId);
	assert.ok((await show(env, fx.branch, rel)).length > 0, '交接提交进了工作组分支');
	const written = messagesOf(env.store, fx.teamId).find((m) => /收尾交接写好了/.test(m.plain))!;
	assert.match(written.plain, /这次不自动合进主干/);
	startReleaseJobs(hub, team(env, fx.teamId), Date.now());
	await runJobs(jobs);
	const hm = messagesOf(env.store, fx.teamId).find((m) => m.kind === 'merge_main' && m.data?.by === 'handoff')!;
	assert.equal(hm.data?.code, WAIT_USER);
	assert.equal(hm.data?.wait, 'manual');
	const hreq = (teamView(env.store, fx.teamId, 0, env.cfg).requests as { id: number; codeText: string | null }[]).find((x) => x.id === hm.id)!;
	assert.match(hreq.codeText ?? '', /建组时你没让组长自己合主干：收尾时不自动合主干/);
	handoffTick(hub, team(env, fx.teamId), Date.now());
	assert.equal(team(env, fx.teamId).status, 'done', '组照样完成');
	assert.equal(await sha(env, 'main'), main0, '主干没动');
	const notice = messagesOf(env.store, fx.teamId).filter((m) => m.dst === 'user' && /交接提交在工作组分支/.test(m.plain));
	assert.equal(notice.length, 1);
	assert.match(notice[0].plain, /建组时你没让组长自己合主干/);
	assert.doesNotMatch(notice[0].plain, /退回/);
	const v = teamView(env.store, fx.teamId, 0, env.cfg);
	assert.equal(v.autoMergeMain, false);
	assert.equal(v.rolledBack, null);
	assert.equal(v.canMergeMain, true, '完成了、交接没合的组：你还能合');
	assert.equal(doneUnmerged(env.store, fx.teamId), true);
	const m = requestMergeMain(env.store, fx.teamId, null);
	startEndedTeamJobs(hub, Date.now());
	await runJobs(jobs);
	assert.equal(getMessage(env.store, m.id)!.data?.code, 'OK', JSON.stringify(getMessage(env.store, m.id)!.data));
	assert.ok((await show(env, 'main', rel)).length > 0, '交接合进了主干');
	await runner.stop();
});

test('勾选框勾着（默认）照旧：组长 merge-main 直接合、组长提示词里没有“转给用户批”那句；没勾时组长提示词写明', async () => {
	const env = await setupEnv();
	fastTeam(env, { mainMinGapMinutes: 0 });
	await fixMain(env);
	const fx = await makeTeam(env, ['dsh']);
	await teamCommit(env, fx, { 'src/e.js': 'export const e = 1;\n' }, '加 e');
	const NOTE = /建组时用户没让组长自己合主干：你的 merge-main 一律转给用户在面板上批/;
	const ctxOn = rulesCtx(env.cfg, team(env, fx.teamId), membersOf(env.store, fx.teamId));
	assert.equal(ctxOn.selfMerge, true);
	assert.doesNotMatch(leaderRules(ctxOn), NOTE);
	assert.doesNotMatch(leaderCommands(), NOTE);
	const r = await mergeMain(env.cfg, env.store, fx.teamId, { by: 'leader', note: null });
	assert.ok(r.ok, r.text);
	assert.equal(teamView(env.store, fx.teamId, 0, env.cfg).autoMergeMain, true);
	noAuto(env, fx.teamId);
	const ctxOff = rulesCtx(env.cfg, team(env, fx.teamId), membersOf(env.store, fx.teamId));
	assert.equal(ctxOff.selfMerge, false);
	assert.match(leaderRules(ctxOff), NOTE);
	assert.match(leaderCommands(false), NOTE);
});

test('面板：等批卡片和“完成但没合”的说明按 manual / autoMergeMain 换文字；建组勾选框写明不勾会怎样；帮助页写明', () => {
	const app = fs.readFileSync(path.join(import.meta.dirname, '..', 'ui', 'app.js'), 'utf8');
	assert.match(app, /a\.manual \? \(a\.since && a\.since\.length \? `上次合进主干以后做完/);
	assert.match(app, /confirm\(a\.manual \?/);
	assert.match(app, /主干\$\{a\.manual \? '不动' : '保持退回后的样子'\}/);
	assert.match(app, /v\.ended && v\.doneUnmerged && !v\.rolledBack && v\.autoMergeMain === false/);
	assert.match(app, /不勾：组长要合主干时转给你批，收尾时也不自动合/);
	const help = fs.readFileSync(path.join(import.meta.dirname, '..', 'ui', 'help.html'), 'utf8');
	assert.match(help, /建组时没勾“组长可以自己合主干”的组，组长要合时会转成等你批的卡片，收尾时也不自动合/);
	assert.match(help, /组长又能自己合（建组时没勾“组长可以自己合主干”的组除外/);
	assert.match(help, /或你退回过的组不自动合，交接留在工作组分支里/);
	assert.match(help, /不自动合的组留在工作组分支里，你点“合主干”时一起合进去/);
});

test('组长的 wrap / handoff 回执：勾着照旧说合主干；没勾时说交接留在工作组分支、不自动合', async () => {
	const env = await setupEnv();
	fastTeam(env, { mainMinGapMinutes: 0 });
	await fixMain(env);
	const { runner } = leadRunner(env, {});
	const hub = runner.team;
	const fx = await makeTeam(env, ['dsh']);
	openWindow(env, fx.leader);
	beat(fx.leader);
	const on = await runHive(fx.leader.dir, ['wrap'], hub);
	assert.match(on.out, /调度器再把工作组分支（连同交接）合主干/, on.out);
	assert.match(teamView(env.store, fx.teamId, 0, env.cfg).statusText, /然后组长写交接、合进主干/);
	assert.equal(handoffCtx(env.store, team(env, fx.teamId), 'x').noMerge, null);
	env.store.db.prepare(`update teams set status = 'running' where id = ?`).run(fx.teamId);
	noAuto(env, fx.teamId);
	beat(fx.leader);
	const off = await runHive(fx.leader.dir, ['wrap'], hub);
	assert.match(off.out, /交接提交进工作组分支；建组时用户没让组长自己合主干，收尾时不自动合主干，合不合由用户决定/, off.out);
	assert.match(off.out, /merge-main（会转给用户批）/);
	assert.doesNotMatch(off.out, /连同交接/);
	write(fx.leader.dir, '.hive/drafts/交接.md', '# 交接\n\n做了什么：加了 e，测试都过了，没有别的改动。\n');
	beat(fx.leader);
	const h = await runHive(fx.leader.dir, ['handoff', '--file', '.hive/drafts/交接.md'], hub);
	assert.match(h.out, /提交进工作组分支的 docs\/工作组交接\/；建组时用户没让组长自己合主干，不自动合进主干/, h.out);
	await runner.stop();
});
