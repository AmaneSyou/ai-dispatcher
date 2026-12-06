// 工作组测试共用的搭建工具：临时仓库（路径里故意带中文、#、空格）、一个工作组、几个组员隔间（真的 git worktree）、
// 假代理、跑 hive.mjs 的小工具。全部在系统临时目录里，不碰 G:\HiveWork，不调用任何真实 AI
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after } from 'node:test';
import type { Adapter, AgentRunInput, AgentRunResult } from '../src/adapters/types.ts';
import { noteVerdict } from '../src/adapters/verdict.ts';
import { auditToolCall } from '../src/audit.ts';
import type { Config } from '../src/config.ts';
import { askWaitFor, teamOf } from '../src/config.ts';
import { Store } from '../src/db.ts';
import { git } from '../src/git.ts';
import { Runner } from '../src/runner.ts';
import type { TeamHubOptions } from '../src/team/hub.ts';
import { TeamHub } from '../src/team/hub.ts';
import { addCubicleWorktree, cubicleDir, ensureTeamDirs, hivePaths, installHive, teamLayout } from '../src/team/dirs.ts';
import { teamDirName } from '../src/team/paths.ts';
import type { MemberRow } from '../src/team/store.ts';
import { getMember, insertMember, insertTeam, membersOf, updateMember } from '../src/team/store.ts';

export const GIT = process.env.DISPATCHER_GIT ?? (fs.existsSync('C:\\Program Files\\Git\\cmd\\git.exe') ? 'C:\\Program Files\\Git\\cmd\\git.exe' : 'git');

export type Env = { root: string; repo: string; cfg: Config; store: Store };

// 测试建的临时目录：这个测试文件跑完后删掉（先关数据库；删不掉就算了，不影响结果）。
// fs.rmSync 遇到目录联接只删联接本身，不会删到联接指向的地方
const temps: { dir: string; store?: Store }[] = [];
export function trackTemp(dir: string, store?: Store): void {
	temps.push({ dir, store });
}
after(() => {
	for (const t of temps) {
		try {
			t.store?.close();
		} catch {
			// 已经关了
		}
		try {
			fs.rmSync(t.dir, { recursive: true, force: true, maxRetries: 3 });
		} catch {
			// 被占用就留着
		}
	}
});

// 临时仓库 + 配置。蜂窝根目录也在临时目录里（路径带中文、#、空格）
export async function setupEnv(): Promise<Env> {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive 测试#'));
	const repo = path.join(root, 'repo');
	fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
	fs.mkdirSync(path.join(repo, 'test'), { recursive: true });
	fs.writeFileSync(path.join(repo, 'package.json'), '{"type":"module"}\n');
	fs.writeFileSync(path.join(repo, 'src', 'add.js'), 'export const add = () => 0;\n');
	fs.writeFileSync(path.join(repo, 'src', 'b.js'), 'export const b = 1;\n');
	fs.writeFileSync(
		path.join(repo, 'test', 'add.test.js'),
		"import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { add } from '../src/add.js';\ntest('add', () => assert.equal(add(1, 2), 3));\n",
	);
	await git(GIT, repo, ['init', '-b', 'main']);
	await git(GIT, repo, ['add', '-A']);
	await git(GIT, repo, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'init']);
	const cfg: Config = {
		workRoot: path.join(root, 'work'),
		git: GIT,
		dashboard: { host: '127.0.0.1', port: 0 },
		agents: { dsh: { install: '', concurrency: 2, maxAttempts: 2, timeoutMinutes: 1, keyFile: '', dailyTokenBudget: 1_000_000 } },
		projects: { p: { repo, baseBranch: 'main', gates: [{ name: '单元测试', cmd: 'node --test', timeoutMinutes: 1 }] } },
		team: { root: path.join(root, '蜂窝 #1') },
	};
	fs.mkdirSync(cfg.workRoot, { recursive: true });
	const store = new Store(path.join(cfg.workRoot, 'db.sqlite'));
	trackTemp(root, store);
	return { root, repo, cfg, store };
}

export function result(over: Partial<AgentRunResult> = {}): AgentRunResult {
	return {
		outcome: 'completed',
		errorCode: null,
		errorMessage: null,
		sessionId: 'fake-session',
		finalText: '完成',
		usage: { tokensIn: 100, tokensOut: 20, tokensCacheRead: 50, tokensCacheWrite: 0 },
		violations: [],
		exitCode: 0,
		...over,
	};
}

