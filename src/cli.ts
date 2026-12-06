import { randomBytes } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
	acceptTask,
	addTask,
	archiveTasks,
	cancelTask,
	createDemo,
	parseEscalate,
	rejectTask,
	retryTask,
	runChecks,
	STATUS_LABEL,
} from './actions.ts';
import { buildAdapters, ensureGitOnPath, makeAgentReloader, writePatch } from './agents.ts';
import type { Config } from './config.ts';
import { assertWorkRootSafe, CODE_ROOT, configPath, loadConfig, workPaths } from './config.ts';
import { Store } from './db.ts';
import type { LockResult } from './lock.ts';
import { describeHolder, tryLock } from './lock.ts';
import { resolveClaude, resolveGemini } from './adapters/resolve.ts';
import { dispatchState, refreshAgyQuota, refreshClaudeQuota } from './quota.ts';
import { AGY_CLAUDE_DEFAULT_MODEL } from './adapters/gemini.ts';
import { tidyEnded } from './cleanup.ts';
import { mergeTask, undoMerge } from './merge.ts';
import { AI_WORKER_ENV } from './adapters/dsh.ts';
import { Runner } from './runner.ts';
import { startServer } from './server.ts';
import { logoutAllPanels, PanelAuth, panelOpenUrl, tryWriteLaunchKey } from './panel-auth.ts';
import { approveFirstBatch, cancelTeam, decideAsUser, hideDups, listTeamsView, newTeam, pauseTeam, pendingDetail, pendingText, remergeAsUser, requestMergeMain, requestResult, requestRollback, resumeTeam, rollbackTarget, sayToTeam, teamBudgetApi, teamCleanupApi, teamDropsApi, teamView, wrapTeam } from './team/api.ts';
import { listDropBranches } from './team/team-cleanup.ts';
import { addCmdText } from './team/budget.ts';
import { USER_ONLY_TEAM_SUBS } from './audit.ts';
import { oneLine, safeText } from './team/plain.ts';
import { auditList } from './audit-view.ts';
import { getMessage, getTeam } from './team/store.ts';

type Args = { _: string[]; opts: Record<string, string[]> };

function parseArgs(argv: string[]): Args {
	const out: Args = { _: [], opts: {} };
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a.startsWith('--')) {
			const key = a.slice(2);
			const next = argv[i + 1];
			const val = next !== undefined && !next.startsWith('--') ? (i++, next) : 'true';
			(out.opts[key] ??= []).push(val);
		} else {
			out._.push(a);
		}
	}
	return out;
}

const one = (a: Args, k: string): string | undefined => a.opts[k]?.[0];
// --model / --effort 一定要带值：漏写时 parseArgs 会给 'true'，不拦就会被当成模型名“true”存进任务
const valueOpt = (a: Args, k: string, what: string): string | undefined => {
	const v = one(a, k);
	if (v === 'true') throw new Error(`--${k} 后面要写${what}（改回跟设置一样写 default）`);
	return v;
};
const many = (a: Args, k: string): string[] => a.opts[k] ?? [];
const idArg = (a: Args): number => Number(a._[1]);

function openStore(cfg: Config): Store {
	fs.mkdirSync(cfg.workRoot, { recursive: true });
	return new Store(workPaths(cfg).db);
}

// 第一次生成配置：工作目录默认放在程序所在盘的 AgentWork（全英文路径，Rust / MSVC 不出问题；
// 和程序同盘，pnpm 的共享依赖库才能用硬链接），也可以用 --work-root 指定；git 自动找
function cmdInit(a: Args): void {
	const file = configPath();
	if (!fs.existsSync(file)) {
		const cfg = JSON.parse(fs.readFileSync(path.join(CODE_ROOT, 'dispatcher.config.example.json'), 'utf8')) as Config;
		cfg.workRoot = path.resolve(one(a, 'work-root') ?? path.join(path.parse(CODE_ROOT).root, 'AgentWork'));
		cfg.git = findGit() ?? cfg.git;
		fs.writeFileSync(file, `${JSON.stringify(cfg, null, '\t')}\n`, 'utf8');
		console.log(`已生成配置 ${file}（工作目录 ${cfg.workRoot}）`);
	}
	const cfg = loadConfig();
	assertWorkRootSafe(cfg);
	const wp = workPaths(cfg);
	for (const d of [wp.root, wp.worktrees, wp.dshHome, wp.logs, wp.secrets, wp.projects]) fs.mkdirSync(d, { recursive: true });
	writePatch(cfg);
	console.log(`工作区目录已就绪：${wp.root}`);
	const keyFile = path.join(cfg.workRoot, cfg.agents.dsh.keyFile);
	if (!fs.existsSync(keyFile)) console.log(`\n还缺 DeepSeek key：请把 key 单独保存到 ${keyFile}（只含 key 本身）`);
	console.log('下一步：dispatch check');
}

function findGit(): string | null {
	const common = [path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'cmd', 'git.exe'), path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Git', 'cmd', 'git.exe')];
	const hit = common.find((p) => fs.existsSync(p));
	if (hit) return hit;
	const r = spawnSync('where', ['git'], { encoding: 'utf8', windowsHide: true });
	return r.status === 0 ? r.stdout.split(/\r?\n/)[0].trim() || null : null;
}

function cmdCheck(): void {
	const items = runChecks(loadConfig());
	for (const i of items) console.log(`${i.ok ? '✔' : '✘'} ${i.msg}`);
	const bad = items.filter((i) => !i.ok).length;
	console.log(bad ? `\n${bad} 项未通过` : '\n全部通过');
	process.exitCode = bad ? 1 : 0;
}

async function cmdDemo(): Promise<void> {
	console.log(await createDemo(loadConfig()));
	console.log('可以在面板里新建任务，或运行：dispatch add --project demo --title "实现 slugify 和 countWords" --allow "src/**" --readonly "test/**" --spec "按注释实现，让测试通过"');
}

