// 工作组的活验收前的额外检查（架构第 11.5 节，第 2b 步做的部分）。在 runner.process 跑 runGates 之前调用：
// 1. 组员多写的“个人日志 / 汇报”文件（名字命中 team.journalFiles、新出现、不在 allow 里）挪进 .hive\杂物\，不算它的改动
//    （组规里已经说了不要写；用户电脑上的全局说明会要求写，组员照做了也不该因此判失败）。只挪这几种明确名字的，别的超范围文件照常判失败
// 2. 冲突标记残留（git diff --check 报 conflict marker，或 git ls-files -u 有未解决的冲突）→ 判失败
// 3. 改了别人正在认领的文件 → 不判失败，只提醒（推送给双方、告诉组长）；真正的保险是第 3 步合并时的 git 冲突
// 4. 权限（第 14 节，挑错后补）：交接文档 docs/工作组交接/** 和安装时会被读取的包管理器配置当受保护文件（只有批准过的受保护例外能豁免）；
//    删掉了上次提交里有的文件，要有你批准过的删除申请；调度器代跑后记下的锁文件之后又被改了 → 判失败
// “.hive 混进改动”由 runGates 的“工作组工具目录”一项检查（第 2a 步已有）
import fs from 'node:fs';
import path from 'node:path';
import type { Config } from '../config.ts';
import { teamOf } from '../config.ts';
import type { Store, Task } from '../db.ts';
import type { GateResult } from '../gates.ts';
import { git, stageAll } from '../git.ts';
import { matchAny } from '../glob.ts';
import { inScope, liveClaims, overlaps } from './claims.ts';
import crypto from 'node:crypto';
import { hivePaths } from './dirs.ts';
import { moveInto } from './paths.ts';
import { HANDOFF_DOCS, INSTALL_HOOK_GLOBS, recordedLocks } from './perms.ts';
import { seatShort, taskLabel } from './plain.ts';
import { run } from '../util.ts';
import { getMember, getMessage, insertMessage, membersOf } from './store.ts';

export type TeamGate = { moved: string[]; extra: GateResult[]; warnings: string[] };

// 隔间里的改动（相对路径、正斜杠）：status 第 1、2 列 + 路径；?? = 新出现、还没进 git
async function statusLines(gitBin: string, dir: string): Promise<{ code: string; file: string }[]> {
	const out = await git(gitBin, dir, ['status', '--porcelain', '--untracked-files=all']);
	return out
		.split('\n')
		.filter((l) => l.length > 3)
		.map((l) => ({ code: l.slice(0, 2), file: l.slice(3).replace(/^"|"$/g, '').replace(/\\/g, '/') }))
		.filter((x) => !x.file.startsWith('.hive/'));
}

