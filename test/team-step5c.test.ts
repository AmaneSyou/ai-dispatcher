// 第 5c 步：第三轮真实冒烟发现的 K9～K12（含挑错核实后补的测试）。全部假代理、系统临时目录里的 git 仓库，不花钱。
// K10 的测试只结束测试自己起的假进程：每个假进程的命令行里都带这个测试文件这次运行独有的标记（RUN_TAG:序号），
// 查“还在不在”、收尾结束都按标记找（不按进程号：进程号几秒内就会被系统重新分给别的进程，按号结束可能误杀；挑错 安全 1 / 测试质量 1）
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test, { after } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { AgentRunInput } from '../src/adapters/types.ts';
import { CODE_ROOT } from '../src/config.ts';
import { git } from '../src/git.ts';
import { Runner } from '../src/runner.ts';
import type { ProcRow, SweepOpts, SweepResult } from '../src/sweep.ts';
import { cmdHasDir, defaultSweep, listProcs, pickStrays, sweepableDir, SWEEP_NAMES, sweepStrays } from '../src/sweep.ts';
import { approveFirstBatch, RESULT_CODE_LABEL } from '../src/team/api.ts';
import { createTeam } from '../src/team/create.ts';
import { hivePaths } from '../src/team/dirs.ts';
import { garbledArgs, garbleStats, looksGarbled } from '../src/team/hive.mjs';
import { mergeMain, newDrops } from '../src/team/main-merge.ts';
import { leaderCommands, leadFirstPrompt, memberRules } from '../src/team/prompts.ts';
import { getTeam, insertMessage, membersOf, messagesOf, teamTasks } from '../src/team/store.ts';
import { cleanupTeam } from '../src/team/team-cleanup.ts';
import { run } from '../src/util.ts';
import type { Env, TeamFixture } from './team-helpers.ts';
import { beat, GIT, makeTeam, openWindow, result, runHive, setupEnv, teamTask } from './team-helpers.ts';
import { draft, fastTeam, leadRunner, noExec, planText, splitAdapter, until } from './team-lead-helpers.ts';

const C = ['-c', 'user.name=t', '-c', 'user.email=t@t'];
const write = (dir: string, rel: string, text: string) => {
	fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
	fs.writeFileSync(path.join(dir, rel), text);
};
const item = (over: Record<string, unknown> = {}) => ({ title: '实现 add', spec: '让 add 返回两数之和，node --test 要通过', allow: ['src/**'], to: 1, why: '最基础的一件', ...over });
const poolOf = (env: Env, teamId: number) => teamTasks(env.store, teamId).filter((t) => t.kind !== 'team-lead');
const outboxJson = (dir: string) => (fs.existsSync(hivePaths(dir).outbox) ? fs.readdirSync(hivePaths(dir).outbox).filter((x) => x.endsWith('.json')) : []);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------- K9：组还在拆第一批活时，组长的 add / assign / member 不收 ----------

test('K9：forming 时组长的 add / assign 被拒（退出码 3，说明写进第一批方案），任务池没活；方案批准后 add 正常；第一轮提示词写明', async () => {
	const env = await setupEnv();
	// 不自动派活：只看任务池里有什么
	fastTeam(env, { autoAssign: false });
	let added = { code: -1, out: '' };
	let assigned = { code: -1, out: '' };
	let poolDuring = -1;
	let teamId = 0;
	const adapter = splitAdapter(
		[
			async (i) => {
				beat({ dir: i.worktree } as never);
				added = await runHive(i.worktree, ['add', '--file', draft(i.worktree, 'a.json', JSON.stringify([item()]))], runner.team);
				assigned = await runHive(i.worktree, ['assign', '1', '1'], runner.team);
				poolDuring = poolOf(env, teamId).length;
				return { finalText: planText([item()]) };
			},
		],
		[],
	);
	const { runner } = leadRunner(env, { dsh: adapter });
	({ teamId } = await createTeam(env.cfg, env.store, { project: 'p', title: '第一批', goal: '把 add 做对', leader: { agent: 'dsh' }, members: [{ agent: 'dsh' }] }));
	await runner.drain();
	assert.equal(added.code, 3, added.out);
	assert.match(added.out, /还没开工/);
	assert.match(added.out, /第一批方案.*items.*之后再用 add/);
	// assign 是被“还没开工”拦下的（不是因为任务池里没这件活才派不了；挑错 测试质量 2）
	assert.equal(assigned.code, 3, assigned.out);
	assert.match(assigned.out, /还没开工/);
	assert.match(assigned.out, /items 的 to/);
	assert.doesNotMatch(assigned.out, /之后再用 add/, 'assign 的回执不叫它去用 add（挑错 体验 5）');
	assert.equal(poolDuring, 0, '第一轮里 add 没进任务池');
	// 提示词：不再说“两种都认”，写明这一轮不要用 add / assign / member
	const p0 = adapter.leaderInputs[0].prompt;
	assert.doesNotMatch(p0, /两种都认/);
	assert.match(p0, /这一轮不要用 add \/ assign \/ member/);
	// 第一批方案照常批准：任务池里只有方案里的那一件（不会重复）
	assert.equal(getTeam(env.store, teamId)!.status, 'running');
	assert.deepEqual(
		poolOf(env, teamId).map((t) => [t.title, t.status]),
		[['实现 add', 'pooled']],
	);
	assert.ok(messagesOf(env.store, teamId).some((m) => /组长的 add 命令没执行/.test(m.plain)), '组聊里看得到被拒');
	assert.ok(RESULT_CODE_LABEL.FORMING && /[一-鿿]/.test(RESULT_CODE_LABEL.FORMING));
	// 批准后（组在干活）：add 照常进任务池
	const lead = membersOf(env.store, teamId).find((m) => m.role === 'leader')!;
	openWindow(env, lead);
	beat(lead);
	const r = await runHive(lead.dir, ['add', '--file', draft(lead.dir, 'b.json', JSON.stringify([item({ title: '补测试', allow: ['test/**'] })]))], runner.team);
	assert.equal(r.code, 0, r.out);
	assert.deepEqual(
		poolOf(env, teamId).map((t) => t.title),
		['实现 add', '补测试'],
	);
});

test('K9：forming 时已有的活也派不了——任务池里放着一件真的活，组长 assign 它：被拒、座位和状态都不变', async () => {
	const env = await setupEnv();
	const fx = await makeTeam(env, ['dsh', 'dsh'], { status: 'forming' });
	const id = await teamTask(env, fx, fx.members[0], { status: 'pooled', title: '放着的活' });
	const { runner } = leadRunner(env, {});
	openWindow(env, fx.leader);
	beat(fx.leader);
	const r = await runHive(fx.leader.dir, ['assign', String(id), '2'], runner.team);
	assert.equal(r.code, 3, r.out);
	assert.match(r.out, /还没开工/);
	const t = env.store.getTask(id)!;
	assert.equal(t.member_id, fx.members[0].id, '没改派给 2 号');
	assert.equal(t.status, 'pooled');
});

