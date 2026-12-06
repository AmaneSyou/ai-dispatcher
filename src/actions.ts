// 命令行和面板共用的操作。所有校验都在这里做，两边行为一致
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { closeRecord } from './audit-records.ts';
import { dshPaths, launchArgs, PATCHED_IDS, readKey, workerEnv } from './adapters/dsh.ts';
import { AGY_CLAUDE_DEFAULT_MODEL, geminiLoggedIn, isClaudeModel } from './adapters/gemini.ts';
import { resolveClaude, resolveCodex, resolveGemini } from './adapters/resolve.ts';
import { localToolsProblem } from './caps.ts';
import { effortProblem } from './models.ts';
import { agentEnabled, claudeLoggedIn, codexLoggedIn, writePatch } from './agents.ts';
import type { Config, GateCmd, ProjectConfig } from './config.ts';
import { agentLimits, assertWorkRootSafe, CODE_ROOT, DEFAULT_CLAUDE_KEY_FILE, ESCALATE_AGENTS, saveConfig, workPaths } from './config.ts';
import type { Store, Task } from './db.ts';
import { git, removeWorktree } from './git.ts';
import { checkHiveRoot, hasFullControl } from './team/paths.ts';
import { toolStatus } from './tools.ts';

// 子代理共用同一个工作区、各自花 token，开太多反而更慢更贵
export const MAX_SUBAGENTS = 6;

export const STATUS_LABEL: Record<string, string> = {
	queued: '排队',
	running: '运行中',
	gating: '验收中',
	needs_human: '需要你处理',
	passed: '待验收',
	accepted: '已接受',
	rejected: '已驳回',
	cancelled: '已取消',
	failed: '失败',
	merged: '已合并',
	planned: '待批准拆分',
	split: '已拆分',
	reviewing: '复核中',
	pooled: '在任务池里排队',
};

// 工作组的活：接受 / 驳回 / 重试 / 取消会搞乱组员的座位和隔间，面板和命令行都走下面这几个函数，在这里一处挡住
export const TEAM_TASK_MSG = '这是工作组的活，请在工作组页面操作（普通的接受 / 驳回 / 重试 / 取消会搞乱组员的座位和隔间）';
function notTeamTask(t: Task): void {
	if (t.team_id) throw new Error(TEAM_TASK_MSG);
}

function needTask(store: Store, id: number): Task {
	const t = Number.isFinite(id) ? store.getTask(id) : null;
	if (!t) throw new Error(`找不到任务 #${id}`);
	return t;
}

// 清理工作区目录，但记住路径：之后重试要在同一路径重建，AI 的会话才能接上
export async function dropWorktree(cfg: Config, t: Task, store?: Store): Promise<void> {
	// 工作组的活：工作区就是组员的隔间（组员接着做下一件），绝不删，只记路径
	if (t.team_id) {
		if (store && t.worktree) store.updateTask(t.id, { last_worktree: t.worktree });
		return;
	}
	const p = cfg.projects[t.project];
	if (p && t.worktree && fs.existsSync(t.worktree)) await removeWorktree(cfg.git, p.repo, t.worktree);
	if (store && t.worktree) store.updateTask(t.id, { last_worktree: t.worktree });
}

export type NewTask = {
	project: string;
	title: string;
	spec: string;
	allow?: string[];
	readonly?: string[];
	agent?: string;
	maxAttempts?: number;
	// 每家各自的子代理上限（0～6），例如 { dsh: 4 }；没写的家不允许
	subagentLimits?: Record<string, number>;
	// 先拆分成小任务：agent 是负责拆分的 AI；childAgent、subagentLimits、autoMerge 留给拆出的子任务
	split?: { childAgent?: string; autoMerge?: boolean };
	// 这个任务不要 AI 复核（派单的人自己复查）；拆分任务会传给拆出的子任务
	noReview?: boolean;
	// 没过时依次交给谁：null / 不写 = 按设置里的升级顺序；[] = 谁也不交（停下交给你）；拆分任务会传给子任务
	escalate?: string[] | null;
	// 这个任务单独选的模型和思考强度；不写（或空、default）= 跟设置一样。拆分任务的是给负责拆分的 AI 用的
	model?: string | null;
	effort?: string | null;
	// 第 5d 步（用户 15:4x 定：普通任务也有两个开关）：联网查资料（只读：搜索、看网页）、本机工具（配置里登记的 REA、ComfyUI 等）。
	// 默认关；拆分任务会传给拆出的子任务
	netRead?: boolean;
	localTools?: boolean;
};

// 任务单独选的模型名：会原样作为命令行参数 / 配置值交给代理，只允许常见字符（方括号用于 Claude 的 [1m]，斜杠用于带厂商前缀的写法）。
// 第一个字符必须是字母或数字：以 - 开头的“模型名”（例如 --dangerously-skip-permissions）可能被代理的命令行当成一个开关
export const TASK_MODEL_RE = /^[A-Za-z0-9][\w.:\-\[\]/]{0,79}$/;
// DSH 的补丁文件只认这种写法，其他写法会被悄悄忽略、退回默认模型，所以提前拒绝
const DSH_MODEL_RE = /^[A-Za-z0-9][\w.:-]{0,59}$/;
// Antigravity 的两家（gemini、agy-claude）：思考强度已经写在模型名里（例如 gemini-4-neon-low、claude-opus-5-5-high），
// 再单独给一个强度，两个以哪个为准没验证过，所以任务里不让单独选强度
const AGY_AGENTS = ['gemini', 'agy-claude'];

