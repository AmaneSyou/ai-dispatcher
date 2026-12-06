// 第 5d 步（设计 H.1、H.4）：“联网查资料 / 本机工具”两个开关，各家能不能做到，以及这一轮实际交给 AI 和审计的东西。
// 工作组跟组走（teams.net_read / local_tools），普通任务跟任务走（tasks.net_read / local_tools，用户 15:4x 定“这次一起加”），
// 辅助运行（判断难度、复核）一律不给。Codex 12-05 实测后已开放
import path from 'node:path';
import { codexImageRoot } from './adapters/codex.ts';
import type { LocalToolGrant } from './audit.ts';
import type { Config } from './config.ts';
import { localToolGrants, workPaths } from './config.ts';

export type AgentCaps = { web: boolean; mcp: boolean };

// 各家能不能做到（H.1 表）。12-05 实测：四家的内置联网工具都能用；本机工具（MCP）四家都能挂
export const CAPS: Record<string, AgentCaps> = {
	claude: { web: true, mcp: true },
	'claude-api': { web: true, mcp: true },
	// 12-05 主会话实测 codex-cli 0.172：web_search="live" 能联网、关掉 apps 等功能后 "disabled" 关得住；
	// -c mcp_servers.<名>.enabled_tools 白名单有效（白名单外的工具看不到），要 default_tools_approval_mode="approve" 才能调用
	codex: { web: true, mcp: true },
	// 12-05 实测：补丁里 insert @deepseek-ai/dsh-mcp-client 能挂 REA（见 adapters/dsh.ts 的 mcpPatch）；
	// 插件没有工具白名单、审计停下又太晚（12-06 实测白名单外的调用在停下前已做完）→ 挂的是白名单门 mcp-gate.ts：
	// AI 只看得到白名单里的工具，会停下的调用不交给真正的服务
	dsh: { web: true, mcp: true },
	// 12-05 实测：agy 只能用用户全局 ~\.gemini\config\mcp_config.json 里有的服务（调度器不改那份），
	// 按次用权限规则 mcp(服务/工具) 只放行白名单里的（见 adapters/gemini.ts 的 geminiMcpRules）
	gemini: { web: true, mcp: true },
	'agy-claude': { web: true, mcp: true },
};

// 命令行（curl / Invoke-WebRequest）访问外网，放行了也多半连不上的几家（12-05 实测）：
// Codex 是调度器自己关的沙盒联网（sandbox_workspace_write.network_access=false）；
// DSH 的 Windows 沙盒不拦网络，但受限令牌用不了系统自带的加密组件（schannel），https 握手失败（SEC_E_NO_CREDENTIALS）
export const SHELL_NET_BLOCKED: Record<string, string> = {
	codex: 'Codex 的命令行沙盒不让联网',
	dsh: 'DeepSeek 的命令行沙盒里 https 连不上',
};

// 自带生图工具的几家（12-06 用户定：默认打开，用的是它们自己的额度；每次记一条 builtin_image，组员先跟组长说一声）
// Codex 是 features.image_generation；agy（Gemini / Antigravity 的 Claude）是 generate_image
export const BUILTIN_IMAGE = new Set(['codex', 'gemini', 'agy-claude']);

export const capsOf = (agent: string): AgentCaps => CAPS[agent] ?? { web: false, mcp: false };

export type Switches = { netRead: boolean; localTools: boolean };

// 从组 / 任务那一行读两个开关（旧库没有这两列时按关）
export function switchesOf(row: { net_read?: number | null; local_tools?: number | null } | null | undefined): Switches {
	return { netRead: Boolean(row?.net_read), localTools: Boolean(row?.local_tools) };
}

export type Grants = {
	// 交给适配器的：这家能做到才给
	web: boolean;
	localTools: LocalToolGrant[];
	mcpDir?: string;
	// 交给审计的：net = 开关本身（开关打开时 Codex 的 web_search 不再记提醒，H.2）；
	// localTools = 真的交给它的本机工具（白名单外、或这家没给却出现的 MCP 调用按 mcp_tool 停下）
	auditNet: boolean;
	auditLocal: LocalToolGrant[];
};

// 这一轮按开关 + 这家能力，给适配器和审计的东西
export function grantsFor(cfg: Config, sw: Switches, agent: string): Grants {
	const caps = capsOf(agent);
	const tools = sw.localTools && caps.mcp ? localToolGrants(cfg).filter((g) => g.allow.length) : [];
	return {
		web: sw.netRead && caps.web,
		localTools: tools,
		...(tools.length ? { mcpDir: path.join(workPaths(cfg).secrets, 'mcp') } : {}),
		auditNet: sw.netRead,
		auditLocal: tools,
	};
}

// 面板 / 接口用：配置里登记了哪些本机工具（只给名字和 label，不给命令行和 env）
export function localToolLabels(cfg: Config): { name: string; label: string }[] {
	return localToolGrants(cfg).map((g) => ({ name: g.name, label: g.label || g.name }));
}

// 打开“本机工具”前的检查：配置里一个本机服务都没登记 → 报错原因；没问题返回 null
export function localToolsProblem(cfg: Config): string | null {
	return localToolGrants(cfg).length ? null : '配置里还没有登记本机工具（dispatcher.config.json 的 localTools），打开“本机工具”也没有东西可用；先在配置里登记 ComfyUI / REA 的启动命令';
}

