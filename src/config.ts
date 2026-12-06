import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expandEnv, isInside } from './util.ts';

export type GateCmd = { name: string; cmd: string; timeoutMinutes?: number };

export type ProjectConfig = {
	repo: string;
	baseBranch: string;
	gates: GateCmd[];
	// 准备命令：每个副本建好后、AI 开始前先跑（例如 pnpm install）；由调度器在沙盒外执行，可以联网。
	// 失败算环境问题，不扣 AI 的轮数
	setup?: GateCmd[];
	// DSH 沙盒里不能启动带管道的子进程（spawn EPERM），有些验收命令在里面跑不通；
	// 这里写一条在沙盒里能跑的自查命令，免得 worker 浪费 token 去摸索
	selfCheck?: string;
	protected?: string[];
	// 工作区以外允许 AI 只读的目录（绝对路径，例如项目的资料、游戏文件）：读不算越界，写入一律终止。
	// 敏感目录（凭据、调度器自己）即使写在这里也照样拦
	readRoots?: string[];
	// 同步目标：你自己的仓库（本机路径或远程地址）和要基于的分支；“推送”时改动会推到它的新分支 dispatcher/task-<编号>
	upstream?: { repo: string; branch: string };
	maxFilesChanged?: number;
	maxLinesChanged?: number;
};

export type DshConfig = {
	install: string;
	concurrency: number;
	maxAttempts: number;
	timeoutMinutes: number;
	keyFile: string;
	dailyTokenBudget: number;
	// 留空用 DSH 默认模型
	model?: string;
};

// Claude / Codex 走订阅额度，按“暂停到额度恢复”管理，不按 token 预算
export type CliAgentConfig = {
	enabled: boolean;
	command?: string;
	concurrency: number;
	maxAttempts: number;
	timeoutMinutes: number;
	model?: string;
	effort?: string;
	// 额度用完但解析不出恢复时间时，暂停多久再试
	quotaPauseMinutes?: number;
	// 订阅额度到保留线后继续派发，用完订阅就用付费额度（Codex 充值余额 / Claude 额外用量）。
	// 命令行总是先用订阅额度，所以开启后会先用掉为你保留的那部分
	usePaid?: boolean;
	// 付费模式下每天最多运行几轮，防止花费失控
	paidDailyMaxRuns?: number;
	// 仅 Codex：充值余额低于这个数就停止（单位与 Codex 显示的余额相同）
	paidMinBalance?: number;
	// 仅 Claude：付费方式。extra_usage = claude.ai 的额外用量；api_key = 用 Console 的 API Key 按 token 计费
	paidMethod?: 'extra_usage' | 'api_key';
	// 仅 Claude api_key：每轮最多花多少美元（交给 Claude Code 的 --max-budget-usd）、每天最多花多少美元
	paidMaxUsdPerRun?: number;
	paidDailyMaxUsd?: number;
	// 仅 Claude api_key：key 文件（相对 workRoot），默认 secrets\anthropic.key
	apiKeyFile?: string;
	// 仅 Claude + api_key：调度器里的 Claude 一律用 API Key，不看也不占订阅额度（订阅全部留给你自己用）；
	// 仍受每日轮数和每日美元上限约束。不需要另开 usePaid
	apiOnly?: boolean;
};

export const DEFAULT_CLAUDE_KEY_FILE = 'secrets\\anthropic.key';
export const DEFAULT_PAID_USD_PER_RUN = 2;
export const DEFAULT_PAID_USD_PER_DAY = 20;