function cmdAdd(a: Args): void {
	// 第 5d 步挑错（安全 14）：“联网查资料 / 本机工具”两个开关只能你自己勾；调度器派出去的 AI 不能自己派一件开了开关的任务
	if (process.env[AI_WORKER_ENV] && (one(a, 'net-read') === 'true' || one(a, 'local-tools') === 'true')) {
		console.log('--net-read / --local-tools 只有用户自己能用（这是调度器派出去的 AI 的环境）');
		process.exitCode = 3;
		return;
	}
	const cfg = loadConfig();
	const specFile = one(a, 'spec-file');
	const id = addTask(cfg, openStore(cfg), {
		project: one(a, 'project') ?? '',
		title: one(a, 'title') ?? '',
		spec: specFile ? fs.readFileSync(specFile, 'utf8') : (one(a, 'spec') ?? ''),
		allow: many(a, 'allow'),
		readonly: many(a, 'readonly'),
		agent: one(a, 'agent'),
		maxAttempts: one(a, 'max-attempts') ? Number(one(a, 'max-attempts')) : undefined,
		// --subagents N 是 DSH 的简写；Claude / Codex 要单独写 --subagents-claude / --subagents-codex（Gemini 不支持子代理）
		subagentLimits: {
			dsh: Number(one(a, 'subagents-dsh') ?? one(a, 'subagents') ?? 0),
			claude: Number(one(a, 'subagents-claude') ?? 0),
			codex: Number(one(a, 'subagents-codex') ?? 0),
		},
		noReview: one(a, 'no-review') === 'true',
		escalate: parseEscalate(one(a, 'escalate')),
		// 这个任务单独用的模型 / 思考强度；不写 = 跟设置一样
		model: valueOpt(a, 'model', '模型名'),
		effort: valueOpt(a, 'effort', '思考强度'),
		// 第 5d 步：--net-read 允许联网查资料（只读：搜索、看网页）；--local-tools 允许用配置里登记的本机工具（REA、ComfyUI 等）
		netRead: one(a, 'net-read') === 'true',
		localTools: one(a, 'local-tools') === 'true',
	});
	console.log(`已加入队列：#${id}`);
}

function cmdList(): void {
	const store = openStore(loadConfig());
	const tasks = store.listTasks(50);
	if (!tasks.length) return console.log('队列为空');
	for (const t of tasks) {
		console.log(`#${String(t.id).padEnd(4)} ${STATUS_LABEL[t.status].padEnd(6)} ${t.project.padEnd(8)} ${t.agent.padEnd(6)} ${t.stage_attempts}/${t.max_attempts}  ${t.title}`);
		if (t.reason && ['needs_human', 'failed'].includes(t.status)) console.log(`       ↳ ${t.reason}`);
	}
}

function cmdShow(a: Args): void {
	const store = openStore(loadConfig());
	const t = store.getTask(idArg(a));
	if (!t) throw new Error('请给出有效的任务编号');
	console.log(`#${t.id} ${t.title}\n状态：${STATUS_LABEL[t.status]}${t.reason ? `（${t.reason}）` : ''}\n项目：${t.project}  分支：${t.branch ?? '-'}\n工作区：${t.worktree ?? '-'}${t.no_review ? '\n复核：这个任务不要 AI 复核' : ''}${t.escalate ? `\n没过时：${t.escalate.length ? `依次交给 ${t.escalate.join(' → ')}` : '不交给别家，停下交给你'}` : ''}${t.model || t.effort ? `\n模型：${[t.model, t.effort && `强度 ${t.effort}`].filter(Boolean).join('，')}（这个任务单独选的）` : ''}\n`);
	for (const at of store.attemptsFor(t.id)) {
		console.log(`— 第 ${at.n} 轮 ${at.agent} ${at.outcome ?? '进行中'}${at.error_code ? ` (${at.error_code})` : ''}  输入 ${at.tokens_in} / 输出 ${at.tokens_out} / 缓存 ${at.tokens_cache_read}`);
		console.log(`  日志：${at.log_path}`);
		if (at.final_text) console.log(at.final_text.replace(/^/gm, '  │ '));
	}
	if (t.last_report) console.log(`\n最近一次验收：\n${t.last_report}`);
}

function fileLogger(cfg: Config, alsoConsole: boolean): (msg: string) => void {
	const file = path.join(workPaths(cfg).logs, 'dispatcher.log');
	fs.mkdirSync(path.dirname(file), { recursive: true });
	return (msg: string) => {
		if (alsoConsole) console.log(msg);
		fs.appendFileSync(file, `${msg}\n`, 'utf8');
	};
}

// 右下角托盘图标是一个独立的 PowerShell 进程：调度器退出时由这里结束它；
// 调度器意外崩溃时它自己连不上服务也会退出
function startTray(cfg: Config, token: string, log: (msg: string) => void): ChildProcess | null {
	if (process.platform !== 'win32') return null;
	const child = spawn(
		'powershell',
		['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', path.join(CODE_ROOT, 'ui', 'tray.ps1')],
		{
			env: {
				...process.env,
				DISPATCHER_PORT: String(cfg.dashboard.port),
				DISPATCHER_TOKEN: token,
				DISPATCHER_ICON: path.join(CODE_ROOT, 'ui', 'favicon.ico'),
				DISPATCHER_NODE: process.execPath,
				DISPATCHER_CLI: path.join(CODE_ROOT, 'src', 'cli.ts'),
				DISPATCHER_PID: String(process.pid),
				// 新式通知的图标（png）放在工作目录里
				DISPATCHER_WORK: cfg.workRoot,
			},
			windowsHide: true,
			stdio: 'ignore',
		},
	);
	child.on('error', (e) => log(`[${new Date().toLocaleTimeString()}] 托盘图标启动失败：${e.message}`));
	return child;
}

// Claude 的额度只有调用它时才知道；/usage 是本地命令、不花额度，所以定时查一次，面板也能手动触发。
// 同一时间只跑一个查询
function makeQuotaRefresher(cfg: Config, store: Store, log: (msg: string) => void): () => Promise<string> {
	let running: Promise<string> | null = null;
	return () => {
		// Claude 走 /usage、Gemini 走 agy usage，都不调用模型、不花额度；两家互不影响
		const claude = async () => {
			try {
				if (!cfg.agents.claude?.enabled) return 'Claude 未启用，跳过';
				const exe = resolveClaude(cfg.agents.claude.command);
				if (!exe || !fs.existsSync(exe)) return '找不到 Claude 程序';
				await refreshClaudeQuota(exe, store, workPaths(cfg).root);
				return 'Claude 额度已刷新';
			} catch (e) {
				const msg = `Claude 额度刷新失败：${e instanceof Error ? e.message : String(e)}`;
				log(`[${new Date().toLocaleTimeString()}] ${msg}`);
				return msg;
			}
		};
		// Antigravity 的两家（Gemini 组、Claude 组）一次 agy usage 一起刷新
		const gemini = async () => {
			try {
				const g = cfg.agents.gemini;
				const ac = cfg.agents['agy-claude'];
				const targets = [
					...(g?.enabled ? [{ agent: 'gemini', model: g.model }] : []),
					...(ac?.enabled ? [{ agent: 'agy-claude', model: ac.model || AGY_CLAUDE_DEFAULT_MODEL }] : []),
				];
				if (!targets.length) return '';
				const exe = resolveGemini((g?.enabled ? g : ac)?.command);
				if (!exe || !fs.existsSync(exe)) return '找不到 agy 程序（Antigravity）';
				const missing = await refreshAgyQuota(exe, store, workPaths(cfg).root, targets);
				const name = (a: string) => (a === 'gemini' ? 'Gemini' : 'Claude（Antigravity）');
				return `${targets.filter((t) => !missing.includes(t.agent)).map((t) => name(t.agent)).join('、') || 'Antigravity'} 额度已刷新${missing.length ? `（${missing.map(name).join('、')} 还没用过，暂无额度数据）` : ''}`;
			} catch (e) {
				const msg = `Antigravity 额度刷新失败：${e instanceof Error ? e.message : String(e)}`;
				log(`[${new Date().toLocaleTimeString()}] ${msg}`);
				return msg;
			}
		};
		running ??= Promise.all([claude(), gemini()])
			.then((msgs) => msgs.filter(Boolean).join('；'))
			.finally(() => {
				running = null;
			});
		return running;
	};
}

