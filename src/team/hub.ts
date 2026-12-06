// 中转 TeamHub（架构第 8 节）：调度器里每秒跑一次的小循环。
// 收组员 / 组长的发件箱 → 入库（幂等）→ 按规则处理命令 → 写回执 → 推送消息 → 翻译事件 → 写组聊记录和快照 → 心跳。
// 原则：工作组的状态全在数据库和隔间里，这里不在内存里记任何必须保留的东西（内存里的只是去重、节流用的）；
// 一个组、一个文件出错只影响它自己
import fs from 'node:fs';
import path from 'node:path';
import type { Config } from '../config.ts';
import { askWaitFor, teamOf } from '../config.ts';
import type { EventRow, Store, Task } from '../db.ts';
import type { Runner } from '../runner.ts';
import { tail } from '../util.ts';
import { applyBudget } from './budget.ts';
import { releaseStale } from './claims.ts';
import type { CmdOutcome, Incoming, TeamHooks } from './commands.ts';
import { argStr, handleCommand, srcOf } from './commands.ts';
import type { HiveMe } from './dirs.ts';
import { hivePaths, hiveUnsafe, installHive, teamLayout } from './dirs.ts';
import { atomicWrite, isBusy, moveInto } from './paths.ts';
import type { PermExec } from './perms.ts';
import { realPermExec } from './perms.ts';
import type { EventAudit } from './plain.ts';
import { askTimeoutLine, partyLabel, seatLabel, seatShort, translateEvent } from './plain.ts';
import { getRecord, whyOf } from '../audit-records.ts';
import { recoverTeams } from './recover.ts';
import type { MemberRow, MessageRow, Reply, TeamRow } from './store.ts';
import {
	activeTeams,
	closeIssues,
	countFromSince,
	getMember,
	getTeam,
	insertMessage,
	markReplyWritten,
	membersOf,
	messageByClient,
	openAsks,
	openIssue,
	pendingPushes,
	pendingReplies,
	setMessageState,
	tx,
	updateMember,
	updateTeam,
} from './store.ts';
import type { QuotaSource } from './views.ts';
import { appendChatLog, buildViews } from './views.ts';

// 各家放行组员工具的命令（Claude 的 allowedTools、agy 的 --settings 白名单都按这个生成；两种斜杠都放）
export const HIVE_COMMANDS = ['node .hive/hive.mjs', 'node .hive\\hive.mjs'];

// 正文最长多少字；更长的全文写进 共享区\原文\<消息号>.txt
export const BODY_MAX = 8000;
// 每个组员每 10 分钟最多发几封（hive.mjs 先拦一次，这里再拦）
export const RATE_PER_10MIN = 30;
// 收件窗口：一轮结束后多久内写的信还收
const WINDOW_GRACE_MS = 15_000;
// 放宽 2 秒：中转每秒才扫一次（结束前一刻写的信可能下一秒才看到）；重启时按文件修改时间判断，时钟精度也差一点
const WINDOW_SKEW_MS = 2_000;
// 解析失败重试几次才判坏信（可能刚好在改名的瞬间）
const PARSE_TRIES = 3;
// 处理一封信时调度器这边出错（不是文件被占用）连续几次，就当坏信挪走并回执，不让它每秒重试、永远没有回音
const HANDLE_TRIES = 3;
// 单封信最大多少字节：hive.mjs 正文上限 32000 字，正常的信不超过约 200 KB；更大的不读进内存，直接当坏信
export const FILE_MAX_BYTES = 512 * 1024;
// 每次扫描一个组最多处理几封（有人往发件箱塞几千个文件也不会拖住调度器；剩下的下次扫描接着处理）
export const FILES_PER_SCAN = 100;

// 第一次看到一封信时就定下收不收：at = 中转第一次看到它的时间（排“先来先得”用），ok = 当时在不在收件窗口里
type Sight = { at: number; ok: boolean };
type OutFile = { m: MemberRow; name: string; full: string; st: fs.Stats; sight: Sight };

export type TeamHubOptions = {
	// 测试注入时间（收件窗口、频率限制、ask 超时、心跳都用它）
	now?: () => number;
	// 视图最多隔多久重写一次（毫秒，默认 2000；有新消息时马上写）
	viewGapMs?: number;
	// 心跳多久写一次（毫秒，默认 10000）
	heartbeatMs?: number;
	// 订阅类代理的额度窗口从哪读（默认读数据库里最近一次看到的；Codex 默认算“查不到”，不去读用户目录）
	quotaSource?: QuotaSource;
	// 批准了的安装 / 下载命令怎么真的跑（默认用验收同一套“在沙盒外跑命令”；测试里换成假的，绝不真的装东西、联网）
	permExec?: PermExec;
};

const iso = (ms: number) => new Date(ms).toISOString();

