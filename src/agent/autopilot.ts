// The autopilot: real-time play by a controller the code study wrote (study.ts), reading the game's true state.
//
// A planner that sees one screenshot per turn cannot dodge, run or time a tap: things move between its looks and a
// still frame shows no velocities. A person who knows the game does not look at pixels and think; they see where
// things are and how fast they move, and their hands answer ~200 ms later. So: the study reads the game's code and
// writes (1) a probe that reads the game's own state every frame and (2) `decide(s, api, mem)`, an expert's reflexes
// as code. Here that function runs every frame on the state as a person would perceive it — from one reaction time
// ago — and its answers go through the same human hand as the planner's gestures (Fitts-law drags, imprecise presses,
// human pacing between gestures, a finger that moves at human speed). When the game leaves real-time play (menu,
// popup, level end, game over) the controller yields and the planner takes over again. Lost lives and fail screens are
// kept as incidents with the perceived state that led to them, so the study can rewrite the controller.
import vm from "node:vm";
import { join } from "node:path";
import type { BrowserWorker, Op, ProbeRecord } from "../browser/worker.ts";
import { appendJsonl, Rng } from "../util/core.ts";
import type { Gesture, Humanizer, Pt } from "./humanize.ts";
import type { ActionRecord } from "./play.ts";

/** [y, x] in normalized 0-1000 screen coordinates, as everywhere the models see the screen. */
export type P = [number, number];
export type ApAction =
	| { kind: "none" }
	| { kind: "yield"; reason: string }
	| { kind: "tap"; at: P }
	| { kind: "swipe"; dir: "up" | "down" | "left" | "right"; at: P }
	| { kind: "hold"; at: P; ms: number }
	| { kind: "drag"; path: P[]; ms?: number }
	| { kind: "touch"; at: P }
	| { kind: "release" };

const DIRS = ["up", "down", "left", "right"] as const;

/** What the controller returned, checked: one action (or none), its "why", or what is wrong with it. */
export function normalizeAction(out: unknown): { a: ApAction; why?: string; error?: string } {
	if (out === null || out === undefined || out === false) return { a: { kind: "none" } };
	if (typeof out !== "object" || Array.isArray(out)) return { a: { kind: "none" }, error: `decide() must return an action object or null, not ${Array.isArray(out) ? "an array" : typeof out}` };
	const o = out as Record<string, any>;
	const why = typeof o.why === "string" ? o.why.slice(0, 120) : undefined;
	const pt = (v: unknown): P | undefined => {
		if (!Array.isArray(v) || v.length !== 2 || !v.every((n) => typeof n === "number" && Number.isFinite(n))) return undefined;
		return [Math.min(1000, Math.max(0, v[0] as number)), Math.min(1000, Math.max(0, v[1] as number))];
	};
	const bad = (what: string) => ({ a: { kind: "none" } as ApAction, why, error: what });
	// the planner's own format ({type, point, ...}) is accepted too
	const type = typeof o.type === "string" ? o.type : undefined;
	if ("yield" in o || type === "yield") return { a: { kind: "yield", reason: String(typeof o.yield === "string" ? o.yield : o.reason ?? why ?? "yielded").slice(0, 200) }, why };
	if ("release" in o || type === "release") return { a: { kind: "release" }, why };
	if ("tap" in o || type === "tap") {
		const at = pt(o.tap ?? o.point ?? o.at);
		return at ? { a: { kind: "tap", at }, why } : bad("tap needs [y, x] numbers (0-1000)");
	}
	if ("touch" in o || type === "touch") {
		const at = pt(o.touch ?? o.point ?? o.at);
		return at ? { a: { kind: "touch", at }, why } : bad("touch needs [y, x] numbers (0-1000)");
	}
	if ("swipe" in o || type === "swipe") {
		const dir = typeof o.swipe === "string" ? o.swipe : o.direction;
		if (!DIRS.includes(dir)) return bad('swipe must be "up", "down", "left" or "right"');
		return { a: { kind: "swipe", dir, at: pt(o.at ?? o.point) ?? [600, 500] }, why };
	}
	if ("hold" in o || type === "hold") {
		const at = pt(o.hold ?? o.point ?? o.at);
		if (!at) return bad("hold needs [y, x] numbers (0-1000)");
		const ms = Number(o.ms ?? o.duration_ms ?? 500);
		return { a: { kind: "hold", at, ms: Math.min(4000, Math.max(100, Number.isFinite(ms) ? ms : 500)) }, why };
	}
	if ("drag" in o || type === "drag") {
		const raw = Array.isArray(o.drag) ? o.drag : o.path;
		const path = Array.isArray(raw) ? raw.map(pt) : [];
		if (path.length < 2 || path.some((p) => !p)) return bad("drag needs a list of >= 2 [y, x] points (0-1000)");
		const ms = Number(o.ms ?? o.duration_ms);
		return { a: { kind: "drag", path: path as P[], ms: Number.isFinite(ms) ? Math.min(4000, Math.max(100, ms)) : undefined }, why };
	}
	return bad(`unknown action ${JSON.stringify(out).slice(0, 80)}: use tap | swipe | hold | drag | touch | release | yield, or null`);
}