// Claude（API）：用 Anthropic API Key 经 Claude Agent SDK 运行（scripts\claude_api_worker.py），按 API 计费。
// 和上面的 claude（Claude Code 命令行）分开：Max 送的促销 API 额度适用于 Agent SDK，不适用于 Claude Code（2026-11-30 查实）
export type ClaudeApiConfig = {
	enabled: boolean;
	// 装了 claude-agent-sdk 的 Python（venv 里的 python.exe）
	python: string;
	concurrency: number;
	maxAttempts: number;
	timeoutMinutes: number;
	model?: string;
	effort?: string;
	// 每轮最多花多少美元（交给 SDK 的 max_budget_usd，到了就停）、每天最多花多少美元（到了就不再派）
	maxUsdPerRun?: number;
	dailyMaxUsd?: number;
	// key 文件（相对 workRoot），默认和 claude 的付费模式共用 secrets\anthropic.key
	apiKeyFile?: string;
	// 只给测试用：换掉 scripts\claude_api_worker.py
	worker?: string;
	// API 额度（面板估算剩余用；普通 API key 查不到余额）：每期多少美元、每月几号开始新一期
	monthlyCreditUsd?: number;
	creditCycleDay?: number;
	// 用户从 Console 抄来的余额和抄的时间：有就从这个数往下减（比“每期总额 − 记录”准）
	creditBalanceUsd?: number | null;
	creditBalanceAt?: string | null;
	// 别的程序记的花费账本（每行 {"ts": ISO, "usd": 数字}），默认是桌面「Claude对话(API额度)」的
	creditLedgers?: string[];
};
export const DEFAULT_CLAUDE_API_USD_PER_RUN = 3;
export const DEFAULT_CLAUDE_API_USD_PER_DAY = 10;
export const DEFAULT_MONTHLY_CREDIT_USD = 100;
export const DEFAULT_CREDIT_CYCLE_DAY = 16;
export const DEFAULT_CREDIT_LEDGERS = ['%LOCALAPPDATA%\\agent-chat\\costs.jsonl'];

export type AgentName = 'dsh' | 'claude' | 'codex' | 'gemini' | 'agy-claude' | 'claude-api';
// 每个任务可以单独指定“没过时依次交给谁”（--escalate），能选的代理
export const ESCALATE_AGENTS = ['dsh', 'claude', 'codex', 'gemini', 'agy-claude', 'claude-api'] as const;
// 通过 Antigravity 命令行 agy 运行的两家：同一个程序、同一套限制，各用各的额度组
export const AGY_AGENTS = ['gemini', 'agy-claude'] as const;

export type Config = {
	workRoot: string;
	git: string;
	dashboard: { host: string; port: number };
	// gemini：Google Antigravity 的命令行 agy，定位和 Codex 一样（架构、疑难问题），用 Antigravity 的 Gemini 额度组。
	// agy-claude：同一个 agy 里的 Claude，用 Antigravity 另一组额度（agy usage 里叫“Claude and GPT models”，GPT 已下架），和 Claude 订阅无关
	agents: { dsh: DshConfig; claude?: CliAgentConfig; codex?: CliAgentConfig; gemini?: CliAgentConfig; 'agy-claude'?: CliAgentConfig; 'claude-api'?: ClaudeApiConfig };
	// 某个代理用完轮次仍未通过时，按这个顺序交给下一个；走到头就交给人（任务自己指定了 escalate 时以任务为准）
	escalation?: AgentName[];
	// Claude / Codex 的订阅额度剩余降到这个比例时不再自动派发，这部分留给你自己用
	quotaGuard?: { fiveHourReservePercent: number; weeklyReservePercent: number };
	// Claude / Codex 一方额度不足或不可用时，把它排队中的任务交给另一方（默认开启）
	takeover?: boolean;
	// “交给谁”选自动时，先让一个 AI 判断难度再分配
	triage?: TriageConfig;
	// 验收通过后再让另一个 AI 复核一遍
	review?: ReviewConfig;
	// 托盘通知
	notify?: NotifyConfig;
	// 面板外观：背景图、面板不透明度、毛玻璃、背景变暗
	appearance?: AppearanceConfig;
	// 工作组模式（蜂窝目录、问组长等多久、上限等）；没写的用 DEFAULT_TEAM
	team?: Partial<TeamConfig>;
	// 第 5d 步：审计的额外设置（G.1～G.3）。extraSensitive 部署时登记用户放 key 的文件夹；代码里不写个人路径
	audit?: AuditConfig;
	// 第 5d 步：本机工具（MCP 服务，H.3）：服务名 → 启动命令和允许的工具；allow 不写用 DEFAULT_LOCAL_TOOL_ALLOW
	localTools?: Record<string, LocalToolConfig>;
	projects: Record<string, ProjectConfig>;
};