export class TeamHub {
	runner: Runner;
	hooks: TeamHooks = {};
	now: () => number;
	viewGapMs: number;
	heartbeatMs: number;
	quotaSource: QuotaSource;
	permExec: PermExec;
	// 本进程里正在代跑的申请号（防止同一条命令跑两次；重启后由 recover 把“正在运行”的标成被打断）
	permRunning = new Set<number>();
	timer: NodeJS.Timeout | null = null;
	scanning = false;
	// 以下都只是节流 / 去重用，调度器重启后丢了没关系
	parseFails = new Map<string, number>();
	lastView = new Map<number, number>();
	lastHeartbeat = new Map<number, number>();
	written = new Map<string, string>();
	warned = new Map<string, number>();
	errors = new Map<number, number>();
	// 收件窗口按“中转第一次看到这封信的时间”判断，不看文件修改时间（修改时间谁都能改，改了就能冒充别人）
	seen = new Map<string, Sight>();
	// 调度器重启时发件箱里已经有的信：按修改时间对上一轮的时间段判断（recover 时记下，各用一次）
	leftover = new Map<string, { start: number; end: number }>();
	// 处理时出错的次数（按文件）
	handleFails = new Map<string, number>();
	// 已经报过“.hive 被换成链接”的座位（恢复正常后删掉，再出问题再报）
	unsafe = new Set<number>();

	constructor(runner: Runner, opts: TeamHubOptions = {}) {
		this.runner = runner;
		this.now = opts.now ?? Date.now;
		this.viewGapMs = opts.viewGapMs ?? 2000;
		this.heartbeatMs = opts.heartbeatMs ?? 10_000;
		this.permExec = opts.permExec ?? realPermExec;
		this.quotaSource =
			opts.quotaSource ??
			((agent) => {
				if (agent === 'codex') return null;
				return this.store.agentQuota(agent)?.windows ?? null;
			});
	}

	get store(): Store {
		return this.runner.opts.store;
	}
	get cfg(): Config {
		return this.runner.opts.cfg;
	}

	start(scanMs = teamOf(this.cfg).scanMs): void {
		this.stop();
		this.timer = setInterval(() => this.scan(), scanMs);
		this.timer.unref?.();
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
	}

	// 调度器启动时先调（第 20 节）：同步部分马上改好数据库，需要 git / 重跑验收的部分在返回的 Promise 里
	recover(): Promise<string[]> {
		this.resetViews();
		return recoverTeams(this);
	}

	// 视图全部按数据库重写（重启后、或者有人删了文件）
	resetViews(): void {
		this.written.clear();
		this.lastView.clear();
		this.lastHeartbeat.clear();
	}

	// 定时器调这个：另一个调度器拿着运行锁（hold）时不扫
	scan(): void {
		if (this.runner.hold || this.scanning) return;
		this.scanning = true;
		try {
			this.scanOnce();
		} finally {
			this.scanning = false;
		}
	}

	scanOnce(): void {
		for (const team of activeTeams(this.store)) {
			try {
				this.scanTeam(team);
				this.errors.delete(team.id);
			} catch (e) {
				const n = (this.errors.get(team.id) ?? 0) + 1;
				this.errors.set(team.id, n);
				this.warnOnce(`team-${team.id}`, `工作组 #${team.id} 中转出错：${e instanceof Error ? e.message : String(e)}`);
				if (n >= 30) {
					// 同一个组连续出错：停下来让你看，不再每秒刷错误
					updateTeam(this.store, team.id, { status: 'needs_you', reason: `调度器转信连续出错 ${n} 次：${tail(e instanceof Error ? e.message : String(e), 200)}` }, iso(this.now()));
					this.errors.delete(team.id);
				}
			}
		}
	}

	scanTeam(team: TeamRow): void {
		const now = this.now();
		let members = membersOf(this.store, team.id);
		// 0 .hive 被换成链接的座位：这一次完全不碰（不读它的发件箱、不往它那写任何东西）
		const safe = new Set(members.filter((m) => this.checkSafe(team, m)).map((m) => m.id));
		// 1 收件
		const got = this.collect(team, members.filter((m) => safe.has(m.id)), now);
		members = membersOf(this.store, team.id);
		// 2 翻译事件
		this.translateEvents(team, members, now);
		// 3 写之后才有的回复（例如组长回答了问题）、推送
		this.flushReplies(team, members, safe);
		this.push(team, members, safe);
		// 6 ask / request 等太久：发问的座位先回去干活（问题保持没回答，回答到了照样进收件箱）
		this.expireWaits(team, members, now);
		// 认领太久没人管就放掉
		tx(this.store, () => releaseStale(this.store, team.id, members, now, (m) => this.isRunning(m), iso(now)));
		// 4 视图
		this.writeViews(getTeam(this.store, team.id) ?? team, membersOf(this.store, team.id), now, got > 0, safe);
		// 5 叫醒组长、过期 / 代跑批准了的命令（第 2b 步接上，见 leader.ts 的 teamTick）
		this.hooks.maybeWake?.(team, now);
		// 7 心跳
		this.heartbeat(team, members.filter((m) => safe.has(m.id)), now);
	}

