import fs from 'node:fs';
import { run } from './util.ts';

// 第 5d 步第三段：git worktree add / remove / prune / move 一次只跑一个。
// 同一个仓库里两个 worktree add 同时跑时，Windows 上 git 偶尔会读到另一个还没建好的登记目录而失败
// （“fatal: failed to read .git/worktrees/<另一个>/commondir: No error”，两件活同时开工时出现过）。这几条命令都很快，排队不影响速度
let worktreeQueue: Promise<unknown> = Promise.resolve();
const WORKTREE_WRITE = new Set(['add', 'remove', 'prune', 'move', 'repair']);
function queued<T>(fn: () => Promise<T>): Promise<T> {
	const next = worktreeQueue.then(fn, fn);
	worktreeQueue = next.catch(() => undefined);
	return next;
}

export async function git(gitBin: string, cwd: string, args: string[], timeoutMs = 120_000): Promise<string> {
	const exec = () => run(gitBin, ['-c', 'core.quotepath=false', ...args], { cwd, timeoutMs });
	const r = args[0] === 'worktree' && WORKTREE_WRITE.has(args[1] ?? '') ? await queued(exec) : await exec();
	if (r.code !== 0) {
		throw new Error(`git ${args.join(' ')} 失败（${r.code}）：${(r.stderr || r.stdout).trim()}`);
	}
	return r.stdout;
}

// 从基线分支的当前提交拉一个新分支和独立目录，worker 只在这个目录里干活
export async function createWorktree(gitBin: string, repo: string, baseBranch: string, dir: string, branch: string): Promise<string> {
	const sha = (await git(gitBin, repo, ['rev-parse', '--verify', `${baseBranch}^{commit}`])).trim();
	await git(gitBin, repo, ['worktree', 'add', '-b', branch, dir, sha]);
	return sha;
}

// 驳回后重试：把任务原来的分支重新检出到新目录，AI 能接着上一版改，而不是从零开始
export async function attachWorktree(gitBin: string, repo: string, dir: string, branch: string): Promise<void> {
	await git(gitBin, repo, ['worktree', 'prune']);
	await git(gitBin, repo, ['worktree', 'add', dir, branch]);
}

export async function branchExists(gitBin: string, repo: string, branch: string): Promise<boolean> {
	try {
		await git(gitBin, repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
		return true;
	} catch {
		return false;
	}
}

export async function headSha(gitBin: string, wt: string): Promise<string> {
	return (await git(gitBin, wt, ['rev-parse', 'HEAD'])).trim();
}

// 工作区（含未提交的改动）和某个提交相比有没有不同
export async function changedSince(gitBin: string, wt: string, sha: string, exclude?: string[]): Promise<boolean> {
	await stageAll(gitBin, wt, exclude);
	const out = await git(gitBin, wt, ['diff', '--cached', '--no-renames', '--name-only', sha]);
	return out.trim().length > 0;
}

// exclude：不加进暂存区的目录（工作组的活传 ['.hive']：组员工具和收发件箱绝不能进提交）。
// 这是第二层保护，第一层是 .hive\.gitignore 里的 *
export async function stageAll(gitBin: string, wt: string, exclude?: string[]): Promise<void> {
	if (!exclude?.length) {
		await git(gitBin, wt, ['add', '-A']);
		return;
	}
	await git(gitBin, wt, ['add', '-A', '--', '.', ...exclude.map((d) => `:(exclude)${d}`)]);
	// AI 自己用 git add -f 暂存了排除目录里的文件：撤出暂存区（只改暂存区，文件不动），不然会跟着提交
	await git(gitBin, wt, ['reset', '-q', '--', ...exclude]);
}

export async function changedFiles(gitBin: string, wt: string, baseSha: string): Promise<string[]> {
	const out = await git(gitBin, wt, ['diff', '--cached', '--no-renames', '--name-only', '-z', baseSha]);
	return out.split('\0').filter(Boolean);
}

export async function changedLines(gitBin: string, wt: string, baseSha: string): Promise<number> {
	const out = await git(gitBin, wt, ['diff', '--cached', '--no-renames', '--numstat', baseSha]);
	let total = 0;
	for (const line of out.split('\n')) {
		const [a, d] = line.split('\t');
		// 二进制文件显示为 "-"，按 0 计
		total += (Number(a) || 0) + (Number(d) || 0);
	}
	return total;
}

// worker 自己不能提交（沙盒挡住了主仓库的 .git），由调度器以 worker 身份代为提交
// noVerify：不跑项目自己的提交钩子（pre-commit 之类）。只给调度器退出时代存半成品用（第 5b 步挑错 安全 7：
// 钩子可能跑好几分钟、还会改文件，退出时等不起）；不传时和原来完全一样
export async function commitAll(gitBin: string, wt: string, message: string, author: string, exclude?: string[], opts: { noVerify?: boolean } = {}): Promise<string | null> {
	await stageAll(gitBin, wt, exclude);
	// 有排除目录时只看暂存区：排除掉的目录（.hive）里有没有改动都不算；没有排除时和原来一样
	const status = await git(gitBin, wt, exclude?.length ? ['diff', '--cached', '--name-only'] : ['status', '--porcelain']);
	if (!status.trim()) return null;
	await git(gitBin, wt, [
		'-c',
		`user.name=${author}`,
		'-c',
		'user.email=worker@dispatcher.local',
		'commit',
		...(opts.noVerify ? ['--no-verify'] : []),
		'-m',
		message,
	]);
	return (await git(gitBin, wt, ['rev-parse', 'HEAD'])).trim();
}

// git 删副本时会留下被忽略的目录（实测 pnpm 装的 node_modules 留在原地，几百 MB），所以最后再把整个目录删干净
export async function removeWorktree(gitBin: string, repo: string, dir: string): Promise<void> {
	try {
		await git(gitBin, repo, ['worktree', 'remove', '--force', dir]);
	} finally {
		if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
		await git(gitBin, repo, ['worktree', 'prune']).catch(() => '');
	}
}
