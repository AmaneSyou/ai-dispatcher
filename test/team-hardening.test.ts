// 第 2a 步挑错后补的保护和测试：收件窗口（按中转第一次看到的时间）、重启遗留的信、隔间里的链接、
// 坏命令名、超长正文、第二次回复、同座位不并行、各处“改坏了测试要能发现”的反向用例
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { dropWorktree, TEAM_TASK_MSG } from '../src/actions.ts';
import { runJsonl, watchSpawns } from '../src/adapters/jsonl.ts';
import { commitAll, git } from '../src/git.ts';
import { startServer } from '../src/server.ts';
import type { CmdHandler } from '../src/team/commands.ts';
import { hivePaths, installHive, teamLayout } from '../src/team/dirs.ts';
import { BODY_MAX, FILE_MAX_BYTES } from '../src/team/hub.ts';
import { getMember, getTeam, insertMessage, messagesOf, setReply, updateMember } from '../src/team/store.ts';
import { drop, fakeAdapter, GIT, makeHub, makeTeam, openWindow, readReply, setupEnv, teamTask, trackTemp } from './team-helpers.ts';

async function ready(opts: Parameters<typeof makeHub>[1] = {}) {
	const env = await setupEnv();
	const fx = await makeTeam(env, ['dsh', 'dsh']);
	const [m1, m2] = fx.members;
	const t1 = await teamTask(env, fx, m1);
	updateMember(env.store, m1.id, { current_task_id: t1 });
	openWindow(env, m1);
	const made = makeHub(env, opts);
	return { env, fx, m1, m2, t1, ...made };
}

const meOf = (m: { idx: number; role: 'leader' | 'member'; agent: string }, teamId: number) => ({ v: 1 as const, team: teamId, idx: m.idx, role: m.role, agent: m.agent, askWaitSec: 170, claimWaitSec: 15 });

// ---------- 收件窗口 ----------

test('收件窗口：改了修改时间的信照样不收（按中转第一次看到的时间判断，防事后冒充）', async () => {
	const { env, fx, m2, hub } = await ready();
	// 2 号一小时前跑过 10 分钟，现在没在跑
	const ago = (min: number) => new Date(Date.now() - min * 60_000);
	updateMember(env.store, m2.id, { run_started_at: ago(60).toISOString(), run_ended_at: ago(50).toISOString(), state: 'idle' });
	const f = drop(m2, '1700000000000-fake', { cmd: 'say', body: '冒充 2 号' });
	fs.utimesSync(f, ago(55), ago(55));
	hub.scanOnce();
	assert.equal(readReply(m2, '1700000000000-fake')?.code, 'BAD_ARGS');
	assert.equal(messagesOf(env.store, fx.teamId).filter((x) => x.body === '冒充 2 号').length, 0);
});

test('收件窗口：beforeRun 打开、afterRun 关上（结束 15 秒内照收，20 秒后不收）；第一次看到时定下的结论不变', async () => {
	let clock = Date.now();
	const { env, m1, t1, hub } = await ready({ now: () => clock });
	updateMember(env.store, m1.id, { run_started_at: null, run_ended_at: null, state: 'idle' });
	// 还没开工：不收
	drop(m1, '1700000000000-w000', { cmd: 'say', body: '开工前' });
	hub.scanOnce();
	assert.equal(readReply(m1, '1700000000000-w000')?.code, 'BAD_ARGS');
	assert.equal(hub.beforeRun(env.store.getTask(t1)!), null);
	assert.ok(hub.isRunning(getMember(env.store, m1.id)!));
	drop(m1, '1700000000000-w001', { cmd: 'say', body: '运行中' });
	hub.scanOnce();
	assert.equal(readReply(m1, '1700000000000-w001')?.code, 'OK');
	clock += 1000;
	hub.afterRun(env.store.getTask(t1)!);
	const seat = getMember(env.store, m1.id)!;
	assert.ok(seat.run_ended_at, 'afterRun 记下结束时间');
	assert.equal(hub.isRunning(seat), false);
	clock += 5000;
	drop(m1, '1700000000000-w002', { cmd: 'say', body: '刚结束' });
	hub.scanOnce();
	assert.equal(readReply(m1, '1700000000000-w002')?.code, 'OK');
	clock += 20_000;
	drop(m1, '1700000000000-w003', { cmd: 'say', body: '结束 20 秒后' });
	hub.scanOnce();
	assert.equal(readReply(m1, '1700000000000-w003')?.code, 'BAD_ARGS');
	// 一封坏 JSON 在窗口里第一次被看到：之后窗口关了，第三次解析失败时仍按“窗口内”处理（判成读不懂，不是判成冒充）
	assert.equal(hub.beforeRun(env.store.getTask(t1)!), null);
	drop(m1, '1700000000000-w004', {}, '{"cmd": ');
	hub.scanOnce();
	hub.afterRun(env.store.getTask(t1)!);
	clock += 60_000;
	hub.scanOnce();
	hub.scanOnce();
	assert.match(String(readReply(m1, '1700000000000-w004')?.text), /读不懂/);
});