/** The HUD values every probe is asked for, found by name: the game's mode, lives, score and level. */
/** Which fields of the probe's value hold the game mode, the player's own lives (a drop is a loss), the score and the
 *  level, as the study declared them; null for a role the game does not have. */
export type HudKeys = { mode?: string | null; lives?: string | null; score?: string | null; level?: string | null };

/** The HUD in a probe value. With the study's `keys` the roles are read from the fields it named; without them (an
 *  older study) they are guessed from field names. Lives are never guessed when keys exist: a falling number that is
 *  not the player's (an enemy's health, a squad draining into a fortress) must not count as a loss. */
export function hudOf(v: unknown, declared?: HudKeys): { mode?: string; lives?: number; score?: number; level?: number } {
	if (!v || typeof v !== "object" || Array.isArray(v)) return {};
	const top = v as Record<string, unknown>;
	const o: Record<string, unknown> = top.hud && typeof top.hud === "object" && !Array.isArray(top.hud) ? { ...(top.hud as Record<string, unknown>), ...top } : top;
	const keys = Object.keys(o);
	const find = (names: string[]) => { for (const n of names) { const k = keys.find((x) => x.toLowerCase() === n); if (k) return o[k]; } return undefined; };
	const role = (r: keyof HudKeys, guess: string[]) => {
		const k = declared?.[r];
		if (typeof k === "string") return o[k];
		if (k === null || (r === "lives" && declared)) return undefined;
		return find(guess);
	};
	const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : undefined);
	const mode = role("mode", ["mode", "state", "screen", "scene", "phase"]);
	return { mode: typeof mode === "string" ? mode : undefined, lives: num(role("lives", ["lives", "life", "hearts", "hp", "health", "ships"])), score: num(role("score", ["score", "points"])), level: num(role("level", ["level", "wave", "stage", "round"])) };
}

/** What went wrong between two HUD readings: a life lost, or the game entering one of its fail modes. */
export function incidentsOf(prev: ReturnType<typeof hudOf>, cur: ReturnType<typeof hudOf>, failModes: string[]): string[] {
	const out: string[] = [];
	if (prev.lives !== undefined && cur.lives !== undefined && cur.lives < prev.lives) out.push(`lives ${prev.lives} → ${cur.lives}`);
	if (cur.mode && cur.mode !== prev.mode && failModes.includes(cur.mode)) out.push(`mode ${prev.mode ?? "?"} → ${cur.mode} (a fail mode)`);
	return out;
}

export type Policy = { decide(s: string | null, prev: string | null, api: Record<string, unknown>): unknown; reset(): void };

/** Compile the controller in its own realm: no access to the game, the page or Node; each call has a time limit. */
export function compilePolicy(code: string, seed = 1, timeoutMs = 60): Policy {
	const ctx = vm.createContext({ __seed: seed >>> 0 || 1 });
	vm.runInContext(`(() => { let s = __seed;
		Math.random = () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
		globalThis.console = { log() {}, warn() {}, error() {}, info() {}, debug() {} };
		globalThis.__mem = {};
	})()`, ctx);
	const fn = new vm.Script(`${code}\n;typeof decide === "function" ? decide : undefined`, { filename: "autopilot.js" }).runInContext(ctx, { timeout: 1000 });
	if (typeof fn !== "function") throw new Error("the code must define function decide(s, api, mem)");
	ctx.__decide = fn;
	// JSON is parsed inside the realm, so arrays and objects are the policy's own (instanceof Array holds).
	const call = new vm.Script("(() => { const s = __sj == null ? null : JSON.parse(__sj); const api = JSON.parse(__aj); api.prev = __pj == null ? null : JSON.parse(__pj); return __decide(s, api, __mem); })()");
	return {
		decide(s, prev, api) {
			ctx.__sj = s;
			ctx.__pj = prev;
			ctx.__aj = JSON.stringify(api);
			return call.runInContext(ctx, { timeout: timeoutMs });
		},
		reset() { vm.runInContext("globalThis.__mem = {};", ctx); },
	};
}

