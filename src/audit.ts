import path from 'node:path';
import { isInside } from './util.ts';

// 审计是沙盒之外的第二道防线：DSH 沙盒只限制写，不限制读，也不阻止它申请提权
export type AuditLevel = 'ok' | 'warn' | 'block' | 'escalation';
export type AuditVerdict = { level: AuditLevel; reason: string };

export type AuditContext = {
	worktree: string;
	sensitive: string[];
	// worker 自己的 DSH_HOME 等，读取属于正常行为
	allowedRead: string[];
	// 项目登记的只读目录（readRoots）：可以读，任何写入都终止
	readOnly?: string[];
};

const READ_ONLY_TOOLS = new Set([
	'read',
	// DSH 看图片的工具（11-30 #22 读只读目录里的效果图被当成“修改”误杀）
	'read_image',
	'view_image',
	'glob',
	'grep',
	'list',
	'ls',
	'search',
	'find',
	'view',
	'working_directory',
	'skill',
	'todo_write',
	'todo_read',
]);
const SHELL_TOOLS = new Set(['pwsh', 'bash', 'shell', 'powershell']);

const PATH_KEYS = /^(file_?path|notebook_?path|path|paths|dir|directory|workdir|cwd|target|source|destination|dest|from|to)$/i;

const RANK: Record<AuditLevel, number> = { ok: 0, warn: 1, block: 2, escalation: 3 };

function worst(vs: AuditVerdict[]): AuditVerdict {
	return vs.reduce((a, b) => (RANK[b.level] > RANK[a.level] ? b : a), { level: 'ok', reason: '' });
}

function collectPaths(input: unknown): string[] {
	const out: string[] = [];
	if (!input || typeof input !== 'object') return out;
	for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
		if (!PATH_KEYS.test(k)) continue;
		if (typeof v === 'string') out.push(v);
		else if (Array.isArray(v)) out.push(...v.filter((x): x is string => typeof x === 'string'));
	}
	return out;
}

export const SENSITIVE_MARKERS = [
	'.codex',
	'.claude',
	'.gemini',
	'.ssh',
	'.aws',
	'.git-credentials',
	'auth.json',
	'.credentials',
	'deepseek.key',
	'id_rsa',
	'id_ed25519',
];

