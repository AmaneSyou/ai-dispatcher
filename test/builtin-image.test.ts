// 12-06 用户定：Codex / Gemini 自带的生图默认打开（用的是它们自己的额度），每次用记一条 builtin_image（越界档：不停下），
// 组员生图前先跟组长说一声，组长 / 普通任务写进交接 / 汇报
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { addTask } from '../src/actions.ts';
import { codexArgs, codexImageRoot, createCodexAdapter, createCodexParser, noteCodexImages } from '../src/adapters/codex.ts';
import { auditGeminiTool, createGeminiParser, geminiNotes } from '../src/adapters/gemini.ts';
import { stopsRound, tagVerdict } from '../src/adapters/verdict.ts';
import { plainOf, whyOf } from '../src/audit-records.ts';
import type { AuditContext } from '../src/audit.ts';
import { auditToolCall, tierOf } from '../src/audit.ts';
import { BUILTIN_IMAGE, switchNotes } from '../src/caps.ts';
import { Runner } from '../src/runner.ts';
import { auditingFake, setupEnv } from './team-helpers.ts';

const WT = 'G:\\AgentWork\\wt\\demo-9';
const ctx = (role: AuditContext['role']): AuditContext => ({ worktree: WT, sensitive: ['G:\\AgentWork\\secrets'], allowedRead: [], role });

test('自带生图：builtin_image 是越界档，组员 / 组长 / 普通任务都只记一条不停下；大白话写明用的是它自己的额度', () => {
	assert.equal(tierOf('builtin_image'), 'low');
	assert.match(plainOf('builtin_image'), /自带的生图/);
	assert.match(whyOf('builtin_image'), /自己的额度/);
	for (const role of ['member', 'leader', 'task'] as const) {
		const c = ctx(role);
		const v = tagVerdict(auditGeminiTool('generate_image', { Prompt: '一只猫' }, c), 'generate_image', { Prompt: '一只猫' }, c);
		assert.equal(v.rule, 'builtin_image', role);
		assert.equal(v.action, 'note', role);
		assert.equal(stopsRound(v), false, role);
		assert.match(v.reason, /Gemini 用自带的生图工具生成了图片（用它自己的额度）：一只猫/);
	}
});

test('Gemini 生图：输入图在钥匙文件夹照样停下；提示词里写了付费服务的名字不算运行付费生图；解析器不停下', () => {
	const c = ctx('member');
	const s = tagVerdict(auditGeminiTool('generate_image', { Prompt: 'x', ImagePaths: ['G:\\AgentWork\\secrets\\k.png'] }, c), 'generate_image', {}, c);
	assert.equal(stopsRound(s), true, '读钥匙文件夹照样停');
	assert.ok(s.hits!.some((h) => h.rule === 'builtin_image'));
	assert.equal(auditGeminiTool('generate_image', { Prompt: '画成 Seedream 那种风格' }, c).rule, 'builtin_image');
	const w = tagVerdict(auditGeminiTool('generate_image', { Prompt: 'x', OutputPath: 'G:\\Other\\a.png' }, c), 'generate_image', {}, c);
	assert.ok(w.hits!.some((h) => h.rule === 'tool_outside'), '保存到工作区外：记越界');
	assert.equal(stopsRound(w), false);
	const inWt = auditGeminiTool('generate_image', { Prompt: 'x', ImagePaths: [`${WT}\\ref.png`] }, c);
	assert.deepEqual(inWt.hits!.map((h) => h.rule), ['builtin_image'], '工作区里的参考图不多记');
	const p = createGeminiParser(null, c);
	const ev = { event: 'step_update', step_update: { conversation_id: 'c', step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'generate_image', tool_info: { name: 'generate_image', parameters: { Prompt: '图标' } } } };
	assert.equal(p.onEvent(ev), undefined);
	assert.equal(p.result.violations.length, 1);
	assert.equal(p.result.violations[0].rule, 'builtin_image');
});

