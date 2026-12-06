// 面板口令加固（第 2b 步挑错 S9，第 4 步做）。
// 以前：首页网页里直接写着口令，本机任何程序 GET 一下首页就能拿到，再不带 Origin 头 POST 就能替你批申请。
// 现在：
// - 首页不再带口令。打开面板的一方（托盘“打开面板”、dispatch app、桌面快捷方式，都走 cli.ts 的 app）先拿一个
//   一次性代码（2 分钟内有效、用一次就作废），用 http://127.0.0.1:端口/?code=… 打开；服务器把它换成
//   HttpOnly + SameSite=Strict 的 cookie（网页脚本读不到、别的网站带不上），再跳回不带代码的首页。
// - 拿一次性代码要证明“我是启动面板的那一方”：调度器启动时生成一把“开面板钥匙”，写进工作目录的 secrets 文件夹；
//   在别的进程里运行的 app 读它来要代码。托盘本来就从环境变量拿到运行口令，照旧能用。
//   注意（第 4 步挑错，说法更正）：secrets 不是“AI 读不到”，而是受保护目录——派出去的 AI 命令里出现这个目录、
//   钥匙文件名、要代码的地址，审计会当场终止那一轮（audit.ts 的 SENSITIVE_MARKERS），但这是事后检查，不是隔离。
//   同一个 Windows 用户下的普通程序都能读到它。比以前“GET 首页就拿到口令”门槛高，但不是绝对安全。
// - 登录记录（cookie 的哈希）存在数据库里：调度器重启后已经开着的面板窗口不用重新打开。
// - 所有写操作：带了 Origin 就必须是本机面板的地址；没带 Origin（不是浏览器发的）就必须带运行口令头，光有 cookie 不行。
import crypto from 'node:crypto';
import fs from 'node:fs';
import type http from 'node:http';
import path from 'node:path';
import type { Config } from './config.ts';
import { workPaths } from './config.ts';
import type { Store } from './db.ts';

// 一次性代码的有效期；登录记录多久没用就作废
export const CODE_TTL_MS = 2 * 60_000;
export const SESSION_IDLE_MS = 14 * 24 * 60 * 60_000;
// 开面板钥匙的请求头
export const LAUNCH_HEADER = 'x-dispatcher-launch';

const sha = (s: string): string => crypto.createHash('sha256').update(s).digest('hex');
const rand = (n = 24): string => crypto.randomBytes(n).toString('hex');

// cookie 名字带端口：正式面板（7788）和开发副本（779x）开在同一个浏览器里时互不覆盖
export const cookieName = (port: number): string => `dispatcher_s_${port}`;

export function launchKeyFile(cfg: Config): string {
	return path.join(workPaths(cfg).secrets, 'panel-launch.key');
}

// 调度器启动时调用：每次启动换一把新钥匙（旧的立刻失效）。写不进去（文件只读、被杀毒 / 备份软件占着）会抛错，
// 启动时用下面的 tryWriteLaunchKey
export function writeLaunchKey(cfg: Config): string {
	const key = rand();
	const file = launchKeyFile(cfg);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	// 先删旧的再写（旧文件被设成只读也能换掉）
	fs.rmSync(file, { force: true });
	fs.writeFileSync(file, key, { encoding: 'utf8', mode: 0o600 });
	return key;
}

// 启动调度器用（第 4 步挑错：以前钥匙写不进去整个调度器就起不来，用 app 启动时窗口是隐藏的，只会“双击没反应”）。
// 写不进去：记一条日志，钥匙只放在内存里——托盘带运行口令打开面板照样能用；只靠钥匙文件的打开方式会打开“没登录”页，
// 页面上会提示从托盘打开
export function tryWriteLaunchKey(cfg: Config, log: (msg: string) => void): string {
	try {
		return writeLaunchKey(cfg);
	} catch (e) {
		log(`写开面板钥匙失败（${e instanceof Error ? e.message : String(e)}），这次只能从托盘图标“打开面板”`);
		return rand();
	}
}

export function readLaunchKey(cfg: Config): string | null {
	try {
		const k = fs.readFileSync(launchKeyFile(cfg), 'utf8').trim();
		return /^[0-9a-f]{16,128}$/.test(k) ? k : null;
	} catch {
		return null;
	}
}

