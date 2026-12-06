import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { acceptTask, addTask, archiveTasks, cancelTask, createDemo, createEmptyProject, parseEscalate, rejectTask, retryTask, runChecks, saveProject, TEAM_TASK_MSG } from './actions.ts';
import type { AgentName, Config, JudgeAgent } from './config.ts';
import {
	DEFAULT_CLAUDE_API_USD_PER_DAY,
	DEFAULT_CLAUDE_API_USD_PER_RUN,
	DEFAULT_CREDIT_CYCLE_DAY,
	DEFAULT_MONTHLY_CREDIT_USD,
} from './config.ts';
import { CODE_ROOT, DEFAULT_CLAUDE_KEY_FILE, DEFAULT_ESCALATION, DEFAULT_PAID_USD_PER_DAY, DEFAULT_PAID_USD_PER_RUN, DEFAULT_PROTECTED, AGY_AGENTS, JUDGE_AGENTS, appearanceOf, notifyOf, reviewOf, saveConfig, triageOf } from './config.ts';
import type { Store } from './db.ts';
import { mergeTask, redoOnLatest, undoMerge } from './merge.ts';
import { approvePlan } from './plan.ts';
import { exportPatch, exportPlan, pushToUpstream } from './export.ts';
import { AppearanceError, applyAppearance, backgroundPath, backgroundType, removeBackground, saveBackground } from './appearance.ts';
import { allModels, effortChoices, refreshDshModels, refreshGeminiModels } from './models.ts';
import { creditState, DEFAULT_GUARD, DEFAULT_PAID_DAILY_RUNS, dispatchState, quotaFor } from './quota.ts';
import type { Runner } from './runner.ts';
import { getRecord, markSeen } from './audit-records.ts';
import { auditBrief, auditList, auditTrayNotes } from './audit-view.ts';
import { CAPS, localToolLabels } from './caps.ts';
import { cookieName, LAUNCH_HEADER, PanelAuth, readCookie, sameSecret } from './panel-auth.ts';
import {
	ackIssue,
	answerAsUser,
	approveFirstBatch,
	cancelTeam,
	continueMember,
	decideAsUser,
	decideWaitingMerge,
	itemAsUser,
	listTeamsView,
	newTeam,
	noticeSeen,
	pauseTeam,
	rawMessage,
	remergeAsUser,
	requestMergeMain,
	requestRollback,
	resumeTeam,
	sayToTeam,
	TeamApiError,
	handoffText,
	teamBudgetApi,
	teamCleanupApi,
	teamDropsApi,
	teamsBrief,
	teamTrayNotes,
	teamView,
	wrapTeam,
} from './team/api.ts';

export type AppContext = {
	cfg: Config;
	store: Store;
	token: string;
	runner?: Runner;
	// 设置改动后重新组装代理（启用/停用 Claude、Codex 等）
	reloadAgents?: () => { available: string[]; skipped: string[] };
	agentStatus?: () => { available: string[]; skipped: string[] };
	// 重新读取订阅额度（Claude 走 /usage，不花额度），返回给面板显示的结果说明
	refreshQuota?: () => Promise<string>;
	shutdown?: () => void;
	startedAt: string;
	// 清理工作组文件夹时怎么放进回收站（测试注入假的；不传 = Windows 回收站）
	recycle?: (dir: string) => void;
	// 开面板钥匙（调度器启动时写进 secrets\panel-launch.key；在别的进程里的 app 读它来要一次性代码）
	launchKey?: string;
	// 一次性代码 / 登录记录（不传就按 store 现建一个）
	auth?: PanelAuth;
};

const authOf = (ctx: AppContext): PanelAuth => (ctx.auth ??= new PanelAuth(ctx.store));

const UI_DIR = path.join(CODE_ROOT, 'ui');
const STATIC: Record<string, string> = {
	'/app.js': 'text/javascript; charset=utf-8',
	'/style.css': 'text/css; charset=utf-8',
	'/favicon.ico': 'image/x-icon',
	// 帮助页内容（纯说明文字，不含任何数据）
	'/help.html': 'text/html; charset=utf-8',
};
const AGENTS: AgentName[] = ['dsh', 'claude', 'codex', 'gemini', 'agy-claude'];

class HttpError extends Error {
	status: number;
	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
	res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }).end(JSON.stringify(body));
}

function readBody(req: http.IncomingMessage, max = 1_000_000): Promise<any> {
	return new Promise((resolve, reject) => {
		let size = 0;
		const chunks: Buffer[] = [];
		req.on('data', (c: Buffer) => {
			size += c.length;
			if (size > max) {
				reject(new HttpError(413, '请求太大'));
				req.destroy();
			} else chunks.push(c);
		});
		req.on('end', () => {
			if (!chunks.length) return resolve({});
			try {
				resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
			} catch {
				reject(new HttpError(400, '请求内容不是合法 JSON'));
			}
		});
		req.on('error', reject);
	});
}

const int = (v: unknown, min: number, max: number, name: string): number => {
	const n = Number(v);
	if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `${name} 必须是 ${min}～${max} 之间的整数`);
	return n;
};

