// 跑的过程中实时显示 token：各代理的解析器按步报出累计用量，调度器限频写进这一轮的记录，结束时写最终数（2026-11-30）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { addTask } from '../src/actions.ts';
import { createClaudeParser } from '../src/adapters/claude.ts';
import { createCodexParser } from '../src/adapters/codex.ts';
import { createDshParser } from '../src/adapters/dsh.ts';
import type { Adapter, AgentRunResult, Usage } from '../src/adapters/types.ts';
import { addUsage } from '../src/adapters/types.ts';
import type { AuditContext } from '../src/audit.ts';
import type { Config } from '../src/config.ts';
import { Store } from '../src/db.ts';
import { git } from '../src/git.ts';
import { liveUsageWriter, Runner } from '../src/runner.ts';

const GIT = process.env.DISPATCHER_GIT ?? (fs.existsSync('C:\\Program Files\\Git\\cmd\\git.exe') ? 'C:\\Program Files\\Git\\cmd\\git.exe' : 'git');
const audit: AuditContext = { worktree: 'G:\\AgentWork\\wt\\demo-9', sensitive: [], allowedRead: [] };
const U = (tokensIn: number, tokensOut: number, tokensCacheRead = 0, tokensCacheWrite = 0): Usage => ({ tokensIn, tokensOut, tokensCacheRead, tokensCacheWrite });

test('DSH：每个 step_end 报一次到目前为止的累计用量，和最终用量一致', () => {
	const seen: Usage[] = [];
	const p = createDshParser(null, audit, undefined, (u) => seen.push(u));
	p.onEvent({ type: 'status', phase: 'step_start', turn: 1, step: 1 });
	p.onEvent({ type: 'status', phase: 'step_end', turn: 1, step: 1, usage: { inputTokens: 500, outputTokens: 100, cacheReadTokens: 6000, cacheWriteTokens: 10 } });
	p.onEvent({ type: 'status', phase: 'step_end', turn: 1, step: 2, usage: { inputTokens: 300, outputTokens: 50, cacheReadTokens: 7000, cacheWriteTokens: 0 } });
	p.onEvent({ type: 'status', phase: 'step_end', turn: 1, step: 3 }); // 没带 usage 的不报
	assert.deepEqual(seen, [U(500, 100, 6000, 10), U(800, 150, 13000, 10)]);
	// 报出去的是副本：之后再累加不会改到已经报出去的数
	assert.notEqual(seen[1], p.result.usage);
	assert.deepEqual(p.result.usage, seen[1]);
});

test('Claude：同一条回答拆成几段只算一次（同编号取最后一份），result 时报最终数', () => {
	const seen: Usage[] = [];
	const p = createClaudeParser('s', audit, undefined, 0, (u) => seen.push(u));
	const msg = (id: string | undefined, out: number) => ({
		type: 'assistant',
		message: { id, content: [{ type: 'text', text: 'x' }], usage: { input_tokens: 10, output_tokens: out, cache_read_input_tokens: 1000, cache_creation_input_tokens: 5 } },
	});
	p.onEvent(msg('m1', 20));
	p.onEvent(msg('m1', 20)); // 同一条回答的第二段，带同一份用量
	assert.deepEqual(seen.at(-1), U(10, 20, 1000, 5));
	p.onEvent(msg('m2', 30));
	assert.deepEqual(seen.at(-1), U(20, 50, 2000, 10));
	p.onEvent(msg('m2', 35)); // 同编号后来的一份更新了输出数
	assert.deepEqual(seen.at(-1), U(20, 55, 2000, 10));
	p.onEvent(msg(undefined, 7)); // 没有编号：单独算
	assert.deepEqual(seen.at(-1), U(30, 62, 3000, 15));
	p.onEvent({ type: 'result', subtype: 'success', is_error: false, result: 'ok', usage: { input_tokens: 31, output_tokens: 64, cache_read_input_tokens: 3001, cache_creation_input_tokens: 16 } });
	assert.deepEqual(seen.at(-1), U(31, 64, 3001, 16));
	assert.deepEqual(p.finish({ exitCode: 0, stopReason: null, spawnError: null, stderrTail: '' }).usage, U(31, 64, 3001, 16));
});

test('Claude：没传 onUsage 时 assistant 事件照常审计，不受影响', () => {
	const p = createClaudeParser('s', audit);
	const r = p.onEvent({ type: 'assistant', message: { id: 'm', usage: { input_tokens: 1 }, content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'C:\\Windows\\win.ini' } }] } });
	assert.equal(r, undefined);
	assert.deepEqual(p.result.usage, U(0, 0));
});

test('Codex：turn.completed 时报累计用量（扣掉缓存后的输入）', () => {
	const seen: Usage[] = [];
	const p = createCodexParser(null, audit, undefined, (u) => seen.push(u));
	p.onEvent({ type: 'turn.completed', usage: { input_tokens: 29025, cached_input_tokens: 26752, output_tokens: 70, reasoning_output_tokens: 5 } });
	assert.deepEqual(seen, [U(2273, 75, 26752, 0)]);
});

