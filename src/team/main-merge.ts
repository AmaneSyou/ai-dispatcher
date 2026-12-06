// 工作组合进项目主干、一键退回（架构第 15.2、15.3、20 节，第 3b 步；第 26A 节第 3 条：组长自动合，不转成“等你批”）。
// 合主干每一步前后都写 team_releases.state，调度器中途被关掉，重启后按记录接着做（recoverReleases）：
//   preparing（可能已打 before 标签）→ 在临时副本里合并 + 整套验收（不移动任何分支）→ 打包 备份\v<n>.zip → zipped
//   → 移动主干（用旧提交号做并发保护；你检出主干且有未提交改动时拒绝，绝不覆盖）→ advanced → 打 after 标签 → done
// 先打包再移动主干：打包失败时主干还没动；主干一旦移动，备份一定已经在了。
// 退回只有你能做：先打一个标签记下现在的主干，在临时副本里用 git revert 做反向提交（不删提交、不改写历史），
// 跑验收（没过要你确认），再移动主干，打 -reverted 标签；组改成暂停，继续后组长会收到通知。
// 规模上限（mainMaxFiles / mainMaxLines）、两次之间的间隔（mainMinGapMinutes）、每组次数（mainMaxPerTeam）只拦组长；
// 你自己从命令行合时不拦（你看过了）。所有合并（进工作组分支、进主干、退回）都排进 src/merge.ts 的同一条队
// 第 3b 步挑错后：连着退回几版再合，每一版都撤销回来（reapplied_by）；判断“主干动没动”一律按祖先关系（你之后又提交了也认得出）；
// 主干检出在别的 git 工作区时在那边照样“干净才快进”；收尾出错不再卡死（PARTIAL，调度器自己接着补）；
// 备份文件被占用时改名会重试、删不掉不报错；标签名被占（换过数据库）时不合；备份和提交的文件数对不上时提醒你
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Config } from '../config.ts';
import { teamOf, workPaths } from '../config.ts';
import type { Store } from '../db.ts';
import { formatReport, runCommands } from '../gates.ts';
import { git } from '../git.ts';
import { advanceBase, dropTemp, serial, tempWorktree } from '../merge.ts';
import { run } from '../util.ts';
import { teamLayout } from './dirs.ts';
import { activeMergeTemps, checkedOutAt } from './merge-team.ts';
import { oneLine } from './plain.ts';
import { unreviewedCount } from './audit-team.ts';
import type { ReleaseRow, TeamRow } from './store.ts';
import { getRelease, getTeam, insertMessage, insertRelease, markDup, releasesOf, seeNotices, tx, unfinishedReleases, updateRelease, updateTeam } from './store.ts';

type Row = Record<string, unknown>;
const iso = () => new Date().toISOString();
const ID = ['-c', 'user.name=dispatcher', '-c', 'user.email=worker@dispatcher.local'];
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

// 测试用：failAt 在指定的一步“崩溃”（抛 SimulatedCrash，不做任何收尾，模拟调度器被关掉）；
// errorAt 在指定的一步抛一个普通错误（模拟 git 出错）。都只生效一次；正式运行时永远是 null
export const releaseTestHooks: { failAt: string | null; errorAt: string | null } = { failAt: null, errorAt: null };
export class SimulatedCrash extends Error {}
function crashPoint(step: string): void {
	if (releaseTestHooks.errorAt === step) {
		releaseTestHooks.errorAt = null;
		throw new Error(`测试：模拟在“${step}”这一步 git 出错`);
	}
	if (releaseTestHooks.failAt !== step) return;
	releaseTestHooks.failAt = null;
	throw new SimulatedCrash(`测试：模拟调度器在“${step}”这一步被关掉`);
}

// 正在本进程里做的版本记录（合主干 / 退回）。“卡住了没人接着做”的检查（jobs.ts）不碰这些
const busy = new Set<number>();
export const releaseBusy = (id: number): boolean => busy.has(id);

// code：OK 成功；NOTHING 没东西可合 / 没版本可退；LIMIT 超过上限（只拦组长）；BUSY 上一次还没走完；
// CONFLICT 冲突；GATES 验收没过；HUMAN 守卫要人看；CONFIRM 退回后验收没过、要你确认；GIT git 出错（可以过几分钟再试）；
// TAGS 要打的标签名已经被别的提交占了（不改别人的标签，要你处理）；
// PARTIAL 主干已经更新 / 已经退回，只差收尾（打标签、写记录）时出错，调度器会自己接着补，不要再合一次；
// WAIT_USER 组长 / 收尾时的合主干要等你批（wait 写为什么：你退回过，或建组时没勾“组长可以自己合主干”）
export type MainOutcome = { ok: boolean; code: string; text: string; release: ReleaseRow | null; report?: string | null; wait?: MergeWait };

export const tagName = (teamId: number, n: number, kind: string): string => `team-${teamId}-v${n}-${kind}`;

async function isAncestor(gitBin: string, repo: string, a: string, b: string): Promise<boolean> {
	return (await run(gitBin, ['-C', repo, 'merge-base', '--is-ancestor', a, b], {})).code === 0;
}

async function tagSha(gitBin: string, repo: string, name: string): Promise<string | null> {
	const r = await run(gitBin, ['-C', repo, 'rev-parse', '-q', '--verify', `refs/tags/${name}^{commit}`], {});
	return r.code === 0 ? r.stdout.trim() : null;
}

async function mainNow(gitBin: string, repo: string, base: string): Promise<string> {
	return (await git(gitBin, repo, ['rev-parse', '--verify', `${base}^{commit}`])).trim();
}

// 打标签：已经有、指向同一个提交就算打过了（重做安全）；指向别处就报错，不改别人的标签
async function ensureTag(gitBin: string, repo: string, name: string, sha: string): Promise<void> {
	const cur = await tagSha(gitBin, repo, name);
	if (cur === sha) return;
	if (cur) throw new Error(`标签 ${name} 已经存在，但指向别的提交（${cur.slice(0, 8)}），调度器不改它`);
	await git(gitBin, repo, ['tag', name, sha]);
}

// 只删自己打的、还指向原来那个提交的标签
async function dropTag(gitBin: string, repo: string, name: string, sha: string): Promise<void> {
	if ((await tagSha(gitBin, repo, name)) === sha) await git(gitBin, repo, ['tag', '-d', name]).catch(() => '');
}

async function sha256(file: string): Promise<string> {
	const h = crypto.createHash('sha256');
	await new Promise<void>((resolve, reject) => {
		fs.createReadStream(file)
			.on('data', (d) => h.update(d))
			.on('end', () => resolve())
			.on('error', reject);
	});
	return h.digest('hex');
}

const backupFiles = (team: TeamRow, n: number) => {
	const dir = teamLayout(team.dir).backup;
	const zip = path.join(dir, `v${n}.zip`);
	return { dir, zip, part: `${zip}.part`, json: path.join(dir, `v${n}.json`) };
};

// 删没生效那一版的备份。Windows 上文件被杀毒软件 / 解压软件占着时删不掉：不报错，返回删不掉的文件名（留着不影响什么）
function removeBackup(team: TeamRow, n: number): string[] {
	const f = backupFiles(team, n);
	const left: string[] = [];
	for (const x of [f.part, f.zip, f.json]) {
		try {
			fs.rmSync(x, { force: true, maxRetries: 3, retryDelay: 100 });
		} catch {
			left.push(path.basename(x));
		}
	}
	return left;
}

// 改名：文件刚写完时可能被杀毒软件 / 索引服务短暂占用，等一下再试几次
async function renameRetry(from: string, to: string): Promise<void> {
	for (let i = 0; ; i++) {
		try {
			fs.renameSync(from, to);
			return;
		} catch (e) {
			if (i >= 9) throw new Error(`备份文件改名失败（可能被别的程序占用）：${errText(e)}`);
			await new Promise((ok) => setTimeout(ok, 200));
		}
	}
}

