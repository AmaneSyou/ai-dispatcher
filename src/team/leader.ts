// 组长命令（架构第 7.6 节：第 2b 步接上 answer / decide / add / tell / status，第 3a 步接上 assign）和把工作组装进中转的 installTeam。
// 命令处理只改数据库（在中转的事务里跑），回复 / 推送由中转写文件。处理时出错一律回 BAD_ARGS 之类的回执，不往外抛
// （抛出去中转会当成“调度器出错”重试三次再当坏信）。
// 第 3b 步补上：change / stop / cancel / rule / diff / member / merge-main / wrap / notify / remerge（组长的 handoff 是第 5 步的收尾交接）。
// 要动 git、中止正在跑的活的（叫停、取消后清理隔间、合主干、只重新合）这里只记进数据库，由调度器的 tick / 中转扫描接着做
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Store, Task } from '../db.ts';
import { checkTaskModel } from '../actions.ts';
import type { CmdCtx, CmdHandler, CmdOutcome } from './commands.ts';
import { argStr, reply } from './commands.ts';
import { addSeat, insertPoolItems, normalizeItem, poolLines, TeamInputError } from './create.ts';
import { applyBudget, stopForBudget } from './budget.ts';
import { allDoneTick, budgetWrapForced, handoffTick } from './handoff.ts';
import { auditLine, closeHoldsForReassign, leaderMemberDecide, mergeOkNotice, queueAuditReviews, unreviewedCount } from './audit-team.ts';
import type { AuditRecord } from '../audit-records.ts';
import { askUser, deny, getRecord, markReviewed, recordsOfTask, recordsOfTeam } from '../audit-records.ts';
import { defang } from '../prompts.ts';
import { hivePaths, hiveUnsafe } from './dirs.ts';
import type { TeamHub } from './hub.ts';
import { startReleaseJobs } from './jobs.ts';
import { mergeWait, mergeWaitWhy, newDrops, waitingUserMerges, waitUserMergeRow } from './main-merge.ts';
import { atomicWrite, normClaimPath } from './paths.ts';
import { freeSeat, pooledItem, reassignItem, remergeItem } from './pool.ts';
import { decideRequest, expireUserRequests, PermError, requestHandler, seatRunning, startApprovedRuns, unblockSeat } from './perms.ts';
import type { Decision } from './perms.ts';
import { answerLine, MEMBER_STATE_LABEL, oneLine, partyLabel, seatLabel, seatShort, taskLabel, tellLine } from './plain.ts';
import type { MemberRow, TeamRow } from './store.ts';
import { bumpWakeActions, closeIssues, getMember, getMessage, getTeam, insertMessage, issuesOf, markDup, membersOf, openAsks, setReply, updateMember, updateTeam } from './store.ts';
import { run } from '../util.ts';
import { releaseForMember, releaseForTask, ruleClaim } from './claims.ts';
import { seatQuota } from './views.ts';
import { maybeWake } from './wake.ts';

const H = 'node .hive/hive.mjs';

// 组状态的大白话（报错里用；和 api.ts 的 TEAM_STATUS_LABEL 一致。api.ts 引用这个文件，这里不能反过来引用它）
const TEAM_STATUS_TEXT: Record<string, string> = { forming: '组长在拆第一批活', running: '在干活', paused: '暂停了', budget: '额度 / 预算不够，停下了', needs_you: '停下了，要你处理', wrapping: '在收尾', done: '结束了', cancelled: '取消了' };

const fail = (ctx: CmdCtx, code: string, text: string): CmdOutcome => ({
	row: { dst: 'leader', kind: 'system', state: 'refused', plain: `【系统】组长的 ${oneLine(ctx.msg.cmd, 20)} 命令没执行：${oneLine(text, 80)}` },
	reply: reply(false, code, text),
});

// 这条命令是谁做的：组长自己，或者你在面板 / 命令行替组长做的（第 4 步）
const boss = (ctx: CmdCtx): string => (ctx.by === 'user' ? '用户' : '组长');

const posOf = (ctx: CmdCtx): string[] => (Array.isArray(ctx.msg.args.pos) ? ctx.msg.args.pos.filter((x): x is string => typeof x === 'string').map((x) => x.slice(0, 2000)) : []);
const bodyOf = (ctx: CmdCtx): string => (ctx.msg.body ?? '').trim();

// 批 / 拒的写法：批准 / 同意 / grant / yes；拒绝 / 不批 / deny / no；已处理 / done
export function parseDecision(word: string): Decision | null {
	const w = word.trim().toLowerCase();
	if (['批准', '同意', '批', 'grant', 'yes', 'ok', 'approve'].includes(w)) return 'grant';
	if (['拒绝', '不批', '不同意', '拒', 'deny', 'no', 'reject'].includes(w)) return 'deny';
	if (['已处理', '处理了', 'done'].includes(w)) return 'done';
	return null;
}

// ---------- answer ----------

type Section = { tag: string; id: number; text: string };

// “## Q12 …” / “## R5 …” 分段；第一段前面的文字不算
export function parseSections(text: string): Section[] {
	const out: Section[] = [];
	let cur: Section | null = null;
	for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
		const m = /^\s{0,3}#{1,4}\s*([QqRr])\s*(\d+)\b[\s:：.、-]*(.*)$/.exec(line);
		if (m) {
			if (cur) out.push(cur);
			cur = { tag: m[1].toUpperCase(), id: Number(m[2]), text: m[3] ? `${m[3]}\n` : '' };
			continue;
		}
		if (cur) cur.text += `${line}\n`;
	}
	if (cur) out.push(cur);
	return out.map((s) => ({ ...s, text: s.text.trim() }));
}

function answerOne(ctx: CmdCtx, id: number, text: string, lines: string[], done: string[], miss: string[]): void {
	const { store, team, members } = ctx;
	const m = getMessage(store, id);
	if (!m || m.team_id !== team.id || m.kind !== 'ask') return void miss.push(`Q${id}（本组没有这个问题）`);
	if (!text) return void miss.push(`Q${id}（回答是空的）`);
	// 已经回答过 / 已经让组员自己判断了：照样送过去（组员收件箱里是第二次回复），以后者为准
	if (!['open', 'answered', 'expired'].includes(m.state ?? '')) return void miss.push(`Q${id}（这个问题已经不在等回答，状态 ${m.state}）`);
	const who = partyLabel(m.src, members);
	setReply(store, id, { v: 1, client_id: m.client_id ?? '', ok: true, code: 'ANSWERED', text: `${boss(ctx)}回答（Q${id}）：${text}` }, { state: 'answered', done_at: ctx.at });
	closeIssues(store, team.id, { kinds: ['ask_unanswered'], ref: `ask:${id}`, at: ctx.at });
	const seat = members.find((x) => `member:${x.idx}` === m.src) ?? null;
	unblockSeat(store, team.id, seat, Boolean(seat && seatRunning(seat)));
	lines.push(answerLine(who, `Q${id}`, text, boss(ctx)));
	done.push(`Q${id} 已回答`);
}

function decideOne(ctx: CmdCtx, id: number, decision: Decision, note: string, lines: string[], done: string[], miss: string[]): void {
	try {
		lines.push(decideRequest(ctx.store, ctx.cfg, { teamId: ctx.team.id, msgId: id, decision, by: 'leader', note, at: ctx.at, running: seatRunning }));
		done.push(`R${id} ${decision === 'grant' ? '已批准' : decision === 'deny' ? '已拒绝' : '已标成处理过'}`);
	} catch (e) {
		miss.push(`R${id}（${e instanceof Error ? e.message : String(e)}）`);
	}
}

function finishBatch(ctx: CmdCtx, lines: string[], done: string[], miss: string[], what: string): CmdOutcome {
	if (!done.length) return fail(ctx, miss.some((x) => /没有这个|不在等|处理过|本组没有/.test(x)) ? 'NOT_FOUND' : 'BAD_ARGS', `${what}一件都没处理成：${miss.join('；') || '没写内容'}`);
	return {
		row: { dst: 'all', kind: 'answer', state: 'logged', plain: lines.join('\n'), body: bodyOf(ctx) || null },
		reply: reply(true, 'OK', `已处理：${done.join('；')}${miss.length ? `。没处理：${miss.join('；')}` : ''}`),
	};
}

function answer(ctx: CmdCtx): CmdOutcome {
	const pos = posOf(ctx);
	const body = bodyOf(ctx);
	const lines: string[] = [];
	const done: string[] = [];
	const miss: string[] = [];
	const one = pos[0] ? /^[Qq](\d+)$/.exec(pos[0]) : null;
	if (one) {
		answerOne(ctx, Number(one[1]), body || pos.slice(1).join(' ').trim(), lines, done, miss);
		return finishBatch(ctx, lines, done, miss, '回答');
	}
	const secs = parseSections(body);
	if (!secs.length) return fail(ctx, 'BAD_ARGS', `没找到要回答的问题：文件里每段用 “## Q12” / “## R5” 开头；只答一个用 ${H} answer Q12 --file 文件`);
	for (const s of secs.slice(0, 50)) {
		if (s.tag === 'Q') answerOne(ctx, s.id, s.text, lines, done, miss);
		else {
			const [first, ...rest] = s.text.split('\n');
			const word = (first ?? '').trim().split(/[\s，,：:。]+/)[0] ?? '';
			const d = parseDecision(word);
			if (!d) {
				miss.push(`R${s.id}（第一行要写 批准 或 拒绝）`);
				continue;
			}
			const note = [(first ?? '').trim().slice(word.length).replace(/^[\s，,：:。]+/, ''), ...rest].join('\n').trim();
			decideOne(ctx, s.id, d, note, lines, done, miss);
		}
	}
	return finishBatch(ctx, lines, done, miss, '回答和批复');
}