// run 和 app 共用：启动调度循环和本机面板服务
async function startDispatcher(cfg: Config, log: (msg: string) => void, opts: { tray: boolean }) {
	assertWorkRootSafe(cfg);
	// 运行锁：已有面板版在跑就不再开第二个；run --once 在跑就先打开面板，等它结束再开始派发
	const first = tryLock(cfg.workRoot, 'app');
	if (!first.ok && first.holder.mode === 'app') throw new Error(`已有${describeHolder(first.holder)}在运行，不再启动第二个`);
	let release: (() => void) | null = first.ok ? first.release : null;
	process.on('exit', () => release?.());
	const store = openStore(cfg);
	ensureGitOnPath(cfg);
	const runner = new Runner({
		cfg,
		store,
		adapters: {},
		log,
		quotaBlock: (agent) => dispatchState(cfg, store, agent).block,
		paidMode: (agent) => dispatchState(cfg, store, agent).paidMode,
	});
	runner.hold = !release;
	const agents = makeAgentReloader(cfg, runner, log);
	const reloadAgents = () => agents.reload();
	reloadAgents();
	let server: Awaited<ReturnType<typeof startServer>> | null = null;
	let stopping = false;
	const shutdown = async () => {
		if (stopping) return;
		stopping = true;
		log(`[${new Date().toLocaleTimeString()}] 正在退出，运行中的 AI 会被终止`);
		await runner.stop();
		// 不直接结束托盘进程：它每秒检查调度器是否还在，自己收起图标更干净
		server?.close();
		store.close();
		process.exit(0);
	};
	// 运行口令只在内存里（托盘从环境变量拿到）；面板网页不再带它（第 4 步挑错 S9）。
	// 打开面板的一方用开面板钥匙（写在工作目录的 secrets 里，受保护目录：AI 的命令里碰到它审计会终止那一轮，但不是隔离）
	// 换一次性代码，再由服务器换成 cookie。钥匙写不进去也照样启动（只能从托盘打开面板）
	const token = randomBytes(24).toString('hex');
	const auth = new PanelAuth(store);
	const launchKey = tryWriteLaunchKey(cfg, log);
	const quotaOnly = makeQuotaRefresher(cfg, store, log);
	// 每次刷新额度（定时 5 分钟、面板按钮）先重查一次登录等状态：有变化才换代理、写日志
	const refreshQuota = () => {
		try {
			agents.reload(true);
		} catch (e) {
			log(`[${new Date().toLocaleTimeString()}] 重新检查代理状态失败：${e instanceof Error ? e.message : String(e)}`);
		}
		return quotaOnly();
	};
	const ctx = {
		cfg,
		store,
		runner,
		token,
		auth,
		launchKey,
		refreshQuota,
		reloadAgents,
		agentStatus: () => agents.status(),
		shutdown,
		startedAt: new Date().toISOString(),
	};
	try {
		server = await startServer(ctx, cfg.dashboard.port, cfg.dashboard.host);
	} catch (e) {
		store.close();
		throw new Error(`端口 ${cfg.dashboard.port} 被占用或无法监听：${e instanceof Error ? e.message : e}`);
	}
	// 没拿到运行锁（run --once 在跑）：每 5 秒试一次，拿到才开始派发。
	// 必须等：runner.start() 会把“运行中”的任务标成被中断，抢先开始会搞乱那边正在跑的任务
	const lockReady = new Promise<void>((resolve) => {
		if (release) return resolve();
		if (!first.ok) log(`[${new Date().toLocaleTimeString()}] ${describeHolder(first.holder)} 正在处理队列：面板先打开，等它结束后再开始派发`);
		const timer = setInterval(() => {
			const r: LockResult = tryLock(cfg.workRoot, 'app');
			if (!r.ok) return;
			clearInterval(timer);
			release = r.release;
			runner.hold = false;
			log(`[${new Date().toLocaleTimeString()}] 另一个调度器已结束，开始派发`);
			resolve();
		}, 5000);
	});
	// 先刷新一次额度再开始派发，避免拿着过期的数字派活；之后每 5 分钟刷新。
	// 不等它完成就返回，面板窗口不必多等几秒
	void Promise.all([refreshQuota(), lockReady]).then(() => runner.start());
	setInterval(refreshQuota, 5 * 60_000);
	// 已结束的任务每 10 分钟整理一次（日志压缩、删 DSH 会话目录），省磁盘
	const tidy = () =>
		tidyEnded(cfg, store)
			.then((r) => r.tasks && log(`整理了 ${r.tasks} 个已结束的任务，省下约 ${(r.freed / 1048576).toFixed(1)} MB`))
			.catch((e: unknown) => log(`整理已结束任务时出错：${e instanceof Error ? e.message : String(e)}`));
	setTimeout(tidy, 30_000);
	setInterval(tidy, 10 * 60_000);
	if (opts.tray) startTray(cfg, token, log);
	process.on('SIGINT', shutdown);
	// 第 5b 步挑错（安全 6）：Windows 关控制台窗口 / 注销 / 关机时 node 收到的是 SIGHUP，Ctrl+Break 是 SIGBREAK：也走正常退出
	// （工作组在跑的活放回任务池、半成品提交）。Windows 只给几秒，做不完的由下次启动的重启恢复接着处理，不丢改动
	process.on('SIGHUP', shutdown);
	if (process.platform === 'win32') process.on('SIGBREAK', shutdown);
	const url = `http://${cfg.dashboard.host}:${cfg.dashboard.port}/`;
	// 本进程启动的调度器：直接发一次性代码（2 分钟内有效、只能用一次）
	return { url, openUrl: () => `${url}?code=${auth.issueCode()}`, store, runner };
}

