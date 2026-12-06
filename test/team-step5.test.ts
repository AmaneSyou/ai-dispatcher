// 第 5 步的零碎几项：组长 member add、合并提交本身没改文件时退回不再误报“冲突”（第 3b 步遗留）、托盘通知（静态检查 +
// 在 PowerShell 里真的跑一遍工作组通知那段循环）、第 4 步修正结果第四节的几条（问题卡片标题、去 BOM 写法、logout-all、--reopen）。
// 全部假代理、系统临时目录里新建的 git 仓库，不调用任何真实 AI、不碰真实仓库
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { git } from '../src/git.ts';
import { createTeam } from '../src/team/create.ts';
import { mergeMain, rollbackRelease, tagName } from '../src/team/main-merge.ts';
import { getTeam, membersOf, messagesOf, releasesOf } from '../src/team/store.ts';
import type { Env, TeamFixture } from './team-helpers.ts';
import { beat, GIT, makeTeam, openWindow, runHive, setupEnv } from './team-helpers.ts';
import { fastTeam, leadRunner } from './team-lead-helpers.ts';

const C = ['-c', 'user.name=t', '-c', 'user.email=t@t'];
const write = (dir: string, rel: string, text: string) => {
	fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
	fs.writeFileSync(path.join(dir, rel), text);
};
const sha = (env: Env, ref: string) => git(GIT, env.repo, ['rev-parse', ref]).then((s) => s.trim());
const tagSha = (env: Env, name: string) => git(GIT, env.repo, ['rev-parse', '-q', '--verify', `refs/tags/${name}^{commit}`]).then((s) => s.trim(), () => '');
const ROOT = path.join(import.meta.dirname, '..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

async function teamCommit(env: Env, fx: TeamFixture, files: Record<string, string>, msg: string): Promise<string> {
	const dir = fx.members[0].dir;
	await git(GIT, dir, ['checkout', '--detach', fx.branch]);
	for (const [f, c] of Object.entries(files)) write(dir, f, c);
	await git(GIT, dir, ['add', '-A', '--', ...Object.keys(files)]);
	await git(GIT, dir, [...C, 'commit', '-m', msg]);
	const s = (await git(GIT, dir, ['rev-parse', 'HEAD'])).trim();
	await git(GIT, env.repo, ['update-ref', `refs/heads/${fx.branch}`, s]);
	return s;
}

test('组长 member add：加一个座位（不超过人数上限）；新座位第一次派活时才建隔间；写错 / 超上限被拒', async () => {
	const env = await setupEnv();
	fastTeam(env);
	const { runner } = leadRunner(env, {});
	const hub = runner.team;
	const { teamId } = await createTeam(env.cfg, env.store, { project: 'p', title: '加座位', goal: 'g', leader: { agent: 'dsh' }, members: [{ agent: 'dsh' }] });
	env.store.db.prepare(`update teams set status = 'running', max_members = 2 where id = ?`).run(teamId);
	const lead = membersOf(env.store, teamId).find((m) => m.role === 'leader')!;
	openWindow(env, lead);
	beat(lead);
	let r = await runHive(lead.dir, ['member', 'add', 'dsh:deepseek-chat'], hub);
	assert.equal(r.code, 0, r.out);
	assert.match(r.out, /加了一个新座位/);
	const seats = membersOf(env.store, teamId).filter((m) => m.role === 'member');
	assert.equal(seats.length, 2);
	const added = seats.find((m) => m.idx === 2)!;
	assert.equal(added.agent, 'dsh');
	assert.equal(added.model, 'deepseek-chat');
	assert.equal(added.effort, null);
	assert.ok(!fs.existsSync(added.dir), '隔间等第一次派活时才建');
	assert.ok(messagesOf(env.store, teamId).some((m) => m.kind === 'member' && /加了一个新座位/.test(m.plain)));
	// 超过人数上限（max_members = 2）
	r = await runHive(lead.dir, ['member', 'add', 'dsh'], hub);
	assert.notEqual(r.code, 0, r.out);
	assert.match(r.out, /组员最多 2 个/);
	// 不认识的代理
	env.store.db.prepare('update teams set max_members = 4 where id = ?').run(teamId);
	r = await runHive(lead.dir, ['member', 'add', 'nosuchagent'], hub);
	assert.notEqual(r.code, 0, r.out);
	r = await runHive(lead.dir, ['member', 'add'], hub);
	assert.equal(r.code, 1, r.out);
	assert.equal(membersOf(env.store, teamId).filter((m) => m.role === 'member').length, 2, '写错的一个都没加');
	await runner.stop();
});

test('第 3b 步遗留：合并提交本身没改任何文件时，退回不再误报“冲突”——主干不用动，这一版记成已退回', async () => {
	const env = await setupEnv();
	write(env.repo, 'src/add.js', 'export const add = (a, b) => a + b;\n');
	await git(GIT, env.repo, [...C, 'commit', '-am', '修好 add']);
	const fx = await makeTeam(env, ['dsh']);
	// 工作组分支和主干各自加了一模一样的文件：合并提交相对主干没有任何改动
	await teamCommit(env, fx, { 'src/same.js': 'export const same = 1;\n' }, '组里加 same');
	write(env.repo, 'src/same.js', 'export const same = 1;\n');
	await git(GIT, env.repo, ['add', '-A']);
	await git(GIT, env.repo, [...C, 'commit', '-m', '主干也加了 same']);
	const r1 = await mergeMain(env.cfg, env.store, fx.teamId, { by: 'user', note: '空的一版' });
	assert.ok(r1.ok, r1.text);
	const v1 = r1.release!;
	assert.equal(await sha(env, 'main'), v1.merge_sha);
	assert.equal(await sha(env, `${v1.merge_sha}^{tree}`), await sha(env, `${v1.merge_sha}^1^{tree}`), '合并提交确实没改文件');
	const main1 = await sha(env, 'main');
	const rb = await rollbackRelease(env.cfg, env.store, fx.teamId, { confirm: true });
	assert.notEqual(rb.code, 'CONFLICT', rb.text);
	assert.ok(rb.ok, `${rb.code} ${rb.text}`);
	assert.match(rb.text, /本来就没改文件/);
	assert.equal(await sha(env, 'main'), main1, '主干不用动');
	const rel = releasesOf(env.store, fx.teamId).find((x) => x.n === 1)!;
	assert.equal(rel.state, 'rolled_back');
	assert.equal(rel.revert_sha, null);
	assert.equal(await tagSha(env, tagName(fx.teamId, 1, 'reverted')), '', '没有反向提交，不打 reverted 标签');
	assert.equal(await tagSha(env, tagName(fx.teamId, 1, 'pre-rollback')), '', '保存标签删掉了');
	assert.equal(getTeam(env.store, fx.teamId)!.status, 'paused');
	assert.ok(messagesOf(env.store, fx.teamId).some((m) => m.kind === 'merge_main' && m.data?.empty === true));
	// 再退：没有版本可退
	assert.equal((await rollbackRelease(env.cfg, env.store, fx.teamId, { confirm: true })).code, 'NOTHING');
	// 真的冲突仍然报冲突：（这里不重测，原来的“退回冲突”测试 team-3b-fix-main 照旧覆盖）
});

test('托盘（静态检查 + 真跑一遍工作组通知循环）：合主干 / 预算 / 组完成 / 额度不够各弹一条；第一次只弹调度器这次启动以后的；警告样式看 warn 字段；通知关了不弹；菜单有“让所有面板窗口重新登录”、“打开面板”用 --reopen', () => {
	const src = read('ui/tray.ps1');
	assert.match(src, /\$miLogout = \$menu\.Items\.Add\('让所有面板窗口重新登录'\)/);
	assert.match(src, /'panel', 'logout-all'/);
	assert.match(src, /\$miOpen\.add_Click\(\{ Open-Panel \$true \}\)/, '菜单“打开面板”不管窗口开没开都用一次性网址再开');
	assert.match(src, /\$icon\.add_MouseDoubleClick\(\{ Open-Panel \}\)/, '双击仍然只把窗口放到最前');
	assert.match(src, /if \(\$reopen\) \{ \$args2 \+= '--reopen' \}/);
	const loop = src.match(/\t\tforeach \(\$tn in @\(\$s\.teamNotes[\s\S]*?\n\t\t\}/);
	assert.ok(loop, '找不到托盘里工作组通知的循环');
	const fn = src.match(/\nfunction Note-Time\(\$v\) \{[\s\S]*?\n\}\n/);
	assert.ok(fn, '找不到 Note-Time 函数');
	assert.match(src, /\$script:trayStart = \(Get-Date\)\.ToUniversalTime\(\)/);
	// 第 5 步修正（挑错 正确性 13 / 面板 6）：通知带写入时间 at 和警告标记 warn；
	// 第一次拉到时，调度器这次启动以后、托盘启动前 2 分钟以内写的照样弹（重启恢复时产生的不再被吞），更早的只记不弹
	const ago = (s: number) => new Date(Date.now() - s * 1000).toISOString();
	const states = [
		{
			startedAt: ago(30),
			notify: { team: true },
			teamNotes: [
				{ id: 3, team: 3, title: '工作组合进主干了（#3）', body: '旧的', at: ago(3600), warn: false },
				{ id: 4, team: 3, title: '工作组合主干没成功（#3）', body: '调度器启动以前写的', at: ago(60), warn: true },
				{ id: 5, team: 3, title: '工作组完成了（#3）', body: '重启恢复时写的', at: ago(5), warn: false },
			],
		},
		{ notify: { team: true }, teamNotes: [{ id: 5, team: 1, title: '工作组完成了（#3）', body: 'x', at: ago(5) }, { id: 9, team: 1, title: '工作组预算用完了（#1）', body: '花到 1.00 / 1.00 美元', at: ago(1), warn: true }] },
		{ notify: { team: true }, teamNotes: [{ id: 9, team: 1, title: '工作组预算用完了（#1）', body: 'x', at: ago(1), warn: true }, { id: 12, team: 2, title: '工作组完成了（#2）', body: '完成了', at: ago(1), warn: false }, { id: 13, team: 2, title: '工作组座位额度不够（#2）', body: '1 号额度不够', at: ago(1), warn: true }] },
		{ notify: { team: false }, teamNotes: [{ id: 20, team: 1, title: '工作组合主干没成功（#1）', body: '冲突', at: ago(1), warn: true }] },
		{ notify: { team: true }, teamNotes: [{ id: 20, team: 1, title: '工作组合主干没成功（#1）', body: '冲突', at: ago(1), warn: true }, { id: 21, team: 1, title: '工作组合进主干了（#1）', body: '第 2 版', at: ago(1), warn: false }] },
		{ notify: { team: true } },
	];
	const script = `$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$script:teamMax = 0
$script:first = $true
$script:trayStart = (Get-Date).ToUniversalTime()
${fn![0]}
$all = '${JSON.stringify(states).replace(/'/g, "''")}' | ConvertFrom-Json
foreach ($s in $all) {
	$n = $s.notify
	$msgs = New-Object System.Collections.ArrayList
	$warn = $false
${loop![0]}
	foreach ($m in $msgs) { Write-Output "NOTE:$(($m -split [char]10)[0])|$warn" }
	$script:first = $false
}`;
	const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dispatcher-tray5-')), 't.ps1');
	try {
		fs.writeFileSync(file, `\uFEFF${script}`, 'utf8');
		const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], { encoding: 'utf8' });
		assert.equal(r.status, 0, r.stderr);
		const notes = r.stdout.split(/\r?\n/).filter((l) => l.startsWith('NOTE:'));
		assert.deepEqual(notes, [
			'NOTE:工作组完成了（#3）|False',
			'NOTE:工作组预算用完了（#1）|True',
			'NOTE:工作组完成了（#2）|True',
			'NOTE:工作组座位额度不够（#2）|True',
			'NOTE:工作组合进主干了（#1）|False',
		]);
	} finally {
		fs.rmSync(path.dirname(file), { recursive: true, force: true });
	}
});

