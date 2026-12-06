// 组员发来的命令怎么处理（架构第 8.4 节）。规则写死、不靠 AI。
// 处理函数只改数据库（在中转的事务里跑），文件（回执、推送、视图）由中转在事务提交后统一写。
// 组长命令（第 7.6 节）这一步只留接口：TeamHooks.leader 由第 2b 步填上，没填的回 UNSUPPORTED
import type { Config } from '../config.ts';
import { askWaitFor } from '../config.ts';
import type { Store, Task } from '../db.ts';
import { claimCmd, releaseCmd } from './claims.ts';
import { askLine, askRefusedLine, handoffLine, notLeaderLine, oneLine, partyLabel, progressLine, proposeLine, REQUEST_KIND_LABEL, requestLine, sayLine, seatShort } from './plain.ts';
import type { MemberRow, NewMessage, Reply, TeamRow } from './store.ts';
import { openAsks, updateMember } from './store.ts';

// 发件箱里的一封信（已经过中转的基本检查）
export type Incoming = { client_id: string; cmd: string; args: Record<string, unknown>; body: string | null; encoding_note: string | null };

export type CmdCtx = {
	store: Store;
	cfg: Config;
	team: TeamRow;
	// 发件人（按发件箱所在目录认出来的，信里写的身份一律不信）
	member: MemberRow;
	members: MemberRow[];
	// 发件人现在在做的活（没有就是 null）
	task: Task | null;
	msg: Incoming;
	at: string;
	now: number;
	// 第 4 步：'user' = 你在面板 / 命令行替组长做的（叫停、取消、回答、收尾）；不写 = 发件人自己发的命令
	by?: 'user';
};

// 处理结果：row 是这封信在 team_messages 里的那一行（client_id、src、时间由中转补）；
// reply 是马上给的回执（null = 先不回，例如 ask 要等组长回答）；ack = 先告诉发件人“收到了、编号是几”；
// after(id) 在同一个事务里、这一行插入之后运行（例如再插推送给别人的消息、开问题清单）
export type CmdOutcome = {
	row: Omit<NewMessage, 'client_id' | 'src' | 'created_at'>;
	reply: Omit<Reply, 'v' | 'client_id'> | null;
	ack?: boolean;
	after?: (msgId: number) => void;
};
export type CmdHandler = (ctx: CmdCtx) => CmdOutcome;

// 第 2b 步接上的口子
export type TeamHooks = {
	// 组长命令：命令名 → 处理函数（只认组长目录的发件箱）
	leader?: Record<string, CmdHandler>;
	// request 的分级（第 14 节）；不填就是本步的默认：一律记成“等处理”，交给组长
	request?: CmdHandler;
	// 每次扫描某个组的最后：判断要不要叫醒组长（第 9 节）
	maybeWake?: (team: TeamRow, now: number) => void;
};

// 组员命令（隔间发件箱能用的）
export const MEMBER_COMMANDS = ['say', 'ask', 'claim', 'release', 'request', 'handoff'];
// 组长命令（只认组长目录发件箱）；handoff 两边都有：组员的是“我做不完了请转交”，组长的是收尾交接
export const LEADER_COMMANDS = ['answer', 'decide', 'add', 'assign', 'change', 'stop', 'cancel', 'rule', 'tell', 'diff', 'member', 'merge-main', 'wrap', 'handoff', 'status', 'notify', 'remerge', 'audit'];
export const REQUEST_KINDS = Object.keys(REQUEST_KIND_LABEL);

export const reply = (ok: boolean, code: string, text: string, data?: Record<string, unknown>): CmdOutcome['reply'] => ({ ok, code, text, ...(data ? { data } : {}) });

// 不信任何输入：字符串截短、列表只留字符串
export const argStr = (v: unknown, max = 200): string => (typeof v === 'string' ? v.trim().slice(0, max) : typeof v === 'number' ? String(v) : '');
export function argList(v: unknown, maxItems = 20, maxLen = 200): string[] {
	const xs = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[,，]/) : [];
	return xs
		.filter((x): x is string => typeof x === 'string')
		.map((x) => x.trim().slice(0, maxLen))
		.filter(Boolean)
		.slice(0, maxItems);
}

export const srcOf = (m: Pick<MemberRow, 'role' | 'idx'>): string => (m.role === 'leader' ? 'leader' : `member:${m.idx}`);

