// 11-30 用户反馈的三处面板问题：登录后仍显示“命令行未登录”、额度里加 API 额度、“暂停派发”通知每次刷新都弹
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { makeAgentReloader } from '../src/agents.ts';
import type { Adapter } from '../src/adapters/types.ts';
import type { Config } from '../src/config.ts';
import { Store } from '../src/db.ts';
import { creditCycleStart, creditState, ledgerSpentSince } from '../src/quota.ts';
import { applySettings, publicConfig, startServer } from '../src/server.ts';

const fakeAdapter = (name: string): Adapter => ({ name, run: async () => { throw new Error('不会跑'); } });

test('代理重查：启动时装一次；之后只有状态变了才换代理、写日志（登录后不用重启就能用上 Claude）', () => {
	let loggedIn = false;
	const build = () => ({
		adapters: { dsh: fakeAdapter('dsh'), ...(loggedIn ? { claude: fakeAdapter('claude') } : {}) },
		allowedRead: [],
		skipped: loggedIn ? [] : ['claude（命令行未登录）'],
	});
	const runner = { opts: { adapters: {} as Record<string, Adapter>, allowedRead: [] as string[] } };
	const logs: string[] = [];
	const r = makeAgentReloader({} as Config, runner, (m) => logs.push(m), build);
	r.reload();
	assert.deepEqual(r.status(), { available: ['dsh'], skipped: ['claude（命令行未登录）'] });
	assert.equal(logs.length, 1);
	// 没变化：不换、不写日志
	const before = runner.opts.adapters;
	r.reload(true);
	assert.equal(logs.length, 1);
	assert.equal(runner.opts.adapters, before);
	// 用户登录了：定时刷新时换上 Claude
	loggedIn = true;
	r.reload(true);
	assert.deepEqual(r.status(), { available: ['dsh', 'claude'], skipped: [] });
	assert.ok(runner.opts.adapters.claude);
	assert.equal(logs.length, 2);
	assert.match(logs[1], /可用代理：dsh → claude/);
	// 不带 true（保存设置时）：总是重装
	r.reload();
	assert.equal(logs.length, 3);
});

test('API 额度一期的开始：到了几号就是本月，没到就是上个月；超过 28 按 28', () => {
	const at = (s: string) => new Date(s);
	assert.equal(creditCycleStart(16, at('2026-11-30T12:00:00')).getTime(), at('2026-11-16T00:00:00').getTime());
	assert.equal(creditCycleStart(16, at('2026-11-15T23:59:00')).getTime(), at('2026-10-16T00:00:00').getTime());
	assert.equal(creditCycleStart(16, at('2026-11-16T00:00:00')).getTime(), at('2026-11-16T00:00:00').getTime());
	assert.equal(creditCycleStart(16, at('2027-01-03T08:00:00')).getTime(), at('2026-12-16T00:00:00').getTime());
	assert.equal(creditCycleStart(31, at('2026-11-30T12:00:00')).getTime(), at('2026-11-28T00:00:00').getTime());
});

test('别的程序的花费账本：只算起点以后的，坏行、负数跳过，文件不在算 0', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatcher-ledger-'));
	const f = path.join(dir, 'costs.jsonl');
	fs.writeFileSync(
		f,
		[
			JSON.stringify({ ts: '2026-11-10T00:00:00Z', usd: 50 }),
			JSON.stringify({ ts: '2026-11-20T00:00:00Z', usd: 1.25 }),
			'{"ts": "2026-11-21T00:00:00Z", "usd": 0.5',
			JSON.stringify({ ts: '2026-11-22T00:00:00Z', usd: -3 }),
			JSON.stringify({ ts: 'not a date', usd: 9 }),
			JSON.stringify({ ts: '2026-11-23T00:00:00Z', usd: 0.75 }),
			'',
		].join('\n'),
	);
	assert.equal(ledgerSpentSince([f, path.join(dir, '没有这个文件.jsonl')], new Date('2026-11-16T00:00:00Z')), 2);
});