// 只允许改这些字段，并逐项校验；模型名会作为命令行参数传给 CLI，所以限制字符
export function applySettings(cfg: Config, body: any): void {
	const a = body?.agents ?? {};
	// 模型名会作为命令行参数或配置值传给代理；方括号用于 Claude 的 1M 上下文写法（如 claude-fable-5-1[1m]）
	const modelOf = (v: unknown, name: string) => {
		const m = String(v ?? '').trim();
		if (m && !/^[\w.:-]{1,60}(\[\w{1,8}\])?$/.test(m)) throw new HttpError(400, `${name} 模型名只能包含字母、数字和 . : _ -`);
		return m || undefined;
	};
	if (a.dsh) {
		cfg.agents.dsh.concurrency = int(a.dsh.concurrency, 1, 8, 'DSH 同时运行数');
		cfg.agents.dsh.maxAttempts = int(a.dsh.maxAttempts, 1, 5, 'DSH 最多轮数');
		cfg.agents.dsh.timeoutMinutes = int(a.dsh.timeoutMinutes, 1, 240, 'DSH 超时');
		cfg.agents.dsh.dailyTokenBudget = int(a.dsh.dailyTokenBudget, 0, 1_000_000_000, 'DSH 每日 token 预算');
		cfg.agents.dsh.model = modelOf(a.dsh.model, 'DSH');
	}
	for (const name of ['claude', 'codex', 'gemini', 'agy-claude'] as const) {
		const v = a[name];
		if (!v) continue;
		const cur = cfg.agents[name] ?? { enabled: false, concurrency: 1, maxAttempts: 1, timeoutMinutes: 30 };
		const model = modelOf(v.model, name) ?? '';
		// Claude（Antigravity）填了 Gemini 模型会扣 Gemini 那组额度、额度保护却看 Claude 组，所以不让保存
		if (name === 'agy-claude' && model && !/^claude/i.test(model)) throw new HttpError(400, `Claude（Antigravity）只能选 Claude 模型（${model} 不是）`);
		const effort = String(v.effort ?? '').trim();
		if (effort && !effortChoices(name).includes(effort)) throw new HttpError(400, `${name} 思考强度无效`);
		cfg.agents[name] = {
			...cur,
			enabled: Boolean(v.enabled),
			concurrency: int(v.concurrency, 1, 4, `${name} 同时运行数`),
			maxAttempts: int(v.maxAttempts, 1, 5, `${name} 最多轮数`),
			timeoutMinutes: int(v.timeoutMinutes, 1, 240, `${name} 超时`),
			quotaPauseMinutes: int(v.quotaPauseMinutes ?? cur.quotaPauseMinutes ?? 30, 5, 600, `${name} 额度暂停时长`),
			model: model || undefined,
			effort: effort || undefined,
			// Antigravity 的两家没有付费模式：额度到保留线就停，不能越过保留线继续派
			usePaid: (AGY_AGENTS as readonly string[]).includes(name) ? false : Boolean(v.usePaid ?? cur.usePaid),
			paidDailyMaxRuns: int(v.paidDailyMaxRuns ?? cur.paidDailyMaxRuns ?? DEFAULT_PAID_DAILY_RUNS, 1, 200, `${name} 付费模式每日上限`),
		};
		if (name === 'claude') {
			const method = String(v.paidMethod ?? cur.paidMethod ?? 'extra_usage');
			if (!['extra_usage', 'api_key'].includes(method)) throw new HttpError(400, 'Claude 付费方式无效');
			const money = (x: unknown, min: number, max: number, label: string) => {
				const n = Number(x);
				if (!Number.isFinite(n) || n < min || n > max) throw new HttpError(400, `${label}必须在 ${min}～${max} 美元之间`);
				return Math.round(n * 100) / 100;
			};
			const c = cfg.agents.claude!;
			c.paidMethod = method as 'extra_usage' | 'api_key';
			c.paidMaxUsdPerRun = money(v.paidMaxUsdPerRun ?? cur.paidMaxUsdPerRun ?? DEFAULT_PAID_USD_PER_RUN, 0.1, 100, '每轮最多花费');
			c.paidDailyMaxUsd = money(v.paidDailyMaxUsd ?? cur.paidDailyMaxUsd ?? DEFAULT_PAID_USD_PER_DAY, 0.5, 10000, '每天最多花费');
			c.apiOnly = Boolean(v.apiOnly ?? cur.apiOnly);
		}
		if (name === 'codex') {
			const floor = Number(v.paidMinBalance ?? cur.paidMinBalance ?? 0);
			if (!Number.isFinite(floor) || floor < 0 || floor > 1_000_000_000) throw new HttpError(400, 'Codex 余额下限必须是不小于 0 的数字');
			cfg.agents.codex!.paidMinBalance = floor;
		}
	}
	// Claude（API）：额度估算用的设置。余额校准填了新数就记下填的时间；清空 = 不校准
	const capi = a['claude-api'];
	if (capi && cfg.agents['claude-api']) {
		const c = cfg.agents['claude-api'];
		const usd = (x: unknown, min: number, max: number, label: string) => {
			const n = Number(x);
			if (!Number.isFinite(n) || n < min || n > max) throw new HttpError(400, `${label}必须在 ${min}～${max} 美元之间`);
			return Math.round(n * 100) / 100;
		};
		if (capi.monthlyCreditUsd !== undefined) c.monthlyCreditUsd = usd(capi.monthlyCreditUsd, 0, 100000, '每期 API 额度');
		if (capi.creditCycleDay !== undefined) c.creditCycleDay = int(capi.creditCycleDay, 1, 28, '每月几号发额度');
		if (capi.dailyMaxUsd !== undefined) c.dailyMaxUsd = usd(capi.dailyMaxUsd, 0.5, 10000, 'Claude（API）每天最多花费');
		if (capi.maxUsdPerRun !== undefined) c.maxUsdPerRun = usd(capi.maxUsdPerRun, 0.1, 100, 'Claude（API）每轮最多花费');
		if (capi.creditBalanceUsd !== undefined) {
			const raw = capi.creditBalanceUsd;
			if (raw === null || String(raw).trim() === '') {
				c.creditBalanceUsd = null;
				c.creditBalanceAt = null;
			} else {
				const v = usd(raw, 0, 100000, 'Console 上的余额');
				if (v !== c.creditBalanceUsd) {
					c.creditBalanceUsd = v;
					c.creditBalanceAt = new Date().toISOString();
				}
			}
		}
	}
	if (body?.takeover !== undefined) cfg.takeover = Boolean(body.takeover);
	if (body?.triage) {
		const agent = String(body.triage.agent);
		if (!(JUDGE_AGENTS as string[]).includes(agent)) throw new HttpError(400, '判断难度只能选 Codex、Claude、Claude（Antigravity）或 Gemini');
		cfg.triage = { agent: agent as JudgeAgent, dshFallback: Boolean(body.triage.dshFallback) };
	}
	if (body?.review) {
		const agent = String(body.review.agent);
		const scope = String(body.review.scope);
		if (!(JUDGE_AGENTS as string[]).includes(agent)) throw new HttpError(400, '复核只能选 Codex、Claude、Claude（Antigravity）或 Gemini');
		if (!['dsh', 'all'].includes(scope)) throw new HttpError(400, '复核范围无效');
		cfg.review = { enabled: Boolean(body.review.enabled), agent: agent as JudgeAgent, fallback: Boolean(body.review.fallback), scope: scope as 'dsh' | 'all', maxFixRounds: int(body.review.maxFixRounds, 0, 3, '复核返工次数') };
	}
	if (body?.notify) {
		const n = body.notify;
		cfg.notify = { passed: Boolean(n.passed), needsHuman: Boolean(n.needsHuman), planned: Boolean(n.planned), done: Boolean(n.done), agentDown: Boolean(n.agentDown), team: n.team === undefined ? true : Boolean(n.team) };
	}
	if (body?.escalation) {
		const chain = (body.escalation as unknown[]).map(String);
		if (!chain.length || chain.some((x) => !AGENTS.includes(x as AgentName)) || new Set(chain).size !== chain.length) {
			throw new HttpError(400, '升级顺序只能包含 dsh / claude / codex / gemini / agy-claude，且不能重复');
		}
		cfg.escalation = chain as AgentName[];
	}
	if (body?.quotaGuard) {
		cfg.quotaGuard = {
			fiveHourReservePercent: int(body.quotaGuard.fiveHourReservePercent, 0, 90, '5 小时窗口保留比例'),
			weeklyReservePercent: int(body.quotaGuard.weeklyReservePercent, 0, 90, '每周窗口保留比例'),
		};
	}
}

