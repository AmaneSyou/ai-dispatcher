// 第 4 步：面板“工作组”页的接口（在临时目录起真的面板服务，用 HTTP 走全流程）、合主干 → 退回（带 / 不带确认、
// 结束的组照样能退回但不能合）、面板口令加固（S9：首页不带口令、一次性代码换 HttpOnly cookie、写操作查来源）、
// AI 写的内容按纯文本显示（XSS）、命令行 team 的新子命令。
// 全部在系统临时目录里新建的 git 仓库，不调用任何真实 AI、不碰真实仓库、不碰正式面板（端口用系统随便给的空闲端口）
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import type { Config } from '../src/config.ts';
import { CODE_ROOT, workPaths } from '../src/config.ts';
import { Store } from '../src/db.ts';
import { git } from '../src/git.ts';
import { cookieName, launchKeyFile, PanelAuth, panelOpenUrl, writeLaunchKey } from '../src/panel-auth.ts';
import type { AppContext } from '../src/server.ts';
import { startServer } from '../src/server.ts';
import { requestResult, sayToTeam, teamView } from '../src/team/api.ts';
import type { PoolItem } from '../src/team/create.ts';
import { createTeam, insertPoolItems } from '../src/team/create.ts';
import { startEndedTeamJobs } from '../src/team/jobs.ts';
import { tagName } from '../src/team/main-merge.ts';
import { getMessage, getTeam, insertMessage, issuesOf, membersOf, messagesOf, openIssue, releasesOf, teamTasks, tx, updateMember } from '../src/team/store.ts';
import type { Env, TeamFixture } from './team-helpers.ts';
import { GIT, makeTeam, setupEnv, teamTask, trackTemp } from './team-helpers.ts';
import { fastTeam, leadRunner, planText, pump, splitAdapter, until } from './team-lead-helpers.ts';

const C = ['-c', 'user.name=t', '-c', 'user.email=t@t'];
const at = () => new Date().toISOString();
const write = (dir: string, rel: string, text: string) => {
	fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
	fs.writeFileSync(path.join(dir, rel), text);
};
const show = (env: Env, ref: string, file: string) => git(GIT, env.repo, ['show', `${ref}:${file}`]).then((s) => s.trim(), () => '');

type Res = { status: number; body: any; headers: http.IncomingHttpHeaders };

// 原始 http 请求：能自己定 Host / Origin / Cookie 头，也能看到响应头（set-cookie、location）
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

// 带运行口令的调用（托盘 / 本机脚本的方式）
const TOKEN = 'tok-team-api';
const api = (port: number, p: string, body?: unknown) => request(port, p, { body, headers: { 'x-dispatcher-token': TOKEN } });

async function serve(env: Env, extra: Partial<AppContext> = {}): Promise<{ port: number; ctx: AppContext; close: () => void }> {
	const ctx: AppContext = { cfg: env.cfg, store: env.store, token: TOKEN, startedAt: at(), ...extra };
	const server = await startServer(ctx, 0);
	return { port: (server.address() as { port: number }).port, ctx, close: () => server.close() };
}

const item = (over: Partial<PoolItem> = {}): PoolItem => ({ title: '一件活', spec: 's', allow: ['src/**'], to: 1, agent: null, model: null, effort: null, depends_on: [], why: '', first: false, ...over });
const addItems = (env: Env, teamId: number, items: PoolItem[]) => tx(env.store, () => insertPoolItems(env.cfg, env.store, getTeam(env.store, teamId)!, items, 'leader', at()));

const level2 = (env: Env, teamId: number, tid: number | null, data: Record<string, unknown>, body = '理由') =>
	insertMessage(env.store, teamId, { client_id: `1700000000000-u${Math.floor(Math.random() * 1e6)}`, src: 'member:1', dst: 'user', kind: 'request', state: 'pending', level: 2, task_id: tid, data, plain: '【等你批】1 号申请', body, created_at: at() });

const askOf = (env: Env, teamId: number, text: string) => {
	const id = insertMessage(env.store, teamId, { client_id: `1700000000000-q${Math.floor(Math.random() * 1e6)}`, src: 'member:1', dst: 'leader', kind: 'ask', state: 'open', body: text, plain: `【提问】1 号问组长：${text.slice(0, 40)}`, created_at: at() });
	openIssue(env.store, teamId, { kind: 'ask_unanswered', title: `Q${id} 组长两次都没回答`, owner: 'user', ref: `ask:${id}`, at: at() });
	return id;
};

// ---------- (a) HTTP 全流程 ----------

