// 第 5 步：工作组预算（架构第 22 节）。80% 提醒一次；100% 不派新活、不叫醒组长、在跑的跑完；120% 立即叫停全部；
// 加预算后恢复；订阅类只按 token 算；接口和命令行加预算。
// 全部假代理（每轮报固定的美元 / token）、系统临时目录里新建的 git 仓库，不调用任何真实 AI、不碰真实仓库、不碰正式面板
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { CODE_ROOT, workPaths } from '../src/config.ts';
import { Store } from '../src/db.ts';
import { git } from '../src/git.ts';
import { PanelAuth } from '../src/panel-auth.ts';
import { Runner } from '../src/runner.ts';
import type { AppContext } from '../src/server.ts';
import { startServer } from '../src/server.ts';
import { teamBudgetApi, TeamApiError, teamTrayNotes, teamView } from '../src/team/api.ts';
import { addBudget, applyBudget, BUDGET_STOP_NOTE, BudgetError, budgetRatio, teamSpend } from '../src/team/budget.ts';
import { createTeam } from '../src/team/create.ts';
import { budgetTick } from '../src/team/leader.ts';
import { assignWork } from '../src/team/pool.ts';
import { getTeam, insertMessage, membersOf, messagesOf, openWake } from '../src/team/store.ts';
import { maybeWake } from '../src/team/wake.ts';
import type { Env, TeamFixture } from './team-helpers.ts';
import { GIT, makeHub, makeTeam, setupEnv, teamTask } from './team-helpers.ts';
import { roleAdapter } from './team-3b-helpers.ts';
import { fastTeam, noExec, pump, until } from './team-lead-helpers.ts';

const C = ['-c', 'user.name=t', '-c', 'user.email=t@t'];
const at = () => new Date().toISOString();
const write = (dir: string, rel: string, text: string) => {
	fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
	fs.writeFileSync(path.join(dir, rel), text);
};

async function fixMain(env: Env): Promise<void> {
	write(env.repo, 'src/add.js', 'export const add = (a, b) => a + b;\n');
	await git(GIT, env.repo, [...C, 'commit', '-am', '修好 add']);
}

// 直接记一轮花费（假装跑过一轮）
function spend(env: Env, taskId: number, f: { usd?: number; tokens?: number; paid?: boolean; live?: boolean }): number {
	const n = env.store.attemptsFor(taskId).length + 1;
	const id = env.store.addAttempt(taskId, n, 'dsh', path.join(env.root, `log-${taskId}-${n}.ndjson`), f.paid ?? true);
	const tok = f.tokens ?? 0;
	if (f.live) {
		env.store.db.prepare('update attempts set tokens_in = ?, tokens_out = 0 where id = ?').run(tok, id);
		return id;
	}
	env.store.finishAttempt(id, { outcome: 'completed', errorCode: null, tokensIn: tok, tokensOut: 0, tokensCacheRead: 0, tokensCacheWrite: 0, costUsd: f.usd ?? null, finalText: '完成' });
	return id;
}

const setBudget = (env: Env, id: number, usd: number | null, tokens: number | null = null) => env.store.db.prepare('update teams set budget_usd = ?, budget_tokens = ? where id = ?').run(usd, tokens, id);
const notices = (env: Env, id: number) => messagesOf(env.store, id).filter((m) => m.kind === 'notice_user' && m.data?.budget === true);

