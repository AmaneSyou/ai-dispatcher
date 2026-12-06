// 把组员做完的一件活合进工作组分支 team/<组>/main（架构第 11、12 节，第 3a 步）。和 src/merge.ts 合进项目主干一个思路：
// 1. 在临时副本里从工作组分支最新提交开始合并（冲突就放弃，工作组分支和项目主干都不受影响）
// 2. 设置里开着 team.mergeGates 时，在临时副本里重新跑项目的准备命令和验收命令（没通过就放弃）
// 3. 都通过后才移动工作组分支（用旧提交号做并发保护）。项目主干 / 你检出的分支全程不碰
// 和合进主干共用 src/merge.ts 的排队：同一时刻只有一个合并在移动分支。
// 重做是安全的：活的分支已经在工作组分支里了（上次合到一半调度器被关掉、分支已经移动过）就直接认成“已合并”
import type { Config } from '../config.ts';
import { teamOf, workPaths } from '../config.ts';
import type { Store, Task } from '../db.ts';
import { formatReport, runCommands } from '../gates.ts';
import { git } from '../git.ts';
import { advanceBase, dropTemp, serial, tempWorktree } from '../merge.ts';
import { run } from '../util.ts';
import { getTeam } from './store.ts';

export type TeamMergeResult =
	| { ok: true; sha: string | null; already: boolean }
	// conflict = 文本冲突；gates = 合并后检查没过；human = 守卫要人看（退出码 75）；error = 别的原因（git 出错、分支被动过）
	| { ok: false; kind: 'conflict' | 'gates' | 'human' | 'error'; message: string; conflicts: string[]; report: string | null };

// 临时副本的名字前缀（清理超过 1 小时的残留用）
export const TEAM_MERGE_PREFIX = '_merge-team';
// 正在用的合并临时副本（运行中顺带清理残留时跳过它们）
export const activeMergeTemps = new Set<string>();

// 有没有工作区检出着这个分支（你的项目文件夹、你用 git worktree add 另开的文件夹、某个隔间）：有的话不能直接移动分支指针，
// 不然那个工作区会显示一大堆“反向改动”（误提交就把别人的成果撤掉了），返回它的路径
export async function checkedOutAt(gitBin: string, repo: string, branch: string): Promise<string | null> {
	const out = await git(gitBin, repo, ['worktree', 'list', '--porcelain']);
	for (const block of out.split(/\n\s*\n/)) {
		const wt = /^worktree (.+)$/m.exec(block)?.[1]?.trim();
		const br = /^branch refs\/heads\/(.+)$/m.exec(block)?.[1]?.trim();
		if (wt && br === branch) return wt;
	}
	return null;
}

async function isAncestor(gitBin: string, repo: string, a: string, b: string): Promise<boolean> {
	const r = await run(gitBin, ['-C', repo, 'merge-base', '--is-ancestor', a, b], {});
	return r.code === 0;
}

// 活的分支已经在工作组分支里：找出当初那个合并提交（第二个父提交就是活的分支头）。没有改动的活没有合并提交，返回 null
async function findMergeCommit(gitBin: string, repo: string, head: string, tip: string): Promise<string | null> {
	const out = await git(gitBin, repo, ['rev-list', '--merges', '--ancestry-path', '--reverse', '--parents', `${head}..${tip}`]).catch(() => '');
	for (const line of out.split('\n')) {
		const [sha, , p2] = line.trim().split(/\s+/);
		if (sha && p2 === head) return sha;
	}
	return null;
}

export function mergeIntoTeam(cfg: Config, store: Store, taskId: number): Promise<TeamMergeResult> {
	return serial(() => doTeamMerge(cfg, store, taskId));
}

