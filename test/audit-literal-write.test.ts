// 第 5d 步（验收 K13）：cat > 文件 <<'EOF' / @'…'@ | Set-Content 文件 的正文当原样文字，不当命令审计。
// 12-05 Claude 组长写交接时正文里抄了备份包路径，被当成“写到工作区外”整轮终止。
// 要执行的正文（交给 bash / node、接管道、放在 $(…) 里、分隔符不带引号、行尾续行、重新定义了 cat）照旧整段审计
import assert from 'node:assert/strict';
import test from 'node:test';
import type { AuditContext } from '../src/audit.ts';
import { auditShellCommand, stripLiteralWrites } from '../src/audit.ts';

const B = '\\';
const w = (s: string) => s.replaceAll('/', B);
const ctx: AuditContext = { worktree: w('G:/HiveWork/x/组长'), sensitive: [w('G:/AgentWork/secrets')], allowedRead: [] };
const level = (cmd: string) => auditShellCommand(cmd, ctx).level;

test('K13：cat 原样 heredoc 的正文里提到工作区外路径不再终止', () => {
	const cmd = `cat > .hive/drafts/交接.md <<'EOF'\n备份在 \`${w('G:/HiveWork/x/备份/v1.zip')}\`\nEOF\nnode .hive/hive.mjs handoff --file .hive/drafts/交接.md`;
	assert.equal(level(cmd), 'ok');
	// 后置重定向、双引号分隔符、结束行前后有空白
	assert.equal(level(`cat <<"EOF" >> notes.md\n${w('G:/Other/a.txt')}\n  EOF`), 'ok');
	// 正文里提到 alias 只是文字
	assert.equal(level(`cat > a.md <<'EOF'\nalias 写法 ${w('G:/Other/z')}\nEOF`), 'ok');
});

test('K13：PowerShell 单引号 here-string 接 Set-Content 的正文不当命令看', () => {
	assert.equal(level(`@'\n路径 ${w('G:/Other/b.zip')}\n'@ | Set-Content -Path .hive/drafts/n.md -Encoding utf8`), 'ok');
	assert.equal(level(`@'\nx ${w('G:/Other/b.zip')}\n'@ | Out-File notes.md`), 'ok');
});

test('K13：会被执行的正文照旧审计', () => {
	const cases = [
		`cat > a.md <<EOF\n$(rm -rf ${w('G:/Other')})\nEOF`, // 分隔符不带引号：$(…) 会展开
		`cat <<'EOF' | bash\nrm -rf G:/Other\nEOF`, // 接管道给 bash
		`cat <<'EOF' > a.md${B}\n| bash\nrm G:/Other/x\nEOF`, // 行尾续行
		`cat(){ bash; }; cat <<'EOF' > a\nrm G:/Other/x\nEOF`, // 重新定义了 cat
		`cat(){ bash; }\ncat <<'EOF' > a\nrm G:/Other/x\nEOF`,
		`x="$(cat <<'EOF'\nG:/Other/q\nEOF\n)"; echo $x > G:/Other/q`, // 放在 $(…) 里
		`@"\n$(rm G:/Other/x)\n"@ | Set-Content a.md`, // 双引号 here-string 会展开
	];
	for (const c of cases) assert.equal(level(c), 'block', c);
	// 写到哪个文件照查
	assert.equal(level(`cat > ${w('G:/Other/x.md')} <<'EOF'\nhi\nEOF`), 'block');
	// 正文后面的命令照查
	assert.equal(level(`cat > a.md <<'EOF'\nx\nEOF\necho 1 > ${w('G:/Other/y')}`), 'block');
	// 交给 node 的正文不去掉（node 代码里写文件原来就只是 warn，这里确认路径仍被看到）
	assert.equal(level(`node <<'EOF'\nrequire('fs').writeFileSync('G:/Other/x','1')\nEOF`), 'warn');
	// PowerShell 管道后面还接了别的
	assert.equal(level(`@'\nrm G:/Other/x\n'@ | Set-Content a.ps1 | iex`), 'block');
});

test('K13：stripLiteralWrites 只换掉正文，开头和结束行原样保留', () => {
	const out = stripLiteralWrites(`cat > a.md <<'EOF'\n秘密 G:/X\nEOF\necho done`);
	assert.equal(out, `cat > a.md <<'EOF'\n「原样文字」\nEOF\necho done`);
	assert.equal(stripLiteralWrites('echo hi > a.md'), 'echo hi > a.md');
});
