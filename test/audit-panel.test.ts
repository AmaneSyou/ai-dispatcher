// 第 5d 步第三段：面板 / 托盘 / 命令行 / 提示词（设计 K 节单元 12；E7、E8、E11、E13、E14 在面板上看到的部分；两个开关写进提示词）。
// 在临时目录起真的面板服务（端口由系统给），假代理走真审计，不调用任何真实 AI、不碰正式面板；临时目录测完删掉
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { addTask } from '../src/actions.ts';
import type { Adapter, AgentRunInput } from '../src/adapters/types.ts';
import type { AuditRecord } from '../src/audit-records.ts';
import { addRecord, recordsOfTask } from '../src/audit-records.ts';
import { auditTrayNotes } from '../src/audit-view.ts';
import { CAPS, switchNotes } from '../src/caps.ts';
import { CODE_ROOT, workPaths } from '../src/config.ts';
import { Store } from '../src/db.ts';
import { cookieName } from '../src/panel-auth.ts';
import { Runner } from '../src/runner.ts';
import type { AppContext } from '../src/server.ts';
import { startServer } from '../src/server.ts';
import { teamsBrief, teamView } from '../src/team/api.ts';
import { createTeam } from '../src/team/create.ts';
import { getTeam, insertMessage, membersOf, messagesOf, updateTeam } from '../src/team/store.ts';
import { maybeWake } from '../src/team/wake.ts';
import type { AuditStep, Env } from './team-helpers.ts';
import { auditingFake, drop, openWindow, readReply, runAuditStep, setupEnv, teamTask, trackTemp } from './team-helpers.ts';
import { fastTeam, leadRunner, step } from './team-lead-helpers.ts';
import { loadUi } from './team-ui-helpers.ts';

const iso = (ms: number) => new Date(ms).toISOString();
const GOOD = 'export const add = (a, b) => a + b;\n';
const fix = (i: { worktree: string }) => fs.writeFileSync(path.join(i.worktree, 'src', 'add.js'), GOOD);
const PUSH = 'git push origin main';
const push = { tool: 'shell', input: { command: PUSH } };
const TOKEN = 'tok-audit-panel';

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

// 起面板；login() 照面板的做法：用运行口令要一次性代码 → 换 cookie
async function serve(env: Env, runner?: Runner) {
	const ctx: AppContext = { cfg: env.cfg, store: env.store, token: TOKEN, startedAt: iso(Date.now()), runner };
	const server = await startServer(ctx, 0);
	const port = (server.address() as { port: number }).port;
	const tok = { 'x-dispatcher-token': TOKEN };
	const login = async (): Promise<string> => {
		const code = (await request(port, '/api/panel/code', { method: 'POST', body: {}, headers: tok })).body.code;
		const open = await request(port, `/?code=${code}`);
		const cookie = String(open.headers['set-cookie']?.[0] ?? '').split(';')[0];
		assert.ok(cookie.startsWith(`${cookieName(port)}=`), '拿到面板登录');
		return cookie;
	};
	const get = (p: string) => request(port, p, { headers: tok });
	return { port, tok, login, get, close: () => server.close() };
}

async function holdTask(steps: AuditStep[]) {
	const env = await setupEnv();
	const fake = auditingFake(steps);
	const id = env.store.createTask({ project: 'p', title: '实现 add', spec: '让测试通过', allow: ['src/**'], readonly: ['test/**'], agent: 'dsh', maxAttempts: 2 });
	const runner = new Runner({ cfg: env.cfg, store: env.store, adapters: { dsh: fake }, log: () => {}, team: false });
	await runner.drain();
	return { env, fake, id, runner };
}

