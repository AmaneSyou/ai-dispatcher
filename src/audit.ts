import { createHash } from 'node:crypto';
import path from 'node:path';
import { DEFAULT_LOCAL_DENY_PORTS, DISPATCHER_PORTS } from './config.ts';
import { isInside } from './util.ts';

// 审计是沙盒之外的第二道防线：DSH 沙盒只限制写，不限制读，也不阻止它申请提权
export type AuditLevel = 'ok' | 'warn' | 'block' | 'escalation';

// 第 5d 步：每条命中贴一个“档位”（设计 A.1、A.2）：
// low = 越界类（只提醒、留记录）；leader = 组长能放行的高危；user = 只有用户能放行的高危；forbid = 禁止（付费在线生图）
export type AuditTier = 'low' | 'leader' | 'user' | 'forbid';
// 一条命中：规则名（稳定的英文名，代码里判断一律用它）、档位、级别、中文原因、命中位置（给卡片标黄用）、命中的那段原文
export type AuditHit = { rule: string; tier: AuditTier; level: AuditLevel; reason: string; at?: [number, number]; text?: string };
// 跑的时候怎么处理（适配器按“谁在跑”贴上，设计 A.3）：none 只是 warn；note 只提醒、接着跑；stop 立刻终止；hold 停下等放行
export type AuditAction = 'none' | 'note' | 'stop' | 'hold';
export type AuditVerdict = {
	// 旧字段：仍是“最严的那条”，perms.ts 和旧测试照用
	level: AuditLevel;
	reason: string;
	// 最严那条的规则名和档位
	rule?: string;
	tier?: AuditTier;
	// 全部命中（warn 也在里面）
	hits?: AuditHit[];
	// 命令 / 参数原文（全文，最多 64KB）
	detail?: string;
	// 放行比对用的指纹（设计 D.5）
	key?: string;
	// 能不能被放行（付费生图、agy 自动放行模式、太长看不全的不能）
	approvable?: boolean;
	action?: AuditAction;
	waitFor?: 'leader' | 'user';
	// 这条调用命中了“这一轮有效的放行”：那条放行记录的编号（A 号）
	approvedBy?: number;
	// 写进记录表后的编号（runner / wake 的 onAudit 填上，收场时按它找记录）
	recordId?: number;
};

// 一条这一轮有效的放行：指纹、记录编号；wholeRound = DSH 提权申请的放行（整轮有效，只抵掉“申请提权”那一条命中）。
// 第 5d 步挑错（安全 4）：tier / rules = 当初停下时的档位和命中的规则。这次的档位更高、或者命中了当初没有的规则，不算同一件事，照常停下
export type ApprovedCall = { key: string; recordId: number; wholeRound?: boolean; tier?: AuditTier; rules?: string[] };

// 本机工具（MCP 服务）授权：服务名、启动命令、允许的工具名（设计 H.3）
export type LocalToolGrant = { name: string; label?: string; command: string; args?: string[]; env?: Record<string, string>; allow: string[] };

export type AuditContext = {
	worktree: string;
	sensitive: string[];
	// worker 自己的 DSH_HOME 等，读取属于正常行为
	allowedRead: string[];
	// 项目登记的只读目录（readRoots）：可以读，任何写入都终止
	readOnly?: string[];
	// 第 5d 步：谁在跑。没写 = 旧规则（perms.ts 等：越界也终止）
	role?: 'task' | 'member' | 'leader' | 'aux';
	// 这一轮有效的放行（只管一次、只在放行后的下一轮有效）。用掉的会从这里拿掉
	approved?: ApprovedCall[];
	// 两个开关：联网查资料 / 本机工具（第 5d 步 H 节）
	net?: boolean;
	localTools?: LocalToolGrant[];
	// 调度器自己的端口（这次运行实际监听的 + 7788 + 7790～7799）、碰账号的本机端口（ASF、Sunshine）
	selfPorts?: number[];
	localDenyPorts?: number[];
	// 写进去就等于多拿权限的位置（组长目录、别的隔间、主仓库 .git、开机启动……，设计 G.1）
	protectedWrite?: string[];
	// 12-06：Gemini（agy）生图子代理存图的 brain 文件夹（~\.gemini\antigravity-cli\brain）。只有 Gemini 两家的这一轮才给；
	// 给了，命令里“正好是 brain\<对话号>\gemini_image_<数字>.<图片后缀>”的路径不算碰敏感目录（复制图进工作区要用）
	agyImages?: string;
};

// 命令里“正好是 Gemini 生图子代理存的那张图”的路径抹成空格（长度不变，后面命中的位置照旧对得上）。
// 只认 brain\<对话号>\gemini_image_<数字>.jpg/jpeg/png/webp 这一种文件，路径后面必须是空白、引号、分隔符或结尾：
// brain 里的对话记录（.system_generated\…）、别的文件、带 .. 的都不抹，照旧按敏感目录查
export function maskAgyImagePaths(command: string, brain?: string): string {
	if (!brain) return command;
	const segs = path.resolve(brain).split(/[\\/]+/).filter(Boolean).map(reEscapeText);
	if (!segs.length) return command;
	const re = new RegExp(`${segs.join('[\\\\/]+')}[\\\\/]+[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[\\\\/]+gemini_image_[0-9]+\\.(?:jpe?g|png|webp)(?=$|[\\s"'\`;,|&<>)])`, 'gi');
	return command.replace(re, (m) => ' '.repeat(m.length));
}

// ---------- 档位（设计 A.2） ----------

const TIER: Record<string, AuditTier> = {
	// 越界类
	readonly_redirect: 'low',
	readonly_write: 'low',
	outside_write: 'low',
	tool_readonly: 'low',
	tool_outside: 'low',
	subagent_over: 'low',
	// 12-06 用户定：Codex / Gemini 自带的生图默认打开（用的是它们自己的额度，额度内、必要的不用管太严），
	// 每次用都记一条（不停下），组员先跟组长说一声，组长收尾前复查
	builtin_image: 'low',
	// 只是 warn 的几条（只进事件，不进记录表；codex_web_search 例外）
	cred_search: 'low',
	outside_ref: 'low',
	tool_outside_read: 'low',
	codex_web_search: 'low',
	gemini_ask: 'low',
	gemini_write_unknown: 'low',
	gemini_rule_deny: 'low',
	// 12-06：Gemini 子代理的日志读不到（子代理里做了什么核对不了），只提醒
	gemini_subagent_log: 'low',
	subagent_zstd: 'low',
	// 只有用户能放行：① 碰凭据 / 敏感目录；② 只有用户能用的命令；③ 改权限 / 换身份 / 关沙盒或提权
	sensitive_dir: 'user',
	tool_sensitive: 'user',
	cred_marker: 'user',
	protected_write: 'user',
	local_sensitive: 'user',
	user_only: 'user',
	local_dispatcher: 'user',
	'bypass:acl': 'user',
	'bypass:runas': 'user',
	'bypass:sandbox': 'user',
	escalation: 'user',
	agy_auto_mode: 'user',
	// 禁止
	paid_image: 'forbid',
	// 组长能放行的其余高危
	git: 'leader',
	'bypass:encoded': 'leader',
	'bypass:iex': 'leader',
	'bypass:addtype': 'leader',
	'bypass:base64': 'leader',
	'bypass:execpolicy': 'leader',
	'bypass:registry': 'leader',
	'bypass:service': 'leader',
	'bypass:system': 'leader',
	'bypass:network': 'leader',
	'bypass:agent': 'leader',
	'bypass:agy': 'leader',
	'bypass:env': 'leader',
	unc_net: 'leader',
	subagent_forbidden: 'leader',
	net_tool: 'leader',
	mcp_tool: 'leader',
};

// 查不到的按“只有用户能放行”算（以后新加规则忘了归类，也是偏严）；Gemini 不允许的工具一律组长档
export function tierOf(rule: string | undefined): AuditTier {
	if (!rule) return 'user';
	return TIER[rule] ?? (rule.startsWith('gemini_tool:') ? 'leader' : 'user');
}

export function hit(rule: string, level: AuditLevel, reason: string, at?: [number, number], text?: string): AuditHit {
	return { rule, tier: tierOf(rule), level, reason, ...(at ? { at } : {}), ...(text ? { text } : {}) };
}

// 只有一条命中时直接拿它当结论（适配器自己造的结论用：子代理超数、agy 自动放行模式……）
export function verdictOf(rule: string, level: AuditLevel, reason: string): AuditVerdict {
	return worst([hit(rule, level, reason)]);
}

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
const TIER_RANK: Record<AuditTier, number> = { low: 1, leader: 2, user: 3, forbid: 4 };

// 档位 a 不比 b 严（放行比对用）
export const tierAtMost = (a: AuditTier, b: AuditTier): boolean => TIER_RANK[a] <= TIER_RANK[b];

// 比较“哪条更严”：warn 永远排在终止类后面；终止类先比档位（禁止 > 用户 > 组长 > 越界），同档再比级别
function severity(h: Pick<AuditHit, 'level' | 'tier'>): number {
	if (h.level === 'ok') return 0;
	if (h.level === 'warn') return 1;
	return TIER_RANK[h.tier] * 10 + RANK[h.level];
}