// 空、default（不分大小写）= 跟设置一样
export const blankToNull = (v: string | null | undefined): string | null => {
	const s = (v ?? '').trim();
	return !s || s.toLowerCase() === 'default' ? null : s;
};

// 检查任务单独选的模型 / 强度是否适合交给 agent 这家。返回整理后的值（空的变 null）；有问题直接报错，说清楚原因
export function checkTaskModel(agent: string, model?: string | null, effort?: string | null): { model: string | null; effort: string | null } {
	const m = blankToNull(model);
	const e = blankToNull(effort)?.toLowerCase() ?? null;
	if (!m && !e) return { model: null, effort: null };
	if (agent === 'auto') throw new Error('交给“自动”时还不知道由哪家来做，不能单独选模型和思考强度；要选就先指定交给谁');
	if (m && !TASK_MODEL_RE.test(m)) throw new Error(`模型名“${m}”不对：要以字母或数字开头，只能用字母、数字和 . : _ - [ ] /，最多 80 个字符`);
	if (agent === 'dsh' && m && !DSH_MODEL_RE.test(m)) throw new Error(`DSH 的模型名“${m}”不对：要以字母或数字开头，只能用字母、数字和 . : _ -，最多 60 个字符`);
	if (agent === 'agy-claude' && m && !isClaudeModel(m)) throw new Error(`Claude（Antigravity）只能选 Claude 模型（${m} 不是），否则会扣 Gemini 那组额度`);
	// 反过来也一样：Gemini 这家跑 Claude 模型会扣 Antigravity 的 Claude 那组额度，额度保护却看 Gemini 组
	if (agent === 'gemini' && m && isClaudeModel(m)) throw new Error(`Gemini 这家不能选 Claude 模型（${m}），否则会扣 Antigravity 的 Claude 那组额度；要用 Antigravity 里的 Claude 请交给 Claude（Antigravity）`);
	if (e && AGY_AGENTS.includes(agent)) throw new Error(`${agent} 的思考强度写在模型名里（例如 -low / -high 结尾），不用单独填强度；要换强度请选对应的模型`);
	if (e) {
		const why = effortProblem(agent, e);
		if (why) throw new Error(why);
	}
	return { model: m, effort: e };
}

// 命令行 / 面板写法 → 列表：default（或不写）= null；none = []；其余是逗号分隔的代理名，例如 "claude-api" 或 "claude-api,codex"
export function parseEscalate(text: string | undefined | null): string[] | null {
	const s = (text ?? '').trim().toLowerCase();
	if (!s || s === 'default') return null;
	if (s === 'none') return [];
	return s
		.split(/[,，\s]+/)
		.map((x) => x.trim())
		.filter(Boolean);
}

function checkEscalate(cfg: Config, list: string[] | null | undefined): string[] | null {
	if (list == null) return null;
	const bad = list.filter((a) => !(ESCALATE_AGENTS as readonly string[]).includes(a));
	if (bad.length) throw new Error(`没过时交给谁：不认识 ${bad.join('、')}（能写 ${ESCALATE_AGENTS.join(' / ')}，或 none、default）`);
	if (new Set(list).size !== list.length) throw new Error('没过时交给谁：同一个代理写了两次');
	const off = list.filter((a) => !agentEnabled(cfg, a));
	if (off.length) throw new Error(`没过时交给谁：${off.join('、')} 没有启用`);
	return list;
}