test('80% 提醒一次（组聊 + 托盘通知），再算不重复；面板上出现预算卡片（加 2 / 5 美元、收尾、暂停）', async () => {
	const env = await setupEnv();
	const fx = await makeTeam(env, ['dsh']);
	setBudget(env, fx.teamId, 1);
	const t = await teamTask(env, fx, fx.members[0], { status: 'pooled' });
	spend(env, t, { usd: 0.5, tokens: 1000 });
	assert.equal(applyBudget(env.store, fx.teamId, Date.now()), null, '50% 不提醒');
	assert.equal(notices(env, fx.teamId).length, 0);
	assert.equal(teamView(env.store, fx.teamId, 0, env.cfg).budget.card, null);
	spend(env, t, { usd: 0.35, tokens: 1000 });
	const c = applyBudget(env.store, fx.teamId, Date.now());
	assert.equal(c?.warned, true);
	assert.equal(c?.hold, 0, '80% 还照常派活');
	assert.equal(applyBudget(env.store, fx.teamId, Date.now()), null, '再算一次不重复提醒');
	const n = notices(env, fx.teamId);
	assert.equal(n.length, 1);
	assert.equal(n[0].data?.tray, '工作组预算快用完了');
	assert.match(n[0].plain, /用了预算的 85%/);
	assert.ok(messagesOf(env.store, fx.teamId).some((m) => m.kind === 'system' && m.dst === 'all' && /【预算】.*85%/.test(m.plain)), '组聊里也有');
	assert.ok(teamTrayNotes(env.store).some((x) => x.team === fx.teamId && /预算快用完了/.test(x.title)));
	const v = teamView(env.store, fx.teamId, 0, env.cfg);
	assert.equal(getTeam(env.store, fx.teamId)!.status, 'running');
	assert.equal(v.budget.pct, 85);
	assert.equal(v.budget.spentUsd, 0.85);
	assert.match(v.budget.text, /花到 0\.85 \/ 1\.00 美元/);
	assert.deepEqual(v.budget.card?.actions.map((a) => a.label), ['加 2 美元继续', '加 5 美元继续', '收尾', '暂停']);
});

test('100%（假代理每轮报固定美元）：不派新活，在跑的这一轮不被中断、跑完；加预算后恢复派活', async () => {
	const env = await setupEnv();
	fastTeam(env);
	await fixMain(env);
	const fx = await makeTeam(env, ['dsh', 'dsh']);
	setBudget(env, fx.teamId, 1);
	let releaseB: () => void = () => {};
	const gateB = new Promise<void>((r) => (releaseB = r));
	let bAborted: boolean | null = null;
	let bStarted = false;
	const dsh = roleAdapter(env, 'dsh', null, {
		一号: [(i) => (write(i.worktree, 'src/one.js', 'export const one = 1;\n'), { finalText: '写好了', costUsd: 1, usage: { tokensIn: 1000, tokensOut: 100, tokensCacheRead: 0, tokensCacheWrite: 0 } })],
		二号: [
			async (i) => {
				bStarted = true;
				await gateB;
				bAborted = i.signal.aborted;
				write(i.worktree, 'src/two.js', 'export const two = 2;\n');
				return { finalText: '写好了', costUsd: 0, usage: { tokensIn: 10, tokensOut: 1, tokensCacheRead: 0, tokensCacheWrite: 0 } };
			},
		],
		三号: [(i) => (write(i.worktree, 'src/three.js', 'export const three = 3;\n'), { finalText: '写好了', costUsd: 0.1 })],
	});
	const logs: string[] = [];
	const runner = new Runner({ cfg: env.cfg, store: env.store, adapters: { dsh }, log: (m) => logs.push(m), paidMode: () => true, teamOptions: { viewGapMs: 0, permExec: noExec } });
	const t1 = await teamTask(env, fx, fx.members[0], { title: '一号' });
	const t2 = await teamTask(env, fx, fx.members[1], { title: '二号' });
	const t3 = await teamTask(env, fx, fx.members[0], { title: '三号' });
	const task = (id: number) => env.store.getTask(id)!;
	const dbg = () => `\n${logs.slice(-20).join('\n')}\n${JSON.stringify([t1, t2, t3].map((id) => [id, task(id).status, task(id).attempts, task(id).reason]))}\n${JSON.stringify(getTeam(env.store, fx.teamId))}`;
	const stop = pump(runner);
	try {
		await until(() => bStarted && getTeam(env.store, fx.teamId)!.budget_hold === 1, `一号花到 100%${dbg()}`, 60_000);
		await until(() => !['running', 'gating', 'reviewing'].includes(task(t1).status), `一号这一轮走完${dbg()}`, 60_000);
		// 等几轮扫描：三号（还没开工）不被领走
		await new Promise((r) => setTimeout(r, 1500));
		assert.equal(task(t3).status, 'queued', `三号没被派出去${dbg()}`);
		assert.equal(task(t3).attempts, 0);
		assert.equal(getTeam(env.store, fx.teamId)!.status, 'budget');
		assert.match(getTeam(env.store, fx.teamId)!.reason ?? '', /预算用完了/);
		assert.equal(task(t2).status, 'running', '二号还在跑');
		assert.equal(task(t2).stop_note, null, '100% 不叫停在跑的');
		// 座位卡片写清是哪个上限挡住的
		const v = teamView(env.store, fx.teamId, 0, env.cfg);
		assert.ok(v.members.filter((m) => m.role === 'member').every((m) => m.limitText === '被挡住：工作组预算用完（不派新活）'), JSON.stringify(v.members.map((m) => m.limitText)));
		// 第 5 步修正：标题写明是哪一边（美元 / token）满了
		assert.equal(v.budget.card?.title, '美元预算（1.00 / 1.00 美元）用完了，不再派新活（在跑的让它跑完）');
		assert.ok(notices(env, fx.teamId).some((m) => m.data?.tray === '工作组预算用完了'));
		// 二号跑完：没被中断
		releaseB();
		await until(() => !['running', 'gating', 'reviewing'].includes(task(t2).status), `二号跑完${dbg()}`, 60_000);
		assert.equal(bAborted, false, '二号这一轮没被中止');
		assert.equal(task(t3).status, 'queued');
		// 加预算：恢复，三号开工
		const r = addBudget(env.store, fx.teamId, { usd: 2 });
		assert.match(r.text, /恢复派活/);
		assert.equal(getTeam(env.store, fx.teamId)!.status, 'running');
		assert.equal(getTeam(env.store, fx.teamId)!.budget_hold, 0);
		await until(() => task(t3).attempts > 0 && !['queued', 'running', 'gating', 'reviewing'].includes(task(t3).status), `三号做完${dbg()}`, 60_000);
	} finally {
		releaseB();
		stop();
		await runner.stop();
	}
	const s = teamSpend(env.store, fx.teamId);
	assert.equal(s.usd, 1.1);
	assert.ok(messagesOf(env.store, fx.teamId).some((m) => /【预算】加了预算/.test(m.plain) && /恢复派活/.test(m.plain)));
});

