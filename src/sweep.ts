// 中止一轮 AI 之后的“补扫”（第 5c 步，冒烟 K10）。
//
// 中止（取消、超时、审计叫停、调度器退出、组长 stop / cancel、预算叫停）时，jsonl.ts 用 taskkill /T /F 整树结束 AI 进程。
// 但整树结束有竞态：刚好在那一刻新起的子进程（实测：DSH 的沙盒外壳 “DeepSeek Harness.exe …runner.js --workspace <隔间>”）
// 不在 taskkill 列出的树里，父进程又被结束了，就成了孤儿，一直挂着、占着工作区文件夹（之后“清理文件夹”可能失败）。
//
// 这里补一次清扫：找命令行里带这一轮工作区路径的残留进程，结束掉。规则（都要满足）：
//   1. 程序名在下面的名单里（AI 相关）；
//   2. 命令行里带这个工作区的路径；
//   3. 是真正的孤儿：父进程已经不在了（或者父进程号已经被一个更晚起的进程重新用了）。
//      父进程还活着的一律不动——例如你在资源管理器里对隔间点“在此处打开 PowerShell 窗口”（父进程是 explorer）、
//      主会话的脚本在跑 git -C <隔间>（父进程是它的 shell）。孤儿起的子进程不单独挑，结束孤儿时 /T 一起带走；
//   4. 不是调度器自己、它的祖先，也不连着调度器（调度器自己正在跑的 git、别的活的 AI 都不是残留）；
//   5. 中止一轮后的清扫：进程是这一轮开工以后才起的（这一轮之前就开着的终端、工具一定不动）。“清理文件夹”前的那次没有“这一轮”，只看 1～4。
// 结束前再核对一次进程号对应的还是同一个进程（启动时间一致），防止查表之后它自己退出、进程号被别人拿去。
//
// 只在 Windows 上做（别的平台 killTree 按进程组结束，没有这个问题）。查进程用 PowerShell 的 Get-CimInstance（约 0.3～2 秒），
// 只在中止后跑一次；出错只记日志，不影响后面的流程。
import path from 'node:path';
import { run } from './util.ts';

// created：进程启动时间（毫秒时间戳；查不到是 0）
export type ProcRow = { pid: number; ppid: number; name: string; cmd: string | null; created?: number };

// AI 相关的程序名（小写）。AI 命令行自己、它们起的外壳 / 脚本解释器 / 搜索工具。
// 没有 git.exe：git 进程都很短，会自己做完退出；强制结束做到一半的 git 会留下 index.lock 把隔间的 git 锁住（挑错 正确性 4）。
// 孤儿外壳下面的 git 照样被 /T 一起带走（和中止时整树结束一样）
export const SWEEP_NAMES = new Set([
	'deepseek harness.exe',
	'dsh.exe',
	'node.exe',
	'bun.exe',
	'deno.exe',
	'python.exe',
	'python3.exe',
	'pythonw.exe',
	'uv.exe',
	'powershell.exe',
	'pwsh.exe',
	'cmd.exe',
	'bash.exe',
	'sh.exe',
	'codex.exe',
	'claude.exe',
	'agy.exe',
	'gemini.exe',
	'rg.exe',
	'pnpm.exe',
	'yarn.exe',
]);

