// 工作组的组员工具（架构第 7 节）。调度器每一轮开工前把它覆盖复制到 <隔间>\.hive\hive.mjs。
// 单文件、只用 node: 内置模块、不起子进程、不联网。用法：node .hive/hive.mjs help
//
// 它只做三件事：读调度器写好的快照（tasks / team / quota）、往发件箱写信（say / ask / claim / release / request / handoff
// 和组长命令）、等调度器写回执。身份、权限、频率都由调度器按发件箱所在目录判断，这里写什么都不算数。
//
// 退出码：0 成功；1 用法错；2 等超时 / 已转交（先做别的）；3 被拒 / 冲突；4 调度器没在运行（信留在发件箱，之后会处理）；
// 5 信没发出去（文件被别的程序占着，多半是杀毒软件），过一会儿原样再发一次
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const HIVE_VERSION = '3b-1';

const HIVE = path.dirname(fileURLToPath(import.meta.url));
const P = {
	me: path.join(HIVE, 'me.json'),
	heartbeat: path.join(HIVE, 'heartbeat'),
	outbox: path.join(HIVE, 'outbox'),
	outboxDone: path.join(HIVE, 'outbox', 'done'),
	outboxBad: path.join(HIVE, 'outbox', 'bad'),
	inbox: path.join(HIVE, 'inbox'),
	inboxRead: path.join(HIVE, 'inbox', 'read'),
	state: path.join(HIVE, 'state'),
	drafts: path.join(HIVE, 'drafts'),
	draftsSent: path.join(HIVE, 'drafts', 'sent'),
};

// 心跳超过这么久没更新 = 调度器没在运行
const STALE_MS = 30_000;
// 每 10 分钟最多发几封（调度器那边还会再拦一次）
const RATE_PER_10MIN = 30;
// 正文最长多少字（再长的截断；调度器收下后超过 8000 字的部分放进共享区\原文）
const BODY_MAX = 32_000;
// 每隔多久看一次回执（毫秒）
const POLL_MS = Number(process.env.HIVE_POLL_MS) > 0 ? Number(process.env.HIVE_POLL_MS) : 500;

const MEMBER_CMDS = ['tasks', 'team', 'inbox', 'say', 'ask', 'claim', 'release', 'request', 'quota', 'handoff', 'help'];
const LEADER_CMDS = ['answer', 'decide', 'add', 'assign', 'change', 'stop', 'cancel', 'rule', 'tell', 'diff', 'member', 'merge-main', 'wrap', 'handoff', 'status', 'notify', 'remerge', 'audit'];
const REQUEST_KINDS = ['files', 'delete', 'protected', 'install', 'net', 'outside'];
// 带值的开关；其他 --xxx 都当成“是 / 否”的开关
const VALUE_FLAGS = new Set(['to', 'file', 'about', 'wait', 'why', 'kind', 'paths', 'package', 'cmd', 'target', 'note', 'model', 'effort', 'agent']);

// 回执代码 → 退出码
const EXIT_BY_CODE = {
	OK: 0,
	ANSWERED: 0,
	GRANTED: 0,
	TO_USER: 2,
	DENIED: 3,
	CONFLICT: 3,
	NOT_LEADER: 3,
	NOT_IN_SCOPE: 3,
	LIMIT_ITEMS: 3,
	RATE_LIMIT: 3,
	NOT_FOUND: 3,
	UNSUPPORTED: 3,
	NEED_USER: 3,
	RUN_FAILED: 3,
	// 第 5c 步（冒烟 K9）：组还在拆第一批活时组长的 add / assign 不收
	FORMING: 3,
	BAD_ARGS: 1,
};

class Exit extends Error {
	constructor(code, text) {
		super(text);
		this.code = code;
	}
}