// 读请求里的 cookie（只取我们这一个）
export function readCookie(req: http.IncomingMessage, name: string): string | null {
	const raw = String(req.headers.cookie ?? '');
	for (const part of raw.split(';')) {
		const i = part.indexOf('=');
		if (i < 0) continue;
		if (part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
	}
	return null;
}

// 字符串比较不泄露“前几位对不对”的时间差
export function sameSecret(a: unknown, b: string | null | undefined): boolean {
	if (typeof a !== 'string' || !b) return false;
	const x = Buffer.from(a);
	const y = Buffer.from(b);
	return x.length === y.length && crypto.timingSafeEqual(x, y);
}

export class PanelAuth {
	store: Store;
	// 一次性代码 → 过期时间（只在内存里：调度器重启后没用掉的代码作废，没关系，再开一次面板就有新的）
	codes = new Map<string, number>();
	now: () => number;
	// 同一个登录记录多久才写一次“最近用过”（不用每 3 秒写一次库）
	touched = new Map<string, number>();

	constructor(store: Store, now: () => number = Date.now) {
		this.store = store;
		this.now = now;
		store.db.exec('create table if not exists panel_sessions (hash text primary key, created_at text not null, seen_at text not null)');
	}

	issueCode(): string {
		const now = this.now();
		for (const [c, exp] of this.codes) if (exp <= now) this.codes.delete(c);
		// 防止被刷：最多同时留 20 个没用掉的
		while (this.codes.size >= 20) this.codes.delete(this.codes.keys().next().value as string);
		const code = rand(16);
		this.codes.set(code, now + CODE_TTL_MS);
		return code;
	}

	// 一次性代码换登录记录：成功返回要放进 cookie 的值；代码不对 / 过期 / 用过返回 null
	redeem(code: string | null): string | null {
		if (!code) return null;
		const exp = this.codes.get(code);
		this.codes.delete(code);
		if (!exp || exp <= this.now()) return null;
		const session = rand(32);
		const at = new Date(this.now()).toISOString();
		this.store.db.prepare('insert into panel_sessions (hash, created_at, seen_at) values (?, ?, ?)').run(sha(session), at, at);
		// 顺手清掉很久没用的
		this.store.db.prepare('delete from panel_sessions where seen_at < ?').run(new Date(this.now() - SESSION_IDLE_MS).toISOString());
		return session;
	}

	valid(session: string | null): boolean {
		if (!session || !/^[0-9a-f]{64}$/.test(session)) return false;
		const h = sha(session);
		const row = this.store.db.prepare('select seen_at from panel_sessions where hash = ?').get(h) as { seen_at: string } | undefined;
		if (!row) return false;
		const now = this.now();
		if (Date.parse(row.seen_at) < now - SESSION_IDLE_MS) return false;
		if ((this.touched.get(h) ?? 0) < now - 60 * 60_000) {
			this.touched.set(h, now);
			this.store.db.prepare('update panel_sessions set seen_at = ? where hash = ?').run(new Date(now).toISOString(), h);
		}
		return true;
	}
}

// 清空全部登录记录（命令行 panel logout-all、托盘菜单“让所有面板窗口重新登录”）：已经开着的面板窗口下一次请求就要重新登录。
// 登录记录只在数据库里（valid() 每次都查库），所以正在运行的调度器不用重启就生效
export function logoutAllPanels(store: Store): number {
	store.db.exec('create table if not exists panel_sessions (hash text primary key, created_at text not null, seen_at text not null)');
	return Number(store.db.prepare('delete from panel_sessions').run().changes ?? 0);
}

// app（在另一个进程里）打开面板用的网址：先用运行口令（托盘启动 app 时环境变量里有）或开面板钥匙要一个一次性代码。
// 要不到（调度器太旧、钥匙文件不在）就只给首页地址，页面上会提示从托盘 / 快捷方式重新打开
export async function panelOpenUrl(cfg: Config, opts: { token?: string | null; launchKey?: string | null } = {}): Promise<string> {
	const base = `http://${cfg.dashboard.host}:${cfg.dashboard.port}/`;
	const tries: Record<string, string>[] = [];
	if (opts.token) tries.push({ 'x-dispatcher-token': opts.token });
	const key = opts.launchKey ?? readLaunchKey(cfg);
	if (key) tries.push({ [LAUNCH_HEADER]: key });
	for (const h of tries) {
		try {
			const r = await fetch(`${base}api/panel/code`, { method: 'POST', headers: { ...h, 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(3000) });
			if (!r.ok) continue;
			const code = (await r.json()) as { code?: unknown };
			if (typeof code.code === 'string' && /^[0-9a-f]{32}$/.test(code.code)) return `${base}?code=${code.code}`;
		} catch {
			// 换下一种
		}
	}
	return base;
}