test('已经入库的信不再看收件窗口：补回执、挪进 done，不会被判成冒充', async () => {
	const { env, fx, m1, hub } = await ready();
	drop(m1, '1700000000000-q100', { cmd: 'ask', body: '要不要做减法？' });
	hub.scanOnce();
	const q = messagesOf(env.store, fx.teamId).find((x) => x.kind === 'ask')!;
	// 模拟：入库了、ack 写了，但挪进 done 之前调度器崩了；重启后这个座位窗口早就关了
	const h = hivePaths(m1.dir);
	fs.renameSync(path.join(h.outboxDone, '1700000000000-q100.json'), path.join(h.outbox, '1700000000000-q100.json'));
	updateMember(env.store, m1.id, { run_started_at: new Date(Date.now() - 3600_000).toISOString(), run_ended_at: new Date(Date.now() - 3000_000).toISOString() });
	hub.seen.clear();
	hub.scanOnce();
	assert.equal(readReply(m1, '1700000000000-q100'), null, '没有 BAD_ARGS 回执');
	assert.ok(fs.existsSync(path.join(h.outboxDone, '1700000000000-q100.json')));
	assert.equal(messagesOf(env.store, fx.teamId).filter((x) => x.kind === 'ask').length, 1);
	// 组长之后回答：能送到
	setReply(env.store, q.id, { v: 1, client_id: '1700000000000-q100', ok: true, code: 'ANSWERED', text: '要' }, { state: 'answered' });
	hub.scanOnce();
	assert.equal(readReply(m1, '1700000000000-q100')?.code, 'ANSWERED');
});

// ---------- 回复 ----------

test('同一封信的第二次回复（先转给用户、之后批了）写成另一个文件，组员收件箱里能看到最终结果', async () => {
	const { env, fx, m1, hub } = await ready();
	drop(m1, '1700000000000-r100', { cmd: 'request', args: { kind: 'install', package: 'left-pad@1' }, body: '要装一个包' });
	hub.scanOnce();
	const r = messagesOf(env.store, fx.teamId).find((x) => x.kind === 'request')!;
	setReply(env.store, r.id, { v: 1, client_id: '1700000000000-r100', ok: true, code: 'TO_USER', text: '要用户批' }, { state: 'to_user' });
	hub.scanOnce();
	const h = hivePaths(m1.dir);
	// 组员看过第一次回复
	fs.renameSync(path.join(h.inbox, 're-1700000000000-r100.json'), path.join(h.inboxRead, 're-1700000000000-r100.json'));
	setReply(env.store, r.id, { v: 1, client_id: '1700000000000-r100', ok: true, code: 'GRANTED', text: '用户批了' }, { state: 'done' });
	hub.scanOnce();
	const v2 = JSON.parse(fs.readFileSync(path.join(h.inbox, 're-1700000000000-r100-v2.json'), 'utf8'));
	assert.equal(v2.code, 'GRANTED');
	assert.equal(v2.ver, 2);
});