	// 这个座位的 .hive 能不能放心读写（有一层被换成目录联接 / 链接就不行）。第一次发现时记一条警告、告诉组长
	checkSafe(team: TeamRow, m: MemberRow): boolean {
		const why = hiveUnsafe(m.dir);
		if (!why) {
			this.unsafe.delete(m.id);
			return true;
		}
		if (!this.unsafe.has(m.id)) {
			this.unsafe.add(m.id);
			const msg = `${seatLabel(m)}的 .hive 里有文件夹被换成了链接（${why}）：调度器先不读它的发件箱、不往它那里写东西；下一轮开工前会自动改回真文件夹`;
			this.store.addEvent(m.current_task_id, null, 'warn', 'team', msg);
			this.runner.log(msg);
			insertMessage(this.store, team.id, { src: 'dispatcher', dst: 'leader', kind: 'error', state: 'new', task_id: m.current_task_id, plain: `【报错】${tail(msg, 300)}`, created_at: iso(this.now()) });
		}
		return false;
	}

	// ---------- 1 收件 ----------

	collect(team: TeamRow, members: MemberRow[], now: number): number {
		const files: OutFile[] = [];
		const boxes: string[] = [];
		for (const m of members) {
			const box = hivePaths(m.dir).outbox;
			boxes.push(box + path.sep);
			let names: string[];
			try {
				names = fs.readdirSync(box);
			} catch {
				continue;
			}
			for (const name of names) {
				// 只认 <名字>.json；写了一半的 .part、子文件夹 done / bad 都跳过
				if (!/^[\w.-]+\.json$/.test(name)) continue;
				const full = path.join(box, name);
				let st: fs.Stats;
				try {
					// lstat：不跟着链接走（链接当坏信处理，见 ingest）
					st = fs.lstatSync(full);
				} catch {
					continue;
				}
				if (st.isDirectory()) continue;
				files.push({ m, name, full, st, sight: this.firstSight(m, full, st.mtimeMs, now) });
			}
		}
		// 已经不在发件箱里的（组员自己删了）不再记着
		const present = new Set(files.map((f) => f.full));
		for (const k of this.seen.keys()) if (!present.has(k) && boxes.some((b) => k.startsWith(b))) this.seen.delete(k);
		// 先来先得：按（中转第一次看到的时间，修改时间，座位号，文件名）。修改时间只在同一次扫描看到的几封之间排先后
		files.sort((a, b) => a.sight.at - b.sight.at || a.st.mtimeMs - b.st.mtimeMs || a.m.idx - b.m.idx || a.name.localeCompare(b.name));
		let n = 0;
		for (const f of files.slice(0, FILES_PER_SCAN)) {
			try {
				if (this.ingest(team, f, now)) n++;
				this.handleFails.delete(f.full);
			} catch (e) {
				const why = e instanceof Error ? e.message : String(e);
				this.warnOnce(`file-${f.full}`, `处理 ${f.full} 时出错（下次扫描再试）：${why}`);
				// 调度器这边处理出错（不是文件被占用、也还没入库）：连续几次就挪进 bad 并回执，免得这封信每秒重试、组员永远等不到回音
				const clientId = f.name.slice(0, -'.json'.length);
				if (isBusy(e) || messageByClient(this.store, team.id, srcOf(f.m), clientId)) continue;
				const k = (this.handleFails.get(f.full) ?? 0) + 1;
				this.handleFails.set(f.full, k);
				if (k < HANDLE_TRIES) continue;
				this.handleFails.delete(f.full);
				try {
					this.reject(f.m, f.full, clientId, 'BAD_ARGS', `调度器处理这封信时出错了，没执行（${tail(why, 120)}）。换个写法再发，或者 say 告诉组长`);
				} catch {
					// 挪不走就下次再试
				}
			}
		}
		return n;
	}

	// 第一次看到某封信：定下它收不收。重启时已经在发件箱里的信按修改时间对上一轮判断（recover 记下的），
	// 其余的都按“现在”判断：这个座位此刻在跑、或者刚结束不到 15 秒，才收
	firstSight(m: MemberRow, full: string, mtime: number, now: number): Sight {
		const known = this.seen.get(full);
		if (known) return known;
		const left = this.leftover.get(full);
		this.leftover.delete(full);
		const sight: Sight = { at: now, ok: left ? mtime >= left.start - WINDOW_SKEW_MS && mtime <= left.end + WINDOW_GRACE_MS : this.inWindow(m, now) };
		this.seen.set(full, sight);
		return sight;
	}

	// 收件窗口（防冒充）：at 这个时刻，这个座位在跑，或者它的上一轮结束不到 15 秒
	inWindow(m: MemberRow, at: number): boolean {
		if (!m.run_started_at) return false;
		if (at < Date.parse(m.run_started_at) - WINDOW_SKEW_MS) return false;
		if (this.isRunning(m)) return true;
		return at <= Date.parse(m.run_ended_at!) + WINDOW_GRACE_MS + WINDOW_SKEW_MS;
	}

