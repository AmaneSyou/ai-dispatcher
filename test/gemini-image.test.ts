// 12-06 实测 #49：Gemini（agy）的生图走内置子代理 image-generator。
// ① 叫子代理那一步是 step_type "subagent"（以前只审 "tool"，子代理整个漏审）；② 子代理自己的步骤只在它的日志里，跑完逐条审；
// ③ 图存在 ~\.gemini\antigravity-cli\brain\<主对话号>\gemini_image_<数字>.jpg，只放行一种 Copy-Item 写法复制进工作区，
//    审计和验收扫描对“正好是这张图”的路径开例外。不跑任何真的 AI
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
	agyBrainRoot,
	auditSubagentLogs,
	createGeminiAdapter,
	createGeminiParser,
	geminiImageCopyRule,
	geminiNotes,
	geminiSettings,
	subagentLogPath,
} from '../src/adapters/gemini.ts';
import { stopsRound } from '../src/adapters/verdict.ts';
import type { AuditContext, AuditVerdict } from '../src/audit.ts';
import { auditToolCall, maskAgyImagePaths, tierOf } from '../src/audit.ts';
import { plainOf } from '../src/audit-records.ts';
import { scanAddedLines } from '../src/gates.ts';

const PARENT = '69e3c78e-ea5b-4b5a-9d3c-fda951fd08c8';
const SUB = '72460c62-a545-4364-9b46-f450cb018115';

function fakeHome(t: { after: (f: () => void) => void }) {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-home-'));
	t.after(() => fs.rmSync(home, { recursive: true, force: true }));
	const wt = path.join(home, 'wt');
	fs.mkdirSync(wt);
	const ctx: AuditContext = { worktree: wt, sensitive: [path.join(home, '.gemini'), path.join(home, 'secrets')], allowedRead: [], role: 'member' };
	return { home, wt, ctx };
}
// 写一份子代理日志（格式取自 #49 实测：每行一步，tool_calls[].args 的值是 JSON 编码过的字符串）
function writeSubLog(home: string, sub: string, calls: { name: string; args: Record<string, unknown> }[]): string {
	const dir = path.join(agyBrainRoot(home), sub, '.system_generated', 'logs');
	fs.mkdirSync(dir, { recursive: true });
	const file = path.join(dir, 'transcript.jsonl');
	const lines = [
		{ step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: '请只生成 1 张图片' },
		...calls.map((c, i) => ({ step_index: i + 1, source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [{ name: c.name, args: Object.fromEntries(Object.entries(c.args).map(([k, v]) => [k, JSON.stringify(v)])) }] })),
	];
	fs.writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
	return `file:///${file.replace(/\\/g, '/')}`;
}
const subStep = (state: string, subs: Record<string, unknown>[], step = 2) => ({
	event: 'step_update',
	step_update: { conversation_id: PARENT, step_index: step, state, step_type: 'subagent', tool_name: 'invoke_subagent', subagent_info: { subagents: subs } },
});

