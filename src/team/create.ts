// 建组（架构第 10 节）和往任务池加活（组长第一批方案、add 命令、你在面板 / 命令行批准第一批，都走这里）。
// 建组：检查 → 一个事务里写组、座位、组长那件活 → 建文件夹、工作组分支、组长目录、组员隔间 → 组长那件活排队（第一轮由调度器叫醒）。
// 文件那一步失败不删任何东西：组停在“需要你处理”，原因写清楚
import fs from 'node:fs';
import { checkTaskModel } from '../actions.ts';
import { agentEnabled } from '../agents.ts';
import { localToolsProblem } from '../caps.ts';
import type { Config } from '../config.ts';
import { agentLimits, askWaitFor, teamOf, workPaths } from '../config.ts';
import type { Store, Task } from '../db.ts';
import { branchExists, git } from '../git.ts';
import { extractJson, MAX_PLAN_ITEMS } from '../plan.ts';
import { addCubicleWorktree, addLeaderWorktree, cubicleDir, ensureTeamDirs, installHive, teamLayout } from './dirs.ts';
import { HANDOFF_GLOB } from './handoff.ts';
import { checkHiveRoot, hasFullControl, teamDirName } from './paths.ts';
import { addLine, agentLabel, createLine, firstBatchLine, oneLine, rotateLine, seatShort, taskLabel } from './plain.ts';
import type { MemberRow, TeamRow } from './store.ts';
import { getTeam, insertMember, insertMessage, insertTeam, membersOf, teamTasks, tx, updateTeam } from './store.ts';
import path from 'node:path';

export type SeatInput = { agent: string; model?: string | null; effort?: string | null };

export type NewTeam = {
	project: string;
	title: string;
	goal: string;
	// 这个组允许改的范围（组长拆活时不能超出）；空 = 整个项目
	allow?: string[];
	leader: SeatInput;
	// 不写 = 让组长在第一批方案里提议组员（approve_first 时你批准方案时一起建）
	members?: SeatInput[];
	review?: boolean;
	autoMergeMain?: boolean;
	// 组长的第一批活先给你看，批准后才进任务池
	approveFirst?: boolean;
	budgetUsd?: number | null;
	budgetTokens?: number | null;
	maxItems?: number;
	// 第 5d 步（H.4）：联网查资料（只读：搜索、看网页）、本机工具（配置里登记的 REA、ComfyUI 等）。默认关，组长、组员跟组走，建组后不能改
	netRead?: boolean;
	localTools?: boolean;
};

export class TeamInputError extends Error {
	code: string;
	constructor(code: string, message: string) {
		super(message);
		this.code = code;
	}
}

function checkSeat(cfg: Config, s: SeatInput, who: string): SeatInput {
	const agent = String(s?.agent ?? '').trim();
	if (!agent) throw new TeamInputError('BAD_ARGS', `${who}没写用哪家 AI`);
	if (agent === 'auto') throw new TeamInputError('BAD_ARGS', `${who}要指定具体哪家 AI，不能写“自动”`);
	if (!agentEnabled(cfg, agent)) throw new TeamInputError('BAD_ARGS', `${who}用的 ${agentLabel(agent)} 没有启用`);
	try {
		const { model, effort } = checkTaskModel(agent, s.model, s.effort);
		return { agent, model, effort };
	} catch (e) {
		throw new TeamInputError('BAD_ARGS', `${who}：${e instanceof Error ? e.message : String(e)}`);
	}
}

export const seatHome = (cfg: Config, teamId: number, idx: number): string => path.join(workPaths(cfg).dshHome, `team-${teamId}-m${idx}`);

