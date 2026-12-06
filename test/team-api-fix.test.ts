// 第 4 步挑错之后补的测试：四份挑错（正确性恢复、安全 Windows、测试质量、面板体验）里查实的问题，每条都有测试守着。
// 全部在系统临时目录里新建的 git 仓库和数据库，不调用任何真实 AI、不碰真实仓库、不碰正式面板（端口用系统给的空闲端口）
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { archiveTasks } from '../src/actions.ts';
import type { Config } from '../src/config.ts';
import { CODE_ROOT, workPaths } from '../src/config.ts';
import { Store } from '../src/db.ts';
import { git } from '../src/git.ts';
import { cookieName, PanelAuth, SESSION_IDLE_MS, CODE_TTL_MS, tryWriteLaunchKey, writeLaunchKey, launchKeyFile } from '../src/panel-auth.ts';
import type { AppContext } from '../src/server.ts';
import { startServer } from '../src/server.ts';
import { cancelTeam, listTeamsView, remergeAsUser, requestMergeMain, requestResult, requestRollback, RESULT_CODE_LABEL, resumeTeam, rollbackTarget, sayToTeam, teamView, wrapTeam } from '../src/team/api.ts';
import type { PoolItem } from '../src/team/create.ts';
import { approveTeamPlan, insertPoolItems } from '../src/team/create.ts';
import { hivePaths } from '../src/team/dirs.ts';
import { startDiffJobs } from '../src/team/leader.ts';
import { checkRunCommand } from '../src/team/perms.ts';
import { safeText, translateEvent } from '../src/team/plain.ts';
import { assignWork } from '../src/team/pool.ts';
import { endWake, getMessage, getTeam, insertMessage, insertRelease, insertWake, issuesOf, membersOf, messagesOf, openIssue, teamTasks, tx, updateMember, updateTeam } from '../src/team/store.ts';
import { maybeWake } from '../src/team/wake.ts';
import { run } from '../src/util.ts';
import type { Env, TeamFixture } from './team-helpers.ts';
import { GIT, makeHub, makeTeam, setupEnv, teamTask, trackTemp } from './team-helpers.ts';
import { fastTeam, leadRunner } from './team-lead-helpers.ts';

const C = ['-c', 'user.name=t', '-c', 'user.email=t@t'];
const at = (ms = 0) => new Date(Date.now() + ms).toISOString();
const write = (dir: string, rel: string, text: string) => {
	fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
	fs.writeFileSync(path.join(dir, rel), text);
};
const show = (env: Env, ref: string, file: string) => git(GIT, env.repo, ['show', `${ref}:${file}`]).then((s) => s.trim(), () => '');
const flush = () => new Promise((r) => setImmediate(r));

type Res = { status: number; body: any; headers: http.IncomingHttpHeaders };
function request(port: number, p: string, opts: { method?: string; headers?: Record<string, string>; body?: unknown } = {}): Promise<Res> {
	return new Promise((resolve, reject) => {
		const data = opts.body === undefined ? undefined : JSON.stringify(opts.body);
		const req = http.request(
			{ host: '127.0.0.1', port, path: p, method: opts.method ?? (data ? 'POST' : 'GET'), headers: { host: `127.0.0.1:${port}`, ...(data ? { 'content-type': 'application/json' } : {}), ...opts.headers } },
			(res) => {
				let s = '';
				res.setEncoding('utf8');
				res.on('data', (c) => (s += c));
				res.on('end', () => {
					let body: any = s;
					try {
						body = JSON.parse(s);
					} catch {}
					resolve({ status: res.statusCode ?? 0, body, headers: res.headers });
				});
			},
		);
		req.on('error', reject);
		if (data) req.write(data);
		req.end();
	});
}
const TOKEN = 'tok-team-api-fix';
const api = (port: number, p: string, body?: unknown) => request(port, p, { body, headers: { 'x-dispatcher-token': TOKEN } });
async function serve(env: Env, extra: Partial<AppContext> = {}): Promise<{ port: number; ctx: AppContext; close: () => void }> {
	const ctx: AppContext = { cfg: env.cfg, store: env.store, token: TOKEN, startedAt: at(), ...extra };
	const server = await startServer(ctx, 0);
	return { port: (server.address() as { port: number }).port, ctx, close: () => server.close() };
}

const item = (over: Partial<PoolItem> = {}): PoolItem => ({ title: '一件活', spec: 's', allow: ['src/**'], to: 1, agent: null, model: null, effort: null, depends_on: [], why: '', first: false, ...over });
const addItems = (env: Env, teamId: number, items: PoolItem[]) => tx(env.store, () => insertPoolItems(env.cfg, env.store, getTeam(env.store, teamId)!, items, 'leader', at()));
let cid = 0;
const clientId = () => `1700000000000-x${++cid}`;
// 真实流程里的 2 级申请：消息 + 归你的 perm_wait 问题（ref = req:<编号>）
const level2 = (env: Env, teamId: number, data: Record<string, unknown>, body = '理由') => {
	const id = insertMessage(env.store, teamId, { client_id: clientId(), src: 'member:1', dst: 'user', kind: 'request', state: 'pending', level: 2, data, plain: '【等你批】1 号申请', body, created_at: at() });
	openIssue(env.store, teamId, { kind: 'perm_wait', title: `R${id} 等你批`, owner: 'user', ref: `req:${id}`, at: at() });
	return id;
};
const askOf = (env: Env, teamId: number, text: string) => {
	const id = insertMessage(env.store, teamId, { client_id: clientId(), src: 'member:1', dst: 'leader', kind: 'ask', state: 'open', body: text, plain: `【提问】1 号问组长：${text}`, created_at: at() });
	openIssue(env.store, teamId, { kind: 'ask_unanswered', title: `Q${id} 组长两次都没回答`, owner: 'user', ref: `ask:${id}`, at: at() });
	return id;
};
// 组长那件活（kind = team-lead），挂到组上
function leaderTask(env: Env, fx: TeamFixture, status: 'split' | 'queued' | 'running' = 'split'): number {
	const id = env.store.createTask({ project: 'p', title: '组长', spec: 's', allow: [], readonly: [], agent: 'dsh', maxAttempts: 2, teamId: fx.teamId, memberId: fx.leader.id, status: 'queued', escalate: [], noReview: true });
	env.store.db.prepare(`update tasks set kind = 'team-lead', status = ? where id = ?`).run(status, id);
	env.store.db.prepare('update teams set leader_task_id = ? where id = ?').run(id, fx.teamId);
	return id;
}
async function teamCommit(env: Env, fx: TeamFixture, files: Record<string, string>, msg: string): Promise<string> {
	const dir = fx.members[0].dir;
	await git(GIT, dir, ['checkout', '--detach', fx.branch]);
	for (const [f, c] of Object.entries(files)) write(dir, f, c);
	await git(GIT, dir, ['add', '-A', '--', ...Object.keys(files)]);
	await git(GIT, dir, [...C, 'commit', '-m', msg]);
	const s = (await git(GIT, dir, ['rev-parse', 'HEAD'])).trim();
	await git(GIT, env.repo, ['update-ref', `refs/heads/${fx.branch}`, s]);
	return s;
}
const diffMsg = (env: Env, teamId: number, job: Record<string, unknown>) =>
	insertMessage(env.store, teamId, { client_id: clientId(), src: 'leader', dst: 'dispatcher', kind: 'diff', state: 'pending', data: { job }, plain: '【系统】组长看了改动', created_at: at() });

// ---------- 测试质量 1 / 安全 1 / 安全 9：组长 diff 在后台做（出错、硬链接、目录联接、重启后补做、只留开头） ----------