function say(store: Store, teamId: number, dst: string, kind: string, plain: string, state = 'logged', body: string | null = null, data: Record<string, unknown> | null = null): number {
	return insertMessage(store, teamId, { src: 'dispatcher', dst, kind, state, plain, body, data, created_at: iso() });
}

// 改动规模：工作组分支相对于和主干的分叉点改了几个文件、多少行（--shortstat 只有一行总数，不会因为输出太长被截断）
async function changeSize(gitBin: string, repo: string, mainSha: string, teamSha: string): Promise<{ files: number; lines: number }> {
	const mb = (await git(gitBin, repo, ['merge-base', mainSha, teamSha])).trim();
	const out = await git(gitBin, repo, ['diff', '--shortstat', mb, teamSha]);
	const num = (re: RegExp) => Number(re.exec(out)?.[1] ?? 0);
	return { files: num(/(\d+) files? changed/), lines: num(/(\d+) insertions?\(\+\)/) + num(/(\d+) deletions?\(-\)/) };
}

// 在临时副本里跑项目的准备命令和全部验收命令
async function recheck(cfg: Config, project: { setup?: { name: string; cmd: string; timeoutMinutes?: number }[]; gates: { name: string; cmd: string; timeoutMinutes?: number }[] }, dir: string): Promise<{ ok: boolean; human: boolean; report: string }> {
	const cargoTarget = workPaths(cfg).cargoTarget;
	const prep = project.setup?.length ? await runCommands(project.setup, dir, { cargoTarget, stopOnFail: true }) : [];
	const results = prep.some((r) => !r.ok) ? prep : await runCommands(project.gates, dir, { cargoTarget });
	const ok = results.every((r) => r.ok);
	return { ok, human: results.some((r) => r.human), report: formatReport({ ok, changed: [], lines: 0, results, warnings: [] }) };
}

// 退回过、反向提交还在主干里、之后还没被哪一版“撤销那次退回”带回来的版本。连着退回几版时（只能从新往旧一版一版退），
// 最后退的是版本号最小的那一版，所以按版本号从小到大撤销 = 从最近一次退回往前撤。每一版撤 rollback_from..revert_sha 整段
// （那次退回可能是两个反向提交：退回的那一版自己也“撤销过上一次退回”）
async function undoRanges(gitBin: string, repo: string, rels: ReleaseRow[], mainSha: string): Promise<{ n: number; range: string }[]> {
	const out: { n: number; range: string }[] = [];
	for (const r of rels) {
		if (r.state !== 'rolled_back' || r.reapplied_by != null || !r.revert_sha) continue;
		if (!(await isAncestor(gitBin, repo, r.revert_sha, mainSha))) continue;
		const whole = r.rollback_from && (await isAncestor(gitBin, repo, r.rollback_from, r.revert_sha));
		out.push({ n: r.n, range: whole ? `${r.rollback_from}..${r.revert_sha}` : r.revert_sha });
	}
	return out.sort((a, b) => a.n - b.n);
}

// 这一版包含的活：合进了工作组分支、还没进主干的
async function includedTasks(cfg: Config, store: Store, repo: string, teamId: number, mainSha: string): Promise<number[]> {
	const rows = store.db.prepare(`select id, merge_sha from tasks where team_id = ? and status = 'merged' and merge_sha is not null and kind != 'team-lead' order by id`).all(teamId) as Row[];
	const out: number[] = [];
	for (const r of rows) if (!(await isAncestor(cfg.git, repo, String(r.merge_sha), mainSha))) out.push(Number(r.id));
	return out;
}

const samePath = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

// 移动主干。主干正检出在项目文件夹以外的 git 工作区（git worktree）时，在那个工作区里照同样的规矩做（干净才快进），
// 不然那边的分支跳到新提交、文件却还是旧的，你下次 commit -a 会把刚合进去 / 退掉的内容悄悄改回去
async function advanceMain(cfg: Config, repo: string, base: string, oldSha: string, newSha: string): Promise<void> {
	const at = await checkedOutAt(cfg.git, repo, base).catch(() => null);
	if (at && !samePath(at, repo)) return advanceBase(cfg, at, base, oldSha, newSha);
	return advanceBase(cfg, repo, base, oldSha, newSha);
}

// 数 zip 里的文件（不算目录）：只读文件末尾的目录区。读不懂（例如超大的 zip64）返回 null
function zipFileCount(file: string): number | null {
	let fd: number | null = null;
	try {
		fd = fs.openSync(file, 'r');
		const size = fs.fstatSync(fd).size;
		const tailLen = Math.min(size, 65_557);
		const tail = Buffer.alloc(tailLen);
		fs.readSync(fd, tail, 0, tailLen, size - tailLen);
		let eocd = -1;
		for (let i = tailLen - 22; i >= 0; i--) {
			if (tail.readUInt32LE(i) === 0x06054b50) {
				eocd = i;
				break;
			}
		}
		if (eocd < 0) return null;
		const entries = tail.readUInt16LE(eocd + 10);
		const cdSize = tail.readUInt32LE(eocd + 12);
		const cdOff = tail.readUInt32LE(eocd + 16);
		if (entries === 0xffff || cdOff === 0xffffffff || cdOff + cdSize > size) return null;
		const cd = Buffer.alloc(cdSize);
		fs.readSync(fd, cd, 0, cdSize, cdOff);
		let pos = 0;
		let n = 0;
		for (let i = 0; i < entries; i++) {
			if (pos + 46 > cd.length || cd.readUInt32LE(pos) !== 0x02014b50) return null;
			const nameLen = cd.readUInt16LE(pos + 28);
			const name = cd.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
			if (!name.endsWith('/')) n++;
			pos += 46 + nameLen + cd.readUInt16LE(pos + 30) + cd.readUInt16LE(pos + 32);
		}
		return n;
	} catch {
		return null;
	} finally {
		if (fd !== null) fs.closeSync(fd);
	}
}

// 备份是不是“整份代码”：git archive 会跳过 .gitattributes 里 export-ignore 的文件，子模块、Git LFS 的大文件也不在里面。
// 数一数提交里的文件和 zip 里的文件，对不上就提醒（标签还在，用 git 能完整找回，所以不拦）
async function archiveCheck(cfg: Config, repo: string, sha: string, zip: string): Promise<{ files: number | null; zipFiles: number | null; notes: string[] }> {
	const notes: string[] = [];
	const ls = await run(cfg.git, ['-C', repo, 'ls-tree', '-r', '-z', sha], { maxOutputChars: 200_000_000 });
	let files: number | null = null;
	if (ls.code === 0) {
		files = 0;
		let subs = 0;
		for (const e of ls.stdout.split('\0')) {
			const type = e.split(' ')[1];
			if (type === 'blob') files++;
			else if (type === 'commit') subs++;
		}
		if (subs) notes.push(`项目里有 ${subs} 个子模块，子模块里的代码不在备份里`);
	}
	const attrs = await run(cfg.git, ['-C', repo, 'show', `${sha}:.gitattributes`], {});
	if (attrs.code === 0 && /filter=lfs/.test(attrs.stdout)) notes.push('项目用了 Git LFS，备份里的大文件只是指针');
	const zipFiles = zipFileCount(zip);
	if (files !== null && zipFiles !== null && files !== zipFiles) notes.push(`备份里有 ${zipFiles} 个文件，提交里有 ${files} 个（多半是 .gitattributes 里写了 export-ignore，那些文件不在备份里；用标签能完整找回）`);
	return { files, zipFiles, notes };
}