const out = (s) => process.stdout.write(`${s}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readJson(file) {
	try {
		return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
	} catch {
		return null;
	}
}

function me() {
	const m = readJson(P.me);
	if (!m) throw new Exit(1, '找不到 .hive/me.json：这个工具只能在调度器建好的工作组隔间里用（调度器每一轮开工前会放好）');
	return m;
}

// ---------- 参数 ----------

function parseArgs(argv) {
	const pos = [];
	const flags = {};
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a.startsWith('--') && a.length > 2) {
			const eq = a.indexOf('=');
			const key = (eq > 0 ? a.slice(2, eq) : a.slice(2)).toLowerCase();
			if (eq > 0) flags[key] = a.slice(eq + 1);
			else if (VALUE_FLAGS.has(key) || (i + 1 < argv.length && !argv[i + 1].startsWith('--') && !['progress', 'propose', 'all', 'first', 'cancel'].includes(key))) {
				if (i + 1 >= argv.length) throw new Exit(1, `--${key} 后面要写内容`);
				flags[key] = argv[++i];
			} else flags[key] = true;
		} else pos.push(a);
	}
	return { pos, flags };
}

const list = (v) =>
	typeof v === 'string'
		? v
				.split(/[,，]/)
				.map((x) => x.trim())
				.filter(Boolean)
		: [];

// ---------- 读正文文件（识别编码） ----------

function decodeStrict(buf, label) {
	try {
		return new TextDecoder(label, { fatal: true }).decode(buf);
	} catch {
		return null;
	}
}

// 返回 { text, note }：note 不为空 = 原文不是 UTF-8，写明是什么编码（组聊里能看到）
export function decodeText(buf) {
	if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return { text: new TextDecoder('utf-16le').decode(buf.subarray(2)), note: 'UTF-16LE' };
	if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return { text: new TextDecoder('utf-16be').decode(buf.subarray(2)), note: 'UTF-16BE' };
	if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return { text: new TextDecoder('utf-8').decode(buf.subarray(3)), note: null };
	const utf8 = decodeStrict(buf, 'utf-8');
	if (utf8 !== null) return { text: utf8, note: null };
	// 日文文件按 GBK 也常常能“解”出来（变成乱码），所以先看 Shift_JIS 解出来是不是含假名
	const sjis = decodeStrict(buf, 'shift_jis');
	if (sjis !== null && /[぀-ヿ]/.test(sjis)) return { text: sjis, note: 'Shift_JIS' };
	const gbk = decodeStrict(buf, 'gbk');
	if (gbk !== null) return { text: gbk, note: 'GBK' };
	if (sjis !== null) return { text: sjis, note: 'Shift_JIS' };
	return { text: new TextDecoder('utf-8').decode(buf), note: '无法识别的编码（按 UTF-8 读，可能有乱码）' };
}

// ---------- 乱码检查（第 5c 步，冒烟 K12） ----------
// Windows PowerShell 5.1 的 Get-Content 不加 -Encoding UTF8 时，会把没 BOM 的 UTF-8 文件当成 GBK（中文系统的默认代码页）读，
// 中文变成“鎸変綘璇寸殑”这样的乱码；组长用 (Get-Content 文件 -Raw) 当参数发通知，用户看到的就是一整段乱码。
// 判断方法：把文字里的非 ASCII 字符按 GBK 编回字节，再按 UTF-8 解码——
//   乱码这样“倒回去”能还原出原来的中文，几乎没有坏字；正常中文倒回去基本都是坏字（替换字符）或不相干的外文字母。
// 阈值用真实样本（设计\第5c步\乱码样本.txt：坏字约 7%）和两万多行正常中文（提示词、帮助、文档、测试，坏字最少 50%）定的：
// 至少 6 个非 ASCII 字、倒回去至少 4 个中文，坏字少于 25% 才算乱码
// 建不了反查表（运行 hive.mjs 的 node 不带 GBK，例如精简 ICU 版）时是 false：检查不做，不挡正常工作（挑错 安全 7）
let gbkBack = null;
function gbkReverse() {
	if (gbkBack !== null) return gbkBack;
	let dec;
	try {
		dec = new TextDecoder('gbk');
	} catch {
		gbkBack = false;
		return false;
	}
	const map = new Map();
	const euro = dec.decode(Uint8Array.of(0x80));
	if (euro.length === 1 && euro !== '\ufffd') map.set(euro, [0x80]);
	for (let a = 0x81; a <= 0xfe; a++) {
		for (let b = 0x40; b <= 0xfe; b++) {
			if (b === 0x7f) continue;
			const c = dec.decode(Uint8Array.of(a, b));
			if (c.length === 1 && c !== '\ufffd' && !map.has(c)) map.set(c, [a, b]);
		}
	}
	gbkBack = map;
	return map;
}

// 倒回去以后算“中文”的字：中日韩文字和标点、全角字符、常用标点（— … “ ”）
const cjkLike = (cp) => (cp >= 0x2e80 && cp <= 0x9fff) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe4f) || (cp >= 0xff00 && cp <= 0xffef) || (cp >= 0x2000 && cp <= 0x206f);

export function garbleStats(text) {
	const map = gbkReverse() || new Map();
	const bytes = [];
	let nonAscii = 0;
	let unmapped = 0;
	for (const ch of text) {
		const cp = ch.codePointAt(0);
		if (cp < 0x80) {
			bytes.push(cp);
			continue;
		}
		nonAscii++;
		const b = map.get(ch);
		if (b) bytes.push(...b);
		else {
			// GBK 里没有的字（表情、别的语言）说明不是“GBK 读出来的”；原来就坏掉的替换字符不算
			if (cp !== 0xfffd) unmapped++;
			bytes.push(0x3f);
		}
	}
	const back = new TextDecoder('utf-8').decode(Uint8Array.from(bytes));
	let good = 0;
	let bad = 0;
	for (const ch of back) {
		const cp = ch.codePointAt(0);
		if (cp < 0x80) continue;
		if (cjkLike(cp)) good++;
		else bad++;
	}
	return { nonAscii, unmapped, good, bad };
}

export function looksGarbled(text) {
	if (typeof text !== 'string' || !/[^\x00-\x7f]/.test(text)) return false;
	if (!gbkReverse()) return false;
	const s = garbleStats(text);
	if (s.nonAscii < 6 || s.good < 4) return false;
	return (s.bad + s.unmapped) / (s.good + s.bad + s.unmapped) < 0.25;
}

// 拒收提示：按这条命令拼一个能直接照抄的写法（挑错 体验 2）；cat / type / gc 都是 Get-Content 的别名（挑错 体验 4）
export const garbledArgs = (cmd) =>
	`这段文字是乱码（Windows PowerShell 的 Get-Content 不加 -Encoding UTF8 会把中文读坏），没有发出去：别用 (Get-Content …)、$(cat …)、(type …)、(gc …) 或读出来的变量当参数。` +
	`把要说的话写进文件（你刚才读的那个文件可以直接用），改成：node .hive/hive.mjs ${cmd || '命令'} --file .hive/drafts/x.md`;
// --file 的内容本身是乱码：多半是把 Get-Content 读坏的文字抄进了草稿，或者用 Set-Content -Encoding UTF8 / Out-File 把读坏的文字存了下来。
// 用 UTF-8 原样再写一遍还是同一段乱码，所以要它先按 UTF-8 重新读原文、再重写（挑错 体验 3）
const garbledFile = (rel) =>
	`文件 ${rel} 的内容本身是乱码（多半是把 Get-Content 读坏的文字抄进了草稿，或者用 Set-Content -Encoding UTF8 / Out-File 把读坏的文字存了下来），没有发出去：` +
	`先用 Get-Content -Encoding UTF8 原文件（或你的读文件工具）重新读原文，再用自己的话把这个文件重写一遍，然后再 --file ${rel}`;

function isInside(child, parent) {
	const rel = path.relative(parent, child);
	return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

// --file：只能是当前目录（或隔间）里的文件；读完的草稿（.hive/drafts 里的）挪进 drafts/sent
function readBodyFile(rel) {
	const full = path.resolve(process.cwd(), rel);
	const cubicle = path.dirname(HIVE);
	if (!isInside(full, process.cwd()) && !isInside(full, cubicle)) throw new Exit(1, `--file 只能写当前目录里的文件（${rel} 不在里面）`);
	let buf;
	try {
		buf = fs.readFileSync(full);
	} catch {
		throw new Exit(1, `读不到文件 ${rel}（先把内容写进这个文件，再运行命令）`);
	}
	const { text, note } = decodeText(buf);
	// 第 5c 步（冒烟 K12）：文件本身是合法 UTF-8、内容却是乱码 → 不收。
	// 文件是 GBK 写的（Set-Content 默认按系统代码页写）不是乱码：上面已经按 GBK 解好了，照常用（组聊里会注明“原文是 GBK”）
	if (looksGarbled(text)) throw new Exit(1, garbledFile(rel));
	return { text, note, full };
}

function archiveDraft(full) {
	if (!full || !isInside(full, P.drafts) || isInside(full, P.draftsSent)) return;
	try {
		fs.mkdirSync(P.draftsSent, { recursive: true });
		const name = `${Date.now()}-${path.basename(full)}`;
		fs.renameSync(full, path.join(P.draftsSent, name));
	} catch {
		// 挪不走就留着，不影响发信
	}
}

// 正文：--file 优先，否则用后面的文字
function bodyOf(flags, pos, { required, what }) {
	let text = '';
	let note = null;
	let full = null;
	if (typeof flags.file === 'string') ({ text, note, full } = readBodyFile(flags.file));
	else text = pos.join(' ');
	text = text.replace(/\r\n/g, '\n').trim();
	if (!text && required) throw new Exit(1, `${what}是空的：写在命令后面，或先写进文件再用 --file 文件`);
	let cut = false;
	if (text.length > BODY_MAX) {
		text = `${text.slice(0, BODY_MAX)}\n…（太长，后面截掉了）`;
		cut = true;
	}
	return { text, note, full, cut };
}

// ---------- 心跳、频率、发信、等回执 ----------

function heartbeatAge() {
	try {
		const t = Date.parse(fs.readFileSync(P.heartbeat, 'utf8').trim());
		return Number.isNaN(t) ? Infinity : Date.now() - t;
	} catch {
		return Infinity;
	}
}

function sentRecently() {
	const since = Date.now() - 10 * 60_000;
	let n = 0;
	for (const d of [P.outbox, P.outboxDone, P.outboxBad]) {
		let names = [];
		try {
			names = fs.readdirSync(d);
		} catch {
			continue;
		}
		for (const x of names) {
			const m = /^(\d{13})-[0-9a-z]{4}\.json$/.exec(x);
			if (m && Number(m[1]) >= since) n++;
		}
	}
	return n;
}

function newClientId() {
	return `${Date.now()}-${Math.random().toString(36).slice(2, 6).padEnd(4, '0')}`;
}

// 写好的 .part 改名成 .json（这一步之后调度器才会看到这封信）。杀毒软件刚好在扫新文件时改名会失败：
// 等一会儿重试几次；还不行就删掉 .part，报“没发出去”（退出码 5），不留下一封调度器永远不认的半成品
const BUSY = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RENAME_GAPS_MS = [50, 100, 200, 400, 800];
export function commitPart(part, dst) {
	for (let i = 0; ; i++) {
		try {
			fs.renameSync(part, dst);
			return;
		} catch (e) {
			if (BUSY.has(e?.code) && i < RENAME_GAPS_MS.length) {
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RENAME_GAPS_MS[i]);
				continue;
			}
			try {
				fs.rmSync(part, { force: true });
			} catch {
				// 删不掉也没关系：调度器不认 .part
			}
			throw new Exit(5, `这封信没发出去（${e?.code ?? '写文件失败'}，文件可能被杀毒软件占着）。过一会儿把同一条命令原样再运行一次。`);
		}
	}
}

function send(cmd, args, body, note) {
	fs.mkdirSync(P.outbox, { recursive: true });
	const id = newClientId();
	const msg = { v: 1, client_id: id, cmd, args, body: body ?? null, encoding_note: note ?? null, at: new Date().toISOString(), hive: HIVE_VERSION };
	const part = path.join(P.outbox, `${id}.json.part`);
	try {
		fs.writeFileSync(part, `${JSON.stringify(msg, null, '\t')}\n`, 'utf8');
	} catch (e) {
		fs.rmSync(part, { force: true });
		throw new Exit(5, `这封信没发出去（${e?.code ?? '写文件失败'}）。过一会儿把同一条命令原样再运行一次。`);
	}
	commitPart(part, path.join(P.outbox, `${id}.json`));
	return id;
}

// 等回执：拿到就挪进 inbox/read 并返回内容；同时留意“收到了，编号是几”（ack）
async function waitReply(id, seconds) {
	const re = path.join(P.inbox, `re-${id}.json`);
	const ackFile = path.join(P.inbox, `ack-${id}.json`);
	const end = Date.now() + seconds * 1000;
	let ack = null;
	for (;;) {
		if (fs.existsSync(re)) {
			const r = readJson(re);
			if (r) {
				fs.mkdirSync(P.inboxRead, { recursive: true });
				const dst = path.join(P.inboxRead, `re-${id}.json`);
				try {
					fs.renameSync(re, dst);
				} catch {
					// 挪不走也照样返回
				}
				fs.rmSync(ackFile, { force: true });
				return { reply: r, ack: ack ?? r.data?.tag ?? null, file: `.hive/inbox/read/re-${id}.json` };
			}
		}
		if (!ack && fs.existsSync(ackFile)) ack = readJson(ackFile);
		if (Date.now() >= end) return { reply: null, ack, file: null };
		await sleep(POLL_MS);
	}
}

function ensureRunning(who) {
	const age = heartbeatAge();
	if (age <= STALE_MS) return;
	const when = Number.isFinite(age) ? `心跳停在 ${Math.round(age / 1000)} 秒前` : '没有心跳文件';
	throw new Exit(4, `调度器现在没在运行（${when}）。${who}已经留在发件箱，调度器启动后会自动处理；先做不依赖它的部分。`);
}

function checkRate(m) {
	if (m.role !== 'member') return;
	if (sentRecently() >= RATE_PER_10MIN) throw new Exit(3, `10 分钟内已经发了 ${RATE_PER_10MIN} 封，这封没发。先停一停，过几分钟再发（要说的事攒成一封）`);
}

// 发一封、等回执、按回执代码给退出码
async function sendAndWait(m, cmd, args, body, note, { wait, what, onTimeout }) {
	checkRate(m);
	const id = send(cmd, args, body, note);
	ensureRunning(what);
	const r = await waitReply(id, wait);
	if (!r.reply) {
		if (onTimeout) return onTimeout(r.ack, id);
		throw new Exit(2, `调度器 ${wait} 秒内没给回执，${what}留在发件箱，会自动处理；结果会进收件箱（运行 inbox 看）。`);
	}
	return finish(r.reply, r.file);
}

function finish(reply, file) {
	const code = reply.ok ? EXIT_BY_CODE[reply.code] ?? 0 : EXIT_BY_CODE[reply.code] ?? 3;
	const exit = reply.data?.timedOut ? 2 : code;
	return { exit, text: `${reply.text ?? ''}${file ? `\n（看不清可以直接读 ${file}）` : ''}` };
}

// ---------- 读快照的命令 ----------

function staleNote() {
	const age = heartbeatAge();
	return age > STALE_MS ? '\n注意：调度器现在没在运行，上面是它停下前的情况。' : '';
}

function unread() {
	try {
		return fs.readdirSync(P.inbox).filter((x) => /^(n|re)-.*\.json$/.test(x)).length;
	} catch {
		return 0;
	}
}

function cmdTasks() {
	const s = readJson(path.join(P.state, 'tasks.json'));
	if (!s) return { exit: 0, text: `还没有你的任务快照（调度器还没写出来）。过几秒再运行 tasks。${staleNote()}` };
	const lines = [];
	const cur = s.current;
	lines.push(`你是 ${s.me?.label ?? '?'}。${cur ? `【正在做】#${cur.id}「${cur.title}」（${cur.statusLabel}，第 ${cur.attempts}/${cur.maxAttempts} 轮）` : '【现在没有活】'}`);
	if (cur) {
		lines.push(`允许改：${cur.allow?.length ? cur.allow.join('、') : '（没写）'}`);
		if (cur.readonly?.length) lines.push(`只读参考：${cur.readonly.join('、')}`);
		if (cur.spec) lines.push(`说明：${cur.spec}`);
	}
	lines.push(`我的认领：${s.claims?.length ? s.claims.join('、') : '没有'}`);
	if (s.next?.length) {
		lines.push('后面排着：');
		for (const t of s.next) lines.push(`  #${t.id}「${t.title}」${t.waitFor?.length ? `（等 ${t.waitFor.map((d) => `#${d}`).join('、')} 合进去后开始）` : ''}`);
	} else lines.push('后面排着：没有');
	if (s.anyFree) lines.push(`任务池里还有 ${s.anyFree} 件“谁有空谁做”的活你也能接（做完手上的，调度器会派过来）`);
	if (s.done?.length) lines.push(`你最近做完（已合进工作组分支）：${s.done.map((t) => `#${t.id}「${t.title}」`).join('、')}`);
	if (s.pool) lines.push(`任务池：共 ${s.pool.total} 件，在做 ${s.pool.running}，排队 ${s.pool.waiting}，已结束 ${s.pool.done}`);
	if (s.quota?.line) lines.push(`额度：${s.quota.line}`);
	lines.push(`收件箱：${unread()} 条未读${unread() ? '（运行 inbox 看）' : ''}`);
	return { exit: 0, text: lines.join('\n') + staleNote() };
}