/** A planned discrete gesture, from 0-1000 [y, x] to CSS px. */
export function toGesture(a: ApAction, vw: number, vh: number): Gesture | null {
	const P = (p: P): Pt => ({ x: (p[1] / 1000) * vw, y: (p[0] / 1000) * vh });
	if (a.kind === "tap") return { kind: "tap", points: [P(a.at)] };
	if (a.kind === "hold") return { kind: "hold", points: [P(a.at)], durationMs: a.ms };
	if (a.kind === "drag") return { kind: "drag", points: a.path.map(P), durationMs: a.ms };
	if (a.kind === "swipe") {
		const p0 = P(a.at);
		const d = 0.22 * Math.min(vw, vh) * 1.6;
		const v = { up: [0, -d], down: [0, d], left: [-d, 0], right: [d, 0] }[a.dir];
		return { kind: "swipe", points: [p0, { x: p0.x + v[0]!, y: p0.y + v[1]! }] };
	}
	return null;
}

export type Incident = { f: number; t: number; what: string; window: { f: number; s: string; a?: string }[] };
export type Segment = {
	turn: number; t0: number; t1: number; latency_ms: number; ended: string; actions: number; counts: Record<string, number>;
	incidents: Incident[]; errors: string[]; hud0: ReturnType<typeof hudOf>; hud1: ReturnType<typeof hudOf>; summary: string;
};
export type AutopilotEnv = {
	w: BrowserWorker;
	hz: Humanizer;
	rng: Rng;
	fps: number;
	vw: number;
	vh: number;
	mouse: boolean;
	dir: string;
	history: ActionRecord[];
	actionsPath: string;
	failModes: string[];
	/** The study's map of the probe's HUD fields (see hudOf). */
	keys?: HudKeys;
	/** P(normal play is interrupted) for a full screenshot, from the decider; undefined when it is unavailable. */
	glance?: (path: string) => Promise<number | undefined>;
	/** A finger the controller kept on the screen when its segment ran out of time with the game still in play: the
	 *  next segment carries on with it (a player holding the ship does not lift and re-press every 10 s). Anything
	 *  else the agent does first calls releaseHand. */
	hand?: Hand;
};
type Touch = { f0: number; t0: number; touches: ActionRecord["touches"]; why: string; moved: number };
export type Hand = { finger: Pt; target: Pt | null; cont: Touch; latencyMs: number };

const touchOp = (mouse: boolean, type: "start" | "move" | "end", p: Pt): Op => (mouse ? { op: "mouse", type: type === "start" ? "down" : type === "move" ? "move" : "up", x: p.x, y: p.y } : { op: "touch", type, x: p.x, y: p.y });

/** Lift a finger the controller held down and log the whole touch as one action. Returns the frame after the lift. */
async function lift(env: AutopilotEnv, finger: Pt, cont: Touch, turn: number, latencyMs: number): Promise<{ frame: number }> {
	const r = await env.w.ops([touchOp(env.mouse, "end", finger), { op: "step", frames: 1 }]);
	cont.touches.push({ f: r.frame - 1, x: finger.x, y: finger.y, phase: "end" });
	const full: ActionRecord = { i: env.history.length, turn, kind: cont.moved > 12 ? "drag" : "hold", intent: `autopilot: ${cont.why || "steer"}`, t0: cont.t0, t1: r.now / 1000, f0: cont.f0, f1: r.frame, touches: cont.touches, slipped: false, reaction_ms: Math.round(latencyMs) };
	env.history.push(full);
	appendJsonl(env.actionsPath, full);
	return { frame: r.frame };
}

/** Lift the finger the autopilot left down, if any (before the agent does anything else). True when one was lifted. */
export async function releaseHand(env: AutopilotEnv, turn: number): Promise<boolean> {
	const h = env.hand;
	if (!h) return false;
	env.hand = undefined;
	await lift(env, h.finger, h.cont, turn, h.latencyMs);
	return true;
}

/** One stretch of real-time play by the controller: until `durationMs` of game time is up or it hands back control.
 *  `stopOnIncident`: end at the first lost life or fail screen, so the controller can be rewritten before the next. */