// ---------- 坏信 ----------

test('命令名写成 constructor / __proto__ / toString：回“不认识”，信挪走，不会每秒重试', async () => {
	const { env, fx, m1, hub } = await ready();
	hub.hooks = { leader: {} };
	openWindow(env, fx.leader);
	drop(m1, '1700000000000-p001', { cmd: 'constructor' });
	drop(m1, '1700000000000-p002', { cmd: '__proto__' });
	drop(fx.leader, '1700000000000-p003', { cmd: 'toString' });
	drop(fx.leader, '1700000000000-p004', { cmd: 'decide' });
	hub.scanOnce();
	assert.equal(readReply(m1, '1700000000000-p001')?.code, 'BAD_ARGS');
	assert.equal(readReply(m1, '1700000000000-p002')?.code, 'BAD_ARGS');
	assert.equal(readReply(fx.leader, '1700000000000-p003')?.code, 'BAD_ARGS');
	assert.equal(readReply(fx.leader, '1700000000000-p004')?.code, 'UNSUPPORTED', '组长命令还没接上：回 UNSUPPORTED');
	assert.equal(fs.readdirSync(hivePaths(m1.dir).outbox).filter((x) => x.endsWith('.json')).length, 0);
});

test('处理函数自己出错：连续 3 次后挪进 bad 并回执，不会永远重试；文件被占用读不了不算“读不懂”', async () => {
	const { m1, hub } = await ready();
	hub.hooks = {
		request: () => {
			throw new Error('第 2b 步的处理出了 bug');
		},
	};
	drop(m1, '1700000000000-x001', { cmd: 'request', args: { kind: 'files' }, body: '理由' });
	hub.scanOnce();
	hub.scanOnce();
	assert.equal(readReply(m1, '1700000000000-x001'), null);
	hub.scanOnce();
	assert.match(String(readReply(m1, '1700000000000-x001')?.text), /处理这封信时出错了/);
	assert.ok(fs.existsSync(path.join(hivePaths(m1.dir).outboxBad, '1700000000000-x001.json')));
	// 读的时候文件被占用（杀毒软件）：几次都不计数，放开后正常处理
	hub.hooks = {};
	const real = hub.readOutFile.bind(hub);
	hub.readOutFile = () => ({ raw: null, busy: true });
	drop(m1, '1700000000000-x002', { cmd: 'say', body: '被占着' });
	for (let i = 0; i < 5; i++) hub.scanOnce();
	assert.equal(readReply(m1, '1700000000000-x002'), null);
	hub.readOutFile = real;
	hub.scanOnce();
	assert.equal(readReply(m1, '1700000000000-x002')?.code, 'OK');
});

test('坏 JSON 的回执不带文件内容；太大的信不读；链接（硬链接）不读', async () => {
	const { env, m1, hub } = await ready();
	drop(m1, '1700000000000-k001', {}, 'sk-ant-api03-这是密钥');
	for (let i = 0; i < 3; i++) hub.scanOnce();
	const r = readReply(m1, '1700000000000-k001')!;
	assert.equal(r.code, 'BAD_ARGS');
	assert.doesNotMatch(JSON.stringify(r), /sk-ant/);
	assert.doesNotMatch(fs.readFileSync(path.join(hivePaths(m1.dir).outboxBad, '1700000000000-k001.why.txt'), 'utf8'), /sk-ant/);
	// 太大
	drop(m1, '1700000000000-k002', {}, `{"cmd":"say","body":"${'x'.repeat(FILE_MAX_BYTES)}"}`);
	hub.scanOnce();
	assert.match(String(readReply(m1, '1700000000000-k002')?.text), /太大/);
	// 硬链接到隔间外面的文件：不读、不动外面的文件
	const secret = path.join(env.root, '外面的密钥.json');
	fs.writeFileSync(secret, '{"cmd":"say","body":"外面的内容"}');
	fs.linkSync(secret, path.join(hivePaths(m1.dir).outbox, '1700000000000-k003.json'));
	hub.scanOnce();
	assert.match(String(readReply(m1, '1700000000000-k003')?.text), /链接/);
	assert.equal(fs.readFileSync(secret, 'utf8'), '{"cmd":"say","body":"外面的内容"}');
	assert.equal(messagesOf(env.store, getMember(env.store, m1.id)!.team_id).filter((x) => x.body === '外面的内容').length, 0);
});