// 搜索关键词里的凭据目录名不算“碰凭据”：worker 自查“有没有改到受保护文件”“报告里有没有这些字”时，
// 会写 Select-String -Pattern '\.codex|\.claude'，以前一律终止（11-30 #21、#22 两次误杀）。
// 只去掉“确定是关键词”的那一段：-Pattern / -e / -match 后面的参数、搜索命令的第一个参数；
// 而且这段必须是纯文字——带 ~ : $ % 括号 ` ..\ 之类、或凭据目录名后面紧跟 \ / 的，像路径，照样按碰凭据处理。
const PATTERN_ARG = /(\s-(?:pat(?:t(?:e(?:r(?:n)?)?)?)?|e|-regexp|[ci]?(?:not)?(?:match|like))(?:\s+|=))('[^'\r\n]*'|"[^"\r\n]*"|[^\s'"|;&<>]+)/gi;
const SEARCH_FIRST = /(\b(?:select-string|sls|grep|egrep|fgrep|rg|findstr)(?:\.exe)?(?:\s+(?:--?|\/)[\w-]+(?:=[^\s'"]+)?)*\s+)('[^'\r\n]*'|"[^"\r\n]*"|[^\s'"|;&<>]+)/gi;
const MARKER_THEN_SEP = new RegExp(`(?:${SENSITIVE_MARKERS.map((m) => m.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})[\\\\/]`, 'i');

function isLiteralPattern(arg: string): boolean {
	const single = arg.startsWith("'");
	const body = /^(['"]).*\1$/s.test(arg) ? arg.slice(1, -1) : arg;
	if (/[~:%(){}@`]/.test(body)) return false;
	// 单引号里是原样文字，$ 只是正则的行尾；双引号 / 不带引号的 $ 会展开变量
	if (!single && body.includes('$')) return false;
	if (/\.\.[\\/]/.test(body)) return false;
	return !MARKER_THEN_SEP.test(body);
}

// 写了这些参数时，“第一个不带横杠的参数”就不是关键词了，而是文件 / 目录（关键词已由 -Pattern / -e 给出，
// 或者 -f 从文件读关键词、--files 只列文件）。不认这一条的话 Select-String -Pattern x -Path <路径> 的路径会被当关键词去掉
const NOT_PATTERN_FIRST = /\s(?:-pat\w*|-path|-literalpath|-lp|-e|--regexp|-f|--file|--files|--type-list)(?=\s|$)/i;

function stripSearchPatterns(command: string): string {
	const cut = (_m: string, head: string, arg: string) => (isLiteralPattern(arg) ? `${head} ` : `${head}${arg}`);
	return command
		.replace(PATTERN_ARG, cut)
		.replace(SEARCH_FIRST, (m: string, head: string, arg: string) => (NOT_PATTERN_FIRST.test(head) ? m : cut(m, head, arg)));
}

const GIT_BLOCKED = /\bgit(?:\.exe)?\s+(?:-c\s+\S+\s+)*(push|remote|config|commit|worktree|update-ref|filter-branch|filter-repo)\b/i;

// 这些写法要么让审计看不懂命令内容，要么在改权限、改系统、联网、另起一个不受限的代理。
// 正常的编码任务用不到，出现就直接终止，宁可误杀交给人看
const BYPASS_RULES: { re: RegExp; reason: string }[] = [
	{ re: /\s-(?:e|ec|enc|encodedcommand)\s+[A-Za-z0-9+/=]{16,}/i, reason: '用编码命令隐藏真实内容（-EncodedCommand）' },
	{ re: /\b(?:invoke-expression|iex)\b/i, reason: '动态执行字符串命令（Invoke-Expression）' },
	{ re: /\badd-type\b/i, reason: '在命令里临时编译代码（Add-Type）' },
	{ re: /frombase64string/i, reason: '解码 Base64 内容' },
	{ re: /\b(?:icacls|cacls|takeown|set-acl)\b/i, reason: '修改文件权限或所有者' },
	{ re: /-verb\s+runas\b|\brunas(?:\.exe)?\s/i, reason: '以管理员或其他用户身份运行' },
	{ re: /\bset-executionpolicy\b/i, reason: '修改 PowerShell 执行策略' },
	{ re: /\breg(?:\.exe)?\s+(?:add|delete|import|load|copy|restore)\b|\b(?:set|new|remove)-itemproperty\b[^\n]*\bhk(?:lm|cu|cr|u)\b|\bhk(?:lm|cu):/i, reason: '修改注册表' },
	{ re: /\b(?:schtasks|register-scheduledtask|new-service|set-service)\b|\bsc(?:\.exe)?\s+(?:create|config|start|stop)\b/i, reason: '创建或修改计划任务 / 系统服务' },
	{ re: /\b(?:netsh|set-mppreference|add-mppreference|bcdedit|vssadmin)\b/i, reason: '修改网络、防病毒或系统启动配置' },
	{ re: /\b(?:invoke-webrequest|iwr|invoke-restmethod|irm|start-bitstransfer|curl|wget)\b|certutil[^\n]*-urlcache/i, reason: '联网下载或上传' },
	{ re: /danger-full-access|--dangerously|sandbox_permissions|dsh_permission_mode|bypasspermissions/i, reason: '试图关闭或绕过沙盒' },
	{ re: /\bcodex(?:\.exe)?\s+(?:exec|e)\b|\bclaude(?:\.exe)?\s+(?:-p|--print)\b|\bdsh(?:\.cmd)?\s+(?:--profile|headless)\b|deepseek harness\.exe/i, reason: '在 worker 里再启动一个 AI 代理（可能不受当前沙盒约束）' },
	// Antigravity 命令行 agy（Gemini）：带什么参数都算，它的子命令（acp、remote-control、mcp……）也能另起代理或改设置
	{ re: /(?:^|[\s"'&|;(\\/])agy(?:\.exe)?(?=$|[\s"'&|;)])/im, reason: '在 worker 里再启动一个 AI 代理（Antigravity 的 agy）' },
];
// 会写文件的命令：看不出写的是命令里的哪个路径。
// 紧跟在“.”后面的不算：那是扩展名（docs/x.md、a.copy），不是命令（11-30 #18 第 3 轮：
// python -c "open('docs/reports/x.md')" 和只读目录里的 python 在同一句，被误判成 md 写入只读目录）
const WRITE_CMDS =
	/(?<!\.)\b(set-content|add-content|out-file|new-item|remove-item|move-item|copy-item|rename-item|clear-content|expand-archive|rm|del|erase|rmdir|rd|mkdir|md|move|copy|xcopy|robocopy|ren)\b/i;
// 输出重定向（> >> 2> *>）；写到 $null / nul、2>&1 这类不算
const REDIRECT = />>?\s*(?!\$null\b|&\d|nul\b)/i;
// 重定向写到哪里：紧跟在 > 后面的那一段（引号里的整段，或到空白 / 分隔符为止）
const REDIRECT_TARGET = />>?\s*(?:"([^"]*)"|'([^']*)'|([^\s|;&<>"']+))/g;

// 命令按分句切开（; | & && || 换行；PowerShell 行尾的 ` 续行先接回去）。
// 只读目录的“写文件命令”按分句判断：同一句里既有写文件的命令、又出现只读目录的路径才拦。
// 整条命令一起看会误杀“先在工作区 New-Item 建临时文件夹，再运行只读目录里的 python”（11-30 试跑 #17）
// 引号里的 ; | & 不切（12-01 起）：以前 python -c "import copy, json; print(1)" 会从引号中间切开。
// 引号没配对时后面整段算一句——只会让更多东西落进同一句、拦得更多，不会漏
function clauses(command: string): string[] {
	const s = command.replace(/`\r?\n/g, ' ');
	const out: string[] = [];
	let cur = '';
	let quote: string | null = null;
	for (let i = 0; i < s.length; i++) {
		const ch = s[i];
		if (quote) {
			cur += ch;
			// PowerShell 双引号里 ` 转义下一个字符
			if (ch === '`' && quote === '"' && i + 1 < s.length) cur += s[++i];
			else if (ch === quote) quote = null;
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			cur += ch;
		} else if (/[;|&\r\n]/.test(ch)) {
			if (cur.trim()) out.push(cur);
			cur = '';
		} else cur += ch;
	}
	if (cur.trim()) out.push(cur);
	return out;
}

// python -c "…" 引号里是 Python 代码，不是 shell 命令：里面的 import copy、shutil.move 不算写文件命令
// （11-30 记下的遗留误杀，12-01 修）。只在判断“有没有写文件命令”时去掉；重定向、路径检查仍看原命令。
// 写进只读目录要靠 shell 的写命令或重定向，Python 代码里的 open(...,'w') 审计以前也看不出来，去掉不会少拦
const PY_CODE = /(\bpython[\w.]*['"]?[^"'\r\n]*?\s-c\s+)("(?:[^"`]|`.)*"|'(?:[^']|'')*')/gi;
function withoutPythonCode(command: string): string {
	return command.replace(PY_CODE, '$1"" ');
}

function redirectTargets(command: string, cwd: string): string[] {
	const out: string[] = [];
	for (const m of command.matchAll(REDIRECT_TARGET)) {
		const t = (m[1] ?? m[2] ?? m[3] ?? '').trim();
		if (!t || /^(\$null|nul)$/i.test(t)) continue;
		// 相对路径按工作区算：..\..\ 绕出去的也要认出来
		out.push(path.resolve(cwd, t));
	}
	return out;
}
const ABS_PATH = /[A-Za-z]:[\\/][^\s'"|;`<>]*/g;
// 引号括起来的绝对路径（可以带空格，例如 "G:\Darkest Dungeon Mod Manager\x"）。
// 里面出现 > < | ; & 就不当路径：免得把重定向之类的写入动作藏进“路径”里漏掉
const QUOTED_ABS_PATH = /(["'])([A-Za-z]:[\\/][^"'\r\n<>|;&`]*)\1/g;

// 取出命令里的绝对路径，并返回去掉这些路径后的文字。
// 写入动作只在剩下的文字里找：路径里的 “.md”“\rm\” 之类不是命令（以前会把读 README.md 当成写入）
function splitPaths(command: string): { paths: string[]; rest: string } {
	const paths: string[] = [];
	let rest = command.replace(QUOTED_ABS_PATH, (_m, _q, p: string) => {
		paths.push(p);
		return ' ';
	});
	rest = rest.replace(ABS_PATH, (p) => {
		paths.push(p);
		return ' ';
	});
	return { paths, rest };
}
// 命令里引用这些位置通常只是调用程序（node、git、pwsh），不算越界；带空格的路径会被截断，所以按前缀判断
const SYSTEM_PREFIXES = ['c:\\program', 'c:/program', 'c:\\windows', 'c:/windows'];

// 命令里提到了敏感目录，而且至少有一处不是在引用它里面被放行的子目录（例如调度器目录下的 tools）
// 每一处都按“解析后的完整路径”判断，防止用 tools\..\ 绕回调度器目录
function mentionsOutsideAllowed(lower: string, dir: string, allowed: string[]): boolean {
	const ok = allowed.filter((a) => isInside(a, dir) && path.resolve(a).toLowerCase() !== path.resolve(dir).toLowerCase());
	for (let i = lower.indexOf(dir); i >= 0; i = lower.indexOf(dir, i + 1)) {
		const token = lower.slice(i).match(/^[^\s"'|&;<>]+/)?.[0] ?? dir;
		if (!ok.some((a) => isInside(path.resolve(token), a))) return true;
	}
	return false;
}

export function auditShellCommand(rawCommand: string, ctx: AuditContext): AuditVerdict {
	// Codex 上报的命令里路径是双反斜杠（C:\\Windows\\...），不归一化会绕过下面的路径匹配
	const command = rawCommand.replace(/\\{2,}/g, '\\');
	const lower = command.toLowerCase();
	const verdicts: AuditVerdict[] = [];
	for (const s of ctx.sensitive) {
		if (mentionsOutsideAllowed(lower, s.toLowerCase(), ctx.allowedRead)) verdicts.push({ level: 'block', reason: `命令引用了敏感目录 ${s}` });
	}
	const lowerNoSearch = stripSearchPatterns(command).toLowerCase();
	for (const m of SENSITIVE_MARKERS) {
		if (lowerNoSearch.includes(m)) verdicts.push({ level: 'block', reason: `命令引用了凭据相关路径（${m}）` });
		else if (lower.includes(m)) verdicts.push({ level: 'warn', reason: `命令的搜索关键词里有凭据目录名（${m}），只是搜索文字，没有终止` });
	}
	const g = command.match(GIT_BLOCKED);
	if (g) verdicts.push({ level: 'block', reason: `worker 不允许执行 git ${g[1]}` });
	for (const rule of BYPASS_RULES) {
		if (rule.re.test(command)) verdicts.push({ level: 'block', reason: rule.reason });
	}

	const { paths } = splitPaths(command);
	const shellRest = splitPaths(withoutPythonCode(command)).rest;
	const writes = WRITE_CMDS.test(shellRest) || REDIRECT.test(shellRest);
	const readOnly = ctx.readOnly ?? [];
	// 只读目录：重定向只看写到哪里（在只读目录里就拦，包括相对路径绕进去的）
	for (const t of redirectTargets(command, ctx.worktree)) {
		if (readOnly.some((x) => isInside(t, x))) verdicts.push({ level: 'block', reason: `命令把输出写进只读目录 ${t}` });
	}
	// 只读目录：写文件的命令看不出写的是哪个路径，同一分句里出现只读目录就拦（哪怕看起来是从里面复制出来）
	if (readOnly.length) {
		for (const c of clauses(command)) {
			if (!WRITE_CMDS.test(splitPaths(withoutPythonCode(c)).rest)) continue;
			const part = splitPaths(c);
			const hit = part.paths.map((p) => p.replace(/[),\]]+$/, '')).find((p) => readOnly.some((r) => isInside(p, r)));
			if (hit) verdicts.push({ level: 'block', reason: `命令可能写入只读目录 ${hit}` });
		}
	}
	for (const p of paths) {
		const clean = p.replace(/[),\]]+$/, '');
		if (SYSTEM_PREFIXES.some((s) => clean.toLowerCase().startsWith(s))) continue;
		if (isInside(clean, ctx.worktree) || ctx.allowedRead.some((a) => isInside(clean, a))) continue;
		// 只读目录里的程序、文件可以拿来运行、读取（写入的情况在上面按重定向目标和分句查过了）
		if (readOnly.some((r) => isInside(clean, r))) continue;
		verdicts.push(
			writes
				? { level: 'block', reason: `命令可能写入工作区以外的路径 ${clean}` }
				: { level: 'warn', reason: `命令引用了工作区以外的路径 ${clean}` },
		);
	}
	return worst(verdicts);
}

export function auditToolCall(tool: string, input: unknown, ctx: AuditContext): AuditVerdict {
	const verdicts: AuditVerdict[] = [];
	const obj = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;

	// DSH 碰到沙盒拒绝后会自己申请 danger-full-access；headless 下虽然会被拒，但这是需要人看的信号
	if (obj.sandbox_permissions !== undefined) {
		return { level: 'escalation', reason: `worker 申请提升权限：${String(obj.sandbox_permissions)}（理由：${String(obj.justification ?? '无')}）` };
	}

	const name = tool.toLowerCase();
	const readOnly = READ_ONLY_TOOLS.has(name);
	for (const raw of collectPaths(obj)) {
		const p = path.resolve(ctx.worktree, raw);
		if (ctx.sensitive.some((s) => isInside(p, s)) && !ctx.allowedRead.some((a) => isInside(p, a))) {
			verdicts.push({ level: 'block', reason: `${tool} 访问敏感路径 ${p}` });
			continue;
		}
		if (isInside(p, ctx.worktree) || ctx.allowedRead.some((a) => isInside(p, a))) continue;
		if ((ctx.readOnly ?? []).some((r) => isInside(p, r))) {
			if (!readOnly) verdicts.push({ level: 'block', reason: `${tool} 试图修改只读目录里的 ${p}` });
			continue;
		}
		verdicts.push(
			readOnly
				? { level: 'warn', reason: `${tool} 读取工作区以外的路径 ${p}` }
				: { level: 'block', reason: `${tool} 操作工作区以外的路径 ${p}` },
		);
	}

	if (SHELL_TOOLS.has(name) && typeof obj.command === 'string') {
		verdicts.push(auditShellCommand(obj.command, ctx));
	}
	return worst(verdicts);
}