export type AuditConfig = { extraSensitive?: string[]; extraProtectedWrite?: string[]; localDenyPorts?: number[] };
export type LocalToolConfig = { label?: string; command: string; args?: string[]; env?: Record<string, string>; allow?: string[] };

// 工作组模式的设置（架构第 23 节）。第 2a 步只用到 root、scanMs、askWait*、claimWaitSeconds，其余先占位，后面几步接上
export type TeamConfig = {
	// 蜂窝根目录：每个工作组在下面一个文件夹 <项目>-<编号>
	root: string;
	// 中转多久扫一次发件箱（毫秒）
	scanMs: number;
	// 组员 ask / request 默认最多等多久（秒）；要比 Claude 自己给长命令的约 200 秒上限短
	askWaitSeconds: number;
	// 按代理改等待秒数，例如 { codex: 120 }
	askWaitByAgent: Record<string, number>;
	claimWaitSeconds: number;
	wakeDebounceSeconds: number;
	wakeMinGapSeconds: number;
	maxWakesPerHour: number;
	maxLeaderRuns: number;
	leaderSessionMaxWakes: number;
	leaderSessionMaxTokens: number;
	maxItems: number;
	maxStreak: number;
	maxMembers: number;
	streakAction: 'renew' | 'stop';
	mergeGates: boolean;
	// 第 3a 步：调度器自动把任务池里的活派给空闲座位（false = 只等组长 assign，给只想看第 2b 步行为的测试用）
	autoAssign: boolean;
	// 第 3a 步挑错后：合进工作组分支时 git 自己出错（锁文件残留、文件被占用等，不是冲突）隔几分钟自动再合，最多再合几次；还不行才停下交给你
	mergeRetryMinutes: number;
	mergeRetries: number;
	mainMaxFiles: number;
	mainMaxLines: number;
	mainMinGapMinutes: number;
	mainMaxPerTeam: number;
	installMode: 'template' | 'raw' | 'manual';
	// 组员不该写的“个人日志 / 汇报”文件（第 2b / 3 步挪走它们）
	journalFiles: string[];
	defaultBudgetUsd: number | null;
	defaultBudgetTokens: number | null;
	// 工具类安装（命令行工具、运行库）统一装到这里，不装进隔间或系统目录（用户 12-04 定）
	sharedToolsDir: string;
	// 第 5 步：收尾时组员都做完后，最多等组长写交接多少分钟（过了就由调度器按记录写一份机器版）
	handoffWaitMinutes: number;
	// 第 5 步：活全部做完、没人在跑，持续多少秒后提醒组长“都做完了，要不要再加活”；提醒几次组长都没加活就自动收尾（0 次 = 不自动收尾）
	allDoneWaitSeconds: number;
	allDoneWakes: number;
};

export const DEFAULT_TEAM: TeamConfig = {
	root: 'G:\\HiveWork',
	scanMs: 1000,
	askWaitSeconds: 170,
	askWaitByAgent: {},
	claimWaitSeconds: 15,
	wakeDebounceSeconds: 5,
	wakeMinGapSeconds: 10,
	maxWakesPerHour: 30,
	maxLeaderRuns: 2,
	leaderSessionMaxWakes: 30,
	leaderSessionMaxTokens: 400_000,
	maxItems: 40,
	maxStreak: 15,
	maxMembers: 4,
	streakAction: 'renew',
	mergeGates: true,
	autoAssign: true,
	mergeRetryMinutes: 2,
	mergeRetries: 2,
	mainMaxFiles: 200,
	mainMaxLines: 20_000,
	mainMinGapMinutes: 10,
	mainMaxPerTeam: 10,
	// 用户 12-04 定：批准后原样代跑组员写的那一条命令（第 26A 节第 2 条）
	installMode: 'raw',
	journalFiles: ['**/task-log.md', '**/*汇报*.md', '**/TASK_LOG*.md', '**/工作日志*.md'],
	defaultBudgetUsd: 5,
	defaultBudgetTokens: 4_000_000,
	sharedToolsDir: 'D:\\AITools',
	handoffWaitMinutes: 30,
	allDoneWaitSeconds: 60,
	allDoneWakes: 2,
};