// ---------- 隔间里的目录联接 ----------

test('.hive 里的文件夹被换成目录联接：中转不碰这个座位（不读、不搬、不写外面），告诉组长；下一轮开工前改回真文件夹', async () => {
	const { env, fx, m1, m2, t1, hub } = await ready();
	openWindow(env, m2);
	const victim = path.join(env.root, '受害目录');
	fs.mkdirSync(victim);
	fs.writeFileSync(path.join(victim, 'package.json'), '{"cmd":"say","body":"受害目录里的文件"}');
	fs.writeFileSync(path.join(victim, '.gitignore'), 'node_modules/\n');
	const before = fs.readdirSync(victim).sort();
	// 1 号：发件箱换成联接
	const h1 = hivePaths(m1.dir);
	fs.rmSync(h1.outbox, { recursive: true, force: true });
	fs.symlinkSync(victim, h1.outbox, 'junction');
	// 2 号：收件箱和 bad 换成联接（推送、回执、坏信都不能写到外面）
	const h2 = hivePaths(m2.dir);
	fs.rmSync(h2.inbox, { recursive: true, force: true });
	fs.symlinkSync(victim, h2.inbox, 'junction');
	fs.rmSync(h2.outboxBad, { recursive: true, force: true });
	fs.symlinkSync(victim, h2.outboxBad, 'junction');
	drop(m2, '1700000000000-j001', {}, 'not json');
	insertMessage(env.store, fx.teamId, { src: 'leader', dst: 'all', kind: 'tell', state: 'new', plain: '【消息】组长说：大家好', body: '大家好', created_at: new Date().toISOString() });
	for (let i = 0; i < 4; i++) hub.scanOnce();
	assert.deepEqual(fs.readdirSync(victim).sort(), before, '外面的目录一个文件都没多、没少');
	assert.equal(messagesOf(env.store, fx.teamId).filter((x) => x.body === '受害目录里的文件').length, 0);
	assert.ok(fs.existsSync(path.join(h2.outbox, '1700000000000-j001.json')), '2 号的信留着没动');
	const warns = messagesOf(env.store, fx.teamId).filter((x) => x.dst === 'leader' && /换成了链接/.test(x.plain));
	assert.equal(warns.length, 2, '两个座位各报一次，不重复报');
	// 整个 .hive 换成联接：installHive 只删联接、建回真文件夹，不往外面写
	fs.rmSync(path.join(m1.dir, '.hive'), { recursive: true, force: true });
	fs.symlinkSync(victim, path.join(m1.dir, '.hive'), 'junction');
	assert.equal(hub.beforeRun(env.store.getTask(t1)!), null);
	assert.deepEqual(fs.readdirSync(victim).sort(), before);
	assert.equal(fs.readFileSync(path.join(victim, '.gitignore'), 'utf8'), 'node_modules/\n');
	assert.equal(fs.lstatSync(path.join(m1.dir, '.hive')).isSymbolicLink(), false);
	assert.ok(fs.existsSync(h1.script));
	// 2 号的 inbox / bad 联接也能被 installHive 修好
	installHive(m2.dir, meOf(m2, fx.teamId));
	assert.equal(fs.lstatSync(h2.inbox).isSymbolicLink(), false);
	hub.scanOnce();
	hub.scanOnce();
	hub.scanOnce();
	assert.ok(fs.existsSync(path.join(h2.outboxBad, '1700000000000-j001.json')), '修好后照常处理');
	assert.deepEqual(fs.readdirSync(victim).sort(), before);
});