export async function teamPreGate(cfg: Config, store: Store, t: Task, at: string): Promise<TeamGate> {
	const res: TeamGate = { moved: [], extra: [], warnings: [] };
	if (!t.team_id || !t.worktree || t.kind === 'team-lead') return res;
	const dir = t.worktree;
	const seat = t.member_id ? getMember(store, t.member_id) : null;
	const who = seat ? seatShort(seat) : '组员';
	const journal = teamOf(cfg).journalFiles;
	// 1 个人日志文件
	for (const x of await statusLines(cfg.git, dir)) {
		if (x.code !== '??' || !matchAny(x.file, journal) || (t.allow.length && inScope(x.file, t.allow))) continue;
		const src = path.join(dir, ...x.file.split('/'));
		try {
			if (!fs.lstatSync(src).isFile()) continue;
			moveInto(src, hivePaths(dir).misc, `${Date.now()}-${x.file.replace(/[\\/]/g, '_')}`);
			res.moved.push(x.file);
		} catch {
			// 挪不走就让验收照常判它超范围
		}
	}
	if (res.moved.length) {
		const msg = `${who}多写了 ${res.moved.join('、')}，已挪进 .hive\\杂物，不算它的改动`;
		store.addEvent(t.id, null, 'warn', 'team', msg);
		insertMessage(store, t.team_id, { src: 'dispatcher', dst: 'all', kind: 'system', state: 'logged', task_id: t.id, plain: `【系统】${msg}`, created_at: at });
	}
	// 2 冲突标记 / 没解决的冲突。
	// 调度器为解决冲突合进来的（隔间里有 MERGE_HEAD，第 3a 步）：组员不能自己 git add，改好的文件在这里先暂存，
	// 暂存后 ls-files -u 就只剩真没动过的冲突；文件里还留着冲突标记的由下面的 diff --check 查出来
	// （git 标不出冲突的二进制 / 一边改一边删的文件，调度器准备隔间时已经先用了工作组分支的版本，见 src/team/pool.ts）
	const inMerge = (await run(cfg.git, ['-C', dir, 'rev-parse', '-q', '--verify', 'MERGE_HEAD'], {})).code === 0;
	if (inMerge) await stageAll(cfg.git, dir, ['.hive']).catch(() => {});
	const unmerged = (await git(cfg.git, dir, ['ls-files', '-u']).catch(() => '')).trim();
	// 解决合并冲突时改了这件活本来没改过的文件（第 3a 步挑错）：那些是工作组分支上已经有的、别人合进去的内容，
	// 范围检查看不出来（基准就是工作组分支）。不判失败（有时确实要顺手改），提醒组长确认没有把别人的改动改回去
	if (inMerge && seat) {
		try {
			const names = (s: string) =>
				s
					.split('\n')
					.map((x) => x.trim().replace(/^"|"$/g, '').replace(/\\/g, '/'))
					.filter((x) => x && !x.startsWith('.hive/'));
			const mb = (await git(cfg.git, dir, ['merge-base', 'HEAD', 'MERGE_HEAD'])).trim();
			const own = new Set(names(await git(cfg.git, dir, ['-c', 'core.quotepath=false', 'diff', '--name-only', '--no-renames', mb, 'HEAD'])));
			const stray = names(await git(cfg.git, dir, ['-c', 'core.quotepath=false', 'diff', '--cached', '--name-only', '--no-renames', 'MERGE_HEAD'])).filter((f) => !own.has(f));
			if (stray.length) {
				const line = `${who}在解决 ${taskLabel(t)} 的合并冲突时，改了这件活本来没改过的文件：${stray.join('、')}（这些文件的内容是工作组分支上别人合进去的；不判失败，请组长确认没有把别人的改动改回去）`;
				res.warnings.push(line);
				store.addEvent(t.id, null, 'warn', 'team', line);
				insertMessage(store, t.team_id, { src: 'dispatcher', dst: 'leader', kind: 'notice', state: 'new', task_id: t.id, plain: `【冲突】${line}`, created_at: at });
			}
		} catch {
			// 查不出来就算了（只是提醒）
		}
	}
	let markers = '';
	if (t.base_sha) {
		// 新文件也要查：先暂存（runGates 本来也会暂存，.hive 不进）。有问题时 diff --check 退出码非 0，git() 会抛：从报错里取输出
		try {
			await stageAll(cfg.git, dir, ['.hive']);
			await git(cfg.git, dir, ['-c', 'core.whitespace=-trailing-space,-space-before-tab,-indent-with-non-tab,-tab-in-indent,-blank-at-eof', 'diff', '--cached', '--check', t.base_sha]);
		} catch (e) {
			markers = (e instanceof Error ? e.message : String(e))
				.split('\n')
				.filter((l) => /conflict marker/i.test(l))
				.slice(0, 10)
				.join('\n');
		}
	}
	// 4 权限：和上次提交比（上面已经暂存，.hive 不算；改名按“删旧的 + 加新的”算）
	if (t.base_sha) res.extra.push(...(await permChecks(cfg, store, t, dir)));
	res.extra.push({
		name: '冲突标记',
		ok: !unmerged && !markers,
		detail: unmerged ? '有还没解决的合并冲突（git ls-files -u 不是空的）' : markers ? `文件里留着冲突标记（<<<<<<< / >>>>>>>）：\n${markers}` : '没有',
	});
	// 3 改了别人认领的文件：只提醒
	if (seat) {
		const changed = (await statusLines(cfg.git, dir)).map((x) => x.file);
		const others = liveClaims(store, t.team_id).filter((c) => c.member_id !== seat.id);
		const members = membersOf(store, t.team_id);
		const hits = new Map<number, string[]>();
		for (const f of changed) {
			for (const c of others) {
				if (!overlaps(f.toLowerCase(), c.path_norm)) continue;
				hits.set(c.member_id, [...(hits.get(c.member_id) ?? []), f]);
			}
		}
		for (const [mid, files] of hits) {
			const holder = members.find((m) => m.id === mid);
			const h = holder ? seatShort(holder) : '别的组员';
			const line = `${who}在 ${taskLabel(t)} 里改了 ${h}认领的 ${[...new Set(files)].join('、')}（不判失败，合并时可能冲突）`;
			res.warnings.push(line);
			insertMessage(store, t.team_id, { src: 'dispatcher', dst: 'leader', kind: 'notice', state: 'new', task_id: t.id, plain: `【冲突】${line}`, created_at: at });
			if (holder) insertMessage(store, t.team_id, { src: 'dispatcher', dst: `member:${holder.idx}`, kind: 'notice', state: 'new', task_id: t.id, plain: `【冲突】${line}`, created_at: at });
		}
	}
	return res;
}