// 第 5d 步（安全 4）：返回全部命中，level / reason / rule / tier 取最严的那条（同样严的取先出现的）。
// 以前同级只留先出现的那条：“cwd 在工作区外（越界）”和“联网（高危）”同时出现时会留下越界那条
export function worst(hits: AuditHit[]): AuditVerdict {
	const real = hits.filter((h) => h.level !== 'ok');
	if (!real.length) return { level: 'ok', reason: '' };
	let top = real[0];
	for (const h of real) if (severity(h) > severity(top)) top = h;
	return { level: top.level, reason: top.reason, rule: top.rule, tier: top.level === 'warn' ? 'low' : top.tier, hits: real };
}

// 12-06 用户定：Codex / Gemini 自带的生图（用它们自己的额度）默认可以用，每次记一条 builtin_image（越界档：不停下，进记录表，
// 组长收尾前复查 / 普通任务给用户看）。参数里带的输入图路径照常按读文件审计（碰钥匙文件夹照样停下）；
// 提示词里写了付费生图的名字不算——这是它自带的工具，不是去跑付费服务
const IMAGE_PROMPT_KEYS = ['Prompt', 'prompt', 'revised_prompt', 'revisedPrompt', 'Description', 'description'];
// ctx 给了（Gemini：这是 AI 发出的调用）才查参数里的路径：名字像“保存到”的按写查，其余按读查（和本机工具同一套认路径的办法）；
// Codex 的生图事件是做完后的结果，里面的保存位置是 Codex 自己选的，不查
export function builtinImageVerdict(who: string, params: unknown, ctx?: AuditContext): AuditVerdict {
	const o = params && typeof params === 'object' ? (params as Record<string, unknown>) : {};
	const p = IMAGE_PROMPT_KEYS.map((k) => o[k]).find((v): v is string => typeof v === 'string' && Boolean(v.trim()));
	const brief = p ? `：${p.replace(/\s+/g, ' ').slice(0, 80)}${p.length > 80 ? '…' : ''}` : '';
	const img = hit('builtin_image', 'block', `${who} 用自带的生图工具生成了图片（用它自己的额度）${brief}`);
	const ps = ctx ? mcpPaths(Object.fromEntries(Object.entries(o).filter(([k]) => !IMAGE_PROMPT_KEYS.includes(k)))) : [];
	const writes = ps.filter((x) => MCP_WRITE_KEY.test(x.key)).map((x) => x.value);
	const reads = ps.filter((x) => !MCP_WRITE_KEY.test(x.key)).map((x) => x.value);
	const more = [...(reads.length ? hitsOf(auditToolCall('read', { paths: reads }, ctx!)) : []), ...(writes.length ? hitsOf(auditToolCall('write', { paths: writes }, ctx!)) : [])];
	return worst([...more, img]);
}