// 按轮次执行预设动作的假代理（可以是异步的：例如在隔间里真的跑 hive.mjs）
export function fakeAdapter(steps: ((i: AgentRunInput) => Partial<AgentRunResult> | void | Promise<Partial<AgentRunResult> | void>)[], name = 'dsh'): Adapter & { inputs: AgentRunInput[] } {
	const inputs: AgentRunInput[] = [];
	return {
		name,
		inputs,
		async run(input) {
			inputs.push(input);
			const step = steps[inputs.length - 1];
			return result((await step?.(input)) ?? {});
		},
	};
}

export type TeamFixture = {
	teamId: number;
	teamDir: string;
	branch: string;
	leader: MemberRow;
	members: MemberRow[];
};

// 建一个工作组：工作组分支 team/<n>/main、共享区、组长座位（目录里只装 .hive，不建副本）、组员隔间（真的 worktree）
export async function makeTeam(env: Env, agents: string[] = ['dsh', 'dsh'], over: { status?: string } = {}): Promise<TeamFixture> {
	const { cfg, store, repo } = env;
	const at = new Date().toISOString();
	const startSha = (await git(GIT, repo, ['rev-parse', 'main'])).trim();
	const teamId = insertTeam(store, { project: 'p', title: '测试工作组', goal: '把 add 做对', status: over.status ?? 'running', dir: '', teamBranch: '', startSha, at });
	const teamDir = path.join(teamOf(cfg).root, teamDirName('p', teamId));
	const branch = `team/${teamId}/main`;
	store.db.prepare('update teams set dir = ?, team_branch = ? where id = ?').run(teamDir, branch, teamId);
	await git(GIT, repo, ['branch', branch, 'main']);
	ensureTeamDirs(teamDir);
	const leaderDir = teamLayout(teamDir).leader;
	fs.mkdirSync(leaderDir, { recursive: true });
	const leaderId = insertMember(store, { teamId, idx: 0, role: 'leader', agent: 'claude', dir: leaderDir, dshHome: '' });
	installHive(leaderDir, { v: 1, team: teamId, idx: 0, role: 'leader', agent: 'claude', askWaitSec: 170, claimWaitSec: 15 });
	for (let i = 0; i < agents.length; i++) {
		const idx = i + 1;
		const dir = cubicleDir(teamDir, idx, agents[i]);
		await addCubicleWorktree(GIT, repo, dir, `team/${teamId}/m${idx}`, branch);
		insertMember(store, { teamId, idx, role: 'member', agent: agents[i], dir, dshHome: '' });
		installHive(dir, { v: 1, team: teamId, idx, role: 'member', agent: agents[i], askWaitSec: askWaitFor(cfg, agents[i]), claimWaitSec: 15 });
	}
	const all = membersOf(store, teamId);
	return { teamId, teamDir, branch, leader: getMember(store, leaderId)!, members: all.filter((m) => m.role === 'member') };
}