// 这件活批准过的删除申请里的路径
function approvedDeletes(store: Store, taskId: number): string[] {
	const rows = store.db.prepare(`select id from team_messages where task_id = ? and kind = 'request' and state in ('granted', 'done') and json_extract(data, '$.kind') = 'delete'`).all(taskId) as { id: number }[];
	return rows.flatMap((r) => {
		const d = getMessage(store, Number(r.id))?.data;
		return Array.isArray(d?.paths) ? (d.paths as string[]) : [];
	});
}

async function permChecks(cfg: Config, store: Store, t: Task, dir: string): Promise<GateResult[]> {
	let rows: { code: string; file: string }[];
	try {
		const out = await git(cfg.git, dir, ['-c', 'core.quotePath=false', 'diff', '--cached', '--name-status', '--no-renames', t.base_sha!]);
		rows = out
			.split('\n')
			.map((l) => l.split('\t'))
			.filter((x) => x.length >= 2)
			.map((x) => ({ code: x[0].trim(), file: x[1].replace(/^"|"$/g, '').replace(/\\/g, '/') }))
			.filter((x) => !x.file.startsWith('.hive/'));
	} catch (e) {
		return [{ name: '工作组权限', ok: false, detail: `查不了改动清单：${e instanceof Error ? e.message : String(e)}` }];
	}
	const out: GateResult[] = [];
	const exempt = t.exempt ?? [];
	const guarded = rows.filter((x) => matchAny(x.file, [HANDOFF_DOCS, ...INSTALL_HOOK_GLOBS]) && !(exempt.length && matchAny(x.file, exempt))).map((x) => x.file);
	out.push({
		name: '工作组受保护文件',
		ok: guarded.length === 0,
		detail: guarded.length ? `改了工作组交接文档或包管理器配置（要用户批准 protected 申请）：${guarded.join('、')}` : '没有',
	});
	const okDel = approvedDeletes(store, t.id);
	const dels = rows.filter((x) => x.code.startsWith('D') && !(okDel.length && matchAny(x.file, okDel))).map((x) => x.file);
	out.push({
		name: '删除文件',
		ok: dels.length === 0,
		detail: dels.length ? `删了没批准删除的文件（删除要用 request --kind delete 申请，用户批准后才能删）：${dels.join('、')}` : '没有',
	});
	const locks = recordedLocks(store, t.id);
	const moved: string[] = [];
	for (const [f, h] of Object.entries(locks)) {
		let now = '';
		try {
			now = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, ...f.split('/')))).digest('hex');
		} catch {
			now = '';
		}
		if (now !== h) moved.push(f);
	}
	if (Object.keys(locks).length) {
		out.push({
			name: '锁文件',
			ok: moved.length === 0,
			detail: moved.length ? `调度器代跑以后，锁文件又被改了（不能手改锁文件）：${moved.join('、')}` : '和调度器代跑后的一样',
		});
	}
	return out;
}