export type MergeMainOpts = { by: 'leader' | 'user' | 'handoff'; note: string | null; onStart?: (rel: ReleaseRow) => void };

// 第 5b 步（冒烟 K6）：你退回过、退回的内容还没被哪一版（你批准 / 你自己合的）带回主干的最近一版。
// 有它时组长的 merge-main、收尾时调度器自己发的合主干都不自动做（下一次合会先“撤销那次退回”，等于把你退回的东西原样合回去），
// 改成等你批（WAIT_USER）。你自己合、你批准以后合的那一版合进去后，这些退回记录标成 reapplied_by，之后组长又能自己合
// 第 5b 步挑错（正确性 5）：“空退回”（那一版合进主干时本来就没改文件，revert_sha 为空）不算：之后再合不会去“撤销”它，不会把东西原样合回去
export function rolledBackLatest(store: Store, teamId: number): ReleaseRow | null {
	return [...releasesOf(store, teamId)].reverse().find((r) => r.state === 'rolled_back' && r.reapplied_by == null && Boolean(r.revert_sha)) ?? null;
}
export const WAIT_USER = 'WAIT_USER';

// 组长 / 收尾时的合主干为什么要等你批（v0.4.1 修：以前建组页“组长可以自己合主干”勾选框存进了 teams.auto_merge_main 却没人读，
// 取消勾选组长照样能自己合）。两条都有时按“你退回过”算（它的提醒更要紧：再合会把退回的内容带回主干）
export type MergeWait = { kind: 'rolled'; n: number } | { kind: 'manual' };
export function mergeWait(store: Store, team: Pick<TeamRow, 'id' | 'auto_merge_main'>): MergeWait | null {
	const rolled = rolledBackLatest(store, team.id);
	if (rolled) return { kind: 'rolled', n: rolled.n };
	if (!Number(team.auto_merge_main)) return { kind: 'manual' };
	return null;
}
// 给人看的原因：who = 写给谁看（给你看写“你”，给组长看写“用户”）
export const mergeWaitWhy = (w: MergeWait, who: '你' | '用户'): string => (w.kind === 'rolled' ? `${who}退回过第 ${w.n} 版` : `建组时${who}没让组长自己合主干`);

// 组长的合主干改成“等你批”的那条请求（kind = merge_main、dst = user、state = pending；调度器不做，面板上给你一张
// “批准合主干 / 不合”的置顶卡片）。批准 = 调度器替你发一条你自己的合主干请求；不合 = 告诉组长
// data.rolled = 你退回过第几版（没退回过就不写）；data.manual = 1：建组时没勾“组长可以自己合主干”
export function waitUserMergeRow(w: MergeWait, note: string | null): { dst: string; kind: string; state: string; body: string | null; data: Record<string, unknown>; plain: string } {
	return {
		dst: 'user',
		kind: 'merge_main',
		state: 'pending',
		body: note,
		data: { by: 'leader', wait_user: 1, ...(w.kind === 'rolled' ? { rolled: w.n } : { manual: 1 }) },
		plain: `【等你批】组长要把工作组分支合进主干（${mergeWaitWhy(w, '你')}）${note ? `：${oneLine(note, 80)}` : ''}。批准了调度器才合`,
	};
}
// 有没有在等你批的组长合主干请求
export const waitingUserMerges = (store: Store, teamId: number): number[] =>
	(store.db.prepare(`select id from team_messages where team_id = ? and kind = 'merge_main' and state = 'pending' and dst = 'user' order by id`).all(teamId) as { id: number }[]).map((r) => Number(r.id));

export function mergeMain(cfg: Config, store: Store, teamId: number, opts: MergeMainOpts): Promise<MainOutcome> {
	return serial(() => doMergeMain(cfg, store, teamId, opts));
}

async function doMergeMain(cfg: Config, store: Store, teamId: number, opts: MergeMainOpts): Promise<MainOutcome> {
	const no = (code: string, text: string, release: ReleaseRow | null = null, report: string | null = null): MainOutcome => ({ ok: false, code, text, release, report });
	const team = getTeam(store, teamId);
	if (!team) return no('NOT_FOUND', `没有工作组 #${teamId}`);
	// 第 5b 步（冒烟 K6）：完成了的组，收尾时因为你退回过而没合的交接，你自己还能合（只有你）；取消了的组一律不合
	if (team.status === 'cancelled' || (team.status === 'done' && opts.by !== 'user')) return no('BAD_ARGS', `工作组 #${teamId} 已经结束（${team.status}）`);
	// 第 5b 步（冒烟 K6）：你退回过以后，组长 / 收尾时的合主干不自动做，等你批（不管请求是从哪来的，这里统一挡）；
	// v0.4.1：建组时没勾“组长可以自己合主干”的组也一样
	const wait = opts.by === 'user' ? null : mergeWait(store, team);
	if (wait) return { ...no(WAIT_USER, `${mergeWaitWhy(wait, '用户')}：${wait.kind === 'rolled' ? '之后' : ''}${opts.by === 'handoff' ? '收尾时' : '组长要求'}的合主干要等用户批准，调度器没有自动合`), wait };
	const project = cfg.projects[team.project];
	if (!project) return no('BAD_ARGS', `工作组 #${teamId} 的项目 ${team.project} 不在设置里了`);
	const repo = project.repo;
	const base = project.baseBranch;
	const tc = teamOf(cfg);
	if (unfinishedReleases(store).some((r) => r.team_id === team.id)) return no('BUSY', '上一次合主干 / 退回还没走完，等它结束再合');
	let teamSha: string;
	let mainSha: string;
	try {
		teamSha = (await git(cfg.git, repo, ['rev-parse', '--verify', `${team.team_branch}^{commit}`])).trim();
		mainSha = await mainNow(cfg.git, repo, base);
	} catch (e) {
		return no('GIT', `找不到工作组分支或主干：${errText(e)}`);
	}
	const rels = releasesOf(store, team.id);
	const undo = await undoRanges(cfg.git, repo, rels, mainSha);
	if (!undo.length && (await isAncestor(cfg.git, repo, teamSha, mainSha))) return no('NOTHING', '工作组分支没有主干里还没有的新东西，不用合');
	let size: { files: number; lines: number } | null = null;
	try {
		size = await changeSize(cfg.git, repo, mainSha, teamSha);
	} catch (e) {
		// 算不出规模：组长那几道上限没法判断，不放行（过几分钟再试）；你自己合的照样合
		if (opts.by !== 'user') return no('GIT', `算不出这一版改了多少（git 出错），先不合：${errText(e)}`);
	}
	// 第 5 步（挑错 安全 4）：收尾交接时调度器自己发的合主干，改动大小照样受上限管（不然组长合主干被上限拦下后，改用 wrap 就能整个合进去）；
	// 次数 / 间隔不管（这是这个组最后一次）。超了就停下交给你：你看过后自己点“合主干”（你合不受上限限制），再点“继续”
	if (opts.by === 'handoff' && size && (size.files > tc.mainMaxFiles || size.lines > tc.mainMaxLines))
		return no('LIMIT', `收尾要合进主干的改动有 ${size.files} 个文件、${size.lines} 行，超过设置的上限（${tc.mainMaxFiles} 个文件 / ${tc.mainMaxLines} 行），调度器不自动合。请你看过后自己点“合主干”合进去（你合不受这个上限限制），再点“继续”；不想合就取消这个组`);
	if (opts.by === 'leader') {
		const landed = rels.filter((r) => r.state === 'done' || r.state === 'rolled_back');
		if (size && (size.files > tc.mainMaxFiles || size.lines > tc.mainMaxLines))
			return no('LIMIT', `这一版改了 ${size.files} 个文件、${size.lines} 行，超过设置的上限（${tc.mainMaxFiles} 个文件 / ${tc.mainMaxLines} 行）。拆小一点分几次合；要一次合就用 notify 请用户决定（用户可以自己合）`);
		if (landed.length >= tc.mainMaxPerTeam) return no('LIMIT', `这个组已经合了 ${landed.length} 次主干，到了设置的上限（${tc.mainMaxPerTeam} 次），后面请用 notify 告诉用户，由用户自己合`);
		const lastAt = landed.length ? Date.parse(landed[landed.length - 1].updated_at) : 0;
		const gapMs = tc.mainMinGapMinutes * 60_000;
		if (lastAt && Date.now() - lastAt < gapMs) return no('LIMIT', `离上次合主干还不到 ${tc.mainMinGapMinutes} 分钟（还要等约 ${Math.ceil((gapMs - (Date.now() - lastAt)) / 60_000)} 分钟），先攒一攒再合`);
	}
	// 这一版要打的标签名已经被占了（例如调度器数据库重建过、组号从 1 重新开始，仓库里还留着上一轮的标签）：不改别人的标签，停下交给你
	const nextN = (rels.at(-1)?.n ?? 0) + 1;
	const taken: string[] = [];
	for (const k of ['before', 'after', 'pre-rollback', 'reverted']) if (await tagSha(cfg.git, repo, tagName(team.id, nextN, k))) taken.push(tagName(team.id, nextN, k));
	if (taken.length) return no('TAGS', `仓库里已经有标签 ${taken.join('、')}（多半是以前的调度器数据库留下的，组号重复了）。调度器不改别人的标签，这一版没有合；请用户看过后删掉或改名这些标签再合`);
	const tasks = await includedTasks(cfg, store, repo, team.id, mainSha);
	const rel = tx(store, () => {
		// 事务里再查一次：命令行 / 面板在别的进程里也可能同时要合
		if (unfinishedReleases(store).some((r) => r.team_id === team.id)) return null;
		const r = insertRelease(store, { teamId: team.id, teamSha, beforeSha: mainSha, by: opts.by, note: opts.note, tasks, at: iso() });
		// 把这条记录和发起的请求绑在一起（jobs.ts：重启后按这条记录的结果回复请求，不会再做一次）
		opts.onStart?.(r);
		return r;
	});
	if (!rel) return no('BUSY', '上一次合主干 / 退回还没走完，等它结束再合');
	busy.add(rel.id);
	try {
		return await mergeSteps(cfg, store, team, rel, { teamSha, mainSha, undo, tasks, note: opts.note });
	} finally {
		busy.delete(rel.id);
	}
}

