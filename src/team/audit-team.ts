// 第 5d 步：工作组里“停下等放行”的放行 / 不行（设计 D.5）。都在调用方的事务里执行
import type { AuditRecord } from '../audit-records.ts';
import { approve, AUDIT_BY, checkedText, closeRecord, deny, getRecord } from '../audit-records.ts';
import type { Store, Task } from '../db.ts';
import { codeBlock } from '../prompts.ts';
import { resumeTeam } from './api.ts';
import { oneLine, seatLabel, taskLabel } from './plain.ts';
import { getMember, getTeam, insertMessage, updateTeam } from './store.ts';

// 用户放行组长的命令：记录 approved；组回到原来的状态（复用 resumeTeam 的判断），组长那件回到等叫醒；
// 插一条给组长的 audit_ok（马上叫醒），叫醒内容里带放行说明
export function userLeaderAllow(store: Store, rec: AuditRecord, note: string, at: string): string {
	const team = rec.team_id ? getTeam(store, rec.team_id) : null;
	if (!team || team.status !== 'needs_you') throw new Error(`A${rec.id} 对应的工作组现在没有停着等你，不能再放行`);
	approve(store, rec.id, 'user', note, at);
	const fresh = getRecord(store, rec.id) as AuditRecord;
	resumeTeam(store, team.id);
	const paused = backToPaused(store, rec, team.id, at);
	insertMessage(store, team.id, {
		src: 'dispatcher',
		dst: 'leader',
		kind: 'audit_ok',
		state: 'new',
		task_id: rec.task_id,
		data: { record: rec.id },
		plain: `【放行】用户放行了你上一轮被暂停的命令（A${rec.id}，它想${rec.plain}）。先检查它有没有执行完，再接着处理你刚才在处理的事`,
		body: fresh.release_note,
		created_at: at,
	});
	// 交给组长的说明已经写进消息了：记成交出去（组长这边不走 feedback）
	store.db.prepare('update audit_records set delivered_at = ? where id = ?').run(at, rec.id);
	return paused ? `已放行 A${rec.id}，工作组 #${team.id} 回到暂停（你之前点了暂停；点“继续”后组长会被叫醒接着做）` : `已放行 A${rec.id}，工作组 #${team.id} 继续，组长会被叫醒接着做`;
}

// 第 5d 步挑错（正确性 4）：组长的命令是在你点了“暂停”之后停下的：处理完回到暂停。返回 true = 回到了暂停
function backToPaused(store: Store, rec: AuditRecord, teamId: number, at: string): boolean {
	if (!rec.msg_id) return false;
	const m = store.db.prepare('select data from team_messages where id = ?').get(rec.msg_id) as { data: string | null } | undefined;
	let paused = false;
	try {
		paused = JSON.parse(m?.data ?? '{}')?.paused === 1;
	} catch {
		paused = false;
	}
	if (!paused || getTeam(store, teamId)?.status === 'paused') return paused;
	updateTeam(store, teamId, { status: 'paused', reason: '用户暂停了' }, at);
	insertMessage(store, teamId, { src: 'dispatcher', dst: 'all', kind: 'system', state: 'logged', plain: '【系统】组长那条命令处理完了；你之前点了暂停，工作组回到暂停（要继续就点“继续”）', created_at: at });
	return true;
}

// 用户不放行组长的命令：记录 denied；插 audit_no 给组长；resume = 工作组继续（同“继续”），否则保持停着
export function userLeaderDeny(store: Store, rec: AuditRecord, note: string, resume: boolean, at: string): string {
	const team = rec.team_id ? getTeam(store, rec.team_id) : null;
	if (!team || team.status !== 'needs_you') throw new Error(`A${rec.id} 对应的工作组现在没有停着等你`);
	deny(store, rec.id, 'user', note, at);
	const fresh = getRecord(store, rec.id) as AuditRecord;
	insertMessage(store, team.id, {
		src: 'dispatcher',
		dst: 'leader',
		kind: 'audit_no',
		state: 'new',
		task_id: rec.task_id,
		data: { record: rec.id },
		plain: `【不行】用户没有放行你上一轮被暂停的命令（A${rec.id}，它想${rec.plain}）。不要再运行它，换个做法${note ? `；用户的说明：${oneLine(note, 200)}` : ''}`,
		body: fresh.release_note,
		created_at: at,
	});
	store.db.prepare('update audit_records set delivered_at = ? where id = ?').run(at, rec.id);
	if (resume) {
		resumeTeam(store, team.id);
		if (backToPaused(store, rec, team.id, at)) return `没有放行 A${rec.id}，工作组 #${team.id} 回到暂停（你之前点了暂停），继续以后组长会换个做法`;
		return `没有放行 A${rec.id}，工作组 #${team.id} 继续，组长下次醒来会换个做法`;
	}
	const why = `你没有放行组长的命令：它想${rec.plain}（A${rec.id}）`;
	updateTeam(store, team.id, { reason: why }, at);
	if (team.leader_task_id) store.updateTask(team.leader_task_id, { reason: why });
	return `没有放行 A${rec.id}，工作组 #${team.id} 先停着`;
}