test('第 4 步修正结果第四节：问题卡片标题不再用 Q / R 代号开头；去 BOM 正则用 \\uFEFF 写法；logout-all、--reopen、开面板钥匙的风险写进帮助；redraw 仍按 dataset.team 判断切组', () => {
	const bom = String.fromCharCode(0xfeff);
	for (const f of ['src/cli.ts', 'test/panel-fixes.test.ts', 'src/team/api.ts', 'src/team/handoff.ts', 'test/team-step5.test.ts']) assert.ok(!read(f).includes(bom), `${f} 里没有原样的 BOM 字符`);
	assert.equal((read('src/cli.ts').match(/replace\(\/\^\\uFEFF\//g) ?? []).length, 4, 'cli.ts 四处去 BOM 都是 \\uFEFF 写法');
	const hub = read('src/team/hub.ts');
	const wake = read('src/team/wake.ts');
	assert.match(hub, /的问题，组长还没回答（问题编号 Q\$\{msg\.id\}）/);
	assert.match(wake, /组长两次都没回答，已让它自己判断（问题编号 Q\$\{m\.id\}）/);
	const cli = read('src/cli.ts');
	assert.match(cli, /case 'panel': \{/);
	assert.match(cli, /if \(!reopen && focusExistingWindow\(profile\)\) return;/);
	assert.match(cli, /return cmdApp\(one\(a, 'reopen'\) === 'true'\);/);
	const help = read('ui/help.html');
	assert.match(help, /让所有面板窗口重新登录/);
	assert.match(help, /dispatch panel logout-all/);
	assert.match(help, /在调度器这次运行期间一直有效/);
	assert.match(help, /dispatch app --reopen/);
	assert.match(help, /<h3>工作组预算<\/h3>/);
	assert.match(help, /<h3>收尾交接<\/h3>/);
	const app = read('ui/app.js');
	assert.match(app, /if \(el\.dataset\.team === tid && busyIn\(el\)\) return;/, '切组修复没改坏');
	assert.match(app, /function budgetBar\(/);
	assert.match(app, /function cleanupFlow\(/);
	assert.match(app, /\['team', '工作组/);
	assert.match(read('src/team/hive.mjs'), /member add dsh\[:模型\[:强度\]\]/);
	assert.doesNotMatch(read('src/team/hive.mjs'), /这个版本还不支持/);
});
