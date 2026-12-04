// 运行锁：同一时间只让一个调度器处理队列。
// 原因：Runner.start() / run --once 一开始会把所有“运行中 / 验收中”的任务标成“被中断”，
// 第二个实例启动时会把第一个实例正在跑的任务搞乱；两个实例也可能同时领到同一类活。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

// once = run --once（跑完队列就退出）；app = 面板常驻（app / run）
export type LockMode = 'once' | 'app';
export type LockInfo = { pid: number; mode: LockMode; started: string };
export type LockResult = { ok: true; release: () => void } | { ok: false; holder: LockInfo };

export function lockFile(workRoot: string): string {
	return path.join(workRoot, 'runner.lock');
}

// 进程还在、而且是 node：Windows 会复用 PID，只看“这个编号有没有进程”会把过期锁误当成有效
export function pidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
	} catch (e) {
		// EPERM = 进程在，只是没权限发信号
		if ((e as NodeJS.ErrnoException).code !== 'EPERM') return false;
	}
	if (process.platform !== 'win32') return true;
	const r = spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true });
	// 查不了就当它还活着：宁可让人看一眼，也不抢锁
	if (r.status !== 0) return true;
	return /^"node(?:\.exe)?"/im.test(r.stdout ?? '');
}

function readHolder(file: string): LockInfo | null {
	try {
		const v = JSON.parse(fs.readFileSync(file, 'utf8')) as LockInfo;
		return Number.isInteger(v?.pid) ? v : null;
	} catch {
		return null;
	}
}

// 拿锁。锁文件在但持有者已经不在（崩溃、被强制结束）就当过期锁清掉再拿一次
export function tryLock(workRoot: string, mode: LockMode, opts: { alive?: (pid: number) => boolean; pid?: number } = {}): LockResult {
	const file = lockFile(workRoot);
	const alive = opts.alive ?? pidAlive;
	const me: LockInfo = { pid: opts.pid ?? process.pid, mode, started: new Date().toISOString() };
	fs.mkdirSync(workRoot, { recursive: true });
	for (let i = 0; i < 2; i++) {
		try {
			// wx：文件已存在就失败，两个进程同时拿也只有一个成功
			fs.writeFileSync(file, JSON.stringify(me), { flag: 'wx' });
			let released = false;
			const release = () => {
				if (released) return;
				released = true;
				// 只删自己的锁：万一被当成过期锁清掉、别人又拿到了，不能删别人的
				if (readHolder(file)?.pid === me.pid) fs.rmSync(file, { force: true });
			};
			return { ok: true, release };
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
		}
		const holder = readHolder(file);
		if (holder && holder.pid !== me.pid && alive(holder.pid)) return { ok: false, holder };
		// 内容读不出来：可能是别人刚建、还没写完，几秒内的不动它
		if (!holder) {
			const age = Date.now() - (fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0);
			if (age < 5000) return { ok: false, holder: { pid: 0, mode: 'once', started: '' } };
		}
		// 过期锁只清一次；第二次还失败就报占用
		if (i === 0) fs.rmSync(file, { force: true });
	}
	return { ok: false, holder: readHolder(file) ?? { pid: 0, mode: 'once', started: '' } };
}

export function describeHolder(h: LockInfo): string {
	const what = h.mode === 'app' ? '面板版调度器' : 'run --once';
	return `${what}（PID ${h.pid}${h.started ? `，${new Date(h.started).toLocaleString()} 开始` : ''}）`;
}
