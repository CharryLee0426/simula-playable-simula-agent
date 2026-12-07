// The code study: before it plays, the agent reads the game's code like a developer would and writes down what an
// expert player knows — controls with their exact thresholds, the flow from boot to end card, rules, hazards,
// features, strategy — plus two tools that let a program play the real-time parts (autopilot.ts):
//
//   probe      an anchor statement in the game's per-frame code and an expression evaluated there every frame, in its
//              scope (closures included): the game's true state, without changing its source (server.py, probe_set)
//   autopilot  decide(s, api, mem): an expert's reflexes as code, run on that state with human reaction time
//
// Both are tried in the live page before they are accepted (anchor found and reached, expression runs, controller
// compiles and answers), and what fails goes back to the model to fix. The probe also computes where key things are on
// screen; those marks are drawn on a screenshot so the model can check its coordinate mapping. When the autopilot
// later fails in play (a life lost, a fail screen), the study gets the state trace that led there and rewrites it.
// Nothing here knows any particular game: everything game-specific comes from reading that game's code.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";
import type { BrowserWorker } from "../browser/worker.ts";
import { ROOT, type Config } from "../config.ts";
import type { Ledger } from "../ledger.ts";
import { chatJson } from "../llm.ts";
import type { Trace } from "../trace.ts";
import { errMsg, writeJson } from "../util/core.ts";
import { compilePolicy, normalizeAction, type HudKeys, type Incident, type Segment } from "./autopilot.ts";
import { prepareSource } from "./source.ts";

/** Bump when the probe/autopilot contract changes: cached studies of an older version are not reused. */
export const STUDY_VERSION = 2;

export type Probe = { anchor: string; expr: string; fail_modes?: string[]; keys?: HudKeys; starts_later?: boolean };
export type AutopilotSpec = { code: string; covers?: string };
export type GameBrief = {
	title: string; genre: string; summary: string; controls: string; flow: string;
	rules: string[]; hazards: string[]; features: string[]; strategy: string[];
	realtime: boolean; probe: Probe | null; autopilot: AutopilotSpec | null;
};
export type Revision = { t: number; trigger: string; diagnosis: string; probe_changed: boolean; ok: boolean; error?: string };
export type Study = {
	version: number; model: string; brief: GameBrief; cached: boolean;
	/** what the probe returned when it was accepted, and where its anchor is */
	probe_check?: { value: unknown; line: number; context: string; url: string };
	verify?: { ok: boolean; problem?: string; marks_image?: string };
	revisions: Revision[];
	source: { chars: number; scripts: { label: string; chars_in: number; chars_out: number; note?: string }[] };
};

// ------------------------------------------------------------------------------------------------ prompts
const codeSystem = (source: string) => `You are an expert game programmer and an expert player of mobile games. You are given the complete source of an HTML5 playable ad (a small mobile game) as it runs in a phone browser: the page's HTML and every script the page executed, in load order. Long data (images, sounds, fonts, models, tables) has been replaced by placeholders, third-party libraries with a licence header are omitted, and in very large bundles only the most game-specific parts are kept (gaps are marked). Read it like a debugger would: find the game loop, the state machine, the input handlers, the update and collision code, the spawn schedule and difficulty curve, the scoring, and how game coordinates map to the screen.

<source>
${source}
</source>`;