export function addTask(cfg: Config, store: Store, input: NewTask): number {
	const title = input.title?.trim();
	const spec = input.spec?.trim();
	if (!input.project || !title || !spec) throw new Error('项目、标题和任务说明都要填写');
	if (!cfg.projects[input.project]) throw new Error(`未知项目 ${input.project}，已登记：${Object.keys(cfg.projects).join(', ') || '无'}`);
	// auto = 先判断难度再分配（判断完会改成具体的代理）
	const agent = input.agent || 'dsh';
	if (agent !== 'auto' && !agentEnabled(cfg, agent)) throw new Error(`代理 ${agent} 未启用`);
	const maxAttempts = input.maxAttempts && input.maxAttempts > 0 ? Math.min(5, Math.floor(input.maxAttempts)) : agentLimits(cfg, agent === 'auto' ? 'dsh' : agent).maxAttempts;
	const clean = (xs?: string[]) => (xs ?? []).map((s) => s.trim()).filter(Boolean);
	const escalate = checkEscalate(cfg, input.escalate);
	const { model, effort } = checkTaskModel(agent, input.model, input.effort);
	const modelNote = model || effort ? `，单独用${model ? `模型 ${model}` : ''}${model && effort ? '、' : ''}${effort ? `强度 ${effort}` : ''}` : '';
	const escalateNote = escalate == null ? '' : escalate.length ? `，没过时交给 ${escalate.join(' → ')}` : '，没过时不交给别家';
	// 第 5d 步：两个开关。本机工具要配置里登记过服务才有东西可用（和建组一样报错）
	if (input.localTools) {
		const why = localToolsProblem(cfg);
		if (why) throw new Error(why);
	}
	const switchFields = { net_read: input.netRead ? 1 : 0, local_tools: input.localTools ? 1 : 0 };
	const switchNote = [input.netRead ? '，允许联网查资料' : '', input.localTools ? '，允许用本机工具' : ''].join('');
	const subagentLimits: Record<string, number> = {};
	// Gemini 不开子代理：agy 的子代理在事件流里看不到它们的动作，审计会直接终止
	for (const a of ['dsh', 'claude', 'codex']) {
		const n = Math.max(0, Math.min(MAX_SUBAGENTS, Math.floor(Number(input.subagentLimits?.[a]) || 0)));
		if (n > 0) subagentLimits[a] = n;
	}
	if (input.split) {
		const childAgent = input.split.childAgent || 'dsh';
		if (childAgent !== 'auto' && !agentEnabled(cfg, childAgent)) throw new Error(`代理 ${childAgent} 未启用`);
		if (agent === 'auto') throw new Error('拆分要指定由哪个 AI 来拆');
		// 拆分只读代码，不需要子代理；子代理设置留给拆出的子任务
		const id = store.createTask({ project: input.project, title, spec, allow: clean(input.allow), readonly: clean(input.readonly), agent, maxAttempts, noReview: input.noReview, escalate, model, effort });
		store.updateTask(id, { kind: 'plan', child_agent: childAgent, child_subagent_limits: subagentLimits, auto_merge: input.split.autoMerge ? 1 : 0, ...switchFields });
		store.addEvent(id, null, 'info', 'created', `新的大任务：${title}（由 ${agent} 拆分${modelNote}，小任务默认交给 ${childAgent}${input.noReview ? '，不复核' : ''}${escalateNote}${switchNote}）`);
		return id;
	}
	const id = store.createTask({ project: input.project, title, spec, allow: clean(input.allow), readonly: clean(input.readonly), agent, maxAttempts, subagentLimits, noReview: input.noReview, escalate, model, effort });
	if (input.netRead || input.localTools) store.updateTask(id, switchFields);
	store.addEvent(id, null, 'info', 'created', `新任务：${title}（交给 ${agent}${modelNote}${input.noReview ? '，不复核' : ''}${escalateNote}${switchNote}）`);
	return id;
}

export async function acceptTask(cfg: Config, store: Store, id: number): Promise<string> {
	const t = needTask(store, id);
	notTeamTask(t);
	if (t.status !== 'passed') throw new Error(`只有“待验收”的任务可以接受，当前是 ${STATUS_LABEL[t.status]}`);
	await dropWorktree(cfg, t, store);
	store.updateTask(t.id, { status: 'accepted', worktree: null, reason: null });
	store.addEvent(t.id, null, 'info', 'accepted', '你已接受');
	// 合并到主分支由人执行：调度器从不改动你正在用的工作目录
	return `已接受 #${t.id}。分支 ${t.branch} 保留，之后可以在任务详情里点“合并到项目”（会先复检，可撤销）`;
}

export async function rejectTask(cfg: Config, store: Store, id: number, reason?: string): Promise<string> {
	const t = needTask(store, id);
	notTeamTask(t);
	if (['running', 'gating', 'reviewing'].includes(t.status)) throw new Error('任务正在运行或复核，请先取消');
	await dropWorktree(cfg, t, store);
	const why = reason?.trim() || '你已驳回';
	// 写了原因就记下来，重试时交给 AI；分支保留，重试时可以接着这一版改
	store.updateTask(t.id, { status: 'rejected', worktree: null, reason: why, feedback: reason?.trim() || null });
	store.addEvent(t.id, null, 'info', 'rejected', why);
	return `已驳回 #${t.id}。可以在“已驳回”一栏点“重试”，AI 会按你的意见在这一版基础上修改`;
}