// 组点“继续”时组长还有等你放行的命令：按“不行”处理（插 audit_no、记录 closed），免得组长又撞同一条（D.7）
export function closeLeaderHoldsOnResume(store: Store, teamId: number, at: string): void {
	const rows = store.db.prepare(`select * from audit_records where team_id = ? and role = 'leader' and state = 'waiting'`).all(teamId) as { id: number; task_id: number; plain: string }[];
	for (const r of rows) {
		insertMessage(store, teamId, {
			src: 'dispatcher',
			dst: 'leader',
			kind: 'audit_no',
			state: 'new',
			task_id: r.task_id,
			data: { record: r.id },
			plain: `【不行】用户没有放行你上一轮被暂停的命令（A${r.id}，它想${r.plain}），直接让工作组继续了。不要再运行它，换个做法`,
			created_at: at,
		});
		closeRecord(store, r.task_id, '用户直接让工作组继续了，这条命令没被放行', at);
	}
}

// 用户处理组员等放行的记录（等组长的、组长转给用户的都行）：同组长的 allow / deny，另外给组长一条 audit_decided
export function userMemberDecide(store: Store, rec: AuditRecord, t: Task, kind: 'allow' | 'deny', note: string, fb: Partial<Task>, at: string): string {
	const team = t.team_id ? getTeam(store, t.team_id) : null;
	const seat = t.member_id ? getMember(store, t.member_id) : null;
	const who = seat ? seatLabel(seat) : '组员';
	store.updateTask(t.id, { ...fb, status: 'queued', reason: kind === 'allow' ? `用户放行了 A${rec.id}，接着做` : `用户没有放行 A${rec.id}，换个做法接着做` });
	store.addEvent(t.id, null, 'info', kind === 'allow' ? 'audit:allow' : 'audit:deny', `用户${kind === 'allow' ? '放行' : '没有放行'} A${rec.id}（它想${rec.plain}）${note ? `：${note}` : ''}`);
	if (team) {
		// 组长待办里那条 audit_hold 收起来（用户已经定了）
		if (rec.msg_id) store.db.prepare(`update team_messages set state = 'seen', done_at = coalesce(done_at, ?) where id = ? and state in ('new', 'delivered')`).run(at, rec.msg_id);
		insertMessage(store, team.id, {
			src: 'dispatcher',
			dst: 'leader',
			kind: 'audit_decided',
			state: 'new',
			task_id: t.id,
			data: { record: rec.id, result: kind },
			plain: `【${kind === 'allow' ? '放行' : '不行'}】用户${kind === 'allow' ? '放行了' : '没有放行'}${who}做 ${taskLabel(t)} 时被暂停的命令（A${rec.id}，它想${rec.plain}），这件活已经接着做了，你不用再处理`,
			body: kind === 'allow' ? null : codeBlock(rec.full_text),
			created_at: at,
		});
		insertMessage(store, team.id, { src: 'user', dst: 'all', kind: 'system', state: 'logged', task_id: t.id, plain: `【${kind === 'allow' ? '放行' : '不行'}】用户${kind === 'allow' ? '放行了' : '没有放行'}${who}的一条命令（A${rec.id}）`, created_at: at });
	}
	return `${kind === 'allow' ? '已放行' : '没有放行'} A${rec.id}，#${t.id} 用同一个会话接着做`;
}

// ---------- 第 5d 步第二段：组长处理组员等放行的命令（D.3-4） ----------