export function publicConfig(cfg: Config) {
	const pick = (name: 'claude' | 'codex' | 'gemini' | 'agy-claude') => {
		const v = cfg.agents[name];
		return {
			enabled: v?.enabled ?? false,
			concurrency: v?.concurrency ?? 1,
			maxAttempts: v?.maxAttempts ?? 1,
			timeoutMinutes: v?.timeoutMinutes ?? 30,
			quotaPauseMinutes: v?.quotaPauseMinutes ?? 30,
			model: v?.model ?? '',
			effort: v?.effort ?? '',
			usePaid: Boolean(v?.usePaid),
			paidDailyMaxRuns: v?.paidDailyMaxRuns ?? DEFAULT_PAID_DAILY_RUNS,
			paidMinBalance: v?.paidMinBalance ?? 0,
			paidMethod: v?.paidMethod ?? 'extra_usage',
			paidMaxUsdPerRun: v?.paidMaxUsdPerRun ?? DEFAULT_PAID_USD_PER_RUN,
			paidDailyMaxUsd: v?.paidDailyMaxUsd ?? DEFAULT_PAID_USD_PER_DAY,
			apiOnly: Boolean(v?.apiOnly),
			// 只告诉面板 key 文件在不在，不读内容
			keyFile: path.join(cfg.workRoot, v?.apiKeyFile ?? DEFAULT_CLAUDE_KEY_FILE),
			keyPresent: fs.existsSync(path.join(cfg.workRoot, v?.apiKeyFile ?? DEFAULT_CLAUDE_KEY_FILE)),
		};
	};
	const d = cfg.agents.dsh;
	return {
		workRoot: cfg.workRoot,
		agents: {
			dsh: { concurrency: d.concurrency, maxAttempts: d.maxAttempts, timeoutMinutes: d.timeoutMinutes, dailyTokenBudget: d.dailyTokenBudget, model: d.model ?? '' },
			claude: pick('claude'),
			codex: pick('codex'),
			gemini: pick('gemini'),
			'agy-claude': pick('agy-claude'),
			'claude-api': cfg.agents['claude-api']
				? {
						monthlyCreditUsd: cfg.agents['claude-api'].monthlyCreditUsd ?? DEFAULT_MONTHLY_CREDIT_USD,
						creditCycleDay: cfg.agents['claude-api'].creditCycleDay ?? DEFAULT_CREDIT_CYCLE_DAY,
						creditBalanceUsd: cfg.agents['claude-api'].creditBalanceUsd ?? null,
						creditBalanceAt: cfg.agents['claude-api'].creditBalanceAt ?? null,
						dailyMaxUsd: cfg.agents['claude-api'].dailyMaxUsd ?? DEFAULT_CLAUDE_API_USD_PER_DAY,
						maxUsdPerRun: cfg.agents['claude-api'].maxUsdPerRun ?? DEFAULT_CLAUDE_API_USD_PER_RUN,
					}
				: null,
		},
		escalation: cfg.escalation ?? DEFAULT_ESCALATION,
		takeover: cfg.takeover !== false,
		triage: triageOf(cfg),
		review: reviewOf(cfg),
		notify: notifyOf(cfg),
		quotaGuard: { ...DEFAULT_GUARD, ...(cfg.quotaGuard ?? {}) },
		defaultProtected: DEFAULT_PROTECTED,
		projects: Object.entries(cfg.projects).map(([name, p]) => ({
			name,
			repo: p.repo,
			baseBranch: p.baseBranch,
			gates: p.gates,
			setup: p.setup ?? [],
			upstream: p.upstream ?? null,
			selfCheck: p.selfCheck ?? '',
			protected: p.protected ?? [],
		})),
	};
}