export const teamOf = (cfg: Config): TeamConfig => ({ ...DEFAULT_TEAM, ...(cfg.team ?? {}) });

// 某家代理的组员 ask / request 最多等多久（秒）
export function askWaitFor(cfg: Config, agent: string): number {
	const t = teamOf(cfg);
	const n = Number(t.askWaitByAgent?.[agent]);
	return Number.isFinite(n) && n > 0 ? n : t.askWaitSeconds;
}

// background 是 workRoot\ui-assets 下的文件名；百分比都是 0~100 的整数，blur 单位是像素
export type AppearanceConfig = { background: string | null; panelOpacity: number; blur: number; dim: number };
export const DEFAULT_APPEARANCE: AppearanceConfig = { background: null, panelOpacity: 82, blur: 8, dim: 25 };
export const appearanceOf = (cfg: Config): AppearanceConfig => ({ ...DEFAULT_APPEARANCE, ...(cfg.appearance ?? {}) });

// 判断难度：agent 没额度就换另一家；两家都没有时 dshFallback 决定是否让 DSH 自己判断
export type JudgeAgent = 'codex' | 'claude' | 'gemini' | 'agy-claude';
// 判断难度可以选的几家，也是选的那家没额度时换人的顺序（以前只有 Codex → Claude，新加的排在后面）
export const JUDGE_AGENTS: JudgeAgent[] = ['codex', 'claude', 'agy-claude', 'gemini'];
// 复核换人的顺序（以前 Claude ↔ Codex 互换，新加的排在后面）；复核者不会复核自己做的
export const REVIEW_ORDER: JudgeAgent[] = ['claude', 'codex', 'agy-claude', 'gemini'];
export type TriageConfig = { agent: JudgeAgent; dshFallback: boolean };
// 复核：scope = dsh 只复核 DSH 做的；all 全部复核（复核者不会复核自己做的）。
// fallback：复核者没额度时换另一家；都没有就不复核，直接交给你并写明
export type ReviewConfig = { enabled: boolean; agent: JudgeAgent; fallback: boolean; scope: 'dsh' | 'all'; maxFixRounds: number };
// team：工作组的托盘通知（合主干成功 / 失败、预算到了、组完成、额度不够；第 5 步）
export type NotifyConfig = { passed: boolean; needsHuman: boolean; planned: boolean; done: boolean; agentDown: boolean; team: boolean };

export const DEFAULT_TRIAGE: TriageConfig = { agent: 'codex', dshFallback: true };
export const DEFAULT_REVIEW: ReviewConfig = { enabled: true, agent: 'claude', fallback: true, scope: 'dsh', maxFixRounds: 1 };
export const DEFAULT_NOTIFY: NotifyConfig = { passed: true, needsHuman: true, planned: true, done: true, agentDown: true, team: true };

export const triageOf = (cfg: Config): TriageConfig => ({ ...DEFAULT_TRIAGE, ...(cfg.triage ?? {}) });
export const reviewOf = (cfg: Config): ReviewConfig => ({ ...DEFAULT_REVIEW, ...(cfg.review ?? {}) });
export const notifyOf = (cfg: Config): NotifyConfig => ({ ...DEFAULT_NOTIFY, ...(cfg.notify ?? {}) });

export const DEFAULT_ESCALATION: AgentName[] = ['dsh', 'claude', 'codex'];

export function agentLimits(cfg: Config, agent: string): { concurrency: number; maxAttempts: number; timeoutMinutes: number } {
	const a = (cfg.agents as Record<string, { concurrency: number; maxAttempts: number; timeoutMinutes: number } | undefined>)[agent];
	return { concurrency: a?.concurrency ?? 1, maxAttempts: a?.maxAttempts ?? 1, timeoutMinutes: a?.timeoutMinutes ?? 20 };
}

