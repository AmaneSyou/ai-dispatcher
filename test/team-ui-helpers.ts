// 第 5b 步挑错（测试质量 3）：把 ui/app.js 工作组那一段放进假 DOM 里跑（照 team-api-fix.test.ts 的 loadUi 抄一份，
// 多导出几个函数：等批卡片、合主干按钮、顶栏）。不改原来那份，免得动到原有测试
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { CODE_ROOT } from '../src/config.ts';

const START = '// ==== 工作组页（第 4 步）开始 ====';
const END = '// ==== 工作组页（第 4 步）结束 ====';
export type Fake = {
	tag: string;
	kids: unknown[];
	attrs: Record<string, string>;
	open: boolean;
	listeners: Record<string, ((e: unknown) => void)[]>;
	textContent: string;
};

// 第 5d 步第三段：“审计分级”那一段（等放行卡片、越界记录）放在工作组页这一段的末尾；o.audit = 多导出那几个函数
export function loadUi(globals: Record<string, unknown> = {}, o: { audit?: boolean } = {}) {
	const src = fs.readFileSync(path.join(CODE_ROOT, 'ui', 'app.js'), 'utf8');
	const mod = src.slice(src.indexOf(START), src.indexOf(END));
	const reg = new Map<string, unknown>();
	class FakeNode {}
	class FakeEl extends FakeNode {
		tag: string;
		kids: unknown[] = [];
		attrs: Record<string, string> = {};
		dataset: Record<string, string> = {};
		listeners: Record<string, ((e: unknown) => void)[]> = {};
		className = '';
		value = '';
		open = false;
		hidden = false;
		disabled = false;
		checked = false;
		selected = false;
		scrollHeight = 0;
		scrollTop = 0;
		clientHeight = 0;
		parentElement: FakeEl | null = null;
		constructor(tag: string) {
			super();
			this.tag = tag;
		}
		set textContent(v: string) {
			this.kids = [String(v)];
		}
		get textContent(): string {
			return this.kids.map((k) => (typeof k === 'string' ? k : (k as FakeEl).textContent)).join('');
		}
		set innerHTML(_v: string) {
			throw new Error('工作组页不该用 innerHTML');
		}
		get firstChild() {
			return this.kids[0] ?? null;
		}
		get childNodes() {
			return this.kids;
		}
		get children() {
			return this.kids.filter((k) => k instanceof FakeEl);
		}
		get options() {
			return this.kids.filter((k) => k instanceof FakeEl && k.tag === 'option');
		}
		append(...c: unknown[]) {
			for (const x of c) if (x instanceof FakeEl) x.parentElement = this;
			this.kids.push(...c);
		}
		appendChild(c: unknown) {
			this.append(c);
			return c;
		}
		replaceChildren(...c: unknown[]) {
			this.kids = [];
			this.append(...c);
		}
		contains(x: unknown): boolean {
			return x === this || this.kids.some((k) => k instanceof FakeEl && k.contains(x));
		}
		setAttribute(k: string, v: string) {
			this.attrs[k] = v;
			if (k === 'id') reg.set(v, this);
		}
		addEventListener(type: string, f: (e: unknown) => void) {
			(this.listeners[type] ??= []).push(f);
		}
		remove() {}
	}
	const byId = (id: string) => {
		if (!reg.has(id)) reg.set(id, new FakeEl('div'));
		return reg.get(id);
	};
	const sandbox: Record<string, unknown> = {
		document: { createElement: (t: string) => new FakeEl(t), createTextNode: (s: string) => String(s), activeElement: null, querySelector: () => byId('__teamstrip') },
		Node: FakeNode,
		localStorage: { getItem: () => null, setItem: () => {} },
		$: byId,
		toast: () => {},
		fmt: (n: number) => String(n),
		usd: (n: number) => `$${n}`,
		when: (s: string) => String(s),
		openTask: () => {},
		switchTab: () => {},
		confirm: () => true,
		prompt: () => '',
		AGENT_NAME: {},
		state: { teams: [], tasks: [] },
		api: async () => ({}),
		...globals,
	};
	vm.createContext(sandbox);
	vm.runInContext(`${mod}\n;globalThis.__ui = { teamUi, loadTeam, renderTeam, drawTeam, drawTimeline, teamApi, pickTeam, drawTeamCards, alertCard, msgRow, mergeMainFlow, drawTop${o.audit ? ', auditHoldCard, auditRow, taskAuditBox, auditSection, switchesText, capsWho, cmdPre' : ''} };`, sandbox);
	return { sandbox, ui: sandbox.__ui as Record<string, any>, reg, FakeEl };
}