// run --once 拿运行锁。退出码：0 = 已由面板版接手（任务会被处理）；2 = 另一个 run --once 在跑、这次没处理
async function lockForOnce(cfg: Config, wait: boolean): Promise<{ release: () => void } | null> {
	let announced = false;
	for (;;) {
		const r = tryLock(cfg.workRoot, 'once');
		if (r.ok) return r;
		const who = describeHolder(r.holder);
		if (r.holder.mode === 'app') {
			console.log(`已有${who}在运行，队列由它处理，本次不处理`);
			return null;
		}
		if (!wait) {
			console.log(`已有${who}在处理队列，本次不处理。它跑完就会退出：之后任务若还在排队，再运行一次 run --once（加 --wait 会排在它后面、等它结束自动接着跑）`);
			process.exitCode = 2;
			return null;
		}
		if (!announced) console.log(`已有${who}在处理队列，等它结束后接着跑…`);
		announced = true;
		await new Promise((res) => setTimeout(res, 5000));
	}
}

// 只重跑验收（守卫要求人工检查、你确认没问题之后）
async function cmdRegate(a: Args): Promise<void> {
	const cfg = loadConfig();
	const store = openStore(cfg);
	ensureGitOnPath(cfg);
	// 复核要知道哪些 AI 可用；这里只用来判断，不会启动它们（复核由正在运行的调度器或下一次 run 来做）
	const { adapters, allowedRead } = buildAdapters(cfg);
	const runner = new Runner({ cfg, store, adapters, allowedRead, log: () => {} });
	try {
		console.log(await runner.regate(idArg(a)));
	} finally {
		store.close();
	}
}

async function cmdRun(a: Args): Promise<void> {
	const cfg = loadConfig();
	// --once：把当前队列（含自动重试）跑完就退出，不开面板，适合测试和脚本
	if (one(a, 'once') === 'true') {
		const lock = await lockForOnce(cfg, one(a, 'wait') === 'true');
		if (!lock) return;
		process.on('exit', lock.release);
		const store = openStore(cfg);
		ensureGitOnPath(cfg);
		const { adapters, allowedRead, skipped } = buildAdapters(cfg);
		if (skipped.length) console.log(`以下代理未启用：${skipped.join('，')}`);
		console.log(`可用代理：${Object.keys(adapters).join(' → ')}`);
		const runner = new Runner({
			cfg,
			store,
			adapters,
			allowedRead,
			quotaBlock: (agent) => dispatchState(cfg, store, agent).block,
			paidMode: (agent) => dispatchState(cfg, store, agent).paidMode,
		});
		// 工作组的活先接上（recoverInterrupted 会跳过它们），并开着中转：组员在这一轮里用 hive.mjs 提问 / 认领要有人收
		for (const x of await runner.team.recover()) console.log(x);
		const n = store.recoverInterrupted();
		if (n) console.log(`有 ${n} 个任务在上次退出时被中断，已标为“需要你处理”`);
		console.log(await makeQuotaRefresher(cfg, store, console.log)());
		// 派活之前先收一遍发件箱：崩溃 / 上次结束前留下的信按上一轮的时间段收下（派活会改写座位的“这一轮开始时间”）
		runner.team.scan();
		runner.team.start();
		try {
			await runner.drain();
		} finally {
			runner.team.stop();
		}
		store.close();
		lock.release();
		return;
	}
	const { openUrl } = await startDispatcher(cfg, fileLogger(cfg, true), { tray: one(a, 'no-tray') !== 'true' });
	console.log(`调度器已启动。面板：${openUrl()}\n（这个网址 2 分钟内有效、只能打开一次；之后用托盘图标“打开面板”或 dispatch app 打开）\n按 Ctrl+C 停止`);
}

async function alreadyRunning(cfg: Config): Promise<boolean> {
	try {
		const r = await fetch(`http://${cfg.dashboard.host}:${cfg.dashboard.port}/api/ping`, { signal: AbortSignal.timeout(1500) });
		return (await r.json()).app === 'ai-dispatcher';
	} catch {
		return false;
	}
}

// 找用面板专用配置文件夹开着的 Edge 主进程（命令行带 --app=、不带 --type=），有可见窗口就还原并放到最前。
// 找到并处理了返回 true；没有、或出任何错都返回 false（照旧新开窗口）。
const FOCUS_PS = `
$p = $env:DISPATCHER_UI_PROFILE.TrimEnd('\\')
$procs = Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object {
  $c = $_.CommandLine
  $c -and $c.Contains('--app=') -and -not $c.Contains('--type=') -and
  ($c.Contains('--user-data-dir=' + $p) -or $c.Contains('--user-data-dir="' + $p))
}
foreach ($x in $procs) {
  $gp = Get-Process -Id $x.ProcessId -ErrorAction SilentlyContinue
  if ($gp -and $gp.MainWindowHandle -ne [IntPtr]::Zero) {
    Add-Type -Namespace W -Name U -MemberDefinition '[DllImport("user32.dll")] public static extern bool ShowWindowAsync(System.IntPtr h, int n); [DllImport("user32.dll")] public static extern bool IsIconic(System.IntPtr h); [DllImport("user32.dll")] public static extern bool SetForegroundWindow(System.IntPtr h);'
    $h = $gp.MainWindowHandle
    if ([W.U]::IsIconic($h)) { [void][W.U]::ShowWindowAsync($h, 9) }
    [void][W.U]::SetForegroundWindow($h)
    [void](New-Object -ComObject WScript.Shell).AppActivate($x.ProcessId)
    'focused'
    exit 0
  }
}
'none'
`;

function focusExistingWindow(profile: string): boolean {
	try {
		const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', FOCUS_PS], {
			encoding: 'utf8',
			windowsHide: true,
			timeout: 15000,
			env: { ...process.env, DISPATCHER_UI_PROFILE: profile },
		});
		return r.status === 0 && (r.stdout ?? '').trim().endsWith('focused');
	} catch {
		return false;
	}
}

// 用 Edge 的应用模式打开：独立窗口、没有地址栏，看起来像普通软件；找不到 Edge 就用默认浏览器
function openWindow(cfg: Config, url: string, reopen = false): void {
	// 只给自动测试用（test/team-api-fix.test.ts 证明“老入口能拿到一次性代码”）：只打印要打开的网址、口令是否已从环境里删掉，不开窗口
	if (process.env.DISPATCHER_APP_PRINT_URL === '1') {
		console.log(`APP_URL ${url} TOKEN_LEFT=${process.env.DISPATCHER_TOKEN ? 1 : 0}`);
		return;
	}
	const candidates = [
		path.join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
		path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
	];
	const edge = candidates.find((p) => fs.existsSync(p));
	if (edge) {
		const profile = path.join(workPaths(cfg).root, 'ui-profile');
		// 面板窗口已经开着：把它还原并放到最前，不再开第二个（以前每次派单 / 托盘“打开面板”都会多一个窗口）
		// --reopen（托盘菜单“打开面板”）：不管窗口开没开，都用一次性网址再开一个（旧窗口登录失效时也能重新登录，第 4 步修正结果第四节第 5 条）
		if (!reopen && focusExistingWindow(profile)) return;
		// 面板窗口里有登录 cookie：不加载任何扩展、不同步账号（实测 Edge 会把你平时的扩展同步进来），缓存限 50MB
		spawn(edge, [`--app=${url}`, `--user-data-dir=${profile}`, '--window-size=1360,900', '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-sync', '--disk-cache-size=52428800'], {
			detached: true,
			stdio: 'ignore',
		}).unref();
	} else {
		spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
	}
}