test('K9（挑错 正确性 2）：forming 时组长的 member add / member 1 --model 被拒，座位不变；方案里提议的组员照常批准；批准后 member add 正常', async () => {
	const env = await setupEnv();
	fastTeam(env, { autoAssign: false });
	let addSeat = { code: -1, out: '' };
	let seatsDuring = -1;
	let teamId = 0;
	const adapter = splitAdapter(
		[
			async (i) => {
				beat({ dir: i.worktree } as never);
				addSeat = await runHive(i.worktree, ['member', 'add', 'dsh'], runner.team);
				seatsDuring = membersOf(env.store, teamId).filter((m) => m.role === 'member').length;
				return {
					finalText: planText([item(), item({ title: '补测试', allow: ['test/**'], to: 2 })], {
						members: [
							{ agent: 'dsh', why: '写代码' },
							{ agent: 'dsh', why: '写测试' },
						],
					}),
				};
			},
		],
		[],
	);
	const { runner } = leadRunner(env, { dsh: adapter });
	// 建组时不选组员：组员等组长在第一批方案里提议
	({ teamId } = await createTeam(env.cfg, env.store, { project: 'p', title: '组员等提议', goal: '把 add 做对', leader: { agent: 'dsh' }, members: [] }));
	await runner.drain();
	assert.equal(addSeat.code, 3, addSeat.out);
	assert.match(addSeat.out, /还没开工/);
	assert.match(addSeat.out, /members/);
	assert.equal(seatsDuring, 0, '第一轮里 member add 没加座位');
	// 方案里提议的两个组员照常建好，第 2 件活派给 2 号（以前会因为“组里已经有组员”丢掉方案里的组员、方案作废）
	assert.equal(getTeam(env.store, teamId)!.status, 'running');
	const seats = membersOf(env.store, teamId).filter((m) => m.role === 'member');
	assert.equal(seats.length, 2);
	assert.deepEqual(
		poolOf(env, teamId).map((t) => [t.title, seats.find((s) => s.id === t.member_id)?.idx ?? null]),
		[
			['实现 add', 1],
			['补测试', 2],
		],
	);
	// 批准后 member add 正常
	const lead = membersOf(env.store, teamId).find((m) => m.role === 'leader')!;
	openWindow(env, lead);
	beat(lead);
	const r = await runHive(lead.dir, ['member', 'add', 'dsh'], runner.team);
	assert.equal(r.code, 0, r.out);
	assert.equal(membersOf(env.store, teamId).filter((m) => m.role === 'member').length, 3);
	// forming 的组：换模型也不收
	const fx = await makeTeam(env, ['dsh'], { status: 'forming' });
	openWindow(env, fx.leader);
	beat(fx.leader);
	const m = await runHive(fx.leader.dir, ['member', '1', '--model', 'deepseek-chat'], runner.team);
	assert.equal(m.code, 3, m.out);
	assert.equal(membersOf(env.store, fx.teamId).find((x) => x.idx === 1)!.model, null, '座位的模型没变');
});

test('K9：开了“第一批先给我看”的组，批准前组长（第一轮里、之后被叫醒时）用 add 都进不了任务池；你批准后才进，之后 add 正常', async () => {
	const env = await setupEnv();
	fastTeam(env, { autoAssign: false });
	let added = { code: -1, out: '' };
	const adapter = splitAdapter(
		[
			async (i) => {
				beat({ dir: i.worktree } as never);
				added = await runHive(i.worktree, ['add', '--file', draft(i.worktree, 'a.json', JSON.stringify([item({ title: '偷偷加的' })]))], runner.team);
				return { finalText: planText([item(), item({ title: '补测试', allow: ['test/**'], to: 'any' })]) };
			},
		],
		[],
	);
	const { runner } = leadRunner(env, { dsh: adapter });
	const { teamId } = await createTeam(env.cfg, env.store, { project: 'p', title: '先给我看', goal: '把 add 做对', leader: { agent: 'dsh' }, members: [{ agent: 'dsh' }], approveFirst: true });
	await runner.drain();
	assert.equal(added.code, 3, added.out);
	assert.equal(getTeam(env.store, teamId)!.status, 'forming', '等你批准');
	assert.equal(poolOf(env, teamId).length, 0, '批准前任务池里没有组长放的活');
	// 等你批准的这段时间里组长又发 add（例如被你叫醒）：照样不收
	const lead = membersOf(env.store, teamId).find((m) => m.role === 'leader')!;
	openWindow(env, lead);
	beat(lead);
	let r = await runHive(lead.dir, ['add', '--file', draft(lead.dir, 'b.json', JSON.stringify([item({ title: '又偷偷加' })]))], runner.team);
	assert.equal(r.code, 3, r.out);
	assert.equal(poolOf(env, teamId).length, 0);
	// 你批准：方案里的两件进任务池
	await approveFirstBatch(env.cfg, env.store, teamId);
	assert.equal(getTeam(env.store, teamId)!.status, 'running');
	assert.deepEqual(
		poolOf(env, teamId).map((t) => t.title),
		['实现 add', '补测试'],
	);
	r = await runHive(lead.dir, ['add', '--file', draft(lead.dir, 'c.json', JSON.stringify([item({ title: '批准后加的' })]))], runner.team);
	assert.equal(r.code, 0, r.out);
	assert.equal(poolOf(env, teamId).length, 3);
});

// ---------- K11：drop 分支提醒只在出现新的时提一次 ----------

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

test('K11：drop 分支的提醒同一批只提一次——合主干第 1 版提、第 2 版不再提；出现新的才提（只列新的）；收尾时已经提过的不再提', async () => {
	const env = await setupEnv();
	fastTeam(env, { mainMinGapMinutes: 0 });
	await fixMain(env);
	const fx = await makeTeam(env, ['dsh']);
	const toUser = (re: RegExp) => messagesOf(env.store, fx.teamId).filter((m) => m.dst === 'user' && re.test(m.plain));
	await git(GIT, env.repo, ['branch', `team/${fx.teamId}/drop-t901`, 'main']);
	await teamCommit(env, fx, { 'src/e.js': 'export const e = 1;\n' }, '加 e');
	assert.ok((await mergeMain(env.cfg, env.store, fx.teamId, { by: 'leader', note: '第一版' })).ok);
	assert.equal(toUser(/drop-t901/).length, 1, '第 1 版合主干时提了一次');
	await teamCommit(env, fx, { 'src/f.js': 'export const f = 1;\n' }, '加 f');
	assert.ok((await mergeMain(env.cfg, env.store, fx.teamId, { by: 'leader', note: '第二版' })).ok);
	assert.equal(toUser(/drop-t901/).length, 1, '第 2 版合主干不再提同一个');
	assert.equal(toUser(/【分支】/).length, 1);
	// 出现新的 drop 分支：下一次合主干只列新的
	await git(GIT, env.repo, ['branch', `team/${fx.teamId}/drop-t902`, 'main']);
	await teamCommit(env, fx, { 'src/g.js': 'export const g = 1;\n' }, '加 g');
	assert.ok((await mergeMain(env.cfg, env.store, fx.teamId, { by: 'leader', note: '第三版' })).ok);
	const third = toUser(/【分支】/);
	assert.equal(third.length, 2);
	assert.match(third[1].plain, /drop-t902/);
	assert.doesNotMatch(third[1].plain, /drop-t901/, '老的不再列');
	assert.equal(newDrops(env.store, fx.teamId, [`team/${fx.teamId}/drop-t901`, `team/${fx.teamId}/drop-t902`, `team/${fx.teamId}/drop-t903`]).join(','), `team/${fx.teamId}/drop-t903`);
	// 组长收尾（wrap）：两个都提过了，给你的那条不再列分支
	const { runner } = leadRunner(env, {});
	openWindow(env, fx.leader);
	beat(fx.leader);
	const w = await runHive(fx.leader.dir, ['wrap'], runner.team);
	assert.equal(w.code, 0, w.out);
	assert.equal(getTeam(env.store, fx.teamId)!.status, 'wrapping');
	assert.equal(toUser(/drop-t90[12]/).length, 2, '收尾时没有再提');
	assert.ok(toUser(/【收尾】/).length >= 1);
});

test('K11：先收尾再合主干（冒烟现场的顺序）：收尾提过的 drop 分支，合主干时不再提', async () => {
	const env = await setupEnv();
	fastTeam(env, { mainMinGapMinutes: 0 });
	await fixMain(env);
	const fx = await makeTeam(env, ['dsh']);
	const toUser = (re: RegExp) => messagesOf(env.store, fx.teamId).filter((m) => m.dst === 'user' && re.test(m.plain));
	await git(GIT, env.repo, ['branch', `team/${fx.teamId}/drop-t13`, 'main']);
	const { runner } = leadRunner(env, {});
	openWindow(env, fx.leader);
	beat(fx.leader);
	const w = await runHive(fx.leader.dir, ['wrap'], runner.team);
	assert.equal(w.code, 0, w.out);
	assert.equal(toUser(/drop-t13/).length, 1, '收尾时提了一次');
	await teamCommit(env, fx, { 'src/e.js': 'export const e = 1;\n' }, '加 e');
	const r = await mergeMain(env.cfg, env.store, fx.teamId, { by: 'leader', note: '第一版' });
	assert.ok(r.ok, r.text);
	assert.equal(toUser(/drop-t13/).length, 1, '合主干不再提');
});