// 组长放行 / 不行（不走取消的那支）：同用户的写法，但不给组长发 audit_decided（就是它自己定的），组聊写“组长……”。
// 调用方已经在事务里、已经查过记录属于本组组员、在等组长
export function leaderMemberDecide(store: Store, rec: AuditRecord, t: Task, kind: 'allow' | 'deny', note: string, at: string): string {
	if (kind === 'allow') approve(store, rec.id, 'leader', note, at);
	else deny(store, rec.id, 'leader', note, at);
	const fresh = getRecord(store, rec.id) as AuditRecord;
	const fb: Partial<Task> = t.feedback ? {} : { feedback: fresh.release_note, feedback_by: AUDIT_BY };
	const seat = t.member_id ? getMember(store, t.member_id) : null;
	const who = seat ? seatLabel(seat) : '组员';
	store.updateTask(t.id, { ...fb, status: 'queued', reason: kind === 'allow' ? `组长放行了 A${rec.id}，接着做` : `组长没有放行 A${rec.id}，换个做法接着做` });
	store.addEvent(t.id, null, 'info', kind === 'allow' ? 'audit:allow' : 'audit:deny', `组长${kind === 'allow' ? '放行' : '没有放行'} A${rec.id}（它想${rec.plain}）${note ? `：${oneLine(note, 300)}` : ''}`);
	if (rec.msg_id) store.db.prepare(`update team_messages set state = 'seen', done_at = coalesce(done_at, ?) where id = ? and state in ('new', 'delivered')`).run(at, rec.msg_id);
	if (t.team_id) {
		insertMessage(store, t.team_id, {
			src: 'leader',
			dst: 'all',
			kind: 'system',
			state: 'logged',
			task_id: t.id,
			plain: `【${kind === 'allow' ? '放行' : '不行'}】组长${kind === 'allow' ? '放行了' : '没有放行'}${who}的一条命令（A${rec.id}，它想${rec.plain}）${kind === 'allow' ? '，同一个会话接着做' : '，让它换个做法'}`,
			created_at: at,
		});
		// 放行的告诉用户：组长这一轮里的合成一条普通通知（只进时间线，不弹托盘）
		if (kind === 'allow') mergeLeaderNotice(store, t.team_id, 'allow', `A${rec.id} ${taskLabel(t)}（${who}）：它想${rec.plain}。组长的理由：${oneLine(note, 300)}`, at);
	}
	return kind === 'allow' ? `已放行 A${rec.id}：#${t.id} 用同一个会话接着做（只管这一次）` : `没有放行 A${rec.id}：#${t.id} 用同一个会话换个做法接着做`;
}

// 组长这一轮还没结束的那次叫醒（没有就 null）
function openWakeId(store: Store, teamId: number): number | null {
	const w = store.db.prepare('select id from team_wakes where team_id = ? and ended_at is null order by id desc limit 1').get(teamId) as { id: number } | undefined;
	return w ? Number(w.id) : null;
}

// 组长一轮里的 audit ok / audit allow 给用户的通知合成一条（C.3、D.3-4）：按叫醒 id 找同一条，往后追加一行
export function mergeLeaderNotice(store: Store, teamId: number, what: 'ok' | 'allow', line: string, at: string): void {
	const wake = openWakeId(store, teamId);
	const key = what === 'ok' ? 'audit_ok_wake' : 'audit_allow_wake';
	const old = wake
		? (store.db.prepare(`select id, body, data from team_messages where team_id = ? and kind = 'notice_user' and json_extract(data, ?) = ? order by id desc limit 1`).get(teamId, `$.${key}`, wake) as { id: number; body: string | null; data: string } | undefined)
		: undefined;
	const lines = [...(old?.body ? old.body.split('\n') : []), line];
	const n = lines.length;
	const plain =
		what === 'ok'
			? `【越界复查】组长看了 ${n} 条越界记录，认为都是正常工作需要（点开看每条和组长的说明）。不用你处理`
			: `【放行】组长放行了 ${n} 条组员被暂停的命令（点开看每条和组长的理由）。不用你处理；不放心可以在“越界记录”里看全文`;
	const data = { card: false, [key]: wake ?? 0, lines: n };
	if (old) {
		store.db.prepare('update team_messages set plain = ?, body = ?, data = ? where id = ?').run(plain, lines.join('\n'), JSON.stringify(data), old.id);
		return;
	}
	insertMessage(store, teamId, { src: 'dispatcher', dst: 'user', kind: 'notice_user', state: 'logged', plain, body: lines.join('\n'), data, created_at: at });
}

// ---------- 越界复查（C.2～C.5） ----------

const REVIEW_ENDED = ['merged', 'accepted', 'cancelled', 'failed', 'rejected'];

const itemWhere = (t: Task): string =>
	t.status === 'merged' || t.status === 'accepted' ? '活已经合进工作组分支' : t.status === 'cancelled' ? '活已经取消' : t.status === 'rejected' ? '活被驳回了' : '活停下了';