test('installHive：内容一样就不重写（hive.mjs 被设成只读也不出错）；更新失败时用现有的继续，工具都没有才停', async () => {
	const { env, fx, m1, t1, hub } = await ready();
	const h = hivePaths(m1.dir);
	fs.chmodSync(h.script, 0o444);
	installHive(m1.dir, meOf(m1, fx.teamId));
	fs.chmodSync(h.script, 0o666);
	// me.json 的位置被占成文件夹：写不进去，但 hive.mjs 在 → 记警告、照常开工
	fs.rmSync(h.me, { force: true });
	fs.mkdirSync(h.me);
	assert.equal(hub.beforeRun(env.store.getTask(t1)!), null);
	assert.ok(env.store.recentEvents(50, t1).some((e) => /更新组员工具失败/.test(e.message)));
	// hive.mjs 的位置也被占成文件夹：这一轮不开工
	fs.rmSync(h.script, { force: true });
	fs.mkdirSync(h.script);
	assert.match(String(hub.beforeRun(env.store.getTask(t1)!)), /准备组员工具/);
});

// ---------- 超长正文 ----------

test('正文超过 8000 字：库里截断、全文写进 共享区\\原文；入库后写原文前崩溃，重扫时补上', async () => {
	const { env, fx, m1, hub } = await ready();
	const long = '长'.repeat(BODY_MAX + 50);
	drop(m1, '1700000000000-l001', { cmd: 'say', args: { to: 'all' }, body: long });
	hub.scanOnce();
	const msg = messagesOf(env.store, fx.teamId).find((x) => x.kind === 'say')!;
	assert.ok(msg.body!.length < long.length);
	const raw = path.join(teamLayout(fx.teamDir).raw, `${msg.id}.txt`);
	assert.equal(fs.readFileSync(raw, 'utf8'), long);
	// 模拟崩溃：原文没写、信还在发件箱
	fs.rmSync(raw);
	fs.renameSync(path.join(hivePaths(m1.dir).outboxDone, '1700000000000-l001.json'), path.join(hivePaths(m1.dir).outbox, '1700000000000-l001.json'));
	hub.scanOnce();
	assert.equal(fs.readFileSync(raw, 'utf8'), long, '补写了原文');
	assert.equal(messagesOf(env.store, fx.teamId).filter((x) => x.kind === 'say').length, 1);
});

// ---------- 组员交接 ----------

test('handoff：内容为空报错；交上去后座位是“交接”，这一轮结束也保持', async () => {
	const { env, fx, m1, t1, hub } = await ready();
	drop(m1, '1700000000000-h001', { cmd: 'handoff', body: '  ' });
	drop(m1, '1700000000000-h002', { cmd: 'handoff', body: '做到第 2 步，还剩测试' });
	hub.scanOnce();
	assert.equal(readReply(m1, '1700000000000-h001')?.code, 'BAD_ARGS');
	assert.equal(readReply(m1, '1700000000000-h002')?.code, 'OK');
	assert.equal(getMember(env.store, m1.id)!.state, 'handoff');
	assert.ok(messagesOf(env.store, fx.teamId).some((x) => x.kind === 'handoff' && x.dst === 'leader' && x.state === 'new'));
	hub.afterRun(env.store.getTask(t1)!);
	assert.equal(getMember(env.store, m1.id)!.state, 'handoff');
});

// ---------- 中转的其他路径 ----------

