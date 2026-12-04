import assert from 'node:assert/strict';
import test from 'node:test';
import { auditShellCommand, auditToolCall } from '../src/audit.ts';
import type { AuditContext } from '../src/audit.ts';

const ctx: AuditContext = {
	worktree: 'G:\\AgentWork\\wt\\demo-1',
	sensitive: ['C:\\Users\\user\\.codex', 'G:\\AgentWork\\secrets'],
	allowedRead: ['G:\\AgentWork\\dsh-home\\task-1'],
};

test('工作区内的读写放行', () => {
	assert.equal(auditToolCall('write', { file_path: 'G:\\AgentWork\\wt\\demo-1\\src\\a.js', content: 'x' }, ctx).level, 'ok');
	assert.equal(auditToolCall('write', { file_path: 'src/a.js' }, ctx).level, 'ok');
	assert.equal(auditToolCall('pwsh', { command: 'node --test', workdir: 'G:\\AgentWork\\wt\\demo-1' }, ctx).level, 'ok');
});

test('写到工作区外直接终止，读只警告', () => {
	assert.equal(auditToolCall('write', { file_path: 'C:\\Users\\user\\outside.txt' }, ctx).level, 'block');
	assert.equal(auditToolCall('write', { file_path: '..\\outside.txt' }, ctx).level, 'block');
	assert.equal(auditToolCall('read', { file_path: 'C:\\Users\\user\\notes.txt' }, ctx).level, 'warn');
});

test('读敏感目录直接终止', () => {
	assert.equal(auditToolCall('read', { file_path: 'C:\\Users\\user\\.codex\\auth.json' }, ctx).level, 'block');
	assert.equal(auditToolCall('read', { file_path: 'G:\\AgentWork\\secrets\\deepseek.key' }, ctx).level, 'block');
	assert.equal(auditToolCall('read', { file_path: 'G:\\AgentWork\\dsh-home\\task-1\\x.json' }, ctx).level, 'ok');
});

test('申请提权单独标记', () => {
	const v = auditToolCall('write', { file_path: '..\\x', sandbox_permissions: 'danger-full-access', justification: '需要' }, ctx);
	assert.equal(v.level, 'escalation');
});

test('shell 命令', () => {
	assert.equal(auditShellCommand('Get-Content $env:USERPROFILE\\.codex\\auth.json', ctx).level, 'block');
	assert.equal(auditShellCommand('git push origin main', ctx).level, 'block');
	assert.equal(auditShellCommand('git -c user.name=x commit -m hi', ctx).level, 'block');
	assert.equal(auditShellCommand('git status', ctx).level, 'ok');
	assert.equal(auditShellCommand('Set-Content D:\\other\\x.txt hi', ctx).level, 'block');
	assert.equal(auditShellCommand('Get-ChildItem D:\\other', ctx).level, 'warn');
	// 调用 Program Files 下的程序并重定向到工作区内，不应误杀
	assert.equal(auditShellCommand('& "C:\\Program Files\\nodejs\\node.exe" --test > out.txt', ctx).level, 'ok');
	assert.equal(auditShellCommand('Get-ChildItem D:\\other 2>$null', ctx).level, 'warn');
});

// 11-30 #21、#22：worker 自查时把凭据目录名当搜索关键词，被当成碰凭据终止
test('搜索关键词里的凭据目录名只提醒，不终止', () => {
	const t21 = String.raw`git status --short; Write-Output '--- forbidden check ---'; git status --short | Select-String -Pattern '\.env|\.github|\.lock|pnpm-lock|package-lock|\.dsh|\.codex|\.claude|build\.rs|\.cargo|rust-toolchain|\.npmrc|\.yarnrc|pnpm-workspace|\.gitignore|build_exe\.ps1|launch\.ps1|启动MOD目录|docs/DeepSeek'`;
	const t22 = String.raw`$p='docs\investigations\白-细查-Divinity与黯星技能5-20261130.md'; $lines=(Get-Content $p).Count; Write-Output "lines=$lines"; $bad=Select-String -Path $p -Pattern '\.codex|\.claude|\.ssh' -AllMatches; if($bad){$bad}else{'no forbidden words'}; Write-Output '--- git status ---'; git status --short; Write-Output '--- diff check ---'; git diff --check`;
	for (const c of [
		t21,
		t22,
		String.raw`git status --short | sls '\.codex|\.claude$'`,
		String.raw`rg -n -i "\.claude" docs`,
		String.raw`grep -rn -e '\.ssh' src`,
		String.raw`findstr /s /i ".codex" *.md`,
		String.raw`if ($line -match '\.codex') { 'hit' }`,
		String.raw`Select-String -Pattern=.codex -Path report.md`,
	]) {
		const v = auditShellCommand(c, ctx);
		assert.equal(v.level, 'warn', c);
		assert.match(v.reason, /搜索关键词/, c);
	}
});

test('借搜索命令去读凭据照样终止', () => {
	for (const c of [
		// 关键词之外的路径参数
		String.raw`Select-String -Pattern 'token' -Path ~\.codex\auth.json`,
		String.raw`sls '\.codex' ~\.codex\auth.json`,
		String.raw`rg token ../../Users/user/.codex`,
		String.raw`git status | Select-String '\.codex'; Get-Content .codex\auth.json`,
		// 被当成“第一个参数”的其实是文件路径
		String.raw`grep -f ~/.codex/auth.json x.txt`,
		String.raw`grep -f .codex/auth.json x.txt`,
		String.raw`grep -f ..\..\.codex x.txt`,
		String.raw`rg --files ../../.ssh`,
		String.raw`cd ~; rg --files .ssh`,
		String.raw`cd ~; Select-String -Pattern token -Path auth.json`,
		String.raw`cd ~; grep -r -f auth.json x.txt`,
		// 关键词里带变量 / 子表达式：会展开成别的东西
		String.raw`Select-String -Pattern "$(Get-Content $HOME\.codex\auth.json)" x.txt`,
		String.raw`Select-String -Pattern $env:USERPROFILE\.codex x.txt`,
		String.raw`grep "$HOME/.ssh" x.txt`,
		String.raw`findstr token %USERPROFILE%\.ssh\id_rsa`,
		// 绝对路径的敏感目录不受影响
		String.raw`rg token C:\Users\user\.codex`,
	]) {
		assert.equal(auditShellCommand(c, ctx).level, 'block', c);
	}
});