// 活结束（合进工作组分支、停下、被取消）时，把它还没复查的组员越界记录合成一条 audit_review 交给组长（不单独叫醒）。
// all = 收尾兜底：不管活现在是什么状态都交（C.5）。返回这次新交的记录条数。
// 写法：中转每次扫描时调一次（不用在每个出口都记得调）
export function queueAuditReviews(store: Store, teamId: number, at: string, all = false): number {
	// 记录都复查完了的复查消息收起来（组长用 audit ok / bad 处理了，或者用户在面板上看过了）；交给组长这一轮还没结束的不动
	store.db
		.prepare(
			`update team_messages set state = 'seen', done_at = coalesce(done_at, ?)
			 where team_id = ? and kind = 'audit_review' and state in ('new', 'delivered')
			 and (wake_id is null or exists (select 1 from team_wakes w where w.id = team_messages.wake_id and w.ended_at is not null))
			 and not exists (select 1 from audit_records a where a.msg_id = team_messages.id and a.state in ('new', 'unreviewed'))`,
		)
		.run(at, teamId);
	const rows = store.db
		.prepare(
			`select a.id, a.task_id from audit_records a
			 where a.team_id = ? and a.role = 'member' and a.action = 'note' and a.state = 'new'
			 and (a.msg_id is null or not exists (select 1 from team_messages m where m.id = a.msg_id and m.kind = 'audit_review' and m.state in ('new', 'delivered')))
			 order by a.id`,
		)
		.all(teamId) as { id: number; task_id: number }[];
	if (!rows.length) return 0;
	const byTask = new Map<number, number[]>();
	for (const r of rows) byTask.set(Number(r.task_id), [...(byTask.get(Number(r.task_id)) ?? []), Number(r.id)]);
	let n = 0;
	for (const [taskId, ids] of byTask) {
		const t = store.getTask(taskId);
		if (!t) continue;
		const waiting = store.db.prepare(`select 1 from audit_records where task_id = ? and state in ('pending', 'waiting') limit 1`).get(taskId);
		const ended = REVIEW_ENDED.includes(t.status) || ((t.status === 'needs_human' || t.status === 'pooled') && !waiting && Boolean(t.base_sha || t.attempts));
		if (!all && !ended) continue;
		const seat = t.member_id ? getMember(store, t.member_id) : null;
		const who = seat ? seatLabel(seat) : '组员';
		// 这件活已经有一条还没看完的复查：并进去
		const open = store.db.prepare(`select id, data from team_messages where team_id = ? and task_id = ? and kind = 'audit_review' and state in ('new', 'delivered') order by id desc limit 1`).get(teamId, taskId) as { id: number; data: string | null } | undefined;
		let msgId: number;
		if (open) {
			let d: { records?: number[] } = {};
			try {
				d = JSON.parse(open.data ?? '{}');
			} catch {
				d = {};
			}
			const merged = [...new Set([...(d.records ?? []), ...ids])];
			store.db.prepare('update team_messages set data = ?, plain = ? where id = ?').run(JSON.stringify({ ...d, records: merged }), reviewPlain(who, t, merged.length), open.id);
			msgId = Number(open.id);
		} else {
			msgId = insertMessage(store, teamId, { src: 'dispatcher', dst: 'leader', kind: 'audit_review', state: 'new', task_id: taskId, data: { records: ids }, plain: reviewPlain(who, t, ids.length), created_at: at });
		}
		const st = store.db.prepare('update audit_records set msg_id = ?, updated_at = ? where id = ?');
		for (const id of ids) st.run(msgId, at, id);
		n += ids.length;
	}
	return n;
}

const reviewPlain = (who: string, t: Task, n: number): string => `【越界复查】${who}做 ${taskLabel(t)} 时有 ${n} 条越界记录（${itemWhere(t)}），看一眼是不是正常工作需要`;

// 本组还没复查的组员越界记录（new / unreviewed）
export function unreviewedCount(store: Store, teamId: number): number {
	return Number((store.db.prepare(`select count(*) as n from audit_records where team_id = ? and role = 'member' and action = 'note' and state in ('new', 'unreviewed')`).get(teamId) as { n: number }).n);
}