test('面板接口：建组、列表 / state 的 teams、详情（after 增量拉组聊不重不漏）、给工作组提要求、原文', async (t) => {
	const env = await setupEnv();
	fastTeam(env);
	const { port, close } = await serve(env);
	t.after(close);

	// 建组：缺标题 400；正常建好
	const bad = await api(port, '/api/teams', { project: 'p', title: '', goal: 'g', leader: { agent: 'dsh' } });
	assert.equal(bad.status, 400, JSON.stringify(bad.body));
	const made = await api(port, '/api/teams', { project: 'p', title: '面板建的组', goal: '把 add 做对', leader: { agent: 'dsh' }, members: [{ agent: 'dsh' }], review: false });
	assert.equal(made.status, 200, JSON.stringify(made.body));
	const tid = Number(made.body.id);
	assert.match(made.body.message, /已建工作组/);
	const list = await api(port, '/api/teams');
	const row = list.body.find((x: { id: number }) => x.id === tid);
	assert.equal(row.title, '面板建的组');
	assert.equal(typeof row.statusText, 'string');
	assert.deepEqual(row.progress, { total: 0, done: 0 });
	const st = await api(port, '/api/state');
	assert.ok(st.body.teams.some((x: { id: number }) => x.id === tid), 'state 里有轻量的 teams');

	// 详情的字段
	env.store.db.prepare(`update teams set status = 'running' where id = ?`).run(tid);
	const v0 = (await api(port, `/api/team/${tid}`)).body;
	for (const k of ['team', 'statusText', 'ended', 'members', 'items', 'cols', 'issues', 'claims', 'alerts', 'releases', 'releaseNote', 'requests', 'canMergeMain', 'canRollback', 'progress', 'spend', 'messages', 'next', 'more', 'summary']) assert.ok(k in v0, `详情里有 ${k}`);
	assert.equal(v0.ended, false);
	assert.equal(v0.canMergeMain, true);
	assert.match(v0.releaseNote, /尝试/);
	const seat1 = v0.members.find((m: { idx: number }) => m.idx === 1);
	assert.ok(seat1.label && seat1.stateText && seat1.dot && seat1.modelText, JSON.stringify(seat1));
	assert.equal((await api(port, '/api/team/9999')).status, 404);

	// after 增量：一次最多 200 条，翻页不重不漏
	for (let i = 0; i < 230; i++) insertMessage(env.store, tid, { src: 'dispatcher', dst: 'all', kind: 'system', state: 'logged', plain: `【系统】第 ${i} 条`, created_at: at() });
	const seen: number[] = [];
	let after = 0;
	let pages = 0;
	for (;;) {
		const v = (await api(port, `/api/team/${tid}?after=${after}`)).body;
		pages++;
		seen.push(...v.messages.map((m: { id: number }) => m.id));
		assert.ok(v.next >= after);
		after = v.next;
		if (!v.more) break;
	}
	assert.ok(pages >= 2, '分了页');
	const all = messagesOf(env.store, tid).map((m) => m.id);
	assert.deepEqual(seen, all, '不重不漏、按顺序');
	const last = after;
	const quiet = (await api(port, `/api/team/${tid}?after=${last}`)).body;
	assert.equal(quiet.messages.length, 0);
	assert.equal(quiet.next, last, '没有新的就原样返回 next');
	assert.equal((await api(port, `/api/team/${tid}?after=abc`)).status, 200, '乱写 after 当 0');

	// 给工作组提要求：组长 / 全组（组长那份副本不在时间线里重复）/ 座位 / 不合法
	const s1 = await api(port, `/api/team/${tid}/say`, { text: '先把 add 修好', to: 'leader' });
	assert.equal(s1.status, 200, JSON.stringify(s1.body));
	assert.equal(getMessage(env.store, s1.body.id)!.kind, 'user_req');
	const s2 = await api(port, `/api/team/${tid}/say`, { text: '大家注意测试', to: 'all' });
	assert.equal(s2.status, 200);
	const copies = messagesOf(env.store, tid).filter((m) => m.data?.copy_of === s2.body.id);
	assert.equal(copies.length, 1, '组长另收一份');
	assert.equal(copies[0].dst, 'leader');
	const s3 = await api(port, `/api/team/${tid}/say`, { text: '1 号看一下 b', to: '1' });
	assert.equal(s3.status, 200);
	assert.equal(getMessage(env.store, s3.body.id)!.dst, 'member:1');
	assert.equal((await api(port, `/api/team/${tid}/say`, { text: 'x', to: '9' })).status, 400);
	assert.equal((await api(port, `/api/team/${tid}/say`, { text: '   ' })).status, 400);
	assert.equal((await api(port, `/api/team/${tid}/say`, { text: 'x'.repeat(8001) })).status, 400);
	const inc = (await api(port, `/api/team/${tid}?after=${last}`)).body;
	assert.deepEqual(
		inc.messages.map((m: { id: number }) => m.id),
		[s1.body.id, s2.body.id, s3.body.id],
		'增量只有新来的三条（副本不显示）',
	);
	assert.ok(inc.messages.every((m: { plain: string }) => /^【消息】用户对/.test(m.plain)));
	// 原文
	const raw = await api(port, `/api/team/${tid}/raw/${s1.body.id}`);
	assert.equal(raw.status, 200);
	assert.equal(raw.body.body, '先把 add 修好');
	assert.equal((await api(port, `/api/team/${tid}/raw/999999`)).status, 404);
});

