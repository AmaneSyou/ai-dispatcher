// 第 3a 步：任务池派活、组员持续接活、合进工作组分支、冲突交给组长、连续上限换会话、组长 assign、重启恢复。
// 全部假代理、临时目录里新建的 git 仓库，不调用任何真实 AI、不碰真实仓库
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { AgentRunInput } from '../src/adapters/types.ts';
import { git } from '../src/git.ts';
import { liveClaims } from '../src/team/claims.ts';
import type { PoolItem } from '../src/team/create.ts';
import { createTeam, insertPoolItems } from '../src/team/create.ts';
import { mergeIntoTeam } from '../src/team/merge-team.ts';
import { assignWork, pooledItem } from '../src/team/pool.ts';
import { leaderRules } from '../src/team/prompts.ts';
import { recoverTeams } from '../src/team/recover.ts';
import { getMember, getTeam, issuesOf, membersOf, messagesOf, teamTasks, tx, updateMember, wakesOf } from '../src/team/store.ts';
import { beat, fakeAdapter, GIT, makeTeam, openWindow, result, runHive, setupEnv } from './team-helpers.ts';
import type { Env } from './team-helpers.ts';
import { draft, fastTeam, leadRunner, planText, pump, splitAdapter, until } from './team-lead-helpers.ts';

const write = (dir: string, rel: string, text: string) => {
	fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
	fs.writeFileSync(path.join(dir, rel), text);
};