// 第 5 步：组长 member add 加一个新座位（模型检查和建组时一样）。只写数据库：隔间在第一次派活时由任务池建（隔间不在就在原路径建），
// 所以这里不用碰 git。要在事务里调用（调用方：组长命令在中转的事务里跑）
export function addSeat(cfg: Config, store: Store, teamId: number, s: SeatInput, at: string): MemberRow {
	const team = getTeam(store, teamId);
	if (!team) throw new TeamInputError('NOT_FOUND', `没有工作组 #${teamId}`);
	if (['done', 'cancelled'].includes(team.status)) throw new TeamInputError('BAD_ARGS', `工作组 #${teamId} 已经结束了`);
	const seats = membersOf(store, teamId);
	const n = seats.filter((m) => m.role === 'member').length;
	const max = Math.min(team.max_members || teamOf(cfg).maxMembers, teamOf(cfg).maxMembers);
	if (n >= max) throw new TeamInputError('BAD_ARGS', `组员最多 ${max} 个（现在已经有 ${n} 个）。要换人可以先 member stop 停用一个，或者用 member 2 --model 换模型`);
	const seat = checkSeat(cfg, s, '新座位');
	const idx = Math.max(0, ...seats.map((m) => m.idx)) + 1;
	const id = insertMember(store, { teamId, idx, role: 'member', agent: seat.agent, model: seat.model, effort: seat.effort, dir: cubicleDir(team.dir, idx, seat.agent), dshHome: seatHome(cfg, teamId, idx) });
	const limit = agentLimits(cfg, seat.agent).concurrency;
	const same = seats.filter((m) => m.role === 'member' && m.agent === seat.agent).length + 1;
	if (same > limit) insertMessage(store, teamId, { src: 'dispatcher', dst: 'all', kind: 'system', state: 'logged', plain: rotateLine(seat.agent, same, limit), created_at: at });
	return membersOf(store, teamId).find((m) => m.id === id)!;
}