// opts.model / opts.effort：不传 = 不改（但换了代理会清掉，模型名跟着代理走）；传空字符串或 default = 改回跟设置一样
export async function retryTask(cfg: Config, store: Store, id: number, opts: { fresh?: boolean; agent?: string; model?: string | null; effort?: string | null } = {}): Promise<string> {
	const t = needTask(store, id);
	notTeamTask(t);
	if (['running', 'gating', 'queued', 'reviewing'].includes(t.status)) throw new Error('任务还在队列、运行或复核中');
	const agent = opts.agent || t.agent;
	if (agent !== 'auto' && !agentEnabled(cfg, agent)) throw new Error(`代理 ${agent} 未启用`);
	const switched = agent !== t.agent;
	// 换人时原来的模型不一定是新代理的（例如 Claude 的 opus 交给 Codex），一律清掉，除非这次重新选了
	const picked = checkTaskModel(agent, opts.model !== undefined ? opts.model : switched ? null : t.model, opts.effort !== undefined ? opts.effort : switched ? null : t.effort);
	const modelChanged = picked.model !== t.model || picked.effort !== t.effort;
	if (opts.fresh) {
		await dropWorktree(cfg, t, store);
		store.updateTask(t.id, { worktree: null, last_worktree: null, base_sha: null, session_id: null, last_report: null, handoff_from: null });
	}
	if (switched) {
		// 换人接手：不续用原代理的会话，第一轮带交接说明
		store.updateTask(t.id, { agent, session_id: null, handoff_from: opts.fresh ? null : t.agent });
	}
	if (modelChanged) store.updateTask(t.id, { model: picked.model, effort: picked.effort });
	store.updateTask(t.id, {
		status: 'queued',
		archived: 0,
		// 重新跑过的任务结束后要再整理一次；复核返工次数重新计
		tidied: 0,
		review_rounds: 0,
		reason: opts.fresh ? '重新开始' : '你要求重试',
		stage_attempts: 0,
		max_attempts: agentLimits(cfg, agent === 'auto' ? 'dsh' : agent).maxAttempts,
	});
	const modelNote = !modelChanged
		? ''
		: picked.model || picked.effort
			? `，单独用${picked.model ? `模型 ${picked.model}` : ''}${picked.model && picked.effort ? '、' : ''}${picked.effort ? `强度 ${picked.effort}` : ''}`
			: `，模型改用 ${agent} 的默认设置`;
	store.addEvent(t.id, null, 'info', 'retry', `${opts.fresh ? '从基线重新开始' : '在原工作区上继续'}，由 ${agent} 处理${modelNote}`);
	// 第 5d 步（D.7）：等放行的记录关掉（当作没放行）
	closeRecord(store, t.id, `你点了${opts.fresh ? '从头重来' : switched ? '换人重试' : '重试'}，这条命令没被放行`, new Date().toISOString());
	return `#${t.id} 已重新排队，由 ${agent} 处理${opts.fresh ? '（新工作区）' : ''}`;
}

export async function cancelTask(cfg: Config, store: Store, id: number): Promise<string> {
	const t = needTask(store, id);
	notTeamTask(t);
	if (['accepted', 'rejected', 'cancelled', 'merged'].includes(t.status)) throw new Error(`任务已经是“${STATUS_LABEL[t.status]}”`);
	// 取消大任务：还没结束的子任务一起取消，已合并、已接受的保留
	if (t.kind === 'plan') {
		for (const k of store.childrenOf(t.id)) if (!ENDED.includes(k.status)) await cancelTask(cfg, store, k.id);
	}
	const running = ['running', 'gating', 'reviewing'].includes(t.status);
	store.updateTask(t.id, { status: 'cancelled', reason: '你已取消' });
	store.addEvent(t.id, null, 'info', 'cancelled', '你已取消');
	closeRecord(store, t.id, '你取消了任务，这条命令没被放行', new Date().toISOString());
	if (!running) await dropWorktree(cfg, t, store);
	return `#${t.id} 已取消${running ? '，运行中的 AI 会在几秒内被停止' : ''}`;
}

const ENDED = ['accepted', 'rejected', 'cancelled', 'merged'];

// 从看板清除：只隐藏，任务记录、日志、分支都保留。只接受已经结束的任务
export function archiveTasks(store: Store, opts: { ids?: number[]; statuses?: string[]; noTeam?: boolean }): string {
	const statuses = (opts.statuses ?? ENDED).filter((s) => ENDED.includes(s));
	const ids = opts.ids?.length ? opts.ids : store.listTasks(10_000).filter((t) => statuses.includes(t.status) && !(opts.noTeam && t.team_id)).map((t) => t.id);
	const n = store.archive(ids);
	if (n) store.addEvent(null, null, 'info', 'archive', `从看板清除了 ${n} 个已结束的任务`);
	return n ? `已清除 ${n} 个任务（记录和分支仍保留）` : '没有可清除的任务';
}

export type CheckItem = { ok: boolean; msg: string };