test('K11（挑错 正确性 5 / 体验 1）：收尾时调度器另存的 drop 分支（发给全组的系统消息）不算给你提过——合主干时给你提一次，之后不再提；你点清理时另存的算提过', async () => {
	const env = await setupEnv();
	fastTeam(env, { mainMinGapMinutes: 0 });
	await fixMain(env);
	const fx = await makeTeam(env, ['dsh']);
	const toUser = (re: RegExp) => messagesOf(env.store, fx.teamId).filter((m) => (m.dst === 'user' || m.kind === 'notice_user') && re.test(m.plain));
	const end = `team/${fx.teamId}/drop-m1-end-1`;
	await git(GIT, env.repo, ['branch', end, 'main']);
	// 和 handoff.ts 收尾另存时写的那条一样：发给全组的系统消息
	insertMessage(env.store, fx.teamId, { src: 'dispatcher', dst: 'all', kind: 'system', state: 'logged', data: { drops: [end] }, plain: `【收尾】组员隔间里还有没交的改动，原样另存成了 drop 分支（不丢）：1 号 → ${end}`, created_at: new Date().toISOString() });
	assert.deepEqual(newDrops(env.store, fx.teamId, [end]), [end], '发给全组的那条不算提过');
	await teamCommit(env, fx, { 'src/e.js': 'export const e = 1;\n' }, '加 e');
	assert.ok((await mergeMain(env.cfg, env.store, fx.teamId, { by: 'leader', note: '第一版' })).ok);
	assert.equal(toUser(/drop-m1-end-1/).length, 1, '合主干时给你提了一次');
	await teamCommit(env, fx, { 'src/f.js': 'export const f = 1;\n' }, '加 f');
	assert.ok((await mergeMain(env.cfg, env.store, fx.teamId, { by: 'leader', note: '第二版' })).ok);
	assert.equal(toUser(/drop-m1-end-1/).length, 1, '之后不再提');
	// 你点“清理文件夹”时另存的（结果就是给你看的）：算提过
	const saved = `team/${fx.teamId}/drop-m1-清理前-2`;
	insertMessage(env.store, fx.teamId, { src: 'user', dst: 'all', kind: 'system', state: 'logged', data: { cleanup: { recycled: [], failed: [], saved: [saved] } }, plain: '【清理】…', created_at: new Date().toISOString() });
	assert.deepEqual(newDrops(env.store, fx.teamId, [saved, end]), []);
});

// ---------- K12：hive.mjs 拒收乱码 ----------

const SAMPLE = fs.readFileSync(path.join(CODE_ROOT, 'test', 'fixtures', 'garbled-sample.txt'), 'utf8');

// PowerShell 5.1 的 Get-Content 不带 -Encoding：没 BOM 的 UTF-8 按 GBK（代码页 936）读，读不了的地方变成 ?
const powershellRead = (s: string) => new TextDecoder('gbk').decode(Buffer.from(s, 'utf8')).replace(/\uFFFD/g, '?');

// 测试用的 GBK 编码器（Node 只有 GBK 解码器）：按解码结果反查
let gbkEnc: Map<string, number[]> | null = null;
function gbkTable(): Map<string, number[]> {
	if (!gbkEnc) {
		gbkEnc = new Map();
		const dec = new TextDecoder('gbk');
		for (let a = 0x81; a <= 0xfe; a++)
			for (let b = 0x40; b <= 0xfe; b++) {
				if (b === 0x7f) continue;
				const c = dec.decode(Uint8Array.of(a, b));
				if (c.length === 1 && c !== '\uFFFD' && !gbkEnc.has(c)) gbkEnc.set(c, [a, b]);
			}
	}
	return gbkEnc;
}
function toGbk(s: string): Buffer {
	const out: number[] = [];
	for (const ch of s) {
		const cp = ch.codePointAt(0)!;
		if (cp < 0x80) out.push(cp);
		else {
			const b = gbkTable().get(ch);
			assert.ok(b, `GBK 里没有 ${ch}`);
			out.push(...b);
		}
	}
	return Buffer.from(out);
}

// 正常中文的语料：提示词、帮助、README、源码、测试、面板里的中文（只读仓库里的东西，结果在哪台电脑上跑都一样；挑错 测试质量 5）
function corpus(): { where: string; text: string }[] {
	const out: { where: string; text: string }[] = [];
	const ctx = { teamId: 3, seat: 1, agent: 'DeepSeek', model: null, leader: '组长（DeepSeek）', others: ['2 号：Claude'], waitSec: 170, goal: '把 add 做对', seats: ['1 号：DeepSeek'] } as never;
	out.push({ where: 'memberRules', text: memberRules(ctx) });
	out.push({ where: 'leaderCommands', text: leaderCommands() });
	out.push({ where: 'leadFirstPrompt', text: leadFirstPrompt({ ...(ctx as object), title: 't', allow: ['src/**'], maxItems: 4, maxMembers: 4, needMembers: true, agentsUse: ['DeepSeek：便宜'], gates: ['单元测试：node --test'] } as never) });
	const files = [
		...['README.md', 'src/team/hive.mjs'].map((f) => path.join(CODE_ROOT, f)),
		...fs.readdirSync(path.join(CODE_ROOT, 'src')).map((f) => path.join(CODE_ROOT, 'src', f)),
		...fs.readdirSync(path.join(CODE_ROOT, 'src', 'team')).map((f) => path.join(CODE_ROOT, 'src', 'team', f)),
		...fs.readdirSync(path.join(CODE_ROOT, 'test')).filter((f) => f.endsWith('.ts')).map((f) => path.join(CODE_ROOT, 'test', f)),
		...fs.readdirSync(path.join(CODE_ROOT, 'ui')).filter((f) => /\.(js|html)$/.test(f)).map((f) => path.join(CODE_ROOT, 'ui', f)),
	];
	for (const f of files) {
		if (!fs.statSync(f).isFile() || !/\.(ts|mjs|js|html|md)$/.test(f)) continue;
		const text = fs.readFileSync(f, 'utf8');
		out.push({ where: f, text });
		for (const line of text.split('\n')) if (/[^\x00-\x7f]/.test(line)) out.push({ where: `${f}：${line.slice(0, 40)}`, text: line });
	}
	return out;
}

// 固定种子的随机正常中文：GBK 汉字随机组句（一半只用常用字），夹中文标点、英文和数字（每次跑都是同一批，结果可重现）
function randomChinese(n: number): string[] {
	let seed = 20261205;
	const rnd = () => {
		seed = (seed * 1103515245 + 12345) >>> 0;
		return seed / 2 ** 32;
	};
	const hanzi = [...gbkTable().keys()].filter((c) => /[\u4e00-\u9fff]/.test(c));
	const common = hanzi.filter((c) => {
		const b = gbkTable().get(c)!;
		return b[0] >= 0xb0 && b[0] <= 0xd7 && b[1] >= 0xa1; // GB2312 一级字（常用字）
	});
	const punct = ['，', '。', '：', '；', '、', '（', '）', '“', '”', '！', '？', '——', '…', '《', '》'];
	const ascii = ['add', 'node --test', '17', 'src/a.ts', 'OK', 'git', '#61', '3.5'];
	const out: string[] = [];
	for (let i = 0; i < n; i++) {
		const pool = i % 2 ? common : hanzi;
		const len = 6 + Math.floor(rnd() * 55);
		let s = '';
		for (let k = 0; k < len; k++) {
			const x = rnd();
			s += x < 0.8 ? pool[Math.floor(rnd() * pool.length)] : x < 0.93 ? punct[Math.floor(rnd() * punct.length)] : ` ${ascii[Math.floor(rnd() * ascii.length)]} `;
		}
		out.push(s);
	}
	return out;
}

