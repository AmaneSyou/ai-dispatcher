// 认领（架构第 13 节）：“这个文件我要改”，调度器按先来先得记下。认领是约定，不挡写入；
// 兜底是合并时的 git 冲突。判定都在中转的事务里做
import type { Store } from '../db.ts';
import { globToRegExp, matchAny } from '../glob.ts';
import type { CmdCtx, CmdOutcome } from './commands.ts';
import type { ClaimPath } from './paths.ts';
import { normClaimPath } from './paths.ts';
import { claimLine, conflictLine, conflictPush, hhmm, releaseLine, seatShort, staleClaimLine, taskLabel } from './plain.ts';
import type { MemberRow } from './store.ts';
import { closeIssues, insertMessage, openIssue } from './store.ts';

export type ClaimRow = {
	id: number;
	team_id: number;
	member_id: number;
	task_id: number | null;
	path_norm: string;
	path_show: string;
	by_ruling: number;
	created_at: string;
	released_at: string | null;
	release_why: string | null;
};

// 本文件不从 commands.ts 引值（两个文件互相引用），回执自己拼
const rep = (ok: boolean, code: string, text: string): CmdOutcome['reply'] => ({ ok, code, text });

export function liveClaims(store: Store, teamId: number): ClaimRow[] {
	return store.db.prepare('select * from team_claims where team_id = ? and released_at is null order by id').all(teamId) as unknown as ClaimRow[];
}

const isGlob = (s: string) => /[*?]/.test(s);
const asGlob = (s: string) => (s.endsWith('/') ? `${s}**` : s);
const literalPrefix = (s: string) => s.slice(0, s.search(/[*?]|$/));

// 两条认领会不会碰到同一个文件：完全相同；目录包含文件；glob 互相匹配；两个 glob 拿不准时按冲突算（宁可多报）
export function overlaps(a: string, b: string): boolean {
	if (a === b) return true;
	const ga = asGlob(a);
	const gb = asGlob(b);
	const pa = a.replace(/\/$/, '');
	const pb = b.replace(/\/$/, '');
	if (globToRegExp(ga).test(pb) || globToRegExp(gb).test(pa)) return true;
	if (isGlob(ga) && isGlob(gb)) {
		const fa = literalPrefix(ga);
		const fb = literalPrefix(gb);
		return fa.startsWith(fb) || fb.startsWith(fa);
	}
	return false;
}

// 认领的路径在不在这件活允许改的范围里（allow 为空 = 不限）。目录、glob 按字面去匹配 allow：比 allow 宽的一律算不在范围
export function inScope(p: string, allow: string[]): boolean {
	return allow.length === 0 || matchAny(p, allow);
}

function holderText(store: Store, members: MemberRow[], c: ClaimRow): { seat: string; task: string | null } {
	const m = members.find((x) => x.id === c.member_id);
	const t = c.task_id ? store.getTask(c.task_id) : null;
	return { seat: m ? seatShort(m) : '别的组员', task: t ? taskLabel(t) : null };
}