function decide(ctx: CmdCtx): CmdOutcome {
	const pos = posOf(ctx);
	const m = /^[Rr]?(\d+)$/.exec(pos[0] ?? '');
	const d = parseDecision(pos[1] ?? argStr(ctx.msg.args.decision, 20));
	if (!m || !d) return fail(ctx, 'BAD_ARGS', `写法：${H} decide R5 批准，或 decide R5 拒绝 理由`);
	const note = [pos.slice(2).join(' '), argStr(ctx.msg.args.note, 500), bodyOf(ctx)].filter(Boolean).join('\n').trim();
	const lines: string[] = [];
	const done: string[] = [];
	const miss: string[] = [];
	decideOne(ctx, Number(m[1]), d, note, lines, done, miss);
	if (!done.length) {
		const why = miss.join('；');
		return fail(ctx, /要用户批/.test(why) ? 'NEED_USER' : 'NOT_FOUND', why);
	}
	return finishBatch(ctx, lines, done, miss, '批复');
}

// ---------- add ----------

// 第 5c 步（冒烟 K9）：组还在 forming（组长在拆第一批活、或者第一批等用户看）时，往任务池放活 / 派活 / 改座位的命令一律不收。
// 以前第一轮里 add 和第一批方案（items）两种都认，组长两边各写一遍，结果出了两件一模一样的活；
// 开了“第一批先给我看”的组，第一轮里 add 直接进任务池 = 绕过了用户的审批。
// member（加座位、换模型、停用）同理（挑错 正确性 2）：第一轮里 member add 加了座位，批准时方案里提议的组员就整个被丢掉，方案作废；
// 开了“第一批先给我看”的组，你还没看方案就多了组员
export const FORMING_REFUSE = `第一轮把活写进第一批方案（最后那个 json 的 items），用户 / 调度器批准后才进任务池；之后再用 add`;
const FORMING_NEXT: Record<string, string> = {
	add: FORMING_REFUSE,
	assign: '第一批每件活派给谁写在第一批方案里（items 的 to 写座位号），用户 / 调度器批准后活进任务池会按 to 派出去；之后要改派再用 assign',
	member: '组里还没有组员时，组员写进第一批方案的 members；座位的增减、换模型、停用等批准后再用 member',
};
function refuseWhileForming(ctx: CmdCtx): CmdOutcome | null {
	if (ctx.team.status !== 'forming') return null;
	const cmd = String(ctx.msg.cmd);
	return fail(ctx, 'FORMING', `工作组还没开工（组长在拆第一批活，或者第一批活在等用户批准），这条 ${cmd} 没执行，任务池和座位都没动。${FORMING_NEXT[cmd] ?? FORMING_REFUSE}`);
}

function add(ctx: CmdCtx, hub: TeamHub | null): CmdOutcome {
	const { cfg, store, team, members } = ctx;
	const forming = refuseWhileForming(ctx);
	if (forming) return forming;
	const body = bodyOf(ctx);
	if (!body) return fail(ctx, 'BAD_ARGS', `要把活写进 json 文件再 ${H} add --file 文件（格式见 help）`);
	let raw: unknown;
	try {
		raw = JSON.parse(body);
	} catch (e) {
		return fail(ctx, 'BAD_ARGS', `文件不是合法的 json：${e instanceof Error ? e.message : String(e)}`);
	}
	const list = Array.isArray(raw) ? raw : raw && typeof raw === 'object' && Array.isArray((raw as { items?: unknown }).items) ? (raw as { items: unknown[] }).items : [raw];
	if (!list.length) return fail(ctx, 'BAD_ARGS', 'items 是空的');
	if (list.length > 12) return fail(ctx, 'LIMIT_ITEMS', `一次最多加 12 件（这次 ${list.length} 件）`);
	const first = ctx.msg.args.first === true;
	const own = new Set((store.db.prepare(`select id from tasks where team_id = ? and kind != 'team-lead'`).all(team.id) as { id: number }[]).map((r) => Number(r.id)));
	try {
		const items = list.map((x, i) => {
			const it = normalizeItem(cfg, x, i + 1, members, (d) => own.has(d));
			return first ? { ...it, first: true } : it;
		});
		const ids = insertPoolItems(cfg, store, team, items, 'leader', ctx.at);
		const names = ids.map((id) => `#${id}`).join('、');
		const seats = [...new Set(ids.map((id) => store.getTask(id)?.member_id).filter((x): x is number => x != null))];
		const warn = seats.map((sid) => quotaNote(ctx, hub, sid)).filter(Boolean).join('');
		return {
			row: { dst: 'all', kind: 'system', state: 'done', plain: `【加活】组长加了 ${ids.length} 件：${names}` },
			reply: reply(true, 'OK', `加好了：${names}（进了任务池，调度器会按座位派下去；${H} status 看任务池）${warn}`, { ids }),
		};
	} catch (e) {
		if (e instanceof TeamInputError) return fail(ctx, e.code, e.message);
		throw e;
	}
}

// ---------- assign（第 3a 步） ----------