// 没生效：先把记录改成 failed（后面删文件出错也不会卡在 preparing），再删 before 标签和备份
async function failRelease(cfg: Config, store: Store, team: TeamRow, rel: ReleaseRow, text: string): Promise<string> {
	updateRelease(store, rel.id, { state: 'failed', error: oneLine(text, 500) }, iso());
	await dropTag(cfg.git, cfg.projects[team.project]!.repo, tagName(team.id, rel.n, 'before'), rel.before_sha).catch(() => {});
	const left = removeBackup(team, rel.n);
	return left.length ? `${text}（备份文件 ${left.join('、')} 被别的程序占着删不掉，留着不影响什么，以后可以自己删）` : text;
}

async function mergeSteps(cfg: Config, store: Store, team: TeamRow, rel: ReleaseRow, x: { teamSha: string; mainSha: string; undo: { n: number; range: string }[]; tasks: number[]; note: string | null }): Promise<MainOutcome> {
	const project = cfg.projects[team.project]!;
	const repo = project.repo;
	const fail = async (code: string, text: string, report: string | null = null): Promise<MainOutcome> => ({ ok: false, code, text: await failRelease(cfg, store, team, rel, text), release: getRelease(store, rel.id), report });
	try {
		crashPoint('after-insert');
		await ensureTag(cfg.git, repo, tagName(team.id, rel.n, 'before'), x.mainSha);
		crashPoint('after-before-tag');
		const tmp = await tempWorktree(cfg, repo, x.mainSha, `team${team.id}-main-v${rel.n}`);
		activeMergeTemps.add(tmp);
		try {
			// 上次（几次）退回的反向提交还在主干里：先撤销那些退回，不然 git 认为那些改动早就合过了，不会再带进来
			for (const u of x.undo) {
				const r = await run(cfg.git, [...ID, 'revert', '--no-edit', u.range], { cwd: tmp, timeoutMs: 120_000 });
				if (r.code !== 0) {
					await run(cfg.git, ['revert', '--abort'], { cwd: tmp });
					return await fail('CONFLICT', `第 ${u.n} 版退回之后主干又改了同样的地方，“撤销那次退回”冲突，主干没有被改动。需要先把主干最新代码合进工作组分支、解决冲突后再合`);
				}
			}
			const msg = `工作组 #${team.id} 第 ${rel.n} 版：${oneLine(x.note ?? team.title, 120)}${x.tasks.length ? `（含 ${x.tasks.map((t) => `#${t}`).join('、')}）` : ''}`;
			const m = await run(cfg.git, [...ID, '-c', 'core.quotepath=false', 'merge', '--no-ff', '--no-edit', '-m', msg, x.teamSha], { cwd: tmp, timeoutMs: 120_000 });
			if (m.code !== 0) {
				const conflicts = (await run(cfg.git, ['-c', 'core.quotepath=false', 'diff', '--name-only', '--diff-filter=U'], { cwd: tmp })).stdout.split('\n').map((s) => s.trim()).filter(Boolean);
				await run(cfg.git, ['merge', '--abort'], { cwd: tmp });
				if (conflicts.length) return await fail('CONFLICT', `工作组分支和主干上后来的改动冲突：${conflicts.join('、')}。主干没有被改动；可以 add 一件“把主干最新代码合进来并解决冲突”的活，做完再合`);
				return await fail('GIT', `合并失败：${(m.stderr || m.stdout).trim().slice(0, 300)}`);
			}
			const chk = await recheck(cfg, project, tmp);
			if (!chk.ok) {
				if (chk.human) return await fail('HUMAN', '合进主干后的验收要求人工确认（验收守卫报告了异常），主干没有被改动', chk.report);
				return await fail('GATES', '和主干放在一起后验收没通过，主干没有被改动', chk.report);
			}
			const mergeSha = (await git(cfg.git, tmp, ['rev-parse', 'HEAD'])).trim();
			// 打包合并后的整份代码：先写 .part，算好哈希再改名（打包到一半被打断，留下的只有 .part，重启时删掉）
			const f = backupFiles(team, rel.n);
			fs.mkdirSync(f.dir, { recursive: true });
			fs.rmSync(f.part, { force: true, maxRetries: 3, retryDelay: 100 });
			await git(cfg.git, repo, ['archive', '--format=zip', '-o', f.part, mergeSha]);
			crashPoint('mid-zip');
			const hash = await sha256(f.part);
			await renameRetry(f.part, f.zip);
			const chkZip = await archiveCheck(cfg, repo, mergeSha, f.zip);
			const info = {
				version: rel.n,
				team: team.id,
				title: team.title,
				project: team.project,
				branch: project.baseBranch,
				before_sha: x.mainSha,
				team_sha: x.teamSha,
				merge_sha: mergeSha,
				zip: path.basename(f.zip),
				sha256: hash,
				bytes: fs.statSync(f.zip).size,
				files: chkZip.files,
				zip_files: chkZip.zipFiles,
				warnings: chkZip.notes,
				tasks: x.tasks,
				note: x.note,
				by: rel.requested_by,
				tags: { before: tagName(team.id, rel.n, 'before'), after: tagName(team.id, rel.n, 'after') },
				created_at: iso(),
			};
			fs.writeFileSync(f.json, `${JSON.stringify(info, null, 2)}\n`, 'utf8');
			updateRelease(store, rel.id, { state: 'zipped', merge_sha: mergeSha, zip_path: f.zip, zip_sha256: hash }, iso());
		} finally {
			await dropTemp(cfg, repo, tmp);
			activeMergeTemps.delete(tmp);
		}
		crashPoint('after-zip');
		return await advanceAndFinish(cfg, store, team, getRelease(store, rel.id)!);
	} catch (e) {
		if (e instanceof SimulatedCrash) throw e;
		const cur = getRelease(store, rel.id);
		// 主干已经移动了（只差打标签 / 写记录）：不能当成失败，调度器会接着补
		if (cur && (cur.state === 'advanced' || cur.state === 'done')) return partial(cur, e);
		return await fail('GIT', errText(e));
	}
}

