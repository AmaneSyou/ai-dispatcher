// 第 3b 步：组长命令 change / stop / cancel / member / rule / diff / wrap / notify / remerge，
// 额度意识（派活前、做完后查额度；做到一半额度用完 → [未完成] 提交、改派、别人接手做完）和对应的重启恢复。
// 全部假代理、系统临时目录里新建的 git 仓库，不调用任何真实 AI、不碰真实仓库
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import type { AgentRunInput } from '../src/adapters/types.ts';
import { git } from '../src/git.ts';
import { startServer } from '../src/server.ts';
import { remergeAsUser } from '../src/team/api.ts';
import { liveClaims } from '../src/team/claims.ts';
import type { PoolItem } from '../src/team/create.ts';
import { createTeam, insertPoolItems } from '../src/team/create.ts';
import { hivePaths } from '../src/team/dirs.ts';
import { assignWork, reassignItem } from '../src/team/pool.ts';
import { recoverTeams } from '../src/team/recover.ts';
import type { MemberRow } from '../src/team/store.ts';
import { getMember, getTeam, insertMessage, issuesOf, membersOf, messagesOf, openIssue, setMessageState, teamTasks, tx, updateMember } from '../src/team/store.ts';
import type { QuotaSource } from '../src/team/views.ts';
import { roleAdapter } from './team-3b-helpers.ts';
import type { Env, HiveRun } from './team-helpers.ts';
import { beat, fakeAdapter, GIT, openWindow, runHive, setupEnv } from './team-helpers.ts';
import { draft, fastTeam, leadRunner, planText, pump, until } from './team-lead-helpers.ts';

const C = ['-c', 'user.name=t', '-c', 'user.email=t@t'];
const at = () => new Date().toISOString();
const write = (dir: string, rel: string, text: string) => {
	fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
	fs.writeFileSync(path.join(dir, rel), text);
};
const show = (env: Env, ref: string, file: string) => git(GIT, env.repo, ['show', `${ref}:${file}`]).then((s) => s.trim(), () => '');
const branchSha = (env: Env, name: string) => git(GIT, env.repo, ['rev-parse', '-q', '--verify', `refs/heads/${name}`]).then((s) => s.trim(), () => '');
const curBranch = (dir: string) => git(GIT, dir, ['symbolic-ref', '--quiet', '--short', 'HEAD']).then((s) => s.trim(), () => '');
const subjects = (env: Env, ref: string) => git(GIT, env.repo, ['log', '--format=%s', ref]).then((s) => s.split('\n').map((x) => x.trim()).filter(Boolean));

async function fixMain(env: Env): Promise<void> {
	write(env.repo, 'src/add.js', 'export const add = (a, b) => a + b;\n');
	await git(GIT, env.repo, [...C, 'commit', '-am', '修好 add']);
}

const item = (over: Partial<PoolItem> = {}): PoolItem => ({ title: '一件活', spec: 's', allow: ['src/**'], to: 1, agent: null, model: null, effort: null, depends_on: [], why: '', first: false, ...over });
const addItems = (env: Env, teamId: number, items: PoolItem[]) => tx(env.store, () => insertPoolItems(env.cfg, env.store, getTeam(env.store, teamId)!, items, 'leader', at()));
const poke = (env: Env, teamId: number, text = '【测试】请看一下') => insertMessage(env.store, teamId, { src: 'dispatcher', dst: 'leader', kind: 'error', state: 'new', plain: text, created_at: at() });

// 这一轮一直等到被中止（组长叫停 / 取消），最多 40 秒
const waitAbort = (i: AgentRunInput) =>
	new Promise<void>((resolve) => {
		if (i.signal.aborted) return resolve();
		const t = setTimeout(resolve, 40_000);
		i.signal.addEventListener(
			'abort',
			() => {
				clearTimeout(t);
				resolve();
			},
			{ once: true },
		);
	});

// 收件箱（含已读）里所有推送的内容
function inboxText(m: MemberRow): string {
	const h = hivePaths(m.dir);
	const out: string[] = [];
	for (const d of [h.inbox, h.inboxRead]) {
		if (!fs.existsSync(d)) continue;
		for (const f of fs.readdirSync(d)) if (f.endsWith('.json')) out.push(fs.readFileSync(path.join(d, f), 'utf8'));
	}
	return out.join('\n');
}