function state(ctx: AppContext) {
	const { cfg, store } = ctx;
	const status = ctx.agentStatus?.() ?? { available: [], skipped: [] };
	const running = new Set(ctx.runner ? [...ctx.runner.active.keys()] : []);
	// 第 5d 步：每件任务的审计摘要（等放行、越界提醒几条、要不要标“注意”），一次分组查询
	const audit = auditBrief(store);
	return {
		now: new Date().toISOString(),
		startedAt: ctx.startedAt,
		runnerActive: Boolean(ctx.runner),
		guard: { ...DEFAULT_GUARD, ...(cfg.quotaGuard ?? {}) },
		tasks: store.listTasks(300).map(({ spec, last_report, ...t }) => ({ ...t, live: running.has(t.id), audit: audit.byTask.get(t.id) ?? null })),
		// 顶栏“N 条命令等你放行”（只数卡片会出现的：记录等你、任务 / 组还停着）
		auditWaiting: audit.waitingUser,
		// 其中普通任务的（顶栏红按钮只数这些；工作组的算在“工作组有事等你处理”里）
		auditWaitingTasks: audit.waitingTasks,
		// 托盘要弹的审计提醒（等你放行的：新出现、2 小时后、之后每 24 小时；越界异常多）。托盘按 key 去重
		auditNotes: auditTrayNotes(store),
		// 建组页 / 新建任务页的两个开关：各家能不能做到、配置里登记了哪些本机工具（只给名字和 label）
		caps: CAPS,
		localTools: localToolLabels(cfg),
		events: store.recentEvents(100),
		projects: Object.keys(cfg.projects),
		// 工作组（第 4 步）：只放轻量的几项，给顶栏“工作组 #3 有 2 件等你处理”和看板上每组一张汇总卡片用；详情由工作组页按需拉
		teams: teamsBrief(store),
		// 托盘要弹的工作组通知（合主干成功 / 失败、预算、组完成、额度不够；第 5 步）。托盘只弹比上次看过的编号新的
		teamNotes: teamTrayNotes(store),
		// 哪些项目设了同步目标（面板据此显示“推送到你的仓库”）
		upstreams: Object.fromEntries(Object.entries(cfg.projects).map(([n, p]) => [n, p.upstream ? `${p.upstream.repo}（${p.upstream.branch}）` : null])),
		takeover: cfg.takeover !== false,
		triage: triageOf(cfg),
		review: reviewOf(cfg),
		notify: notifyOf(cfg),
		appearance: { ...appearanceOf(cfg), hasBackground: Boolean(backgroundPath(cfg)) },
		agents: AGENTS.map((name) => {
			const quota = quotaFor(name, store);
			const enabled = name === 'dsh' || Boolean(cfg.agents[name]?.enabled);
			const d = dispatchState(cfg, store, name);
			// Gemini 没有付费模式，不显示付费额度那一行
			const ac = name === 'dsh' || (AGY_AGENTS as readonly string[]).includes(name) ? null : cfg.agents[name];
			return {
				name,
				enabled,
				available: status.available.includes(name),
				skipped: status.skipped.find((s) => s.startsWith(name)) ?? null,
				usage: store.usageToday(name),
				budget: name === 'dsh' ? cfg.agents.dsh.dailyTokenBudget : null,
				pause: store.agentPause(name),
				quota,
				block: d.block,
				paidMode: d.paidMode,
				paid: ac
					? {
							enabled: Boolean(ac.usePaid || (name === 'claude' && ac.apiOnly && ac.paidMethod === 'api_key')),
							runsToday: d.paidRunsToday,
							cap: ac.paidDailyMaxRuns ?? DEFAULT_PAID_DAILY_RUNS,
							method: name === 'claude' ? (ac.paidMethod ?? 'extra_usage') : 'credits',
							costToday: store.paidCostToday(name),
							dailyUsd: ac.paidDailyMaxUsd ?? DEFAULT_PAID_USD_PER_DAY,
						}
					: null,
				running: ctx.runner ? ctx.runner.activeCount(name) : 0,
			};
		}),
		// Claude（API）的促销额度：调度器和登记过账本的程序花了多少、估计还剩多少（余额以 Console 为准）
		apiCredit: cfg.agents['claude-api']
			? {
					enabled: Boolean(cfg.agents['claude-api'].enabled),
					available: status.available.includes('claude-api'),
					skipped: status.skipped.find((s) => s.startsWith('claude-api')) ?? null,
					block: dispatchState(cfg, store, 'claude-api').block,
					running: ctx.runner ? ctx.runner.activeCount('claude-api') : 0,
					...creditState(cfg, store),
				}
			: null,
	};
}

function allowedHost(req: http.IncomingMessage, port: number): boolean {
	const host = String(req.headers.host ?? '').toLowerCase();
	return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}