// 建组。返回组编号和组长那件活的编号；输入不对抛 TeamInputError（不留下任何记录）
export async function createTeam(cfg: Config, store: Store, input: NewTeam, now: () => number = Date.now): Promise<{ teamId: number; leaderTaskId: number; dir: string }> {
	const tc = teamOf(cfg);
	const project = cfg.projects[input.project];
	if (!project) throw new TeamInputError('NOT_FOUND', `没有项目 ${input.project}（已登记：${Object.keys(cfg.projects).join('、') || '无'}）`);
	const title = String(input.title ?? '').trim();
	const goal = String(input.goal ?? '').trim();
	if (!title || !goal) throw new TeamInputError('BAD_ARGS', '组名和目标都要写');
	if (title.length > 120) throw new TeamInputError('BAD_ARGS', '组名太长（最多 120 字）');
	const leader = checkSeat(cfg, input.leader, '组长');
	const members = (input.members ?? []).map((m, i) => checkSeat(cfg, m, `${i + 1} 号组员`));
	if (members.length > tc.maxMembers) throw new TeamInputError('BAD_ARGS', `组员最多 ${tc.maxMembers} 个（现在写了 ${members.length} 个）`);
	const root = checkHiveRoot(cfg);
	if (!root.ok) throw new TeamInputError('BAD_ARGS', root.msg);
	fs.mkdirSync(tc.root, { recursive: true });
	const fc = hasFullControl(tc.root);
	if (!fc.ok) throw new TeamInputError('BAD_ARGS', `蜂窝根目录 ${tc.root} 缺少你的“完全控制”权限，DeepSeek 组员将无法运行命令。请自己运行：${fc.fix}`);
	const allow = (input.allow ?? []).map((s) => String(s).trim()).filter(Boolean);
	const maxItems = Math.max(1, Math.min(200, Math.floor(Number(input.maxItems) || tc.maxItems)));
	// 第 5d 步：打开“本机工具”但配置里一个本机服务都没登记 → 不建（打开了也没东西可用）
	if (input.localTools) {
		const why = localToolsProblem(cfg);
		if (why) throw new TeamInputError('BAD_ARGS', why);
	}
	const at = new Date(now()).toISOString();

	// 1 数据库（一个事务）
	const { teamId, leaderTaskId, dir } = tx(store, () => {
		const teamId = insertTeam(store, {
			project: input.project,
			title,
			goal,
			status: 'forming',
			dir: '',
			teamBranch: '',
			startSha: '',
			maxItems,
			maxStreak: tc.maxStreak,
			maxMembers: tc.maxMembers,
			review: input.review !== false,
			autoMergeMain: input.autoMergeMain !== false,
			approveFirst: Boolean(input.approveFirst),
			budgetUsd: input.budgetUsd === undefined ? tc.defaultBudgetUsd : input.budgetUsd,
			budgetTokens: input.budgetTokens === undefined ? tc.defaultBudgetTokens : input.budgetTokens,
			at,
		});
		const dir = path.join(tc.root, teamDirName(input.project, teamId));
		updateTeam(store, teamId, { dir, team_branch: `team/${teamId}/main` }, at);
		// 两个开关只在建组时写（不放进 updateTeam 能改的字段：本步不支持建组后改）
		store.db.prepare('update teams set net_read = ?, local_tools = ? where id = ?').run(input.netRead ? 1 : 0, input.localTools ? 1 : 0, teamId);
		const leaderId = insertMember(store, { teamId, idx: 0, role: 'leader', agent: leader.agent, model: leader.model, effort: leader.effort, dir: teamLayout(dir).leader, dshHome: seatHome(cfg, teamId, 0) });
		members.forEach((m, i) => insertMember(store, { teamId, idx: i + 1, role: 'member', agent: m.agent, model: m.model, effort: m.effort, dir: cubicleDir(dir, i + 1, m.agent), dshHome: seatHome(cfg, teamId, i + 1) }));
		const leaderTaskId = store.createTask({
			project: input.project,
			title: `组长：${title}`,
			spec: goal,
			allow,
			readonly: [],
			agent: leader.agent,
			maxAttempts: agentLimits(cfg, leader.agent).maxAttempts,
			noReview: true,
			escalate: [],
			model: leader.model,
			effort: leader.effort,
			teamId,
			memberId: leaderId,
			status: 'split',
		});
		store.updateTask(leaderTaskId, { kind: 'team-lead', dsh_home: seatHome(cfg, teamId, 0), origin: 'user' });
		updateTeam(store, teamId, { leader_task_id: leaderTaskId }, at);
		store.addEvent(leaderTaskId, null, 'info', 'created', `新工作组 #${teamId}「${title}」：组长 ${agentLabel(leader.agent)}，组员 ${members.length} 个`);
		insertMessage(store, teamId, { src: 'user', dst: 'all', kind: 'system', state: 'logged', plain: createLine(teamId, title, agentLabel(leader.agent), members.map((m, i) => `${i + 1} 号 ${agentLabel(m.agent)}`)), body: goal, created_at: at });
		// 同一家的座位比它能同时跑的多：告诉你会轮流
		const byAgent = new Map<string, number>();
		for (const m of members) byAgent.set(m.agent, (byAgent.get(m.agent) ?? 0) + 1);
		for (const [a, n] of byAgent) {
			const limit = agentLimits(cfg, a).concurrency;
			if (n > limit) insertMessage(store, teamId, { src: 'dispatcher', dst: 'all', kind: 'system', state: 'logged', plain: rotateLine(a, n, limit), created_at: at });
		}
		return { teamId, leaderTaskId, dir };
	});

	// 2 文件夹、分支、组长目录、组员隔间
	try {
		await prepareTeamFiles(cfg, store, teamId, now);
	} catch (e) {
		failTeamFiles(store, teamId, leaderTaskId, e, now);
		throw new TeamInputError('ENV', `建组时准备文件夹 / 分支失败：${e instanceof Error ? e.message : String(e)}（工作组 #${teamId} 停在“需要你处理”）`);
	}
	return { teamId, leaderTaskId, dir };
}