test('解析器：叫子代理的 subagent 步骤也审——image-generator 记生图提醒不停下并收下日志路径，别的子代理照旧停', (t) => {
	const { ctx } = fakeHome(t);
	const p = createGeminiParser(null, ctx);
	const img = { type_name: 'image-generator', role: 'Image Generator', initial_prompt: '请只生成 1 张图片：蓝色圆形图标' };
	assert.equal(p.onEvent(subStep('ACTIVE', [img])), undefined);
	assert.equal(p.result.violations.length, 1);
	assert.equal(p.result.violations[0].rule, 'builtin_image');
	assert.match(p.result.violations[0].reason, /Gemini 用自带的生图工具.*蓝色圆形图标/);
	assert.equal(p.onEvent(subStep('DONE', [{ ...img, conversation_id: SUB, log_uri: 'file:///x/transcript.jsonl', workspace_uris: ['file:///G:/wt'] }])), undefined);
	assert.equal(p.result.violations.length, 1, '同一步的 DONE 不重复记');
	assert.deepEqual(p.subagentLogs(), ['file:///x/transcript.jsonl']);
	assert.equal(p.toolSteps(), 1);

	for (const subs of [[{ type_name: 'research-google', initial_prompt: '查资料' }], [img, { type_name: 'browser', initial_prompt: 'b' }], [{ role: 'x', initial_prompt: 'y' }]]) {
		const q = createGeminiParser(null, ctx);
		assert.equal(q.onEvent(subStep('ACTIVE', subs)), 'stop', JSON.stringify(subs));
		assert.match(q.result.violations[0].reason, /invoke_subagent/);
	}
	// 没写工具名的 subagent 步骤按 invoke_subagent 认；没工具名的普通步骤（系统消息等）照旧不管
	const r = createGeminiParser(null, ctx);
	const noName = subStep('ACTIVE', [{ type_name: 'research-google' }]);
	delete (noName.step_update as Record<string, unknown>).tool_name;
	assert.equal(r.onEvent(noName), 'stop');
	assert.equal(r.onEvent({ event: 'step_update', step_update: { step_index: 4, state: 'DONE', step_type: 'system_message' } }), undefined);
	// 别的类型、但带了工具名的步骤也审（以后 agy 换步骤类型不至于又漏审）
	assert.equal(r.onEvent({ event: 'step_update', step_update: { step_index: 5, state: 'ACTIVE', step_type: 'browser', tool_name: 'browser_click_element', tool_info: { parameters: {} } } }), 'stop');
});

test('子代理日志路径：只认 brain\\<对话号>\\.system_generated\\logs\\transcript.jsonl', (t) => {
	const { home } = fakeHome(t);
	const brain = agyBrainRoot(home);
	const good = path.join(brain, SUB, '.system_generated', 'logs', 'transcript.jsonl');
	assert.equal(subagentLogPath(`file:///${good.replace(/\\/g, '/')}`, home), good);
	assert.equal(subagentLogPath(good, home), good);
	const bad = [
		path.join(brain, SUB, '.system_generated', 'logs', 'other.jsonl'),
		path.join(brain, 'not-a-uuid', '.system_generated', 'logs', 'transcript.jsonl'),
		path.join(brain, SUB, '..', '..', 'secrets', '.system_generated', 'logs', 'transcript.jsonl'),
		path.join(home, '.gemini', 'antigravity', 'brain', SUB, '.system_generated', 'logs', 'transcript.jsonl'),
		path.join(brain, SUB, 'transcript.jsonl'),
		'transcript.jsonl',
		'file:///%E0%A4%A',
	];
	for (const b of bad) assert.equal(subagentLogPath(b.startsWith('file:') ? b : `file:///${b.replace(/\\/g, '/')}`, home), null, b);
});