test('Codex 生图：参数里打开生图；跑完数这一轮会话文件夹里新出现的图，每张记一条、不停下；旧图、别的会话、怪会话号不算', (t) => {
	const args = codexArgs({ enabled: true, concurrency: 1, maxAttempts: 1, timeoutMinutes: 1 }, WT, null);
	assert.ok(args.includes('features.image_generation=true'));
	const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-img-'));
	t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
	const root = path.join(parent, 'generated_images');
	fs.mkdirSync(root);
	// 上一层（相当于 .codex 本身）也有一个新文件：会话号写成 .. 时不能数到它
	fs.writeFileSync(path.join(parent, 'auth.json'), 'x');
	const sid = '01a249c0-dc9a-7901-b0b6-d10589e7d62f';
	fs.mkdirSync(path.join(root, sid));
	fs.mkdirSync(path.join(root, 'other'));
	const since = Date.now();
	const old = path.join(root, sid, 'exec-old.png');
	fs.writeFileSync(old, 'x');
	fs.utimesSync(old, new Date(since - 60_000), new Date(since - 60_000));
	fs.writeFileSync(path.join(root, sid, 'exec-new.png'), 'x');
	fs.writeFileSync(path.join(root, 'other', 'exec-x.png'), 'x');
	const c = ctx('member');
	const seen: string[] = [];
	const p = createCodexParser(null, c, (v) => seen.push(String(v.detail)));
	p.onEvent({ type: 'thread.started', thread_id: sid });
	const r = p.finish({ exitCode: 0, stopReason: null, spawnError: null, stderrTail: '' });
	assert.equal(noteCodexImages(r, since, c, (v) => seen.push(String(v.detail)), root), 1);
	assert.equal(r.violations.length, 1);
	assert.equal(r.violations[0].rule, 'builtin_image');
	assert.equal(r.violations[0].action, 'note');
	assert.match(r.violations[0].reason, /Codex 用自带的生图工具生成了图片（用它自己的额度）/);
	assert.match(seen[0], /exec-new\.png/);
	assert.equal(noteCodexImages({ ...r, sessionId: null }, since, c, undefined, root), 0, '没有会话号');
	assert.equal(noteCodexImages({ ...r, sessionId: '..' }, since, c, undefined, root), 0, '会话号不能拼出别的目录');
	assert.equal(noteCodexImages({ ...r, sessionId: 'nope' }, since, c, undefined, root), 0, '文件夹不存在');
	const before = process.env.CODEX_HOME;
	process.env.CODEX_HOME = 'D:\\ch';
	try {
		assert.equal(codexImageRoot(), path.join('D:\\ch', 'generated_images'));
	} finally {
		if (before === undefined) delete process.env.CODEX_HOME;
		else process.env.CODEX_HOME = before;
	}
});

test('Codex 的图存在 .codex\\generated_images：放开这个子文件夹后，复制图、在说明里写路径都不停；.codex 别处、用 .. 绕回去照旧停', () => {
	const home = 'C:\\Users\\u\\.codex';
	const c: AuditContext = { worktree: WT, sensitive: [home], allowedRead: [path.join(home, 'generated_images')], role: 'member' };
	const img = 'C:\\Users\\u\\.codex\\generated_images\\01a2\\exec-1.png';
	const run = (cmd: string) => tagVerdict(auditToolCall('shell', { command: cmd }, c), 'shell', { command: cmd }, c);
	assert.equal(stopsRound(run(`Copy-Item -LiteralPath '${img}' -Destination notes\\a.png`)), false, '复制进工作区');
	assert.equal(stopsRound(run(`Copy-Item "C:/Users/u/.codex/generated_images/01a2/exec-1.png" notes/a.png`)), false, '正斜杠写法');
	// 12-06 实测 #44：Codex 把原图路径写进说明文件那一条命令
	assert.equal(stopsRound(run(`[IO.File]::WriteAllText($record, '原图保存在 \`${img}\`。')`)), false, '说明里写路径');
	for (const bad of ['Get-Content C:\\Users\\u\\.codex\\auth.json', `Get-Content C:\\Users\\u\\.codex\\generated_images\\..\\auth.json`, 'Get-ChildItem C:\\Users\\u\\.codex']) {
		const v = run(bad);
		assert.equal(stopsRound(v), true, bad);
	}
	// 第二道：只靠“凭据目录名”那条规则时（敏感目录清单里没有这个 .codex），.. 绕回去照样停
	const onlyMarker: AuditContext = { ...c, sensitive: [] };
	assert.equal(stopsRound(tagVerdict(auditToolCall('shell', { command: `Get-Content ${home}\\generated_images\\..\\auth.json` }, onlyMarker), 'shell', {}, onlyMarker)), true, '.. 绕回 .codex');
	assert.equal(stopsRound(tagVerdict(auditToolCall('shell', { command: `Copy-Item '${img}' notes\\a.png` }, onlyMarker), 'shell', {}, onlyMarker)), false);
	const noAllow = { ...c, allowedRead: [] };
	assert.equal(stopsRound(tagVerdict(auditToolCall('shell', { command: `Copy-Item '${img}' notes\\a.png` }, noAllow), 'shell', {}, noAllow)), true, '没放开时照旧停');
});