export const AUTOPILOT_API = `decide(s, api, mem) is called every frame (30 per second) while the autopilot is in control:
 - s: the probe's value as the player perceives it: the state from api.latency_ms ago (a person's visual reaction time, about 150-320 ms). Never null. Your action happens NOW, so extrapolate everything that moves by that delay (velocities from s, or from api.prev, the previously perceived state about one frame earlier), plus the gesture's own time (a tap lands within ~1 frame; a swipe takes ~150 ms; check in the code whether the game reacts on press, on move or on release).
 - api: {t: game time in s, frame, dt: 1/30, latency_ms, prev: the previous s or null, finger: null or [y, x] where your finger is down, since_ms: ms since your last gesture ended, run_ms: ms since this autopilot run started, vw, vh: viewport in CSS px}
 - mem: an object you own; it persists between calls and between autopilot runs (it is reset when your code is rewritten).
 Return null (nothing this frame) or ONE action, points as [y, x] in 0-1000 of the viewport:
   {"tap": [y, x]}
   {"swipe": "left"|"right"|"up"|"down", "at": [y, x]}   a quick flick of about 130 px starting at "at"
   {"hold": [y, x], "ms": N}  or  {"drag": [[y, x], [y, x], ...], "ms": N}   the whole gesture plays out (you are not called meanwhile)
   {"touch": [y, x]}   put the finger down at [y, x] (or, if it is already down, move it there at human speed) and keep it down: continuous steering or holding. It stays down until {"release": true} or a tap/swipe/hold/drag. Returning null while it is down keeps it where it is going.
   {"release": true}
   {"yield": "reason"}   hand control back to the turn-by-turn player whenever the game is not in active real-time play (title or tutorial screen that waits for a specific input, popup, upgrade or reward choice, level complete, crash / game over / retry, end card) or something happens that your code does not handle.
 Any action may carry "why": "a few words" (logged in the trace).
 Gestures are paced like a person's: a tap/swipe/hold/drag starts at least ~150-240 ms after the previous one ended (an earlier request waits until then). Do not ask for the same reaction again before the previous one has had its effect (keep track in mem).
 Play like an expert: never take a hit you can avoid, move to safety early instead of at the last moment, take pickups and use power-ups or abilities when it is safe and worthwhile, and keep the action going.
 Plain JavaScript (ES2020) with no access to the page or the game (only s, api, mem), under 2 ms per call, no unbounded loops. Helper functions may be declared next to decide.`;

const studyTask = (o: { vw: number; vh: number; t: number; layout: string; listeners: string }) => `Study this game's code until you know exactly how it works. Then write down what a player needs to play it like an expert, and the tools that let a program play its real-time parts.

The game runs in a portrait phone browser: viewport ${o.vw}x${o.vh} CSS px. It is paused right now; the screenshot is the current screen (game time ${o.t.toFixed(1)} s). Only touch input exists (tap, drag, hold, swipe; no keyboard). Screen coordinates are [y, x] in 0-1000 of the viewport (0,0 = top-left, 1000,1000 = bottom-right).
Layout now: ${o.layout}
Input listeners the game registered: ${o.listeners}

Reply with one JSON object:
{"title": "...", "genre": "...",
 "summary": "2-4 sentences: what the game is and its core loop",
 "controls": "exactly which touch does what and where on screen (0-1000 coordinates), the thresholds in the code (e.g. a swipe needs > 30 px), and when input is ignored (cooldowns, tutorial pauses, animations)",
 "flow": "the screens/states from boot to end card and what moves the game from one to the next (taps, timers, scores, failures), including exactly when and how the end card (install / play-now screen) appears",
 "rules": ["scoring, lives/health, how you lose, how you win, with the numbers from the code"],
 "hazards": ["each kind of danger: what it looks like on screen (colour, shape), how it moves and how fast, how to avoid it"],
 "features": ["upgrades, power-ups, abilities, events, bonuses: what they look like, when they appear, how to use them well"],
 "strategy": ["concrete expert tips derived from the code: timing windows, safe spots, priorities, what the game rewards"],
 "realtime": true or false,
 "probe": {...} or null,
 "autopilot": {...} or null}

"realtime" is true when success needs reactions or timing within about a second: dodging, running, steering, catching, aiming at moving things, tapping when a moving thing lines up. It is false for turn-based play (puzzles, merges, idle/clicker taps, aiming at still targets).

"probe" lets the player read the game's TRUE state every frame. It is installed as a conditional breakpoint:
 {"anchor": "...", "expr": "...", "fail_modes": ["..."], "keys": {"mode": "mode", "lives": "lives", "score": "score", "level": null}}
 - "anchor": an exact substring of the source (copied character for character, whitespace included) that occurs exactly once and lies at a statement that runs once per animation frame on EVERY screen (title, tutorial, play, game over): usually the first statement inside the main loop / frame / update function, before any early return.
 - "expr": a JavaScript expression evaluated at that statement, in its scope (that function's locals and the closure variables around it are visible, and globals). It returns a small JSON-serializable object (under 3 KB):
   * "mode": the game's own state / screen name (a string),
   * the HUD counters that exist: "score", "lives" (or hp), "level" / "wave", "timer", "coins"...,
   * everything an expert reacts to: the player's position / lane / velocity, nearby hazards and pickups (position, size, velocity, kind), targets, moving platforms, timing values. Round the numbers; keep lists to the ~12 most relevant items,
   * "marks": up to 8 key things with their position ON SCREEN, [{"label": "player", "at": [y, x]}, ...] in 0-1000 of the viewport, computed with the game's own transform from its coordinates to the screen (canvas buffer size and CSS rect, scale, offset, camera / projection). They are drawn on a screenshot to check your mapping.
   No side effects: no calls that change state, draw, play sounds or use Math.random.
 - "fail_modes": the values of "mode" that mean the run failed (crash, game over, retry screen); [] if none.
 - "keys": the names of the fields in expr's object that hold the game mode, the PLAYER's own lives / hearts / health ("lives"), the score and the level; null for a role the game does not have. "lives" must be a number that only goes down when the player loses something (a hit, a crash, a lost life): never an enemy's or a target's health, and never a count that falls during normal good play (a squad spent on a fortress, ammo, a timer). A drop in it ends the autopilot's run so it can be rewritten; if there is no such number, use null and let "fail_modes" mark failure.
 Give null only if no per-frame code can be anchored to.

"autopilot" (required when "realtime" is true and there is a probe, otherwise null) is the controller an expert runs in their head, as code:
 {"code": "function decide(s, api, mem) { ... }", "covers": "which part of the game it plays"}
 ${AUTOPILOT_API}`;