const bad = (ctx: CmdCtx, text: string, kind = ctx.msg.cmd): CmdOutcome => ({
	row: { dst: 'leader', kind: 'system', state: 'refused', plain: `【系统】${seatShort(ctx.member)}的 ${oneLine(kind, 20)} 命令写法不对，没执行：${oneLine(text, 80)}`, task_id: ctx.task?.id ?? null },
	reply: reply(false, 'BAD_ARGS', text),
});

const bodyOf = (ctx: CmdCtx): string => (ctx.msg.body ?? '').trim();
const encNote = (ctx: CmdCtx): string => (ctx.msg.encoding_note ? `（原文是 ${ctx.msg.encoding_note}，已转换）` : '');

function say(ctx: CmdCtx): CmdOutcome {
	const { member, members, store } = ctx;
	const from = seatShort(member);
	const text = bodyOf(ctx);
	if (!text) return bad(ctx, '要说的话是空的：say 后面写一句话，或用 --file 指定写好的文件');
	const base = { task_id: ctx.task?.id ?? null, body: text, data: ctx.msg.encoding_note ? { encoding_note: ctx.msg.encoding_note } : null };
	if (ctx.msg.args.progress === true) {
		updateMember(store, member.id, { last_progress: oneLine(text, 200), last_progress_at: ctx.at });
		return { row: { ...base, dst: 'all', kind: 'progress', state: 'logged', plain: progressLine(from, text) }, reply: reply(true, 'OK', '进展已记下（组长和队友能在 team 里看到）') };
	}
	if (ctx.msg.args.propose === true) {
		return { row: { ...base, dst: 'leader', kind: 'propose', state: 'new', plain: proposeLine(from, text) + encNote(ctx) }, reply: reply(true, 'OK', '提议已交给组长，组长下次处理时会看') };
	}
	const to = argStr(ctx.msg.args.to, 20).toLowerCase() || 'leader';
	let dst: string;
	if (to === 'leader' || to === '组长') dst = 'leader';
	else if (to === 'all' || to === '全组') dst = 'all';
	else {
		const n = Number(to.replace(/^#|号$/g, ''));
		const target = members.find((m) => m.role === 'member' && m.idx === n);
		if (!Number.isInteger(n) || !target) return { ...bad(ctx, `没有 ${to} 这个座位（--to 写 leader、all 或座位号）`), reply: reply(false, 'NOT_FOUND', `没有 ${to} 这个座位（--to 写 leader、all 或座位号）`) };
		if (target.id === member.id) return bad(ctx, '不用给自己发消息');
		dst = `member:${n}`;
	}
	return {
		row: { ...base, dst, kind: 'say', state: 'new', plain: sayLine(from, dst === 'leader' ? '组长' : partyLabel(dst, members), text) + encNote(ctx) },
		reply: reply(true, 'OK', `已发出（给${dst === 'leader' ? '组长' : partyLabel(dst, members)}）`),
	};
}

function ask(ctx: CmdCtx): CmdOutcome {
	const { member, store, team } = ctx;
	const from = seatShort(member);
	const text = bodyOf(ctx);
	if (!text) return bad(ctx, '问题是空的：先把问题写进文件，再 ask --file 文件');
	const about = argList(ctx.msg.args.about, 10);
	const max = askWaitFor(ctx.cfg, member.agent);
	const wait = Math.max(5, Math.min(max, Number(ctx.msg.args.wait) || max));
	const data = { about, wait, ...(ctx.msg.encoding_note ? { encoding_note: ctx.msg.encoding_note } : {}) };
	// 同时最多 2 个没回答的问题，防止刷屏
	if (openAsks(store, team.id, srcOf(member)).filter((m) => m.kind === 'ask').length >= 2) {
		return {
			row: { dst: 'leader', kind: 'ask', state: 'refused', task_id: ctx.task?.id ?? null, body: text, data, plain: askRefusedLine(from) },
			reply: reply(false, 'RATE_LIMIT', '你已经有 2 个问题还没得到回答，这个先不收。先做别的，回答会进收件箱（运行 inbox 看）'),
		};
	}
	updateMember(store, member.id, { state: 'asking' });
	return { row: { dst: 'leader', kind: 'ask', state: 'open', task_id: ctx.task?.id ?? null, body: text, data, plain: askLine(from, text) + encNote(ctx) }, reply: null, ack: true };
}

// 本步的默认处理：一律记成“等处理”交给组长（分级、批准后放开什么在第 2b 步做）
function requestDefault(ctx: CmdCtx): CmdOutcome {
	const { member, store } = ctx;
	const kind = argStr(ctx.msg.args.kind, 20).toLowerCase();
	if (!REQUEST_KINDS.includes(kind)) return bad(ctx, `--kind 只能写 ${REQUEST_KINDS.join(' / ')}`);
	const paths = argList(ctx.msg.args.paths, 20);
	const pkg = argStr(ctx.msg.args.package, 200) || null;
	const why = bodyOf(ctx);
	if (!why) return bad(ctx, '要写理由：先把理由写进文件，再 request ... --file 文件');
	const max = askWaitFor(ctx.cfg, member.agent);
	const wait = Math.max(5, Math.min(max, Number(ctx.msg.args.wait) || max));
	updateMember(store, member.id, { state: 'waiting_perm' });
	return {
		row: { dst: 'leader', kind: 'request', state: 'pending', level: null, task_id: ctx.task?.id ?? null, body: why, data: { kind, paths, package: pkg, wait }, plain: requestLine(seatShort(member), kind, paths, pkg, why) },
		reply: null,
		ack: true,
	};
}

function handoff(ctx: CmdCtx): CmdOutcome {
	const { member, store } = ctx;
	const text = bodyOf(ctx);
	if (!text) return bad(ctx, '交接内容是空的：先把“做到哪了、还剩什么、要注意什么”写进 .hive/handoff.txt，再运行 handoff');
	updateMember(store, member.id, { state: 'handoff' });
	return {
		row: { dst: 'leader', kind: 'handoff', state: 'new', task_id: ctx.task?.id ?? null, body: text, plain: handoffLine(seatShort(member), text) },
		reply: reply(true, 'OK', '已交给组长：组长会决定把活转给谁。之后不会再给你派新活；手上这件能做完就做完，做不完就停在这里'),
	};
}

const HANDLERS: Record<string, CmdHandler> = { say, ask, claim: claimCmd, release: releaseCmd, handoff };

export function handleCommand(ctx: CmdCtx, hooks: TeamHooks): CmdOutcome {
	const cmd = ctx.msg.cmd;
	if (ctx.member.role === 'leader') {
		if (cmd === 'request') {
			return {
				row: { dst: 'leader', kind: 'system', state: 'refused', plain: '【系统】组长发了权限申请，没收（组长不改代码，不用申请）' },
				reply: reply(false, 'DENIED', '组长不改代码，不用申请权限；要改代码就 add 一件活交给组员'),
			};
		}
		if (!LEADER_COMMANDS.includes(cmd)) return bad(ctx, `组长用不了 ${oneLine(cmd, 20)} 这个命令（运行 help 看组长命令）`);
		// 只认自己的属性：命令名是组员写的，constructor、__proto__ 这类名字不能查到对象原型上去
		const h = hooks.leader && Object.hasOwn(hooks.leader, cmd) ? hooks.leader[cmd] : undefined;
		if (!h) {
			return {
				row: { dst: 'leader', kind: 'system', state: 'refused', plain: `【系统】组长命令 ${cmd} 这个版本还没接上，没执行` },
				reply: reply(false, 'UNSUPPORTED', `组长命令 ${cmd} 这个版本的调度器还不支持`),
			};
		}
		return h(ctx);
	}
	if (cmd === 'request') return (hooks.request ?? requestDefault)(ctx);
	const h = Object.hasOwn(HANDLERS, cmd) ? HANDLERS[cmd] : undefined;
	if (h) return h(ctx);
	if (LEADER_COMMANDS.includes(cmd)) {
		return {
			row: { dst: 'leader', kind: 'system', state: 'refused', task_id: ctx.task?.id ?? null, plain: notLeaderLine(seatShort(ctx.member), oneLine(cmd, 20)) },
			reply: reply(false, 'NOT_LEADER', `${cmd} 是组长命令，组员不能用。有想法用 say --propose 提给组长`),
		};
	}
	return bad(ctx, `不认识的命令 ${oneLine(cmd, 20)}（运行 help 看能用的命令）`);
}
