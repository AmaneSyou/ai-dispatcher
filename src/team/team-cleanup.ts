// 清理一个结束了的工作组（第 5 步，架构第 21.2 节第 6 条）和删 drop 分支（第 3b 步交接第 4、8 条）。
// 清理只在组 done / cancelled 时能做，要你确认：
//   - 先把每个组员隔间里还没另存的东西（没提交的改动、新文件、没合完的合并、不在任何分支上的提交）另存成 drop 分支（挑错 安全 1）；
//   - 组长目录、每个隔间、每个座位的 DSH 会话文件夹 → 放进回收站（绝不直接永久删除）。放之前先查：这个盘有没有回收站、
//     回收站是不是设成了“直接删除”、文件夹是不是比回收站还大——这几种情况 Windows 会不吭声直接永久删除，所以一律不动、告诉你（挑错 安全 2）；
//     再先把文件夹改一次名试试：有文件被占用就改不了名，整个不动（不会只挪走一半、也不会弹窗卡住；挑错 安全 3）；
//   - 只去掉这几个副本在仓库里的登记（不用 git worktree prune：它会顺手清掉别的副本的登记；不用 git worktree remove：它会永久删文件夹）；
//   - 分支、标签、备份 zip（备份\）、共享区（组聊记录、交接）一概不动。
// 从回收站还原回来的隔间：文件都在，但 git 登记已经去掉了，不能直接当 git 副本用（要接着用就在项目里重新 git worktree add）。
// drop 分支（组员没交的半成品 team/<组>/drop-…）只在你勾选确认后删；删之前先打一个 archive 标签
// （archive/team-<组>/<分支名最后一段>，指向分支原来的提交），删了也能用 git branch <名字> <标签> 找回来。
// 选“打标签”不选“写备份清单”：标签在仓库里，跟着仓库走、git 自己就能还原；清单文件容易和仓库分开丢掉
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Config } from '../config.ts';
import { workPaths } from '../config.ts';
import type { Store, Task } from '../db.ts';
import { git, stageAll } from '../git.ts';
import type { SweepFn } from '../sweep.ts';
import { defaultSweep, sweepFailLine, sweepLine } from '../sweep.ts';
import { run, timestampSlug } from '../util.ts';
import { teamLayout } from './dirs.ts';
import { oneLine } from './plain.ts';
import type { TeamRow } from './store.ts';
import { getTeam, insertMessage, membersOf, tx, unfinishedReleases } from './store.ts';

export class CleanupError extends Error {
	status: number;
	constructor(message: string, status = 400) {
		super(message);
		this.status = status;
	}
}

// 把一个文件夹放进回收站。正式运行用下面的 recycleToBin（后台起 PowerShell，不卡住调度器）；测试注入假的（断言被调用、没有永久删除）
export type RecycleFn = (dir: string) => void | Promise<void>;

