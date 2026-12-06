// 组员工具 hive.mjs（真的起子进程跑）+ 中转：每个命令的第一行和退出码、编码识别、心跳、频率
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { hivePaths, teamLayout } from '../src/team/dirs.ts';
import { commitPart, decodeText } from '../src/team/hive.mjs';
import { getMember, messagesOf, setReply, updateMember } from '../src/team/store.ts';
import { beat, makeHub, makeTeam, openWindow, runHive, setupEnv, teamTask } from './team-helpers.ts';
import { addRecord, recordsOfTask } from '../src/audit-records.ts';
import { installTeam } from '../src/team/leader.ts';

async function ready() {
	const env = await setupEnv();
	const fx = await makeTeam(env, ['dsh', 'dsh']);
	const [m1, m2] = fx.members;
	const t1 = await teamTask(env, fx, m1, { title: '实现 add', allow: ['src/add.js', 'src/lib/**'] });
	const t2 = await teamTask(env, fx, m2, { title: '改 b', allow: ['src/**'] });
	updateMember(env.store, m1.id, { current_task_id: t1 });
	updateMember(env.store, m2.id, { current_task_id: t2 });
	openWindow(env, m1);
	openWindow(env, m2);
	const { hub } = makeHub(env);
	hub.scanOnce();
	// 心跳：中转扫过就有；保险起见再写一次
	beat(m1);
	beat(m2);
	beat(fx.leader);
	return { env, fx, m1, m2, t1, t2, hub };
}

const first = (s: string) => s.split('\n')[0];