// 只检查环境和登录状态，不调用模型、不消耗额度
export function runChecks(cfg: Config): CheckItem[] {
	const wp = workPaths(cfg);
	const out: CheckItem[] = [];
	const report = (ok: boolean, msg: string) => out.push({ ok, msg });

	const major = Number(process.versions.node.split('.')[0]);
	report(major >= 24, `Node ${process.version}（需要 24 以上）`);

	const g = spawnSync(cfg.git, ['--version'], { encoding: 'utf8', windowsHide: true });
	report(g.status === 0, g.status === 0 ? g.stdout.trim() : `找不到 git：${cfg.git}`);

	// 调度器 tools 目录里的工具：没装不算错，只是用到它们的项目跑不起来
	for (const t of toolStatus()) report(true, `${t.name}：${t.ok ? `已安装（${t.where}）` : '未安装（项目需要时再装）'}`);

	try {
		assertWorkRootSafe(cfg);
		report(true, `工作区 ${cfg.workRoot} 不在临时目录内`);
	} catch (e) {
		report(false, String(e instanceof Error ? e.message : e));
	}

	// DSH 的 Windows 沙盒要在工作区上授予写入权限，前提是当前用户对它有完全控制。
	// 用户目录默认满足；其他盘符继承的通常只有“修改”，命令工具会报 SetNamedSecurityInfoW 5
	if (process.platform === 'win32' && fs.existsSync(cfg.workRoot)) {
		const fc = hasFullControl(cfg.workRoot);
		report(fc.ok, fc.ok ? '工作区对你有完全控制权限（DSH 沙盒运行命令需要）' : `工作区缺少你的“完全控制”权限，DSH 将无法运行命令。请自己运行：${fc.fix}`);
	}
	// 工作组的蜂窝根目录（组员的隔间都在里面）：位置是否安全、有没有完全控制
	const hive = checkHiveRoot(cfg);
	report(hive.ok, hive.msg);

	const dp = dshPaths(cfg.agents.dsh.install);
	report(fs.existsSync(dp.exe) && fs.existsSync(dp.asar), `DSH 安装：${cfg.agents.dsh.install}`);

	const keyFile = path.join(cfg.workRoot, cfg.agents.dsh.keyFile);
	if (fs.existsSync(keyFile)) {
		const k = readKey(keyFile);
		report(k.startsWith('sk-') && k.length >= 30, `DeepSeek key 文件存在（长度 ${k.length}，内容不显示）`);
	} else {
		report(false, `缺少 DeepSeek key 文件 ${keyFile}`);
	}

	if (fs.existsSync(dp.exe)) {
		const patch = writePatch(cfg);
		const home = path.join(wp.dshHome, '_check');
		fs.mkdirSync(home, { recursive: true });
		const { exe, args } = launchArgs(cfg.agents.dsh.install, patch, null);
		const dumpArgs = [...args.slice(0, args.indexOf('--json')), '--dump-config'];
		const r = spawnSync(exe, dumpArgs, { encoding: 'utf8', windowsHide: true, env: workerEnv({ ELECTRON_RUN_AS_NODE: '1', DSH_HOME: home }) });
		const text = r.stdout ?? '';
		const off = PATCHED_IDS.filter((id) => new RegExp(`^- id: ${id}\\r?\\n(?:  .*\\r?\\n)*?  disabled: true`, 'm').test(text));
		report(r.status === 0 && off.length === PATCHED_IDS.length, `DSH 安全补丁生效：已关闭 ${off.join(', ') || '（无）'}`);
		const model = cfg.agents.dsh.model;
		if (model) {
			const applied = new RegExp(`^- id: agent-default-model\\r?\\n(?:  .*\\r?\\n)*?    model: ${model.replace(/[.]/g, '\\.')}\\r?$`, 'm').test(text);
			report(applied, applied ? `DSH 使用模型 ${model}` : `DSH 模型设置 ${model} 没有生效`);
		}
	}

	const claude = cfg.agents.claude;
	if (claude?.enabled) {
		const exe = resolveClaude(claude.command);
		if (!exe || !fs.existsSync(exe)) report(false, 'Claude：找不到 claude.exe');
		else {
			const logged = claudeLoggedIn(exe);
			report(logged, logged ? `Claude 已登录（${exe}）` : `Claude 命令行未登录：请运行 "${exe}" auth login`);
		}
		if (claude.usePaid && claude.paidMethod === 'api_key') {
			const keyFile = path.join(cfg.workRoot, claude.apiKeyFile ?? DEFAULT_CLAUDE_KEY_FILE);
			report(fs.existsSync(keyFile), fs.existsSync(keyFile) ? 'Claude 付费模式的 API Key 已放好（内容不显示）' : `Claude 付费模式选了 API Key，但缺少 key 文件 ${keyFile}`);
		}
	}
	const codex = cfg.agents.codex;
	if (codex?.enabled) {
		const exe = resolveCodex(codex.command);
		if (!exe || !fs.existsSync(exe)) report(false, 'Codex：找不到 codex.exe');
		else {
			const { ok, text } = codexLoggedIn(exe);
			report(ok, ok ? `Codex 已登录（${text}）` : `Codex 未登录：请运行 "${exe}" login`);
		}
	}
	const gemini = cfg.agents.gemini;
	if (gemini?.enabled) {
		const exe = resolveGemini(gemini.command);
		if (!exe || !fs.existsSync(exe)) report(false, 'Gemini：找不到 agy.exe（Antigravity 命令行）');
		else {
			const { ok, text } = geminiLoggedIn(exe);
			report(ok, ok ? `Gemini（agy）已登录（${exe}），模型 ${gemini.model ?? '默认'}` : `Gemini（agy）未登录或查不到额度：${text}。打开一次桌面版 Antigravity 登录后再试`);
		}
	}
	const ac = cfg.agents['agy-claude'];
	if (ac?.enabled) {
		const exe = resolveGemini(ac.command);
		const model = ac.model || AGY_CLAUDE_DEFAULT_MODEL;
		if (!exe || !fs.existsSync(exe)) report(false, 'Claude（Antigravity）：找不到 agy.exe（Antigravity 命令行）');
		else if (!isClaudeModel(model)) report(false, `Claude（Antigravity）：模型 ${model} 不是 Claude 模型，会用到 Gemini 的额度，请在设置里换一个`);
		else {
			const { ok, text } = geminiLoggedIn(exe);
			report(ok, ok ? `Claude（Antigravity）可用（agy 已登录），模型 ${model}` : `Claude（Antigravity）：agy 未登录或查不到额度：${text}`);
		}
	}

	const capi = cfg.agents['claude-api'];
	if (capi?.enabled) {
		if (!capi.python || !fs.existsSync(capi.python)) report(false, `Claude（API）：找不到 Python ${capi.python ?? '（没设置 python）'}`);
		else {
			const r = spawnSync(capi.python, ['-I', '-c', 'import claude_agent_sdk; print(claude_agent_sdk.__version__)'], { encoding: 'utf8', windowsHide: true });
			report(r.status === 0, r.status === 0 ? `Claude（API）：Agent SDK ${r.stdout.trim()}（${capi.python}），模型 ${capi.model ?? '默认'}` : `Claude（API）：这个 Python 里导入不了 claude-agent-sdk：${(r.stderr || r.stdout).trim().slice(-300)}`);
		}
		const keyFile = path.join(cfg.workRoot, capi.apiKeyFile ?? DEFAULT_CLAUDE_KEY_FILE);
		report(fs.existsSync(keyFile), fs.existsSync(keyFile) ? 'Claude（API）的 API Key 已放好（内容不显示）' : `Claude（API）缺少 key 文件 ${keyFile}`);
	}

	for (const [name, p] of Object.entries(cfg.projects)) {
		const ok = fs.existsSync(p.repo) && spawnSync(cfg.git, ['-C', p.repo, 'rev-parse', '--verify', p.baseBranch], { windowsHide: true }).status === 0;
		report(ok, `项目 ${name}：${p.repo}（${p.baseBranch}），验收 ${p.gates.map((x) => x.name).join(' / ') || '仅路径检查'}`);
	}
	return out;
}