test('组长 diff（C13）：中转只记一条“要取改动”，git 在后台做；出错回 refused / BAD_ARGS、不写文件；不写穿硬链接；.hive 被换成联接就不写；重启后补做', async (t) => {
	const env = await setupEnv();
	fastTeam(env);
	const fx = await makeTeam(env, ['dsh']);
	const id = fx.teamId;
	await teamCommit(env, fx, { 'src/q.js': 'export const q = 7;\n' }, '加 q');
	const state = hivePaths(fx.leader.dir).state;
	const { runner } = leadRunner(env, {});
	t.after(() => runner.stop());
	const team = () => getTeam(env.store, id)!;

	// 1 后台还没跑：那条是 pending、没有回执（git 不在中转的事务里同步跑）
	const ok1 = diffMsg(env, id, { mode: 'main', name: 'main', what: '工作组分支相对主干' });
	assert.equal(getMessage(env.store, ok1)!.state, 'pending');
	assert.equal(getMessage(env.store, ok1)!.reply, null);
	startDiffJobs(runner.team, team());
	assert.equal(getMessage(env.store, ok1)!.reply, null, '刚启动时还没有回执（git 在后台）');
	await runner.drain();
	const r1 = getMessage(env.store, ok1)!;
	assert.equal(r1.state, 'done');
	assert.equal(r1.reply?.ok, true, JSON.stringify(r1.reply));
	assert.match(fs.readFileSync(path.join(state, 'diff-main.patch'), 'utf8'), /\+export const q = 7;/);

	// 2 引用不存在：ok = false、refused、BAD_ARGS，不写补丁文件
	const bad = diffMsg(env, id, { mode: 'range', name: 't999', from: '0123456789abcdef0123456789abcdef01234567', to: fx.branch, what: '不存在的' });
	startDiffJobs(runner.team, team());
	await runner.drain();
	const r2 = getMessage(env.store, bad)!;
	assert.equal(r2.state, 'refused');
	assert.equal(r2.reply?.ok, false);
	assert.equal(r2.reply?.code, 'BAD_ARGS');
	assert.match(String(r2.reply?.text), /取改动失败/);
	assert.ok(!fs.existsSync(path.join(state, 'diff-t999.patch')), '出错不写文件');

	// 3 记录坏了（名字带路径）：不跑 git
	const broken = diffMsg(env, id, { mode: 'main', name: '../../x', what: 'x' });
	startDiffJobs(runner.team, team());
	await runner.drain();
	assert.equal(getMessage(env.store, broken)!.state, 'refused');
	assert.match(String(getMessage(env.store, broken)!.reply?.text), /记录坏了/);

	// 4 组长事先把 diff-main.patch 做成指向隔间外文件的硬链接：只替换这一项，外面的文件不变
	const outside = path.join(env.root, '外面的文件.txt');
	fs.writeFileSync(outside, 'KEEP');
	fs.rmSync(path.join(state, 'diff-main.patch'));
	fs.linkSync(outside, path.join(state, 'diff-main.patch'));
	const hl = diffMsg(env, id, { mode: 'main', name: 'main', what: 'x' });
	startDiffJobs(runner.team, team());
	await runner.drain();
	assert.equal(getMessage(env.store, hl)!.state, 'done');
	assert.equal(fs.readFileSync(outside, 'utf8'), 'KEEP', '没写穿硬链接');
	assert.match(fs.readFileSync(path.join(state, 'diff-main.patch'), 'utf8'), /export const q = 7/);

	// 5 .hive/state 被换成目录联接：不写，回执说明
	const elsewhere = path.join(env.root, '别处');
	fs.mkdirSync(elsewhere);
	fs.rmSync(state, { recursive: true, force: true });
	fs.symlinkSync(elsewhere, state, 'junction');
	const jn = diffMsg(env, id, { mode: 'main', name: 'main', what: 'x' });
	startDiffJobs(runner.team, team());
	await runner.drain();
	const r5 = getMessage(env.store, jn)!;
	assert.equal(r5.state, 'refused');
	assert.equal(r5.reply?.code, 'BAD_ARGS');
	assert.match(String(r5.reply?.text), /没写补丁文件/);
	assert.deepEqual(fs.readdirSync(elsewhere), [], '联接指向的地方什么都没写');
	fs.rmSync(state, { force: true, recursive: false });
	fs.mkdirSync(state, { recursive: true });

	// 6 “重启”：上一个调度器留下的 pending（换一个新 Runner），开起来后补做
	const left = diffMsg(env, id, { mode: 'main', name: 'main', what: 'x' });
	await runner.stop();
	const { runner: r2nd } = leadRunner(env, {});
	t.after(() => r2nd.stop());
	r2nd.team.scanOnce();
	await r2nd.drain();
	assert.equal(getMessage(env.store, left)!.state, 'done', '重启后补做了');
	assert.ok(fs.existsSync(path.join(state, 'diff-main.patch')));
});

test('run 的 keepHead：输出太长时只留开头（不再“头 + 尾”拼起来，中间悄悄缺一段）', async () => {
	const script = 'let s = ""; for (let i = 0; i < 2000; i++) s += `line${i}\\n`; process.stdout.write(s);';
	const head = await run(process.execPath, ['-e', script], { maxOutputChars: 200, keepHead: true });
	assert.equal(head.code, 0);
	assert.ok(head.stdout.startsWith('line0\nline1\n'), head.stdout.slice(0, 40));
	assert.ok(head.stdout.length <= 200, `${head.stdout.length}`);
	assert.ok(!head.stdout.includes('line1999'), '不带结尾');
});

// ---------- 测试质量 2 / 面板 7 / 正确性 4：归你的问题卡片、只重新合一次、结束的组 ----------

test('红框卡片：合并出错 / 审计拦下归你、有“怎么办”、能“只重新合一次”；归组长的不出现；关掉提醒后消失；组结束后不能再合', async (t) => {
	const env = await setupEnv();
	const fx = await makeTeam(env, ['dsh']);
	const id = fx.teamId;
	const [a, b, c] = addItems(env, id, [item({ title: '合并出错的' }), item({ title: '被审计拦下的' }), item({ title: '验收没过的' })]);
	env.store.updateTask(a, { status: 'needs_human', branch: `team/${id}/t${a}` });
	tx(env.store, () => {
		openIssue(env.store, id, { kind: 'merge_error', owner: 'user', title: '合进工作组分支时 git 出错', taskId: a, at: at() });
		openIssue(env.store, id, { kind: 'audit_block', owner: 'user', title: '审计拦下了', taskId: b, at: at() });
		openIssue(env.store, id, { kind: 'gate_fail', owner: 'leader', title: '验收没过', taskId: c, at: at() });
	});
	const { port, close } = await serve(env);
	t.after(close);
	let v = (await api(port, `/api/team/${id}`)).body;
	const cards = v.alerts.filter((x: { type: string }) => x.type === 'issue');
	assert.deepEqual(cards.map((x: { kind: string }) => x.kind).sort(), ['audit_block', 'merge_error'], '归组长的不出现');
	const me = cards.find((x: { kind: string }) => x.kind === 'merge_error');
	assert.equal(me.canRemerge, true);
	assert.match(me.kindText, /[一-鿿]/);
	assert.match(me.hint, /只重新合一次/);
	const ab = cards.find((x: { kind: string }) => x.kind === 'audit_block');
	assert.equal(ab.canRemerge, false);
	assert.match(ab.hint, /叫停|取消/);
	// 关掉提醒：卡片消失，活还在原地
	assert.equal((await api(port, `/api/team/${id}/issue/${ab.issueId}/ack`, {})).status, 200);
	v = (await api(port, `/api/team/${id}`)).body;
	assert.ok(!v.alerts.some((x: { issueId?: number }) => x.issueId === ab.issueId));
	// 组取消以后：merge_error 的卡片（如果还留着）不给“只重新合一次”，接口也拒绝
	env.store.db.prepare(`update teams set status = 'cancelled' where id = ?`).run(id);
	openIssue(env.store, id, { kind: 'merge_error', owner: 'user', title: '又一次', taskId: a, ref: 'again', at: at() });
	v = (await api(port, `/api/team/${id}`)).body;
	assert.ok(v.alerts.filter((x: { kind?: string }) => x.kind === 'merge_error').every((x: { canRemerge: boolean }) => x.canRemerge === false));
	assert.throws(() => remergeAsUser(env.store, id, a), /已经结束/);
	assert.equal((await api(port, `/api/team/${id}/remerge/${a}`, {})).status, 400);
	assert.equal(env.store.getTask(a)!.status, 'needs_human', '没被改成“做完了”');
});