async function cmdApp(reopen = false): Promise<void> {
	const cfg = loadConfig();
	// 托盘“打开面板”启动本命令时环境变量里有运行口令：只用来要一次性代码，用完就从环境里删掉（不传给之后启动的任何程序）
	const token = process.env.DISPATCHER_TOKEN ?? null;
	delete process.env.DISPATCHER_TOKEN;
	if (await alreadyRunning(cfg)) {
		// 调度器在别的进程里：用运行口令或开面板钥匙要一次性代码（第 4 步挑错 S9）
		openWindow(cfg, await panelOpenUrl(cfg, { token }), reopen);
		return;
	}
	// 自动测试只打印网址：调度器没在运行时什么都不启动（不能在测试里真的起一个调度器和托盘）
	if (process.env.DISPATCHER_APP_PRINT_URL === '1') {
		console.log('APP_NOT_RUNNING');
		return;
	}
	const { openUrl } = await startDispatcher(cfg, fileLogger(cfg, false), { tray: true });
	openWindow(cfg, openUrl());
}

// 生成一个隐藏命令行窗口的启动脚本，再在桌面放一个快捷方式指向它
function cmdShortcut(): void {
	const vbs = path.join(CODE_ROOT, 'bin', 'launch.vbs');
	const cli = path.join(CODE_ROOT, 'src', 'cli.ts');
	const q = (s: string) => s.replace(/"/g, '""');
	const script = [
		"' 由 dispatch shortcut 生成：后台启动调度器（不显示命令行窗口）并打开面板",
		'Set sh = CreateObject("WScript.Shell")',
		`sh.CurrentDirectory = "${q(CODE_ROOT)}"`,
		`sh.Run """${q(process.execPath)}"" --disable-warning=ExperimentalWarning ""${q(cli)}"" app", 0, False`,
		'',
	].join('\r\n');
	// WSH 只有在 UTF-16 带 BOM 时才能正确读取中文路径
	fs.writeFileSync(vbs, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(script, 'utf16le')]));
	const icon = path.join(CODE_ROOT, 'ui', 'favicon.ico');
	const ps = [
		'[Console]::OutputEncoding = [Text.Encoding]::UTF8',
		'$desk = [Environment]::GetFolderPath("Desktop")',
		'$sc = (New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path $desk "AI 调度器.lnk"))',
		'$sc.TargetPath = Join-Path $env:SystemRoot "System32\\wscript.exe"',
		`$sc.Arguments = '"${vbs.replace(/'/g, "''")}"'`,
		`$sc.WorkingDirectory = '${CODE_ROOT.replace(/'/g, "''")}'`,
		`$sc.IconLocation = '${icon.replace(/'/g, "''")},0'`,
		'$sc.Description = "AI 任务调度器"',
		'$sc.Save()',
		'Write-Output (Join-Path $desk "AI 调度器.lnk")',
	].join('; ');
	const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', windowsHide: true });
	if (r.status !== 0) throw new Error(`创建快捷方式失败：${r.stderr || r.stdout}`);
	console.log(`已创建桌面快捷方式：${r.stdout.trim()}`);
}

async function cmdAction(a: Args, fn: (cfg: Config, store: Store, id: number) => Promise<string>): Promise<void> {
	const cfg = loadConfig();
	console.log(await fn(cfg, openStore(cfg), idArg(a)));
}

const HELP = `用法：dispatch <命令>

  app [--reopen]       启动调度器并打开面板窗口（已在运行时只打开窗口；--reopen = 不管窗口开没开，都用一次性网址再开一个，登录失效时用）
  shortcut             在桌面创建“AI 调度器”快捷方式
  init [--work-root D:\\AgentWork]  生成配置、创建工作区目录（默认放在程序所在盘的 AgentWork）
  notify-off / notify-on            撤销 / 恢复托盘新式通知的登记
  check                检查环境（不调用模型）
  demo                 创建并登记演示项目
  add --project P --title T (--spec S | --spec-file F) [--allow G]... [--readonly G]... [--agent dsh|claude|codex|gemini|agy-claude] [--max-attempts N] [--subagents N(DSH)] [--subagents-claude N] [--subagents-codex N] [--no-review] [--net-read] [--local-tools]
                       --no-review：这个任务不要 AI 复核（你自己复查）
                       --net-read：允许它联网查资料（只读：搜索、看网页；往电脑上下载安装不算）；--local-tools：允许用配置里登记的本机工具（REA、ComfyUI 等，不花钱）。都默认不开
                       --model M --effort E：这个任务单独用的模型和思考强度（不写 = 跟设置一样；DSH 没有强度；--agent auto 时不能写）
                       --escalate none|claude-api|agy-claude|codex|gemini|claude|default：没过时依次交给谁（可逗号连写，例如 claude-api,codex）；
                         none = 停下交给你；default（或不写）= 按设置里的升级顺序；claude-api = Claude 经 Agent SDK 按 API 计费；agy-claude = Antigravity 里的 Claude（用它单独的免费额度）
  list                 查看队列
  show <id>            查看任务详情、每轮结果和验收报告
  run [--once [--wait]] [--no-tray]  在当前窗口启动调度器和面板；--once 表示跑完当前队列就退出
                       同一时间只有一个调度器处理队列（工作目录里的 runner.lock）：已有 --once 在跑时，
                       --once 直接退出（退出码 2），加 --wait 则等它结束后接着跑；面板版在跑时 --once 交给它处理
  regate <id>          验收守卫要求人工检查（退出码 75）、你确认没问题后：只重跑验收，不交给 AI
  accept <id>          接受“待验收”的任务（保留分支，由你合并）
  reject <id> [--reason R | --reason-file F]  驳回；意见有多行时一定用 --reason-file（经 dispatch.cmd 传参，换行后的内容会丢）
  retry <id> [--fresh] [--agent A] [--model M] [--effort E]  重新排队；--fresh 丢弃原工作区从基线重来，--agent 换一个代理接手
                       换代理时原来单独选的模型和强度会清掉；--model default 改回跟设置一样
  cancel <id>
  merge <id>           把“待验收 / 已接受”的任务合并进项目（先在临时副本里合并并复检）
  unmerge <id>         撤销合并（新增反向提交，历史保留）
  clear [id...]        从看板清除已结束的任务（不给编号就清除全部已结束的；记录和分支保留）
  team new --project P --title T (--goal 文字 | --goal-file F) --leader 代理[:模型[:强度]] [--member 代理[:模型[:强度]]]...
           [--allow G]... [--approve-first] [--no-review] [--net-read] [--local-tools]   建工作组（不写 --member = 让组长在第一批方案里提议组员；
           --net-read / --local-tools：允许组长和组员联网查资料 / 用本机工具，默认不开，建组后不能改）
  team list / team show <组号>                            看工作组列表 / 一个组的座位、任务池、主干版本和最近 30 条组聊
  team approve|deny|done <组号> <申请号> [--note 话]      批 / 拒 / 标成“我自己处理了” 组员的权限申请（2 级的只有你能批）
           批准安装 / 下载要再加 --yes（不加只显示整条命令和在哪里运行，不批）
  team plan-approve <组号>                                批准组长的第一批活（建组时加了 --approve-first）
  team merge-main <组号> [--note 说明 | --note-file F]     你自己把工作组分支合进项目主干（先复检、打包备份、打标签；不受组长的上限限制）
  team rollback <组号> [--confirm]                       一键退回最近合进主干的一版（反向提交，不删提交；退回后验收没过要加 --confirm）
  team remerge <组号> <任务号>                            合进工作组分支时 git 出错停下的活：只重新合一次，不跑 AI
  team resume <组号>                                      暂停的组（例如退回后）继续
  team say <组号> <话> [--to leader|all|座位号] [--file F]  给工作组提要求（默认发给组长，会叫醒它；all = 全组，组长也收到一份）
  team pause <组号>                                       暂停：不派新活、不叫醒组长（正在做的这一轮照样做完）
  team wrap <组号>                                        收尾：不再派新活，等手上的做完
  team cancel <组号> [--why 原因] --yes                    取消整个组（没做完的活都取消，改动另存成 drop 分支；不加 --yes 只说明会怎样）
  team budget <组号> [--add-usd 2] [--add-tokens N]       看花了多少 / 加预算（到 100% 停派新活、120% 叫停全部；加了之后自动恢复）
  team cleanup <组号> --yes                               完成或取消了的组：把隔间、组长目录、DSH 会话文件夹放进回收站（分支、标签、备份不动；不加 --yes 只列出来）
  team drop-branches <组号> [--delete 名字,名字|all --yes]  列出 / 删组员没交的半成品分支（删之前先打 archive/team-<组号>/… 标签，能找回）
  audit [--task N | --team N]                             列出审计记录（A 号、哪件活、谁、档位、状态、大白话、命令前 120 字）。
           只能看，不能放行：放行 / 不行请在面板上点（命令行只带运行口令，规定不能放行）
  panel logout-all                                        让所有已经开着的面板窗口重新登录（清掉全部登录记录；只有你自己能运行）
           merge-main / rollback 由正在运行的调度器做，这里最多等 --wait 秒（默认 300）看结果`;