	isRunning(m: MemberRow): boolean {
		if (!m.run_started_at) return false;
		return !m.run_ended_at || Date.parse(m.run_ended_at) < Date.parse(m.run_started_at);
	}

	// 一封信处理完（挪进 done / bad）以后就不用再记着它
	forget(full: string): void {
		this.seen.delete(full);
		this.parseFails.delete(full);
		this.handleFails.delete(full);
	}

	// 读一封信：只读普通文件（不是链接、没有别的硬链接、不太大）。读不了返回 null（不计数，下次再试）
	readOutFile(f: OutFile): { raw: Record<string, unknown> | null; busy: boolean } {
		if (f.st.isSymbolicLink() || !f.st.isFile() || f.st.nlink > 1 || f.st.size > FILE_MAX_BYTES) return { raw: null, busy: false };
		let text: string;
		try {
			text = fs.readFileSync(f.full, 'utf8');
		} catch (e) {
			if (isBusy(e)) return { raw: null, busy: true };
			throw e;
		}
		try {
			const raw = JSON.parse(text.replace(/^\uFEFF/, ''));
			return { raw: raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null, busy: false };
		} catch {
			return { raw: null, busy: false };
		}
	}

	// 处理一封信。返回 true = 这次新入库了一条
	ingest(team: TeamRow, f: OutFile, now: number): boolean {
		const { store } = this;
		const { m, full, st } = f;
		const h = hivePaths(m.dir);
		const src = srcOf(m);
		// 发件文件名就是 client_id（信里写的 client_id、身份一律不信）
		const clientId = f.name.slice(0, -'.json'.length);
		const done = (msg: MessageRow, ack: boolean) => {
			// 先入库 → 再写回执 → 最后改名：任何一步后崩溃，重扫都能补上，而且不会执行两次
			if (msg.reply && !msg.reply_written) {
				this.writeReply(m, msg.reply);
				markReplyWritten(store, msg.id);
			} else if (!msg.reply && (ack || (msg.kind === 'ask' && msg.state === 'open') || (msg.kind === 'request' && msg.state === 'pending'))) {
				// 要等的（问题、申请）：先告诉它“收到了、编号是几”，回答到了再写 re- 文件
				this.writeAck(m, msg);
			}
			moveInto(full, h.outboxDone);
			this.forget(full);
		};
		// 已经入库过（上次写回执或挪走之前出了问题、或者调度器重启了）：不再看收件窗口，补上回执和原文、挪进 done
		const old = messageByClient(store, team.id, src, clientId);
		if (old) {
			const { raw } = this.readOutFile(f);
			if (raw) this.ensureOverflow(team, old, sanitize(clientId, raw).body);
			done(old, false);
			return false;
		}
		if (st.isSymbolicLink() || !st.isFile() || st.nlink > 1) {
			this.reject(m, full, clientId, 'BAD_ARGS', '这封信是一个链接，调度器没有读它。请用 hive.mjs 的命令发，不要手写发件箱');
			return false;
		}
		if (st.size > FILE_MAX_BYTES) {
			this.reject(m, full, clientId, 'BAD_ARGS', `这封信太大（${Math.round(st.size / 1024)} KB），调度器没有读它。长内容写进文件后用 --file 发，正文最多 32000 字`);
			return false;
		}
		if (!f.sight.ok) {
			this.reject(m, full, clientId, 'BAD_ARGS', '这封信不是在你运行期间写的，没处理');
			return false;
		}
		const { raw, busy } = this.readOutFile(f);
		// 文件被占用（杀毒软件在扫）不算读不懂，下次再试
		if (busy) return false;
		if (!raw) {
			const k = (this.parseFails.get(full) ?? 0) + 1;
			this.parseFails.set(full, k);
			if (k < PARSE_TRIES) return false;
			// 不带解析报错原文：里面会有文件内容的片段
			this.reject(m, full, clientId, 'BAD_ARGS', '调度器读不懂这封信（不是合法的 JSON 对象）。请用 hive.mjs 的命令发，不要手写发件箱');
			return false;
		}
		this.parseFails.delete(full);
		if (m.role === 'member' && countFromSince(store, team.id, src, iso(now - 10 * 60_000)) >= RATE_PER_10MIN) {
			this.reject(m, full, clientId, 'RATE_LIMIT', `10 分钟内已经发了 ${RATE_PER_10MIN} 封，这封没处理。先停一停，过几分钟再发`);
			return false;
		}
		const incoming = sanitize(clientId, raw);
		const at = iso(now);
		let fresh = false;
		let ack = false;
		tx(store, () => {
			// 事务里再查一次：别的进程可能刚好也在处理（运行锁保证一般不会）
			if (messageByClient(store, team.id, src, clientId)) return;
			const members = membersOf(store, team.id);
			const me = members.find((x) => x.id === m.id) ?? m;
			const task = me.current_task_id ? store.getTask(me.current_task_id) : currentTaskOf(store, me);
			const out: CmdOutcome = handleCommand({ store, cfg: this.cfg, team, member: me, members, task, msg: incoming, at, now }, this.hooks);
			const body = out.row.body ?? null;
			const id = insertMessage(store, team.id, {
				...out.row,
				body: body && body.length > BODY_MAX ? `${body.slice(0, BODY_MAX)}\n${OVERFLOW_MARK}` : body,
				client_id: clientId,
				src,
				created_at: at,
				reply: out.reply ? { v: 1, client_id: clientId, ...out.reply } : null,
			});
			ack = Boolean(out.ack);
			out.after?.(id);
			fresh = true;
		});
		const msg = messageByClient(store, team.id, src, clientId)!;
		this.ensureOverflow(team, msg, incoming.body);
		done(msg, ack);
		return fresh;
	}