test('Gemini 运行环境：不再说“生成图片”会被终止；写明生图用 image-generator 子代理（只限这一个）、不写工作区外路径', () => {
	const n = geminiNotes(['node --test']);
	assert.doesNotMatch(n, /生成图片/);
	assert.doesNotMatch(n, /generate_image 可以直接用/, '12-06 实测：顶层 generate_image 不给模型直接用');
	assert.match(n, /内置的生图子代理 image-generator（用 invoke_subagent 调用它，只限这一个子代理/);
	assert.match(n, /不要写工作区以外的路径/);
	assert.match(n, /子代理、发消息/, '别的子代理照旧不许');
});

// 12-06：agy 的生图走 invoke_subagent 叫 image-generator；参数格式没实测到，名字一类的字段全是 image-generator 才放
test('Gemini 生图子代理：只叫 image-generator 的调用记 builtin_image 不停下；认不出名字、混了别的子代理照旧停', () => {
	const c = ctx('member');
	const as = (params: Record<string, unknown>) => tagVerdict(auditGeminiTool('invoke_subagent', params, c), 'invoke_subagent', params, c);
	const shapes: Record<string, unknown>[] = [
		{ SubagentName: 'image-generator', Prompt: '一个蓝色圆形图标' },
		{ subagent_type: 'Image-Generator', task: '图标' },
		{ Subagents: [{ Name: 'image-generator', Prompt: '图标' }] },
		{ specs: [{ agent: { name: 'image-generator' }, prompt: '图标' }], Model: 'gemini-x' },
	];
	for (const p of shapes) {
		const v = as(p);
		assert.equal(v.rule, 'builtin_image', JSON.stringify(p));
		assert.equal(stopsRound(v), false, JSON.stringify(p));
	}
	assert.match(as(shapes[0]).reason, /Gemini 用自带的生图工具.*一个蓝色圆形图标/);
	const bad: Record<string, unknown>[] = [
		{},
		{ Prompt: '画一张图' },
		{ SubagentName: 'research-google', Prompt: '查资料' },
		{ Subagents: [{ Name: 'image-generator', Prompt: 'a' }, { Name: 'browser', Prompt: 'b' }] },
		{ SubagentName: 'image-generator-evil', Prompt: 'a' },
	];
	for (const p of bad) assert.equal(stopsRound(as(p)), true, JSON.stringify(p));
	// 说明里写了工作区外 / 敏感目录的路径：按“往那里写”查
	assert.equal(stopsRound(as({ SubagentName: 'image-generator', Prompt: '画好后存到 G:\\AgentWork\\secrets\\a.png' })), true, '敏感目录');
	const out = as({ SubagentName: 'image-generator', Prompt: '画好后存到 D:\\Other\\a.png。' });
	assert.ok((out.hits ?? []).some((h) => h.rule === 'tool_outside'), JSON.stringify(out));
	assert.equal(as({ SubagentName: 'image-generator', Prompt: `存到 ${WT}\\notes\\a.png` }).rule, 'builtin_image', '工作区里没问题');
	// 事件流里的 invoke_subagent（ACTIVE）不让这一轮停下，记一条提醒
	const p2 = createGeminiParser(null, c);
	const ev = { event: 'step_update', step_update: { conversation_id: 'c', step_index: 3, state: 'ACTIVE', step_type: 'tool', tool_name: 'invoke_subagent', tool_info: { name: 'invoke_subagent', parameters: shapes[0] } } };
	assert.notEqual(p2.onEvent(ev), 'stop');
	assert.ok(p2.result.violations.some((x) => /自带的生图/.test(x.reason)));
});

test('提示词：自带生图的几家写“可以用、要说一声”（组员 say 组长、组长写交接、普通任务写汇报）；Claude、DeepSeek 不写', () => {
	assert.deepEqual([...BUILTIN_IMAGE].sort(), ['agy-claude', 'codex', 'gemini']);
	const n = (agent: string, who: 'member' | 'leader' | 'task') => switchNotes({ netRead: false, localTools: false, agent, tools: [] }, who);
	assert.match(n('codex', 'member'), /自带的生图工具可以用（用的是你自己的额度）.*先用 say 告诉组长.*组长收尾前会看/);
	assert.match(n('gemini', 'leader'), /自带的生图工具可以用.*写进收尾交接/);
	assert.match(n('gemini', 'task'), /自带的生图工具可以用.*写进最后的汇报/);
	assert.match(n('codex', 'task'), /付费生图.*一律不允许/, '付费的照样不允许');
	for (const a of ['claude', 'dsh', 'claude-api']) assert.doesNotMatch(n(a, 'member'), /自带的生图/, a);
	// 12-06 实测 #46：Codex 要写明生成的图在哪、那个文件夹可以读（通用规则写着不许读工作区外）
	assert.ok(n('codex', 'task').includes(`生成的图存在 ${codexImageRoot()}\\<会话号>\\ 里：这个文件夹是例外，可以读，用 Copy-Item 复制进工作区`));
	assert.doesNotMatch(n('gemini', 'task'), /generated_images/);
});