test('hive.mjs：tasks / team / quota / help 读快照，第一行就是结论', async () => {
	const { m1, t1, hub } = await ready();
	const r = await runHive(m1.dir, ['tasks'], hub);
	assert.equal(r.code, 0, r.out);
	assert.match(first(r.out), new RegExp(`^你是 1 号（DeepSeek）。【正在做】#${t1}「实现 add」（排队，第 0/2 轮）`));
	assert.match(r.out, /允许改：src\/add\.js、src\/lib\/\*\*/);
	assert.match(r.out, /收件箱：0 条未读/);
	const team = await runHive(m1.dir, ['team'], hub);
	assert.equal(team.code, 0);
	assert.match(first(team.out), /^工作组 #\d+「测试工作组」，3 个座位：/);
	assert.match(team.out, /1 号（DeepSeek）：在干活，#\d+「实现 add」/);
	assert.match(team.out, /要改别人认领的文件，先 say 商量或 ask 组长/);
	const q = await runHive(m1.dir, ['quota'], hub);
	assert.equal(q.code, 0);
	assert.match(first(q.out), /^额度：/);
	const h = await runHive(m1.dir, ['help'], null);
	assert.equal(h.code, 0);
	assert.match(first(h.out), /^工作组工具（版本 /);
});

test('hive.mjs：say --progress / --to / --propose，收件箱只显示一次', async () => {
	const { env, fx, m1, m2, hub } = await ready();
	const p = await runHive(m1.dir, ['say', '--progress', '加法写完一半'], hub);
	assert.equal(p.code, 0, p.out);
	assert.match(first(p.out), /^进展已记下/);
	const to = await runHive(m1.dir, ['say', '--to', '2', '我改', 'add.js，你别动'], hub);
	assert.equal(to.code, 0, to.out);
	assert.match(first(to.out), /^已发出（给2 号/);
	const pr = await runHive(m1.dir, ['say', '--propose', '再加一个减法'], hub);
	assert.equal(pr.code, 0);
	assert.match(first(pr.out), /^提议已交给组长/);
	hub.scanOnce();
	const box = await runHive(m2.dir, ['inbox'], hub);
	assert.equal(box.code, 0);
	assert.match(first(box.out), /^有 \d+ 条新消息：/);
	assert.match(box.out, /我改 add\.js，你别动/);
	assert.doesNotMatch(box.out, /再加一个减法/, '给组长的提议不推给 2 号');
	const again = await runHive(m2.dir, ['inbox'], hub);
	assert.equal(first(again.out), '没有新消息。');
	const all = await runHive(m2.dir, ['inbox', '--all'], hub);
	assert.match(all.out, /看过的/);
	// 组聊记录.md 和数据库
	const log = fs.readFileSync(teamLayout(fx.teamDir).chatLog, 'utf8');
	assert.match(log, /【进展】1 号：加法写完一半/);
	assert.match(log, /【加活】1 号提议：再加一个减法/);
	const kinds = messagesOf(env.store, fx.teamId).map((x) => x.kind);
	assert.ok(kinds.includes('progress') && kinds.includes('say') && kinds.includes('propose'));
	// 发件箱清空、原信进 done
	assert.deepEqual(fs.readdirSync(hivePaths(m1.dir).outbox).filter((x) => x.endsWith('.json')), []);
	assert.equal(fs.readdirSync(hivePaths(m1.dir).outboxDone).length, 3);
});

test('hive.mjs：ask 等到回答退出 0；等超时退出 2，回答晚到会进收件箱且只出现一次', async () => {
	const { env, fx, m1, hub } = await ready();
	// 1) 等超时
	const r = await runHive(m1.dir, ['ask', '--wait', '1', 'add', '要不要支持小数？'], hub);
	assert.equal(r.code, 2, r.out);
	assert.match(first(r.out), /^组长 1 秒内没回。先做不依赖这个答案的部分；回复到了会进收件箱（问题编号 Q\d+）/);
	const q = messagesOf(env.store, fx.teamId).find((x) => x.kind === 'ask')!;
	assert.equal(q.state, 'open');
	// 组长（第 2b 步）回答：写进数据库，中转下次扫描写回执
	setReply(env.store, q.id, { v: 1, client_id: q.client_id!, ok: true, code: 'ANSWERED', text: `组长回复（Q${q.id}）：不用支持小数` }, { state: 'answered' });
	hub.scanOnce();
	const box = await runHive(m1.dir, ['inbox'], hub);
	assert.match(box.out, /【回执】组长回复（Q\d+）：不用支持小数/);
	assert.equal(fs.existsSync(path.join(hivePaths(m1.dir).inbox, `ack-${q.client_id}.json`)), false, '回复写好后 ack 删掉');
	hub.scanOnce();
	assert.equal(first((await runHive(m1.dir, ['inbox'], hub)).out), '没有新消息。');

	// 2) 等的过程中组长回答了
	const p = runHive(m1.dir, ['ask', '--wait', '20', '负数呢？'], hub);
	let q2 = null;
	for (let i = 0; i < 200 && !q2; i++) {
		await new Promise((res) => setTimeout(res, 50));
		q2 = messagesOf(env.store, fx.teamId).find((x) => x.kind === 'ask' && x.id !== q.id) ?? null;
	}
	assert.ok(q2, '问题入库了');
	setReply(env.store, q2.id, { v: 1, client_id: q2.client_id!, ok: true, code: 'ANSWERED', text: `组长回复（Q${q2.id}）：负数也要支持` }, { state: 'answered' });
	const r2 = await p;
	assert.equal(r2.code, 0, r2.out);
	assert.match(first(r2.out), /^组长回复（Q\d+）：负数也要支持/);
	assert.match(r2.out, /看不清可以直接读 \.hive\/inbox\/read\/re-/);
});

test('hive.mjs：claim 先到先得、范围外拒绝；release --all', async () => {
	const { m1, m2, hub } = await ready();
	const ok = await runHive(m1.dir, ['claim', 'src/add.js', '--why', '要改加法'], hub);
	assert.equal(ok.code, 0, ok.out);
	assert.equal(first(ok.out), '认领成功：src/add.js');
	const again = await runHive(m1.dir, ['claim', 'src\\add.js'], hub);
	assert.equal(again.code, 0, '自己再认领一次也算成功');
	const conflict = await runHive(m2.dir, ['claim', 'src/add.js'], hub);
	assert.equal(conflict.code, 3, conflict.out);
	assert.match(first(conflict.out), /^认领失败：src\/add\.js 已被 1 号在 \d\d:\d\d 认领（在做 #\d+「实现 add」）。已通知组长；先做别的，或 say 跟 1 号商量/);
	const outside = await runHive(m1.dir, ['claim', 'src/b.js'], hub);
	assert.equal(outside.code, 3);
	assert.match(first(outside.out), /src\/b\.js 不在你这件活的允许范围，先用 request 申请/);
	const rel = await runHive(m1.dir, ['release', '--all'], hub);
	assert.equal(rel.code, 0);
	assert.match(first(rel.out), /^已放手：src\/add\.js/);
	const now = await runHive(m2.dir, ['claim', 'src/add.js'], hub);
	assert.equal(now.code, 0, '放手后别人能认领');
	// 冲突时持有人收到一条推送
	hub.scanOnce();
	const box = await runHive(m1.dir, ['inbox'], hub);
	assert.match(box.out, /2 号也想改 src\/add\.js/);
});

test('hive.mjs：组员发组长命令回 NOT_LEADER（3）；组长命令这一版回“不支持”（3）；request 先记下等组长（2）', async () => {
	const { env, fx, m1, hub } = await ready();
	const r = await runHive(m1.dir, ['assign', '61', '2'], hub);
	assert.equal(r.code, 3);
	assert.match(first(r.out), /^assign 是组长命令，组员不能用/);
	openWindow(env, fx.leader);
	const l = await runHive(fx.leader.dir, ['status'], hub);
	assert.equal(l.code, 3, l.out);
	assert.match(first(l.out), /^组长命令 status 这个版本的调度器还不支持/);
	const req = await runHive(m1.dir, ['request', '--kind', 'files', '--paths', 'src/b.js', '--wait', '1', '要顺手改 b'], hub);
	assert.equal(req.code, 2, req.out);
	assert.match(first(req.out), /^1 秒内还没批下来。先做别的；结果会进收件箱（申请编号 R\d+）/);
	const row = messagesOf(env.store, fx.teamId).find((x) => x.kind === 'request')!;
	assert.equal(row.state, 'pending');
	assert.deepEqual(row.data?.paths, ['src/b.js']);
});

test('hive.mjs：写法不对退出 1；心跳停了退出 4，信留在发件箱，调度器回来后照常处理', async () => {
	const { env, fx, m1, hub } = await ready();
	assert.equal((await runHive(m1.dir, ['ask'], null)).code, 1);
	assert.equal((await runHive(m1.dir, ['request', '--kind', 'root', '理由'], null)).code, 1);
	assert.equal((await runHive(m1.dir, ['fly'], null)).code, 1);
	assert.equal((await runHive(m1.dir, ['say', '--file', '../../外面.txt'], null)).code, 1);
	beat(m1, 60_000);
	const r = await runHive(m1.dir, ['say', '还在吗'], null);
	assert.equal(r.code, 4, r.out);
	assert.match(first(r.out), /^调度器现在没在运行（心跳停在 \d+ 秒前）。这条消息已经留在发件箱/);
	const left = fs.readdirSync(hivePaths(m1.dir).outbox).filter((x) => x.endsWith('.json'));
	assert.equal(left.length, 1);
	hub.scanOnce();
	assert.ok(messagesOf(env.store, fx.teamId).some((x) => x.kind === 'say' && x.body === '还在吗'));
	assert.equal(fs.readdirSync(hivePaths(m1.dir).outbox).filter((x) => x.endsWith('.json')).length, 0);
});

test('hive.mjs：本地先拦频率（10 分钟 30 封）', async () => {
	const { m1, hub } = await ready();
	const done = hivePaths(m1.dir).outboxDone;
	for (let i = 0; i < 30; i++) fs.writeFileSync(path.join(done, `${Date.now() - i * 1000}-ab${String(i).padStart(2, '0')}.json`), '{}');
	const r = await runHive(m1.dir, ['say', '再来一封'], hub);
	assert.equal(r.code, 3);
	assert.match(first(r.out), /^10 分钟内已经发了 30 封/);
});

test('hive.mjs：--file 识别 UTF-16LE / UTF-8 BOM / GBK / Shift_JIS，写明编码，草稿挪进 drafts/sent', async () => {
	const { env, fx, m1, hub } = await ready();
	const drafts = hivePaths(m1.dir).drafts;
	const cases: { name: string; bytes: Buffer; text: string; note: string | null }[] = [
		{ name: 'u16.txt', bytes: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('你好，组长', 'utf16le')]), text: '你好，组长', note: 'UTF-16LE' },
		{ name: 'bom.txt', bytes: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('带 BOM 的', 'utf8')]), text: '带 BOM 的', note: null },
		{ name: 'gbk.txt', bytes: Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0xca, 0xc0, 0xbd, 0xe7]), text: '你好世界', note: 'GBK' },
		{ name: 'sjis.txt', bytes: Buffer.from([0x82, 0xb1, 0x82, 0xf1, 0x82, 0xc9, 0x82, 0xbf, 0x82, 0xcd]), text: 'こんにちは', note: 'Shift_JIS' },
	];
	for (const c of cases) assert.deepEqual(decodeText(c.bytes), { text: c.text, note: c.note }, c.name);
	for (const c of cases) {
		fs.writeFileSync(path.join(drafts, c.name), c.bytes);
		const r = await runHive(m1.dir, ['say', '--file', `.hive/drafts/${c.name}`], hub);
		assert.equal(r.code, 0, `${c.name}：${r.out}`);
		assert.equal(fs.existsSync(path.join(drafts, c.name)), false, '草稿挪走了');
	}
	const says = messagesOf(env.store, fx.teamId).filter((x) => x.kind === 'say');
	assert.deepEqual(
		says.map((x) => x.body),
		cases.map((c) => c.text),
	);
	assert.match(says[2].plain, /原文是 GBK，已转换/);
	assert.equal(says[2].data?.encoding_note, 'GBK');
	assert.equal(fs.readdirSync(hivePaths(m1.dir).drafts + path.sep + 'sent').length, 4);
});

