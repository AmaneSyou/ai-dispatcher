import fs from 'node:fs';
import path from 'node:path';
import { watchSpawns } from './adapters/jsonl.ts';
import type { Adapter, AgentRunResult, Usage } from './adapters/types.ts';
import { ENV_ERROR_CODES } from './adapters/types.ts';
import type { Config, ProjectConfig } from './config.ts';
import { agentLimits, askWaitFor, DEFAULT_ESCALATION, DEFAULT_PROTECTED, DISPATCHER_PORTS, JUDGE_AGENTS, localDenyPortsOf, localToolGrants, protectedWriteDirs, REVIEW_ORDER, reviewOf, sensitiveDirs, teamOf, triageOf, workPaths } from './config.ts';
import type { AuditRecord, RecordBase } from './audit-records.ts';
import { aiDidNotRun, applyHold, approve, approvedCommands, approvedFor, AUDIT_BY, auditSink, closePendingOfAttempt, closeRecord, deny, expireUnused, getRecord, holdsToRecover, markDelivered, newNotesCount, postCheck, recoverHolds, releaseNoteFor, sweepAudit, takeHold, unclaimApproved } from './audit-records.ts';
import type { Store, Task } from './db.ts';
import { subagentLimit } from './db.ts';
import type { GateReport } from './gates.ts';
import { formatReport, HUMAN_GATE_EXIT, runCommands, runGates } from './gates.ts';
import { attachWorktree, branchExists, changedSince, commitAll, createWorktree, git, headSha, removeWorktree } from './git.ts';
import { mergeTask } from './merge.ts';
import { enabledAgents, extractJson, extractPlan, normalizePlan } from './plan.ts';
import type { DependencyInfo } from './prompts.ts';
import { BUILTIN_IMAGE, grantsFor, switchesOf, switchNotes } from './caps.ts';
import { auditPrompt, dependencyNotes, escalationPrompt, feedbackPrompt, firstPrompt, planPrompt, retryPrompt, reviewPrompt, triagePrompt } from './prompts.ts';
import type { TeamHubOptions } from './team/hub.ts';
import { teamPreGate } from './team/gates.ts';
import { HIVE_COMMANDS, TeamHub } from './team/hub.ts';
import { installTeam } from './team/leader.ts';
import { safeReadRoots } from './team/perms.ts';
import { seatLabel } from './team/plain.ts';
import type { CubiclePrep } from './team/pool.ts';
import { absorbStopNote, applyStop, assignWork, depsFingerprint, itemPassed, itemPrompt, itemStopped, pooledItem, prepareCubicle, quotaStop, shutdownBeforeStart, shutdownStop, wantsItemPrompt } from './team/pool.ts';
import { baseBy, conflictPrompt, isRestartBy, memberRules, MERGE_BY, RESTART_BY, restartPrompt, RESUME_BY, resumePrompt, STOP_BY, stopPrompt, teamReminder } from './team/prompts.ts';
import { getMember, getTeam, insertMessage, membersOf, tx, updateMember } from './team/store.ts';
import { userLeaderAllow, userLeaderDeny, userMemberDecide } from './team/audit-team.ts';
import { runLeadRound } from './team/wake.ts';
import type { SweepFn } from './sweep.ts';
import { defaultSweep, sweepFailLine, sweepLine } from './sweep.ts';
import { run, tail, timestampSlug } from './util.ts';

export type RunnerOptions = {
	cfg: Config;
	store: Store;
	adapters: Record<string, Adapter>;
	// 允许读取的额外目录（各代理的安装目录），由入口填充
	allowedRead?: string[];
	// 返回非空表示该代理因额度原因暂不派发（由入口按订阅额度计算，测试里可注入）
	quotaBlock?: (agent: string) => string | null;
	// 这个代理此刻是否在用付费额度（用于记账和每日上限）
	paidMode?: (agent: string) => boolean;
	log?: (msg: string) => void;
	// 工作组中转（TeamHub）：start() 时开始每秒扫发件箱；false = 不开（默认开）
	team?: boolean;
	teamOptions?: TeamHubOptions;
	// 第 5c 步（冒烟 K10）：中止一轮 AI 后清扫命令行里带这一轮工作区路径的残留进程（src/sweep.ts）。
	// 不写 = 正式的清扫（只在 Windows 上做；node --test 的测试进程里不写 = 不扫，见 defaultSweep）；测试可以换成假的；false = 不扫
	sweep?: SweepFn | false;
};

// 工作组的活：组员工具目录 .hive 不进暂存区、不进提交、不算改动
const teamExclude = (t: Pick<Task, 'team_id'>): string[] | undefined => (t.team_id ? ['.hive'] : undefined);

const DEFAULT_QUOTA_PAUSE_MINUTES = 30;

const joinWarn = (a: string | null, b: string): string => (a ? `${a}；${b}` : b);

// 换代理时任务单独选的模型要清掉（模型名跟着代理走，例如 Claude 的 opus 交给 Codex 就不认识）；事件里补一句说明
const modelDropNote = (t: Pick<Task, 'model' | 'effort'>, to: string): string => (t.model || t.effort ? `；模型改用 ${to} 的默认设置` : '');

// 开工日志里的“用什么模型”：任务单独选了才写
const modelText = (t: Pick<Task, 'model' | 'effort'>): string => (t.model || t.effort ? `，单独用 ${[t.model, t.effort].filter(Boolean).join(' / ')}` : '');

// 这个任务最近一轮有汇报的输出；指定 agent 时只看那家的
function lastReport(store: Store, taskId: number, agent?: string): string | null {
	const a = store
		.attemptsFor(taskId)
		.reverse()
		.find((x) => x.final_text?.trim() && (!agent || x.agent === agent));
	return a?.final_text ?? null;
}

// 跑的过程中把累计用量写进这一轮的记录（面板实时显示、DSH 每日预算也能算上正在跑的）。
// 最多每 2 秒写一次；写失败（例如数据库正忙）只跳过这一次，不影响任务本身
export const USAGE_WRITE_INTERVAL_MS = 2000;
export function liveUsageWriter(store: Store, attemptId: number, intervalMs = USAGE_WRITE_INTERVAL_MS, now: () => number = Date.now): (u: Usage) => void {
	let last = -Infinity;
	return (u) => {
		const t = now();
		if (t - last < intervalMs) return;
		last = t;
		try {
			store.updateAttemptUsage(attemptId, u);
		} catch {
			// 下一次再写
		}
	};
}

// 订阅制的几家可以替代彼此；DSH 只受自己的 token 预算限制，不参与。
// 同一家排在前面的优先。Claude 订阅接不了时先交给 Antigravity 里的 Claude（同是 Claude 模型、用免费额度），
// 再到 Codex、Gemini；Codex 接不了时仍先交给 Claude。没启用的代理会被跳过，所以都没启用时和以前完全一样
const TAKEOVER: [string, string][] = [
	['claude', 'agy-claude'],
	['claude', 'codex'],
	['claude', 'gemini'],
	['codex', 'claude'],
	['codex', 'agy-claude'],
	['codex', 'gemini'],
	['agy-claude', 'claude'],
	['agy-claude', 'codex'],
	['agy-claude', 'gemini'],
	['gemini', 'codex'],
	['gemini', 'claude'],
	['gemini', 'agy-claude'],
];

export class Runner {
	opts: RunnerOptions;
	active = new Map<number, { agent: string; abort: AbortController; done: Promise<void> }>();
	timer: NodeJS.Timeout | null = null;
	budgetWarned = new Set<string>();
	quotaWarned = new Map<string, string>();
	// true = 先不派发（面板已打开，但另一个调度器还拿着运行锁）；面板里加任务时的 tick 也不会派
	hold = false;
	// 工作组中转：收发件箱、转信、快照（src/team/hub.ts）
	team: TeamHub;
	// 第 5b 步（冒烟 K1）：调度器正在退出（stop() 已调用）。这时被中止的工作组的活不算“取消”，放回任务池、重启后接着做
	stopping = false;
	// 第 5c 步（冒烟 K10）：调度器退出时被中止的各轮工作区（目录 → 任务号、这一轮开工的时间）。退出时不一轮一轮地扫（每次都要查一遍进程表，
	// 会拖慢被打断的活放回任务池），等在跑的都收完尾后在 stop() 里一起扫一次
	stopSweeps = new Map<string, { taskId: number | null; since: number | null }>();

	constructor(opts: RunnerOptions) {
		this.opts = opts;
		this.team = new TeamHub(this, opts.teamOptions);
		// 第 2b 步：组长命令、权限分级、叫醒组长装进中转（不开工作组时不装，中转保持第 2a 步的默认处理）
		if (opts.team !== false) installTeam(this.team);
	}

	log(msg: string): void {
		(this.opts.log ?? console.log)(`[${new Date().toLocaleTimeString()}] ${msg}`);
	}

	start(intervalMs = 2000): void {
		this.stopping = false;
		// 第 5d 步（D.8）：上次“杀完还没写状态”的等放行记录，按身份停下（普通任务 / 组员的活 → 需要处理，组长 → 组停下）。
		// 第 5d 步挑错（正确性 1）：照设计放在所有恢复之后、覆盖前面的结果——组长那次没结束的叫醒要先由工作组恢复记成“被打断”、
		// 交给它的消息放回待办；组员“上一轮 AI 还活着”的检查、打断次数也照常做。
		// 先记下哪些要恢复（任务还停在“跑着”的；别的关掉，正确性 3），因为后面的恢复会改任务状态。
		// 工作组恢复的数据库部分在它第一个 await 之前同步做完，recoverInterrupted 也是同步的，所以下面到第一次派活之前不会插进别的事
		const pending = holdsToRecover(this.opts.store);
		// 工作组的活先接上（带会话和隔间接着做）；recoverInterrupted 会跳过它们
		if (this.opts.team !== false) {
			this.team.recover().then(
				(notes) => {
					for (const x of notes) this.log(x);
				},
				(e: unknown) => this.log(`恢复工作组时出错：${e instanceof Error ? e.message : String(e)}`),
			);
		}
		const n = this.opts.store.recoverInterrupted();
		if (n) this.log(`有 ${n} 个任务在上次退出时被中断，已标为“需要你处理”`);
		const holds = recoverHolds(this, pending);
		if (holds) this.log(`有 ${holds} 条命令在上次退出时停下等放行，已恢复成“等放行”`);
		// 派活之前先收一遍发件箱：崩溃前留下的信按上一轮的时间段收下（派活会改写座位的“这一轮开始时间”）
		if (this.opts.team !== false) this.team.scan();
		this.tick();
		this.timer = setInterval(() => this.tick(), intervalMs);
		if (this.opts.team !== false) this.team.start(teamOf(this.opts.cfg).scanMs);
	}