function creditSetup() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatcher-credit-'));
	const ledger = path.join(root, 'costs.jsonl');
	const cfg: Config = {
		workRoot: root,
		git: 'git',
		dashboard: { host: '127.0.0.1', port: 0 },
		agents: {
			dsh: { install: '', concurrency: 1, maxAttempts: 1, timeoutMinutes: 1, keyFile: 'k', dailyTokenBudget: 1 },
			'claude-api': { enabled: true, python: 'x', concurrency: 1, maxAttempts: 1, timeoutMinutes: 1, creditLedgers: [ledger] },
		},
		projects: {},
	};
	const store = new Store(path.join(root, 'db.sqlite'));
	// 调度器花费：本期之前 5 美元（不算）、本期 2 美元
	const add = (startedAt: string, usd: number) => {
		const id = store.createTask({ project: 'p', title: 't', spec: 's', allow: [], readonly: [], agent: 'claude-api', maxAttempts: 1 });
		const a = store.addAttempt(id, 1, 'claude-api', 'log', true);
		store.finishAttempt(a, { outcome: 'completed', tokensIn: 0, tokensOut: 0, tokensCacheRead: 0, finalText: '', costUsd: usd });
		store.db.prepare('update attempts set started_at = ? where id = ?').run(startedAt, a);
	};
	add('2026-11-10T00:00:00.000Z', 5);
	add('2026-11-25T00:00:00.000Z', 2);
	fs.writeFileSync(ledger, `${JSON.stringify({ ts: '2026-11-24T00:00:00Z', usd: 3 })}\n${JSON.stringify({ ts: '2026-11-29T00:00:00Z', usd: 1 })}\n`);
	return { cfg, store };
}

test('API 额度估算：没校准 = 每期总额 − 本期调度器 − 本期账本；校准后从填的余额往下减；校准早于本期开始就不用', () => {
	const { cfg, store } = creditSetup();
	const now = new Date('2026-11-30T12:00:00');
	let s = creditState(cfg, store, now);
	assert.equal(s.calibrated, null);
	assert.equal(s.base, 100);
	assert.equal(s.spentDispatcher, 2);
	assert.equal(s.spentOther, 4);
	assert.equal(s.remaining, 94);
	// 11-27 在 Console 看到 80 美元：之后调度器 0（那 2 美元是 11-25 花的，已经含在 80 里）、账本 1
	cfg.agents['claude-api']!.creditBalanceUsd = 80;
	cfg.agents['claude-api']!.creditBalanceAt = new Date('2026-11-27T00:00:00Z').toISOString();
	s = creditState(cfg, store, now);
	assert.deepEqual(s.calibrated, { usd: 80, at: '2026-11-27T00:00:00.000Z' });
	assert.equal(s.spentDispatcher, 0);
	assert.equal(s.spentOther, 1);
	assert.equal(s.remaining, 79);
	// 下一期（12-16 以后）：上一期的校准作废，回到每期总额
	s = creditState(cfg, store, new Date('2026-12-20T12:00:00'));
	assert.equal(s.calibrated, null);
	assert.equal(s.remaining, 100);
	// 花超了显示 0，不显示负数
	cfg.agents['claude-api']!.creditBalanceUsd = 0.5;
	assert.equal(creditState(cfg, store, now).remaining, 0);
});

test('设置：填 Console 余额会记下时间，数字不变不改时间，清空 = 不校准；范围不对报错', () => {
	const { cfg } = creditSetup();
	applySettings(cfg, { agents: { 'claude-api': { creditBalanceUsd: 80.8, monthlyCreditUsd: 100, creditCycleDay: 16, dailyMaxUsd: 10, maxUsdPerRun: 3 } } });
	const c = cfg.agents['claude-api']!;
	assert.equal(c.creditBalanceUsd, 80.8);
	assert.ok(c.creditBalanceAt);
	const at = c.creditBalanceAt;
	c.creditBalanceAt = '2026-11-01T00:00:00.000Z';
	applySettings(cfg, { agents: { 'claude-api': { creditBalanceUsd: 80.8 } } });
	assert.equal(c.creditBalanceAt, '2026-11-01T00:00:00.000Z', '数字没变就不改时间');
	applySettings(cfg, { agents: { 'claude-api': { creditBalanceUsd: 70 } } });
	assert.notEqual(c.creditBalanceAt, '2026-11-01T00:00:00.000Z');
	assert.ok(at);
	applySettings(cfg, { agents: { 'claude-api': { creditBalanceUsd: null } } });
	assert.equal(c.creditBalanceUsd, null);
	assert.equal(c.creditBalanceAt, null);
	assert.throws(() => applySettings(cfg, { agents: { 'claude-api': { creditCycleDay: 31 } } }), /1～28|1~28|28/);
	assert.throws(() => applySettings(cfg, { agents: { 'claude-api': { dailyMaxUsd: 0 } } }), /每天最多花费/);
	assert.equal(publicConfig(cfg).agents['claude-api']?.monthlyCreditUsd, 100);
});