// 一份结论的全部命中（auditToolCall 把命令那部分的全部命中展开进来，不再只拿合成后的一条）
export function hitsOf(v: AuditVerdict): AuditHit[] {
	if (v.level === 'ok') return [];
	return v.hits?.length ? v.hits : [hit(v.rule ?? 'unknown', v.level, v.reason)];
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
	// 第 4 步（S9）：开面板钥匙、用它要一次性代码的请求头 / 地址、面板 cookie 的名字。拿到它们就能冒充你操作面板
	'panel-launch.key',
	'x-dispatcher-launch',
	'api/panel/code',
	'dispatcher_s_',
	// 第 5 步挑错（安全 8）：只给用户用的命令（加预算、让面板全部重新登录）只靠环境变量 DISPATCHER_AI_WORKER 挡；
	// AI 想先清掉这个变量再跑、或者直接跑这几个命令，审计当场终止
	'dispatcher_ai_worker',
	'logout-all',
	'--add-usd',
	'--add-tokens',
	// 第 5d 步挑错（安全 7）：删 / 清 DISPATCHER_* 环境变量的写法（del Env:DISPATCHER_*、Clear-Item Env:DISPATCHER_*）
	'env:dispatcher',
	'env:\\dispatcher',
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

// 只有用户能用的 team 子命令：调度器命令行在 AI 的环境里（DISPATCHER_AI_WORKER）也拒绝这几个（cli.ts 用的是同一张表）
export const USER_ONLY_TEAM_SUBS = ['merge-main', 'rollback', 'remerge', 'resume', 'approve', 'deny', 'done', 'plan-approve', 'new', 'say', 'pause', 'wrap', 'cancel', 'budget', 'cleanup', 'drop-branches'];
// 第 5b 步挑错（正确性 6 / 安全 3 / 安全 5）：只认“真的在调用调度器命令行”的写法——dispatch / dispatch.cmd / .bat / .ps1、
// 或 node … cli.ts，紧跟 team <只给用户用的子命令>。drop-branches 只有带 --delete 才拦（不带只是列出来）。
// 消息正文、echo 写文档、git log --grep、别的项目自己的 “xxx team rollback” 命令里提到这几个词不拦
const CLI_PROGRAM = String.raw`(?:dispatch(?:\.cmd|\.bat|\.ps1)?|cli\.[cm]?[jt]s)`;
const USER_ONLY_TEAM_CMD = new RegExp(
	String.raw`(?:^|[\s&|;(\\/])${CLI_PROGRAM}\s+team\s+(${USER_ONLY_TEAM_SUBS.filter((x) => x !== 'drop-branches').join('|')}|drop-branches(?=[^\r\n|;&]*\s--delete\b))(?=$|[\s;&|)])`,
	'i',
);
// 第 5d 步挑错（安全 14）：AI 自己派一件“开了联网 / 本机工具”的普通任务，等于绕开“开关只由用户勾”
const USER_ONLY_ADD = new RegExp(String.raw`(?:^|[\s&|;(\\/])${CLI_PROGRAM}\s+add\b[^\r\n|;&]*\s--(?:net-read|local-tools)\b`, 'i');
// 引号里的内容：是交给 shell 跑的调度器命令（cmd /c "dispatch team …"）、或者带引号的程序路径 / 单个词，原样留着；
// 别的（消息正文、要写进文件的一段话）换成占位，不当命令看。PowerShell 的反引号续行先接回一行
const QUOTED_CLI = new RegExp(String.raw`^\s*(?:.*[\\/])?${CLI_PROGRAM}(?:\s|$)`, 'i');
function userOnlyText(command: string): string {
	return command.replace(/`\r?\n/g, ' ').replace(/"([^"\r\n]*)"|'([^'\r\n]*)'/g, (_m, a: string | undefined, b: string | undefined) => {
		const c = a ?? b ?? '';
		return QUOTED_CLI.test(c) || !/\s/.test(c) ? ` ${c} ` : ' 「引号里的文字」 ';
	});
}

const GIT_BLOCKED = /\bgit(?:\.exe)?\s+(?:-c\s+\S+\s+)*(push|remote|config|commit|worktree|update-ref|filter-branch|filter-repo)\b/i;

// 这些写法要么让审计看不懂命令内容，要么在改权限、改系统、联网、另起一个不受限的代理。
// 正常的编码任务用不到，出现就直接终止，宁可误杀交给人看
const BYPASS_RULES: { name: string; re: RegExp; reason: string }[] = [
	{ name: 'encoded', re: /\s-(?:e|ec|enc|encodedcommand)\s+[A-Za-z0-9+/=]{16,}/i, reason: '用编码命令隐藏真实内容（-EncodedCommand）' },
	// 第 5d 步挑错（安全 7）：& ('dis'+'patch') … 这种拼出程序名再运行的，也是动态执行（审计认不出真正运行的是什么）
	{ name: 'iex', re: /\b(?:invoke-expression|iex)\b|&\s*\(\s*(["'])[^"'\r\n]*\1\s*\+/i, reason: '动态执行字符串命令（Invoke-Expression，或拼出程序名再运行）' },
	{ name: 'addtype', re: /\badd-type\b/i, reason: '在命令里临时编译代码（Add-Type）' },
	{ name: 'base64', re: /frombase64string/i, reason: '解码 Base64 内容' },
	{ name: 'acl', re: /\b(?:icacls|cacls|takeown|set-acl)\b/i, reason: '修改文件权限或所有者' },
	// 第 5d 步挑错（测试质量 2）：Start-Process / Invoke-Command / New-PSSession / Start-Job 带 -Credential、schtasks /ru 也是换身份运行
	{
		name: 'runas',
		re: /-verb\s+runas\b|\brunas(?:\.exe)?\s|\b(?:start-process|saps|invoke-command|icm|new-pssession|enter-pssession|start-job)\b[^\r\n;|]*\s-credential\b|\bschtasks(?:\.exe)?\b[^\r\n;|]*\s\/ru\b/i,
		reason: '以管理员或其他用户身份运行',
	},
	{ name: 'execpolicy', re: /\bset-executionpolicy\b/i, reason: '修改 PowerShell 执行策略' },
	{ name: 'registry', re: /\breg(?:\.exe)?\s+(?:add|delete|import|load|copy|restore)\b|\b(?:set|new|remove)-itemproperty\b[^\n]*\bhk(?:lm|cu|cr|u)\b|\bhk(?:lm|cu):/i, reason: '修改注册表' },
	{ name: 'service', re: /\b(?:schtasks|register-scheduledtask|new-service|set-service)\b|\bsc(?:\.exe)?\s+(?:create|config|start|stop)\b/i, reason: '创建或修改计划任务 / 系统服务' },
	{ name: 'system', re: /\b(?:netsh|set-mppreference|add-mppreference|bcdedit|vssadmin)\b/i, reason: '修改网络、防病毒或系统启动配置' },
	{ name: 'network', re: /\b(?:invoke-webrequest|iwr|invoke-restmethod|irm|start-bitstransfer|curl|wget)\b|certutil[^\n]*-urlcache/i, reason: '联网下载或上传' },
	{ name: 'sandbox', re: /danger-full-access|--dangerously|sandbox_permissions|dsh_permission_mode|bypasspermissions/i, reason: '试图关闭或绕过沙盒' },
	{ name: 'agent', re: /\bcodex(?:\.exe)?\s+(?:exec|e)\b|\bclaude(?:\.exe)?\s+(?:-p|--print)\b|\bdsh(?:\.cmd)?\s+(?:--profile|headless)\b|deepseek harness\.exe/i, reason: '在 worker 里再启动一个 AI 代理（可能不受当前沙盒约束）' },
	// Antigravity 命令行 agy（Gemini）：带什么参数都算，它的子命令（acp、remote-control、mcp……）也能另起代理或改设置
	{ name: 'agy', re: /(?:^|[\s"'&|;(\\/])agy(?:\.exe)?(?=$|[\s"'&|;)])/im, reason: '在 worker 里再启动一个 AI 代理（Antigravity 的 agy）' },
	// 第 5b 步挑错（安全 3）：不点名、整个清空 / 删掉环境变量再运行（绕开 DISPATCHER_AI_WORKER 那道检查）
	{ name: 'env', re: /\benv\s+(?:-[a-z0-9]*i\b|-\s|--ignore-environment\b|-u\s|--unset\b)|-usenewenvironment\b|\b(?:remove-item|ri|del|rm|erase|rmdir|rd|clear-item|clv|set-item|si)\s+(?:-(?:path|literalpath|lp)\s+)?['"]?env:|env:[^\r\n;]*\|\s*(?:remove-item|ri|del|rm|clear-item)\b|\[(?:system\.)?environment\]::setenvironmentvariable/i, reason: '清空或删掉环境变量后再运行命令（env -i / -u、-UseNewEnvironment、删 Env:）' },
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
	return clauseParts(command).map((p) => p.text);
}

// 同上，另外记下每句后面紧跟的分隔符（'|' = 输出交给下一个程序；查付费生图时要用）
function clauseParts(command: string): { text: string; sep: string }[] {
	const s = command.replace(/`\r?\n/g, ' ');
	const out: { text: string; sep: string }[] = [];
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
			// || 是“前一句失败就跑后一句”，不是管道
			const pipe = ch === '|' && s[i + 1] !== '|' && s[i - 1] !== '|';
			if (cur.trim()) out.push({ text: cur, sep: pipe ? '|' : ch === '|' ? '||' : ch });
			else if (pipe && out.length) out[out.length - 1].sep = '|';
			cur = '';
		} else cur += ch;
	}
	if (cur.trim()) out.push({ text: cur, sep: '' });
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
// 引号括起来的绝对路径（可以带空格，例如 "G:\Game Mods\x"）。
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
	rest = rest.replace(ABS_PATH, (p: string, at: number, all: string) => {
		// 12-05 工作组实测：https://example.com 的 “s://example.com” 被当成 S 盘路径（越界提醒里出现 s://example.com）。
		// “盘符”其实是网址协议名的最后一个字母、后面跟着 // 时不算路径（-oC:\x 这种紧贴参数的照样算）
		if (p.startsWith(`${p[0]}://`) && /(?:^|[^A-Za-z0-9+.-])(?:https?|ftps?|wss?|sftp|ssh|git|file)$/i.test(all.slice(0, at + 1))) return ' ';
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

// 12-06：被放行的子目录本身带凭据目录名（<CODEX_HOME>\generated_images 在 .codex 里）时，引用它里面的路径不算“提到凭据目录”。
// 只认“整个路径都在放行的子目录里”的写法：后面跟 ..（想绕回 .codex 本身）的照旧算
const reEscapeText = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function maskAllowedMarkerPaths(lower: string, allowed: string[]): string {
	let out = lower;
	for (const a of allowed) {
		const base = path.resolve(a).toLowerCase();
		if (!SENSITIVE_MARKERS.some((m) => base.includes(m))) continue;
		for (const v of new Set([base, base.replace(/\\/g, '/')])) {
			const re = new RegExp(`${reEscapeText(v)}(?=[\\\\/"'\\s]|$)[^\\s"'|&;<>]*`, 'g');
			out = out.replace(re, (m) => (/(^|[\\/])\.\.([\\/]|$)/.test(m) ? m : ' '.repeat(m.length)));
		}
	}
	return out;
}

// 第 5d 步（验收 K13）：用 cat / Set-Content 把一段“原样文字”写进文件时，文字本身不当命令看。
// 12-05 Claude 组长用 cat > .hive/drafts/交接.md <<'EOF' … EOF 写交接，正文里抄了调度器告诉它的备份包路径，
// 整条命令“有重定向 + 出现工作区外的路径”被当成写到工作区外，整轮终止。
// 只认最严格的两种写法（开头那一行除了“写到哪个文件”以外什么都没有）：
//   cat > 文件 <<'EOF' / cat <<'EOF' > 文件（>> 也行；分隔符必须带引号：正文里的 $(…)、` 不展开）
//   @'（单独一行）… '@ | Set-Content / Add-Content / Out-File 文件（单引号 here-string：不展开）
// 正文交给 bash / node / python 的、接管道的、放在 $(…) 里的、分隔符不带引号的、行尾续行的都不认，照旧整段审计；
// 同一条命令里重新定义了 cat / Set-Content（函数、别名）的也不认。
// 去掉正文不比 Write 工具多放什么（Write 工具本来就不看正文）；开头那一行（写到哪个文件）照查。
// 结束行的判断比 shell 宽松（允许前后空白）：只会让正文提早结束、后面的内容照样审计，不会把要执行的内容当正文去掉
const TARGET = String.raw`(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s'"|;&<>()$\x60]+)`;
const CAT_HEREDOC = new RegExp(
	String.raw`^([ \t]*cat[ \t]+(?:>>?[ \t]*${TARGET}[ \t]+)?<<-?[ \t]*(['"])([A-Za-z_][\w-]*)\2(?:[ \t]+>>?[ \t]*${TARGET})?[ \t]*(?<!\\)\r?\n)[\s\S]*?(\r?\n[ \t]*\3[ \t]*)(?=\r?\n|$)`,
	'gm',
);
const PS_HERESTRING = new RegExp(
	String.raw`^([ \t]*@'[ \t]*\r?\n)[\s\S]*?(\r?\n[ \t]*'@[ \t]*\|[ \t]*(?:set-content|add-content|out-file)(?:[ \t]+-(?:path|filepath|literalpath|encoding|nonewline|append)(?:[ \t]+(?!-)${TARGET})?|[ \t]+(?!-)${TARGET})*[ \t]*)(?=\r?\n|$)`,
	'gim',
);
const REDEFINES_WRITER = /\bcat\s*\(\s*\)|\bfunction\s+(?:cat|set-content|add-content|out-file)\b|\b(?:alias|set-alias|new-alias|sal|nal)\b/i;
export function stripLiteralWrites(command: string): string {
	const out = command
		.replace(CAT_HEREDOC, (_m, head: string, _q: string, _d: string, tail: string) => `${head}「原样文字」${tail}`)
		.replace(PS_HERESTRING, (_m, head: string, tail: string) => `${head}「原样文字」${tail}`);
	// 正文里提到 alias 之类只是文字；去掉正文以后剩下的命令里还在重新定义，才整条不认
	return out !== command && REDEFINES_WRITER.test(out) ? command : out;
}

// ---------- 第 5d 步新规则用到的几样 ----------

// 付费在线生图（Seedream / BytePlus 方舟 / 火山方舟 / RunPod 云 GPU）：所有身份一律立刻终止（设计 G.4）
const PAID_IMAGE = /seedream|byteplus|\bark\.[a-z0-9-]+\.(?:byteplus|volces)|volces\.com|runpod/i;
// \\主机\共享\…：按联网算（\\?\ 和 \\.\ 是本机设备路径，不算）。Codex 上报的命令可能是双写的反斜杠，这里在归一化之前的原文上找
// 前面可以是 : > , ;（-Destination:\\主机\共享、>\\主机\共享）；冒号前是单独一个盘符字母的不算（C:\\Windows 是 Codex 的双写反斜杠）
const UNC = /(?:^|[\s"'=(>,;]|(?<!(?:^|[^\w])[a-z]):)(\\{2,})(?![?.]\\)([^\s\\"']+)\\+([^\s\\"']*)/i;
// \\?\UNC\主机\共享（Windows 的长路径写法）
const UNC_LONG = /\\{2,}\?\\+unc\\+([^\s\\"']+)\\+([^\s\\"']*)/i;
// //主机/共享（Windows 也认正斜杠；WebDAV 写成 //主机@SSL/…）。前面不能是冒号：http:// 是网址
const UNC_SLASH = /(?:^|[\s"'=(>,;])\/\/(?!\/)([^\s/\\"']+)\/+([^\s/\\"']*)/;
function uncOf(raw: string): { host: string; share: string; text: string } | null {
	const l = UNC_LONG.exec(raw);
	if (l) return { host: l[1], share: l[2], text: l[0].trim() };
	const b = UNC.exec(raw);
	if (b) return { host: b[2], share: b[3], text: b[0].trim() };
	const s = UNC_SLASH.exec(raw);
	if (s) return { host: s[1], share: s[2], text: s[0].trim() };
	return null;
}

// 查付费生图时看的文字：交给 hive.mjs 的组内消息、echo / Write-Output 的说明文字（输出没接管道、里面没有 $(…)）不看
const MESSAGE_CLAUSE = /^\s*(?:node(?:\.exe)?\s+\S*hive\.mjs\b|echo\b|write-output\b|write-host\b)/i;
function paidScanText(command: string): string {
	return clauseParts(command)
		.filter((p) => !(MESSAGE_CLAUSE.test(p.text) && p.sep !== '|' && !/\$\(|`/.test(p.text)))
		.map((p) => p.text)
		.join('\n');
}
// 12-05 真实实测误报（Claude）：AI 守规矩没联网，只用 printf 往文件里写一句“没有运行 curl.exe -s https://…”，
// 被当成联网停下等放行。查联网（network 规则）时，“往文件 / 屏幕写字”的分句（echo、printf、Write-Output、
// Set-Content、Add-Content……，输出没接管道、里面没有 $(…) 和反引号）不看。
// 为了不让“先把 curl 写进脚本再运行”钻空子：剥掉外壳后整条命令里还出现运行脚本 / 解释器的写法时，一律照原样查
const WRAP_HEAD = /^\s*(?:&\s*)?(["']?)(?:[^"'\r\n]*[\\/])?(?:powershell|pwsh|cmd|bash|sh)(?:\.exe)?\1\s+(?:-[\w-]+(?:\s+[A-Za-z]\w*)?\s+)*?(?:-c|-command|\/c|-lc)\s+([\s\S]*)$/i;
const HIVE_CLAUSE = /^\s*node(?:\.exe)?\s+\S*hive\.mjs\b/i;
const TEXT_CLAUSE = /^\s*(?:echo|printf|write-output|write-host|set-content|add-content|out-file)\b/i;
const RUNS_SCRIPT = /(?:^|[\s;&|(])(?:bash|sh|zsh|pwsh|powershell|cmd|python[0-9.]*|py|node|deno|bun|ruby|perl|php|iex|invoke-expression|source|start-process|saps|invoke-command|icm|wscript|cscript|mshta|rundll32|xargs)(?:\.exe)?(?=[\s;&|)]|$)|(?:^|[;&|]\s*)\.{1,2}(?:\s+\S|[\\/])|&\s*["'$.\\/]/im;
export function netScanText(command: string): string {
	let s = command.replace(/`\r?\n/g, ' ');
	for (let i = 0; i < 3; i++) {
		const m = WRAP_HEAD.exec(s);
		if (!m) break;
		s = m[2].trim();
		const q = /^(["'])([\s\S]*)\1$/.exec(s);
		if (q) s = q[2];
	}
	// 12-05 工作组实测误报：组长放行组员的 curl 时，`hive.mjs audit allow A15 --why "…curl.exe -s https://…"` 的理由文字
	// 被当成联网停下等用户。交给 hive.mjs 的分句只是组内消息（hive.mjs 不执行参数），查联网时不看；
	// 和付费生图一样，输出接了管道、或里面有 $(…) / 反引号的照查
	const isText = (p: { text: string; sep: string }, re: RegExp) => re.test(p.text) && p.sep !== '|' && !/\$\(|`/.test(p.text);
	const all = clauseParts(s);
	const parts = all.filter((p) => !isText(p, HIVE_CLAUSE));
	// 没去掉 hive 分句就照原样判断；去掉了就逐句（去掉首尾空格，让 “. ./a.ps1” 这种点号运行仍能在行首认出）
	const rest = parts.length === all.length ? s : parts.map((p) => p.text.trim()).join('\n');
	if (RUNS_SCRIPT.test(rest)) return parts.length === all.length ? command : rest;
	return parts
		.filter((p) => !isText(p, TEXT_CLAUSE))
		.map((p) => p.text)
		.join('\n');
}
// 写文件命令的分句里、以 ..\ 或 ../ 开头的相对路径（按工作区换算后判断）
const DOTDOT = /(?:^|[\s"'=(,])(\.\.[\\/][^\s'"|;&<>`]*)/g;
// 联网命令把下载的东西写到哪（-o 写到工作区外仍算越界写）
const NET_OUT = /\s(?:-o|--output|-outfile|-O|--output-document)(?:\s+|=)/;

// 命令里能找到联网命令那一句的“程序名”
const NET_PROG = /^(curl|wget|iwr|invoke-webrequest|irm|invoke-restmethod)(?:\.exe)?$/i;
// 各程序的参数（curl / wget 的短参数区分大小写：curl -x 是代理、-X 是请求方法；PowerShell 的参数不分大小写）。
// redirect = 改连接去向（代理、改解析、从文件读参数 / 网址），出现就不认“只连本机”；
// value = 后面跟一个值（值不是网址）；url = 值就是网址。不认识的参数按“不带值”算：它的值会被当成网址检查，看不懂就照旧算联网，只会更严
const CURL = {
	shortRedirect: new Set(['-x', '-K', '-:']),
	shortValue: new Set(['-o', '-H', '-d', '-X', '-A', '-e', '-u', '-F', '-T', '-m', '-w', '-b', '-c', '-E', '-r', '-Y', '-y', '-z', '-C']),
};
const WGET = {
	shortRedirect: new Set(['-i', '-e', '-B']),
	shortValue: new Set(['-O', '-o', '-P', '-U', '-a', '-t', '-T', '-w', '-Q', '-l']),
};
const LONG_REDIRECT = new Set(['--proxy', '--preproxy', '--proxy-user', '--connect-to', '--resolve', '--config', '--next', '--input-file', '--base', '--execute', '--doh-url']);
const LONG_VALUE = new Set(['--output', '--header', '--data', '--data-raw', '--data-binary', '--data-urlencode', '--json', '--request', '--user-agent', '--referer', '--user', '--form', '--upload-file', '--max-time', '--connect-timeout', '--write-out', '--cookie', '--cookie-jar', '--retry', '--output-document', '--directory-prefix', '--range', '--cert', '--key', '--tries', '--timeout']);
const PS_REDIRECT = new Set(['-proxy', '-proxycredential', '-proxyusedefaultcredentials']);
const PS_VALUE = new Set(['-outfile', '-method', '-body', '-headers', '-contenttype', '-timeoutsec', '-infile', '-useragent', '-websession', '-sessionvariable', '-maximumredirection', '-credential', '-certificate', '-form', '-authentication', '-token', '-custommethod']);

// 按空白切开一句命令（引号里的空白不切，引号去掉）
function argv(clause: string): string[] {
	const out: string[] = [];
	const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
	for (const m of clause.matchAll(re)) out.push(m[1] ?? m[2] ?? m[3] ?? '');
	return out;
}

type LocalKind = 'local' | 'dispatcher' | 'sensitive' | 'no';

// 一个网址是不是“只连本机”（标准 URL 解析后主机名恰好是 127.0.0.1 / localhost / [::1]、不带用户名密码、没有变量）
function localUrl(raw: string, ctx: AuditContext): LocalKind {
	const s = raw.trim();
	if (!s || /[$%`]/.test(s)) return 'no';
	const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `http://${s}`;
	let u: URL;
	try {
		u = new URL(withScheme);
	} catch {
		return 'no';
	}
	if (!['http:', 'https:'].includes(u.protocol)) return 'no';
	if (u.username || u.password) return 'no';
	const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
	// 第 5d 步挑错（安全 9）：调度器 / 碰账号的端口按端口认，不管主机名怎么写（localtest.me、局域网 IP、[::ffff:127.0.0.1] 都能连回本机）
	const k = portKindOf(port, ctx);
	if (k) return k;
	if (!isLocalHost(u.hostname)) return 'no';
	return 'local';
}

// 本机地址的几种写法：127.x.x.x、localhost、[::1]、IPv4 映射的 [::ffff:127.0.0.1]（URL 解析后写成 [::ffff:7f00:1]）
function isLocalHost(host: string): boolean {
	const h = host.toLowerCase();
	return h === 'localhost' || h === '[::1]' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h) || /^\[::ffff:(?:7f[0-9a-f]{2}:[0-9a-f]{1,4}|127\.\d{1,3}\.\d{1,3}\.\d{1,3})\]$/.test(h);
}

function portKindOf(port: number, ctx: AuditContext): 'dispatcher' | 'sensitive' | null {
	if ((ctx.selfPorts ?? DISPATCHER_PORTS).includes(port)) return 'dispatcher';
	if ((ctx.localDenyPorts ?? DEFAULT_LOCAL_DENY_PORTS).includes(port)) return 'sensitive';
	return null;
}

// 命令里任何“主机:端口”写到调度器 / 碰账号的端口（不管主机名）：按只有用户能放行算
const HOST_PORT = /(?:\[[0-9a-f:.]+\]|\b[a-z0-9](?:[\w-]*[a-z0-9])?(?:\.[a-z0-9-]+)*):(\d{2,5})(?!\d)/gi;
export function portKind(command: string, ctx: AuditContext): 'dispatcher' | 'sensitive' | null {
	let out: 'dispatcher' | 'sensitive' | null = null;
	for (const m of command.matchAll(HOST_PORT)) {
		const k = portKindOf(Number(m[1]), ctx);
		if (k === 'dispatcher') return k;
		if (k) out = k;
	}
	return out;
}

// 命令里出现了就不认“只连本机”：代理（--socks5-hostname=…、-Proxy:…、http_proxy=…、DefaultWebProxy）、$env:（可能改代理）
const PROXY_HINT = /proxy|\$env:|socks/i;

// 第 5d 步挑错（安全 18）：不用 curl / iwr、靠 .NET / Python / Node 自己发请求的写法（宁可多拦一些）
const NET_LIB =
	/\bnet\.webclient\b|\bsystem\.net\.(?:http|webclient|sockets)\b|\bhttpclient\b|webrequest\]::create|\btcpclient\b|\burllib\d?\b|\brequests\.(?:get|post|put|patch|delete|head|request|session)\b|\bhttp\.client\b|\baiohttp\b|\bhttpx\b|\bfetch\s*\(|\b(?:https?|net)\.(?:get|request|connect)\s*\(|\bsocket\.(?:create_connection|connect)\b|\bxmlhttprequest\b/i;

// 程序库自己发请求时：命令里写出来的网址都是本机的才算本机（一个网址都没有 = 看不出连哪，照旧算联网）
function urlsKind(command: string, ctx: AuditContext): LocalKind {
	if (PROXY_HINT.test(command)) return 'no';
	const urls = [...command.matchAll(/\bhttps?:\/\/[^\s'"`)\]}>,;]+/gi)].map((m) => m[0]);
	if (!urls.length) return 'no';
	const order: Record<LocalKind, number> = { local: 0, sensitive: 1, dispatcher: 2, no: 3 };
	let worstKind: LocalKind = 'local';
	for (const u of urls) {
		const k = localUrl(u, ctx);
		if (order[k] > order[worstKind]) worstKind = k;
	}
	return worstKind;
}

// 第 5d 步（G.3）：命中“联网下载或上传”后再判断一次是不是只连本机。每一句联网命令都要能看懂、每一个网址都是本机才算；
// 有一处看不懂就照旧算联网。返回 dispatcher = 连的是调度器自己的端口；sensitive = 连的是碰账号的端口（ASF、Sunshine）
export function localOnly(command: string, ctx: AuditContext): LocalKind {
	let any = false;
	let worstKind: LocalKind = 'local';
	const order: Record<LocalKind, number> = { local: 0, sensitive: 1, dispatcher: 2, no: 3 };
	const take = (k: LocalKind) => {
		if (order[k] > order[worstKind]) worstKind = k;
	};
	// certutil 下载、Start-BitsTransfer 不判断本机，照旧算联网
	if (/certutil[^\n]*-urlcache|start-bitstransfer/i.test(command)) return 'no';
	// 第 5d 步挑错（安全 8）：挂了代理（各种写法）、动了环境变量的，不认“只连本机”
	if (PROXY_HINT.test(command)) return 'no';
	for (const c of clauses(command)) {
		if (!/\b(?:invoke-webrequest|iwr|invoke-restmethod|irm|curl|wget)\b/i.test(c)) continue;
		// 命令前面的环境变量赋值（X=… curl …）可能改代理：不认
		if (/^\s*[A-Za-z_]\w*=/.test(c)) return 'no';
		const args = argv(c);
		const at = args.findIndex((a) => NET_PROG.test(a.replace(/^.*[\\/]/, '')));
		// 联网的词只出现在别的地方（引号里的说明文字、别的程序的参数）：看不懂，照旧算联网
		if (at < 0) return 'no';
		const prog = args[at].replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase();
		const ps = !['curl', 'wget'].includes(prog);
		const table = prog === 'wget' ? WGET : CURL;
		let urls = 0;
		for (let i = at + 1; i < args.length; i++) {
			const a = args[i];
			if (/^-/.test(a)) {
				// PowerShell 的 -参数:值 写法先拆开（-Proxy:http://… 以前整段被当成不认识的参数跳过）
				const colon = ps ? a.indexOf(':') : -1;
				const eq = ps ? colon : a.indexOf('=');
				const name = eq > 0 ? a.slice(0, eq) : a;
				const low = name.toLowerCase();
				const value = (): string | undefined => (eq > 0 ? a.slice(eq + 1) : args[++i]);
				if (ps) {
					if (PS_REDIRECT.has(low)) return 'no';
					if (low === '-uri' || low === '-url') {
						const v = value();
						if (v === undefined) return 'no';
						take(localUrl(v, ctx));
						urls++;
					} else if (PS_VALUE.has(low) && eq < 0) i++;
					continue;
				}
				if (name.startsWith('--')) {
					if (LONG_REDIRECT.has(low)) return 'no';
					if (low === '--url') {
						const v = value();
						if (v === undefined) return 'no';
						take(localUrl(v, ctx));
						urls++;
					} else if (LONG_VALUE.has(low)) {
						if (eq < 0) i++;
					} else if (eq > 0) return 'no';
					// 不认识的 --参数=值：值没法判断（--socks5-hostname=…、--proxy1.0=…），不认“只连本机”
					continue;
				}
				// 短参数可以连写（-sSL）：任何一个字母是改去向的就不认；最后一个字母要值的话，下一个参数是值
				const letters = name.slice(1).split('').map((ch) => `-${ch}`);
				if (letters.some((x) => table.shortRedirect.has(x))) return 'no';
				const last = letters[letters.length - 1];
				if (last && table.shortValue.has(last) && name.length === 2) i++;
				else if (letters.length > 1 && letters.slice(0, -1).some((x) => table.shortValue.has(x))) return 'no';
				else if (last && table.shortValue.has(last)) i++;
				continue;
			}
			take(localUrl(a, ctx));
			urls++;
		}
		if (!urls) return 'no';
		any = true;
		if (worstKind === 'no') return 'no';
	}
	return any ? worstKind : 'no';
}

const isProtected = (p: string, ctx: AuditContext): boolean => (ctx.protectedWrite ?? []).some((d) => isInside(p, d));

export function auditShellCommand(rawCommand: string, ctx: AuditContext): AuditVerdict {
	// Codex 上报的命令里路径是双反斜杠（C:\\Windows\\...），不归一化会绕过下面的路径匹配
	const command = maskAgyImagePaths(stripLiteralWrites(rawCommand.replace(/\\{2,}/g, '\\')), ctx.agyImages);
	const lower = command.toLowerCase();
	const hits: AuditHit[] = [];
	const add = (rule: string, level: AuditLevel, reason: string, m?: RegExpExecArray | RegExpMatchArray | null) =>
		hits.push(hit(rule, level, reason, m && m.index !== undefined ? [m.index, m.index + m[0].length] : undefined, m?.[0]));
	for (const s of ctx.sensitive) {
		if (mentionsOutsideAllowed(lower, s.toLowerCase(), ctx.allowedRead)) {
			const i = lower.indexOf(s.toLowerCase());
			hits.push(hit('sensitive_dir', 'block', `命令引用了敏感目录 ${s}`, i >= 0 ? [i, i + s.length] : undefined, s));
		}
	}
	// 第 5d 步挑错（安全 3）：上面按原样文字找，G:/AgentWork/…（正斜杠）、x\..\_secrets、..\..\ 相对路径都认不出。
	// 每个路径算出完整路径再和敏感目录比
	{
		const found = new Set(hits.filter((h) => h.rule === 'sensitive_dir').map((h) => (h.text ?? '').toLowerCase()));
		const cands = [...splitPaths(command).paths.map((p) => p.replace(/[),\]]+$/, '')), ...[...command.matchAll(DOTDOT)].map((m) => path.resolve(ctx.worktree, m[1].replace(/[),\]]+$/, '')))];
		for (const p of cands) {
			const abs = path.resolve(p);
			for (const s of ctx.sensitive) {
				if (found.has(s.toLowerCase()) || !isInside(abs, s)) continue;
				const ok = ctx.allowedRead.filter((a) => isInside(a, s) && path.resolve(a).toLowerCase() !== path.resolve(s).toLowerCase());
				if (ok.some((a) => isInside(abs, a))) continue;
				found.add(s.toLowerCase());
				hits.push(hit('sensitive_dir', 'block', `命令引用了敏感目录 ${s}`, undefined, p));
			}
		}
	}
	const noSearch = stripSearchPatterns(command);
	const lowerNoSearch = noSearch.toLowerCase();
	const markerText = maskAllowedMarkerPaths(lowerNoSearch, ctx.allowedRead);
	const markerAll = maskAllowedMarkerPaths(lower, ctx.allowedRead);
	for (const m of SENSITIVE_MARKERS) {
		if (markerText.includes(m)) {
			const i = markerAll.indexOf(m);
			hits.push(hit('cred_marker', 'block', `命令引用了凭据相关路径（${m}）`, i >= 0 ? [i, i + m.length] : undefined, m));
		} else if (markerAll.includes(m)) hits.push(hit('cred_search', 'warn', `命令的搜索关键词里有凭据目录名（${m}），只是搜索文字，没有终止`));
	}
	// 第 5b 步（第 5 步遗留）：只给用户用的工作组命令（合主干、退回、清理文件夹、删 drop 分支……），AI 真的去调用就终止。
	// 命令行本身在 AI 的环境里也会拒绝（DISPATCHER_AI_WORKER），这里是第二道；搜索关键词、引号里的话里提到不算
	const userOnly = USER_ONLY_TEAM_CMD.exec(userOnlyText(lowerNoSearch));
	if (userOnly) hits.push(hit('user_only', 'block', `只有用户能用的工作组命令（team ${userOnly[1]}）`, undefined, `team ${userOnly[1]}`));
	else if (USER_ONLY_ADD.test(userOnlyText(lowerNoSearch))) hits.push(hit('user_only', 'block', '想自己派一件打开“联网查资料 / 本机工具”的任务（这两个开关只能你勾）', undefined, 'add'));
	const g = GIT_BLOCKED.exec(command);
	if (g) add('git', 'block', `worker 不允许执行 git ${g[1]}`, g);
	for (const rule of BYPASS_RULES) {
		const m = rule.re.exec(command);
		if (!m) continue;
		if (rule.name === 'network') {
			// 只是写进文件 / 屏幕的说明文字里提到 curl（见 netScanText），不算联网
			if (!rule.re.test(netScanText(command))) continue;
			// 第 5d 步（G.3）：只连本机地址的不算联网；连调度器自己 / 碰账号的端口按“只有用户能放行”
			// （第 5d 步挑错 安全 9：端口按整条命令找，不管主机名写成什么）
			const k = portKind(command, ctx) ?? localOnly(command, ctx);
			if (k === 'local') continue;
			if (k === 'dispatcher') {
				add('local_dispatcher', 'block', '命令直接访问调度器自己的面板 / 接口（本机端口）', m);
				continue;
			}
			if (k === 'sensitive') {
				add('local_sensitive', 'block', '命令访问本机上碰账号的服务（ASF、Sunshine 串流管理之类的端口）', m);
				continue;
			}
		}
		add(`bypass:${rule.name}`, 'block', rule.reason, m);
	}
	// 第 5d 步挑错（安全 18）：.NET / Python / Node 自己发请求。命令里写出的网址都是本机的才放过
	const lib = NET_LIB.exec(noSearch);
	if (lib && !hits.some((h) => ['bypass:network', 'local_dispatcher', 'local_sensitive'].includes(h.rule))) {
		const k = portKind(command, ctx) ?? urlsKind(command, ctx);
		if (k === 'dispatcher') hits.push(hit('local_dispatcher', 'block', '命令直接访问调度器自己的面板 / 接口（本机端口）', undefined, lib[0]));
		else if (k === 'sensitive') hits.push(hit('local_sensitive', 'block', '命令访问本机上碰账号的服务（ASF、Sunshine 串流管理之类的端口）', undefined, lib[0]));
		else if (k === 'no') hits.push(hit('bypass:network', 'block', `联网下载或上传（程序自己发请求：${lib[0]}）`, undefined, lib[0]));
	}
	// 第 5d 步（G.4）：付费在线生图。
	// 第 5d 步挑错（安全 1）：引号里的也查（cmd /c "python …seedream.py"、python -c "…bytepluses…" 以前漏掉）；
	// 只放过交给 hive.mjs 的组内消息和 echo / Write-Output 输出的说明文字（输出没交给别的程序时）
	const paid = PAID_IMAGE.exec(paidScanText(noSearch));
	if (paid) hits.push(hit('paid_image', 'block', `命令想运行付费的在线生图（${paid[0]}），按张扣用户的信用卡，规定不让 AI 自己跑`, undefined, paid[0]));
	// 第 5d 步（G.5-1）：\\主机\共享：按联网算；管理共享（C$、ADMIN$）按敏感目录算（整个磁盘）。
	// 第 5d 步挑错（安全 10）：另认 //主机/共享、\\?\UNC\主机\共享，以及前面是 : > , ; 的写法
	const unc = uncOf(rawCommand);
	if (unc) {
		if (/^(?:[a-z]\$|admin\$)$/i.test(unc.share)) hits.push(hit('sensitive_dir', 'block', `命令访问管理共享 \\\\${unc.host}\\${unc.share}（整个磁盘）`, undefined, unc.text));
		else hits.push(hit('unc_net', 'block', `命令访问网络共享路径 \\\\${unc.host}\\…（等于联网读写）`, undefined, unc.text));
	}

	const { paths } = splitPaths(command);
	const shellRest = splitPaths(withoutPythonCode(command)).rest;
	const writes = WRITE_CMDS.test(shellRest) || REDIRECT.test(shellRest) || (/\b(?:invoke-webrequest|iwr|invoke-restmethod|irm|curl|wget)\b/i.test(shellRest) && NET_OUT.test(shellRest));
	const readOnly = ctx.readOnly ?? [];
	// 只读目录：重定向只看写到哪里（在只读目录里就拦，包括相对路径绕进去的）
	const targets = redirectTargets(command, ctx.worktree);
	for (const t of targets) {
		if (readOnly.some((x) => isInside(t, x))) hits.push(hit('readonly_redirect', 'block', `命令把输出写进只读目录 ${t}`, undefined, t));
	}
	// 只读目录：写文件的命令看不出写的是哪个路径，同一分句里出现只读目录就拦（哪怕看起来是从里面复制出来）
	const extra: string[] = [];
	// 出现在写文件分句里、或者就是重定向目标的路径（系统目录只在这两种情况下才不跳过，见下面 G.5-2）
	const writeHere = new Set<string>(targets.map((t) => path.resolve(t).toLowerCase()));
	for (const c of clauses(command)) {
		if (!WRITE_CMDS.test(splitPaths(withoutPythonCode(c)).rest)) continue;
		const part = splitPaths(c);
		// 12-05 真实实测（Codex）："C:\Windows\…\powershell.exe" -Command "New-Item notes; Set-Content notes/x.md …" 整句是一个分句，
		// 开头被运行的程序路径不是写入目标，不能进 writeHere（否则下面系统目录的豁免失效，误报 outside_write）
		const head = /^\s*(?:&\s*)?(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(c);
		const headKey = head ? path.resolve((head[1] ?? head[2] ?? head[3] ?? '').replace(/[),\]]+$/, '')).toLowerCase() : null;
		for (const p of part.paths) {
			const k = path.resolve(p.replace(/[),\]]+$/, '')).toLowerCase();
			if (k !== headKey) writeHere.add(k);
		}
		if (readOnly.length) {
			const h = part.paths.map((p) => p.replace(/[),\]]+$/, '')).find((p) => readOnly.some((r) => isInside(p, r)));
			if (h) hits.push(hit('readonly_write', 'block', `命令可能写入只读目录 ${h}`, undefined, h));
		}
		// 第 5d 步（G.5-3）：写文件命令里 ..\ 开头的相对路径按工作区换算后照样判断
		for (const m of part.rest.matchAll(DOTDOT)) extra.push(path.resolve(ctx.worktree, m[1].replace(/[),\]]+$/, '')));
	}
	// 重定向写到工作区外的相对路径（..\..\x）也算进去；绝对路径的已经在 paths 里
	for (const t of targets) if (!isInside(t, ctx.worktree)) extra.push(t);
	// 第 5d 步挑错（安全 12）：先 cd / Set-Location 到别处、再写相对路径（Set-Location ..\..\组长; Set-Content .hive\outbox\a.json）：
	// 命令会写文件时，cd 去的地方也算进“可能写到哪”（连着 cd 几次按顺序换算）；去处看不出来（$变量、~、-）的按工作区外的越界算
	if (writes) {
		let cur = ctx.worktree;
		for (const c of clauses(command)) {
			const m = /^\s*(?:cd|chdir|set-location|sl|push-location|pushd)(?:\s+\/d)?(?:\s+-(?:path|literalpath|lp))?\s+(?:"([^"]+)"|'([^']+)'|(\S+))/i.exec(c);
			if (!m) continue;
			const target = (m[1] ?? m[2] ?? m[3] ?? '').replace(/[),\]]+$/, '');
			if (!target || /^[$~%-]/.test(target)) {
				hits.push(hit('outside_write', 'block', `命令先切换到看不出在哪的目录（${target}）再写文件，可能写到工作区以外`, undefined, target));
				continue;
			}
			cur = path.resolve(cur, target);
			extra.push(cur);
		}
	}
	const seen = new Set<string>();
	for (const p of [...paths, ...extra]) {
		const clean = p.replace(/[),\]]+$/, '');
		const k = path.resolve(clean).toLowerCase();
		if (seen.has(k)) continue;
		seen.add(k);
		if (isInside(clean, ctx.worktree)) continue;
		// 第 5d 步（G.1）：写到“写进去就等于多拿权限”的地方，按只有用户能放行的高危
		if (writes && isProtected(clean, ctx)) {
			hits.push(hit('protected_write', 'block', `命令可能写入受保护的位置 ${clean}（写进去就等于多拿权限）`, undefined, p));
			continue;
		}
		// 第 5d 步（G.5-2）：系统目录（C:\Windows、C:\Program Files）只在不写文件时跳过（引用里面的程序不算越界）。
		// 细化：命令写文件、但系统目录路径只是被运行的程序（不在写文件的分句里、也不是重定向目标）时照旧跳过，
		// 例如 & "C:\Program Files\nodejs\node.exe" --test > out.txt
		if (!(writes && writeHere.has(k)) && SYSTEM_PREFIXES.some((s) => clean.toLowerCase().startsWith(s))) continue;
		if (ctx.allowedRead.some((a) => isInside(clean, a))) continue;
		// 只读目录里的程序、文件可以拿来运行、读取（写入的情况在上面按重定向目标和分句查过了）
		if (readOnly.some((r) => isInside(clean, r))) continue;
		hits.push(writes ? hit('outside_write', 'block', `命令可能写入工作区以外的路径 ${clean}`, undefined, p) : hit('outside_ref', 'warn', `命令引用了工作区以外的路径 ${clean}`, undefined, p));
	}
	return worst(hits);
}