test('K12：真实乱码样本被认出来；用 PowerShell 方式读坏的正常中文也认得出；仓库里的正常中文、两万句随机中文一句都不误判', () => {
	assert.equal(looksGarbled(SAMPLE), true);
	const st = garbleStats(SAMPLE);
	assert.ok(st.bad / (st.good + st.bad) < 0.15, JSON.stringify(st));
	const all = corpus();
	assert.ok(all.length > 3000, `语料太少：${all.length}`);
	const wrong = all.filter((x) => looksGarbled(x.text));
	assert.deepEqual(
		wrong.map((x) => x.where),
		[],
		'正常中文被当成乱码',
	);
	const rand = randomChinese(20000);
	const randWrong = rand.filter((s) => looksGarbled(s));
	assert.deepEqual(randWrong.slice(0, 5), [], `随机中文被当成乱码 ${randWrong.length} 句`);
	// 把正常的中文句子按 PowerShell 的方式读坏：中文多的（≥ 8 个汉字）基本都认得出
	const lines = all.filter((x) => !x.where.startsWith('memberRules') && x.text.length < 400 && (x.text.match(/[一-鿿]/g) ?? []).length >= 8);
	const caught = lines.filter((x) => looksGarbled(powershellRead(x.text))).length;
	assert.ok(lines.length > 1000 && caught / lines.length > 0.95, `${caught}/${lines.length}`);
	// 随机中文读坏后也认得出（≥ 8 个字的）
	const randLong = rand.filter((s) => (s.match(/[一-鿿]/g) ?? []).length >= 8);
	const randCaught = randLong.filter((s) => looksGarbled(powershellRead(s))).length;
	assert.ok(randCaught / randLong.length > 0.95, `${randCaught}/${randLong.length}`);
	// 没有中文、太短、表情和别的语言：不判乱码
	for (const s of ['', 'hello world', 'node --test', '好', '你好', '✅ 全部通过 🎉', 'こんにちは、テストです。日本語の文章も普通に書けます。', 'Привет, мир', '修好了 add，测试 17 条全过', '繁體中文的句子也不應該被當成亂碼來處理。', '한국어 문장도 정상적으로 보낼 수 있어야 합니다.']) assert.equal(looksGarbled(s), false, s);
});

test('K12（挑错 安全 7）：运行 hive.mjs 的 node 不带 GBK（TextDecoder("gbk") 报错）时，乱码检查不做、不报错，中文照常能发', () => {
	const url = pathToFileURL(path.join(CODE_ROOT, 'src', 'team', 'hive.mjs')).href;
	const code = `const Orig = globalThis.TextDecoder;
globalThis.TextDecoder = class extends Orig { constructor(label, ...rest) { if (String(label).toLowerCase() === 'gbk') throw new RangeError('没有 gbk'); super(label, ...rest); } };
const m = await import(${JSON.stringify(url)});
const sample = process.argv[1];
console.log(JSON.stringify({ garbled: m.looksGarbled(sample), normal: m.looksGarbled('按你说的检查完了：工作组分支是完整的') }));`;
	const r = spawnSync(process.execPath, ['--input-type=module', '-e', code, SAMPLE], { encoding: 'utf8', windowsHide: true });
	assert.equal(r.status, 0, r.stderr);
	assert.deepEqual(JSON.parse(r.stdout.trim()), { garbled: false, normal: false });
});

test('K12：hive.mjs 收到乱码（参数 / --file 读出的内容）一律拒收：退出码 1、不进发件箱、提示照抄得了的 --file 写法；正常中文照常发；GBK 写的文件按 GBK 解好照常发', async () => {
	const env = await setupEnv();
	fastTeam(env);
	const fx = await makeTeam(env, ['dsh']);
	const { runner } = leadRunner(env, {});
	const L = fx.leader.dir;
	const M = fx.members[0].dir;
	openWindow(env, fx.leader);
	openWindow(env, fx.members[0]);
	beat(fx.leader);
	beat(fx.members[0]);
	// 1. 冒烟现场：组长 notify (Get-Content 文件 -Raw) → 参数是整段乱码
	let r = await runHive(L, ['notify', SAMPLE], runner.team);
	assert.equal(r.code, 1, r.out);
	assert.equal(r.out, garbledArgs('notify'));
	assert.match(r.out, /Get-Content/);
	assert.match(r.out, /\$\(cat …\)/, '别名也点名（挑错 体验 4）');
	assert.match(r.out, /node \.hive\/hive\.mjs notify --file \.hive\/drafts\/x\.md/, '给出这条命令能照抄的写法（挑错 体验 2）');
	assert.deepEqual(outboxJson(L), [], '没发给调度器');
	// 2. (Get-Content 文件) 不加 -Raw：文件的每一行变成一个参数，单看每个都太短认不出，合起来认得出（挑错 测试质量 7）
	const pieces = powershellRead(['做完', '改好', '全过', '合并', '文档', '收尾'].join('\n')).split('\n');
	assert.ok(pieces.every((p) => !looksGarbled(p)), '单个参数都认不出');
	assert.ok(looksGarbled(pieces.join(' ')));
	r = await runHive(L, ['notify', ...pieces], runner.team);
	assert.equal(r.code, 1, r.out);
	assert.deepEqual(outboxJson(L), []);
	// 组员的 say、开关的值（--why）也查
	r = await runHive(M, ['say', '--progress', powershellRead('测试全部通过了，接下来补充边界情况的单元测试')], runner.team);
	assert.equal(r.code, 1, r.out);
	assert.match(r.out, /hive\.mjs say --file/);
	r = await runHive(M, ['claim', 'src/add.js', '--why', powershellRead('我要改加法函数的实现和对应的注释说明')], runner.team);
	assert.equal(r.code, 1, r.out);
	assert.deepEqual(outboxJson(M), []);
	// 3. --file 读出来是乱码（文件本身是合法 UTF-8，内容是读坏的文字被存了下来）
	const bad = draft(L, 'notify-user.md', SAMPLE);
	r = await runHive(L, ['notify', '--file', bad], runner.team);
	assert.equal(r.code, 1, r.out);
	assert.match(r.out, /notify-user\.md 的内容本身是乱码/);
	assert.match(r.out, /Get-Content -Encoding UTF8/, '告诉它先按 UTF-8 重新读原文（挑错 体验 3）');
	assert.doesNotMatch(r.out, /再 Set-Content 写回/, '不再举错的例子');
	assert.deepEqual(outboxJson(L), []);
	assert.ok(fs.existsSync(path.join(L, bad)), '没发出去的草稿留着（不挪进 sent）');
	// 4. 正常中文：参数（一整句、分成几个短参数）和 --file 都照常发
	const good = '按你说的检查完了：工作组分支是完整的，avg 实现和 4 条测试都在，跑 node --test 17 条全过；这次和第 1 版的内容一样，区别只是重新核对了分支、测试和 diff 后再合。';
	r = await runHive(L, ['notify', good], runner.team);
	assert.equal(r.code, 0, r.out);
	r = await runHive(L, ['notify', '修好了', '加法', '测试', '全过', '可以', '合并'], runner.team);
	assert.equal(r.code, 0, r.out);
	r = await runHive(M, ['say', '--file', draft(M, 'p.md', good)], runner.team);
	assert.equal(r.code, 0, r.out);
	const msgs = messagesOf(env.store, fx.teamId);
	assert.ok(msgs.some((m) => m.kind === 'notice_user' && m.body === good), '通知原样到了');
	assert.ok(msgs.some((m) => m.kind === 'say' && m.body === good));
	// 5. GBK 写的文件（Windows PowerShell 的 Set-Content 默认按系统代码页写）：不是乱码，按 GBK 解好照常发，组聊里注明原文是 GBK
	const gbkFile = '.hive/drafts/gbk.md';
	fs.writeFileSync(path.join(M, gbkFile), toGbk(good));
	r = await runHive(M, ['say', '--file', gbkFile], runner.team);
	assert.equal(r.code, 0, r.out);
	const says = messagesOf(env.store, fx.teamId).filter((m) => m.kind === 'say');
	const last = says[says.length - 1];
	assert.equal(last.body, good, 'GBK 文件解出来和原文一样');
	assert.equal(last.data?.encoding_note, 'GBK');
	// 6. 帮助和提示词里写明：长文本先写文件再 --file，别用 (Get-Content …) / $(cat …) 当参数；读中文文件加 -Encoding UTF8；notify 也能 --file
	r = await runHive(M, ['help'], null);
	assert.match(r.out, /不要用 \(Get-Content 文件\)、\$\(cat 文件\)、\(type 文件\) 或读出来的变量当参数/);
	r = await runHive(L, ['help'], null);
	assert.match(r.out, /notify --file/);
	const ctx = { teamId: 3, seat: 1, agent: 'DeepSeek', model: null, leader: '组长', others: [], waitSec: 170 } as never;
	for (const text of [memberRules(ctx), leaderCommands()]) {
		assert.match(text, /不要用 \(Get-Content 文件\)、\$\(cat 文件\)、\(type 文件\)、\(gc 文件\) 或者读出来的变量当命令参数/);
		assert.match(text, /Get-Content -Encoding UTF8 文件/);
	}
	assert.match(leaderCommands(), /notify --file \.hive\/drafts\/n\.md/);
});