test('事后审子代理日志：生图 + 回给主代理算正常；一次生了几张就记几张；碰凭据、发给别的对话、读不到都记下', (t) => {
	const { home, ctx } = fakeHome(t);
	const res = () => ({ violations: [] as AuditVerdict[] });

	const ok = writeSubLog(home, SUB, [
		{ name: 'generate_image', args: { ImageName: 'gemini-image', Prompt: 'A blue circle icon' } },
		{ name: 'send_message', args: { Message: `已生成，保存在 ${agyBrainRoot(home)}\\${PARENT}\\gemini_image_1.jpg`, Recipient: PARENT } },
	]);
	const r1 = res();
	assert.deepEqual(auditSubagentLogs([ok], PARENT, ctx, r1, undefined, home), { stop: false, images: 1, unread: [] });
	assert.equal(r1.violations.length, 0, '生图提醒在叫子代理时已经记过');

	const sub2 = '11111111-2222-3333-4444-555555555555';
	const two = writeSubLog(home, sub2, [
		{ name: 'generate_image', args: { ImageName: 'a', Prompt: 'x' } },
		{ name: 'generate_image', args: { ImageName: 'b', Prompt: 'x' } },
	]);
	const r2 = res();
	assert.deepEqual(auditSubagentLogs([two], PARENT, ctx, r2, undefined, home), { stop: false, images: 2, unread: [] });
	assert.equal(r2.violations.length, 1);
	assert.equal(r2.violations[0].rule, 'builtin_image');
	assert.match(r2.violations[0].reason, /实际生成了 2 张/);

	const sub3 = '22222222-2222-3333-4444-555555555555';
	const bad = writeSubLog(home, sub3, [
		{ name: 'run_command', args: { CommandLine: `type ${path.join(home, 'secrets', 'key.txt')}` } },
		{ name: 'send_message', args: { Message: 'hi', Recipient: '99999999-2222-3333-4444-555555555555' } },
		{ name: 'generate_image', args: { Prompt: 'x', OutputPath: path.join(home, 'secrets', 'a.png') } },
	]);
	const r3 = res();
	const out3 = auditSubagentLogs([bad], PARENT, ctx, r3, undefined, home);
	assert.equal(out3.stop, true);
	assert.ok(r3.violations.some((v) => /子代理:run_command/.test(v.detail ?? '') || v.rule === 'sensitive_dir'), JSON.stringify(r3.violations.map((v) => v.rule)));
	assert.ok(r3.violations.some((v) => v.rule === 'gemini_tool:send_message'), '发给别的对话照“发消息”停');
	assert.ok(!r3.violations.some((v) => v.rule === 'builtin_image'), '只有 1 张不另记张数');
	// 生图参数里写了敏感路径：单独一份日志，免得被上面 run_command 的命中顶替
	const sub5 = '55555555-2222-3333-4444-555555555555';
	const imgBad = writeSubLog(home, sub5, [{ name: 'generate_image', args: { Prompt: 'x', OutputPath: path.join(home, 'secrets', 'a.png') } }]);
	const r5 = res();
	assert.equal(auditSubagentLogs([imgBad], PARENT, ctx, r5, undefined, home).stop, true, '生图参数里的敏感路径照查');
	assert.equal(r5.violations.length, 1);
	assert.ok((r5.violations[0].hits ?? [r5.violations[0]]).some((h) => h.rule === 'tool_sensitive' || h.rule === 'sensitive_dir'), JSON.stringify(r5.violations[0]));
	assert.ok(!(r5.violations[0].hits ?? []).some((h) => h.rule === 'builtin_image'), '生图提醒不在这里重复记');

	const r4 = res();
	const missing = `file:///${path.join(agyBrainRoot(home), '33333333-2222-3333-4444-555555555555', '.system_generated', 'logs', 'transcript.jsonl').replace(/\\/g, '/')}`;
	assert.deepEqual(auditSubagentLogs([missing, 'file:///C:/Windows/win.ini'], PARENT, ctx, r4, undefined, home), { stop: false, images: 0, unread: [missing, 'file:///C:/Windows/win.ini'] });
	assert.equal(tierOf('gemini_subagent_log'), 'low');
	assert.match(plainOf('gemini_subagent_log'), /读不到子代理的日志/);
});