	// 正文超过 BODY_MAX：全文写进 共享区\原文\<消息号>.txt。入库后、写文件前崩溃的，重扫时在这里补上
	ensureOverflow(team: TeamRow, msg: MessageRow, body: string | null): void {
		if (!body || body.trim().length <= BODY_MAX || !msg.body?.endsWith(OVERFLOW_MARK)) return;
		const file = path.join(teamLayout(team.dir).raw, `${msg.id}.txt`);
		if (!fs.existsSync(file)) atomicWrite(file, body.trim());
	}

	// 坏信 / 不收的信：挪进 bad\ 并写原因，给发件人一个回执
	reject(m: MemberRow, full: string, clientId: string, code: string, text: string): void {
		const h = hivePaths(m.dir);
		const dst = moveInto(full, h.outboxBad);
		this.forget(full);
		atomicWrite(`${dst.slice(0, -'.json'.length)}.why.txt`, `${text}\n`);
		this.writeReply(m, { v: 1, client_id: clientId, ok: false, code, text });
	}

	writeReply(m: MemberRow, r: Reply): void {
		const h = hivePaths(m.dir);
		// 同一封信的第二次回复（ver ≥ 2）用另一个文件名，不会因为第一次的已经看过而写不进去
		const name = r.ver && r.ver > 1 ? `re-${r.client_id}-v${r.ver}.json` : `re-${r.client_id}.json`;
		// 已经看过的不再写一遍（否则 inbox 里会再出现一次）
		if (fs.existsSync(path.join(h.inboxRead, name))) return;
		atomicWrite(path.join(h.inbox, name), `${JSON.stringify(r, null, '\t')}\n`);
	}

	writeAck(m: MemberRow, msg: MessageRow): void {
		const h = hivePaths(m.dir);
		if (!msg.client_id || fs.existsSync(path.join(h.inboxRead, `re-${msg.client_id}.json`))) return;
		const tag = msg.kind === 'ask' ? `Q${msg.id}` : `R${msg.id}`;
		atomicWrite(path.join(h.inbox, `ack-${msg.client_id}.json`), `${JSON.stringify({ v: 1, client_id: msg.client_id, id: msg.id, tag, kind: msg.kind })}\n`);
	}

	// ---------- 3 回复、推送 ----------

	flushReplies(team: TeamRow, members: MemberRow[], safe?: Set<number>): void {
		for (const msg of pendingReplies(this.store, team.id)) {
			const m = members.find((x) => srcOf(x) === msg.src);
			if (!m || !msg.reply) {
				markReplyWritten(this.store, msg.id);
				continue;
			}
			// .hive 不安全的座位先不写，等恢复了再写
			if (safe && !safe.has(m.id)) continue;
			try {
				this.writeReply(m, msg.reply);
				markReplyWritten(this.store, msg.id);
				fs.rmSync(path.join(hivePaths(m.dir).inbox, `ack-${msg.reply.client_id}.json`), { force: true });
			} catch (e) {
				this.warnOnce(`reply-${msg.id}`, `写回复 ${msg.id} 失败（下次再写）：${e instanceof Error ? e.message : String(e)}`);
			}
		}
	}

	// 发给某个座位或全组的消息写进对方 inbox\n-<消息号>.json。文件名用消息号：重写一遍也是同一个文件，不会重复
	push(team: TeamRow, members: MemberRow[], safe?: Set<number>): void {
		for (const msg of pendingPushes(this.store, team.id)) {
			const targets = msg.dst === 'all' ? members.filter((m) => m.role === 'member' && srcOf(m) !== msg.src) : members.filter((m) => m.role === 'member' && `member:${m.idx}` === msg.dst);
			let ok = true;
			for (const m of targets) {
				const h = hivePaths(m.dir);
				// 停用的座位不用送；隔间里还没有 .hive（被删了、第 3 步还没重建）或 .hive 不安全：先不标“已送到”，之后再送
				if (m.state === 'stopped') continue;
				if ((safe && !safe.has(m.id)) || !fs.existsSync(h.root)) {
					ok = false;
					continue;
				}
				try {
					pushFile(m, msg, members);
				} catch (e) {
					ok = false;
					this.warnOnce(`push-${msg.id}-${m.id}`, `推送消息 ${msg.id} 给 ${seatLabel(m)} 失败（下次再写）：${e instanceof Error ? e.message : String(e)}`);
				}
			}
			if (ok) setMessageState(this.store, msg.id, 'delivered');
		}
	}