// 组结束（finishTeam）：还没复查的改成 unreviewed，给用户一张卡片列全（同一条只出现在一张卡片里）；组被取消时等着的记录关掉
export function finishTeamAudit(store: Store, teamId: number, at: string, cancelled = false): number {
	if (cancelled) {
		store.db.prepare(`update audit_records set state = 'closed', review_note = coalesce(review_note, '工作组结束了，这条命令没让人看'), updated_at = ? where team_id = ? and state in ('pending', 'waiting')`).run(at, teamId);
	}
	const rows = (store.db.prepare(`select * from audit_records where team_id = ? and role = 'member' and action = 'note' and state = 'new' order by id`).all(teamId) as Record<string, unknown>[]).map((r) => getRecord(store, Number(r.id)) as AuditRecord);
	if (!rows.length) return 0;
	store.db.prepare(`update audit_records set state = 'unreviewed', updated_at = ? where team_id = ? and role = 'member' and action = 'note' and state = 'new'`).run(at, teamId);
	// 交给组长的复查消息收起来（组已经结束，不会再叫醒组长）
	store.db.prepare(`update team_messages set state = 'seen', done_at = coalesce(done_at, ?) where team_id = ? and kind = 'audit_review' and state in ('new', 'delivered')`).run(at, teamId);
	const lines = rows.map((r) => auditLine(store, r));
	insertMessage(store, teamId, {
		src: 'dispatcher',
		dst: 'user',
		kind: 'notice_user',
		state: 'logged',
		plain: `【越界复查】工作组结束了，还有 ${rows.length} 条组员的越界记录组长没复查（只记下、没停下过）。点开看每条，看过点“知道了”`,
		body: lines.join('\n'),
		data: { audit_unreviewed: rows.map((r) => r.id), tray: '工作组有越界记录没复查', trayBody: `组长没复查的越界记录还有 ${rows.length} 条；点开面板看` },
		created_at: at,
	});
	return rows.length;
}

// 一条越界记录给人看的一行：活、谁、大白话、核对结果
export function auditLine(store: Store, r: AuditRecord): string {
	const t = store.getTask(r.task_id);
	const seat = r.member_id ? getMember(store, r.member_id) : null;
	const checked = checkedText(r);
	return `A${r.id} ${t ? taskLabel(t) : `#${r.task_id}`}（${seat ? seatLabel(seat) : '组员'}）：${r.plain}${r.repeat > 1 ? `（这一轮出现 ${r.repeat} 次）` : ''}${checked ? `；调度器核对：${checked}` : ''}`;
}

// 交接文档“踩过的坑”后面加的一节（C.5）；没有就返回空串
export function handoffAuditSection(store: Store, teamId: number): string {
	const rows = (store.db.prepare(`select id from audit_records where team_id = ? and role = 'member' and action = 'note' and state in ('new', 'unreviewed') order by id`).all(teamId) as { id: number }[]).map((r) => getRecord(store, Number(r.id)) as AuditRecord);
	if (!rows.length) return '';
	return ['## 调度器补充：没复查的越界记录', '', '下面这些是组员碰了工作区以外的地方（只记下、没停下），组长没来得及复查：', '', ...rows.map((r) => `- ${auditLine(store, r)}`), ''].join('\n');
}

// 组长 assign / cancel 一件停着等放行的活（D.3-7、E 节）：等着的记录关掉（当作没放行），返回要加进返工说明的话（没有就空串）。
// 被“禁止”终止过、还没交给 AI 的（付费生图）同理说一句
export function closeHoldsForReassign(store: Store, t: Task, why: string, at: string): string {
	const waiting = store.db.prepare(`select id, plain from audit_records where task_id = ? and state in ('pending', 'waiting') order by id`).all(t.id) as { id: number; plain: string }[];
	const stopped = store.db.prepare(`select id, plain from audit_records where task_id = ? and action = 'stop' and state = 'done' and delivered_at is null order by id`).all(t.id) as { id: number; plain: string }[];
	if (waiting.length) closeRecord(store, t.id, why, at);
	if (stopped.length) {
		const st = store.db.prepare('update audit_records set delivered_at = ?, updated_at = ? where id = ?');
		for (const r of stopped) st.run(at, at, r.id);
	}
	return [
		...waiting.map((r) => `上一轮因为${r.plain}被暂停、没有被放行，不要再运行同样的命令（A${r.id}）。`),
		...stopped.map((r) => `上一轮因为${r.plain}被调度器终止了，不要再运行同样的命令（A${r.id}）。`),
	].join('\n');
}

// 组长 audit ok 给用户的汇总通知（一轮合成一条）
export const mergeOkNotice = (store: Store, teamId: number, line: string, at: string): void => mergeLeaderNotice(store, teamId, 'ok', line, at);