export type NewProject = {
	name: string;
	repo: string;
	baseBranch?: string;
	gates?: GateCmd[];
	setup?: GateCmd[];
	selfCheck?: string;
	protected?: string[];
	upstream?: { repo?: string; branch?: string };
};

// 登记一个已有的 git 仓库。只读检查，不改动仓库
export function saveProject(cfg: Config, input: NewProject): string {
	const name = input.name?.trim();
	if (!name || !/^[\w.-]+$/.test(name)) throw new Error('项目名只能用英文字母、数字、点、横线和下划线');
	const repo = input.repo?.trim();
	if (!repo || !path.isAbsolute(repo) || !fs.existsSync(repo)) throw new Error('仓库路径必须是已存在的绝对路径');
	const baseBranch = input.baseBranch?.trim() || 'main';
	const ok = spawnSync(cfg.git, ['-C', repo, 'rev-parse', '--verify', `${baseBranch}^{commit}`], { windowsHide: true }).status === 0;
	if (!ok) throw new Error(`${repo} 不是 git 仓库，或没有分支 ${baseBranch}`);
	const cmds = (xs?: GateCmd[]) => (xs ?? []).map((g) => ({ name: g.name.trim(), cmd: g.cmd.trim(), timeoutMinutes: g.timeoutMinutes })).filter((g) => g.name && g.cmd);
	const gates = cmds(input.gates);
	const setup = cmds(input.setup);
	// 同步目标：可以是本机路径（必须是 git 仓库）或远程地址；分支名只允许常见字符
	const upRepo = input.upstream?.repo?.trim() ?? '';
	const upBranch = input.upstream?.branch?.trim() || 'main';
	if (upRepo) {
		if (!/^[\w./-]+$/.test(upBranch) || upBranch.includes('..')) throw new Error('同步目标的分支名只能用字母、数字和 . / - _');
		const local = path.isAbsolute(upRepo);
		if (local && !fs.existsSync(upRepo)) throw new Error(`同步目标 ${upRepo} 不存在`);
		if (local && path.resolve(upRepo).toLowerCase() === path.resolve(repo).toLowerCase()) throw new Error('同步目标不能是调度器自己的项目仓库');
		if (!local && !/^(https?:\/\/|ssh:\/\/|git@)[^\s]+$/.test(upRepo)) throw new Error('同步目标要么是本机的绝对路径，要么是 https:// / ssh:// / git@ 开头的远程地址');
	}
	const project: ProjectConfig = {
		...(cfg.projects[name] ?? {}),
		repo,
		baseBranch,
		gates,
		setup: setup.length ? setup : undefined,
		upstream: upRepo ? { repo: upRepo, branch: upBranch } : undefined,
		selfCheck: input.selfCheck?.trim() || undefined,
		protected: (input.protected ?? []).map((s) => s.trim()).filter(Boolean),
	};
	cfg.projects[name] = project;
	saveConfig(cfg);
	return `已保存项目 ${name}`;
}