function sameOrigin(req: http.IncomingMessage, port: number): boolean {
	const origin = req.headers.origin;
	if (!origin) return true;
	return origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`;
}

export async function handle(ctx: AppContext, req: http.IncomingMessage, res: http.ServerResponse, port: number): Promise<void> {
	const url = new URL(req.url ?? '/', 'http://localhost');
	const p = url.pathname;
	// 防 DNS 重绑定：只认本机地址访问
	if (!allowedHost(req, port)) return send(res, 403, { error: '只允许本机访问' });

	if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
		// 带一次性代码打开（托盘 / app / 快捷方式）：换成 HttpOnly cookie，再跳回不带代码的地址（代码不留在地址栏和历史里）
		if (url.searchParams.has('code')) {
			const session = authOf(ctx).redeem(url.searchParams.get('code'));
			const headers: Record<string, string> = { location: '/', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' };
			if (session) headers['set-cookie'] = `${cookieName(port)}=${session}; HttpOnly; SameSite=Strict; Path=/`;
			res.writeHead(302, headers).end();
			return;
		}
		// 网页里不再带口令（S9）：没有有效 cookie 时页面会提示从托盘 / 快捷方式打开
		const html = fs.readFileSync(path.join(UI_DIR, 'index.html'), 'utf8');
		res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY' }).end(html);
		return;
	}
	if (req.method === 'GET' && STATIC[p]) {
		const file = path.join(UI_DIR, p.slice(1));
		if (!fs.existsSync(file)) return send(res, 404, { error: 'not found' });
		res.writeHead(200, { 'content-type': STATIC[p], 'cache-control': 'no-store' }).end(fs.readFileSync(file));
		return;
	}
	// 背景图：CSS 里引用，带不了口令；只认本机地址（上面已检查），并禁止别的网站嵌入
	if (req.method === 'GET' && p === '/background') {
		const file = backgroundPath(ctx.cfg);
		if (!file) return send(res, 404, { error: '没有设置背景图' });
		res.writeHead(200, { 'content-type': backgroundType(file), 'cache-control': 'no-cache', 'cross-origin-resource-policy': 'same-origin', 'x-content-type-options': 'nosniff' }).end(fs.readFileSync(file));
		return;
	}
	// 用于单实例检测，不含任何数据
	if (p === '/api/ping') return send(res, 200, { app: 'ai-dispatcher', pid: process.pid });

	if (!p.startsWith('/api/')) return send(res, 404, { error: 'not found' });
	// 两种身份：运行口令头（托盘、本机脚本；口令只在调度器进程和它启动的托盘的环境变量里），
	// 或者面板窗口的 cookie（用一次性代码换来的，HttpOnly + SameSite=Strict）
	const byToken = sameSecret(req.headers['x-dispatcher-token'], ctx.token);
	// 要一次性代码：只认运行口令或开面板钥匙；不接受 cookie（不然拿到一个面板窗口就能无限开新登录）
	if (p === '/api/panel/code') {
		if (req.method !== 'POST') return send(res, 404, { error: 'not found' });
		if (req.headers.origin) return send(res, 403, { error: '来源不被允许' });
		if (!byToken && !sameSecret(req.headers[LAUNCH_HEADER], ctx.launchKey)) return send(res, 401, { error: '没有开面板的钥匙' });
		return send(res, 200, { code: authOf(ctx).issueCode() });
	}
	const byCookie = !byToken && authOf(ctx).valid(readCookie(req, cookieName(port)));
	if (!byToken && !byCookie) return send(res, 401, { error: '面板没登录：请从托盘图标“打开面板”、桌面快捷方式或 dispatch app 重新打开', relogin: true });
	if (req.method === 'POST') {
		// 写操作：带了 Origin 必须是本机面板的地址；只靠 cookie 的（浏览器发的）还必须带同源的 Origin（S9）
		if (!sameOrigin(req, port) || (byCookie && !req.headers.origin)) return send(res, 403, { error: '来源不被允许' });
		if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) return send(res, 415, { error: '需要 JSON 请求' });
	}

	const { cfg, store } = ctx;
	try {
		if (req.method === 'GET' && p === '/api/state') return send(res, 200, state(ctx));
		if (req.method === 'GET' && p === '/api/config') return send(res, 200, { ...publicConfig(cfg), status: ctx.agentStatus?.() ?? null });
		if (req.method === 'GET' && p === '/api/models') return send(res, 200, allModels(cfg));
		const tm = p.match(/^\/api\/task\/(\d+)$/);
		if (req.method === 'GET' && tm) {
			const id = Number(tm[1]);
			const task = store.getTask(id);
			if (!task) return send(res, 404, { error: `找不到任务 #${id}` });
			return send(res, 200, { task, attempts: store.attemptsFor(id), events: store.recentEvents(200, id), children: store.childrenOf(id) });
		}
		// 工作组（第 4 步：列表、详情按 after 增量拉组聊、原文）
		// 第 5d 步：审计记录列表（越界记录页签、任务详情）；?task=N 或 ?team=N
		if (req.method === 'GET' && p === '/api/audit') {
			const num = (k: string): number | undefined => {
				const v = url.searchParams.get(k);
				if (v == null || v === '') return undefined;
				if (!/^\d+$/.test(v)) throw new HttpError(400, `${k} 要写编号`);
				return Number(v);
			};
			return send(res, 200, auditList(store, { task: num('task'), team: num('team') }));
		}
		if (req.method === 'GET' && p === '/api/teams') return send(res, 200, listTeamsView(store));
		const tv = p.match(/^\/api\/team\/(\d+)$/);
		if (req.method === 'GET' && tv) return send(res, 200, teamView(store, Number(tv[1]), Math.max(0, Number(url.searchParams.get('after') ?? 0) || 0), cfg, ctx.runner?.team.quotaSource));
		const traw = p.match(/^\/api\/team\/(\d+)\/raw\/(\d+)$/);
		if (req.method === 'GET' && traw) return send(res, 200, rawMessage(store, Number(traw[1]), Number(traw[2])));
		const tho = p.match(/^\/api\/team\/(\d+)\/handoff$/);
		if (req.method === 'GET' && tho) return send(res, 200, handoffText(store, Number(tho[1])));
		if (req.method !== 'POST') return send(res, 404, { error: 'not found' });

		// 背景图按 base64 传，放宽到约 21MB（对应 15MB 的图片）
		const body = await readBody(req, p === '/api/appearance/background' ? 21_000_000 : 1_000_000);
		if (p.startsWith('/api/appearance')) {
			try {
				if (p === '/api/appearance') applyAppearance(cfg, body);
				else if (p === '/api/appearance/background') saveBackground(cfg, String(body.data ?? ''));
				else if (p === '/api/appearance/background/remove') removeBackground(cfg);
				else return send(res, 404, { error: 'not found' });
			} catch (e) {
				if (e instanceof AppearanceError) throw new HttpError(400, e.message);
				throw e;
			}
			return send(res, 200, { message: '外观已保存', appearance: appearanceOf(cfg) });
		}
		// 工作组：建组、批 2 级申请、批准第一批活（只写数据库，执行由持有运行锁的调度器做）
		if (p === '/api/teams') return send(res, 200, await newTeam(cfg, store, body));
		const treq = p.match(/^\/api\/team\/(\d+)\/request\/(\d+)$/);
		if (treq) return send(res, 200, { message: decideAsUser(cfg, store, Number(treq[1]), Number(treq[2]), String(body.decision ?? ''), body.note == null ? undefined : String(body.note)) });
		const tplan = p.match(/^\/api\/team\/(\d+)\/plan\/approve$/);
		if (tplan) return send(res, 200, { message: await approveFirstBatch(cfg, store, Number(tplan[1])) });
		// 第 3b 步：合主干、一键退回（只有你能点）、只重新合、继续。合主干 / 退回只写请求，调度器做完后结果写回那条消息
		const tact = p.match(/^\/api\/team\/(\d+)\/(merge-main|rollback|resume)$/);
		if (tact) {
			const tid = Number(tact[1]);
			if (tact[2] === 'merge-main') return send(res, 200, requestMergeMain(store, tid, body.note == null ? null : String(body.note)));
			if (tact[2] === 'rollback') return send(res, 200, requestRollback(store, tid, body.confirm === true, body.release == null ? null : Number(body.release)));
			return send(res, 200, { message: resumeTeam(store, tid) });
		}
		// 第 5b 步（冒烟 K6）：你退回过以后组长要合主干，等你批：{ approve: true } 批准 / { approve: false, reason } 不合（原因可以不写）。
		// approve 必须是 true / false：漏传、写成字符串都拒绝（第 5b 步挑错 测试质量 6：以前一律当“不合”，会误叫醒组长）
		const tmw = p.match(/^\/api\/team\/(\d+)\/merge-wait\/(\d+)$/);
		if (tmw) {
			if (typeof body.approve !== 'boolean') return send(res, 400, { error: '要写 approve: true（批准）或 approve: false（不合）' });
			return send(res, 200, decideWaitingMerge(store, Number(tmw[1]), Number(tmw[2]), body.approve, typeof body.reason === 'string' ? body.reason : null));
		}
		const trm = p.match(/^\/api\/team\/(\d+)\/remerge\/(\d+)$/);
		if (trm) return send(res, 200, { message: remergeAsUser(store, Number(trm[1]), Number(trm[2])) });
		// 第 4 步：给工作组提要求、替组长回答、叫停 / 取消一件活、座位继续、暂停 / 收尾 / 解散、问题“知道了”、通知看过了
		const tgo = p.match(/^\/api\/team\/(\d+)\/(say|pause|wrap|cancel)$/);
		if (tgo) {
			const tid = Number(tgo[1]);
			if (tgo[2] === 'say') return send(res, 200, sayToTeam(store, tid, String(body.text ?? ''), String(body.to ?? 'leader')));
			if (tgo[2] === 'pause') return send(res, 200, { message: pauseTeam(store, tid) });
			if (tgo[2] === 'wrap') return send(res, 200, wrapTeam(cfg, store, tid));
			const msg = cancelTeam(cfg, store, tid, body.why == null ? '' : String(body.why));
			// 在跑的组长 / 组员这一轮马上停下（不等下一次 tick，第 4 步挑错）
			ctx.runner?.tick();
			return send(res, 200, { message: msg });
		}
		const tans = p.match(/^\/api\/team\/(\d+)\/answer\/(\d+)$/);
		if (tans) return send(res, 200, answerAsUser(cfg, store, Number(tans[1]), Number(tans[2]), String(body.text ?? '')));
		const titem = p.match(/^\/api\/team\/(\d+)\/item\/(\d+)\/(stop|cancel)$/);
		if (titem) {
			const r = itemAsUser(cfg, store, Number(titem[1]), Number(titem[2]), titem[3] as 'stop' | 'cancel', body.text == null ? '' : String(body.text));
			ctx.runner?.tick();
			return send(res, 200, r);
		}
		const tmem = p.match(/^\/api\/team\/(\d+)\/member\/(\d+)\/continue$/);
		if (tmem) return send(res, 200, { message: continueMember(store, Number(tmem[1]), Number(tmem[2])) });
		const tiss = p.match(/^\/api\/team\/(\d+)\/issue\/(\d+)\/ack$/);
		if (tiss) return send(res, 200, { message: ackIssue(store, Number(tiss[1]), Number(tiss[2])) });
		// 第 5 步：加预算（加完马上重新算，够了就恢复派活）、清理文件夹（进回收站）、删 drop 分支（先打标签）
		const tfin = p.match(/^\/api\/team\/(\d+)\/(budget|cleanup|drops)$/);
		if (tfin) {
			const tid = Number(tfin[1]);
			if (tfin[2] === 'budget') {
				const r = teamBudgetApi(store, tid, body);
				ctx.runner?.tick();
				return send(res, 200, r);
			}
			if (tfin[2] === 'cleanup') return send(res, 200, await teamCleanupApi(cfg, store, tid, body, ctx.recycle));
			return send(res, 200, await teamDropsApi(cfg, store, tid, body));
		}
		// 第 5d 步（D.4）：放行 / 不行只认面板登录（cookie + 同源，上面已经查过 Origin）；只带运行口令的一律不接受（托盘、本机脚本、AI 都拿不到 cookie）
		const aud = p.match(/^\/api\/audit\/(\d+)\/(allow|deny|seen)$/);
		if (aud) {
			const rid = Number(aud[1]);
			if (aud[2] === 'seen') return send(res, 200, { message: auditSeen(store, rid) });
			if (!byCookie) return send(res, 403, { error: '放行只能在面板上点' });
			if (!ctx.runner) return send(res, 409, { error: '调度器没在处理队列，现在不能放行' });
			const note = body.note == null ? '' : String(body.note).slice(0, 2000);
			const msg = aud[2] === 'allow' ? ctx.runner.auditAllow(rid, note) : ctx.runner.auditDeny(rid, note, { resume: body.resume === true });
			return send(res, 200, { message: msg });
		}
		// 一件任务的越界提醒全部“知道了”
		if (p === '/api/audit/seen') {
			const tid = Number(body.task);
			if (!Number.isInteger(tid) || tid <= 0) return send(res, 400, { error: '要写 task：任务号' });
			const ids = (store.db.prepare(`select id from audit_records where task_id = ? and action = 'note' and (role in ('task', 'leader', 'aux') and state = 'new' or state = 'unreviewed')`).all(tid) as { id: number }[]).map((r) => Number(r.id));
			markSeen(store, ids, new Date().toISOString());
			return send(res, 200, { message: ids.length ? `${ids.length} 条越界提醒标成看过了` : '没有要标的越界提醒' });
		}
		const tnot = p.match(/^\/api\/team\/(\d+)\/notice\/(\d+)\/seen$/);
		if (tnot) return send(res, 200, { message: noticeSeen(store, Number(tnot[1]), Number(tnot[2])) });
		if (p === '/api/tasks') {
			const id = addTask(cfg, store, {
				project: String(body.project ?? ''),
				title: String(body.title ?? ''),
				spec: String(body.spec ?? ''),
				allow: Array.isArray(body.allow) ? body.allow.map(String) : [],
				readonly: Array.isArray(body.readonly) ? body.readonly.map(String) : [],
				agent: body.agent ? String(body.agent) : undefined,
				maxAttempts: body.maxAttempts ? Number(body.maxAttempts) : undefined,
				subagentLimits: body.subagents && typeof body.subagents === 'object' ? Object.fromEntries(Object.entries(body.subagents).map(([k, v]) => [String(k), Number(v)])) : {},
				split: body.split && typeof body.split === 'object' ? { childAgent: body.split.childAgent ? String(body.split.childAgent) : undefined, autoMerge: body.split.autoMerge === true } : undefined,
				noReview: body.noReview === true,
				escalate: Array.isArray(body.escalate) ? body.escalate.map(String) : parseEscalate(body.escalate == null ? null : String(body.escalate)),
				// 这个任务单独选的模型 / 强度；不填 = 跟设置一样
				model: body.model == null ? undefined : String(body.model),
				effort: body.effort == null ? undefined : String(body.effort),
				// 第 5d 步：联网查资料 / 本机工具两个开关（默认关）
				netRead: body.netRead === true,
				localTools: body.localTools === true,
			});
			ctx.runner?.tick();
			return send(res, 200, { id, message: `已加入队列：#${id}` });
		}
		if (p === '/api/tasks/archive') {
			const ids = Array.isArray(body.ids) ? body.ids.map(Number).filter(Number.isInteger) : undefined;
			const statuses = Array.isArray(body.statuses) ? body.statuses.map(String) : undefined;
			// noTeam：看板没勾“显示工作组的活”时，只清看得见的（工作组的活不一起清，第 4 步挑错）
			return send(res, 200, { message: archiveTasks(store, { ids, statuses, noTeam: body.noTeam === true }) });
		}
		const pm = p.match(/^\/api\/task\/(\d+)\/(approve_plan|replan)$/);
		if (pm) {
			const id = Number(pm[1]);
			let msg: string;
			if (pm[2] === 'approve_plan') msg = approvePlan(cfg, store, id, body.plan);
			else {
				const t = store.getTask(id);
				if (t?.kind !== 'plan' || t.status !== 'planned') throw new Error('只有“待批准拆分”的任务可以重新拆分');
				// 意见和上一版方案一起交给 AI
				store.updateTask(id, { feedback: String(body.reason ?? '').trim() || '请换一种拆法' });
				msg = await retryTask(cfg, store, id, { fresh: true, agent: body.agent ? String(body.agent) : undefined });
			}
			ctx.runner?.tick();
			return send(res, 200, { message: msg });
		}
		const em = p.match(/^\/api\/task\/(\d+)\/(export|export_plan|push)$/);
		if (em) {
			const id = Number(em[1]);
			if (em[2] === 'export') return send(res, 200, { message: (await exportPatch(cfg, store, id)).message });
			if (em[2] === 'export_plan') return send(res, 200, { message: (await exportPlan(cfg, store, id)).message });
			const r = await pushToUpstream(cfg, store, id);
			return send(res, r.ok ? 200 : 409, r.ok ? { message: r.message } : { error: r.message, conflicts: r.conflicts });
		}
		const mm = p.match(/^\/api\/task\/(\d+)\/(merge|unmerge|redo_latest)$/);
		if (mm) {
			const id = Number(mm[1]);
			if (mm[2] === 'redo_latest') {
				const t = store.getTask(id);
				if (!t) return send(res, 404, { error: `找不到任务 #${id}` });
				// 工作组的活：先挡住再改库（不然报错前 feedback 已经被改掉，下一轮会按“从最新代码重做”去推倒隔间里的改动）
				if (t.team_id) throw new Error(TEAM_TASK_MSG);
				// 冲突或合并后检查失败：带着原因从项目最新代码重做
				store.updateTask(id, { feedback: redoOnLatest(t) });
				const msg = await retryTask(cfg, store, id, { fresh: true, agent: body.agent ? String(body.agent) : undefined });
				ctx.runner?.tick();
				return send(res, 200, { message: msg });
			}
			const r = mm[2] === 'merge' ? await mergeTask(cfg, store, id) : await undoMerge(cfg, store, id);
			ctx.runner?.tick();
			return send(res, r.ok ? 200 : 409, r.ok ? { message: r.message } : { error: r.message, conflicts: r.conflicts });
		}
		const am = p.match(/^\/api\/task\/(\d+)\/(accept|reject|retry|cancel)$/);
		if (am) {
			const id = Number(am[1]);
			const msg =
				am[2] === 'accept'
					? await acceptTask(cfg, store, id)
					: am[2] === 'reject'
						? await rejectTask(cfg, store, id, body.reason ? String(body.reason) : undefined)
						: am[2] === 'retry'
							? await retryTask(cfg, store, id, {
									fresh: Boolean(body.fresh),
									agent: body.agent ? String(body.agent) : undefined,
									// 不传 = 不改（换了代理时清掉）；传空字符串 = 改回跟设置一样
									model: body.model == null ? undefined : String(body.model),
									effort: body.effort == null ? undefined : String(body.effort),
								})
							: await cancelTask(cfg, store, id);
			ctx.runner?.tick();
			return send(res, 200, { message: msg });
		}
		if (p === '/api/settings') {
			applySettings(cfg, body);
			saveConfig(cfg);
			const status = ctx.reloadAgents?.();
			return send(res, 200, { message: '设置已保存', status });
		}
		if (p === '/api/projects/new') {
			const r = await createEmptyProject(cfg, { name: String(body.name ?? ''), dir: body.dir ? String(body.dir) : undefined });
			return send(res, 200, { message: r.message, name: r.name });
		}
		if (p === '/api/projects') {
			const msg = saveProject(cfg, {
				name: String(body.name ?? ''),
				repo: String(body.repo ?? ''),
				baseBranch: body.baseBranch ? String(body.baseBranch) : undefined,
				gates: Array.isArray(body.gates) ? body.gates.map((g: any) => ({ name: String(g.name ?? ''), cmd: String(g.cmd ?? ''), timeoutMinutes: g.timeoutMinutes ? Number(g.timeoutMinutes) : undefined })) : [],
				setup: Array.isArray(body.setup) ? body.setup.map((g: any) => ({ name: String(g.name ?? ''), cmd: String(g.cmd ?? ''), timeoutMinutes: g.timeoutMinutes ? Number(g.timeoutMinutes) : undefined })) : [],
				upstream: body.upstream ? { repo: String(body.upstream.repo ?? ''), branch: String(body.upstream.branch ?? '') } : undefined,
				selfCheck: body.selfCheck ? String(body.selfCheck) : undefined,
				protected: Array.isArray(body.protected) ? body.protected.map(String) : [],
			});
			return send(res, 200, { message: msg });
		}
		if (p === '/api/check') return send(res, 200, { items: runChecks(cfg) });
		if (p === '/api/quota/refresh') {
			// Codex 的额度每次读取都是最新的会话记录，这里刷新 Claude 和 Gemini
			const msg = ctx.refreshQuota ? await ctx.refreshQuota() : '当前模式不支持刷新';
			ctx.runner?.tick();
			return send(res, 200, { message: `${msg}；Codex 额度读取的是最新会话记录` });
		}
		if (p === '/api/models/refresh') {
			// DSH 需要联网查；查不到时保留旧列表并把原因告诉面板，其余两家直接重读本地缓存
			let error: string | undefined;
			try {
				await refreshDshModels(cfg);
			} catch (e) {
				error = e instanceof Error ? e.message : String(e);
			}
			// Gemini 的列表由 agy models 查（不调用模型）；查不到时保留旧列表，原因写在列表上
			let gemError: string | undefined;
			if (cfg.agents.gemini?.enabled || cfg.agents['agy-claude']?.enabled) {
				try {
					await refreshGeminiModels(cfg);
				} catch (e) {
					gemError = e instanceof Error ? e.message : String(e);
				}
			}
			const models = allModels(cfg);
			if (error) models.dsh.error = error;
			if (gemError) {
				models.gemini.error = gemError;
				models['agy-claude'].error = gemError;
			}
			return send(res, 200, { ...models, message: error ? `已刷新（DSH 列表获取失败：${error}）` : '模型列表已刷新' });
		}
		if (p === '/api/demo') return send(res, 200, { message: await createDemo(cfg) });
		if (p === '/api/shutdown') {
			send(res, 200, { message: '调度器正在退出' });
			setTimeout(() => ctx.shutdown?.(), 200);
			return;
		}
		return send(res, 404, { error: 'not found' });
	} catch (e) {
		const status = e instanceof HttpError || e instanceof TeamApiError ? e.status : 400;
		return send(res, status, { error: e instanceof Error ? e.message : String(e) });
	}
}

// 一条越界提醒“知道了”：普通任务 / 组长自己 / 辅助运行的（组员的要组长复查，组结束后没复查的才轮到你）
function auditSeen(store: Store, id: number): string {
	const r = getRecord(store, id);
	if (!r) throw new HttpError(404, `没有记录 A${id}`);
	if (r.action !== 'note') throw new HttpError(400, `A${id} 不是越界提醒`);
	if (r.role === 'member' && r.state === 'new') throw new HttpError(400, `A${id} 是组员的越界记录，组长还没复查；等组长看过（或者工作组结束）后再标`);
	if (!['new', 'bad', 'unreviewed'].includes(r.state)) return `A${id} 已经处理过了`;
	markSeen(store, [id], new Date().toISOString());
	return `A${id} 标成看过了`;
}

export function startServer(ctx: AppContext, port: number, host = '127.0.0.1'): Promise<http.Server> {
	const server = http.createServer((req, res) => {
		handle(ctx, req, res, (server.address() as { port: number }).port).catch((e) => send(res, 500, { error: String(e) }));
	});
	return new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(port, host, () => resolve(server));
	});
}