test('面板接口：2 级申请（显示整条命令 / 运行位置 / 注意事项）批 / 拒、替组长回答、第一批活、问题“知道了”、通知看过了', async (t) => {
	const env = await setupEnv();
	fastTeam(env);
	const fx = await makeTeam(env, ['dsh']);
	const m1 = fx.members[0];
	const task1 = await teamTask(env, fx, m1);
	const { port, close } = await serve(env);
	t.after(close);
	const id = fx.teamId;

	// 2 级申请
	const del = level2(env, id, task1, { kind: 'delete', paths: ['src/b.js'] });
	const ins = level2(env, id, task1, { kind: 'install', paths: [], cmd: 'pnpm add dayjs', target: 'project', warn: ['会改 package.json'] });
	let v = (await api(port, `/api/team/${id}`)).body;
	const d = v.details.find((x: { id: number }) => x.id === ins);
	assert.equal(d.cmd, 'pnpm add dayjs');
	assert.ok(d.dir.includes(m1.dir), d.dir);
	assert.ok(d.warn.includes('会改 package.json'));
	const permCards = v.alerts.filter((a: { type: string }) => a.type === 'perm');
	assert.equal(permCards.length, 2, '两张红框卡片');
	assert.equal(permCards.find((a: { msgId: number }) => a.msgId === ins).detail.cmd, 'pnpm add dayjs');
	assert.equal((await api(port, '/api/teams')).body.find((x: { id: number }) => x.id === id).needsYou, 2);
	assert.equal((await api(port, `/api/team/${id}/request/${del}`, { decision: 'maybe' })).status, 400);
	const g = await api(port, `/api/team/${id}/request/${del}`, { decision: 'grant' });
	assert.equal(g.status, 200, JSON.stringify(g.body));
	assert.equal(getMessage(env.store, del)!.state, 'granted');
	const dn = await api(port, `/api/team/${id}/request/${ins}`, { decision: 'deny', note: '先别装' });
	assert.equal(dn.status, 200, JSON.stringify(dn.body));
	assert.equal(getMessage(env.store, ins)!.state, 'denied');
	v = (await api(port, `/api/team/${id}`)).body;
	assert.equal(v.alerts.filter((a: { type: string }) => a.type === 'perm').length, 0, '批 / 拒过的不再置顶');

	// 组长两次没回答：红框卡片，你替组长回答
	const q = askOf(env, id, 'b.js 要不要删？');
	v = (await api(port, `/api/team/${id}`)).body;
	const card = v.alerts.find((a: { type: string; askId?: number }) => a.type === 'ask' && a.askId === q);
	assert.ok(card, JSON.stringify(v.alerts));
	assert.equal(card.question, 'b.js 要不要删？');
	assert.equal((await api(port, `/api/team/${id}/answer/${q}`, { text: '  ' })).status, 400);
	const ans = await api(port, `/api/team/${id}/answer/${q}`, { text: '不要删' });
	assert.equal(ans.status, 200, JSON.stringify(ans.body));
	const qm = getMessage(env.store, q)!;
	assert.equal(qm.state, 'answered');
	assert.match(String(qm.reply?.text), /^用户回答（Q\d+）：不要删/);
	assert.ok(!issuesOf(env.store, id, 'open').some((i) => i.ref === `ask:${q}`), '提醒关掉了');
	assert.ok(messagesOf(env.store, id).some((m) => m.kind === 'answer' && m.src === 'user' && /用户/.test(m.plain)), '时间线里写“用户回答”');
	assert.equal((await api(port, `/api/team/${id}/answer/999999`, { text: '答' })).status, 404);

	// 问题“知道了”：归你的能关；归组长的、等批准的不能这样关
	const mine = openIssue(env.store, id, { kind: 'gate_fail', title: '验收没过', owner: 'user', taskId: task1, at: at() });
	const lead = openIssue(env.store, id, { kind: 'gate_fail', title: '组长的', owner: 'leader', at: at() });
	const waitP = openIssue(env.store, id, { kind: 'perm_wait', title: '等批准', owner: 'user', at: at() });
	assert.equal((await api(port, `/api/team/${id}/issue/${mine}/ack`, {})).status, 200);
	assert.equal(issuesOf(env.store, id).find((i) => i.id === mine)!.state, 'resolved');
	assert.equal((await api(port, `/api/team/${id}/issue/${mine}/ack`, {})).status, 400, '关过的');
	assert.equal((await api(port, `/api/team/${id}/issue/${lead}/ack`, {})).status, 400);
	assert.equal((await api(port, `/api/team/${id}/issue/${waitP}/ack`, {})).status, 400);

	// 通知：置顶，点“看过了”就不再置顶（时间线里还在）
	const note = insertMessage(env.store, id, { src: 'dispatcher', dst: 'user', kind: 'notice_user', state: 'logged', plain: '【通知】2 号额度不够', created_at: at() });
	v = (await api(port, `/api/team/${id}`)).body;
	assert.ok(v.alerts.some((a: { type: string; msgId?: number }) => a.type === 'notice' && a.msgId === note));
	assert.equal((await api(port, `/api/team/${id}/notice/${note}/seen`, {})).status, 200);
	v = (await api(port, `/api/team/${id}`)).body;
	assert.ok(!v.alerts.some((a: { type: string; msgId?: number }) => a.type === 'notice' && a.msgId === note));
	assert.ok(v.messages.some((m: { id: number; cats: string[] }) => m.id === note && m.cats.includes('you')), '时间线里还在，归“要你看”');
	assert.equal((await api(port, `/api/team/${id}/notice/${del}/seen`, {})).status, 404, '不是通知');

	// 第一批活（建组时勾了“第一批先给我看”）
	const { teamId: t2, leaderTaskId } = await createTeam(env.cfg, env.store, { project: 'p', title: '先给我看', goal: 'g', leader: { agent: 'dsh' }, members: [{ agent: 'dsh' }], approveFirst: true, review: false });
	assert.equal((await api(port, `/api/team/${t2}/plan/approve`, {})).status, 400, '组长还没交方案');
	env.store.updateTask(leaderTaskId, { plan_json: JSON.stringify({ summary: '先修 add', members: [], items: [{ title: '修 add', spec: '让测试过', allow: ['src/add.js'], to: 1 }] }) });
	openIssue(env.store, t2, { kind: 'plan_wait', title: '第一批活等你批', owner: 'user', ref: 'plan', at: at() });
	const pv = (await api(port, `/api/team/${t2}`)).body;
	const planCard = pv.alerts.find((a: { type: string }) => a.type === 'plan');
	assert.deepEqual(planCard.items, ['修 add']);
	assert.equal(planCard.summary, '先修 add');
	const ok = await api(port, `/api/team/${t2}/plan/approve`, {});
	assert.equal(ok.status, 200, JSON.stringify(ok.body));
	assert.match(ok.body.message, /第一批 1 件/);
	assert.equal(getTeam(env.store, t2)!.status, 'running');
	assert.equal(teamTasks(env.store, t2).filter((x) => x.kind !== 'team-lead').length, 1);
	assert.ok(!issuesOf(env.store, t2, 'open').some((i) => i.kind === 'plan_wait'));
	assert.equal((await api(port, `/api/team/${t2}/plan/approve`, {})).status, 400, '不能批两次');
});