test('单元 12 / E14 面板：普通任务等你放行——state 计数和托盘提醒、详情列表；放行只认面板登录（只带口令 403、cookie 没来源 403、cookie + 同源成功）', async (t) => {
	const x = await holdTask([{ calls: [push] }, { before: fix }]);
	const h = recordsOfTask(x.env.store, x.id).find((r) => r.action === 'hold') as AuditRecord;
	assert.equal(h.state, 'waiting');
	assert.equal(x.env.store.getTask(x.id)!.status, 'needs_human');
	const s = await serve(x.env, x.runner);
	t.after(s.close);

	// /api/state：等你放行 1 条；这件任务的摘要里有 hold；托盘提醒 A号#1，再拉一次还是同一个 key（不重复弹）
	const st = (await s.get('/api/state')).body;
	assert.equal(st.auditWaiting, 1);
	const brief = st.tasks.find((v: { id: number }) => v.id === x.id).audit;
	assert.equal(brief.hold.id, h.id);
	assert.equal(brief.hold.waitFor, 'user');
	assert.deepEqual(st.auditNotes.map((n: { key: string }) => n.key), [`A${h.id}#1`]);
	assert.ok(!st.auditNotes[0].body.includes(PUSH), '托盘气泡不放命令原文');
	assert.ok(st.caps.claude.web && st.caps.codex.web && st.caps.dsh.mcp && st.caps.gemini.mcp, '能力表给面板（12-05 起四家两项都有）');
	assert.deepEqual((await s.get('/api/state')).body.auditNotes.map((n: { key: string }) => n.key), [`A${h.id}#1`]);

	// 详情：卡片种类“等你”、能放行、命令原文在、标黄那段在
	const list = (await s.get(`/api/audit?task=${x.id}`)).body;
	const v = list.records.find((r: { id: number }) => r.id === h.id);
	assert.equal(v.kind, 'you');
	assert.match(v.cardTitle, /停下来等你放行/);
	assert.equal(v.approvable, true);
	assert.ok(v.fullText.includes(PUSH));
	assert.ok(v.marks.length > 0, '有标黄的那一段');
	assert.equal(list.groups.length, 1);
	assert.equal((await s.get('/api/audit?task=abc')).status, 400);

	// 只带运行口令（托盘 / 本机脚本 / AI 拿得到的）→ 403；记录照旧等着
	const byToken = await request(s.port, `/api/audit/${h.id}/allow`, { body: { note: 'x' }, headers: s.tok });
	assert.equal(byToken.status, 403);
	assert.match(byToken.body.error, /只能在面板上点/);
	assert.equal(recordsOfTask(x.env.store, x.id).find((r) => r.id === h.id)!.state, 'waiting');
	// 口令 + cookie 一起带也不认（按口令算）
	const cookie = await s.login();
	assert.equal((await request(s.port, `/api/audit/${h.id}/allow`, { body: {}, headers: { ...s.tok, cookie, origin: `http://127.0.0.1:${s.port}` } })).status, 403);
	// cookie 但没有 Origin（不是面板页面发的）→ 403
	assert.equal((await request(s.port, `/api/audit/${h.id}/allow`, { body: {}, headers: { cookie } })).status, 403);
	// cookie + 别的来源 → 403
	assert.equal((await request(s.port, `/api/audit/${h.id}/allow`, { body: {}, headers: { cookie, origin: 'http://evil.example' } })).status, 403);
	// cookie + 同源 → 放行
	const ok = await request(s.port, `/api/audit/${h.id}/allow`, { body: { note: '可以推' }, headers: { cookie, origin: `http://127.0.0.1:${s.port}` } });
	assert.equal(ok.status, 200, JSON.stringify(ok.body));
	assert.match(ok.body.message, /已放行/);
	assert.equal(recordsOfTask(x.env.store, x.id).find((r) => r.id === h.id)!.state, 'approved');
	assert.ok(['queued', 'running'].includes(x.env.store.getTask(x.id)!.status), '回到队列（可能已经开始跑了）');
	// 再点一次：不在等放行（400，不是 500）
	const again = await request(s.port, `/api/audit/${h.id}/deny`, { body: {}, headers: { cookie, origin: `http://127.0.0.1:${s.port}` } });
	assert.equal(again.status, 400);
	assert.match(again.body.error, /不在等放行/);
	await x.runner.drain();
	assert.equal(x.fake.inputs.length, 2);
	assert.ok(x.fake.inputs[1].sessionId, '同一个会话接着做');
	const after = (await s.get('/api/state')).body;
	assert.equal(after.auditWaiting, 0);
	assert.deepEqual(after.auditNotes, []);
});

test('单元 12：没有处理队列的面板不能放行（409）；“看过”接口只接越界提醒', async (t) => {
	const x = await holdTask([{ calls: [push] }]);
	const h = recordsOfTask(x.env.store, x.id).find((r) => r.action === 'hold') as AuditRecord;
	const s = await serve(x.env);
	t.after(s.close);
	const cookie = await s.login();
	const r = await request(s.port, `/api/audit/${h.id}/allow`, { body: {}, headers: { cookie, origin: `http://127.0.0.1:${s.port}` } });
	assert.equal(r.status, 409);
	const seen = await request(s.port, `/api/audit/${h.id}/seen`, { body: {}, headers: s.tok });
	assert.equal(seen.status, 400);
	assert.match(seen.body.error, /不是越界提醒/);
	assert.equal((await request(s.port, '/api/audit/99999/seen', { body: {}, headers: s.tok })).status, 404);
});