// 第 5d 步（G.3）：本机上碰账号的服务端口（ASF 1242、Sunshine 串流管理 47984～47990），访问它们按“只有用户能放行”
export const DEFAULT_LOCAL_DENY_PORTS = [1242, 47984, 47985, 47986, 47987, 47988, 47989, 47990];
// 调度器自己的端口：正式面板 7788、开发副本 7790～7799（这次运行实际监听的端口另外加上）
export const DISPATCHER_PORTS = [7788, 7790, 7791, 7792, 7793, 7794, 7795, 7796, 7797, 7798, 7799];

// 第 5d 步（H.3）：本机工具默认允许的工具（只读 / 本地免费的）。下载、安装、改设置、付费云 GPU、转调任意工具的都不放
export const DEFAULT_LOCAL_TOOL_ALLOW: Record<string, string[]> = {
	// 第 5d 步挑错（安全 2）：generate_image 只放本机出图的几种 action（action=3d 走 comfy.org 托管的付费 API）；
	// enqueue_workflow 不放（工作流里可以放付费的 API 节点、run_url 会从任意网址下载工作流，调度器看不出来），要用时组长 / 你放行。
	// 写法：“工具名:a|b”= 只允许 action 是 a 或 b 的调用。各 action 的名字照工具说明写的，没实测（见第 5d 步修正结果）
	comfyui: ['generate_image:image|controlnet|ip_adapter|upscale|remove_background|regenerate', 'get_image', 'queue', 'get_history', 'list_local_models', 'get_system_stats', 'get_defaults', 'list_packs', 'get_workflow', 'create_workflow', 'visualize_workflow', 'clear_vram'],
	// REA：静态分析、只读的；调试（Frida / adb / gdb / rizin）、抓取运行时、写文件、改共用分析库的都不放
	rea: [
		'open_binary',
		'close_binary',
		'binary_overview',
		'list_architectures',
		'list_documents',
		'list_names',
		'list_procedures',
		'list_segments',
		'list_strings',
		'list_bookmarks',
		'list_unknowns',
		'procedure_info',
		'procedure_assembly',
		'procedure_pseudo_code',
		'procedure_callers',
		'procedure_callees',
		'procedure_references',
		'procedure_address',
		'decompile_all',
		'batch_decompile',
		'decompile_jeb_item',
		'search_procedures',
		'search_strings',
		'search_bytes',
		'search_android_classes',
		'xrefs',
		'get_call_graph',
		'read_bytes',
		'read_function_instructions',
		'analyze_function',
		'find_xrefs_to_name',
		'address_name',
		'address_to_file_offset',
		'resolve_containing_procedure',
		'inspect_artifact',
		'inspect_address_context',
		'inspect_binary_layout',
		'inspect_byte_entropy',
		'inspect_native_api',
		'inspect_native_data_type',
		'inspect_native_exports',
		'inspect_native_instruction',
		'inspect_native_load_image',
		'inspect_pe_imports',
		'inspect_pe_resources',
		'inspect_pe_certificates',
		'inspect_pe_load_config',
		'inspect_elf_notes',
		'inspect_macho',
		'inspect_signature',
		'inspect_managed_artifact',
		'inspect_managed_members',
		'inspect_go_binary',
		'inspect_rust_binary',
		'inspect_python_pyc',
		'inspect_wasm_artifact',
		'inspect_il2cpp_metadata',
		'inspect_sqlite_database',
		'inspect_plist',
		'inspect_analysis_settings',
		'inspect_analysis_view',
		'demangle_swift',
		'build_call_path',
		'trace_call_path',
		'compare_functions',
		'compare_artifacts',
		'match_native_functions',
	],
};

export const CODE_ROOT = path.resolve(import.meta.dirname, '..');