test('面板接口：叫停 / 取消一件活、座位继续、暂停 / 继续 / 收尾 / 取消整个组（取消后什么都不能再做）', async (t) => {
	const env = await setupEnv();
	fastTeam(env);
	const fx = await makeTeam(env, ['dsh', 'dsh']);
	const id = fx.teamId;
	const [a, b, c] = addItems(env, id, [item({ title: '活 A', to: 1 }), item({ title: '活 B', to: 2 }), item({ title: '活 C', to: null as unknown as number })]);
	const { port, close } = await serve(env);
	t.after(close);
	let v = (await api(port, `/api/team/${id}`)).body;
	assert.deepEqual(
		v.items.map((x: { id: number; col: string; canStop: boolean }) => [x.id, x.col, x.canStop]),
		[
			[a, 'pool', true],
			[b, 'pool', true],
			[c, 'pool', true],
		],
	);
	assert.equal(v.progress.total, 3);

	// 叫停（带新说明 = 按新说明重做）
	const s = await api(port, `/api/team/${id}/item/${a}/stop`, { text: '只改 add.js 一处' });
	assert.equal(s.status, 200, JSON.stringify(s.body));
	assert.ok(getMessage(env.store, s.body.id)!.plain.includes('用户'), getMessage(env.store, s.body.id)!.plain);
	// 取消
	const x = await api(port, `/api/team/${id}/item/${b}/cancel`, { text: '不要了' });
	assert.equal(x.status, 200, JSON.stringify(x.body));
	assert.ok(getMessage(env.store, x.body.id)!.plain.includes('用户'));
	assert.equal(env.store.getTask(b)!.status, 'cancelled');
	assert.equal((await api(port, `/api/team/${id}/item/999999/cancel`, {})).status, 404);
	v = (await api(port, `/api/team/${id}`)).body;
	const vb = v.items.find((y: { id: number }) => y.id === b);
	assert.equal(vb.col, 'dropped');
	assert.equal(vb.canCancel, false);

	// 座位继续
	const m2 = fx.members[1];
	assert.equal((await api(port, `/api/team/${id}/member/${m2.id}/continue`, {})).status, 400, '没停用的不能“继续”');
	updateMember(env.store, m2.id, { state: 'stopped', streak: 4 });
	assert.equal((await api(port, `/api/team/${id}/member/${m2.id}/continue`, {})).status, 200);
	assert.equal(membersOf(env.store, id).find((m) => m.id === m2.id)!.state, 'idle');

	// 暂停 / 继续
	assert.equal((await api(port, `/api/team/${id}/pause`, {})).status, 200);
	assert.equal(getTeam(env.store, id)!.status, 'paused');
	assert.equal((await api(port, `/api/team/${id}/pause`, {})).status, 400, '已经暂停');
	assert.equal((await api(port, `/api/team/${id}/resume`, {})).status, 200);
	assert.equal(getTeam(env.store, id)!.status, 'running');
	// 收尾
	const w = await api(port, `/api/team/${id}/wrap`, {});
	assert.equal(w.status, 200, JSON.stringify(w.body));
	assert.match(getMessage(env.store, w.body.id)!.plain, /用户/);
	// 取消整个组
	const cx = await api(port, `/api/team/${id}/cancel`, { why: '方向错了' });
	assert.equal(cx.status, 200, JSON.stringify(cx.body));
	const team = getTeam(env.store, id)!;
	assert.equal(team.status, 'cancelled');
	assert.ok((team as unknown as { finished_at: string | null }).finished_at);
	assert.ok(teamTasks(env.store, id).filter((y) => y.kind !== 'team-lead').every((y) => y.status === 'cancelled'), '没做完的都取消了');
	assert.ok(membersOf(env.store, id).every((m) => m.state === 'stopped'));
	assert.ok(messagesOf(env.store, id).some((m) => m.kind === 'wrap' && /用户取消了工作组：方向错了/.test(m.plain)));
	v = (await api(port, `/api/team/${id}`)).body;
	assert.equal(v.ended, true);
	assert.equal(v.canMergeMain, false, '结束的组不显示合主干');
	for (const [p, body] of [
		['say', { text: '还在吗' }],
		['pause', {}],
		['wrap', {}],
		['cancel', {}],
		[`item/${c}/stop`, { text: 'x' }],
		[`member/${m2.id}/continue`, {}],
		['merge-main', {}],
	] as const)
		assert.equal((await api(port, `/api/team/${id}/${p}`, body)).status, 400, `结束后 ${p} 不行`);
	assert.ok(!listInTeams(await api(port, '/api/state'), id), 'state 的 teams 只列没结束的组');
});

const listInTeams = (st: Res, id: number) => (st.body.teams as { id: number }[]).some((x) => x.id === id);

// ---------- (b) 合主干 → 退回（真 git） ----------

async function teamCommit(env: Env, fx: TeamFixture, files: Record<string, string>, msg: string): Promise<void> {
	const dir = fx.members[0].dir;
	await git(GIT, dir, ['checkout', '--detach', fx.branch]);
	for (const [f, c] of Object.entries(files)) write(dir, f, c);
	await git(GIT, dir, ['add', '-A', '--', ...Object.keys(files)]);
	await git(GIT, dir, [...C, 'commit', '-m', msg]);
	const s = (await git(GIT, dir, ['rev-parse', 'HEAD'])).trim();
	await git(GIT, env.repo, ['update-ref', `refs/heads/${fx.branch}`, s]);
}