test('E13 面板：普通任务越界只提醒——详情里有越界提醒和调度器核对；“知道了”一次标完；组员没复查的不能单独标', async (t) => {
	const env = await setupEnv();
	const outside = path.join(env.root, '外面', 'x.txt');
	const fake = auditingFake([{ before: fix, calls: [{ tool: 'write', input: { file_path: outside, content: 'x' } }] }]);
	const id = env.store.createTask({ project: 'p', title: '实现 add', spec: '让测试通过', allow: ['src/**'], readonly: ['test/**'], agent: 'dsh', maxAttempts: 2 });
	const runner = new Runner({ cfg: env.cfg, store: env.store, adapters: { dsh: fake }, log: () => {}, team: false });
	await runner.drain();
	assert.ok(!['needs_human', 'failed'].includes(env.store.getTask(id)!.status), '越界不影响做完');
	const s = await serve(env, runner);
	t.after(s.close);
	const st = (await s.get('/api/state')).body;
	assert.equal(st.tasks.find((v: { id: number }) => v.id === id).audit.notes, 1);
	assert.equal(st.auditWaiting, 0);
	const recs = (await s.get(`/api/audit?task=${id}`)).body.records;
	assert.equal(recs.length, 1);
	assert.equal(recs[0].action, 'note');
	assert.equal(recs[0].kind, null);
	assert.ok(recs[0].checked, '有调度器核对');
	assert.match(String(recs[0].checked), /不存在|没被改|没改/, '核对结果写的是“没被改 / 不存在”（第 5d 步挑错 测试质量 14）');
	assert.equal(recs[0].stateText.length > 0, true);
	const seen = await request(s.port, '/api/audit/seen', { body: { task: id }, headers: s.tok });
	assert.equal(seen.status, 200);
	assert.match(seen.body.message, /1 条/);
	assert.equal(recordsOfTask(env.store, id)[0].state, 'seen');
	assert.equal((await s.get('/api/state')).body.tasks.find((v: { id: number }) => v.id === id).audit, null, '看过以后摘要里没有了');
	assert.equal((await request(s.port, '/api/audit/seen', { body: { task: 'x' }, headers: s.tok })).status, 400);
	// 组员的越界记录（组长还没复查）不能单独标看过
	const attemptId = env.store.addAttempt(id, 9, 'dsh', path.join(env.root, 'a.ndjson'), false);
	const m = addRecord(env.store, { taskId: id, attemptId, teamId: null, memberId: null, role: 'member', agent: 'dsh' }, 'shell', { level: 'block', rule: 'outside_write', tier: 'low', reason: 'x', action: 'note', detail: 'echo 1 > D:\\外面\\a.txt', key: 'a' }, iso(Date.now()));
	const no = await request(s.port, `/api/audit/${m.id}/seen`, { body: {}, headers: s.tok });
	assert.equal(no.status, 400);
	assert.match(no.body.error, /组长还没复查/);
});

test('托盘提醒节奏：新出现弹一次，2 小时后一次，之后每 24 小时一次；一轮越界 20 条提醒一次', async () => {
	const x = await holdTask([{ calls: [push] }]);
	const h = recordsOfTask(x.env.store, x.id).find((r) => r.action === 'hold') as AuditRecord;
	const H = 3600_000;
	const t0 = Date.now();
	const keys = (ms: number) => auditTrayNotes(x.env.store, ms).map((n) => n.key);
	assert.deepEqual(keys(t0), [`A${h.id}#1`]);
	assert.deepEqual(keys(t0 + H), [`A${h.id}#1`], '1 小时：不再弹');
	assert.deepEqual(keys(t0 + 2 * H + 1000), [`A${h.id}#2`], '2 小时：第二次');
	const t2 = t0 + 2 * H + 1000;
	assert.deepEqual(keys(t2 + 23 * H), [`A${h.id}#2`]);
	assert.deepEqual(keys(t2 + 24 * H + 1000), [`A${h.id}#3`], '之后每 24 小时');
	assert.match(auditTrayNotes(x.env.store, t2 + 24 * H + 2000)[0].title, /第 3 次提醒/);
	// 一轮里越界 20 条：多一条 N 开头的提醒；19 条没有
	const id2 = x.env.store.createTask({ project: 'p', title: '另一件', spec: 's', allow: ['src/**'], readonly: [], agent: 'dsh', maxAttempts: 2 });
	const attemptId = x.env.store.addAttempt(id2, 1, 'dsh', path.join(x.env.root, 'b.ndjson'), false);
	const add = (k: number) => addRecord(x.env.store, { taskId: id2, attemptId, teamId: null, memberId: null, role: 'task', agent: 'dsh' }, 'shell', { level: 'block', rule: 'outside_write', tier: 'low', reason: 'x', action: 'note', detail: `echo 1 > D:\\外面\\${k}.txt`, key: `k${k}` }, iso(Date.now()));
	for (let k = 0; k < 19; k++) add(k);
	assert.ok(!keys(Date.now()).includes(`N${attemptId}`));
	add(19);
	assert.ok(keys(Date.now()).includes(`N${attemptId}`));
	// 任务不再是“需要你处理”（例如被取消）：卡片和提醒都没有了
	x.env.store.updateTask(x.id, { status: 'cancelled' });
	assert.ok(!keys(t2 + 100 * H).some((k) => k.startsWith('A')));
});