const DEMO_FILES: Record<string, string> = {
	'package.json': '{\n\t"name": "dispatcher-demo",\n\t"private": true,\n\t"type": "module"\n}\n',
	'src/text.js': `// 演示用：调度器会把下面两个函数交给 worker 实现

/**
 * 把标题转成 URL 片段：转小写，空白和下划线换成 "-"，去掉其他标点，合并连续的 "-"，去掉首尾的 "-"。
 * 中文等非 ASCII 字母保留。
 */
export function slugify(title) {
	throw new Error('未实现');
}

/**
 * 统计词数：英文按空白分词，每个汉字算一个词，标点不算。
 */
export function countWords(text) {
	throw new Error('未实现');
}
`,
	'test/text.test.js': `import assert from 'node:assert/strict';
import test from 'node:test';
import { countWords, slugify } from '../src/text.js';

test('slugify', () => {
	assert.equal(slugify('Hello World'), 'hello-world');
	assert.equal(slugify('  Multiple   spaces__and_underscores '), 'multiple-spaces-and-underscores');
	assert.equal(slugify('Rust & Go: 2026!'), 'rust-go-2026');
	assert.equal(slugify('中文 标题'), '中文-标题');
	assert.equal(slugify('---'), '');
});

test('countWords', () => {
	assert.equal(countWords('hello world'), 2);
	assert.equal(countWords('  spaced   out  '), 2);
	assert.equal(countWords('你好世界'), 4);
	assert.equal(countWords('Hello，世界！'), 3);
	assert.equal(countWords(''), 0);
});
`,
};

export async function createDemo(cfg: Config): Promise<string> {
	const dir = path.join(workPaths(cfg).projects, 'demo');
	if (!fs.existsSync(path.join(dir, '.git'))) {
		for (const [rel, content] of Object.entries(DEMO_FILES)) {
			const f = path.join(dir, rel);
			fs.mkdirSync(path.dirname(f), { recursive: true });
			fs.writeFileSync(f, content, 'utf8');
		}
		await git(cfg.git, dir, ['init', '-b', 'main']);
		await git(cfg.git, dir, ['add', '-A']);
		await git(cfg.git, dir, ['-c', 'user.name=dispatcher', '-c', 'user.email=dispatcher@dispatcher.local', 'commit', '-m', '演示项目初始版本']);
	}
	cfg.projects.demo ??= {
		repo: dir,
		baseBranch: 'main',
		gates: [{ name: '单元测试', cmd: 'node --test', timeoutMinutes: 2 }],
		selfCheck: 'node --test --experimental-test-isolation=none',
		maxFilesChanged: 5,
		maxLinesChanged: 200,
	};
	saveConfig(cfg);
	return `演示项目已就绪：${dir}`;
}

// 新建空项目：建文件夹 → git init（main）→ 写 README / .gitignore → 第一次提交 → 登记。
// 只在“文件夹不存在或是空的”时动手；已有内容的文件夹一律不碰，改用 saveProject 登记已有仓库
const RESERVED_WIN_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const EMPTY_GITIGNORE = 'node_modules/\n__pycache__/\n*.pyc\n.venv/\n*.log\n';

// rel 是“..x”这种以两个点开头的文件夹名时仍在里面；只有“..”本身或“..\”开头才算在外面
function isInside(child: string, parent: string): boolean {
	const rel = path.relative(path.resolve(parent), path.resolve(child));
	return rel === '' || !(rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel));
}

// 最近一个已存在的上层（含自己）。盘符 / 网络位置不存在时返回 null：
// 到了根目录 dirname 不再变，不能一直往上找（12-06 复核查出：不判断会同步死循环、卡死整个调度器）
function nearestExisting(p: string): string | null {
	let cur = path.resolve(p);
	while (!fs.existsSync(cur)) {
		const up = path.dirname(cur);
		if (up === cur) return null;
		cur = up;
	}
	return cur;
}

// 真实路径：已存在的那段换成系统认的真名（展开 8.3 短名、联接点 / 符号链接），还没建的部分原样接上。
// 比较“在不在某个文件夹里”之前两边都先这样处理，免得换个写法绕过检查
function realish(p: string): string {
	const abs = path.resolve(p);
	const base = nearestExisting(abs);
	if (!base) return abs;
	try {
		return path.join(fs.realpathSync.native(base), path.relative(base, abs));
	} catch {
		return abs;
	}
}

// 只接受带盘符的完整路径：网络路径、\\?\ \\.\ 这类写法一律不收（既绕得过比较，网络位置连不上时还会卡很久）
const DRIVE_PATH = /^[A-Za-z]:[\\/]/;