export function claimCmd(ctx: CmdCtx): CmdOutcome {
	const { store, team, member, members, task } = ctx;
	const from = seatShort(member);
	const raws = argPaths(ctx.msg.args.paths);
	const refused = (code: string, text: string, plain: string): CmdOutcome => ({
		row: { dst: 'leader', kind: 'claim', state: 'refused', task_id: task?.id ?? null, data: { paths: raws }, plain },
		reply: rep(false, code, text),
	});
	if (!raws.length) return refused('BAD_ARGS', '要写认领哪些文件，例如 claim src/a.ts src/b.ts', `【认领】${from}的认领没写路径，没执行`);
	if (!task) return refused('NOT_IN_SCOPE', '你现在没有在做的活，不能认领文件', `【认领】${from}现在没有活，认领没执行`);
	const paths: ClaimPath[] = [];
	for (const r of raws) {
		try {
			paths.push(normClaimPath(member.dir, r));
		} catch (e) {
			const why = e instanceof Error ? e.message : String(e);
			return refused('BAD_ARGS', `认领失败：${why}`, `【认领】${from}的认领路径不合规，没执行：${why}`);
		}
	}
	const outside = paths.filter((p) => !inScope(p.show, task.allow));
	if (outside.length) {
		const list = outside.map((p) => p.show).join('、');
		return refused('NOT_IN_SCOPE', `认领失败：${list} 不在你这件活的允许范围，先用 request 申请`, `【认领】${from}想认领 ${list}，不在它这件活的范围里，没执行`);
	}
	const ok: string[] = [];
	const conflicts: { p: ClaimPath; c: ClaimRow }[] = [];
	const insert = store.db.prepare('insert into team_claims (team_id, member_id, task_id, path_norm, path_show, created_at) values (?, ?, ?, ?, ?, ?)');
	for (const p of paths) {
		const live = liveClaims(store, team.id);
		if (live.some((c) => c.member_id === member.id && c.path_norm === p.norm)) {
			ok.push(p.show);
			continue;
		}
		const other = live.find((c) => c.member_id !== member.id && overlaps(c.path_norm, p.norm));
		if (other) {
			conflicts.push({ p, c: other });
			continue;
		}
		insert.run(team.id, member.id, task.id, p.norm, p.show, ctx.at);
		ok.push(p.show);
	}
	if (!conflicts.length) {
		return { row: { dst: 'all', kind: 'claim', state: 'logged', task_id: task.id, data: { paths: ok }, plain: claimLine(from, ok) }, reply: rep(true, 'OK', `认领成功：${ok.join('、')}`) };
	}
	const lines = conflicts.map(({ p, c }) => {
		const h = holderText(store, members, c);
		return `${p.show} 已被 ${h.seat}在 ${hhmm(c.created_at)} 认领${h.task ? `（在做 ${h.task}）` : ''}`;
	});
	const first = conflicts[0];
	const holderSeat = holderText(store, members, first.c).seat;
	const text = `认领失败：${lines.join('；')}。已通知组长；先做别的，或 say 跟 ${holderSeat}商量${ok.length ? `。（${ok.join('、')} 认领成功）` : ''}`;
	return {
		row: { dst: 'all', kind: 'claim', state: 'logged', task_id: task.id, data: { paths: ok, conflicts: conflicts.map((x) => x.p.show) }, plain: ok.length ? claimLine(from, ok) : `【认领】${from}的认领没成功（有冲突）` },
		reply: rep(false, 'CONFLICT', text),
		after: (msgId) => {
			for (const { p, c } of conflicts) {
				const holder = members.find((x) => x.id === c.member_id);
				const h = holderText(store, members, c);
				// 告诉持有人：别人也想改
				if (holder) {
					insertMessage(store, team.id, { src: 'dispatcher', dst: `member:${holder.idx}`, kind: 'conflict', state: 'new', task_id: c.task_id, ref_id: msgId, plain: conflictPush(from, p.show, taskLabel(task)), created_at: ctx.at });
				}
				// 记进组聊、交给组长（不急）
				const leaderMsg = insertMessage(store, team.id, { src: 'dispatcher', dst: 'leader', kind: 'conflict', state: 'new', task_id: task.id, ref_id: msgId, data: { path: p.show, holder: holder?.idx ?? null, wanter: member.idx }, plain: conflictLine(from, p.show, h.seat, c.created_at), created_at: ctx.at });
				openIssue(store, team.id, { kind: 'claim_conflict', title: `${p.show}：${from}和${h.seat}都要改`, owner: 'leader', taskId: task.id, memberId: member.id, ref: `claim:${c.path_norm}`, msgId: leaderMsg, at: ctx.at });
			}
		},
	};
}

export function releaseCmd(ctx: CmdCtx): CmdOutcome {
	const { store, team, member } = ctx;
	const from = seatShort(member);
	const all = ctx.msg.args.all === true;
	const raws = argPaths(ctx.msg.args.paths);
	if (!all && !raws.length) return { row: { dst: 'leader', kind: 'claim', state: 'refused', plain: `【认领】${from}的放手没写路径，没执行` }, reply: rep(false, 'BAD_ARGS', '要写放手哪些文件，或者 release --all') };
	const mine = liveClaims(store, team.id).filter((c) => c.member_id === member.id);
	let targets: ClaimRow[];
	const missing: string[] = [];
	if (all) targets = mine;
	else {
		targets = [];
		for (const r of raws) {
			let p: ClaimPath;
			try {
				p = normClaimPath(member.dir, r);
			} catch (e) {
				return { row: { dst: 'leader', kind: 'claim', state: 'refused', plain: `【认领】${from}的放手路径不合规，没执行` }, reply: rep(false, 'BAD_ARGS', `放手失败：${e instanceof Error ? e.message : String(e)}`) };
			}
			const hit = mine.find((c) => c.path_norm === p.norm);
			if (hit) targets.push(hit);
			else missing.push(p.show);
		}
	}
	releaseRows(store, team.id, targets, 'manual', ctx.at);
	const shown = targets.map((c) => c.path_show);
	const text = shown.length ? `已放手：${shown.join('、')}${missing.length ? `（${missing.join('、')} 你本来就没认领）` : ''}` : `没有要放手的：${missing.length ? `${missing.join('、')} 你本来就没认领` : '你现在没有认领任何文件'}`;
	return { row: { dst: 'all', kind: 'claim', state: 'logged', task_id: ctx.task?.id ?? null, data: { released: shown }, plain: shown.length ? releaseLine(from, shown) : `【认领】${from}想放手，但没有对应的认领` }, reply: rep(true, 'OK', text) };
}