// ---------- K10：中止一轮后清扫残留进程 ----------

const IS_WIN = process.platform === 'win32';
// 这次运行独有的标记：测试起的每个假进程命令行最后都带 “RUN_TAG:序号”
const RUN_TAG = `hive5c-${process.pid}-${Date.now().toString(36)}`;
let seq = 0;
type Proc = { pid: number; label: string };
const handles: ChildProcess[] = [];

// 按标记找 / 结束测试自己的进程。标记走环境变量，不进 PowerShell 自己的命令行
const PS_FIND = `$t = $env:HIVE5C_TAG
Get-CimInstance Win32_Process -Property ProcessId, CommandLine | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($t) } | ForEach-Object { $_.CommandLine }`;
const PS_KILL = `$t = $env:HIVE5C_TAG
Get-CimInstance Win32_Process -Property ProcessId, CommandLine | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($t) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
const psArgs = (script: string) => ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
async function liveLabels(): Promise<Set<string>> {
	const r = await run('powershell', psArgs(PS_FIND), { env: { ...process.env, HIVE5C_TAG: RUN_TAG }, timeoutMs: 60_000, maxOutputChars: 5_000_000 });
	const out = new Set<string>();
	for (const m of r.stdout.matchAll(new RegExp(`${RUN_TAG}:(\\d+)\\s*$`, 'gm'))) out.add(`${RUN_TAG}:${m[1]}`);
	return out;
}
const isLive = async (p: Proc) => (await liveLabels()).has(p.label);
async function waitGone(p: Proc, ms = 20_000): Promise<boolean> {
	const end = Date.now() + ms;
	while ((await liveLabels()).has(p.label)) {
		if (Date.now() > end) return false;
		await sleep(300);
	}
	return true;
}
// 收尾：结束测试自己起的全部（按标记，不按进程号）
async function killMine(): Promise<void> {
	if (!IS_WIN) return;
	for (const h of handles) if (h.exitCode === null) h.kill();
	await run('powershell', psArgs(PS_KILL), { env: { ...process.env, HIVE5C_TAG: RUN_TAG }, timeoutMs: 60_000 });
}
after(killMine);

const WAIT = 'setTimeout(() => {}, 600000)';
// 起一个孤儿进程（和 K10 现场一样：父进程已经退出了）：中间人起一个脱离的长等待进程后马上退出。
// 命令行里带 tag（工作区路径），最后是自己的标记
function orphan(tag: string, exe = process.execPath): Proc {
	const label = `${RUN_TAG}:${++seq}`;
	const code = `const { spawn } = require('node:child_process'); const c = spawn(process.argv[1], ['-e', ${JSON.stringify(WAIT)}, process.argv[2], process.argv[3]], { detached: true, stdio: 'ignore', windowsHide: true }); c.unref(); process.stdout.write(String(c.pid));`;
	const r = spawnSync(process.execPath, ['-e', code, exe, tag, label], { encoding: 'utf8', windowsHide: true });
	const pid = Number(r.stdout.trim());
	assert.ok(pid > 0, `没起来：${r.stderr}`);
	return { pid, label };
}
// 父进程还活着、但不归调度器管的进程（像你自己开的终端）：B 是孤儿（命令行里没有工作区路径），C 是 B 的子进程（命令行里带工作区路径）
function liveParentChild(tag: string): { parent: Proc; child: Proc } {
	const pl = `${RUN_TAG}:${++seq}`;
	const cl = `${RUN_TAG}:${++seq}`;
	const bCode = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(WAIT)}, process.env.HIVE5C_CTAG, process.env.HIVE5C_CLABEL], { stdio: 'ignore', windowsHide: true }); ${WAIT}`;
	const aCode = `const { spawn } = require('node:child_process'); const b = spawn(process.execPath, ['-e', process.argv[1], process.argv[2]], { detached: true, stdio: 'ignore', windowsHide: true }); b.unref(); process.stdout.write(String(b.pid));`;
	const r = spawnSync(process.execPath, ['-e', aCode, bCode, pl], { encoding: 'utf8', windowsHide: true, env: { ...process.env, HIVE5C_CTAG: tag, HIVE5C_CLABEL: cl } });
	const pid = Number(r.stdout.trim());
	assert.ok(pid > 0, `没起来：${r.stderr}`);
	return { parent: { pid, label: pl }, child: { pid: 0, label: cl } };
}
// 测试进程直接起的子进程（还连着“调度器”）：命令行里带工作区路径也不该被清扫
function child(tag: string): Proc {
	const label = `${RUN_TAG}:${++seq}`;
	const c = spawn(process.execPath, ['-e', WAIT, tag, label], { stdio: 'ignore', windowsHide: true });
	handles.push(c);
	return { pid: c.pid!, label };
}
// 不在名单里的程序名：把 node.exe 硬链接成另一个名字（同一个盘；不行就复制）
function oddExe(env: Env): string {
	const f = path.join(env.root, 'hive-probe-tool.exe');
	if (!fs.existsSync(f)) {
		try {
			fs.linkSync(process.execPath, f);
		} catch {
			fs.copyFileSync(process.execPath, f);
		}
	}
	return f;
}