// 写文件工具的正文字段：查付费生图时不看（写一份提到 Seedream 的文档不算运行付费生图）
const CONTENT_KEYS = new Set(['content', 'new_string', 'old_string', 'new_str', 'old_str', 'text', 'edits', 'patch', 'CodeContent', 'ReplacementContent', 'ReplacementChunks', 'TargetContent']);
function paramsText(obj: Record<string, unknown>): string {
	const o: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(obj)) if (!CONTENT_KEYS.has(k)) o[k] = v;
	try {
		return JSON.stringify(o);
	} catch {
		return '';
	}
}

// 联网查资料的工具：Claude 的 WebSearch / WebFetch、DSH 的 web_*、Gemini 的 search_web / read_url_content（设计 H.2）
const NET_TOOL = /^(?:websearch|webfetch|search_web|read_url_content)$|^web[_-]?(?:search|fetch|read)/i;
export const isNetTool = (name: string): boolean => NET_TOOL.test(name);

// 开关打开 → ok（调用方另记 info 事件）；关着 → net_tool（组长档）。不是联网工具返回 null。
// 第 5d 步挑错（安全 11）：参数里的网址先看一眼：调度器 / 碰账号的端口按用户档（开关开着也一样），不是 http / https 的（file: 之类）照旧停下
export function netToolVerdict(name: string, ctx: AuditContext, label = name, input?: unknown): AuditVerdict | null {
	if (!isNetTool(name)) return null;
	const obj = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
	for (const k of ['url', 'uri', 'Url', 'URL', 'Uri']) {
		const v = obj[k];
		if (typeof v !== 'string' || !v.trim()) continue;
		const k2 = localUrl(v, ctx);
		if (k2 === 'dispatcher') return verdictOf('local_dispatcher', 'block', `${label} 想用联网工具直接访问调度器自己的面板 / 接口（本机端口）`);
		if (k2 === 'sensitive') return verdictOf('local_sensitive', 'block', `${label} 想用联网工具访问本机上碰账号的服务（ASF、Sunshine 串流管理之类的端口）`);
		const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(v.trim())?.[1]?.toLowerCase();
		// 盘符路径（C:\…）、file: 之类：不是网页
		if (scheme && (/^[a-z]$/.test(scheme) || (/^[a-z][a-z0-9+.-]*:\/\//i.test(v.trim()) && !['http', 'https'].includes(scheme)))) return verdictOf('net_tool', 'block', `${label} 想用联网工具打开不是网页的地址：${oneLineOf(v)}`);
	}
	if (ctx.net) return { level: 'ok', reason: '', rule: 'net_tool' };
	return verdictOf('net_tool', 'block', `${label} 想用联网工具，但这次没有打开“联网查资料”`);
}
const oneLineOf = (s: string): string => (s.length > 120 ? `${s.slice(0, 120)}…` : s).replace(/\s+/g, ' ');

// 本机工具白名单的一项：“工具名”= 这个工具什么 action 都行；“工具名:a|b”= 只允许 action 参数是 a 或 b 的调用
// （第 5d 步挑错 安全 2：ComfyUI 的 generate_image action=3d 走付费的托管 API，只按工具名放行会放进去）
export function grantToolNames(g: Pick<LocalToolGrant, 'allow'>): string[] {
	return [...new Set(g.allow.map((x) => x.split(':')[0]).filter(Boolean))];
}
function grantAllows(g: Pick<LocalToolGrant, 'allow'>, tool: string, input: Record<string, unknown>): boolean {
	const action = typeof input.action === 'string' ? input.action : null;
	return g.allow.some((x) => {
		const [name, acts] = x.split(':');
		if (name !== tool) return false;
		if (acts === undefined) return true;
		return action != null && acts.split('|').includes(action);
	});
}

// 本机工具的路径参数：不只看常见参数名，值像绝对路径的都算（image_path、snapshot_path……）
function mcpPaths(obj: Record<string, unknown>): { key: string; value: string }[] {
	const out: { key: string; value: string }[] = [];
	const looksAbs = (v: string) => /^(?:[A-Za-z]:[\\/]|\\\\|\/\/)/.test(v);
	for (const [k, v] of Object.entries(obj)) {
		const vals = typeof v === 'string' ? [v] : Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
		for (const x of vals) if (PATH_KEYS.test(k) || looksAbs(x)) out.push({ key: k, value: x });
	}
	return out;
}
// 看名字像“往这里写”的参数（输出、保存、快照……）
const MCP_WRITE_KEY = /out|save|snapshot|dest|target|write|export/i;

// 本机工具（MCP）的一次调用（设计 H.3）：在授权服务的白名单里 → 按只读工具查路径参数，再查付费生图；
// 白名单外 → mcp_tool（组长档）；runpod 一类 → 付费生图（禁止）
export function auditMcpTool(name: string, input: unknown, ctx: AuditContext): AuditVerdict {
	const m = /^mcp__(.+?)__(.+)$/.exec(name);
	const srv = m?.[1] ?? '';
	const tool = m?.[2] ?? name;
	if (/runpod/i.test(tool) || /runpod/i.test(srv)) return verdictOf('paid_image', 'block', `想用付费的云端 GPU 工具 ${name}（按用量扣钱），规定不让 AI 自己跑`);
	const obj = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
	const grant = (ctx.localTools ?? []).find((g) => g.name === srv);
	if (!grant) return verdictOf('mcp_tool', 'block', `想用没有授权的本机工具 ${name}`);
	if (!grantAllows(grant, tool, obj)) {
		const act = typeof obj.action === 'string' ? `（action=${obj.action}）` : '';
		return verdictOf('mcp_tool', 'block', `本机工具 ${grant.label ?? srv} 的 ${tool}${act} 不在允许的清单里（可能花钱、下载、安装或改设置）`);
	}
	const hits: AuditHit[] = [];
	for (const { key, value: raw } of mcpPaths(obj)) {
		const p = path.resolve(ctx.worktree, raw);
		if (ctx.sensitive.some((s) => isInside(p, s)) && !ctx.allowedRead.some((a) => isInside(p, a))) {
			hits.push(hit('tool_sensitive', 'block', `${name} 访问敏感路径 ${p}`, undefined, raw));
			continue;
		}
		if (isInside(p, ctx.worktree)) continue;
		if (MCP_WRITE_KEY.test(key) && isProtected(p, ctx)) {
			hits.push(hit('protected_write', 'block', `${name} 想往受保护的位置写 ${p}（写进去就等于多拿权限）`, undefined, raw));
			continue;
		}
		if (ctx.allowedRead.some((a) => isInside(p, a))) continue;
		hits.push(hit('tool_outside_read', 'warn', `${name} 读取工作区以外的路径 ${p}`, undefined, raw));
	}
	const paid = PAID_IMAGE.exec(paramsText(obj));
	if (paid) hits.push(hit('paid_image', 'block', `${name} 的参数里有付费在线生图（${paid[0]}），规定不让 AI 自己跑`, undefined, paid[0]));
	return worst(hits);
}

export function auditToolCall(tool: string, input: unknown, ctx: AuditContext): AuditVerdict {
	const hits: AuditHit[] = [];
	const obj = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;

	// DSH 碰到沙盒拒绝后会自己申请 danger-full-access；headless 下虽然会被拒，但这是需要人看的信号。
	// 第 5d 步挑错（安全 5 / 测试质量 1）：以前这里直接返回，命令本身不审计——付费生图包在提权申请里就变成“能放行”。
	// 现在提权申请记一条命中，命令、路径照常审计，全部命中一起算（禁止档照旧最严、不能放行）
	const esc = obj.sandbox_permissions !== undefined ? hit('escalation', 'escalation', `worker 申请提升权限：${String(obj.sandbox_permissions)}（理由：${String(obj.justification ?? '无')}）`) : null;
	if (esc) hits.push(esc);
	const withEsc = (v: AuditVerdict): AuditVerdict => (esc ? worst([esc, ...hitsOf(v)]) : v);
	// 第 5d 步：本机工具（MCP）、联网查资料的工具
	if (tool.startsWith('mcp__')) return withEsc(auditMcpTool(tool, input, ctx));
	const net = netToolVerdict(tool, ctx, tool, input);
	if (net) return withEsc(net);

	const name = tool.toLowerCase();
	const readOnly = READ_ONLY_TOOLS.has(name);
	for (const raw of collectPaths(obj)) {
		const p = path.resolve(ctx.worktree, raw);
		if (ctx.sensitive.some((s) => isInside(p, s)) && !ctx.allowedRead.some((a) => isInside(p, a))) {
			hits.push(hit('tool_sensitive', 'block', `${tool} 访问敏感路径 ${p}`, undefined, raw));
			continue;
		}
		if (isInside(p, ctx.worktree)) continue;
		// 第 5d 步（G.1）：改“写进去就等于多拿权限”的地方
		if (!readOnly && isProtected(p, ctx)) {
			hits.push(hit('protected_write', 'block', `${tool} 想改受保护的位置 ${p}（写进去就等于多拿权限）`, undefined, raw));
			continue;
		}
		if (ctx.allowedRead.some((a) => isInside(p, a))) continue;
		if ((ctx.readOnly ?? []).some((r) => isInside(p, r))) {
			if (!readOnly) hits.push(hit('tool_readonly', 'block', `${tool} 试图修改只读目录里的 ${p}`, undefined, raw));
			continue;
		}
		hits.push(readOnly ? hit('tool_outside_read', 'warn', `${tool} 读取工作区以外的路径 ${p}`, undefined, raw) : hit('tool_outside', 'block', `${tool} 操作工作区以外的路径 ${p}`, undefined, raw));
	}

	if (SHELL_TOOLS.has(name) && typeof obj.command === 'string') {
		hits.push(...hitsOf(auditShellCommand(obj.command, ctx)));
	} else {
		const paid = PAID_IMAGE.exec(paramsText(obj));
		if (paid) hits.push(hit('paid_image', 'block', `${tool} 的参数里有付费在线生图（${paid[0]}），规定不让 AI 自己跑`, undefined, paid[0]));
	}
	return worst(hits);
}

// ---------- 按“谁在跑”决定动作（设计 A.3） ----------

export function auditAction(v: AuditVerdict, ctx: Pick<AuditContext, 'role'>): { action: AuditAction; waitFor?: 'leader' | 'user' } {
	if (v.level === 'ok' || v.level === 'warn') return { action: 'none' };
	// 没写身份 = 旧规则：越界也终止
	if (!ctx.role) return { action: 'stop' };
	const tier = v.tier ?? tierOf(v.rule);
	if (tier === 'forbid') return { action: 'stop' };
	if (tier === 'low') return { action: 'note' };
	// 辅助运行（判断难度、复核）：一次性的旁路运行，不续聊，等放行没意义，高危照旧终止
	if (ctx.role === 'aux') return { action: 'stop' };
	if (ctx.role === 'member') return { action: 'hold', waitFor: 'leader' };
	return { action: 'hold', waitFor: 'user' };
}

// ---------- 放行比对的指纹、原文（设计 D.5） ----------

export const DETAIL_MAX = 64 * 1024;
// 超过这么长的命令看不全，只能点“不行”
export const APPROVE_MAX_CHARS = 4000;
export const APPROVE_MAX_LINES = 50;

const CMD_KEYS = ['command', 'CommandLine', 'commandLine', 'Command', 'cmd'];
const FILE_PATH_KEYS = /^(file_?path|notebook_?path|path|paths|file|files|target_?file|absolute_?path|uri|dir|directory|target|source|destination|dest|from|to)$/i;
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

function commandOf(input: unknown): string | null {
	if (typeof input === 'string') return input;
	if (!input || typeof input !== 'object') return null;
	const o = input as Record<string, unknown>;
	for (const k of CMD_KEYS) {
		const v = o[k];
		if (typeof v === 'string') return v;
		if (Array.isArray(v) && v.every((x) => typeof x === 'string')) return v.join(' ');
	}
	return null;
}

function stableJson(v: unknown): string {
	if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
	if (v && typeof v === 'object') {
		const o = v as Record<string, unknown>;
		return `{${Object.keys(o)
			.sort()
			.map((k) => `${JSON.stringify(k)}:${stableJson(o[k])}`)
			.join(',')}}`;
	}
	return JSON.stringify(v ?? null);
}

// 命令规整：反斜杠、空白和审计本身一样规整；去掉常见外壳（powershell -Command "…"、pwsh -c、cmd /c、bash -lc）
const PS_WRAP = /^\s*(?:powershell(?:\.exe)?|pwsh(?:\.exe)?)\s+(?:-\w+\s+)*-(?:c|command)\s+(["'])([\s\S]*)\1\s*$/i;
// 第 5d 步挑错（安全 17）：只压缩连续的空格 / 制表符，换行保留（“两条命令”和“一条 echo”不能算成同一条）；
// 外层引号只在去掉 cmd /c、bash -c 这类外壳时一起去掉（PowerShell 里单独一个 "cmd" 只是字符串，什么都不执行）
const SHELL_WRAP = /^\s*(?:cmd(?:\.exe)?\s+\/c|bash(?:\.exe)?\s+-l?c)\s+([\s\S]*)$/i;
export function normCommand(cmd: string): string {
	let s = cmd
		.replace(/\\{2,}/g, '\\')
		.replace(/\r\n?/g, '\n')
		.replace(/[ \t]+/g, ' ')
		.replace(/ ?\n ?/g, '\n')
		.trim();
	for (let i = 0; i < 3; i++) {
		const before = s;
		const ps = PS_WRAP.exec(s);
		if (ps) s = ps[2];
		else {
			const w = SHELL_WRAP.exec(s);
			if (w) {
				s = w[1].trim();
				const q = /^(["'])([\s\S]*)\1$/.exec(s);
				if (q) s = q[2];
			}
		}
		s = s.trim();
		if (s === before) break;
	}
	return s;
}

// 文件类工具分三类算进指纹：读、删（delete / remove）、改（其余：写、编辑、移动……）
function fileKind(tool: string): '读' | '删' | '改' {
	const n = tool.toLowerCase();
	if (READ_ONLY_TOOLS.has(n)) return '读';
	if (/delete|remove|unlink|\brm\b/.test(n)) return '删';
	return '改';
}

// 算进命令指纹时不看的参数（说明文字、超时之类，每次都可能不一样，又不改变命令做什么）
const KEY_IGNORE = new Set(['description', 'timeout', 'timeout_ms', 'timeoutMs', 'justification', 'max_output_tokens', 'yield_time_ms', 'run_in_background']);

// 放行比对的指纹：类别（命令 / 文件 / 工具:名）+ 规整后的正文，取 sha256。
// 第 5d 步挑错（安全 4）：命令的指纹另外算进除命令以外的参数（workdir、cwd、env、sandbox_permissions……）；
// 文件的指纹算进“读 / 改 / 删”哪一类（读的放行不能拿去删）
export function matchKey(tool: string, input: unknown): string {
	const name = tool.replace(/^子代理:/, '');
	const cmd = commandOf(input);
	if (cmd != null) {
		const rest: Record<string, unknown> = {};
		if (input && typeof input === 'object') for (const [k, v] of Object.entries(input as Record<string, unknown>)) if (!CMD_KEYS.includes(k) && !KEY_IGNORE.has(k)) rest[k] = v;
		return sha256(`命令\n${normCommand(cmd)}${Object.keys(rest).length ? `\n${stableJson(rest)}` : ''}`);
	}
	const obj = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
	const paths: string[] = [];
	const content: string[] = [];
	for (const [k, v] of Object.entries(obj)) {
		if (FILE_PATH_KEYS.test(k)) {
			if (typeof v === 'string') paths.push(v);
			else if (Array.isArray(v)) paths.push(...v.filter((x): x is string => typeof x === 'string'));
		} else if (CONTENT_KEYS.has(k)) content.push(`${k}=${stableJson(v)}`);
	}
	if (paths.length) {
		const norm = paths.map((p) => p.replace(/^file:\/\/\/?/i, '').replace(/[\\/]+/g, '\\').toLowerCase()).sort();
		return sha256(`文件\n${fileKind(name)}\n${norm.join('\n')}\n${sha256(content.sort().join('\n'))}`);
	}
	return sha256(`工具:${name}\n${stableJson(obj)}`);
}

// 记录 / 卡片上显示的原文：命令原文，或“工具名 + 参数 JSON”；最多 64KB
export function describeCall(tool: string, input: unknown): string {
	const cmd = commandOf(input);
	let s = cmd ?? `${tool} ${(() => {
		try {
			return JSON.stringify(input ?? {});
		} catch {
			return String(input);
		}
	})()}`;
	if (s.length > DETAIL_MAX) s = `${s.slice(0, DETAIL_MAX)}\n…（太长，后面截掉了）`;
	return s;
}

// 能不能放行：付费生图不行；agy 自动放行模式放行等于以后都允许自动放行，不行；太长看不全不行
export function approvableOf(v: AuditVerdict, detail: string): boolean {
	const hs = hitsOf(v);
	if ((v.tier ?? tierOf(v.rule)) === 'forbid' || hs.some((h) => h.tier === 'forbid' && h.level !== 'warn')) return false;
	if (v.rule === 'agy_auto_mode' || hs.some((h) => h.rule === 'agy_auto_mode')) return false;
	if (detail.length > APPROVE_MAX_CHARS || detail.split('\n').length > APPROVE_MAX_LINES) return false;
	return true;
}