// 建组的第 2 步：文件夹、工作组分支、组长目录、组员隔间，做完把组长那件活放进队列（第一轮由调度器叫醒）。
// 每一步都能重做（已经有的不动）：建组做到一半调度器 / 命令行被关掉，重启时 recover.ts 会再调用一次
export async function prepareTeamFiles(cfg: Config, store: Store, teamId: number, now: () => number = Date.now): Promise<void> {
	const team = getTeam(store, teamId)!;
	const project = cfg.projects[team.project];
	if (!project) throw new Error(`没有项目 ${team.project}`);
	ensureTeamDirs(team.dir);
	const branch = team.team_branch;
	const startSha = (await git(cfg.git, project.repo, ['rev-parse', '--verify', `${project.baseBranch}^{commit}`])).trim();
	if (!(await branchExists(cfg.git, project.repo, branch))) await git(cfg.git, project.repo, ['branch', branch, startSha]);
	const leaderDir = teamLayout(team.dir).leader;
	await addLeaderWorktree(cfg.git, project.repo, leaderDir, branch);
	const seats = membersOf(store, teamId);
	const lead = seats.find((m) => m.role === 'leader')!;
	installHive(leaderDir, { v: 1, team: teamId, idx: 0, role: 'leader', agent: lead.agent, askWaitSec: askWaitFor(cfg, lead.agent), claimWaitSec: teamOf(cfg).claimWaitSeconds });
	for (const m of seats.filter((x) => x.role === 'member')) await buildCubicle(cfg, project.repo, teamId, m, branch);
	updateTeam(store, teamId, { start_sha: startSha }, new Date(now()).toISOString());
	if (team.leader_task_id) store.updateTask(team.leader_task_id, { worktree: leaderDir, base_sha: startSha, status: 'queued', reason: '等组长第一轮：拆第一批活' });
}

// 第 2 步失败：不删任何东西，组停在“需要你处理”，原因写清楚
export function failTeamFiles(store: Store, teamId: number, leaderTaskId: number | null, e: unknown, now: () => number = Date.now): void {
	const why = `建组时准备文件夹 / 分支失败：${e instanceof Error ? e.message : String(e)}`;
	const iso = new Date(now()).toISOString();
	updateTeam(store, teamId, { status: 'needs_you', reason: why }, iso);
	if (leaderTaskId) store.updateTask(leaderTaskId, { status: 'needs_human', reason: why });
	insertMessage(store, teamId, { src: 'dispatcher', dst: 'user', kind: 'system', state: 'logged', plain: `【系统】${oneLine(why, 200)}（已经建的东西没删，处理后再继续）`, created_at: iso });
}

// 组员隔间：分支 team/<组>/m<座位>，从工作组分支拉出；装好 .hive
export async function buildCubicle(cfg: Config, repo: string, teamId: number, m: MemberRow, teamBranch: string): Promise<void> {
	await addCubicleWorktree(cfg.git, repo, m.dir, `team/${teamId}/m${m.idx}`, teamBranch);
	installHive(m.dir, { v: 1, team: teamId, idx: m.idx, role: 'member', agent: m.agent, askWaitSec: askWaitFor(cfg, m.agent), claimWaitSec: teamOf(cfg).claimWaitSeconds });
}

// ---------- 往任务池加活 ----------

export type PoolItem = {
	title: string;
	spec: string;
	allow: string[];
	// 座位号；null = 谁有空谁做
	to: number | null;
	agent: string | null;
	model: string | null;
	effort: string | null;
	depends_on: number[];
	why: string;
	first: boolean;
};

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : typeof v === 'number' ? String(v) : '');

