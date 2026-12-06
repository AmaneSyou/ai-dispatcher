// 组聊时间线的大白话（架构第 18 节，模板取方案 3 第 15 节）。纯函数，写死、不靠 AI。
// 第 2a 步只放中转用得到的几条；建组、加活、合主干等模板由后面几步补
import type { EventRow, Task } from '../db.ts';

export const AGENT_LABEL: Record<string, string> = {
	dsh: 'DeepSeek',
	claude: 'Claude',
	codex: 'Codex',
	gemini: 'Gemini',
	'agy-claude': 'Claude（Antigravity）',
	'claude-api': 'Claude（API）',
};
export const agentLabel = (a: string): string => AGENT_LABEL[a] ?? a;

export const MEMBER_STATE_LABEL: Record<string, string> = {
	idle: '空闲',
	working: '在干活',
	asking: '在等组长回答',
	waiting_perm: '在等批准',
	blocked: '卡住了',
	quota: '额度用完，在等恢复',
	stopped: '已停用',
	handoff: '申请了交接，不再接新活',
};

type Seat = { idx: number; role: string; agent: string };

// “2 号（DeepSeek）”；组长写“组长（Claude）”
export const seatLabel = (m: Seat): string => (m.role === 'leader' ? `组长（${agentLabel(m.agent)}）` : `${m.idx} 号（${agentLabel(m.agent)}）`);
// “2 号” / “组长”
export const seatShort = (m: Seat): string => (m.role === 'leader' ? '组长' : `${m.idx} 号`);

// 把 AI 写的内容打印到终端 / 显示在批准框之前用（第 4 步挑错）：终端控制符（ESC 等，能清行重写、改剪贴板）、
// 方向控制符、零宽字符、行 / 段分隔符换成看得见的 \x1b、\u202e 写法；换行和 Tab 保留
export function safeText(s: string | null | undefined): string {
	return String(s ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (ch) => {
		if (ch === '\n' || ch === '\t') return ch;
		const c = ch.codePointAt(0) ?? 0;
		return c < 0x100 ? `\\x${c.toString(16).padStart(2, '0')}` : `\\u${c.toString(16).padStart(4, '0')}`;
	});
}

export function oneLine(s: string | null | undefined, max: number): string {
	const t = String(s ?? '')
		.replace(/\s+/g, ' ')
		.trim();
	return t.length <= max ? t : `${t.slice(0, max)}…`;
}

// “#57「记住我」”，标题超过 20 字截断
export const taskLabel = (t: Pick<Task, 'id' | 'title'>): string => `#${t.id}「${oneLine(t.title, 20)}」`;

