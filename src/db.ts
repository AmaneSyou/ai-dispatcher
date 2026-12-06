import { DatabaseSync } from 'node:sqlite';
import { localMidnightIso, nowIso } from './util.ts';

export type TaskStatus =
	| 'queued'
	| 'running'
	| 'gating'
	| 'passed'
	| 'needs_human'
	| 'failed'
	| 'accepted'
	| 'rejected'
	| 'cancelled'
	// 已合并进项目的基线分支
	| 'merged'
	// 拆分任务：AI 给出了拆分方案，等你批准
	| 'planned'
	// 拆分任务：已批准、子任务在进行
	| 'split'
	// 验收通过，等另一个 AI 复核（排队或进行中）
	| 'reviewing'
	// 工作组：在任务池里排队（还没发给组员）
	| 'pooled';

// 某家代理在这个任务里最多能派几个子代理；没设置就是 0（不允许）
export function subagentLimit(task: Pick<Task, 'subagent_limits'>, agent: string): number {
	const n = Number(task.subagent_limits?.[agent] ?? 0);
	return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

export const ACTIVE_STATUSES: TaskStatus[] = ['running', 'gating'];

export type Task = {
	id: number;
	project: string;
	title: string;
	spec: string;
	allow: string[];
	readonly: string[];
	agent: string;
	status: TaskStatus;
	// attempts 是所有代理累计的轮数；stage_attempts 是当前代理已用的轮数，升级后清零
	attempts: number;
	stage_attempts: number;
	max_attempts: number;
	branch: string | null;
	worktree: string | null;
	base_sha: string | null;
	session_id: string | null;
	dsh_home: string | null;
	// 从哪个代理升级过来的，新代理第一轮要看交接说明
	handoff_from: string | null;
	// 你驳回时写的意见，下一轮交给 AI 后清空
	feedback: string | null;
	// 1 表示已从看板清除（记录、日志、分支都保留）
	archived: number;
	// 工作区被清理前的路径。重试时原样重建：DSH / Claude 的会话绑定了当时的目录，换目录就接不上
	last_worktree: string | null;
	// 旧字段：以前三家共用一个上限。保留只为读旧数据，新代码一律用 subagent_limits
	subagents: number;
	// 每家各自的子代理上限，例如 { dsh: 4, claude: 0, codex: 0 }；没写的按 0（不允许）
	subagent_limits: Record<string, number>;
	// 合并进项目时生成的合并提交；撤销合并时用
	merge_sha: string | null;
	// task = 普通任务；plan = 先让 AI 拆成小任务的大任务
	kind: string;
	// 由哪个拆分任务派生出来
	parent_id: number | null;
	// 要等这些任务合并进项目后才开始
	depends_on: number[];
	// 拆分方案（JSON），以及子任务交给谁、子代理设置
	plan_json: string | null;
	child_agent: string | null;
	child_subagent_limits: Record<string, number>;
	// 1 = 验收通过后自动合并进项目（拆分出的子任务可选；拆分任务本身记录给子任务的默认值）
	auto_merge: number;
	// 1 = 结束后已整理过（日志压缩、DSH 会话目录删除）
	tidied: number;
	// 难度判断结果（JSON：by / agent / difficulty / reason）
	triage: string | null;
	// 最近一次复核结果（JSON：by / verdict / summary / issues）
	review: string | null;
	// 因复核意见返工过几次
	review_rounds: number;
	// feedback 是谁给的：null = 你；否则是复核的 AI
	feedback_by: string | null;
	// 导出补丁 / 推送到你仓库的记录（JSON）
	export_info: string | null;
	// 1 = 这个任务不要 AI 复核（派单的人自己复查），不管设置里开没开复核
	no_review: number;
	// 这个任务没过时依次交给谁（不含起始的代理）；null = 按设置里的升级顺序，[] = 谁也不交、停下交给你
	escalate: string[] | null;
	// 这个任务单独选的模型和思考强度；null = 用设置里这家的。换代理时清空（模型名跟着代理走）
	model: string | null;
	effort: string | null;
	// 工作组：属于哪个组（null = 普通任务）、给哪个座位（team_members.id）
	team_id: number | null;
	member_id: number | null;
	// 工作组：因调度器重启被打断了几次（≤2 次自动接着做）
	interrupt_count: number;
	// 工作组：你批准过的受保护文件例外（glob 列表），验收时从受保护规则里扣掉（第 2b 步用）
	exempt: string[];
	// 工作组：任务池里的先后（越小越先，组长 add --first 时是 10）；谁提的这件活（leader / user / member:<座位> / dispatcher）
	pool_order: number;
	origin: string | null;
	// 工作组（第 3a 步）：组长拆活时写的“为什么要做这件”，接活时写进提示词
	why: string | null;
	// 工作组（第 3a 步）：1 = 由任务池派出的活（通过后合进工作组分支、座位接着做下一件）。和 auto_merge（合进项目主干）是两回事
	team_item: number;
	// 工作组（第 3a 步挑错后）：“谁有空谁做”的活派到座位时，派之前的代理 / 模型 / 强度（JSON）。隔间准备失败放回任务池时按它还原，别的座位还能接
	pool_orig: string | null;
	// 工作组（第 3b 步）：组长 stop 带的新说明（在跑的这一轮停下后按它返工）；面板在别的进程里叫停时只写它，由调度器发现后去停
	stop_note: string | null;
	// 工作组（第 3b 步）：1 = 做到一半额度用完停下，等组长改派（不自动回原座位；半成品在这件活的分支上）
	needs_reassign: number;
	// 第 5d 步：普通任务的“联网查资料 / 本机工具”两个开关（0 / 1；工作组的活看组的开关）
	net_read: number;
	local_tools: number;
	last_report: string | null;
	reason: string | null;
	created_at: string;
	updated_at: string;
};

export type Attempt = {
	id: number;
	task_id: number;
	n: number;
	agent: string;
	started_at: string;
	ended_at: string | null;
	outcome: string | null;
	error_code: string | null;
	tokens_in: number;
	tokens_out: number;
	tokens_cache_read: number;
	log_path: string;
	final_text: string | null;
	gate_report: string | null;
};

export type EventRow = {
	id: number;
	task_id: number | null;
	attempt_id: number | null;
	ts: string;
	level: string;
	kind: string;
	message: string;
};

const SCHEMA = `
create table if not exists tasks (
	id integer primary key autoincrement,
	project text not null,
	title text not null,
	spec text not null,
	allow text not null default '[]',
	readonly text not null default '[]',
	agent text not null,
	status text not null,
	attempts integer not null default 0,
	max_attempts integer not null,
	branch text,
	worktree text,
	base_sha text,
	session_id text,
	dsh_home text,
	last_report text,
	reason text,
	created_at text not null,
	updated_at text not null
);
create table if not exists attempts (
	id integer primary key autoincrement,
	task_id integer not null references tasks(id),
	n integer not null,
	agent text not null,
	started_at text not null,
	ended_at text,
	outcome text,
	error_code text,
	tokens_in integer not null default 0,
	tokens_out integer not null default 0,
	tokens_cache_read integer not null default 0,
	log_path text not null,
	final_text text,
	gate_report text
);
create table if not exists events (
	id integer primary key autoincrement,
	task_id integer,
	attempt_id integer,
	ts text not null,
	level text not null,
	kind text not null,
	message text not null
);
create table if not exists agent_state (
	agent text primary key,
	paused_until text,
	reason text,
	updated_at text not null
);
create index if not exists idx_tasks_status on tasks(status, agent, id);
create index if not exists idx_attempts_agent_time on attempts(agent, started_at);
`;

// 工作组的表（架构第 5.2 节；team_releases 是第 3b 步加的）。
// 在补完 tasks 的新列之后执行：最后那个索引要用到 tasks.team_id
const TEAM_SCHEMA = `
create table if not exists teams (
	id integer primary key autoincrement,
	project text not null,
	title text not null,
	goal text not null,
	-- forming 组长在写第一批 / running 干活中 / paused / budget / needs_you / wrapping / done / cancelled
	status text not null,
	reason text,
	dir text not null,
	team_branch text not null,
	start_sha text not null,
	leader_task_id integer,
	review integer not null default 1,
	auto_merge_main integer not null default 1,
	approve_first integer not null default 0,
	budget_usd real,
	budget_tokens integer,
	budget_warned integer not null default 0,
	max_items integer not null default 40,
	max_streak integer not null default 15,
	max_members integer not null default 4,
	-- 翻译 events 表的游标；组聊记录.md 已追加到哪条消息
	event_cursor integer not null default 0,
	chat_cursor integer not null default 0,
	-- 中转最后一次心跳的时间：调度器崩溃后重启时，用它算“上一轮最晚在什么时候结束”（收件窗口不因停机变长）
	beat_at text,
	handoff_path text,
	-- 第 5 步：预算挡住的程度（0 没挡 / 1 到了 100% 不派新活 / 2 到了 120% 全部叫停）；收尾时“组员都做完了”是什么时候（等组长写交接从这一刻算）
	budget_hold integer not null default 0,
	handoff_at text,
	created_at text not null,
	updated_at text not null,
	finished_at text
);
create table if not exists team_members (
	id integer primary key autoincrement,
	team_id integer not null,
	-- 0 = 组长，1、2… = 组员座位号
	idx integer not null,
	role text not null,
	agent text not null,
	model text,
	effort text,
	dir text not null,
	session_id text,
	dsh_home text not null,
	-- idle / working / asking / waiting_perm / blocked / quota / stopped / handoff
	state text not null default 'idle',
	current_task_id integer,
	streak integer not null default 0,
	done_count integer not null default 0,
	last_base_sha text,
	read_roots text not null default '[]',
	last_progress text,
	last_progress_at text,
	-- 收件窗口：这一轮开始 / 结束的时间
	run_started_at text,
	run_ended_at text,
	-- 这一轮 AI 进程的进程号（结束后清空）：调度器崩溃重启时，上一轮的 AI 还活着就不自动接着做
	agent_pid integer,
	inbox_seq integer not null default 0,
	idle_notified integer not null default 0,
	unique (team_id, idx)
);
create table if not exists team_messages (
	id integer primary key autoincrement,
	team_id integer not null,
	-- hive.mjs 生成（= 发件文件名），防重复入库
	client_id text,
	src text not null,
	dst text not null,
	kind text not null,
	task_id integer,
	ref_id integer,
	state text,
	level integer,
	data text,
	plain text not null,
	body text,
	event_id integer,
	wake_id integer,
	skip_count integer not null default 0,
	-- 给发件人的回执 / 回复（JSON），写进它的 inbox/re-<client_id>.json；reply_written = 已经写过文件
	reply text,
	reply_written integer not null default 0,
	created_at text not null,
	done_at text
);
create unique index if not exists ux_tm_client on team_messages(team_id, src, client_id) where client_id is not null;
create index if not exists ix_tm on team_messages(team_id, id);
create table if not exists team_claims (
	id integer primary key autoincrement,
	team_id integer not null,
	member_id integer not null,
	task_id integer,
	path_norm text not null,
	path_show text not null,
	by_ruling integer not null default 0,
	created_at text not null,
	released_at text,
	release_why text
);
create unique index if not exists ux_claim_live on team_claims(team_id, path_norm) where released_at is null;
create table if not exists team_issues (
	id integer primary key autoincrement,
	team_id integer not null,
	task_id integer,
	member_id integer,
	kind text not null,
	title text not null,
	owner text not null,
	state text not null default 'open',
	-- 自动关闭时用来对上号，例如 claim:src/config.ts
	ref text,
	opened_msg integer,
	resolved_msg integer,
	opened_at text not null,
	resolved_at text
);
-- 叫醒组长的记录（第 2b 步）：每次组长跑一轮就是一行。first = 第一轮（拆第一批活）；
-- urgent = 这次有急事（用来判断组长是不是连续几轮什么都没处理）；actions = 这一轮组长发了几条有效命令
create table if not exists team_wakes (
	id integer primary key autoincrement,
	team_id integer not null,
	task_id integer not null,
	cutoff_msg_id integer not null,
	reason text not null,
	first integer not null default 0,
	urgent integer not null default 0,
	started_at text not null,
	ended_at text,
	-- ok（正常处理完）/ failed（组长停下）/ interrupted（被打断，事放回待办）/ cancelled（你取消了组长）
	outcome text,
	actions integer not null default 0
);
create index if not exists ix_tw on team_wakes(team_id, id);
-- 合进项目主干的每一版（第 3b 步，架构第 15.2、15.3、20 节）。state：
-- preparing 开始了（可能已打 before 标签）/ zipped 合好、复检过、备份打包好了（主干还没动）/ advanced 主干已移动（after 标签可能还没打）/
-- done 完成 / failed 没生效 / rolling_back 正在退回 / rolled_back 已退回
create table if not exists team_releases (
	id integer primary key autoincrement,
	team_id integer not null,
	n integer not null,
	state text not null,
	-- 合的是工作组分支哪个提交；合之前主干在哪；合好（还没移动主干时）的提交
	team_sha text not null,
	before_sha text not null,
	merge_sha text,
	zip_path text,
	zip_sha256 text,
	-- 退回：开始退回时主干在哪、退回用的反向提交
	rollback_from text,
	revert_sha text,
	-- leader / user
	requested_by text not null,
	note text,
	-- 这一版包含的活（任务号 JSON 数组）
	tasks text not null default '[]',
	-- 已退回的这一版，后来被第几版合主干时“撤销那次退回”带回来了（null = 还没有；连着退回几版后再合，要把每一版都撤销回来）
	reapplied_by integer,
	error text,
	created_at text not null,
	updated_at text not null,
	unique (team_id, n)
);
create index if not exists idx_tasks_team on tasks(team_id, status);
-- 第 5d 步：审计记录（设计 B 节）。面板 / 命令里写成 A<编号>。
-- state：note 的 new → ok / bad / unreviewed / seen；stop 的 done；hold 的 pending → waiting → approved / denied / closed
create table if not exists audit_records (
	id integer primary key autoincrement,
	task_id integer not null, attempt_id integer,
	team_id integer, member_id integer,
	role text not null,
	agent text not null, tool text not null,
	rule text not null, tier text not null, level text not null,
	hits text not null default '[]',
	reason text not null,
	plain text not null,
	snippet text not null,
	full_text text not null,
	full_len integer not null, full_lines integer not null,
	approvable integer not null default 1,
	match_key text,
	action text not null,
	wait_for text,
	state text not null,
	repeat integer not null default 1,
	checked text,
	review_by text, review_note text, reviewed_at text,
	release_note text, delivered_at text,
	valid_attempt integer, consumed_at text,
	notified_at text, notify_count integer not null default 0,
	msg_id integer,
	created_at text not null, updated_at text not null
);
create index if not exists ix_audit_task on audit_records(task_id, id);
create index if not exists ix_audit_team on audit_records(team_id, state);
create index if not exists ix_audit_state on audit_records(state);
`;

type Row = Record<string, unknown>;

function toTask(r: Row): Task {
	return {
		...(r as unknown as Task),
		allow: JSON.parse(String(r.allow)),
		readonly: JSON.parse(String(r.readonly)),
		subagent_limits: JSON.parse(String(r.subagent_limits ?? '{}')),
		depends_on: JSON.parse(String(r.depends_on ?? '[]')),
		child_subagent_limits: JSON.parse(String(r.child_subagent_limits ?? '{}')),
		escalate: r.escalate == null ? null : JSON.parse(String(r.escalate)),
		kind: String(r.kind ?? 'task'),
		team_id: r.team_id == null ? null : Number(r.team_id),
		member_id: r.member_id == null ? null : Number(r.member_id),
		interrupt_count: Number(r.interrupt_count ?? 0),
		exempt: JSON.parse(String(r.exempt ?? '[]')),
		pool_order: Number(r.pool_order ?? 100),
		origin: r.origin == null ? null : String(r.origin),
		why: r.why == null ? null : String(r.why),
		team_item: Number(r.team_item ?? 0),
		pool_orig: r.pool_orig == null ? null : String(r.pool_orig),
		stop_note: r.stop_note == null ? null : String(r.stop_note),
		needs_reassign: Number(r.needs_reassign ?? 0),
		net_read: Number(r.net_read ?? 0),
		local_tools: Number(r.local_tools ?? 0),
	};
}

const UPDATABLE = new Set([
	'status',
	'agent',
	'attempts',
	'stage_attempts',
	'max_attempts',
	'branch',
	'worktree',
	'base_sha',
	'session_id',
	'dsh_home',
	'handoff_from',
	'feedback',
	'archived',
	'last_worktree',
	'subagents',
	'subagent_limits',
	'merge_sha',
	'plan_json',
	'depends_on',
	'parent_id',
	'kind',
	'child_agent',
	'child_subagent_limits',
	'auto_merge',
	'tidied',
	'triage',
	'review',
	'review_rounds',
	'feedback_by',
	'export_info',
	'no_review',
	'escalate',
	'model',
	'effort',
	'team_id',
	'member_id',
	'interrupt_count',
	'exempt',
	// 第 2b 步：1 / 2 级申请批准后放开这件活的范围
	'allow',
	'pool_order',
	'origin',
	'why',
	'team_item',
	'pool_orig',
	'stop_note',
	'needs_reassign',
	'net_read',
	'local_tools',
	'last_report',
	'reason',
]);

export class Store {
	db: DatabaseSync;

	constructor(file: string) {
		this.db = new DatabaseSync(file);
		// 调度器、看板、CLI 可能是不同进程同时访问
		this.db.exec('pragma journal_mode = wal; pragma busy_timeout = 5000;');
		this.db.exec(SCHEMA);
		this.migrate();
		this.db.exec(TEAM_SCHEMA);
		// 第 3b 步挑错后加的列（开发期间建过的库补上；team_releases 要在 TEAM_SCHEMA 之后才有）
		const rcols = new Set((this.db.prepare('pragma table_info(team_releases)').all() as Row[]).map((r) => String(r.name)));
		if (!rcols.has('reapplied_by')) this.db.exec('alter table team_releases add column reapplied_by integer');
		// 第 5 步加的列（预算挡住的程度、收尾时组员都做完的时间）
		const tcols = new Set((this.db.prepare('pragma table_info(teams)').all() as Row[]).map((r) => String(r.name)));
		if (!tcols.has('budget_hold')) this.db.exec('alter table teams add column budget_hold integer not null default 0');
		if (!tcols.has('handoff_at')) this.db.exec('alter table teams add column handoff_at text');
		// 第 5d 步：两个开关（联网查资料 / 本机工具，建组时定；旧代码不读）
		if (!tcols.has('net_read')) this.db.exec('alter table teams add column net_read integer not null default 0');
		if (!tcols.has('local_tools')) this.db.exec('alter table teams add column local_tools integer not null default 0');
	}

	// 旧库缺的列在这里补，避免已有队列数据丢失
	migrate(): void {
		const cols = new Set((this.db.prepare('pragma table_info(tasks)').all() as Row[]).map((r) => String(r.name)));
		if (!cols.has('stage_attempts')) {
			this.db.exec('alter table tasks add column stage_attempts integer not null default 0');
			this.db.exec('update tasks set stage_attempts = attempts');
		}
		if (!cols.has('handoff_from')) this.db.exec('alter table tasks add column handoff_from text');
		if (!cols.has('feedback')) {
			this.db.exec('alter table tasks add column feedback text');
			// 之前驳回时写的原因只存在 reason 里，补进来，重试时也能交给 AI
			this.db.exec(`update tasks set feedback = reason where status = 'rejected' and reason is not null and reason <> '你已驳回'`);
		}
		if (!cols.has('archived')) this.db.exec('alter table tasks add column archived integer not null default 0');
		if (!cols.has('last_worktree')) this.db.exec('alter table tasks add column last_worktree text');
		if (!cols.has('subagents')) this.db.exec('alter table tasks add column subagents integer not null default 0');
		for (const [col, ddl] of [
			['merge_sha', 'text'],
			['kind', "text not null default 'task'"],
			['parent_id', 'integer'],
			['depends_on', "text not null default '[]'"],
			['plan_json', 'text'],
			['child_agent', 'text'],
			['child_subagent_limits', "text not null default '{}'"],
			['auto_merge', 'integer not null default 0'],
			['tidied', 'integer not null default 0'],
			['triage', 'text'],
			['review', 'text'],
			['review_rounds', 'integer not null default 0'],
			['feedback_by', 'text'],
			['export_info', 'text'],
			['no_review', 'integer not null default 0'],
			['escalate', 'text'],
			['model', 'text'],
			['effort', 'text'],
			// 工作组（第 2a 步）
			['team_id', 'integer'],
			['member_id', 'integer'],
			['interrupt_count', 'integer not null default 0'],
			['exempt', "text not null default '[]'"],
			// 工作组（第 2b 步）：组长加活时用
			['pool_order', 'integer not null default 100'],
			['origin', 'text'],
			// 第 3a 步：任务池里的活“为什么要做”
			['why', 'text'],
			['team_item', 'integer not null default 0'],
			['pool_orig', 'text'],
			// 第 3b 步：组长叫停带的新说明；额度用完停下、等组长改派
			['stop_note', 'text'],
			['needs_reassign', 'integer not null default 0'],
			// 第 5d 步：普通任务的两个开关（旧代码不读，等于关）
			['net_read', 'integer not null default 0'],
			['local_tools', 'integer not null default 0'],
		]) {
			if (!cols.has(col)) this.db.exec(`alter table tasks add column ${col} ${ddl}`);
		}
		if (!cols.has('subagent_limits')) {
			this.db.exec("alter table tasks add column subagent_limits text not null default '{}'");
			// 旧任务的统一上限原样分给三家，行为不变
			this.db.exec(`update tasks set subagent_limits = json_object('dsh', subagents, 'claude', subagents, 'codex', subagents) where subagents > 0`);
		}
		const acols = new Set((this.db.prepare('pragma table_info(attempts)').all() as Row[]).map((r) => String(r.name)));
		if (!acols.has('tokens_cache_write')) this.db.exec('alter table attempts add column tokens_cache_write integer not null default 0');
		const scols = new Set((this.db.prepare('pragma table_info(agent_state)').all() as Row[]).map((r) => String(r.name)));
		if (!scols.has('quota')) {
			this.db.exec('alter table agent_state add column quota text');
			this.db.exec('alter table agent_state add column quota_at text');
		}
		if (!scols.has('quota_source')) this.db.exec('alter table agent_state add column quota_source text');
		if (!scols.has('paid')) this.db.exec('alter table agent_state add column paid text');
		if (!acols.has('paid')) this.db.exec('alter table attempts add column paid integer not null default 0');
		if (!acols.has('cost_usd')) this.db.exec('alter table attempts add column cost_usd real');
	}

	pauseAgent(agent: string, until: string, reason: string): void {
		this.db
			.prepare(
				`insert into agent_state (agent, paused_until, reason, updated_at) values (?, ?, ?, ?)
				 on conflict(agent) do update set paused_until = excluded.paused_until, reason = excluded.reason, updated_at = excluded.updated_at`,
			)
			.run(agent, until, reason, nowIso());
	}

	// 记录最近一次看到的订阅额度窗口；不影响暂停状态
	setAgentQuota(agent: string, quota: unknown, source = '最近一次 Claude 运行'): void {
		this.db
			.prepare(
				`insert into agent_state (agent, quota, quota_at, quota_source, updated_at) values (?, ?, ?, ?, ?)
				 on conflict(agent) do update set quota = excluded.quota, quota_at = excluded.quota_at, quota_source = excluded.quota_source, updated_at = excluded.updated_at`,
			)
			.run(agent, JSON.stringify(quota), nowIso(), source, nowIso());
	}

	agentQuota(agent: string): {
		windows: Record<string, { utilization: number; resetsAt: string }>;
		at: string;
		source: string | null;
		paid: { available: boolean; note: string } | null;
	} | null {
		const r = this.db.prepare('select quota, quota_at, quota_source, paid from agent_state where agent = ?').get(agent) as Row | undefined;
		if (!r?.quota) return null;
		return {
			windows: JSON.parse(String(r.quota)),
			at: String(r.quota_at),
			source: r.quota_source ? String(r.quota_source) : null,
			paid: r.paid ? JSON.parse(String(r.paid)) : null,
		};
	}

	setAgentPaid(agent: string, paid: { available: boolean; note: string }): void {
		this.db
			.prepare(
				`insert into agent_state (agent, paid, updated_at) values (?, ?, ?)
				 on conflict(agent) do update set paid = excluded.paid, updated_at = excluded.updated_at`,
			)
			.run(agent, JSON.stringify(paid), nowIso());
	}

	// 今天在“付费模式”下启动过的运行次数，用于每日上限
	paidRunsToday(agent: string): number {
		const r = this.db.prepare('select count(*) as n from attempts where agent = ? and paid = 1 and started_at >= ?').get(agent, localMidnightIso()) as Row;
		return Number(r.n);
	}

	// 今天付费模式下真实花掉的美元（Claude api_key 方式才有）
	paidCostToday(agent: string): number {
		return this.paidCostSince(agent, localMidnightIso());
	}

	// 某个时间以来付费模式下花掉的美元（API 额度估算剩余用）
	paidCostSince(agent: string, sinceIso: string): number {
		const r = this.db.prepare('select coalesce(sum(cost_usd), 0) as c from attempts where agent = ? and paid = 1 and started_at >= ?').get(agent, sinceIso) as Row;
		return Number(r.c);
	}

	// 工作组的活不算在内：自动接手（takeovers）、判断难度都不能碰它们（换代理会清掉组员的会话、搬出隔间）
	queuedFor(agent: string): Task[] {
		return (this.db.prepare(`select * from tasks where status = 'queued' and agent = ? and archived = 0 and team_id is null order by id`).all(agent) as Row[]).map(toTask);
	}

	agentPause(agent: string): { until: string; reason: string } | null {
		const r = this.db.prepare('select paused_until, reason from agent_state where agent = ?').get(agent) as Row | undefined;
		if (!r?.paused_until || String(r.paused_until) <= nowIso()) return null;
		return { until: String(r.paused_until), reason: String(r.reason ?? '') };
	}

	close(): void {
		this.db.close();
	}

	createTask(t: {
		project: string;
		title: string;
		spec: string;
		allow: string[];
		readonly: string[];
		agent: string;
		maxAttempts: number;
		subagentLimits?: Record<string, number>;
		noReview?: boolean;
		escalate?: string[] | null;
		model?: string | null;
		effort?: string | null;
		// 工作组的活：属于哪个组、哪个座位（第 2b / 3 步建活时填；普通任务不写）
		teamId?: number | null;
		memberId?: number | null;
		status?: TaskStatus;
	}): number {
		const ts = nowIso();
		const r = this.db
			.prepare(
				`insert into tasks (project, title, spec, allow, readonly, agent, status, max_attempts, subagent_limits, no_review, escalate, model, effort, team_id, member_id, created_at, updated_at)
				 values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				t.project,
				t.title,
				t.spec,
				JSON.stringify(t.allow),
				JSON.stringify(t.readonly),
				t.agent,
				t.status ?? 'queued',
				t.maxAttempts,
				JSON.stringify(t.subagentLimits ?? {}),
				t.noReview ? 1 : 0,
				t.escalate == null ? null : JSON.stringify(t.escalate),
				t.model || null,
				t.effort || null,
				t.teamId ?? null,
				t.memberId ?? null,
				ts,
				ts,
			);
		return Number(r.lastInsertRowid);
	}

	getTask(id: number): Task | null {
		const r = this.db.prepare('select * from tasks where id = ?').get(id) as Row | undefined;
		return r ? toTask(r) : null;
	}

	listTasks(limit = 200, includeArchived = false): Task[] {
		const sql = includeArchived ? 'select * from tasks order by id desc limit ?' : 'select * from tasks where archived = 0 order by id desc limit ?';
		return (this.db.prepare(sql).all(limit) as Row[]).map(toTask);
	}

	withStatus(status: TaskStatus): Task[] {
		return (this.db.prepare('select * from tasks where status = ? and archived = 0 order by id').all(status) as Row[]).map(toTask);
	}

	childrenOf(parentId: number): Task[] {
		return (this.db.prepare('select * from tasks where parent_id = ? order by id').all(parentId) as Row[]).map(toTask);
	}

	// 只清除已经结束的任务；返回实际清除的数量
	archive(ids: number[]): number {
		let n = 0;
		// 工作组的活：组还没结束时不清（组聊、任务池还要用这些记录）
		const stmt = this.db.prepare(
			`update tasks set archived = 1, updated_at = ? where id = ? and archived = 0 and status in ('accepted', 'rejected', 'cancelled', 'merged')
			 and (team_id is null or team_id in (select id from teams where status in ('done', 'cancelled')))`,
		);
		for (const id of ids) n += Number(stmt.run(nowIso(), id).changes);
		return n;
	}

	// 取出并立刻标记为 running，同一进程内不会被重复领取
	// 依赖的任务都已合并进项目，才算可以开始：否则它拿不到前面任务的代码
	dependenciesMet(t: Task): boolean {
		if (!t.depends_on?.length) return true;
		const q = this.db.prepare('select status from tasks where id = ?');
		return t.depends_on.every((id) => (q.get(id) as Row | undefined)?.status === 'merged');
	}

	// 组长（kind = team-lead）不走这里，由工作组自己叫醒（第 2b 步）；交给“自动”的不会是工作组的活，以防万一也排除。
	// 工作组的活：同一个座位同时只跑一件（一个隔间、一个会话），这个座位还有活在运行 / 验收 / 复核就先不领。
	// 第 5 步预算：组被预算挡住（budget_hold）时不领新活；只到 100%（= 1）时，开过工的（attempts 表里有这件的记录，
	// 例如 120% 叫停后放回排队、被重启打断的，哪怕是第一轮）接着做；到 120%（= 2）一律不领
	claimNextQueued(agent: string): Task | null {
		const rows = this.db
			.prepare(
				`select * from tasks where status = 'queued' and agent = ? and kind != 'team-lead' and (? != 'auto' or team_id is null)
				 and (team_id is null or coalesce((select tm.budget_hold from teams tm where tm.id = tasks.team_id), 0) = 0
				      or ((select tm.budget_hold from teams tm where tm.id = tasks.team_id) = 1 and exists (select 1 from attempts a where a.task_id = tasks.id)))
				 and (member_id is null or not exists (select 1 from tasks b where b.member_id = tasks.member_id and b.id != tasks.id and b.status in ('running', 'gating', 'reviewing')))
				 order by id`,
			)
			.all(agent, agent) as Row[];
		const r = rows.map(toTask).find((t) => this.dependenciesMet(t));
		if (!r) return null;
		const changed = this.db
			.prepare(`update tasks set status = 'running', updated_at = ? where id = ? and status = 'queued'`)
			.run(nowIso(), r.id);
		return changed.changes === 1 ? this.getTask(r.id) : null;
	}

	// 按编号领取一件排队中的任务（还是“排队”才改成“运行中”，防两处同时领）；给工作组叫醒组长用
	claimTaskById(id: number): Task | null {
		const changed = this.db.prepare(`update tasks set status = 'running', updated_at = ? where id = ? and status = 'queued'`).run(nowIso(), id);
		return changed.changes === 1 ? this.getTask(id) : null;
	}

	updateTask(id: number, fields: Partial<Task>): void {
		const keys = Object.keys(fields).filter((k) => UPDATABLE.has(k));
		if (keys.length === 0) return;
		const sets = keys.map((k) => `${k} = ?`).join(', ');
		// 数组 / 对象字段（例如 subagent_limits）以 JSON 存
		const values = keys.map((k) => {
			const v = (fields as Row)[k];
			return (v !== null && typeof v === 'object' ? JSON.stringify(v) : v) as string | number | null;
		});
		this.db.prepare(`update tasks set ${sets}, updated_at = ? where id = ?`).run(...values, nowIso(), id);
	}

	addAttempt(taskId: number, n: number, agent: string, logPath: string, paid = false): number {
		const r = this.db
			.prepare('insert into attempts (task_id, n, agent, started_at, log_path, paid) values (?, ?, ?, ?, ?, ?)')
			.run(taskId, n, agent, nowIso(), logPath, paid ? 1 : 0);
		return Number(r.lastInsertRowid);
	}

	finishAttempt(
		id: number,
		f: {
			outcome: string;
			errorCode?: string | null;
			tokensIn: number;
			tokensOut: number;
			tokensCacheRead: number;
			tokensCacheWrite?: number;
			costUsd?: number | null;
			finalText: string;
		},
	): void {
		this.db
			.prepare(
				`update attempts set ended_at = ?, outcome = ?, error_code = ?, tokens_in = ?, tokens_out = ?, tokens_cache_read = ?, tokens_cache_write = ?, cost_usd = ?, final_text = ? where id = ?`,
			)
			.run(nowIso(), f.outcome, f.errorCode ?? null, f.tokensIn, f.tokensOut, f.tokensCacheRead, f.tokensCacheWrite ?? 0, f.costUsd ?? null, f.finalText, id);
	}

	// 跑的过程中写入到目前为止的用量，面板每 3 秒刷新就能看到；只改还没结束的那一轮（结束时 finishAttempt 写最终数）
	updateAttemptUsage(id: number, u: { tokensIn: number; tokensOut: number; tokensCacheRead: number; tokensCacheWrite: number }): void {
		this.db
			.prepare('update attempts set tokens_in = ?, tokens_out = ?, tokens_cache_read = ?, tokens_cache_write = ? where id = ? and ended_at is null')
			.run(u.tokensIn, u.tokensOut, u.tokensCacheRead, u.tokensCacheWrite, id);
	}

	setAttemptLog(attemptId: number, logPath: string): void {
		this.db.prepare('update attempts set log_path = ? where id = ?').run(logPath, attemptId);
	}

	setGateReport(attemptId: number, report: string): void {
		this.db.prepare('update attempts set gate_report = ? where id = ?').run(report, attemptId);
	}

	attemptsFor(taskId: number): Attempt[] {
		return this.db.prepare('select * from attempts where task_id = ? order by n').all(taskId) as unknown as Attempt[];
	}

	addEvent(taskId: number | null, attemptId: number | null, level: 'info' | 'warn' | 'error', kind: string, message: string): void {
		this.db
			.prepare('insert into events (task_id, attempt_id, ts, level, kind, message) values (?, ?, ?, ?, ?, ?)')
			.run(taskId, attemptId, nowIso(), level, kind, message);
	}

	recentEvents(limit = 50, taskId?: number): EventRow[] {
		if (taskId !== undefined) {
			return this.db
				.prepare('select * from events where task_id = ? order by id desc limit ?')
				.all(taskId, limit) as unknown as EventRow[];
		}
		return this.db.prepare('select * from events order by id desc limit ?').all(limit) as unknown as EventRow[];
	}

	// 缓存命中的 token 单价低得多，所以分开统计；预算按“未命中输入 + 输出”计
	usageToday(agent: string): { tokensIn: number; tokensOut: number; tokensCacheRead: number; attempts: number } {
		const r = this.db
			.prepare(
				`select coalesce(sum(tokens_in),0) as i, coalesce(sum(tokens_out),0) as o, coalesce(sum(tokens_cache_read),0) as c, count(*) as n
				 from attempts where agent = ? and started_at >= ?`,
			)
			.get(agent, localMidnightIso()) as Row;
		return { tokensIn: Number(r.i), tokensOut: Number(r.o), tokensCacheRead: Number(r.c), attempts: Number(r.n) };
	}

	// 调度器崩溃或被关掉时，正在跑的任务没有结果，交给人判断是否重跑。
	// 工作组的活不在这里处理：交给 src/team/recover.ts（带会话和隔间接着做）
	recoverInterrupted(): number {
		const r = this.db
			.prepare(
				`update tasks set status = 'needs_human', reason = '调度器重启时该任务被中断，请确认后 retry', updated_at = ?
				 where status in ('running', 'gating') and team_id is null`,
			)
			.run(nowIso());
		return Number(r.changes);
	}
}