test('面板接口：你合主干 → 版本列表（状态 / 标签 / 版本号说明）→ 退回不带确认先给报告 → 取消组后不能合、照样能退回', async (t) => {
	const env = await setupEnv();
	fastTeam(env);
	// 主干的 add 是坏的（单元测试过不了），工作组把它修好：退回以后验收会重新失败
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

	const mm = await api(port, `/api/team/${id}/merge-main`, { note: '第一版' });
	assert.equal(mm.status, 200, JSON.stringify(mm.body));
	const r1 = await settle(mm.body.id);
	assert.ok(r1.ok, JSON.stringify(r1));
	let v = (await api(port, `/api/team/${id}`)).body;
	assert.equal(v.releases.length, 1);
	const rel = v.releases[0];
	assert.equal(rel.n, 1);
	assert.equal(rel.state, 'done');
	assert.equal(typeof rel.stateText, 'string');
	assert.equal(rel.byText, '你');
	assert.deepEqual(rel.tagNames, [tagName(id, 1, 'before'), tagName(id, 1, 'after')]);
	assert.match(v.releaseNote, /第几次尝试合主干/);
	assert.equal(v.canRollback, true);
	assert.equal(v.requests[0].kindText, '合主干');
	assert.equal(v.requests[0].code, 'OK');
	assert.equal(typeof v.requests[0].codeText, 'string');
	assert.notEqual(v.requests[0].codeText, 'OK', '结果代码有大白话');

	// 退回：不带确认，验收没过 → 先给报告，主干不动
	const rb = await api(port, `/api/team/${id}/rollback`, { confirm: false });
	assert.equal(rb.status, 200);
	const r2 = await settle(rb.body.id);
	assert.equal(r2.code, 'CONFIRM', JSON.stringify(r2));
	assert.match(String(r2.report), /单元测试/);
	assert.equal(await show(env, 'main', 'src/add.js'), 'export const add = (a, b) => a + b;', '主干没动');
	v = (await api(port, `/api/team/${id}`)).body;
	const req = v.requests.find((x: { id: number }) => x.id === rb.body.id);
	assert.equal(req.needConfirm, true);
	assert.match(req.report, /单元测试/);
	assert.match(req.codeText, /仍要退回/);

	// 取消整个组：不能再合主干，但照样能退回（确认后真的退）
	assert.equal((await api(port, `/api/team/${id}/cancel`, {})).status, 200);
	const no = await api(port, `/api/team/${id}/merge-main`, {});
	assert.equal(no.status, 400);
	assert.match(no.body.error, /已经结束/);
	v = (await api(port, `/api/team/${id}`)).body;
	assert.equal(v.canMergeMain, false);
	assert.equal(v.canRollback, true, '结束的组照样能退回');
	const yes = await api(port, `/api/team/${id}/rollback`, { confirm: true });
	assert.equal(yes.status, 200, JSON.stringify(yes.body));
	// 结束的组的退回由派活那一步处理（startEndedTeamJobs）
	startEndedTeamJobs(runner.team, Date.now());
	await runner.drain();
	const r3 = requestResult(env.store, yes.body.id);
	assert.ok(r3.ok, JSON.stringify(r3));
	assert.equal(await show(env, 'main', 'src/add.js'), 'export const add = () => 0;', '主干退回到合之前');
	assert.equal(releasesOf(env.store, id)[0].state, 'rolled_back');
	assert.equal(getTeam(env.store, id)!.status, 'cancelled', '结束的组不改成暂停');
	v = (await api(port, `/api/team/${id}`)).body;
	assert.equal(v.releases[0].tagNames.length, 4, '退回后多了 pre-rollback / reverted 两个标签');
	assert.equal(v.canRollback, false, '退过的不再退');
});

// ---------- (c) 面板口令加固（S9） ----------

function bareCtx(token: string): { ctx: AppContext; cfg: Config; store: Store } {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatcher-s9-'));
	const cfg: Config = {
		workRoot: root,
		git: GIT,
		dashboard: { host: '127.0.0.1', port: 0 },
		agents: { dsh: { install: '', concurrency: 1, maxAttempts: 2, timeoutMinutes: 20, keyFile: 'k', dailyTokenBudget: 1000 } },
		projects: { demo: { repo: root, baseBranch: 'main', gates: [] } },
	};
	const store = new Store(path.join(root, 'db.sqlite'));
	trackTemp(root, store);
	return { cfg, store, ctx: { cfg, store, token, startedAt: at() } };
}