test('100% 不叫醒组长（加预算后照常叫醒）；任务池的活不派；120% 立即叫停：组员这一轮写上预算标记、组长这一轮中止', async () => {
	const env = await setupEnv();
	fastTeam(env);
	const { teamId, leaderTaskId } = await createTeam(env.cfg, env.store, { project: 'p', title: '预算', goal: 'g', leader: { agent: 'dsh' }, members: [{ agent: 'dsh' }], review: false });
	env.store.db.prepare(`update teams set status = 'running' where id = ?`).run(teamId);
	env.store.updateTask(leaderTaskId, { status: 'split' });
	setBudget(env, teamId, 1);
	const { hub, runner } = makeHub(env);
	const seat = membersOf(env.store, teamId).find((m) => m.role === 'member')!;
	const fx = { teamId, members: [seat] } as unknown as TeamFixture;
	const pooled = await teamTask(env, fx, seat, { title: '池里的', status: 'pooled' });
	env.store.db.prepare('update tasks set member_id = null where id = ?').run(pooled);
	spend(env, leaderTaskId, { usd: 1, tokens: 100 });
	budgetTick(hub, getTeam(env.store, teamId)!, Date.now());
	assert.equal(getTeam(env.store, teamId)!.budget_hold, 1);
	// 叫醒组长的急事：不叫醒
	insertMessage(env.store, teamId, { src: 'dispatcher', dst: 'leader', kind: 'error', state: 'new', plain: '【测试】急事', created_at: at() });
	maybeWake(hub, getTeam(env.store, teamId)!, Date.now() + 5000);
	assert.equal(env.store.getTask(leaderTaskId)!.status, 'split', '100% 不叫醒组长');
	assert.equal(openWake(env.store, teamId), null);
	// 任务池的活不派
	assignWork(runner);
	assert.equal(env.store.getTask(pooled)!.status, 'pooled', '100% 不派任务池里的活');
	// 一件在跑的组员活 + 组长这一轮在跑
	const running = await teamTask(env, fx, seat, { title: '在跑的', status: 'running' });
	const memberAbort = new AbortController();
	const leadAbort = new AbortController();
	runner.active.set(running, { agent: 'dsh', abort: memberAbort, done: Promise.resolve() });
	runner.active.set(leaderTaskId, { agent: 'dsh', abort: leadAbort, done: Promise.resolve() });
	budgetTick(hub, getTeam(env.store, teamId)!, Date.now());
	assert.equal(env.store.getTask(running)!.stop_note, null, '100% 在跑的不动');
	assert.equal(leadAbort.signal.aborted, false);
	// 正在跑的那一轮越花越多（实时 token 也算）：到 120% 立即叫停
	setBudget(env, teamId, 1, 10_000);
	spend(env, running, { tokens: 12_500, paid: false, live: true });
	assert.ok((budgetRatio(getTeam(env.store, teamId)!, teamSpend(env.store, teamId)) ?? 0) >= 1.2);
	budgetTick(hub, getTeam(env.store, teamId)!, Date.now());
	assert.equal(getTeam(env.store, teamId)!.budget_hold, 2);
	assert.equal(env.store.getTask(running)!.stop_note, BUDGET_STOP_NOTE, '组员这一轮写上预算标记（任务池那边会中止、放回排队）');
	assert.equal(leadAbort.signal.aborted, true, '组长这一轮中止');
	assert.ok(notices(env, teamId).some((m) => m.data?.tray === '工作组预算超了，已叫停'));
	// 放回排队后（attempts > 0）：120% 不领、加到 100% 以下才领；100% 时开过工的允许接着做
	env.store.db.prepare(`update tasks set status = 'queued', attempts = 1, stop_note = null where id = ?`).run(running);
	runner.active.clear();
	assert.equal(env.store.claimNextQueued('dsh'), null, '120% 不领');
	env.store.db.prepare('update teams set budget_hold = 1 where id = ?').run(teamId);
	const got = env.store.claimNextQueued('dsh');
	assert.equal(got?.id, running, '100% 时开过工的接着做');
	env.store.db.prepare(`update tasks set status = 'queued' where id = ?`).run(running);
	// 加预算：恢复，组长照常叫醒
	addBudget(env.store, teamId, { usd: 5, tokens: 100_000 });
	const team = getTeam(env.store, teamId)!;
	assert.equal(team.budget_hold, 0);
	assert.equal(team.status, 'running');
	maybeWake(hub, team, Date.now() + 5000);
	assert.equal(env.store.getTask(leaderTaskId)!.status, 'queued', '加预算后组长被叫醒');
});

