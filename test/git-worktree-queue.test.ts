// 第 5d 步第三段：同一个仓库里同时开好几个工作区（几件活同时开工）不能互相读坏登记目录。
// 原来的错误（fatal: failed to read .git/worktrees/<另一个>/commondir）只在全套测试并发、机器忙时偶尔出现，这里不能稳定复现，
// 只验证“同时开 8 个都成功、git 自己的登记也都在”；临时仓库测完删掉
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createWorktree, git } from '../src/git.ts';

import { GIT } from './team-helpers.ts';

test('同时开 8 个工作区：都成功，git 登记里都有；之后同时删掉也都成功', async (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-queue-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
	const repo = path.join(root, 'repo');
	fs.mkdirSync(repo);
	fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
	await git(GIT, repo, ['init', '-b', 'main']);
	await git(GIT, repo, ['add', '-A']);
	await git(GIT, repo, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'init']);
	const dirs = Array.from({ length: 8 }, (_, i) => path.join(root, `wt-${i}`));
	const res = await Promise.allSettled(dirs.map((d, i) => createWorktree(GIT, repo, 'main', d, `task/${i}`)));
	assert.deepEqual(res.filter((r) => r.status === 'rejected').map((r) => String((r as PromiseRejectedResult).reason)), []);
	const list = await git(GIT, repo, ['worktree', 'list', '--porcelain']);
	for (const d of dirs) assert.ok(fs.existsSync(path.join(d, 'a.txt')), d);
	assert.equal(list.split('\n').filter((l) => l.startsWith('worktree ')).length, 9);
	const rm = await Promise.allSettled(dirs.map((d) => git(GIT, repo, ['worktree', 'remove', '--force', d])));
	assert.deepEqual(rm.filter((r) => r.status === 'rejected').map((r) => String((r as PromiseRejectedResult).reason)), []);
	// 一条失败不卡住后面的
	await assert.rejects(git(GIT, repo, ['worktree', 'remove', path.join(root, '不存在')]));
	await git(GIT, repo, ['worktree', 'prune']);
});