	// ---------- 2 翻译事件 ----------

	translateEvents(team: TeamRow, members: MemberRow[], now: number): void {
		const { store } = this;
		// 先取当前最大的事件号：这之前没有本组事件的部分可以整段跳过（游标直接挪到这里），不用每秒从头扫
		const top = Number((store.db.prepare('select coalesce(max(id), 0) as m from events').get() as { m: number }).m);
		if (top <= team.event_cursor) return;
		const rows = store.db
			.prepare('select e.* from events e join tasks t on t.id = e.task_id where t.team_id = ? and e.id > ? and e.id <= ? order by e.id limit 200')
			.all(team.id, team.event_cursor, top) as unknown as EventRow[];
		const at = iso(now);
		if (!rows.length) {
			updateTeam(store, team.id, { event_cursor: top }, at);
			return;
		}
		tx(store, () => {
			for (const e of rows) {
				const t = store.getTask(e.task_id!);
				if (!t) continue;
				const seat = members.find((m) => m.id === t.member_id) ?? null;
				const n = e.attempt_id ? Number((store.db.prepare('select n from attempts where id = ?').get(e.attempt_id) as { n?: number } | undefined)?.n ?? 0) || null : null;
				const p = translateEvent(e, t, seat, n, eventAudit(store, e));
				if (!p) continue;
				// 第 5d 步：发给某个组员的提醒照“发给组员的系统消息”的写法（new → 推进它的收件箱后变 delivered）
				const toMember = p.toMember != null && !p.toLeader;
				const id = insertMessage(store, team.id, {
					src: 'dispatcher',
					dst: p.toLeader ? 'leader' : toMember ? `member:${p.toMember}` : 'all',
					kind: p.toLeader ? 'error' : 'system',
					state: p.toLeader || toMember ? 'new' : 'logged',
					task_id: t.id,
					event_id: e.id,
					plain: p.plain,
					body: e.message.length > BODY_MAX ? tail(e.message, BODY_MAX) : e.message,
					created_at: at,
				});
				if (p.open) openIssue(store, team.id, { kind: p.open.kind, title: p.open.title, owner: p.open.owner, taskId: t.id, memberId: seat?.id ?? null, msgId: id, at });
				if (p.close) closeIssues(store, team.id, { kinds: p.close, taskId: t.id, msgId: id, at });
			}
			updateTeam(store, team.id, { event_cursor: rows.length < 200 ? top : rows[rows.length - 1].id }, at);
		});
	}

	// ---------- 6 等太久 ----------

	expireWaits(team: TeamRow, members: MemberRow[], now: number): void {
		for (const msg of openAsks(this.store, team.id)) {
			const m = members.find((x) => srcOf(x) === msg.src);
			if (!m) continue;
			const wait = Number(msg.data?.wait) || askWaitFor(this.cfg, m.agent);
			if (now - Date.parse(msg.created_at) < wait * 1000 + 2000) continue;
			if (msg.data?.timedOut) continue;
			tx(this.store, () => {
				this.store.db.prepare('update team_messages set data = ? where id = ?').run(JSON.stringify({ ...(msg.data ?? {}), timedOut: true }), msg.id);
				const still = openAsks(this.store, team.id, msg.src).some((x) => x.id !== msg.id && !x.data?.timedOut);
				const cur = getMember(this.store, m.id);
				if (!still && cur && (cur.state === 'asking' || cur.state === 'waiting_perm')) updateMember(this.store, m.id, { state: this.isRunning(cur) ? 'working' : 'idle' });
				if (msg.kind === 'ask') insertMessage(this.store, team.id, { src: 'dispatcher', dst: 'all', kind: 'system', state: 'logged', task_id: msg.task_id, ref_id: msg.id, plain: askTimeoutLine(seatShort(m), Math.round(wait)), created_at: iso(now) });
				if (msg.kind === 'ask') openIssue(this.store, team.id, { kind: 'ask_unanswered', title: `${seatShort(m)}的问题，组长还没回答（问题编号 Q${msg.id}）`, owner: 'leader', taskId: msg.task_id, memberId: m.id, ref: `ask:${msg.id}`, msgId: msg.id, at: iso(now) });
			});
		}
	}

	// ---------- 4 视图 ----------

