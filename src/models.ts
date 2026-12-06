// 三家代理的可选模型列表。都从“会自己更新”的来源读，模型新增或下线时列表跟着变：
// - Claude：别名（fable / opus / sonnet / haiku）始终指向该系列最新版，再加上账号缓存里的额外选项
// - Codex：Codex App 维护的 ~/.codex/models_cache.json
// - DSH：DeepSeek 官方 GET /models（不消耗 token），结果缓存在工作区，面板可手动刷新
// - Gemini：agy models（Antigravity 命令行，不调用模型），结果缓存在工作区，面板可手动刷新
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readKey, workerEnv } from './adapters/dsh.ts';
import { resolveGemini } from './adapters/resolve.ts';
import type { Config } from './config.ts';
import { run } from './util.ts';

export type ModelOption = { value: string; label: string; description?: string; efforts?: string[] };
export type AgentModels = { options: ModelOption[]; updatedAt?: string; source: string; error?: string };

export const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

// 每家能填的思考强度。Codex 多两档；DSH 没有强度设置（空列表）；Claude（API）、Gemini、Claude（Antigravity）和 Claude 一样。
// 设置页保存和新建任务时的校验都用这一份
export function effortChoices(agent: string): string[] {
	if (agent === 'dsh') return [];
	if (agent === 'codex') return [...CLAUDE_EFFORTS, 'minimal', 'ultra'];
	return CLAUDE_EFFORTS;
}

// 检查某家的思考强度：没问题返回 null，有问题返回给人看的原因
export function effortProblem(agent: string, effort: string): string | null {
	const ok = effortChoices(agent);
	if (!ok.length) return `${agent} 没有思考强度设置，不用填强度`;
	return ok.includes(effort) ? null : `${agent} 的思考强度只能是 ${ok.join(' / ')}（填的是 ${effort}）`;
}

const CLAUDE_ALIASES: ModelOption[] = [
	{ value: 'fable', label: 'Fable（最强，最耗额度）', description: '自动使用 Fable 系列最新版' },
	{ value: 'opus', label: 'Opus（强，较耗额度）', description: '自动使用 Opus 系列最新版' },
	{ value: 'sonnet', label: 'Sonnet（均衡，省额度）', description: '自动使用 Sonnet 系列最新版' },
	{ value: 'haiku', label: 'Haiku（最快最省）', description: '自动使用 Haiku 系列最新版' },
];

function readJson(file: string): any {
	try {
		return JSON.parse(fs.readFileSync(file, 'utf8'));
	} catch {
		return null;
	}
}

export function claudeModels(home = os.homedir()): AgentModels {
	const options = CLAUDE_ALIASES.map((o) => ({ ...o, efforts: CLAUDE_EFFORTS }));
	// 账号可用的额外选项（例如 1M 上下文版本），Claude Code 自己维护这份缓存
	const extra = readJson(path.join(home, '.claude.json'))?.additionalModelOptionsCache;
	if (Array.isArray(extra)) {
		for (const m of extra) {
			if (typeof m?.value !== 'string' || options.some((o) => o.value === m.value)) continue;
			// 模型名末尾的 [1m] 表示 100 万 token 上下文版本
			const label = `${String(m.label ?? m.value)}${/\[1m\]$/i.test(m.value) ? '（100 万上下文，更耗额度）' : ''}`;
			options.push({ value: m.value, label, description: m.description, efforts: CLAUDE_EFFORTS });
		}
	}
	return { options, source: '内置别名（自动跟随最新版）+ Claude 账号缓存' };
}

export function codexModels(home = os.homedir()): AgentModels {
	const file = path.join(home, '.codex', 'models_cache.json');
	const j = readJson(file);
	if (!Array.isArray(j?.models)) return { options: [], source: 'Codex 模型缓存', error: '找不到 Codex 的模型缓存，打开一次 Codex App 后再刷新' };
	const options = j.models
		.filter((m: any) => m?.slug && m.visibility === 'list')
		.sort((a: any, b: any) => (a.priority ?? 99) - (b.priority ?? 99))
		.map((m: any) => ({
			value: String(m.slug),
			label: String(m.display_name ?? m.slug),
			description: m.description,
			efforts: Array.isArray(m.supported_reasoning_levels) ? m.supported_reasoning_levels.map((x: any) => String(x.effort ?? x)) : undefined,
		}));
	return { options, updatedAt: j.fetched_at, source: 'Codex App 的模型缓存（由 Codex 自动更新）' };
}

function dshCacheFile(cfg: Config): string {
	return path.join(cfg.workRoot, 'model-cache.json');
}

const DSH_FALLBACK: ModelOption[] = [{ value: 'deepseek-flash', label: 'deepseek-flash（DSH 默认）' }];