// 一件活的写法检查。seats：组里的组员；depOk：depends_on 里的数怎么算合法（add 是本组任务号，第一批方案是前面的序号）
export function normalizeItem(cfg: Config, raw: unknown, no: number, seats: MemberRow[], depOk: (d: number) => boolean): PoolItem {
	const it = (raw ?? {}) as Record<string, unknown>;
	const title = str(it.title, 200);
	const spec = str(it.spec, 20_000);
	if (!title) throw new TeamInputError('BAD_ARGS', `第 ${no} 件没有标题（title）`);
	if (title.length > 120) throw new TeamInputError('BAD_ARGS', `第 ${no} 件的标题太长（最多 120 字）`);
	if (!spec) throw new TeamInputError('BAD_ARGS', `第 ${no} 件没有说明（spec）`);
	const allow = (Array.isArray(it.allow) ? it.allow : typeof it.allow === 'string' ? [it.allow] : []).map((x) => str(x, 300)).filter(Boolean).slice(0, 50);
	if (!allow.length) throw new TeamInputError('BAD_ARGS', `第 ${no} 件没写 allow（允许改的文件）；全项目写 ["**"]`);
	const toRaw = it.to == null ? 'any' : str(it.to, 10).replace(/^#|号$/g, '').toLowerCase();
	let to: number | null = null;
	let seat: MemberRow | null = null;
	if (toRaw && toRaw !== 'any') {
		to = Number(toRaw);
		seat = seats.find((m) => m.role === 'member' && m.idx === to) ?? null;
		if (!Number.isInteger(to) || !seat) throw new TeamInputError('NOT_FOUND', `第 ${no} 件的 to 写的是 ${toRaw}，组里没有这个座位（写座位号或 "any"）`);
	}
	const agentRaw = str(it.agent, 20) || null;
	const agent = seat ? seat.agent : agentRaw;
	if (agent && !agentEnabled(cfg, agent)) throw new TeamInputError('BAD_ARGS', `第 ${no} 件的 ${agentLabel(agent)} 没有启用`);
	let model: string | null = null;
	let effort: string | null = null;
	if (it.model != null || it.effort != null) {
		if (!agent) throw new TeamInputError('BAD_ARGS', `第 ${no} 件没指定座位，不能单独选模型 / 强度`);
		try {
			({ model, effort } = checkTaskModel(agent, str(it.model, 80) || null, str(it.effort, 20) || null));
		} catch (e) {
			throw new TeamInputError('BAD_ARGS', `第 ${no} 件：${e instanceof Error ? e.message : String(e)}`);
		}
	}
	const deps = (Array.isArray(it.depends_on) ? it.depends_on : []).map(Number);
	for (const d of deps) if (!Number.isInteger(d) || !depOk(d)) throw new TeamInputError('NOT_FOUND', `第 ${no} 件的 depends_on 里的 ${d} 不对`);
	return { title, spec, allow, to, agent, model, effort, depends_on: [...new Set(deps)], why: str(it.why, 300), first: it.first === true };
}

// 本组已经有几件活（组长那件不算；取消了的也算，防止加了取消、取消了再加）
export const itemCount = (store: Store, teamId: number): number =>
	Number((store.db.prepare(`select count(*) as n from tasks where team_id = ? and kind != 'team-lead'`).get(teamId) as { n: number }).n);

// 把整理好的活写进任务池（状态 pooled：src/team/pool.ts 按座位 / 先后派下去，派出时才定分支、隔间、auto_merge = 1）。调用方负责事务
export function insertPoolItems(cfg: Config, store: Store, team: TeamRow, items: PoolItem[], by: string, at: string, depIds: (d: number, ids: number[]) => number = (d) => d): number[] {
	const seats = membersOf(store, team.id);
	if (itemCount(store, team.id) + items.length > team.max_items) {
		throw new TeamInputError('LIMIT_ITEMS', `这个组最多 ${team.max_items} 件活（已经有 ${itemCount(store, team.id)} 件），这次加不了 ${items.length} 件；先做完一些，或请用户调高上限`);
	}
	const ids: number[] = [];
	const who = by === 'leader' ? '组长' : by === 'user' ? '你' : by;
	for (const it of items) {
		const seat = it.to == null ? null : (seats.find((m) => m.role === 'member' && m.idx === it.to) ?? null);
		const agent = it.agent ?? 'any';
		// 指定了座位、活自己没写模型 / 强度：用建组时给这个座位选的（“谁有空谁做”的活由第 3 步派到座位时再补）
		const inherit = Boolean(seat && seat.agent === agent && it.model == null && it.effort == null);
		const id = store.createTask({
			project: team.project,
			title: it.title,
			spec: it.spec,
			allow: it.allow,
			// 第 5 步：以前工作组的收尾交接组员只能看、不能改
			readonly: [HANDOFF_GLOB],
			agent,
			maxAttempts: agentLimits(cfg, agent === 'any' ? 'dsh' : agent).maxAttempts,
			noReview: !team.review,
			escalate: [],
			model: inherit ? seat!.model : it.model,
			effort: inherit ? seat!.effort : it.effort,
			teamId: team.id,
			memberId: seat?.id ?? null,
			status: 'pooled',
		});
		store.updateTask(id, { parent_id: team.leader_task_id, depends_on: it.depends_on.map((d) => depIds(d, ids)), pool_order: it.first ? 10 : 100, origin: by, auto_merge: 0, why: it.why || null });
		const t = store.getTask(id)!;
		store.addEvent(id, null, 'info', 'created', `${who}加的工作组活${seat ? `，给 ${seatShort(seat)}` : '，谁有空谁做'}${it.why ? `。理由：${it.why}` : ''}`);
		insertMessage(store, team.id, { src: by === 'user' ? 'user' : by, dst: 'all', kind: 'system', state: 'logged', task_id: id, plain: addLine(who, taskLabel(t), seat ? `给 ${seatShort(seat)}` : '谁有空谁做', it.why), created_at: at });
		ids.push(id);
	}
	return ids;
}

// ---------- 组长第一批方案 ----------

export type TeamPlan = { summary: string; members: SeatInput[]; items: unknown[] };

// 第一批最多几件：座位数 × 2（至少 2），不超过拆分任务的上限 12
export const firstBatchMax = (seats: number): number => Math.min(MAX_PLAN_ITEMS, Math.max(2, seats * 2));

// 从组长第一轮的回复里取出方案（只检查形状；每件活的细节在批准时按 normalizeItem 查）
export function parseTeamPlan(cfg: Config, text: string, seatCount: number, needMembers: boolean): TeamPlan {
	const raw = extractJson(text, '第一批方案') as { summary?: unknown; members?: unknown; items?: unknown } | null;
	if (!raw || typeof raw !== 'object' || !Array.isArray(raw.items)) throw new TeamInputError('BAD_ARGS', '方案里缺少 items 列表');
	const members: SeatInput[] = [];
	if (needMembers && Array.isArray(raw.members)) {
		for (const [i, m] of raw.members.entries()) members.push(checkSeat(cfg, (m ?? {}) as SeatInput, `方案里第 ${i + 1} 个组员`));
		if (members.length > teamOf(cfg).maxMembers) throw new TeamInputError('BAD_ARGS', `方案提议了 ${members.length} 个组员，最多 ${teamOf(cfg).maxMembers} 个`);
	}
	const seats = needMembers ? members.length : seatCount;
	if (needMembers && !seats) throw new TeamInputError('BAD_ARGS', '这个组还没有组员，方案里要用 members 提议组员');
	const max = firstBatchMax(seats);
	if (!raw.items.length) throw new TeamInputError('BAD_ARGS', '方案里一件活都没有');
	if (raw.items.length > max) throw new TeamInputError('LIMIT_ITEMS', `第一批有 ${raw.items.length} 件，最多 ${max} 件（座位数 × 2）；先只写看得清的，后面用 add 加`);
	return { summary: str(raw.summary, 500), members, items: raw.items };
}

// 批准第一批方案：（需要时）建组员座位和隔间 → 方案里的活进任务池 → 组开始运行。
// approve_first 的组由你在面板 / 命令行调用；不需要你批的由组长第一轮结束时直接调用
export async function approveTeamPlan(cfg: Config, store: Store, teamId: number, plan: TeamPlan, by: 'leader' | 'user', now: () => number = Date.now): Promise<number[]> {
	const team = getTeam(store, teamId);
	if (!team) throw new TeamInputError('NOT_FOUND', `没有工作组 #${teamId}`);
	const project = cfg.projects[team.project];
	if (!project) throw new TeamInputError('NOT_FOUND', `没有项目 ${team.project}`);
	const at = () => new Date(now()).toISOString();
	const created = () => {
		const lt = team.leader_task_id ? store.getTask(team.leader_task_id) : null;
		return Boolean(lt?.plan_json && (JSON.parse(lt.plan_json) as { created?: unknown }).created);
	};
	if (created()) throw new TeamInputError('BAD_ARGS', '第一批活已经批准过了');
	// 方案提议的组员：先写座位（事务里，组里还没有组员时才写）
	if (plan.members.length) {
		tx(store, () => {
			if (membersOf(store, teamId).some((m) => m.role === 'member')) return;
			plan.members.forEach((m, i) => insertMember(store, { teamId, idx: i + 1, role: 'member', agent: m.agent, model: m.model ?? null, effort: m.effort ?? null, dir: cubicleDir(team.dir, i + 1, m.agent), dshHome: seatHome(cfg, teamId, i + 1) }));
		});
	}
	// 再给每个还没有隔间的座位建隔间（上次建到一半失败的，这次接着把剩下的建完）
	for (const m of membersOf(store, teamId).filter((x) => x.role === 'member')) {
		if (!fs.existsSync(path.join(m.dir, '.git'))) await buildCubicle(cfg, project.repo, teamId, m, team.team_branch);
	}
	const seats = membersOf(store, teamId);
	const items = plan.items.map((x, i) => normalizeItem(cfg, x, i + 1, seats, (d) => d >= 1 && d <= i));
	const ids = tx(store, () => {
		// 建隔间要等一会儿：这期间别的进程（面板、命令行）可能已经批准过了，事务里再查一次，免得同一批活进池两次
		if (created()) throw new TeamInputError('BAD_ARGS', '第一批活已经批准过了');
		const cur = getTeam(store, teamId)!;
		// 建隔间这几秒里组被取消了（第 4 步挑错）：不再往取消了的组里放活（已经建好的隔间留着，不删东西；清理文件夹是第 5 步）
		if (['done', 'cancelled'].includes(cur.status)) throw new TeamInputError('BAD_ARGS', `工作组 #${teamId} 已经${cur.status === 'cancelled' ? '取消' : '结束'}了，第一批活不再进任务池`);
		// 第 5d 步（验收 K14）：第一批活是组长写的，你批准只是放行；以前你批准时记成“你加了 #24”，交接和面板上的“谁加的”都不对
		const ids = insertPoolItems(cfg, store, cur, items, 'leader', at(), (d, made) => made[d - 1]);
		if (cur.status === 'forming') updateTeam(store, teamId, { status: 'running', reason: null }, at());
		if (cur.leader_task_id) store.updateTask(cur.leader_task_id, { plan_json: JSON.stringify({ ...plan, created: ids }) });
		insertMessage(store, teamId, { src: 'dispatcher', dst: 'all', kind: 'system', state: 'logged', plain: firstBatchLine(ids.length, false), body: plan.summary || null, created_at: at() });
		return ids;
	});
	return ids;
}

// 等你批准的第一批方案（approve_first）
export function pendingPlan(store: Store, team: TeamRow): TeamPlan | null {
	if (team.status !== 'forming' || !team.leader_task_id) return null;
	const t: Task | null = store.getTask(team.leader_task_id);
	if (!t?.plan_json) return null;
	const p = JSON.parse(t.plan_json) as TeamPlan & { created?: number[] };
	return p.created ? null : p;
}

// 本组任务的简短清单（组长提示词、status 命令用）
export function poolLines(store: Store, teamId: number, max = 30): string[] {
	const seats = membersOf(store, teamId);
	return teamTasks(store, teamId)
		.filter((t) => t.kind !== 'team-lead')
		.slice(-max)
		.map((t) => {
			const seat = seats.find((m) => m.id === t.member_id);
			return `${taskLabel(t)} ${t.status}${seat ? ` · ${seatShort(seat)}` : ' · 谁有空谁做'}${t.depends_on.length ? ` · 等 ${t.depends_on.map((d) => `#${d}`).join('、')}` : ''}`;
		});
}