test('订阅类只按 token 算：没按量付费的轮次美元不计；只设美元预算时订阅类花多少 token 都不挡；设了 token 预算按 token 挡', async () => {
	const env = await setupEnv();
	const fx = await makeTeam(env, ['dsh']);
	const t = await teamTask(env, fx, fx.members[0], { status: 'pooled' });
	spend(env, t, { usd: 5, tokens: 900_000, paid: false });
	setBudget(env, fx.teamId, 1);
	const s = teamSpend(env.store, fx.teamId);
	assert.equal(s.usd, 0, '订阅类的美元不计');
	assert.equal(s.tokens, 900_000);
	assert.equal(s.subTokens, 900_000);
	assert.equal(applyBudget(env.store, fx.teamId, Date.now()), null);
	assert.equal(getTeam(env.store, fx.teamId)!.budget_hold, 0, '只设美元预算：订阅类不挡');
	const v = teamView(env.store, fx.teamId, 0, env.cfg);
	assert.match(v.budget.note, /订阅.*只算 token/);
	const seat = v.members.find((m) => m.role === 'member')!;
	assert.equal(seat.spend.usd, 0);
	assert.match(String(seat.spendNote), /按 token 计/);
	// 设了 token 预算：按 token 挡
	setBudget(env, fx.teamId, 1, 800_000);
	const c = applyBudget(env.store, fx.teamId, Date.now());
	assert.equal(c?.hold, 1);
	assert.match(teamView(env.store, fx.teamId, 0, env.cfg).budget.text, /token 90 万 \/ 80 万/);
	// 被预算挡着时组被改回“在干活”（例如暂停后点了继续）：再算一次状态改回“预算用完”
	env.store.db.prepare(`update teams set status = 'running' where id = ?`).run(fx.teamId);
	applyBudget(env.store, fx.teamId, Date.now());
	assert.equal(getTeam(env.store, fx.teamId)!.status, 'budget');
	// 只加美元：token 预算按同样比例加（每 1 美元 80 万 token），不然加了美元也恢复不了
	const r = addBudget(env.store, fx.teamId, { usd: 1 });
	assert.equal(r.team.budget_tokens, 1_600_000);
	assert.equal(r.team.budget_hold, 0);
	assert.throws(() => addBudget(env.store, fx.teamId, { usd: 0 }), BudgetError);
	assert.throws(() => addBudget(env.store, fx.teamId, { usd: -1 }), BudgetError);
});