test('面板状态接口带 API 额度（没配 Claude（API）就是 null）', async (t) => {
	const { cfg, store } = creditSetup();
	process.env.DISPATCHER_CONFIG = path.join(cfg.workRoot, 'cfg.json');
	const server = await startServer({ cfg, store, token: 'tk', startedAt: new Date().toISOString(), agentStatus: () => ({ available: ['dsh', 'claude-api'], skipped: [] }) }, 0);
	t.after(() => server.close());
	const port = (server.address() as { port: number }).port;
	const get = () =>
		new Promise<any>((resolve, reject) => {
			http.get({ host: '127.0.0.1', port, path: '/api/state', headers: { host: `127.0.0.1:${port}`, 'x-dispatcher-token': 'tk' } }, (res) => {
				let s = '';
				res.on('data', (c) => (s += c));
				res.on('end', () => resolve(JSON.parse(s)));
			}).on('error', reject);
		});
	const st = await get();
	assert.ok(st.apiCredit && typeof st.apiCredit === 'object', '状态接口要带 apiCredit');
	assert.equal(st.apiCredit.enabled, true);
	assert.equal(st.apiCredit.available, true);
	assert.equal(typeof st.apiCredit.remaining, 'number');
	assert.equal(st.apiCredit.dailyMaxUsd, 10);
	delete cfg.agents['claude-api'];
	assert.equal((await get()).apiCredit, null);
});

test('托盘通知：同一类暂停原因只提示一次，文字变了不再弹；恢复后再暂停才再弹', { skip: process.platform !== 'win32' }, () => {
	// 把托盘脚本里的两个判断函数单独拿出来，喂一串面板状态，数会弹几条
	const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'ui', 'tray.ps1'), 'utf8');
	const grab = (name: string) => {
		const m = src.match(new RegExp(`function ${name}\\(\\$a\\) \\{[\\s\\S]*?\\n\\}`));
		assert.ok(m, `找不到 ${name}`);
		return m[0];
	};
	const loop = src.match(/\t\tforeach \(\$a in \$s\.agents\) \{[\s\S]*?\n\t\t\}/);
	assert.ok(loop, '找不到托盘里按代理判断通知的循环');
	const block = (pct: number) => `每周额度只剩 ${pct}%（已到为你保留的 15%），12/2 17:59 重置前不自动派发`;
	const states = [block(7), block(7), block(6), block(5), null, block(9)].map((b) => ({ agents: [{ name: 'claude', enabled: true, available: true, block: b, pause: null }] }));
	const script = `$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
${grab('Agent-Down')}
${grab('Agent-DownKind')}
$AGENT_NAME = @{ claude = 'Claude' }
$script:down = @{}
$script:first = $true
$n = @{ agentDown = $true }
$all = '${JSON.stringify(states).replace(/'/g, "''")}' | ConvertFrom-Json
foreach ($s in $all) {
	$msgs = New-Object System.Collections.ArrayList
	$warn = $false
${loop[0]}
	foreach ($m in $msgs) { Write-Output "NOTE:$m" }
	$script:first = $false
}`;
	const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dispatcher-tray-')), 't.ps1');
	fs.writeFileSync(file, `\uFEFF${script}`, 'utf8');
	const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], { encoding: 'utf8' });
	assert.equal(r.status, 0, r.stderr);
	const notes = r.stdout.split(/\r?\n/).filter((l) => l.startsWith('NOTE:'));
	// 第 1 次是启动（不弹）；7% → 6% → 5% 不弹；恢复弹一次；再暂停弹一次
	assert.deepEqual(
		notes.map((l) => l.replace(/：.*/, '')),
		['NOTE:Claude 恢复可用', 'NOTE:Claude 暂停派发'],
	);
});

// 第 4 步：面板有“工作组”页（标签按钮、renderTeam 画页面）、帮助里有“工作组模式”一节、首页不再带口令
test('面板静态检查（第 4 步）：工作组标签、renderTeam、帮助里的工作组模式一节', () => {
	const ui = path.join(import.meta.dirname, '..', 'ui');
	const index = fs.readFileSync(path.join(ui, 'index.html'), 'utf8');
	const app = fs.readFileSync(path.join(ui, 'app.js'), 'utf8');
	const help = fs.readFileSync(path.join(ui, 'help.html'), 'utf8');
	assert.match(index, /data-tab="team"/, 'index.html 有工作组标签');
	assert.match(index, /id="tab-team"/, 'index.html 有工作组页');
	assert.match(index, /id="showTeamTasks"/, '主看板有“显示工作组的活”');
	assert.doesNotMatch(index, /dispatcher-token/, '首页不再带口令（S9）');
	assert.match(app, /function renderTeam\(/, 'app.js 有 renderTeam');
	assert.match(app, /if \(tab === 'team'\) renderTeam\(\)/, '切到工作组页时画它');
	assert.match(help, /id="h-team"/, 'help.html 有工作组模式一节');
	assert.match(help, /<h2>工作组模式<\/h2>/);
	assert.match(help, /版本号/);
});
