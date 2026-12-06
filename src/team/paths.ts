// 工作组用到的路径规则：蜂窝根目录检查、项目名清洗、认领路径规范化，以及 Windows 上写文件 / 改名的小工具
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Config } from '../config.ts';
import { CODE_ROOT, sensitiveDirs, teamOf } from '../config.ts';
import { isInside } from '../util.ts';

// ---------- 权限检查 ----------

// 当前用户对这个目录有没有“完全控制”并且会继承给子目录（DSH 沙盒开工时要给工作区加权限，没有完全控制会报 Win32 5）。
// 只读 icacls 的输出，不改任何东西。不是 Windows 时当作有
export function hasFullControl(dir: string): { ok: boolean; me: string; fix: string } {
	const me = `${process.env.USERDOMAIN ?? ''}\\${process.env.USERNAME ?? ''}`;
	const fix = `icacls "${dir}" /grant "${me}:(OI)(CI)F"`;
	if (process.platform !== 'win32') return { ok: true, me, fix };
	const r = spawnSync('icacls', [dir], { encoding: 'utf8', windowsHide: true });
	const lines = (r.stdout ?? '').toLowerCase().split('\n');
	const ok = r.status === 0 && lines.some((l) => l.includes(`${me.toLowerCase()}:`) && l.includes('(oi)(ci)') && l.includes('(f)'));
	return { ok, me, fix };
}

// 蜂窝根目录能不能用：不能在调度器自己的代码目录、凭据目录里面；在的话要对你有完全控制。
// 返回 { ok, msg }，msg 是给面板 / 检查页看的大白话。调度器启动、建工作组时都调用
export function checkHiveRoot(cfg: Config): { ok: boolean; msg: string } {
	const root = teamOf(cfg).root;
	if (!root || !path.isAbsolute(root)) return { ok: false, msg: `工作组的蜂窝根目录要写绝对路径（现在是“${root}”）` };
	// 反过来（代码目录在蜂窝根目录里，例如 G:\HiveWork\_dev\…）是允许的：组目录名不以 _ 开头，和它是兄弟、互不包含
	if (isInside(root, CODE_ROOT)) return { ok: false, msg: `蜂窝根目录 ${root} 就是或在调度器的代码目录里面，不行` };
	for (const s of sensitiveDirs(cfg)) {
		if (s === CODE_ROOT) continue;
		if (isInside(root, s)) return { ok: false, msg: `蜂窝根目录 ${root} 在受保护的目录 ${s} 里面，不行` };
	}
	if (!fs.existsSync(root)) return { ok: true, msg: `蜂窝根目录 ${root} 还不存在，建第一个工作组时会创建（建好后要确认你对它有“完全控制”）` };
	const fc = hasFullControl(root);
	return fc.ok
		? { ok: true, msg: `蜂窝根目录 ${root} 对你有完全控制权限（组员的 DSH 沙盒需要）` }
		: { ok: false, msg: `蜂窝根目录 ${root} 缺少你的“完全控制”权限，DeepSeek 组员将无法运行命令。请自己运行：${fc.fix}` };
}

// ---------- 名字 ----------

const DEVICE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;

