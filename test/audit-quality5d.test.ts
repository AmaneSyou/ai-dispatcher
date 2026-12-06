// 第 5d 步挑错（测试质量 4、10、11、14）补的测试：各家适配器真的按“联网查资料”开关生成参数 / 补丁 / 设置，
// 两个子代理监视器按身份贴动作，放行后那一轮没改文件不算失败，事后核对真的被写过的文件。不跑任何 AI
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { claudeArgs } from '../src/adapters/claude.ts';
import { createCodexParser } from '../src/adapters/codex.ts';
import { PATCHED_IDS, WORKER_PATCH, workerPatch } from '../src/adapters/dsh.ts';
import { geminiSettings } from '../src/adapters/gemini.ts';
import { CodexSubagentWatcher, SubagentWatcher, zstdAvailable } from '../src/adapters/subagents.ts';
import type { AuditRecord } from '../src/audit-records.ts';
import { recordsOfTask } from '../src/audit-records.ts';
import type { AuditContext, AuditVerdict } from '../src/audit.ts';
import { Runner } from '../src/runner.ts';
import { auditingFake, setupEnv } from './team-helpers.ts';

const cfg = { enabled: true, concurrency: 1, maxAttempts: 1, timeoutMinutes: 1 };
const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

test('测试质量 4：Claude 开了联网 → --tools 和 --allowedTools 都多出 WebSearch、WebFetch；关着时参数一字不差', () => {
	const plain = claudeArgs(cfg, 'sid', false, ['node --test']);
	assert.deepEqual(claudeArgs(cfg, 'sid', false, ['node --test'], 0, { web: false }), plain, '关着时和以前一样');
	assert.ok(!plain.some((a) => /WebSearch|WebFetch/.test(a)));
	const on = claudeArgs(cfg, 'sid', false, ['node --test'], 0, { web: true });
	assert.deepEqual(after(on, '--tools').split(',').slice(-2), ['WebSearch', 'WebFetch']);
	const allowed = on.slice(on.indexOf('--allowedTools') + 1);
	assert.ok(allowed.includes('WebSearch') && allowed.includes('WebFetch'));
});

test('测试质量 4：DeepSeek 开了联网 → 这个任务自己的补丁里不再关 tool-web（子代理版也一样）；共用补丁和 PATCHED_IDS 不变', () => {
	assert.match(workerPatch(), /- id: tool-web\n {2}disabled: true/);
	assert.ok(!/tool-web/.test(workerPatch(undefined, 0, true)), '开了联网不输出关 tool-web 那段');
	assert.ok(!/tool-web/.test(workerPatch(undefined, 3, true)));
	assert.match(workerPatch(undefined, 3, false), /- id: tool-web\n {2}disabled: true/);
	// 别的安全项照旧关着
	for (const id of ['tool-subagent', 'tool-subagent-fork', 'tool-workflow']) assert.match(workerPatch(undefined, 0, true), new RegExp(`- id: ${id}\\n {2}disabled: true`));
	// 共用补丁（PATCHED_IDS 的核对查的是它）照旧全关
	for (const id of PATCHED_IDS) assert.match(WORKER_PATCH, new RegExp(`- id: ${id}\\n {2}disabled: true`));
});

test('测试质量 4：Gemini / agy 开了联网 → allow 有 read_url(*)、deny 没有；关着时 deny 有', () => {
	const a: AuditContext = { worktree: 'G:\\wt', sensitive: [], allowedRead: [] };
	const off = geminiSettings(['node --test'], a).permissions;
	assert.ok(off.deny.includes('read_url(*)'));
	assert.ok(!off.allow.includes('read_url(*)'));
	const on = geminiSettings(['node --test'], a, { net: true }).permissions;
	assert.ok(on.allow.includes('read_url(*)'));
	assert.ok(!on.deny.includes('read_url(*)'));
	assert.ok(on.deny.includes('execute_url(*)') && on.deny.includes('mcp(*)'), '别的照旧拒');
});

test('测试质量 4：Codex 的 web_search 事件——开了联网只记一条 info（不进记录表），关着记 codex_web_search 提醒', () => {
	const a: AuditContext = { worktree: 'G:\\wt', sensitive: [], allowedRead: [], role: 'task' };
	const ev = { type: 'item.completed', item: { id: 'w1', type: 'web_search', query: 'dayjs' } };
	const seen: AuditVerdict[] = [];
	const on = createCodexParser(null, a, (v) => seen.push(v), undefined, true);
	assert.equal(on.onEvent(ev), undefined);
	assert.deepEqual(seen.map((v) => [v.rule, v.level]), [['net_tool', 'ok']]);
	seen.length = 0;
	const off = createCodexParser(null, a, (v) => seen.push(v), undefined, false);
	assert.equal(off.onEvent(ev), undefined, '只提醒，不结束');
	assert.deepEqual(seen.map((v) => [v.rule, v.level]), [['codex_web_search', 'warn']]);
});