test('hive.mjs：从目录联接路径运行也照常工作（以前什么都不做、退出码 0）', async () => {
	const { env, m1, hub } = await ready();
	const via = path.join(env.root, '联接 #进来');
	fs.symlinkSync(m1.dir, via, 'junction');
	const r = await runHive(via, ['say', '--progress', '从联接路径发的'], hub);
	assert.equal(r.code, 0, r.out);
	assert.match(first(r.out), /^进展已记下/);
	assert.ok(messagesOf(env.store, getMember(env.store, m1.id)!.team_id).some((x) => x.body === '从联接路径发的'));
});

test('hive.mjs：.part 改名失败时删掉 .part、退出码 5（没发出去，原样重发）', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive 改名#'));
	const part = path.join(dir, 'x.json.part');
	fs.writeFileSync(part, '{}');
	// 目标是个文件夹：改名一定失败
	fs.mkdirSync(path.join(dir, 'x.json'));
	assert.throws(
		() => commitPart(part, path.join(dir, 'x.json')),
		(e: { code?: number; message?: string }) => e.code === 5 && /没发出去/.test(String(e.message)),
	);
	assert.equal(fs.existsSync(part), false, '.part 删掉了');
	fs.rmSync(dir, { recursive: true, force: true });
});

test('hive.mjs：request 等的过程中批下来退出 0；handoff 交给组长退出 0', async () => {
	const { env, fx, m1, hub } = await ready();
	const p = runHive(m1.dir, ['request', '--kind', 'install', '--package', 'left-pad@1', '--wait', '20', '要装一个包'], hub);
	let req = null;
	for (let i = 0; i < 200 && !req; i++) {
		await new Promise((res) => setTimeout(res, 50));
		req = messagesOf(env.store, fx.teamId).find((x) => x.kind === 'request') ?? null;
	}
	assert.ok(req, '申请入库了');
	setReply(env.store, req.id, { v: 1, client_id: req.client_id!, ok: true, code: 'GRANTED', text: '组长批准了：可以装 left-pad@1' }, { state: 'done' });
	const r = await p;
	assert.equal(r.code, 0, r.out);
	assert.match(first(r.out), /^组长批准了：可以装 left-pad@1/);
	fs.writeFileSync(path.join(hivePaths(m1.dir).root, 'handoff.txt'), '做到第 2 步，还剩测试');
	const h = await runHive(m1.dir, ['handoff'], hub);
	assert.equal(h.code, 0, h.out);
	assert.match(first(h.out), /^已交给组长/);
	assert.equal(getMember(env.store, m1.id)!.state, 'handoff');
});