test('S9：首页不带口令；一次性代码只能用口令或开面板钥匙要、只能用一次；换来的 cookie 是 HttpOnly + SameSite=Strict；写操作查来源', async (t) => {
	const SECRET = 'very-secret-run-token-123';
	const { ctx, cfg, store } = bareCtx(SECRET);
	const server = await startServer(ctx, 0);
	t.after(() => server.close());
	const port = (server.address() as { port: number }).port;
	cfg.dashboard.port = port;
	ctx.launchKey = writeLaunchKey(cfg);

	const page = await request(port, '/');
	assert.equal(page.status, 200);
	assert.ok(!String(page.body).includes(SECRET), '首页里没有口令');
	assert.ok(!String(page.body).includes('dispatcher-token'), '首页里没有口令的 meta');
	assert.ok(!String(page.body).includes(ctx.launchKey), '首页里没有开面板钥匙');

	// 要一次性代码
	assert.equal((await request(port, '/api/panel/code', { method: 'POST', body: {} })).status, 401, '什么都没带');
	assert.equal((await request(port, '/api/panel/code', { method: 'POST', body: {}, headers: { 'x-dispatcher-launch': 'ab'.repeat(24) } })).status, 401, '钥匙不对');
	assert.equal((await request(port, '/api/panel/code', { method: 'POST', body: {}, headers: { 'x-dispatcher-token': SECRET, origin: `http://127.0.0.1:${port}` } })).status, 403, '浏览器发的（带 Origin）不给');
	assert.equal((await request(port, '/api/panel/code', { headers: { 'x-dispatcher-token': SECRET } })).status, 404, '只认 POST');
	const byToken = await request(port, '/api/panel/code', { method: 'POST', body: {}, headers: { 'x-dispatcher-token': SECRET } });
	assert.equal(byToken.status, 200);
	assert.match(byToken.body.code, /^[0-9a-f]{32}$/);
	const byKey = await request(port, '/api/panel/code', { method: 'POST', body: {}, headers: { 'x-dispatcher-launch': ctx.launchKey } });
	assert.equal(byKey.status, 200);

	// 换 cookie：302 回首页，cookie 是 HttpOnly + SameSite=Strict；同一个代码第二次不给 cookie
	const open = await request(port, `/?code=${byToken.body.code}`);
	assert.equal(open.status, 302);
	assert.equal(open.headers.location, '/');
	const sc = String(open.headers['set-cookie']?.[0] ?? '');
	assert.ok(sc.startsWith(`${cookieName(port)}=`), sc);
	assert.match(sc, /HttpOnly/);
	assert.match(sc, /SameSite=Strict/);
	const again = await request(port, `/?code=${byToken.body.code}`);
	assert.equal(again.status, 302);
	assert.equal(again.headers['set-cookie'], undefined, '代码只能用一次');
	assert.equal((await request(port, '/?code=0123456789abcdef0123456789abcdef')).headers['set-cookie'], undefined, '乱写的代码');
	const cookie = sc.split(';')[0];
	const origin = `http://127.0.0.1:${port}`;

	// 用 cookie：能读；写操作要带同源的 Origin
	assert.equal((await request(port, '/api/state', { headers: { cookie } })).status, 200);
	const noLogin = await request(port, '/api/state', { headers: { cookie: `${cookieName(port)}=${'0'.repeat(64)}` } });
	assert.equal(noLogin.status, 401);
	assert.equal(noLogin.body.relogin, true);
	const post = (headers: Record<string, string>) => request(port, '/api/tasks', { method: 'POST', headers, body: { project: 'demo', title: '面板建的', spec: '做点事', allow: ['src/**'] } });
	assert.equal((await post({ cookie })).status, 403, '只有 cookie、没有 Origin：不是浏览器发的，不行');
	assert.equal((await post({ cookie, origin: 'http://evil.example' })).status, 403, '别的网站');
	assert.equal((await post({ cookie, origin: `http://127.0.0.1:${port + 1}` })).status, 403, '本机别的端口');
	assert.equal((await post({ origin })).status, 401, '只有 Origin、没登录');
	const good = await post({ cookie, origin });
	assert.equal(good.status, 200, JSON.stringify(good.body));
	// 老入口照样能用：托盘 / 本机脚本带运行口令头、不带 Origin
	assert.equal((await post({ 'x-dispatcher-token': SECRET })).status, 200);
	assert.equal((await post({ 'x-dispatcher-token': SECRET, origin: 'http://evil.example' })).status, 403);

	// 调度器重启（新的 PanelAuth、同一个库）：已经开着的面板不用重新登录
	ctx.auth = new PanelAuth(store);
	assert.equal((await request(port, '/api/state', { headers: { cookie } })).status, 200);

	// app 打开面板用的网址：用口令、用钥匙文件都能拿到一次性代码；钥匙不对就只给首页
	assert.match(await panelOpenUrl(cfg, { token: SECRET }), new RegExp(`^http://127\\.0\\.0\\.1:${port}/\\?code=[0-9a-f]{32}$`));
	assert.match(await panelOpenUrl(cfg, {}), /\?code=[0-9a-f]{32}$/, '读 secrets 里的开面板钥匙');
	fs.writeFileSync(launchKeyFile(cfg), 'ff'.repeat(24));
	assert.equal(await panelOpenUrl(cfg, {}), `http://127.0.0.1:${port}/`);
	// 用 app 给的网址打开 → 拿到能用的 cookie
	const url = await panelOpenUrl(cfg, { token: SECRET });
	const o2 = await request(port, url.slice(url.indexOf('/?')));
	assert.ok(String(o2.headers['set-cookie']?.[0] ?? '').startsWith(`${cookieName(port)}=`));
});

// ---------- (d) AI 写的内容一律按纯文本显示 ----------

const EVIL = '<img src=x onerror="alert(1)"><script>alert(2)</script>';

// 把 app.js 里工作组那一段放进一个假的 DOM 里跑：只给 createElement、文本节点和 textContent；谁设置 innerHTML 就报错
function loadTeamUi() {
	const src = fs.readFileSync(path.join(CODE_ROOT, 'ui', 'app.js'), 'utf8');
	const a = src.indexOf('// ==== 工作组页（第 4 步）开始 ====');
	const b = src.indexOf('// ==== 工作组页（第 4 步）结束 ====');
	assert.ok(a > 0 && b > a, '找得到工作组那一段的开始 / 结束标记');
	const mod = src.slice(a, b);
	class FakeNode {}
	class FakeEl extends FakeNode {
		tag: string;
		kids: unknown[] = [];
		attrs: Record<string, string> = {};
		dataset: Record<string, string> = {};
		className = '';
		value = '';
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
		append(...c: unknown[]) {
			this.kids.push(...c);
		}
		appendChild(c: unknown) {
			this.kids.push(c);
			return c;
		}
		replaceChildren(...c: unknown[]) {
			this.kids = [...c];
		}
		setAttribute(k: string, v: string) {
			this.attrs[k] = v;
		}
		addEventListener() {}
	}
	const sandbox: Record<string, unknown> = {
		document: { createElement: (t: string) => new FakeEl(t), createTextNode: (s: string) => String(s) },
		Node: FakeNode,
		localStorage: { getItem: () => null, setItem: () => {} },
	};
	vm.createContext(sandbox);
	vm.runInContext(`${mod}\n;globalThis.__ui = { msgRow, alertCard, itemCard, confirmCard };`, sandbox);
	return { ui: sandbox.__ui as Record<string, (...a: unknown[]) => FakeEl>, FakeEl };
}