// DeepSeek 子代理会话文件（格式同 subagents.test.ts）
function sessionText(id: string, parent: string, createdAt: number, calls: [string, object][]): string {
	const recs: object[] = [{ type: 'session', version: 4, id, createdAt, cwd: 'G:\\wt', parentSession: parent, origin: 'subagent', delegationDepth: 1 }];
	calls.forEach(([name, args], i) => recs.push({ type: 'tool/call', seq: 10 + i, data: { turn: 1, step: i + 1, callId: `call_${i}`, name, arguments: JSON.stringify(args) } }));
	return `${recs.map((r) => JSON.stringify(r)).join('\n')}\n`;
}

test('测试质量 10：DeepSeek 子代理监视器按身份贴动作——组员越界只提醒不结束，高危结束、等组长', { skip: !zstdAvailable }, () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatcher-sub5d-'));
	const dir = path.join(home, 'sessions', '--G-wt--');
	const write = (id: string, text: string) => {
		fs.mkdirSync(path.join(dir, id), { recursive: true });
		fs.writeFileSync(path.join(dir, id, 'session.v4.jsonl.zstd'), (zlib as any).zstdCompressSync(Buffer.from(text)));
	};
	try {
		const since = Date.now();
		const got: AuditVerdict[] = [];
		const w = new SubagentWatcher({ home, since, audit: { worktree: 'G:\\wt', sensitive: [], allowedRead: [], role: 'member' }, onViolation: (v) => got.push(v) });
		w.mainSessionId = 'main-1';
		write('sub-a', sessionText('sub-a', 'main-1', since + 10, [['write', { file_path: 'G:\\outside.txt', content: 'x' }]]));
		assert.equal(w.scan(), null, '越界不结束');
		assert.equal(got[0].action, 'note');
		write('sub-b', sessionText('sub-b', 'main-1', since + 20, [['pwsh', { command: 'git push origin main' }]]));
		const stop = w.scan();
		assert.equal(stop?.action, 'hold', '高危结束这一轮、等放行');
		assert.equal(stop?.waitFor, 'leader');
	} finally {
		fs.rmSync(home, { recursive: true, force: true });
	}
});

function codexRollout(id: string, parent: string | null, calls: [string, string, string][]): string {
	const lines: object[] = [{ timestamp: '2026-10-28T10:10:25Z', type: 'session_meta', payload: { id, cwd: 'G:/wt', originator: 'codex_exec', source: parent ? { subagent: { thread_spawn: { parent_thread_id: parent, depth: 1, agent_path: '/root/agent_a' } } } : 'exec' } }];
	calls.forEach(([type, name, body], i) => lines.push({ type: 'response_item', payload: type === 'custom_tool_call' ? { type, name, input: body, call_id: `c${i}` } : { type, name, arguments: body, call_id: `c${i}` } }));
	return `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`;
}

test('测试质量 10：Codex 子代理监视器按身份贴动作——组员越界只提醒、超过数量只提醒（越界类），高危结束、等组长', () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatcher-codexsub5d-'));
	try {
		const since = Date.now();
		const d = new Date(since);
		const dir = path.join(home, '.codex', 'sessions', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
		fs.mkdirSync(dir, { recursive: true });
		const put = (name: string, text: string) => fs.writeFileSync(path.join(dir, `rollout-${name}.jsonl`), text);
		const got: AuditVerdict[] = [];
		const w = new CodexSubagentWatcher({ home, since, max: 1, audit: { worktree: 'G:/wt', sensitive: [], allowedRead: [], role: 'member' }, mainThreadId: () => 'main-1', onViolation: (v) => got.push(v) });
		put('a', codexRollout('child-a', 'main-1', [['custom_tool_call', 'apply_patch', '*** Begin Patch\n*** Add File: G:/outside.txt\n+hi\n*** End Patch']]));
		assert.equal(w.scan(), null, '越界不结束');
		assert.equal(got.at(-1)?.action, 'note');
		put('b', codexRollout('child-b', 'main-1', []));
		assert.equal(w.scan(), null, '超过数量只提醒、不结束');
		const over = got.find((v) => v.rule === 'subagent_over');
		assert.equal(over?.action, 'note');
		put('c', codexRollout('child-c', 'main-1', [['function_call', 'exec_command', JSON.stringify({ cmd: 'git push origin main', workdir: 'G:/wt' })]]));
		const stop = w.scan();
		assert.equal(stop?.action, 'hold');
		assert.equal(stop?.waitFor, 'leader');
	} finally {
		fs.rmSync(home, { recursive: true, force: true });
	}
});