const partial = (rel: ReleaseRow, e: unknown): MainOutcome => ({
	ok: false,
	code: 'PARTIAL',
	text: `第 ${rel.n} 版已经合进了主干（${rel.merge_sha?.slice(0, 8) ?? '?'}），但收尾（打 after 标签 / 写记录）时出错：${oneLine(errText(e), 200)}。调度器会自己接着补，不要再合一次`,
	release: rel,
});

// 第 4、5 步：移动主干 → 打 after 标签 → 完成（重启恢复也从这里接着做）
async function advanceAndFinish(cfg: Config, store: Store, team: TeamRow, rel: ReleaseRow): Promise<MainOutcome> {
	const project = cfg.projects[team.project]!;
	try {
		await advanceMain(cfg, project.repo, project.baseBranch, rel.before_sha, rel.merge_sha!);
	} catch (e) {
		if (e instanceof SimulatedCrash) throw e;
		// 报错不一定代表主干没动（例如 git 被超时杀掉时分支可能已经改了）：再看一次，主干里已经有这一版就接着收尾，绝不删它的备份
		const now = await mainNow(cfg.git, project.repo, project.baseBranch).catch(() => '');
		if (!now || !(await isAncestor(cfg.git, project.repo, rel.merge_sha!, now))) {
			const text = await failRelease(cfg, store, team, rel, `更新主干时被拒绝 / 出错，主干没有被改动：${errText(e)}`);
			return { ok: false, code: 'GIT', text, release: getRelease(store, rel.id) };
		}
	}
	crashPoint('mid-advance');
	updateRelease(store, rel.id, { state: 'advanced' }, iso());
	crashPoint('after-advance');
	return finishSafe(cfg, store, team, getRelease(store, rel.id)!);
}

async function finishSafe(cfg: Config, store: Store, team: TeamRow, rel: ReleaseRow): Promise<MainOutcome> {
	try {
		return await finishRelease(cfg, store, team, rel);
	} catch (e) {
		if (e instanceof SimulatedCrash) throw e;
		updateRelease(store, rel.id, { error: oneLine(`收尾出错：${errText(e)}`, 500) }, iso());
		return partial(getRelease(store, rel.id) ?? rel, e);
	}
}

async function finishRelease(cfg: Config, store: Store, team: TeamRow, rel: ReleaseRow): Promise<MainOutcome> {
	const project = cfg.projects[team.project]!;
	const repo = project.repo;
	crashPoint('finish');
	await ensureTag(cfg.git, repo, tagName(team.id, rel.n, 'after'), rel.merge_sha!);
	// 工作组分支期间没动过就快进到合并后的提交：之后组员在带着最新主干的代码上干活（有人检出着它就不动）
	let ff = false;
	const tip = (await git(cfg.git, repo, ['rev-parse', '--verify', `${team.team_branch}^{commit}`]).catch(() => '')).trim();
	if (tip === rel.team_sha && !(await checkedOutAt(cfg.git, repo, team.team_branch).catch(() => null))) {
		ff = await git(cfg.git, repo, ['update-ref', `refs/heads/${team.team_branch}`, rel.merge_sha!, rel.team_sha]).then(
			() => true,
			() => false,
		);
	}
	const f = backupFiles(team, rel.n);
	let warn: string[] = [];
	try {
		const info = JSON.parse(fs.readFileSync(f.json, 'utf8')) as { warnings?: unknown };
		warn = Array.isArray(info.warnings) ? info.warnings.map(String) : [];
	} catch {
		warn = [];
	}
	const list = rel.tasks.length ? `，包含 ${rel.tasks.map((x) => `#${x}`).join('、')}` : '';
	const plain = `【合主干】工作组的第 ${rel.n} 版合进了项目主干 ${project.baseBranch}（提交 ${rel.merge_sha!.slice(0, 8)}${list}）。合之前在临时副本里跑过全部验收；备份在 ${f.zip}，标签 ${tagName(team.id, rel.n, 'before')} / ${tagName(team.id, rel.n, 'after')}。`;
	tx(store, () => {
		updateRelease(store, rel.id, { state: 'done', error: null }, iso());
		// 之前退回过、这次合的时候“撤销那次退回”带回来的版本：记下来，以后再合不会重复撤销
		store.db.prepare(`update team_releases set reapplied_by = ?, updated_at = ? where team_id = ? and state = 'rolled_back' and reapplied_by is null and n < ?`).run(rel.n, iso(), team.id, rel.n);
		// 发给全组的不写退回的命令（只有用户能退回，组员 / 组长照着跑也不该）
		const all = say(store, team.id, 'all', 'merge_main', plain, 'logged', rel.note, { release: rel.n });
		// 第 5b 步（冒烟 K3）：合主干成功是纯通知（card: false），只进时间线和托盘；时间线里和给全组的那条合成一条。
		// 第 5b 步挑错（面板 7）：带备份注意事项（子模块 / LFS / 文件数对不上）的仍做成置顶卡片，托盘也提一句
		// 第 5d 步（C.5）：还有没复查的组员越界记录：不拦，通知里提一句
		const unrev = unreviewedCount(store, team.id);
		const mine = say(store, team.id, 'user', 'notice_user', `${plain}${warn.length ? `注意：${warn.join('；')}。` : ''}${unrev ? `还有 ${unrev} 条组员的越界记录没复查（在工作组页的越界记录里）。` : ''}不满意可以点工作组页上的“退回上一版”（命令行：dispatch team rollback ${team.id}）`, 'logged', null, { release: rel.n, ...(warn.length ? {} : { card: false }), tray: '工作组合进主干了', trayBody: `「${oneLine(team.title, 30)}」第 ${rel.n} 版合进了项目主干${warn.length ? '；备份有注意事项，点开面板看' : ''}；不满意可以在面板上退回` });
		markDup(store, all, mine);
		// “完成了，但没有合进主干”的卡片：现在合进去了，收起来（第 5b 步挑错 面板 1）
		seeNotices(store, team.id, 'unmerged', iso());
	});
	// 组员没交的半成品分支（drop-…）不自动删：合完主干时列给你看。
	// 第 5c 步（冒烟 K11）：只列以前没提过的（收尾、上一次合主干已经提过的不再提），有新的才写这一条
	const drops = newDrops(store, team.id, await dropBranches(cfg, team).catch(() => [] as string[]));
	// 纯通知（card: false）：面板右栏的 drop 分支一栏本来就列着、能删（第 5b 步，冒烟 K3）
	if (drops.length) tx(store, () => say(store, team.id, 'user', 'notice_user', `【分支】工作组里有 ${drops.length} 个新的没交的半成品分支（调度器不自动删；分支删了找不回来，确认不要了再删，以后可以用“清理文件夹”按钮）：${drops.join('、')}`, 'logged', null, { drops, card: false }));
	const deleted = await cleanTaskBranches(cfg, store, team).catch(() => [] as string[]);
	return { ok: true, code: 'OK', text: `第 ${rel.n} 版合进了主干（${rel.merge_sha!.slice(0, 8)}）${ff ? '，工作组分支也跟上了' : ''}${deleted.length ? `；删掉了已经合进主干的分支 ${deleted.join('、')}` : ''}`, release: getRelease(store, rel.id) };
}

