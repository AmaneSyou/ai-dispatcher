// 三级权限（架构第 14 节 + 第 26A 节用户的决定）。级别一律由调度器算，AI 在信里写的级别不看。
//   0 级：要改的文件本来就在这件活的允许范围里 → 回“不用申请”
//   1 级：项目里别的文件（合法路径、不碰受保护规则、不碰交接文档）→ 组长批
//   2 级：删除、改受保护文件、安装、联网下载、读项目外的目录，或路径不合规 → 你在面板 / 命令行批（组员先做别的）
//   不能申请：碰凭据目录、调度器自己的目录
// 批准后放开的只是“这件活的允许范围 / 受保护例外 / 只读目录”，不放松任何沙盒。
// 安装 / 联网下载批准后（用户 12-04 定）：原样代跑组员写的那一条命令；装命令行工具（--target tools）在共用工具文件夹里跑，
// 项目依赖在组员隔间里跑。真的执行只在持有运行锁的调度器里（中转），面板 / 命令行只写数据库
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { auditShellCommand } from '../audit.ts';
import type { Config, ProjectConfig } from '../config.ts';
import { DEFAULT_PROTECTED, sensitiveDirs, teamOf } from '../config.ts';
import type { Store, Task } from '../db.ts';
import { gateEnv } from '../gates.ts';
import { git } from '../git.ts';
import { matchAny } from '../glob.ts';
import { isInside, run, tail } from '../util.ts';
import { inScope, overlaps } from './claims.ts';
import type { CmdCtx, CmdHandler, CmdOutcome } from './commands.ts';
import { teamLayout } from './dirs.ts';
import { normClaimPath } from './paths.ts';
import { denyLine, expireLine, forbidLine, grantLine, noNeedLine, REQUEST_KIND_LABEL, requestWhat, runFailLine, runOkLine, seatShort, toUserLine } from './plain.ts';
import type { MemberRow, MessageRow, TeamRow } from './store.ts';
import { closeIssues, getMember, getMessage, getTeam, insertMessage, membersOf, openIssue, setMessageData, setReply, tx, updateMember } from './store.ts';

// bad = 写法不对（让组员改写法再发，不进“等批准”）
export type PermLevel = 0 | 1 | 2 | 'deny' | 'bad';
export type PermJudge = { level: PermLevel; why: string; paths: string[] };