test('单元 12：dispatch audit 只能列出——allow / deny 子命令不存在（退出码 1）；--task 写错报错；列出时提示去面板点', async () => {
	const env = await setupEnv();
	const file = path.join(env.root, 'dispatcher.config.json');
	fs.writeFileSync(file, JSON.stringify(env.cfg));
	const store = new Store(workPaths(env.cfg).db);
	trackTemp(env.root, store);
	const id = store.createTask({ project: 'p', title: '推代码', spec: 's', allow: ['src/**'], readonly: [], agent: 'dsh', maxAttempts: 2 });
	store.updateTask(id, { status: 'needs_human' });
	const attemptId = store.addAttempt(id, 1, 'dsh', path.join(env.root, 'c.ndjson'), false);
	const r = addRecord(store, { taskId: id, attemptId, teamId: null, memberId: null, role: 'task', agent: 'dsh' }, 'shell', { level: 'block', rule: 'git_blocked', tier: 'leader', reason: 'git push', action: 'hold', waitFor: 'user', detail: `${PUSH}\u001b[31m`, key: 'p' }, iso(Date.now()));
	store.db.prepare(`update audit_records set state = 'waiting' where id = ?`).run(r.id);
	const cenv = { ...process.env, DISPATCHER_CONFIG: file };
	delete cenv.NODE_TEST_CONTEXT;
	const cli = (args: string[]) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(CODE_ROOT, 'src', 'cli.ts'), ...args], { env: cenv, encoding: 'utf8' });
	for (const sub of ['allow', 'deny']) {
		const no = cli(['audit', sub, `A${r.id}`]);
		assert.equal(no.status, 1, no.stdout + no.stderr);
		assert.match(no.stdout, /只能列出记录/);
	}
	assert.equal(recordsOfTask(store, id)[0].state, 'waiting', '命令行动不了记录');
	const bad = cli(['audit', '--task', 'x']);
	assert.notEqual(bad.status, 0);
	const all = cli(['audit', '--task', String(id)]);
	assert.equal(all.status, 0, all.stderr);
	assert.match(all.stdout, new RegExp(`A${r.id}`));
	assert.ok(all.stdout.includes(PUSH));
	assert.ok(!all.stdout.includes('\u001b'), '控制字符去掉了');
	assert.match(all.stdout, /请在面板上点/);
	assert.match(cli(['help']).stdout, /audit/);
	// 普通任务的两个开关：命令行 add --net-read（默认不开）
	assert.equal(cli(['add', '--project', 'p', '--title', '查资料', '--spec', 's', '--net-read']).status, 0);
	assert.equal(cli(['add', '--project', 'p', '--title', '不查', '--spec', 's']).status, 0);
	const sw = Object.fromEntries(store.listTasks().map((v) => [v.title, [v.net_read, v.local_tools]]));
	assert.deepEqual(sw['查资料'], [1, 0]);
	assert.deepEqual(sw['不查'], [0, 0]);
});

// ---------- 工作组：组长 / 组员（照 team-audit-leader.test.ts 的搭法） ----------