function cmdTeam() {
	const s = readJson(path.join(P.state, 'team.json'));
	if (!s) return { exit: 0, text: `还没有全组快照（调度器还没写出来）。过几秒再运行 team。${staleNote()}` };
	const lines = [`工作组 #${s.team}「${s.title}」，${s.seats?.length ?? 0} 个座位：`];
	for (const x of s.seats ?? []) {
		const task = x.task ? `#${x.task.id}「${x.task.title}」（${x.task.statusLabel}）` : '没有活';
		const prog = x.progress ? `；最近进展：${x.progress}${x.progressAt ? `（${x.progressAt}）` : ''}` : '';
		const cl = x.claims?.length ? `；认领：${x.claims.join('、')}` : '';
		lines.push(`  ${x.label}：${x.stateLabel}，${task}${prog}${cl}`);
	}
	if (s.recent?.length) {
		lines.push('最近的动态：');
		for (const r of s.recent) lines.push(`  ${r.at} ${r.text}`);
	}
	lines.push('要改别人认领的文件，先 say 商量或 ask 组长。');
	return { exit: 0, text: lines.join('\n') + staleNote() };
}

function cmdQuota() {
	const s = readJson(path.join(P.state, 'me.json'));
	if (!s?.quota) return { exit: 0, text: `还不知道你的额度情况（调度器还没写出来，或这家查不到）。${staleNote()}` };
	return { exit: 0, text: `额度：${s.quota.line}${staleNote()}` };
}

