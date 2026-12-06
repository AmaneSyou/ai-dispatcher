'use strict';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const fmt = (n) => Number(n || 0).toLocaleString('zh-CN');
const lines = (s) => String(s || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean);

const AGENT_NAME = { dsh: 'DSH', claude: 'Claude', codex: 'Codex', gemini: 'Gemini', 'agy-claude': 'Claude（Antigravity）', 'claude-api': 'Claude（API）', auto: '自动' };
const usd = (n) => `$${Number(n || 0).toFixed(2)}`;

// Claude（API）促销额度：估计剩余（调度器 + 登记过账本的程序的花费），余额以 Console 为准
function apiCreditStatus(c) {
	if (!c.enabled) return { cls: 'off', text: '未启用' };
	if (!c.available) return { cls: 'bad', text: c.skipped ? c.skipped.replace(/^claude-api（|）$/g, '') : '不可用' };
	if (c.block) return { cls: 'warn', text: '暂停派发' };
	return { cls: 'ok', text: c.running ? `运行中 ${c.running}` : '可用' };
}
const LABEL = { queued: '排队中', running: '运行中', gating: '验收中', needs_human: '需要你处理', passed: '待你验收', accepted: '已接受', rejected: '已驳回', cancelled: '已取消', failed: '失败', merged: '已合并', planned: '待批准拆分', split: '已拆分', reviewing: '复核中' };
// retry：卡片上直接给“重试”；clear：标题栏给“清除”（只从看板隐藏，记录和分支保留）
const COLS = [
	{ name: '排队中', color: 'var(--queued)', st: ['queued'] },
	{ name: '运行 / 验收中', color: 'var(--accent)', st: ['running', 'gating', 'reviewing', 'split'], pulse: true },
	{ name: '需要你处理', color: 'var(--warn)', st: ['needs_human', 'failed'] },
	{ name: '待你验收', color: 'var(--ok)', st: ['passed', 'planned'] },
	{ name: '已驳回', color: 'var(--bad)', st: ['rejected'], retry: true, clear: true },
	{ name: '已结束', color: 'var(--muted)', st: ['accepted', 'cancelled', 'merged'], limit: 15, clear: true },
];
const WINDOW = { five_hour: '5 小时窗口', seven_day: '每周窗口' };
// 子代理上限的简短说明，例如 "DSH≤4 · Claude≤2"；都没开返回空
const subText = (t) => Object.entries(t.subagent_limits || {}).filter(([, n]) => n > 0).map(([a, n]) => `${AGENT_NAME[a] || a}≤${n}`).join(' · ');

// 大任务：子任务合并进度；子任务：还在等哪几项合并
const kids = (t) => state.tasks.filter((k) => k.parent_id === t.id);
function splitProgress(t) {
	const ks = kids(t).filter((k) => k.status !== 'cancelled');
	return `子任务已合并 ${ks.filter((k) => k.status === 'merged').length}/${ks.length}`;
}
function depWait(t) {
	if (t.status !== 'queued' || !t.depends_on?.length) return '';
	const pending = t.depends_on.map((id) => state.tasks.find((k) => k.id === id) || { id, status: 'unknown' }).filter((k) => k.status !== 'merged');
	if (!pending.length) return '';
	const dead = pending.filter((k) => ['cancelled', 'rejected'].includes(k.status));
	if (dead.length) return `依赖的 ${dead.map((k) => `#${k.id}`).join('、')} 已${LABEL[dead[0].status]}，这一项不会开始`;
	return `等待 ${pending.map((k) => `#${k.id}`).join('、')} 合并进项目后开始`;
}

// 新建任务里三家的子代理选项
for (const s of document.querySelectorAll('.f-sub')) {
	s.innerHTML = [0, 2, 3, 4, 6].map((n) => `<option value="${n}">${n ? `最多 ${n} 个` : '不使用'}</option>`).join('');
}

const UNCOUNTED = {
	SESSION_INVALID: '旧会话接不上，已自动换新会话',
	QUOTA_EXHAUSTED: '额度用完，等恢复后继续',
	MODEL_UNAVAILABLE: '模型不可用',
	INVALID_CREDENTIAL: '登录或密钥问题',
	UNAUTHORIZED: '登录或密钥问题',
	NETWORK: '网络问题',
	SPAWN_FAILED: '程序没能启动',
};
// 已经过了重置时间的窗口，旧数据没意义，按满额显示
const left = (w) => (new Date(w.resetsAt) <= Date.now() ? 100 : Math.max(0, Math.min(100, Math.round((1 - w.utilization) * 100))));

let state = null;
let tab = 'board';

// 第 4 步（挑错 S9）：网页里不再带操作口令。打开面板时服务器给了一个 HttpOnly 的登录 cookie（网页脚本读不到），
// 请求自动带上；写操作浏览器会带上本机的 Origin 头
async function api(path, body) {
	const opts = { headers: {}, credentials: 'same-origin' };
	if (body !== undefined) {
		opts.method = 'POST';
		opts.headers['content-type'] = 'application/json';
		opts.body = JSON.stringify(body);
	}
	const r = await fetch(path, opts);
	// 没登录（直接在浏览器里打开了网址，或登录记录过期）：不再刷新页面（刷新也拿不到口令），提示从托盘 / 快捷方式重新打开
	if (r.status === 401) {
		$('relogin').hidden = false;
		throw new Error('面板没登录：请从托盘图标或桌面快捷方式重新打开');
	}
	const data = await r.json().catch(() => ({}));
	if (!r.ok) throw new Error(data.error || `请求失败（${r.status}）`);
	return data;
}

let toastTimer;
// 用 popover 进入顶层，才能显示在详情弹窗上面；每次重新弹出，保证叠在最新打开的弹窗之上
function toast(msg, err = false) {
	const t = $('toast');
	t.textContent = msg;
	t.className = `toast show${err ? ' err' : ''}`;
	if (t.showPopover) {
		if (t.matches(':popover-open')) t.hidePopover();
		t.showPopover();
	}
	clearTimeout(toastTimer);
	toastTimer = setTimeout(() => {
		t.className = 'toast';
		if (t.hidePopover && t.matches(':popover-open')) t.hidePopover();
	}, err ? 7000 : 4000);
}

async function act(fn, okMsg) {
	try {
		const r = await fn();
		toast(r?.message || okMsg || '完成');
		await refresh();
		return r;
	} catch (e) {
		toast(e.message, true);
		return null;
	}
}

function until(iso) {
	const ms = new Date(iso) - Date.now();
	if (ms <= 0) return '已重置';
	const h = Math.floor(ms / 3600000);
	const m = Math.floor((ms % 3600000) / 60000);
	if (h >= 48) return `${Math.floor(h / 24)} 天 ${h % 24} 小时后`;
	return h ? `${h} 小时 ${m} 分后` : `${m} 分钟后`;
}
const when = (iso) => new Date(iso).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

function agentStatus(a) {
	if (!a.enabled) return { text: '已停用', cls: 'off' };
	if (a.name !== 'dsh' && !a.available) return { text: a.skipped ? a.skipped.replace(/^\w+（|）$/g, '') : '不可用', cls: 'bad' };
	if (a.pause) return { text: `额度用完，${when(a.pause.until)} 恢复`, cls: 'warn' };
	if (a.block) return { text: '额度保护中，暂停派发', cls: 'warn' };
	if (a.paidMode) return { text: `付费模式（今日 ${a.paid.runsToday}/${a.paid.cap} 轮）`, cls: 'warn' };
	if (a.name === 'dsh' && a.budget && a.usage.tokensIn + a.usage.tokensOut >= a.budget) return { text: '今日预算用完', cls: 'warn' };
	return { text: a.running ? `运行中 ${a.running} 个` : '可用', cls: 'ok' };
}

// ---------- 顶部与状态条 ----------
function renderTop() {
	const live = $('live');
	const busyList = state.tasks.filter((t) => t.status === 'running' || t.status === 'gating');
	const queuedList = state.tasks.filter((t) => t.status === 'queued');
	const busy = busyList.length;
	const queued = queuedList.length;
	// 工作组的活默认不在看板上显示：顶上的数里有几个是工作组的就注明（第 4 步挑错 面板 12）
	const teamN = [...busyList, ...queuedList].filter((t) => t.team_id).length;
	const teamNote = teamN && !$('showTeamTasks').checked ? `（其中 ${teamN} 个是工作组的，在“工作组”页看）` : '';
	live.className = `pill ${busy ? 'busy' : 'ok'}`;
	live.textContent = (busy ? `运行中 ${busy} 个 · 排队 ${queued}` : queued ? `排队 ${queued} 个` : '空闲') + teamNote;
	// 第 5d 步：顶栏“N 条命令等你放行”（点了打开第一件：普通任务开详情，工作组的去工作组页）
	const ab = $('auditBadge');
	// 第 5d 步挑错（面板 1）：只数普通任务的；工作组的算在“工作组有事等你处理”那个按钮里，免得同一件事算两遍
	const nHold = Number(state.auditWaitingTasks ?? state.auditWaiting ?? 0);
	ab.hidden = !nHold;
	ab.textContent = `${nHold} 条命令等你放行`;
	ab.onclick = () => {
		const t = state.tasks.find((x) => !x.team_id && x.audit?.hold?.waitFor === 'user' && x.status === 'needs_human') || state.tasks.find((x) => x.audit?.hold?.waitFor === 'user' && x.status === 'needs_human');
		if (!t) return;
		if (t.team_id) {
			pickTeam(t.team_id);
			switchTab('team');
		} else openTask(t.id);
	};

	$('agentStrip').innerHTML =
		state.agents
		.map((a) => {
			const s = agentStatus(a);
			let detail;
			if (a.name === 'dsh') detail = `今日剩余 <b>${fmt(Math.max(0, a.budget - a.usage.tokensIn - a.usage.tokensOut))}</b> token`;
			else if (a.quota)
				detail =
					'剩余 ' +
					Object.entries(a.quota.windows)
						.map(([k, w]) => `${k === 'five_hour' ? '5h' : k === 'seven_day' ? '周' : k} <b>${left(w)}%</b>`)
						.join(' · ');
			else detail = '<span class="sub">额度未知（运行一次后显示）</span>';
			return `<div class="chip${s.cls === 'warn' || s.cls === 'bad' ? ' warn' : ''}"><span class="name">${AGENT_NAME[a.name]}</span><span>${detail}</span><span class="${s.cls === 'ok' ? 'sub' : 'w'}">${esc(s.text)}</span></div>`;
		})
		.join('') +
		(state.apiCredit?.enabled
			? (() => {
					const c = state.apiCredit;
					const s = apiCreditStatus(c);
					return `<div class="chip${s.cls === 'warn' || s.cls === 'bad' ? ' warn' : ''}"><span class="name">${AGENT_NAME['claude-api']}</span><span>估计剩 <b>${usd(c.remaining)}</b> · 今日 ${usd(c.todayUsd)}</span><span class="${s.cls === 'ok' ? 'sub' : 'w'}">${esc(s.text)}</span></div>`;
				})()
			: '') +
		'<button type="button" class="btn mini" data-refresh-quota>刷新额度</button>';
}