	writeViews(team: TeamRow, members: MemberRow[], now: number, force: boolean, safe?: Set<number>): void {
		if (!force && now - (this.lastView.get(team.id) ?? -Infinity) < this.viewGapMs) return;
		this.lastView.set(team.id, now);
		try {
			appendChatLog(this.store, team, iso(now));
		} catch (e) {
			this.warnOnce(`chat-${team.id}`, `写组聊记录.md 失败（下次再写）：${e instanceof Error ? e.message : String(e)}`);
		}
		// .hive 不安全的座位：它那里的快照这次不写（没传 safe 时当场查一遍）
		const skip = members.filter((m) => (safe ? !safe.has(m.id) : hiveUnsafe(m.dir))).map((m) => hivePaths(m.dir).root + path.sep);
		for (const [file, content] of buildViews(this.store, this.cfg, team, members, now, this.quotaSource)) {
			if (skip.some((d) => file.startsWith(d))) continue;
			if (this.written.get(file) === content && fs.existsSync(file)) continue;
			try {
				atomicWrite(file, `${content}\n`);
				this.written.set(file, content);
			} catch (e) {
				this.warnOnce(`view-${file}`, `写 ${file} 失败（下次再写）：${e instanceof Error ? e.message : String(e)}`);
			}
		}
	}

	// ---------- 7 心跳 ----------

	heartbeat(team: TeamRow, members: MemberRow[], now: number, force = false): void {
		if (!force && now - (this.lastHeartbeat.get(team.id) ?? -Infinity) < this.heartbeatMs) return;
		this.lastHeartbeat.set(team.id, now);
		// 数据库里也记一份（组员改不了）：调度器崩溃后重启时，用它算上一轮最晚在什么时候结束
		this.store.db.prepare('update teams set beat_at = ? where id = ?').run(iso(now), team.id);
		for (const m of members) {
			const h = hivePaths(m.dir);
			if (!fs.existsSync(h.root) || hiveUnsafe(m.dir)) continue;
			try {
				atomicWrite(h.heartbeat, iso(now));
			} catch {
				// 下次再写
			}
		}
	}

	// ---------- 和 Runner 的接口：工作组的活每一轮开工前 / 结束后 ----------

	// 开工前：把组员工具放进这一轮的工作区（内容变了才覆盖）、记下“这一轮开始了”（收件窗口）、马上写一次快照和心跳。
	// 返回 null = 可以开工；返回一句话 = 这一轮不能开工的原因
	beforeRun(t: Task): string | null {
		if (!t.team_id || !t.member_id || !t.worktree) return null;
		const team = getTeam(this.store, t.team_id);
		const m = getMember(this.store, t.member_id);
		if (!team || !m) return null;
		// 一个座位同时只跑一件（一个隔间、一个会话）。领活时已经挡过，这里再挡一次
		if (m.current_task_id && m.current_task_id !== t.id && this.isRunning(m)) return `${seatLabel(m)}正在做 #${m.current_task_id}，同一个座位不能同时跑两件活`;
		if (path.resolve(m.dir).toLowerCase() !== path.resolve(t.worktree).toLowerCase()) {
			// 第 3 步的 prepareCubicle 会让工作组的活一律在座位的隔间里跑；没接上之前只记一条提醒
			this.store.addEvent(t.id, null, 'warn', 'team', `工作组的活没在 ${seatLabel(m)} 的隔间里跑（${t.worktree}），组员工具的收发件箱不会被中转看到`);
		}
		const me: HiveMe = { v: 1, team: team.id, idx: m.idx, role: m.role, agent: m.agent, askWaitSec: askWaitFor(this.cfg, m.agent), claimWaitSec: teamOf(this.cfg).claimWaitSeconds };
		try {
			installHive(m.dir, me);
		} catch (e) {
			const why = e instanceof Error ? e.message : String(e);
			// 只是覆盖没成功（例如杀毒软件正占着 hive.mjs）：用隔间里现有的接着跑；连工具都没有、或 .hive 还是链接才停下
			let haveScript = false;
			try {
				haveScript = fs.lstatSync(hivePaths(m.dir).script).isFile();
			} catch {
				haveScript = false;
			}
			if (!haveScript || hiveUnsafe(m.dir)) return `准备组员工具（.hive）失败：${tail(why, 200)}`;
			this.store.addEvent(t.id, null, 'warn', 'team', `更新组员工具失败（${tail(why, 200)}），这一轮先用隔间里现有的`);
		}
		const at = iso(this.now());
		updateMember(this.store, m.id, { run_started_at: at, run_ended_at: null, agent_pid: null, current_task_id: t.id, state: m.state === 'handoff' || m.state === 'stopped' ? m.state : 'working' });
		const members = membersOf(this.store, team.id);
		this.writeViews(team, members, this.now(), true);
		this.heartbeat(team, members, this.now(), true);
		return null;
	}