// 给某个组员建一件活（已经指到它的隔间；状态默认 queued）
export async function teamTask(env: Env, fx: TeamFixture, seat: MemberRow, over: { title?: string; allow?: string[]; status?: 'queued' | 'pooled' | 'running'; maxAttempts?: number } = {}): Promise<number> {
	const { store } = env;
	const id = store.createTask({
		project: 'p',
		title: over.title ?? '实现 add',
		spec: '让测试通过',
		allow: over.allow ?? ['src/**'],
		readonly: ['test/**'],
		agent: seat.agent,
		maxAttempts: over.maxAttempts ?? 2,
		teamId: fx.teamId,
		memberId: seat.id,
		status: over.status ?? 'queued',
		escalate: [],
		// 不要 AI 复核：测试里只有假代理
		noReview: true,
	});
	const sha = (await git(GIT, seat.dir, ['rev-parse', 'HEAD'])).trim();
	const branch = (await git(GIT, seat.dir, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
	store.updateTask(id, { worktree: seat.dir, base_sha: sha, branch });
	return id;
}

// 只要中转（不派活）：Runner 只是个壳，不 start
export function makeHub(env: Env, opts: TeamHubOptions = {}, adapters: Record<string, Adapter> = {}): { runner: Runner; hub: TeamHub; logs: string[] } {
	const logs: string[] = [];
	const runner = new Runner({ cfg: env.cfg, store: env.store, adapters, log: (m) => logs.push(m), team: false, teamOptions: { viewGapMs: 0, ...opts } });
	return { runner, hub: runner.team, logs };
}

// 让某个座位“正在运行”（收件窗口打开），不经过 Runner
export function openWindow(env: Env, m: MemberRow, startedAt = new Date(Date.now() - 1000).toISOString()): void {
	updateMember(env.store, m.id, { run_started_at: startedAt, run_ended_at: null, state: 'working' });
}

// 直接往发件箱写一封信（模拟 hive.mjs；mtime 按现在）
export function drop(m: MemberRow, clientId: string, msg: Record<string, unknown>, raw?: string): string {
	const box = hivePaths(m.dir).outbox;
	fs.mkdirSync(box, { recursive: true });
	const file = path.join(box, `${clientId}.json`);
	fs.writeFileSync(file, raw ?? JSON.stringify({ v: 1, client_id: clientId, ...msg }), 'utf8');
	return file;
}

export function readReply(m: MemberRow, clientId: string): Record<string, unknown> | null {
	const h = hivePaths(m.dir);
	for (const f of [path.join(h.inbox, `re-${clientId}.json`), path.join(h.inboxRead, `re-${clientId}.json`)]) {
		if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8'));
	}
	return null;
}

export type HiveRun = { code: number; out: string };

// 在隔间里真的跑 node .hive/hive.mjs（子进程），期间每 50 毫秒让中转扫一次
export async function runHive(dir: string, args: string[], hub: TeamHub | null, env: NodeJS.ProcessEnv = {}): Promise<HiveRun> {
	const child = spawn(process.execPath, [path.join('.hive', 'hive.mjs'), ...args], { cwd: dir, env: { ...process.env, HIVE_POLL_MS: '50', ...env }, windowsHide: true });
	let out = '';
	child.stdout.on('data', (d) => (out += d.toString('utf8')));
	child.stderr.on('data', (d) => (out += d.toString('utf8')));
	const timer = hub ? setInterval(() => hub.scanOnce(), 50) : null;
	try {
		const code = await new Promise<number>((resolve) => child.on('close', (c) => resolve(c ?? -1)));
		return { code, out: out.trim() };
	} finally {
		if (timer) clearInterval(timer);
	}
}

// 写心跳（假装调度器在运行 / 停了）
export function beat(m: MemberRow, ageMs = 0): void {
	fs.writeFileSync(hivePaths(m.dir).heartbeat, new Date(Date.now() - ageMs).toISOString());
}

// ---------- 第 5d 步：走真审计的假代理 ----------

// 一轮里“模拟的工具调用”：走真的 auditToolCall + noteVerdict（用 run 传进来的审计上下文），返回 'stop' 时这一轮 outcome = killed。
// before：调用之前做的事（例如改文件）；result：这一轮结果里要改的字段
export type AuditCall = { tool: string; input: unknown };
export type AuditStep = { calls?: AuditCall[]; before?: (i: AgentRunInput) => void | Promise<void>; result?: Partial<AgentRunResult> };

export async function runAuditStep(step: AuditStep | undefined, input: AgentRunInput): Promise<AgentRunResult> {
	await step?.before?.(input);
	const r = result({ sessionId: input.sessionId ?? `s-${input.taskId}`, ...(step?.result ?? {}) });
	r.violations = [];
	for (const c of step?.calls ?? []) {
		if (noteVerdict(r, auditToolCall(c.tool, c.input, input.audit), c.tool, c.input, input.audit, input.onAudit)) {
			r.outcome = 'killed';
			break;
		}
	}
	return r;
}

export function auditingFake(steps: AuditStep[], name = 'dsh'): Adapter & { inputs: AgentRunInput[]; prompts: string[]; sessions: (string | null)[] } {
	const inputs: AgentRunInput[] = [];
	const prompts: string[] = [];
	const sessions: (string | null)[] = [];
	return {
		name,
		inputs,
		prompts,
		sessions,
		async run(input) {
			inputs.push(input);
			prompts.push(input.prompt);
			sessions.push(input.sessionId);
			return runAuditStep(steps[inputs.length - 1], input);
		},
	};
}