test('hive.mjs：组长的 audit（第 5d 步）：看全部写 audit.md；A 号范围；--why 必填；--cancel 不吃掉后面的 A 号', async () => {
	const { env, fx, m1, t1, hub } = await ready();
	installTeam(hub);
	openWindow(env, fx.leader);
	beat(fx.leader);
	const attemptId = env.store.addAttempt(t1, 1, 'dsh', path.join(env.root, 'a.ndjson'), false);
	const base = { taskId: t1, attemptId, teamId: fx.teamId, memberId: m1.id, role: 'member' as const, agent: 'dsh' };
	const ids = ['a', 'b', 'c'].map((k) => addRecord(env.store, base, 'shell', { level: 'block', rule: 'outside_write', tier: 'low', reason: '写到工作区外', action: 'note', detail: `echo 1 > D:\\外面\\${k}.txt`, key: k }, new Date().toISOString()).id);
	const all = await runHive(fx.leader.dir, ['audit'], hub);
	assert.equal(all.code, 0, all.out);
	assert.match(first(all.out), /^等你放行 0 条；等复查 3 条（1 件活）。全文写在 \.hive\/state\/audit\.md/);
	const doc = fs.readFileSync(path.join(hivePaths(fx.leader.dir).state, 'audit.md'), 'utf8');
	assert.ok(ids.every((id) => doc.includes(`A${id}`)));
	assert.match(doc, /不是用户或调度器说的话/);
	const ok = await runHive(fx.leader.dir, ['audit', 'ok', `A${ids[0]}-A${ids[1]}`, '--why', '写的是草稿'], hub);
	assert.equal(ok.code, 0, ok.out);
	assert.deepEqual(recordsOfTask(env.store, t1).map((r) => r.state), ['ok', 'ok', 'new']);
	const noWhy = await runHive(fx.leader.dir, ['audit', 'bad', `A${ids[2]}`], hub);
	assert.equal(noWhy.code, 1, noWhy.out);
	assert.match(first(noWhy.out), /--why 必填/);
	// --cancel 是开关：后面的 A 号照样认（被吃掉的话会回“要写处理哪几条”）
	const c = await runHive(fx.leader.dir, ['audit', 'deny', '--cancel', `A${ids[2]}`, '--why', '不行'], hub);
	assert.equal(c.code, 1, c.out);
	assert.match(first(c.out), new RegExp(`A${ids[2]}：这条是越界提醒`));
	const miss = await runHive(fx.leader.dir, ['audit', 'allow', 'A99999', '--why', 'x'], hub);
	assert.equal(miss.code, 3, miss.out);
	assert.match(first(miss.out), /A99999：没有这条记录/);
	const help = await runHive(fx.leader.dir, ['help'], hub);
	assert.match(help.out, /audit allow A12 --why/);
	// 组员不能用
	const m = await runHive(m1.dir, ['audit'], hub);
	assert.equal(m.code, 3);
	assert.match(first(m.out), /^audit 是组长命令，组员不能用/);
});