// 本机时间 13:05
export function hhmm(iso: string | number): string {
	const d = new Date(iso);
	return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

// 消息的发送方 / 接收方写法：leader / member:2 / user / dispatcher / all
export function partyLabel(p: string, seats: Seat[]): string {
	if (p === 'leader') return '组长';
	if (p === 'user') return '你';
	if (p === 'dispatcher') return '调度器';
	if (p === 'all') return '全组';
	const m = /^member:(\d+)$/.exec(p);
	if (m) {
		const s = seats.find((x) => x.idx === Number(m[1]) && x.role === 'member');
		return s ? seatLabel(s) : `${m[1]} 号`;
	}
	return p;
}

export const REQUEST_KIND_LABEL: Record<string, string> = {
	files: '改别的文件',
	delete: '删除文件',
	protected: '改受保护的文件',
	install: '安装依赖或工具',
	net: '联网下载',
	outside: '读项目外的目录',
};

// ---------- 组员命令 ----------

export const sayLine = (from: string, to: string, text: string): string => `【消息】${from}对${to}说：${oneLine(text, 120)}`;
export const progressLine = (from: string, text: string): string => `【进展】${from}：${oneLine(text, 120)}`;
export const proposeLine = (from: string, text: string): string => `【加活】${from}提议：${oneLine(text, 120)}（交给组长决定）`;
export const askLine = (from: string, text: string): string => `【提问】${from}问组长：${oneLine(text, 120)}（等组长回答）`;
export const askRefusedLine = (from: string): string => `【提问】${from}还有 2 个问题没得到回答，这次的问题没收，让它先做别的`;
export const askTimeoutLine = (from: string, secs: number): string => `【提问】${from}等了 ${secs} 秒组长还没回，先去做别的了；回答到了会转给它`;
export const requestLine = (from: string, kind: string, paths: string[], pkg: string | null, why: string): string =>
	`【权限】${from}申请${REQUEST_KIND_LABEL[kind] ?? kind}${paths.length ? `：${oneLine(paths.join('、'), 80)}` : ''}${pkg ? `：${oneLine(pkg, 60)}` : ''}${why ? `，理由：${oneLine(why, 80)}` : ''}（等处理）`;
export const claimLine = (from: string, paths: string[]): string => `【认领】${from}认领了 ${paths.join('、')}`;
export const releaseLine = (from: string, paths: string[], why = ''): string => `【认领】${from}放手了 ${paths.join('、')}${why}`;
export const conflictLine = (from: string, path: string, holder: string, at: string): string =>
	`【冲突】${from}想改 ${path}，但 ${holder}先认领了（${hhmm(at)}）。按先来先得归 ${holder}，${from}先做别的；组长可以改判`;
export const conflictPush = (from: string, path: string, task: string | null): string =>
	`${from}也想改 ${path}${task ? `（它在做 ${task}）` : ''}，你改完尽快合进去，或者跟它商量`;
export const handoffLine = (from: string, text: string): string => `【系统】${from}申请交接：${oneLine(text, 120)}（交给组长决定转给谁，它不再接新活）`;
export const notLeaderLine = (from: string, cmd: string): string => `【系统】${from}发了组长命令 ${cmd}，没执行（只有组长能用）`;
export const staleClaimLine = (holder: string, paths: string[]): string => `【认领】${holder}已经停下超过 60 分钟、手上那件活也结束了，认领的 ${paths.join('、')} 自动放手了`;

// ---------- 把 events 表翻译成组聊里的一句话（第 18.1 节） ----------

const ERROR_CN: Record<string, string> = {
	TIMEOUT: '超时',
	QUOTA_EXHAUSTED: '额度用完',
	RATE_LIMITED: '请求太频繁被限流',
	NETWORK: '网络出错',
	MODEL_UNAVAILABLE: '模型不可用',
	SESSION_INVALID: '会话接不上',
	INVALID_CREDENTIAL: '登录凭据无效',
	UNAUTHORIZED: '没有权限',
	INSUFFICIENT_BALANCE: '余额不足',
	SPAWN_FAILED: '程序没能启动',
};
const OUTCOME_CN: Record<string, string> = { timeout: '超时', error: '出错', killed: '被审计终止', cancelled: '被取消' };

// 验收报告里没过的那几项（formatReport 每项一行：✘ 名字：详情）
export function failedChecks(report: string): string[] {
	const out: string[] = [];
	for (const line of report.split('\n')) {
		const m = /^✘ ([^：\n]+)：/.exec(line.trim());
		if (m && !out.includes(m[1])) out.push(m[1]);
	}
	return out;
}

export type EventPlain = {
	plain: string;
	// 要开 / 关的问题
	open?: { kind: string; owner: string; title: string };
	close?: string[];
	// 这件事要组长处理（第 2b 步叫醒组长时算急事）
	toLeader?: boolean;
	// 第 5d 步：发给某个组员（座位号）的提醒（组聊里照样看得到；不开问题、不叫醒组长）
	toMember?: number;
};

// 第 5d 步：越界 / 拦下事件对应的那条审计记录（中转按事件末尾的“（A12）”查出来）
export type EventAudit = { id: number; plain: string; why: string; role: string };

// 越界提醒（C.1-2）：组聊和给组员的提醒合成一条
export const auditNoteLine = (who: string, tl: string, plain: string, id: number): string =>
	`【提醒】${who}在 ${tl}里的命令${plain}（A${id}，只记下，没停下；活做完后组长会看）。${who}：不是必须的话请改在工作区里做；要读写项目外的目录用 request 申请`;

// task：事件属于哪件活；seat：这件活的座位（可能没有）；attemptN：第几轮
export function translateEvent(e: EventRow, task: Pick<Task, 'id' | 'title'>, seat: Seat | null, attemptN: number | null, audit?: EventAudit | null): EventPlain | null {
	const who = seat ? seatShort(seat) : '组员';
	const owner = seat ? `member:${seat.idx}` : 'leader';
	const tl = taskLabel(task);
	const round = attemptN ? `第 ${attemptN} 轮` : '这一轮';
	switch (e.kind) {
		case 'gates': {
			if (e.level !== 'warn') return null;
			const failed = failedChecks(e.message);
			const what = failed.length ? `${failed.slice(0, 3).join('、')}没过` : '没通过';
			return { plain: `【报错】${tl}${round}验收${what}（点开看原文）。${who}接着改`, open: { kind: 'gate_fail', owner, title: `${tl}验收${what}` } };
		}
		case 'gates-ok':
			return { plain: `【解决】${tl}${round}验收通过`, close: ['gate_fail', 'agent_error'] };
		case 'agent': {
			const m = /本轮异常结束（(\w+)\s*(\w*)）/.exec(e.message);
			const why = m ? (ERROR_CN[m[2]] ?? OUTCOME_CN[m[1]] ?? m[1]) : '异常';
			return { plain: `【报错】${who}${round}没正常结束（${why}），会重试或交给组长`, open: { kind: 'agent_error', owner, title: `${tl}${who}这一轮没正常结束（${why}）` } };
		}
		// 第 5d 步：组员的越界只提醒它自己（组聊里照样看得到）；组长自己的越界只有事件和记录，不发消息。
		// 同一轮同一规则只第一条（中转查过才把 audit 传进来）
		case 'audit:low':
			if (!audit || audit.role !== 'member' || !seat) return null;
			return { plain: auditNoteLine(who, tl, audit.plain, audit.id), toMember: seat.idx };
		case 'audit:block':
		case 'audit:escalation': {
			// 第 5d 步：现在只剩“禁止”（付费生图）和辅助运行（判断难度、复核）会整轮终止：用记录里的大白话
			if (audit) {
				const what = `它想${audit.plain}（A${audit.id}）。${audit.why}`;
				return { plain: `【拦下】调度器拦下了 ${who}：${oneLine(what, 160)}。这件活被终止了，组长会处理；你看一眼知道发生了什么就行`, open: { kind: 'audit_block', owner: 'user', title: `${tl}被拦下：它想${oneLine(audit.plain, 60)}` } };
			}
			const reason = oneLine(e.message.replace(/^[^：]*：/, ''), 100);
			return { plain: `【报错】调度器拦下了 ${who}：${reason}。这件活被终止了，组长会处理；你看一眼知道发生了什么就行`, open: { kind: 'audit_block', owner: 'user', title: `${tl}被审计拦下：${reason}` } };
		}
		case 'needs_human':
			return { plain: `【报错】${tl}停下了：${oneLine(e.message, 100)}。交给组长决定`, toLeader: true };
		case 'merge':
			if (e.level !== 'warn') return null;
			return { plain: `【冲突】${tl}合并时出了问题：${oneLine(e.message, 100)}`, open: { kind: 'merge_conflict', owner, title: `${tl}合并出问题` } };
		case 'merged':
			return { plain: `【合并】${tl}合进去了`, close: ['merge_conflict'] };
		case 'quota':
			return { plain: `【系统】${seat ? seatLabel(seat) : '组员'}${oneLine(e.message, 100)}，它的活先放着` };
		case 'review':
			if (e.level !== 'warn') return null;
			return { plain: `【报错】${tl}${oneLine(e.message, 100)}` };
		// 第 4 步补：调度器重启打断了这件活（第 18 节：时间线里每种事都要有一句大白话）
		case 'restart':
			return { plain: `【系统】调度器重启了：${tl}${oneLine(e.message.replace(/^调度器重启(时|打断了)?/, ''), 100)}` };
		case 'setup':
			if (e.level !== 'error') return null;
			return { plain: `【报错】${who}的隔间准备命令失败（项目环境问题，不算 AI 的轮数）`, open: { kind: 'env', owner: 'user', title: `${tl}准备命令失败` } };
		default:
			return null;
	}
}

// ---------- 第 2b 步：建组、加活、叫醒、回答、批复（架构第 18.2 节） ----------

// 申请的是什么：“改别的文件：src/a.ts、src/b.ts” / “安装依赖或工具：pnpm add dayjs”
// max：命令 / 路径最多显示几个字（给你批的 2 级申请显示整条命令，第 26A 节）
export function requestWhat(kind: string, paths: string[], pkg: string | null, cmd: string | null, max = 80): string {
	const extra = cmd ? `：${oneLine(cmd, max)}` : pkg ? `：${oneLine(pkg, 60)}` : paths.length ? `：${oneLine(paths.join('、'), max)}` : '';
	return `${REQUEST_KIND_LABEL[kind] ?? kind}${extra}`;
}

export const createLine = (teamId: number, title: string, leader: string, members: string[]): string =>
	`【开工】你建了工作组 #${teamId}「${oneLine(title, 30)}」：组长 ${leader}${members.length ? `，组员 ${members.join('、')}` : '，组员等组长提议'}`;
export const rotateLine = (agent: string, n: number, limit: number): string => `【系统】${agentLabel(agent)}有 ${n} 个座位，但同时只能跑 ${limit} 个，这几个组员会轮流干`;
export const firstBatchLine = (n: number, waitUser: boolean): string =>
	waitUser ? `【加活】组长拆出了第一批 ${n} 件活，等你看过、批准后才进任务池` : `【加活】组长拆出了第一批 ${n} 件活，已进任务池（不想要的可以在任务池里取消）`;
export const addLine = (who: string, task: string, to: string, why: string): string => `【加活】${who}加了 ${task}，${to}${why ? `（理由：${oneLine(why, 60)}）` : ''}`;
export const wakeLine = (n: number, reason: string): string => `【叫醒】调度器叫醒了组长（第 ${n} 次）：${oneLine(reason, 100)}`;
export const answerLine = (asker: string, tag: string, text: string, by = '组长'): string => `【回答】${by}回答了 ${asker}的 ${tag}：${oneLine(text, 100)}`;
export const grantLine = (by: string, who: string, what: string, tag: string): string => `【权限】${by}批准了 ${who}${what}（${tag}）`;
export const denyLine = (by: string, who: string, what: string, tag: string, why: string): string => `【权限】${by}拒绝了 ${who}${what}（${tag}）${why ? `：${oneLine(why, 80)}` : ''}`;
export const toUserLine = (who: string, what: string, tag = ''): string => `【等你批】${who}申请${what}，要你在面板上批${tag ? `（${tag}）` : ''}，它先去做别的`;
export const noNeedLine = (who: string, what: string): string => `【权限】${who}申请${what}：本来就在它这件活的范围里，不用批`;
export const forbidLine = (who: string, what: string, why: string): string => `【权限】${who}申请${what}，这个不能申请：${oneLine(why, 80)}`;
export const leaderSayLine = (text: string): string => `【消息】组长：${oneLine(text, 160)}`;
export const tellLine = (to: string, text: string): string => `【消息】组长对${to}说：${oneLine(text, 120)}`;
export const runOkLine = (who: string, cmd: string): string => `【权限】已经替 ${who}运行了：${oneLine(cmd, 80)}（成功）`;
export const runFailLine = (who: string, cmd: string): string => `【报错】替 ${who}运行 ${oneLine(cmd, 80)} 失败了（点开看输出）`;
export const autoAnswerLine = (who: string, tag: string): string => `【提问】${who}的 ${tag} 组长两次都没回答，调度器让它按自己的判断做（你可以在面板上替组长回答）`;
export const autoDenyLine = (who: string, tag: string): string => `【权限】${who}的申请 ${tag} 组长两次都没处理，自动拒绝了（可以再申请）`;
export const expireLine = (who: string, tag: string): string => `【权限】${who}的申请 ${tag} 24 小时没人处理，过期了（可以再申请）`;