// 工作组（第 2b 步）：只写数据库；代跑命令、叫醒组长由正在运行的调度器做
// 退回前先说清楚会退回哪一版，并把这个版本号带给调度器：真正动手时最新的版本变了（中间又合了一版）就不退，免得退掉你没看过的那版
function rollbackVersion(store: Store, id: number, out: (v: unknown) => void): number | null {
	const t = rollbackTarget(store, id);
	if (!t) return null;
	out(`要退回的是 v${t.n}（主干会回到合 v${t.n} 之前的样子）`);
	return t.n;
}

async function cmdTeam(a: Args): Promise<void> {
	const cfg = loadConfig();
	const store = openStore(cfg);
	const sub = a._[1];
	// 组聊、申请里的文字是 AI 写的：打到终端前把看不见的控制字符换成看得见的编码（防止 AI 用终端控制符改写屏幕上显示的内容）
	const out = (v: unknown) => console.log(safeText(String(v)));
	const seat = (v: string) => {
		const [agent, model, effort] = v.split(':');
		return { agent: agent ?? '', model: model || null, effort: effort || null };
	};
	if (sub === 'new') {
		const goalFile = one(a, 'goal-file');
		const r = await newTeam(cfg, store, {
			project: one(a, 'project') ?? '',
			title: one(a, 'title') ?? '',
			goal: goalFile ? fs.readFileSync(goalFile, 'utf8').replace(/^\uFEFF/, '') : (one(a, 'goal') ?? ''),
			allow: many(a, 'allow'),
			leader: seat(one(a, 'leader') ?? ''),
			members: many(a, 'member').length ? many(a, 'member').map(seat) : undefined,
			approveFirst: one(a, 'approve-first') === 'true',
			review: one(a, 'no-review') === 'true' ? false : undefined,
			netRead: one(a, 'net-read') === 'true',
			localTools: one(a, 'local-tools') === 'true',
		});
		return out(r.message);
	}
	if (sub === 'list') {
		const rows = listTeamsView(store);
		if (!rows.length) return out('还没有工作组');
		for (const t of rows) out(`#${t.id} [${t.status}] ${t.title}（项目 ${t.project}，${t.seats} 个组员，${t.statusText}，完成 ${t.progress.done}/${t.progress.total} 件${t.needsYou ? `，${t.needsYou} 件等你处理` : ''}）`);
		return;
	}
	const id = Number(a._[2]);
	// 只有用户能做的事：调度器派出去的 AI（组长、组员）照着消息里的命令跑也不行（第 3b 步挑错：不然它能以用户身份合主干、绕过上限、退回）。
	// 这只是挡住“照着做”，不是安全边界：AI 能改环境变量的话还是挡不住，面板口令加固在第 4 步
	if (process.env[AI_WORKER_ENV] && USER_ONLY_TEAM_SUBS.includes(sub ?? '')) {
		out(`team ${sub} 只有用户自己能运行（这是调度器派出去的 AI 的环境）。组长要合主干用 node .hive/hive.mjs merge-main，别的事用 notify 告诉用户`);
		process.exitCode = 3;
		return;
	}
	if (sub === 'show') {
		const v = teamView(store, id, 0, cfg);
		out(`工作组 #${id}「${v.team.title}」：${v.statusText}（项目 ${v.team.project}，完成 ${v.progress.inTeam}/${v.progress.total} 件，进了主干 ${v.progress.inMain} 件）`);
		out(v.summary);
		out('座位：');
		for (const m of v.members) out(`  ${m.label} · ${m.modelText} · ${m.stateText}${m.current ? ` · 在做 #${m.current.id}「${m.current.title}」` : ''}${m.role === 'member' ? ` · 做完 ${m.done_count} 件（连续 ${m.streak}）` : ''}${m.quiet ? ' · ⚠ 10 分钟没报进展' : ''}`);
		out('任务池：');
		if (!v.items.length) out('  （还没有活）');
		for (const t of v.items) out(`  #${t.id}「${t.title}」${t.statusText} · ${t.seat}${t.waitFor.length ? ` · 等 ${t.waitFor.map((d) => `#${d}`).join('、')}` : ''}${t.inMain ? ' · 已进主干' : ''}`);
		if (v.releases.length) {
			out(`主干版本（${v.releaseNote}）：`);
			for (const r of v.releases) out(`  v${r.n} ${r.stateText}（${r.byText}要求，${r.tasks.length} 件活）${r.tagNames.length ? ` 标签 ${r.tagNames.join('、')}` : ''}${r.zip_path ? ` 备份 ${r.zip_path}` : ''}${r.error ? ` 说明：${r.error}` : ''}`);
		}
		if (v.details.length) out(`等你批的申请：\n${v.details.map(pendingText).join('\n')}`);
		if (v.plan) out(`组长的第一批活等你批准（${v.plan.items.length} 件）：team plan-approve ${id}`);
		const open = v.issueLog.filter((i) => i.state === 'open');
		if (open.length) {
			out('问题清单：');
			for (const i of open) out(`  [${i.ownerText}] ${i.kindText}：${i.title}`);
		}
		out('最近的组聊（最多 30 条）：');
		// 时间线可能很长：从头往后翻到最后一页，只打最后 30 条
		let all = v.messages;
		let next = v.next;
		let more = v.more;
		while (more) {
			const page = teamView(store, id, next, cfg);
			all = [...all, ...page.messages].slice(-30);
			next = page.next;
			more = page.more;
		}
		// 同一件事给你和给组长 / 全组各一条：只打给你的那条（第 5b 步，冒烟 K3；和面板时间线同一个规则）
		for (const m of hideDups(all).slice(-30)) out(`  ${m.plain}`);
		return;
	}
	if (sub === 'say') {
		const file = one(a, 'file');
		const text = file ? fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '') : a._.slice(3).join(' ');
		return out(sayToTeam(store, id, text, one(a, 'to') ?? 'leader').message);
	}
	if (sub === 'pause') return out(pauseTeam(store, id));
	if (sub === 'wrap') return out(wrapTeam(cfg, store, id).message);
	if (sub === 'cancel') {
		// 取消整个组不能撤回：先说清楚会怎样，加 --yes 才做
		if (one(a, 'yes') !== 'true') {
			out(`取消工作组 #${id}：没做完的活全部取消（在跑的这一轮会停下，隔间里做到一半的改动另存成 drop 分支，不丢），组长不再被叫醒，组不能再继续。已经合进主干的版本不动（之后照样能退回）。`);
			return out(`确定要取消就再运行一次并加 --yes：team cancel ${id} --yes [--why 原因]`);
		}
		return out(cancelTeam(cfg, store, id, one(a, 'why') ?? null));
	}
	if (sub === 'approve' || sub === 'deny' || sub === 'done') {
		const decision = sub === 'approve' ? 'grant' : sub;
		const msg = getMessage(store, Number(a._[3]));
		// 批准要代跑的命令：先把整条命令、在哪里运行、要注意的地方给你看；加了 --yes 才真的批
		if (decision === 'grant' && msg && msg.team_id === id && typeof msg.data?.cmd === 'string' && msg.data.cmd) {
			out(pendingText(pendingDetail(cfg, store, msg)));
			if (one(a, 'yes') !== 'true') return out(`确认要批准就再运行一次并加 --yes：team approve ${id} ${msg.id} --yes`);
		}
		return out(decideAsUser(cfg, store, id, Number(a._[3]), decision, one(a, 'note')));
	}
	// 第 5 步：加预算（只能加，不能减）
	if (sub === 'budget') {
		const usd = one(a, 'add-usd');
		const tok = one(a, 'add-tokens');
		if (!usd && !tok) {
			const v = teamView(store, id, 0, cfg);
			out(`工作组 #${id}：${v.budget.text}${v.budget.pct != null ? `（用了 ${v.budget.pct}%）` : ''}。${v.budget.note}`);
			// 第 5b 步（冒烟 K7）：按哪一头满了给命令（和面板按钮、通知一致）；没设预算的不用加
			if (v.budget.side == null) return;
			return out(`要加预算：${addCmdText(id, v.budget.side)}`);
		}
		return out(teamBudgetApi(store, id, { addUsd: usd ?? null, addTokens: tok ?? null }).message);
	}
	// 第 5 步：清理结束了的组的文件夹（进回收站）。不加 --yes 只说明会怎样
	if (sub === 'cleanup') {
		if (one(a, 'yes') !== 'true') {
			const v = teamView(store, id, 0, cfg);
			out(`清理工作组 #${id}：先把隔间里没提交的改动另存成 drop 分支，再把这些文件夹放进回收站（文件能从回收站找回，但找回来的隔间已经不是 git 副本；放不进回收站的不动），分支、标签、备份 zip、共享区都不动：`);
			for (const d of v.cleanupDirs) out(`  ${d}`);
			if (!v.cleanupDirs.length) out('  （没有要清理的文件夹）');
			if (!v.ended) out('这个组还没结束（只有完成或取消了的组能清理）');
			return out(`确定要清理就再运行一次并加 --yes：team cleanup ${id} --yes`);
		}
		return out((await teamCleanupApi(cfg, store, id, { confirm: true })).message);
	}
	// 第 5 步：列出 / 删 drop 分支（组员没交的半成品）。删要 --delete 分支名（逗号分隔或 all）加 --yes；删之前先打 archive 标签
	if (sub === 'drop-branches') {
		const team = getTeam(store, id);
		if (!team) return out(`没有工作组 #${id}`);
		const list = listDropBranches(cfg, team);
		const del = one(a, 'delete');
		if (!del || del === 'true') {
			if (!list.length) return out(`工作组 #${id} 没有 drop 分支`);
			out(`工作组 #${id} 的 drop 分支（组员没交的半成品）：`);
			for (const b of list) out(`  ${b}`);
			return out(`要删就运行：team drop-branches ${id} --delete 分支名[,分支名]（或 all） --yes（删之前会打 archive 标签，删了也能找回）`);
		}
		const names = del === 'all' ? list : del.split(',').map((x) => x.trim()).filter(Boolean);
		if (one(a, 'yes') !== 'true') {
			out(`要删这些 drop 分支（删之前各打一个 archive 标签）：${names.join('、') || '（没有）'}`);
			return out(`确定就再运行一次并加 --yes`);
		}
		return out((await teamDropsApi(cfg, store, id, { branches: names, confirm: true })).message);
	}
	if (sub === 'plan-approve') return out(await approveFirstBatch(cfg, store, id));
	if (sub === 'remerge') return out(remergeAsUser(store, id, Number(a._[3])));
	if (sub === 'resume') return out(resumeTeam(store, id));
	if (sub === 'merge-main' || sub === 'rollback') {
		const noteFile = one(a, 'note-file');
		const r =
			sub === 'merge-main'
				? requestMergeMain(store, id, noteFile ? fs.readFileSync(noteFile, 'utf8').replace(/^\uFEFF/, '') : (one(a, 'note') ?? null))
				: requestRollback(store, id, one(a, 'confirm') === 'true', rollbackVersion(store, id, out));
		out(r.message);
		// 等调度器做完（它在别的进程里）；没在运行就先返回，开着时会接着做
		const end = Date.now() + Number(one(a, 'wait') ?? 300) * 1000;
		for (;;) {
			const res = requestResult(store, r.id);
			if (res.done) {
				out(`${res.ok ? '✔' : '✘'} ${res.text ?? ''}`);
				if (res.report) out(res.report);
				if (!res.ok) process.exitCode = 1;
				return;
			}
			if (Date.now() > end) return out(`调度器还没做完（请求是消息 ${r.id}；调度器没在运行的话，开起来后会接着做）。之后用 team show ${id} 看结果`);
			await new Promise((ok) => setTimeout(ok, 1000));
		}
	}
	out(HELP);
}