// 交接文档只能由收尾流程写（第 21 节），组员申请改它一律要你批
export const HANDOFF_DOCS = 'docs/工作组交接/**';
// 装项目依赖会改到的锁文件。代跑（installMode=raw）只把这次代跑实际改到的那几个文件加进受保护例外，并记下内容的哈希，
// 之后组员再改就算改了受保护文件（验收时比对）；你自己运行（manual）时调度器看不到改了什么，才整类放开
export const LOCK_GLOBS = ['**/package-lock.json', '**/pnpm-lock.yaml', '**/yarn.lock', '**/*.lock'];
// 安装时会被包管理器读取、能让它执行任意程序或换下载源的配置。隔间里有没提交的这类改动就不代跑；工作组的活验收时也当受保护文件
// （.npmrc、.yarnrc、pnpm-workspace.yaml 已在默认受保护规则里）
export const INSTALL_HOOK_GLOBS = ['**/.npmrc', '**/.yarnrc', '**/.yarnrc.yml', '**/.yarn/**', '**/.pnpmfile.cjs', '**/.pnpmfile.mjs', '**/pnpm-workspace.yaml', '**/bunfig.toml', '**/pip.conf', '**/pip.ini', '**/.pypirc'];
// package.json 里安装时会自动运行的脚本
const LIFECYCLE = /^(pre|post)?(install|prepare|prepublish|uninstall|pack)$/;
const DEP_FILES = ['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'requirements.txt'];
// 2 级申请多久没人处理就过期（不会自动批准）
export const USER_REQUEST_TTL_MS = 24 * 60 * 60_000;
// 两次没处理就自动拒绝的是 1 级申请（组长漏了）；2 级只等你
export const LEADER_SKIP_LIMIT = 2;

const tagOf = (m: Pick<MessageRow, 'id'>) => `R${m.id}`;

// 代跑的那一条命令：只能是单独一条命令（不能拼接、重定向、引用环境变量），一行、不太长。
// 不合规返回原因（给组员看的大白话），合规返回 null
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
export function checkRunCommand(cmd: string): string | null {
	const c = cmd.trim();
	if (!c) return '没写要运行的命令（例如 --cmd "pnpm add dayjs"）';
	if (c.length > 300) return '命令太长（最多 300 字）';
	if (/[\r\n]/.test(c)) return '命令只能写一行';
	// 第 4 步挑错：终端控制符（ESC 等）、方向控制符、零宽字符、行 / 段分隔符能让“显示出来的命令”和“实际运行的命令”对不上
	// （命令行里清行重写、面板里倒着显示 / 假换行）。一条安装命令本来就用不到它们，一律不收
	if (INVISIBLE.test(c)) return '命令里有看不见的控制字符（终端控制符、方向控制符、零宽字符等），只能用普通文字写';
	if (/[;&|<>`^]|\$\(|%[^%\s]*%/.test(c)) return '命令里不能有 ; & | < > ` ^ $( %变量% 这类符号：只能是单独一条命令，不能拼接、重定向';
	if (/[\\/:]/.test(firstWord(c))) return '命令要以程序名开头（例如 pnpm、pip、curl.exe），不能写程序的路径';
	return null;
}

// 命令的第一个词（程序名），带引号的取引号里面
export function firstWord(cmd: string): string {
	const c = cmd.trim();
	const m = c.startsWith('"') ? /^"([^"]*)"/.exec(c) : /^(\S+)/.exec(c);
	return m ? m[1] : '';
}

// 批准前要让你特别注意的地方（写进申请、显示在批准的地方）。只提醒，不拦
export function cmdWarnings(cmd: string, target: string): string[] {
	const c = ` ${cmd.trim().toLowerCase()} `;
	const w = firstWord(cmd).toLowerCase().replace(/\.(exe|cmd|bat)$/, '');
	const out: string[] = [];
	if (['node', 'python', 'python3', 'py', 'powershell', 'pwsh', 'cmd', 'bash', 'sh', 'wscript', 'cscript', 'mshta', 'rundll32', 'regsvr32'].includes(w) || /\s(-e|--eval|-c|-enc|-encodedcommand|-command|\/c|\/k)\s/.test(c)) {
		out.push('这条命令会直接执行一段代码，不只是装东西');
	}
	if (/\s(-g|--global)\s/.test(c) || ['cargo', 'winget', 'choco', 'scoop', 'go', 'gem', 'dotnet'].includes(w) || (/^(pip|pip3|py|python|python3)$/.test(w) && / install /.test(c) && !/ (--target|-t|--prefix|--root) /.test(c))) {
		out.push(target === 'tools' ? '这条命令会装进系统或用户目录，不会装进共用工具文件夹' : '这条命令会装进系统或用户目录，不只是这个隔间');
	}
	if (/https?:\/\//.test(c) || / --(registry|index-url|extra-index-url|source)\b/.test(c)) out.push('命令里指定了下载地址 / 下载源，看清楚是不是可信的网站');
	return out;
}

// 工作组的活的受保护规则：默认的 + 项目的 + 安装时会被读取的包管理器配置（验收时 src/team/gates.ts 也按这一份查）
export function protectedOf(project: ProjectConfig | undefined): string[] {
	return [...DEFAULT_PROTECTED, ...(project?.protected ?? []), ...INSTALL_HOOK_GLOBS];
}

// 申请的路径是不是碰到凭据目录 / 调度器自己的目录（相对路径按组员隔间算）
function touchesSensitive(cfg: Config, cell: string, raw: string): boolean {
	const abs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(cell, raw);
	return hitsSensitive(cfg, abs);
}
const hitsSensitive = (cfg: Config, abs: string): boolean => sensitiveDirs(cfg).some((s) => isInside(abs, s) || isInside(s, abs));

// “读项目外的目录”只认普通的盘符完整路径，而且要真的存在；返回按真实位置解析后的路径（目录联接、短名都解开），
// 或者不行的原因。\\ 开头（网络 / \\?\ / \\.\）、盘符以外的冒号（文件流）、某一段以点或空格结尾，这些写法会让同一个目录换个样子绕过检查
export function checkOutsidePath(cfg: Config, raw: string): { ok: true; real: string } | { ok: false; level: 'bad' | 'deny'; why: string } {
	const p = raw.trim();
	if (/^[\\/]{2}/.test(p)) return { ok: false, level: 'bad', why: `${p}：不能用 \\\\ 开头的网络 / 设备路径，写普通的盘符路径（例如 D:\\资料）` };
	if (!/^[A-Za-z]:[\\/]/.test(p)) return { ok: false, level: 'bad', why: `${p}：读项目外的目录要写盘符开头的完整路径（例如 D:\\资料）` };
	if (p.slice(2).includes(':')) return { ok: false, level: 'bad', why: `${p}：路径里除了盘符后面不能再有冒号` };
	if (p.split(/[\\/]/).some((seg) => seg !== '.' && seg !== '..' && /[. ]$/.test(seg))) return { ok: false, level: 'bad', why: `${p}：路径的某一段以点或空格结尾，换个正常的写法` };
	const abs = path.resolve(p);
	if (hitsSensitive(cfg, abs)) return { ok: false, level: 'deny', why: `${p} 在凭据或调度器自己的目录里` };
	let real: string;
	try {
		real = fs.realpathSync.native(abs);
	} catch {
		return { ok: false, level: 'bad', why: `${p}：这个路径不存在` };
	}
	if (hitsSensitive(cfg, real)) return { ok: false, level: 'deny', why: `${p} 实际指向 ${real}，在凭据或调度器自己的目录里` };
	return { ok: true, real };
}

// 座位的只读目录每一轮开工时再按同样的规则查一遍（批准以后目录被换成联接也能发现）：不合格的去掉
export function safeReadRoots(cfg: Config, roots: string[]): string[] {
	return roots.flatMap((r) => {
		const c = checkOutsidePath(cfg, r);
		return c.ok ? [c.real] : [];
	});
}

// 算级别（第 14.1 节的表）。task = 组员现在在做的活（没有就按“范围外”算）
export function judgeRequest(cfg: Config, project: ProjectConfig | undefined, task: Pick<Task, 'allow'> | null, member: Pick<MemberRow, 'dir'>, kind: string, rawPaths: string[]): PermJudge {
	for (const p of rawPaths) {
		if (touchesSensitive(cfg, member.dir, p)) return { level: 'deny', why: `${p} 在凭据或调度器自己的目录里`, paths: [] };
	}
	if (kind === 'outside') {
		if (!rawPaths.length) return { level: 'bad', why: '没写要读哪个目录（--paths D:\\资料）', paths: [] };
		const real: string[] = [];
		for (const p of rawPaths) {
			const c = checkOutsidePath(cfg, p);
			if (!c.ok) return { level: c.level, why: c.why, paths: [] };
			real.push(c.real);
		}
		return { level: 2, why: '读项目外的目录要用户批', paths: real };
	}
	if (kind !== 'files') return { level: 2, why: `${REQUEST_KIND_LABEL[kind] ?? kind}要用户批`, paths: normOrRaw(member.dir, rawPaths) };
	if (!rawPaths.length) return { level: 2, why: '没写要改哪些文件', paths: [] };
	const shown: string[] = [];
	let level: PermLevel = 0;
	const prot = protectedOf(project);
	for (const raw of rawPaths) {
		let show: string;
		try {
			show = normClaimPath(member.dir, raw).show;
		} catch (e) {
			return { level: 2, why: `路径不合规或在项目外：${e instanceof Error ? e.message : String(e)}`, paths: rawPaths };
		}
		shown.push(show);
		const bare = show.replace(/\/$/, '');
		if (matchAny(bare, prot) || matchAny(show, prot)) return { level: 2, why: `${show} 是受保护的文件`, paths: shown };
		// 交接文档：目录、通配（docs/、docs/**、**）只要可能盖到它就要你批
		if (overlaps(bare, HANDOFF_DOCS) || overlaps(show, HANDOFF_DOCS)) return { level: 2, why: `${show} 会碰到工作组交接文档`, paths: shown };
		if (!task || !inScope(show, task.allow)) level = 1;
	}
	return { level, why: level === 0 ? '都在这件活的允许范围里' : '项目里别的文件，组长批', paths: shown };
}

function normOrRaw(cell: string, raws: string[]): string[] {
	return raws.map((r) => {
		try {
			return normClaimPath(cell, r).show;
		} catch {
			return r;
		}
	});
}

const argText = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');
function argPaths(v: unknown): string[] {
	const xs = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[,，]/) : [];
	return xs
		.filter((x): x is string => typeof x === 'string')
		.map((x) => x.trim().slice(0, 300))
		.filter(Boolean)
		.slice(0, 20);
}

const rep = (ok: boolean, code: string, text: string): CmdOutcome['reply'] => ({ ok, code, text });

// 组员 request 的处理（挂在 TeamHooks.request 上）。isRunning：这个座位此刻在不在跑（批下来后座位状态回“在干活”还是“空闲”）
export function requestHandler(): CmdHandler {
	return (ctx: CmdCtx): CmdOutcome => {
		const { cfg, store, member, task, team } = ctx;
		const from = seatShort(member);
		const kinds = Object.keys(REQUEST_KIND_LABEL);
		const kind = argText(ctx.msg.args.kind, 20).toLowerCase();
		const badArgs = (text: string): CmdOutcome => ({
			row: { dst: 'leader', kind: 'system', state: 'refused', task_id: task?.id ?? null, plain: `【系统】${from}的 request 写法不对，没执行：${text}` },
			reply: rep(false, 'BAD_ARGS', text),
		});
		if (!kinds.includes(kind)) return badArgs(`--kind 只能写 ${kinds.join(' / ')}`);
		const why = (ctx.msg.body ?? '').trim();
		if (!why) return badArgs('要写理由：先把理由写进文件，再 request ... --file 文件');
		const paths = argPaths(ctx.msg.args.paths);
		const pkg = argText(ctx.msg.args.package, 200) || null;
		const cmd = argText(ctx.msg.args.cmd, 400) || null;
		const target = ctx.msg.args.target === 'tools' ? 'tools' : 'project';
		if (kind === 'install' || kind === 'net') {
			if (!cmd && !pkg) return badArgs('安装 / 下载要写清楚运行哪条命令：--cmd "pnpm add dayjs"（装命令行工具再加 --target tools）');
			const bad = cmd ? checkRunCommand(cmd) : null;
			if (bad) return badArgs(bad);
		}
		// 代跑的命令也按审计规则查一遍：引用凭据目录、调度器自己的目录的直接不能申请
		const audit = cmd ? auditShellCommand(cmd, { worktree: member.dir, sensitive: sensitiveDirs(cfg), allowedRead: [] }) : null;
		const project = cfg.projects[team.project];
		// （审计规则里“联网下载”之类的拦截是给 AI 自己跑命令用的，这里本来就是申请联网 / 安装，只当提醒）
		const auditDeny = audit?.level === 'block' && /敏感目录|凭据/.test(audit.reason);
		const j: PermJudge = auditDeny ? { level: 'deny', why: audit.reason, paths: [] } : judgeRequest(cfg, project, task, member, kind, paths);
		if (j.level === 'bad') return badArgs(j.why);
		const what = requestWhat(kind, j.paths.length ? j.paths : paths, pkg, cmd);
		const wait = Number(ctx.msg.args.wait) || 0;
		const warn = cmd ? [...cmdWarnings(cmd, target), ...(audit && audit.level !== 'ok' && !auditDeny && !/联网/.test(audit.reason) ? [audit.reason] : [])] : [];
		const data = { kind, paths: j.paths.length ? j.paths : paths, package: pkg, cmd, target, wait, why: j.why, ...(warn.length ? { warn } : {}), ...(ctx.msg.encoding_note ? { encoding_note: ctx.msg.encoding_note } : {}) };
		const base = { kind: 'request', task_id: task?.id ?? null, body: why, data };
		if (j.level === 'deny') {
			return { row: { ...base, dst: 'leader', state: 'refused', plain: forbidLine(from, what, j.why) }, reply: rep(false, 'DENIED', `这个不能申请：${j.why}。换个做法，拿不准就 ask 组长`) };
		}
		if (j.level === 0) {
			return { row: { ...base, dst: 'all', state: 'done', level: 0, plain: noNeedLine(from, what) }, reply: rep(true, 'OK', `不用申请：${(j.paths.length ? j.paths : paths).join('、')} 本来就在你这件活的范围里，直接改（改之前先 claim）`) };
		}
		if (j.level === 1) {
			updateMember(store, member.id, { state: 'waiting_perm' });
			return {
				row: { ...base, dst: 'leader', state: 'pending', level: 1, plain: `【权限】${from}申请${what}，理由：${why.replace(/\s+/g, ' ').slice(0, 80)}（等组长批）` },
				reply: null,
				ack: true,
				after: (id) => openIssue(store, team.id, { kind: 'perm_wait', title: `${from}申请${what}（R${id}，等组长批）`, owner: 'leader', taskId: task?.id ?? null, memberId: member.id, ref: `req:${id}`, msgId: id, at: ctx.at }),
			};
		}
		// 2 级：马上回“要用户批，先做别的”；批下来的结果是同一封信的第二次回复（re-<编号>-v2.json），在收件箱里。
		// 给你看的那一行写整条命令、在哪个文件夹运行、要注意的地方（第 26A 节：批准的地方显示整条命令）
		const userWhat = `${requestWhat(kind, j.paths.length ? j.paths : paths, pkg, cmd, 400)}${cmd ? `（在 ${target === 'tools' ? `共用工具文件夹 ${teamOf(cfg).sharedToolsDir}` : `${from}的隔间 ${member.dir}`} 里运行）` : ''}${warn.length ? `。注意：${warn.join('；')}` : ''}`;
		return {
			row: { ...base, dst: 'user', state: 'pending', level: 2, plain: toUserLine(from, userWhat) },
			reply: null,
			after: (id) => {
				setReply(store, id, {
					v: 1,
					client_id: ctx.msg.client_id,
					ok: true,
					code: 'TO_USER',
					text: `这件事要用户在面板上批（申请编号 R${id}），先做别的。批没批的结果会进收件箱，过一会儿运行 inbox 看`,
					data: { tag: `R${id}` },
				});
				store.db.prepare('update team_messages set plain = ? where id = ?').run(toUserLine(from, userWhat, `R${id}`), id);
				openIssue(store, team.id, { kind: 'perm_wait', title: `${from}申请${what}（R${id}，等你批）`, owner: 'user', taskId: task?.id ?? null, memberId: member.id, ref: `req:${id}`, msgId: id, at: ctx.at });
			},
		};
	};
}

// 批准后放开范围（文件 → 这件活的 allow；受保护 → exempt；项目外目录 → 座位的只读目录；安装项目依赖 → 依赖文件，锁文件见 LOCK_GLOBS 的说明）。
// 只放开写法合规的：项目里的相对路径（规范化过的）、项目外的盘符完整路径；不合规的路径批了也不放开
function widen(store: Store, cfg: Config, msg: MessageRow, member: MemberRow | null): string {
	const d = msg.data ?? {};
	const kind = String(d.kind ?? '');
	const raw = Array.isArray(d.paths) ? (d.paths as string[]) : [];
	const cell = member?.dir ?? '';
	const paths =
		kind === 'outside'
			? safeReadRoots(cfg, raw)
			: raw.flatMap((r) => {
					try {
						return cell ? [normClaimPath(cell, r).show] : [];
					} catch {
						return [];
					}
				});
	if (['files', 'delete', 'protected', 'outside'].includes(kind) && !paths.length) return `但路径写法不合规（${raw.join('、') || '空'}），没有放开任何东西，按规范的写法再申请一次`;
	const t = msg.task_id ? store.getTask(msg.task_id) : null;
	const addAllow = (xs: string[]) => {
		if (!t || !t.allow.length) return;
		store.updateTask(t.id, { allow: [...new Set([...t.allow, ...xs])] });
	};
	if (kind === 'files' || kind === 'delete') {
		addAllow(paths);
		return `现在可以${kind === 'delete' ? '删' : '改'} ${paths.join('、')}`;
	}
	if (kind === 'protected') {
		addAllow(paths);
		if (t) store.updateTask(t.id, { exempt: [...new Set([...(store.getTask(t.id)?.exempt ?? []), ...paths])] });
		return `现在可以改受保护的 ${paths.join('、')}（只限这件活）`;
	}
	if (kind === 'outside') {
		if (member) updateMember(store, member.id, { read_roots: [...new Set([...member.read_roots, ...paths])] });
		return `下一轮起可以读 ${paths.join('、')}（只读）`;
	}
	if ((kind === 'install' || kind === 'net') && d.target !== 'tools') {
		addAllow(DEP_FILES);
		// 你自己运行（不代跑）：调度器不知道会改哪些锁文件，整类放开
		if (t && teamOf(cfg).installMode !== 'raw') store.updateTask(t.id, { exempt: [...new Set([...(store.getTask(t.id)?.exempt ?? []), ...LOCK_GLOBS])] });
	}
	return '';
}

function seatOfSrc(store: Store, teamId: number, src: string): MemberRow | null {
	const m = /^member:(\d+)$/.exec(src);
	return m ? (membersOf(store, teamId).find((x) => x.role === 'member' && x.idx === Number(m[1])) ?? null) : null;
}

// 座位这一轮是不是在跑（和 TeamHub.isRunning 同一个算法；面板 / 命令行进程里也能用）
export const seatRunning = (m: Pick<MemberRow, 'run_started_at' | 'run_ended_at'>): boolean =>
	Boolean(m.run_started_at && (!m.run_ended_at || Date.parse(m.run_ended_at) < Date.parse(m.run_started_at)));

// 批复以后座位不再“等批准”（还有别的没回答的问题 / 申请就保持）
export function unblockSeat(store: Store, teamId: number, member: MemberRow | null, running: boolean): void {
	if (!member || member.state !== 'waiting_perm') return;
	const still = store.db
		.prepare(`select count(*) as n from team_messages where team_id = ? and src = ? and ((kind = 'ask' and state = 'open') or (kind = 'request' and state = 'pending' and level = 1))`)
		.get(teamId, `member:${member.idx}`) as { n: number };
	if (Number(still.n) > 0) return;
	updateMember(store, member.id, { state: running ? 'working' : 'idle' });
}

export type Decision = 'grant' | 'deny' | 'done';

export class PermError extends Error {
	code: string;
	constructor(code: string, message: string) {
		super(message);
		this.code = code;
	}
}

// 批 / 拒一个申请。by = leader（只能批 1 级）或 user（1、2 级都行）。只改数据库：回复由中转写进组员收件箱；
// 要代跑命令的只标“等运行”，由中转去跑。返回给组聊的一句话
export function decideRequest(
	store: Store,
	cfg: Config,
	o: { teamId: number; msgId: number; decision: Decision; by: 'leader' | 'user'; note?: string; at: string; running?: (m: MemberRow) => boolean },
): string {
	// 整个判断和修改放在一个事务里（begin immediate）：面板、命令行、组长同时批同一个申请时，后到的读到的已经不是 pending
	return tx(store, () => decideInTx(store, cfg, o));
}

function decideInTx(store: Store, cfg: Config, o: { teamId: number; msgId: number; decision: Decision; by: 'leader' | 'user'; note?: string; at: string; running?: (m: MemberRow) => boolean }): string {
	const msg = getMessage(store, o.msgId);
	if (!msg || msg.team_id !== o.teamId || msg.kind !== 'request') throw new PermError('NOT_FOUND', `本组没有申请 R${o.msgId}`);
	if (msg.state !== 'pending') throw new PermError('NOT_FOUND', `申请 R${o.msgId} 已经处理过了（${({ granted: '批准了', denied: '拒绝了', done: '用户自己处理了', expired: '作废了' } as Record<string, string>)[msg.state ?? ''] ?? msg.state}）`);
	if (o.by === 'leader' && msg.level !== 1) throw new PermError('NEED_USER', `R${o.msgId} 是要用户批的申请（${REQUEST_KIND_LABEL[String(msg.data?.kind)] ?? ''}），组长批了不算，等用户在面板上批`);
	const member = seatOfSrc(store, o.teamId, msg.src);
	const who = member ? seatShort(member) : msg.src;
	const d = msg.data ?? {};
	const what = requestWhat(String(d.kind ?? ''), Array.isArray(d.paths) ? (d.paths as string[]) : [], (d.package as string | null) ?? null, (d.cmd as string | null) ?? null);
	const byText = o.by === 'leader' ? '组长' : '你';
	const byWho = o.by === 'leader' ? '组长' : '用户';
	const note = (o.note ?? '').trim();
	const running = Boolean(member && (o.running ?? seatRunning)(member));
	const close = () => closeIssues(store, o.teamId, { kinds: ['perm_wait'], ref: `req:${msg.id}`, at: o.at });
	if (o.decision === 'deny') {
		setReply(store, msg.id, { v: 1, client_id: msg.client_id ?? '', ok: false, code: 'DENIED', text: `${byWho}拒绝了你的申请 ${tagOf(msg)}（${what}）${note ? `：${note}` : ''}。换个做法，拿不准就 ask 组长` }, { state: 'denied', done_at: o.at });
		close();
		unblockSeat(store, o.teamId, member, running);
		return denyLine(byText, who, what, tagOf(msg), note);
	}
	if (o.decision === 'done') {
		setReply(store, msg.id, { v: 1, client_id: msg.client_id ?? '', ok: true, code: 'GRANTED', text: `${byWho}已经自己处理好了你的申请 ${tagOf(msg)}（${what}）${note ? `：${note}` : ''}` }, { state: 'done', done_at: o.at });
		close();
		unblockSeat(store, o.teamId, member, running);
		return `【权限】${byText}已经自己处理了 ${who}的申请 ${tagOf(msg)}（${what}）`;
	}
	const effect = widen(store, cfg, msg, member);
	const cmd = typeof d.cmd === 'string' ? d.cmd : '';
	const mode = teamOf(cfg).installMode;
	if ((d.kind === 'install' || d.kind === 'net') && cmd && mode !== 'raw') {
		// 配置成不代跑（manual；template 这一版还没做，也按 manual）：批准，但命令由你自己运行，记进问题清单免得忘
		setReply(store, msg.id, { v: 1, client_id: msg.client_id ?? '', ok: true, code: 'GRANTED', text: `${byWho}批准了你的申请 ${tagOf(msg)}（${what}），但调度器这次不替你运行（设置 installMode=${mode}），由用户自己运行。在那之前先做不依赖它的部分，过一会儿看 inbox` }, { state: 'granted', done_at: o.at });
		close();
		openIssue(store, o.teamId, { kind: 'env', title: `批准了，要你自己运行：${cmd.slice(0, 80)}`, owner: 'user', taskId: msg.task_id, ref: `run:${msg.id}`, msgId: msg.id, at: o.at });
		unblockSeat(store, o.teamId, member, running);
		return `${grantLine(byText, who, what, tagOf(msg))}，要你自己运行（installMode=${mode}）`;
	}
	if ((d.kind === 'install' || d.kind === 'net') && cmd) {
		// 不在这里跑：持有运行锁的调度器（中转）会接着跑，跑完再回复组员（installMode=raw，用户 12-04 定的默认）
		setMessageData(store, msg.id, { ...d, run: 'waiting', granted_by: o.by, granted_at: o.at, note });
		store.db.prepare(`update team_messages set state = 'granted' where id = ?`).run(msg.id);
		close();
		return `${grantLine(byText, who, what, tagOf(msg))}，调度器马上替它运行`;
	}
	setReply(store, msg.id, { v: 1, client_id: msg.client_id ?? '', ok: true, code: 'GRANTED', text: `${byWho}批准了你的申请 ${tagOf(msg)}${effect ? `：${effect}` : `（${what}）`}${note ? `。${note}` : ''}` }, { state: 'granted', done_at: o.at });
	close();
	unblockSeat(store, o.teamId, member, running);
	return grantLine(byText, who, what, tagOf(msg));
}

// 你在面板 / 命令行批（只写数据库，别的进程里也能调用）：记一条组聊
export function userDecide(store: Store, cfg: Config, teamId: number, msgId: number, decision: Decision, note: string | undefined, at = new Date().toISOString()): string {
	return tx(store, () => {
		const line = decideRequest(store, cfg, { teamId, msgId, decision, by: 'user', note, at });
		insertMessage(store, teamId, { src: 'user', dst: 'all', kind: 'decision', ref_id: msgId, state: 'logged', plain: line, body: note || null, created_at: at });
		return line;
	});
}

// ---------- 代跑批准了的安装 / 下载命令（只在中转里） ----------

export type PermExecResult = { ok: boolean; output: string };
export type PermExec = (cmd: string, cwd: string) => Promise<PermExecResult>;

// 在 PATH 里找程序（找到的是绝对路径）。不看当前文件夹，也不看在 skipDir（组员隔间 / 运行目录）里面的 PATH 项：
// cmd.exe 找程序时默认先找当前文件夹，组员在隔间里放一个同名的 pnpm.cmd，你批的“pnpm add dayjs”跑的就是它写的脚本
export function resolveProgram(word: string, env: NodeJS.ProcessEnv, skipDir: string): string | null {
	if (!word || /[\\/:]/.test(word)) return null;
	const key = (k: string) => Object.keys(env).find((x) => x.toLowerCase() === k.toLowerCase());
	const dirs = String(env[key('PATH') ?? 'PATH'] ?? '').split(';');
	const exts = path.extname(word) ? [''] : String(env[key('PATHEXT') ?? 'PATHEXT'] ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
	for (const d of dirs) {
		const dir = d.trim().replace(/^"|"$/g, '');
		if (!dir || !path.isAbsolute(dir) || isInside(dir, skipDir)) continue;
		for (const ext of exts) {
			const f = path.join(dir, word + ext.toLowerCase());
			try {
				if (fs.statSync(f).isFile()) return f;
			} catch {
				// 下一个
			}
		}
	}
	return null;
}

// 真的执行（测试里换成假的，绝不真的装东西、联网）。和验收一样在沙盒外、用去掉密钥的环境变量运行；
// 另外设 NoDefaultCurrentDirectoryInExePath=1（命令里再调用别的程序，例如 pnpm.cmd 调 node，也不会用当前文件夹里的同名文件），
// 程序名先在 PATH 里解析成绝对路径再运行
export const realPermExec: PermExec = async (cmd, cwd) => {
	const env: NodeJS.ProcessEnv = { ...gateEnv(), NoDefaultCurrentDirectoryInExePath: '1' };
	const c = cmd.trim();
	const word = firstWord(c);
	const exe = resolveProgram(word, env, cwd);
	if (!exe) return { ok: false, output: `在 PATH 里找不到程序 ${word}（不会用运行文件夹里的同名文件），没有运行` };
	const rest = c.slice(c.startsWith('"') ? word.length + 2 : word.length);
	const r = await run(`chcp 65001 >nul && "${exe}"${rest}`, [], { cwd, env, shell: true, timeoutMs: 15 * 60_000 });
	const out = tail(`${r.stdout}\n${r.stderr}`.trim(), 4000);
	return { ok: r.code === 0 && !r.timedOut, output: r.timedOut ? `超时\n${out}` : `退出码 ${r.code}\n${out}` };
};

// 共用工具文件夹（team.sharedToolsDir）能不能用：要是盘符开头的完整路径，不是盘的根目录，不在凭据 / 调度器自己的目录、蜂窝根目录里。
// 不能用返回原因
export function checkToolsDir(cfg: Config): string | null {
	const tc = teamOf(cfg);
	const d = String(tc.sharedToolsDir ?? '').trim();
	if (!/^[A-Za-z]:[\\/]/.test(d) || d.slice(2).includes(':')) return `共用工具文件夹的设置（team.sharedToolsDir = ${d || '空'}）不是盘符开头的完整路径`;
	const abs = path.resolve(d);
	if (path.parse(abs).root.replace(/[\\/]$/, '').toLowerCase() === abs.replace(/[\\/]$/, '').toLowerCase()) return `共用工具文件夹的设置（${d}）是整个盘，不能用`;
	if (hitsSensitive(cfg, abs)) return `共用工具文件夹的设置（${d}）碰到了凭据或调度器自己的目录`;
	if (tc.root && (isInside(abs, tc.root) || isInside(tc.root, abs))) return `共用工具文件夹的设置（${d}）和蜂窝根目录 ${tc.root} 重叠`;
	return null;
}

// 在哪里跑：命令行工具 → 共用工具文件夹（配置 team.sharedToolsDir）；项目依赖 → 组员隔间
export function runDir(cfg: Config, msg: MessageRow, member: MemberRow | null): string | null {
	if (msg.data?.target === 'tools') return teamOf(cfg).sharedToolsDir;
	return member?.dir ?? null;
}

const sha = (f: string): string | null => {
	try {
		return crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
	} catch {
		return null;
	}
};

// 隔间里相对上次提交有改动 / 新出现的文件（正斜杠，.hive 不算）
async function dirtyFiles(gitBin: string, dir: string): Promise<{ code: string; file: string }[]> {
	const out = await git(gitBin, dir, ['status', '--porcelain', '--untracked-files=all']);
	return out
		.split('\n')
		.filter((l) => l.length > 3)
		.map((l) => ({ code: l.slice(0, 2), file: l.slice(3).replace(/^"|"$/g, '').replace(/\\/g, '/') }))
		.filter((x) => !x.file.startsWith('.hive/'));
}

// 这件活之前的代跑记下的锁文件哈希（后面的覆盖前面的）
export function recordedLocks(store: Store, taskId: number): Record<string, string> {
	const rows = store.db.prepare(`select id from team_messages where task_id = ? and kind = 'request' and json_extract(data, '$.locks') is not null order by id`).all(taskId) as { id: number }[];
	const out: Record<string, string> = {};
	for (const r of rows) Object.assign(out, (getMessage(store, Number(r.id))?.data?.locks ?? {}) as Record<string, string>);
	return out;
}

// 在组员隔间里代跑之前查一遍（组员的 AI 这时可能还在隔间里跑，命令一旦开跑就在沙盒外）：
// 包管理器配置（INSTALL_HOOK_GLOBS）有没提交的改动、package.json 里安装时自动运行的脚本被改过、锁文件被改过（又不是之前代跑留下的）→ 不跑
export async function installPreflight(gitBin: string, dir: string, locks: Record<string, string>): Promise<string | null> {
	let dirty: { code: string; file: string }[];
	try {
		dirty = await dirtyFiles(gitBin, dir);
	} catch (e) {
		return `查不了隔间里的改动（${e instanceof Error ? e.message : String(e)}），为了安全没有运行`;
	}
	const hooks = dirty.filter((x) => matchAny(x.file, INSTALL_HOOK_GLOBS)).map((x) => x.file);
	if (hooks.length) return `隔间里的包管理器配置有没提交的改动（${hooks.join('、')}），这类文件能让安装时执行任意程序，为了安全没有运行`;
	if (dirty.some((x) => x.file === 'package.json')) {
		const scripts = (txt: string | null): string => {
			try {
				const s = (JSON.parse(txt ?? '{}') as { scripts?: Record<string, unknown> }).scripts ?? {};
				return JSON.stringify(Object.keys(s).filter((k) => LIFECYCLE.test(k)).sort().map((k) => [k, s[k]]));
			} catch {
				return 'bad';
			}
		};
		const head = await git(gitBin, dir, ['show', 'HEAD:package.json']).catch(() => '{}');
		let now: string | null = null;
		try {
			now = fs.readFileSync(path.join(dir, 'package.json'), 'utf8');
		} catch {
			now = null;
		}
		if (scripts(head) !== scripts(now)) return 'package.json 里安装时会自动运行的脚本（preinstall / install / postinstall / prepare 等）被改过，为了安全没有运行';
	}
	const lock = dirty.filter((x) => matchAny(x.file, LOCK_GLOBS) && sha(path.join(dir, ...x.file.split('/'))) !== (locks[x.file] ?? '')).map((x) => x.file);
	if (lock.length) return `锁文件 ${lock.join('、')} 在代跑之前就被改过（不是之前代跑留下的），为了安全没有运行`;
	return null;
}

// 代跑之后改到的锁文件和内容哈希（只算锁文件：之后组员再改它，验收会发现）
async function lockSnapshot(gitBin: string, dir: string): Promise<Record<string, string>> {
	const out: Record<string, string> = {};
	try {
		for (const x of await dirtyFiles(gitBin, dir)) {
			if (!matchAny(x.file, LOCK_GLOBS)) continue;
			const h = sha(path.join(dir, ...x.file.split('/')));
			if (h) out[x.file] = h;
		}
	} catch {
		// 查不了就不放开锁文件（验收时照常算受保护）
	}
	return out;
}

// 找出批准了、还没跑的命令，一件件交给 exec（不等它跑完，跑完再回复）。running：本进程里正在跑的申请号
export function startApprovedRuns(store: Store, cfg: Config, team: TeamRow, exec: PermExec, running: Set<number>, log: (s: string) => void, now: () => number): void {
	const rows = store.db.prepare(`select id from team_messages where team_id = ? and kind = 'request' and state = 'granted' and json_extract(data, '$.run') = 'waiting'`).all(team.id) as { id: number }[];
	for (const r of rows) {
		const id = Number(r.id);
		if (running.has(id)) continue;
		const msg = getMessage(store, id)!;
		const member = seatOfSrc(store, team.id, msg.src);
		const tools = msg.data?.target === 'tools';
		const cwd = runDir(cfg, msg, member);
		const cmd = String(msg.data?.cmd ?? '');
		const iso = () => new Date(now()).toISOString();
		const bad = !cwd ? '找不到在哪个文件夹里运行（组员座位不在了）' : tools ? checkToolsDir(cfg) : null;
		if (bad || !cwd) {
			finishRun(store, team, msg, member, { ok: false, output: `${bad}，没有运行` }, iso());
			continue;
		}
		running.add(id);
		setMessageData(store, id, { ...(msg.data ?? {}), run: 'running', run_at: iso(), run_dir: cwd });
		log(`工作组 #${team.id}：替 ${member ? seatShort(member) : msg.src}运行批准了的命令（R${id}）：${cmd}（在 ${cwd}）`);
		const go = async (): Promise<{ res: PermExecResult; locks: Record<string, string> | null }> => {
			if (tools) {
				fs.mkdirSync(cwd, { recursive: true });
				return { res: await exec(cmd, cwd), locks: null };
			}
			const stop = await installPreflight(cfg.git, cwd, msg.task_id ? recordedLocks(store, msg.task_id) : {});
			if (stop) return { res: { ok: false, output: stop }, locks: null };
			const res = await exec(cmd, cwd);
			return { res, locks: res.ok ? await lockSnapshot(cfg.git, cwd) : null };
		};
		go()
			.catch((e: unknown) => ({ res: { ok: false, output: e instanceof Error ? e.message : String(e) }, locks: null }))
			.then(({ res, locks }) => {
				try {
					const cur = getTeam(store, team.id) ?? team;
					finishRun(store, cur, getMessage(store, id)!, member ? getMember(store, member.id) : null, res, iso(), locks);
				} finally {
					running.delete(id);
				}
			});
	}
}

function finishRun(store: Store, team: TeamRow, msg: MessageRow, member: MemberRow | null, res: PermExecResult, at: string, locks: Record<string, string> | null = null): void {
	const cmd = String(msg.data?.cmd ?? '');
	const who = member ? seatShort(member) : msg.src;
	const file = path.join(teamLayout(team.dir).raw, `R${msg.id}-输出.txt`);
	try {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, `命令：${cmd}\n结果：${res.ok ? '成功' : '失败'}\n\n${res.output}\n`, 'utf8');
	} catch {
		// 写不了原文文件不影响回复
	}
	// 代跑改到的锁文件：只放开这几个具体文件，记下内容（之后再改就算改了受保护文件）
	const lockFiles = Object.keys(locks ?? {});
	const t = lockFiles.length && msg.task_id ? store.getTask(msg.task_id) : null;
	if (t) store.updateTask(t.id, { exempt: [...new Set([...t.exempt, ...lockFiles])] });
	setMessageData(store, msg.id, { ...(msg.data ?? {}), run: res.ok ? 'ok' : 'failed', run_end: at, ...(lockFiles.length ? { locks } : {}) });
	const out = tail(res.output.trim(), 800);
	setReply(
		store,
		msg.id,
		res.ok
			? { v: 1, client_id: msg.client_id ?? '', ok: true, code: 'GRANTED', text: `用户批准了你的申请 R${msg.id}，调度器已经替你运行了：${cmd}（成功）。${lockFiles.length ? `改到的锁文件 ${lockFiles.join('、')} 这件活里不要再手改。` : ''}输出最后几行：\n${out}` }
			: { v: 1, client_id: msg.client_id ?? '', ok: false, code: 'RUN_FAILED', text: `用户批准了你的申请 R${msg.id}，但调度器替你运行 ${cmd} 失败了。输出最后几行：\n${out}\n换个做法，或者 say 告诉组长` },
		{ state: res.ok ? 'granted' : 'failed', done_at: at },
	);
	insertMessage(store, team.id, { src: 'dispatcher', dst: res.ok ? 'all' : 'leader', kind: res.ok ? 'system' : 'error', state: res.ok ? 'logged' : 'new', task_id: msg.task_id, ref_id: msg.id, plain: res.ok ? runOkLine(who, cmd) : runFailLine(who, cmd), body: res.output.slice(0, 8000), created_at: at });
	if (!res.ok) openIssue(store, team.id, { kind: 'env', title: `替 ${who}运行 ${cmd.slice(0, 60)} 失败`, owner: 'user', taskId: msg.task_id, ref: `run:${msg.id}`, msgId: msg.id, at });
	if (member) unblockSeat(store, team.id, member, seatRunning(member));
}

// 调度器重启时还标着“正在运行”的命令：结果不确定，不自动再跑一遍（装东西跑两遍可能出问题），告诉组员和你
export function interruptRuns(store: Store, teamId: number, at: string): number {
	const rows = store.db.prepare(`select id from team_messages where team_id = ? and kind = 'request' and json_extract(data, '$.run') = 'running'`).all(teamId) as { id: number }[];
	for (const r of rows) {
		const msg = getMessage(store, Number(r.id))!;
		const cmd = String(msg.data?.cmd ?? '');
		setMessageData(store, msg.id, { ...(msg.data ?? {}), run: 'interrupted' });
		setReply(store, msg.id, { v: 1, client_id: msg.client_id ?? '', ok: false, code: 'RUN_FAILED', text: `调度器替你运行 ${cmd} 时被重启打断了，不知道装好没有。先运行一下看看能不能用；不行就再申请一次` }, { state: 'failed', done_at: at });
		insertMessage(store, teamId, { src: 'dispatcher', dst: 'leader', kind: 'error', state: 'new', task_id: msg.task_id, ref_id: msg.id, plain: `【报错】替组员运行 ${cmd.slice(0, 60)} 时调度器重启了，结果不确定，没有自动再跑`, created_at: at });
		openIssue(store, teamId, { kind: 'env', title: `替组员运行 ${cmd.slice(0, 60)} 被重启打断`, owner: 'user', taskId: msg.task_id, ref: `run:${msg.id}`, msgId: msg.id, at });
	}
	return rows.length;
}

// 2 级申请 24 小时没人处理：过期（不会自动批准），告诉组员和组长
export function expireUserRequests(store: Store, teamId: number, now: number): number {
	const before = new Date(now - USER_REQUEST_TTL_MS).toISOString();
	const at = new Date(now).toISOString();
	const rows = store.db.prepare(`select id from team_messages where team_id = ? and kind = 'request' and state = 'pending' and level = 2 and created_at < ?`).all(teamId, before) as { id: number }[];
	for (const r of rows) {
		const msg = getMessage(store, Number(r.id))!;
		const member = seatOfSrc(store, teamId, msg.src);
		const who = member ? seatShort(member) : msg.src;
		setReply(store, msg.id, { v: 1, client_id: msg.client_id ?? '', ok: false, code: 'DENIED', text: `你的申请 R${msg.id} 24 小时没人处理，过期了。还需要的话再申请一次，或者换个做法` }, { state: 'expired', done_at: at });
		closeIssues(store, teamId, { kinds: ['perm_wait'], ref: `req:${msg.id}`, at });
		insertMessage(store, teamId, { src: 'dispatcher', dst: 'leader', kind: 'notice', state: 'new', task_id: msg.task_id, ref_id: msg.id, plain: expireLine(who, `R${msg.id}`), created_at: at });
	}
	return rows.length;
}
