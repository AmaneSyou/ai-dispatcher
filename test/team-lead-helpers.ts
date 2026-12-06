// 第 2b 步测试共用：真的 Runner（开着工作组）+ 按目录分派的假代理（组长目录 / 组员隔间各走各的剧本）。
// 全在临时目录里，不调用任何真实 AI，代跑命令用假的执行器
import fs from 'node:fs';
import path from 'node:path';
import type { Adapter, AgentRunInput, AgentRunResult } from '../src/adapters/types.ts';
import { Runner } from '../src/runner.ts';
import type { TeamHubOptions } from '../src/team/hub.ts';
import type { PermExec } from '../src/team/perms.ts';
import type { Env } from './team-helpers.ts';
import { result } from './team-helpers.ts';

type Step = (i: AgentRunInput) => Partial<AgentRunResult> | void | Promise<Partial<AgentRunResult> | void>;

// 组长目录（…\组长）里跑的走 leader 剧本，别的走 member 剧本；inputs 记下每一轮
export function splitAdapter(leader: Step[], member: Step[], name = 'dsh'): Adapter & { leaderInputs: AgentRunInput[]; memberInputs: AgentRunInput[] } {
	const leaderInputs: AgentRunInput[] = [];
	const memberInputs: AgentRunInput[] = [];
	return {
		name,
		leaderInputs,
		memberInputs,
		async run(input) {
			const isLeader = path.basename(input.worktree) === '组长';
			const list = isLeader ? leaderInputs : memberInputs;
			list.push(input);
			const step = (isLeader ? leader : member)[list.length - 1];
			if (!step) throw new Error(`${isLeader ? '组长' : '组员'}第 ${list.length} 轮没有剧本`);
			return result((await step(input)) ?? {});
		},
	};
}

// 测试里叫醒要快：不防抖、不隔开，ask 最多等 20 秒
export function fastTeam(env: Env, over: Record<string, unknown> = {}): void {
	env.cfg.team = { ...env.cfg.team, wakeDebounceSeconds: 0, wakeMinGapSeconds: 0, askWaitSeconds: 20, sharedToolsDir: path.join(env.root, '共用工具'), ...over };
}

// 记下每次代跑的命令，不真的跑
export function fakeExec(ok = true, output = '装好了 dayjs@1.11.0'): PermExec & { calls: { cmd: string; cwd: string }[] } {
	const calls: { cmd: string; cwd: string }[] = [];
	const f = (async (cmd: string, cwd: string) => {
		calls.push({ cmd, cwd });
		return { ok, output };
	}) as PermExec & { calls: { cmd: string; cwd: string }[] };
	f.calls = calls;
	return f;
}

// 默认的代跑执行器一被调用就报错（绝不会真的去装东西、联网）；要测代跑的测试显式传 fakeExec()
export const noExec: PermExec = async (cmd) => {
	throw new Error(`测试没有传假的执行器，却要代跑命令：${cmd}`);
};

export function leadRunner(env: Env, adapters: Record<string, Adapter>, opts: TeamHubOptions = {}): { runner: Runner; logs: string[] } {
	const logs: string[] = [];
	const runner = new Runner({ cfg: env.cfg, store: env.store, adapters, log: (m) => logs.push(m), teamOptions: { viewGapMs: 0, permExec: noExec, ...opts } });
	return { runner, logs };
}

// 手动推进一步：中转扫一遍（叫醒组长）→ 派活并等这一批跑完 → 再扫一遍（写回复、推送）。不用后台泵，时序稳定
export async function step(runner: Runner): Promise<void> {
	runner.team.scanOnce();
	await runner.drain();
	runner.team.scanOnce();
}

// 后台每 30 毫秒：中转扫一遍 + 派一次活（相当于调度器在跑，但不起定时器、不做重启恢复）
export function pump(runner: Runner, ms = 30): () => void {
	const t = setInterval(() => {
		try {
			runner.team.scanOnce();
			runner.tick();
		} catch {
			// 测试里忽略
		}
	}, ms);
	return () => clearInterval(t);
}

// 默认最多等 60 秒（第 2b 步挑错测试9：机器忙时组长要跑好几轮，30 秒偶尔不够；条件满足就立刻返回，平时不变慢）
export async function until(cond: () => boolean, what: string, ms = 60_000): Promise<void> {
	const end = Date.now() + ms;
	while (!cond()) {
		if (Date.now() > end) throw new Error(`等不到：${what}`);
		await new Promise((r) => setTimeout(r, 30));
	}
}

// 在当前目录（假代理的工作区）里写草稿文件
export function draft(dir: string, name: string, text: string): string {
	const rel = `.hive/drafts/${name}`;
	fs.mkdirSync(path.join(dir, '.hive', 'drafts'), { recursive: true });
	fs.writeFileSync(path.join(dir, rel), text, 'utf8');
	return rel;
}

export const planText = (items: unknown[], extra: Record<string, unknown> = {}): string =>
	`看过代码了，先拆这几件。\n\`\`\`json\n${JSON.stringify({ summary: '先修 add', ...extra, items }, null, 2)}\n\`\`\``;