function hhmm(iso) {
	const d = new Date(iso);
	return Number.isNaN(d.getTime()) ? '' : `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function showItem(name, x) {
	if (!x) return `【看不懂的文件】${name}`;
	if (name.startsWith('re-')) return `【回执】${x.text ?? ''}`;
	return `【${x.from ?? '调度器'} ${hhmm(x.at)}】${x.text ?? x.plain ?? ''}`;
}

function cmdInbox(flags) {
	fs.mkdirSync(P.inboxRead, { recursive: true });
	const names = fs
		.readdirSync(P.inbox)
		.filter((x) => /^(n|re)-.*\.json$/.test(x))
		.map((x) => ({ x, t: fs.statSync(path.join(P.inbox, x)).mtimeMs }))
		.sort((a, b) => a.t - b.t || a.x.localeCompare(b.x))
		.map((a) => a.x);
	const lines = [];
	if (flags.all) {
		const old = fs
			.readdirSync(P.inboxRead)
			.filter((x) => /^(n|re)-.*\.json$/.test(x))
			.map((x) => ({ x, t: fs.statSync(path.join(P.inboxRead, x)).mtimeMs }))
			.sort((a, b) => a.t - b.t || a.x.localeCompare(b.x))
			.slice(-30);
		if (old.length) {
			lines.push(`看过的（最近 ${old.length} 条）：`);
			for (const o of old) lines.push(showItem(o.x, readJson(path.join(P.inboxRead, o.x))));
			lines.push('');
		}
	}
	if (!names.length) {
		lines.push('没有新消息。');
		return { exit: 0, text: lines.join('\n') + staleNote() };
	}
	lines.unshift(`有 ${names.length} 条新消息：`);
	for (const x of names) {
		const full = path.join(P.inbox, x);
		lines.push(showItem(x, readJson(full)));
		try {
			fs.renameSync(full, path.join(P.inboxRead, x));
		} catch {
			// 挪不走下次还会显示，不会丢
		}
	}
	return { exit: 0, text: lines.join('\n') + staleNote() };
}

// ---------- 发信的命令 ----------

async function cmdSay(m, pos, flags) {
	const b = bodyOf(flags, pos, { required: true, what: '要说的话' });
	const args = {};
	if (flags.progress) args.progress = true;
	if (flags.propose) args.propose = true;
	if (typeof flags.to === 'string') args.to = flags.to;
	const r = await sendAndWait(m, 'say', args, b.text, b.note, {
		wait: 10,
		what: '这条消息',
		onTimeout: () => ({ exit: 0, text: '已放进发件箱，调度器暂时没收，会自动处理（不用重发）。' }),
	});
	archiveDraft(b.full);
	return r;
}

async function cmdAsk(m, pos, flags) {
	const b = bodyOf(flags, pos, { required: true, what: '问题' });
	const max = Number(m.askWaitSec) > 0 ? Number(m.askWaitSec) : 170;
	const wait = flags.wait !== undefined ? Math.max(1, Math.min(max, Number(flags.wait) || max)) : max;
	const args = { wait };
	if (typeof flags.about === 'string') args.about = list(flags.about);
	const started = Date.now();
	const r = await sendAndWait(m, 'ask', args, b.text, b.note, {
		wait,
		what: '这个问题',
		onTimeout: (ack) => {
			const tag = ack?.tag ? `（问题编号 ${ack.tag}）` : '（调度器还没给编号，问题留在发件箱）';
			return { exit: 2, text: `组长 ${wait} 秒内没回。先做不依赖这个答案的部分；回复到了会进收件箱${tag}。运行 inbox 看。` };
		},
	});
	archiveDraft(b.full);
	// 回复里没写等了多久就补一句（组长的回复正文由调度器写，第 2b 步起带“等了 N 秒”）
	if (r.exit === 0 && !r.text.includes('等了')) r.text = `${r.text}\n（等了 ${Math.round((Date.now() - started) / 1000)} 秒）`;
	return r;
}

async function cmdClaim(m, pos, flags) {
	if (!pos.length) throw new Exit(1, '要写认领哪些文件，例如：node .hive/hive.mjs claim src/a.ts src/b.ts');
	const args = { paths: pos };
	if (typeof flags.why === 'string') args.why = flags.why;
	const wait = Number(m.claimWaitSec) > 0 ? Number(m.claimWaitSec) : 15;
	return sendAndWait(m, 'claim', args, null, null, { wait, what: '这次认领' });
}

async function cmdRelease(m, pos, flags) {
	if (!pos.length && !flags.all) throw new Exit(1, '要写放手哪些文件，或者 release --all');
	return sendAndWait(m, 'release', flags.all ? { all: true } : { paths: pos }, null, null, { wait: 10, what: '这次放手' });
}

async function cmdRequest(m, pos, flags) {
	const kind = typeof flags.kind === 'string' ? flags.kind.toLowerCase() : '';
	if (!REQUEST_KINDS.includes(kind)) throw new Exit(1, `--kind 只能写 ${REQUEST_KINDS.join(' / ')}`);
	const b = bodyOf(flags, pos, { required: true, what: '理由' });
	const max = Number(m.askWaitSec) > 0 ? Number(m.askWaitSec) : 170;
	const wait = flags.wait !== undefined ? Math.max(1, Math.min(max, Number(flags.wait) || max)) : max;
	const args = { kind, wait };
	if (typeof flags.paths === 'string') args.paths = list(flags.paths);
	if (typeof flags.package === 'string') args.package = flags.package;
	// 安装 / 下载：批准后调度器原样替你运行这一条命令；装命令行工具加 --target tools（装进共用工具文件夹）
	if (typeof flags.cmd === 'string') args.cmd = flags.cmd;
	if (typeof flags.target === 'string') args.target = flags.target.toLowerCase() === 'tools' ? 'tools' : 'project';
	const r = await sendAndWait(m, 'request', args, b.text, b.note, {
		wait,
		what: '这个申请',
		onTimeout: (ack) => {
			const tag = ack?.tag ? `（申请编号 ${ack.tag}）` : '（调度器还没给编号，申请留在发件箱）';
			return { exit: 2, text: `${wait} 秒内还没批下来。先做别的；结果会进收件箱${tag}。运行 inbox 看。` };
		},
	});
	archiveDraft(b.full);
	return r;
}

async function cmdHandoff(m, pos, flags) {
	const f = typeof flags.file === 'string' ? flags : { ...flags, file: path.relative(process.cwd(), path.join(HIVE, 'handoff.txt')) };
	const b = bodyOf(f, pos, { required: true, what: '交接内容' });
	return sendAndWait(m, 'handoff', {}, b.text, b.note, { wait: 15, what: '交接' });
}

// 组长命令：原样转给调度器，只等“收下了”（这个版本的调度器还没接上的会回“不支持”）
async function cmdLeader(m, cmd, pos, flags) {
	const args = { pos };
	for (const [k, v] of Object.entries(flags)) if (k !== 'file') args[k] = v;
	let body = null;
	let note = null;
	let full = null;
	if (typeof flags.file === 'string') ({ text: body, note, full } = readBodyFile(flags.file));
	const r = await sendAndWait(m, cmd, args, body, note, { wait: 15, what: '这条命令' });
	archiveDraft(full);
	return r;
}

function help(m) {
	const lines = [
		`工作组工具（版本 ${HIVE_VERSION}）。在当前目录运行 node .hive/hive.mjs <命令>：`,
		'  tasks                              看你现在做什么、后面排着什么',
		'  team                               看别人在做什么、认领了哪些文件',
		'  inbox [--all]                      看新消息（组长的回复、改需求、通知）',
		'  claim <文件或通配…> [--why 文字]   改文件前先认领',
		'  release <文件…> | --all            放手',
		'  say --progress "一句话"            报进展',
		'  say [--to leader|all|<座位号>] "话"   说一句（长的用 --file）',
		'  say --propose --file 文件          提议加活',
		'  ask --file 文件 [--about a,b] [--wait 秒]   问组长（会等一会儿）',
		`  request --kind ${REQUEST_KINDS.join('|')} [--paths a,b] [--package 名@版本] [--cmd "要运行的命令" [--target tools]] --file 理由   申请权限（批复在收件箱里）`,
		'  quota                              看自己的额度够不够',
		'  handoff [--file 文件]              交接（默认读 .hive/handoff.txt）',
		'长正文先写进 .hive/drafts/ 里的文件，再用 --file 引用；命令里不要写 ; & | < > 这类符号。',
		'不要用 (Get-Content 文件)、$(cat 文件)、(type 文件) 或读出来的变量当参数（Windows PowerShell 不加 -Encoding UTF8 会把中文读成乱码，调度器会拒收）：长文本先写文件，再 --file 文件。',
		'退出码：0 成功；1 写法不对；2 等超时 / 已转交（先做别的）；3 被拒 / 冲突；4 调度器没在运行；5 没发出去（过一会儿原样再发）。',
	];
	if (m?.role === 'leader') {
		lines.push(
			`组长命令：${LEADER_CMDS.join('、')}（组长的 handoff 是收尾交接，只在收尾时用）：`,
			'  answer --file 回答.md              回答问题：文件里每段用 “## Q12” 开头；只答一个可以 answer Q12 --file 文件',
			'  decide R7 批准 | decide R7 拒绝 理由   批 / 拒 1 级申请（2 级的要用户批，你批了不算）',
			'  add --file 活.json                往任务池加活（JSON 数组，每件写 title、spec、allow，可选 to、depends_on）',
			'  assign <任务号> [<座位号>] [--first]   把任务池里的活派给某个座位 / 改派；合并冲突、停下的活、额度用完停下的活派人接着做（不写座位 = 原来的人）',
			'  change <任务号> --file 新说明.md  改说明（没开工直接换；在做的推给做的人）',
			'  stop <任务号> --file 新说明.md    叫停正在跑的这一轮，同一会话按新说明返工（不带说明 = 取消）',
			'  cancel <任务号> [--why 原因]      取消（隔间里的改动另存成分支，不丢）',
			'  rule <路径> <座位号>              认领改判：这个路径归谁',
			'  diff <座位号> | diff main | diff #<任务号>   组员现在的改动 / 工作组分支相对主干 / 某件活改了什么，写到 .hive/state/diff-*.patch',
			'  member <座位号> --model M --effort E | member stop <座位号> [--to <座位号>] | member start <座位号> | member renew <座位号>',
			'  member add dsh[:模型[:强度]]       加一个座位（不能超过建组时定的人数上限；新座位第一次派活时自动建隔间）',
			'  merge-main --file 说明.md         把工作组分支合进项目主干（先复检、打包备份、打标签，没过不动主干）',
			'  remerge <任务号>                  合进工作组分支时 git 出错停下的活：只重新合一次，不跑 AI',
			'  wrap                               没有新活了：不再派新活，等手上的做完',
			'  handoff --file .hive/drafts/交接.md   收尾时交交接（调度器会叫你写；不交就由调度器按记录整理一份）',
			'  notify "话"                        给用户发通知（不用回复，不打断任何人）；长的用 notify --file 文件',
			'  tell <座位号>|all "话"            给组员发消息（长的用 --file）',
			'  status                             看全组概况',
			'  audit                              看组员还没处理的越界 / 暂停记录（全文写到 .hive/state/audit.md）',
			'  audit ok A12 A13 --why "理由"     越界记录看过了、是正常工作需要（也可以写 A12-A14、T活号如 T40；别写 #40）',
			'  audit bad A13 --why "哪里不对"    越界记录不正常（会告诉用户；后续用 stop / cancel 处理）',
			'  audit allow A12 --why "理由"      放行组员被暂停的命令（同一会话接着做，只管这一次；只有用户能放行的那几类不行）',
			'  audit deny A12 --why "理由" [--cancel]   不放行：让它换个做法接着做；加 --cancel 直接取消这件活',
			'  audit ask A12 --why "理由"        拿不准：转给用户在面板上定',
		);
	}
	return { exit: 0, text: lines.join('\n') };
}

// ---------- 入口 ----------

export async function main(argv) {
	const [rawCmd, ...rest] = argv;
	const cmd = (rawCmd ?? 'help').toLowerCase();
	if (cmd === 'help' || cmd === '--help' || cmd === '-h') return help(readJson(P.me));
	const m = me();
	const { pos, flags } = parseArgs(rest);
	// 第 5c 步（冒烟 K12）：命令后面的文字（参数、开关的值）像乱码就不发（--file 的内容在读文件时另查）
	const words = [...pos, ...Object.entries(flags).filter(([k, v]) => k !== 'file' && typeof v === 'string').map(([, v]) => v)];
	if (words.some(looksGarbled) || looksGarbled(words.join(' '))) throw new Exit(1, garbledArgs(cmd));
	switch (cmd) {
		case 'tasks':
			return cmdTasks();
		case 'team':
			return cmdTeam();
		case 'inbox':
			return cmdInbox(flags);
		case 'quota':
			return cmdQuota();
		case 'say':
			return cmdSay(m, pos, flags);
		case 'ask':
			return cmdAsk(m, pos, flags);
		case 'claim':
			return cmdClaim(m, pos, flags);
		case 'release':
			return cmdRelease(m, pos, flags);
		case 'request':
			return cmdRequest(m, pos, flags);
		case 'handoff':
			if (m.role === 'leader') return cmdLeader(m, cmd, pos, flags);
			return cmdHandoff(m, pos, flags);
		default:
			if (LEADER_CMDS.includes(cmd)) return cmdLeader(m, cmd, pos, flags);
			throw new Exit(1, `不认识的命令 ${cmd}。运行 node .hive/hive.mjs help 看能用的命令`);
	}
}

// 是不是被直接运行（而不是被测试 import）。不能只比路径字符串：经过目录联接 / 符号链接运行时，
// Node 会把主模块解析成真实路径，两边对不上，以前会什么都不做、退出码 0（信没发，组员却以为发了）
function isMainModule() {
	if (typeof import.meta.main === 'boolean') return import.meta.main;
	if (!process.argv[1]) return false;
	try {
		const a = fs.realpathSync.native(path.resolve(process.argv[1]));
		const b = fs.realpathSync.native(fileURLToPath(import.meta.url));
		return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
	} catch {
		return false;
	}
}
const isMain = isMainModule();
if (isMain) {
	main(process.argv.slice(2)).then(
		(r) => {
			out(r.text);
			process.exitCode = r.exit;
		},
		(e) => {
			if (e instanceof Exit) {
				out(e.message);
				process.exitCode = e.code;
			} else {
				out(`工作组工具出错了：${e instanceof Error ? e.message : String(e)}`);
				process.exitCode = 1;
			}
		},
	);
}