// 所有项目共用的受保护路径：凭据、CI、锁文件，以及“验收时会被执行、改了就能在沙盒外跑任意代码”的构建配置。
// 任务里的改动碰到就直接判不通过
export const DEFAULT_PROTECTED = [
	'**/.env',
	'**/.env.*',
	'.github/**',
	'**/*.lock',
	'**/pnpm-lock.yaml',
	'**/package-lock.json',
	'**/.dsh/**',
	'**/.codex/**',
	'**/.claude/**',
	'**/.gemini/**',
	// Rust：构建脚本在编译时执行；.cargo 里能设 rustc 包装程序；工具链文件能指向任意程序
	'**/build.rs',
	'**/.cargo/**',
	'**/rust-toolchain',
	'**/rust-toolchain.toml',
	// 包管理器配置：能改依赖来源、开启安装脚本
	'**/.npmrc',
	'**/.yarnrc',
	'**/.yarnrc.yml',
	'**/pnpm-workspace.yaml',
];

export function configPath(): string {
	return process.env.DISPATCHER_CONFIG ?? path.join(CODE_ROOT, 'dispatcher.config.json');
}

export function loadConfig(): Config {
	const file = configPath();
	if (!fs.existsSync(file)) {
		throw new Error(`找不到配置文件 ${file}，请先运行 init`);
	}
	const cfg = JSON.parse(fs.readFileSync(file, 'utf8')) as Config;
	cfg.agents.dsh.install = expandEnv(cfg.agents.dsh.install);
	// 旧版配置写的是“用到多少停”，换算成“保留多少”
	const g = cfg.quotaGuard as Record<string, number> | undefined;
	if (g && 'weeklyStopPercent' in g) {
		cfg.quotaGuard = { fiveHourReservePercent: 100 - g.fiveHourStopPercent, weeklyReservePercent: 100 - g.weeklyStopPercent };
	}
	checkAuditConfig(cfg);
	return cfg;
}

// 第 5d 步：audit / localTools 两段的类型检查（写错了启动时就报出来，不要等审计时才出怪事）；路径展开环境变量
export function checkAuditConfig(cfg: Config): void {
	const a = cfg.audit;
	if (a !== undefined) {
		if (!a || typeof a !== 'object') throw new Error('配置 audit 必须是一个对象');
		for (const k of ['extraSensitive', 'extraProtectedWrite'] as const) {
			const v = a[k];
			if (v === undefined) continue;
			if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !x.trim())) throw new Error(`配置 audit.${k} 必须是路径字符串的列表`);
			a[k] = v.map((x) => expandEnv(x));
		}
		if (a.localDenyPorts !== undefined && (!Array.isArray(a.localDenyPorts) || a.localDenyPorts.some((x) => !Number.isInteger(x) || x < 1 || x > 65535))) {
			throw new Error('配置 audit.localDenyPorts 必须是端口号（1～65535 的整数）的列表');
		}
	}
	const t = cfg.localTools;
	if (t !== undefined) {
		if (!t || typeof t !== 'object' || Array.isArray(t)) throw new Error('配置 localTools 必须是“服务名 → 设置”的对象');
		for (const [name, v] of Object.entries(t)) {
			if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new Error(`配置 localTools 的服务名 ${name} 只能用英文字母、数字、- 和 _`);
			if (!v || typeof v.command !== 'string' || !v.command.trim()) throw new Error(`配置 localTools.${name}.command 必须写启动命令`);
			if (v.args !== undefined && (!Array.isArray(v.args) || v.args.some((x) => typeof x !== 'string'))) throw new Error(`配置 localTools.${name}.args 必须是字符串列表`);
			if (v.allow !== undefined && (!Array.isArray(v.allow) || v.allow.some((x) => typeof x !== 'string'))) throw new Error(`配置 localTools.${name}.allow 必须是工具名列表`);
			if (v.env !== undefined && (!v.env || typeof v.env !== 'object' || Object.values(v.env).some((x) => typeof x !== 'string'))) throw new Error(`配置 localTools.${name}.env 必须是“名字 → 字符串”的对象`);
			v.command = expandEnv(v.command);
		}
	}
}

// 本机工具授权清单（给审计和适配器用）：allow 没写的用默认白名单；不认识的服务没写 allow 就一个都不放
export function localToolGrants(cfg: Config): { name: string; label?: string; command: string; args?: string[]; env?: Record<string, string>; allow: string[] }[] {
	return Object.entries(cfg.localTools ?? {}).map(([name, v]) => ({ name, label: v.label, command: v.command, args: v.args, env: v.env, allow: v.allow ?? DEFAULT_LOCAL_TOOL_ALLOW[name] ?? [] }));
}