function auditSplit(leader: AuditStep[], member: AuditStep[]): Adapter & { leaderInputs: AgentRunInput[]; memberInputs: AgentRunInput[] } {
	const leaderInputs: AgentRunInput[] = [];
	const memberInputs: AgentRunInput[] = [];
	return {
		name: 'dsh',
		leaderInputs,
		memberInputs,
		async run(input) {
			const isLeader = path.basename(input.worktree) === '组长';
			const list = isLeader ? leaderInputs : memberInputs;
			list.push(input);
			return runAuditStep((isLeader ? leader : member)[list.length - 1], input);
		},
	};
}

async function running(leader: AuditStep[], member: AuditStep[], o: { netRead?: boolean } = {}) {
	const env = await setupEnv();
	fastTeam(env);
	const fake = auditSplit(leader, member);
	const { runner } = leadRunner(env, { dsh: fake });
	const { teamId, leaderTaskId } = await createTeam(env.cfg, env.store, { project: 'p', title: '审计', goal: 'g', leader: { agent: 'dsh' }, members: [{ agent: 'dsh' }], netRead: o.netRead });
	updateTeam(env.store, teamId, { status: 'running' }, iso(Date.now()));
	env.store.updateTask(leaderTaskId, { status: 'split', plan_json: JSON.stringify({ summary: 's', items: [], created: true }) });
	const seats = membersOf(env.store, teamId);
	return { env, runner, fake, teamId, leaderTaskId, m1: seats.find((m) => m.idx === 1)!, lead: seats.find((m) => m.role === 'leader')! };
}
type X = Awaited<ReturnType<typeof running>>;

let seq = 0;
function leaderAudit(x: X, pos: string[], args: Record<string, unknown> = {}): { ok: boolean; code: string; text: string } {
	const cid = `1700000000000-p${String(++seq).padStart(3, '0')}`;
	openWindow(x.env, x.lead);
	drop(x.lead, cid, { cmd: 'audit', args: { pos, ...args } });
	x.runner.team.scanOnce();
	const r = readReply(x.lead, cid);
	assert.ok(r, '有回执');
	return r as unknown as { ok: boolean; code: string; text: string };
}

async function wakeLeader(x: X, text = '有个问题'): Promise<void> {
	insertMessage(x.env.store, x.teamId, { src: 'member:1', dst: 'leader', kind: 'ask', state: 'open', plain: `【提问】${text}`, body: text, created_at: iso(Date.now()) });
	maybeWake(x.runner.team, getTeam(x.env.store, x.teamId)!, Date.now());
	await step(x.runner);
}

const holdCards = (x: X) => (teamView(x.env.store, x.teamId, 0, x.env.cfg).alerts as { type: string; record?: any }[]).filter((a) => a.type === 'audit_hold');
const needsYou = (x: X) => teamsBrief(x.env.store).find((t) => t.id === x.teamId)!.needsYou;

test('E5 / E7 / E8 面板：组员高危等组长时没有你的卡片（只在越界记录里）；组长转给你 → “组长转给你的”卡片、顶栏多一件、托盘提醒；你在面板上放行', async (t) => {
	const member: AuditStep[] = [];
	const x = await running([], member);
	const secret = path.join(workPaths(x.env.cfg).secrets, 'key.txt');
	const id = await teamTask(x.env, { teamId: x.teamId } as never, x.m1);
	member.push({ calls: [{ tool: 'read', input: { file_path: secret } }] }, { before: fix });
	await x.runner.drain();
	const h = recordsOfTask(x.env.store, id).find((r) => r.action === 'hold') as AuditRecord;
	assert.equal(h.wait_for, 'leader');
	assert.equal(h.tier, 'user');
	const before = needsYou(x);
	assert.equal(holdCards(x).length, 0, '等组长的不出你的卡片');
	const grp = teamView(x.env.store, x.teamId, 0, x.env.cfg).auditGroups as { records: { id: number; kind: string }[] }[];
	assert.equal(grp.flatMap((g) => g.records).find((r) => r.id === h.id)!.kind, 'leader', '越界记录里能看到“在等组长”');
	assert.equal(auditTrayNotes(x.env.store).length, 0);

	// 组长拿不准：转给你
	assert.equal(leaderAudit(x, ['ask', `A${h.id}`], { why: '它要读钥匙，我拿不准' }).ok, true);
	const cards = holdCards(x);
	assert.equal(cards.length, 1);
	assert.equal(cards[0].record.kind, 'asked');
	assert.match(cards[0].record.cardTitle, /^组长转给你的：/);
	assert.equal(cards[0].record.reviewNote, '它要读钥匙，我拿不准');
	assert.match(cards[0].record.userOnlyWhy, /只能你自己决定/);
	assert.match(cards[0].record.leaderNote, /座位也不接新活/);
	assert.equal(needsYou(x), before + 1, '顶栏多一件');
	assert.equal(auditTrayNotes(x.env.store)[0].key, `A${h.id}#1`);
	assert.match(auditTrayNotes(x.env.store)[0].title, /组员有一条命令等你放行/);

	// E9 那条路（组长漏答被转给你、组长没写说明）：卡片叫“只有你能放行的”
	x.env.store.db.prepare('update audit_records set review_note = null where id = ?').run(h.id);
	assert.equal(holdCards(x)[0].record.kind, 'userOnly');
	assert.match(holdCards(x)[0].record.cardTitle, /^只有你能放行的：/);

	// 在面板上放行
	const s = await serve(x.env, x.runner);
	t.after(s.close);
	const cookie = await s.login();
	const ok = await request(s.port, `/api/audit/${h.id}/allow`, { body: { note: '可以读' }, headers: { cookie, origin: `http://127.0.0.1:${s.port}` } });
	assert.equal(ok.status, 200, JSON.stringify(ok.body));
	assert.equal(holdCards(x).length, 0);
	assert.ok(['queued', 'running'].includes(x.env.store.getTask(id)!.status), '回到队列（可能已经开始跑了）');
	assert.ok(messagesOf(x.env.store, x.teamId).some((m) => m.kind === 'audit_decided' && m.plain.includes(`A${h.id}`)));
});