test('K10：挑残留进程的规则——名单里的程序、命令行带工作区路径（正反斜杠、大小写、JSON 双反斜杠都认）、父进程已经没了的孤儿才挑（只挑根）；父进程活着的（你开的终端）、调度器自己 / 祖先 / 子孙、别的路径、名单外的、git、复制出来的同名文件夹、这一轮之前起的都不挑', () => {
	const dir = 'C:\\Temp\\hive 测试#1\\蜂窝 #1\\p-3\\隔间\\#1-dsh';
	const self = 5000;
	const T = 1_800_000_000_000;
	const row = (pid: number, ppid: number, name: string, cmd: string | null, created = T + pid): ProcRow => ({ pid, ppid, name, cmd, created });
	const rows: ProcRow[] = [
		row(1, 0, 'explorer.exe', null, T - 100_000),
		row(10, 1, 'cmd.exe', `cmd.exe /c cd /d "${dir}" && node src/cli.ts`, T - 50_000),
		row(self, 10, 'node.exe', `node.exe "${dir}\\x.js"`, T - 40_000),
		row(5001, self, 'git.exe', `git -C "${dir}" status`),
		row(5002, 5001, 'node.exe', `node "${dir}\\y.js"`),
		// 孤儿：DSH 外壳、大写正斜杠路径的 node、JSON 双反斜杠的 pwsh；孤儿的子进程 bash 不单独挑（/T 一起带走）
		row(101, 999, 'DeepSeek Harness.exe', `"C:\\DSH\\DeepSeek Harness.exe" C:\\x\\runner.js --workspace ${dir}`),
		row(102, 999, 'node.exe', `node -e 1 ${dir.toUpperCase().replace(/\\/g, '/')}/src`),
		row(103, 999, 'pwsh.exe', `pwsh -c "{\\"cwd\\":\\"${dir.replace(/\\/g, '\\\\')}\\"}"`),
		row(104, 101, 'bash.exe', `bash -lc "cd '${dir}'"`),
		// 父进程号被一个更晚起的进程重新用了：原来的父进程已经没了，算孤儿
		row(105, 106, 'node.exe', `node "${dir}\\z.js"`, T + 105),
		row(106, 1, 'conhost.exe', null, T + 9_000),
		// 你自己开的终端（资源管理器“在此处打开…”）和在里面起的东西：父进程活着，不动（挑错 正确性 1 / 安全 2）
		row(500, 1, 'powershell.exe', `powershell.exe -noexit -command Set-Location -literalPath '${dir}'`),
		row(501, 1, 'cmd.exe', `cmd.exe /s /k pushd "${dir}"`),
		row(502, 500, 'node.exe', `node "${dir}\\server.js"`),
		// 别的工具在查隔间：父进程是活着的 claude / codex
		row(510, 1, 'claude.exe', 'claude.exe'),
		row(511, 510, 'bash.exe', `bash -c "cd ${dir.replace(/\\/g, '/')} && git status"`),
		// 不该挑的孤儿：只是前缀相同、别的路径、名单外、没命令行、.bak、git（挑错 正确性 4）、复制出来的文件夹（挑错 安全 5）
		row(201, 999, 'node.exe', `node "${dir.replace('#1-dsh', '#10-dsh')}\\a.js"`),
		row(202, 999, 'node.exe', 'node C:\\Temp\\别的工作区\\a.js'),
		row(203, 999, 'Code.exe', `Code.exe "${dir}"`),
		row(204, 999, 'node.exe', null),
		row(205, 999, 'node.exe', `node "${dir}.bak\\a.js"`),
		row(206, 999, 'git.exe', `git -C "${dir}" commit -m x`),
		row(207, 999, 'cmd.exe', `cmd.exe /s /k pushd "${dir} - 副本"`),
		row(208, 999, 'node.exe', `node "${dir} (2)\\a.js"`),
		// 这一轮开工以前就有的孤儿（since 用）
		row(301, 999, 'node.exe', `node "${dir}\\old.js"`, T - 60_000),
	];
	assert.deepEqual(
		pickStrays(rows, [dir], self).map((r) => r.pid),
		[101, 102, 103, 105, 301],
	);
	// 中止一轮后的清扫：只挑这一轮开工以后起的（301 是这一轮之前的）
	assert.deepEqual(
		pickStrays(rows, [dir], self, { since: T }).map((r) => r.pid),
		[101, 102, 103, 105],
	);
	// 目录记错成盘符根目录 / 一层目录 / 相对路径：一律不扫
	assert.deepEqual(pickStrays(rows, ['C:\\', 'C:\\Temp', 'p-3\\隔间'], self), []);
	assert.equal(sweepableDir('C:\\'), false);
	assert.equal(sweepableDir('C:\\a\\b'), true);
	assert.equal(cmdHasDir('node C:/A/B/c.js', 'c:\\a\\b'), true);
	assert.equal(cmdHasDir('node C:/A/Bc/c.js', 'c:\\a\\b'), false);
	// 路径边界：复制出来的文件夹、网络盘路径不被别的盘上的同名路径冒认
	assert.equal(cmdHasDir('pushd "C:\\a\\#1-dsh - 副本"', 'C:\\a\\#1-dsh'), false);
	assert.equal(cmdHasDir('pushd "C:\\a\\#1-dsh"', 'C:\\a\\#1-dsh'), true);
	assert.equal(cmdHasDir('--workspace=C:\\a\\#1-dsh --x', 'C:\\a\\#1-dsh'), true);
	assert.equal(cmdHasDir('node C:\\nas\\share\\w\\a.js', '\\\\nas\\share\\w'), false);
	assert.equal(cmdHasDir('node "\\\\nas\\share\\w\\a.js"', '\\\\nas\\share\\w'), true);
	assert.equal(SWEEP_NAMES.has('git.exe'), false);
	// 在 node --test 起的测试进程里，不写 sweep = 不扫（原有测试不多等查进程表；挑错 测试质量 4）
	assert.equal(defaultSweep(), false);
});

// 假的清扫：记下每次扫了哪些目录、since 是多少；可以设成慢 / 报错 / 有没结束掉的
type FakeSweep = ((dirs: string[], opts?: SweepOpts) => Promise<SweepResult>) & { calls: { dirs: string[]; since: number | null; at: number }[] };
function fakeSweep(opts: { delayMs?: number; throwIt?: () => boolean; result?: SweepResult; onCall?: (dirs: string[]) => void } = {}): FakeSweep {
	const calls: FakeSweep['calls'] = [];
	const f = (async (dirs: string[], o?: SweepOpts) => {
		calls.push({ dirs, since: o?.since ?? null, at: Date.now() });
		opts.onCall?.(dirs);
		if (opts.delayMs) await sleep(opts.delayMs);
		if (opts.throwIt?.()) throw new Error('查进程坏了');
		return opts.result ?? { killed: [], error: null };
	}) as FakeSweep;
	f.calls = calls;
	return f;
}

test('K10（挑错 测试质量 3）：判断难度 / 复核这类辅助轮（runAux）——取消、超时、审计叫停、只有中止信号（预算叫停）的扫，正常结束 / 出错的不扫；传这一轮开工的时间；清扫报错只记日志、这一轮照常收尾', async () => {
	const env = await setupEnv();
	let throwIt = false;
	const sweep = fakeSweep({
		throwIt: () => throwIt,
		result: { killed: [{ pid: 7, ppid: 1, name: 'node.exe', cmd: 'x' }], failed: [{ proc: { pid: 8, ppid: 1, name: 'pwsh.exe', cmd: 'y' }, why: 'taskkill 退出码 1' }], error: null },
	});
	const logs: string[] = [];
	const runner = new Runner({ cfg: env.cfg, store: env.store, adapters: {}, log: (m) => logs.push(m), team: false, sweep });
	const id = env.store.createTask({ project: 'p', title: '复核的活', spec: 's', allow: ['src/**'], readonly: [], agent: 'dsh', maxAttempts: 2 });
	const t = env.store.getTask(id)!;
	const ws = path.join(env.root, 'wt', '_review-1');
	const cases: [string, boolean, boolean][] = [
		['cancelled', false, true],
		['timeout', false, true],
		['killed', false, true],
		['completed', true, true],
		['completed', false, false],
		['error', false, false],
	];
	for (const [outcome, aborted, swept] of cases) {
		const ac = new AbortController();
		if (aborted) ac.abort();
		let startedAt = 0;
		const before = Date.now();
		const n = sweep.calls.length;
		const adapter = {
			name: 'claude',
			async run() {
				startedAt = Date.now();
				return result({ outcome: outcome as never });
			},
		};
		const { r } = await runner.runAux(t, adapter, ws, 'p', 'review', ac.signal);
		assert.equal(r.outcome, outcome);
		assert.equal(sweep.calls.length - n, swept ? 1 : 0, `${outcome}${aborted ? '（中止信号）' : ''}`);
		if (swept) {
			const c = sweep.calls[sweep.calls.length - 1];
			assert.deepEqual(c.dirs, [ws]);
			assert.ok(c.since !== null && c.since >= before && c.since <= startedAt, `since=${c.since}`);
		}
	}
	// 结束了的、没结束掉的都记进事件和日志
	const ev = env.store.db.prepare(`select message from events where task_id = ? and kind = 'sweep'`).all(id) as { message: string }[];
	assert.equal(ev.length, 4);
	assert.match(ev[0].message, /结束了 1 个还占着工作区的残留进程：node\.exe（7）/);
	assert.match(ev[0].message, /有 1 个残留进程没结束掉：pwsh\.exe（8，taskkill 退出码 1）/);
	// 清扫报错：这一轮照常收尾（这一轮的记录写完），只记一句日志
	throwIt = true;
	const { attemptId } = await runner.runAux(t, { name: 'claude', run: async () => result({ outcome: 'cancelled' }) }, ws, 'p', 'review', new AbortController().signal);
	const a = env.store.db.prepare(`select outcome from attempts where id = ?`).get(attemptId) as { outcome: string };
	assert.equal(a.outcome, 'cancelled');
	assert.ok(logs.some((l) => /清扫残留进程没做成：查进程坏了/.test(l)), logs.join('\n'));
});