	async stop(): Promise<void> {
		this.stopping = true;
		if (this.timer) clearInterval(this.timer);
		this.team.stop();
		for (const a of this.active.values()) a.abort.abort();
		await Promise.allSettled([...this.active.values()].map((a) => a.done));
		// 第 5c 步（冒烟 K10）：被中止的各轮留下的残留进程一起扫一次（还在“正在退出”状态里做，期间不派活）
		if (this.stopSweeps.size) {
			const dirs = [...this.stopSweeps.keys()];
			const vals = [...this.stopSweeps.values()];
			const ids = [...new Set(vals.map((v) => v.taskId).filter((x): x is number => x != null))];
			// 一起扫时按最早开工的那一轮算“这一轮以后起的”（各轮都是这次运行里开的）
			const starts = vals.map((v) => v.since).filter((x): x is number => x != null);
			this.stopSweeps.clear();
			await this.sweepDirs(dirs, ids.length === 1 ? ids[0] : null, `调度器退出时（${ids.map((x) => `#${x}`).join('、') || '后台'}被中止）`, starts.length === vals.length ? Math.min(...starts) : null);
		}
		// 在跑的都收完尾了：“正在退出”只管 stop() 进行中这段（不派活、被中止的活放回任务池）。
		// 命令行退出时 stop() 一结束就同步关服务器、结束进程，中间不会再有 tick；
		// 复位是为了停过的调度器（测试里、或以后先停再接着用）手动 tick 还能派活，不会一直卡着
		this.stopping = false;
	}

	// 第 5c 步（冒烟 K10）：这一轮是被中止的（取消、超时、审计叫停、调度器退出、组长 stop / cancel、预算叫停），
	// 整树结束可能漏掉刚好那一刻新起的子进程：补扫一次命令行里带这一轮工作区路径的残留进程。
	// 正常结束的轮次不扫。等它扫完再往下走（同一个工作区的下一轮要在这之后才开工；隔间要另存 / 清理也在这之后）。
	// since：这一轮开工的时间（只结束这之后起的进程，这一轮之前就开着的终端、工具不动）
	async sweepAfterStop(taskId: number | null, dir: string | null | undefined, r: Pick<AgentRunResult, 'outcome'>, signal?: AbortSignal, since: number | null = null): Promise<void> {
		if (!dir || (this.opts.sweep ?? defaultSweep()) === false) return;
		if (!['cancelled', 'timeout', 'killed'].includes(r.outcome) && !signal?.aborted) return;
		// 调度器正在退出：记下来，stop() 等在跑的都收完尾后一起扫（退出时不会再开新的一轮，不用急着扫）
		if (this.stopping) {
			this.stopSweeps.set(dir, { taskId, since });
			return;
		}
		await this.sweepDirs([dir], taskId, '这一轮被中止后', since);
	}

	// 清扫这些目录（中止一轮后）。出错只记日志
	async sweepDirs(dirs: string[], taskId: number | null, when: string, since: number | null = null): Promise<void> {
		const fn = this.opts.sweep ?? defaultSweep();
		if (fn === false) return;
		const res = await fn(dirs, { since }).catch((e: unknown) => ({ killed: [], failed: [], error: e instanceof Error ? e.message : String(e) }));
		const who = taskId ? `#${taskId} ` : '';
		if (res.error) this.log(`${who}${when}清扫残留进程没做成：${res.error}`);
		const parts: string[] = [];
		if (res.killed.length) parts.push(`结束了 ${res.killed.length} 个还占着工作区的残留进程：${sweepLine(res)}`);
		// 没结束掉的也要记（例如拒绝访问）：不然日志里看不出还有东西占着工作区（挑错 正确性 7 / 安全 6）
		if (res.failed?.length) parts.push(`有 ${res.failed.length} 个残留进程没结束掉：${sweepFailLine(res)}`);
		if (!parts.length) return;
		const text = `${when}，${parts.join('；')}`;
		this.log(`${who}${text}`);
		try {
			this.opts.store.addEvent(taskId, null, 'warn', 'sweep', text);
		} catch {
			// 记不下事件不影响
		}
		// 工作组的活：组聊里也记一条（纯记录，不打扰；挑错 体验 7）
		try {
			const t = taskId ? this.opts.store.getTask(taskId) : null;
			if (t?.team_id) {
				const teamId = t.team_id;
				tx(this.opts.store, () => insertMessage(this.opts.store, teamId, { src: 'dispatcher', dst: 'all', kind: 'system', state: 'logged', task_id: taskId, data: { sweep: 1 }, plain: `【系统】#${taskId} ${text}`, created_at: new Date().toISOString() }));
			}
		} catch {
			// 记不下不影响
		}
	}

	activeCount(agent: string): number {
		let n = 0;
		for (const a of this.active.values()) if (a.agent === agent) n++;
		return n;
	}

	// 只有 DSH 按 token 计费；Claude / Codex 用的是订阅额度，靠“额度用完就暂停”管理
	overBudget(agent: string): boolean {
		if (agent !== 'dsh') return false;
		const limit = this.opts.cfg.agents.dsh.dailyTokenBudget;
		const u = this.opts.store.usageToday(agent);
		const used = u.tokensIn + u.tokensOut;
		if (used < limit) {
			this.budgetWarned.delete(agent);
			return false;
		}
		if (!this.budgetWarned.has(agent)) {
			this.budgetWarned.add(agent);
			this.opts.store.addEvent(null, null, 'warn', 'budget', `${agent} 今日已用 ${used} token，达到上限 ${limit}，暂停派发`);
			this.log(`${agent} 达到今日预算，暂停派发`);
		}
		return true;
	}

	// 没过时交给谁。任务自己指定了（escalate）就按任务的：列表是“起始代理之后依次交给谁”；
	// 没指定就按设置里的升级顺序。不可用（没启用、没登录、找不到程序）的跳过
	nextAgent(current: string, t?: Pick<Task, 'escalate'>): string | null {
		if (t?.escalate) {
			const list = t.escalate.filter((a) => this.opts.adapters[a]);
			const i = list.indexOf(current);
			return i >= 0 ? (list[i + 1] ?? null) : (list[0] ?? null);
		}
		const chain = (this.opts.cfg.escalation ?? DEFAULT_ESCALATION).filter((a) => this.opts.adapters[a]);
		const i = chain.indexOf(current as (typeof chain)[number]);
		return i >= 0 && i + 1 < chain.length ? chain[i + 1] : null;
	}

	// 代理此刻不能接活的原因（没启用/没登录、额度用完暂停、额度保护），能接活返回 null
	unavailable(agent: string): string | null {
		if (!this.opts.adapters[agent]) return '不可用（未启用或未登录）';
		const pause = this.opts.store.agentPause(agent);
		if (pause) return `额度用完，暂停到 ${new Date(pause.until).toLocaleString()}`;
		return this.opts.quotaBlock?.(agent) ?? null;
	}

	// Claude 和 Codex 一方接不了活、另一方可以时，把排队中的任务转过去（不是失败，不扣轮数）
	takeovers(): void {
		const { cfg, store } = this.opts;
		if (cfg.takeover === false) return;
		for (const [from, to] of TAKEOVER) {
			const why = this.unavailable(from);
			if (!why || this.unavailable(to)) continue;
			for (const t of store.queuedFor(from)) {
				store.updateTask(t.id, {
					agent: to,
					stage_attempts: 0,
					max_attempts: agentLimits(cfg, to).maxAttempts,
					session_id: null,
					// 原代理已经做过几轮，就让接手方看到交接说明；还没开始就沿用原来的交接关系
					handoff_from: t.stage_attempts > 0 ? from : t.handoff_from,
					model: null,
					effort: null,
					reason: `${from} ${why}，改由 ${to} 接手`,
				});
				store.addEvent(t.id, null, 'warn', 'takeover', `${from} ${why}，改由 ${to} 接手${modelDropNote(t, to)}`);
				this.log(`#${t.id} ${from} 接不了，改由 ${to} 接手`);
			}
		}
	}

	tick(): void {
		// 第 5b 步挑错（正确性 2 / 安全 1）：调度器正在退出（stop() 已调用、在等在跑的收尾）时不再派活、不再领新活：
		// 不然退出打断后放回任务池的活会被面板按钮触发的 tick 立刻再派出去，新开的那一轮不在 stop() 等的名单里，退出后 AI 进程成了孤儿
		if (this.hold || this.stopping) return;
		const { store } = this.opts;
		// 第 5d 步（D.7）：等放行、但任务 / 组已经走了别的出口的记录关掉（不靠每个出口自己记得关）
		try {
			sweepAudit(store, new Date().toISOString());
		} catch (e) {
			this.log(`整理等放行的记录时出错：${e instanceof Error ? e.message : String(e)}`);
		}
		// CLI 在另一个进程里取消任务时，只改了数据库，这里负责真正停掉
		for (const [id, a] of this.active) {
			if (store.getTask(id)?.status === 'cancelled') a.abort.abort();
		}
		this.takeovers();
		// 判断难度、复核都很快，先占位置；它们和普通任务共用各家的同时运行数
		this.startTriage();
		this.startReviews();
		this.startTeamLeads();
		// 工作组任务池：把活派给空闲的座位（变成排队，下面照常领走）。算运行数时组长那一轮也算在内
		if (this.opts.team !== false) assignWork(this);
		for (const [agent, adapter] of Object.entries(this.opts.adapters)) {
			if (store.agentPause(agent)) continue;
			const blocked = this.opts.quotaBlock?.(agent) ?? null;
			if (blocked) {
				// 同一原因只记一次事件，避免每 2 秒刷屏
				if (this.quotaWarned.get(agent) !== blocked) {
					this.quotaWarned.set(agent, blocked);
					store.addEvent(null, null, 'warn', 'quota-guard', `${agent}：${blocked}`);
					this.log(`${agent} ${blocked}`);
				}
				continue;
			}
			this.quotaWarned.delete(agent);
			const limit = agentLimits(this.opts.cfg, agent).concurrency;
			while (this.activeCount(agent) < limit && !this.overBudget(agent)) {
				const task = store.claimNextQueued(agent);
				if (!task) break;
				const abort = new AbortController();
				const done = this.process(task, adapter, abort.signal).finally(() => this.active.delete(task.id));
				this.active.set(task.id, { agent, abort, done });
			}
		}
	}

	// 叫醒了的组长（kind = team-lead、queued）：按编号领走、在组长目录跑一轮（src/team/wake.ts）。
	// 同时最多 team.maxLeaderRuns 个组长。组长自己不受那家“同时运行数”的限制（有意的：组员都在等组长回答时，
	// 如果组长也要排队等组员腾位置，就会互相等；组长一轮很短），所以那家最多会比上限多跑 maxLeaderRuns 个；
	// 组长在跑时算进那家的运行数，普通活会少领
	startTeamLeads(): void {
		const { store, cfg } = this.opts;
		if (this.opts.team === false) return;
		const max = teamOf(cfg).maxLeaderRuns;
		let running = [...this.active.keys()].filter((id) => store.getTask(id)?.kind === 'team-lead').length;
		const rows = store.db.prepare(`select id from tasks where kind = 'team-lead' and status = 'queued' and archived = 0 order by updated_at, id`).all() as { id: number }[];
		for (const row of rows) {
			if (running >= max) return;
			const id = Number(row.id);
			if (this.active.has(id)) continue;
			const t = store.getTask(id);
			if (!t) continue;
			// 第 5 步：工作组预算到了 100%：不叫醒组长（已经排上队的也先不跑，加了预算再跑）
			if (t.team_id && Number((store.db.prepare('select budget_hold from teams where id = ?').get(t.team_id) as { budget_hold?: number } | undefined)?.budget_hold ?? 0) > 0) continue;
			const adapter = this.opts.adapters[t.agent];
			if (!adapter || !this.usable(t.agent)) continue;
			const got = store.claimTaskById(id);
			if (!got) continue;
			running++;
			this.launch(got, t.agent, (signal) => runLeadRound(this, got, adapter, signal));
		}
	}

	// 等所有能派发的任务结束（测试和 run --once 用）；暂停中的代理的任务留在队列里
	async drain(): Promise<void> {
		for (;;) {
			this.tick();
			if (this.active.size === 0) return;
			await Promise.race([...this.active.values()].map((a) => a.done));
		}
	}

	// 额度用完时那家暂停到什么时候：适配器给了恢复时间就用它，没给就按设置的分钟数
	quotaUntil(agent: string, r: AgentRunResult): string {
		const minutes = (this.opts.cfg.agents as Record<string, { quotaPauseMinutes?: number } | undefined>)[agent]?.quotaPauseMinutes ?? DEFAULT_QUOTA_PAUSE_MINUTES;
		return r.resetAt && r.resetAt > new Date().toISOString() ? r.resetAt : new Date(Date.now() + minutes * 60_000).toISOString();
	}

	handleQuota(t: Task, agent: string, r: AgentRunResult): void {
		const { store } = this.opts;
		const until = this.quotaUntil(agent, r);
		const when = new Date(until).toLocaleString();
		store.pauseAgent(agent, until, r.errorMessage ?? '额度用完');
		// 额度问题不是任务的错：不计轮次，放回队列等恢复
		store.updateTask(t.id, { status: 'queued', reason: `${agent} 额度用完，预计 ${when} 恢复后继续` });
		store.addEvent(t.id, null, 'warn', 'quota', `${agent} 额度用完，暂停到 ${when}：${r.errorMessage ?? ''}`);
		this.log(`${agent} 额度用完，暂停到 ${when}`);
	}

	async process(task: Task, adapter: Adapter, signal: AbortSignal): Promise<void> {
		const { cfg, store } = this.opts;
		const wp = workPaths(cfg);
		const fail = (reason: string, status: Task['status'] = 'needs_human') => {
			store.updateTask(task.id, { status, reason });
			store.addEvent(task.id, null, status === 'failed' ? 'error' : 'warn', status, reason);
			this.log(`#${task.id} ${status === 'needs_human' ? '需要你处理' : '失败'}：${reason}`);
		};
		try {
			const project = cfg.projects[task.project];
			if (!project) return fail(`未知项目 ${task.project}`);
			const protectedGlobs = [...DEFAULT_PROTECTED, ...(project.protected ?? [])];
			const limits = agentLimits(cfg, adapter.name);

			let t = task;
			// 工作区里是不是上一版的改动（驳回、取消后重试时为 true；新任务和“从头重来”为 false）
			let hasPrevWork = true;
			// 任务池里刚派出的活（还没定基准提交）：先准备隔间（第 3a 步）。准备不好时活已经放回任务池、告诉了组长
			let cubicle: CubiclePrep | null = null;
			if (pooledItem(t) && !t.base_sha) {
				cubicle = await prepareCubicle(this, t);
				if (!cubicle) return;
				t = store.getTask(t.id)!;
			}
			// 工作组的活只在组员自己的隔间里做（建组时建好）；隔间不在了不能另开工作区，交给组长
			if (t.team_id && (!t.worktree || !t.base_sha || !fs.existsSync(t.worktree))) {
				return fail(`这件工作组的活的隔间不在了（${t.worktree ?? '没有记录'}），没有另开工作区，交给组长决定`);
			}
			if (!t.worktree || !t.base_sha || !fs.existsSync(t.worktree)) {
				const newDir = path.join(wp.worktrees, `${t.project}-${t.id}-${timestampSlug()}`);
				if (t.base_sha && t.branch && (await branchExists(cfg.git, project.repo, t.branch))) {
					// 驳回或取消时工作区被清理了，但分支还在：在原来的路径重新检出，接着上一版做。
					// 必须是原路径：DSH 会拒绝在别的目录续用会话（实测），Claude 的会话也按目录存放
					const old = t.last_worktree ?? t.worktree;
					const dir = old && !fs.existsSync(old) ? old : newDir;
					await attachWorktree(cfg.git, project.repo, dir, t.branch);
					store.updateTask(t.id, { worktree: dir });
					store.addEvent(t.id, null, 'info', 'worktree', `重新检出分支 ${t.branch}，在上一版的基础上继续`);
				} else {
					hasPrevWork = false;
					const dir = newDir;
					const branch = `task/${t.id}-${timestampSlug()}`;
					const sha = await createWorktree(cfg.git, project.repo, project.baseBranch, dir, branch);
					store.updateTask(t.id, {
						worktree: dir,
						last_worktree: null,
						branch,
						base_sha: sha,
						session_id: null,
						last_report: null,
						handoff_from: null,
						dsh_home: path.join(wp.dshHome, `task-${t.id}`),
					});
					store.addEvent(t.id, null, 'info', 'worktree', `创建工作区 ${dir}（分支 ${branch}）`);
				}
				t = store.getTask(t.id)!;
			}
			// 新副本里没有 node_modules 之类没进 git 的东西：先跑项目的准备命令（每个副本成功跑过一次就不再跑）
			const prep = await this.prepare(t, project, t.worktree!);
			if (prep) return fail(prep);
			// 第 5b 步挑错（正确性 1）：调度器退出时这件任务池里的活还在开工前的准备（准备隔间、跑准备命令，这几步不看中止信号），
			// AI 还没开工：不当成“打断了一轮”（不写“接着做”的说明、不提交 [未完成]），放回队列，重启后直接开工
			if (signal.aborted && this.stopping && pooledItem(t) && store.getTask(t.id)?.status === 'running') return shutdownBeforeStart(this, t);
			// 工作组的活：把组员工具放进工作区、记下这一轮开始（中转按这个时间段收它的信）；准备不好就不开这一轮
			if (t.team_id) {
				const why = this.team.beforeRun(t);
				if (why) return fail(why);
			}

			const n = t.attempts + 1;
			const stage = t.stage_attempts + 1;
			fs.mkdirSync(wp.logs, { recursive: true });
			const logFile = path.join(wp.logs, `task-${t.id}-a${n}-${adapter.name}-${timestampSlug()}.ndjson`);
			const paid = this.opts.paidMode?.(adapter.name) ?? false;
			const attemptId = store.addAttempt(t.id, n, adapter.name, logFile, paid);
			// 人的驳回意见优先：它说明的是“验收通过了但人不满意”，和自动验收失败的重试是两回事
			// 换了 AI（或会话接不上）时，新会话看不到之前的对话：把上一轮的汇报、前面几项子任务的情况一起交给它
			// 任务池里的活（第 3a 步）：开工用“接活”的说明（第一件 / 同一会话的下一件 / 换了新会话的接班版），自带组规或提醒
			const itemStart = wantsItemPrompt(t);
			let prompt =
				t.feedback && isRestartBy(t.feedback_by)
					? restartPrompt(t, project, protectedGlobs, Boolean(t.session_id))
					: t.feedback && t.feedback_by === STOP_BY
					? stopPrompt(t, project, protectedGlobs, Boolean(t.session_id))
					: t.feedback && t.feedback_by === MERGE_BY
					? conflictPrompt(t, project, protectedGlobs, Boolean(t.session_id))
					: t.feedback && t.feedback_by === RESUME_BY
					? resumePrompt(t, project, protectedGlobs, Boolean(t.session_id))
					: t.feedback && t.feedback_by === AUDIT_BY
					? auditPrompt(t.feedback, Boolean(t.session_id), t.kind === 'plan' ? planPrompt(t, project, protectedGlobs, { agents: enabledAgents(cfg), feedback: null, prevPlan: null, problem: t.last_report }) : firstPrompt(t, project, protectedGlobs))
					: itemStart
					? itemPrompt(this, t, project, protectedGlobs, cubicle)
					: t.kind === 'plan'
					? planPrompt(t, project, protectedGlobs, { agents: enabledAgents(cfg), feedback: t.feedback, prevPlan: t.feedback ? t.plan_json : null, problem: t.last_report })
					: t.feedback
						? feedbackPrompt(t, project, protectedGlobs, { feedback: t.feedback, sameSession: Boolean(t.session_id), hasPrevWork, prevAgent: t.handoff_from, prevReport: lastReport(store, t.id), by: t.feedback_by })
						: t.session_id && t.last_report
							? retryPrompt(t, t.last_report)
							: t.handoff_from
								? escalationPrompt(t, project, protectedGlobs, t.handoff_from, t.last_report, lastReport(store, t.id, t.handoff_from))
								: firstPrompt(t, project, protectedGlobs);
			if (t.kind !== 'plan' && !t.session_id && t.depends_on.length) prompt += dependencyNotes(await this.dependencyInfo(t, project.repo));
			// 工作组的活：这个会话第一次时附完整组规（第 17 节），之后每轮只附一行提醒
			if (t.team_id && !itemStart) prompt += t.session_id ? teamReminder() : `\n\n${this.memberRulesFor(t)}`;
			// 第 5d 步（用户 15:4x 定：普通任务也有两个开关）：开了的，新会话开头写清能用哪些联网 / 本机工具（同一会话已经说过）
			// 12-06：自带生图的几家（Codex、Gemini）两个开关都关着也要写，说明生图可以用、要在汇报里写明
			if (!t.team_id && !t.session_id && (t.net_read || t.local_tools || BUILTIN_IMAGE.has(adapter.name))) prompt += `\n\n${switchNotes({ ...switchesOf(t), agent: adapter.name, tools: localToolGrants(cfg) }, 'task')}`;
			// 第 5d 步（D.5）：放行 / 不行的说明。原来有别的意见（驳回、复核、冲突、叫停）的不占用它，说明拼在最前面
			const release = releaseNoteFor(store, t.id);
			const delivered = Boolean(release);
			if (release?.release_note && t.feedback_by !== AUDIT_BY) prompt = `${release.release_note}\n\n---\n\n${prompt}`;
			// 这一轮有效的放行（只管一次、只在放行后的下一轮有效）
			const approved = approvedFor(store, t.id, attemptId);
			this.log(`#${t.id} 第 ${n} 轮开始（${adapter.name} 第 ${stage}/${t.max_attempts} 轮${modelText(t)}）：${t.title}`);
			const startHead = t.feedback ? await headSha(cfg.git, t.worktree!) : null;

			// 工作组的活：记下这一轮 AI 的进程号（调度器崩溃重启时，它还活着就不自动接着做）
			const unwatch = t.team_id ? watchSpawns(t.worktree!, (pid) => this.team.noteAgentPid(t, pid)) : null;
			// 第 5c 步（冒烟 K10）：这一轮开工的时间（被中止后只清扫这之后起的残留进程）
			const roundStart = Date.now();
			// 第 5d 步（H.4）：两个开关。工作组跟组走，普通任务跟任务走；这家做不到的不交给它（审计仍按开关本身）
			const grants = grantsFor(cfg, switchesOf(t.team_id ? getTeam(store, t.team_id) : t), adapter.name);
			let r: AgentRunResult;
			try {
				r = await adapter.run({
				taskId: t.id,
				worktree: t.worktree!,
				prompt,
				sessionId: t.session_id,
				home: t.dsh_home ?? path.join(wp.dshHome, `task-${t.id}`),
				logFile,
				timeoutMs: limits.timeoutMinutes * 60_000,
				audit: {
					worktree: t.worktree!,
					sensitive: sensitiveDirs(cfg),
					allowedRead: [t.dsh_home ?? '', ...(this.opts.allowedRead ?? [])].filter(Boolean),
					// 工作组的活：加上你批准过的“读项目外的目录”（座位的 read_roots；每一轮按同样的规则重查，被换成联接、指到凭据目录的去掉）
					readOnly: [...(project.readRoots ?? []), ...(t.member_id ? safeReadRoots(cfg, getMember(store, t.member_id)?.read_roots ?? []) : [])],
					// 第 5d 步：谁在跑（越界只提醒、高危停下等放行）、这一轮有效的放行、本机端口黑名单、写进去等于多拿权限的位置
					...this.auditExtra(t.team_id ? 'member' : 'task', t.worktree!, t.team_id ? (getTeam(store, t.team_id)?.dir ?? undefined) : undefined),
					approved,
					net: grants.auditNet,
					localTools: grants.auditLocal,
				},
				web: grants.web,
				localTools: grants.localTools,
				...(grants.mcpDir ? { mcpDir: grants.mcpDir } : {}),
				// 工作组的活另外放行组员工具 node .hive/hive.mjs（Claude 的 allowedTools、agy 的白名单都按这个生成）
				allowCommands: [...project.gates.map((g) => g.cmd), project.selfCheck ?? '', ...(t.team_id ? HIVE_COMMANDS : []), ...approvedCommands(store, approved)].filter(Boolean),
				paid,
				subagents: subagentLimit(t, adapter.name),
				signal,
				onAudit: auditSink(store, this.recordBase(t, attemptId, adapter.name, t.team_id ? 'member' : 'task'), () => new Date().toISOString()),
				onUsage: liveUsageWriter(store, attemptId),
				// 任务单独选的模型 / 强度（null = 用设置里的）。只有这里传：判断难度、复核（runAux）跑的是别家，不能用这个任务的模型
				model: t.model,
				effort: t.effort,
			});
			} catch (e) {
				// 第 5d 步挑错（正确性 2）：适配器出错、AI 没跑起来：这一轮领走的放行还回去（不然它既不算用掉、也领不到了）
				unclaimApproved(store, t.id, attemptId, new Date().toISOString());
				throw e;
			} finally {
				unwatch?.();
				if (t.team_id) this.team.afterRun(t);
			}
			// 放行说明已经交给 AI 了；交给过的 AUDIT_BY 意见清掉（之后自动重试不再重复说“原样再运行一次”，那时放行已经作废）。
			// 第 5d 步挑错（正确性 2）：AI 根本没跑起来（会话接不上、环境问题、额度……）不算交出去：说明、意见、放行都留给下一轮
			const notRun = aiDidNotRun(r);
			if (delivered && !notRun) markDelivered(store, t.id, new Date().toISOString());
			if (t.feedback_by === AUDIT_BY && !notRun) store.updateTask(t.id, { feedback: null, feedback_by: null });
			await this.sweepAfterStop(t.id, t.worktree, r, signal, roundStart);
			store.finishAttempt(attemptId, {
				outcome: r.outcome,
				errorCode: r.errorCode,
				tokensIn: r.usage.tokensIn,
				tokensOut: r.usage.tokensOut,
				tokensCacheRead: r.usage.tokensCacheRead,
				tokensCacheWrite: r.usage.tokensCacheWrite,
				costUsd: r.costUsd ?? null,
				finalText: r.finalText,
			});
			// 第 5 步：工作组的活这一轮的花费入库了，马上重新算预算（不等下一次扫描，免得这一刻又领走一件新活）
			if (t.team_id) this.team.afterSpend(t.team_id);
			if (r.sessionId) store.updateTask(t.id, { session_id: r.sessionId });
			// 任务池里的活：会话记在座位上，下一件接着用（同一个组员持续接活）。
			// 这一轮期间组长 member renew / 换了模型（座位的连续件数被清成 0）：不写回，下一件真的换新会话（第 3b 步挑错）
			if (r.sessionId && pooledItem(t) && t.member_id && (getMember(store, t.member_id)?.streak ?? 0) > 0) updateMember(store, t.member_id, { session_id: r.sessionId });
			if (r.quota) store.setAgentQuota(adapter.name, r.quota);
			if (r.paid) store.setAgentPaid(adapter.name, r.paid);
			if (r.subagents) {
				const detail = r.subagents.lines.join('\n');
				store.addEvent(t.id, attemptId, 'info', 'subagents', r.subagents.count ? `本轮派了 ${r.subagents.count} 个子代理（用量已计入）：\n${detail}` : `本轮允许子代理，但 ${adapter.name} 没有派`);
			}
			// 第 5d 步：这一轮结束，没用上的放行作废；越界记录做事后核对（这一轮里那些路径有没有被改过）
			{
				const nowIso = new Date().toISOString();
				if (notRun) unclaimApproved(store, t.id, attemptId, nowIso);
				else expireUnused(store, t.id, attemptId, nowIso);
				postCheck(store, attemptId, roundStart, nowIso);
			}
			// 第 5d 步（D.0）：这一轮有命令停下等放行：在进入下面任何分支之前先处理（不管 outcome 是 killed、cancelled 还是 timeout），
			// 不加 attempts、不加 stage_attempts（和“审计终止不算一轮”一致）
			if (this.holdAfterRun(t, r, attemptId, adapter.name)) return;
			// 第 5d 步挑错（正确性 3）：没按等放行收场的，这一轮里剩下的 pending 一律关掉（不然下次重启会被当成“上次没收场”）
			closePendingOfAttempt(store, attemptId, new Date().toISOString());

			// 组长叫停了这一轮（stop 带新说明，第 12.1 节）：不管这一轮是被中止的还是刚好做完，都按新说明返工（同一会话、改动保留）
			if (t.team_id && store.getTask(t.id)?.stop_note && applyStop(this, t)) return;
			// 工作组的活被组长取消：状态和原因已经写好了（隔间由调度器另存后清理），不覆盖
			if (r.outcome === 'cancelled' && t.team_id && store.getTask(t.id)?.status === 'cancelled') return;
			// 第 5b 步（冒烟 K1）：调度器退出时中止的任务池里的活：不标“已取消”，半成品提交到这件活的分支、放回任务池给原座位，重启后接着做。
			// 普通任务照旧标“已取消”
			if (r.outcome === 'cancelled' && this.stopping && pooledItem(t) && store.getTask(t.id)?.status === 'running') return shutdownStop(this, store.getTask(t.id)!);
			if (r.outcome === 'cancelled') return fail('已取消', 'cancelled');
			if (r.outcome === 'killed') {
				// 只收真的要终止的结论（stop，或者没贴动作的旧结论 block / escalation，C9）；只提醒的越界不写进原因
				const why = r.violations.filter((v) => (v.action ? v.action === 'stop' : v.level === 'block' || v.level === 'escalation')).map((v) => v.reason);
				return fail(`审计终止：${why.join('；')}`);
			}
			// 任务池里的活做到一半额度用完 / 被限流（第 22A.4 节）：那家照常暂停；半成品存到这件活的分支，活放回任务池等组长改派
			if (r.outcome === 'error' && (r.errorCode === 'QUOTA_EXHAUSTED' || r.errorCode === 'RATE_LIMITED') && pooledItem(t)) {
				const until = this.quotaUntil(adapter.name, r);
				store.pauseAgent(adapter.name, until, r.errorMessage ?? (r.errorCode === 'RATE_LIMITED' ? '被限流' : '额度用完'));
				return quotaStop(this, store.getTask(t.id)!, adapter.name, r, until);
			}
			if (r.outcome === 'error' && r.errorCode === 'QUOTA_EXHAUSTED') return this.handleQuota(t, adapter.name, r);
			if (r.outcome === 'error' && r.errorCode === 'MODEL_UNAVAILABLE') {
				// 分清是这个任务单独选的模型 / 强度，还是设置里的模型：改的地方不一样。
				// 只单独选了强度时也算任务这边的（可能是设置里的模型不支持这档强度）
				if (t.model || t.effort) {
					const picked = [t.model && `模型 ${t.model}`, t.effort && `强度 ${t.effort}`].filter(Boolean).join('、');
					return fail(`这个任务单独选的${picked} 在 ${adapter.name} 不可用（可能写错、已改名或下线）。可以在任务详情里点“改回默认模型再重试”，或用命令行 retry ${t.id} --model 新模型名（--model default 改回跟设置一样）：${r.errorMessage ?? ''}`);
				}
				return fail(`${adapter.name} 设置的模型不可用（可能已改名或下线），请在“设置”里换一个模型后点重试：${r.errorMessage ?? ''}`);
			}
			if (r.outcome === 'error' && r.errorCode === 'SESSION_INVALID' && t.session_id) {
				// 会话接不上（例如工作目录变了）：丢掉旧会话，换新会话重来，不算 AI 的失败
				store.updateTask(t.id, { session_id: null, status: 'queued', reason: `${adapter.name} 的旧会话接不上，换新会话重试` });
				// 座位上记的也是这个会话：一起清掉，这一件算新会话的第 1 件
				if (pooledItem(t) && t.member_id) updateMember(store, t.member_id, { session_id: null, streak: 1 });
				store.addEvent(t.id, attemptId, 'warn', 'session', `旧会话无法继续，改用新会话：${r.errorMessage ?? ''}`);
				return;
			}
			if (r.outcome === 'error' && r.errorCode && ENV_ERROR_CODES.has(r.errorCode)) {
				// 环境问题不消耗重试次数
				return fail(`环境问题（${adapter.name} ${r.errorCode}）：${r.errorMessage ?? ''}`);
			}

			// 这一轮没能让 AI 正常完成，或者没有达到验收：同样计入轮数，走重试 / 升级 / 交给人
			const roundFailed = async (text: string) => {
				store.addEvent(t.id, attemptId, 'warn', 'gates', tail(text, 3000));
				if (stage < t.max_attempts) {
					store.updateTask(t.id, { status: 'queued', last_report: text, reason: `${adapter.name} 第 ${stage} 轮未通过，自动重试` });
					this.log(`#${t.id} ${adapter.name} 第 ${stage} 轮未通过，排队重试`);
					return;
				}
				// 保留失败现场：接手的代理或人可以在此基础上继续
				await commitAll(cfg.git, t.worktree!, `[${adapter.name}][未通过] #${t.id} ${t.title}`, `${adapter.name} worker`, teamExclude(t));
				// 工作组的活不交给别家（会清掉组员的会话、搬出隔间），用完轮数交给组长决定
				if (t.team_id) {
					store.updateTask(t.id, { last_report: text });
					return fail(`${adapter.name} ${stage} 轮未通过验收（工作组的活不自动交给别家），交给组长决定`);
				}
				const next = this.nextAgent(adapter.name, t);
				if (next) {
					store.updateTask(t.id, {
						agent: next,
						stage_attempts: 0,
						max_attempts: agentLimits(cfg, next).maxAttempts,
						session_id: null,
						handoff_from: adapter.name,
						last_report: text,
						status: 'queued',
						model: null,
						effort: null,
						reason: `${adapter.name} ${stage} 轮未通过，已升级给 ${next}`,
					});
					store.addEvent(t.id, attemptId, 'warn', 'escalate', `${adapter.name} 用完 ${stage} 轮仍未通过，升级给 ${next}${modelDropNote(t, next)}`);
					this.log(`#${t.id} 升级：${adapter.name} → ${next}`);
					return;
				}
				store.updateTask(t.id, { last_report: text });
				if (t.escalate) {
					const after = t.escalate.slice(t.escalate.indexOf(adapter.name) + 1);
					const missing = after.filter((a) => !this.opts.adapters[a]);
					if (!t.escalate.length) return fail(`${adapter.name} ${stage} 轮未通过验收；这个任务设了“没过时不交给别家”，需要你处理`);
					if (missing.length) return fail(`${adapter.name} ${stage} 轮未通过验收；你选的接手方 ${missing.join('、')} 现在不可用（没启用或找不到程序），需要你处理`);
					return fail(`${adapter.name} ${stage} 轮未通过验收，你选的接手顺序已走完，需要你处理`);
				}
				return fail(`${adapter.name} ${stage} 轮未通过验收，升级链已走完，需要你处理`);
			};

			if (r.outcome !== 'completed') {
				// 不拿工作区里已有的东西去跑验收：上一版的成果还在，会让“AI 什么都没做”的一轮被误判通过（实测出现过）
				store.updateTask(t.id, { attempts: n, stage_attempts: stage, status: 'gating' });
				store.addEvent(t.id, attemptId, 'warn', 'agent', `本轮异常结束（${r.outcome} ${r.errorCode ?? ''}）：${r.errorMessage ?? ''}`);
				return roundFailed(`✘ ${adapter.name} 本轮没有正常完成（${r.outcome}${r.errorCode ? ` ${r.errorCode}` : ''}）：${r.errorMessage ?? '无详细信息'}`);
			}

			if (t.kind === 'plan') {
				store.updateTask(t.id, { attempts: n, stage_attempts: stage, status: 'gating' });
				return this.finishPlan(t, project.repo, attemptId, r.finalText, roundFailed);
			}

			// 按驳回意见修改的一轮必须真的改了东西，否则等于原样交回（纯“重启后接着做”的一轮除外：改动是上一轮留下的）
			// 解决合并冲突 / 组长让接着做的一轮也不强制：冲突合进来本身就是改动；接着做时上一次的改动可能已经够了
			// 第 5d 步：放行说明交给 AI 的一轮也不强制（放行后可能只需要把那条命令跑完）
			const noChangeOk = t.feedback_by === RESTART_BY || baseBy(t.feedback_by) === MERGE_BY || baseBy(t.feedback_by) === RESUME_BY || baseBy(t.feedback_by) === STOP_BY || t.feedback_by === AUDIT_BY || delivered;
			if (t.feedback && !noChangeOk && startHead && !(await changedSince(cfg.git, t.worktree!, startHead, teamExclude(t)))) {
				store.updateTask(t.id, { attempts: n, stage_attempts: stage, status: 'gating' });
				return roundFailed('✘ 按你的意见修改的这一轮没有产生任何新改动');
			}

			// 意见已经交给 AI 并完成了一轮，清掉，免得之后的自动重试重复提起
			store.updateTask(t.id, { attempts: n, stage_attempts: stage, status: 'gating', feedback: null, feedback_by: null });

			// 工作组的活：重读（这一轮中途批准扩大的 allow、受保护例外要生效），再做额外检查（挪走个人日志、冲突标记、改了别人认领的）
			const team = t.team_id ? await teamPreGate(cfg, store, (t = store.getTask(t.id)!), new Date().toISOString()) : null;
			const report = await runGates({
				git: cfg.git,
				worktree: t.worktree!,
				baseSha: t.base_sha!,
				allow: t.allow,
				readonly: t.readonly,
				protectedGlobs,
				maxFiles: project.maxFilesChanged ?? 30,
				maxLines: project.maxLinesChanged ?? 2000,
				commands: project.gates,
				cargoTarget: wp.cargoTarget,
				exclude: teamExclude(t),
				exempt: t.team_id ? t.exempt : undefined,
				extra: team?.extra,
				extraWarnings: team?.warnings,
			});
			store.setGateReport(attemptId, JSON.stringify(report));
			const text = formatReport(report);

			if (store.getTask(t.id)?.status === 'cancelled') return;
			// 验收期间组长叫停了：不提交，按新说明返工
			if (t.team_id && applyStop(this, t)) return;
			if (report.ok) return this.gatesPassed(t, adapter.name, attemptId, report, text);
			if (report.needsHuman) {
				// 守卫说要人看（例如真实数据目录被改了）：不交回 AI——它会乱认错、乱改，也不算它的轮次用完。
				// 改动留在工作区（没提交），确认后用 regate 只重跑验收
				store.updateTask(t.id, { last_report: text });
				store.addEvent(t.id, attemptId, 'warn', 'gates', tail(text, 3000));
				return fail(`验收守卫要求人工检查（退出码 ${HUMAN_GATE_EXIT}），没有交回 ${adapter.name}。看过验收报告、确认没问题后运行 regate ${t.id} 只重跑验收；有问题就 reject / retry`);
			}
			return roundFailed(text);
		} catch (e) {
			return fail(`调度器内部错误：${e instanceof Error ? e.message : String(e)}`);
		}
	}

	// 组员版组规（第 17.1 节）用到的座位情况
	memberRulesFor(t: Task): string {
		const { cfg, store } = this.opts;
		const seat = t.member_id ? getMember(store, t.member_id) : null;
		const all = t.team_id ? membersOf(store, t.team_id) : [];
		const lead = all.find((m) => m.role === 'leader');
		return memberRules({
			teamId: t.team_id ?? 0,
			seat: seat?.idx,
			agent: seat?.agent ?? t.agent,
			model: seat?.model ?? t.model,
			leader: lead ? seatLabel(lead) : '组长',
			others: all.filter((m) => m.role === 'member' && m.id !== seat?.id).map((m) => `${seatLabel(m)}${m.model ? `，${m.model}` : ''}`),
			waitSec: askWaitFor(cfg, seat?.agent ?? t.agent),
			// 第 5d 步（I 节）：按组的开关 + 这家的能力写“联网查资料 / 本机工具”那段
			switches: switchNotes({ ...switchesOf(t.team_id ? getTeam(store, t.team_id) : null), agent: seat?.agent ?? t.agent, tools: localToolGrants(cfg) }, 'member'),
		});
	}

	// 跑项目的准备命令；失败返回给人看的原因（算环境问题，不扣 AI 的轮数），成功返回 null
	async prepare(t: Task, project: ProjectConfig, dir: string): Promise<string | null> {
		const { cfg, store } = this.opts;
		if (!project.setup?.length) return null;
		// 成功标记放在这个副本自己的 git 目录里（不在工作区文件里，不会被当成改动）
		const marker = path.join((await git(cfg.git, dir, ['rev-parse', '--absolute-git-dir'])).trim(), 'dispatcher-setup-ok');
		if (fs.existsSync(marker)) return null;
		const started = Date.now();
		const results = await runCommands(project.setup, dir, { cargoTarget: workPaths(cfg).cargoTarget, stopOnFail: true });
		const report = formatReport({ ok: false, changed: [], lines: 0, results, warnings: [] });
		const secs = Math.round((Date.now() - started) / 1000);
		if (results.every((r) => r.ok)) {
			// 记下依赖文件的指纹：工作组的隔间更新到别人合进来的新代码后，依赖文件变了就重跑（src/team/pool.ts recheckSetup）
			fs.writeFileSync(marker, `${new Date().toISOString()}\ndeps=${await depsFingerprint(cfg.git, dir)}\n`);
			store.addEvent(t.id, null, 'info', 'setup', `准备命令完成（${secs} 秒）`);
			return null;
		}
		store.addEvent(t.id, null, 'error', 'setup', `准备命令失败：\n${tail(report, 3000)}`);
		return `准备命令失败（项目环境问题，不算 AI 的轮数），请看事件里的输出，处理后点重试`;
	}

	// 这一刻能不能马上用这家：没被额度挡住、DSH 没超预算
	usable(agent: string): boolean {
		return !this.unavailable(agent) && !this.overBudget(agent);
	}

	hasSlot(agent: string): boolean {
		return this.activeCount(agent) < agentLimits(this.opts.cfg, agent).concurrency;
	}

	// 验收通过：提交，按需要进入复核，否则交给你验收。attemptId 为 null 表示不是 AI 的一轮（regate）
	async gatesPassed(t: Task, worker: string, attemptId: number | null, report: GateReport, text: string): Promise<void> {
		const { cfg, store } = this.opts;
		// 组长叫停了（regate 这类不经过 AI 的路径也要看）：不提交，按新说明返工
		if (t.team_id && t.kind !== 'team-lead' && applyStop(this, t)) return;
		// 工作组的活：隔间必须还在这件活的分支上才提交（被别的操作切走了的话，提交会落到别处，之后合并时这件活看起来“没有改动”，成果就悄悄丢了）
		if (t.team_id && t.kind !== 'team-lead' && t.branch) {
			const cur = (await run(cfg.git, ['-C', t.worktree!, 'symbolic-ref', '--quiet', '--short', 'HEAD'], {})).stdout.trim();
			if (cur !== t.branch) {
				const why = `验收通过了，但隔间现在不在这件活的分支上（应该是 ${t.branch}，实际是 ${cur || '分离 HEAD'}），可能被别的操作切走了。为了不把改动提交到别处，没有提交，停下交给组长`;
				store.updateTask(t.id, { last_report: text });
				store.addEvent(t.id, attemptId, 'warn', 'team', why);
				if (pooledItem(t)) return itemStopped(this, store.getTask(t.id)!, why);
				store.updateTask(t.id, { status: 'needs_human', reason: why });
				return;
			}
		}
		const sha = await commitAll(cfg.git, t.worktree!, `[${worker}] #${t.id} ${t.title}`, `${worker} worker`, teamExclude(t));
		// 提交期间（git 要花点时间）组长取消 / 叫停了：以组长为准，不往下走（第 3b 步挑错：原来会被“做完了”盖掉）
		if (t.team_id && t.kind !== 'team-lead' && this.teamItemInterrupted(t)) return;
		const warn = report.warnings.length ? `通过，但有 ${report.warnings.length} 处可疑改动需要你重点看` : null;
		store.updateTask(t.id, { last_report: text, reason: warn });
		store.addEvent(t.id, attemptId, 'info', 'gates-ok', `${worker} 验收通过，已提交 ${sha?.slice(0, 8) ?? '（无改动）'}`);
		if (warn) store.addEvent(t.id, attemptId, 'warn', 'suspicious', report.warnings.join('\n'));
		if (this.wantsReview(t, worker)) {
			store.updateTask(t.id, { status: 'reviewing' });
			store.addEvent(t.id, attemptId, 'info', 'review', '等待另一个 AI 复核');
			this.log(`#${t.id} 验收通过（${worker}），等待复核`);
			return;
		}
		return this.finishPassed(store.getTask(t.id)!, warn);
	}

	// 守卫要求人工检查后，你确认没问题：在原工作区只重跑一遍验收，不交给 AI、不算轮次。
	// 通过就和正常通过一样（提交、复核或待验收）；不通过就留在“需要你处理”，附上新的报告
	async regate(id: number): Promise<string> {
		const { cfg, store } = this.opts;
		const t = store.getTask(id);
		if (!t) throw new Error(`找不到任务 #${id}`);
		if (t.status !== 'needs_human') throw new Error(`只有“需要你处理”的任务可以重新验收，当前是 ${t.status}`);
		if (t.kind === 'plan') throw new Error('拆分任务没有验收，不能重新验收');
		const project = cfg.projects[t.project];
		if (!project) throw new Error(`未知项目 ${t.project}`);
		if (!t.worktree || !t.base_sha || !fs.existsSync(t.worktree)) throw new Error('工作区已经不在了，不能只重跑验收；请用 retry');
		store.addEvent(t.id, null, 'info', 'regate', '你要求重新验收（只跑检查，不交给 AI）');
		closeRecord(store, t.id, '你点了重新验收，这条命令没被放行', new Date().toISOString());
		this.log(`#${t.id} 重新验收`);
		// 工作组的活：和正常一轮一样先做额外检查（冲突标记、受保护文件、删除、锁文件、认领），并带上批准过的例外。
		// 第 3a 步起任务池的活通过后会直接合进工作组分支，少了这些检查会把带冲突标记的文件合进去（挑错-合并安全第 1 条）
		const team = t.team_id ? await teamPreGate(cfg, store, t, new Date().toISOString()) : null;
		const report = await runGates({
			git: cfg.git,
			worktree: t.worktree,
			baseSha: t.base_sha,
			allow: t.allow,
			readonly: t.readonly,
			protectedGlobs: [...DEFAULT_PROTECTED, ...(project.protected ?? [])],
			maxFiles: project.maxFilesChanged ?? 30,
			maxLines: project.maxLinesChanged ?? 2000,
			commands: project.gates,
			cargoTarget: workPaths(cfg).cargoTarget,
			exclude: teamExclude(t),
			exempt: t.team_id ? t.exempt : undefined,
			extra: team?.extra,
			extraWarnings: team?.warnings,
		});
		const text = formatReport(report);
		// 跑验收期间你可能已经在别处 retry / cancel 了：以那边为准
		if (store.getTask(t.id)?.status !== 'needs_human') return `#${t.id} 在重新验收期间状态变了，这次的结果不采用`;
		if (report.ok) {
			await this.gatesPassed(t, t.agent, null, report, text);
			const now = store.getTask(t.id)!;
			return `#${t.id} 重新验收通过，现在是“${now.status === 'reviewing' ? '复核中' : now.status === 'merged' ? '已合并' : '待验收'}”`;
		}
		const why = report.needsHuman ? `守卫仍要求人工检查（退出码 ${HUMAN_GATE_EXIT}）` : '重新验收没有通过';
		store.updateTask(t.id, { last_report: text, reason: `${why}，请看验收报告` });
		store.addEvent(t.id, null, 'warn', 'regate', `${why}\n${tail(text, 3000)}`);
		return `#${t.id} ${why}：\n${text}`;
	}

	// 最终进入“待你验收”；子任务开了自动合并就接着合并
	async finishPassed(t: Task, warn: string | null, opts: { noAutoMerge?: boolean } = {}): Promise<void> {
		const { cfg, store } = this.opts;
		// 工作组的活：前面 await 期间组长取消 / 叫停了就不改成“做完了”（不然取消掉的活照样合进工作组分支）
		if (t.team_id && t.kind !== 'team-lead' && this.teamItemInterrupted(t)) return;
		store.updateTask(t.id, { status: 'passed', reason: warn });
		store.addEvent(t.id, null, 'info', 'passed', `等待你验收${warn ? `（${warn}）` : ''}`);
		this.log(`#${t.id} 等待你验收${warn ? `：${warn}` : ''}`);
		// 任务池里的活（第 3a 步）：合进工作组分支（不碰项目主干），座位空出来接下一件；复核没放行的停下交给组长
		if (pooledItem(t)) {
			if (opts.noAutoMerge) return itemStopped(this, store.getTask(t.id)!, warn ?? '复核没有放行');
			return itemPassed(this, store.getTask(t.id)!);
		}
		// 别的工作组的活（第 2b 步那种手动指到隔间的）不合进项目主干，停在“待验收”
		if (t.auto_merge && !opts.noAutoMerge && !t.team_id) {
			// 同样先在副本里合并复检，失败就留在“待你验收”并写明原因
			const m = await mergeTask(cfg, store, t.id).catch((e: unknown) => ({ ok: false, message: e instanceof Error ? e.message : String(e) }));
			// 第 5d 步：这件活有越界提醒的，合并通知里提一句（合并照常进行，越界只是提醒）
			const notes = newNotesCount(store, t.id);
			const noteText = notes ? `（这件活有 ${notes} 条越界提醒，在任务详情里看一眼）` : '';
			this.log(`#${t.id} 自动合并：${m.message}${noteText}`);
			if (notes) store.addEvent(t.id, null, 'warn', 'audit:merge', `自动合并时这件活还有 ${notes} 条越界提醒没看`);
		}
	}

	// ---------- 第 5d 步：审计分级与放行 ----------

	// 这一轮审计上下文里新加的几项（设计 A.3、G.1、G.3）
	auditExtra(role: 'task' | 'member' | 'leader' | 'aux', worktree: string, teamDir?: string) {
		const { cfg } = this.opts;
		return {
			role,
			selfPorts: [...new Set([cfg.dashboard?.port, ...DISPATCHER_PORTS].filter((x): x is number => Number.isInteger(x)))],
			localDenyPorts: localDenyPortsOf(cfg),
			protectedWrite: protectedWriteDirs(cfg, { worktree, teamDir, ownDir: teamDir ? worktree : undefined, projects: Object.values(cfg.projects).map((p) => p.repo) }),
		};
	}

	recordBase(t: Task, attemptId: number | null, agent: string, role: RecordBase['role']): RecordBase {
		return { taskId: t.id, attemptId, teamId: t.team_id, memberId: t.member_id, role, agent };
	}

	// D.0：这一轮有命令停下等放行 → 按身份停下，返回 true（这一轮不再往下走）
	holdAfterRun(t: Task, r: AgentRunResult, attemptId: number, agent: string): boolean {
		const { store } = this.opts;
		const at = new Date().toISOString();
		const rec = takeHold(store, this.recordBase(t, attemptId, agent, t.team_id ? 'member' : 'task'), r.violations, at);
		if (!rec) return false;
		// 组长叫停（或预算 120% 叫停）同时到了：叫停说明转成返工意见，但不改状态（放行后按叫停说明 + 放行说明接着做）
		const cur = store.getTask(t.id);
		if (cur?.stop_note && t.team_id && cur.status !== 'cancelled') absorbStopNote(this, cur);
		applyHold(this, rec);
		return true;
	}

	// 你在面板上放行（普通任务、组长、组员的记录都走这里；组员的另外告诉组长）。返回给人看的一句话；不对就抛错
	auditAllow(recId: number, note = ''): string {
		return this.auditDecide(recId, 'allow', note);
	}

	auditDeny(recId: number, note = '', o: { resume?: boolean } = {}): string {
		return this.auditDecide(recId, 'deny', note, o.resume);
	}

	auditDecide(recId: number, kind: 'allow' | 'deny', note: string, resume?: boolean): string {
		const { store } = this.opts;
		const at = new Date().toISOString();
		const out = tx(store, () => {
			const rec = getRecord(store, recId);
			if (!rec || rec.state !== 'waiting') throw new Error(`A${recId} 现在不在等放行（可能已经处理过，或者任务走了别的出口）`);
			if (kind === 'allow' && !rec.approvable) throw new Error(`A${recId} 不能放行（付费生图、agy 自动放行模式，或者命令太长看不全），只能点“不行”`);
			if (rec.role === 'leader') return kind === 'allow' ? userLeaderAllow(store, rec, note, at) : userLeaderDeny(store, rec, note, Boolean(resume), at);
			const t = store.getTask(rec.task_id);
			if (!t || t.status !== 'needs_human') throw new Error(`A${recId} 对应的任务现在不是“需要你处理”，不能再放行`);
			if (kind === 'allow') approve(store, rec.id, 'user', note, at);
			else deny(store, rec.id, 'user', note, at);
			const fresh = getRecord(store, rec.id) as AuditRecord;
			const fb = t.feedback ? {} : { feedback: fresh.release_note, feedback_by: AUDIT_BY };
			if (rec.role === 'member') return userMemberDecide(store, fresh, t, kind, note, fb, at);
			if (kind === 'allow') {
				store.updateTask(t.id, { ...fb, status: 'queued', reason: `你放行了 A${rec.id}，接着做` });
				store.addEvent(t.id, null, 'info', 'audit:allow', `你放行了 A${rec.id}（它想${rec.plain}）${note ? `：${note}` : ''}`);
				return `已放行 A${rec.id}，#${t.id} 用同一个会话接着做`;
			}
			store.updateTask(t.id, { ...fb, reason: `你没有放行：它想${rec.plain}（A${rec.id}）。可以点“在原基础上重试”让它换个做法，或放弃` });
			store.addEvent(t.id, null, 'info', 'audit:deny', `你没有放行 A${rec.id}（它想${rec.plain}）${note ? `：${note}` : ''}`);
			return `没有放行 A${rec.id}，#${t.id} 留在“需要你处理”`;
		});
		this.log(out);
		this.tick();
		return out;
	}

	// 判断难度、复核共用：开一轮、记用量，返回结果
	async runAux(t: Task, adapter: Adapter, worktree: string, prompt: string, label: string, signal: AbortSignal): Promise<{ r: AgentRunResult; attemptId: number }> {
		const { cfg, store } = this.opts;
		const wp = workPaths(cfg);
		const project = cfg.projects[t.project];
		fs.mkdirSync(wp.logs, { recursive: true });
		const logFile = path.join(wp.logs, `task-${t.id}-${label}-${adapter.name}-${timestampSlug()}.ndjson`);
		const paid = this.opts.paidMode?.(adapter.name) ?? false;
		const attemptId = store.addAttempt(t.id, t.attempts + 1, adapter.name, logFile, paid);
		const home = t.dsh_home ?? path.join(wp.dshHome, `task-${t.id}`);
		const roundStart = Date.now();
		const r = await adapter.run({
			taskId: t.id,
			worktree,
			prompt,
			sessionId: null,
			home,
			logFile,
			timeoutMs: Math.min(agentLimits(cfg, adapter.name).timeoutMinutes, 20) * 60_000,
			// 第 5d 步：辅助运行（判断难度、复核）一次性、不续聊，越界只提醒、高危照旧终止（role: 'aux'）
			audit: { worktree, sensitive: sensitiveDirs(cfg), allowedRead: [home, ...(this.opts.allowedRead ?? [])], readOnly: project?.readRoots ?? [], ...this.auditExtra('aux', worktree) },
			allowCommands: project ? [...project.gates.map((g) => g.cmd), project.selfCheck ?? ''].filter(Boolean) : [],
			paid,
			subagents: 0,
			signal,
			onAudit: auditSink(store, this.recordBase(t, attemptId, adapter.name, 'aux'), () => new Date().toISOString()),
			onUsage: liveUsageWriter(store, attemptId),
		});
		await this.sweepAfterStop(t.id, worktree, r, signal, roundStart);
		postCheck(store, attemptId, roundStart, new Date().toISOString());
		store.finishAttempt(attemptId, {
			outcome: r.outcome,
			errorCode: r.errorCode,
			tokensIn: r.usage.tokensIn,
			tokensOut: r.usage.tokensOut,
			tokensCacheRead: r.usage.tokensCacheRead,
			tokensCacheWrite: r.usage.tokensCacheWrite,
			costUsd: r.costUsd ?? null,
			finalText: r.finalText,
		});
		// 复核工作组的活也算这个组的花费（第 5 步）
		if (t.team_id) this.team.afterSpend(t.team_id);
		if (r.quota) store.setAgentQuota(adapter.name, r.quota);
		if (r.paid) store.setAgentPaid(adapter.name, r.paid);
		return { r, attemptId };
	}

	// 额度用完：暂停这家，任务留在原状态，下一轮换别家
	pauseForQuota(agent: string, r: AgentRunResult): void {
		const minutes = (this.opts.cfg.agents as Record<string, { quotaPauseMinutes?: number } | undefined>)[agent]?.quotaPauseMinutes ?? DEFAULT_QUOTA_PAUSE_MINUTES;
		const until = r.resetAt && r.resetAt > new Date().toISOString() ? r.resetAt : new Date(Date.now() + minutes * 60_000).toISOString();
		this.opts.store.pauseAgent(agent, until, r.errorMessage ?? '额度用完');
		this.opts.store.addEvent(null, null, 'warn', 'quota', `${agent} 额度用完，暂停到 ${new Date(until).toLocaleString()}`);
	}

	// 不属于某一件活的后台工作（工作组合主干、退回、取消后清理隔间）：用负数编号放进 active（drain / stop 会等它）。
	// 同一个编号已经在跑就不再开，返回 false
	launchJob(key: number, job: () => Promise<void>): boolean {
		if (this.active.has(key)) return false;
		const abort = new AbortController();
		const done = job()
			.catch((e: unknown) => this.log(`后台工作出错：${e instanceof Error ? e.message : String(e)}`))
			.finally(() => this.active.delete(key));
		this.active.set(key, { agent: 'none', abort, done });
		return true;
	}

	launch(t: Task, agent: string, job: (signal: AbortSignal) => Promise<void>): void {
		const abort = new AbortController();
		const done = job(abort.signal)
			.catch((e: unknown) => {
				this.opts.store.updateTask(t.id, { status: 'needs_human', reason: `调度器内部错误：${e instanceof Error ? e.message : String(e)}` });
			})
			.finally(() => this.active.delete(t.id));
		this.active.set(t.id, { agent, abort, done });
	}

	// ---------- 判断难度 ----------
	// 判断者：设置里选的那家 → 其余几家（Codex → Claude → Gemini 的顺序）→ DSH（允许时）。挑第一家没被额度挡住的；它正忙就等它
	pickJudge(): string | null {
		const tr = triageOf(this.opts.cfg);
		const order = [tr.agent, ...JUDGE_AGENTS.filter((a) => a !== tr.agent), ...(tr.dshFallback ? ['dsh'] : [])];
		const a = order.find((x) => this.opts.adapters[x] && this.usable(x));
		return a && this.hasSlot(a) ? a : null;
	}

	startTriage(): void {
		const { store } = this.opts;
		for (;;) {
			if (!store.queuedFor('auto').length) return;
			const judge = this.pickJudge();
			if (!judge) return;
			const t = store.claimNextQueued('auto');
			if (!t) return;
			this.launch(t, judge, (signal) => this.triage(t, judge, signal));
		}
	}

	// 默认给谁：升级顺序里第一家能用的
	defaultAgent(): string {
		const chain = (this.opts.cfg.escalation ?? DEFAULT_ESCALATION).filter((a) => this.opts.adapters[a]);
		return chain[0] ?? 'dsh';
	}

	async triage(t: Task, judge: string, signal: AbortSignal): Promise<void> {
		const { cfg, store } = this.opts;
		const project = cfg.projects[t.project];
		const assign = (agent: string, reason: string, triage: object | null) => {
			// “自动”的任务不许单独选模型，这里照样清一次，保证交出去的任务用的是那家的默认设置
			store.updateTask(t.id, { agent, status: 'queued', max_attempts: agentLimits(cfg, agent).maxAttempts, reason, triage: triage ? JSON.stringify(triage) : null, model: null, effort: null });
			store.addEvent(t.id, null, 'info', 'triage', reason);
			this.log(`#${t.id} ${reason}`);
		};
		if (!project) return assign(this.defaultAgent(), `未知项目 ${t.project}`, null);
		const dir = path.join(workPaths(cfg).worktrees, `_triage-${t.id}-${timestampSlug()}`);
		await git(cfg.git, project.repo, ['worktree', 'add', '--detach', dir, project.baseBranch]);
		try {
			const agents = Object.keys(this.opts.adapters);
			const { r } = await this.runAux(t, this.opts.adapters[judge], dir, triagePrompt(t, agents), 'triage', signal);
			if (r.outcome === 'cancelled' || store.getTask(t.id)?.status === 'cancelled') return;
			if (r.outcome === 'error' && r.errorCode === 'QUOTA_EXHAUSTED') {
				// 不是任务的错：放回去，下一轮换别家判断
				this.pauseForQuota(judge, r);
				store.updateTask(t.id, { status: 'queued', reason: `${judge} 额度用完，换别家判断难度` });
				return;
			}
			const fallback = (why: string) => assign(this.defaultAgent(), `难度判断没成功（${why}），按默认交给 ${this.defaultAgent()}`, null);
			if (r.outcome !== 'completed') return fallback(`${judge} ${r.outcome} ${r.errorCode ?? ''} ${r.errorMessage ?? ''}`.trim().slice(0, 200));
			let v: { agent?: unknown; difficulty?: unknown; reason?: unknown };
			try {
				v = extractJson(r.finalText, '判断结果') as typeof v;
			} catch (e) {
				return fallback(e instanceof Error ? e.message : String(e));
			}
			const agent = String(v?.agent ?? '');
			if (!agents.includes(agent)) return fallback(`给出的“${agent}”不可用`);
			const difficulty = String(v.difficulty ?? '').slice(0, 10) || '未说明';
			const reason = String(v.reason ?? '').trim().slice(0, 300);
			assign(agent, `${judge} 判断：${difficulty}，交给 ${agent}${reason ? `。${reason}` : ''}`, { by: judge, agent, difficulty, reason });
		} finally {
			await removeWorktree(cfg.git, project.repo, dir).catch(() => {});
		}
	}

	// ---------- 复核 ----------
	reviewers(worker: string): string[] {
		const rv = reviewOf(this.opts.cfg);
		// 换人的顺序见 REVIEW_ORDER：Claude ↔ Codex 先互换（和以前一样），Antigravity 的两家排在后面
		const order = [rv.agent, ...(rv.fallback ? REVIEW_ORDER.filter((a) => a !== rv.agent) : [])];
		// 不让一家复核自己做的
		return order.filter((a) => a !== worker && this.opts.adapters[a]);
	}

	wantsReview(t: Task, worker: string): boolean {
		const rv = reviewOf(this.opts.cfg);
		if (!rv.enabled || t.kind === 'plan' || t.no_review) return false;
		if (rv.scope === 'dsh' && worker !== 'dsh') return false;
		return this.reviewers(worker).length > 0;
	}

	// 工作组的活在提交 / 复核期间被组长取消了（返回 true，不再往下走）或叫停了（改回排队按新说明返工，返回 true）
	teamItemInterrupted(t: Task): boolean {
		const cur = this.opts.store.getTask(t.id);
		if (!cur || cur.status === 'cancelled') return true;
		return Boolean(cur.stop_note) && applyStop(this, cur);
	}

	startReviews(): void {
		const { store } = this.opts;
		for (const t of store.withStatus('reviewing')) {
			if (this.active.has(t.id)) continue;
			// 组长叫停了：不再开复核（叫停由任务池那边改回排队；第 3b 步挑错：原来会反复开复核、马上又中止）
			if (t.stop_note) continue;
			const list = this.reviewers(t.agent);
			const reviewer = list.find((a) => this.usable(a));
			if (!reviewer) {
				// 都没额度或不可用：不等，直接交给你并写明
				this.launch(t, 'none', () => this.finishPassed(t, joinWarn(t.reason, `没有复核：${list.join('、') || '复核的 AI'} 当前没有额度或不可用`)));
				continue;
			}
			if (!this.hasSlot(reviewer)) continue;
			this.launch(t, reviewer, (signal) => this.review(t, reviewer, signal));
		}
	}

	async review(t: Task, reviewer: string, signal: AbortSignal): Promise<void> {
		const { cfg, store } = this.opts;
		const project = cfg.projects[t.project];
		if (!project || !t.worktree || !fs.existsSync(t.worktree) || !t.base_sha) return this.finishPassed(t, joinWarn(t.reason, '没有复核：工作区不在了'));
		const protectedGlobs = [...DEFAULT_PROTECTED, ...(project.protected ?? [])];
		const diff = await git(cfg.git, t.worktree, ['diff', '--no-color', t.base_sha, 'HEAD']).catch(() => '');
		const prompt = reviewPrompt(t, project, protectedGlobs, { worker: t.agent, diff, gateReport: t.last_report, workerReport: lastReport(store, t.id, t.agent) });
		const { r, attemptId } = await this.runAux(t, this.opts.adapters[reviewer], t.worktree, prompt, 'review', signal);
		// 组长叫停了（复核被中止）：先照常丢掉复核时动过的文件，再改回排队按新说明返工
		const stopped = Boolean(t.team_id && store.getTask(t.id)?.stop_note);
		if (!stopped && (r.outcome === 'cancelled' || store.getTask(t.id)?.status === 'cancelled')) return;
		// 复核只读：万一动了文件，丢掉这些改动，保持验收通过时的样子
		if (await changedSince(cfg.git, t.worktree, 'HEAD', teamExclude(t))) {
			await git(cfg.git, t.worktree, ['reset', '--hard', 'HEAD']);
			// 工作组的活：.hive 不能跟着被清掉（里面有还没处理的信和回复）；平时它靠 .hive\.gitignore 不被清，那个文件被删了也不怕
			await git(cfg.git, t.worktree, ['clean', '-fd', ...(t.team_id ? ['-e', '.hive'] : [])]);
			store.addEvent(t.id, attemptId, 'warn', 'review', `${reviewer} 复核时改动了文件，已丢弃这些改动`);
		}
		if (stopped && applyStop(this, t)) return;
		if (stopped && (r.outcome === 'cancelled' || store.getTask(t.id)?.status === 'cancelled')) return;
		if (r.outcome === 'error' && r.errorCode === 'QUOTA_EXHAUSTED') {
			// 留在“复核中”，下一轮换另一家或直接交给你
			return this.pauseForQuota(reviewer, r);
		}
		if (r.outcome === 'killed') return this.finishPassed(t, joinWarn(t.reason, `复核被审计终止（${reviewer}），请你自己仔细看`), { noAutoMerge: true });
		if (r.outcome !== 'completed') return this.finishPassed(t, joinWarn(t.reason, `复核没能完成（${reviewer} ${r.errorCode ?? r.outcome}），直接交给你`));
		let v: { verdict?: unknown; summary?: unknown; issues?: unknown };
		try {
			v = extractJson(r.finalText, '复核结果') as typeof v;
		} catch (e) {
			return this.finishPassed(t, joinWarn(t.reason, `复核结果读不出来（${e instanceof Error ? e.message : String(e)}），直接交给你`));
		}
		const issues = (Array.isArray(v.issues) ? v.issues : []).map((x) => String(x).trim()).filter(Boolean).slice(0, 20);
		const verdict = v.verdict === 'changes' && issues.length ? 'changes' : 'approve';
		const summary = String(v.summary ?? '').trim().slice(0, 500);
		store.updateTask(t.id, { review: JSON.stringify({ by: reviewer, verdict, summary, issues, at: new Date().toISOString() }) });
		if (verdict === 'approve') {
			store.addEvent(t.id, attemptId, 'info', 'review', `${reviewer} 复核通过${summary ? `：${summary}` : ''}`);
			return this.finishPassed(t, t.reason);
		}
		const rv = reviewOf(cfg);
		store.addEvent(t.id, attemptId, 'warn', 'review', `${reviewer} 复核发现 ${issues.length} 个问题：\n${issues.map((x, i) => `${i + 1}. ${x}`).join('\n')}`);
		if (t.review_rounds < rv.maxFixRounds) {
			// 交回原来做的 AI 接着改；它这一轮必须真的改了东西
			store.updateTask(t.id, {
				status: 'queued',
				feedback: `${summary ? `${summary}\n` : ''}${issues.map((x, i) => `${i + 1}. ${x}`).join('\n')}`,
				feedback_by: reviewer,
				review_rounds: t.review_rounds + 1,
				stage_attempts: 0,
				reason: `${reviewer} 复核发现 ${issues.length} 个问题，交回 ${t.agent} 修改`,
			});
			this.log(`#${t.id} 复核发现问题，交回 ${t.agent} 修改`);
			return;
		}
		// 返工次数用完：交给你判断，不自动合并
		return this.finishPassed(t, joinWarn(t.reason, `${reviewer} 复核认为还有 ${issues.length} 个问题，请重点看`), { noAutoMerge: true });
	}

	async dependencyInfo(t: Task, repo: string): Promise<DependencyInfo[]> {
		const { cfg, store } = this.opts;
		const out: DependencyInfo[] = [];
		for (const id of t.depends_on) {
			const d = store.getTask(id);
			if (!d) continue;
			let files: string[] = [];
			if (d.merge_sha) {
				// 合并提交和它的第一个父提交相比，就是这一项带进项目的改动
				files = (await git(cfg.git, repo, ['diff', '--name-only', `${d.merge_sha}^1`, d.merge_sha]).catch(() => '')).split('\n').filter(Boolean);
			}
			out.push({ id: d.id, title: d.title, files, report: lastReport(store, d.id) });
		}
		return out;
	}

	// 拆分任务的一轮结束：取出方案交给人批准；方案不能用就和验收没通过一样重试
	async finishPlan(t: Task, repo: string, attemptId: number, finalText: string, roundFailed: (text: string) => Promise<void>): Promise<void> {
		const { cfg, store } = this.opts;
		let plan;
		// AI 写的模型 / 强度不合规时只去掉那两个字段，不让整份方案作废（见 normalizePlan 的 loose）
		const loose = { defaultAgent: t.child_agent ?? 'dsh', dropped: [] as string[] };
		try {
			plan = normalizePlan(extractPlan(finalText), enabledAgents(cfg), loose);
		} catch (e) {
			return roundFailed(`✘ 没有得到可用的拆分方案：${e instanceof Error ? e.message : String(e)}`);
		}
		for (const why of loose.dropped) store.addEvent(t.id, attemptId, 'warn', 'plan', why);
		if (await changedSince(cfg.git, t.worktree!, t.base_sha!)) {
			store.addEvent(t.id, attemptId, 'warn', 'plan', '拆分时 AI 改动了文件，这些改动不会被采用');
		}
		await removeWorktree(cfg.git, repo, t.worktree!);
		store.updateTask(t.id, { status: 'planned', plan_json: JSON.stringify(plan), worktree: null, feedback: null, last_report: null, reason: null });
		store.addEvent(t.id, attemptId, 'info', 'planned', `拆分方案共 ${plan.items.length} 项，等你批准`);
		this.log(`#${t.id} 拆分方案共 ${plan.items.length} 项，等你批准`);
	}
}