// 第 5d 步（实现范围第 6 节）：dispatch audit 只列出，不提供 allow / deny（放行只认面板登录）
function cmdAudit(a: Args): void {
	const sub = a._[1];
	if (sub) {
		console.log(`dispatch audit 只能列出记录，没有“${sub}”这个用法：放行 / 不行请在面板上点（托盘“打开面板”）`);
		process.exitCode = 1;
		return;
	}
	const num = (k: string): number | undefined => {
		const v = one(a, k);
		if (v == null) return undefined;
		const n = Number(v);
		if (!Number.isInteger(n) || n <= 0) throw new Error(`--${k} 要写编号`);
		return n;
	};
	const store = openStore(loadConfig());
	const { records } = auditList(store, { task: num('task'), team: num('team'), limit: 200 });
	if (!records.length) return console.log('没有审计记录');
	// 命令原文是 AI 写的：打到终端前去掉控制字符（recordView 里已经过 safeText），只显示前 120 字
	for (const r of records) console.log(safeText([`A${r.id}  ${r.taskLabel}  ${r.who}  ${r.tierText}  ${r.stateText}${r.repeat > 1 ? `（${r.repeat} 次）` : ''}`, `      ${r.plain}`, `      ${oneLine(r.fullText, 120)}`].join('\n')));
	if (records.some((r) => r.state === 'waiting')) console.log('\n有命令在等放行：请在面板上点“放行”或“不行”（命令行不能放行）');
}