// 每件活自己的分支 team/<组>/t<号>：已经合进工作组分支的，用 git branch -d 删（git 自己会再确认它已经合进当前检出的分支，
// 没确认就不删，留到下次）。正被哪个隔间检出着的不删。drop 分支（组员没交的半成品）一律不自动删
export async function cleanTaskBranches(cfg: Config, store: Store, team: TeamRow): Promise<string[]> {
	const repo = cfg.projects[team.project]?.repo;
	if (!repo) return [];
	const rows = store.db.prepare(`select id, branch from tasks where team_id = ? and status = 'merged' and branch is not null and kind != 'team-lead'`).all(team.id) as Row[];
	const out: string[] = [];
	for (const r of rows) {
		const b = String(r.branch);
		if (b !== `team/${team.id}/t${r.id}`) continue;
		if ((await run(cfg.git, ['-C', repo, 'rev-parse', '-q', '--verify', `refs/heads/${b}`], {})).code !== 0) continue;
		if (await checkedOutAt(cfg.git, repo, b).catch(() => 'unknown')) continue;
		if ((await run(cfg.git, ['-C', repo, 'branch', '-d', b], {})).code === 0) out.push(b);
	}
	return out;
}

// 第 5c 步（冒烟 K11）：已经给你提过的 drop 分支（发给你的通知里的 data.drops，或你点“清理文件夹”时另存的 data.cleanup.saved）。
// 返回 list 里还没提过的，顺序不变。同一批分支只提醒一次，出现新的才再提。
// 只认“给你的”消息（dst = user 或 notice_user）：收尾时调度器另存 drop 分支的那条是发给全组的系统消息，你的通知里看不到，不算提过（挑错 正确性 5 / 体验 1）
export function newDrops(store: Store, teamId: number, list: string[]): string[] {
	if (!list.length) return [];
	const seen = new Set<string>();
	const rows = store.db
		.prepare(`select data from team_messages where team_id = ? and data is not null and (((dst = 'user' or kind = 'notice_user') and json_extract(data, '$.drops') is not null) or (src = 'user' and json_extract(data, '$.cleanup.saved') is not null))`)
		.all(teamId) as { data: string | null }[];
	for (const r of rows) {
		try {
			const d = JSON.parse(String(r.data));
			for (const x of [...(Array.isArray(d?.drops) ? d.drops : []), ...(Array.isArray(d?.cleanup?.saved) ? d.cleanup.saved : [])]) if (typeof x === 'string') seen.add(x);
		} catch {
			// 读不懂的旧消息不算提过
		}
	}
	return list.filter((b) => !seen.has(b));
}

// 组员没交的半成品分支（team/<组>/drop-…）：只列出来给你看，不删
export async function dropBranches(cfg: Config, team: TeamRow): Promise<string[]> {
	const repo = cfg.projects[team.project]?.repo;
	if (!repo) return [];
	const out = await git(cfg.git, repo, ['for-each-ref', '--format=%(refname:short)', `refs/heads/team/${team.id}/drop-*`]).catch(() => '');
	return out.split('\n').map((x) => x.trim()).filter(Boolean);
}

// ---------- 一键退回上一版（只有你能做；组结束了也能退） ----------

// expect：你确认时看到的“要退的那一版”的版本号（第 4 步挑错）；最新一版已经不是它了就不退，回 STALE 让你重新确认。不写 = 退最近一版
export type RollbackOpts = { confirm: boolean; expect?: number | null; onStart?: (rel: ReleaseRow) => void };

export function rollbackRelease(cfg: Config, store: Store, teamId: number, opts: RollbackOpts): Promise<MainOutcome> {
	return serial(() => doRollback(cfg, store, teamId, opts));
}

async function doRollback(cfg: Config, store: Store, teamId: number, opts: RollbackOpts): Promise<MainOutcome> {
	const no = (code: string, text: string, release: ReleaseRow | null = null, report: string | null = null): MainOutcome => ({ ok: false, code, text, release, report });
	const team = getTeam(store, teamId);
	if (!team) return no('NOT_FOUND', `没有工作组 #${teamId}`);
	const project = cfg.projects[team.project];
	if (!project) return no('BAD_ARGS', `工作组 #${teamId} 的项目 ${team.project} 不在设置里了`);
	const repo = project.repo;
	const base = project.baseBranch;
	if (unfinishedReleases(store).some((r) => r.team_id === team.id)) return no('BUSY', '上一次合主干 / 退回还没走完，等它结束再退');
	// 只能退最近一次合进去、还没退回的那一版（更早的按顺序一版一版退）
	const all = releasesOf(store, team.id);
	const rel = [...all].reverse().find((r) => r.state === 'done') ?? null;
	if (!rel || !rel.merge_sha) return no('NOTHING', '这个组还没有可以退回的版本（没合过主干，或者都已经退回了）');
	if (opts.expect != null && rel.n !== opts.expect) return no('STALE', `你确认的是退回第 ${opts.expect} 版，可现在最近合进主干的是第 ${rel.n} 版（确认框开着时组长又合进了一版）。没有退；看过第 ${rel.n} 版再决定`, rel);
	let mainSha: string;
	try {
		mainSha = await mainNow(cfg.git, repo, base);
	} catch (e) {
		return no('GIT', `找不到主干：${errText(e)}`);
	}
	if (!(await isAncestor(cfg.git, repo, rel.merge_sha, mainSha))) return no('BAD_ARGS', `主干里已经没有第 ${rel.n} 版的合并提交（可能被别人改写过），调度器不自动处理`);
	busy.add(rel.id);
	try {
		return await rollbackSteps(cfg, store, team, rel, all, mainSha, opts);
	} finally {
		busy.delete(rel.id);
	}
}