// 一句话写这个开关对某家有没有用（面板、组信息里显示“这家开了也没用”）
export function switchUseful(agent: string, sw: Switches): { web: boolean | null; mcp: boolean | null } {
	const c = capsOf(agent);
	return { web: sw.netRead ? c.web : null, mcp: sw.localTools ? c.mcp : null };
}

// 叫醒内容 / 提示词里那一行：两个开关现在开没开
export function switchesLine(sw: Switches): string {
	return `开关（只有用户能改）：联网查资料 ${sw.netRead ? '开' : '关'}；本机工具 ${sw.localTools ? '开' : '关'}`;
}

// ---------- 第 5d 步第三段（设计 I 节）：按开关生成给 AI 的说明（组员组规、组长组规、普通任务开头共用） ----------

export type SwitchNoteCtx = Switches & { agent: string; tools: { name: string; label?: string; allow: string[] }[] };

// 白名单太长（REA 几十个）时只列前面一些
const TOOL_SHOW = 40;
// agy（Gemini / Antigravity 的 Claude）的 MCP 调用是 call_mcp_tool + ServerName / ToolName（12-05 实测），别家是 mcp__服务__工具
const isAgy = (agent: string) => agent === 'gemini' || agent === 'agy-claude';
const toolLine = (t: { name: string; label?: string; allow: string[] }, agent = ''): string =>
	`- ${t.label || t.name}（${isAgy(agent) ? `用 call_mcp_tool，ServerName 写 ${t.name}，ToolName 写下面的名字` : `服务名 ${t.name}，工具名写成 mcp__${t.name}__<下面的名字>`}）：${t.allow.slice(0, TOOL_SHOW).join('、')}${t.allow.length > TOOL_SHOW ? ` 等 ${t.allow.length} 个` : ''}`;

// who：member 组员 / leader 组长 / task 普通任务。返回一段 markdown（标题 + 几行）
export function switchNotes(c: SwitchNoteCtx, who: 'member' | 'leader' | 'task'): string {
	const caps = capsOf(c.agent);
	const whose = who === 'task' ? '这个任务' : '这个组';
	const ask = who === 'member' ? '需要的话告诉组长（say 或 ask）' : who === 'leader' ? '需要的话用 notify 告诉用户' : '需要的话在最后的汇报里写明';
	const lines: string[] = [];
	// 12-05 用户定：查资料用内置的联网工具，不要在命令行里 curl（会停下等放行；Codex / DeepSeek 放行了也多半连不上）
	const shellNet = SHELL_NET_BLOCKED[c.agent];
	if (c.netRead && caps.web) lines.push(`- ${whose}开了“联网查资料”：查资料请用你自带的联网搜索、读网页的工具（只读）。不要在命令行里用 curl / Invoke-WebRequest / 脚本访问外网：那算联网下载，会让这一轮停下${shellNet ? `，而且${shellNet}，放行了也做不成` : ''}；往电脑上下载、安装东西${who === 'task' ? '不允许' : '仍要用 request 申请'}。读网页时不要把项目代码、密钥之类放进网址里。`);
	else if (c.netRead) lines.push(`- ${whose}开了“联网查资料”，但调度器没法把联网工具交给你这家，所以你不能联网；${ask}。`);
	else lines.push(`- ${whose}没开“联网查资料”：不要联网，联网搜索 / 读网页的工具也不要用（用了这一轮会停下等${who === 'member' ? '组长' : '用户'}决定）。`);
	lines.push('- 访问本机地址（127.0.0.1 / localhost / [::1]）不算联网；但调度器自己的面板端口、碰账号的服务端口照样算高危。');
	const tools = c.tools.filter((t) => t.allow.length);
	if (c.localTools && caps.mcp && tools.length) {
		lines.push(`- ${whose}开了“本机工具”，你可以用下面这些（只限列出的功能，别的会停下等${who === 'member' ? '组长' : '用户'}决定）：`, ...tools.map((t) => toolLine(t, c.agent)));
	} else if (c.localTools) {
		lines.push(`- ${whose}开了“本机工具”，但调度器没法把本机工具交给你这家；本机服务有 HTTP 接口的（例如 ComfyUI 的 http://127.0.0.1:8188）可以直接用 curl 访问，不算联网。`);
	}
	if (BUILTIN_IMAGE.has(c.agent)) {
		const tell = who === 'member' ? '生图前先用 say 告诉组长要生什么、做什么用（不用等回复）' : who === 'leader' ? '生了几张、做什么用，写进收尾交接' : '生了几张、做什么用，写进最后的汇报';
		lines.push(`- 你自带的生图工具可以用（用的是你自己的额度）。只在这件活确实需要图时用，别多生；${tell}。每次生图调度器都会记下来${who === 'member' ? '，组长收尾前会看' : ''}。图要放进项目时，复制到工作区里再用。`);
		// 12-06 实测 #46：通用规则写着“不要读取当前目录以外的任何文件”，Codex 就不肯去拿生成的图。这里写明例外
		if (c.agent === 'codex') lines.push(`  生成的图存在 ${codexImageRoot()}\\<会话号>\\ 里：这个文件夹是例外，可以读，用 Copy-Item 复制进工作区（${codexImageRoot()} 外面的 .codex 其他文件照旧不许碰）。`);
	}
	lines.push('- 在线付费生图（Seedream、BytePlus、火山方舟、RunPod 之类）一律不允许，运行了这一轮会立刻终止。');
	return `## 联网查资料 / 本机工具\n${lines.join('\n')}`;
}