// ---------- 测试质量 3 / 正确性 3 / 正确性 4：取消整个组的每个分支；取消后“正在合并”的活重启后不再卡住 ----------

test('取消整个组：在跑的活取消（分支保留）、正在合并的留着、组长那一轮停下、开着的问题 / 申请作废、组长没开始的合主干作废；重启后留着的“正在合并”标成取消', async (t) => {
	const env = await setupEnv();
	fastTeam(env);
	const fx = await makeTeam(env, ['dsh']);
	const id = fx.teamId;
	const lt = leaderTask(env, fx, 'running');
	const running = await teamTask(env, fx, fx.members[0], { status: 'running', title: '在跑的' });
	const [passed] = addItems(env, id, [item({ title: '正在合并的' })]);
	// 派出去过的活才带 team_item = 1（任务池管的）；做完了、正在合进工作组分支
	env.store.updateTask(passed, { status: 'passed', branch: `team/${id}/t${passed}`, team_item: 1 });
	const ask = askOf(env, id, '要不要用 dayjs');
	const req = level2(env, id, { kind: 'delete', paths: ['src/b.js'] });
	const mmLeader = insertMessage(env.store, id, { client_id: clientId(), src: 'leader', dst: 'dispatcher', kind: 'merge_main', state: 'pending', data: { by: 'leader', tries: 0 }, plain: '【合主干】组长要合主干', created_at: at() });
	const mmStarted = insertMessage(env.store, id, { client_id: clientId(), src: 'leader', dst: 'dispatcher', kind: 'merge_main', state: 'pending', data: { by: 'leader', tries: 0, attempt_release: 1 }, plain: '【合主干】组长要合主干（在做）', created_at: at() });
	const rb = insertMessage(env.store, id, { src: 'user', dst: 'dispatcher', kind: 'rollback_req', state: 'pending', data: { by: 'user', confirm: false }, plain: '【退回】', created_at: at() });

	const text = cancelTeam(env.cfg, env.store, id, '不做了');
	assert.match(text, /1 件正在合进工作组分支的让它合完/);
	assert.match(text, /退回上一版/);
	const rt = env.store.getTask(running)!;
	assert.equal(rt.status, 'cancelled');
	assert.ok(rt.worktree, '开了工的留着隔间，由调度器另存成 drop 分支');
	assert.equal(env.store.getTask(passed)!.status, 'passed', '正在合并的让它合完');
	assert.equal(env.store.getTask(lt)!.status, 'cancelled', '组长那一轮停下');
	assert.equal(getMessage(env.store, ask)!.state, 'expired');
	assert.equal(getMessage(env.store, req)!.state, 'expired');
	assert.equal(getMessage(env.store, mmLeader)!.state, 'done');
	assert.equal(getMessage(env.store, mmLeader)!.data?.code, 'SUPERSEDED');
	assert.equal(getMessage(env.store, mmStarted)!.state, 'pending', '已经开始做的不动');
	assert.equal(getMessage(env.store, rb)!.state, 'pending', '你的退回请求不动');
	assert.ok(membersOf(env.store, id).every((m) => m.state === 'stopped'));
	assert.equal(issuesOf(env.store, id, 'open').length, 0);
	assert.equal(getTeam(env.store, id)!.status, 'cancelled');
	assert.ok(messagesOf(env.store, id).some((m) => m.kind === 'wrap' && /drop 分支/.test(m.plain)));
	assert.throws(() => cancelTeam(env.cfg, env.store, id, null), /已经结束/);

	// “调度器在合完之前被关掉了”：重启后派活那一步看到组已经结束 → 不再合，标成取消（分支写在原因里）
	const { runner } = leadRunner(env, {});
	t.after(() => runner.stop());
	assignWork(runner);
	await runner.drain();
	const pt = env.store.getTask(passed)!;
	assert.equal(pt.status, 'cancelled', `不再一直卡在“正在合进工作组分支”：${pt.status}`);
	assert.match(String(pt.reason), new RegExp(`team/${id}/t${passed}`));
	assert.equal(await show(env, fx.branch, 'src/add.js'), 'export const add = () => 0;', '工作组分支没被合进东西');
});

// ---------- 正确性 3：取消和“第一批活进任务池”之间的竞态 ----------

test('取消后的组：第一批活不再进任务池（批准方案时在事务里再查组状态）', async () => {
	const env = await setupEnv();
	const fx = await makeTeam(env, ['dsh'], { status: 'forming' });
	leaderTask(env, fx, 'running');
	cancelTeam(env.cfg, env.store, fx.teamId, '不做了');
	await assert.rejects(approveTeamPlan(env.cfg, env.store, fx.teamId, { summary: '', members: [], items: [{ title: 'A', spec: 's', allow: ['src/**'], to: 1 }] }, 'leader'), /已经取消/);
	assert.equal(teamTasks(env.store, fx.teamId).filter((t) => t.kind !== 'team-lead').length, 0, '没有活进池');
	assert.equal(getTeam(env.store, fx.teamId)!.status, 'cancelled');
});

// ---------- 测试质量 4 / 正确性 2 / 面板 1：等你处理的件数、needs_you 能继续 ----------

test('等你处理的件数：2 级申请连同它的 perm_wait 只算一件；组停下等你处理再加一件；批完变 0', async () => {
	const env = await setupEnv();
	const fx = await makeTeam(env, ['dsh']);
	const id = fx.teamId;
	const r1 = level2(env, id, { kind: 'delete', paths: ['src/b.js'] });
	level2(env, id, { kind: 'protected', paths: ['package.json'] });
	const count = () => listTeamsView(env.store).find((x) => x.id === id)!.needsYou;
	assert.equal(count(), 2, '不重复算');
	updateTeam(env.store, id, { status: 'needs_you', reason: '组长连续出错' }, at());
	assert.equal(count(), 3, '组停下了也算一件');
	updateTeam(env.store, id, { status: 'running' }, at());
	env.store.db.prepare(`update team_messages set state = 'granted' where team_id = ? and kind = 'request'`).run(id);
	env.store.db.prepare(`update team_issues set state = 'resolved' where team_id = ? and kind = 'perm_wait'`).run(id);
	assert.equal(count(), 0);
	assert.ok(r1 > 0);
});

test('停下了、要你处理（needs_you）：红框卡片 + 继续；还没出第一批活的从头让组长拆；已经有活的回到在干活；建组就失败的不能继续', async (t) => {
	const env = await setupEnv();
	fastTeam(env);
	const { port, close } = await serve(env);
	t.after(close);
	// a 还没出第一批活：组长那件活停在“要人看”
	const fa = await makeTeam(env, ['dsh'], { status: 'needs_you' });
	const la = leaderTask(env, fa, 'split');
	env.store.db.prepare(`update tasks set status = 'needs_human' where id = ?`).run(la);
	updateTeam(env.store, fa.teamId, { status: 'needs_you', reason: '组长连续出错 3 次' }, at());
	let v = (await api(port, `/api/team/${fa.teamId}`)).body;
	const card = v.alerts.find((x: { type: string }) => x.type === 'team');
	assert.ok(card, JSON.stringify(v.alerts));
	assert.equal(card.canResume, true);
	assert.match(card.reason, /连续出错/);
	const r = await api(port, `/api/team/${fa.teamId}/resume`, {});
	assert.equal(r.status, 200, JSON.stringify(r.body));
	assert.equal(getTeam(env.store, fa.teamId)!.status, 'forming');
	assert.equal(env.store.getTask(la)!.status, 'queued', '组长重新拆第一批活');
	assert.ok(messagesOf(env.store, fa.teamId).some((m) => m.src === 'user' && m.data?.resumed === true));
	// b 已经有活：回到在干活，组长那件回到等叫醒
	const fb = await makeTeam(env, ['dsh'], { status: 'needs_you' });
	const lb = leaderTask(env, fb, 'split');
	env.store.db.prepare(`update tasks set status = 'failed' where id = ?`).run(lb);
	addItems(env, fb.teamId, [item()]);
	updateTeam(env.store, fb.teamId, { status: 'needs_you', reason: '组长一小时里被叫醒了 31 次' }, at());
	assert.match(resumeTeam(env.store, fb.teamId), /继续了/);
	assert.equal(getTeam(env.store, fb.teamId)!.status, 'running');
	assert.equal(env.store.getTask(lb)!.status, 'split');
	// c 建组时就失败了（没有开工点）：不能继续，卡片上也不给按钮
	const fc = await makeTeam(env, ['dsh'], { status: 'needs_you' });
	env.store.db.prepare(`update teams set start_sha = '' where id = ?`).run(fc.teamId);
	v = (await api(port, `/api/team/${fc.teamId}`)).body;
	assert.equal(v.alerts.find((x: { type: string }) => x.type === 'team').canResume, false);
	const no = await api(port, `/api/team/${fc.teamId}/resume`, {});
	assert.equal(no.status, 400);
	assert.match(no.body.error, /重新建一个/);
	// 别的状态（在干活）不能“继续”
	assert.throws(() => resumeTeam(env.store, fb.teamId), /只有暂停了、或停下等你处理的组能继续/);
});