async function rollbackSteps(cfg: Config, store: Store, team: TeamRow, rel: ReleaseRow, all: ReleaseRow[], mainSha: string, opts: RollbackOpts): Promise<MainOutcome> {
	const no = (code: string, text: string, release: ReleaseRow | null = null, report: string | null = null): MainOutcome => ({ ok: false, code, text, release, report });
	const project = cfg.projects[team.project]!;
	const repo = project.repo;
	const base = project.baseBranch;
	// 先打一个标签记下现在的主干（退回之前的样子），退错了可以照着它找回来
	let saveTag = tagName(team.id, rel.n, 'pre-rollback');
	const had = await tagSha(cfg.git, repo, saveTag);
	if (had && had !== mainSha) saveTag = `${saveTag}-${Date.now()}`;
	try {
		await ensureTag(cfg.git, repo, saveTag, mainSha);
	} catch (e) {
		return no('GIT', `打保存标签失败，主干没有被改动：${errText(e)}`);
	}
	const unsave = () => dropTag(cfg.git, repo, saveTag, mainSha).catch(() => {});
	let revertSha: string;
	try {
		const tmp = await tempWorktree(cfg, repo, mainSha, `team${team.id}-rollback-v${rel.n}`);
		activeMergeTemps.add(tmp);
		try {
			crashPoint('rb-temp');
			// 反向提交：先撤掉这一版的合并（-m 1：以合之前的主干为准）；这一版合之前还“撤销过上一次退回”的，
			// 那几个提交（合并提交的第一个父提交往前到 before_sha）也一起撤掉（git revert 区间从新到旧一个个撤）
			// 第 5 步修 3b 遗留 bug：某一步要撤的东西本身没改任何文件（例如这一版的合并提交和合之前的主干内容一模一样），
			// git revert 会因为“没有东西可提交”返回失败，以前被一律报成“冲突”。现在先比一比内容，没改动的那一步直接跳过
			const first = (await git(cfg.git, repo, ['rev-parse', `${rel.merge_sha}^1`])).trim();
			const steps: { args: string[]; from: string; to: string }[] = [{ args: ['revert', '--no-edit', '-m', '1', rel.merge_sha!], from: first, to: rel.merge_sha! }];
			if (first !== rel.before_sha) steps.push({ args: ['revert', '--no-edit', `${rel.before_sha}..${first}`], from: rel.before_sha, to: first });
			let made = 0;
			for (const s of steps) {
				if (!(await changesBetween(cfg.git, repo, s.from, s.to))) continue;
				const r = await run(cfg.git, [...ID, ...s.args], { cwd: tmp, timeoutMs: 120_000 });
				made++;
				if (r.code !== 0) {
					// 真有冲突的文件才报“冲突”；别的失败（git 自己出错）报 GIT，可以过一会儿再试
					const un = await run(cfg.git, ['diff', '--name-only', '--diff-filter=U'], { cwd: tmp });
					const conflicted = un.stdout.split('\n').map((x) => x.trim()).filter(Boolean);
					await run(cfg.git, ['revert', '--abort'], { cwd: tmp });
					await unsave();
					if (!conflicted.length) return no('GIT', `退回第 ${rel.n} 版时 git 出错（不是冲突），主干没有被改动：${oneLine(r.stderr || r.stdout, 300)}`, rel);
					// 上一版的备份：最近一个真的合进去过、备份还在的版本（失败的版本号也占号，v<n-1> 不一定有备份）
					const prev = [...all].reverse().find((r2) => r2.n < rel.n && (r2.state === 'done' || r2.state === 'rolled_back') && r2.zip_path && fs.existsSync(r2.zip_path));
					const prevText = prev ? `上一版（第 ${prev.n} 版）的备份是 ${prev.zip_path}` : '这一版之前没有别的备份';
					return no('CONFLICT', `第 ${rel.n} 版合进去以后主干又改了同样的地方，自动退回会冲突，主干没有被改动。请手动处理：合之前的代码在标签 ${tagName(team.id, rel.n, 'before')}，${prevText}`, rel);
				}
			}
			if (!made) {
				// 这一版（连同它带回来的东西）合进主干时根本没改任何文件：退回不用动主干，直接记成“已退回”
				// （临时副本由下面的 finally 删掉）
				await unsave();
				return finishEmptyRollback(store, team, rel);
			}
			crashPoint('rb-mid');
			const chk = await recheck(cfg, project, tmp);
			if (!chk.ok && !opts.confirm) {
				await unsave();
				return no('CONFIRM', `退回后验收没通过（报告见下）。仍要退回的话加上确认再来一次：team rollback ${team.id} --confirm`, rel, chk.report);
			}
			revertSha = (await git(cfg.git, tmp, ['rev-parse', 'HEAD'])).trim();
		} finally {
			await dropTemp(cfg, repo, tmp);
			activeMergeTemps.delete(tmp);
		}
	} catch (e) {
		if (e instanceof SimulatedCrash) throw e;
		await unsave();
		return no('GIT', `退回时 git 出错，主干没有被改动：${errText(e)}`, rel);
	}
	tx(store, () => {
		updateRelease(store, rel.id, { state: 'rolling_back', rollback_from: mainSha, revert_sha: revertSha }, iso());
		opts.onStart?.(getRelease(store, rel.id)!);
	});
	try {
		crashPoint('rb-after-mark');
		await advanceMain(cfg, repo, base, mainSha, revertSha);
	} catch (e) {
		if (e instanceof SimulatedCrash) throw e;
		const now = await mainNow(cfg.git, repo, base).catch(() => '');
		if (!now || !(await isAncestor(cfg.git, repo, revertSha, now))) {
			updateRelease(store, rel.id, { state: 'done', rollback_from: null, revert_sha: null }, iso());
			await unsave();
			return no('GIT', `更新主干时被拒绝 / 出错，主干没有被改动：${errText(e)}`, getRelease(store, rel.id));
		}
	}
	crashPoint('rb-after-advance');
	try {
		return await finishRollback(cfg, store, team, getRelease(store, rel.id)!, saveTag);
	} catch (e) {
		if (e instanceof SimulatedCrash) throw e;
		updateRelease(store, rel.id, { error: oneLine(`退回收尾出错：${errText(e)}`, 500) }, iso());
		return { ok: false, code: 'PARTIAL', text: `第 ${rel.n} 版已经退回了（主干加了反向提交 ${revertSha.slice(0, 8)}），但收尾（打标签 / 写记录）时出错：${oneLine(errText(e), 200)}。调度器会自己接着补，不要再退一次`, release: getRelease(store, rel.id) };
	}
}

// a 到 b 之间有没有文件改动（git diff --quiet：没有差别退出码 0，有差别 1，出错别的）
async function changesBetween(gitBin: string, repo: string, a: string, b: string): Promise<boolean> {
	const r = await run(gitBin, ['-C', repo, 'diff', '--quiet', a, b], {});
	if (r.code === 0) return false;
	if (r.code === 1) return true;
	throw new Error(`比较 ${a.slice(0, 8)} 和 ${b.slice(0, 8)} 时 git 出错：${oneLine(r.stderr || r.stdout, 200)}`);
}

// 空的一版退回：主干不动、不打 reverted 标签（revert_sha 留空，之后再合时 undoRanges 也不会去“撤销这次退回”）；组照样暂停
// 第 5b 步（冒烟 K6）：退回后告诉组长的话
const ROLLED_LEADER_NOTE = '用户退回过的内容不要原样再合：从现在起你的 merge-main 不会自动执行，要等用户在面板上批准；合之前先用 notify 问用户（说清这次改了什么、和退回的那一版有什么不同）。';

function finishEmptyRollback(store: Store, team: TeamRow, rel: ReleaseRow): MainOutcome {
	const plain = `【退回】用户退回了工作组的第 ${rel.n} 版：这一版合进主干时其实没有改动任何文件，所以主干不用改，只把这一版记成“已退回”。`;
	let paused = false;
	tx(store, () => {
		updateRelease(store, rel.id, { state: 'rolled_back', rollback_from: null, revert_sha: null, error: null }, iso());
		const cur = getTeam(store, team.id);
		paused = Boolean(cur && !['done', 'cancelled'].includes(cur.status));
		if (paused) updateTeam(store, team.id, { status: 'paused', reason: `你退回了第 ${rel.n} 版：点“继续”后组长会收到通知` }, iso());
		const all = say(store, team.id, 'all', 'merge_main', plain, 'logged', null, { release: rel.n, rolled_back: true, empty: true });
		// rollback: 1：组继续 / 完成后这张卡片自动收起（第 5b 步挑错 面板 8）
		const mine = say(store, team.id, 'user', 'notice_user', paused ? `${plain}工作组先暂停了；要继续就点工作组页上的“继续”` : `${plain}（这个工作组已经结束了）`, 'logged', null, { release: rel.n, ...(paused ? { rollback: 1 } : {}) });
		markDup(store, all, mine);
		if (paused) markDup(store, say(store, team.id, 'leader', 'rollback', `${plain}${ROLLED_LEADER_NOTE}`, 'new', null, { release: rel.n }), mine);
	});
	return { ok: true, code: 'OK', text: `已退回第 ${rel.n} 版（这一版本来就没改文件，主干没动）${paused ? '，工作组暂停了' : ''}`, release: getRelease(store, rel.id) };
}