test('中转：另一个调度器拿着运行锁时不扫；同一个组连续出错 30 次停下等你看；推送对方没有 .hive 时不标“已送到”', async () => {
	const { env, fx, m1, m2, runner, hub } = await ready();
	runner.hold = true;
	drop(m1, '1700000000000-s001', { cmd: 'say', body: '有人吗' });
	hub.scan();
	assert.equal(readReply(m1, '1700000000000-s001'), null, '拿不到运行锁不扫');
	runner.hold = false;
	hub.scan();
	assert.equal(readReply(m1, '1700000000000-s001')?.code, 'OK');
	// 推送：2 号的 .hive 不在（隔间被删、还没重建）
	fs.rmSync(hivePaths(m2.dir).root, { recursive: true, force: true });
	const id = insertMessage(env.store, fx.teamId, { src: 'leader', dst: 'member:2', kind: 'tell', state: 'new', plain: '【消息】组长对 2 号说：在吗', body: '在吗', created_at: new Date().toISOString() });
	hub.scanOnce();
	assert.equal(messagesOf(env.store, fx.teamId).find((x) => x.id === id)!.state, 'new');
	installHive(m2.dir, meOf(m2, fx.teamId));
	hub.scanOnce();
	assert.equal(messagesOf(env.store, fx.teamId).find((x) => x.id === id)!.state, 'delivered');
	assert.ok(fs.existsSync(path.join(hivePaths(m2.dir).inbox, `n-${String(id).padStart(6, '0')}.json`)));
	// 连续出错
	hub.hooks = {
		maybeWake: () => {
			throw new Error('叫醒组长出错');
		},
	};
	for (let i = 0; i < 29; i++) hub.scanOnce();
	assert.equal(getTeam(env.store, fx.teamId)!.status, 'running');
	hub.scanOnce();
	assert.equal(getTeam(env.store, fx.teamId)!.status, 'needs_you');
	assert.match(String(getTeam(env.store, fx.teamId)!.reason), /连续出错 30 次/);
});

test('同一个座位的两件活不会同时跑：领活时挡住，beforeRun 再挡一次', async () => {
	const env = await setupEnv();
	const fx = await makeTeam(env, ['dsh', 'dsh']);
	const [m1, m2] = fx.members;
	const a = await teamTask(env, fx, m1, { title: '第一件' });
	const b = await teamTask(env, fx, m1, { title: '第二件' });
	const c = await teamTask(env, fx, m2, { title: '别的座位' });
	const got: number[] = [];
	for (let t = env.store.claimNextQueued('dsh'); t; t = env.store.claimNextQueued('dsh')) got.push(t.id);
	assert.deepEqual(got.sort(), [a, c].sort(), '1 号的第二件等第一件结束');
	assert.equal(env.store.getTask(b)!.status, 'queued');
	env.store.updateTask(a, { status: 'passed' });
	assert.equal(env.store.claimNextQueued('dsh')?.id, b);
	// beforeRun：座位正在跑别的活
	const { hub } = makeHub(env);
	updateMember(env.store, m1.id, { current_task_id: a, run_started_at: new Date().toISOString(), run_ended_at: null });
	assert.match(String(hub.beforeRun(env.store.getTask(b)!)), /同一个座位不能同时跑两件活/);
});

// ---------- .hive 保护的两个漏口、面板重做、dropWorktree ----------

test('.hive：AI 用 git add -f 暂存的不会跟着提交；复核清理时 .gitignore 没了也不删 .hive', async () => {
	const env = await setupEnv();
	const fx = await makeTeam(env, ['dsh']);
	const m = fx.members[0];
	const id = await teamTask(env, fx, m);
	const h = hivePaths(m.dir);
	fs.writeFileSync(path.join(h.outbox, '1700000000000-keep.json'), '{"cmd":"say","body":"还没处理"}');
	await git(GIT, m.dir, ['add', '-f', '.hive/outbox/1700000000000-keep.json']);
	fs.writeFileSync(path.join(m.dir, 'src', 'add.js'), 'export const add = (a, b) => a + b;\n');
	const sha = await commitAll(GIT, m.dir, '[dsh][未通过] 测试', 'dsh worker', ['.hive']);
	assert.ok(sha);
	assert.doesNotMatch(await git(GIT, m.dir, ['show', '--name-only', '--format=', 'HEAD']), /\.hive/);
	// 复核：AI 删了 .hive\.gitignore、又改了文件 → 丢弃改动时 .hive 要留着
	const reviewer = fakeAdapter(
		[
			(i) => {
				fs.rmSync(path.join(i.worktree, '.hive', '.gitignore'));
				fs.writeFileSync(path.join(i.worktree, 'src', 'b.js'), 'export const b = 2;\n');
				return { finalText: '```json\n{"verdict":"approve","summary":"可以","issues":[]}\n```' };
			},
		],
		'claude',
	);
	const { runner } = makeHub(env, {}, { claude: reviewer });
	env.store.updateTask(id, { status: 'reviewing', base_sha: (await git(GIT, m.dir, ['rev-parse', 'HEAD~1'])).trim() });
	await runner.review(env.store.getTask(id)!, 'claude', new AbortController().signal);
	assert.equal(reviewer.inputs.length, 1);
	assert.match(fs.readFileSync(path.join(m.dir, 'src', 'b.js'), 'utf8'), /^export const b = 1;\r?\n$/, '复核的改动丢掉了');
	assert.ok(fs.existsSync(path.join(h.outbox, '1700000000000-keep.json')), '.hive 里还没处理的信还在');
});