const verifyTask = (value: string) => `Your probe is installed in the live game. Its value right now is:
${value}

The screenshot shows the current screen with each of your "marks" drawn as a numbered crosshair (number:label) at the screen position your probe computed.
Check every mark: does it sit on the thing it names? If one is off, the mapping from game coordinates to the screen is wrong: fix it from the code (canvas CSS size vs drawing-buffer size, devicePixelRatio, letterboxing and offsets, camera position and projection). Also check the other values are plausible for this screen.
Reply {"ok": true} if everything is right; otherwise {"ok": false, "problem": "...", "probe": {the corrected probe}, "autopilot": {the corrected autopilot} (only if it depends on what you changed)}.`;

// ------------------------------------------------------------------------------------------------ checks
const str = (v: unknown, min = 1) => typeof v === "string" && v.trim().length >= min;
const strList = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === "string");

/** What is wrong with the shape of a probe (null = fine). */
export function probeShape(p: unknown): string[] {
	if (p === null) return [];
	if (!p || typeof p !== "object") return ['"probe" must be an object or null'];
	const o = p as Probe;
	const e: string[] = [];
	if (!str(o.anchor, 4)) e.push('probe.anchor must be an exact, unique substring of the source (at least a few characters)');
	if (!str(o.expr, 2)) e.push("probe.expr must be a JavaScript expression");
	if (o.fail_modes !== undefined && !strList(o.fail_modes)) e.push("probe.fail_modes must be a list of strings");
	if (o.keys !== undefined) {
		if (!o.keys || typeof o.keys !== "object" || Array.isArray(o.keys)) e.push('probe.keys must be an object like {"mode": "mode", "lives": null, ...}');
		else for (const [k, v] of Object.entries(o.keys)) {
			if (!["mode", "lives", "score", "level"].includes(k)) e.push(`probe.keys.${k}: the roles are mode, lives, score and level`);
			else if (v !== null && typeof v !== "string") e.push(`probe.keys.${k} must be a field name or null`);
		}
	}
	return e;
}