async function doTeamMerge(cfg: Config, store: Store, taskId: number): Promise<TeamMergeResult> {
	const fail = (kind: 'conflict' | 'gates' | 'human' | 'error', message: string, conflicts: string[] = [], report: string | null = null): TeamMergeResult => ({ ok: false, kind, message, conflicts, report });
	const t: Task | null = store.getTask(taskId);
	if (!t?.team_id) return fail('error', `#${taskId} 不是工作组的活`);
	const team = getTeam(store, t.team_id);
	const p = cfg.projects[t.project];
	if (!team || !p) return fail('error', `#${taskId} 的工作组或项目不在了`);
	if (!t.branch) return fail('error', `#${taskId} 没有分支，无法合并`);
	const repo = p.repo;
	let tip: string;
	let head: string;
	try {
		tip = (await git(cfg.git, repo, ['rev-parse', '--verify', `${team.team_branch}^{commit}`])).trim();
		head = (await git(cfg.git, repo, ['rev-parse', '--verify', `${t.branch}^{commit}`])).trim();
	} catch (e) {
		return fail('error', `找不到工作组分支或活的分支：${e instanceof Error ? e.message : String(e)}`);
	}
	if (await isAncestor(cfg.git, repo, head, tip)) return { ok: true, sha: await findMergeCommit(cfg.git, repo, head, tip), already: true };
	// 工作组分支被哪个文件夹检出着：不移动它，停下说清楚（第 3a 步挑错：原来只看项目文件夹）
	const holder = await checkedOutAt(cfg.git, repo, team.team_branch).catch(() => null);
	if (holder) return fail('error', `工作组分支 ${team.team_branch} 正检出在 ${holder}，调度器不能移动它。请在那个文件夹里切到别的分支（或删掉那个工作区）后再合`);
	let tmp: string;
	try {
		tmp = await tempWorktree(cfg, repo, tip, `team${team.id}-t${t.id}`);
	} catch (e) {
		return fail('error', `建合并用的临时副本失败：${e instanceof Error ? e.message : String(e)}`);
	}
	activeMergeTemps.add(tmp);
	try {
		const m = await run(cfg.git, ['-c', 'core.quotepath=false', 'merge', '--no-ff', '--no-edit', '-m', `工作组 #${team.id}：合并 #${t.id} ${t.title}`, t.branch], { cwd: tmp, timeoutMs: 120_000 });
		if (m.code !== 0) {
			const conflicts = (await run(cfg.git, ['-c', 'core.quotepath=false', 'diff', '--name-only', '--diff-filter=U'], { cwd: tmp })).stdout.split('\n').map((x) => x.trim()).filter(Boolean);
			await run(cfg.git, ['merge', '--abort'], { cwd: tmp });
			if (conflicts.length) return fail('conflict', `和工作组分支上别人的改动冲突：${conflicts.join('、')}`, conflicts);
			return fail('error', `合并失败：${(m.stderr || m.stdout).trim().slice(0, 300)}`);
		}
		if (teamOf(cfg).mergeGates) {
			const cargoTarget = workPaths(cfg).cargoTarget;
			const prep = p.setup?.length ? await runCommands(p.setup, tmp, { cargoTarget, stopOnFail: true }) : [];
			const results = prep.some((r) => !r.ok) ? prep : await runCommands(p.gates, tmp, { cargoTarget });
			if (results.some((r) => !r.ok)) {
				const report = formatReport({ ok: false, changed: [], lines: 0, results, warnings: [] });
				if (results.some((r) => r.human)) return fail('human', '合进工作组分支后的检查要求人工确认（验收守卫报告了异常）', [], report);
				return fail('gates', '和工作组分支上别人的改动放在一起后，检查没通过', [], report);
			}
		}
		const sha = (await git(cfg.git, tmp, ['rev-parse', 'HEAD'])).trim();
		// 工作组分支没有被谁检出（组长目录是分离 HEAD，组员各在自己活的分支上），这里直接移动分支指针；tip 做并发保护
		await advanceBase(cfg, repo, team.team_branch, tip, sha);
		return { ok: true, sha, already: false };
	} catch (e) {
		return fail('error', e instanceof Error ? e.message : String(e));
	} finally {
		await dropTemp(cfg, repo, tmp);
		activeMergeTemps.delete(tmp);
	}
}