test('E11 / E12 面板：组长高危 → 置顶是“组长的命令等你放行”卡片（不再出通用的“工作组停下了”）；面板上点“不行，让组长换个做法” → 工作组继续', async (t) => {
	const leader: AuditStep[] = [{ calls: [push] }];
	const x = await running(leader, []);
	await wakeLeader(x);
	const h = recordsOfTask(x.env.store, x.leaderTaskId).find((r) => r.action === 'hold') as AuditRecord;
	assert.equal(h.state, 'waiting');
	assert.equal(getTeam(x.env.store, x.teamId)!.status, 'needs_you');
	const alerts = teamView(x.env.store, x.teamId, 0, x.env.cfg).alerts as { type: string; record?: any }[];
	assert.equal(alerts[0].type, 'audit_hold', '放行卡片在最上面');
	assert.equal(alerts[0].record.kind, 'you');
	assert.match(alerts[0].record.cardTitle, /^组长的命令等你放行/);
	assert.match(alerts[0].record.leaderNote, /组长不会醒/);
	assert.ok(!alerts.some((a) => a.type === 'team'), '没有通用的“工作组停下了”卡片');
	assert.equal(needsYou(x), 1, '组长的只算一件（组停下了）');
	assert.match(auditTrayNotes(x.env.store)[0].title, /组长有一条命令等你放行/);
	const s = await serve(x.env, x.runner);
	t.after(s.close);
	assert.equal((await s.get('/api/state')).body.auditWaiting, 1);
	const cookie = await s.login();
	const r = await request(s.port, `/api/audit/${h.id}/deny`, { body: { note: '别推，换个做法', resume: true }, headers: { cookie, origin: `http://127.0.0.1:${s.port}` } });
	assert.equal(r.status, 200, JSON.stringify(r.body));
	assert.equal(getTeam(x.env.store, x.teamId)!.status, 'running');
	assert.equal(recordsOfTask(x.env.store, x.leaderTaskId).find((v) => v.id === h.id)!.state, 'denied');
	assert.equal(holdCards(x).length, 0);
	assert.ok(messagesOf(x.env.store, x.teamId).some((m) => m.kind === 'audit_no' && m.plain.includes(`A${h.id}`)));
});