/** What is wrong with the shape of a study answer (an empty list when it is complete). */
export function briefShape(b: unknown): string[] {
	if (!b || typeof b !== "object") return ["the answer must be a JSON object"];
	const o = b as GameBrief;
	const e: string[] = [];
	for (const k of ["title", "genre", "summary", "controls", "flow"] as const) if (!str(o[k], 2)) e.push(`"${k}" must be a non-empty string`);
	for (const k of ["rules", "hazards", "features", "strategy"] as const) if (!strList(o[k])) e.push(`"${k}" must be a list of strings`);
	if (typeof o.realtime !== "boolean") e.push('"realtime" must be true or false');
	if (o.probe === undefined) e.push('"probe" is missing (use null if no per-frame code can be anchored to)');
	else e.push(...probeShape(o.probe));
	if (o.autopilot === undefined) e.push('"autopilot" is missing (null for a turn-based game)');
	else if (o.autopilot !== null && (typeof o.autopilot !== "object" || !str(o.autopilot.code, 20) || !/\bdecide\b/.test(o.autopilot.code))) e.push('"autopilot.code" must define function decide(s, api, mem)');
	if (o.realtime === true && o.probe && !o.autopilot) e.push('"realtime" is true and there is a probe: write the autopilot');
	if (o.autopilot && !o.probe) e.push("the autopilot needs a probe");
	return e;
}

const NOT_DEFINED_HINT = " At the anchor only names in scope there are visible: the function's own locals, the closure variables around it, and globals. V8 keeps a closure variable only when some function uses it, so a variable no function reads does not exist at run time: read the value through an object that holds it, or move the anchor into a function that uses it.";

/** Install a probe in the live page and run it for two frames. Returns its value, or what to fix. */
export async function tryProbe(w: BrowserWorker, p: Probe): Promise<{ problems: string[]; json?: string; value?: unknown; info?: { line: number; context: string; url: string } }> {
	try { new vm.Script(`(${p.expr}\n)`); } catch (e) { return { problems: [`probe.expr is not a valid JavaScript expression: ${errMsg(e)}`] }; }
	let info;
	try { info = await w.probeSet(p.anchor, p.expr); } catch (e) { return { problems: [`probe.anchor: ${errMsg(e).replace(/^worker probe_set: \w+: /, "")}`] }; }
	const r0 = await w.probeRead();
	await w.step(2);
	const recs = (await w.probeRead(r0.frame)).log;
	if (!recs.length) {
		if (p.starts_later) return { problems: [], info };
		return { problems: [`probe.anchor (line ${info.line}: \`${info.context.trim().slice(0, 120)}\`) was not reached in 2 frames on the current screen (see the screenshot). It must be in code that runs every animation frame on every screen. If the game's loop really only starts after the first input, keep it and set "starts_later": true in the probe.`] };
	}
	if (recs.length > 8) return { problems: [`probe.anchor ran ${recs.length} times in 2 frames: choose a statement that runs once per frame, outside loops over objects`] };
	const last = recs[recs.length - 1]!;
	if (last.err) return { problems: [`probe.expr failed at the anchor: ${last.err}.${/is not defined/.test(last.err) ? NOT_DEFINED_HINT : ""}`] };
	const value = JSON.parse(last.j!);
	if (!value || typeof value !== "object" || Array.isArray(value)) return { problems: ["probe.expr must return an object"] };
	const missing = Object.entries(p.keys ?? {}).filter(([, k]) => typeof k === "string" && !(k in value));
	if (missing.length) return { problems: missing.map(([r, k]) => `probe.keys.${r} names "${k}", which is not a field of the probe's value (its fields: ${Object.keys(value).join(", ")})`) };
	return { problems: [], json: last.j, value, info };
}