const GOOD = 'export const add = (a, b) => a + b;\n';
const fix = (i: { worktree: string }) => fs.writeFileSync(path.join(i.worktree, 'src', 'add.js'), GOOD);
const push = { tool: 'shell', input: { command: 'git push origin main' } };

test('测试质量 11（E14）：放行后那一轮只说“推好了”、没改文件，不算“没有新改动”失败', async () => {
	const e = await setupEnv();
	// 第 1 轮把改动自己提交了（像 git commit 被放行前它已经做了一半），这样放行后那一轮和开工时比确实“没有新改动”
	const commit = (i: { worktree: string }) => {
		fix(i);
		execFileSync('git', ['add', '-A'], { cwd: i.worktree });
		execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'x'], { cwd: i.worktree });
	};
	const fake = auditingFake([{ before: commit, calls: [push] }, { result: { finalText: '推好了' } }]);
	const id = e.store.createTask({ project: 'p', title: '实现 add', spec: '让测试通过', allow: ['src/**'], readonly: ['test/**'], agent: 'dsh', maxAttempts: 2 });
	const runner = new Runner({ cfg: e.cfg, store: e.store, adapters: { dsh: fake }, log: () => {}, team: false });
	await runner.drain();
	const h = recordsOfTask(e.store, id).find((r) => r.action === 'hold') as AuditRecord;
	assert.equal(e.store.getTask(id)!.status, 'needs_human');
	runner.auditAllow(h.id, '可以推');
	await runner.drain();
	const t = e.store.getTask(id)!;
	assert.equal(fake.prompts.length, 2);
	assert.ok(['passed', 'merged', 'reviewing'].includes(t.status), `${t.status}：${t.reason ?? ''}`);
	assert.doesNotMatch(t.reason ?? '', /没有新改动/);
});

test('测试质量 14：事后核对——这一轮真的写了工作区外的那个文件 → 核对出“这一轮里改过”', async () => {
	const e = await setupEnv();
	const outside = path.join(e.root, '外面', 'y.txt');
	const fake = auditingFake([
		{
			before: (i) => {
				fix(i);
				fs.mkdirSync(path.dirname(outside), { recursive: true });
				fs.writeFileSync(outside, 'x');
			},
			calls: [{ tool: 'write', input: { file_path: outside, content: 'x' } }],
		},
	]);
	const id = e.store.createTask({ project: 'p', title: '实现 add', spec: '让测试通过', allow: ['src/**'], readonly: ['test/**'], agent: 'dsh', maxAttempts: 2 });
	const runner = new Runner({ cfg: e.cfg, store: e.store, adapters: { dsh: fake }, log: () => {}, team: false });
	await runner.drain();
	const rec = recordsOfTask(e.store, id).find((r) => r.action === 'note')!;
	assert.deepEqual(JSON.parse(rec.checked!).map((c: { changed: boolean | null }) => c.changed), [true]);
});