// 比较路径用：小写、斜杠统一成反斜杠、连续的反斜杠并成一个（命令行里 JSON 转义过的路径是双反斜杠）
export function normCmdPath(s: string): string {
	return s.toLowerCase().replace(/\//g, '\\').replace(/\\{2,}/g, '\\');
}

// 路径前面紧挨着这些字符（或者在开头）才算路径的开头：防止 \\nas\share\… 被 C:\nas\share\… 认成（挑错 安全 5）
const LEFT = /[\s"'=(,;<>|&[]/;
// 路径没加引号时，后面紧跟着这些字符（或者到头了）才算“就是这个目录”：防止 …\#1-dsh 误认成 …\#10-dsh、task-1 误认成 task-12
const RIGHT = /[\\"'\s;,|<>)&]/;

// 命令行里有没有这个目录（或它里面的路径）。
// 路径前面是引号时，后面只认 \、同一个引号或到头：“#1-dsh - 副本”“#1-dsh (2)”这种复制出来的文件夹不算 #1-dsh（挑错 安全 5）
export function cmdHasDir(cmd: string, dir: string): boolean {
	const c = normCmdPath(cmd);
	const d = normCmdPath(dir).replace(/\\+$/, '');
	if (!d) return false;
	for (let i = c.indexOf(d); i >= 0; i = c.indexOf(d, i + 1)) {
		const prev = i > 0 ? c[i - 1] : undefined;
		if (prev !== undefined && !LEFT.test(prev)) continue;
		const next = c[i + d.length];
		if (next === undefined || next === '\\') return true;
		if (prev === '"' || prev === "'") {
			if (next === prev) return true;
			continue;
		}
		if (RIGHT.test(next)) return true;
	}
	return false;
}

// 能拿来清扫的目录：绝对路径、不是盘符根目录、至少两层（C:\a\b）。工作区路径记错成 G:\ 之类时宁可不扫
export function sweepableDir(dir: string): boolean {
	if (!dir || !path.isAbsolute(dir)) return false;
	const full = path.resolve(dir);
	const rest = full.slice(path.parse(full).root.length).split(/[\\/]+/).filter(Boolean);
	return rest.length >= 2;
}

// since：只挑这个时间以后起的进程（毫秒时间戳；中止一轮后的清扫传这一轮开工的时间）。两边的钟是同一台机器的，留 5 秒余量
export type SweepOpts = { since?: number | null };
const SINCE_SLACK_MS = 5000;

// 纯函数：从进程表里挑出要结束的残留（只挑“根”：孤儿的子进程靠 taskkill /T 一起带走）。测试直接喂假的进程表
export function pickStrays(rows: ProcRow[], dirs: string[], selfPid: number = process.pid, opts: SweepOpts = {}): ProcRow[] {
	const targets = dirs.filter(sweepableDir);
	if (!targets.length) return [];
	const byPid = new Map<number, ProcRow>();
	for (const r of rows) if (r.pid) byPid.set(r.pid, r);
	// 真正的父进程：表里有这个号、而且不比它晚起（晚起的 = 原来的父进程已经退出，号被别人重新用了）
	const parentOf = (r: ProcRow): ProcRow | null => {
		const p = byPid.get(r.ppid);
		if (!p || p.pid === r.pid) return null;
		if (p.created && r.created && p.created > r.created) return null;
		return p;
	};
	// 调度器自己和祖先
	const keep = new Set<number>([selfPid]);
	const me = byPid.get(selfPid);
	for (let p = me ? parentOf(me) : null, n = 0; p && n < 64 && !keep.has(p.pid); p = parentOf(p), n++) keep.add(p.pid);
	// 往上能连回调度器的（调度器的子孙）
	const linkedToSelf = (r: ProcRow): boolean => {
		const seen = new Set<number>();
		for (let p = parentOf(r); p && !seen.has(p.pid) && seen.size < 64; p = parentOf(p)) {
			if (p.pid === selfPid) return true;
			seen.add(p.pid);
		}
		return false;
	};
	const since = opts.since ?? null;
	const candidate = (r: ProcRow): boolean => {
		if (!r.pid || keep.has(r.pid)) return false;
		if (!SWEEP_NAMES.has(r.name.toLowerCase())) return false;
		if (!r.cmd || !targets.some((d) => cmdHasDir(r.cmd!, d))) return false;
		// 这一轮开工以前就有的进程不动（查不到启动时间的也不动）
		if (since != null && !(r.created && r.created >= since - SINCE_SLACK_MS)) return false;
		return true;
	};
	// 只挑孤儿：父进程已经不在了。父进程还活着的（不管是不是名单里的、是不是调度器的）一律不动
	return rows.filter((r) => candidate(r) && !parentOf(r) && !linkedToSelf(r));
}

// 只列名单里程序的命令行（别的进程只要进程号、父进程号和启动时间，用来找祖先 / 子孙 / 认孤儿）。名单走环境变量，不拼进命令行
const LIST_PS = `$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$names = @($env:DISPATCHER_SWEEP_NAMES -split '\\|')
$rows = @(Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, Name, CommandLine, CreationDate | ForEach-Object {
	$n = [string]$_.Name
	$c = $null
	if ($names -contains $n.ToLowerInvariant()) { $c = $_.CommandLine }
	$t = 0
	if ($_.CreationDate) { $t = ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }
	[pscustomobject]@{ pid = [int]$_.ProcessId; ppid = [int]$_.ParentProcessId; name = $n; cmd = $c; created = [long]$t }
})
ConvertTo-Json -InputObject $rows -Compress -Depth 2`;

// 结束前逐个核对：同一个进程号、启动时间也一样才结束（查表之后它自己退出、号被别的进程拿去的，不碰；挑错 安全 3）。
// 每行输出“进程号 结果”：结果是 taskkill 的退出码，或者 gone（已经不在 / 换人了）
const KILL_PS = `$ErrorActionPreference = 'Continue'
foreach ($item in @($env:DISPATCHER_SWEEP_KILL -split '\\|')) {
	if (-not $item) { continue }
	$pair = $item -split ':'
	$id = [int]$pair[0]
	$want = [long]$pair[1]
	$p = Get-CimInstance Win32_Process -Filter "ProcessId = $id" -Property ProcessId, CreationDate
	$t = 0
	if ($p -and $p.CreationDate) { $t = ([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds() }
	if (-not $p -or $t -ne $want) { "$id gone"; continue }
	& taskkill.exe /PID $id /T /F *> $null
	"$id $LASTEXITCODE"
}`;

const ps = (script: string, env: Record<string, string>, timeoutMs: number) =>
	run('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
		env: { ...process.env, ...env },
		timeoutMs,
		maxOutputChars: 20_000_000,
		keepHead: true,
	});

// 查进程表最多等 10 秒（WMI 坏了 / 很忙时 Get-CimInstance 可能一直不返回；挑错 安全 10）
const LIST_TIMEOUT_MS = 10_000;

export async function listProcs(): Promise<ProcRow[]> {
	const r = await ps(LIST_PS, { DISPATCHER_SWEEP_NAMES: [...SWEEP_NAMES].join('|') }, LIST_TIMEOUT_MS);
	if (r.code !== 0) throw new Error(`查进程失败（退出码 ${r.code}）：${(r.stderr || r.stdout).slice(0, 300)}`);
	const raw = JSON.parse(r.stdout.replace(/^\uFEFF/, '').trim() || '[]') as unknown;
	const list = Array.isArray(raw) ? raw : [raw];
	return list
		.filter((x): x is Record<string, unknown> => Boolean(x) && typeof x === 'object')
		.map((x) => ({ pid: Number(x.pid) || 0, ppid: Number(x.ppid) || 0, name: String(x.name ?? ''), cmd: typeof x.cmd === 'string' ? x.cmd : null, created: Number(x.created) || 0 }));
}

// killed：结束了的；gone：核对时已经自己退出了（不算“结束了”）；failed：没结束掉的（例如拒绝访问），写明原因
export type SweepResult = { killed: ProcRow[]; gone?: ProcRow[]; failed?: { proc: ProcRow; why: string }[]; error: string | null };
// 测试可以换成假的（或者 false = 不扫）
export type SweepFn = (dirs: string[], opts?: SweepOpts) => Promise<SweepResult>;

// 查进程失败以后 1 分钟内不再查（每次中止都等满超时太拖；记一次日志就够；挑错 安全 10）
const FAIL_COOLDOWN_MS = 60_000;
let lastFail: { at: number; why: string } | null = null;

// 清扫：找到命令行带这些目录的残留进程，整树结束。不抛错（出错写在 error 里）
export const sweepStrays: SweepFn = async (dirs, opts = {}) => {
	if (process.platform !== 'win32') return { killed: [], error: null };
	const targets = dirs.filter(sweepableDir);
	if (!targets.length) return { killed: [], error: null };
	if (lastFail && Date.now() - lastFail.at < FAIL_COOLDOWN_MS) return { killed: [], error: `上一次查进程失败（${lastFail.why}），1 分钟内不再查` };
	try {
		const strays = pickStrays(await listProcs(), targets, process.pid, opts);
		lastFail = null;
		if (!strays.length) return { killed: [], gone: [], failed: [], error: null };
		const r = await ps(KILL_PS, { DISPATCHER_SWEEP_KILL: strays.map((p) => `${p.pid}:${p.created ?? 0}`).join('|') }, 15_000 * strays.length + 10_000);
		const res = new Map<number, string>();
		for (const line of r.stdout.split(/\r?\n/)) {
			const m = /^(\d+) (\S+)$/.exec(line.trim());
			if (m) res.set(Number(m[1]), m[2]);
		}
		const killed: ProcRow[] = [];
		const gone: ProcRow[] = [];
		const failed: { proc: ProcRow; why: string }[] = [];
		for (const p of strays) {
			const v = res.get(p.pid);
			// taskkill 退出码 128 = 已经不在了（自己退出了）：不算“结束了”（挑错 正确性 7）
			if (v === '0') killed.push(p);
			else if (v === 'gone' || v === '128') gone.push(p);
			else failed.push({ proc: p, why: v === undefined ? `没核对完（结束进程的脚本退出码 ${r.code}）` : `taskkill 退出码 ${v}` });
		}
		return { killed, gone, failed, error: null };
	} catch (e) {
		const why = e instanceof Error ? e.message : String(e);
		lastFail = { at: Date.now(), why: why.slice(0, 200) };
		return { killed: [], error: why };
	}
};

// 不写 sweep 时用哪个清扫。在 node --test 起的测试进程里（Node 自己会设 NODE_TEST_CONTEXT）默认不扫：
// 原有测试的取消 / 超时不该每次多等一次查进程表（0.6～2 秒，还依赖整台电脑的进程表；挑错 测试质量 4）。
// 要测真清扫的测试明着传 sweepStrays。正式运行的调度器不是 node --test 起的，不受影响
export function defaultSweep(): SweepFn | false {
	return process.env.NODE_TEST_CONTEXT ? false : sweepStrays;
}

// 给日志用的一句话：“DeepSeek Harness.exe（12345）、node.exe（678）”
export function sweepLine(r: SweepResult): string {
	return r.killed.map((p) => `${p.name}（${p.pid}）`).join('、');
}

// 没结束掉的那几个：“node.exe（678，taskkill 退出码 1）”
export function sweepFailLine(r: SweepResult): string {
	return (r.failed ?? []).map((f) => `${f.proc.name}（${f.proc.pid}，${f.why}）`).join('、');
}