test('addUsage 四项分别相加', () => {
	assert.deepEqual(addUsage(U(1, 2, 3, 4), U(10, 20, 30, 40)), U(11, 22, 33, 44));
});

function tmpStore() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatcher-usage-'));
	return { root, store: new Store(path.join(root, 'dispatcher.db')) };
}

test('数据库：跑的过程中能更新用量；这一轮结束后不再被改', () => {
	const { store } = tmpStore();
	const taskId = store.createTask({ project: 'p', title: 't', spec: 's', allow: [], readonly: [], agent: 'dsh', maxAttempts: 2 });
	const a = store.addAttempt(taskId, 1, 'dsh', 'log', false);
	store.updateAttemptUsage(a, U(100, 20, 3000, 1));
	let row = store.attemptsFor(taskId)[0];
	assert.deepEqual([row.tokens_in, row.tokens_out, row.tokens_cache_read], [100, 20, 3000]);
	store.finishAttempt(a, { outcome: 'completed', tokensIn: 150, tokensOut: 30, tokensCacheRead: 4000, tokensCacheWrite: 2, finalText: '' });
	store.updateAttemptUsage(a, U(1, 1, 1, 1)); // 迟到的一次写入不能盖掉最终数
	row = store.attemptsFor(taskId)[0];
	assert.deepEqual([row.tokens_in, row.tokens_out, row.tokens_cache_read], [150, 30, 4000]);
});

test('限频写入：2 秒内只写第一次；数据库出错只跳过，不抛出', () => {
	const writes: Usage[] = [];
	let now = 0;
	const fakeStore = { updateAttemptUsage: (_id: number, u: Usage) => writes.push(u) } as unknown as Store;
	const w = liveUsageWriter(fakeStore, 1, 2000, () => now);
	w(U(1, 0));
	now = 1999;
	w(U(2, 0));
	now = 2000;
	w(U(3, 0));
	assert.deepEqual(writes.map((u) => u.tokensIn), [1, 3]);
	const broken = { updateAttemptUsage: () => { throw new Error('database is locked'); } } as unknown as Store;
	assert.doesNotThrow(() => liveUsageWriter(broken, 1)(U(1, 1)));
});

test('调度器：跑的过程中面板能读到非 0 的用量，结束后是最终数', async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatcher-usage-run-'));
	const repo = path.join(root, 'repo');
	fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
	fs.writeFileSync(path.join(repo, 'src', 'a.js'), 'export const a = 1;\n');
	await git(GIT, repo, ['init', '-b', 'main']);
	await git(GIT, repo, ['add', '-A']);
	await git(GIT, repo, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'init']);
	await git(GIT, repo, ['config', 'user.name', 'tester']);
	await git(GIT, repo, ['config', 'user.email', 'tester@example.com']);
	const cfg: Config = {
		workRoot: path.join(root, 'work'),
		git: GIT,
		dashboard: { host: '127.0.0.1', port: 0 },
		agents: { dsh: { install: '', concurrency: 1, maxAttempts: 1, timeoutMinutes: 1, keyFile: 'secrets\\deepseek.key', dailyTokenBudget: 1e9 } },
		projects: { p: { repo, baseBranch: 'main', gates: [{ name: '守卫', cmd: 'node -e "process.exit(0)"', timeoutMinutes: 1 }] } },
		review: { enabled: false, agent: 'claude', fallback: true, scope: 'dsh', maxFixRounds: 1 },
	};
	fs.mkdirSync(cfg.workRoot, { recursive: true });
	const store = new Store(path.join(cfg.workRoot, 'dispatcher.db'));
	const id = addTask(cfg, store, { project: 'p', title: '改 a', spec: 's', agent: 'dsh' });
	const midRun: number[][] = [];
	const adapter: Adapter = {
		name: 'dsh',
		async run(i): Promise<AgentRunResult> {
			assert.ok(i.onUsage, '调度器要给代理传 onUsage');
			i.onUsage(U(1234, 56, 7890, 0));
			const a = store.attemptsFor(i.taskId)[0];
			midRun.push([a.tokens_in, a.tokens_out, a.tokens_cache_read]);
			fs.writeFileSync(path.join(i.worktree, 'src', 'a.js'), 'export const a = 2;\n');
			return { outcome: 'completed', errorCode: null, errorMessage: null, sessionId: 's', finalText: '完成', usage: U(2000, 100, 9000, 0), violations: [], exitCode: 0 };
		},
	};
	await new Runner({ cfg, store, adapters: { dsh: adapter }, log: () => {} }).drain();
	assert.deepEqual(midRun, [[1234, 56, 7890]]);
	const a = store.attemptsFor(id)[0];
	assert.deepEqual([a.tokens_in, a.tokens_out, a.tokens_cache_read], [2000, 100, 9000]);
	assert.equal(store.getTask(id)!.status, 'passed');
});
