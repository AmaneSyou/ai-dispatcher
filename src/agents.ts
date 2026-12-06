import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { CLAUDE_API_WORKER, createClaudeApiAdapter } from './adapters/claude-api.ts';
import { createClaudeAdapter } from './adapters/claude.ts';
import { codexImageRoot, createCodexAdapter } from './adapters/codex.ts';
import { createDshAdapter, workerEnv, workerPatch } from './adapters/dsh.ts';
import { createGeminiAdapter, geminiLoggedIn, isClaudeModel } from './adapters/gemini.ts';
import { resolveClaude, resolveCodex, resolveGemini } from './adapters/resolve.ts';
import type { Adapter } from './adapters/types.ts';
import type { Config } from './config.ts';
import { AGY_AGENTS, DEFAULT_CLAUDE_KEY_FILE, workPaths } from './config.ts';
import { TOOLS_DIR } from './tools.ts';

export function claudeLoggedIn(exe: string): boolean {
	const r = spawnSync(exe, ['auth', 'status'], { encoding: 'utf8', windowsHide: true, env: workerEnv({}) });
	try {
		return JSON.parse(r.stdout).loggedIn === true;
	} catch {
		return false;
	}
}

export function codexLoggedIn(exe: string): { ok: boolean; text: string } {
	const r = spawnSync(exe, ['login', 'status'], { encoding: 'utf8', windowsHide: true, env: workerEnv({}) });
	const text = `${r.stdout}${r.stderr}`.trim();
	return { ok: r.status === 0 && /logged in/i.test(text), text };
}

// worker 的 PATH 继承自调度器进程；从没重启过的程序里启动时可能还没有 git，这里补上
export function ensureGitOnPath(cfg: Config): void {
	if (!path.isAbsolute(cfg.git)) return;
	const dir = path.dirname(cfg.git);
	const key = Object.keys(process.env).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
	const parts = (process.env[key] ?? '').split(';');
	if (!parts.some((p) => p.toLowerCase() === dir.toLowerCase())) process.env[key] = [...parts, dir].filter(Boolean).join(';');
}

export function writePatch(cfg: Config): string {
	const file = workPaths(cfg).dshPatch;
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, workerPatch(cfg.agents.dsh.model), 'utf8');
	return file;
}

export function agentEnabled(cfg: Config, agent: string): boolean {
	if (agent === 'dsh') return true;
	return Boolean((cfg.agents as Record<string, { enabled?: boolean } | undefined>)[agent]?.enabled);
}