// 放进回收站之前的检查 + 真的放（PowerShell，路径走环境变量，不经过命令行拼接）。
// 退出码：0 放好了（或只检查时：检查通过）；10～13 不能安全地放进回收站（Windows 会直接永久删除），没动；14 有文件被占用，没动；其他 出错
const RECYCLE_PS = `$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$p = $env:DISPATCHER_RECYCLE
try {
	$root = [IO.Path]::GetPathRoot($p)
	$drive = New-Object IO.DriveInfo($root)
	if ([string]$drive.DriveType -ne 'Fixed') { Write-Output "这个盘（$root）不是本机硬盘（是 $($drive.DriveType)），没有回收站"; exit 10 }
	foreach ($k in @('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer', 'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer')) {
		$pol = Get-ItemProperty -Path $k -ErrorAction SilentlyContinue
		if ($pol -and $pol.NoRecycleFiles -eq 1) { Write-Output '系统设置了“删除的文件不进回收站”'; exit 11 }
	}
	$vol = Get-CimInstance Win32_Volume -Filter ("DriveLetter='" + $root.Substring(0, 2) + "'")
	$guid = [regex]::Match([string]$vol.DeviceID, '\\{[0-9A-Fa-f-]+\\}').Value
	$bin = if ($guid) { Get-ItemProperty -Path ('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\BitBucket\\Volume\\' + $guid) -ErrorAction SilentlyContinue } else { $null }
	if (-not $bin -or $null -eq $bin.MaxCapacity) { Write-Output "读不到 $root 盘的回收站设置，不确定会不会直接永久删除"; exit 12 }
	if ($bin.NukeOnDelete -eq 1) { Write-Output "$root 盘的回收站设成了“不移到回收站，直接删除”"; exit 12 }
	$max = [int64]$bin.MaxCapacity * 1MB
	$size = (Get-ChildItem -LiteralPath $p -Recurse -Force -File -ErrorAction SilentlyContinue | Measure-Object -Property Length -Sum).Sum
	if ($null -eq $size) { $size = 0 }
	if ($size -gt $max * 0.8) { Write-Output ("文件夹有 {0:N1} GB，$root 盘的回收站只有 {1:N1} GB，放不下（Windows 会直接永久删除）" -f ($size / 1GB), ($max / 1GB)); exit 13 }
	# 先改一次名再改回来：有文件被占用（资源管理器、编辑器、终端开着）就改不了名，整个不动
	$probe = $p + '.dispatcher-probe-' + [Guid]::NewGuid().ToString('N').Substring(0, 6)
	try { [IO.Directory]::Move($p, $probe) } catch { Write-Output "有文件被别的程序占用（$($_.Exception.InnerException.Message)），先关掉开着它的程序"; exit 14 }
	[IO.Directory]::Move($probe, $p)
	if ($env:DISPATCHER_RECYCLE_CHECK_ONLY -eq '1') { Write-Output "检查通过：$size 字节"; exit 0 }
	Add-Type -AssemblyName Microsoft.VisualBasic
	[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($p, 'OnlyErrorDialogs', 'SendToRecycleBin')
	exit 0
} catch { Write-Output "出错：$($_.Exception.Message)"; exit 1 }`;

export type RecycleCheck = { ok: boolean; code: number | null; text: string };

// 只做检查、不动文件夹（测试和面板预检用）
export async function recycleCheck(dir: string): Promise<RecycleCheck> {
	return runRecycle(dir, true);
}