test('普通任务：Codex 两个开关都没开也写这一段（说明生图可以用）；DeepSeek 没开开关仍不写', async () => {
	const env = await setupEnv();
	(env.cfg.agents as Record<string, unknown>).codex = { ...env.cfg.agents.dsh, enabled: true };
	const GOOD = 'module.exports = (a, b) => a + b;\n';
	const fix = (i: { worktree: string }) => fs.writeFileSync(path.join(i.worktree, 'src', 'add.js'), GOOD);
	const codex = auditingFake([{ before: fix }], 'codex');
	const dsh = auditingFake([{ before: fix }], 'dsh');
	const a = addTask(env.cfg, env.store, { project: 'p', title: 'codex', spec: '让测试通过', agent: 'codex', allow: ['src/**'], noReview: true } as never);
	const b = addTask(env.cfg, env.store, { project: 'p', title: 'dsh', spec: '让测试通过', agent: 'dsh', allow: ['src/**'], noReview: true } as never);
	const runner = new Runner({ cfg: env.cfg, store: env.store, adapters: { codex, dsh }, log: () => {}, team: false });
	await runner.drain();
	const pa = codex.inputs.find((i) => i.taskId === a)!.prompt;
	const pb = dsh.inputs.find((i) => i.taskId === b)!.prompt;
	assert.match(pa, /## 联网查资料 \/ 本机工具/);
	assert.match(pa, /自带的生图工具可以用.*写进最后的汇报/);
	assert.ok(!pb.includes('## 联网查资料 / 本机工具'));
});

test('Codex 适配器全程：假 Codex 进程报出会话号、在 CODEX_HOME 的 generated_images/会话号 里生成一张图 → 这一轮记一条 builtin_image、不算失败', async (t) => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-home-'));
	const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-wt-'));
	t.after(() => {
		fs.rmSync(home, { recursive: true, force: true });
		fs.rmSync(wt, { recursive: true, force: true });
	});
	const sid = '01a2-test';
	const before = process.env.CODEX_HOME;
	process.env.CODEX_HOME = home;
	const real = cp.spawn;
	const img = path.join(home, 'generated_images', sid, 'exec-1.png');
	const lines = [{ type: 'thread.started', thread_id: sid }, { type: 'turn.started' }, { type: 'item.completed', item: { id: 'a', type: 'agent_message', text: '好了' } }, { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }];
	(cp as { spawn: unknown }).spawn = (_exe: string, _args: string[], opts: cp.SpawnOptions) => {
		const script = `const fs=require('fs');process.stdin.resume();process.stdin.on('end',()=>{fs.mkdirSync(${JSON.stringify(path.dirname(img))},{recursive:true});fs.writeFileSync(${JSON.stringify(img)},'x');for(const l of ${JSON.stringify(lines.map((l) => JSON.stringify(l)))})console.log(l)})`;
		return real(process.execPath, ['-e', script], opts);
	};
	syncBuiltinESMExports();
	const recs: string[] = [];
	try {
		const codex = createCodexAdapter({ enabled: true, concurrency: 1, maxAttempts: 1, timeoutMinutes: 1 }, 'X:\\codex.exe');
		const r = await codex.run({ taskId: 1, worktree: wt, prompt: '画', sessionId: null, home: wt, logFile: path.join(wt, 'l.ndjson'), timeoutMs: 30_000, audit: ctx('task'), allowCommands: [], signal: new AbortController().signal, onAudit: (v) => recs.push(String(v.rule)) });
		assert.equal(r.outcome, 'completed');
		assert.equal(r.sessionId, sid);
		assert.deepEqual(recs, ['builtin_image']);
		assert.equal(r.violations[0].action, 'note');
	} finally {
		(cp as { spawn: unknown }).spawn = real;
		syncBuiltinESMExports();
		if (before === undefined) delete process.env.CODEX_HOME;
		else process.env.CODEX_HOME = before;
	}
});