function dshLabel(id: string): ModelOption {
	if (id === 'deepseek-flash') return { value: id, label: 'deepseek-flash（DSH 默认，便宜快速）' };
	if (/pro/i.test(id)) return { value: id, label: `${id}（更强，更贵）` };
	return { value: id, label: id };
}

export function dshModels(cfg: Config): AgentModels {
	const c = readJson(dshCacheFile(cfg));
	if (Array.isArray(c?.ids) && c.ids.length) {
		return { options: c.ids.map(dshLabel), updatedAt: c.updatedAt, source: 'DeepSeek 官方模型列表' };
	}
	return { options: DSH_FALLBACK, source: '内置默认（点“刷新模型列表”从 DeepSeek 获取）' };
}

// 只查询列表，不调用模型、不花钱；key 只放在请求头里
export async function refreshDshModels(cfg: Config): Promise<AgentModels> {
	const key = readKey(path.join(cfg.workRoot, cfg.agents.dsh.keyFile));
	const r = await fetch('https://api.deepseek.com/models', { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10_000) });
	if (!r.ok) throw new Error(`DeepSeek 模型列表获取失败（${r.status}）`);
	const j = (await r.json()) as { data?: { id?: string }[] };
	const ids = (j.data ?? []).map((m) => String(m.id ?? '')).filter((id) => /^[\w.:-]{1,60}$/.test(id));
	if (!ids.length) throw new Error('DeepSeek 返回的模型列表是空的');
	fs.writeFileSync(dshCacheFile(cfg), JSON.stringify({ ids, updatedAt: new Date().toISOString() }, null, '\t'), 'utf8');
	return dshModels(cfg);
}

function geminiCacheFile(cfg: Config): string {
	return path.join(cfg.workRoot, 'model-cache-gemini.json');
}

// agy models 的输出（2026-12-02 实测）：第一行 “Fetching available models...”，之后每行 “模型名<TAB>显示名”，
// 例如 gemini-4-hydrogen-high<TAB>Gemini 4 Hydrogen (High)。思考强度已经写在模型名里
export function parseAgyModels(text: string): ModelOption[] {
	const out: ModelOption[] = [];
	for (const line of text.split(/\r?\n/)) {
		const [id, label] = line.split('\t').map((x) => x?.trim());
		if (!id || !label || !/^[\w.:-]{1,60}$/.test(id) || out.some((o) => o.value === id)) continue;
		out.push({ value: id, label, description: '思考强度已经写在模型名里（Low / Medium / High…），下面的“思考强度”一般留空' });
	}
	return out;
}

// 同一份 agy models 列表分给两家：claude 开头的归 agy-claude（用 Antigravity 的另一组额度），gemini 开头的归 gemini
function agyModels(cfg: Config, claudeSide: boolean): AgentModels {
	const c = readJson(geminiCacheFile(cfg));
	const all: ModelOption[] = Array.isArray(c?.options) ? c.options : [];
	// 两边都只收自己那家的模型；别的名字（例如已下架的 GPT-OSS）哪边都不放
	const options = all.filter((o) => (claudeSide ? /^claude/i : /^gemini/i).test(o.value));
	if (options.length) return { options, updatedAt: c.updatedAt, source: 'agy models（Antigravity 账号可用的模型）' };
	return { options: [], source: '还没查过（启用后点“刷新模型列表”，用 agy models 获取）' };
}
export const geminiModels = (cfg: Config): AgentModels => agyModels(cfg, false);
export const agyClaudeModels = (cfg: Config): AgentModels => agyModels(cfg, true);

// 只列模型，不调用模型、不花额度
export async function refreshGeminiModels(cfg: Config): Promise<AgentModels> {
	const exe = resolveGemini((cfg.agents.gemini ?? cfg.agents['agy-claude'])?.command);
	if (!exe || !fs.existsSync(exe)) throw new Error('找不到 agy.exe（Antigravity 命令行）');
	const r = await run(exe, ['models'], { cwd: cfg.workRoot, env: workerEnv({}), timeoutMs: 60_000 });
	const options = parseAgyModels(r.stdout);
	if (!options.length) throw new Error(`agy models 没有返回模型：${(r.stderr || r.stdout).trim().slice(0, 200)}`);
	fs.writeFileSync(geminiCacheFile(cfg), JSON.stringify({ options, updatedAt: new Date().toISOString() }, null, '\t'), 'utf8');
	return geminiModels(cfg);
}

export function allModels(cfg: Config) {
	return { dsh: dshModels(cfg), claude: claudeModels(), codex: codexModels(), gemini: geminiModels(cfg), 'agy-claude': agyClaudeModels(cfg) };
}