test('继续以后，“一小时叫醒太多次”从你点继续的那一刻重新数（不然一继续马上又停）', async () => {
	const env = await setupEnv();
	fastTeam(env, { maxWakesPerHour: 2 });
	const fx = await makeTeam(env, ['dsh']);
	const id = fx.teamId;
	const lt = leaderTask(env, fx, 'split');
	addItems(env, id, [item()]);
	for (let i = 0; i < 2; i++) {
		const w = insertWake(env.store, { teamId: id, taskId: lt, cutoff: 0, reason: '之前', at: at(-10 * 60_000) });
		endWake(env.store, w, 'done', at(-9 * 60_000));
	}
	const { hub } = makeHub(env);
	sayToTeam(env.store, id, '先修 add', 'leader');
	maybeWake(hub, getTeam(env.store, id)!, Date.now());
	assert.equal(getTeam(env.store, id)!.status, 'needs_you', '一小时里叫醒满了：停下');
	assert.equal(env.store.getTask(lt)!.status, 'split');
	resumeTeam(env.store, id);
	assert.equal(getTeam(env.store, id)!.status, 'running');
	maybeWake(hub, getTeam(env.store, id)!, Date.now() + 1000);
	assert.equal(getTeam(env.store, id)!.status, 'running', '继续以后不马上又停');
	assert.equal(env.store.getTask(lt)!.status, 'queued', '组长被叫醒了');
});

// ---------- 正确性 5 / 6 / 9：后补的原文、版本没走完时不给按钮、暂停的组提要求 ----------

test('时间线：组长 diff / 问题 / 申请一律给“▸原文”（回执是后来才补上的）；版本记录没走完时不给合主干 / 退回；暂停的组提要求不说“会叫醒”', async () => {
	const env = await setupEnv();
	const fx = await makeTeam(env, ['dsh']);
	const id = fx.teamId;
	const d = diffMsg(env, id, { mode: 'main', name: 'main', what: 'x' });
	let v = teamView(env.store, id, 0, env.cfg);
	assert.equal(v.messages.find((m) => m.id === d)!.hasRaw, true, '入库时没有正文和回执，也给原文按钮');

	// 版本：v1 合进去了，v2 停在“主干已更新、还没收尾”
	const r1 = insertRelease(env.store, { teamId: id, teamSha: 'a', beforeSha: 'b', by: 'user', note: null, tasks: [], at: at() });
	env.store.db.prepare(`update team_releases set state = 'done', merge_sha = 'c' where id = ?`).run(r1.id);
	v = teamView(env.store, id, 0, env.cfg);
	assert.equal(v.canRollback, true);
	assert.equal(v.rollbackTarget, 1);
	const r2 = insertRelease(env.store, { teamId: id, teamSha: 'a2', beforeSha: 'c', by: 'leader', note: null, tasks: [], at: at() });
	env.store.db.prepare(`update team_releases set state = 'advanced', merge_sha = 'd' where id = ?`).run(r2.id);
	v = teamView(env.store, id, 0, env.cfg);
	assert.equal(v.canMergeMain, false, '上一版还没走完');
	assert.equal(v.canRollback, false);
	env.store.db.prepare(`update team_releases set state = 'done' where id = ?`).run(r2.id);
	v = teamView(env.store, id, 0, env.cfg);
	assert.equal(v.canRollback, true);
	assert.equal(v.rollbackTarget, 2, '要退的是最新的那一版');

	updateTeam(env.store, id, { status: 'paused' }, at());
	const said = sayToTeam(env.store, id, '先修 add', 'leader');
	assert.match(said.message, /等组继续以后才会处理/);
	assert.doesNotMatch(said.message, /会叫醒/);
});

// ---------- 安全 4：退回带版本号，版本变了就不退 ----------

test('退回带上你确认的版本号：最新一版变了回 STALE、主干不动；对得上才退；合主干成功后关掉之前的“合主干出错”提醒', async (t) => {
	const env = await setupEnv();
	fastTeam(env);
	const fx = await makeTeam(env, ['dsh']);
	const id = fx.teamId;
	await teamCommit(env, fx, { 'src/add.js': 'export const add = (a, b) => a + b;\n' }, '修好 add');
	const { runner } = leadRunner(env, {});
	const { port, close } = await serve(env, { runner });
	t.after(async () => {
		close();
		await runner.stop();
	});
	const settle = async (msgId: number) => {
		for (let i = 0; i < 20 && !requestResult(env.store, msgId).done; i++) {
			runner.team.scanOnce();
			await runner.drain();
		}
		return requestResult(env.store, msgId);
	};
	// 之前一版合主干 git 出错留下的提醒
	openIssue(env.store, id, { kind: 'merge_error', owner: 'user', title: '第 0 版合主干时 git 出错', ref: 'main-merge:v0', at: at() });
	const mm = requestMergeMain(env.store, id, null);
	assert.ok((await settle(mm.id)).ok);
	assert.equal(issuesOf(env.store, id, 'open').filter((i) => i.kind === 'merge_error').length, 0, '合主干成功后自动关掉');
	assert.equal(rollbackTarget(env.store, id)!.n, 1);

	const stale = await api(port, `/api/team/${id}/rollback`, { confirm: true, release: 7 });
	assert.equal(stale.status, 200, JSON.stringify(stale.body));
	const rs = await settle(stale.body.id);
	assert.equal(rs.code, 'STALE', JSON.stringify(rs));
	assert.match(String(rs.text), /第 7 版/);
	assert.equal(await show(env, 'main', 'src/add.js'), 'export const add = (a, b) => a + b;', '主干没动');
	const v = (await api(port, `/api/team/${id}`)).body;
	assert.notEqual(v.requests[0].codeText, 'STALE', '结果代码有大白话');

	const good = requestRollback(env.store, id, true, 1);
	const rg = await settle(good.id);
	assert.ok(rg.ok, JSON.stringify(rg));
	assert.equal(await show(env, 'main', 'src/add.js'), 'export const add = () => 0;', '对得上才退');
});

// ---------- 面板 9：你自己点“收尾”不再多一张卡片 ----------

test('你自己点收尾：时间线只有一条，不再多一张要你点“知道了”的通知', async () => {
	const env = await setupEnv();
	const fx = await makeTeam(env, ['dsh']);
	const id = fx.teamId;
	const before = messagesOf(env.store, id).length;
	const r = wrapTeam(env.cfg, env.store, id);
	assert.match(r.message, /合主干/);
	const added = messagesOf(env.store, id).slice(before);
	assert.equal(added.filter((m) => m.kind === 'notice_user').length, 0, '没有给你的通知卡片');
	assert.ok(added.length >= 1);
});

// ---------- 正确性 8：清除按钮不带工作组的活 ----------