// 项目主干先修好 add（建组之前），之后每件活只改自己的文件，单元测试都能过
async function fixMain(env: Env): Promise<void> {
	write(env.repo, 'src/add.js', 'export const add = (a, b) => a + b;\n');
	await git(GIT, env.repo, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-am', '修好 add']);
}

// 项目主干现在的样子：分支指向、当前检出、工作区是否干净
async function mainState(env: Env): Promise<string> {
	const sha = (await git(GIT, env.repo, ['rev-parse', 'main'])).trim();
	const head = (await git(GIT, env.repo, ['symbolic-ref', '--short', 'HEAD'])).trim();
	const st = (await git(GIT, env.repo, ['status', '--porcelain'])).trim();
	return `${sha} ${head} [${st}]`;
}

const show = async (env: Env, ref: string, file: string) => (await git(GIT, env.repo, ['show', `${ref}:${file}`]).catch(() => '')).trim();

// 组长被叫醒时什么都不用做的一轮
const idleLead = () => ({ finalText: '看过了，暂时不用派' });

test('端到端：组长拆活进池 → 两家组员各领一件做完 → 合进工作组分支 → 隔间更新 → 同一会话接下一件（带上一件和队友改动）→ 空了叫醒组长；主干不变', async () => {
	const env = await setupEnv();
	env.cfg.agents.claude = { enabled: true, concurrency: 1, maxAttempts: 2, timeoutMinutes: 1 };
	fastTeam(env);
	await fixMain(env);
	const ids: Record<string, number> = {};
	let tasksOut = { code: -1, out: '' };
	let claimOut = { code: -1, out: '' };
	const lead = splitAdapter(
		[
			() => ({
				finalText: planText([
					{ title: '写 a 模块', spec: '新建 src/a.js', allow: ['src/a.js'], to: 1, why: '后面要用' },
					{ title: '改 b', spec: '把 b 改成 2', allow: ['src/b.js'], to: 2, why: '需求变了' },
					{ title: '写 c 模块', spec: '新建 src/c.js，用到 b', allow: ['src/c.js'], to: 1, depends_on: [2], why: '要等 b 改完' },
					{ title: '写 d 模块', spec: '新建 src/d.js', allow: ['src/d.js'], to: 'any', agent: 'claude', why: '谁有空谁做' },
				]),
			}),
			idleLead,
			idleLead,
			idleLead,
			idleLead,
			idleLead,
		],
		[
			// 1 号（DeepSeek）第 1 件：认领、看任务清单（后面排着 c）、写 a
			async (i) => {
				claimOut = await runHive(i.worktree, ['claim', 'src/a.js'], null);
				tasksOut = await runHive(i.worktree, ['tasks'], null);
				write(i.worktree, 'src/a.js', 'export const a = 1;\n');
				return { finalText: '写好了 a，node --test 通过', sessionId: 's-1' };
			},
			// 1 号第 2 件（同一会话）：隔间里已经有 2 号改的 b
			(i) => {
				assert.match(fs.readFileSync(path.join(i.worktree, 'src', 'b.js'), 'utf8'), /b = 2/, '隔间更新到了工作组分支最新');
				assert.ok(fs.existsSync(path.join(i.worktree, 'src', 'a.js')), '上一件也在');
				write(i.worktree, 'src/c.js', "import { b } from './b.js';\nexport const c = b + 1;\n");
				return { finalText: '写好了 c', sessionId: 's-1b' };
			},
		],
	);
	const claude = fakeAdapter(
		[
			(i) => {
				write(i.worktree, 'src/b.js', 'export const b = 2;\n');
				return { finalText: '改好了 b', sessionId: 'c-1' };
			},
			(i) => {
				write(i.worktree, 'src/d.js', 'export const d = 4;\n');
				return { finalText: '写好了 d', sessionId: 'c-1b' };
			},
		],
		'claude',
	);
	const { runner, logs } = leadRunner(env, { dsh: lead, claude });
	const { teamId, leaderTaskId } = await createTeam(env.cfg, env.store, {
		project: 'p',
		title: '持续接活',
		goal: '把 a b c d 都做好',
		leader: { agent: 'dsh' },
		members: [
			{ agent: 'dsh', model: 'deepseek-chat' },
			{ agent: 'claude', model: 'claude-opus-5-5', effort: 'high' },
		],
		review: false,
	});
	const before = await mainState(env);
	const [s1, s2] = membersOf(env.store, teamId).filter((m) => m.role === 'member');
	const items = () => teamTasks(env.store, teamId).filter((t) => t.kind !== 'team-lead');
	const stop = pump(runner);
	try {
		// 第 5d 步挑错（测试质量 15）：只放宽等待上限 90 → 180 秒（全套并行跑、机器忙时这一步要 100 秒以上；单独跑 24 秒），期望不变
		await until(() => items().length === 4 && items().every((t) => t.status === 'merged'), `四件都合进去\n${logs.join('\n')}\n${JSON.stringify(items().map((t) => [t.id, t.status, t.reason]))}`, 180_000);
		const idles = () => messagesOf(env.store, teamId).filter((m) => m.kind === 'idle').length;
		await until(() => idles() === 2 && lead.leaderInputs.some((x) => /【空闲】/.test(x.prompt)) && env.store.getTask(leaderTaskId)!.status === 'split', '两个组员都空了、叫醒了组长', 60_000);
	} finally {
		stop();
		await runner.stop();
	}
	for (const t of items()) ids[t.title] = t.id;
	const A = ids['写 a 模块'];
	const B = ids['改 b'];
	const C = ids['写 c 模块'];
	const D = ids['写 d 模块'];
	// 两家各做各的，同一座位同一个隔间
	assert.equal(lead.memberInputs.length, 2);
	assert.equal(claude.inputs.length, 2);
	assert.equal(lead.memberInputs[0].worktree, s1.dir);
	assert.equal(lead.memberInputs[1].worktree, s1.dir, '同一个隔间');
	assert.equal(claude.inputs[0].worktree, s2.dir);
	// 同一会话接下一件
	assert.equal(lead.memberInputs[0].sessionId, null);
	assert.equal(lead.memberInputs[1].sessionId, 's-1', '1 号第 2 件接着用第 1 件的会话');
	assert.equal(claude.inputs[1].sessionId, 'c-1', '2 号第 2 件接着用第 1 件的会话');
	assert.equal(getMember(env.store, s1.id)!.session_id, 's-1b', '会话记在座位上');
	// 第 1 件：完整组规 + 为什么做 + 组目标
	const p1 = lead.memberInputs[0].prompt;
	assert.match(p1, /你在一个工作组里/);
	assert.match(p1, /为什么要做这件\n后面要用/);
	assert.match(p1, /把 a b c d 都做好/);
	assert.match(p1, /队友现在在做什么/);
	// 第 2 件：短版（不重复组规），写了上一件做了什么、别人改了哪些文件、这件为什么做
	const p2 = lead.memberInputs[1].prompt;
	assert.match(p2, new RegExp(`上一件 #${A}「写 a 模块」已经验收通过`));
	assert.match(p2, /写好了 a/);
	assert.match(p2, new RegExp(`2 号（Claude）做的 #${B}「改 b」：src/b\\.js`));
	assert.match(p2, new RegExp(`下一件：#${C}「写 c 模块」`));
	assert.match(p2, /为什么要做这件\n要等 b 改完/);
	assert.doesNotMatch(p2, /## 你在一个工作组里/);
	assert.match(p2, /工作组提醒/);
	// 第 1 件里运行的 hive tasks / claim：看得到后面排着的 c
	assert.equal(tasksOut.code, 0, tasksOut.out);
	assert.match(tasksOut.out, new RegExp(`正在做】#${A}`));
	assert.match(tasksOut.out, new RegExp(`后面排着：\\n  #${C}「写 c 模块」（等 #${B} 合进去后开始）`));
	assert.equal(claimOut.code, 0, claimOut.out);
	assert.equal(liveClaims(env.store, teamId).length, 0, '合进去以后认领放掉了');
	// “谁有空谁做”的活派到 2 号：带上座位的模型 / 强度
	const d = env.store.getTask(D)!;
	assert.equal(d.member_id, s2.id);
	assert.equal(d.model, 'claude-opus-5-5');
	assert.equal(d.effort, 'high');
	assert.equal(claude.inputs[1].model, 'claude-opus-5-5');
	assert.equal(claude.inputs[1].effort, 'high');
	// 指定了座位的活一开始就带着座位的模型
	assert.equal(lead.memberInputs[0].model, 'deepseek-chat');
	// 工作组分支里四件都有；每件一个合并提交
	const tb = getTeam(env.store, teamId)!.team_branch;
	assert.equal(await show(env, tb, 'src/a.js'), 'export const a = 1;');
	assert.equal(await show(env, tb, 'src/b.js'), 'export const b = 2;');
	assert.match(await show(env, tb, 'src/c.js'), /c = b \+ 1/);
	assert.equal(await show(env, tb, 'src/d.js'), 'export const d = 4;');
	for (const t of items()) assert.ok(t.merge_sha, `#${t.id} 有合并提交`);
	assert.ok(items().every((t) => t.team_item === 1 && pooledItem(t)));
	// 项目主干完全没变
	assert.equal(await mainState(env), before, '项目主干、当前检出、工作区都没变');
	assert.equal(await show(env, 'main', 'src/a.js'), '');
	// 座位：各做了 2 件，现在空闲
	assert.equal(getMember(env.store, s1.id)!.done_count, 2);
	assert.equal(getMember(env.store, s2.id)!.done_count, 2);
	assert.equal(getMember(env.store, s1.id)!.state, 'idle');
	// 组员空了：通知组长、叫醒它
	const msgs = messagesOf(env.store, teamId);
	assert.ok(msgs.some((m) => m.kind === 'idle' && /1 号（DeepSeek）空了/.test(m.plain)));
	assert.ok(msgs.some((m) => m.kind === 'idle' && /2 号（Claude）空了/.test(m.plain)));
	assert.ok(wakesOf(env.store, teamId).some((w) => /有组员空了/.test(w.reason)));
	assert.equal(msgs.filter((m) => m.kind === 'idle' && /1 号/.test(m.plain)).length, 1, '同一个座位空着只通知一次');
	assert.ok(msgs.some((m) => m.kind === 'merge_team' && new RegExp(`#${C}`).test(m.plain)));
	assert.ok(msgs.some((m) => m.kind === 'assign' && /同一个会话连续第 2 件/.test(m.plain)));
	// hive team 看得到最近的派活 / 合并
	const team = await runHive(s1.dir, ['team'], null);
	assert.match(team.out, /最近的动态/);
	assert.match(team.out, /【合并】/);
});

test('冲突：两人改同一个文件 → 后合的冲突、工作组分支不动 → 通知组长 → 组长 assign 派人 → 在隔间里解决 → 合进去', async () => {
	const env = await setupEnv();
	env.cfg.agents.dsh.concurrency = 3;
	fastTeam(env);
	await fixMain(env);
	const ids: Record<string, number> = {};
	const item = (title: string) => () => teamTasks(env.store, ids.team).find((t) => t.title === title)!;
	let assignOut = { code: -1, out: '' };
	let conflictSeen = '';
	const adapter = splitAdapter(
		[
			() => ({
				finalText: planText([
					{ title: '一号改 add', spec: '加注释', allow: ['src/add.js'], to: 1 },
					{ title: '二号改 add', spec: '换个写法', allow: ['src/add.js'], to: 2 },
				]),
			}),
			// 之后每次叫醒：看到冲突就把冲突的活交回原来的人（不写座位），别的（组员空了）不用管
			...Array.from({ length: 8 }, () => async (i: AgentRunInput) => {
				const y = item('二号改 add')();
				if (!/【冲突】/.test(i.prompt) || assignOut.code === 0) return idleLead();
				assert.match(i.prompt, new RegExp(`assign ${y.id}`));
				assignOut = await runHive(i.worktree, ['assign', String(y.id)], null);
				return { finalText: '让 2 号自己解决冲突' };
			}),
		],
		[],
	);
	// 两个组员都走 dsh 的剧本：按隔间分开
	const rounds: Record<string, AgentRunInput[]> = { '1': [], '2': [] };
	const member = async (i: AgentRunInput) => {
		const seat = /^#(\d)-dsh$/.exec(path.basename(i.worktree))?.[1] ?? '?';
		rounds[seat].push(i);
		const n = rounds[seat].length;
		if (seat === '1') {
			write(i.worktree, 'src/add.js', 'export const add = (a, b) => a + b; // 一号\n');
			return { finalText: '加了注释', sessionId: 'one' };
		}
		if (n === 1) {
			// 等一号先合进去，保证二号这件会冲突
			await until(() => item('一号改 add')()?.status === 'merged', '一号先合进去');
			write(i.worktree, 'src/add.js', 'export const add = (a, b) => b + a; // 二号\n');
			return { finalText: '换了写法', sessionId: 'two' };
		}
		conflictSeen = fs.readFileSync(path.join(i.worktree, 'src', 'add.js'), 'utf8');
		write(i.worktree, 'src/add.js', 'export const add = (a, b) => b + a; // 一号 + 二号\n');
		return { finalText: '两边合在一起了', sessionId: 'two-b' };
	};
	const dsh = {
		name: 'dsh',
		leaderInputs: adapter.leaderInputs,
		async run(i: AgentRunInput) {
			return path.basename(i.worktree) === '组长' ? adapter.run(i) : result(await member(i));
		},
	};
	const { runner, logs } = leadRunner(env, { dsh });
	const { teamId } = await createTeam(env.cfg, env.store, { project: 'p', title: '冲突', goal: 'g', leader: { agent: 'dsh' }, members: [{ agent: 'dsh' }, { agent: 'dsh' }], review: false });
	ids.team = teamId;
	const before = await mainState(env);
	const tb = getTeam(env.store, teamId)!.team_branch;
	const stop = pump(runner);
	let tipAtConflict = '';
	try {
		await until(() => item('二号改 add')()?.status === 'needs_human', `二号的活冲突停下\n${logs.join('\n')}`, 90_000);
		// 冲突停下时 2 号座位空出来（第 3a 步挑错 T2）；同一刻读，组长还没来得及 assign
		const s2 = membersOf(env.store, teamId).find((m) => m.idx === 2)!;
		if (item('二号改 add')().status === 'needs_human') assert.deepEqual([s2.state, s2.current_task_id], ['idle', null], '冲突停下后座位空出来');
		tipAtConflict = (await git(GIT, env.repo, ['rev-parse', tb])).trim();
		const y = item('二号改 add')();
		assert.match(y.reason ?? '', /冲突：src\/add\.js/);
		assert.match(y.feedback ?? '', new RegExp(`撞上的是 #${item('一号改 add')().id}`));
		assert.equal(y.feedback_by, 'merge');
		assert.ok(issuesOf(env.store, teamId, 'open').some((x) => x.kind === 'merge_conflict' && x.task_id === y.id && x.owner === 'leader'));
		await until(() => item('二号改 add')()?.status === 'merged', `解决后合进去\n${logs.join('\n')}`, 90_000);
		await until(() => env.store.getTask(getTeam(env.store, teamId)!.leader_task_id!)!.status === 'split', '组长这一轮结束');
	} finally {
		stop();
		await runner.stop();
	}
	const x = item('一号改 add')();
	const y = item('二号改 add')();
	assert.equal(assignOut.code, 0, assignOut.out);
	assert.match(assignOut.out, /交给了 2 号（DeepSeek）解决合并冲突/);
	// 冲突时工作组分支没被改动：还是一号合进去的那一版
	assert.equal(tipAtConflict, x.merge_sha);
	// 二号在隔间里看到的是带冲突标记的文件（上半是自己这件活的改动，下半是工作组分支上一号的），提示词是“解决合并冲突”（同一会话的短版）
	assert.match(conflictSeen, /<<<<<<<[\s\S]*二号[\s\S]*=======[\s\S]*一号[\s\S]*>>>>>>>/);
	assert.equal(rounds['2'].length, 2);
	assert.match(rounds['2'][1].prompt, /要你解决合并冲突/);
	assert.match(rounds['2'][1].prompt, /冲突的文件：src\/add\.js/);
	assert.equal(rounds['2'][1].sessionId, 'two', '同一会话接着解决');
	// 解决后合进去：工作组分支是解决后的内容，冲突问题关掉了
	assert.equal(await show(env, tb, 'src/add.js'), 'export const add = (a, b) => b + a; // 一号 + 二号');
	assert.ok(!issuesOf(env.store, teamId, 'open').some((i) => i.kind === 'merge_conflict'));
	assert.equal(y.feedback, null);
	assert.ok(messagesOf(env.store, teamId).some((m) => m.kind === 'error' && /【冲突】/.test(m.plain) && m.dst === 'leader'));
	assert.equal(await mainState(env), before, '项目主干全程不变');
});

test('连续做满上限（测试里设成 2 件）后换新会话：第 3 件不带旧会话，提示词是接班版（列出前面做完的）；隔间丢了在原路径重建', async () => {
	const env = await setupEnv();
	fastTeam(env, { maxStreak: 2 });
	await fixMain(env);
	const adapter = splitAdapter(
		[
			() => ({
				// 一个组员时第一批最多 2 件，第 3 件下面直接加进任务池
				finalText: planText([1, 2].map((n) => ({ title: `第 ${n} 件`, spec: `新建 src/x${n}.js`, allow: [`src/x${n}.js`], to: 1 }))),
			}),
			idleLead,
			idleLead,
			idleLead,
			idleLead,
			idleLead,
		],
		[1, 2, 3, 4].map((n) => (i: AgentRunInput) => {
			write(i.worktree, `src/x${n}.js`, `export const x = ${n};\n`);
			return { finalText: `做完第 ${n} 件`, sessionId: `s${n}` };
		}),
	);
	const { runner, logs } = leadRunner(env, { dsh: adapter });
	const { teamId } = await createTeam(env.cfg, env.store, { project: 'p', title: '连续', goal: 'g', leader: { agent: 'dsh' }, members: [{ agent: 'dsh' }], review: false });
	assert.equal(getTeam(env.store, teamId)!.max_streak, 2, '上限走配置');
	const before = await mainState(env);
	const items = () => teamTasks(env.store, teamId).filter((t) => t.kind !== 'team-lead');
	const third: PoolItem = { title: '第 3 件', spec: '新建 src/x3.js', allow: ['src/x3.js'], to: 1, agent: null, model: null, effort: null, depends_on: [], why: '', first: false };
	const stop = pump(runner);
	try {
		await until(() => getTeam(env.store, teamId)!.status === 'running', '第一批活进池');
		tx(env.store, () => insertPoolItems(env.cfg, env.store, getTeam(env.store, teamId)!, [third], 'leader', new Date().toISOString()));
		await until(() => items().length === 3 && items().every((t) => t.status === 'merged'), '三件都合进去', 90_000);
	} catch (e) {
		throw new Error(`${e instanceof Error ? e.message : String(e)}\n${logs.join('\n')}\n${JSON.stringify(items().map((t) => [t.id, t.status, t.reason]))}`);
	} finally {
		stop();
		await runner.stop();
	}
	const [i1, i2] = items();
	const ins = adapter.memberInputs;
	assert.equal(ins.length, 3);
	assert.equal(ins[0].sessionId, null);
	assert.equal(ins[1].sessionId, 's1', '第 2 件同一会话');
	assert.equal(ins[2].sessionId, null, '第 3 件换新会话');
	assert.match(ins[2].prompt, /你是 1 号（DeepSeek）的新会话/);
	assert.match(ins[2].prompt, new RegExp(`#${i1.id}「第 1 件」：做完第 1 件[\\s\\S]*#${i2.id}「第 2 件」：做完第 2 件`));
	assert.match(ins[2].prompt, /你在一个工作组里/, '新会话给完整组规');
	assert.ok(messagesOf(env.store, teamId).some((m) => /连续做了 2 件，下一件换新会话/.test(m.plain)));
	const seat = membersOf(env.store, teamId).find((m) => m.role === 'member')!;
	assert.equal(seat.streak, 1, '新会话的第 1 件');
	assert.equal(seat.session_id, 's3');
	assert.equal(await mainState(env), before);

	// 隔间被删了：下一件开工前在原路径重建（旧会话接不上，换新的）
	fs.rmSync(seat.dir, { recursive: true, force: true });
	const team = getTeam(env.store, teamId)!;
	const [id4] = tx(env.store, () => insertPoolItems(env.cfg, env.store, team, [{ title: '第 4 件', spec: '新建 src/x4.js', allow: ['src/x4.js'], to: 1, agent: null, model: null, effort: null, depends_on: [], why: '', first: false }], 'leader', new Date().toISOString()));
	const stop2 = pump(runner);
	try {
		await until(() => env.store.getTask(id4)!.status === 'merged', `第 4 件合进去\n${logs.join('\n')}`, 60_000);
	} finally {
		stop2();
		await runner.stop();
	}
	assert.equal(ins.length, 4);
	assert.equal(ins[3].worktree, seat.dir, '原路径');
	assert.equal(ins[3].sessionId, null, '隔间重建后换新会话');
	assert.ok(fs.existsSync(path.join(seat.dir, '.git')));
	assert.ok(env.store.recentEvents(200, id4).some((e) => /隔间不在了，已经在原路径重建/.test(e.message)));
	assert.equal(await mainState(env), before);
});

test('派活：在跑的组长算进那家的运行数（占满时不给这家座位派）；“谁有空谁做”的活交给另一家并带上座位的模型；同一座位一次一件；空了只通知一次', async () => {
	const env = await setupEnv();
	env.cfg.agents.dsh.concurrency = 1;
	env.cfg.agents.claude = { enabled: true, concurrency: 1, maxAttempts: 2, timeoutMinutes: 1 };
	fastTeam(env);
	const fx = await makeTeam(env, ['dsh', 'claude']);
	const [sd, sc] = fx.members;
	env.store.db.prepare(`update team_members set model = 'deepseek-chat' where id = ?`).run(sd.id);
	env.store.db.prepare(`update team_members set model = 'claude-opus-5-5', effort = 'xhigh' where id = ?`).run(sc.id);
	const team = getTeam(env.store, fx.teamId)!;
	const any = (title: string): PoolItem => ({ title, spec: '随便', allow: ['src/**'], to: null, agent: null, model: null, effort: null, depends_on: [], why: '', first: false });
	const [p, q, r] = tx(env.store, () => insertPoolItems(env.cfg, env.store, team, [any('甲'), any('乙'), any('丙')], 'leader', new Date().toISOString()));
	const { runner } = leadRunner(env, { dsh: fakeAdapter([]), claude: fakeAdapter([], 'claude') });
	// 假装组长正在跑一轮（DeepSeek）：占满 DeepSeek 的 1 个位置
	runner.active.set(99999, { agent: 'dsh', abort: new AbortController(), done: Promise.resolve() });
	assignWork(runner);
	const P = env.store.getTask(p)!;
	assert.equal(P.status, 'queued');
	assert.equal(P.member_id, sc.id, '交给 Claude 的座位');
	assert.equal(P.agent, 'claude');
	assert.equal(P.model, 'claude-opus-5-5');
	assert.equal(P.effort, 'xhigh');
	assert.equal(P.worktree, sc.dir);
	assert.equal(P.base_sha, null, '基准提交开工时才定');
	assert.equal(P.branch, `team/${fx.teamId}/t${p}`);
	assert.ok(pooledItem(P));
	assert.equal(env.store.getTask(q)!.status, 'pooled', 'DeepSeek 被组长占满；Claude 座位一次只做一件');
	assert.equal(getMember(env.store, sd.id)!.current_task_id, null);
	// 组长跑完：DeepSeek 座位接乙，带上座位的模型
	runner.active.delete(99999);
	assignWork(runner);
	const Q = env.store.getTask(q)!;
	assert.equal(Q.member_id, sd.id);
	assert.equal(Q.model, 'deepseek-chat');
	assert.equal(Q.effort, null);
	assert.equal(env.store.getTask(r)!.status, 'pooled', '两个座位都有活了');
	assert.equal(messagesOf(env.store, fx.teamId).filter((m) => m.kind === 'assign').length, 2);
	// 池里没活、座位空着：只通知组长一次
	env.store.db.prepare(`update tasks set status = 'merged' where id in (?, ?, ?)`).run(p, q, r);
	assignWork(runner);
	assignWork(runner);
	const idles = messagesOf(env.store, fx.teamId).filter((m) => m.kind === 'idle');
	assert.equal(idles.length, 2, '两个座位各一次');
	assert.ok(idles.every((m) => m.dst === 'leader' && m.state === 'new'));
	// 设置里关掉自动派活：什么都不做
	env.cfg.team = { ...env.cfg.team, autoAssign: false };
	const [s] = tx(env.store, () => insertPoolItems(env.cfg, env.store, team, [any('丁')], 'leader', new Date().toISOString()));
	assignWork(runner);
	assert.equal(env.store.getTask(s)!.status, 'pooled');
});

test('组长 assign：派给座位 / 改派（换家时模型跟着换）/ --first；冲突的交回原来的人解决、停下的让人接着做；在做的、做完的、没有的座位都拒绝', async () => {
	const env = await setupEnv();
	env.cfg.agents.claude = { enabled: true, concurrency: 1, maxAttempts: 2, timeoutMinutes: 1 };
	fastTeam(env);
	const { runner } = leadRunner(env, {});
	const hub = runner.team;
	const { teamId } = await createTeam(env.cfg, env.store, { project: 'p', title: '派活', goal: 'g', leader: { agent: 'dsh' }, members: [{ agent: 'dsh', model: 'deepseek-chat' }, { agent: 'claude', model: 'claude-opus-5-5' }] });
	// 第 5c 步（冒烟 K9）：组还在拆第一批活（forming）时组长的 add / assign 不收。这条测的是开工以后的组长命令：先当第一批已经批准、组在干活
	env.store.db.prepare(`update teams set status = 'running' where id = ?`).run(teamId);
	const seats = membersOf(env.store, teamId);
	const lead = seats.find((m) => m.role === 'leader')!;
	const [m1, m2] = seats.filter((m) => m.role === 'member');
	openWindow(env, lead);
	beat(lead);
	const L = lead.dir;
	const add = await runHive(L, ['add', '--file', draft(L, 'a.json', JSON.stringify({ items: [1, 2, 3, 4, 5, 6].map((n) => ({ title: `活 ${n}`, spec: 's', allow: ['src/**'], to: n === 6 ? 'any' : 1 })) }))], hub);
	assert.equal(add.code, 0, add.out);
	const [a, b, c, d, e, f] = teamTasks(env.store, teamId).filter((t) => t.kind !== 'team-lead').map((t) => t.id);
	assert.equal(env.store.getTask(a)!.model, 'deepseek-chat');
	// 改派给 2 号（Claude）：代理和模型跟着换成座位的
	let r = await runHive(L, ['assign', String(a), '2'], hub);
	assert.equal(r.code, 0, r.out);
	assert.match(r.out, /派给了 2 号（Claude）/);
	let t = env.store.getTask(a)!;
	assert.deepEqual([t.member_id, t.agent, t.model, t.status], [m2.id, 'claude', 'claude-opus-5-5', 'pooled']);
	// --first 不写座位：只排到最前
	r = await runHive(L, ['assign', String(b), '--first'], hub);
	assert.equal(r.code, 0, r.out);
	assert.equal(env.store.getTask(b)!.pool_order, 10);
	assert.equal(env.store.getTask(b)!.member_id, m1.id);
	// 冲突停下的：交回原来的人解决
	env.store.updateTask(c, { status: 'needs_human', team_item: 1, branch: `team/${teamId}/t${c}`, base_sha: 'abc', feedback: '合并冲突：src/add.js', feedback_by: 'merge', reason: '冲突' });
	r = await runHive(L, ['assign', String(c)], hub);
	assert.equal(r.code, 0, r.out);
	assert.match(r.out, /交给了 1 号（DeepSeek）解决合并冲突/);
	t = env.store.getTask(c)!;
	assert.deepEqual([t.status, t.member_id, t.feedback_by, t.base_sha, t.pool_order], ['pooled', m1.id, 'merge', null, 10]);
	assert.match(t.feedback ?? '', /合并冲突/);
	// 验收用完轮数停下的：换 2 号接着做
	env.store.updateTask(d, { status: 'needs_human', team_item: 1, branch: `team/${teamId}/t${d}`, base_sha: 'abc', reason: '2 轮未通过验收' });
	r = await runHive(L, ['assign', String(d), '2'], hub);
	assert.equal(r.code, 0, r.out);
	t = env.store.getTask(d)!;
	assert.deepEqual([t.status, t.member_id, t.agent, t.feedback_by], ['pooled', m2.id, 'claude', 'resume']);
	assert.match(t.feedback ?? '', /组长让你接着做.*2 轮未通过验收/);
	// 拒绝：在做的、做完的、没有的活、没有的座位、不写座位
	env.store.updateTask(e, { status: 'running' });
	for (const [args, re] of [
		[['assign', String(e), '2'], /在做的不能改派/],
		[['assign', '99999', '1'], /本组没有 #99999/],
		[['assign', String(b), '9'], /组里没有 9 号/],
		[['assign', String(f)], /要写派给几号/],
		[['assign'], /写法/],
	] as [string[], RegExp][]) {
		r = await runHive(L, args, hub);
		assert.notEqual(r.code, 0, `${args.join(' ')}：${r.out}`);
		assert.match(r.out, re);
	}
	env.store.updateTask(e, { status: 'merged' });
	r = await runHive(L, ['assign', String(e), '1'], hub);
	assert.match(r.out, /已经结束/);
	// 组员不能用
	openWindow(env, m1);
	r = await runHive(m1.dir, ['assign', String(b), '1'], hub);
	assert.notEqual(r.code, 0);
	// 组长规则里写了 assign
	assert.match(leaderRules({ teamId, leader: '组长', others: [], waitSec: 60, goal: 'g', seats: [] }), /hive\.mjs assign 61 2/);
});

test('重启恢复：合到一半（还是“做完了”）的接着合，合并可以重做；派到一半（隔间还没准备好）的放回队列；卡住的座位恢复空闲', async () => {
	const env = await setupEnv();
	fastTeam(env);
	await fixMain(env);
	const fx = await makeTeam(env, ['dsh', 'dsh']);
	const [m1, m2] = fx.members;
	const before = await mainState(env);
	const team = getTeam(env.store, fx.teamId)!;
	const [a, b] = tx(env.store, () =>
		insertPoolItems(
			env.cfg,
			env.store,
			team,
			[1, 2].map((n) => ({ title: `活 ${n}`, spec: 's', allow: ['src/**'], to: n, agent: null, model: null, effort: null, depends_on: [], why: '', first: false })),
			'leader',
			new Date().toISOString(),
		),
	);
	// 活 1：1 号在自己活的分支上做完提交了，调度器在合进工作组分支前被关掉（状态停在 passed）
	const branch = `team/${fx.teamId}/t${a}`;
	await git(GIT, m1.dir, ['checkout', '-B', branch, fx.branch]);
	const base = (await git(GIT, m1.dir, ['rev-parse', 'HEAD'])).trim();
	write(m1.dir, 'src/r.js', 'export const r = 1;\n');
	await git(GIT, m1.dir, ['add', 'src/r.js']);
	await git(GIT, m1.dir, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', '做完']);
	env.store.updateTask(a, { status: 'passed', team_item: 1, member_id: m1.id, agent: 'dsh', worktree: m1.dir, branch, base_sha: base });
	updateMember(env.store, m1.id, { current_task_id: a, state: 'working' });
	// 活 2：派给 2 号、隔间准备到一半（基准提交还没定）时被关掉
	env.store.updateTask(b, { status: 'running', team_item: 1, member_id: m2.id, agent: 'dsh', worktree: m2.dir, branch: `team/${fx.teamId}/t${b}`, base_sha: null });
	updateMember(env.store, m2.id, { state: 'blocked' });
	const { runner } = leadRunner(env, {});
	const notes = await recoverTeams(runner.team);
	assert.ok(notes.some((x) => /合进工作组分支到一半/.test(x)), notes.join('\n'));
	const B = env.store.getTask(b)!;
	assert.equal(B.status, 'queued', '放回队列重新准备');
	assert.equal(B.feedback, null, '不是“接着做”（组员还没开工）');
	assert.equal(getMember(env.store, m2.id)!.state, 'idle');
	await until(() => env.store.getTask(a)!.status === 'merged', '接着合进去');
	await Promise.allSettled([...runner.active.values()].map((x) => x.done));
	const A = env.store.getTask(a)!;
	assert.ok(A.merge_sha);
	assert.equal(await show(env, fx.branch, 'src/r.js'), 'export const r = 1;');
	assert.equal(getMember(env.store, m1.id)!.state, 'idle');
	assert.equal(getMember(env.store, m1.id)!.done_count, 1);
	// 再合一次（例如分支已经移动、状态还没写就被关掉）：直接认出已经合过，不会多一个合并提交
	const tip = (await git(GIT, env.repo, ['rev-parse', fx.branch])).trim();
	const again = await mergeIntoTeam(env.cfg, env.store, a);
	assert.ok(again.ok);
	assert.equal(again.ok && again.already, true);
	assert.equal(again.ok && again.sha, A.merge_sha);
	assert.equal((await git(GIT, env.repo, ['rev-parse', fx.branch])).trim(), tip);
	assert.equal(await mainState(env), before, '项目主干不变');
});