	// 这一轮的 AI 进程起来了：记下进程号（调度器崩溃重启时看它还在不在，在就不自动接着做）
	noteAgentPid(t: Task, pid: number): void {
		if (t.member_id) updateMember(this.store, t.member_id, { agent_pid: pid });
	}

	// 一轮结束（不管成功失败）：记下结束时间，之后 15 秒内写的信还收
	afterRun(t: Task): void {
		if (!t.team_id || !t.member_id) return;
		const m = getMember(this.store, t.member_id);
		if (!m) return;
		const keep = ['handoff', 'stopped', 'quota', 'blocked'];
		updateMember(this.store, m.id, { run_ended_at: iso(this.now()), agent_pid: null, state: keep.includes(m.state) ? m.state : 'idle' });
	}

	// 第 5 步：一轮结束、花费入库后马上重新算这个组的预算（到 100% 立刻挡住新活；120% 的叫停仍由扫描时的 budgetTick 做）
	afterSpend(teamId: number): void {
		try {
			applyBudget(this.store, teamId, this.now());
		} catch (e) {
			this.runner.log(`工作组 #${teamId} 算预算时出错：${e instanceof Error ? e.message : String(e)}`);
		}
	}

	warnOnce(key: string, msg: string): void {
		const now = this.now();
		const last = this.warned.get(key) ?? -Infinity;
		// 同一原因 5 分钟内只记一次
		if (now - last < 5 * 60_000) return;
		this.warned.set(key, now);
		this.store.addEvent(null, null, 'warn', 'team', msg);
		this.runner.log(msg);
	}

}

// 把一条消息写进某个座位的 inbox\n-<消息号>.json（已经写过、已经看过的不再写）。组长在跑时，新来的待办也这样推给组长（第 2b 步）
export function pushFile(m: MemberRow, msg: MessageRow, members: MemberRow[]): void {
	const h = hivePaths(m.dir);
	const name = `n-${String(msg.id).padStart(6, '0')}.json`;
	if (fs.existsSync(path.join(h.inbox, name)) || fs.existsSync(path.join(h.inboxRead, name))) return;
	atomicWrite(
		path.join(h.inbox, name),
		`${JSON.stringify({ v: 1, seq: msg.id, id: msg.id, from: partyLabel(msg.src, members), kind: msg.kind, task_id: msg.task_id, text: msg.body ?? msg.plain, plain: msg.plain, at: msg.created_at }, null, '\t')}\n`,
	);
}

// 座位现在在做的活：优先 current_task_id，没有就找给它的、还在进行中的
export function currentTaskOf(store: Store, m: MemberRow): Task | null {
	const r = store.db.prepare(`select id from tasks where member_id = ? and status in ('running', 'gating', 'queued', 'reviewing', 'needs_human') order by id limit 1`).get(m.id) as { id?: number } | undefined;
	return r?.id ? store.getTask(Number(r.id)) : null;
}

// 正文太长时库里那一份结尾的标记（全文在 共享区\原文\<消息号>.txt）
const OVERFLOW_MARK = '…（太长，全文在 共享区\\原文）';

// 发件里的东西都不信：命令名、参数、正文都限制类型和长度
function sanitize(clientId: string, raw: Record<string, unknown>): Incoming {
	const args = raw.args && typeof raw.args === 'object' && !Array.isArray(raw.args) ? (raw.args as Record<string, unknown>) : {};
	const body = typeof raw.body === 'string' ? raw.body : null;
	return {
		client_id: clientId,
		cmd: argStr(raw.cmd, 30).toLowerCase(),
		args,
		body: body && body.length > BODY_MAX * 4 ? body.slice(0, BODY_MAX * 4) : body,
		encoding_note: argStr(raw.encoding_note, 60) || null,
	};
}

// 第 5d 步：越界 / 拦下事件末尾的“（A12）”对应的记录。越界提醒（audit:low）同一轮同一规则只认第一条，后面的返回 null（不再发提醒）
export function eventAudit(store: Store, e: EventRow): EventAudit | null {
	if (!['audit:low', 'audit:block', 'audit:escalation'].includes(e.kind)) return null;
	const m = /（A(\d+)）$/.exec(e.message);
	const rec = m ? getRecord(store, Number(m[1])) : null;
	// 第 5d 步挑错（正确性 7）：A 号可能来自 AI 自己的命令文字（记录满 500 条以后事件不带 A 号），只认同一件活、同一轮的记录
	if (!rec || rec.task_id !== e.task_id || (e.attempt_id != null && rec.attempt_id !== e.attempt_id)) return null;
	if (e.kind === 'audit:low') {
		const first = store.db.prepare(`select min(id) as id from audit_records where attempt_id is ? and task_id = ? and rule = ? and action = 'note'`).get(rec.attempt_id, rec.task_id, rec.rule) as { id: number | null };
		if (Number(first.id) !== rec.id) return null;
	}
	return { id: rec.id, plain: rec.plain, why: whyOf(rec.rule), role: rec.role };
}