test('端到端：组长 change（没开工的换说明、在做的推给做的人）/ stop（这一轮马上停，同一会话按新说明返工）/ cancel（在做的停下，半成品另存 drop 分支）', async () => {
	const env = await setupEnv();
	env.cfg.agents.claude = { enabled: true, concurrency: 1, maxAttempts: 2, timeoutMinutes: 1 };
	fastTeam(env);
	await fixMain(env);
	const started = new Set<string>();
	let actions: string[][] = [];
	const outs: HiveRun[] = [];
	const ids: Record<string, number> = {};
	const dsh = roleAdapter(
		env,
		'dsh',
		async (i, n) => {
			if (n === 1)
				return {
					finalText: planText([
						{ title: 'S 活', spec: '新建 src/s.js，导出 s = 1', allow: ['src/s.js'], to: 1, why: '要用' },
						{ title: 'K 活', spec: '新建 src/k.js', allow: ['src/k.js'], to: 2, why: '要用' },
						{ title: 'P 活', spec: '新建 src/p.js，导出 p = 1', allow: ['src/p.js'], to: 2, why: '要用' },
					]),
				};
			const todo = actions;
			actions = [];
			for (const a of todo) outs.push(await runHive(i.worktree, a, null));
			return { finalText: '处理好了' };
		},
		{
			'S 活': [
				async (i) => {
					write(i.worktree, 'src/s.js', 'export const s = 1;\n');
					started.add('S');
					await waitAbort(i);
					return { outcome: 'cancelled', finalText: '被叫停了', sessionId: 's-1' };
				},
				(i) => {
					assert.equal(fs.readFileSync(path.join(i.worktree, 'src', 's.js'), 'utf8'), 'export const s = 1;\n', '上一轮做到一半的改动还在');
					write(i.worktree, 'src/s.js', 'export const s = 2;\n');
					return { finalText: '按新说明改成 2 了', sessionId: 's-2' };
				},
			],
		},
	);
	const claude = roleAdapter(env, 'claude', null, {
		'K 活': [
			async (i) => {
				write(i.worktree, 'src/k.js', 'export const k = 1; // 做到一半\n');
				started.add('K');
				await waitAbort(i);
				return { outcome: 'cancelled', finalText: '被取消了' };
			},
		],
		'P 活': [(i) => (write(i.worktree, 'src/p.js', 'export const p = 9;\n'), { finalText: '按新说明写好了 p' })],
	});
	const { runner, logs } = leadRunner(env, { dsh, claude });
	const { teamId } = await createTeam(env.cfg, env.store, { project: 'p', title: '命令', goal: 'g', leader: { agent: 'dsh' }, members: [{ agent: 'dsh' }, { agent: 'claude' }], review: false });
	const [m1, m2] = membersOf(env.store, teamId).filter((m) => m.role === 'member');
	const items = () => teamTasks(env.store, teamId).filter((t) => t.kind !== 'team-lead');
	const dbg = () => `\n${logs.slice(-30).join('\n')}\n${JSON.stringify(items().map((t) => [t.id, t.title, t.status, t.reason]))}\n${outs.map((o) => o.out).join('\n')}`;
	const stop = pump(runner);
	try {
		await until(() => started.has('S') && started.has('K'), `S 和 K 都开工了${dbg()}`, 60_000);
		for (const t of items()) ids[t.title] = t.id;
		const [S, K, P] = [ids['S 活'], ids['K 活'], ids['P 活']];
		assert.equal(env.store.getTask(P)!.status, 'pooled', 'P 还在任务池里（2 号在做 K）');
		actions = [
			['change', String(P), '新建 src/p.js，导出 p = 9'],
			['change', String(S), '顺便在注释里写上作者'],
			['stop', String(S), '改成导出 s = 2'],
			['cancel', String(K), '不需要了'],
		];
		poke(env, teamId);
		await until(() => outs.length === 4, `组长的命令都发出去了${dbg()}`, 60_000);
		for (const o of outs) assert.equal(o.code, 0, o.out);
		assert.match(outs[0].out, /还没开工/);
		assert.match(outs[1].out, /已经推给 1 号/);
		assert.match(outs[2].out, /已叫停/);
		assert.match(outs[3].out, new RegExp(`drop-t${K}`));
		await until(() => ['S 活', 'P 活'].every((x) => env.store.getTask(ids[x])!.status === 'merged') && env.store.getTask(K)!.worktree === null, `S、P 合进去，K 清理完${dbg()}`, 90_000);
	} finally {
		stop();
		await runner.stop();
	}
	const [S, K, P] = [ids['S 活'], ids['K 活'], ids['P 活']];
	// change 在做的：推给做的人（进它的收件箱），说明后面追加“以这里为准”
	assert.match(inboxText(m1), /改需求/);
	assert.match(inboxText(m1), /顺便在注释里写上作者/);
	assert.match(env.store.getTask(S)!.spec, /改了需求，以这里为准】\n顺便在注释里写上作者/);
	// stop：同一个座位、同一个会话按新说明返工
	const s2 = dsh.itemInputs['S 活'][1];
	assert.match(s2.prompt, /组长叫停了你刚才那一轮/);
	assert.match(s2.prompt, /改成导出 s = 2/);
	assert.equal(s2.sessionId, 's-1', '同一个会话');
	assert.equal(s2.worktree, m1.dir);
	assert.equal(env.store.getTask(S)!.stop_note, null);
	const tb = getTeam(env.store, teamId)!.team_branch;
	assert.equal(await show(env, tb, 'src/s.js'), 'export const s = 2;');
	// cancel：在做的停下（不覆盖“取消”这个状态），改动另存 drop 分支，隔间离开那件活的分支
	const k = env.store.getTask(K)!;
	assert.equal(k.status, 'cancelled');
	assert.match(String(k.reason), /组长取消了：不需要了/);
	const drop = `team/${teamId}/drop-t${K}`;
	assert.ok(await branchSha(env, drop), 'drop 分支在');
	assert.equal(await show(env, drop, 'src/k.js'), 'export const k = 1; // 做到一半');
	assert.match((await subjects(env, drop))[0], /\[已取消\]/);
	assert.notEqual(await curBranch(m2.dir), `team/${teamId}/t${K}`, '2 号的隔间离开了 K 的分支');
	assert.equal(await show(env, tb, 'src/k.js'), '', 'K 没合进工作组分支');
	// change 没开工的：直接换说明，2 号空出来后按新说明做
	assert.equal(env.store.getTask(P)!.spec, '新建 src/p.js，导出 p = 9');
	assert.match(claude.itemInputs['P 活'][0].prompt, /导出 p = 9/);
	assert.equal(await show(env, tb, 'src/p.js'), 'export const p = 9;');
	const msgs = messagesOf(env.store, teamId);
	assert.ok(msgs.some((m) => m.kind === 'stop' && m.task_id === S));
	assert.ok(msgs.some((m) => m.kind === 'cancel' && m.task_id === K));
});