test('K10（挑错 测试质量 4）：清扫很慢（每次 1.5 秒）时，普通任务取消后照样是“已取消”；调度器退出时被打断的工作组的活先放回任务池、最后一起扫一次，退出流程照常走完', async () => {
	const env = await setupEnv();
	fastTeam(env);
	await fixMain(env);
	const fx = await makeTeam(env, ['dsh']);
	const item1 = await teamTask(env, fx, fx.members[0], { status: 'pooled', title: 'S 活' });
	const statusAtSweep: string[] = [];
	const sweep = fakeSweep({ delayMs: 1500, onCall: () => statusAtSweep.push(env.store.getTask(item1)!.status) });
	const started = new Set<string>();
	const waitAbort = (i: AgentRunInput) => new Promise<void>((resolve) => (i.signal.aborted ? resolve() : i.signal.addEventListener('abort', () => resolve(), { once: true })));
	const adapter = {
		name: 'dsh',
		async run(i: AgentRunInput) {
			started.add(i.worktree);
			await waitAbort(i);
			return result({ outcome: 'cancelled', sessionId: 's-1' });
		},
	};
	const runner = new Runner({ cfg: env.cfg, store: env.store, adapters: { dsh: adapter }, log: () => {}, teamOptions: { viewGapMs: 0, permExec: noExec }, sweep });
	// 普通任务被取消
	const plain = env.store.createTask({ project: 'p', title: '普通活', spec: 's', allow: ['src/**'], readonly: [], agent: 'dsh', maxAttempts: 2 });
	runner.tick();
	await until(() => started.size === 2, '两件都开工了');
	env.store.updateTask(plain, { status: 'cancelled', reason: '你取消了' });
	runner.tick();
	await until(() => !runner.active.has(plain), '普通活收尾');
	assert.equal(env.store.getTask(plain)!.status, 'cancelled');
	assert.equal(sweep.calls.length, 1, '普通活取消后扫了一次');
	// 调度器退出：工作组的活被打断，先放回任务池；清扫在 stop() 最后一起做
	await runner.stop();
	assert.equal(env.store.getTask(item1)!.status, 'pooled', '放回了任务池');
	assert.equal(sweep.calls.length, 2, '退出时一起扫了一次');
	assert.deepEqual(sweep.calls[1].dirs, [fx.members[0].dir]);
	assert.equal(statusAtSweep[1], 'pooled', '扫的时候活已经放回任务池了（清扫慢不拖慢放回）');
	assert.equal(runner.stopping, false, '退出流程走完了');
});

test('K10：查进程表能拿到中文命令行和启动时间；中文路径的孤儿被结束', { skip: !IS_WIN }, async () => {
	const rows = await listProcs();
	assert.ok(rows.length > 10);
	const me = rows.find((r) => r.pid === process.pid);
	assert.ok(me && me.cmd, '自己的命令行');
	assert.ok(me.created && Math.abs(me.created - (Date.now() - process.uptime() * 1000)) < 60_000, `启动时间对得上：${me.created}`);
	// 拿自己命令行里的目录（测试文件所在的目录）来挑：自己和父进程都不在结果里（只挑，不结束）
	const picked = pickStrays(rows, [path.join(CODE_ROOT, 'test'), CODE_ROOT]).map((r) => r.pid);
	assert.ok(!picked.includes(process.pid));
	assert.ok(!picked.includes(process.ppid));
	// 中文路径的孤儿进程：命令行里的中文读出来是对的，sweepStrays 结束的正好是它
	const env = await setupEnv();
	const dir = path.join(env.root, '隔间', '#1-dsh');
	const p = orphan(dir);
	try {
		const row = (await listProcs()).find((r) => r.pid === p.pid);
		assert.ok(row?.cmd && cmdHasDir(row.cmd, dir), JSON.stringify(row));
		assert.deepEqual(
			(await sweepStrays([dir])).killed.map((r) => r.pid),
			[p.pid],
		);
		assert.ok(await waitGone(p));
	} finally {
		await killMine();
	}
});

test('K10（挑错 测试质量 8）：调度器自己就是命令行带工作区路径的孤儿时也不结束自己——它自己调 sweepStrays，结束了同目录的另一个孤儿，自己还活着', { skip: !IS_WIN }, async () => {
	const env = await setupEnv();
	const ws = path.join(env.root, '隔间', '#2-dsh');
	fs.mkdirSync(ws, { recursive: true });
	const victim = orphan(ws);
	const out = path.join(env.root, 'self-sweep.json');
	const label = `${RUN_TAG}:${++seq}`;
	const url = pathToFileURL(path.join(CODE_ROOT, 'src', 'sweep.ts')).href;
	const selfCode = `import fs from 'node:fs'; const { sweepStrays } = await import(${JSON.stringify(url)}); const res = await sweepStrays([process.argv[1]]); fs.writeFileSync(process.argv[2] + '.tmp', JSON.stringify({ me: process.pid, killed: res.killed.map((p) => p.pid), error: res.error })); fs.renameSync(process.argv[2] + '.tmp', process.argv[2]); ${WAIT}`;
	// 中间人起一个脱离的“调度器”后马上退出：它就成了命令行里带工作区路径的孤儿 node.exe
	const aCode = `const { spawn } = require('node:child_process'); const c = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', process.argv[1], process.argv[2], process.argv[3], process.argv[4]], { detached: true, stdio: 'ignore', windowsHide: true }); c.unref(); process.stdout.write(String(c.pid));`;
	const r = spawnSync(process.execPath, ['-e', aCode, selfCode, ws, out, label], { encoding: 'utf8', windowsHide: true });
	const self = { pid: Number(r.stdout.trim()), label };
	try {
		await until(() => fs.existsSync(out), '“调度器”扫完了', 60_000);
		const res = JSON.parse(fs.readFileSync(out, 'utf8')) as { me: number; killed: number[]; error: string | null };
		assert.equal(res.error, null);
		assert.equal(res.me, self.pid);
		assert.deepEqual(res.killed, [victim.pid], '只结束了同目录的另一个孤儿');
		assert.ok(await waitGone(victim));
		assert.ok(await isLive(self), '“调度器”自己还活着');
	} finally {
		await killMine();
	}
});

test('K10：普通任务被取消：这一轮结束后，命令行里带它工作区路径的孤儿进程被结束；父进程活着的、别的路径的、名单外程序的、还连着调度器的不动；事件里记了一句', { skip: !IS_WIN }, async () => {
	const env = await setupEnv();
	const exe = oddExe(env);
	const ps: Record<string, Proc> = {};
	let started = false;
	const other = path.join(env.root, '别的工作区', 'x');
	const adapter = {
		name: 'dsh',
		async run(i: AgentRunInput) {
			// AI 起的子进程：父进程（中间人）已经退出，整树结束结束不到它们（K10 现场）。路径故意用正斜杠、大写
			ps.stray = orphan(i.worktree.replace(/\\/g, '/').toUpperCase());
			ps.inside = orphan(path.join(i.worktree, 'src', 'a.js'));
			ps.other = orphan(other);
			ps.odd = orphan(i.worktree, exe);
			const t = liveParentChild(i.worktree);
			ps.termParent = t.parent;
			ps.termChild = t.child;
			ps.linked = child(i.worktree);
			started = true;
			await new Promise<void>((resolve) => (i.signal.aborted ? resolve() : i.signal.addEventListener('abort', () => resolve(), { once: true })));
			return result({ outcome: 'cancelled', sessionId: null });
		},
	};
	const id = env.store.createTask({ project: 'p', title: '会被取消的活', spec: 's', allow: ['src/**'], readonly: [], agent: 'dsh', maxAttempts: 2 });
	const runner = new Runner({ cfg: env.cfg, store: env.store, adapters: { dsh: adapter }, log: () => {}, team: false, sweep: sweepStrays });
	try {
		runner.tick();
		await until(() => started, 'AI 起好子进程');
		// 等 B 把 C 起好（C 是 B 起的，晚一点才出现）
		const end = Date.now() + 20_000;
		while (!(await isLive(ps.termChild)) && Date.now() < end) await sleep(200);
		assert.ok(await isLive(ps.termChild), '“终端”里的进程起来了');
		env.store.updateTask(id, { status: 'cancelled', reason: '你取消了' });
		runner.tick();
		await Promise.allSettled([...runner.active.values()].map((a) => a.done));
		assert.equal(env.store.getTask(id)!.status, 'cancelled');
		assert.ok(await waitGone(ps.stray), '带工作区路径的孤儿被结束了');
		assert.ok(await waitGone(ps.inside), '路径在工作区里面的也算');
		const live = await liveLabels();
		assert.ok(live.has(ps.other.label), '别的路径的不动');
		assert.ok(live.has(ps.odd.label), '名单外的程序不动');
		assert.ok(live.has(ps.termParent.label) && live.has(ps.termChild.label), '父进程还活着的（像你开的终端）不动');
		assert.ok(live.has(ps.linked.label), '还连着调度器的（调度器自己的子进程）不动');
		const ev = env.store.db.prepare(`select message from events where task_id = ? and kind = 'sweep'`).all(id) as { message: string }[];
		assert.equal(ev.length, 1, JSON.stringify(ev));
		assert.match(ev[0].message, /结束了 2 个还占着工作区的残留进程/);
	} finally {
		await killMine();
	}
	for (const p of Object.values(ps)) assert.ok(await waitGone(p, 10_000), `测试自己起的 ${p.label} 没留下`);
});