async function main(): Promise<void> {
	const a = parseArgs(process.argv.slice(2));
	switch (a._[0]) {
		case 'app':
			return cmdApp(one(a, 'reopen') === 'true');
		case 'shortcut':
			return cmdShortcut();
		case 'init':
			return cmdInit(a);
		case 'check':
			return cmdCheck();
		case 'demo':
			return cmdDemo();
		case 'add':
			return cmdAdd(a);
		case 'list':
			return cmdList();
		case 'show':
			return cmdShow(a);
		case 'accept':
			return cmdAction(a, acceptTask);
		case 'reject': {
			// 多行意见要用 --reason-file：经 bin\dispatch.cmd（批处理）传参时，参数里第一个换行之后的内容会被丢掉
			// （11-30 #18 三次驳回都只剩第一句，DeepSeek 只按第一句改）
			const reasonFile = one(a, 'reason-file');
			const reason = reasonFile ? fs.readFileSync(reasonFile, 'utf8').replace(/^\uFEFF/, '').trim() : one(a, 'reason');
			return cmdAction(a, (cfg, store, id) => rejectTask(cfg, store, id, reason));
		}
		case 'retry':
			return cmdAction(a, (cfg, store, id) => retryTask(cfg, store, id, { fresh: one(a, 'fresh') === 'true', agent: one(a, 'agent'), model: valueOpt(a, 'model', '模型名'), effort: valueOpt(a, 'effort', '思考强度') }));
		case 'cancel':
			return cmdAction(a, cancelTask);
		case 'regate':
			return cmdRegate(a);
		case 'merge':
			return cmdAction(a, async (cfg, store, id) => (await mergeTask(cfg, store, id)).message);
		case 'unmerge':
			return cmdAction(a, async (cfg, store, id) => (await undoMerge(cfg, store, id)).message);
		case 'clear': {
			const store = openStore(loadConfig());
			const ids = a._.slice(1).map(Number).filter(Number.isInteger);
			return console.log(archiveTasks(store, { ids: ids.length ? ids : undefined }));
		}
		case 'run':
			return cmdRun(a);
		case 'team':
			return cmdTeam(a);
		case 'audit':
			return cmdAudit(a);
		case 'panel': {
			// 让所有面板窗口重新登录（第 4 步修正结果第四节第 1 条）：清空登录记录。只有你自己能运行
			if (a._[1] !== 'logout-all') return console.log('用法：panel logout-all');
			if (process.env[AI_WORKER_ENV]) {
				console.log('panel logout-all 只有用户自己能运行（这是调度器派出去的 AI 的环境）');
				process.exitCode = 3;
				return;
			}
			const store = openStore(loadConfig());
			const n = logoutAllPanels(store);
			return console.log(`清掉了 ${n} 条面板登录记录：已经开着的面板窗口要重新登录（从托盘“打开面板”或桌面快捷方式打开就行）`);
		}
		case 'notify-off': {
			// 撤销托盘为新式通知登记的“AI 调度器”（只删 HKCU 下这一项），并记住不再登记；托盘改回旧式气泡通知
			const wr = loadConfig().workRoot;
			fs.writeFileSync(path.join(wr, 'notify-legacy'), '1');
			const r = spawnSync('reg', ['delete', 'HKCU\\Software\\Classes\\AppUserModelId\\AIDispatcher.Tray', '/f'], { encoding: 'utf8', windowsHide: true });
			return console.log(`${r.status === 0 ? '已删除通知登记' : '注册表里本来就没有这项登记'}；重启调度器后改用旧式通知。恢复用 notify-on`);
		}
		case 'notify-on':
			fs.rmSync(path.join(loadConfig().workRoot, 'notify-legacy'), { force: true });
			return console.log('重启调度器后改用新式通知（会重新登记“AI 调度器”）');
		default:
			console.log(HELP);
	}
}

main().catch((e) => {
	const msg = e instanceof Error ? e.message : String(e);
	console.error(`✘ ${msg}`);
	process.exitCode = 1;
	// 从快捷方式启动时没有命令行窗口，出错要弹窗告诉你，否则看起来像“双击没反应”
	if (process.argv[2] === 'app') {
		const text = `AI 调度器启动失败：\n${msg}`.replace(/'/g, "''");
		spawnSync('powershell', ['-NoProfile', '-Command', `Add-Type -AssemblyName PresentationFramework; [System.Windows.MessageBox]::Show('${text}', 'AI 调度器') | Out-Null`], { windowsHide: true });
	}
});