async function finishRollback(cfg: Config, store: Store, team: TeamRow, rel: ReleaseRow, saveTag: string | null): Promise<MainOutcome> {
	const project = cfg.projects[team.project]!;
	crashPoint('rb-finish');
	await ensureTag(cfg.git, project.repo, tagName(team.id, rel.n, 'reverted'), rel.revert_sha!);
	const plain = `【退回】用户退回了工作组的第 ${rel.n} 版：主干 ${project.baseBranch} 加了一个反向提交（${rel.revert_sha!.slice(0, 8)}），回到了合这一版之前的内容。原来的提交、标签和备份都还在${saveTag ? `（退回前的主干记在标签 ${saveTag}）` : ''}。`;
	let paused = false;
	tx(store, () => {
		updateRelease(store, rel.id, { state: 'rolled_back', error: null }, iso());
		const cur = getTeam(store, team.id);
		paused = Boolean(cur && !['done', 'cancelled'].includes(cur.status));
		if (paused) updateTeam(store, team.id, { status: 'paused', reason: `你退回了第 ${rel.n} 版：点“继续”后组长会收到通知` }, iso());
		const all = say(store, team.id, 'all', 'merge_main', plain, 'logged', null, { release: rel.n, rolled_back: true });
		const mine = say(store, team.id, 'user', 'notice_user', paused ? `${plain}工作组先暂停了；要继续就点工作组页上的“继续”（命令行：dispatch team resume ${team.id}）` : `${plain}（这个工作组已经结束了）`, 'logged', null, { release: rel.n, ...(paused ? { rollback: 1 } : {}) });
		markDup(store, all, mine);
		// 组长下次被叫醒时看到（组暂停期间不叫醒）
		if (paused) markDup(store, say(store, team.id, 'leader', 'rollback', `${plain}工作组分支里还有这一版的改动：下次合主干时调度器会先“撤销那次退回”再合，所以合之前要先把用户不满意的地方改好。${ROLLED_LEADER_NOTE}`, 'new', null, { release: rel.n }), mine);
	});
	return { ok: true, code: 'OK', text: `已退回第 ${rel.n} 版（反向提交 ${rel.revert_sha!.slice(0, 8)}）${paused ? '，工作组暂停了' : ''}`, release: getRelease(store, rel.id) };
}

// ---------- 重启恢复（第 20 节表里 team_releases 的几行；收尾出错卡住时调度器也用它接着做） ----------

// teamId：只处理这一个组（jobs.ts 发现卡住的记录时用）；不写 = 所有组（重启时）
export function recoverReleases(cfg: Config, store: Store, teamId: number | null = null): Promise<string[]> {
	return serial(() => doRecoverReleases(cfg, store, teamId));
}

async function doRecoverReleases(cfg: Config, store: Store, teamId: number | null): Promise<string[]> {
	const lines: string[] = [];
	for (const rel of unfinishedReleases(store)) {
		if ((teamId !== null && rel.team_id !== teamId) || busy.has(rel.id)) continue;
		const team = getTeam(store, rel.team_id);
		const project = team ? cfg.projects[team.project] : null;
		if (!team || !project) continue;
		const repo = project.repo;
		busy.add(rel.id);
		try {
			const mainSha = await mainNow(cfg.git, repo, project.baseBranch);
			const failed = async (why: string) => {
				await failRelease(cfg, store, team, rel, why);
				const plain = `【合主干】${why}`;
				tx(store, () => {
					say(store, team.id, 'leader', 'error', `${plain}。组长会重新决定要不要再合`, 'new');
					say(store, team.id, 'user', 'notice_user', plain);
				});
				lines.push(`工作组 #${team.id} 第 ${rel.n} 版：${why}`);
			};
			// 已经生效 = 这一版的提交是现在主干的祖先（主干之后你又提交了也算生效）
			const landed = async (sha: string | null) => Boolean(sha) && (await isAncestor(cfg.git, repo, sha!, mainSha));
			if (rel.state === 'preparing') {
				await failed(`上次合第 ${rel.n} 版主干没走完（调度器被关掉了或中途出错，当时还在合并 / 验收 / 打包），没生效，主干没动`);
			} else if (rel.state === 'zipped') {
				if (await landed(rel.merge_sha)) {
					updateRelease(store, rel.id, { state: 'advanced' }, iso());
					const r = await finishSafe(cfg, store, team, getRelease(store, rel.id)!);
					lines.push(`工作组 #${team.id} 第 ${rel.n} 版：主干已经更新，补上标签和记录：${r.text}`);
				} else if (mainSha === rel.before_sha) {
					const ok = rel.zip_path && fs.existsSync(rel.zip_path) && (await sha256(rel.zip_path)) === rel.zip_sha256;
					if (!ok) await failed(`上次合第 ${rel.n} 版主干时被打断，备份 zip 不在了或内容对不上，为了安全这次不合，主干没动`);
					else {
						const r = await advanceAndFinish(cfg, store, team, rel);
						lines.push(`工作组 #${team.id} 第 ${rel.n} 版：上次打包完被打断，接着合：${r.text}`);
						if (!r.ok && r.code !== 'PARTIAL') tx(store, () => say(store, team.id, 'leader', 'error', `【合主干】上次合第 ${rel.n} 版被打断，重启后接着合没成功：${oneLine(r.text, 200)}`, 'new'));
					}
				} else await failed(`上次合第 ${rel.n} 版主干时被打断，之后主干被别人改动过，这一版没生效`);
			} else if (rel.state === 'advanced') {
				const r = await finishSafe(cfg, store, team, rel);
				lines.push(`工作组 #${team.id} 第 ${rel.n} 版：补上标签和记录：${r.text}`);
			} else if (rel.state === 'rolling_back') {
				if (await landed(rel.revert_sha)) {
					const r = await finishRollback(cfg, store, team, rel, null);
					lines.push(`工作组 #${team.id} 第 ${rel.n} 版：退回已经生效，补上标签和记录：${r.text}`);
				} else {
					const untouched = mainSha === rel.rollback_from;
					updateRelease(store, rel.id, { state: 'done', rollback_from: null, revert_sha: null, error: untouched ? null : '退回被打断，之后主干被别人改动过' }, iso());
					const plain = `【退回】上次退回第 ${rel.n} 版时调度器被关掉了，退回没生效（主干${untouched ? '没动' : '被别人改动过'}）。要退回请再运行一次 team rollback ${team.id}`;
					tx(store, () => say(store, team.id, 'user', 'notice_user', plain));
					lines.push(`工作组 #${team.id} 第 ${rel.n} 版：${plain}`);
				}
			}
		} catch (e) {
			if (e instanceof SimulatedCrash) throw e;
			lines.push(`工作组 #${team.id} 第 ${rel.n} 版恢复时出错（下次再试）：${errText(e)}`);
		} finally {
			busy.delete(rel.id);
		}
	}
	// 打包到一半留下的 .part（记录已经是 failed 的）：删掉（删不掉的下次再删）
	for (const t of store.db.prepare(`select distinct team_id from team_releases`).all() as Row[]) {
		if (teamId !== null && Number(t.team_id) !== teamId) continue;
		const team = getTeam(store, Number(t.team_id));
		if (!team) continue;
		const dir = teamLayout(team.dir).backup;
		let names: string[] = [];
		try {
			names = fs.readdirSync(dir);
		} catch {
			continue;
		}
		for (const name of names) {
			if (!name.endsWith('.zip.part')) continue;
			const n = Number(/^v(\d+)\.zip\.part$/.exec(name)?.[1] ?? 0);
			// 正在打包的那一版的 .part 不删
			if (unfinishedReleases(store).some((r) => r.team_id === team.id && r.n === n)) continue;
			try {
				fs.rmSync(path.join(dir, name), { force: true });
			} catch {
				// 被占用：下次再删
			}
		}
	}
	return lines;
}