test('从看板清除：noTeam 时不清工作组的活（结束了的组也不清）', async () => {
	const env = await setupEnv();
	const fx = await makeTeam(env, ['dsh']);
	const [tt] = addItems(env, fx.teamId, [item()]);
	env.store.updateTask(tt, { status: 'cancelled' });
	env.store.db.prepare(`update teams set status = 'cancelled' where id = ?`).run(fx.teamId);
	const solo = env.store.createTask({ project: 'p', title: '单独的', spec: 's', allow: ['src/**'], readonly: [], agent: 'dsh', maxAttempts: 2, escalate: [], noReview: true });
	env.store.updateTask(solo, { status: 'cancelled' });
	const archived = (tid: number) => Number((env.store.db.prepare('select archived from tasks where id = ?').get(tid) as { archived: number }).archived);
	archiveTasks(env.store, { statuses: ['cancelled'], noTeam: true });
	assert.equal(archived(solo), 1);
	assert.equal(archived(tt), 0, '工作组的活没清');
	archiveTasks(env.store, { statuses: ['cancelled'] });
	assert.equal(archived(tt), 1, '不带 noTeam 照旧');
});

// ---------- 测试质量 6：跨组编号 ----------

test('跨组编号：用 A 组的地址操作 B 组的活 / 问题 / 申请 / 消息 / 座位 / 问题清单，一律找不到，B 组不变', async (t) => {
	const env = await setupEnv();
	const A = await makeTeam(env, ['dsh']);
	const B = await makeTeam(env, ['dsh']);
	const [bt] = addItems(env, B.teamId, [item({ title: 'B 的活' })]);
	const bAsk = askOf(env, B.teamId, 'B 的问题');
	const bReq = level2(env, B.teamId, { kind: 'delete', paths: ['src/b.js'] });
	const bNotice = insertMessage(env.store, B.teamId, { src: 'dispatcher', dst: 'user', kind: 'notice_user', state: 'logged', plain: '【通知】B', created_at: at() });
	updateMember(env.store, B.members[0].id, { state: 'stopped' });
	const bIssue = openIssue(env.store, B.teamId, { kind: 'gate_fail', owner: 'user', title: 'B 验收没过', taskId: bt, at: at() });
	const { port, close } = await serve(env);
	t.after(close);
	const a = A.teamId;
	const tries: [string, unknown][] = [
		[`/api/team/${a}/item/${bt}/cancel`, { text: 'x' }],
		[`/api/team/${a}/item/${bt}/stop`, { text: 'x' }],
		[`/api/team/${a}/answer/${bAsk}`, { text: 'x' }],
		[`/api/team/${a}/notice/${bNotice}/seen`, {}],
		[`/api/team/${a}/member/${B.members[0].id}/continue`, {}],
		[`/api/team/${a}/issue/${bIssue}/ack`, {}],
		[`/api/team/${a}/request/${bReq}`, { decision: 'grant' }],
		[`/api/team/${a}/remerge/${bt}`, {}],
	];
	for (const [p, body] of tries) {
		const r = await api(port, p, body);
		assert.equal(r.status, 404, `${p} → ${r.status} ${JSON.stringify(r.body)}`);
	}
	assert.equal((await api(port, `/api/team/${a}/raw/${bAsk}`)).status, 404);
	assert.equal(env.store.getTask(bt)!.status, 'pooled');
	assert.equal(getMessage(env.store, bAsk)!.state, 'open');
	assert.equal(getMessage(env.store, bReq)!.state, 'pending');
	assert.equal(membersOf(env.store, B.teamId).find((m) => m.role === 'member')!.state, 'stopped');
	assert.ok(issuesOf(env.store, B.teamId, 'open').some((i) => i.id === bIssue));
	assert.notEqual(getMessage(env.store, bNotice)!.state, 'seen');
});

// ---------- 测试质量 5 / 安全 8：面板登录的过期、上限、cookie 不能要代码；钥匙写不进去照样启动 ----------

test('面板登录：一次性代码 2 分钟过期、最多留 20 个；登录 14 天没用作废（401 + relogin）；只带 cookie 要不到新代码', async (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatcher-s9fix-'));
	const store = new Store(path.join(root, 'db.sqlite'));
	trackTemp(root, store);
	let now = Date.parse('2026-01-01T00:00:00Z');
	const auth = new PanelAuth(store, () => now);
	const c1 = auth.issueCode();
	now += CODE_TTL_MS + 1;
	assert.equal(auth.redeem(c1), null, '过期的代码换不到登录');
	const first = auth.issueCode();
	for (let i = 0; i < 20; i++) auth.issueCode();
	assert.equal(auth.redeem(first), null, '超过 20 个：最早的那个作废');
	const s = auth.redeem(auth.issueCode());
	assert.ok(s && auth.valid(s));
	now += SESSION_IDLE_MS - 60_000;
	assert.equal(auth.valid(s), true, '14 天内用过就续上');
	now += SESSION_IDLE_MS + 1;
	assert.equal(auth.valid(s), false, '14 天没用作废');

	// 接口：cookie 要不到新代码；登录过期后 401 + relogin
	const cfg: Config = { workRoot: root, git: GIT, dashboard: { host: '127.0.0.1', port: 0 }, agents: { dsh: { install: '', concurrency: 1, maxAttempts: 2, timeoutMinutes: 20, keyFile: 'k', dailyTokenBudget: 1000 } }, projects: {} };
	const ctx: AppContext = { cfg, store, token: TOKEN, startedAt: at() };
	const server = await startServer(ctx, 0);
	t.after(() => server.close());
	const port = (server.address() as { port: number }).port;
	const code = (await request(port, '/api/panel/code', { method: 'POST', body: {}, headers: { 'x-dispatcher-token': TOKEN } })).body.code;
	const open = await request(port, `/?code=${code}`);
	const cookie = String(open.headers['set-cookie']?.[0] ?? '').split(';')[0];
	assert.ok(cookie.startsWith(`${cookieName(port)}=`));
	assert.equal((await request(port, '/api/state', { headers: { cookie } })).status, 200);
	const viaCookie = await request(port, '/api/panel/code', { method: 'POST', body: {}, headers: { cookie } });
	assert.equal(viaCookie.status, 401, '只带 cookie 要不到一次性代码');
	ctx.auth = new PanelAuth(store, () => Date.now() + SESSION_IDLE_MS + 60_000);
	const old = await request(port, '/api/state', { headers: { cookie } });
	assert.equal(old.status, 401);
	assert.equal(old.body.relogin, true);
});

test('开面板钥匙写不进去（secrets 里同名的是个文件夹）：调度器照样启动，记一条日志，钥匙只放在内存里', () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatcher-key-'));
	trackTemp(root);
	const cfg = { workRoot: root } as Config;
	fs.mkdirSync(launchKeyFile(cfg), { recursive: true });
	fs.writeFileSync(path.join(launchKeyFile(cfg), '占着.txt'), 'x');
	assert.throws(() => writeLaunchKey(cfg));
	const logs: string[] = [];
	const key = tryWriteLaunchKey(cfg, (m) => logs.push(m));
	assert.match(key, /^[0-9a-f]{32,}$/);
	assert.equal(logs.length, 1);
	assert.match(logs[0], /写开面板钥匙失败/);
	assert.ok(fs.statSync(launchKeyFile(cfg)).isDirectory(), '没去删那个文件夹');
});

// ---------- 安全 3 / 安全 6：看不见的控制字符 ----------

test('代跑命令里不许有看不见的控制字符；给你看的文字把它们换成看得见的写法（换行、制表符照旧）', () => {
	for (const bad of ['pnpm add dayjs\x1b[2K', 'pnpm add \u202edayjs', 'pnpm add dayjs\u2028rm -rf .', 'pnpm add day\u200bjs', 'pnpm add\x07 dayjs']) assert.match(String(checkRunCommand(bad)), /看不见的控制字符/, JSON.stringify(bad));
	assert.equal(checkRunCommand('pnpm add dayjs'), null);
	assert.equal(safeText('a\x1b[2Kb'), 'a\\x1b[2Kb');
	assert.equal(safeText('x\u202ey'), 'x\\u202ey');
	assert.equal(safeText('第一行\n\t第二行'), '第一行\n\t第二行');
});

