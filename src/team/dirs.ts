// 蜂窝目录布局（架构第 4 节）和每个隔间里的 .hive 工具目录（第 7.2 节）
//   <蜂窝根>\<项目>-<编号>\
//     共享区\  组聊记录.md  认领表.json  交接.md  原文\
//     组长\    组长的 git 副本（分离 HEAD）
//     隔间\#1-dsh\  组员的 git 副本
//     备份\
import fs from 'node:fs';
import path from 'node:path';
import { branchExists, git } from '../git.ts';
import { atomicWrite, ensureRealDir } from './paths.ts';

export function teamLayout(teamDir: string) {
	const shared = path.join(teamDir, '共享区');
	return {
		root: teamDir,
		shared,
		chatLog: path.join(shared, '组聊记录.md'),
		claimsJson: path.join(shared, '认领表.json'),
		handoff: path.join(shared, '交接.md'),
		raw: path.join(shared, '原文'),
		leader: path.join(teamDir, '组长'),
		cubicles: path.join(teamDir, '隔间'),
		backup: path.join(teamDir, '备份'),
	};
}

export const cubicleDir = (teamDir: string, idx: number, agent: string): string => path.join(teamLayout(teamDir).cubicles, `#${idx}-${agent}`);

export function hivePaths(dir: string) {
	const h = path.join(dir, '.hive');
	return {
		root: h,
		script: path.join(h, 'hive.mjs'),
		gitignore: path.join(h, '.gitignore'),
		me: path.join(h, 'me.json'),
		heartbeat: path.join(h, 'heartbeat'),
		outbox: path.join(h, 'outbox'),
		outboxDone: path.join(h, 'outbox', 'done'),
		outboxBad: path.join(h, 'outbox', 'bad'),
		inbox: path.join(h, 'inbox'),
		inboxRead: path.join(h, 'inbox', 'read'),
		state: path.join(h, 'state'),
		drafts: path.join(h, 'drafts'),
		refs: path.join(h, 'refs'),
		misc: path.join(h, '杂物'),
	};
}

// 组员工具的源文件；每一轮开工前覆盖复制进隔间（被 AI 改了也没用：调度器不信它发来的身份）
export const HIVE_SOURCE = path.join(import.meta.dirname, 'hive.mjs');

// 只给 hive.mjs 自己用（调度器不信这里的任何字段，身份按发件箱所在目录认）
export type HiveMe = { v: 1; team: number; idx: number; role: 'leader' | 'member'; agent: string; askWaitSec: number; claimWaitSec: number };

// 中转会读写的那几个文件夹（.hive 本身和它下面的）：必须是真文件夹，不能是目录联接 / 符号链接
export const hiveDirs = (dir: string): string[] => {
	const h = hivePaths(dir);
	return [h.root, h.outbox, h.outboxDone, h.outboxBad, h.inbox, h.inboxRead, h.state];
};

// 这个隔间的 .hive 能不能放心读写：有一层是链接（或者该是文件夹的地方是个文件）就返回问题说明，没问题返回 null。
// 不存在的文件夹不算问题（中转写的时候会建真文件夹）
export function hiveUnsafe(dir: string): string | null {
	for (const d of [dir, ...hiveDirs(dir)]) {
		let st: fs.Stats;
		try {
			st = fs.lstatSync(d);
		} catch {
			continue;
		}
		if (st.isSymbolicLink()) return `${d} 是目录联接或链接`;
		if (!st.isDirectory()) return `${d} 不是文件夹`;
	}
	return null;
}

// 内容一样就不写（杀毒软件常以“只许读”打开刚复制的 .mjs，每轮都覆盖容易撞上）；要写就“写临时文件再改名”，
// 目标原来是链接 / 硬链接也只替换这一项，不会写进它指向的文件
function writeIfChanged(file: string, content: Buffer): void {
	try {
		const st = fs.lstatSync(file);
		if (!st.isSymbolicLink() && st.isFile() && st.nlink <= 1 && st.size === content.length && fs.readFileSync(file).equals(content)) return;
	} catch {
		// 不存在：照写
	}
	atomicWrite(file, content);
}

// 建好 / 补齐 .hive：工具脚本、.gitignore（内容 *，整个目录不进 git）、me.json、各子文件夹。
// 组员把哪一层换成了链接，这里只删掉链接本身、建回真文件夹（不碰链接指向的地方）
export function installHive(dir: string, me: HiveMe): void {
	const h = hivePaths(dir);
	ensureRealDir(h.root);
	for (const d of [h.outbox, h.outboxDone, h.outboxBad, h.inbox, h.inboxRead, h.state, h.drafts, h.refs]) ensureRealDir(d);
	writeIfChanged(h.gitignore, Buffer.from('*\n', 'utf8'));
	writeIfChanged(h.script, fs.readFileSync(HIVE_SOURCE));
	writeIfChanged(h.me, Buffer.from(`${JSON.stringify(me, null, '\t')}\n`, 'utf8'));
}

export function ensureTeamDirs(teamDir: string): void {
	const l = teamLayout(teamDir);
	for (const d of [l.shared, l.raw, l.cubicles, l.backup]) fs.mkdirSync(d, { recursive: true });
}

// 建组员的隔间：git worktree，当前分支 branch（不存在就从 startRef 拉出来）。目录已经是这个仓库的副本就不动。
// 目录被人删掉了、登记还在：先 prune 再在原路径重建（会话按目录绑定，必须原路径）
export async function addCubicleWorktree(gitBin: string, repo: string, dir: string, branch: string, startRef: string): Promise<string> {
	if (!fs.existsSync(path.join(dir, '.git'))) {
		await git(gitBin, repo, ['worktree', 'prune']);
		fs.mkdirSync(path.dirname(dir), { recursive: true });
		if (await branchExists(gitBin, repo, branch)) await git(gitBin, repo, ['worktree', 'add', dir, branch]);
		else await git(gitBin, repo, ['worktree', 'add', '-b', branch, dir, startRef]);
	}
	return (await git(gitBin, dir, ['rev-parse', 'HEAD'])).trim();
}

// 组长目录：分离 HEAD 的副本（组长不在这里改代码）
export async function addLeaderWorktree(gitBin: string, repo: string, dir: string, ref: string): Promise<string> {
	if (!fs.existsSync(path.join(dir, '.git'))) {
		await git(gitBin, repo, ['worktree', 'prune']);
		fs.mkdirSync(path.dirname(dir), { recursive: true });
		await git(gitBin, repo, ['worktree', 'add', '--detach', dir, ref]);
	}
	return (await git(gitBin, dir, ['rev-parse', 'HEAD'])).trim();
}