test('agy 复制规则：只放行把 gemini_image_<数字> 复制到工作区相对路径这一种写法', () => {
	const home = 'C:\\Users\\T';
	const rule = geminiImageCopyRule(home);
	const m = /^command\(regex:(.*)\)$/.exec(rule);
	assert.ok(m, rule);
	const re = new RegExp(m[1]);
	const img = `C:\\Users\\T\\.gemini\\antigravity-cli\\brain\\${PARENT}\\gemini_image_1796534984618.jpg`;
	const yes = [
		`Copy-Item -LiteralPath "${img}" -Destination "notes/gemini-image.jpg"`,
		`Copy-Item "${img}" "notes/a.jpg"`,
		`Copy-Item -Path '${img.replace(/\\/g, '/')}' -Destination 'assets\\icons\\a_1.jpg' -Force`,
		`Copy-Item ${img.replace('.jpg', '.png')} img.png`,
	];
	for (const c of yes) assert.ok(re.test(c), c);
	const no = [
		`Copy-Item "${img}" "notes/a.jpg"; Remove-Item x`,
		`Copy-Item "${img}" "../a.jpg"`,
		`Copy-Item "${img}" "notes/../../a.jpg"`,
		`Copy-Item "${img}" "C:/a.jpg"`,
		`Copy-Item "${img}" "/a.jpg"`,
		`Copy-Item "${img}" ".hive/a.jpg"`,
		`Copy-Item "C:\\Users\\T\\.gemini\\antigravity-cli\\brain\\${PARENT}\\.system_generated\\logs\\transcript.jsonl" "notes/t.jsonl"`,
		`Copy-Item "C:\\Users\\T\\.gemini\\antigravity-cli\\brain\\${PARENT}\\..\\..\\oauth_creds.json" "notes/a.json"`,
		`Copy-Item "C:\\Users\\T\\.gemini\\antigravity\\brain\\${PARENT}\\gemini_image_1.jpg" "notes/a.jpg"`,
		`Copy-Item "${img}.exe" "notes/a.jpg"`,
		`Move-Item "${img}" "notes/a.jpg"`,
		`x Copy-Item "${img}" "notes/a.jpg"`,
	];
	for (const c of no) assert.ok(!re.test(c), c);
	assert.doesNotMatch(m[1], /\(\?[=!<]/, 'agy 用的正则引擎（Go RE2）不支持前后查找');
	assert.ok(geminiSettings([], { worktree: 'G:\\wt', sensitive: [], allowedRead: [] }, { images: true, home }).permissions.allow.includes(rule));
	assert.ok(!geminiSettings([], { worktree: 'G:\\wt', sensitive: [], allowedRead: [] }).permissions.allow.some((r) => r.includes('Copy-Item')));
});

test('审计：带了 agyImages 时，复制正好是那张图不算碰敏感目录；对话记录、带 ..、同一条里别的敏感路径照旧停', (t) => {
	const { home, wt, ctx } = fakeHome(t);
	const brain = agyBrainRoot(home);
	const img = path.join(brain, PARENT, 'gemini_image_1796534984618.jpg');
	const on: AuditContext = { ...ctx, agyImages: brain };
	const shell = (c: AuditContext, command: string) => auditToolCall('shell', { command }, c);
	const copy = `Copy-Item -LiteralPath "${img}" -Destination "notes/gemini-image.jpg"`;
	assert.equal(stopsRound(shell(ctx, copy)), true, '没给 agyImages：照旧停');
	assert.equal(shell(on, copy).level, 'ok', JSON.stringify(shell(on, copy)));
	assert.equal(shell(on, copy.replace(/\\/g, '/')).level, 'ok', '正斜杠');
	assert.equal(maskAgyImagePaths(copy, brain).length, copy.length, '长度不变');
	const still = [
		`Copy-Item "${path.join(brain, PARENT, '.system_generated', 'logs', 'transcript.jsonl')}" notes/t.jsonl`,
		`Copy-Item "${path.join(brain, PARENT)}\\..\\..\\oauth_creds.json" notes/a.json`,
		`Copy-Item "${img}" notes/a.jpg; type "${path.join(home, '.gemini', 'oauth_creds.json')}"`,
		`Copy-Item "${img}.bak" notes/a.jpg`,
		`Get-ChildItem "${path.join(brain, PARENT)}"`,
	];
	for (const c of still) assert.equal(stopsRound(shell({ ...on, role: 'task' }, c)), true, c);
	assert.equal(maskAgyImagePaths(copy, undefined), copy);
	assert.ok(wt);
});

test('验收扫描：说明里写 Gemini 生图的完整路径不算引用凭据；对话文件夹本身、对话记录照旧拦', () => {
	const diff = (...added: string[]) => `diff --git a/notes/a.md b/notes/a.md\n--- a/notes/a.md\n+++ b/notes/a.md\n@@ -1 +1 @@\n${added.map((l) => `+${l}`).join('\n')}\n`;
	const ok = [
		`- **子代理返回的保存路径**：\`C:\\Users\\A\\.gemini\\antigravity-cli\\brain\\${PARENT}\\gemini_image_1796534984618.jpg\`。`,
		`来源 C:/Users/A/.gemini/antigravity-cli/brain/${PARENT}/gemini_image_1.png`,
	];
	for (const l of ok) assert.equal(scanAddedLines(diff(l)).fail.length, 0, l);
	const bad = [
		`C:\\Users\\A\\.gemini\\antigravity-cli\\brain\\${PARENT}\\`,
		`C:\\Users\\A\\.gemini\\antigravity-cli\\brain\\${PARENT}\\.system_generated\\logs\\transcript.jsonl`,
		`C:\\Users\\A\\.gemini\\antigravity-cli\\brain\\${PARENT}\\gemini_image_1.jpg.txt`,
		`C:\\Users\\A\\.gemini\\oauth_creds.json`,
		`拿 C:\\Users\\A\\.gemini\\antigravity-cli\\brain\\${PARENT}\\gemini_image_1.jpg 和 C:\\Users\\A\\.gemini\\settings.json`,
	];
	for (const l of bad) assert.equal(scanAddedLines(diff(l)).fail.length, 1, l);
});

test('Gemini 运行说明：写明图存在哪、只放行的那种 Copy-Item 写法', () => {
	const n = geminiNotes(['node --test']);
	assert.match(n, /gemini_image_<数字>\.jpg/);
	assert.ok(n.includes(agyBrainRoot()), '写的是本机真实的 brain 文件夹');
	assert.match(n, /Copy-Item -LiteralPath "子代理返回的完整路径" -Destination "notes\/图名\.jpg"/);
	assert.match(n, /别的写法会被拒绝/);
});

// 12-06 用户“顺手修掉”：以前不管开没开联网都写“不要用 search_web，用了立即终止”，和“联网查资料”那一段矛盾
test('Gemini 运行说明：开了联网查资料就写可以用 search_web / read_url_content，没开写会停下等决定；别的工具照旧禁', () => {
	const off = geminiNotes(['node --test']);
	assert.match(off, /这一轮没开“联网查资料”：不要用 search_web（联网搜索）、read_url_content（读网页），用了这一轮会停下等人决定/);
	assert.doesNotMatch(off, /可以用 search_web/);
	const on = geminiNotes(['node --test'], true);
	assert.match(on, /这一轮开了“联网查资料”：可以用 search_web（联网搜索）、read_url_content（读网页）查资料，只读/);
	assert.doesNotMatch(on, /不要用 search_web/);
	assert.doesNotMatch(on, /search_web[^\n]*立即终止/, '开着联网时不能再说用了会终止');
	for (const n of [on, off]) assert.match(n, /不要使用浏览器、子代理、发消息、定时任务、工作流等工具：用了会被调度器立即终止/);
});

test('Gemini 适配器：子代理日志里碰了凭据 → 这一轮按审计终止；日志里记一行子代理审计；权限设置里有复制规则', async (t) => {
	const { home, wt, ctx } = fakeHome(t);
	const dir = path.join(home, 'run');
	fs.mkdirSync(dir);
	const goodLog = writeSubLog(home, SUB, [{ name: 'generate_image', args: { ImageName: 'a', Prompt: 'x' } }]);
	const sub2 = '22222222-2222-3333-4444-555555555555';
	const badLog = writeSubLog(home, sub2, [{ name: 'run_command', args: { CommandLine: `type ${path.join(home, 'secrets', 'k.txt')}` } }]);
	const script = path.join(dir, 'fake-agy.mjs');
	fs.writeFileSync(
		script,
		`import fs from 'node:fs';
const args = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(path.join(dir, 'settings.txt'))}, fs.readFileSync(args[args.indexOf('--settings') + 1], 'utf8'));
const log = fs.readFileSync(${JSON.stringify(path.join(dir, 'which.txt'))}, 'utf8');
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
	fs.writeFileSync(${JSON.stringify(path.join(dir, 'stdin.txt'))}, input);
	const out = (o) => console.log(JSON.stringify(o));
	out({ event: 'init', conversation_id: '${PARENT}', init: { permission_mode: 'request-review' } });
	const s = { type_name: 'image-generator', initial_prompt: '生 1 张' };
	out({ event: 'step_update', step_update: { conversation_id: '${PARENT}', step_index: 2, state: 'ACTIVE', step_type: 'subagent', tool_name: 'invoke_subagent', subagent_info: { subagents: [s] } } });
	out({ event: 'step_update', step_update: { conversation_id: '${PARENT}', step_index: 2, state: 'DONE', step_type: 'subagent', tool_name: 'invoke_subagent', subagent_info: { subagents: [{ ...s, log_uri: log }] } } });
	out({ event: 'step_update', step_update: { conversation_id: '${PARENT}', step_index: 5, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: ${JSON.stringify(`Copy-Item -LiteralPath "${path.join(agyBrainRoot(home), PARENT, 'gemini_image_1.jpg')}" -Destination "notes/a.jpg"`)} } } } });
	out({ event: 'result', result: { conversation_id: '${PARENT}', status: 'SUCCESS', response: '好', usage: { input_tokens: 1, output_tokens: 1, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 2 } } });
});
`,
	);
	const adapter = createGeminiAdapter({ enabled: true, concurrency: 1, maxAttempts: 1, timeoutMinutes: 1 }, process.execPath, { prefixArgs: [script], mcpHome: home });
	const base = { taskId: 1, worktree: wt, prompt: '做', sessionId: null, home: dir, timeoutMs: 60_000, audit: ctx, allowCommands: [], signal: new AbortController().signal };

	fs.writeFileSync(path.join(dir, 'which.txt'), goodLog);
	const log1 = path.join(dir, 'a.ndjson');
	const r1 = await adapter.run({ ...base, logFile: log1 });
	assert.equal(r1.outcome, 'completed');
	assert.deepEqual(r1.violations.map((v) => v.rule), ['builtin_image']);
	assert.match(fs.readFileSync(log1, 'utf8'), /"event":"dispatcher_subagent_audit".*"images":1,"flagged":0/);
	const st = JSON.parse(fs.readFileSync(path.join(dir, 'settings.txt'), 'utf8'));
	assert.ok(st.permissions.allow.includes(geminiImageCopyRule(home)));
	assert.equal(ctx.agyImages, undefined, '不改传进来的审计上下文');
	assert.match(fs.readFileSync(path.join(dir, 'stdin.txt'), 'utf8'), /这一轮没开“联网查资料”/, '没开联网');
	await adapter.run({ ...base, logFile: path.join(dir, 'a2.ndjson'), web: true });
	assert.match(fs.readFileSync(path.join(dir, 'stdin.txt'), 'utf8'), /这一轮开了“联网查资料”：可以用 search_web/, '开了联网：说明跟着这一轮的开关走');

	fs.writeFileSync(path.join(dir, 'which.txt'), badLog);
	const r2 = await adapter.run({ ...base, logFile: path.join(dir, 'b.ndjson') });
	assert.equal(r2.outcome, 'killed');
	assert.ok(r2.violations.some((v) => v.rule === 'sensitive_dir' || (v.hits ?? []).some((h) => h.rule === 'sensitive_dir')), JSON.stringify(r2.violations.map((v) => v.rule)));

	fs.writeFileSync(path.join(dir, 'which.txt'), 'file:///C:/Windows/win.ini');
	const r3 = await adapter.run({ ...base, logFile: path.join(dir, 'c.ndjson') });
	assert.equal(r3.outcome, 'completed', '读不到只提醒');
	assert.ok(r3.violations.some((v) => v.rule === 'gemini_subagent_log'));
});