/** Compile the controller and call it on a real state: what to fix, if anything. */
export function tryAutopilot(spec: AutopilotSpec, json: string | undefined, vw: number, vh: number): string[] {
	let policy;
	try { policy = compilePolicy(spec.code); } catch (e) { return [`autopilot.code does not compile: ${errMsg(e)}`]; }
	if (json === undefined) return [];
	const api = { t: 5, frame: 150, dt: 1 / 30, latency_ms: 200, finger: null, since_ms: 1000, run_ms: 0, vw, vh };
	for (const [label, a] of [["the current state", api], ["the current state with the finger down", { ...api, finger: [800, 500], run_ms: 2000 }]] as const) {
		let out;
		try { out = policy.decide(json, json, a); } catch (e) { return [`autopilot decide() threw on ${label}: ${errMsg(e)}`]; }
		const n = normalizeAction(out);
		if (n.error) return [`autopilot decide() returned an invalid action on ${label}: ${n.error}`];
	}
	return [];
}

/** The planner's view of the study: the brief as compact text (the probe and autopilot are tools, not reading). */
export function briefText(b: GameBrief): string {
	const cap = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
	const list = (xs: string[], n = 8) => xs.slice(0, n).map((x) => `  - ${cap(x, 260)}`).join("\n");
	return [
		`${cap(b.title, 80)} (${cap(b.genre, 80)}): ${cap(b.summary, 700)}`,
		`Controls: ${cap(b.controls, 900)}`,
		`Flow: ${cap(b.flow, 900)}`,
		b.rules.length ? `Rules:\n${list(b.rules)}` : "",
		b.hazards.length ? `Hazards:\n${list(b.hazards)}` : "",
		b.features.length ? `Features:\n${list(b.features)}` : "",
		b.strategy.length ? `Expert strategy:\n${list(b.strategy)}` : "",
	].filter(Boolean).join("\n");
}

// ------------------------------------------------------------------------------------------------ the study
type Ctx = { w: BrowserWorker; cfg: Config; ledger: Ledger; trace: Trace; dir: string; vw: number; vh: number };

const cachePath = (sha: string, model: string) => join(ROOT, "cache", "study", `${sha.slice(0, 16)}-${model.replace(/[^a-z0-9.-]+/gi, "_")}-v${STUDY_VERSION}.json`);