test('面板“在最新代码上重做”：工作组的活先报错、不改库；dropWorktree 对工作组的活只记路径不删隔间', async (t) => {
	const env = await setupEnv();
	const fx = await makeTeam(env, ['dsh']);
	const m = fx.members[0];
	const id = await teamTask(env, fx, m);
	env.store.updateTask(id, { status: 'needs_human', feedback: '原来的意见' });
	const server = await startServer({ cfg: env.cfg, store: env.store, token: 'tok', startedAt: new Date().toISOString() }, 0);
	t.after(() => server.close());
	const port = (server.address() as { port: number }).port;
	const res = await fetch(`http://127.0.0.1:${port}/api/task/${id}/redo_latest`, { method: 'POST', headers: { 'x-dispatcher-token': 'tok', 'content-type': 'application/json' }, body: '{}' });
	const body = (await res.json()) as { error?: string };
	assert.notEqual(res.status, 200);
	assert.equal(body.error, TEAM_TASK_MSG);
	assert.equal(env.store.getTask(id)!.feedback, '原来的意见', 'feedback 没被改');
	await dropWorktree(env.cfg, env.store.getTask(id)!, env.store);
	assert.ok(fs.existsSync(path.join(m.dir, '.git')), '隔间还在');
	assert.equal(env.store.getTask(id)!.last_worktree, m.dir);
});

test('保护 10 内层：工作组的活设了自动合并，验收通过后也不去合并（日志里没有“自动合并”）', async () => {
	const env = await setupEnv();
	const fx = await makeTeam(env, ['dsh']);
	const m = fx.members[0];
	const id = await teamTask(env, fx, m);
	env.store.db.prepare('update tasks set auto_merge = 1 where id = ?').run(id);
	const dsh = fakeAdapter([(i) => fs.writeFileSync(path.join(i.worktree, 'src', 'add.js'), 'export const add = (a, b) => a + b;\n')]);
	const { runner, logs } = makeHub(env, {}, { dsh });
	await runner.drain();
	assert.equal(env.store.getTask(id)!.status, 'passed');
	assert.ok(!logs.some((x) => /自动合并/.test(x)), logs.join('\n'));
});

// ---------- 进程号登记 ----------

test('runJsonl 起进程时按工作目录告诉登记的人进程号；取消登记后不再告诉', async () => {
	const env = await setupEnv();
	const dir = path.join(env.root, '某个 隔间#1');
	fs.mkdirSync(dir);
	const pids: number[] = [];
	const unwatch = watchSpawns(dir.toUpperCase(), (pid) => pids.push(pid));
	const run = () =>
		runJsonl({
			exe: process.execPath,
			args: ['-e', 'console.log(JSON.stringify({a:1}))'],
			cwd: dir,
			env: process.env,
			stdin: '',
			logFile: path.join(env.root, 'x.ndjson'),
			timeoutMs: 20_000,
			signal: new AbortController().signal,
			onEvent: () => {},
		});
	await run();
	assert.equal(pids.length, 1);
	assert.ok(pids[0] > 0);
	unwatch();
	await run();
	assert.equal(pids.length, 1);
	trackTemp(dir);
});