async function runRecycle(dir: string, checkOnly: boolean): Promise<RecycleCheck> {
	const encoded = Buffer.from(RECYCLE_PS, 'utf16le').toString('base64');
	const env = { ...process.env, DISPATCHER_RECYCLE: dir, DISPATCHER_RECYCLE_CHECK_ONLY: checkOnly ? '1' : '0' };
	const r = await run('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], { env, timeoutMs: 600_000 });
	return { ok: r.code === 0, code: r.code, text: oneLine(r.stdout || r.stderr || `退出码 ${r.code}`, 300) };
}

export const recycleToBin: RecycleFn = async (dir) => {
	const r = await runRecycle(dir, false);
	if (!r.ok || fs.existsSync(dir)) throw new Error(r.ok ? '放完以后文件夹还在' : r.text);
};

const seatHomeDir = (cfg: Config, teamId: number, idx: number): string => path.join(workPaths(cfg).dshHome, `team-${teamId}-m${idx}`);
const norm = (p: string) => path.resolve(p).toLowerCase();
const inside = (child: string, parent: string) => norm(child).startsWith(`${norm(parent)}${path.sep}`);

// 这个文件夹能不能清理：必须在这个组的组目录里、或者是 DSH 会话目录下这个组自己的 team-<组>-m<座位>；
// 不能是联接 / 符号链接（不然送进回收站的可能是它指向的别处）。不能清理返回原因（挑错 安全 6）
export function unsafeTarget(cfg: Config, team: TeamRow, dir: string): string | null {
	const home = workPaths(cfg).dshHome;
	const ok = (team.dir && inside(dir, team.dir)) || (inside(dir, home) && new RegExp(`^team-${team.id}-m\\d+$`, 'i').test(path.basename(dir)) && norm(path.dirname(dir)) === norm(home));
	if (!ok) return `不在这个组的组目录（${team.dir}）或 DSH 会话目录里`;
	try {
		if (fs.lstatSync(dir).isSymbolicLink()) return '是联接 / 快捷链接，指向别处，不动';
	} catch {
		return '读不到';
	}
	return null;
}

function rawTargets(cfg: Config, store: Store, team: TeamRow): string[] {
	const out: string[] = [];
	for (const m of membersOf(store, team.id)) {
		out.push(m.dir);
		out.push(m.dsh_home || seatHomeDir(cfg, team.id, m.idx));
	}
	const lead = team.leader_task_id ? store.getTask(team.leader_task_id) : null;
	if (lead?.dsh_home) out.push(lead.dsh_home);
	const seen = new Set<string>();
	return out.filter((d) => {
		if (!d) return false;
		const k = norm(d);
		if (seen.has(k)) return false;
		seen.add(k);
		return fs.existsSync(d);
	});
}

// 这个组清理时会放进回收站的文件夹（还在的、而且在该在的地方）
export function cleanupTargets(cfg: Config, store: Store, team: TeamRow): string[] {
	return rawTargets(cfg, store, team).filter((d) => !unsafeTarget(cfg, team, d));
}

export const canCleanup = (cfg: Config, store: Store, team: TeamRow): boolean => ['done', 'cancelled'].includes(team.status) && cleanupTargets(cfg, store, team).length > 0;

// ---------- 隔间里没交的改动另存成 drop 分支 ----------

export type SavedLeftover = { idx: number; dir: string; branch: string; sha: string };

// 一个隔间里还没另存的东西：没提交的改动、新文件（.hive 除外）、没合完的合并、不在任何分支 / 标签上的提交。
// 原样另存成 team/<组>/drop-m<座位>-end-<时间>（只动隔间自己的暂存区，文件不动）。没有要存的返回 null；存不了抛错
export async function saveSeatLeftovers(gitBin: string, repo: string, team: TeamRow, idx: number, dir: string, why: string): Promise<SavedLeftover | null> {
	if (!fs.existsSync(path.join(dir, '.git'))) return null;
	const st = await run(gitBin, ['-C', dir, '-c', 'core.quotepath=false', 'status', '--porcelain', '--untracked-files=all'], {});
	if (st.code !== 0) throw new Error(`看不了 ${dir} 里的改动：${oneLine(st.stderr || st.stdout, 200)}`);
	const dirty = st.stdout
		.split('\n')
		.filter((l) => l.length > 3)
		.map((l) => l.slice(3).replace(/^"|"$/g, '').replace(/\\/g, '/'))
		.filter((f) => !f.startsWith('.hive/') && f !== '.hive');
	const head = (await run(gitBin, ['-C', dir, 'rev-parse', '-q', '--verify', 'HEAD'], {})).stdout.trim();
	const mergeHead = (await run(gitBin, ['-C', dir, 'rev-parse', '-q', '--verify', 'MERGE_HEAD'], {})).stdout.trim();
	let sha = '';
	if (dirty.length || mergeHead) {
		await stageAll(gitBin, dir, ['.hive']);
		const tree = (await git(gitBin, dir, ['write-tree'])).trim();
		const parents = [...(head ? ['-p', head] : []), ...(mergeHead ? ['-p', mergeHead] : [])];
		sha = (await git(gitBin, dir, ['-c', 'user.name=dispatcher', '-c', 'user.email=worker@dispatcher.local', 'commit-tree', tree, ...parents, '-m', `[未完成] ${idx} 号座位隔间里没交的改动（${why}由调度器另存）`])).trim();
	} else if (head) {
		// 没改动：HEAD 在不在哪个分支 / 标签里（分离 HEAD 上自己做的提交，隔间一删就找不回来了）
		const refs = await run(gitBin, ['-C', repo, 'for-each-ref', '--count=1', '--contains', head, 'refs/heads', 'refs/tags'], {});
		if (refs.code !== 0) throw new Error(`查不了 ${dir} 的提交在不在分支上：${oneLine(refs.stderr || refs.stdout, 200)}`);
		if (refs.stdout.trim()) return null;
		sha = head;
	} else return null;
	const branch = `team/${team.id}/drop-m${idx}-end-${timestampSlug()}`;
	const name = (await run(gitBin, ['-C', repo, 'rev-parse', '-q', '--verify', `refs/heads/${branch}`], {})).stdout.trim() ? `${branch}-${Math.random().toString(16).slice(2, 6)}` : branch;
	await git(gitBin, repo, ['branch', name, sha]);
	return { idx, dir, branch: name, sha };
}

// 这个组所有组员隔间里没交的东西都另存（收尾写交接前、清理前各做一次；已经存过、没再改的不会重复存）
export async function saveTeamLeftovers(cfg: Config, store: Store, team: TeamRow, why = '收尾时'): Promise<SavedLeftover[]> {
	const repo = cfg.projects[team.project]?.repo;
	if (!repo) return [];
	const out: SavedLeftover[] = [];
	for (const m of membersOf(store, team.id)) {
		if (m.role !== 'member' || !m.dir || !fs.existsSync(m.dir)) continue;
		const s = await saveSeatLeftovers(cfg.git, repo, team, m.idx, m.dir, why);
		if (s) out.push(s);
	}
	return out;
}

// ---------- 清理 ----------

export type CleanupResult = { recycled: string[]; failed: { dir: string; why: string }[]; saved: SavedLeftover[]; message: string };

// git 副本在仓库里的登记目录（.git 文件里写的 gitdir），不是 git 副本返回 null
function worktreeAdmin(dir: string): string | null {
	try {
		const s = fs.readFileSync(path.join(dir, '.git'), 'utf8');
		const m = /^gitdir:\s*(.+)$/m.exec(s);
		return m ? path.resolve(dir, m[1].trim()) : null;
	} catch {
		return null;
	}
}

// opts.sweep：放进回收站之前清扫命令行带这些文件夹的残留 AI 进程（第 5c 步，冒烟 K10；它们占着文件夹会让回收失败）。
// 不写 = 正式的清扫（只在 Windows 上做；node --test 的测试进程里不写 = 不扫，见 defaultSweep）；false = 不扫
export async function cleanupTeam(cfg: Config, store: Store, teamId: number, opts: { recycle?: RecycleFn; sweep?: SweepFn | false } = {}): Promise<CleanupResult> {
	const team = getTeam(store, teamId);
	if (!team) throw new CleanupError(`没有工作组 #${teamId}`, 404);
	if (!['done', 'cancelled'].includes(team.status)) throw new CleanupError(`工作组 #${teamId} 还没结束（只有完成或取消了的组能清理文件夹）`);
	// 取消时隔间里做到一半的改动还没另存成 drop 分支、合主干 / 退回还没走完：先等
	const saving = store.db.prepare(`select 1 from tasks where team_id = ? and kind != 'team-lead' and status = 'cancelled' and worktree is not null limit 1`).get(teamId);
	if (saving) throw new CleanupError('调度器还在把隔间里做到一半的改动另存成 drop 分支，等一会儿（调度器开着时一般几秒）再清理');
	if (store.db.prepare(`select 1 from tasks where team_id = ? and status in ('running', 'gating', 'reviewing') limit 1`).get(teamId)) throw new CleanupError('这个组还有活在跑，等它停下再清理');
	// 只看发给调度器的请求：“等你批”的组长合主干（dst = user）不是“在处理”（第 5b 步挑错 正确性 4 / 安全 9；组完成时那条也已经作废）
	if (unfinishedReleases(store).some((r) => r.team_id === teamId) || store.db.prepare(`select 1 from team_messages where team_id = ? and kind in ('merge_main', 'rollback_req') and state = 'pending' and dst = 'dispatcher' limit 1`).get(teamId))
		throw new CleanupError('合主干 / 退回还在处理，等它结束再清理');
	if (cleaning.has(teamId)) throw new CleanupError('这个组正在清理，等它做完');
	cleaning.add(teamId);
	try {
		const repo = cfg.projects[team.project]?.repo;
		// 第 5c 步（冒烟 K10）：最先结束还占着这些文件夹的残留进程（中止时整树结束漏掉的孤儿）。
		// 放在另存 drop 分支之前（挑错 正确性 3 / 安全 4）：残留进程还在写文件时另存的是半截内容；它锁着文件时另存会失败、整个清理中止，清扫就永远轮不到。
		// 清扫只结束进程、不动文件。出错不挡清理，写进结果里（放不进回收站的照样会写原因）
		let swept = '';
		const sweepTargets = rawTargets(cfg, store, team).filter((d) => !unsafeTarget(cfg, team, d));
		const sweepFn = opts.sweep ?? defaultSweep();
		if (sweepFn !== false && sweepTargets.length) {
			const res = await sweepFn(sweepTargets).catch((e: unknown) => ({ killed: [], failed: [], error: e instanceof Error ? e.message : String(e) }));
			if (res.killed.length) swept += `。清理前结束了 ${res.killed.length} 个还占着文件夹的残留进程：${sweepLine(res)}`;
			if (res.failed?.length) swept += `。有 ${res.failed.length} 个占着文件夹的残留进程没结束掉：${sweepFailLine(res)}`;
			if (res.error) swept += `。查残留进程没做成（${oneLine(res.error, 120)}）；如果有文件夹放不进回收站，多半是还有程序占着它，关掉相关窗口或重启电脑后再点清理`;
		}
		// 先把隔间里没交的东西另存成 drop 分支（存不了就整个不清理，绝不先丢）
		let saved: SavedLeftover[] = [];
		try {
			saved = await saveTeamLeftovers(cfg, store, team, '清理前');
		} catch (e) {
			throw new CleanupError(`隔间里还有没另存的改动，另存成 drop 分支时出错，这次什么都没清理：${oneLine(e instanceof Error ? e.message : String(e), 200)}${swept}`);
		}
		const recycle = opts.recycle ?? recycleToBin;
		const all = rawTargets(cfg, store, team);
		const targets = all.filter((d) => !unsafeTarget(cfg, team, d));
		const recycled: string[] = [];
		const failed: { dir: string; why: string }[] = all.filter((d) => unsafeTarget(cfg, team, d)).map((d) => ({ dir: d, why: unsafeTarget(cfg, team, d)! }));
		for (const dir of targets) {
			const admin = worktreeAdmin(dir);
			try {
				await recycle(dir);
				recycled.push(dir);
			} catch (e) {
				failed.push({ dir, why: e instanceof Error ? e.message : String(e) });
				continue;
			}
			// 只去掉这一个副本在仓库里的登记（文件夹已经进了回收站；登记目录在 .git\worktrees\ 下，只有 git 的记录，不是你的文件）
			if (repo && admin && !fs.existsSync(dir) && /[\\/]worktrees[\\/][^\\/]+$/.test(admin) && fs.existsSync(admin)) {
				try {
					const back = fs.readFileSync(path.join(admin, 'gitdir'), 'utf8').trim();
					if (norm(path.dirname(path.resolve(admin, back))) === norm(dir)) fs.rmSync(admin, { recursive: true, force: true });
				} catch {
					// 登记没去掉：git worktree list 里会显示成“可以清掉的”，不影响别的
				}
			}
		}
		const keep = `分支、标签、备份（${teamLayout(team.dir).backup}）、共享区（组聊记录、交接）都没动`;
		const savedText = saved.length ? `。隔间里没交的改动先另存成了 drop 分支：${saved.map((s) => s.branch).join('、')}` : '';
		const failText = `${failed.length ? `。有 ${failed.length} 个没动：${failed.map((f) => `${f.dir}（${oneLine(f.why, 120)}）`).join('；')}` : ''}${swept}`;
		const message = recycled.length
			? `工作组 #${teamId} 清理了 ${recycled.length} 个文件夹，放进了回收站（文件能从回收站找回；找回来的隔间已经不是 git 副本，只能当普通文件看）；${keep}${savedText}${failText}`
			: failed.length
				? `工作组 #${teamId} 的文件夹都没放进回收站${savedText}${failText}`
				: `工作组 #${teamId} 没有要清理的文件夹（已经清理过了）${savedText}`;
		const at = new Date().toISOString();
		tx(store, () => insertMessage(store, teamId, { src: 'user', dst: 'all', kind: 'system', state: 'logged', data: { cleanup: { recycled, failed: failed.map((f) => f.dir), saved: saved.map((s) => s.branch) } }, plain: `【清理】${message}`, created_at: at }));
		return { recycled, failed, saved, message };
	} finally {
		cleaning.delete(teamId);
	}
}
const cleaning = new Set<number>();

// ---------- drop 分支 ----------

const DROP_RE = (teamId: number) => new RegExp(`^team/${teamId}/drop-[A-Za-z0-9._-]+$`);

// 这个组的 drop 分支（同步：只读本地分支列表，几十毫秒）
export function listDropBranches(cfg: Config, team: TeamRow): string[] {
	return dropBranchInfo(cfg, team).map((d) => d.branch);
}

// drop 分支和面板上要显示的说明（哪件活、什么时候存的、提交说明）
export type DropInfo = { branch: string; task: number | null; seat: number | null; at: string; subject: string };
export function dropBranchInfo(cfg: Config, team: TeamRow, store?: Store): (DropInfo & { title?: string })[] {
	const repo = cfg.projects[team.project]?.repo;
	if (!repo) return [];
	const r = spawnSync(cfg.git, ['-C', repo, '-c', 'core.quotepath=false', 'for-each-ref', '--format=%(refname:short)%09%(committerdate:iso-strict)%09%(subject)', `refs/heads/team/${team.id}/drop-*`], { encoding: 'utf8', timeout: 20_000, windowsHide: true });
	return (r.status === 0 ? r.stdout : '')
		.split('\n')
		.map((x) => x.trim())
		.filter(Boolean)
		.map((line) => {
			const [branch, at, ...rest] = line.split('\t');
			const tail = branch.split('/').pop() ?? '';
			const task = /^drop-t(\d+)/.exec(tail)?.[1];
			const seat = /^drop-m(\d+)/.exec(tail)?.[1];
			const info: DropInfo & { title?: string } = { branch, task: task ? Number(task) : null, seat: seat ? Number(seat) : null, at: at ?? '', subject: rest.join('\t') };
			const t: Task | null = store && info.task ? store.getTask(info.task) : null;
			if (t && t.team_id === team.id) info.title = t.title;
			return info;
		})
		.filter((d) => DROP_RE(team.id).test(d.branch));
}

export const archiveTagName = (teamId: number, branch: string): string => `archive/team-${teamId}/${branch.split('/').pop()}`;

export type DropDeleteResult = { deleted: { branch: string; tag: string; sha: string }[]; refused: { branch: string; why: string }[]; message: string };

// 删你勾选的 drop 分支：只认 team/<这个组>/drop-… 这种名字；先打 archive 标签再 git branch -D。confirm 不是 true 就什么都不删
export async function deleteDropBranches(cfg: Config, store: Store, teamId: number, names: string[], confirm: boolean): Promise<DropDeleteResult> {
	const team = getTeam(store, teamId);
	if (!team) throw new CleanupError(`没有工作组 #${teamId}`, 404);
	if (!confirm) throw new CleanupError('要删 drop 分支得先确认（面板上勾选后点确认；命令行加 --yes）。不确认就不删');
	if (!['wrapping', 'done', 'cancelled'].includes(team.status)) throw new CleanupError('只有在收尾或已经结束的组才能删 drop 分支');
	const repo = cfg.projects[team.project]?.repo;
	if (!repo) throw new CleanupError(`项目 ${team.project} 不在设置里了`);
	const list = (Array.isArray(names) ? names : []).map((x) => String(x).trim()).filter(Boolean);
	if (!list.length) throw new CleanupError('没选要删哪几个 drop 分支');
	const deleted: DropDeleteResult['deleted'] = [];
	const refused: DropDeleteResult['refused'] = [];
	for (const b of [...new Set(list)]) {
		if (!DROP_RE(team.id).test(b)) {
			refused.push({ branch: b, why: `只能删这个组的 drop 分支（team/${team.id}/drop-…）` });
			continue;
		}
		const sha = (await run(cfg.git, ['-C', repo, 'rev-parse', '-q', '--verify', `refs/heads/${b}`], {})).stdout.trim();
		if (!sha) {
			refused.push({ branch: b, why: '没有这个分支（可能已经删了）' });
			continue;
		}
		let tag = archiveTagName(team.id, b);
		const had = (await run(cfg.git, ['-C', repo, 'rev-parse', '-q', '--verify', `refs/tags/${tag}^{commit}`], {})).stdout.trim();
		if (had && had !== sha) tag = `${tag}-${Date.now()}`;
		if (!had || had !== sha) {
			const t = await run(cfg.git, ['-C', repo, 'tag', tag, sha], {});
			if (t.code !== 0) {
				refused.push({ branch: b, why: `打 archive 标签失败，没删：${oneLine(t.stderr || t.stdout, 120)}` });
				continue;
			}
		}
		const d = await run(cfg.git, ['-C', repo, 'branch', '-D', b], {});
		if (d.code !== 0) {
			refused.push({ branch: b, why: `git 没删掉（可能有副本正检出着它）：${oneLine(d.stderr || d.stdout, 120)}` });
			continue;
		}
		deleted.push({ branch: b, tag, sha });
	}
	const message = `${deleted.length ? `删了 ${deleted.length} 个 drop 分支（删之前打了标签，要找回就运行 git branch <分支名> <标签>）：${deleted.map((x) => `${x.branch} → 标签 ${x.tag}`).join('；')}` : '一个都没删'}${refused.length ? `。没删的：${refused.map((x) => `${x.branch}（${x.why}）`).join('；')}` : ''}`;
	if (deleted.length) {
		const at = new Date().toISOString();
		tx(store, () => insertMessage(store, teamId, { src: 'user', dst: 'all', kind: 'system', state: 'logged', data: { drops_deleted: deleted }, plain: `【分支】用户${message}`, created_at: at }));
	}
	return { deleted, refused, message };
}