test('组长命令：member（换模型 / 停用并转交排着的活和认领 / 启用 / 换新会话）、rule（认领改判，原来的人收到）、diff（写到组长目录）、notify、wrap、remerge', async () => {
	const env = await setupEnv();
	fastTeam(env);
	await fixMain(env);
	const { runner } = leadRunner(env, {});
	const hub = runner.team;
	const { teamId } = await createTeam(env.cfg, env.store, { project: 'p', title: '命令', goal: 'g', leader: { agent: 'dsh' }, members: [{ agent: 'dsh', model: 'deepseek-chat' }, { agent: 'dsh' }] });
	// 不跑组长第一轮：直接当成已经开工的组
	env.store.db.prepare(`update teams set status = 'running' where id = ?`).run(teamId);
	const seats = membersOf(env.store, teamId);
	const lead = seats.find((m) => m.role === 'leader')!;
	const [m1, m2] = seats.filter((m) => m.role === 'member');
	openWindow(env, lead);
	beat(lead);
	const L = lead.dir;
	const [a, b] = addItems(env, teamId, [item({ title: '给 1 号的', to: 1, agent: 'dsh' }), item({ title: '也给 1 号', to: 1, agent: 'dsh' })]);
	assert.equal(env.store.getTask(a)!.model, 'deepseek-chat', '活继承了座位的模型');
	try {
		// member set：换模型 / 强度，指定给它、还没开工的活跟着换
		// 和建组、加活时一样检查这家支不支持（第 3b 步挑错：DSH 没有思考强度，不能填）
		let r = await runHive(L, ['member', '1', '--model', 'deepseek-reasoner', '--effort', 'high'], hub);
		assert.notEqual(r.code, 0, r.out);
		assert.match(r.out, /不能换成这个.*没有思考强度/);
		assert.equal(getMember(env.store, m1.id)!.model, 'deepseek-chat', '被拒绝时座位不变');
		r = await runHive(L, ['member', '1', '--model', 'deepseek-reasoner'], hub);
		assert.equal(r.code, 0, r.out);
		assert.equal(getMember(env.store, m1.id)!.model, 'deepseek-reasoner');
		assert.equal(getMember(env.store, m1.id)!.effort, null);
		assert.equal(env.store.getTask(a)!.model, 'deepseek-reasoner');
		// renew：下一件换新会话
		updateMember(env.store, m1.id, { session_id: 'old', streak: 3 });
		r = await runHive(L, ['member', 'renew', '1'], hub);
		assert.equal(r.code, 0, r.out);
		assert.equal(getMember(env.store, m1.id)!.session_id, null);
		// rule：1 号在做一件活、认领着 src/x.js，组长判给 2 号；1 号收到通知
		const [w] = addItems(env, teamId, [item({ title: '1 号在做的', to: 1, agent: 'dsh' })]);
		env.store.updateTask(w, { status: 'running', worktree: m1.dir, base_sha: (await git(GIT, m1.dir, ['rev-parse', 'HEAD'])).trim(), branch: `team/${teamId}/t${w}` });
		updateMember(env.store, m1.id, { state: 'working', current_task_id: w });
		openWindow(env, m1);
		beat(m1);
		r = await runHive(m1.dir, ['claim', 'src/x.js'], hub);
		assert.equal(r.code, 0, r.out);
		r = await runHive(L, ['rule', 'src/x.js', '2'], hub);
		assert.equal(r.code, 0, r.out);
		hub.scanOnce();
		const claims = liveClaims(env.store, teamId).filter((c) => c.path_show === 'src/x.js');
		assert.deepEqual(
			claims.map((c) => c.member_id),
			[m2.id],
		);
		assert.match(inboxText(m1), /判给了 2 号/);
		// stop --to：排着的活转给 2 号，手上没活的认领也转过去
		r = await runHive(m1.dir, ['claim', 'src/y.js'], hub);
		assert.equal(r.code, 0, r.out);
		// 手上那件做完了（认领还没放）
		env.store.updateTask(w, { status: 'merged' });
		r = await runHive(L, ['member', 'stop', '1', '--to', '2'], hub);
		assert.equal(r.code, 0, r.out);
		assert.equal(getMember(env.store, m1.id)!.state, 'stopped');
		assert.deepEqual([env.store.getTask(a)!.member_id, env.store.getTask(b)!.member_id], [m2.id, m2.id]);
		assert.ok(liveClaims(env.store, teamId).some((c) => c.path_show === 'src/y.js' && c.member_id === m2.id));
		r = await runHive(L, ['member', 'start', '1'], hub);
		assert.equal(r.code, 0, r.out);
		assert.equal(getMember(env.store, m1.id)!.state, 'idle');
		r = await runHive(L, ['member', '9', '--model', 'x'], hub);
		assert.equal(r.code, 3, r.out);
		// diff：2 号隔间里没提交的改动写到组长目录
		write(m2.dir, 'src/b.js', 'export const b = 42;\n');
		write(m2.dir, 'src/new.js', 'export const n = 1;\n');
		r = await runHive(L, ['diff', '2'], hub);
		assert.equal(r.code, 0, r.out);
		const patch = fs.readFileSync(path.join(hivePaths(L).state, 'diff-2.patch'), 'utf8');
		assert.match(patch, /\+export const b = 42;/);
		assert.match(patch, /src\/new\.js/);
		assert.doesNotMatch(patch, /\.hive\//);
		// notify：给你的通知
		r = await runHive(L, ['notify', '1 号的额度不够了，换 2 号做'], hub);
		assert.equal(r.code, 0, r.out);
		// remerge：只有合并时 git 出错停下的能只重新合；别的拒绝
		const c = addItems(env, teamId, [item({ title: '合并出错的', to: 2 })])[0];
		r = await runHive(L, ['remerge', String(c)], hub);
		assert.equal(r.code, 1, r.out);
		env.store.updateTask(c, { status: 'needs_human', branch: `team/${teamId}/t${c}`, reason: '合并时 git 出错' });
		tx(env.store, () => openIssue(env.store, teamId, { kind: 'merge_error', owner: 'user', title: 'git 出错', taskId: c, at: at() }));
		r = await runHive(L, ['remerge', String(c)], hub);
		assert.equal(r.code, 0, r.out);
		assert.match(r.out, /不跑 AI/);
		assert.equal(env.store.getTask(c)!.status, 'passed');
		// 你也能从面板 / 命令行只重新合（已经是“做完了”的直接说明）
		assert.match(remergeAsUser(env.store, teamId, c), /已经是/);
		// wrap：组改成收尾，不再派新活；告诉你，并列出没交的半成品分支（不删）
		await git(GIT, env.repo, ['branch', `team/${teamId}/drop-t999`, 'main']);
		r = await runHive(L, ['wrap'], hub);
		assert.equal(r.code, 0, r.out);
		assert.equal(getTeam(env.store, teamId)!.status, 'wrapping');
	} finally {
		await runner.stop();
	}
	const msgs = messagesOf(env.store, teamId);
	assert.ok(msgs.some((m) => m.dst === 'user' && m.kind === 'notice_user' && /额度不够了/.test(m.plain)));
	assert.ok(msgs.some((m) => m.dst === 'user' && m.kind === 'notice_user' && /没有新活了/.test(m.plain) && m.plain.includes(`team/${teamId}/drop-t999`)));
	assert.ok(await branchSha(env, `team/${teamId}/drop-t999`), 'drop 分支不删');
	assert.ok(msgs.some((m) => m.kind === 'member' && /停用了/.test(m.plain)));
	assert.ok(msgs.some((m) => m.kind === 'rule' && /src\/x\.js/.test(m.plain)));
});

// 测试里注入的订阅额度：claude 那家按 left 里写的剩余百分比
function quotaOf(left: Record<string, number>): QuotaSource {
	return (agent) => (agent in left ? { five_hour: { utilization: 1 - left[agent] / 100, resetsAt: new Date(Date.now() + 3600_000).toISOString() } } : null);
}

test('额度意识：派活前预计额度不够就不派、告诉组长和你（只说一次）；组长 add / assign 给它时回执里提醒；够了再派', async () => {
	const env = await setupEnv();
	env.cfg.agents.claude = { enabled: true, concurrency: 1, maxAttempts: 2, timeoutMinutes: 1 };
	fastTeam(env);
	await fixMain(env);
	const left: Record<string, number> = { claude: 5 };
	// 做这件的过程中额度又快用完了（做完后调度器兜底查一次）
	const claude = fakeAdapter(
		[
			(i) => {
				write(i.worktree, 'src/q.js', 'export const q = 1;\n');
				left.claude = 5;
				return { finalText: '写好了' };
			},
		],
		'claude',
	);
	const { runner } = leadRunner(env, { claude }, { quotaSource: quotaOf(left) });
	const hub = runner.team;
	const { teamId } = await createTeam(env.cfg, env.store, { project: 'p', title: '额度', goal: 'g', leader: { agent: 'dsh' }, members: [{ agent: 'claude' }] });
	const lead = membersOf(env.store, teamId).find((m) => m.role === 'leader')!;
	// 不跑组长第一轮（这里没有组长的假代理）：直接当成已经开工的组
	env.store.db.prepare(`update teams set status = 'running' where id = ?`).run(teamId);
	openWindow(env, lead);
	beat(lead);
	try {
		const r = await runHive(lead.dir, ['add', '--file', draft(lead.dir, 'q.json', JSON.stringify([item({ title: '写 q', allow: ['src/q.js'], to: 1 })]))], hub);
		assert.equal(r.code, 0, r.out);
		assert.match(r.out, /额度/, '回执里提醒额度不够');
		const id = teamTasks(env.store, teamId).find((t) => t.title === '写 q')!.id;
		assignWork(runner);
		assignWork(runner);
		assert.equal(env.store.getTask(id)!.status, 'pooled', '额度不够：不派');
		const low = messagesOf(env.store, teamId).filter((m) => m.kind === 'quota_low');
		assert.equal(low.length, 1, '同一个座位只说一次');
		assert.equal(low[0].dst, 'leader');
		assert.equal(low[0].state, 'new', '进组长的待办');
		assert.ok(messagesOf(env.store, teamId).some((m) => m.dst === 'user' && m.kind === 'notice_user' && /额度可能不够/.test(m.plain)));
		const ra = await runHive(lead.dir, ['assign', String(id), '1'], hub);
		assert.equal(ra.code, 0, ra.out);
		assert.match(ra.out, /额度/);
		// 额度恢复了：照常派、做完
		left.claude = 80;
		assignWork(runner);
		assert.equal(env.store.getTask(id)!.status, 'queued');
		await runner.drain();
		hub.scanOnce();
		await until(() => env.store.getTask(id)!.status === 'merged', '做完合进去', 30_000);
		// 做完以后额度又快不够了：调度器做完一件就查一次，告诉组长（派出去过一件以后，再不够会再说一次）
		const low2 = messagesOf(env.store, teamId).filter((m) => m.kind === 'quota_low');
		assert.equal(low2.length, 2);
		assert.ok(low2[1].id > messagesOf(env.store, teamId).find((m) => m.kind === 'merge_team')!.id, '是做完合进去以后查的');
		// 之后再加活：还是不派，也不重复说
		const next = addItems(env, teamId, [item({ title: '写 r', allow: ['src/r.js'], to: 1 })])[0];
		assignWork(runner);
		assert.equal(env.store.getTask(next)!.status, 'pooled');
		assert.equal(messagesOf(env.store, teamId).filter((m) => m.kind === 'quota_low').length, 2);
	} finally {
		await runner.stop();
	}
});

test('端到端：做到一半额度用完 → 半成品提交成 [未完成] 存在这件活的分支、活标“等改派”、座位标额度用完、急叫醒组长、通知你 → 组长改派给另一家 → 接手的人从分支接着做完并合入', async () => {
	const env = await setupEnv();
	env.cfg.agents.claude = { enabled: true, concurrency: 1, maxAttempts: 2, timeoutMinutes: 1 };
	fastTeam(env);
	await fixMain(env);
	let seen: { status: string; needs: number; seat: string; pause: boolean; prompt: string } | null = null;
	let tid = 0;
	const outs: HiveRun[] = [];
	const dsh = roleAdapter(
		env,
		'dsh',
		async (i, n) => {
			if (n === 1) return { finalText: planText([{ title: '写 q 模块', spec: '新建 src/q.js，导出 q 和 q2', allow: ['src/q.js'], to: 2, why: '要用' }]) };
			if (/额度中断/.test(i.prompt) && !seen) {
				const t = teamTasks(env.store, tid).find((x) => x.title === '写 q 模块')!;
				const seat = membersOf(env.store, t.team_id!).find((m) => m.idx === 2)!;
				seen = { status: t.status, needs: t.needs_reassign, seat: seat.state, pause: Boolean(env.store.agentPause('claude')), prompt: i.prompt };
				outs.push(await runHive(i.worktree, ['assign', String(t.id), '1'], null));
			}
			return { finalText: '处理好了' };
		},
		{
			'写 q 模块': [
				(i) => {
					assert.ok(fs.existsSync(path.join(i.worktree, 'src', 'q.js')), '接手的人看得到半成品');
					assert.match(fs.readFileSync(path.join(i.worktree, 'src', 'q.js'), 'utf8'), /q = 1/);
					write(i.worktree, 'src/q.js', 'export const q = 1;\nexport const q2 = 2;\n');
					return { finalText: '接着做完了' };
				},
			],
		},
	);
	const claude = roleAdapter(env, 'claude', null, {
		'写 q 模块': [
			(i) => {
				write(i.worktree, 'src/q.js', 'export const q = 1;\n');
				write(i.worktree, '.hive/handoff.txt', '写好了 q，还差 q2');
				return { outcome: 'error', errorCode: 'QUOTA_EXHAUSTED', errorMessage: '5 小时额度用完了', finalText: '' };
			},
		],
	});
	const { runner, logs } = leadRunner(env, { dsh, claude });
	const { teamId } = await createTeam(env.cfg, env.store, { project: 'p', title: '额度', goal: 'g', leader: { agent: 'dsh' }, members: [{ agent: 'dsh' }, { agent: 'claude' }], review: false });
	tid = teamId;
	const [m1, m2] = membersOf(env.store, teamId).filter((m) => m.role === 'member');
	const q = () => teamTasks(env.store, teamId).find((t) => t.title === '写 q 模块');
	const dbg = () => `\n${logs.slice(-30).join('\n')}\n${JSON.stringify(q())}`;
	const stop = pump(runner);
	try {
		await until(() => q()?.status === 'merged', `别人接手做完合进去${dbg()}`, 90_000);
	} finally {
		stop();
		await runner.stop();
	}
	const t = q()!;
	assert.ok(seen, '组长被急事叫醒');
	assert.deepEqual([seen!.status, seen!.needs, seen!.seat, seen!.pause], ['pooled', 1, 'quota', true]);
	assert.match(seen!.prompt, /还差 q2/, '组长看得到它留下的交接说明');
	assert.equal(outs[0]?.code, 0, outs[0]?.out);
	// 半成品提交在这件活的分支上，标着 [未完成]
	const subs = await subjects(env, `team/${teamId}/t${t.id}`);
	assert.ok(subs.some((s) => /^\[未完成\] #\d+ 写 q 模块/.test(s)), subs.join('\n'));
	// 接手的是另一家、另一个座位；提示词说明了原来的人做到哪
	assert.equal(t.member_id, m1.id);
	assert.equal(t.agent, 'dsh');
	assert.equal(t.needs_reassign, 0);
	const p = dsh.itemInputs['写 q 模块'][0].prompt;
	assert.match(p, /额度用完/);
	assert.match(p, new RegExp(`team/${teamId}/t${t.id}`));
	const tb = getTeam(env.store, teamId)!.team_branch;
	assert.equal(await show(env, tb, 'src/q.js'), 'export const q = 1;\nexport const q2 = 2;');
	// 你收到了通知；问题清单里的“额度中断”关掉了；原来的座位还是额度用完（暂停到期前不派）
	assert.ok(messagesOf(env.store, teamId).some((m) => m.dst === 'user' && m.kind === 'notice_user' && /额度中断/.test(m.plain)));
	assert.ok(!issuesOf(env.store, teamId, 'open').some((i) => i.kind === 'quota_stop'));
	assert.equal(getMember(env.store, m2.id)!.state, 'quota');
	assert.equal(claude.itemInputs['写 q 模块'].length, 1);
});

test('重启恢复（第 20 节）：额度交接到一半（活已标“等改派”、半成品还没提交）补提交到这件活的分支；改派到一半（隔间还没准备好）重新准备，接手的人拿到半成品', async () => {
	const env = await setupEnv();
	env.cfg.agents.claude = { enabled: true, concurrency: 1, maxAttempts: 2, timeoutMinutes: 1 };
	fastTeam(env);
	await fixMain(env);
	const taker = fakeAdapter([
		(i) => {
			assert.match(fs.readFileSync(path.join(i.worktree, 'src', 'q.js'), 'utf8'), /q = 1/, '拿到了半成品');
			write(i.worktree, 'src/q.js', 'export const q = 2;\n');
			return { finalText: '做完了' };
		},
	]);
	const dsh = roleAdapter(env, 'dsh', () => ({ finalText: '看过了' }), { '写 q': [(i) => taker.run(i).then((r) => r)] });
	const { runner } = leadRunner(env, { dsh });
	const { teamId } = await createTeam(env.cfg, env.store, { project: 'p', title: '恢复', goal: 'g', leader: { agent: 'dsh' }, members: [{ agent: 'dsh' }, { agent: 'claude' }], review: false });
	const team = getTeam(env.store, teamId)!;
	const [m1, m2] = membersOf(env.store, teamId).filter((m) => m.role === 'member');
	const [id] = addItems(env, teamId, [item({ title: '写 q', allow: ['src/q.js'], to: 2 })]);
	const br = `team/${teamId}/t${id}`;
	// 模拟：2 号做到一半，调度器记好了“等改派”就被关掉（半成品还在隔间里没提交）
	await git(GIT, m2.dir, ['checkout', '-B', br, team.team_branch]);
	write(m2.dir, 'src/q.js', 'export const q = 1;\n');
	env.store.updateTask(id, { status: 'pooled', needs_reassign: 1, member_id: m2.id, agent: 'claude', worktree: m2.dir, branch: br, base_sha: (await git(GIT, m2.dir, ['rev-parse', 'HEAD'])).trim(), reason: '额度用完' });
	updateMember(env.store, m2.id, { state: 'quota', current_task_id: null });
	try {
		await recoverTeams(runner.team);
		await runner.drain();
		const subs = await subjects(env, br);
		assert.match(subs[0], /^\[未完成\] #\d+ 写 q（额度用完停下后、调度器重启时补存）/);
		assert.equal(await show(env, br, 'src/q.js'), 'export const q = 1;');
		// 组长改派给 1 号；派活时准备隔间做到一半（活已经是“派出、隔间没准备好”）被关掉
		tx(env.store, () => reassignItem(env.store, env.cfg, getTeam(env.store, teamId)!, membersOf(env.store, teamId), id, 1, false, at()));
		env.store.updateTask(id, { status: 'queued', worktree: m1.dir, base_sha: null });
		updateMember(env.store, m1.id, { state: 'working', current_task_id: id });
		await recoverTeams(runner.team);
		const stop = pump(runner);
		try {
			await until(() => env.store.getTask(id)!.status === 'merged', `接手做完：${JSON.stringify(env.store.getTask(id))}`, 60_000);
		} finally {
			stop();
		}
	} finally {
		await runner.stop();
	}
	assert.equal(taker.inputs.length, 1);
	assert.equal(taker.inputs[0].worktree, m1.dir);
	assert.match(taker.inputs[0].prompt, /额度用完/);
	assert.notEqual(await curBranch(m2.dir), br, '原来的隔间让出了分支');
	assert.equal(await show(env, team.team_branch, 'src/q.js'), 'export const q = 2;');
});

function call(port: number, p: string, method = 'GET', body?: unknown, token = 'tok') {
	return new Promise<{ status: number; body: any }>((resolve, reject) => {
		const data = body === undefined ? undefined : JSON.stringify(body);
		const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: { host: `127.0.0.1:${port}`, ...(token ? { 'x-dispatcher-token': token } : {}), ...(data ? { 'content-type': 'application/json' } : {}) } }, (res) => {
			let s = '';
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
		if (data) req.write(data);
		req.end();
	});
}

test('面板接口：合主干 / 退回只写请求（要口令）；退回带确认；继续只对暂停的组；只重新合只认 git 出错停下的；详情里有版本记录', async (t) => {
	const env = await setupEnv();
	fastTeam(env);
	const server = await startServer({ cfg: env.cfg, store: env.store, token: 'tok', startedAt: new Date().toISOString() } as never, 0);
	t.after(() => server.close());
	const port = (server.address() as { port: number }).port;
	const { teamId } = await createTeam(env.cfg, env.store, { project: 'p', title: '面板', goal: 'g', leader: { agent: 'dsh' }, members: [{ agent: 'dsh' }] });
	assert.equal((await call(port, `/api/team/${teamId}/rollback`, 'POST', {}, '')).status, 401, '没口令');
	const rb = await call(port, `/api/team/${teamId}/rollback`, 'POST', { confirm: true });
	assert.equal(rb.status, 200, JSON.stringify(rb.body));
	const msg = messagesOf(env.store, teamId).find((m) => m.id === rb.body.id)!;
	assert.deepEqual([msg.kind, msg.state, msg.src, msg.dst, msg.data?.confirm], ['rollback_req', 'pending', 'user', 'dispatcher', true]);
	assert.equal((await call(port, `/api/team/${teamId}/merge-main`, 'POST', { note: '面板上合的' })).status, 409, '上一个请求还没做完');
	setMessageState(env.store, rb.body.id, 'done', at());
	const mm = await call(port, `/api/team/${teamId}/merge-main`, 'POST', { note: '面板上合的' });
	assert.equal(mm.status, 200, JSON.stringify(mm.body));
	assert.equal(messagesOf(env.store, teamId).find((m) => m.id === mm.body.id)!.body, '面板上合的');
	assert.equal((await call(port, `/api/team/${teamId}/resume`, 'POST', {})).status, 400, '没暂停的组不能“继续”');
	const [x] = addItems(env, teamId, [item({ title: '没停下的' })]);
	assert.equal((await call(port, `/api/team/${teamId}/remerge/${x}`, 'POST', {})).status, 400);
	assert.equal((await call(port, `/api/team/${teamId}/remerge/99999`, 'POST', {})).status, 404);
	const view = await call(port, `/api/team/${teamId}`);
	assert.equal(view.status, 200);
	assert.deepEqual(view.body.releases, []);
});
