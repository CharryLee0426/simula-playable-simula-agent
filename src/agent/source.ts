// What the code study reads: every script the page ran plus its HTML, made readable for a model within a budget.
// Pure functions (unit-tested); study.ts calls them.
//
// Playables pack a lot that is not code: pictures, sounds, fonts and models as base64, number tables, word lists, and
// whole third-party libraries. Those are replaced by short placeholders, a library with a licence header by a one-line
// note, and when the code is still over budget (a game bundled with its engine), the chunks that look most like game
// logic are kept — in their original order, with the gaps marked.

export type ScriptIn = { url: string; source: string };
export type PreparedScript = { label: string; chars_in: number; chars_out: number; note?: string };
export type Prepared = { text: string; chars: number; scripts: PreparedScript[] };

const kb = (n: number) => `${Math.max(1, Math.round(n / 1024))} KB`;

/** Replace data that is not code: encoded runs (base64, hex, data: URIs), long number tables, long lists of short strings. */
export function stripData(src: string): string {
	return src
		// no code token is 200 characters of [A-Za-z0-9+/=_-] without punctuation: that is encoded data
		.replace(/(data:[a-z]+\/[-a-z0-9.+]+(?:;[-a-z0-9=]+)*,)?[A-Za-z0-9+/=_-]{200,}/gi, (m, head?: string) => `${head ?? ""}<${kb(m.length)} of encoded data>`)
		.replace(/(?:-?\d+(?:\.\d+)?(?:e-?\d+)?\s*,\s*){120,}-?\d+(?:\.\d+)?(?:e-?\d+)?/gi, (m) => `/* ${m.split(",").length} numbers */ 0`)
		.replace(/(?:(["'])[^"'\n\\]{0,40}\1\s*,\s*){120,}/g, (m) => `/* ${m.split(",").length - 1} short strings */ `);
}

const LIB_HEADER = /^\s*(?:\/\*[\s\S]{0,600}?\*\/|(?:\/\/[^\n]*\n){1,6})/;
const LIB_WORDS = /licen[cs]e|copyright|\(c\)|\bMIT\b|\bBSD\b|apache|github\.com|npmjs/i;
/** A third-party library: a licence header at the top of a script of some size. Returns the header's first line. */
export function libraryName(src: string): string | null {
	if (src.length < 8000) return null;
	const h = src.match(LIB_HEADER)?.[0];
	if (!h || !LIB_WORDS.test(h)) return null;
	const first = h.replace(/^[\s/*!]+/, "").split("\n")[0]!.replace(/\*\/\s*$/, "").trim();
	return first.slice(0, 120) || "third-party library";
}

const GAME_WORDS = /\b(?:score|level|lives?|health|hp|enem(?:y|ies)|player|hero|wave|upgrade|tutorial|game_?over|win|lose|coins?|gold|cta|install|mraid|spawn|damage|combo|boss|tap|swipe|drag|touch\w*|pointer\w*|input|state|phase|mode|update|reward|timer|obstacle|collid\w*|collision|hit|jump|lane|speed|end_?card|retry|revive|bonus|power\w*|shield|bullet|aim|shoot|fire|target|merge|match|grid|board|tile|piece|block|stack|drop|goal|star|hearts?|best|restart|menu|banner|popup|hud)\b/gi;
const ENGINE_WORDS = /\b(?:Matrix[34]|Vector[234]|Quaternion|BufferGeometry|BufferAttribute|WebGL2?Render\w*|uniform\w*|shader\w*|precision|prototype|defineProperty|__esModule|Float32Array|Uint(?:8|16|32)Array|mat[34]|vec[234]|gl_\w+|texture2D|getExtension|bindBuffer|vertexAttrib\w*|polyfill)\b/g;

/** How much a piece of code looks like this game's logic rather than engine/library code (per 1000 characters). */
export function gameScore(code: string): number {
	const g = code.match(GAME_WORDS)?.length ?? 0;
	const e = code.match(ENGINE_WORDS)?.length ?? 0;
	return (g - 0.6 * e) / Math.max(1, code.length / 1000);
}

/** Split code into pieces of about `size` characters at line ends (or at ; and } inside very long minified lines). */
export function chunks(code: string, size = 2500): string[] {
	const out: string[] = [];
	let cur = "";
	const push = () => { if (cur) out.push(cur); cur = ""; };
	for (const line of code.split(/(?<=\n)/)) {
		if (line.length > size * 1.5) {
			push();
			let rest = line;
			while (rest.length > size * 1.5) {
				let cut = -1;
				for (const ch of [";", "}", ","]) { const k = rest.lastIndexOf(ch, size); if (k > size * 0.5) { cut = k + 1; break; } }
				if (cut < 0) cut = size;
				out.push(rest.slice(0, cut));
				rest = rest.slice(cut);
			}
			cur = rest;
			continue;
		}
		if (cur.length + line.length > size) push();
		cur += line;
	}
	push();
	return out;
}

/** The code study's reading material: the page's HTML and every script, labelled, within `budget` characters. */
export function prepareSource(scripts: ScriptIn[], html: string, budget = 240_000): Prepared {
	const seen = new Set<string>();
	const items: { label: string; raw: number; body: string; lib?: string }[] = [];
	scripts.forEach((s, i) => {
		if (seen.has(s.source)) return;
		seen.add(s.source);
		const where = s.url ? (s.url.startsWith("blob:") ? "blob: module/script" : s.url.startsWith("file:") || s.url.startsWith("http") ? "in the page" : s.url.slice(0, 60)) : "eval / injected";
		const lib = libraryName(s.source);
		items.push({ label: `script ${i + 1} (${where})`, raw: s.source.length, body: lib ? "" : stripData(s.source), lib: lib ?? undefined });
	});
	const page = stripData(html).slice(0, 30_000);
	const cap = Math.max(10_000, budget - page.length);
	let left = cap;
	// Everything fits: keep it all. Otherwise pool the chunks of every script, best game-logic score first (a small
	// script is usually the game itself, so it gets a bonus), and keep chunks until the budget is spent.
	const total = items.reduce((s, it) => s + it.body.length, 0);
	const keep = new Map<number, Set<number>>();
	const parts = items.map((it) => (it.body ? chunks(it.body) : []));
	const over = total > cap;
	if (over) {
		const pool: { i: number; k: number; score: number; len: number }[] = [];
		parts.forEach((cs, i) => cs.forEach((c, k) => pool.push({ i, k, len: c.length, score: gameScore(c) + (items[i]!.body.length < 40_000 ? 3 : 0) })));
		pool.sort((a, b) => b.score - a.score);
		for (const p of pool) {
			if (p.len > left) continue;
			left -= p.len;
			if (!keep.has(p.i)) keep.set(p.i, new Set());
			keep.get(p.i)!.add(p.k);
		}
	}
	const out: string[] = [`=== HTML: the page's DOM at boot (inline scripts are listed separately below) ===\n${page}`];
	const report: PreparedScript[] = [];
	items.forEach((it, i) => {
		if (it.lib) {
			out.push(`=== ${it.label} · ${kb(it.raw)} · third-party library, omitted: ${it.lib} ===`);
			report.push({ label: it.label, chars_in: it.raw, chars_out: 0, note: `library: ${it.lib}` });
			return;
		}
		const cs = parts[i]!;
		const kept = over ? keep.get(i) ?? new Set<number>() : new Set(cs.map((_, k) => k));
		let body = "";
		let gap = 0;
		cs.forEach((c, k) => {
			if (kept.has(k)) {
				if (gap) body += `\n/* … ${kb(gap)} omitted (engine or library code) … */\n`;
				gap = 0;
				body += c;
			} else gap += c.length;
		});
		if (gap) body += `\n/* … ${kb(gap)} omitted (engine or library code) … */\n`;
		const note = kept.size < cs.length ? `${kept.size} of ${cs.length} parts kept (the most game-specific)` : undefined;
		out.push(`=== ${it.label} · ${kb(it.raw)}${note ? ` · ${note}` : ""} ===\n${body}`);
		report.push({ label: it.label, chars_in: it.raw, chars_out: body.length, note });
	});
	const text = out.join("\n\n");
	return { text, chars: text.length, scripts: report };
}