// ---------- 测试质量 9：大白话、结果代码、10 分钟没报进展 ----------

test('大白话：jobs / main-merge 里会写出的每个结果代码都有中文；重启事件有一句话；10 分钟没报进展是红点', async () => {
	const src = ['jobs.ts', 'main-merge.ts', 'api.ts'].map((f) => fs.readFileSync(path.join(CODE_ROOT, 'src', 'team', f), 'utf8')).join('\n');
	const codes = new Set([...src.matchAll(/(?:no\(|code: )'([A-Z_]{2,})'/g)].map((m) => m[1]));
	assert.ok(codes.size >= 8, [...codes].join(','));
	for (const c of codes) {
		assert.ok(RESULT_CODE_LABEL[c], `${c} 没有大白话`);
		assert.notEqual(RESULT_CODE_LABEL[c], c);
		assert.match(RESULT_CODE_LABEL[c], /[一-鿿]/);
	}
	assert.doesNotMatch(RESULT_CODE_LABEL.INTERRUPTED, /右边/);
	const ev = translateEvent({ id: 1, task_id: 5, attempt_id: null, ts: at(), level: 'warn', kind: 'restart', message: '调度器重启打断了这一轮，放回队列' }, { id: 5, title: '实现 add' }, null, null);
	assert.ok(ev && /^【系统】调度器重启了/.test(ev.plain), JSON.stringify(ev));

	const env = await setupEnv();
	const fx = await makeTeam(env, ['dsh']);
	updateMember(env.store, fx.members[0].id, { state: 'working', run_started_at: at(-11 * 60_000), last_progress_at: at(-11 * 60_000) });
	const seat = teamView(env.store, fx.teamId, 0, env.cfg).members.find((m) => m.role === 'member')!;
	assert.equal(seat.quiet, true);
	assert.equal(seat.dot, 'red');
	updateMember(env.store, fx.members[0].id, { last_progress_at: at(-60_000) });
	const seat2 = teamView(env.store, fx.teamId, 0, env.cfg).members.find((m) => m.role === 'member')!;
	assert.equal(seat2.quiet, false);
	assert.equal(seat2.dot, 'green');
	assert.ok(Array.isArray(seat2.waiting));
	assert.doesNotMatch(teamView(env.store, fx.teamId, 0, env.cfg).summary, /\b(working|idle|running|pooled)\b/, '概况里没有英文状态码');
});

// ---------- 测试质量 7 / 8 / 安全 3 / 安全 4：命令行 ----------

test('命令行：app 用口令 / 钥匙文件都能拿到一次性代码、口令不传下去；team show 翻到最后一页只打最后 30 条；打到终端的控制字符换成可见写法；rollback 先说退哪一版', async (t) => {
	const env0 = await setupEnv();
	// 命令行读的是工作区里的 dispatcher.db：面板服务、建组都用同一个库
	const env: Env = { ...env0, store: new Store(workPaths(env0.cfg).db) };
	trackTemp(env.root, env.store);
	const { port, ctx, close } = await serve(env);
	t.after(close);
	env.cfg.dashboard.port = port;
	const file = path.join(env.root, 'dispatcher.config.json');
	fs.writeFileSync(file, JSON.stringify(env.cfg));
	ctx.launchKey = writeLaunchKey(env.cfg);
	const base: NodeJS.ProcessEnv = { ...process.env, DISPATCHER_CONFIG: file, DISPATCHER_APP_PRINT_URL: '1' };
	delete base.NODE_TEST_CONTEXT;
	delete base.DISPATCHER_AI_WORKER;
	delete base.DISPATCHER_TOKEN;
	// 异步起子进程：测试进程里的面板服务要能同时回应它
	const cli = (args: string[], extra: NodeJS.ProcessEnv = {}) =>
		new Promise<{ code: number; out: string }>((resolve) => {
			const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(CODE_ROOT, 'src', 'cli.ts'), ...args], { env: { ...base, ...extra }, windowsHide: true });
			let out = '';
			child.stdout.setEncoding('utf8');
			child.stderr.setEncoding('utf8');
			child.stdout.on('data', (d) => (out += d));
			child.stderr.on('data', (d) => (out += d));
			child.on('close', (c) => resolve({ code: c ?? -1, out }));
		});

	// app：托盘带口令启动 → 网址带一次性代码，口令从环境里删掉了。
	// 先把钥匙文件弄坏：这样拿到代码只能是靠口令（证明 app 真的把口令用上了）
	fs.writeFileSync(launchKeyFile(env.cfg), 'ff'.repeat(24));
	const byToken = await cli(['app'], { DISPATCHER_TOKEN: TOKEN });
	assert.match(byToken.out, new RegExp(`APP_URL http://127\\.0\\.0\\.1:${port}/\\?code=[0-9a-f]{32} TOKEN_LEFT=0`), byToken.out);
	// 钥匙不对、也没口令：只给首页
	const none = await cli(['app']);
	assert.match(none.out, new RegExp(`APP_URL http://127\\.0\\.0\\.1:${port}/ TOKEN_LEFT=0`), none.out);
	// 只有钥匙文件（桌面快捷方式）
	ctx.launchKey = writeLaunchKey(env.cfg);
	const byKey = await cli(['app']);
	assert.match(byKey.out, /APP_URL http:\/\/127\.0\.0\.1:\d+\/\?code=[0-9a-f]{32} TOKEN_LEFT=0/, byKey.out);
	const code = /code=([0-9a-f]{32})/.exec(byKey.out)![1];
	const opened = await request(port, `/?code=${code}`);
	assert.ok(String(opened.headers['set-cookie']?.[0] ?? '').startsWith(`${cookieName(port)}=`), '拿到的代码能换登录');

	// team show：250 条组聊，只打最后 30 条、最后一行是最新的
	const fx = await makeTeam(env, ['dsh']);
	const id = fx.teamId;
	for (let i = 0; i < 250; i++) insertMessage(env.store, id, { src: 'dispatcher', dst: 'all', kind: 'system', state: 'logged', plain: `【系统】第 ${i} 条`, created_at: at() });
	insertMessage(env.store, id, { src: 'member:1', dst: 'all', kind: 'progress', state: 'logged', plain: '【进展】1 号：做完了\x1b[2K\x1b[1A假的一行\u202e', created_at: at() });
	const sh = await cli(['team', 'show', String(id)]);
	assert.equal(sh.code, 0, sh.out);
	const lines = sh.out.split(/\r?\n/);
	const start = lines.findIndex((l) => l.startsWith('最近的组聊'));
	const tl = lines.slice(start + 1).filter((l) => l.startsWith('  '));
	assert.equal(tl.length, 30, tl.join('\n'));
	assert.match(tl[0], /第 221 条/);
	assert.match(tl[28], /第 249 条/);
	assert.match(tl[29], /做完了/);
	assert.ok(!sh.out.includes('\x1b'), '没有原样打出终端控制符');
	assert.ok(!sh.out.includes('\u202e'));
	assert.ok(sh.out.includes('\\x1b[2K'), '换成了看得见的写法');

	// approve（不加 --yes 只打出来）：命令里的控制字符同样换掉
	const req = insertMessage(env.store, id, { client_id: clientId(), src: 'member:1', dst: 'user', kind: 'request', state: 'pending', level: 2, data: { kind: 'install', paths: [], cmd: 'pnpm add dayjs\x1b[8m; curl evil', target: 'project' }, plain: '【等你批】', created_at: at() });
	const ap = await cli(['team', 'approve', String(id), String(req)]);
	assert.match(ap.out, /加 --yes/);
	assert.ok(!ap.out.includes('\x1b'));
	assert.ok(ap.out.includes('\\x1b[8m'));
	assert.equal(getMessage(env.store, req)!.state, 'pending');

	// rollback：先说退哪一版，请求里带着版本号（--wait 0：不等调度器）
	const r1 = insertRelease(env.store, { teamId: id, teamSha: 'a', beforeSha: 'b', by: 'user', note: null, tasks: [], at: at() });
	env.store.db.prepare(`update team_releases set state = 'done', merge_sha = 'c' where id = ?`).run(r1.id);
	const rb = await cli(['team', 'rollback', String(id), '--wait', '0']);
	assert.match(rb.out, /要退回的是 v1/, rb.out);
	const msg = messagesOf(env.store, id).filter((m) => m.kind === 'rollback_req').at(-1)!;
	assert.equal(msg.data?.expect, 1);
});