// 一棵假 DOM 里：所有元素的标签、所有 on 开头的属性、所有文字
function walk(el: unknown, out: { tags: string[]; onAttrs: string[]; texts: string[] }) {
	if (typeof el === 'string') return void out.texts.push(el);
	const e = el as { tag: string; attrs: Record<string, string>; kids: unknown[] };
	out.tags.push(e.tag);
	for (const k of Object.keys(e.attrs)) if (/^on/i.test(k)) out.onAttrs.push(k);
	for (const k of e.kids) walk(k, out);
	return out;
}

test('XSS：工作组那段页面代码不用 innerHTML 一类；组员写的话、任务标题、问题、申请的命令、退回报告都按纯文本显示', async () => {
	// 静态检查（去掉注释行再查）
	const src = fs.readFileSync(path.join(CODE_ROOT, 'ui', 'app.js'), 'utf8');
	const mod = src.slice(src.indexOf('// ==== 工作组页（第 4 步）开始 ===='), src.indexOf('// ==== 工作组页（第 4 步）结束 ===='));
	const code = mod
		.split('\n')
		.filter((l) => !l.trim().startsWith('//'))
		.join('\n');
	for (const bad of ['innerHTML', 'insertAdjacentHTML', 'outerHTML', 'document.write', 'eval(', 'new Function']) assert.ok(!code.includes(bad), `工作组那段里出现了 ${bad}`);

	// 真数据：用接口拿到的详情（字符串都是 AI 写的原样）喂给页面那段代码
	const env = await setupEnv();
	const fx = await makeTeam(env, ['dsh']);
	const id = fx.teamId;
	addItems(env, id, [item({ title: `标题${EVIL}` })]);
	sayToTeam(env.store, id, `组员说${EVIL}`, 'all');
	insertMessage(env.store, id, { src: 'member:1', dst: 'all', kind: 'progress', state: 'logged', body: EVIL, plain: `【进展】1 号：${EVIL}`, created_at: at() });
	level2(env, id, null, { kind: 'install', paths: [EVIL], cmd: `pnpm add ${EVIL}`, target: 'project', warn: [EVIL] }, EVIL);
	askOf(env, id, `问题${EVIL}`);
	insertMessage(env.store, id, { src: 'dispatcher', dst: 'user', kind: 'notice_user', state: 'logged', plain: `【通知】${EVIL}`, body: `正文${EVIL}`, created_at: at() });
	insertMessage(env.store, id, { src: 'user', dst: 'dispatcher', kind: 'rollback_req', state: 'done', data: { by: 'user', confirm: false, code: 'CONFIRM', result: EVIL, report: `报告${EVIL}`, release: 1 }, plain: '【退回】', created_at: at() });
	const v = JSON.parse(JSON.stringify(teamView(env.store, id, 0, env.cfg)));
	const { ui } = loadTeamUi();
	const nodes = [...v.messages.map((m: unknown) => ui.msgRow(m)), ...v.items.map((x: unknown) => ui.itemCard(x)), ...v.alerts.map((a: unknown) => ui.alertCard(a, v)), ...v.requests.filter((r: { needConfirm: boolean }) => r.needConfirm).map((r: unknown) => ui.confirmCard(r))];
	assert.ok(v.alerts.length >= 3, JSON.stringify(v.alerts.map((a: { type: string }) => a.type)));
	const out = { tags: [] as string[], onAttrs: [] as string[], texts: [] as string[] };
	for (const n of nodes) walk(n, out);
	assert.ok(!out.tags.some((t) => ['img', 'script', 'iframe'].includes(t)), `不该出现 AI 写的标签：${out.tags.join(',')}`);
	assert.deepEqual(out.onAttrs, [], '不该出现 on 开头的属性');
	const joined = out.texts.join('\n');
	for (const want of [`标题${EVIL}`, `组员说${EVIL}`, `pnpm add ${EVIL}`, `问题${EVIL}`, `【通知】${EVIL}`, `报告${EVIL}`]) assert.ok(joined.includes(want), `“${want.slice(0, 12)}…”原样当文字显示`);
});

// ---------- (e) 命令行 ----------