test('K10：超时结束的一轮也清扫（只扫这一轮开工以后起的）；正常结束的一轮不扫', { skip: !IS_WIN }, async () => {
	const env = await setupEnv();
	const ps: Proc[] = [];
	const calls: { dirs: string[]; since: number | null }[] = [];
	const runStarts: number[] = [];
	let n = 0;
	const testStart = Date.now();
	const adapter = {
		name: 'dsh',
		async run(i: AgentRunInput) {
			n++;
			runStarts.push(Date.now());
			ps.push(orphan(i.worktree));
			return result(n === 1 ? { outcome: 'timeout', sessionId: null } : { sessionId: null });
		},
	};
	const id = env.store.createTask({ project: 'p', title: '会超时的活', spec: 's', allow: ['src/**'], readonly: [], agent: 'dsh', maxAttempts: 2 });
	const sweep = async (dirs: string[], o?: SweepOpts) => {
		calls.push({ dirs, since: o?.since ?? null });
		return sweepStrays(dirs, o);
	};
	const runner = new Runner({ cfg: env.cfg, store: env.store, adapters: { dsh: adapter }, log: () => {}, team: false, sweep });
	try {
		await runner.drain();
		assert.ok(n >= 2, `跑了 ${n} 轮`);
		assert.equal(calls.length, 1, '只有超时那一轮扫了');
		assert.equal(calls[0].dirs[0], env.store.getTask(id)!.worktree);
		assert.ok(calls[0].since !== null && calls[0].since >= testStart && calls[0].since <= runStarts[0], '传了这一轮开工的时间');
		assert.ok(await waitGone(ps[0]), '超时那一轮的残留被结束');
		assert.ok(await isLive(ps[1]), '正常结束的那一轮不扫（它的子进程是它自己的事）');
	} finally {
		await killMine();
	}
});

test('K10：组长这一轮被中止（调度器退出）后清扫组长目录、组聊里记一条；“清理文件夹”前也清扫，占着隔间的残留进程先结束', { skip: !IS_WIN }, async () => {
	const env = await setupEnv();
	fastTeam(env);
	const ps: Proc[] = [];
	let started = false;
	const adapter = splitAdapter(
		[
			async (i) => {
				ps.push(orphan(i.worktree));
				started = true;
				await new Promise<void>((resolve) => (i.signal.aborted ? resolve() : i.signal.addEventListener('abort', () => resolve(), { once: true })));
				return { outcome: 'cancelled' };
			},
		],
		[],
	);
	const runner = new Runner({ cfg: env.cfg, store: env.store, adapters: { dsh: adapter }, log: () => {}, teamOptions: { viewGapMs: 0, permExec: noExec }, sweep: sweepStrays });
	const { teamId } = await createTeam(env.cfg, env.store, { project: 'p', title: '会被打断', goal: 'g', leader: { agent: 'dsh' }, members: [{ agent: 'dsh' }] });
	try {
		runner.tick();
		await until(() => started, '组长开工');
		await runner.stop();
		assert.ok(await waitGone(ps[0]), '组长目录里的残留被结束');
		assert.ok(messagesOf(env.store, teamId).some((m) => m.dst === 'all' && /【系统】#\d+ 调度器退出时.*结束了 1 个还占着工作区的残留进程/.test(m.plain)), '组聊里记了一条（挑错 体验 7）');
		// 清理文件夹：组结束了，隔间里有一个残留进程占着
		const fx = await makeTeam(env, ['dsh'], { status: 'done' });
		const stray = orphan(path.join(fx.members[0].dir, 'src'));
		ps.push(stray);
		const recycled: string[] = [];
		let liveAtRecycle: boolean | null = null;
		const r = await cleanupTeam(env.cfg, env.store, fx.teamId, {
			recycle: async (d) => {
				// 回收之前残留进程已经被结束了
				if (liveAtRecycle === null) liveAtRecycle = await isLive(stray);
				recycled.push(d);
			},
			sweep: sweepStrays,
		});
		assert.equal(liveAtRecycle, false, '放进回收站前残留进程已经结束');
		assert.ok(recycled.includes(fx.members[0].dir), JSON.stringify(r));
		assert.match(r.message, /清理前结束了 1 个还占着文件夹的残留进程/);
	} finally {
		await killMine();
	}
});

test('K10（挑错 正确性 3 / 安全 4 / 体验 6）：“清理文件夹”先清扫、再另存 drop 分支；没结束掉的、查进程出错的都写进结果', async () => {
	const env = await setupEnv();
	const fx = await makeTeam(env, ['dsh'], { status: 'done' });
	write(fx.members[0].dir, 'src/later.js', 'export const later = 1;\n');
	const dropsAtSweep: string[] = [];
	const sweep = fakeSweep({
		onCall: () => {
			const r = spawnSync(GIT, ['-C', env.repo, 'for-each-ref', '--format=%(refname:short)', `refs/heads/team/${fx.teamId}/drop-*`], { encoding: 'utf8', windowsHide: true });
			dropsAtSweep.push(r.stdout.trim());
		},
		result: { killed: [{ pid: 11, ppid: 1, name: 'DeepSeek Harness.exe', cmd: 'x' }], failed: [{ proc: { pid: 12, ppid: 1, name: 'node.exe', cmd: 'y' }, why: 'taskkill 退出码 1' }], error: null },
	});
	const res = await cleanupTeam(env.cfg, env.store, fx.teamId, { recycle: () => {}, sweep });
	assert.equal(sweep.calls.length, 1);
	assert.ok(sweep.calls[0].dirs.includes(fx.members[0].dir));
	assert.equal(dropsAtSweep[0], '', '清扫的时候还没另存（清扫在另存之前）');
	assert.equal(res.saved.length, 1, '之后照常另存');
	assert.match(res.message, /清理前结束了 1 个还占着文件夹的残留进程：DeepSeek Harness\.exe（11）/);
	assert.match(res.message, /有 1 个占着文件夹的残留进程没结束掉：node\.exe（12，taskkill 退出码 1）/);
	// 查进程出错：照样清理，结果里说明
	const fx2 = await makeTeam(env, ['dsh'], { status: 'done' });
	const res2 = await cleanupTeam(env.cfg, env.store, fx2.teamId, {
		recycle: () => {
			throw new Error('EBUSY: resource busy or locked');
		},
		sweep: fakeSweep({ result: { killed: [], error: '查进程失败（退出码 1）' } }),
	});
	assert.match(res2.message, /查残留进程没做成（查进程失败（退出码 1））/);
	assert.match(res2.message, /EBUSY/);
});