// 按配置组装可用的代理；找不到程序或没登录的代理不进升级链，免得任务升级过去才失败
export function buildAdapters(cfg: Config): { adapters: Record<string, Adapter>; allowedRead: string[]; skipped: string[] } {
	const adapters: Record<string, Adapter> = {
		dsh: createDshAdapter(cfg.agents.dsh, { keyFile: path.join(cfg.workRoot, cfg.agents.dsh.keyFile), patchFile: writePatch(cfg) }),
	};
	// 调度器代码目录本身不让 AI 读，只放开其中的 tools（pnpm、Rust 等工具）
	const allowedRead = [cfg.agents.dsh.install, TOOLS_DIR];
	const skipped: string[] = [];
	const claude = cfg.agents.claude;
	if (claude?.enabled) {
		const exe = resolveClaude(claude.command);
		if (!exe || !fs.existsSync(exe)) skipped.push('claude（找不到程序）');
		else if (!claudeLoggedIn(exe)) skipped.push('claude（命令行未登录）');
		else {
			adapters.claude = createClaudeAdapter(claude, exe, { keyFile: path.join(cfg.workRoot, claude.apiKeyFile ?? DEFAULT_CLAUDE_KEY_FILE) });
			allowedRead.push(path.dirname(exe));
		}
	}
	const codex = cfg.agents.codex;
	if (codex?.enabled) {
		const exe = resolveCodex(codex.command);
		if (!exe || !fs.existsSync(exe)) skipped.push('codex（找不到程序）');
		else if (!codexLoggedIn(exe).ok) skipped.push('codex（未登录）');
		else {
			adapters.codex = createCodexAdapter(codex, exe);
			allowedRead.push(path.dirname(exe));
			// 12-06：Codex 自带生图的图存在 <CODEX_HOME>\generated_images（在存凭据的 .codex 里面）。只放开这一个子文件夹，
			// AI 才能把图复制进工作区；.codex 里别的（auth.json 等）照旧算敏感
			allowedRead.push(codexImageRoot());
		}
	}
	// Antigravity 的两家（gemini、agy-claude）都用 agy：不用把程序目录放进 allowedRead，它的命令只放行验收命令，
	// 读文件也只放行工作区和只读目录。登录检查（agy usage）两家共用一次
	const loginCache = new Map<string, boolean>();
	for (const name of AGY_AGENTS) {
		const ac = cfg.agents[name];
		if (!ac?.enabled) continue;
		const exe = resolveGemini(ac.command);
		if (!exe || !fs.existsSync(exe)) {
			skipped.push(`${name}（找不到 agy 程序）`);
			continue;
		}
		if (!loginCache.has(exe)) loginCache.set(exe, geminiLoggedIn(exe).ok);
		if (!loginCache.get(exe)) skipped.push(`${name}（agy 未登录）`);
		else if (name === 'agy-claude' && ac.model && !isClaudeModel(ac.model)) skipped.push(`${name}（模型 ${ac.model} 不是 Claude 模型，会用到 Gemini 的额度）`);
		else adapters[name] = createGeminiAdapter(ac, exe, { name });
	}
	// Claude（API）：只看程序在不在；key 文件和每日花费在派发时判断（quota.claudeApiState），不在这里挡
	const capi = cfg.agents['claude-api'];
	if (capi?.enabled) {
		if (!capi.python || !fs.existsSync(capi.python)) skipped.push(`claude-api（找不到 Python：${capi.python ?? '没设置'}）`);
		else if (!fs.existsSync(capi.worker ?? CLAUDE_API_WORKER)) skipped.push('claude-api（找不到 scripts\\claude_api_worker.py）');
		else adapters['claude-api'] = createClaudeApiAdapter(capi, path.join(cfg.workRoot, capi.apiKeyFile ?? DEFAULT_CLAUDE_KEY_FILE));
	}
	return { adapters, allowedRead, skipped };
}

export type AgentStatus = { available: string[]; skipped: string[] };

// 组装代理并装到调度循环上。reload(true)：只在“哪些能用 / 为什么不能用”变了时才换、才写日志。
// 定时刷新额度时用它重查：用户在调度器启动之后才登录 Claude / Codex，不用重启也能用上（11-30 登录后面板仍显示“命令行未登录”）
export function makeAgentReloader(
	cfg: Config,
	target: { opts: { adapters: Record<string, Adapter>; allowedRead?: string[] } },
	log: (msg: string) => void,
	build: (cfg: Config) => ReturnType<typeof buildAdapters> = buildAdapters,
) {
	let status: AgentStatus = { available: [], skipped: [] };
	let loaded = false;
	const reload = (onlyIfChanged = false): AgentStatus => {
		const built = build(cfg);
		const next: AgentStatus = { available: Object.keys(built.adapters), skipped: built.skipped };
		if (onlyIfChanged && loaded && JSON.stringify(next) === JSON.stringify(status)) return status;
		target.opts.adapters = built.adapters;
		target.opts.allowedRead = built.allowedRead;
		status = next;
		loaded = true;
		log(`[${new Date().toLocaleTimeString()}] 可用代理：${status.available.join(' → ')}${status.skipped.length ? `；未启用：${status.skipped.join('，')}` : ''}`);
		return status;
	};
	return { reload, status: () => status };
}