/** Read the game's code and write the brief, the probe and (for real-time games) the autopilot. null when it fails. */
export async function studyGame(c: Ctx & { screenshot: string; listeners: string; t: number; sha?: string }): Promise<{ study: Study; system: string; json?: string } | null> {
	const { w, cfg, trace } = c;
	const model = cfg.models.planner;
	// ---- what the page ran, readable
	const { scripts } = await w.scripts();
	const html = String((await w.call<{ value: string }>("eval", { expr: `(() => { const d = document.documentElement.cloneNode(true); d.querySelectorAll('script').forEach((s) => { s.textContent = s.src ? '' : '/* inline script: listed below */'; }); return d.outerHTML.slice(0, 2000000); })()` })).value ?? "");
	const layout = String((await w.call<{ value: string }>("eval", { expr: `(() => { const cs = [...document.querySelectorAll('canvas')].map((c) => { const r = c.getBoundingClientRect(); return 'canvas' + (c.id ? '#' + c.id : '') + ' drawing buffer ' + c.width + 'x' + c.height + ', on screen at x=' + Math.round(r.left) + ' y=' + Math.round(r.top) + ' size ' + Math.round(r.width) + 'x' + Math.round(r.height) + ' CSS px'; }); return 'window ' + innerWidth + 'x' + innerHeight + ' CSS px, devicePixelRatio ' + devicePixelRatio + '; ' + (cs.length ? cs.join('; ') : 'no canvas (DOM game)'); })()` })).value ?? "");
	const prep = prepareSource(scripts.map((s) => ({ url: s.url, source: s.source })), html, cfg.play.study_max_chars ?? 240_000);
	writeFileSync(join(c.dir, "study_source.txt"), prep.text);
	const system = codeSystem(prep.text);
	trace.emit("play", "study", `reading the game's code: ${scripts.length} scripts → ${Math.round(prep.chars / 1000)}k chars (${prep.scripts.filter((s) => s.note).map((s) => `${s.label}: ${s.note}`).join("; ") || "all of it"})`, { scripts: prep.scripts }, { game_t: c.t });

	// ---- a study of this playable from an earlier session (same file, same model): reuse it if it still works here
	if (c.sha && cfg.play.study_cache !== false && existsSync(cachePath(c.sha, model))) {
		try {
			const old = JSON.parse(readFileSync(cachePath(c.sha, model), "utf8")) as Study;
			const pr = old.brief.probe ? await tryProbe(w, old.brief.probe) : { problems: [] as string[], json: undefined };
			const ap = !pr.problems.length && old.brief.autopilot ? tryAutopilot(old.brief.autopilot, pr.json, c.vw, c.vh) : [];
			if (!pr.problems.length && !ap.length) {
				const study: Study = { ...old, cached: true, source: { chars: prep.chars, scripts: prep.scripts } };
				writeJson(join(c.dir, "study.json"), study);
				trace.emit("play", "study", `reusing the study of this playable from an earlier session (${old.revisions.length} autopilot revision${old.revisions.length === 1 ? "" : "s"} so far): ${old.brief.title} — ${old.brief.genre}`, { brief: old.brief }, { game_t: c.t });
				return { study, system, json: pr.json };
			}
			trace.emit("play", "warn", `the cached study no longer works here (${[...pr.problems, ...ap].join("; ").slice(0, 200)}); studying again`, undefined, { game_t: c.t });
		} catch (e) {
			trace.emit("play", "warn", `could not reuse the cached study: ${errMsg(e).slice(0, 200)}`, undefined, { game_t: c.t });
		}
	}

	// ---- the study itself: every answer is tried in the live page before it is accepted
	let accepted: Awaited<ReturnType<typeof tryProbe>> | null = null;
	const validate = async (b: GameBrief): Promise<string[]> => {
		const shape = briefShape(b);
		if (shape.length) return shape;
		accepted = null;
		if (b.probe) {
			const r = await tryProbe(w, b.probe);
			if (r.problems.length) return r.problems;
			accepted = r;
		}
		if (b.autopilot) return tryAutopilot(b.autopilot, accepted?.json, c.vw, c.vh);
		return [];
	};
	let res;
	try {
		res = await chatJson<GameBrief>({
			model, reasoning: cfg.models.study_reasoning ?? cfg.models.planner_reasoning, system, ledger: c.ledger, phase: "play", kind: "study",
			parts: [{ text: studyTask({ vw: c.vw, vh: c.vh, t: c.t, layout, listeners: c.listeners }) }, { image: c.screenshot }],
			validate, maxAttempts: 5, maxTokens: 64_000, estimateUsd: 0.4, timeoutMs: 600_000,
		});
	} catch (e) {
		trace.emit("play", "warn", `code study failed (${errMsg(e).slice(0, 240)}); playing from the screen only`, undefined, { game_t: c.t });
		await w.probeClear().catch(() => undefined);
		return null;
	}
	const brief = res.value;
	let check = accepted as Awaited<ReturnType<typeof tryProbe>> | null;
	const study: Study = { version: STUDY_VERSION, model, brief, cached: false, revisions: [], source: { chars: prep.chars, scripts: prep.scripts } };
	if (check?.info) study.probe_check = { value: check.value, ...check.info };
	trace.emit("play", "study", `studied the code ($${res.usd.toFixed(3)}, ${res.attempts} attempt${res.attempts === 1 ? "" : "s"}): ${brief.title} — ${brief.genre}; realtime ${brief.realtime}; probe ${brief.probe ? `at line ${check?.info?.line ?? "?"}` : "none"}; autopilot ${brief.autopilot ? "written" : "none"}`, { brief, probe_value: check?.value }, { game_t: c.t });

	// ---- check the coordinate mapping: the probe's marks drawn on the live screen
	const marks = (check?.value as { marks?: unknown } | undefined)?.marks;
	if (brief.probe && Array.isArray(marks) && marks.length) {
		try {
			const img = await w.marksImage(marks.filter((m) => m && Array.isArray(m.at)).slice(0, 8));
			let fixed: Awaited<ReturnType<typeof tryProbe>> | null = null;
			const v = await chatJson<{ ok: boolean; problem?: string; probe?: Probe; autopilot?: AutopilotSpec }>({
				model, reasoning: cfg.models.study_reasoning ?? cfg.models.planner_reasoning, system, ledger: c.ledger, phase: "play", kind: "study",
				parts: [{ text: verifyTask(check!.json!.slice(0, 4000)) }, { image: img.path }],
				validate: async (x) => {
					if (typeof x?.ok !== "boolean") return ['"ok" must be true or false'];
					if (x.ok) return [];
					if (!x.probe) return ['when "ok" is false, give the corrected "probe"'];
					const shape = probeShape(x.probe);
					if (shape.length) return shape;
					const r = await tryProbe(w, x.probe);
					if (r.problems.length) return r.problems;
					fixed = r;
					return tryAutopilot(x.autopilot ?? brief.autopilot!, r.json, c.vw, c.vh);
				},
				maxAttempts: 3, maxTokens: 16_000, estimateUsd: 0.12, timeoutMs: 600_000,
			});
			study.verify = { ok: v.value.ok, problem: v.value.problem, marks_image: img.path };
			if (!v.value.ok && fixed) {
				brief.probe = v.value.probe!;
				if (v.value.autopilot) brief.autopilot = v.value.autopilot;
				check = fixed;
				if ((fixed as Awaited<ReturnType<typeof tryProbe>>).info) study.probe_check = { value: (fixed as Awaited<ReturnType<typeof tryProbe>>).value, ...(fixed as Awaited<ReturnType<typeof tryProbe>>).info! };
			} else if (!v.value.ok) {
				// the corrected probe was not accepted: put the one that works back
				await tryProbe(w, brief.probe);
			}
			trace.emit("play", "study", v.value.ok ? "checked the probe's screen positions on a screenshot: they sit on their objects" : `the probe's screen positions were off (${(v.value.problem ?? "").slice(0, 160)}); corrected`, { verify: study.verify }, { game_t: c.t });
		} catch (e) {
			trace.emit("play", "warn", `checking the probe's screen positions failed (${errMsg(e).slice(0, 160)}); keeping it as it is`, undefined, { game_t: c.t });
			if (brief.probe) await tryProbe(w, brief.probe).catch(() => undefined);
		}
	}
	writeJson(join(c.dir, "study.json"), study);
	return { study, system, json: check?.json };
}