// ---------- 看板 ----------
function renderBoard() {
	// 一个任务都没有（包括已清除的也只剩空看板）时，提示新手先看帮助
	$('firstHint').hidden = state.tasks.length > 0 || (state.teams ?? []).length > 0;
	// 第 4 步：工作组的活默认不混进主看板（每组一张汇总卡片，在“工作组”页看），勾了“显示工作组的活”才显示
	const showTeam = $('showTeamTasks').checked;
	const tasks = state.tasks.filter((t) => showTeam || !t.team_id);
	$('board').innerHTML = COLS.map((c) => {
		let items = tasks.filter((t) => c.st.includes(t.status));
		const total = items.length;
		if (c.limit) items = items.slice(0, c.limit);
		const body = items.length
			? items
					.map((t) => {
						// 排队中的任务如果它的 AI 被额度挡住了，直接写明在等什么，免得以为卡死了
						const ag = state.agents.find((a) => a.name === t.agent);
						const waiting =
							t.status === 'queued' && ag
								? ag.pause
									? `等待 ${AGENT_NAME[t.agent]} 额度恢复（约 ${when(ag.pause.until)}）`
									: ag.block
										? `等待 ${AGENT_NAME[t.agent]} 额度：${ag.block}`
										: ag.name !== 'dsh' && !ag.available
											? `${AGENT_NAME[t.agent]} 当前不可用（${ag.skipped || '未启用'}），任务会一直排队`
											: ''
								: '';
						const note =
							depWait(t) ||
							waiting ||
							(t.status === 'split' ? splitProgress(t) : t.status === 'planned' ? '拆分方案已出，等你批准' : t.status === 'reviewing' ? (t.live ? '另一个 AI 正在复核' : '验收通过，排队等复核') : t.agent === 'auto' ? (t.status === 'running' ? '正在判断难度' : '等待判断难度') : '') ||
							(t.status === 'rejected' ? (t.feedback ? `你的意见：${t.feedback}` : '没有写驳回原因') : t.status !== 'accepted' ? t.reason : '');
						const au = t.audit;
						const auTags = au
							? [au.hold ? `<span class="tag red">${au.hold.waitFor === 'leader' ? '等组长放行' : '等你放行'}</span>` : '', au.notes ? `<span class="tag yellow">越界提醒 ${au.notes}</span>` : '', au.alert ? '<span class="tag yellow">注意</span>' : ''].filter(Boolean).join(' ')
							: '';
						return `<div class="card" data-id="${t.id}">
					<div class="t">#${t.id} ${esc(t.title)}</div>${auTags ? `<div class="m">${auTags}</div>` : ''}
					<div class="m">${t.kind === 'plan' ? '<span class="tag">大任务</span> ' : ''}${esc(t.project)} · ${AGENT_NAME[t.agent] || esc(t.agent)}${t.kind === 'plan' ? ' 拆分' : ''} · 第 ${t.stage_attempts}/${t.max_attempts} 轮${subText(t) ? ` · 子代理 ${subText(t)}` : ''}${t.handoff_from ? ` · 由 ${AGENT_NAME[t.handoff_from] || esc(t.handoff_from)} 升级` : ''}${t.parent_id ? ` · 属于 #${t.parent_id}` : ''}${t.auto_merge && t.kind !== 'plan' ? ' · 自动合并' : ''}</div>
					${note ? `<div class="r">${esc(note)}</div>` : ''}
					${c.retry ? `<div class="cardact"><button type="button" class="btn mini primary" data-retry="${t.id}">重试</button></div>` : ''}
				</div>`;
					})
					.join('')
			: '<div class="empty">暂无</div>';
		const clear = c.clear && total ? `<button type="button" class="btn mini ghost" data-clear="${c.st.join(',')}">清除</button>` : '';
		return `<div class="col"><h3><span><span class="dot${c.pulse && total ? ' pulse' : ''}" style="background:${c.color}"></span>${c.name}</span><span class="hacts">${clear}<span class="tag">${total}</span></span></h3>${body}</div>`;
	}).join('');
}

$('agentStrip').addEventListener('click', (e) => {
	const b = e.target.closest('[data-refresh-quota]');
	if (b) refreshQuota(b);
});
$('quotaRefresh').addEventListener('click', (e) => refreshQuota(e.currentTarget));

$('board').addEventListener('click', (e) => {
	const retry = e.target.closest('[data-retry]');
	if (retry) {
		retry.disabled = true;
		act(() => api(`/api/task/${retry.dataset.retry}/retry`, {}));
		return;
	}
	const clear = e.target.closest('[data-clear]');
	if (clear) {
		const statuses = clear.dataset.clear.split(',');
		// 没勾“显示工作组的活”时：数量只算看得到的，请求里也说明不含工作组的活（第 4 步挑错 正确性 8）
		const showTeam = $('showTeamTasks').checked;
		const n = state.tasks.filter((t) => statuses.includes(t.status) && (showTeam || !t.team_id)).length;
		if (confirm(`从看板清除这 ${n} 个任务吗？\n只是不再显示，任务记录、日志和代码分支都会保留。`)) act(() => api('/api/tasks/archive', { statuses, noTeam: !showTeam }));
		return;
	}
	const card = e.target.closest('.card');
	if (card) openTask(Number(card.dataset.id));
});

// ---------- 任务详情 ----------
async function openTask(id) {
	let d;
	let audit = null;
	try {
		[d, audit] = await Promise.all([api(`/api/task/${id}`), api(`/api/audit?task=${id}`).catch(() => null)]);
	} catch (e) {
		return toast(e.message, true);
	}
	const t = d.task;
	// 第 5d 步（F 节）：到“待你验收”时，做的时候碰过工作区以外的地方要提一句
	const freshNotes = (audit?.records || []).filter((r) => r.action === 'note' && (r.state === 'new' || r.state === 'unreviewed')).length;
	const auditTop = t.status === 'passed' && freshNotes ? `<p class="warnbox">做的时候有 ${freshNotes} 条越界提醒（只记下、没停下），合并前看一眼下面的“越界提醒”。</p>` : '';
	const agents = state.agents.filter((a) => a.enabled && (a.name === 'dsh' || a.available)).map((a) => a.name);
	const agentSelect = `<select id="dlgAgent" style="display:inline-block;width:auto">${agents.map((a) => `<option value="${a}"${a === t.agent ? ' selected' : ''}>${AGENT_NAME[a]}</option>`).join('')}</select>`;
	const btn = (action, label, cls = '') => `<button type="button" class="btn ${cls}" data-act="${action}">${label}</button>`;
	let actions = '';
	// 第 5d 步挑错（面板 2）：有命令等你放行时，下面那排“重试 / 换它接手 / 从头重来”不当主按钮，并写清点了等于不放行
	const holdNow = t.status === 'needs_human' && (audit?.records || []).some((r) => r.state === 'waiting' && r.waitFor === 'user');
	// 上次合并失败（冲突或合并后检查没过）时，多给一个“在最新代码上重做”
	const mergeFailed = ['passed', 'accepted'].includes(t.status) && /冲突|合并后|合并失败/.test(t.reason || '');
	const redo = mergeFailed ? btn('redo_latest', '让 AI 在最新代码上重做') : '';
	// 大任务在拆分之后有自己的一套按钮；拆分本身排队、运行、失败时和普通任务一样
	if (t.kind === 'plan' && ['planned', 'split', 'merged'].includes(t.status)) {
		if (t.status === 'planned') actions = btn('approve_plan', '批准并开始', 'primary') + btn('replan', '让 AI 重新拆分') + agentSelect + btn('cancel', '取消', 'danger');
		else if (t.status === 'split') actions = btn('cancel', '取消剩下的子任务', 'danger');
		else actions = btn('archive', '从看板清除', 'ghost');
	} else if (t.status === 'passed') actions = btn('merge', '接受并合并到项目', 'primary') + btn('accept', '只接受（我自己合并）') + btn('reject', '驳回') + agentSelect + btn('handoff', '交给它重做') + redo;
	else if (['needs_human', 'failed', 'rejected', 'cancelled'].includes(t.status))
		actions =
			(holdNow ? '<p class="warnbox" style="width:100%">现在有命令等你放行：请先在上面的红框里点“放行，接着做”或“不行”。直接点下面的按钮（重试、换它接手、从头重来、放弃）= 不放行那条命令。</p>' : '') +
			btn('retry', t.status === 'rejected' ? '按意见在这一版上修改' : '在原基础上重试', holdNow ? '' : 'primary') +
			agentSelect +
			btn('handoff', '换它接手') +
			btn('fresh', '从头重来') +
			// 这个任务单独选了模型 / 强度（例如选的模型不可用）：同一家改回设置里的再试
			(t.model || t.effort ? btn('retry_default_model', '改回默认模型再重试') : '') +
			(t.status === 'needs_human' || t.status === 'failed' ? btn('reject', '放弃') : btn('archive', '从看板清除', 'ghost'));
	else if (['queued', 'running', 'gating', 'reviewing'].includes(t.status)) actions = btn('cancel', '取消任务', 'danger');
	else if (t.status === 'accepted') actions = btn('merge', '合并到项目', 'primary') + redo + btn('archive', '从看板清除', 'ghost');
	else if (t.status === 'merged') actions = btn('unmerge', '撤销合并') + btn('archive', '从看板清除', 'ghost');

	// 把改动带回你自己的仓库：导出补丁；设了同步目标的项目还可以直接推到你仓库的新分支
	if (t.kind !== 'plan' && ['passed', 'accepted', 'merged'].includes(t.status)) {
		actions += btn('export', '导出补丁', 'ghost') + (state.upstreams?.[t.project] ? btn('push', '推送到你的仓库', 'ghost') : '');
	}
	if (t.kind === 'plan' && ['split', 'merged'].includes(t.status)) actions += btn('export_plan', '导出全部子任务补丁', 'ghost');
	const ex = parseJson(t.export_info) || {};
	const exportNote = [ex.patch ? `补丁：<code>${esc(ex.patch)}</code>（在你的仓库里运行 <code>git am</code> 应用）` : '', ex.pushed ? `已推送到 <code>${esc(ex.pushed.repo)}</code> 的新分支 <code>${esc(ex.pushed.branch)}</code>（基于 ${esc(ex.pushed.base)}），检查后在你的仓库里合并` : ''].filter(Boolean).map((s) => `<p class="hint">${s}</p>`).join('');
	const merge = t.status === 'merged' && t.merge_sha ? `<p class="hint">已合并进项目（合并提交 <code>${esc(t.merge_sha.slice(0, 8))}</code>）。撤销会新增一个反向提交，历史不会丢。</p>` : t.status === 'accepted' && t.branch ? `<p class="hint">分支 <code>${esc(t.branch)}</code> 已保留，可以点“合并到项目”，也可以自己合并。</p>` : '';
	// 按实际运行顺序编号；会话失效、额度用完等环境问题不算 AI 的轮数，单独标出来
	const attempts = d.attempts
		.map((a, i) => {
			const free = UNCOUNTED[a.error_code];
			const outcome = a.outcome === 'completed' ? '正常完成' : a.outcome ? `出错（${esc(a.error_code || a.outcome)}）` : '进行中';
			return `<details${i === d.attempts.length - 1 ? ' open' : ''}><summary>第 ${i + 1} 次运行 · ${AGENT_NAME[a.agent] || esc(a.agent)} · ${outcome}${free ? ` · <span class="reason">${free}，不计入轮数</span>` : ''} · ${a.outcome ? '' : '到目前为止 '}输入 ${fmt(a.tokens_in)} / 输出 ${fmt(a.tokens_out)} / 缓存 ${fmt(a.tokens_cache_read)}</summary>
			${a.final_text ? `<pre>${esc(a.final_text)}</pre>` : '<p class="hint">没有汇报内容</p>'}
			<div class="meta">日志：${esc(a.log_path)}</div></details>`;
		})
		.join('');
	$('dlgBody').innerHTML = `
		<div class="dlghead"><h2>#${t.id} ${esc(t.title)}</h2><button type="button" class="btn ghost" data-act="close">关闭</button></div>
		<div class="statusline"><span class="tag">${LABEL[t.status]}</span> ${t.reason ? `<span class="reason">${esc(t.reason)}</span>` : ''}</div>
		${auditTop}<div id="dlgAudit"></div>
		${t.feedback ? `<p class="hint">${t.feedback_by === 'audit' ? '放行 / 不行的说明' : t.feedback_by ? `${AGENT_NAME[t.feedback_by] || esc(t.feedback_by)} 的复核意见` : '你的意见'}（下一轮会交给 AI）：<b style="white-space:pre-wrap">${esc(t.feedback)}</b></p>` : ''}
		<div class="meta">项目 ${esc(t.project)} · 当前代理 ${AGENT_NAME[t.agent] || esc(t.agent)}${t.model || t.effort ? ` · 模型：${esc([t.model, t.effort && `强度 ${t.effort}`].filter(Boolean).join('，'))}（这个任务单独选的）` : ''} · 分支 ${esc(t.branch || '-')}${subText(t) ? ` · 允许子代理：${subText(t)}` : ''}<br>工作区 ${esc(t.worktree || '-')}</div>
		<div class="actions" style="margin:12px 0">${actions}</div>
		${merge}${exportNote}
		${triageBox(t)}${reviewBox(t)}
		${t.status === 'planned' ? `<h3>拆分方案</h3><p class="hint">可以直接改：标题、说明、允许修改的文件、交给谁、模型和思考强度、要等哪几项。改完点“批准并开始”。不满意也可以写意见让 AI 重新拆分。</p><div id="planEdit"></div>` : ''}
		${d.children?.length ? `<h3>子任务</h3><div class="kids">${d.children.map((k) => `<div class="kid" data-open="${k.id}"><span class="tag">${LABEL[k.status] || k.status}</span> #${k.id} ${esc(k.title)} <span class="meta">${AGENT_NAME[k.agent] || esc(k.agent)}${k.depends_on.length ? ` · 等 ${k.depends_on.map((x) => `#${x}`).join('、')}` : ''}</span></div>`).join('')}</div>` : ''}
		<details ${t.kind === 'plan' ? '' : 'open'}><summary>${t.kind === 'plan' ? '大任务说明' : '任务说明'}</summary><pre>${esc(t.spec)}</pre>
			<div class="meta">允许修改：${esc(t.allow.join('、') || '不限')} · 禁止修改：${esc(t.readonly.join('、') || '无')}</div></details>
		${t.last_report ? `<details open><summary>最近一次验收结果</summary><pre>${esc(t.last_report)}</pre></details>` : ''}
		<h3 style="margin-top:14px">每一轮</h3>${attempts || '<p class="hint">还没有开始</p>'}
		<details><summary>事件（${d.events.length}）</summary><div class="log">${d.events.map((e) => `<div class="ev ${e.level}">${new Date(e.ts).toLocaleTimeString()} [${esc(e.kind)}] ${esc(e.message)}</div>`).join('')}</div></details>`;
	// 等放行的红框、越界提醒黄框（DOM 搭，命令原文一律当文字）
	const ab = taskAuditBox(t, audit);
	if (ab) $('dlgAudit').replaceChildren(ab);
	if (t.status === 'planned') {
		try {
			renderPlanEditor(JSON.parse(t.plan_json), t);
		} catch {
			$('planEdit').innerHTML = '<p class="warnbox">方案读取失败，请让 AI 重新拆分</p>';
		}
		// 模型列表还没取过：取到后把每项的模型下拉补全（已经选的值保留）
		if (!modelLists) ensureModelLists().then(() => document.querySelectorAll('#planEdit .planitem').forEach((el) => syncPlanItemModel(el, t)));
	}
	// 拆分方案里改了“交给谁”或模型：这一项的模型 / 强度下拉跟着变
	$('dlgBody').onchange = (e) => {
		const it = e.target.closest('#planEdit .planitem');
		if (it && e.target.matches('.pi-agent, .pi-model')) syncPlanItemModel(it, t);
	};
	$('dlgBody').onclick = async (e) => {
		const k = e.target.closest('[data-open]');
		if (k) return openTask(Number(k.dataset.open));
		if (e.target.closest('[data-pi-add]')) {
			const p = planFromEditor();
			p.items.push({ title: '', spec: '', allow: [], agent: null, depends_on: [] });
			return renderPlanEditor(p, t);
		}
		const del = e.target.closest('[data-pi-del]');
		if (del) {
			// 删掉一项后，后面的序号往前挪，依赖跟着改
			const p = planFromEditor();
			const no = Number(del.dataset.piDel);
			p.items.splice(no - 1, 1);
			for (const it of p.items) it.depends_on = it.depends_on.filter((d) => d !== no).map((d) => (d > no ? d - 1 : d));
			return renderPlanEditor(p, t);
		}
		const b = e.target.closest('[data-act]');
		if (!b) return;
		const a = b.dataset.act;
		if (a === 'close') return $('dlg').close();
		const agent = $('dlgAgent')?.value;
		let r = null;
		if (a === 'approve_plan') {
			const plan = planFromEditor();
			if (!confirm(`按这个方案生成 ${plan.items.length} 个小任务并开始吗？${t.auto_merge ? '\n每个小任务验收通过后会自动合并进项目。' : ''}`)) return;
			r = await act(() => api(`/api/task/${id}/approve_plan`, { plan }));
		}
		if (a === 'export') r = await act(() => api(`/api/task/${id}/export`, {}));
		if (a === 'export_plan') r = await act(() => api(`/api/task/${id}/export_plan`, {}));
		if (a === 'push') {
			if (!confirm(`把这个任务的改动推送到你的仓库：${state.upstreams[t.project]}？\n会先取你仓库的最新代码，在临时副本里应用改动，再推到一个新分支 dispatcher/task-${id}。不会改你已有的分支，也不会碰你的工作目录；有冲突就不推。`)) return;
			b.disabled = true;
			b.textContent = '推送中…';
			await act(() => api(`/api/task/${id}/push`, {}));
			return openTask(id);
		}
		if (a === 'replan') {
			const reason = prompt('希望怎么改（会和上一版方案一起交给 AI）：', '');
			if (reason === null) return;
			r = await act(() => api(`/api/task/${id}/replan`, { reason, agent }));
		}
		if (a === 'accept') r = await act(() => api(`/api/task/${id}/accept`, {}));
		if (a === 'merge') {
			if (!confirm('合并会把这个任务的改动放进你的项目。会先在临时副本里合并并重新跑一遍检查，有冲突或检查没过就什么都不改；你的项目里有未提交改动时也不会动。继续吗？')) return;
			b.disabled = true;
			b.textContent = '合并中…';
			await act(() => api(`/api/task/${id}/merge`, {}));
			// 成功或失败都刷新弹窗：失败时要显示原因和“在最新代码上重做”
			return openTask(id);
		}
		if (a === 'unmerge') {
			if (!confirm('撤销会在项目里新增一个反向提交，抵消这次合并（历史会保留）。继续吗？')) return;
			r = await act(() => api(`/api/task/${id}/unmerge`, {}));
		}
		if (a === 'redo_latest') r = await act(() => api(`/api/task/${id}/redo_latest`, { agent }));
		if (a === 'reject') {
			const reason = prompt('驳回的原因（会在重试时交给 AI，写得越具体越好；也可以不填）：', '');
			if (reason === null) return;
			r = await act(() => api(`/api/task/${id}/reject`, { reason }));
		}
		if (a === 'retry') r = await act(() => api(`/api/task/${id}/retry`, {}));
		// 空字符串 = 改回跟设置一样（同一家，原工作区上继续）
		if (a === 'retry_default_model') r = await act(() => api(`/api/task/${id}/retry`, { model: '', effort: '' }));
		if (a === 'handoff') r = await act(() => api(`/api/task/${id}/retry`, { agent }));
		if (a === 'fresh') {
			if (!confirm('从头重来会丢弃当前工作区里的改动（分支保留），确定吗？')) return;
			r = await act(() => api(`/api/task/${id}/retry`, { fresh: true, agent }));
		}
		if (a === 'cancel') {
			if (!confirm('确定取消这个任务吗？正在运行的 AI 会被停止。')) return;
			r = await act(() => api(`/api/task/${id}/cancel`, {}));
		}
		if (a === 'archive') {
			r = await act(() => api('/api/tasks/archive', { ids: [id] }));
			if (r) return $('dlg').close();
		}
		if (r) openTask(id);
	};
	if (!$('dlg').open) $('dlg').showModal();
}

const parseJson = (s) => {
	try {
		return s ? JSON.parse(s) : null;
	} catch {
		return null;
	}
};

function triageBox(t) {
	const v = parseJson(t.triage);
	if (!v) return '';
	return `<p class="hint">难度判断（${AGENT_NAME[v.by] || esc(v.by)}）：<b>${esc(v.difficulty)}</b>，交给 ${AGENT_NAME[v.agent] || esc(v.agent)}${v.reason ? `。${esc(v.reason)}` : ''}</p>`;
}

function reviewBox(t) {
	const v = parseJson(t.review);
	if (!v) return '';
	const head = v.verdict === 'approve' ? `<b style="color:var(--ok)">复核通过</b>` : `<b style="color:var(--warn)">复核发现 ${v.issues.length} 个问题</b>`;
	const rounds = t.review_rounds ? `（已按复核意见返工 ${t.review_rounds} 次）` : '';
	return `<div class="reviewbox">${head} · ${AGENT_NAME[v.by] || esc(v.by)}${rounds}${v.summary ? `<div>${esc(v.summary)}</div>` : ''}${v.issues.length ? `<ol>${v.issues.map((x) => `<li>${esc(x)}</li>`).join('')}</ol>` : ''}</div>`;
}

// 拆分方案编辑：每项一块，序号从 1 开始；依赖写排在前面的序号
function renderPlanEditor(plan, t) {
	const agents = state.agents.filter((a) => a.enabled && (a.name === 'dsh' || a.available)).map((a) => a.name);
	const def = AGENT_NAME[t.child_agent] || t.child_agent || 'DSH';
	// 这一项实际交给谁：没选就是大任务设的小任务默认代理
	const agentOf = (it) => it.agent || t.child_agent || 'dsh';
	const items = plan.items
		.map((it, i) => {
			const opts = [`<option value="">默认（${esc(def)}）</option>`, ...agents.map((a) => `<option value="${a}"${a === it.agent ? ' selected' : ''}>${AGENT_NAME[a]}</option>`)].join('');
			return `<div class="planitem">
				<div class="pihead"><b>第 ${i + 1} 项</b><button type="button" class="btn mini ghost danger" data-pi-del="${i + 1}">删除这一项</button></div>
				<label>标题<input class="pi-title" maxlength="120" value="${esc(it.title)}"></label>
				<label>说明<textarea class="pi-spec" rows="4">${esc(it.spec)}</textarea></label>
				<div class="row three">
					<label>允许修改 <span class="opt">每行一个，留空沿用大任务的</span><textarea class="pi-allow" rows="2">${esc(it.allow.join('\n'))}</textarea></label>
					<label>交给谁<select class="pi-agent">${opts}</select></label>
					<label>等哪几项合并后再开始 <span class="opt">写序号，如 1,2</span><input class="pi-deps" value="${esc(it.depends_on.join(','))}"${i === 0 ? ' disabled placeholder="第 1 项不用等"' : ''}></label>
				</div>
				<div class="row two">
					<label>模型 <span class="opt pi-model-hint">只对这一项生效，默认跟设置一样</span><select class="pi-model">${taskModelOpts(agentOf(it), it.model || '')}</select><input class="pi-model-custom" hidden placeholder="输入模型名"></label>
					<label class="pi-effort-wrap">思考强度<select class="pi-effort">${taskEffortOpts(agentOf(it), it.model || '', it.effort || '')}</select></label>
				</div>
			</div>`;
		})
		.join('');
	$('planEdit').innerHTML = `${plan.summary ? `<p class="hint">整体思路：${esc(plan.summary)}</p>` : ''}<div class="form planform">${items}</div>
		<button type="button" class="btn mini" data-pi-add>添加一项</button>`;
	$('planEdit').dataset.summary = plan.summary || '';
	document.querySelectorAll('#planEdit .planitem').forEach((el) => syncPlanItemModel(el, t));
}

// 拆分方案的一项：按它实际交给谁刷新模型 / 强度下拉
function syncPlanItemModel(el, t) {
	syncModelPicker({
		agent: el.querySelector('.pi-agent').value || t.child_agent || 'dsh',
		sel: el.querySelector('.pi-model'),
		custom: el.querySelector('.pi-model-custom'),
		effort: el.querySelector('.pi-effort'),
		effortWrap: el.querySelector('.pi-effort-wrap'),
		hint: el.querySelector('.pi-model-hint'),
		hintText: '只对这一项生效，默认跟设置一样',
	});
}

// 一项里选的模型 / 强度：只在选了的时候才放进方案（没选的和以前的方案一模一样）
function planItemModel(el) {
	const sel = el.querySelector('.pi-model');
	const eff = el.querySelector('.pi-effort');
	const model = sel.disabled ? '' : pickedModel(sel, el.querySelector('.pi-model-custom'));
	const effort = eff.disabled || el.querySelector('.pi-effort-wrap').hidden ? '' : eff.value;
	return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}

function planFromEditor() {
	return {
		summary: $('planEdit').dataset.summary || '',
		items: [...document.querySelectorAll('#planEdit .planitem')].map((el) => ({
			title: el.querySelector('.pi-title').value,
			spec: el.querySelector('.pi-spec').value,
			allow: lines(el.querySelector('.pi-allow').value),
			agent: el.querySelector('.pi-agent').value || null,
			depends_on: el
				.querySelector('.pi-deps')
				.value.split(/[,，、\s]+/)
				.filter(Boolean)
				.map(Number),
			...planItemModel(el),
		})),
	};
}

// ---------- 任务单独选模型 / 思考强度（新建任务和拆分方案共用） ----------
// 模型列表和设置页共用 modelLists；没打开过设置页时在这里取一次
async function ensureModelLists() {
	if (modelLists) return modelLists;
	try {
		modelLists = await api('/api/models');
	} catch {
		// 取不到也能用：只剩“跟设置一样”和“自定义…”
	}
	return modelLists;
}

// 和后端（src/actions.ts 的 checkTaskModel）一致：DSH 没有强度；Codex 多两档；
// Antigravity 的两家（gemini、agy-claude）强度写在模型名里，任务里不单独选强度
const TASK_EFFORTS = { dsh: [], gemini: [], 'agy-claude': [], codex: ['low', 'medium', 'high', 'xhigh', 'max', 'minimal', 'ultra'] };
const taskEffortsOf = (agent) => TASK_EFFORTS[agent] ?? ['low', 'medium', 'high', 'xhigh', 'max'];

function taskModelOpts(agent, current) {
	const opts = modelLists?.[agent]?.options ?? [];
	const known = !current || opts.some((o) => o.value === current);
	return [
		'<option value="">跟设置一样</option>',
		...opts.map((o) => `<option value="${esc(o.value)}"${o.value === current ? ' selected' : ''}>${esc(o.label)}${o.label === o.value ? '' : ` · ${esc(o.value)}`}</option>`),
		known ? '' : `<option value="${esc(current)}" selected>${esc(current)}（不在列表里）</option>`,
		`<option value="${CUSTOM}">自定义…</option>`,
	].join('');
}

function taskEffortOpts(agent, model, current) {
	// 模型自己列了支持哪几档时按它的，但只给后端也认的（不然提交时会被拒）
	const allowed = taskEffortsOf(agent);
	const fromModel = (modelLists?.[agent]?.options ?? []).find((o) => o.value === model)?.efforts?.filter((x) => allowed.includes(x));
	const efforts = fromModel?.length ? fromModel : allowed;
	const keep = current && !efforts.includes(current) ? [current] : [];
	// 单独选了模型、强度不选时，用的是这个模型自己的默认强度（不沿用设置里的，见 src/adapters/types.ts 的 withTaskModel）
	const blank = model ? '这个模型的默认' : '跟设置一样';
	return ['', ...efforts, ...keep].map((x) => `<option value="${esc(x)}"${x === current ? ' selected' : ''}>${x ? esc(EFFORT_LABEL[x] || x) : blank}</option>`).join('');
}

// 选择框（可能选了“自定义…”）+ 自定义输入框 → 实际的模型名；空 = 跟设置一样
const pickedModel = (sel, input) => (sel.value === CUSTOM ? input.value.trim() : sel.value);

// 按“这个任务实际交给谁”刷新一组模型 / 强度框。
// 代理没变：保留已经选的；换了代理：模型名跟着代理走，清回“跟设置一样”（和后端换代理时清模型一致）。
// auto：还不知道交给谁，不能选；DSH：没有强度，藏起强度框
function syncModelPicker({ agent, sel, custom, effort, effortWrap, hint, hintText }) {
	const auto = agent === 'auto';
	const changed = sel.dataset.agent !== undefined && sel.dataset.agent !== agent;
	sel.dataset.agent = agent;
	const keep = !auto && !changed;
	const usingCustom = keep && sel.value === CUSTOM;
	const model = keep ? pickedModel(sel, custom) : '';
	const curEffort = keep ? effort.value : '';
	if (!keep) custom.value = '';
	sel.innerHTML = taskModelOpts(agent, usingCustom ? '' : model);
	if (usingCustom) sel.value = CUSTOM;
	custom.hidden = sel.value !== CUSTOM;
	effort.innerHTML = taskEffortOpts(agent, pickedModel(sel, custom), curEffort);
	sel.disabled = auto;
	effort.disabled = auto;
	if (effortWrap) effortWrap.hidden = !taskEffortsOf(agent).length;
	if (hint) hint.textContent = auto ? '交给“自动”时还不知道由哪家来做，不能单独选模型' : hintText;
}

// 新建任务：模型 / 强度跟着“实际跑这个任务的 AI”变（勾了先拆分就是负责拆分的那家）
function syncNewTaskModel() {
	const split = $('f-split').checked;
	syncModelPicker({
		agent: split ? $('f-planner').value : $('f-agent').value,
		sel: $('f-model'),
		custom: $('f-model-custom'),
		effort: $('f-effort'),
		effortWrap: $('f-effort-wrap'),
		hint: $('f-model-hint'),
		hintText: split ? '给负责拆分的 AI 用，默认跟设置里这家的一样' : '只对这个任务生效，默认跟设置里这家的一样',
	});
}
for (const id of ['f-agent', 'f-planner', 'f-split', 'f-model']) $(id).addEventListener('change', syncNewTaskModel);
$('f-agent').addEventListener('change', () => renderSwitchHints());

// ---------- 新建任务 ----------
$('f-split').addEventListener('change', () => {
	$('splitOpts').hidden = !$('f-split').checked;
});

// 第 5d 步：新建任务页两个开关下面写哪几家支持、配置里登记了什么本机工具；一个都没登记时“本机工具”勾不了
function renderSwitchHints() {
	// 第 5d 步挑错（面板 13）：按现在选的“交给谁”加一句：那家做不到就说勾了没用；选了自动要看最后交给哪家
	const pick = $('f-agent')?.value || 'auto';
	const forPick = (kind) => {
		if (pick === 'auto') return '（现在选的是“自动”：要看最后交给哪家）';
		const c = state?.caps?.[pick];
		return c && !c[kind] ? `（现在选的是 ${CAP_NAME[pick] || pick}：勾了也没用）` : '';
	};
	$('f-netRead-who').textContent = `${capsWho('web')}${forPick('web')}`;
	$('f-localTools-who').textContent = `${localToolsWho()}${capsWho('mcp')}${forPick('mcp')}`;
	const none = !(state?.localTools || []).length;
	$('f-localTools').disabled = none;
	if (none) $('f-localTools').checked = false;
}

// 新建任务 / 建工作组表单里的“＋ 新建项目”：用默认位置建一个空项目；成功返回项目名
async function quickNewProject() {
	const name = prompt('新建一个空项目：调度器建文件夹、初始化 git、做第一次提交并登记。\n放在调度器工作目录的 projects 文件夹下；想放别处，请到“设置 → 项目”里新建。\n\n项目名（英文字母、数字、点、横线、下划线）：', '');
	if (!name || !name.trim()) return null;
	const r = await act(() => api('/api/projects/new', { name: name.trim() }));
	return r?.name ?? null;
}

$('f-newProject').addEventListener('click', async () => {
	const name = await quickNewProject();
	if (!name) return;
	renderProjects();
	$('f-project').value = name;
});

function renderProjects() {
	renderSwitchHints();
	const sel = $('f-project');
	const cur = sel.value;
	sel.innerHTML = state.projects.map((p) => `<option value="${esc(p)}">${esc(p)}</option>`).join('');
	if (state.projects.includes(cur)) sel.value = cur;
	$('noProject').hidden = state.projects.length > 0;
}

$('newTask').addEventListener('submit', async (e) => {
	e.preventDefault();
	const max = $('f-max').value;
	const split = $('f-split').checked;
	const r = await act(() =>
		api('/api/tasks', {
			project: $('f-project').value,
			title: $('f-title').value,
			spec: $('f-spec').value,
			// 大任务：先交给负责拆分的 AI；“交给谁”变成小任务的默认代理
			agent: split ? $('f-planner').value : $('f-agent').value,
			split: split ? { childAgent: $('f-agent').value, autoMerge: $('f-automerge').checked } : undefined,
			allow: lines($('f-allow').value),
			readonly: lines($('f-readonly').value),
			maxAttempts: max ? Number(max) : undefined,
			subagents: Object.fromEntries([...document.querySelectorAll('.f-sub')].map((s) => [s.dataset.agent, Number(s.value)])),
			// 这个任务单独选的模型 / 强度（空 = 跟设置一样）；框被禁用（交给自动）时不传
			model: $('f-model').disabled ? '' : pickedModel($('f-model'), $('f-model-custom')),
			effort: $('f-effort').disabled || $('f-effort-wrap').hidden ? '' : $('f-effort').value,
			// 第 5d 步：联网查资料 / 本机工具（默认不勾）
			netRead: $('f-netRead').checked,
			localTools: $('f-localTools').checked,
		}),
	);
	if (r) {
		$('f-title').value = '';
		$('f-spec').value = '';
		// 两个开关只对刚才那个任务：下一个默认回到不勾
		$('f-netRead').checked = false;
		$('f-localTools').checked = false;
		// 单独选的模型只对刚才那个任务：下一个任务默认回到“跟设置一样”，免得不小心一直用贵的模型
		$('f-model').value = '';
		$('f-model-custom').value = '';
		$('f-effort').value = '';
		syncNewTaskModel();
		switchTab('board');
	}
});
$('makeDemo').addEventListener('click', () => act(() => api('/api/demo', {})));

// ---------- 额度 ----------
// 一律显示“还剩多少”：进度条越短越紧张；降到保留线以内变红，接近时变橙
function meter(label, leftPct, sub, reserve) {
	const cls = leftPct <= reserve ? 'bad' : leftPct <= reserve + 10 ? 'warn' : '';
	return `<div class="meter"><div class="lbl"><span>${label}</span><b>剩余 ${leftPct}%</b></div><div class="bar ${cls}"><i style="width:${Math.max(0, Math.min(100, leftPct))}%"></i></div><div class="sub">${sub}</div></div>`;
}

async function refreshQuota(btn) {
	if (btn) {
		btn.disabled = true;
		btn.textContent = '刷新中…';
	}
	await act(() => api('/api/quota/refresh', {}));
	if (btn) {
		btn.disabled = false;
		btn.textContent = '刷新额度';
	}
}

function renderQuota() {
	const guard = state.guard;
	$('quotaCards').innerHTML = state.agents
		.map((a) => {
			const s = agentStatus(a);
			const used = a.usage.tokensIn + a.usage.tokensOut;
			let body = '';
			if (a.name === 'dsh') {
				const rest = Math.max(0, a.budget - used);
				const pct = a.budget ? Math.round((rest / a.budget) * 100) : 0;
				body = meter('今日 token 预算', pct, `还剩 ${fmt(rest)} / ${fmt(a.budget)}（另有 ${fmt(a.usage.tokensCacheRead)} 命中缓存，按低价计）`, 0);
			} else if (a.quota) {
				body = Object.entries(a.quota.windows)
					.map(([k, w]) => {
						const reserve = k === 'five_hour' ? guard?.fiveHourReservePercent : guard?.weeklyReservePercent;
						return meter(WINDOW[k] || k, left(w), `${when(w.resetsAt)} 重置（${until(w.resetsAt)}）${reserve !== undefined ? ` · 为你保留 ${reserve}%` : ''}`, reserve ?? 0);
					})
					.join('');
				body += `<div class="sub">数据来源：${esc(a.quota.source)} · 更新于 ${when(a.quota.at)}</div>`;
			} else {
				body = '<p class="sub">还没有额度数据。调度器第一次调用它之后就会显示。</p>';
			}
			body += `<div class="sub" style="margin-top:8px">调度器今日调用 ${a.usage.attempts} 轮 · ${fmt(used)} token（缓存 ${fmt(a.usage.tokensCacheRead)}）</div>`;
			if (a.paid) {
				const viaKey = a.paid.method === 'api_key';
				const info = viaKey ? 'Console API Key 按 token 计费' : (a.quota?.paid?.note ?? (a.name === 'claude' ? '额外用量状态未知（运行一次 Claude 后显示）' : '充值余额未知'));
				const spend = viaKey ? `，今日花费 $${a.paid.costToday.toFixed(2)} / $${a.paid.dailyUsd}` : '';
				body += `<div class="sub">付费额度：${esc(info)} · 使用付费额度：${a.paid.enabled ? `已开启（今日 ${a.paid.runsToday}/${a.paid.cap} 轮${spend}）` : '未开启'}</div>`;
			}
			if (a.block) body += `<div class="note">${esc(a.block)}</div>`;
			if (a.pause) body += `<div class="note">${esc(a.pause.reason)}</div>`;
			return `<div class="qcard"><header><span class="big">${AGENT_NAME[a.name]}</span><span class="badge ${s.cls}">${esc(s.text)}</span></header>${body}</div>`;
		})
		.join('') + apiCreditCard(state.apiCredit);
}

function apiCreditCard(c) {
	if (!c?.enabled) return '';
	const s = apiCreditStatus(c);
	const pct = c.base > 0 ? Math.round((c.remaining / c.base) * 100) : 0;
	const from = c.calibrated ? `按你 ${when(c.calibrated.at)} 填的 Console 余额 ${usd(c.calibrated.usd)} 往下减` : `按本期（${when(c.cycleStart)} 起）每期 ${usd(c.monthlyUsd)} 往下减，还没校准`;
	const todayPct = c.dailyMaxUsd > 0 ? Math.max(0, Math.round(((c.dailyMaxUsd - c.todayUsd) / c.dailyMaxUsd) * 100)) : 0;
	let body = meter('估计剩余（促销额度）', pct, `约 ${usd(c.remaining)} / ${usd(c.base)} · ${from}`, 10);
	body += meter('调度器今日上限', todayPct, `今日已花 ${usd(c.todayUsd)} / 每天最多 ${usd(c.dailyMaxUsd)}（到了就不再派给它）`, 0);
	body += `<div class="sub">${c.calibrated ? '校准以后' : '本期'}花费：调度器 ${usd(c.spentDispatcher)} · 桌面「Claude对话(API额度)」${usd(c.spentOther)}</div>`;
	body += '<div class="sub">普通 API key 查不到余额，这里是估算：Playground、别的程序的花费看不到，<b>以 Console 的账单页为准</b>。在“设置 → Claude（API）”填一次 Console 上看到的余额，估算会准很多。</div>';
	if (c.block) body += `<div class="note">${esc(c.block)}</div>`;
	return `<div class="qcard"><header><span class="big">${AGENT_NAME['claude-api']}</span><span class="badge ${s.cls}">${esc(s.text)}</span></header>${body}</div>`;
}

// ---------- 日志 ----------
function renderLog() {
	$('log').innerHTML = state.events.map((e) => `<div class="ev ${e.level}">${new Date(e.ts).toLocaleString()} ${e.task_id ? `#${e.task_id} ` : ''}[${esc(e.kind)}] ${esc(e.message)}</div>`).join('') || '<p class="hint">暂无</p>';
}

// ---------- 设置 ----------
const num = (id, v, min, max, label) => `<label>${label}<input id="${id}" type="number" min="${min}" max="${max}" value="${esc(v)}"></label>`;

// 模型下拉：列表来自会自动更新的来源；已保存但不在列表里的模型单独标出来（可能已下线），也可以自定义输入
const CUSTOM = '__custom';
const EFFORT_LABEL = { low: 'low（快、省）', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max（最慢、最耗额度）', ultra: 'ultra', minimal: 'minimal' };
let modelLists = null;

function modelPicker(name, current, list) {
	const opts = list?.options ?? [];
	const known = !current || opts.some((o) => o.value === current);
	const items = [
		`<option value="">默认（由 ${AGENT_NAME[name]} 自己决定）</option>`,
		...opts.map((o) => `<option value="${esc(o.value)}"${o.value === current ? ' selected' : ''}>${esc(o.label)}${o.label === o.value ? '' : ` · ${esc(o.value)}`}</option>`),
		known ? '' : `<option value="${esc(current)}" selected>⚠ ${esc(current)}（已不在列表中，可能已下线）</option>`,
		`<option value="${CUSTOM}">自定义…</option>`,
	].join('');
	const meta = [list?.source, list?.updatedAt ? `更新于 ${when(list.updatedAt)}` : '', list?.error].filter(Boolean).join(' · ');
	return `<label>模型 <span class="opt">${esc(meta)}</span>
		<select id="s-${name}-model" data-agent="${name}">${items}</select>
		<input id="s-${name}-model-custom" hidden placeholder="输入模型名，例如 claude-opus-5-5">
		<span class="opt" id="s-${name}-model-desc"></span></label>`;
}

function effortOptions(name, model, current) {
	const list = modelLists?.[name]?.options ?? [];
	const fromModel = list.find((o) => o.value === model)?.efforts;
	const efforts = fromModel?.length ? fromModel : ['low', 'medium', 'high', 'xhigh', 'max'];
	const keep = current && !efforts.includes(current) ? [current] : [];
	return ['', ...efforts, ...keep].map((x) => `<option value="${x}"${x === current ? ' selected' : ''}>${x ? EFFORT_LABEL[x] || x : '默认'}</option>`).join('');
}

function wireModelPicker(name) {
	const sel = $(`s-${name}-model`);
	const custom = $(`s-${name}-model-custom`);
	const desc = $(`s-${name}-model-desc`);
	const update = () => {
		custom.hidden = sel.value !== CUSTOM;
		const o = (modelLists?.[name]?.options ?? []).find((x) => x.value === sel.value);
		desc.textContent = sel.value === CUSTOM ? '填写代理支持的完整模型名，保存后会原样传给它' : (o?.description ?? '');
		const eff = $(`s-${name}-effort`);
		if (eff) eff.innerHTML = effortOptions(name, sel.value, eff.value);
	};
	sel.onchange = update;
	update();
}

const modelValue = (name) => {
	const sel = $(`s-${name}-model`);
	return sel.value === CUSTOM ? $(`s-${name}-model-custom`).value.trim() : sel.value;
};

// Claude 的两种付费方式：claude.ai 的额外用量，或 Console 的 API Key（按 token 计费，需要单独充值）
function claudePaidFields(v) {
	const opt = (val, label) => `<option value="${val}"${v.paidMethod === val ? ' selected' : ''}>${label}</option>`;
	return `<div class="row three">
		<label>付费方式<select id="s-claude-paidMethod">${opt('extra_usage', 'Claude 额外用量（在 claude.ai 开启）')}${opt('api_key', 'Console API Key（按 token 计费）')}</select></label>
		<label>每轮最多花费（美元）<span class="opt">仅 API Key 方式</span><input id="s-claude-paidMaxUsdPerRun" type="number" min="0.1" max="100" step="0.1" value="${esc(v.paidMaxUsdPerRun)}"></label>
		<label>每天最多花费（美元）<span class="opt">仅 API Key 方式</span><input id="s-claude-paidDailyMaxUsd" type="number" min="0.5" max="10000" step="0.5" value="${esc(v.paidDailyMaxUsd)}"></label>
	</div>
	<label class="inline"><input type="checkbox" id="s-claude-apiOnly"${v.apiOnly ? ' checked' : ''}>调度器里的 Claude 一律用 API Key（不用订阅额度，订阅全部留给你自己；付费方式要选 Console API Key，仍受上面的每日上限约束）</label>
	<p class="hint">API Key：${v.keyPresent ? '<b>已放好</b>' : '<b>还没有</b>'}（文件位置 <code>${esc(v.keyFile)}</code>，只放 key 本身；调度器只在付费模式或勾了“一律用 API Key”时才使用它）</p>`;
}

// Claude（API）：花费上限和额度估算（每期多少、几号发、Console 余额校准）
function apiSettings(v) {
	const money = (id, val, min, max, step, label, opt = '') =>
		`<label>${label}${opt ? ` <span class="opt">${opt}</span>` : ''}<input id="${id}" type="number" min="${min}" max="${max}" step="${step}" value="${esc(val ?? '')}"></label>`;
	return `<div class="agentset"><h3>Claude（API） <span class="tag">扣 Max 每月送的 API 促销额度</span></h3>
		<p class="hint">经 Agent SDK 按 API 计费。只有派单时选了它（<code>--escalate claude-api</code> 或交给它）才会用；不在默认升级顺序里。</p>
		<div class="row four">
			${money('s-capi-maxUsdPerRun', v.maxUsdPerRun, 0.1, 100, 0.1, '每轮最多花费（美元）')}
			${money('s-capi-dailyMaxUsd', v.dailyMaxUsd, 0.5, 10000, 0.5, '每天最多花费（美元）', '到了就不再派')}
			${money('s-capi-monthly', v.monthlyCreditUsd, 0, 100000, 1, '每期额度（美元）')}
			${num('s-capi-cycleDay', v.creditCycleDay, 1, 28, '每月几号发新额度')}
		</div>
		<div class="row two">
			${money('s-capi-balance', v.creditBalanceUsd, 0, 100000, 0.01, 'Console 上看到的余额（美元）', '可选；填了就从这个数往下减，清空 = 不校准')}
			<p class="hint">${v.creditBalanceAt ? `上次填写：${when(v.creditBalanceAt)}（改了数字保存时会记下新的时间；到了下一期自动作废）` : '还没填过：面板按“每期额度 − 本期记录到的花费”估算，看不到 Playground 等其他用法，可能偏高。'}</p>
		</div></div>`;
}

// Antigravity 的两家：没有付费模式，设置里显示这段说明代替付费设置
const AGY_HINT = {
	gemini: 'Gemini 通过 Antigravity 命令行 agy 运行，用 Antigravity 的 Gemini 额度组（和你自己用 Antigravity 共用），没有付费模式：额度到保留线就不再派。终端命令只放行项目的验收命令、只读 git，和把它自己生成的图片复制进项目的那一种写法；联网搜索、读网页要在任务里勾“联网查资料”才能用（不勾时用了会停下等你决定）；可以叫自带的生图子代理（用它自己的额度，生图前要说一声，会写进汇报）；浏览器、其他子代理、发消息等工具一用就终止。',
	'agy-claude': 'Antigravity 里的 Claude（Opus / Sonnet 5.5）：同样经 agy 运行、同样的限制，但用 Antigravity 单独的一组 Claude 额度，和你的 Claude 订阅无关。这组额度不多（实测 Opus 跑一轮小任务约用每周 10%、5 小时 20%），适合复核、判断难度、偶尔接手；模型留空 = Opus 5.5 High，只能选 Claude 模型。和调度器里其他 AI 一样没有记忆，背景靠任务说明。',
};

async function renderSettings() {
	let c;
	try {
		[c, modelLists] = await Promise.all([api('/api/config'), api('/api/models')]);
	} catch (e) {
		return toast(e.message, true);
	}
	const ag = c.agents;
	const cli = (name, v) => `
		<div class="agentset"><h3><label style="margin:0;font-weight:700"><input type="checkbox" id="s-${name}-enabled"${v.enabled ? ' checked' : ''}>启用 ${AGENT_NAME[name]}</label></h3>
		<div class="row four">
			${num(`s-${name}-concurrency`, v.concurrency, 1, 4, '同时运行几个')}
			${num(`s-${name}-maxAttempts`, v.maxAttempts, 1, 5, '每个任务最多几轮')}
			${num(`s-${name}-timeoutMinutes`, v.timeoutMinutes, 1, 240, '单轮超时（分钟）')}
			${num(`s-${name}-quotaPauseMinutes`, v.quotaPauseMinutes, 5, 600, '额度用完后暂停（分钟）')}
		</div>
		<div class="row two">
			${modelPicker(name, v.model, modelLists[name])}
			<label>思考强度 <span class="opt">选项随模型变化；留空用默认</span><select id="s-${name}-effort">${effortOptions(name, v.model, v.effort)}</select></label>
		</div>
		${
			AGY_HINT[name]
				? `<p class="hint">${AGY_HINT[name]}</p>`
				: `<div class="paidset">
			<label class="inline"><input type="checkbox" id="s-${name}-usePaid"${v.usePaid ? ' checked' : ''}>免费额度用到保留线后，继续使用付费额度（${name === 'codex' ? 'Codex 充值余额' : '方式在下面选'}）</label>
			<p class="hint">命令行总是先用订阅额度再用付费额度，所以开启后会先用掉为你保留的那部分。</p>
			<div class="row two">
				${num(`s-${name}-paidDailyMaxRuns`, v.paidDailyMaxRuns, 1, 200, '付费模式下每天最多运行几轮')}
				${name === 'codex' ? `<label>余额低于多少时停止<input id="s-codex-paidMinBalance" type="number" min="0" step="any" value="${esc(v.paidMinBalance)}"></label>` : '<div></div>'}
			</div>
			${name === 'claude' ? claudePaidFields(v) : ''}
		</div>`
		}</div>`;
	const step = (i) => `<label>第 ${i + 1} 步<select id="s-esc-${i}"><option value="">不使用</option>${['dsh', 'claude', 'codex', 'gemini', 'agy-claude'].map((a) => `<option value="${a}"${c.escalation[i] === a ? ' selected' : ''}>${AGENT_NAME[a]}</option>`).join('')}</select></label>`;
	const status = c.status ? `<p class="hint">当前可用：${c.status.available.map((a) => AGENT_NAME[a]).join(' → ') || '无'}${c.status.skipped.length ? `；未启用：${esc(c.status.skipped.join('，'))}` : ''}</p>` : '';
	$('settings').innerHTML = `
	${lookSection()}
	<div class="panel form">
		<div class="dlghead"><h2>AI 代理</h2><button type="button" class="btn" id="refreshModels">刷新模型列表</button></div>${status}
		<div class="agentset"><h3>DSH <span class="tag">始终启用</span></h3><div class="row four">
			${num('s-dsh-concurrency', ag.dsh.concurrency, 1, 8, '同时运行几个')}
			${num('s-dsh-maxAttempts', ag.dsh.maxAttempts, 1, 5, '每个任务最多几轮')}
			${num('s-dsh-timeoutMinutes', ag.dsh.timeoutMinutes, 1, 240, '单轮超时（分钟）')}
			${num('s-dsh-dailyTokenBudget', ag.dsh.dailyTokenBudget, 0, 1000000000, '每日 token 预算')}
		</div>
		<div class="row two">${modelPicker('dsh', ag.dsh.model, modelLists.dsh)}</div></div>
		${cli('claude', ag.claude)}${cli('codex', ag.codex)}${cli('gemini', ag.gemini)}${cli('agy-claude', ag['agy-claude'])}${ag['claude-api'] ? apiSettings(ag['claude-api']) : ''}
		<h2>升级顺序</h2><p class="hint">一个 AI 用完轮数仍没通过验收，就交给下一个；最后一个也没通过，就交给你。</p>
		<div class="row five">${step(0)}${step(1)}${step(2)}${step(3)}${step(4)}</div>
		<label class="inline"><input type="checkbox" id="s-takeover"${c.takeover ? ' checked' : ''}>互相接管：一家额度不足或不可用、另一家还有余量时，把排队中的任务交给它（Claude 订阅不够先交给 Claude（Antigravity），再到 Codex、Gemini；Codex 不够先交给 Claude）</label>
		<h2>额度保护</h2><p class="hint">Claude / Codex / Antigravity（Gemini 组、Claude 组分开算）的订阅额度剩余降到这个比例时，就不再自动派任务给它，这部分留给你自己用。填 0 表示不保留。</p>
		<div class="row two">
			${num('s-g-five', c.quotaGuard.fiveHourReservePercent, 0, 90, '5 小时窗口给你保留（%）')}
			${num('s-g-week', c.quotaGuard.weeklyReservePercent, 0, 90, '每周窗口给你保留（%）')}
		</div>
		<h2>自动分配（判断难度）</h2><p class="hint">新建任务时“交给谁”选“自动”，就先让一个 AI 快速看一下代码、判断难度，再交给最合适又最省钱的 AI。每次判断会用掉一点额度。选的那家没额度时先换另一家。</p>
		<div class="row two">
			<label>由谁判断<select id="s-tr-agent">${['codex', 'claude', 'agy-claude', 'gemini'].map((a) => `<option value="${a}"${c.triage.agent === a ? ' selected' : ''}>${AGENT_NAME[a]}</option>`).join('')}</select></label>
			<label class="inline"><input type="checkbox" id="s-tr-dsh"${c.triage.dshFallback ? ' checked' : ''}>这几家都没有额度时，让 DSH 自己判断</label>
		</div>
		<h2>复核</h2><p class="hint">验收通过后，先让另一个 AI 看一遍改动；有重要问题就交回原来的 AI 修改，再交给你。复核者不会复核自己做的。复核的 AI 都没有额度时不会等，直接交给你，并在任务上写明“没有复核”。</p>
		<label class="inline"><input type="checkbox" id="s-rv-on"${c.review.enabled ? ' checked' : ''}>开启复核</label>
		<div class="row four">
			<label>由谁复核<select id="s-rv-agent">${['claude', 'codex', 'agy-claude', 'gemini'].map((a) => `<option value="${a}"${c.review.agent === a ? ' selected' : ''}>${AGENT_NAME[a]}</option>`).join('')}</select></label>
			<label>复核哪些任务<select id="s-rv-scope"><option value="dsh"${c.review.scope === 'dsh' ? ' selected' : ''}>只复核 DSH 做的</option><option value="all"${c.review.scope === 'all' ? ' selected' : ''}>全部</option></select></label>
			${num('s-rv-rounds', c.review.maxFixRounds, 0, 3, '发现问题最多返工几次')}
			<label class="inline"><input type="checkbox" id="s-rv-fb"${c.review.fallback ? ' checked' : ''}>没额度时换别家复核</label>
		</div>
		<h2>通知</h2><p class="hint">在任务栏右下角弹出提醒（托盘图标运行时）。</p>
		<div class="row three">
			${[
				['passed', '任务待你验收'],
				['needsHuman', '任务需要你处理'],
				['planned', '拆分方案待你批准'],
				['done', '大任务全部完成'],
				['agentDown', 'AI 暂停或恢复派发'],
				['team', '工作组（合主干成功 / 失败、预算到了、组完成、额度不够）'],
			]
				.map(([k, label]) => `<label class="inline"><input type="checkbox" class="s-notify" data-k="${k}"${c.notify[k] ? ' checked' : ''}>${label}</label>`)
				.join('')}
		</div>
		<div class="actions end"><button type="button" class="btn primary" id="saveSettings">保存设置</button></div>
	</div>
	<div class="panel form">
		<h2>项目</h2><p class="hint">登记一个已有的 git 仓库，或者新建一个空项目。调度器只会在它的副本里干活，不会改动你正在使用的目录。</p>
		<table><thead><tr><th>名称</th><th>仓库</th><th>基线分支</th><th>准备命令</th><th>验收命令</th><th></th></tr></thead><tbody>
		${c.projects.map((p, i) => `<tr><td>${esc(p.name)}</td><td class="mono">${esc(p.repo)}</td><td>${esc(p.baseBranch)}</td><td class="mono">${p.setup.map((g) => `${esc(g.name)}：${esc(g.cmd)}`).join('<br>') || '无'}</td><td class="mono">${p.gates.map((g) => `${esc(g.name)}：${esc(g.cmd)}`).join('<br>') || '仅检查改动范围'}</td><td><button type="button" class="btn" data-edit="${i}">编辑</button></td></tr>`).join('') || '<tr><td colspan="6" class="hint">还没有项目</td></tr>'}
		</tbody></table>
		<h3 style="margin-top:16px">新建空项目</h3>
		<p class="hint">还没有仓库时用：调度器帮你建文件夹、初始化 git（分支 main）、放一个 README 和 .gitignore、做第一次提交，然后登记好。只用<b>不存在或空的</b>文件夹，已有东西的文件夹不会碰。建好后没有验收命令，可以点上面表格里的“编辑”补上。</p>
		<div class="row two">
			<label>名称 <span class="opt">英文、数字、点、横线、下划线</span><input id="np-name" placeholder="my-project"></label>
			<label>放在哪 <span class="opt">可以不填，不填就放在灰字的位置</span><input id="np-dir" placeholder="${esc(c.workRoot)}\\projects\\名称"></label>
		</div>
		<div class="actions end"><button type="button" class="btn primary" id="newProject">新建空项目</button></div>
		<h3 style="margin-top:16px">添加 / 修改项目 <span class="opt">登记已有的 git 仓库</span></h3>
		<div class="row three">
			<label>名称 <span class="opt">英文、数字、横线</span><input id="p-name" placeholder="my-project"></label>
			<label>仓库路径<input id="p-repo" placeholder="D:\\code\\my-project"></label>
			<label>基线分支<input id="p-branch" placeholder="main"></label>
		</div>
		<label>准备命令 <span class="opt">每行一条，格式同下；每个副本建好后、AI 开始前先跑，通常用来装依赖。失败算环境问题，不扣 AI 的轮数</span><textarea id="p-setup" rows="2" placeholder="装依赖 | pnpm install --frozen-lockfile --prefer-offline"></textarea></label>
		<label>验收命令 <span class="opt">每行一条，格式“名称 | 命令”，全部通过才算完成</span><textarea id="p-gates" rows="3" placeholder="单元测试 | node --test"></textarea></label>
		<div class="row two">
			<label>沙盒内自查命令 <span class="opt">可选；AI 在沙盒里跑不了上面的命令时用</span><input id="p-self" placeholder="node --test --experimental-test-isolation=none"></label>
			<label>额外受保护文件 <span class="opt">每行一个，${esc(c.defaultProtected.length)} 条默认规则之外。验收时会被执行的配置（如 package.json、vite.config.*）建议都加上</span><textarea id="p-prot" rows="2" placeholder="package.json"></textarea></label>
		</div>
		<div class="row two">
			<label>同步目标：你自己的仓库 <span class="opt">可选；本机路径或远程地址。设了以后任务详情里可以“推送到你的仓库”（推到新分支 dispatcher/task-编号，不碰已有分支）</span><input id="p-up-repo" placeholder="D:\\code\\my-project 或 https://github.com/你/仓库.git"></label>
			<label>基于你仓库的哪个分支<input id="p-up-branch" placeholder="main"></label>
		</div>
		<div class="actions end"><button type="button" class="btn" id="makeDemo2">创建演示项目</button><button type="button" class="btn primary" id="saveProject">保存项目</button></div>
	</div>`;

	for (const n of ['dsh', 'claude', 'codex', 'gemini', 'agy-claude']) wireModelPicker(n);
	wireLook();
	$('refreshModels').onclick = () => act(() => api('/api/models/refresh', {})).then(() => renderSettings());

	$('saveSettings').onclick = () => {
		const v = (id) => $(id).value;
		for (const n of ['dsh', 'claude', 'codex', 'gemini', 'agy-claude']) {
			if ($(`s-${n}-model`).value === CUSTOM && !modelValue(n)) return toast(`${AGENT_NAME[n]} 选了“自定义”，请填写模型名`, true);
		}
		const cliVals = (n) => ({
			enabled: $(`s-${n}-enabled`).checked,
			concurrency: Number(v(`s-${n}-concurrency`)),
			maxAttempts: Number(v(`s-${n}-maxAttempts`)),
			timeoutMinutes: Number(v(`s-${n}-timeoutMinutes`)),
			quotaPauseMinutes: Number(v(`s-${n}-quotaPauseMinutes`)),
			model: modelValue(n),
			effort: v(`s-${n}-effort`),
			// Antigravity 的两家没有付费设置那一块
			...(AGY_HINT[n] ? {} : { usePaid: $(`s-${n}-usePaid`).checked, paidDailyMaxRuns: Number(v(`s-${n}-paidDailyMaxRuns`)) }),
			...(n === 'codex' ? { paidMinBalance: Number(v('s-codex-paidMinBalance') || 0) } : {}),
			...(n === 'claude'
				? {
						paidMethod: v('s-claude-paidMethod'),
						paidMaxUsdPerRun: Number(v('s-claude-paidMaxUsdPerRun')),
						paidDailyMaxUsd: Number(v('s-claude-paidDailyMaxUsd')),
						apiOnly: $('s-claude-apiOnly').checked,
					}
				: {}),
		});
		for (const n of ['claude', 'codex']) {
			if ($(`s-${n}-usePaid`).checked && !c.agents[n].usePaid && !confirm(`开启 ${AGENT_NAME[n]} 的付费额度后，调度器会先用完为你保留的订阅额度，再开始花付费额度（每天最多 ${v(`s-${n}-paidDailyMaxRuns`)} 轮）。确定开启吗？`)) return;
		}
		const escalation = [0, 1, 2, 3].map((i) => v(`s-esc-${i}`)).filter(Boolean);
		act(async () => {
			const r = await api('/api/settings', {
				agents: {
					dsh: {
						concurrency: Number(v('s-dsh-concurrency')),
						maxAttempts: Number(v('s-dsh-maxAttempts')),
						timeoutMinutes: Number(v('s-dsh-timeoutMinutes')),
						dailyTokenBudget: Number(v('s-dsh-dailyTokenBudget')),
						model: modelValue('dsh'),
					},
					claude: cliVals('claude'),
					codex: cliVals('codex'),
					gemini: cliVals('gemini'),
					'agy-claude': cliVals('agy-claude'),
					...($('s-capi-monthly')
						? {
								'claude-api': {
									maxUsdPerRun: Number(v('s-capi-maxUsdPerRun')),
									dailyMaxUsd: Number(v('s-capi-dailyMaxUsd')),
									monthlyCreditUsd: Number(v('s-capi-monthly')),
									creditCycleDay: Number(v('s-capi-cycleDay')),
									creditBalanceUsd: v('s-capi-balance').trim() === '' ? null : Number(v('s-capi-balance')),
								},
							}
						: {}),
				},
				escalation,
				takeover: $('s-takeover').checked,
				quotaGuard: { fiveHourReservePercent: Number(v('s-g-five')), weeklyReservePercent: Number(v('s-g-week')) },
				triage: { agent: v('s-tr-agent'), dshFallback: $('s-tr-dsh').checked },
				review: { enabled: $('s-rv-on').checked, agent: v('s-rv-agent'), scope: v('s-rv-scope'), maxFixRounds: Number(v('s-rv-rounds')), fallback: $('s-rv-fb').checked },
				notify: Object.fromEntries([...document.querySelectorAll('.s-notify')].map((x) => [x.dataset.k, x.checked])),
			});
			renderSettings();
			return r;
		});
	};
	$('settings').querySelectorAll('[data-edit]').forEach((b) => {
		b.onclick = () => {
			const p = c.projects[Number(b.dataset.edit)];
			$('p-name').value = p.name;
			$('p-repo').value = p.repo;
			$('p-branch').value = p.baseBranch;
			$('p-gates').value = p.gates.map((g) => `${g.name} | ${g.cmd}`).join('\n');
			$('p-setup').value = p.setup.map((g) => `${g.name} | ${g.cmd}`).join('\n');
			$('p-up-repo').value = p.upstream?.repo ?? '';
			$('p-up-branch').value = p.upstream?.branch ?? '';
			$('p-self').value = p.selfCheck;
			$('p-prot').value = p.protected.join('\n');
			$('p-name').focus();
		};
	});
	$('saveProject').onclick = () =>
		act(async () => {
			const cmds = (id) =>
				lines($(id).value).map((l) => {
					const i = l.indexOf('|');
					return i < 0 ? { name: l, cmd: l } : { name: l.slice(0, i).trim(), cmd: l.slice(i + 1).trim() };
				});
			const r = await api('/api/projects', {
				name: $('p-name').value,
				repo: $('p-repo').value,
				baseBranch: $('p-branch').value,
				gates: cmds('p-gates'),
				setup: cmds('p-setup'),
				upstream: { repo: $('p-up-repo').value, branch: $('p-up-branch').value },
				selfCheck: $('p-self').value,
				protected: lines($('p-prot').value),
			});
			renderSettings();
			return r;
		});
	$('makeDemo2').onclick = () => act(() => api('/api/demo', {})).then(() => renderSettings());
	$('newProject').onclick = () =>
		act(() => api('/api/projects/new', { name: $('np-name').value, dir: $('np-dir').value })).then((r) => {
			if (r) renderSettings();
		});
}

// ---------- 环境检查 ----------
$('runCheck').addEventListener('click', async () => {
	const b = $('runCheck');
	b.disabled = true;
	b.textContent = '检查中…';
	try {
		const r = await api('/api/check', {});
		const bad = r.items.filter((i) => !i.ok).length;
		$('checkList').innerHTML = r.items.map((i) => `<li><span class="${i.ok ? 'y' : 'n'}">${i.ok ? '✔' : '✘'}</span>${esc(i.msg)}</li>`).join('') + `<li><b>${bad ? `${bad} 项未通过` : '全部通过'}</b></li>`;
	} catch (e) {
		toast(e.message, true);
	} finally {
		b.disabled = false;
		b.textContent = '重新检查';
	}
});

// ---------- 页面切换与刷新 ----------
// ---------- 帮助 ----------
// 内容在 help.html；第一次打开时读进来，按 h2 生成目录，搜索只筛“常见问题”
let helpLoaded = null;
function loadHelp() {
	helpLoaded ??= fetch('/help.html')
		.then((r) => r.text())
		.then((html) => {
			$('helpBody').innerHTML = html;
			$('helpToc').innerHTML = `<b>目录</b>${[...$('helpBody').querySelectorAll('section')].map((s) => `<a href="#${s.id}" data-goto-help="${s.id}">${esc(s.querySelector('h2')?.textContent)}</a>`).join('')}`;
			$('faqSearch').addEventListener('input', () => {
				const q = $('faqSearch').value.trim().toLowerCase();
				let shown = 0;
				for (const d of document.querySelectorAll('#helpBody details.faq')) {
					const hit = !q || d.textContent.toLowerCase().includes(q);
					d.hidden = !hit;
					// 搜索时把命中的条目展开，省得再点
					d.open = Boolean(q) && hit;
					if (hit) shown++;
				}
				$('faqEmpty').hidden = shown > 0;
			});
		})
		.catch(() => {
			helpLoaded = null;
			$('helpBody').textContent = '帮助加载失败，请刷新面板再试';
		});
	return helpLoaded;
}

async function gotoHelp(id) {
	switchTab('help');
	await loadHelp();
	document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

document.addEventListener('click', (e) => {
	const g = e.target.closest('[data-goto-help]');
	if (!g) return;
	e.preventDefault();
	gotoHelp(g.dataset.gotoHelp);
});

// 只给“模型 / 强度下拉框”填选项用：选项文字来自模型列表、已经 esc 过，不是 AI 写的内容（工作组页里别的地方一律不用 innerHTML）
function setOptionsHtml(sel, html) {
	sel.innerHTML = html;
}

// ==== 工作组页（第 4 步）开始 ====
// 规则：组员 / 组长写的话、任务标题、问题、报告都是 AI 写的，一律用 textContent / 文本节点显示，绝不当 HTML 插入。
// 这一段里不出现 innerHTML / insertAdjacentHTML / outerHTML / document.write（test/team-api.test.ts 静态检查）

// 搭 DOM：h('div', { class: 'x', text: '文字', onclick: fn }, 子节点或字符串…)；字符串一律变成文本节点
function h(tag, props, ...kids) {
	const el = document.createElement(tag);
	for (const [k, v] of Object.entries(props || {})) {
		if (v == null || v === false) continue;
		if (k === 'class') el.className = v;
		else if (k === 'text') el.textContent = String(v);
		else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
		else if (k === 'dataset') Object.assign(el.dataset, v);
		else if (['checked', 'disabled', 'hidden', 'open', 'selected'].includes(k)) el[k] = Boolean(v);
		else if (k === 'value') el.value = String(v);
		else el.setAttribute(k, v === true ? '' : String(v));
	}
	for (const c of kids.flat(Infinity)) if (c != null && c !== false) el.append(c instanceof Node ? c : String(c));
	return el;
}
const hhmm = (iso) => {
	const d = new Date(iso);
	return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};
function ago(iso) {
	if (!iso) return '';
	const m = Math.max(0, Math.round((Date.now() - new Date(iso)) / 60000));
	if (m < 1) return '刚才';
	if (m < 60) return `${m} 分钟前`;
	const hr = Math.floor(m / 60);
	return hr < 48 ? `${hr} 小时前` : `${Math.floor(hr / 24)} 天前`;
}

const TEAM_FILTERS = [
	['all', '全部'],
	['you', '要你看'],
	['qa', '问答'],
	['perm', '权限'],
	['error', '报错'],
	['conflict', '冲突'],
	['work', '加活'],
	['merge', '合并'],
	['audit', '审计'],
];
const COL_ORDER = ['pool', 'doing', 'stuck', 'done', 'dropped'];

const teamUi = { id: null, drawnId: null, gen: 0, list: [], view: null, msgs: [], next: 0, filter: 'all', creating: false, raw: new Map(), drafts: new Map(), openFolds: new Set(), summaryOpen: false, sig: null, loading: false, built: false, error: null, dismissed: new Set(JSON.parse(localStorage.getItem('teamDismissed') || '[]')) };

// 按钮发请求一律发给“页面上正画着的那个组”（drawnId），不用下拉框刚选的组号：
// 切组的那一瞬间页面上还是旧组的按钮，点下去不能发到新组去（第 4 步挑错 正确性 1）
const teamApi = (p, body) => api(`/api/team/${teamUi.drawnId ?? teamUi.id}${p}`, body);
// 做完一个操作：提示结果、马上刷新这一页
async function teamAct(fn, okMsg) {
	try {
		const r = await fn();
		toast(r?.message || okMsg || '完成');
	} catch (e) {
		toast(e.message, true);
	}
	await renderTeam(true);
}

function pickTeam(id) {
	if (teamUi.id === id) return;
	teamUi.id = id;
	teamUi.view = null;
	teamUi.msgs = [];
	teamUi.next = 0;
	teamUi.raw = new Map();
	teamUi.openFolds = new Set();
}

// 增量拉组聊：after = 已经拿到的最后一条，每次最多 200 条，more = 还有就接着拉（不重不漏）
// 返回 'ok'；'stale' = 这期间又开始了一次更新的刷新（这次的结果整个作废）；'moved' = 拉的过程中你换了组（拉到的是旧组的，作废）
// 每次 await 回来都先核对再写，绝不把旧组的消息写进新组（第 4 步挑错 正确性 1：消息号各组共用，混进来会让新组的早期消息再也拉不到）
async function loadTeam(gen) {
	const stale = () => gen !== teamUi.gen;
	const list = await api('/api/teams');
	if (stale()) return 'stale';
	teamUi.list = list;
	if (teamUi.id == null || !teamUi.list.some((t) => t.id === teamUi.id)) {
		const pick = teamUi.list.find((t) => t.needsYou) || teamUi.list.find((t) => !['done', 'cancelled'].includes(t.status)) || teamUi.list[0];
		if (pick) pickTeam(pick.id);
	}
	if (teamUi.id == null) return 'ok';
	const id = teamUi.id;
	for (let i = 0; i < 20; i++) {
		const v = await api(`/api/team/${id}?after=${teamUi.next}`);
		if (stale()) return 'stale';
		if (id !== teamUi.id) return 'moved';
		const seen = new Set(teamUi.msgs.map((m) => m.id));
		for (const m of v.messages) if (!seen.has(m.id)) teamUi.msgs.push(m);
		teamUi.next = v.next;
		teamUi.view = v;
		if (!v.more) break;
	}
	// 页面上最多留 1000 条（更早的用命令行 team show 或数据库看）
	if (teamUi.msgs.length > 1000) teamUi.msgs = teamUi.msgs.slice(-1000);
	return 'ok';
}

async function renderTeam(force = false) {
	if (teamUi.loading && !force) return;
	teamUi.loading = true;
	// 每次刷新编一个号：强制刷新（切组、点完按钮）会让还在路上的旧刷新作废，只画最新的那次
	const gen = ++teamUi.gen;
	let err = null;
	try {
		// 拉的过程中换了组：拉到的旧组数据扔掉，按新组重拉（最多再拉 3 次）
		for (let i = 0; i < 4 && (await loadTeam(gen)) === 'moved'; i++);
	} catch (e) {
		err = e.message;
	}
	if (gen !== teamUi.gen) return;
	teamUi.loading = false;
	teamUi.error = err;
	// 每 3 秒的自动刷新：数据和上次一模一样就不重画（按钮不会在你点下去的那一刻被换掉）
	const sig = JSON.stringify([teamUi.id, teamUi.error, teamUi.view, teamUi.msgs.length, teamUi.list]);
	if (!force && teamUi.built && sig === teamUi.sig) return;
	teamUi.sig = sig;
	drawTeam();
}

// 区域里有正在输入 / 正在选的框时，这次刷新先不重画它（不打断你打字、不收起下拉框）
const busyIn = (el) => {
	const a = document.activeElement;
	return Boolean(el && a && el.contains(a) && ['INPUT', 'TEXTAREA', 'SELECT'].includes(a.tagName));
};
// 区域上记着“画的是哪个组”：换了组就算框正被选着也照样重画（不然切组时焦点还在顶上的组下拉框里，
// 顶部一直显示旧组的名字和按钮，按钮却发给新组——冒烟前浏览器实测发现）
function redraw(el, ...kids) {
	const tid = String(teamUi.drawnId);
	if (el.dataset.team === tid && busyIn(el)) return;
	el.dataset.team = tid;
	// 空的（null / false）不放进页面：浏览器的 replaceChildren 会把 null 变成文字“null”
	el.replaceChildren(...kids.filter((k) => k != null && k !== false));
}

function buildTeamShell() {
	const root = $('teamRoot');
	root.replaceChildren(
		h('div', { id: 'tmTop', class: 'panel teamtop' }),
		h('div', { id: 'tmNew' }),
		h('div', { id: 'tmAlerts', class: 'tmalerts' }),
		h(
			'div',
			{ id: 'tmGrid', class: 'teamgrid' },
			h('div', { class: 'panel tmleft' }, h('h3', { text: '组聊时间线' }), h('div', { id: 'tmFilters', class: 'tmfilters' }), h('div', { id: 'tmTl', class: 'tmtl' }), sayForm()),
			h('div', { class: 'panel tmmid' }, h('h3', { text: '任务池' }), h('p', { class: 'hint', text: '点卡片看这件活的详情；叫停 = 让它停下按新说明重做，取消 = 不做了（做到一半的改动另存成分支，不丢）。' }), h('div', { id: 'tmPool', class: 'tmpool' })),
			h('div', { class: 'panel tmright', id: 'tmRight' }),
		),
	);
	teamUi.built = true;
}

function sayForm() {
	const text = h('textarea', { id: 'tmSayText', rows: 3, maxlength: 8000, placeholder: '给工作组提要求：例如“登录页先别做了，先修 #12 的报错”' });
	const to = h('select', { id: 'tmSayTo' });
	const send = h('button', {
		type: 'button',
		class: 'btn primary',
		text: '发送',
		onclick: async () => {
			const t = text.value.trim();
			if (!t) return toast('要说的话是空的', true);
			send.disabled = true;
			try {
				const r = await teamApi('/say', { text: t, to: to.value });
				toast(r.message);
				text.value = '';
			} catch (e) {
				toast(e.message, true);
			}
			send.disabled = false;
			renderTeam(true);
		},
	});
	return h('div', { class: 'tmsay' }, h('label', { text: '给工作组提要求' }), text, h('div', { class: 'actions' }, h('span', { text: '发给' }), to, send), h('p', { class: 'hint', text: '发给组长：调度器会叫醒它安排；发给全组：每个组员都收到，组长也收到一份；发给某个座位：只有它收到。' }));
}

function drawTeam() {
	if (!teamUi.built) buildTeamShell();
	const v = teamUi.view;
	teamUi.drawnId = v ? v.team.id : null;
	drawTop(v);
	drawNew();
	const grid = $('tmGrid');
	grid.hidden = !v;
	if (!v) {
		redraw($('tmAlerts'));
		return;
	}
	drawAlerts(v);
	drawTimeline(v);
	drawPool(v);
	drawRight(v);
	// 发给谁：组长 / 全组 / 每个座位（框正被选着时不重画）
	const to = $('tmSayTo');
	if (to.dataset.team !== String(teamUi.drawnId) || !busyIn(to.parentElement)) {
		to.dataset.team = String(teamUi.drawnId);
		const keep = to.value || 'leader';
		const seats = v.members.filter((m) => m.role === 'member' && m.state !== 'stopped');
		to.replaceChildren(h('option', { value: 'leader', text: '组长' }), h('option', { value: 'all', text: '全组' }), ...seats.map((m) => h('option', { value: String(m.idx), text: m.label })));
		to.value = [...to.options].some((o) => o.value === keep) ? keep : 'leader';
	}
	const ended = v.ended;
	$('tmSayText').disabled = ended;
}

function drawTop(v) {
	const sel = h(
		'select',
		{
			onchange: (e) => {
				pickTeam(Number(e.target.value));
				renderTeam(true);
			},
		},
		teamUi.list.map((t) => h('option', { value: String(t.id), selected: t.id === teamUi.id, text: `#${t.id} ${t.title}（${t.statusText || t.status}${t.needsYou ? `，${t.needsYou} 件等你` : ''}）` })),
	);
	const newBtn = h('button', { type: 'button', class: 'btn', text: teamUi.creating ? '收起建组' : '＋ 建工作组', onclick: () => ((teamUi.creating = !teamUi.creating), drawTeam()) });
	const kids = [h('div', { class: 'tmpick' }, teamUi.list.length ? h('label', { class: 'inline' }, '工作组 ', sel) : h('span', { class: 'hint', text: '还没有工作组。' }), newBtn)];
	if (teamUi.error) kids.push(h('p', { class: 'warnbox', text: `读不到工作组：${teamUi.error}` }));
	if (v) {
		const t = v.team;
		const btn = (label, cls, fn) => h('button', { type: 'button', class: `btn ${cls}`, text: label, onclick: fn });
		const acts = [];
		if (t.status === 'running' || t.status === 'budget') acts.push(btn('暂停', '', () => confirm('暂停这个组？不派新活、不叫醒组长；正在做的这一轮照样做完。') && teamAct(() => teamApi('/pause', {}))));
		if (t.status === 'paused') acts.push(btn('继续', 'primary', () => teamAct(() => teamApi('/resume', {}))));
		// 停下了、要你处理（组长一直起不来、建组时出错等）：看过原因、处理好以后点“继续”（第 4 步挑错 正确性 2 / 面板 1）
		if (t.status === 'needs_you' && t.start_sha) acts.push(btn('继续', 'primary', () => resumeFlow(v)));
		if (t.status === 'running' || t.status === 'budget') acts.push(btn('收尾', '', () => confirm(wrapConfirmText(v)) && teamAct(() => teamApi('/wrap', {}))));
		if (v.canCleanup) acts.push(btn(cleaningTeam === t.id ? '正在放进回收站…' : '清理这个组的文件夹', 'ghost danger', (e) => cleanupFlow(v, e.currentTarget)));
		if (v.canMergeMain) acts.push(btn('合主干', 'primary', () => mergeMainFlow(v)));
		if (v.canRollback) acts.push(btn('退回上一版', 'danger', () => rollbackFlow(v)));
		if (!v.ended) acts.push(btn('取消工作组', 'ghost danger', () => cancelTeamFlow(v)));
		const p = v.progress;
		kids.push(
			h('div', { class: 'tmhead' }, h('b', { text: `#${t.id} ${t.title}` }), h('span', { class: `tag st-${t.status}`, text: v.statusText }), t.reason ? h('span', { class: 'reason', text: t.reason }) : null),
			h('div', { class: 'tmmeta', text: `项目 ${t.project} · 完成 ${p.inTeam}/${p.total} 件 · 进了主干 ${p.inMain} 件 · 已花 token ${wanText(v.spend.tokens)}${v.spend.usd ? `、${Number(v.spend.usd).toFixed(2)} 美元` : ''}` }),
			v.switches ? h('div', { class: 'tmmeta', text: `开关（建组时定，不能改）：${switchesText(v.switches)}` }) : null,
			budgetBar(v.budget),
			h('div', { class: 'actions' }, acts),
			h('details', { class: 'tmsummary', open: teamUi.summaryOpen, ontoggle: (e) => (teamUi.summaryOpen = e.target.open) }, h('summary', { text: '全组概况' }), h('pre', { text: v.summary })),
		);
		// 第 5b 步（冒烟 K6）：收尾时因为你退回过而没合的交接，组结束了你还能自己合
		// v0.4.1：建组时没勾“组长可以自己合主干”（没退回过）的组，收尾也不自动合：原因照实写，不提退回
		if (v.ended && v.doneUnmerged && !v.rolledBack && v.autoMergeMain === false) kids.push(h('p', { class: 'hint', text: '这个组已经完成，但收尾交接留在工作组分支里没合进主干（建组时你没让组长自己合主干，收尾时也不自动合）。要合就点“合主干”；只想看交接，打开共享区\\交接.md 就行。也照样能退回已经合进主干的版本。' }));
		else if (v.ended && v.doneUnmerged) kids.push(h('p', { class: 'hint', text: `这个组已经完成，但收尾交接留在工作组分支里没合进主干（你退回过${v.rolledBack ? `第 ${v.rolledBack} 版` : '一版'}，收尾时不自动合）。点“合主干”会连你退回的那一版一起合回主干，不只是交接；只想看交接，打开共享区\\交接.md 就行。也照样能退回已经合进主干的版本。` }));
		else if (v.ended) kids.push(h('p', { class: 'hint', text: '这个组已经结束：不能再合主干，但照样能退回已经合进主干的版本。' }));
		if (t.status === 'needs_you' && !t.start_sha) kids.push(h('p', { class: 'warnbox', text: '这个组在建组那一步就出错了（还没有工作组分支），没法继续。看上面的原因，取消这个组以后重新建一个。' }));
	}
	redraw($('tmTop'), ...kids);
}

// ---------- 第 5 步：预算条、预算卡片、清理、drop 分支 ----------
// 预算条：没设预算、组已经结束的不显示；说明收进鼠标悬停（挑错 面板 10）
// 工作组页的 token 数和预算卡片同一种写法（410 万），不用 4,100,000（挑错 面板 10）
const wanText = (n) => (Number(n || 0) >= 10000 ? `${Math.round(Number(n) / 1000) / 10} 万` : String(Number(n || 0)));

function budgetBar(b) {
	if (!b || b.ended || b.pct == null) return null;
	const pct = Math.min(100, b.pct);
	const cls = b.hold ? 'bad' : b.pct >= 80 ? 'warn' : 'ok';
	return h(
		'div',
		{ class: 'tmbudget', title: b.note },
		h('div', { class: `bbar ${cls}` }, h('span', { style: `width:${pct}%` })),
		h('span', { class: 'sub', text: `预算：${b.text}（用了 ${b.pct}%）` }),
		b.gap ? h('span', { class: 'reason', text: b.gap }) : null,
	);
}

// 被预算挡着时点“收尾”：组长不会再被叫醒，交接由调度器整理（挑错 面板 5）
function wrapConfirmText(v) {
	if (v.budget && v.budget.hold) return '现在预算用完了：收尾 = 不加了，就这样结束。\n\n组长不会再被叫醒，交接由调度器按记录自动整理（没有组长的总结）；被预算叫停、做到一半的活不再接着做，改动另存成 drop 分支。\n想要组长自己写交接，先加一点预算再收尾。\n\n确定就这样收尾？';
	return '收尾：不再派新活，等手上的做完；全部做完后组长写交接、合进主干，组就结束了。';
}

function budgetCard(c, v) {
	const btn = (label, cls, fn) => h('button', { type: 'button', class: `btn mini ${cls}`, text: label, onclick: fn });
	const paid = (v.budget && v.budget.paidSeats) || [];
	const acts = c.actions.map((a) => {
		if (a.kind === 'add')
			return btn(a.label, 'primary', () => {
				// 组里有按量付费的座位：放宽上限 = 允许它接着花真钱，先确认一次（挑错 面板 14）
				if (paid.length && !confirm(`允许这个组再多花一些？\n\n组里有按量付费的座位（${paid.join('、')}），每一轮都扣真钱；点了以后它们会接着干活、接着花钱。`)) return;
				teamAct(() => teamApi('/budget', a.tokens ? { addTokens: a.tokens } : { addUsd: a.usd }));
			});
		if (a.kind === 'wrap') return btn(a.label, '', () => confirm(wrapConfirmText(v)) && teamAct(() => teamApi('/wrap', {})));
		return btn(a.label, 'ghost', () => confirm('暂停这个组？不派新活、不叫醒组长；正在做的这一轮照样做完。') && teamAct(() => teamApi('/pause', {})));
	});
	return h('div', { class: 'alertcard notice' }, h('div', { class: 'ah', text: c.title }), h('div', { text: c.text }), c.hint ? h('p', { class: 'hint', text: c.hint }) : null, h('div', { class: 'actions' }, acts));
}

// 清理：二次确认。文件夹进回收站，分支、标签、备份 zip 不动。点了以后按钮变“正在清理…”，有没放进去的用红字提示、不自动消失（挑错 面板 8）
let cleaningTeam = null;
async function cleanupFlow(v, btnEl) {
	const dirs = v.cleanupDirs || [];
	if (cleaningTeam === v.team.id) return toast('正在清理，等它做完', true);
	if (!confirm(`清理工作组 #${v.team.id} 的文件夹？\n\n会放进回收站：\n${dirs.join('\n') || '（没有）'}\n\n· 隔间里还没交的改动会先另存成 drop 分支\n· 文件能从回收站找回，但找回来的隔间已经不是 git 副本，只能当普通文件看\n· 盘上没有回收站、回收站设成直接删除、文件夹比回收站还大、文件被别的程序开着——这几种情况调度器不动那个文件夹，告诉你\n\n分支、标签、备份 zip、共享区（组聊记录、交接）都不动。`)) return;
	if (!confirm(`再确认一次：把上面 ${dirs.length} 个文件夹放进回收站？`)) return;
	cleaningTeam = v.team.id;
	if (btnEl) {
		btnEl.disabled = true;
		btnEl.textContent = '正在放进回收站…';
	}
	toast('正在放进回收站…（文件多的话要一会儿，调度器照常干活）');
	try {
		const r = await teamApi('/cleanup', { confirm: true });
		if (r.failed && r.failed.length) alert(r.message);
		else toast(r.message);
	} catch (e) {
		alert(e.message);
	} finally {
		cleaningTeam = null;
	}
	await renderTeam(true);
}

function dropBox(v) {
	if (!v.drops || !v.drops.length) return null;
	const info = new Map((v.dropInfo || []).map((d) => [d.branch, d]));
	// 每行写清是哪件活、什么时候存的（挑错 面板 12）
	const desc = (b) => {
		const d = info.get(b);
		if (!d) return '';
		const what = d.task ? `#${d.task}${d.title ? ` ${d.title}` : ''}` : d.seat ? `${d.seat} 号座位隔间里留下的` : '';
		return [what, d.at ? `${d.at.slice(5, 16).replace('T', ' ')} 存的` : ''].filter(Boolean).join('，');
	};
	const boxes = v.drops.map((b) => h('label', { class: 'inline' }, h('input', { type: 'checkbox', class: 'tm-drop', value: b }), h('code', { text: b }), desc(b) ? h('span', { class: 'sub', text: `（${desc(b)}）` }) : null));
	const del = h('button', {
		type: 'button',
		class: 'btn mini danger',
		text: '删勾选的分支',
		onclick: () => {
			const names = [...document.querySelectorAll('.tm-drop')].filter((x) => x.checked).map((x) => x.value);
			if (!names.length) return toast('先勾选要删的分支', true);
			if (!confirm(`删这 ${names.length} 个分支？\n${names.join('\n')}\n\n删之前各打一个存档标签，删了也能找回来（帮助页“收尾交接”一节有步骤）。`)) return;
			teamAct(() => teamApi('/drops', { branches: names, confirm: true }));
		},
	});
	return h('div', {}, h('p', { class: 'hint', text: '组员没交的半成品（取消、换人、被预算叫停时另存的）。不删也没关系，只是留着一个备份；不勾选就不删。' }), ...boxes, h('div', { class: 'actions' }, del));
}

function handoffBox(v) {
	const ho = v.handoff;
	if (!ho || !ho.exists) return h('div', { class: 'empty', text: v.team.status === 'wrapping' ? '正在收尾：等手上的活做完后组长写交接' : v.team.status === 'cancelled' ? '取消的组不写交接' : '还没有交接（收尾时才写）' });
	const copy = h('button', {
		type: 'button',
		class: 'btn mini ghost',
		text: '复制路径',
		onclick: async () => {
			try {
				await navigator.clipboard.writeText(ho.path);
				toast('路径复制好了');
			} catch {
				toast(ho.path);
			}
		},
	});
	const pre = h('pre', { hidden: true });
	const show = h('button', {
		type: 'button',
		class: 'btn mini',
		text: '看交接',
		onclick: async () => {
			if (!pre.hidden) return (pre.hidden = true);
			try {
				const r = await api(`/api/team/${teamUi.drawnId}/handoff`);
				pre.textContent = r.text;
				pre.hidden = false;
			} catch (e) {
				toast(e.message, true);
			}
		},
	});
	return h('div', {}, h('div', { class: 'sub' }, '共享区 ', h('code', { text: ho.path })), h('div', { class: 'sub' }, '项目里 ', h('code', { text: ho.rel })), h('div', { class: 'actions' }, show, copy), pre);
}

// ---------- 置顶红框卡片：要你动手的事 ----------
function drawAlerts(v) {
	const cards = [];
	if (v.budget && v.budget.card) cards.push(budgetCard(v.budget.card, v));
	const confirmReq = v.requests.find((r) => r.kind === 'rollback_req');
	if (confirmReq && confirmReq.needConfirm && v.requests[0] === confirmReq && !teamUi.dismissed.has(confirmReq.id) && v.canRollback) cards.push(confirmCard(confirmReq, v));
	for (const a of v.alerts) cards.push(alertCard(a, v));
	redraw($('tmAlerts'), ...cards);
}

function alertCard(a, v) {
	const btn = (label, cls, fn) => h('button', { type: 'button', class: `btn mini ${cls}`, text: label, onclick: fn });
	// 第 5d 步（D.4）：组长的命令等你放行 / 组长转给你的 / 只有你能放行的组员命令
	if (a.type === 'audit_hold') return auditHoldCard(a.record, { after: () => renderTeam(true), leaderNote: a.record.leaderNote, budgetNote: a.record.budgetNote });
	if (a.type === 'perm') {
		const d = a.detail;
		const decide = (decision) => async () => {
			let note = '';
			// 2 级申请（代跑命令、删文件、改受保护的文件、读项目外的目录）批准前一律再确认一次（第 4 步挑错 安全 5 / 面板 6）
			if (decision === 'grant' && !confirm(grantText(d, a))) return;
			if (decision === 'done' && !confirm(`你已经亲手做完了它申请的事吗（例如自己运行了那条命令、自己删好了文件）？\n点确定后，组员会当作已经做好，接着往下干。\n还没做的话点取消，用“批准”让调度器替它做，或者“拒绝”。`)) return;
			if (decision === 'deny') {
				note = prompt('拒绝的理由（会告诉组员，可以不写）：', '');
				if (note === null) return;
			}
			teamAct(() => teamApi(`/request/${a.msgId}`, { decision, note }));
		};
		return h(
			'div',
			{ class: 'alertcard' },
			h('div', { class: 'ah' }, a.tag ? h('span', { class: 'tag', text: a.tag }) : null, ' ', a.title),
			d?.cmd ? h('div', { class: 'cmdline' }, h('span', { text: '要运行的整条命令：' }), h('code', { text: d.cmd })) : null,
			d?.dir ? h('div', { text: `在哪里运行：${d.dir}` }) : null,
			d?.paths?.length ? h('div', { text: `路径：${d.paths.join('、')}` }) : null,
			...(d?.warn ?? []).map((w) => h('div', { class: 'reason', text: `注意：${w}` })),
			a.reason ? h('div', { class: 'sub', text: `理由：${a.reason}` }) : null,
			h('div', { class: 'actions' }, btn('批准', 'primary', decide('grant')), btn('拒绝', '', decide('deny')), btn('我自己处理了', 'ghost', decide('done'))),
			h('p', { class: 'hint', text: '“我自己处理了”= 你已经亲手做完了它要的事（例如自己运行了命令），组员会当作已经做好、接着干。' }),
		);
	}
	// 第 5b 步（冒烟 K6）：你退回过以后组长要合主干，等你批
	if (a.type === 'merge_wait')
		return h(
			'div',
			{ class: 'alertcard' },
			h('div', { class: 'ah', text: a.title }),
			// 第 5b 步挑错（面板 2）：这次要合的是什么——组长的说明（没写就明说）、你退回以后做完的活
			h('pre', { class: 'q', text: a.note ? `组长写的说明：${a.note}` : '组长没写说明（可以点“不合”，让它先用 notify 说清楚改了什么）' }),
			// v0.4.1：a.manual = 建组时没勾“组长可以自己合主干”转来的（不是因为退回），文字不提退回
			h('div', { class: 'sub', text: a.manual ? (a.since && a.since.length ? `上次合进主干以后做完、合进工作组分支的活：${a.since.join('、')}` : '上次合进主干以后组员没有新做完的活') : a.since && a.since.length ? `你退回以后做完、合进工作组分支的活：${a.since.join('、')}` : '你退回以后组员没有新做完的活：组长可能没改你退回的内容' }),
			a.hint ? h('div', { class: 'sub', text: a.hint }) : null,
			h(
				'div',
				{ class: 'actions' },
				btn('批准合主干', 'primary', () => confirm(a.manual ? '批准组长把工作组分支合进主干？\n调度器照样先在临时副本里合并、跑全部验收、打包备份、打标签，都过了才更新主干。' : '批准组长把工作组分支合进主干？\n你之前退回过的内容如果组长没改，这次会原样合回去。\n调度器照样先在临时副本里合并、跑全部验收、打包备份、打标签，都过了才更新主干。') && teamAct(() => teamApi(`/merge-wait/${a.msgId}`, { approve: true }))),
				btn('不合', '', () => {
					// 原因可以不写，原样转给组长；点“取消”就什么都不做
					const reason = prompt(`不合：主干${a.manual ? '不动' : '保持退回后的样子'}，组长会收到通知、按你的意思改好后再来问你。\n\n想告诉组长为什么不合、要怎么改（可以不写）：`, '');
					if (reason === null) return;
					teamAct(() => teamApi(`/merge-wait/${a.msgId}`, { approve: false, reason }));
				}),
			),
		);
	if (a.type === 'team')
		return h(
			'div',
			{ class: 'alertcard' },
			h('div', { class: 'ah', text: a.title }),
			a.reason ? h('div', { class: 'reason', text: a.reason }) : null,
			h(
				'div',
				{ class: 'actions' },
				a.canResume ? btn('处理好了，继续', 'primary', () => resumeFlow(v)) : h('span', { class: 'hint', text: '建组那一步就出错了，没法继续：取消这个组以后重新建一个' }),
			),
		);
	if (a.type === 'plan')
		return h(
			'div',
			{ class: 'alertcard' },
			h('div', { class: 'ah', text: '组长的第一批活等你看（建组时勾了“第一批先给我看”）' }),
			a.summary ? h('div', { text: a.summary }) : null,
			h('ol', {}, a.items.map((x) => h('li', { text: x }))),
			h('div', { class: 'actions' }, btn('批准第一批活', 'primary', () => teamAct(() => teamApi('/plan/approve', {}))), h('span', { class: 'hint', text: '不满意就在左下角“给工作组提要求”里告诉组长怎么改' })),
		);
	if (a.type === 'ask') {
		// 打了一半的回答记在 teamUi.drafts 里：卡片重画（有新消息时）也不会丢
		const ta = h('textarea', { rows: 2, placeholder: '替组长回答（会直接送给问问题的组员）', value: teamUi.drafts.get(a.key) ?? '', oninput: () => teamUi.drafts.set(a.key, ta.value) });
		return h(
			'div',
			{ class: 'alertcard' },
			h('div', { class: 'ah', text: a.title }),
			a.question ? h('pre', { class: 'q', text: `${a.askFrom ?? ''}问：${a.question}` }) : null,
			ta,
			h(
				'div',
				{ class: 'actions' },
				a.askId ? btn('替组长回答', 'primary', () => (ta.value.trim() ? teamAct(async () => { const r = await teamApi(`/answer/${a.askId}`, { text: ta.value.trim() }); teamUi.drafts.delete(a.key); return r; }) : toast('回答是空的', true))) : null,
				btn('关掉提醒（不改动任何东西）', 'ghost', () => teamAct(() => teamApi(`/issue/${a.issueId}/ack`, {}))),
			),
		);
	}
	if (a.type === 'issue')
		return h(
			'div',
			{ class: 'alertcard' },
			h('div', { class: 'ah', text: `${a.kindText}：${a.title}` }),
			a.hint ? h('div', { class: 'sub', text: `怎么办：${a.hint}` }) : null,
			h(
				'div',
				{ class: 'actions' },
				a.taskId ? btn(`看 #${a.taskId}`, '', () => openTask(a.taskId)) : null,
				a.canRemerge ? btn('只重新合一次（不跑 AI）', 'primary', () => teamAct(() => teamApi(`/remerge/${a.taskId}`, {}))) : null,
				btn('关掉提醒（不改动任何东西）', 'ghost', () => teamAct(() => teamApi(`/issue/${a.issueId}/ack`, {}))),
			),
		);
	// 给你的通知（额度不够、合主干结果、收尾等）
	return h('div', { class: 'alertcard notice' }, h('div', { class: 'ah', text: a.title }), a.body ? h('pre', { text: a.body }) : null, h('div', { class: 'actions' }, btn('知道了', 'ghost', () => teamAct(() => teamApi(`/notice/${a.msgId}/seen`, {})))));
}

// 2 级申请批准前的确认文字：是什么申请、哪件活、哪些路径、后果
function grantText(d, a) {
	const what = d?.what || '这个申请';
	const lines = [`确认批准 ${a.tag || ''} ${d?.who || ''}申请${what}？`];
	if (a.taskId) lines.push(`是 #${a.taskId} 这件活要的`);
	if (d?.cmd) lines.push('', '调度器会替它运行：', `整条命令：${d.cmd}`, `在哪里运行：${d.dir}`);
	if (d?.paths?.length) lines.push('', `涉及的路径：${d.paths.join('、')}`);
	const kind = d?.kind;
	if (kind === 'delete') lines.push('批准后它就能删掉这些文件（隔间里删，合并时主干上也会删）。');
	else if (kind === 'protected') lines.push('受保护的文件通常和配置、密钥、调度器自己有关，改错了可能出大问题。');
	else if (kind === 'outside') lines.push('批准后它能读到项目外面这些位置的内容。');
	for (const w of d?.warn ?? []) lines.push(`注意：${w}`);
	if (a.reason) lines.push('', `它写的理由：${a.reason}`);
	return lines.join('\n');
}

// 退回后验收没过：先给你看报告，确认了才真退
function confirmCard(r, v) {
	return h(
		'div',
		{ class: 'alertcard' },
		h('div', { class: 'ah', text: `退回第 ${r.release ?? '?'} 版：${r.codeText}` }),
		r.result ? h('div', { text: r.result }) : null,
		r.report ? h('details', { open: true }, h('summary', { text: '验收报告' }), h('pre', { text: r.report })) : null,
		h(
			'div',
			{ class: 'actions' },
			h('button', { type: 'button', class: 'btn mini danger', text: '看过了，仍要退回', onclick: () => confirm(`验收没过也退回第 ${v.rollbackTarget ?? '?'} 版？（在主干上加一个反向提交，把那一版的改动撤掉；不删历史）\n如果这期间又合进了新的一版，调度器会拒绝，免得退掉你没看过的那版。`) && teamAct(() => teamApi('/rollback', { confirm: true, release: v.rollbackTarget })) }),
			h(
				'button',
				{
					type: 'button',
					class: 'btn mini ghost',
					text: '不退了',
					onclick: () => {
						teamUi.dismissed.add(r.id);
						localStorage.setItem('teamDismissed', JSON.stringify([...teamUi.dismissed].slice(-50)));
						drawTeam();
					},
				},
			),
		),
	);
}

async function mergeMainFlow(v) {
	// 第 5b 步挑错（安全 4 / 面板 3）：你退回过、退回的内容还没带回主干时，合主干会把它一起合回去——先说清楚，和批准卡片一样再确认一次
	if (v && v.rolledBack && !confirm(`注意：你退回过第 ${v.rolledBack} 版，工作组分支里还带着它。\n现在合主干会把第 ${v.rolledBack} 版的内容一起合回主干（不只是之后新做的、也不只是收尾交接）。\n只想看收尾交接，打开共享区\\交接.md 就行，不用合。\n\n确定要合吗？`)) return;
	const note = prompt('把工作组分支合进项目主干。\n调度器会先在临时副本里合并、跑全部验收、打包备份、打标签，都过了才更新主干。\n\n给这一版写一句说明（可以不写）：', '');
	if (note === null) return;
	teamAct(() => teamApi('/merge-main', { note }));
}

// 退回：先把要退的那一版说清楚（版本号是尝试次数），你确认后才发请求；退回后验收没过会先给你看报告再确认
function rollbackFlow(v) {
	// 要退的是哪一版由调度器算好（rollbackTarget），请求里带上它：动手时最新一版变了就不退（第 4 步挑错 安全 4）
	const last = v.releases.find((r) => r.n === v.rollbackTarget);
	if (!last) return toast('没有可以退回的版本', true);
	const msg = [
		`退回第 ${last.n} 版（${last.byText}要求的合主干，${last.tasks.length} 件活：${last.tasks.map((x) => `#${x}`).join('、') || '无'}）`,
		`标签：${last.tagNames.join('、') || '无'}`,
		last.zip_path ? `合之前的备份包：${last.zip_path}` : '',
		'',
		'怎么退：在主干上加一个反向提交（就是一个新提交，内容正好把那一版的改动撤掉；不删提交、不改历史），先打标签（给现在的主干起个名字，以后能找回来）。',
		`退回后会跑验收；验收没过不会直接退，而是先把报告给你看，你再确认。${v.ended ? '' : '退回后工作组会暂停。'}`,
		'',
		v.releaseNote,
		'',
		'确定要退回吗？',
	]
		.filter((x, i, arr) => x !== '' || arr[i - 1] !== '')
		.join('\n');
	if (!confirm(msg)) return;
	teamAct(() => teamApi('/rollback', { confirm: false, release: last.n }));
}

function resumeFlow(v) {
	// 第 5d 步挑错（面板 3）：组长有命令在等你放行时，点“继续”= 不放行那条命令（服务器按“不行”处理），确认框里写清楚
	const lh = (v.alerts || []).find((a) => a.record && a.record.role === 'leader' && a.record.state === 'waiting');
	if (lh && !confirm(`组长有一条命令在等你放行（${lh.record.ref}）。\n点“确定”继续 = 不放行那条命令，组长会被告知、换个做法接着干。\n要放行请点“取消”，再点卡片上的“放行，接着做”。`)) return;
	if (lh) return teamAct(() => teamApi('/resume', {}));
	const why = v.team.reason ? `停下的原因：${v.team.reason}\n\n` : '';
	if (!confirm(`${why}让工作组 #${v.team.id} 接着干？\n先确认上面说的问题已经处理好了（例如组长那家 AI 的额度恢复了、登录好了）。\n点确定后，组长那件活重新排队，调度器会把它叫醒；还没出第一批活的组会从头让组长出方案。`)) return;
	teamAct(() => teamApi('/resume', {}));
}

function cancelTeamFlow(v) {
	if (!confirm(`取消工作组 #${v.team.id}？\n没做完的活全部取消（在跑的这一轮会停下，隔间里做到一半的改动另存成 drop 分支，不丢），组长不再被叫醒，组不能再继续。\n已经合进主干的版本不动（之后照样能退回）。`)) return;
	const why = prompt('取消的原因（可以不写）：', '');
	if (why === null) return;
	teamAct(() => teamApi('/cancel', { why }));
}

// ---------- 左栏：组聊时间线 ----------
function drawTimeline(v) {
	const f = $('tmFilters');
	f.replaceChildren(
		...TEAM_FILTERS.map(([k, label]) =>
			h('button', {
				type: 'button',
				class: `btn mini${teamUi.filter === k ? ' primary' : ' ghost'}`,
				text: label,
				onclick: () => {
					teamUi.filter = k;
					drawTimeline(teamUi.view);
				},
			}),
		),
	);
	const box = $('tmTl');
	const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
	const picked = teamUi.filter === 'all' ? teamUi.msgs : teamUi.msgs.filter((m) => m.cats.includes(teamUi.filter));
	// 同一件事给你和给组长 / 全组各一条（dupOf 指向给你的那条）：两条都在这次的列表里时只显示给你的那条（第 5b 步，冒烟 K3）
	const shown = new Set(picked.map((m) => m.id));
	const list = picked.filter((m) => !(m.dupOf != null && shown.has(m.dupOf))).slice(-300);
	const rows = [];
	// 连续的认领 / 进展折叠成一行（点开看）
	for (let i = 0; i < list.length; ) {
		if (teamUi.filter === 'all' && list[i].cats.includes('fold')) {
			let j = i;
			while (j < list.length && list[j].cats.includes('fold')) j++;
			if (j - i >= 2) {
				const group = list.slice(i, j);
				const key = group[0].id;
				rows.push(h('details', { class: 'tmfold', open: teamUi.openFolds.has(key), ontoggle: (e) => (e.target.open ? teamUi.openFolds.add(key) : teamUi.openFolds.delete(key)) }, h('summary', { text: `${hhmm(group[0].created_at)}～${hhmm(group[group.length - 1].created_at)} ${group.length} 条认领 / 进展（点开看）` }), group.map(msgRow)));
				i = j;
				continue;
			}
		}
		rows.push(msgRow(list[i]));
		i++;
	}
	if (!rows.length) rows.push(h('div', { class: 'empty', text: teamUi.filter === 'all' ? '还没有消息' : '这一类还没有消息' }));
	box.replaceChildren(...rows);
	if (atBottom) box.scrollTop = box.scrollHeight;
}

function msgRow(m) {
	const raw = teamUi.raw.get(m.id);
	const row = h('div', { class: `tmmsg${m.cats.includes('you') ? ' you' : ''}${m.cats.includes('error') ? ' err' : ''}` }, h('span', { class: 'tmtime', text: hhmm(m.created_at) }), h('span', { class: 'tmtext', text: m.plain }));
	if (m.hasRaw)
		row.append(
			h('button', {
				type: 'button',
				class: 'link tmraw',
				text: raw ? '▾收起' : '▸原文',
				onclick: async () => {
					if (teamUi.raw.has(m.id)) teamUi.raw.delete(m.id);
					else {
						try {
							const r = await teamApi(`/raw/${m.id}`);
							teamUi.raw.set(m.id, [r.body ? `正文：\n${r.body}` : '', r.reply ? `回执（${r.reply.code}）：${r.reply.text}` : '', r.report ? `报告：\n${r.report}` : '', r.event ? `调度器记录：${r.event.message}` : ''].filter(Boolean).join('\n\n') || '（没有更多内容）');
						} catch (e) {
							return toast(e.message, true);
						}
					}
					drawTimeline(teamUi.view);
				},
			}),
		);
	if (raw) row.append(h('pre', { class: 'tmrawbox', text: raw }));
	return row;
}

// ---------- 中栏：任务池 ----------
function drawPool(v) {
	const cols = COL_ORDER.map((c) => {
		let items = v.items.filter((t) => t.col === c);
		const total = items.length;
		if (['done', 'dropped'].includes(c)) items = items.slice(-30);
		return h('div', { class: `tmcol col-${c}` }, h('h4', {}, h('span', { text: v.cols[c] }), h('span', { class: 'tag', text: String(total) })), items.length ? items.map(itemCard) : h('div', { class: 'empty', text: '暂无' }));
	});
	redraw($('tmPool'), ...cols);
}

function itemCard(t) {
	const stop = async (e) => {
		e.stopPropagation();
		const text = prompt(`叫停 #${t.id}：写新说明，它会马上停下、按新说明重做（做到一半的改动保留）。\n留空 = 直接取消这件活。`, '');
		if (text === null) return;
		if (!text.trim() && !confirm(`没写新说明，就是取消 #${t.id}。确定吗？`)) return;
		teamAct(() => teamApi(`/item/${t.id}/stop`, { text }));
	};
	const cancel = async (e) => {
		e.stopPropagation();
		if (!confirm(`取消 #${t.id}？在跑的这一轮会停下，隔间里的改动另存成分支，不丢。`)) return;
		const why = prompt('取消的原因（会写进组聊，可以不写）：', '');
		if (why === null) return;
		teamAct(() => teamApi(`/item/${t.id}/cancel`, { text: why }));
	};
	return h(
		'div',
		{ class: 'card', onclick: () => openTask(t.id) },
		h('div', { class: 't', text: `#${t.id} ${t.title}` }),
		h('div', { class: 'm', text: `${t.statusText} · ${t.seat}${t.round ? ` · 第 ${t.round} 轮` : ''} · ${t.origin}加的${t.inMain ? ' · 已进主干' : ''}` }),
		t.waitFor.length ? h('div', { class: 'r', text: `等 ${t.waitFor.map((d) => `#${d}`).join('、')} 先合进工作组分支` }) : null,
		t.reason && ['stuck', 'dropped'].includes(t.col) ? h('div', { class: 'r', text: t.reason }) : null,
		t.canStop || t.canCancel ? h('div', { class: 'cardact' }, t.canStop ? h('button', { type: 'button', class: 'btn mini', text: '叫停', onclick: stop }) : null, t.canCancel ? h('button', { type: 'button', class: 'btn mini ghost danger', text: '取消', onclick: cancel }) : null) : null,
	);
}

// ---------- 右栏：组员、问题清单、认领表、主干版本 ----------
function drawRight(v) {
	const sec = (title, ...kids) => h('section', { class: 'tmsec' }, h('h3', { text: title }), ...kids);
	const seats = v.members.map((m) => {
		const claims = v.claims.filter((c) => c.seat === m.label).length;
		return h(
			'div',
			{ class: `seat${m.quiet ? ' quiet' : ''}` },
			h('div', { class: 'seathead' }, h('span', { class: `sdot ${m.dot}`, title: m.stateText }), h('b', { text: m.label }), h('span', { class: 'sub', text: m.stateText })),
			h('div', { class: 'sub', text: m.modelText }),
			m.current ? h('div', { text: `在做 #${m.current.id} ${m.current.title}（${m.current.statusText}）` }) : null,
			m.last_progress ? h('div', { class: 'sub', text: `最近进展（${ago(m.last_progress_at)}）：${m.last_progress}` }) : null,
			m.quiet ? h('div', { class: 'reason', text: '⚠ 在干活，但 10 分钟没报进展了（可能卡住了，可以看看它那件活的日志）' }) : null,
			m.waiting.length ? h('div', { class: 'sub', text: `在等：${m.waiting.join('、')}` }) : null,
			m.role === 'member' ? h('div', { class: 'sub', text: `认领 ${claims} 处 · 做完 ${m.done_count} 件（连续 ${m.streak} 件）${m.quota ? ` · ${m.quota}` : ''}` }) : null,
			h('div', { class: 'sub', text: `花了 ${fmt(m.spend.tokens)} token${m.spend.usd ? ` / ${usd(m.spend.usd)}` : ''}${m.spendNote ? `（${m.spendNote}）` : ''}` }),
			m.limitText ? h('div', { class: 'reason', text: m.limitText }) : null,
			m.role === 'member' && m.state === 'stopped' && !v.ended ? h('button', { type: 'button', class: 'btn mini', text: '重新启用', onclick: () => teamAct(() => teamApi(`/member/${m.id}/continue`, {})) }) : null,
		);
	});
	const open = v.issueLog.filter((i) => i.state === 'open');
	const issues = open.length
		? open.map((i) => h('div', { class: 'issue' }, h('span', { class: 'tag', text: i.ownerText }), h('span', { text: ` ${i.kindText}：${i.title}` }), i.canAck ? h('button', { type: 'button', class: 'btn mini ghost', text: '关掉提醒', title: '只关掉这条提醒，不改动任何东西', onclick: () => teamAct(() => teamApi(`/issue/${i.id}/ack`, {})) }) : null))
		: [h('div', { class: 'empty', text: '没有没解决的问题' })];
	const claims = v.claims.length ? h('table', { class: 'tmclaims' }, v.claims.map((c) => h('tr', {}, h('td', {}, h('code', { text: c.path })), h('td', { text: `${c.seat}${c.task_id ? ` · #${c.task_id}` : ''}${c.byRuling ? ' · 组长判的' : ''}` })))) : h('div', { class: 'empty', text: '没有认领' });
	const rels = v.releases.length
		? [...v.releases].reverse().map((r) =>
				h(
					'div',
					{ class: `release st-${r.state}` },
					h('div', {}, h('b', { text: `v${r.n}` }), h('span', { text: ` ${r.stateText}` })),
					h('div', { class: 'sub', text: `${r.byText}要求 · ${r.tasks.length} 件活${r.tasks.length ? `（${r.tasks.map((x) => `#${x}`).join('、')}）` : ''} · ${when(r.created_at)}` }),
					r.tagNames.length ? h('div', { class: 'sub' }, '标签 ', r.tagNames.map((t) => h('code', { text: t }))) : null,
					r.zip_path ? h('div', { class: 'sub' }, '备份 ', h('code', { text: r.zip_path })) : null,
					r.error ? h('div', { class: 'reason', text: r.error }) : null,
				),
			)
		: [h('div', { class: 'empty', text: '还没合过主干' })];
	const reqs = v.requests.slice(0, 5).map((r) => h('div', { class: 'req' }, h('span', { class: 'tag', text: `${r.by}要${r.kindText}` }), h('span', { text: ` ${r.codeText || ''}` }), r.result ? h('div', { class: 'sub', text: r.result }) : null));
	const relActs = h(
		'div',
		{ class: 'actions' },
		v.canMergeMain ? h('button', { type: 'button', class: 'btn mini primary', text: '合主干', onclick: () => mergeMainFlow(v) }) : null,
		v.canRollback ? h('button', { type: 'button', class: 'btn mini danger', text: '退回上一版', onclick: () => rollbackFlow(v) }) : null,
	);
	// 组完成以后最要紧的是交接：挪到最上面（挑错 面板 13）
	const handoffSec = sec('收尾交接', handoffBox(v));
	const done = v.team.status === 'done';
	redraw(
		$('tmRight'),
		...(done ? [handoffSec] : []),
		sec('组员', ...seats),
		sec('问题清单', ...issues),
		sec('越界记录', h('p', { class: 'hint', text: '组员碰了工作区以外的地方（只提醒、没停下）、被暂停等放行的命令都在这里。组员的越界活做完后组长会复查；组长自己的由你看。' }), ...auditSection(v)),
		sec('认领表', claims),
		sec('主干版本', h('p', { class: 'hint', text: v.releaseNote }), relActs, ...rels, reqs.length ? h('h4', { text: '最近的合主干 / 退回请求' }) : null, ...reqs),
		...(done ? [] : [handoffSec]),
		...(v.drops && v.drops.length ? [sec('没交的半成品分支（drop）', dropBox(v))] : []),
	);
}

// ---------- 建组表单 ----------
const teamAgents = () => (state?.agents ?? []).filter((a) => a.enabled && (a.name === 'dsh' || a.available)).map((a) => a.name);

function seatPicker(role, onRemove) {
	const agents = teamAgents();
	const agent = h('select', { class: 'sp-agent' }, agents.map((a) => h('option', { value: a, text: a === 'dsh' ? 'DeepSeek' : AGENT_NAME[a] || a })));
	const model = h('select', { class: 'sp-model' });
	const custom = h('input', { class: 'sp-custom', hidden: true, placeholder: '输入模型名' });
	const effort = h('select', { class: 'sp-effort' });
	const sync = () => {
		syncModelPicker({ agent: agent.value, sel: model, custom, effort, effortWrap: effort.parentElement, hint: null, hintText: '' });
	};
	agent.onchange = sync;
	model.onchange = () => {
		custom.hidden = model.value !== CUSTOM;
		setOptionsHtml(effort, taskEffortOpts(agent.value, pickedModel(model, custom), effort.value));
	};
	const row = h('div', { class: 'seatpick', dataset: { role } }, h('span', { class: 'sub', text: role === 'leader' ? '组长' : '组员' }), agent, h('span', {}, model, custom), h('span', {}, effort), onRemove ? h('button', { type: 'button', class: 'btn mini ghost', text: '删掉', onclick: () => (row.remove(), onRemove()) }) : null);
	// 默认选 DeepSeek（最省钱）
	if (agents.includes('dsh')) agent.value = 'dsh';
	ensureModelLists().then(sync);
	sync();
	row.read = () => ({ agent: agent.value, model: pickedModel(model, custom) || null, effort: effort.value || null });
	return row;
}

function drawNew() {
	const box = $('tmNew');
	if (!teamUi.creating) {
		if (box.firstChild) box.replaceChildren();
		return;
	}
	if (box.firstChild) return;
	const projects = state?.projects ?? [];
	const project = h('select', { id: 'tm-project' }, projects.map((p) => h('option', { value: p, text: p })));
	const noProj = h('p', { class: 'warnbox', text: '还没有登记项目：点“＋ 新建项目”建一个空项目，或者到“设置 → 项目”里登记已有的仓库' });
	noProj.hidden = projects.length > 0;
	const newProj = h('button', {
		type: 'button',
		class: 'link',
		text: '＋ 新建项目',
		onclick: async () => {
			const name = await quickNewProject();
			if (!name) return;
			if (![...project.options].some((o) => o.value === name)) project.append(h('option', { value: name, text: name }));
			project.value = name;
			noProj.hidden = true;
		},
	});
	const title = h('input', { maxlength: 120, placeholder: '例如：给博客加评论功能' });
	const goal = h('textarea', { rows: 5, placeholder: '要做成什么样：功能、范围、做到什么程度算完成。组长会按这个拆活' });
	const allow = h('textarea', { rows: 2, placeholder: 'src/**（每行一个，留空 = 不限，受保护文件除外）' });
	const leader = seatPicker('leader');
	const list = h('div', { class: 'seatlist' });
	const letLeader = h('input', { type: 'checkbox', checked: true });
	const addBtn = h('button', { type: 'button', class: 'btn mini', text: '＋ 加一个组员', onclick: () => list.append(seatPicker('member', () => {})) });
	const syncMembers = () => {
		list.hidden = letLeader.checked;
		addBtn.hidden = letLeader.checked;
		if (!letLeader.checked && !list.children.length) list.append(seatPicker('member', () => {}));
	};
	letLeader.onchange = syncMembers;
	const review = h('input', { type: 'checkbox', checked: true });
	const autoMerge = h('input', { type: 'checkbox', checked: true });
	const approveFirst = h('input', { type: 'checkbox' });
	// 第 5d 步（H.4）：两个开关，默认不勾；配置里一个本机工具都没登记时“本机工具”灰掉
	const netRead = h('input', { type: 'checkbox' });
	const noTools = !(state?.localTools || []).length;
	const localTools = h('input', { type: 'checkbox', disabled: noTools });
	const submit = h('button', {
		type: 'button',
		class: 'btn primary',
		text: '建组',
		onclick: async () => {
			const body = {
				project: project.value,
				title: title.value.trim(),
				goal: goal.value.trim(),
				allow: lines(allow.value),
				leader: leader.read(),
				members: letLeader.checked ? undefined : [...list.children].map((r) => r.read()),
				review: review.checked,
				autoMergeMain: autoMerge.checked,
				approveFirst: approveFirst.checked,
				netRead: netRead.checked,
				localTools: localTools.checked,
			};
			if (!body.title || !body.goal) return toast('标题和目标都要填', true);
			submit.disabled = true;
			try {
				const r = await api('/api/teams', body);
				toast(r.message);
				teamUi.creating = false;
				pickTeam(r.id);
				box.replaceChildren();
				renderTeam(true);
			} catch (e) {
				toast(e.message, true);
				submit.disabled = false;
			}
		},
	});
	box.append(
		h(
			'div',
			{ class: 'panel form teamnew' },
			h('h2', { text: '建工作组' }),
			h('p', { class: 'hint', text: '一个组长（负责拆活、派活、回答问题）带几个组员一起做一个大目标。省钱的搭法：DeepSeek 当组长 + DeepSeek 组员最省钱；难的项目可以让 Claude / Codex 当组长、DeepSeek 当组员。' }),
			// for 指向下拉框：不写的话 label 会把按钮当成自己的控件，点“项目”两个字也会弹出新建框
			h('label', { for: 'tm-project' }, '项目 ', newProj, project),
			noProj,
			h('label', {}, '标题', title),
			h('label', {}, '目标', goal),
			h('label', {}, '允许修改的文件 ', h('span', { class: 'opt', text: '可以不填' }), allow),
			h('fieldset', { class: 'subset' }, h('legend', { text: '组长' }), leader),
			h('fieldset', { class: 'subset' }, h('legend', { text: '组员' }), h('label', { class: 'inline' }, letLeader, '让组长定（组长在第一批方案里提议要几个、用哪家）'), list, addBtn),
			h(
				'fieldset',
				{ class: 'subset' },
				h('legend', { text: '规则' }),
				h('label', { class: 'inline' }, review, '组员做完的活先让另一个 AI 复核（按设置里的复核开关）'),
				h('label', { class: 'inline' }, autoMerge, '组长可以自己合主干（照样先复检、打包备份、打标签；有大小 / 次数上限。不勾：组长要合主干时转给你批，收尾时也不自动合）'),
				h('label', { class: 'inline' }, approveFirst, '第一批活先给我看，我批准了才开工'),
			),
			h(
				'fieldset',
				{ class: 'subset' },
				h('legend', { text: '联网查资料 / 本机工具（默认不开，建组后不能改，组长和组员都跟着组走）' }),
				h('label', { class: 'inline' }, netRead, '允许这个组（组长和组员）联网查资料'),
				h('p', { class: 'hint', text: `只读：能搜索、看网页；不能往电脑上下载安装（那个仍要申请）。${capsWho('web')}` }),
				h('p', { class: 'hint', text: '联网工具能把读到的内容通过网址带出去：组员能读到的东西（项目代码等）理论上可能被发出去。凭据目录读不到。' }),
				h('label', { class: 'inline' }, localTools, '允许这个组（组长和组员）用本机工具'),
				h('p', { class: 'hint', text: `REA 逆向分析、本地 ComfyUI 生图等，不花钱；在线付费生图（Seedream）始终不允许。ComfyUI 里如果用了要花钱的在线节点，调度器认不出来（没核实过）。${localToolsWho()}${capsWho('mcp')}` }),
			),
			h('div', { class: 'actions end' }, submit),
		),
	);
	syncMembers();
}

// ---------- 主看板上的工作组汇总卡片、顶栏提示 ----------
function drawTeamCards() {
	const teams = state.teams ?? [];
	// 一个工作组都没有、也没有工作组的活时，整条（连“显示工作组的活”勾选框）都不显示：没开工作组时看板和以前一样（第 4 步挑错 正确性 8）
	document.querySelector('.teamstrip').hidden = !teams.length && !state.tasks.some((t) => t.team_id);
	$('teamCards').replaceChildren(
		...teams.map((t) =>
			h(
				'button',
				{
					type: 'button',
					class: `teamcard${t.needsYou ? ' need' : ''}`,
					onclick: () => {
						pickTeam(t.id);
						switchTab('team');
					},
				},
				h('b', { text: `工作组 #${t.id} ${t.title}` }),
				h('span', { class: 'sub', text: `${t.statusText} · 完成 ${t.progress.done}/${t.progress.total} 件${t.needsYou ? ` · ${t.needsYou} 件等你` : ''}` }),
			),
		),
	);
	const badge = $('teamBadge');
	const need = teams.filter((t) => t.needsYou);
	badge.hidden = !need.length;
	badge.textContent = need.length === 1 ? `工作组 #${need[0].id} 有 ${need[0].needsYou} 件等你处理` : `${need.length} 个工作组有事等你处理`;
	badge.onclick = () => {
		if (need.length) pickTeam(need[0].id);
		switchTab('team');
	};
}
// ==== 第 5d 步：审计分级（等放行、越界提醒）。命令原文一律用文本节点显示（不拼 HTML），控制字符服务器已经换成看得见的写法 ====
const CAP_NAME = { dsh: 'DeepSeek', claude: 'Claude', 'claude-api': 'Claude（API）', codex: 'Codex', gemini: 'Gemini', 'agy-claude': 'Claude（Antigravity）' };
// 某个开关哪几家能用（建组页、新建任务页“支持情况”那一行）
function capsWho(kind) {
	const caps = Object.entries(state?.caps || {});
	// 第 5d 步挑错（面板 13）：设置里停用了的那家标“（已停用）”
	const off = new Set((state?.agents || []).filter((a) => a.enabled === false).map((a) => a.name));
	const name = (a) => `${CAP_NAME[a] || a}${off.has(a) ? '（已停用）' : ''}`;
	const yes = caps.filter(([, c]) => c[kind]).map(([a]) => name(a));
	const no = caps.filter(([, c]) => !c[kind]).map(([a]) => name(a));
	return `支持：${yes.join('、') || '暂时没有'}${no.length ? `；${no.join('、')} 开了也没用（调度器没法交给它）` : ''}`;
}
function localToolsWho() {
	const tools = state?.localTools || [];
	return tools.length ? `配置里登记了：${tools.map((t) => t.label || t.name).join('、')}。` : '配置里还没有登记本机工具，现在勾不了（怎么登记见帮助页）。';
}

// 一段原文里标黄被拦的那几段（不分大小写）
function appendMarked(el, s, marks) {
	const lower = s.toLowerCase();
	let i = 0;
	while (i < s.length) {
		let best = -1;
		let len = 0;
		for (const m of marks) {
			const j = lower.indexOf(m, i);
			if (j >= 0 && (best < 0 || j < best)) {
				best = j;
				len = m.length;
			}
		}
		if (best < 0) {
			el.append(s.slice(i));
			break;
		}
		if (best > i) el.append(s.slice(i, best));
		el.append(h('mark', { text: s.slice(best, best + len) }));
		i = best + len;
	}
}
// 命令原文：带行号、标黄命中段
function cmdPre(text, marks) {
	const low = (marks || []).map((m) => String(m).toLowerCase()).filter(Boolean);
	const pre = h('pre', { class: 'auditcmd' });
	String(text || '').split('\n').forEach((ln, i) => {
		const row = h('span', { class: 'ln' }, h('span', { class: 'lno', text: `${String(i + 1).padStart(3, ' ')}  ` }));
		appendMarked(row, ln, low);
		pre.append(row, '\n');
	});
	return pre;
}

// 放行 / 不行（只在面板上能点；服务器只认面板登录）
function auditDecide(r, kind, resume, after) {
	return async () => {
		if (kind === 'allow' && !confirm(`放行 ${r.ref}？\n${r.who}会用同一个会话接着做，这条命令只管这一次（别的高危操作照样会被拦）。\n这条命令可能已经执行了一部分，它会先检查结果。`)) return;
		const note = prompt(`${kind === 'allow' ? '放行的说明（会交给 AI）' : '不行的理由、希望它怎么换个做法（会交给 AI）'}。不想写就直接点“确定”；点“取消”= 这次先不处理：`, '');
		// 第 5d 步挑错（面板 12）：点了取消要告诉用户什么都没做
		if (note === null) return toast('没有处理，这条命令还在等你');
		try {
			const res = await api(`/api/audit/${r.id}/${kind}`, { note, resume });
			toast(res.message);
		} catch (e) {
			toast(e.message, true);
		}
		if (after) await after();
	};
}

// 等放行的红框卡片（设计 D.4）：标题三种、命令（默认显示命中那段，可展开全文）、为什么要你看、放行后能不能做成、按钮
function auditHoldCard(r, opts = {}) {
	const after = opts.after;
	const btn = (label, cls, fn) => h('button', { type: 'button', class: `btn mini ${cls}`, text: label, onclick: fn });
	let full = false;
	const cmdBox = h('div', { class: 'auditcmdbox' });
	const drawCmd = () =>
		cmdBox.replaceChildren(
			cmdPre(full || r.fullText.length <= 400 ? r.fullText : r.snippet, r.marks),
			h(
				'div',
				{ class: 'sub' },
				`（共 ${r.fullLen} 字 / ${r.fullLines} 行${r.marks.length ? '；标黄的是被拦的那一段' : ''}）`,
				r.fullText.length > 400 ? h('button', { type: 'button', class: 'link', text: full ? '收起' : '展开全文', onclick: () => ((full = !full), drawCmd()) }) : null,
			),
		);
	drawCmd();
	const leaderRole = r.role === 'leader';
	const acts = [];
	const allowBtn = r.approvable ? btn('放行，接着做', r.recommendDeny ? '' : 'primary', auditDecide(r, 'allow', undefined, after)) : null;
	if (leaderRole) {
		const deny1 = btn('不行，让组长换个做法（工作组继续）', r.recommendDeny ? 'primary' : '', auditDecide(r, 'deny', true, after));
		const deny2 = btn('不行，工作组先停着', 'ghost', auditDecide(r, 'deny', false, after));
		acts.push(...(r.recommendDeny ? [deny1, allowBtn, deny2] : [allowBtn, deny1, deny2]));
	} else {
		const deny = btn(r.role === 'task' ? '不行' : '不行，换个做法', r.recommendDeny ? 'primary' : '', auditDecide(r, 'deny', undefined, after));
		acts.push(...(r.recommendDeny ? [deny, allowBtn] : [allowBtn, deny]));
	}
	const allowText =
		r.role === 'task'
			? '点「放行」：用同一个会话接着做，告诉它这条命令你同意了（只管这一次）。这条命令可能已经执行了一部分，它会先检查结果。'
			: leaderRole
				? '点「放行」：工作组继续，组长马上被叫醒，用同一个会话接着做（只管这一次）。'
				: '点「放行」：组员用同一个会话接着做（只管这一次），组长会收到通知。';
	const denyText =
		r.role === 'task'
			? '点「不行」：它不会再运行这条命令；任务停在“需要你处理”，重试时会让它换别的办法。'
			: leaderRole
				? '「不行」有两个：让组长换个做法（工作组继续），或者工作组先停着（之后点“继续”时组长会被告知没放行）。'
				: '点「不行」：组员不会再运行这条命令，用同一个会话换个做法接着做；组长会收到通知。';
	return h(
		'div',
		{ class: 'alertcard auditcard' },
		h('div', { class: 'ah' }, r.cardTitle),
		r.kind === 'userOnly' || (r.kind === 'asked' && r.tier === 'user') ? h('div', { class: 'sub', text: r.userOnlyWhy }) : null,
		r.callTool
			? h('div', { text: `${r.who}这一轮（停下等放行不算进轮数）想用 ${r.callTool} 工具${r.callFile ? '碰这个文件' : ''}，调度器先把这一轮停下了：` })
			: h('div', { text: `${r.who}这一轮（停下等放行不算进轮数）想运行下面这条命令，调度器先把这一轮停下了：` }),
		r.callTool && r.callFile ? h('pre', { class: 'auditcmd', text: r.callFile }) : null,
		r.callTool ? h('details', {}, h('summary', { text: '展开调用的原文' }), cmdBox) : cmdBox,
		h('div', {}, h('b', { text: '为什么要你看：' }), `它想${r.plain}。${r.why}`),
		h('div', {}, h('b', { text: '放行后能不能做成：' }), r.afterAllow),
		r.escalationNote ? h('div', { class: 'reason', text: r.escalationNote }) : null,
		r.kind === 'asked' && r.reviewNote ? h('div', { class: 'quote' }, h('b', { text: '组长的说明：' }), r.reviewNote) : null,
		r.aiText ? h('div', { class: 'quote' }, h('b', { text: 'AI 这一轮最后说的话（不一定可信）：' }), r.aiText) : null,
		opts.leaderNote ? h('div', { class: 'sub', text: opts.leaderNote }) : null,
		opts.budgetNote ? h('div', { class: 'reason', text: opts.budgetNote }) : null,
		r.kind === 'leader' ? h('div', { class: 'sub', text: '这条在等组长决定；你权限更高，也可以直接点下面的按钮。' }) : null,
		r.approvable ? h('div', { class: 'sub', text: allowText }) : h('div', { class: 'reason', text: `不能放行：${r.cantAllow}` }),
		h('div', { class: 'sub', text: denyText }),
		h('div', { class: 'actions' }, ...acts.filter(Boolean)),
		h('div', { class: 'aref', text: `${r.ref} · ${when(r.createdAt)}` }),
	);
}

// 一条越界 / 审计记录（越界记录页签、任务详情黄框）
function auditRow(r, after) {
	return h(
		'div',
		{ class: `auditrow st-${r.state}` },
		h('div', { class: 'arhead' }, h('span', { class: 'tag', text: r.stateText }), ' ', r.action === 'note' ? `${r.plain}（只提醒）` : r.plain, r.repeat > 1 ? `（这一轮 ${r.repeat} 次）` : '', h('span', { class: 'aref', text: ` ${r.ref}${r.attemptNo ? ` · 第 ${r.attemptNo} 轮` : ''} · ${when(r.createdAt)}` })),
		r.checked ? h('div', { class: 'sub', text: `调度器核对：${r.checked}` }) : null,
		r.reviewNote ? h('div', { class: 'quote' }, h('b', { text: r.reviewBy === 'leader' ? '组长的说明：' : '说明：' }), r.reviewNote) : null,
		h('details', {}, h('summary', { text: `命令（共 ${r.fullLen} 字 / ${r.fullLines} 行）` }), cmdPre(r.fullText, r.marks)),
		// 第 5d 步挑错（面板 4）：等放行的不在这里放决定按钮（没有说明，组长那条的“不行”还悄悄等于“工作组先停着”），统一在红框卡片里处理
		r.state === 'waiting' ? h('div', { class: 'sub', text: r.waitFor === 'leader' ? '在等组长放行；你要直接决定，请在上面的红框卡片（或这件活的详情）里处理' : '在等你放行：请在上面的红框卡片里处理' }) : null,
	);
}

// 第 5d 步挑错（面板 5）：看板上标“注意”的原因（和服务器 auditBrief 同一个口径：同一轮还没看的越界 5 条以上，或有删除 / 移动命令碰到工作区以外）
function alertWhy(notes) {
	const fresh = notes.filter((x) => x.state === 'new');
	const perRound = {};
	for (const x of fresh) perRound[x.attemptNo ?? 0] = (perRound[x.attemptNo ?? 0] || 0) + 1;
	const why = [];
	if (Object.values(perRound).some((n) => n >= 5)) why.push('同一轮越界 5 条以上');
	if (fresh.some((x) => String(x.plain || '').startsWith('删除或移动'))) why.push('有删除 / 移动命令碰到工作区以外');
	return why.join('；');
}
// 任务详情：等放行的红框 + 越界提醒黄框（含事后核对、“知道了”）
function taskAuditBox(t, list) {
	const box = h('div', { class: 'auditbox' });
	const recs = list?.records || [];
	const reload = () => openTask(t.id);
	for (const r of recs.filter((x) => x.state === 'waiting')) {
		if (r.waitFor === 'user' && t.status === 'needs_human') box.append(auditHoldCard(r, { after: reload }));
		// 组员等组长放行的：你权限更高，也出带说明的卡片（原来是一行没说明的“直接放行 / 不行”）
		else if (r.waitFor === 'leader' && t.status === 'needs_human') box.append(auditHoldCard(r, { after: reload }));
		else box.append(h('div', { class: 'warnbox' }, `${r.ref} 在${r.waitFor === 'leader' ? '等组长' : '等你'}放行：它想${r.plain}`));
	}
	const notes = recs.filter((x) => x.action === 'note');
	if (notes.length) {
		const fresh = notes.filter((x) => (x.role !== 'member' && x.state === 'new') || x.state === 'unreviewed');
		box.append(
			h(
				'div',
				{ class: 'auditnotes' },
				h('div', { class: 'ah' }, `越界提醒 ${notes.length} 条（只记下、没停下）`, fresh.length ? h('button', { type: 'button', class: 'btn mini', text: '知道了', onclick: async () => (await act(() => api('/api/audit/seen', { task: t.id })), reload()) }) : null),
				h('p', { class: 'hint', text: '这些是它碰了工作区以外的地方、子代理开多了之类（只记下、没停下）。“调度器核对”说的是这一轮结束时那些路径有没有真的被改过。' }),
				alertWhy(notes) ? h('p', { class: 'reason', text: `标“注意”的原因：${alertWhy(notes)}` }) : null,
				...notes.slice(-50).map((r) => auditRow(r)),
			),
		);
	}
	const stops = recs.filter((x) => x.action === 'stop');
	if (stops.length) box.append(h('details', {}, h('summary', { text: `被调度器终止过 ${stops.length} 次` }), ...stops.slice(-20).map((r) => auditRow(r))));
	return box.childNodes.length ? box : null;
}

// 工作组页“越界记录”（按活分组，活的标题 + 谁打头；A 号放角落）
function auditSection(v) {
	const groups = (v.auditGroups || []).slice(-30).reverse();
	if (!groups.length) return [h('div', { class: 'empty', text: '没有越界记录' })];
	// 第 5d 步挑错（面板 6）：组长自己的越界只提醒、不进组聊，这里写出几条没看，并给一个“知道了”
	const leaderNew = (g) => g.records.filter((r) => r.role === 'leader' && r.action === 'note' && r.state === 'new');
	const total = groups.reduce((n, g) => n + leaderNew(g).length, 0);
	const head = total ? h('div', { class: 'warnbox', text: `组长自己的越界提醒 ${total} 条还没看（只记下、没停下）` }) : null;
	const seenBtn = (g) =>
		leaderNew(g).length
			? h('button', { type: 'button', class: 'btn mini', text: '知道了', onclick: async () => (await act(() => api('/api/audit/seen', { task: g.records[0].taskId })), renderTeam(true)) })
			: null;
	return [head, ...groups.map((g) => h('div', { class: 'auditgroup' }, h('div', { class: 'ah' }, `${g.taskLabel} · ${g.who}`, seenBtn(g)), ...g.records.map((r) => auditRow(r, () => renderTeam(true)))))].filter(Boolean);
}

// 组信息里两个开关的状态
function switchesText(sw) {
	if (!sw) return '';
	const useless = (k) => (sw.seats || []).filter((s) => s[k] === false).map((s) => (s.role === 'leader' ? '组长' : `${s.idx} 号`));
	const part = (on, name, k) => `${name}${on ? '开' : '关'}${on && useless(k).length ? `（${useless(k).join('、')}那家开了也没用）` : ''}`;
	return `${part(sw.netRead, '联网查资料 ', 'web')} · ${part(sw.localTools, '本机工具 ', 'mcp')}`;
}
// ==== 第 5d 步结束 ====

// ==== 工作组页（第 4 步）结束 ====

$('showTeamTasks').addEventListener('change', () => state && (renderTop(), renderBoard()));

function switchTab(name) {
	// 离开设置页时，没保存的外观预览作废
	if (tab === 'settings' && name !== 'settings' && lookDraft) {
		lookDraft = null;
		applyLook(state?.appearance);
	}
	tab = name;
	document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === name));
	document.querySelectorAll('.tab').forEach((s) => s.classList.toggle('on', s.id === `tab-${name}`));
	if (name === 'settings') renderSettings();
	if (name === 'help') loadHelp();
	// 新建任务页的模型下拉要用模型列表（没打开过设置页时这里取）
	if (name === 'new') ensureModelLists().then(syncNewTaskModel);
	if (state) render();
}
$('tabs').addEventListener('click', (e) => {
	const b = e.target.closest('button[data-tab]');
	if (b) switchTab(b.dataset.tab);
});

function render() {
	renderTop();
	renderProjects();
	// 顶栏“工作组 #3 有 2 件等你处理”：在哪个页面都显示
	drawTeamCards();
	if (tab === 'board') renderBoard();
	if (tab === 'team') renderTeam();
	if (tab === 'quota') renderQuota();
	if (tab === 'log') renderLog();
}

// ---------- 外观 ----------
// lookDraft：正在设置页里拖滑块预览、还没保存的值；有它时定时刷新不覆盖预览
let lookDraft = null;
function applyLook(a) {
	if (!a) return;
	const b = document.body;
	b.classList.toggle('has-bg', Boolean(a.hasBackground));
	b.style.setProperty('--ui-bg', a.hasBackground ? `url("/background?v=${encodeURIComponent(a.background)}")` : 'none');
	b.style.setProperty('--ui-alpha', `${a.panelOpacity}%`);
	b.style.setProperty('--ui-blur', `${a.blur}px`);
	b.style.setProperty('--ui-dim', String(a.dim / 100));
}

const LOOK_SLIDERS = [
	['panelOpacity', '面板不透明度', 30, 100, '%'],
	['blur', '毛玻璃模糊', 0, 30, ' px'],
	['dim', '背景变暗', 0, 90, '%'],
];

function lookSection() {
	const a = lookDraft ?? state.appearance;
	const sliders = LOOK_SLIDERS.map(([k, label, min, max, unit]) => `<label>${label}<div class="range"><input type="range" class="s-look" data-k="${k}" min="${min}" max="${max}" value="${a[k]}"><output>${a[k]}${unit}</output></div></label>`).join('');
	return `<div class="panel form">
		<h2>外观</h2><p class="hint">选一张图片做背景，再调面板的透明度，让背景透出来。拖动滑块会立即预览，满意后点“保存外观”。</p>
		<div class="row two">
			<div>
				<div class="bgthumb" id="bgThumb" style="${state.appearance.hasBackground ? `background-image:url('/background?v=${encodeURIComponent(state.appearance.background)}')` : ''}">${state.appearance.hasBackground ? '' : '还没有背景图'}</div>
				<div class="actions" style="margin-top:8px"><button type="button" class="btn" id="bgPick">选择图片</button>${state.appearance.hasBackground ? '<button type="button" class="btn ghost danger" id="bgRemove">移除背景</button>' : ''}<input type="file" id="bgFile" accept="image/png,image/jpeg,image/webp,image/gif" hidden></div>
				<p class="hint">支持 PNG / JPG / WebP / GIF，最大 15 MB。图片只保存在你的电脑上（工作目录的 ui-assets 文件夹）。</p>
			</div>
			<div>${sliders}<p class="hint">没有背景图时，面板保持不透明，这几项不起作用。</p></div>
		</div>
		<div class="actions end"><button type="button" class="btn" id="lookReset">恢复默认</button><button type="button" class="btn primary" id="lookSave">保存外观</button></div>
	</div>`;
}

function wireLook() {
	const cur = () => lookDraft ?? { ...state.appearance };
	document.querySelectorAll('.s-look').forEach((el) => {
		el.oninput = () => {
			lookDraft = { ...cur(), [el.dataset.k]: Number(el.value) };
			const unit = LOOK_SLIDERS.find((s) => s[0] === el.dataset.k)[4];
			el.nextElementSibling.textContent = `${el.value}${unit}`;
			applyLook(lookDraft);
		};
	});
	$('lookSave').onclick = async () => {
		const a = cur();
		const r = await act(() => api('/api/appearance', { panelOpacity: a.panelOpacity, blur: a.blur, dim: a.dim }));
		if (r) lookDraft = null;
	};
	$('lookReset').onclick = () => {
		lookDraft = { ...cur(), panelOpacity: 82, blur: 8, dim: 25 };
		applyLook(lookDraft);
		renderSettings();
	};
	$('bgPick').onclick = () => $('bgFile').click();
	$('bgFile').onchange = () => {
		const f = $('bgFile').files[0];
		if (!f) return;
		if (f.size > 15 * 1024 * 1024) return toast(`图片太大（${(f.size / 1048576).toFixed(1)} MB），最大 15 MB`, true);
		const reader = new FileReader();
		reader.onload = async () => {
			toast('正在上传背景图…');
			const r = await act(() => api('/api/appearance/background', { data: reader.result }), '背景图已设置');
			if (r) renderSettings();
		};
		reader.readAsDataURL(f);
	};
	const rm = $('bgRemove');
	if (rm)
		rm.onclick = async () => {
			if (!confirm('移除背景图吗？图片文件会被删除。')) return;
			const r = await act(() => api('/api/appearance/background/remove', {}));
			if (r) renderSettings();
		};
}

async function refresh() {
	try {
		state = await api('/api/state');
		applyLook(lookDraft ?? state.appearance);
		render();
	} catch (e) {
		$('live').className = 'pill bad';
		$('live').textContent = '连不上调度器';
	}
}

$('quit').addEventListener('click', async () => {
	const busy = state?.tasks.some((t) => t.status === 'running' || t.status === 'gating');
	if (!confirm(busy ? '还有任务在运行，退出会停止它们（下次启动时会标为“需要你处理”）。确定退出吗？' : '确定退出调度器吗？退出后不会再自动处理任务。')) return;
	try {
		await api('/api/shutdown', {});
	} catch {}
	clearInterval(timer);
	$('stopped').hidden = false;
	setTimeout(() => window.close(), 800);
});

refresh();
const timer = setInterval(refresh, 3000);