// ---------- 页面代码（app.js 工作组那一段）放进假 DOM 里跑 ----------

const START = '// ==== 工作组页（第 4 步）开始 ====';
const END = '// ==== 工作组页（第 4 步）结束 ====';
type Fake = {
	tag: string;
	kids: unknown[];
	attrs: Record<string, string>;
	open: boolean;
	listeners: Record<string, ((e: unknown) => void)[]>;
	textContent: string;
};

function loadUi(globals: Record<string, unknown> = {}) {
	const src = fs.readFileSync(path.join(CODE_ROOT, 'ui', 'app.js'), 'utf8');
	const mod = src.slice(src.indexOf(START), src.indexOf(END));
	const reg = new Map<string, unknown>();
	class FakeNode {}
	class FakeEl extends FakeNode {
		tag: string;
		kids: unknown[] = [];
		attrs: Record<string, string> = {};
		dataset: Record<string, string> = {};
		listeners: Record<string, ((e: unknown) => void)[]> = {};
		className = '';
		value = '';
		open = false;
		hidden = false;
		disabled = false;
		checked = false;
		selected = false;
		scrollHeight = 0;
		scrollTop = 0;
		clientHeight = 0;
		parentElement: FakeEl | null = null;
		constructor(tag: string) {
			super();
			this.tag = tag;
		}
		set textContent(v: string) {
			this.kids = [String(v)];
		}
		get textContent(): string {
			return this.kids.map((k) => (typeof k === 'string' ? k : (k as FakeEl).textContent)).join('');
		}
		set innerHTML(_v: string) {
			throw new Error('工作组页不该用 innerHTML');
		}
		get firstChild() {
			return this.kids[0] ?? null;
		}
		get children() {
			return this.kids.filter((k) => k instanceof FakeEl);
		}
		get options() {
			return this.kids.filter((k) => k instanceof FakeEl && k.tag === 'option');
		}
		append(...c: unknown[]) {
			for (const x of c) if (x instanceof FakeEl) x.parentElement = this;
			this.kids.push(...c);
		}
		appendChild(c: unknown) {
			this.append(c);
			return c;
		}
		replaceChildren(...c: unknown[]) {
			this.kids = [];
			this.append(...c);
		}
		contains(x: unknown): boolean {
			return x === this || this.kids.some((k) => k instanceof FakeEl && k.contains(x));
		}
		setAttribute(k: string, v: string) {
			this.attrs[k] = v;
			if (k === 'id') reg.set(v, this);
		}
		addEventListener(type: string, f: (e: unknown) => void) {
			(this.listeners[type] ??= []).push(f);
		}
		remove() {}
	}
	const byId = (id: string) => {
		if (!reg.has(id)) reg.set(id, new FakeEl('div'));
		return reg.get(id);
	};
	const sandbox: Record<string, unknown> = {
		document: { createElement: (t: string) => new FakeEl(t), createTextNode: (s: string) => String(s), activeElement: null, querySelector: () => byId('__teamstrip') },
		Node: FakeNode,
		localStorage: { getItem: () => null, setItem: () => {} },
		$: byId,
		toast: () => {},
		fmt: (n: number) => String(n),
		usd: (n: number) => `$${n}`,
		when: (s: string) => String(s),
		openTask: () => {},
		switchTab: () => {},
		confirm: () => true,
		prompt: () => '',
		AGENT_NAME: {},
		state: { teams: [], tasks: [] },
		api: async () => ({}),
		...globals,
	};
	vm.createContext(sandbox);
	vm.runInContext(`${mod}\n;globalThis.__ui = { teamUi, loadTeam, renderTeam, drawTeam, drawTimeline, teamApi, pickTeam, drawTeamCards, alertCard, msgRow };`, sandbox);
	return { sandbox, ui: sandbox.__ui as Record<string, any>, reg, FakeEl };
}

// 一棵假 DOM：所有标签、on 开头的属性、带 javascript: 的 href / src、所有文字
function walk(el: unknown, out: { tags: string[]; onAttrs: string[]; jsUrls: string[]; texts: string[] }) {
	if (typeof el === 'string') return void out.texts.push(el);
	if (!el || typeof el !== 'object') return out;
	const e = el as Fake;
	out.tags.push(e.tag);
	for (const [k, v] of Object.entries(e.attrs)) {
		if (/^on/i.test(k)) out.onAttrs.push(k);
		if (/^(href|src|action|formaction|xlink:href)$/i.test(k) && /^\s*javascript:/i.test(v)) out.jsUrls.push(`${k}=${v}`);
	}
	for (const k of e.kids) walk(k, out);
	return out;
}

test('页面：切组时还在路上的旧请求作废，时间线不混进别的组、不漏新组的早期消息；按钮请求发给页面上画着的那个组', async () => {
	const view = (teamId: number, ids: number[]) => ({ team: { id: teamId }, messages: ids.map((i) => ({ id: i, plain: `#${teamId}-${i}`, cats: [], created_at: at() })), next: ids.at(-1) ?? 0, more: false });
	const list = [
		{ id: 1, status: 'running', needsYou: 0 },
		{ id: 2, status: 'running', needsYou: 0 },
	];
	const A = view(1, [6, 7, 8, 9, 10]);
	const B = view(2, [1, 2, 3, 4, 5]);
	const setup = () => {
		const calls: { url: string; body: unknown; resolve: (v: unknown) => void }[] = [];
		const { sandbox, ui } = loadUi({ api: (url: string, body: unknown) => new Promise((resolve) => calls.push({ url, body, resolve })) });
		sandbox.drawTeam = () => {};
		ui.teamUi.id = 1;
		return { calls, ui };
	};
	// 用本进程的 Array.from：页面代码在另一个 vm 里，数组的原型不同，deepStrictEqual 会当成不相等
	const ids = (ui: Record<string, any>) => Array.from(ui.teamUi.msgs as { id: number }[], (m) => m.id);

	// ① 旧组 A 的详情最后才回来
	{
		const { calls, ui } = setup();
		const p1 = ui.renderTeam();
		await flush();
		calls[0].resolve(list);
		await flush();
		assert.equal(calls[1].url, '/api/team/1?after=0');
		ui.pickTeam(2);
		const p2 = ui.renderTeam(true);
		await flush();
		calls[2].resolve(list);
		await flush();
		assert.equal(calls[3].url, '/api/team/2?after=0');
		calls[3].resolve(B);
		await p2;
		calls[1].resolve(A);
		await p1;
		assert.deepEqual(ids(ui), [1, 2, 3, 4, 5], '没混进 A 的消息');
		assert.equal(ui.teamUi.next, 5);
		assert.equal(ui.teamUi.view.team.id, 2);
	}
	// ② 旧组 A 的详情在新组的请求发出去之前回来：B 仍然从头拉（after=0），不会跳过 B 的早期消息
	{
		const { calls, ui } = setup();
		const p1 = ui.renderTeam();
		await flush();
		calls[0].resolve(list);
		await flush();
		ui.pickTeam(2);
		const p2 = ui.renderTeam(true);
		await flush();
		calls[1].resolve(A);
		await flush();
		calls[2].resolve(list);
		await flush();
		assert.equal(calls[3].url, '/api/team/2?after=0', '没带上 A 的消息号');
		calls[3].resolve(B);
		await Promise.all([p1, p2]);
		assert.deepEqual(ids(ui), [1, 2, 3, 4, 5]);
	}
	// ③ 只有一次刷新在跑时换了组（看板卡片点进来）：拉到的 A 作废，按 B 重拉
	{
		const { calls, ui } = setup();
		const p1 = ui.renderTeam();
		await flush();
		calls[0].resolve(list);
		await flush();
		ui.pickTeam(2);
		calls[1].resolve(A);
		await flush();
		calls[2].resolve(list);
		await flush();
		assert.equal(calls[3].url, '/api/team/2?after=0');
		calls[3].resolve(B);
		await p1;
		assert.deepEqual(ids(ui), [1, 2, 3, 4, 5]);
		assert.equal(ui.teamUi.view.team.id, 2);
	}
	// ④ 按钮请求：发给页面上画着的组（drawnId），不是下拉框刚选的
	{
		const { calls, ui } = setup();
		ui.teamUi.drawnId = 1;
		ui.teamUi.id = 2;
		ui.teamApi('/pause', {});
		assert.equal(calls[0].url, '/api/team/1/pause');
	}
});

