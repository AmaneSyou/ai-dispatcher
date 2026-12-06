// 第 3b 步测试共用：按目录 / 任务名分剧本的假代理。全在临时目录里，不调用任何真实 AI
import path from 'node:path';
import type { Adapter, AgentRunInput, AgentRunResult } from '../src/adapters/types.ts';
import type { Env } from './team-helpers.ts';
import { result } from './team-helpers.ts';

export type Act = (i: AgentRunInput, round: number) => Partial<AgentRunResult> | void | Promise<Partial<AgentRunResult> | void>;

// 按目录 / 任务名分剧本的假代理：组长目录（…\组长）走 leader；组员按这一轮的任务标题找剧本（第几次做这件活用第几步）
export function roleAdapter(env: Env, name: string, leader: Act | null, items: Record<string, Act[]>): Adapter & { leaderInputs: AgentRunInput[]; itemInputs: Record<string, AgentRunInput[]> } {
	const leaderInputs: AgentRunInput[] = [];
	const itemInputs: Record<string, AgentRunInput[]> = {};
	return {
		name,
		leaderInputs,
		itemInputs,
		async run(input) {
			if (path.basename(input.worktree) === '组长') {
				if (!leader) throw new Error(`${name} 没有组长剧本`);
				leaderInputs.push(input);
				return result((await leader(input, leaderInputs.length)) ?? {});
			}
			const title = env.store.getTask(input.taskId)?.title ?? '';
			const steps = items[title];
			if (!steps) throw new Error(`${name} 没有「${title}」的剧本`);
			const list = (itemInputs[title] ??= []);
			list.push(input);
			const step = steps[list.length - 1];
			if (!step) throw new Error(`${name} 做「${title}」第 ${list.length} 轮没有剧本`);
			return result((await step(input, list.length)) ?? {});
		},
	};
}