function argPaths(v: unknown): string[] {
	const xs = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[,，]/) : [];
	return xs
		.filter((x): x is string => typeof x === 'string')
		.map((x) => x.trim().slice(0, 300))
		.filter(Boolean)
		.slice(0, 30);
}

// 放手若干条认领，并关掉和它们有关的认领冲突问题
function releaseRows(store: Store, teamId: number, rows: ClaimRow[], why: string, at: string): void {
	const stmt = store.db.prepare('update team_claims set released_at = ?, release_why = ? where id = ? and released_at is null');
	for (const c of rows) {
		stmt.run(at, why, c.id);
		closeIssues(store, teamId, { kinds: ['claim_conflict'], ref: `claim:${c.path_norm}`, at });
	}
}

// 组长改判（第 2b 步的 rule 命令调用）：把这条路径上别人的认领放掉，改归 toMember；返回被放掉的座位
export function ruleClaim(store: Store, teamId: number, p: ClaimPath, to: MemberRow, taskId: number | null, at: string): number[] {
	const live = liveClaims(store, teamId).filter((c) => overlaps(c.path_norm, p.norm) && c.member_id !== to.id);
	releaseRows(store, teamId, live, 'leader', at);
	const mine = liveClaims(store, teamId).find((c) => c.member_id === to.id && c.path_norm === p.norm);
	if (!mine) store.db.prepare('insert into team_claims (team_id, member_id, task_id, path_norm, path_show, by_ruling, created_at) values (?, ?, ?, ?, ?, 1, ?)').run(teamId, to.id, taskId, p.norm, p.show, at);
	closeIssues(store, teamId, { kinds: ['claim_conflict'], ref: `claim:${p.norm}`, at });
	return [...new Set(live.map((c) => c.member_id))];
}

// 自动放手：活合并 / 取消 / 换座位时放掉这件活的认领（第 3 步调用）
export function releaseForTask(store: Store, teamId: number, taskId: number, why: string, at: string): number {
	const rows = liveClaims(store, teamId).filter((c) => c.task_id === taskId);
	releaseRows(store, teamId, rows, why, at);
	return rows.length;
}

// 座位停用时放掉它全部认领
export function releaseForMember(store: Store, teamId: number, memberId: number, why: string, at: string): number {
	const rows = liveClaims(store, teamId).filter((c) => c.member_id === memberId);
	releaseRows(store, teamId, rows, why, at);
	return rows.length;
}

// 认领超时多久自动放手
export const STALE_CLAIM_MS = 60 * 60_000;
// 认领对应的活还在这些状态：说明还没做完 / 还没合并，认领留着（由第 3 步的合并、取消、换座位放手）
const LIVE_TASK = new Set(['pooled', 'queued', 'running', 'gating', 'reviewing', 'passed', 'needs_human']);

// 超时自动放手（第 13 节“持有人不在跑且认领超过 60 分钟”）：持有人此刻没在跑、已经停下超过 60 分钟
// （从认领时间和它最近一轮结束时间里晚的那个算起：做了一个多小时的活刚结束，认领不能马上被放掉），
// 而且认领对应的活已经不在进行。放掉并告诉组长。running(m) 判断座位此刻是不是在跑
export function releaseStale(store: Store, teamId: number, members: MemberRow[], now: number, running: (m: MemberRow) => boolean, at: string): number {
	const live = liveClaims(store, teamId);
	let n = 0;
	for (const m of members) {
		if (running(m)) continue;
		const ended = m.run_ended_at ? Date.parse(m.run_ended_at) : 0;
		const rows = live.filter((c) => {
			if (c.member_id !== m.id) return false;
			if (now - Math.max(Date.parse(c.created_at), ended) <= STALE_CLAIM_MS) return false;
			const t = c.task_id ? store.getTask(c.task_id) : null;
			return !(t && LIVE_TASK.has(t.status));
		});
		if (!rows.length) continue;
		releaseRows(store, teamId, rows, 'stale', at);
		insertMessage(store, teamId, { src: 'dispatcher', dst: 'leader', kind: 'notice', state: 'new', plain: staleClaimLine(seatShort(m), rows.map((c) => c.path_show)), created_at: at });
		n += rows.length;
	}
	return n;
}