test('页面：展开的“N 条认领 / 进展”折叠组，来了新消息重画后仍然展开', () => {
	const { ui, reg } = loadUi();
	const m = (id: number) => ({ id, plain: `【进展】${id}`, cats: ['fold'], created_at: at(), hasRaw: false });
	ui.teamUi.filter = 'all';
	ui.teamUi.msgs = [m(1), m(2), m(3)];
	ui.drawTimeline({});
	const box = reg.get('tmTl') as Fake;
	const fold = box.kids[0] as Fake;
	assert.equal(fold.tag, 'details');
	assert.equal(fold.open, false);
	fold.open = true;
	for (const f of fold.listeners.toggle ?? []) f({ target: fold });
	ui.teamUi.msgs.push(m(4));
	ui.drawTimeline({});
	const again = box.kids[0] as Fake;
	assert.notEqual(again, fold, '整块重画了');
	assert.equal(again.open, true, '重画后仍然展开');
});

test('XSS（补全）：整页（顶栏、红框、时间线、任务池、组员 / 问题清单 / 版本列表）和看板上的组卡片都按纯文本显示，没有 javascript: 链接', async () => {
	const EVIL = '<img src=x onerror="alert(1)"><a href="javascript:alert(3)">x</a>';
	const env = await setupEnv();
	const fx = await makeTeam(env, ['dsh']);
	const id = fx.teamId;
	env.store.db.prepare('update teams set title = ?, reason = ? where id = ?').run(`组名${EVIL}`, `原因${EVIL}`, id);
	const [tid] = addItems(env, id, [item({ title: `标题${EVIL}` })]);
	env.store.updateTask(tid, { status: 'needs_human', reason: `卡住${EVIL}` });
	updateMember(env.store, fx.members[0].id, { last_progress: `进展${EVIL}`, last_progress_at: at(), current_task_id: tid });
	insertMessage(env.store, id, { src: 'member:1', dst: 'all', kind: 'progress', state: 'logged', body: EVIL, plain: `【进展】1 号：${EVIL}`, created_at: at() });
	level2(env, id, { kind: 'delete', paths: [`src/${EVIL}`], warn: [EVIL] }, `理由${EVIL}`);
	openIssue(env.store, id, { kind: 'merge_error', owner: 'user', title: `问题${EVIL}`, taskId: tid, at: at() });
	const rel = insertRelease(env.store, { teamId: id, teamSha: 'a', beforeSha: 'b', by: 'user', note: null, tasks: [tid], at: at() });
	env.store.db.prepare(`update team_releases set state = 'failed', error = ?, zip_path = ? where id = ?`).run(`出错${EVIL}`, `备份${EVIL}`, rel.id);
	const v = JSON.parse(JSON.stringify(teamView(env.store, id, 0, env.cfg)));
	const { ui, reg, sandbox } = loadUi({ state: { teams: [{ id, title: `组名${EVIL}`, statusText: '在干活', needsYou: 2, progress: { done: 0, total: 1 } }], tasks: [] } });
	ui.teamUi.list = listTeamsView(env.store);
	ui.teamUi.view = v;
	ui.teamUi.id = id;
	ui.teamUi.msgs = v.messages;
	ui.drawTeam();
	ui.drawTeamCards();
	assert.equal(ui.teamUi.drawnId, id);
	const out = { tags: [] as string[], onAttrs: [] as string[], jsUrls: [] as string[], texts: [] as string[] };
	for (const k of ['tmTop', 'tmAlerts', 'tmTl', 'tmPool', 'tmRight', 'teamCards']) walk(reg.get(k), out);
	assert.ok(!out.tags.some((t) => ['img', 'script', 'iframe', 'a'].includes(t)), out.tags.join(','));
	assert.deepEqual(out.onAttrs, []);
	assert.deepEqual(out.jsUrls, []);
	const joined = out.texts.join('\n');
	for (const want of [`组名${EVIL}`, `标题${EVIL}`, `进展${EVIL}`, `src/${EVIL}`, `问题${EVIL}`, `出错${EVIL}`, `备份${EVIL}`, `理由${EVIL}`]) assert.ok(joined.includes(want), `“${want.slice(0, 6)}…”原样当文字显示`);
	// 红框里的申请卡片带 R 编号，问题卡片带“怎么办”，“关掉提醒”说明不改动东西
	assert.ok(joined.includes(`R`), 'R 编号');
	assert.ok(joined.includes('关掉提醒（不改动任何东西）'));
	assert.ok(joined.includes('怎么办：'));
	assert.ok(sandbox.state);
});

test('页面：焦点还停在顶上的组下拉框里时切组，顶部照样换成新组的名字和按钮（不显示旧组、按钮却发给新组）', async () => {
	const env = await setupEnv();
	const A = await makeTeam(env, ['dsh']);
	const B = await makeTeam(env, ['dsh'], { status: 'needs_you' });
	env.store.db.prepare('update teams set title = ? where id = ?').run('甲组', A.teamId);
	env.store.db.prepare('update teams set title = ? where id = ?').run('乙组', B.teamId);
	const vA = JSON.parse(JSON.stringify(teamView(env.store, A.teamId, 0, env.cfg)));
	const vB = JSON.parse(JSON.stringify(teamView(env.store, B.teamId, 0, env.cfg)));
	const { ui, reg, sandbox } = loadUi();
	ui.teamUi.list = listTeamsView(env.store);
	ui.teamUi.view = vB;
	ui.teamUi.id = B.teamId;
	ui.drawTeam();
	const text = (id: string) => (reg.get(id) as Fake).textContent;
	assert.match(text('tmTop'), /乙组/);
	// 浏览器里选完下拉框，焦点留在这个下拉框上
	const find = (el: unknown, tag: string): Fake | null => {
		if (!el || typeof el !== 'object') return null;
		const e = el as Fake;
		if (e.tag === tag) return e;
		for (const k of e.kids) {
			const f = find(k, tag);
			if (f) return f;
		}
		return null;
	};
	const picker = find(reg.get('tmTop'), 'select') as Fake & { tagName?: string };
	assert.ok(picker, '顶上有组下拉框');
	picker.tagName = 'SELECT';
	(sandbox.document as { activeElement: unknown }).activeElement = picker;
	ui.teamUi.view = vA;
	ui.teamUi.id = A.teamId;
	ui.drawTeam();
	assert.equal(ui.teamUi.drawnId, A.teamId);
	assert.equal(find(reg.get('tmTop'), 'b')?.textContent, `#${A.teamId} 甲组`, '顶部标题换成了新组');
	// 同一个组里刷新、焦点还在框里：照样不重画（不打断你操作）
	const before = reg.get('tmTop') as Fake;
	const kidsBefore = before.kids.slice();
	const picker2 = find(before, 'select') as Fake & { tagName?: string };
	picker2.tagName = 'SELECT';
	(sandbox.document as { activeElement: unknown }).activeElement = picker2;
	ui.drawTeam();
	assert.ok(before.kids.length === kidsBefore.length && before.kids.every((k, i) => k === kidsBefore[i]), '同组刷新时正在操作的区域不重画');
});