test('两个开关写进提示词：组员 / 组长 / 普通任务按开关和这家能力写；做不到的那家写“没法交给你”；没开的写“不要联网”', async () => {
	const tools = [{ name: 'rea', label: 'REA 逆向分析', allow: ['analyze_function', 'list_strings'] } as never];
	const on = switchNotes({ netRead: true, localTools: true, agent: 'claude', tools }, 'member');
	assert.match(on, /^## 联网查资料 \/ 本机工具/);
	assert.match(on, /自带的联网搜索、读网页的工具/);
	assert.match(on, /不要在命令行里用 curl/);
	assert.doesNotMatch(on, /放行了也做不成/, 'Claude 的命令行能联网，不写“做不成”');
	assert.match(on, /mcp__rea__<下面的名字>/);
	assert.match(on, /仍要用 request 申请/);
	assert.match(on, /REA 逆向分析/);
	assert.match(on, /付费生图.*一律不允许/);
	// 12-05 实测后 Codex 两项都开放；能力表里没有的那家（这里用一个假名字）仍写“没法交给你”
	const none = switchNotes({ netRead: true, localTools: true, agent: 'no-such-agent', tools }, 'leader');
	assert.match(none, /没法把联网工具交给你这家/);
	assert.match(none, /没法把本机工具交给你这家/);
	assert.match(none, /notify 告诉用户/);
	const codex = switchNotes({ netRead: true, localTools: true, agent: 'codex', tools }, 'leader');
	assert.match(codex, /自带的联网搜索、读网页的工具/);
	assert.match(codex, /Codex 的命令行沙盒不让联网，放行了也做不成/);
	assert.match(codex, /REA 逆向分析/);
	// 12-05：DeepSeek 命令行 https 连不上；Gemini 的本机工具按 call_mcp_tool + ServerName / ToolName 写
	const dsh = switchNotes({ netRead: true, localTools: true, agent: 'dsh', tools }, 'member');
	assert.match(dsh, /https 连不上，放行了也做不成/);
	assert.match(dsh, /mcp__rea__<下面的名字>/);
	const gem = switchNotes({ netRead: true, localTools: true, agent: 'gemini', tools }, 'member');
	assert.match(gem, /用 call_mcp_tool，ServerName 写 rea，ToolName 写下面的名字）：analyze_function、list_strings/);
	assert.doesNotMatch(gem, /mcp__rea__/);
	assert.doesNotMatch(gem, /放行了也做不成/);
	const off = switchNotes({ netRead: false, localTools: false, agent: 'dsh', tools }, 'task');
	assert.match(off, /这个任务没开“联网查资料”：不要联网/);
	assert.match(off, /停下等用户决定/);
	assert.ok(!off.includes('本机工具，你可以'));
	assert.deepEqual(CAPS.codex, { web: true, mcp: true });

	// 组员（工作组开了联网）：提示词里有这一段；普通任务开了联网：也有；普通任务没开：没有
	const member: AuditStep[] = [];
	const x = await running([], member, { netRead: true });
	const id = await teamTask(x.env, { teamId: x.teamId } as never, x.m1);
	member.push({ before: fix });
	await x.runner.drain();
	assert.ok(x.env.store.getTask(id));
	assert.match(x.fake.memberInputs[0].prompt, /这个组开了“联网查资料”：查资料请用你自带的联网搜索/);
	assert.match(x.fake.memberInputs[0].prompt, /调度器会检查你的每条命令。写到工作区以外、改只读目录的，不会让你停下/);
	// 组长：组规里有审计那一节和开关那一段
	await wakeLeader(x);
	const lp = x.fake.leaderInputs[0].prompt;
	assert.match(lp, /## 调度器的安全检查（审计）/);
	assert.match(lp, /这个组开了“联网查资料”：查资料请用你自带的联网搜索/);
	assert.match(lp, /notify 告诉用户|访问本机地址/);

	const env = await setupEnv();
	const fake = auditingFake([{ before: fix }, { before: fix }]);
	const a = addTask(env.cfg, env.store, { project: 'p', title: '查资料', spec: '让测试通过', agent: 'dsh', allow: ['src/**'], netRead: true, noReview: true } as never);
	const b = addTask(env.cfg, env.store, { project: 'p', title: '不查', spec: '让测试通过', agent: 'dsh', allow: ['src/**'], noReview: true } as never);
	const runner = new Runner({ cfg: env.cfg, store: env.store, adapters: { dsh: fake }, log: () => {}, team: false });
	await runner.drain();
	const pa = fake.inputs.find((i) => i.taskId === a)!.prompt;
	const pb = fake.inputs.find((i) => i.taskId === b)!.prompt;
	assert.match(pa, /这个任务开了“联网查资料”：查资料请用你自带的联网搜索/);
	assert.match(pa, /查资料用下面“联网查资料 \/ 本机工具”里说的工具/);
	assert.ok(!pb.includes('## 联网查资料 / 本机工具'), '没开开关的普通任务不加这一段');
	assert.match(pb, /不要联网。/);
});

test('面板（假 DOM）：等放行卡片命令按纯文本显示；推荐“不行”时它排第一；不能放行只剩“不行”；组长的卡片有两个“不行”', () => {
	const { ui } = loadUi({ when: (s: string) => String(s), state: { caps: CAPS, localTools: [] } }, { audit: true });
	const base = {
		id: 7, ref: 'A7', role: 'task', who: '#3', attemptNo: 1, kind: 'you', tier: 'leader', cardTitle: '『x』停下来等你放行',
		fullText: '<img src=x onerror=alert(1)> git push', snippet: '', fullLen: 40, fullLines: 1, marks: ['git push'], plain: '推送代码', why: '会改远程仓库',
		afterAllow: '能做成', approvable: true, cantAllow: '', recommendDeny: false, escalationNote: '', aiText: '<b>不一定可信</b>', reviewNote: null, createdAt: iso(0), userOnlyWhy: '',
	};
	const texts = (el: any): string[] => (el && typeof el === 'object' ? [...(el.tag === 'button' ? [el.textContent] : []), ...el.kids.flatMap(texts)] : []);
	const card = ui.auditHoldCard(base);
	assert.ok(card.textContent.includes('<img src=x onerror=alert(1)>'), '原样作为文字');
	assert.deepEqual(texts(card), ['放行，接着做', '不行']);
	assert.deepEqual(texts(ui.auditHoldCard({ ...base, recommendDeny: true })), ['不行', '放行，接着做'], '推荐不行时排第一');
	const no = ui.auditHoldCard({ ...base, approvable: false, cantAllow: '付费生图' });
	assert.deepEqual(texts(no), ['不行']);
	assert.ok(no.textContent.includes('不能放行：付费生图'));
	const lead = ui.auditHoldCard({ ...base, role: 'leader', cardTitle: '组长的命令等你放行：『x』' });
	assert.deepEqual(texts(lead), ['放行，接着做', '不行，让组长换个做法（工作组继续）', '不行，工作组先停着']);
	// 任务详情：等你放行的出卡片；越界提醒出黄框、有“知道了”
	const box = ui.taskAuditBox({ id: 3, status: 'needs_human' }, { records: [{ ...base, state: 'waiting', waitFor: 'user', action: 'hold' }, { ...base, id: 8, ref: 'A8', action: 'note', state: 'new', kind: null, stateText: '没看过', repeat: 1, checked: '那个文件真的被改了', plain: '写到工作区以外' }] });
	assert.ok(box.textContent.includes('越界提醒 1 条'));
	assert.ok(box.textContent.includes('调度器核对：那个文件真的被改了'));
	assert.ok(texts(box).includes('知道了'));
	assert.equal(ui.switchesText({ netRead: true, localTools: false, seats: [{ role: 'member', idx: 2, web: false }] }), '联网查资料 开（2 号那家开了也没用） · 本机工具 关');
	// 12-05 实测后四家都能联网、都能挂本机工具：不再有“开了也没用”的
	assert.doesNotMatch(ui.capsWho('web'), /开了也没用/);
	assert.doesNotMatch(ui.capsWho('mcp'), /开了也没用/);
});

// 反向验证 10 补的测试：D.0 要在所有收场分支之前处理（适配器把这一轮报成超时 / 被中止时，停下等放行的命令照样要交给你）
test('E15（补）D.0：这一轮有命令停下等放行，但适配器报的是超时 / 被中止：照样停在“需要你处理”等你放行，不按超时重试', async () => {
	for (const outcome of ['timeout', 'cancelled'] as const) {
		const env = await setupEnv();
		const inputs: AgentRunInput[] = [];
		const fake: Adapter = {
			name: 'dsh',
			async run(input) {
				inputs.push(input);
				const r = await runAuditStep({ calls: [push] }, input);
				r.outcome = outcome;
				return r;
			},
		};
		const id = env.store.createTask({ project: 'p', title: '实现 add', spec: '让测试通过', allow: ['src/**'], readonly: ['test/**'], agent: 'dsh', maxAttempts: 2 });
		const runner = new Runner({ cfg: env.cfg, store: env.store, adapters: { dsh: fake }, log: () => {}, team: false });
		await runner.drain();
		const h = recordsOfTask(env.store, id).find((r) => r.action === 'hold') as AuditRecord;
		assert.equal(h.state, 'waiting', outcome);
		const t = env.store.getTask(id)!;
		assert.equal(t.status, 'needs_human', outcome);
		assert.equal(t.stage_attempts, 0, `${outcome}：停下等放行不算一轮`);
		assert.equal(inputs.length, 1, `${outcome}：没有自己接着重试`);
	}
});