/** Rewrite the autopilot after it failed in play: the incident, the perceived states that led to it, the screen now. */
export async function reviseAutopilot(c: Ctx & { study: Study; system: string; seg: Segment; screenshot: string; t: number }): Promise<{ ok: boolean; diagnosis: string; json?: string }> {
	const { w, cfg, study, seg } = c;
	const brief = study.brief;
	const inc: Incident | undefined = seg.incidents[0];
	const win = inc ? inc.window : [];
	// one perceived state every few frames, and every frame the controller acted on
	const lines: string[] = [];
	let size = 0;
	for (let i = 0; i < win.length; i++) {
		const e = win[i]!;
		if (!e.a && i % 3 !== win.length % 3 && i !== win.length - 1) continue;
		const line = `t=${(e.f / cfg.browser.fps).toFixed(2)}s s=${e.s}${e.a ? `\n   → ${e.a}` : ""}`;
		size += line.length;
		lines.push(line);
	}
	while (size > 18_000 && lines.length > 10) size -= lines.splice(0, 1)[0]!.length;
	const trigger = inc ? inc.what : seg.ended;
	const past = study.revisions.slice(-3).map((r) => `- at t=${r.t.toFixed(1)} s (${r.trigger}): ${r.diagnosis.slice(0, 300)}${r.ok ? "" : " (that rewrite was rejected)"}`).join("\n");
	const text = `Your autopilot for this game just failed in real play. Find out why from the code and the trace, and fix it.

Current probe: ${JSON.stringify(brief.probe)}
Current autopilot ("covers": ${JSON.stringify(brief.autopilot?.covers ?? "")}):
${brief.autopilot?.code ?? "(none)"}

What went wrong: ${inc ? `${inc.what} at t=${inc.t.toFixed(2)} s` : seg.ended}.
${lines.length ? `The last moments before it, as the autopilot perceived them (one perceived state every few frames and every frame it acted; "→" is the action it took; api.latency_ms was ${seg.latency_ms}):\n${lines.join("\n")}` : "(no perceived states were recorded)"}
${seg.errors.length ? `Controller errors: ${seg.errors.slice(0, 6).join(" | ")}` : ""}
This run: ${seg.summary}
${past ? `Earlier rewrites of this autopilot:\n${past}` : ""}
The screenshot is the screen now.

Think about the cause: perception (the probe lacks something, or a value means something other than you assumed), prediction (wrong extrapolation, wrong hitboxes or collision geometry, ignoring the reaction delay or the gesture's duration), decision (a wrong rule, acting too late, moving into a blocked or dangerous place, chasing a pickup into danger), or control (the gesture does not register the way you think, wrong place on screen, a finger left down).
Reply with {"diagnosis": "...", "probe": {an improved probe} or null to keep the current one, "autopilot": {"code": "...", "covers": "..."}}: the complete new code, not a diff. The contract is unchanged:
${AUTOPILOT_API}`;
	let newProbe: Awaited<ReturnType<typeof tryProbe>> | null = null;
	try {
		const r = await chatJson<{ diagnosis: string; probe: Probe | null; autopilot: AutopilotSpec }>({
			model: cfg.models.planner, reasoning: cfg.models.study_reasoning ?? cfg.models.planner_reasoning, system: c.system, ledger: c.ledger, phase: "play", kind: "study",
			parts: [{ text }, { image: c.screenshot }],
			validate: async (x) => {
				const e: string[] = [];
				if (!str(x?.diagnosis, 5)) e.push('"diagnosis" must say what went wrong');
				if (x?.probe === undefined) e.push('"probe" is missing (null keeps the current one)');
				else e.push(...probeShape(x.probe));
				if (!x?.autopilot || !str(x.autopilot.code, 20)) e.push('"autopilot.code" must be the complete new code');
				if (e.length) return e;
				newProbe = null;
				let json: string | undefined;
				if (x.probe) {
					const pr = await tryProbe(w, x.probe);
					if (pr.problems.length) { await tryProbe(w, brief.probe!); return pr.problems; }
					newProbe = pr;
					json = pr.json;
				} else json = (await w.probeRead()).latest?.j;
				return tryAutopilot(x.autopilot, json, c.vw, c.vh);
			},
			maxAttempts: 3, maxTokens: 48_000, estimateUsd: 0.25, timeoutMs: 600_000,
		});
		if (r.value.probe) brief.probe = r.value.probe;
		brief.autopilot = r.value.autopilot;
		study.revisions.push({ t: c.t, trigger, diagnosis: r.value.diagnosis, probe_changed: !!r.value.probe, ok: true });
		writeJson(join(c.dir, "study.json"), study);
		return { ok: true, diagnosis: r.value.diagnosis, json: (newProbe as Awaited<ReturnType<typeof tryProbe>> | null)?.json };
	} catch (e) {
		study.revisions.push({ t: c.t, trigger, diagnosis: "", probe_changed: false, ok: false, error: errMsg(e).slice(0, 300) });
		if (brief.probe) await tryProbe(w, brief.probe).catch(() => undefined);
		return { ok: false, diagnosis: errMsg(e) };
	}
}

/** Keep what this session learned for the next session of the same playable (same file, same model). */
export function saveStudyCache(study: Study, sha: string | undefined, cfg: Config): void {
	if (!sha || cfg.play.study_cache === false) return;
	try {
		mkdirSync(join(ROOT, "cache", "study"), { recursive: true });
		writeFileSync(cachePath(sha, study.model), JSON.stringify({ ...study, cached: false }, null, 1));
	} catch { /* a cache is best-effort */ }
}