export async function runAutopilot(env: AutopilotEnv, policy: Policy, durationMs: number, turn: number, latencyMs: number, opts: { stopOnIncident?: boolean } = {}): Promise<Segment> {
	const { w, hz, rng, fps, vw, vh } = env;
	const dt = 1000 / fps;
	const L = Math.max(1, Math.round(latencyMs / dt));
	const states = new Map<number, string>(); // probe JSON by game frame
	let latestF = -1, lastErr = "", errStreak = 0;
	// the last frame at which the game's state changed: a screen that goes still while the state keeps changing (a
	// thin slab sliding over a static tower) is not a frozen game
	let changedF = -1;
	const ingest = (recs: ProbeRecord[]) => {
		for (const r of recs) {
			if (r.j !== undefined) {
				if (r.f > latestF) { if (latestF < 0 || states.get(latestF) !== r.j) changedF = r.f; latestF = r.f; }
				states.set(r.f, r.j);
				errStreak = 0;
			} else if (r.err) { lastErr = r.err; errStreak++; }
		}
		if (states.size > 400) for (const k of [...states.keys()].sort((a, b) => a - b).slice(0, states.size - 300)) states.delete(k);
	};
	const r0 = await w.probeRead(0);
	let frame = r0.frame;
	ingest(r0.log.filter((r) => r.f >= frame - L - 30));
	const startF = frame;
	const end = frame + hz.framesFor(Math.min(30_000, Math.max(500, durationMs)));
	/** The newest state at or before frame `f` (the state as perceived `L` frames late). */
	const at = (f: number): [number, string] | undefined => {
		let best: [number, string] | undefined;
		for (const [k, v] of states) if (k <= f && (!best || k > best[0])) best = [k, v];
		if (!best) for (const [k, v] of states) if (!best || k < best[0]) best = [k, v];
		return best;
	};
	const hud0 = hudOf(latestF >= 0 ? JSON.parse(states.get(latestF)!) : null, env.keys);
	let prevHud = hud0, hud1 = hud0;
	let sawMode = false, modeAtStart: unknown;
	const counts: Record<string, number> = {};
	const incidents: Incident[] = [];
	const errors: string[] = [];
	const recent: { f: number; s: string; a?: string }[] = [];
	let ended = "duration", actions = 0, errRun = 0, lastActF = frame;
	let failSince: number | undefined;
	let nextFreezeCheck = frame + 15, nextGlance = frame + 2 * fps;
	// human pacing: a new gesture starts at least ~150 ms after the previous one ended (also one made before this segment)
	let lastEndF = env.history.filter((x) => x.kind !== "wait").at(-1)?.f1 ?? -Infinity;
	let gapF = Math.round((150 + rng.next() * 90) / dt);
	// the continuous finger ({touch}): where it is, where it is going, what it has done; maybe still down from the last segment
	const held = env.hand;
	env.hand = undefined;
	let finger: Pt | null = held?.finger ?? null;
	let target: Pt | null = held?.target ?? null;
	let cont: Touch | null = held?.cont ?? null;
	const vmax = 0.2 * vw; // px per frame: a quick thumb, not a teleport
	const op = (type: "start" | "move" | "end", p: Pt): Op => touchOp(env.mouse, type, p);
	const record = (rec: Omit<ActionRecord, "i" | "turn">) => {
		const full: ActionRecord = { i: env.history.length, turn, ...rec };
		env.history.push(full);
		appendJsonl(env.actionsPath, full);
		actions++;
		lastActF = rec.f1;
	};
	const release = async () => {
		if (!finger || !cont) return;
		const r = await lift(env, finger, cont, turn, latencyMs);
		actions++;
		lastActF = r.frame;
		counts.steer = (counts.steer ?? 0) + 1;
		finger = target = null;
		cont = null;
		lastEndF = r.frame;
		gapF = Math.round((150 + rng.next() * 90) / dt);
		frame = r.frame;
	};
	while (frame < end) {
		// ---- perceive: the newest state, and the state as a person sees it, one reaction time late
		const latest = at(frame);
		if (!latest) {
			if (errStreak > 20 || frame - startF > 20) { ended = `probe ${lastErr ? `error: ${lastErr}` : "silent: its anchor is not running"}`; break; }
			frame = (await w.step(1)).frame;
			ingest((await w.probeRead(frame - 2)).log);
			continue;
		}
		if (errStreak > 20) { ended = `probe error: ${lastErr}`; break; }
		const seen = at(latest[0] - L)!;
		const before = at(seen[0] - 1);
		// ---- what the game says happened (on the true, newest state)
		const cur = hudOf(JSON.parse(latest[1]), env.keys);
		if (!sawMode) { sawMode = true; modeAtStart = cur.mode; }
		for (const what of incidentsOf(prevHud, cur, env.failModes)) {
			incidents.push({ f: latest[0], t: latest[0] / fps, what, window: recent.slice(-80) });
		}
		prevHud = hud1 = cur;
		if (incidents.length && opts.stopOnIncident) { ended = `incident: ${incidents[0]!.what}`; break; }
		if (cur.mode && env.failModes.includes(cur.mode)) { failSince ??= frame; if (frame - failSince > fps * 0.8) { ended = `the game is in its fail mode "${cur.mode}"`; break; } } else failSince = undefined;
		// ---- decide
		const api = { t: frame / fps, frame, dt: 1 / fps, latency_ms: Math.round((latest[0] - seen[0]) * dt), finger: finger ? [Math.round((finger.y / vh) * 1000), Math.round((finger.x / vw) * 1000)] : null, since_ms: Number.isFinite(lastEndF) ? Math.round((frame - lastEndF) * dt) : 1e6, run_ms: Math.round((frame - startF) * dt), vw, vh };
		let out: unknown = null;
		try {
			out = policy.decide(seen[1], before && before[0] !== seen[0] ? before[1] : null, api);
			errRun = 0;
		} catch (e) {
			const msg = String((e as Error)?.message ?? e).slice(0, 200);
			if (errors.length < 20) errors.push(`t=${(frame / fps).toFixed(2)}s: ${msg}`);
			if (++errRun >= 5) { ended = `autopilot error: ${msg}`; break; }
		}
		const { a, why, error } = normalizeAction(out);
		if (error) { if (errors.length < 20) errors.push(`t=${(frame / fps).toFixed(2)}s: ${error}`); if (++errRun >= 5) { ended = `autopilot error: ${error}`; break; } }
		recent.push({ f: seen[0], s: seen[1].slice(0, 700), ...(a.kind !== "none" ? { a: `${a.kind}${"dir" in a ? ` ${a.dir}` : ""}${"at" in a ? ` [${a.at.map(Math.round).join(",")}]` : ""}${why ? ` (${why})` : ""}` } : {}) });
		if (recent.length > 160) recent.splice(0, recent.length - 120);
		if (a.kind === "yield") { ended = `yielded: ${a.reason}`; break; }
		// ---- act
		const gesture = toGesture(a, vw, vh);
		if (gesture) {
			// A gesture decided during the pause after the previous one waits for it to pass (a person acts as soon as
			// their hand is free), so a controller that fires once is never dropped.
			await release();
			const wait = lastEndF + gapF - frame + (rng.next() < 0.3 ? 1 : 0); // the hand is not a metronome
			if (wait > 0) frame = (await w.step(wait)).frame;
			const { ops, performed } = hz.compile(gesture, frame, { mouse: env.mouse, allowSlip: false });
			const f0 = frame;
			const r = await w.ops(ops);
			record({ kind: gesture.kind, intent: `autopilot: ${a.kind}${"dir" in a ? ` ${a.dir}` : ""}${why ? ` — ${why}` : ""}`, t0: f0 / fps, t1: r.now / 1000, f0, f1: r.frame, touches: performed.touches, slipped: false, reaction_ms: Math.round(latencyMs) });
			counts[a.kind === "swipe" ? `swipe_${a.dir}` : a.kind] = (counts[a.kind === "swipe" ? `swipe_${a.dir}` : a.kind] ?? 0) + 1;
			lastEndF = r.frame;
			gapF = Math.round((150 + rng.next() * 90) / dt);
			frame = r.frame;
		} else {
			if (a.kind === "release") await release();
			if (a.kind === "touch") {
				const p = { x: (a.at[1] / 1000) * vw, y: (a.at[0] / 1000) * vh };
				if (!finger && frame - lastEndF >= gapF) {
					const s = hz.p.tapJitter * vw * 0.5;
					finger = { x: Math.min(vw - 1, Math.max(1, p.x + rng.normal() * s)), y: Math.min(vh - 1, Math.max(1, p.y + rng.normal() * s)) };
					target = p;
					cont = { f0: frame, t0: frame / fps, touches: [{ f: frame, x: finger.x, y: finger.y, phase: "start" }], why: why ?? "", moved: 0 };
					frame = (await w.ops([op("start", finger), { op: "step", frames: 1 }])).frame;
					ingest((await w.probeRead(frame - 2)).log);
					continue;
				}
				if (finger) { target = p; if (why && cont && !cont.why) cont.why = why; }
			}
			// the finger keeps moving toward its target (or rests with a slight tremor); then one frame passes
			const ops: Op[] = [];
			if (finger && target && cont) {
				const fp: Pt = finger, tp: Pt = target;
				const dx: number = tp.x - fp.x, dy: number = tp.y - fp.y, d = Math.hypot(dx, dy);
				let next: Pt | null = null;
				if (d >= 1.5) {
					const len = Math.min(d, Math.max(2, d * 0.45), vmax);
					next = { x: fp.x + (dx / d) * len + rng.normal() * 0.5, y: fp.y + (dy / d) * len + rng.normal() * 0.5 };
				} else if (frame % 3 === 0) next = { x: fp.x + rng.normal() * 0.6, y: fp.y + rng.normal() * 0.6 };
				if (next) {
					next = { x: Math.min(vw - 1, Math.max(1, next.x)), y: Math.min(vh - 1, Math.max(1, next.y)) };
					cont.moved += Math.hypot(next.x - fp.x, next.y - fp.y);
					finger = next;
					ops.push(op("move", finger));
					cont.touches.push({ f: frame, x: finger.x, y: finger.y, phase: "move" });
				}
			}
			ops.push({ op: "step", frames: 1 });
			frame = (await w.ops(ops)).frame;
		}
		ingest((await w.probeRead(Math.max(0, latestF + 1 - 2))).log);
		// ---- safety nets for a controller that does not notice play has stopped: the screen froze (a modal popup
		// stops the world), or the decider sees a popup/menu/end screen. Both hand control back to the planner.
		if (frame >= nextFreezeCheck) {
			nextFreezeCheck = frame + 15;
			const imp = await w.call<{ impacts: { kind: string; f: number }[] }>("impacts", {});
			if (imp.impacts.some((x) => x.kind === "freeze" && x.f > startF) && frame - lastActF > fps && frame - changedF >= 10) { ended = "the screen froze (a popup or a stopped game?)"; break; }
		}
		if (env.glance && frame >= nextGlance) {
			nextGlance = frame + 2 * fps;
			const pk = await w.peek(360);
			const p = await env.glance(pk.path);
			if (p !== undefined && p > 0.85) { ended = "a screen check saw that normal play is interrupted"; break; }
		}
	}
	// Out of time with the game still in the same mode: keep the finger down for the next segment.
	const holding = ended === "duration" && !!finger && !!cont && sawMode && hud1.mode === modeAtStart;
	if (holding) env.hand = { finger: finger!, target, cont: cont!, latencyMs };
	else await release();
	const t0 = startF / fps, t1 = frame / fps;
	const hudNote = [
		hud0.score !== undefined || hud1.score !== undefined ? `score ${hud0.score ?? "?"} → ${hud1.score ?? "?"}` : "",
		hud0.lives !== undefined || hud1.lives !== undefined ? `lives ${hud0.lives ?? "?"} → ${hud1.lives ?? "?"}` : "",
		hud1.mode ? `mode now "${hud1.mode}"` : "",
	].filter(Boolean).join(", ");
	const summary = `${(t1 - t0).toFixed(1)} s, ${actions} input${actions === 1 ? "" : "s"}${actions ? ` (${Object.entries(counts).map(([k, v]) => `${k}×${v}`).join(", ")})` : ""}${hudNote ? `, ${hudNote}` : ""}${incidents.length ? `, incidents: ${incidents.map((x) => `${x.what} at ${x.t.toFixed(1)} s`).join("; ")}` : ""}${errors.length ? `, ${errors.length} controller error${errors.length === 1 ? "" : "s"}` : ""}${holding ? ", the finger is still down (steering)" : ""}; ended: ${ended}`;
	const seg: Segment = { turn, t0, t1, latency_ms: Math.round(latencyMs), ended, actions, counts, incidents, errors, hud0, hud1, summary };
	appendJsonl(join(env.dir, "autopilot.jsonl"), { ...seg, incidents: incidents.map((x) => ({ f: x.f, t: x.t, what: x.what })) });
	return seg;
}