export function emptyProjectProblem(cfg: Config, name: string, dir: string): string | null {
	if (!/^[A-Za-z0-9_][\w.-]*$/.test(name) || name.includes('..') || name.endsWith('.') || name.length > 64) return '项目名只能用英文字母、数字、点、横线和下划线（不能以点开头或结尾，最长 64 个字）';
	if (RESERVED_WIN_NAME.test(name)) return `“${name}”是 Windows 保留的名字，换一个`;
	if (cfg.projects[name]) return `已经有叫 ${name} 的项目了，换个名字`;
	if (!path.isAbsolute(dir) || (process.platform === 'win32' && !DRIVE_PATH.test(dir))) return '文件夹要写成带盘符的完整路径（例如 D:\\code\\my-project）；不支持网络路径和 \\\\?\\ 这类写法';
	const given = path.resolve(dir);
	if (path.parse(given).root === given) return '不能直接用磁盘根目录当项目文件夹';
	const probe = nearestExisting(given);
	if (!probe) return `${path.parse(given).root} 这个盘不存在（或现在连不上），换个位置`;
	const abs = realish(given);
	// 调度器自己的工作目录里只允许放在 projects 下面（其余是副本、凭据、日志）；调度器代码和蜂窝目录也不行
	const wp = workPaths(cfg);
	const projectsDir = realish(wp.projects);
	if (isInside(abs, realish(cfg.workRoot)) && !isInside(abs, projectsDir)) return `不能放在调度器的工作目录里（${cfg.workRoot}），只能放在它的 projects 文件夹下`;
	if (abs.toLowerCase() === projectsDir.toLowerCase()) return '不能直接用 projects 文件夹本身，要在它下面再建一层';
	if (isInside(abs, realish(CODE_ROOT))) return '不能放在调度器自己的代码文件夹里';
	if (cfg.team?.root && isInside(abs, realish(cfg.team.root))) return `不能放在工作组的蜂窝目录里（${cfg.team.root}）`;
	for (const [other, p] of Object.entries(cfg.projects)) {
		const repo = realish(p.repo);
		if (isInside(abs, repo) || isInside(repo, abs)) return `和已登记的项目 ${other}（${p.repo}）的文件夹重叠了`;
	}
	if (fs.existsSync(abs)) {
		if (!fs.statSync(abs).isDirectory()) return `${abs} 已经是一个文件，不是文件夹`;
		if (fs.readdirSync(abs).length) return `${abs} 已经存在而且里面有东西。已有的 git 仓库请用“添加 / 修改项目”登记；不想要的话换个空文件夹`;
	}
	// 不能建在别的 git 仓库里面（外层仓库会把它当成没提交的文件）
	const inRepo = spawnSync(cfg.git, ['-C', probe, 'rev-parse', '--is-inside-work-tree'], { windowsHide: true, encoding: 'utf8' });
	if (inRepo.status === 0 && inRepo.stdout.trim() === 'true') return `${abs} 在另一个 git 仓库里面，换个位置`;
	return null;
}

export async function createEmptyProject(cfg: Config, input: { name?: string; dir?: string }): Promise<{ name: string; message: string }> {
	const name = String(input.name ?? '').trim();
	const dir = String(input.dir ?? '').trim() || path.join(workPaths(cfg).projects, name);
	const problem = emptyProjectProblem(cfg, name, dir);
	if (problem) throw new Error(problem);
	// 按真实路径建、按真实路径登记（和上面检查时用的是同一个）
	const abs = realish(dir);
	const existed = fs.existsSync(abs);
	// 这次新建的最上层文件夹（上层也可能是这次才建的），失败时整个收拾掉；到根目录就停
	let top = abs;
	while (path.dirname(top) !== top && !fs.existsSync(path.dirname(top))) top = path.dirname(top);
	try {
		fs.mkdirSync(abs, { recursive: true });
		fs.writeFileSync(path.join(abs, 'README.md'), `# ${name}\n\n由 AI 调度器新建的空项目。\n`, 'utf8');
		fs.writeFileSync(path.join(abs, '.gitignore'), EMPTY_GITIGNORE, 'utf8');
		await git(cfg.git, abs, ['init', '-b', 'main']);
		await git(cfg.git, abs, ['add', '-A']);
		await git(cfg.git, abs, ['-c', 'user.name=dispatcher', '-c', 'user.email=dispatcher@dispatcher.local', 'commit', '-m', '新建空项目']);
	} catch (e) {
		// 只收拾这次自己建的东西：文件夹是这次新建的就整个删掉，原来就有的空文件夹只删这次写进去的
		if (!existed) fs.rmSync(top, { recursive: true, force: true });
		else for (const f of ['README.md', '.gitignore', '.git']) fs.rmSync(path.join(abs, f), { recursive: true, force: true });
		throw new Error(`新建项目失败（没有登记）：${e instanceof Error ? e.message : String(e)}`);
	}
	cfg.projects[name] = { repo: abs, baseBranch: 'main', gates: [], protected: [] };
	saveConfig(cfg);
	return { name, message: `已新建项目 ${name}：${abs}。还没有验收命令：AI 交回来的活只检查改动范围，要靠你自己看；可以在“设置 → 项目”里点它的“编辑”补上` };
}