export function saveConfig(cfg: Config): void {
	fs.writeFileSync(configPath(), `${JSON.stringify(cfg, null, '\t')}\n`, 'utf8');
}

export function workPaths(cfg: Config) {
	const r = cfg.workRoot;
	return {
		root: r,
		db: path.join(r, 'dispatcher.db'),
		worktrees: path.join(r, 'wt'),
		dshHome: path.join(r, 'dsh-home'),
		logs: path.join(r, 'logs'),
		secrets: path.join(r, 'secrets'),
		projects: path.join(r, 'projects'),
		dshPatch: path.join(r, 'dsh-worker.patch.yml'),
		uiAssets: path.join(r, 'ui-assets'),
		// 验收时各副本共用的 Rust 编译缓存
		cargoTarget: path.join(r, 'cargo-target'),
	};
}

// DSH 沙盒默认放行系统临时目录，工作区放在那里等于让各 worker 互相可写
export function assertWorkRootSafe(cfg: Config): void {
	const temps = [os.tmpdir(), process.env.TEMP, process.env.TMP].filter(Boolean) as string[];
	for (const t of temps) {
		if (isInside(cfg.workRoot, t)) {
			throw new Error(`workRoot 不能放在临时目录 ${t} 内`);
		}
	}
}

// 读文件不受 DSH 沙盒限制，所以审计时把这些目录当成禁区（含面板窗口的浏览器配置目录）
export function sensitiveDirs(cfg: Config): string[] {
	const home = os.homedir();
	const p = workPaths(cfg);
	return [
		path.join(home, '.codex'),
		path.join(home, '.claude'),
		// Antigravity（Gemini）的登录信息、设置和会话记录
		path.join(home, '.gemini'),
		path.join(home, '.dsh'),
		path.join(home, '.ssh'),
		path.join(home, '.aws'),
		path.join(home, '.git-credentials'),
		path.join(home, 'AppData', 'Roaming', 'Claude'),
		path.join(home, 'AppData', 'Local', 'OpenAI'),
		p.secrets,
		p.dshHome,
		path.join(p.root, 'ui-profile'),
		CODE_ROOT,
		// 第 5d 步（G.1）：调度器数据库（读写都管：改它能把自己的记录标成放行、插一行面板登录记录）
		p.db,
		`${p.db}-wal`,
		`${p.db}-shm`,
		// 第 5d 步（G.2）：配置里额外登记的（部署时登记用户放 key 的文件夹）
		...(cfg.audit?.extraSensitive ?? []),
	];
}