test('面板体验 1/4/5/9/10/11/13：删除类单独的大白话和核对说法、文件类工具拆出路径、普通任务等放行单独计数、越界记录里等放行的不放按钮、已停用的标出来', async () => {
	const { addRecord, checkedText, getRecord } = await import('../src/audit-records.ts');
	const { auditBrief, callOf, recordView } = await import('../src/audit-view.ts');
	const { loadUi } = await import('./team-ui-helpers.ts');
	const { CAPS } = await import('../src/caps.ts');
	const e = await setupEnv();
	const id = e.store.createTask({ project: 'p', title: '实现 add', spec: 's', allow: ['src/**'], readonly: [], agent: 'dsh', maxAttempts: 2 });
	const a = e.store.addAttempt(id, 1, 'dsh', 'x.ndjson', false);
	const base = { taskId: id, attemptId: a, teamId: null, memberId: null, role: 'task' as const, agent: 'dsh' };
	const at = new Date().toISOString();
	// 面板 5：删除命令碰到工作区以外——大白话单独写；路径不存在时说“可能已经被删掉”
	const del = addRecord(e.store, base, 'shell', { level: 'block', rule: 'outside_write', tier: 'low', reason: 'x', action: 'note', detail: 'Remove-Item ..\\old -Recurse', key: 'd' }, at);
	const dr = getRecord(e.store, del.id)!;
	assert.equal(dr.plain, '删除或移动工作区以外的东西');
	assert.match(checkedText({ ...dr, checked: JSON.stringify([{ path: 'G:\\wt\\old', changed: false, missing: true }]) }), /可能已经被删掉/);
	const wr = addRecord(e.store, base, 'shell', { level: 'block', rule: 'outside_write', tier: 'low', reason: 'x', action: 'note', detail: 'echo 1 > D:\\外面\\a.txt', key: 'w' }, at);
	assert.equal(getRecord(e.store, wr.id)!.plain, '写到工作区以外的地方');
	assert.match(checkedText({ ...getRecord(e.store, wr.id)!, checked: JSON.stringify([{ path: 'D:\\外面\\a.txt', changed: false, missing: true }]) }), /没写成/);
	// 面板 10：文件类工具的原文拆出工具名和路径；命令不拆
	assert.deepEqual(callOf('read {"file_path":"C:\\\\k\\\\key.txt"}'), { tool: 'read', file: 'C:\\k\\key.txt' });
	assert.equal(callOf('git push origin main'), null);
	// 面板 1：普通任务等放行单独计数（工作组的不算进红按钮）
	const h = addRecord(e.store, base, 'shell', { level: 'block', rule: 'git', tier: 'leader', reason: 'x', action: 'hold', waitFor: 'user', detail: 'git push', key: 'g' }, at);
	e.store.db.prepare(`update audit_records set state = 'waiting', wait_for = 'user' where id = ?`).run(h.id);
	e.store.updateTask(id, { status: 'needs_human' });
	const brief = auditBrief(e.store);
	assert.equal(brief.waitingTasks, 1);
	assert.equal(brief.waitingUser, 1);
	assert.deepEqual(brief.byTask.get(id)!.alertWhy, ['delete']);
	// 面板 7：git 的“为什么”不再说“只有调度器自己能做”
	const v = recordView(e.store, getRecord(e.store, h.id)!);
	assert.doesNotMatch(v.why, /只有调度器自己能做/);
	assert.match(v.why, /放行后它会真的推送/);
	// 面板 4、13（假 DOM）：越界记录里等放行的条目不放按钮；停用的那家标出来
	const { ui } = loadUi({ when: (s: string) => String(s), state: { caps: CAPS, localTools: [], agents: [{ name: 'claude', enabled: false }, { name: 'dsh', enabled: true }] } }, { audit: true });
	const texts = (el: any): string[] => (el && typeof el === 'object' ? [...(el.tag === 'button' ? [el.textContent] : []), ...el.kids.flatMap(texts)] : []);
	const row = ui.auditRow({ ...v, state: 'waiting', waitFor: 'user', fullText: 'git push', marks: [] }, () => {});
	assert.deepEqual(texts(row), [], '没有决定按钮');
	assert.match(row.textContent, /在上面的红框卡片里处理/);
	assert.match(ui.capsWho('web'), /Claude（已停用）/);
	// 12-05 实测后四家两项都能做到；能力表里某家做不到时（这里用假能力表）仍标“开了也没用”，停用的照样标出来
	assert.doesNotMatch(ui.capsWho('web'), /开了也没用/);
	assert.doesNotMatch(ui.capsWho('mcp'), /开了也没用/);
	const { ui: ui2 } = loadUi({ when: (s: string) => String(s), state: { caps: { ...CAPS, dsh: { web: true, mcp: false } }, localTools: [], agents: [{ name: 'claude', enabled: false }] } }, { audit: true });
	assert.match(ui2.capsWho('mcp'), /DeepSeek[^：]*开了也没用/);
	assert.match(ui2.capsWho('mcp'), /Claude（已停用）/);
	// 面板 10、11：文件类工具的卡片写“想用 read 工具碰这个文件”，不写“在第 N 轮”
	const card = ui.auditHoldCard({ ...v, role: 'task', attemptNo: 1, callTool: 'read', callFile: 'C:\\k\\key.txt', fullText: 'read {}', snippet: '', marks: [], fullLen: 7, fullLines: 1, cardTitle: 'x' });
	assert.match(card.textContent, /想用 read 工具碰这个文件/);
	assert.doesNotMatch(card.textContent, /在第 1 轮/);
});