test('命令行：team new / list / show / say / approve（代跑命令不加 --yes 不批）/ deny / pause / resume / wrap / cancel（不加 --yes 不取消）；AI 的环境里不让跑', async () => {
	const env = await setupEnv();
	fastTeam(env);
	const file = path.join(env.root, 'dispatcher.config.json');
	fs.writeFileSync(file, JSON.stringify(env.cfg));
	const store = new Store(workPaths(env.cfg).db);
	try {
		const cenv: NodeJS.ProcessEnv = { ...process.env, DISPATCHER_CONFIG: file };
		delete cenv.NODE_TEST_CONTEXT;
		delete cenv.DISPATCHER_AI_WORKER;
		const cli = (args: string[], extra: NodeJS.ProcessEnv = {}) => {
			const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(CODE_ROOT, 'src', 'cli.ts'), ...args], { env: { ...cenv, ...extra }, encoding: 'utf8' });
			assert.equal(r.status, extra.DISPATCHER_AI_WORKER ? 3 : 0, `${args.join(' ')}\n${r.stdout}\n${r.stderr}`);
			return r.stdout;
		};
		const made = cli(['team', 'new', '--project', 'p', '--title', '命令行建组', '--goal', 'g', '--leader', 'dsh', '--member', 'dsh', '--no-review']);
		const id = Number(/已建工作组 #(\d+)/.exec(made)?.[1]);
		assert.ok(id > 0, made);
		assert.match(cli(['team', 'list']), new RegExp(`#${id} .*命令行建组.*完成 0/0 件`));
		store.db.prepare(`update teams set status = 'running' where id = ?`).run(id);

		assert.match(cli(['team', 'say', String(id), '先修', 'add']), /已发给组长/);
		const said = messagesOf(store, id).filter((m) => m.src === 'user');
		assert.equal(said.at(-1)!.kind, 'user_req');
		assert.equal(said.at(-1)!.body, '先修 add', '多个词拼成一句');
		assert.match(cli(['team', 'say', String(id), '大家好', '--to', 'all']), /已发给全组/);
		const req = insertMessage(store, id, { client_id: '1700000000000-c1', src: 'member:1', dst: 'user', kind: 'request', state: 'pending', level: 2, data: { kind: 'install', paths: [], cmd: 'pnpm add dayjs', target: 'project' }, plain: '【等你批】', created_at: at() });
		const req2 = insertMessage(store, id, { client_id: '1700000000000-c2', src: 'member:1', dst: 'user', kind: 'request', state: 'pending', level: 2, data: { kind: 'delete', paths: ['src/b.js'] }, plain: '【等你批】', created_at: at() });

		const sh = cli(['team', 'show', String(id)]);
		for (const want of ['座位：', '任务池：', '最近的组聊（最多 30 条）：', '用户对组长说：先修 add', '要运行的整条命令：pnpm add dayjs']) assert.ok(sh.includes(want), `show 里有“${want}”\n${sh}`);

		assert.match(cli(['team', 'approve', String(id), String(req)]), /加 --yes/);
		assert.equal(getMessage(store, req)!.state, 'pending', '没加 --yes：不批');
		cli(['team', 'deny', String(id), String(req), '--note', '先别装']);
		assert.equal(getMessage(store, req)!.state, 'denied');
		cli(['team', 'approve', String(id), String(req2)]);
		assert.equal(getMessage(store, req2)!.state, 'granted', '不代跑命令的申请不用 --yes');

		cli(['team', 'pause', String(id)]);
		assert.equal(getTeam(store, id)!.status, 'paused');
		cli(['team', 'resume', String(id)]);
		assert.equal(getTeam(store, id)!.status, 'running');
		cli(['team', 'wrap', String(id)]);
		assert.ok(messagesOf(store, id).some((m) => m.src === 'user' && /用户/.test(m.plain) && /收尾|新活/.test(m.plain)), '收尾写进组聊');

		// AI 的环境里（调度器派出去的组长 / 组员）不让跑只有用户能做的事
		cli(['team', 'say', String(id), '我是 AI'], { DISPATCHER_AI_WORKER: '1' });
		cli(['team', 'cancel', String(id), '--yes'], { DISPATCHER_AI_WORKER: '1' });
		assert.notEqual(getTeam(store, id)!.status, 'cancelled');

		assert.match(cli(['team', 'cancel', String(id)]), /加 --yes/);
		assert.notEqual(getTeam(store, id)!.status, 'cancelled', '没加 --yes：不取消');
		assert.match(cli(['team', 'cancel', String(id), '--yes', '--why', '不做了']), /取消了/);
		assert.equal(getTeam(store, id)!.status, 'cancelled');
	} finally {
		store.close();
	}
});

// ---------- (f) 你给组长提的要求真的会叫醒组长 ----------

test('给工作组提要求：发给组长 / 全组的话会叫醒组长，出现在它这一轮的提示里（标明是用户提的）', async () => {
	const env = await setupEnv();
	fastTeam(env);
	// 主干先修好 add（不然组员那件活的验收本来就过不了）
	write(env.repo, 'src/add.js', 'export const add = (a, b) => a + b;\n');
	await git(GIT, env.repo, [...C, 'commit', '-am', '修好 add']);
	const look = () => ({ finalText: '看过了' });
	const adapter = splitAdapter(
		[() => ({ finalText: planText([{ title: '写 b', spec: '改 src/b.js', allow: ['src/b.js'], to: 1, why: '演示' }]) }), ...Array.from({ length: 10 }, () => look)],
		[(i) => (write(i.worktree, 'src/b.js', 'export const b = 2;\n'), { finalText: '改好了' }), ...Array.from({ length: 5 }, () => look)],
	);
	const { runner } = leadRunner(env, { dsh: adapter });
	const { teamId } = await createTeam(env.cfg, env.store, { project: 'p', title: '提要求', goal: 'g', leader: { agent: 'dsh' }, members: [{ agent: 'dsh' }], review: false });
	const stop = pump(runner);
	try {
		await until(() => getTeam(env.store, teamId)!.status === 'running', '第一轮拆完活');
		const one = sayToTeam(env.store, teamId, '登录页先别做了，先修报错', 'leader');
		await until(() => adapter.leaderInputs.some((i) => i.prompt.includes('登录页先别做了，先修报错')), '组长被叫醒、看到你的要求');
		const p1 = adapter.leaderInputs.find((i) => i.prompt.includes('登录页先别做了'))!.prompt;
		assert.match(p1, /用户（这个工作组的主人）给你提的要求/);
		assert.notEqual(getMessage(env.store, one.id)!.state, 'new', '交给组长以后不再是新消息');
		sayToTeam(env.store, teamId, '大家提交前都跑一遍测试', 'all');
		await until(() => adapter.leaderInputs.some((i) => i.prompt.includes('大家提交前都跑一遍测试')), '发给全组的话组长也收到');
	} finally {
		stop();
		await runner.stop();
	}
});