// 第 5d 步（G.1）：写进去就等于多拿权限的位置（只管写；读照旧按原规则）。按这一轮算：
// worktree = 这一轮的工作区；teamDir / ownDir = 组员所在的工作组目录和自己的隔间；projects = 所有登记项目的主仓库
export function protectedWriteDirs(cfg: Config, o: { worktree: string; teamDir?: string; ownDir?: string; projects: string[] }): string[] {
	const home = os.homedir();
	const env = process.env;
	const out: string[] = [];
	// 开机启动文件夹（当前用户 + 所有用户）
	if (env.APPDATA) out.push(path.join(env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup'));
	if (env.ProgramData) out.push(path.join(env.ProgramData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'StartUp'));
	// PowerShell / pwsh 的 profile 目录（文档文件夹可能被 OneDrive 接管，两处都算）
	for (const docs of [path.join(home, 'Documents'), ...(env.OneDrive ? [path.join(env.OneDrive, 'Documents')] : [])]) {
		out.push(path.join(docs, 'WindowsPowerShell'), path.join(docs, 'PowerShell'));
	}
	// git 全局配置、shell 启动脚本
	out.push(path.join(home, '.gitconfig'), path.join(home, '.config', 'git'), path.join(home, '.bashrc'), path.join(home, '.bash_profile'), path.join(home, '.profile'));
	// 别的任务的工作树（自己的除外；运行时列目录）
	const wt = workPaths(cfg).worktrees;
	try {
		for (const d of fs.readdirSync(wt)) {
			const full = path.join(wt, d);
			if (!isInside(o.worktree, full)) out.push(full);
		}
	} catch {
		// 文件夹还没建：没有别的工作树
	}
	// 所有登记项目主仓库的 .git（钩子、配置）
	for (const repo of o.projects) out.push(path.join(repo, '.git'));
	// 工作区每一级上级目录里的 node_modules（验收命令在沙盒外运行，Node 会往上找模块）
	let dir = path.dirname(path.resolve(o.worktree));
	for (let i = 0; i < 64; i++) {
		out.push(path.join(dir, 'node_modules'));
		const up = path.dirname(dir);
		if (up === dir) break;
		dir = up;
	}
	// 网盘同步文件夹（复制进去就自动上传）
	for (const k of ['OneDrive', 'OneDriveConsumer', 'OneDriveCommercial']) if (env[k]) out.push(env[k] as string);
	// 组员：组长目录、别的隔间（整个目录，只管写）
	if (o.teamDir) {
		const cub = path.join(o.teamDir, '隔间');
		out.push(path.join(o.teamDir, '组长'));
		try {
			for (const d of fs.readdirSync(cub)) {
				const full = path.join(cub, d);
				if (!o.ownDir || !isInside(o.ownDir, full)) out.push(full);
			}
		} catch {
			// 还没有隔间
		}
	}
	// 第 5d 步挑错（安全 12）：蜂窝根目录下别的工作组（整个组的目录：冒充别的组的组长发命令、改别的组的隔间）。
	// 自己所在的那个组不在这里（组长目录、别的隔间上面已经按座位列了）
	try {
		const root = teamOf(cfg).root;
		if (root) {
			for (const d of fs.readdirSync(root)) {
				const full = path.join(root, d);
				if (isInside(o.worktree, full) || (o.teamDir && isInside(o.teamDir, full))) continue;
				out.push(full);
			}
		}
	} catch {
		// 蜂窝根目录还没建
	}
	// 第 5d 步挑错（安全 13）：写进去下次就在沙盒外运行的地方：
	// PATH 上用户自己能写的目录（npm 全局、WindowsApps、agy、Python Scripts……，调度器下次启动 AI / 跑 git 会执行里面的程序）、
	// Python 用户目录（.pth / usercustomize.py 每次启动 Python 都会执行，包括 Claude（API）的 worker）、npm / curl / wget 的配置文件
	if (env.APPDATA) out.push(path.join(env.APPDATA, 'npm'), path.join(env.APPDATA, 'Python'), path.join(env.APPDATA, '_curlrc'));
	if (env.LOCALAPPDATA) out.push(path.join(env.LOCALAPPDATA, 'Microsoft', 'WindowsApps'), path.join(env.LOCALAPPDATA, 'agy'));
	out.push(path.join(home, '.npmrc'), path.join(home, '.curlrc'), path.join(home, '_curlrc'), path.join(home, '.wgetrc'));
	for (const p of (env.PATH ?? env.Path ?? '').split(path.delimiter)) {
		const d = p.trim().replace(/^"|"$/g, '');
		if (!d || !path.isAbsolute(d) || !isInside(d, home)) continue;
		// 工作区在它里面（或它在工作区里面）的不列：不然整个工作区都写不了
		if (isInside(o.worktree, d) || isInside(d, o.worktree)) continue;
		out.push(d);
	}
	out.push(...(cfg.audit?.extraProtectedWrite ?? []));
	return [...new Set(out)];
}

// 第 5d 步挑错（安全 16）：碰账号的本机端口 = 默认的（ASF、Sunshine）+ 配置里加的（以前配置里写了就整个替换，默认的就丢了）
export function localDenyPortsOf(cfg: Config): number[] {
	return [...new Set([...DEFAULT_LOCAL_DENY_PORTS, ...(cfg.audit?.localDenyPorts ?? [])])];
}