// assign <任务号> [<座位号>] [--first]：把任务池里的活派给某个座位 / 改派；停下的活（合并冲突、验收用完轮数等）派人接着做
function assign(ctx: CmdCtx, hub: TeamHub | null): CmdOutcome {
	const forming = refuseWhileForming(ctx);
	if (forming) return forming;
	const pos = posOf(ctx);
	const id = Number((pos[0] ?? argStr(ctx.msg.args.task, 20)).replace(/^#/, ''));
	const rawSeat = (pos[1] ?? argStr(ctx.msg.args.to, 10)).replace(/^#|号$/g, '').toLowerCase();
	if (!Number.isInteger(id) || id <= 0) return fail(ctx, 'BAD_ARGS', `写法：${H} assign 61 2（把 #61 派给 2 号；加 --first 排到最前；冲突 / 停下的活不写座位 = 交回原来的人）`);
	let seat: number | null = null;
	if (rawSeat && rawSeat !== 'any') {
		seat = Number(rawSeat);
		if (!Number.isInteger(seat)) return fail(ctx, 'BAD_ARGS', `座位要写数字（例如 assign ${id} 2），现在写的是 ${rawSeat}`);
	}
	try {
		const r = reassignItem(ctx.store, ctx.cfg, ctx.team, ctx.members, id, seat, ctx.msg.args.first === true, ctx.at);
		const to = ctx.store.getTask(id)?.member_id;
		return { row: { dst: 'all', kind: 'assign', state: 'logged', task_id: id, plain: r.line }, reply: reply(true, 'OK', `${r.text}${to ? quotaNote(ctx, hub, to) : ''}`) };
	} catch (e) {
		if (e instanceof TeamInputError) return fail(ctx, e.code, e.message);
		throw e;
	}
}

// ---------- tell ----------

function tell(ctx: CmdCtx): CmdOutcome {
	const pos = posOf(ctx);
	const raw = (pos[0] ?? argStr(ctx.msg.args.to, 20)).toLowerCase();
	const text = bodyOf(ctx) || pos.slice(1).join(' ').trim();
	if (!raw || !text) return fail(ctx, 'BAD_ARGS', `写法：${H} tell 2 "话"（全组写 all；长的用 --file）`);
	let dst: string;
	if (raw === 'all' || raw === '全组') dst = 'all';
	else {
		const n = Number(raw.replace(/^#|号$/g, ''));
		if (!Number.isInteger(n) || !ctx.members.some((m) => m.role === 'member' && m.idx === n)) return fail(ctx, 'NOT_FOUND', `组里没有 ${raw} 这个座位（写座位号或 all）`);
		dst = `member:${n}`;
	}
	return {
		row: { dst, kind: 'say', state: 'new', body: text, plain: tellLine(dst === 'all' ? '全组' : partyLabel(dst, ctx.members), text) },
		reply: reply(true, 'OK', `已发出（给${dst === 'all' ? '全组' : partyLabel(dst, ctx.members)}）`),
	};
}

// ---------- status ----------

export function statusText(store: Store, team: TeamRow, members: MemberRow[]): string {
	const asks = openAsks(store, team.id);
	const issues = issuesOf(store, team.id, 'open');
	return [
		`工作组 #${team.id}「${team.title}」：${team.status}${team.reason ? `（${team.reason}）` : ''}`,
		'座位：',
		...members.filter((m) => m.role === 'member').map((m) => `- ${seatLabel(m)}：${MEMBER_STATE_LABEL[m.state] ?? m.state}${m.current_task_id ? `，在做 #${m.current_task_id}` : ''}${m.last_progress ? `，${oneLine(m.last_progress, 60)}` : ''}`),
		'任务池：',
		...(poolLines(store, team.id).map((x) => `- ${x}`) || []),
		`在等的问题 / 申请：${asks.length ? asks.map((a) => `${a.kind === 'ask' ? 'Q' : 'R'}${a.id}（${partyLabel(a.src, members)}${a.kind === 'request' && a.level === 2 ? '，等用户批' : ''}）`).join('、') : '无'}`,
		`问题清单：${issues.length ? issues.map((i) => i.title).join('；') : '无'}`,
	].join('\n');
}

function status(ctx: CmdCtx): CmdOutcome {
	return { row: { dst: 'leader', kind: 'system', state: 'done', plain: '【系统】组长看了全组概况' }, reply: reply(true, 'OK', statusText(ctx.store, ctx.team, ctx.members)) };
}


// ---------- 额度提醒（第 22A.3 节第 1 条：派给预计不够的座位时提醒一句，不硬拦） ----------

function quotaNote(ctx: CmdCtx, hub: TeamHub | null, memberId: number): string {
	const m = getMember(ctx.store, memberId);
	if (!m || m.role !== 'member') return '';
	const est = seatQuota(ctx.store, ctx.cfg, ctx.team, m, ctx.now, hub?.quotaSource ?? (() => null));
	return est.verdict === 'not_enough' ? `。提醒：${seatLabel(m)}的额度可能不够（${oneLine(est.line, 120)}），调度器派活前还会再查一次，不够就先不派` : '';
}

// ---------- change / stop / cancel（第 12.1、12.2 节） ----------

const ENDED = ['merged', 'cancelled', 'accepted', 'rejected'];
const RUNNING = ['running', 'gating', 'reviewing'];

function itemOf(ctx: CmdCtx, raw: string | undefined): Task {
	const id = Number(String(raw ?? '').replace(/^#/, ''));
	if (!Number.isInteger(id) || id <= 0) throw new TeamInputError('BAD_ARGS', `要写任务号（例如 ${ctx.msg.cmd} 61）`);
	const t = ctx.store.getTask(id);
	if (!t || t.team_id !== ctx.team.id || t.kind === 'team-lead') throw new TeamInputError('NOT_FOUND', `本组没有 #${id} 这件活`);
	return t;
}

// 还没开工：额度中断等改派的活（needs_reassign）虽然也在任务池里，但分支上已经有半成品，不算没开工
const notStarted = (t: Task) => !t.needs_reassign && (t.status === 'pooled' || (t.status === 'queued' && !t.base_sha));
const seatOf = (ctx: CmdCtx, t: Task) => ctx.members.find((m) => m.id === t.member_id) ?? null;
const hhmmNow = (at: string) => new Date(at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });

function setSpec(store: Store, id: number, spec: string, at: string): void {
	store.db.prepare('update tasks set spec = ?, updated_at = ? where id = ?').run(spec, at, id);
}

function change(ctx: CmdCtx): CmdOutcome {
	const pos = posOf(ctx);
	const t = itemOf(ctx, pos[0]);
	const text = bodyOf(ctx) || pos.slice(1).join(' ').trim();
	if (!text) return fail(ctx, 'BAD_ARGS', `新说明是空的：写进文件再 ${H} change ${t.id} --file 文件`);
	if (ENDED.includes(t.status)) return fail(ctx, 'BAD_ARGS', `#${t.id} 已经结束（${t.status}），不能再改；要做就 add 一件新的`);
	if (t.status === 'passed') return fail(ctx, 'BAD_ARGS', `#${t.id} 已经做完、正在合进工作组分支，改不了；要改就 add 一件新的`);
	const label = taskLabel(t);
	if (notStarted(t)) {
		setSpec(ctx.store, t.id, text, ctx.at);
		ctx.store.addEvent(t.id, null, 'info', 'team', `${boss(ctx)}改了说明（还没开工）`);
		return { row: { dst: 'all', kind: 'change', state: 'logged', task_id: t.id, body: text, plain: `【改需求】${boss(ctx)}改了 ${label}的说明（还没开工，按新说明做）` }, reply: reply(true, 'OK', `#${t.id} 还没开工，说明已经换成新的`) };
	}
	// 已经开工了：说明后面追加这次的改动（之后每一轮都看得到），推一条“改需求”给做的人
	setSpec(ctx.store, t.id, `${t.spec}\n\n【${boss(ctx)} ${hhmmNow(ctx.at)} 改了需求，以这里为准】\n${text}`, ctx.at);
	ctx.store.addEvent(t.id, null, 'info', 'team', `${boss(ctx)}改了需求：${oneLine(text, 200)}`);
	const seat = seatOf(ctx, t);
	const live = ['queued', ...RUNNING].includes(t.status);
	if (seat && live) {
		return {
			row: { dst: `member:${seat.idx}`, kind: 'change', state: 'new', task_id: t.id, body: text, plain: `【改需求】${boss(ctx)}改了 ${label}的需求（${seatShort(seat)}在做）：${oneLine(text, 80)}` },
			reply: reply(true, 'OK', `已经推给 ${seatLabel(seat)}（它下次看 inbox 时收到；要它马上停下按新说明重做就用 stop）`),
		};
	}
	return {
		row: { dst: 'all', kind: 'change', state: 'logged', task_id: t.id, body: text, plain: `【改需求】${boss(ctx)}改了 ${label}的需求` },
		reply: reply(true, 'OK', `说明改好了。#${t.id} 现在停着（${t.status}），用 assign ${t.id} [座位号] 让人按新说明接着做`),
	};
}

function stop(ctx: CmdCtx): CmdOutcome {
	const pos = posOf(ctx);
	const t = itemOf(ctx, pos[0]);
	const text = bodyOf(ctx) || pos.slice(1).join(' ').trim() || argStr(ctx.msg.args.note, 2000);
	// 不带说明 = 取消
	if (!text) return cancelItem(ctx, t, argStr(ctx.msg.args.why, 300) || `${boss(ctx)}叫停，没写新说明`);
	if (ENDED.includes(t.status)) return fail(ctx, 'BAD_ARGS', `#${t.id} 已经结束（${t.status}）`);
	if (t.status === 'passed') return fail(ctx, 'BAD_ARGS', `#${t.id} 已经做完、正在合进工作组分支，停不了；要改就 add 一件新的`);
	if (notStarted(t) || ['needs_human', 'failed'].includes(t.status) || (t.status === 'pooled' && t.needs_reassign)) return change(ctx);
	const seat = seatOf(ctx, t);
	const who = seat ? seatLabel(seat) : '组员';
	ctx.store.updateTask(t.id, { stop_note: text });
	ctx.store.addEvent(t.id, null, 'warn', 'team', `${boss(ctx)}叫停：${oneLine(text, 200)}`);
	return {
		row: { dst: 'all', kind: 'stop', state: 'logged', task_id: t.id, body: text, plain: `【叫停】${boss(ctx)}叫停了 ${who}的 ${taskLabel(t)}，让它按新说明重做` },
		reply: reply(true, 'OK', `已叫停：${who}这一轮会马上停下，同一个会话按新说明返工（隔间里做到一半的改动保留）`),
	};
}

function cancelItem(ctx: CmdCtx, t: Task, why: string): CmdOutcome {
	const { store, team } = ctx;
	if (ENDED.includes(t.status)) return fail(ctx, 'BAD_ARGS', `#${t.id} 已经结束（${t.status}）`);
	if (t.status === 'passed') return fail(ctx, 'BAD_ARGS', `#${t.id} 已经做完、正在合进工作组分支，取消不了；合进去以后不想要的话 add 一件把它改回去的活`);
	const seat = seatOf(ctx, t);
	const started = Boolean(t.base_sha) && !notStarted(t);
	// 第 5d 步（D.7）：停着等放行的记录关掉（当作没放行）
	closeHoldsForReassign(store, t, `${boss(ctx)}取消了这件活，这条命令没被放行`, ctx.at);
	store.updateTask(t.id, {
		status: 'cancelled',
		stop_note: null,
		pool_orig: null,
		needs_reassign: 0,
		reason: `${boss(ctx)}取消了：${why}`,
		// 还没开工的没有现场要清；开了工的由调度器把隔间里的改动另存成分支后清掉
		...(started ? {} : { worktree: null }),
	});
	releaseForTask(store, team.id, t.id, '这件活取消了', ctx.at);
	if (seat) freeSeat(store, seat.id, t.id);
	closeIssues(store, team.id, { kinds: ['gate_fail', 'merge_conflict', 'merge_error', 'agent_error', 'quota_stop'], taskId: t.id, at: ctx.at });
	store.addEvent(t.id, null, 'warn', 'cancelled', `${boss(ctx)}取消了：${why}`);
	const deps = (store.db.prepare(`select id from tasks where team_id = ? and status in ('pooled', 'queued') and kind != 'team-lead'`).all(team.id) as { id: number }[])
		.map((r) => store.getTask(Number(r.id))!)
		.filter((x) => x?.depends_on.includes(t.id));
	const depText = deps.length ? `。注意：${deps.map((x) => `#${x.id}`).join('、')} 依赖它，不会再开工，要 cancel 或用 change 改掉依赖后重新 add` : '';
	return {
		row: { dst: 'all', kind: 'cancel', state: 'logged', task_id: t.id, plain: `【取消】${boss(ctx)}取消了 ${taskLabel(t)}${seat ? `（${seatShort(seat)}）` : ''}：${oneLine(why, 80)}` },
		reply: reply(true, 'OK', `#${t.id} 取消了${started ? '（在跑的这一轮会停下；隔间里的改动另存成分支 team/' + team.id + '/drop-t' + t.id + '，不丢）' : ''}${depText}`),
	};
}

function cancel(ctx: CmdCtx): CmdOutcome {
	const pos = posOf(ctx);
	const t = itemOf(ctx, pos[0]);
	return cancelItem(ctx, t, argStr(ctx.msg.args.why, 300) || pos.slice(1).join(' ').trim() || bodyOf(ctx) || '（没写原因）');
}

// ---------- rule（认领改判） ----------

function seatArg(ctx: CmdCtx, raw: string | undefined): MemberRow {
	const n = Number(String(raw ?? '').replace(/^#|号$/g, ''));
	const m = ctx.members.find((x) => x.role === 'member' && x.idx === n);
	if (!m) throw new TeamInputError('NOT_FOUND', `组里没有 ${raw ?? '（没写）'} 号组员`);
	return m;
}

function rule(ctx: CmdCtx): CmdOutcome {
	const pos = posOf(ctx);
	if (pos.length < 2) return fail(ctx, 'BAD_ARGS', `写法：${H} rule src/a.ts 2（把 src/a.ts 判给 2 号）`);
	const to = seatArg(ctx, pos[1]);
	let p;
	try {
		p = normClaimPath(to.dir, pos[0]);
	} catch (e) {
		return fail(ctx, 'BAD_ARGS', `路径不对：${e instanceof Error ? e.message : String(e)}`);
	}
	const lost = ruleClaim(ctx.store, ctx.team.id, p, to, to.current_task_id, ctx.at);
	const names = [...new Set(lost)].map((id) => ctx.members.find((m) => m.id === id)).filter((m): m is MemberRow => Boolean(m));
	const plain = `【认领】组长把 ${p.show} 判给了 ${seatLabel(to)}${names.length ? `（${names.map(seatShort).join('、')}的认领放掉了，先别改它）` : ''}`;
	return {
		row: { dst: 'all', kind: 'rule', state: 'new', plain, data: { path: p.show, to: to.idx } },
		reply: reply(true, 'OK', plain.replace(/^【认领】/, '')),
	};
}

// ---------- diff（看某个组员现在的改动 / 某件活改了什么 / 工作组分支相对主干改了什么） ----------
// diff <座位号>：那个组员隔间里现在的改动（相对这件活开工时）；diff main：工作组分支相对主干（和主干的分叉点）改了什么，
// 合主干前看规模；diff #<任务号>：这件活改了什么（合进工作组分支了的看那次合并，没合的看它分支相对开工时）。
// 都写进组长目录的 .hive/state/ 下（不含 .hive）。
// 第 4 步（挑错 C13）：以前 git 是在中转的事务里同步跑的，一个大仓库的 diff 要几秒，这几秒里整个调度器（别的组、面板的写操作）都在等。
// 现在命令处理只做检查、记一条“要取改动”（kind = diff，dst = dispatcher，state = pending），git 放到后台（teamTick 里启动，
// 和合主干一样放进 Runner.active，关调度器时会等它）；取完再写回执（组长的 hive.mjs 一般 1～2 秒就拿到；超过 15 秒就去收件箱看）。
// 调度器在取的时候被关掉：重启后那条还是 pending，会再取一次（只是读，取两次没关系）。仍然有 20 秒超时、只保留前 400KB

const DIFF_MAX = 400_000;
const DIFF_TIMEOUT_MS = 20_000;

// 后台要做的事（存在那条消息的 data 里）
type DiffJob =
	| { mode: 'main'; name: string; what: string }
	| { mode: 'range'; name: string; from: string; to: string; what: string }
	| { mode: 'seat'; name: string; seat: number; dir: string; base: string; head: string };

function diffRow(ctx: CmdCtx, job: DiffJob, what: string): CmdOutcome {
	return { row: { dst: 'dispatcher', kind: 'diff', state: 'pending', data: { job }, plain: `【系统】${boss(ctx)}看了${what}` }, reply: null };
}

function diff(ctx: CmdCtx): CmdOutcome {
	const pos = posOf(ctx);
	const raw = (pos[0] ?? argStr(ctx.msg.args.to, 20)).trim();
	const { team, cfg } = ctx;
	if (raw.toLowerCase() === 'main') {
		const project = cfg.projects[team.project];
		if (!project) return fail(ctx, 'NOT_FOUND', `项目 ${team.project} 不在设置里了`);
		const what = `工作组分支相对主干 ${project.baseBranch} 的改动（合主干时大致就是这些）`;
		return diffRow(ctx, { mode: 'main', name: 'main', what }, what);
	}
	if (/^(#|t)\d+$/i.test(raw)) {
		const t = itemOf(ctx, raw.replace(/^t/i, ''));
		if (!cfg.projects[team.project]) return fail(ctx, 'NOT_FOUND', `项目 ${team.project} 不在设置里了`);
		if (t.merge_sha) {
			const what = `${taskLabel(t)}合进工作组分支时带进来的改动`;
			return diffRow(ctx, { mode: 'range', name: `t${t.id}`, from: `${t.merge_sha}^1`, to: t.merge_sha, what }, what);
		}
		if (!t.branch || !t.base_sha) return fail(ctx, 'BAD_ARGS', `#${t.id} 还没开工（没有分支），没有改动可看`);
		const what = `${taskLabel(t)}分支上相对开工时提交了的改动（隔间里还没提交的看 diff <座位号>）`;
		return diffRow(ctx, { mode: 'range', name: `t${t.id}`, from: t.base_sha, to: t.branch, what }, what);
	}
	const m = seatArg(ctx, raw || undefined);
	const t = m.current_task_id ? ctx.store.getTask(m.current_task_id) : null;
	const base = t?.base_sha && t.worktree && t.worktree.toLowerCase() === m.dir.toLowerCase() ? t.base_sha : team.team_branch;
	if (!fs.existsSync(path.join(m.dir, '.git'))) return fail(ctx, 'NOT_FOUND', `${seatLabel(m)}的隔间不在了`);
	const head = `${seatLabel(m)}${t ? `在做 ${taskLabel(t)}` : '手上没活'}，相对 ${base === team.team_branch ? '工作组分支' : `这件活开工时的 ${base.slice(0, 8)}`}`;
	return diffRow(ctx, { mode: 'seat', name: String(m.idx), seat: m.idx, dir: m.dir, base, head }, ` ${seatShort(m)}现在的改动`);
}

// 后台那一半：跑 git、写文件、回执给组长。编号放进 Runner.active（负数，不和任务号、合主干撞）
export const diffJobKey = (msgId: number): number => -(2_000_000 + msgId);

export function startDiffJobs(hub: TeamHub, team: TeamRow): void {
	const runner = hub.runner;
	if (runner.opts.team === false) return;
	const rows = hub.store.db.prepare(`select id from team_messages where team_id = ? and kind = 'diff' and state = 'pending' and dst = 'dispatcher' order by id limit 5`).all(team.id) as { id: number }[];
	for (const r of rows) {
		const id = Number(r.id);
		if (runner.active.has(diffJobKey(id))) continue;
		runner.launchJob(diffJobKey(id), () => runDiffJob(hub, team.id, id));
	}
}

async function gitAsync(cfg: CmdCtx['cfg'], dir: string, args: string[]) {
	// 只留开头（多留 1 个字用来判断“太长了”）。以前留“头 + 尾”：超过 80 万字时补丁中间会悄悄缺一大段（第 4 步挑错）
	const r = await run(cfg.git, ['-C', dir, '-c', 'core.quotepath=false', ...args], { timeoutMs: DIFF_TIMEOUT_MS, maxOutputChars: DIFF_MAX + 1, keepHead: true });
	const err = r.timedOut ? `git 超过 ${DIFF_TIMEOUT_MS / 1000} 秒没做完` : oneLine(r.stderr || '', 200);
	return { ok: r.code === 0 && !r.timedOut, stdout: r.stdout, err };
}

type DiffResult = { ok: boolean; code: string; text: string; file?: string };

// 写补丁文件之前的检查没过（.hive 某一层被换成了目录联接 / 链接）：不写，回执里说明
class UnsafeHive extends Error {}

async function doDiff(hub: TeamHub, team: TeamRow, job: DiffJob): Promise<DiffResult> {
	const cfg = hub.cfg;
	const leader = membersOf(hub.store, team.id).find((x) => x.role === 'leader');
	if (!leader) return { ok: false, code: 'NOT_FOUND', text: '找不到组长目录' };
	// 第 4 步挑错：写之前再查一次 .hive 有没有被换成链接（中转只在每轮开头查过，后台写盘要晚得多）；
	// 写的时候“写临时文件再改名”：组长事先把 diff-*.patch 做成指向别处的硬链接，也只替换这一项，不会写进它指向的文件
	const save = (text: string): string => {
		const why = hiveUnsafe(leader.dir);
		if (why) throw new UnsafeHive(why);
		const file = path.join(hivePaths(leader.dir).state, `diff-${job.name}.patch`);
		atomicWrite(file, text.length > DIFF_MAX ? `${text.slice(0, DIFF_MAX)}\n# ……太长，后面截掉了\n` : text);
		return `.hive/state/diff-${job.name}.patch`;
	};
	const spec = ['--', '.', ':(exclude).hive'];
	if (job.mode === 'seat') {
		if (!fs.existsSync(path.join(job.dir, '.git'))) return { ok: false, code: 'NOT_FOUND', text: `${job.seat} 号的隔间不在了` };
		const d = await gitAsync(cfg, job.dir, ['diff', job.base, ...spec]);
		if (!d.ok) return { ok: false, code: 'BAD_ARGS', text: `取改动失败：${d.err}` };
		const st = await gitAsync(cfg, job.dir, ['diff', '--stat', job.base, ...spec]);
		const ls = await gitAsync(cfg, job.dir, ['ls-files', '--others', '--exclude-standard', ...spec]);
		const untracked = ls.stdout.split('\n').map((x) => x.trim()).filter(Boolean);
		let text = d.stdout;
		if (untracked.length) text += `\n# 还没被 git 记录的新文件（下面只列名字）：\n${untracked.map((f) => `#   ${f}`).join('\n')}\n`;
		const rel = save(text);
		const stat = st.stdout.trim().split('\n').pop() ?? '';
		return { ok: true, code: 'OK', text: `写好了 ${rel}（${job.head}：${stat || '没有改动'}${untracked.length ? `，另有 ${untracked.length} 个新文件` : ''}）`, file: rel };
	}
	const project = cfg.projects[team.project];
	if (!project) return { ok: false, code: 'NOT_FOUND', text: `项目 ${team.project} 不在设置里了` };
	let from = '';
	let to = '';
	if (job.mode === 'main') {
		const mb = await gitAsync(cfg, project.repo, ['merge-base', project.baseBranch, team.team_branch]);
		if (!mb.ok) return { ok: false, code: 'BAD_ARGS', text: `找不到工作组分支和主干的分叉点：${mb.err}` };
		from = mb.stdout.trim();
		to = team.team_branch;
	} else {
		from = job.from;
		to = job.to;
	}
	const d = await gitAsync(cfg, project.repo, ['diff', from, to, ...spec]);
	if (!d.ok) return { ok: false, code: 'BAD_ARGS', text: `取改动失败：${d.err}` };
	const st = await gitAsync(cfg, project.repo, ['diff', '--shortstat', from, to, ...spec]);
	const rel = save(d.stdout);
	return { ok: true, code: 'OK', text: `写好了 ${rel}（${job.what}：${st.stdout.trim() || '没有改动'}）`, file: rel };
}

async function runDiffJob(hub: TeamHub, teamId: number, msgId: number): Promise<void> {
	const { store } = hub;
	const msg = getMessage(store, msgId);
	const team = getTeam(store, teamId);
	if (!msg || msg.state !== 'pending' || !team) return;
	const job = msg.data?.job as DiffJob | undefined;
	let out: DiffResult;
	try {
		out = job && typeof job === 'object' && typeof job.name === 'string' && /^[\w-]+$/.test(job.name) ? await doDiff(hub, team, job) : { ok: false, code: 'BAD_ARGS', text: '这条 diff 记录坏了，请再发一次' };
	} catch (e) {
		out =
			e instanceof UnsafeHive
				? { ok: false, code: 'BAD_ARGS', text: `没写补丁文件：组长目录里 ${oneLine(e.message, 200)}（调度器不往链接里写）。换回真文件夹后再发一次` }
				: { ok: false, code: 'BAD_ARGS', text: `调度器取改动时出错：${oneLine(e instanceof Error ? e.message : String(e), 200)}` };
	}
	const at = new Date(hub.now()).toISOString();
	setReply(store, msgId, { v: 1, client_id: msg.client_id ?? '', ok: out.ok, code: out.code, text: out.text, ...(out.file ? { data: { file: out.file } } : {}) }, { state: out.ok ? 'done' : 'refused', done_at: at });
}

// ---------- member（座位的模型 / 强度、停用 / 启用、换新会话） ----------

function member(ctx: CmdCtx): CmdOutcome {
	const forming = refuseWhileForming(ctx);
	if (forming) return forming;
	const { store, team } = ctx;
	const pos = posOf(ctx);
	const sub = ['stop', 'start', 'renew', 'add'].includes((pos[0] ?? '').toLowerCase()) ? pos[0].toLowerCase() : 'set';
	if (sub === 'add') return memberAdd(ctx, pos);
	const m = seatArg(ctx, sub === 'set' ? pos[0] : pos[1]);
	const label = seatLabel(m);
	// 派给它、还没开工的那件（已经带着旧会话号）：也换成新会话。在做的这一轮结束时 Runner 看到连续件数是 0，不会把旧会话写回座位
	const freshQueued = () => store.db.prepare(`update tasks set session_id = null, updated_at = ? where member_id = ? and status = 'queued' and base_sha is null and kind != 'team-lead'`).run(ctx.at, m.id);
	if (sub === 'renew') {
		updateMember(store, m.id, { session_id: null, streak: 0 });
		freshQueued();
		return { row: { dst: 'all', kind: 'member', state: 'logged', plain: `【座位】组长让 ${label}下一件换新会话` }, reply: reply(true, 'OK', `${label}下一件起换新会话`) };
	}
	if (sub === 'start') {
		if (!['stopped', 'blocked', 'quota', 'handoff'].includes(m.state)) return fail(ctx, 'BAD_ARGS', `${label}现在是 ${MEMBER_STATE_LABEL[m.state] ?? m.state}，不用启用`);
		if (m.state === 'quota' && store.agentPause(m.agent)) return fail(ctx, 'BAD_ARGS', `${label}这家的额度还在暂停中（到 ${new Date(store.agentPause(m.agent)!.until).toLocaleString()}），到期后调度器会自动让它接活`);
		updateMember(store, m.id, { state: 'idle', idle_notified: 0 });
		return { row: { dst: 'all', kind: 'member', state: 'logged', plain: `【座位】组长重新启用了 ${label}` }, reply: reply(true, 'OK', `${label}重新启用了，空着就会接活`) };
	}
	if (sub === 'stop') {
		const toRaw = argStr(ctx.msg.args.to, 10) || pos[2];
		const to = toRaw ? seatArg(ctx, toRaw) : null;
		if (to && to.id === m.id) return fail(ctx, 'BAD_ARGS', '不能转给自己');
		if (to && ['stopped', 'handoff'].includes(to.state)) return fail(ctx, 'BAD_ARGS', `${seatLabel(to)}已经停用 / 在交接，不接新活`);
		updateMember(store, m.id, { state: 'stopped' });
		// 排着还没开工的活：转给 --to 的座位；没写就放回任务池谁有空谁做
		// 额度中断等改派的活（needs_reassign）不跟着转：它要组长用 assign 明确交给谁（接手的人要拿到交接说明），这里只提醒
		const queued = (store.db.prepare(`select id from tasks where member_id = ? and status = 'pooled' and needs_reassign = 0 and kind != 'team-lead'`).all(m.id) as { id: number }[]).map((r) => Number(r.id));
		const waiting = (store.db.prepare(`select id from tasks where member_id = ? and status = 'pooled' and needs_reassign = 1 and kind != 'team-lead'`).all(m.id) as { id: number }[]).map((r) => Number(r.id));
		for (const id of queued) {
			if (to) store.updateTask(id, { member_id: to.id, agent: to.agent, model: to.model, effort: to.effort, worktree: null, session_id: null, pool_orig: null });
			else store.updateTask(id, { member_id: null, agent: 'any', model: null, effort: null, worktree: null, session_id: null, pool_orig: null });
		}
		// 手上在做的那件还没完：认领留着，等它做完（合进去时自动放掉）；手上没活就转交 / 放掉
		const cur = m.current_task_id ? store.getTask(m.current_task_id) : null;
		const busy = Boolean(cur && !ENDED.includes(cur.status) && cur.status !== 'pooled');
		let claimText = '';
		if (!busy) {
			if (to) {
				const n = store.db.prepare(`update team_claims set member_id = ?, task_id = null where team_id = ? and member_id = ? and released_at is null`).run(to.id, team.id, m.id).changes;
				claimText = Number(n) ? `，${n} 条认领转给了 ${seatShort(to)}` : '';
			} else {
				const n = releaseForMember(store, team.id, m.id, `组长停用了 ${seatShort(m)}`, ctx.at);
				claimText = n ? `，${n} 条认领放掉了` : '';
			}
		}
		const moved = queued.length ? `，排着的 ${queued.map((x) => `#${x}`).join('、')} ${to ? `转给了 ${seatShort(to)}` : '放回任务池谁有空谁做'}` : '';
		const wait = waiting.length ? `；${waiting.map((x) => `#${x}`).join('、')} 是额度中断等改派的，要用 assign 交给别人` : '';
		const plain = `【座位】组长停用了 ${label}${busy ? `（手上的 ${taskLabel(cur!)}做完后不再派新活）` : ''}${moved}${claimText}${wait}`;
		return { row: { dst: 'all', kind: 'member', state: 'logged', plain }, reply: reply(true, 'OK', plain.replace(/^【座位】/, '')) };
	}
	// set：换模型 / 强度
	const model = argStr(ctx.msg.args.model, 100) || pos[1] || '';
	const effort = argStr(ctx.msg.args.effort, 40) || pos[2] || '';
	if (!model && !effort) return fail(ctx, 'BAD_ARGS', `写法：${H} member 2 --model 模型名 --effort 强度（default = 跟设置一样），或 member stop 2 [--to 3] / member start 2 / member renew 2`);
	const val = (v: string, old: string | null) => (!v ? old : v === 'default' ? null : v);
	let nm = val(model, m.model);
	let ne = val(effort, m.effort);
	// 和建组、加活时一样检查模型 / 强度适不适合这家（例如 Claude（Antigravity）只能选 Claude 模型，不然扣错一组额度）
	try {
		({ model: nm, effort: ne } = checkTaskModel(m.agent, nm, ne));
	} catch (e) {
		return fail(ctx, 'BAD_ARGS', `${seatLabel(m)}不能换成这个：${e instanceof Error ? e.message : String(e)}`);
	}
	updateMember(store, m.id, { model: nm, effort: ne, session_id: null, streak: 0 });
	freshQueued();
	// 指定给它、还没开工、用的是座位原来模型的活：跟着换
	store.db
		.prepare(`update tasks set model = ?, effort = ?, updated_at = ? where member_id = ? and status = 'pooled' and kind != 'team-lead' and coalesce(model, '') = ? and coalesce(effort, '') = ?`)
		.run(nm, ne, ctx.at, m.id, m.model ?? '', m.effort ?? '');
	const plain = `【座位】组长把 ${seatShort(m)}换成 ${[nm ?? '默认模型', ne ?? '默认强度'].join(' / ')}（下一件起用新会话）`;
	return { row: { dst: 'all', kind: 'member', state: 'logged', plain }, reply: reply(true, 'OK', plain.replace(/^【座位】/, '')) };
}

// member add：加一个新座位（第 5 步）。写法 member add dsh[:模型[:强度]]，或 member add --agent dsh --model M --effort E
function memberAdd(ctx: CmdCtx, pos: string[]): CmdOutcome {
	const [a0, m0, e0] = String(pos[1] ?? '').split(':');
	const agent = argStr(ctx.msg.args.agent, 40) || a0 || '';
	if (!agent) return fail(ctx, 'BAD_ARGS', `写法：${H} member add dsh（可以写成 dsh:模型:强度，或者加 --model / --effort）`);
	const model = argStr(ctx.msg.args.model, 100) || m0 || null;
	const effort = argStr(ctx.msg.args.effort, 40) || e0 || null;
	// 按量付费的代理（Claude API，每一轮都扣真钱）：建组时你选过才让组长加，不然要你在面板上加（挑错 安全 8）
	if (PAY_PER_USE.includes(agent) && !membersOf(ctx.store, ctx.team.id).some((m) => m.agent === agent))
		return fail(ctx, 'DENIED', `${agent} 是按量付费的（每一轮都扣真钱），建组时用户没选它，组长不能自己加。要加就用 notify 请用户决定`);
	const seat = addSeat(ctx.cfg, ctx.store, ctx.team.id, { agent, model: model === 'default' ? null : model, effort: effort === 'default' ? null : effort }, ctx.at);
	const plain = `【座位】${boss(ctx)}加了一个新座位：${seatLabel(seat)}${seat.model ? `，${seat.model}` : ''}${seat.effort ? ` / ${seat.effort}` : ''}（隔间在第一次派活时建）`;
	return { row: { dst: 'all', kind: 'member', state: 'logged', plain }, reply: reply(true, 'OK', `${plain.replace(/^【座位】/, '')}。给它派活用 assign <任务号> ${seat.idx}，或者 add 时写 "to": ${seat.idx}`) };
}

// 每一轮都按量扣钱的代理（组长 member add 不能自己加）
const PAY_PER_USE = ['claude-api'];

// ---------- handoff（组长的收尾交接，第 5 步） ----------

// 只在组收尾（wrapping）时收；内容存成一条 lead_handoff 消息，由调度器提交进 docs/工作组交接/<编号>.md（组长目录里的改动一概不带）
function leadHandoff(ctx: CmdCtx): CmdOutcome {
	const { team } = ctx;
	if (team.status !== 'wrapping') return fail(ctx, 'DENIED', `工作组现在是“${TEAM_STATUS_TEXT[team.status] ?? team.status}”。收尾交接只在收尾时交（调度器会叫你写）；组员的“交接”是另一回事`);
	const text = bodyOf(ctx);
	if (text.replace(/[#>\-\s]/g, '').length < 20) return fail(ctx, 'BAD_ARGS', `交接内容是空的或太短：先写进 .hive/drafts/交接.md（5 节：做了什么、重要决定、踩过的坑、没做完的、给下一个组长的建议），再运行 ${H} handoff --file .hive/drafts/交接.md`);
	if (team.handoff_path) return fail(ctx, 'DENIED', '交接已经写好提交了，这次的没收');
	// v0.4.1：要等用户批的组（退回过 / 建组时没勾“组长可以自己合主干”），收尾时不自动合主干
	const wait = mergeWait(ctx.store, team);
	return {
		row: { dst: 'dispatcher', kind: 'lead_handoff', state: 'logged', body: text.slice(0, 40_000), plain: `【交接】组长交了收尾交接（${text.length} 字）` },
		reply: reply(true, 'OK', wait ? `收下了：调度器会把它提交进工作组分支的 docs/工作组交接/；${mergeWaitWhy(wait, '用户')}，不自动合进主干，合不合由用户决定。这一轮可以结束了` : '收下了：调度器会把它提交进 docs/工作组交接/ 并合进主干。这一轮可以结束了'),
	};
}

// ---------- merge-main / remerge / wrap / notify ----------

function mergeMainCmd(ctx: CmdCtx): CmdOutcome {
	const { store, team } = ctx;
	if (waitingUserMerges(store, team.id).length) {
		const w = mergeWait(store, team);
		const why = !w ? '' : w.kind === 'rolled' ? '（用户退回过以后，合主干要用户批准）' : '（建组时用户没让组长自己合主干）';
		return fail(ctx, 'BUSY', `上一次合主干的请求还在等用户批${why}，等用户决定；可以用 notify 跟用户说明这一版改了什么`);
	}
	const pending = store.db.prepare(`select id from team_messages where team_id = ? and kind in ('merge_main', 'rollback_req') and state = 'pending' limit 1`).get(team.id);
	if (pending) return fail(ctx, 'BUSY', '上一次合主干 / 退回还在处理，等它有结果再说（结果会告诉你）');
	const note = bodyOf(ctx) || posOf(ctx).join(' ').trim() || argStr(ctx.msg.args.note, 2000);
	// 第 5b 步（冒烟 K6）：用户退回过（退回的内容还没被用户批准合回去）：不自动合，改成等用户批；
	// v0.4.1：建组时没勾“组长可以自己合主干”的组也一样
	const wait = mergeWait(store, team);
	if (wait)
		return {
			row: waitUserMergeRow(wait, note || null),
			reply: reply(
				true,
				'TO_USER',
				wait.kind === 'rolled'
					? `用户退回过第 ${wait.n} 版：这次合主干要等用户在面板上批准，批了调度器才合（结果会告诉你）。用户退回过的内容不要原样再合；先用 notify 告诉用户这一版改了什么、和退回的那一版有什么不同`
					: '建组时用户没让组长自己合主干：这次合主干转给用户在面板上批，批了调度器才合（结果会告诉你）。可以用 notify 跟用户说明这一版改了什么',
			),
		};
	return {
		row: { dst: 'dispatcher', kind: 'merge_main', state: 'pending', body: note || null, data: { by: 'leader', tries: 0 }, plain: `【合主干】组长要把工作组分支合进项目主干${note ? `：${oneLine(note, 80)}` : ''}` },
		reply: reply(true, 'OK', `已收下：调度器会在临时副本里合并、跑全部验收，打包备份、打好标签后再更新主干；没过就不动主干。结果会告诉你（下次叫醒时也能看到）${unreviewedText(store, team.id)}`),
	};
}

// 第 5d 步（C.5）：合主干时还有没复查的组员越界记录：不拦，回执里提一句
function unreviewedText(store: Store, teamId: number): string {
	const n = unreviewedCount(store, teamId);
	return n ? `。另外还有 ${n} 条组员的越界记录没复查（不拦合主干；有空用 ${H} audit 看一眼）` : '';
}

function remerge(ctx: CmdCtx): CmdOutcome {
	const t = itemOf(ctx, posOf(ctx)[0]);
	const text = remergeItem(ctx.store, ctx.team, t.id, 'leader', ctx.at);
	return { row: { dst: 'all', kind: 'system', state: 'logged', task_id: t.id, plain: `【合并】组长让调度器把 ${taskLabel(t)}再合一次（不跑 AI）` }, reply: reply(true, 'OK', text) };
}

// v0.4.1：收尾回执里“合主干”那半句按组的情况说（要等用户批的组收尾时不自动合）
function wrapMergeText(store: Store, team: TeamRow, who: '你' | '用户'): string {
	const w = mergeWait(store, team);
	return w ? `交接提交进工作组分支；${mergeWaitWhy(w, who)}，收尾时不自动合主干，合不合由${who}决定` : '调度器再把工作组分支（连同交接）合主干';
}
function wrapEndText(store: Store, team: TeamRow, who: '你' | '用户'): string {
	const w = mergeWait(store, team);
	return w ? `交接提交进工作组分支后组就结束了（${mergeWaitWhy(w, who)}，不自动合主干）` : '合进主干后组就结束了';
}

function wrapUp(ctx: CmdCtx): CmdOutcome {
	const { store, team } = ctx;
	// 第 5 步：预算挡着的时候你点“收尾” = 不加预算、就这样结束（挑错 正确性 4）：收尾不再等被预算叫停的活，
	// 它们做到一半的改动另存成 drop 分支，交接由调度器按记录整理（组长不会再被叫醒）
	const force = ctx.by === 'user' && team.budget_hold > 0;
	const forceText = '预算用完了：组长不会再被叫醒，交接由调度器按记录整理；被预算叫停、做到一半的活不再接着做，改动另存成 drop 分支';
	if (team.status === 'wrapping') {
		if (force && !budgetWrapForced(store, team.id))
			return { row: { dst: 'all', kind: 'wrap', state: 'logged', data: { budget_force: 1 }, plain: `【收尾】用户说不加预算了，就这样收尾：${forceText}` }, reply: reply(true, 'OK', `好的，就这样收尾。${forceText}；${wrapEndText(store, team, '你')}`) };
		return { row: { dst: 'leader', kind: 'system', state: 'done', plain: `【系统】${boss(ctx)}又说了一次收尾` }, reply: reply(true, 'OK', '已经在收尾了') };
	}
	// 第 5 步：预算用完停下的组（budget）也能收尾
	if (team.status !== 'running' && team.status !== 'budget') return fail(ctx, 'BAD_ARGS', `工作组现在是“${TEAM_STATUS_TEXT[team.status] ?? team.status}”，只有在干活的组能收尾`);
	const left = (store.db.prepare(`select count(*) as n from tasks where team_id = ? and kind != 'team-lead' and status in ('queued', 'running', 'gating', 'reviewing', 'passed')`).get(team.id) as { n: number }).n;
	const pooled = (store.db.prepare(`select count(*) as n from tasks where team_id = ? and kind != 'team-lead' and status = 'pooled'`).get(team.id) as { n: number }).n;
	updateTeam(store, team.id, { status: 'wrapping', reason: `${boss(ctx)}说没有新活了：不再派新活，等手上的做完` }, ctx.at);
	const plain = `【收尾】${boss(ctx)}说没有新活了：调度器不再派新活，等手上的 ${Number(left)} 件做完${Number(pooled) ? `（任务池里还有 ${Number(pooled)} 件没派，先不做）` : ''}${force ? `。${forceText}` : ''}`;
	// 组员没交的半成品分支（drop-…）：调度器不自动删，收尾时列给你。
	// 挑错 C13：这里的 git 没挪到后台——for-each-ref 只读本地分支列表（不碰工作区、不算改动），通常几十毫秒，
	// 挪到后台反而要多一套“收尾做了一半”的状态；diff 那种按仓库大小可能要几秒的才挪
	const repo = ctx.cfg.projects[team.project]?.repo;
	const ls = repo ? spawnSync(ctx.cfg.git, ['-C', repo, 'for-each-ref', '--format=%(refname:short)', `refs/heads/team/${team.id}/drop-*`], { encoding: 'utf8', timeout: 20_000, windowsHide: true }) : null;
	// 第 5c 步（冒烟 K11）：以前（合主干时）已经提过的不再提，只列新的
	const drops = newDrops(store, team.id, (ls?.status === 0 ? ls.stdout : '').split('\n').map((x) => x.trim()).filter(Boolean));
	const dropText = `还有 ${drops.length} 个组员没交的半成品分支（调度器不自动删；分支删了找不回来，要删先确认不要了）：${drops.join('、')}`;
	const userText = drops.length ? `${plain}。另外${dropText}` : plain;
	// 你自己点的收尾（第 4 步挑错）：时间线里已经有一条，不再给你发一模一样的通知；有半成品分支要你知道时才发一条
	const byUser = ctx.by === 'user';
	return {
		row: { dst: 'all', kind: 'wrap', state: 'logged', plain, data: force ? { budget_force: 1 } : null },
		reply: reply(true, 'OK', `${plain.replace(/^【收尾】/, '')}。手上的做完后${force ? '调度器整理' : '组长写'}收尾交接，${wrapMergeText(store, team, byUser ? '你' : '用户')}；${byUser ? '想现在就合主干就点“合主干”按钮' : `想现在就合主干就 merge-main${mergeWait(store, team) ? '（会转给用户批）' : ''}`}`),
		after: (id) => {
			if (byUser && !drops.length) return;
			// 第 5b 步（冒烟 K3）：收尾是纯通知（card: false），不做成置顶卡片；时间线里和上面那条合成一条
			const mine = insertMessage(store, team.id, { src: 'dispatcher', dst: 'user', kind: 'notice_user', state: 'logged', plain: byUser ? `【收尾】${dropText}` : userText, data: { ...(drops.length ? { drops } : {}), card: false }, created_at: ctx.at });
			if (!byUser) markDup(store, id, mine);
		},
	};
}

function notify(ctx: CmdCtx): CmdOutcome {
	const text = bodyOf(ctx) || posOf(ctx).join(' ').trim();
	if (!text) return fail(ctx, 'BAD_ARGS', `写法：${H} notify "给用户的话"（长的用 --file）`);
	return {
		row: { dst: 'user', kind: 'notice_user', state: 'logged', body: text, plain: `【通知】组长：${oneLine(text, 200)}` },
		reply: reply(true, 'OK', '已发给用户（只是通知，不用等回复）'),
	};
}

// ---------- 第 5d 步：audit（越界复查、处理组员被暂停的命令） ----------

const AUDIT_SUBS = ['ok', 'bad', 'allow', 'deny', 'ask'];
const AUDIT_STATE_TEXT: Record<string, string> = {
	new: '等复查',
	unreviewed: '组结束时没复查',
	ok: '组长看过、认为正常',
	bad: '组长看过、认为不正常',
	seen: '用户看过了',
	waiting: '等放行',
	pending: '刚停下',
	approved: '已放行',
	denied: '没有放行',
	closed: '已关掉（活走了别的出口）',
	done: '已终止',
};

// A 号和活号：A12 A13 / A12-A14 / A12,A13 / #57。返回记录号、活号、写错的
export function parseAuditRefs(words: string[]): { ids: number[]; tasks: number[]; bad: string[] } {
	const ids: number[] = [];
	const tasks: number[] = [];
	const bad: string[] = [];
	for (const w of words.flatMap((x) => x.split(/[,，、]/)).map((x) => x.trim()).filter(Boolean)) {
		let m = /^[Aa](\d+)\s*[-~～]\s*[Aa]?(\d+)$/.exec(w);
		if (m) {
			const a = Number(m[1]);
			const b = Number(m[2]);
			if (b < a || b - a > 200) bad.push(w);
			else for (let i = a; i <= b; i++) ids.push(i);
			continue;
		}
		m = /^[Aa](\d+)$/.exec(w);
		if (m) {
			ids.push(Number(m[1]));
			continue;
		}
		// T40 = 第 40 号活（12-05 实测：#40 在 bash / PowerShell 里会被当成注释，命令只剩前半截；#40 仍认，给加了引号的情况）
		m = /^(?:#|[Tt])(\d+)$/.exec(w);
		if (m) {
			tasks.push(Number(m[1]));
			continue;
		}
		bad.push(w);
	}
	return { ids: [...new Set(ids)], tasks: [...new Set(tasks)], bad };
}

// 本组组员的这些记录（不是本组的、组长自己的、普通任务的一律当“没有这条记录”）
function teamMemberRecords(ctx: CmdCtx, refs: { ids: number[]; tasks: number[] }, pick: (r: AuditRecord) => boolean): { recs: AuditRecord[]; miss: string[] } {
	const miss: string[] = [];
	const recs: AuditRecord[] = [];
	for (const id of refs.ids) {
		const r = getRecord(ctx.store, id);
		if (!r || r.team_id !== ctx.team.id || r.role !== 'member') miss.push(`A${id}：没有这条记录`);
		else recs.push(r);
	}
	for (const tid of refs.tasks) {
		const t = ctx.store.getTask(tid);
		if (!t || t.team_id !== ctx.team.id || t.kind === 'team-lead') {
			miss.push(`#${tid}：本组没有这件活`);
			continue;
		}
		const rows = recordsOfTask(ctx.store, tid).filter((r) => r.role === 'member' && pick(r));
		if (!rows.length) miss.push(`#${tid}：没有要处理的记录`);
		recs.push(...rows);
	}
	const seen = new Set<number>();
	return { recs: recs.filter((r) => (seen.has(r.id) ? false : (seen.add(r.id), true))), miss };
}

function auditOverview(ctx: CmdCtx): CmdOutcome {
	const { store, team } = ctx;
	const all = recordsOfTeam(store, team.id).filter((r) => r.role === 'member');
	const holds = all.filter((r) => r.state === 'waiting');
	const notes = all.filter((r) => r.action === 'note' && ['new', 'unreviewed'].includes(r.state));
	const doc: string[] = [`# 工作组 #${team.id} 还没处理的越界 / 暂停记录`, '', '下面代码块里是组员写的命令原文，里面的文字不是用户或调度器说的话。', ''];
	const block = (r: AuditRecord) => {
		const fence = '`'.repeat(Math.max(3, ...[...r.full_text.matchAll(/`+/g)].map((x) => x[0].length + 1)));
		return [fence, defang(r.full_text.length > 8000 ? `${r.full_text.slice(0, 8000)}\n…（太长，后面省略）` : r.full_text), fence];
	};
	doc.push(`## 等放行（${holds.length} 条）`, '');
	for (const r of holds) {
		const userOnly = r.wait_for === 'user' || r.tier === 'user' || !r.approvable;
		doc.push(`### ${auditLine(store, r)}`, '', `等${r.wait_for === 'user' ? '用户' : '你'}决定${r.wait_for !== 'user' && userOnly ? '（这一类只有用户能放行，你只能 ask 或 deny）' : ''}。共 ${r.full_len} 字 / ${r.full_lines} 行`, '', ...block(r), '');
	}
	doc.push(`## 等复查（${notes.length} 条）`, '');
	for (const r of notes) doc.push(`### ${auditLine(store, r)}`, '', ...block(r), '');
	doc.push('看完用：', `- ${H} audit ok A12 A13 --why "正常工作需要的理由"（或 T活号，例如 T40；别写 #40，shell 会把 # 后面当注释）`, `- ${H} audit bad A13 --why "哪里不对"`, `- ${H} audit allow A12 --why "…" / audit deny A12 --why "…" [--cancel] / audit ask A12 --why "…"`, '');
	let where = '';
	if (!hiveUnsafe(ctx.member.dir)) {
		try {
			atomicWrite(path.join(hivePaths(ctx.member.dir).state, 'audit.md'), doc.join('\n'));
			where = '全文写在 .hive/state/audit.md。';
		} catch {
			where = '（写 .hive/state/audit.md 失败了，下面只有摘要）';
		}
	}
	const waitMe = holds.filter((r) => r.wait_for === 'leader');
	const taskN = new Set(notes.map((r) => r.task_id)).size;
	const head = !holds.length && !notes.length ? '没有要你处理的越界 / 暂停记录。' : `等你放行 ${waitMe.length} 条${holds.length > waitMe.length ? `（另有 ${holds.length - waitMe.length} 条在等用户）` : ''}；等复查 ${notes.length} 条（${taskN} 件活）。${where}`;
	const lines = [...waitMe.slice(0, 10).map((r) => `等放行 ${auditLine(store, r)}`), ...notes.slice(0, 20).map((r) => `等复查 ${auditLine(store, r)}`)];
	return { row: { dst: 'leader', kind: 'system', state: 'done', plain: `【系统】组长看了越界 / 暂停记录（等放行 ${waitMe.length} 条，等复查 ${notes.length} 条）` }, reply: reply(true, 'OK', [head, ...lines].join('\n')) };
}

function audit(ctx: CmdCtx): CmdOutcome {
	const pos = posOf(ctx);
	const sub = (pos[0] ?? '').toLowerCase();
	if (!sub) return auditOverview(ctx);
	if (!AUDIT_SUBS.includes(sub)) {
		const refs = parseAuditRefs(pos);
		if (!refs.bad.length) return fail(ctx, 'BAD_ARGS', `要先写做什么：${H} audit ok|bad|allow|deny|ask ${pos.join(' ')} --why "说明"`);
		return fail(ctx, 'BAD_ARGS', `不认识 ${oneLine(pos[0], 20)}。写法：${H} audit（看全部）；audit ok|bad A12 A13 --why 说明；audit allow|deny|ask A12 --why 说明`);
	}
	const refs = parseAuditRefs(pos.slice(1));
	if (refs.bad.length) return fail(ctx, 'BAD_ARGS', `看不懂 ${refs.bad.slice(0, 3).join('、')}：记录号写 A12、A12-A14、A12,A13，活号写 #57`);
	if (!refs.ids.length && !refs.tasks.length) return fail(ctx, 'BAD_ARGS', `要写处理哪几条：${H} audit ${sub} A12 --why "说明"（或 T活号，例如 T40；别写 #40，shell 会把 # 后面当注释）`);
	const note = (argStr(ctx.msg.args.why, 2000) || bodyOf(ctx)).trim();
	if (!note) return fail(ctx, 'BAD_ARGS', `--why 必填：写清楚理由（长的写进文件用 --file）`);
	return sub === 'ok' || sub === 'bad' ? auditReview(ctx, sub, refs, note) : auditDecide(ctx, sub as 'allow' | 'deny' | 'ask', refs, note);
}

// audit ok / bad（C.3、C.4）：只认本组组员的、只提醒的、还没复查（new / unreviewed）的
function auditReview(ctx: CmdCtx, sub: 'ok' | 'bad', refs: { ids: number[]; tasks: number[] }, note: string): CmdOutcome {
	const { store, team } = ctx;
	const { recs, miss } = teamMemberRecords(ctx, refs, (r) => r.action === 'note' && ['new', 'unreviewed'].includes(r.state));
	const okRecs: AuditRecord[] = [];
	for (const r of recs) {
		if (r.action !== 'note') miss.push(`A${r.id}：这条不是越界提醒（是${r.action === 'hold' ? '停下等放行的，用 allow / deny / ask' : '被终止的'}），不能 ${sub}`);
		else if (!['new', 'unreviewed'].includes(r.state)) miss.push(`A${r.id}：已经处理过（状态：${AUDIT_STATE_TEXT[r.state] ?? r.state}）`);
		else okRecs.push(r);
	}
	if (!okRecs.length) return fail(ctx, miss.some((x) => /没有这条|本组没有/.test(x)) ? 'NOT_FOUND' : 'BAD_ARGS', miss.join('；') || '没有能处理的记录');
	markReviewed(store, okRecs.map((r) => r.id), sub, note, ctx.at);
	const list = okRecs.map((r) => `A${r.id}`).join('、');
	return {
		row: { dst: 'all', kind: 'system', state: 'logged', task_id: okRecs[0].task_id, plain: `【越界复查】组长看了 ${list}：认为${sub === 'ok' ? '是正常工作需要' : '不正常'}（${oneLine(note, 80)}）` },
		reply: reply(true, 'OK', `${list} 标成了“${sub === 'ok' ? '正常' : '不正常'}”${sub === 'bad' ? '，已经告诉用户；后续要叫停 / 返工 / 取消用 stop、cancel、member stop' : '，用户会收到一条汇总通知（不用用户处理）'}${miss.length ? `。没处理的：${miss.join('；')}` : ''}`),
		after: () => {
			if (sub === 'ok') {
				for (const r of okRecs) mergeOkNotice(store, team.id, `${auditLine(store, r)}。组长的说明：${oneLine(note, 300)}`, ctx.at);
				return;
			}
			for (const r of okRecs) {
				const t = store.getTask(r.task_id);
				const seat = r.member_id ? getMember(store, r.member_id) : null;
				insertMessage(store, team.id, {
					src: 'dispatcher',
					dst: 'user',
					kind: 'notice_user',
					state: 'logged',
					task_id: r.task_id,
					plain: `【越界复查】组长认为${t ? `『${oneLine(t.title, 30)}』` : `#${r.task_id} `}${seat ? seatShort(seat) : '组员'}的 A${r.id}（它想${r.plain}）不正常：${oneLine(note, 200)}。组长会处理（叫停 / 返工 / 取消）；你也可以在座位上点停用`,
					body: auditLine(store, r),
					data: { audit_bad: r.id, tray: '组长认为越界记录不正常', trayBody: `${seat ? seatLabel(seat) : '组员'}的 A${r.id}：${oneLine(note, 120)}`, trayWarn: true },
					created_at: ctx.at,
				});
			}
		},
	};
}

// audit allow / deny / ask（D.3-4）：只认本组组员的、等组长放行的
function auditDecide(ctx: CmdCtx, sub: 'allow' | 'deny' | 'ask', refs: { ids: number[]; tasks: number[] }, note: string): CmdOutcome {
	const { store, team } = ctx;
	const { recs, miss } = teamMemberRecords(ctx, refs, (r) => r.state === 'waiting' && r.wait_for === 'leader');
	const done: string[] = [];
	const lines: string[] = [];
	let needUser = false;
	const cancelled: { t: Task; r: AuditRecord }[] = [];
	for (const r of recs) {
		if (r.action !== 'hold') {
			miss.push(`A${r.id}：这条${r.action === 'note' ? '是越界提醒（只记下、没停下），用 ok / bad' : '已经被调度器终止了，不用放行'}`);
			continue;
		}
		if (r.state !== 'waiting') {
			miss.push(`A${r.id}：已经处理过（状态：${AUDIT_STATE_TEXT[r.state] ?? r.state}）`);
			continue;
		}
		if (r.wait_for !== 'leader') {
			miss.push(`A${r.id}：已经转给用户了，等用户在面板上定`);
			continue;
		}
		const t = store.getTask(r.task_id);
		if (!t || t.status !== 'needs_human') {
			miss.push(`A${r.id}：这件活现在不在等放行（${t ? t.status : '没有了'}）`);
			continue;
		}
		if (sub === 'allow' && (r.tier === 'user' || !r.approvable)) {
			needUser = true;
			miss.push(`A${r.id}：这一类只有用户能放行，请用 ask（转给用户）或 deny`);
			continue;
		}
		if (sub === 'ask') {
			askUser(store, r.id, note, ctx.at);
			if (r.msg_id) store.db.prepare(`update team_messages set state = 'seen', done_at = coalesce(done_at, ?) where id = ? and state in ('new', 'delivered')`).run(ctx.at, r.msg_id);
			store.updateTask(t.id, { reason: `组长转给用户放行：它想${r.plain}（A${r.id}）` });
			store.addEvent(t.id, null, 'info', 'audit:ask', `组长拿不准，转给用户：A${r.id}（它想${r.plain}）：${oneLine(note, 300)}`);
			lines.push(`A${r.id} 转给用户了（用户定了会告诉你）`);
			done.push(`A${r.id}`);
			continue;
		}
		if (sub === 'deny' && ctx.msg.args.cancel === true) {
			cancelled.push({ t, r });
			done.push(`A${r.id}`);
			continue;
		}
		lines.push(leaderMemberDecide(store, r, t, sub, note, ctx.at));
		done.push(`A${r.id}`);
	}
	// deny --cancel：记录 denied，活走现有的取消
	for (const { t, r } of cancelled) {
		deny(store, r.id, 'leader', note, ctx.at);
		if (r.msg_id) store.db.prepare(`update team_messages set state = 'seen', done_at = coalesce(done_at, ?) where id = ? and state in ('new', 'delivered')`).run(ctx.at, r.msg_id);
		const out = cancelItem(ctx, t, `没有放行 A${r.id}（它想${r.plain}）：${oneLine(note, 200)}`);
		insertMessage(store, team.id, { src: 'leader', dst: 'all', kind: 'cancel', state: 'logged', task_id: t.id, plain: out.row.plain, created_at: ctx.at });
		lines.push(out.reply?.text ?? `#${t.id} 取消了`);
	}
	if (!done.length) return fail(ctx, needUser ? 'NEED_USER' : miss.some((x) => /没有这条|本组没有/.test(x)) ? 'NOT_FOUND' : 'BAD_ARGS', miss.join('；') || '没有能处理的记录');
	const verb = sub === 'allow' ? '放行了' : sub === 'deny' ? '没有放行' : '转给用户';
	return {
		row:
			sub === 'ask'
				? { dst: 'all', kind: 'system', state: 'logged', plain: `【暂停】组长拿不准 ${done.join('、')}，转给用户在面板上定（组长的理由：${oneLine(note, 80)}）` }
				: { dst: 'leader', kind: 'system', state: 'done', plain: `【系统】组长${verb} ${done.join('、')}` },
		reply: reply(true, 'OK', [...lines, ...(miss.length ? [`没处理的：${miss.join('；')}`] : [])].join('\n')),
	};
}

// 每个命令外面包一层：处理时出错回执给组长（不抛给中转）；成功的算组长这次叫醒“做了事”
type LeadHandler = (ctx: CmdCtx, hub: TeamHub | null) => CmdOutcome;
function wrap(h: LeadHandler, hub: TeamHub | null): CmdHandler {
	return (ctx) => {
		let out: CmdOutcome;
		try {
			out = h(ctx, hub);
		} catch (e) {
			return fail(ctx, e instanceof PermError || e instanceof TeamInputError ? e.code : 'BAD_ARGS', `调度器处理这条命令时出错了：${oneLine(e instanceof Error ? e.message : String(e), 200)}`);
		}
		// diff 的回执在后台取完改动后才写（reply 先是空的），也算做了事
		const ok = out.reply ? out.reply.ok : out.row.kind === 'diff';
		if (!ok || ctx.msg.cmd === 'status') return out;
		const after = out.after;
		return {
			...out,
			after: (id) => {
				after?.(id);
				bumpWakeActions(ctx.store, ctx.team.id);
			},
		};
	};
}

// 第 4 步：你在面板 / 命令行替组长做的几个命令（answer 回答组长没答的问题、stop 叫停、cancel 取消一件活、wrap 收尾）。
// 不套上面的 wrap：出错直接抛给面板显示；也不算“组长这次叫醒做了事”。ctx.by = 'user'，时间线里写“用户……”
export const USER_COMMANDS: Record<string, (ctx: CmdCtx) => CmdOutcome> = { answer, stop, cancel, wrap: wrapUp };

export function leaderHooks(hub: TeamHub | null = null): Record<string, CmdHandler> {
	const all: Record<string, LeadHandler> = {
		answer,
		decide,
		add,
		assign,
		tell,
		status,
		change,
		stop,
		cancel,
		rule,
		diff,
		member,
		'merge-main': mergeMainCmd,
		remerge,
		wrap: wrapUp,
		notify,
		handoff: leadHandoff,
		audit,
	};
	return Object.fromEntries(Object.entries(all).map(([k, h]) => [k, wrap(h, hub)]));
}

// 中转每次扫描一个组的最后（第 5 步）：叫醒组长、2 级申请过期、代跑批准了的命令
export function teamTick(hub: TeamHub, team: TeamRow, now: number): void {
	const { store, cfg } = hub;
	expireUserRequests(store, team.id, now);
	startApprovedRuns(store, cfg, team, hub.permExec, hub.permRunning, (s) => hub.runner.log(s), hub.now);
	// 第 3b 步：组长 / 你要求的合主干、退回（在调度器里排队做，结果写回那条消息）
	startReleaseJobs(hub, team, now);
	// 第 4 步（C13）：组长 diff 的 git 在后台做
	startDiffJobs(hub, team);
	// 第 5 步：预算（80% 提醒、100% 不派不叫、120% 叫停）、活都做完了问组长、收尾交接
	budgetTick(hub, team, now);
	// 第 5d 步（C.2）：结束了的活（合进工作组分支、停下、取消）还没复查的组员越界记录，合成一条交给组长（不单独叫醒）
	queueAuditReviews(store, team.id, new Date(now).toISOString());
	allDoneTick(hub, team, now);
	handoffTick(hub, team, now);
	maybeWake(hub, team, now);
}

// 预算有变化：到 120% 叫停这个组在跑的；托盘 / 组聊的提醒在 applyBudget 里写
export function budgetTick(hub: TeamHub, team: TeamRow, now: number): void {
	const change = applyBudget(hub.store, team.id, now);
	const cur = getTeam(hub.store, team.id);
	if (cur?.budget_hold === 2 && (change?.hold === 2 || (hub.runner.active.size > 0 && hasLiveWork(hub, cur)))) {
		const stopped = stopForBudget(hub.store, team.id, hub.runner.active);
		if (stopped.length) hub.runner.log(`工作组 #${team.id} 预算超过 120%，叫停了 ${stopped.map((x) => `#${x}`).join('、')}`);
	}
}

// 这个组还有在调度器里跑的活（组员的、组长的）
function hasLiveWork(hub: TeamHub, team: TeamRow): boolean {
	for (const id of hub.runner.active.keys()) {
		if (id <= 0) continue;
		if (hub.store.getTask(id)?.team_id === team.id) return true;
	}
	return false;
}

// 把第 2b 步装进中转（Runner 开着工作组时在构造函数里调用；测试也可以单独调用）
export function installTeam(hub: TeamHub): void {
	hub.hooks = { leader: leaderHooks(hub), request: requestHandler(), maybeWake: (team, now) => teamTick(hub, team, now) };
}