// 组目录名用的项目名：去掉 Windows 不允许或容易出事的字符、结尾的点和空格；不以 _ 开头（_dev 之类留给人用）；
// 设备名（CON、NUL…）后面补一个 _；最长 40 字
export function cleanProjectName(name: string): string {
	// 最后一段是控制字符
	let s = String(name ?? '')
		.replace(/[<>:"/\\|?*()\u0000-\u001f]/g, '')
		.trim();
	s = s.replace(/^_+/, '').slice(0, 40).replace(/[. ]+$/, '');
	if (DEVICE.test(s)) s = `${s}_`;
	return s || 'project';
}

export const teamDirName = (project: string, teamId: number): string => `${cleanProjectName(project)}-${teamId}`;

// ---------- 认领路径 ----------

export type ClaimPath = { norm: string; show: string; isDir: boolean };

// 把组员写的认领路径整理成统一写法：相对隔间根目录、正斜杠；目录以 / 结尾；norm 是小写（Windows 不分大小写）。
// 不合法的直接报错（错误信息是给组员看的大白话）。可以是 glob（* ? **）
export function normClaimPath(cell: string, raw: string): ClaimPath {
	let s = String(raw ?? '').trim();
	s = s.replace(/^["']+|["']+$/g, '').trim();
	s = s.replace(/\\/g, '/');
	if (!s) throw new Error('路径是空的');
	if (s.includes('\0')) throw new Error('路径里有不该出现的字符');
	if (s.includes(':')) throw new Error(`“${s}”里有冒号：要写相对项目根目录的路径，不能带盘符，也不能用 a.txt:流 这种写法`);
	if (s.startsWith('/')) throw new Error(`“${s}”要写相对项目根目录的路径，不能以 / 开头`);
	while (s.startsWith('./')) s = s.slice(2);
	s = s.replace(/\/{2,}/g, '/');
	let isDir = s.endsWith('/');
	const segs = s.replace(/\/$/, '').split('/');
	if (!segs.length || segs.every((x) => !x)) throw new Error('路径是空的');
	for (const seg of segs) {
		if (seg === '..') throw new Error(`“${s}”用了 ..，不能跳出项目`);
		if (seg === '.' || seg === '') throw new Error(`“${s}”的写法不对`);
		if (seg.replace(/[. ]+$/, '') !== seg) throw new Error(`“${seg}”结尾是点或空格（Windows 会悄悄去掉，等于另一个文件），请写准确的名字`);
		if (DEVICE.test(seg)) throw new Error(`“${seg}”是 Windows 保留的设备名，不能当文件名`);
		if (/~\d/.test(seg)) throw new Error(`“${seg}”像是 8.3 短名（例如 PROGRA~1），请写完整的名字`);
	}
	const first = segs[0].toLowerCase();
	if (first === '.git' || first === '.hive') throw new Error(`${segs[0]} 是工具目录，不能认领`);
	// 已经存在的那一段路径：真实位置必须还在隔间里（挡目录联接 / 符号链接跳出去）
	const literal: string[] = [];
	for (const seg of segs) {
		if (/[*?]/.test(seg)) break;
		literal.push(seg);
	}
	const realCell = fs.existsSync(cell) ? fs.realpathSync.native(cell) : path.resolve(cell);
	let cur = path.resolve(cell);
	for (const seg of literal) {
		cur = path.join(cur, seg);
		if (!fs.existsSync(cur)) break;
		const real = fs.realpathSync.native(cur);
		if (!isInside(real, realCell)) throw new Error(`“${s}”经过了目录联接或链接，实际指向隔间外面，不能认领`);
	}
	if (literal.length === segs.length && !isDir) {
		const full = path.join(cell, ...segs);
		if (fs.existsSync(full) && fs.statSync(full).isDirectory()) isDir = true;
	}
	const show = segs.join('/') + (isDir ? '/' : '');
	return { norm: show.toLowerCase(), show, isDir };
}

// ---------- 文件小工具（Windows：杀毒软件、编辑器开着文件时改名会偶尔失败） ----------

const BUSY = new Set(['EPERM', 'EBUSY', 'EACCES']);
const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// 被占用时原地重试的间隔（毫秒）。架构 8.3 写的是 50/100/200/400/800，这里只用前三档（共约 0.35 秒）：
// 等待会卡住整个调度器（面板、别的任务），还不行就抛出，中转每秒扫一次，下次扫描接着试，不会丢信
export const RETRY_GAPS_MS = [50, 100, 200];

export const isBusy = (e: unknown): boolean => BUSY.has((e as NodeJS.ErrnoException)?.code ?? '');

function retry<T>(fn: () => T): T {
	for (let i = 0; ; i++) {
		try {
			return fn();
		} catch (e) {
			if (!isBusy(e) || i >= RETRY_GAPS_MS.length) throw e;
			pause(RETRY_GAPS_MS[i]);
		}
	}
}

// 这个路径是不是“链接”（目录联接 / 符号链接）。组员能在自己隔间里把 .hive 下的文件夹换成联接，
// 中转如果跟着走，就会到隔间外面去读、搬、写文件，所以 .hive 里的东西一律只认真文件夹 / 真文件
export function isLink(p: string): boolean {
	try {
		return fs.lstatSync(p).isSymbolicLink();
	} catch {
		return false;
	}
}

// 确保 dir 是一个真文件夹：是链接就只删掉链接本身（不碰它指向的地方），是文件就删掉，然后建文件夹
export function ensureRealDir(dir: string): void {
	let st: fs.Stats | null = null;
	try {
		st = fs.lstatSync(dir);
	} catch {
		st = null;
	}
	if (st && (st.isSymbolicLink() || !st.isDirectory())) retry(() => fs.unlinkSync(dir));
	fs.mkdirSync(dir, { recursive: true });
}

// 原子写：先写同目录下的 .part 临时文件，再一步改名（NTFS 同目录改名是原子的，别人看不到写了一半的文件）。
// 改名是替换“目录里的这一项”，目标原来是链接 / 硬链接时也不会写进它指向的文件
export function atomicWrite(file: string, content: string | Buffer): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.part`;
	fs.rmSync(tmp, { force: true });
	retry(() => (typeof content === 'string' ? fs.writeFileSync(tmp, content, 'utf8') : fs.writeFileSync(tmp, content)));
	try {
		retry(() => fs.renameSync(tmp, file));
	} catch (e) {
		fs.rmSync(tmp, { force: true });
		throw e;
	}
}

// 把文件挪进某个文件夹（同名已存在就覆盖）
export function moveInto(file: string, dir: string, name = path.basename(file)): string {
	fs.mkdirSync(dir, { recursive: true });
	const dst = path.join(dir, name);
	retry(() => fs.renameSync(file, dst));
	return dst;
}

export function appendWithRetry(file: string, text: string): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	retry(() => fs.appendFileSync(file, text, 'utf8'));
}