type Res = { status: number; body: any };
function post(port: number, p: string, body: unknown, headers: Record<string, string>): Promise<Res> {
	return new Promise((resolve, reject) => {
		const data = JSON.stringify(body);
		const req = http.request({ host: '127.0.0.1', port, path: p, method: 'POST', headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json', ...headers } }, (res) => {
			let s = '';
			res.setEncoding('utf8');
			res.on('data', (c) => (s += c));
			res.on('end', () => {
				let b: any = s;
				try {
					b = JSON.parse(s);
				} catch {}
				resolve({ status: res.statusCode ?? 0, body: b });
			});
		});
		req.on('error', reject);
		req.write(data);
		req.end();
	});
}

test('接口和命令行加预算：POST /api/team/:id/budget、team budget <编号> --add-usd 2；清理 / drop 分支接口不确认被拒；AI 的环境里命令行不让跑', async () => {
	const env = await setupEnv();
	const fx = await makeTeam(env, ['dsh']);
	setBudget(env, fx.teamId, 1);
	const t = await teamTask(env, fx, fx.members[0], { status: 'pooled' });
	spend(env, t, { usd: 1.1 });
	applyBudget(env.store, fx.teamId, Date.now());
	assert.equal(getTeam(env.store, fx.teamId)!.budget_hold, 1);
	const TOKEN = 'tok-budget';
	const recycled: string[] = [];
	const ctx: AppContext = { cfg: env.cfg, store: env.store, token: TOKEN, startedAt: at(), recycle: (d) => void recycled.push(d) };
	const server = await startServer(ctx, 0);
	const port = (server.address() as { port: number }).port;
	const H = { 'x-dispatcher-token': TOKEN };
	try {
		let r = await post(port, `/api/team/${fx.teamId}/budget`, { addUsd: 'abc' }, H);
		assert.equal(r.status, 400, JSON.stringify(r.body));
		r = await post(port, `/api/team/${fx.teamId}/budget`, { addUsd: 2 }, H);
		assert.equal(r.status, 200, JSON.stringify(r.body));
		assert.match(r.body.message, /加了预算/);
		assert.equal(r.body.budget.usd, 3);
		assert.equal(getTeam(env.store, fx.teamId)!.budget_hold, 0, '加完马上恢复');
		assert.equal((await post(port, '/api/team/999/budget', { addUsd: 2 }, H)).status, 404);
		// 没口令不行
		assert.equal((await post(port, `/api/team/${fx.teamId}/budget`, { addUsd: 2 }, {})).status, 401);
		// 清理：组没结束 → 400；结束了但没确认 → 400；确认 → 交给回收站函数
		assert.equal((await post(port, `/api/team/${fx.teamId}/cleanup`, { confirm: true }, H)).status, 400);
		env.store.db.prepare(`update teams set status = 'done' where id = ?`).run(fx.teamId);
		assert.equal((await post(port, `/api/team/${fx.teamId}/cleanup`, {}, H)).status, 400);
		assert.equal(recycled.length, 0);
		r = await post(port, `/api/team/${fx.teamId}/cleanup`, { confirm: true }, H);
		assert.equal(r.status, 200, JSON.stringify(r.body));
		assert.ok(recycled.length >= 2, '组长目录、隔间都交给了回收站函数');
		assert.equal((await post(port, `/api/team/${fx.teamId}/drops`, { branches: [`team/${fx.teamId}/drop-x`] }, H)).status, 400);
		// 结束的组不能再加预算
		assert.equal((await post(port, `/api/team/${fx.teamId}/budget`, { addUsd: 2 }, H)).status, 400);
	} finally {
		server.close();
	}
	assert.throws(() => teamBudgetApi(env.store, fx.teamId, { addUsd: 1 }), TeamApiError);

	// 命令行
	const env2 = await setupEnv();
	const file = path.join(env2.root, 'dispatcher.config.json');
	fs.writeFileSync(file, JSON.stringify(env2.cfg));
	const store = new Store(workPaths(env2.cfg).db);
	try {
		const fx2 = await makeTeam({ ...env2, store }, ['dsh']);
		store.db.prepare('update teams set budget_usd = 1 where id = ?').run(fx2.teamId);
		const cenv: NodeJS.ProcessEnv = { ...process.env, DISPATCHER_CONFIG: file };
		delete cenv.NODE_TEST_CONTEXT;
		delete cenv.DISPATCHER_AI_WORKER;
		const cli = (args: string[], extra: NodeJS.ProcessEnv = {}) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(CODE_ROOT, 'src', 'cli.ts'), ...args], { env: { ...cenv, ...extra }, encoding: 'utf8' });
		let r = cli(['team', 'budget', String(fx2.teamId)]);
		assert.equal(r.status, 0, r.stderr);
		assert.match(r.stdout, /花到 0\.00 \/ 1\.00 美元/);
		r = cli(['team', 'budget', String(fx2.teamId), '--add-usd', '2']);
		assert.equal(r.status, 0, r.stderr);
		assert.match(r.stdout, /加了预算/);
		assert.equal((store.db.prepare('select budget_usd from teams where id = ?').get(fx2.teamId) as { budget_usd: number }).budget_usd, 3);
		// AI 的环境里：加预算、清理、删 drop 分支、让面板重新登录都不让跑（退出码 3）
		for (const args of [['team', 'budget', String(fx2.teamId), '--add-usd', '2'], ['team', 'cleanup', String(fx2.teamId), '--yes'], ['team', 'drop-branches', String(fx2.teamId)], ['panel', 'logout-all']]) {
			const x = cli(args, { DISPATCHER_AI_WORKER: '1' });
			assert.equal(x.status, 3, `${args.join(' ')}\n${x.stdout}\n${x.stderr}`);
		}
		assert.equal((store.db.prepare('select budget_usd from teams where id = ?').get(fx2.teamId) as { budget_usd: number }).budget_usd, 3, 'AI 加不了');
		// 清理不加 --yes：只列出来，不动
		store.db.prepare(`update teams set status = 'done' where id = ?`).run(fx2.teamId);
		r = cli(['team', 'cleanup', String(fx2.teamId)]);
		assert.equal(r.status, 0, r.stderr);
		assert.match(r.stdout, /放进回收站/);
		assert.match(r.stdout, /--yes/);
		assert.ok(fs.existsSync(fx2.members[0].dir), '不加 --yes 什么都没动');
		// panel logout-all：清空面板登录记录
		const auth = new PanelAuth(store);
		const sess = auth.redeem(auth.issueCode());
		assert.ok(auth.valid(sess));
		r = cli(['panel', 'logout-all']);
		assert.equal(r.status, 0, r.stderr);
		assert.match(r.stdout, /清掉了 1 条面板登录记录/);
		assert.equal(auth.valid(sess), false, '已经开着的面板窗口要重新登录');
	} finally {
		store.close();
	}
});
