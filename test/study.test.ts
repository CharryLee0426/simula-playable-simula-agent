// Unit tests for the code study and the autopilot: reading material, controller sandbox, action contract, HUD incidents.
import assert from "node:assert/strict";
import { test } from "node:test";
import { compilePolicy, hudOf, incidentsOf, normalizeAction, toGesture } from "../src/agent/autopilot.ts";
import { chunks, gameScore, libraryName, prepareSource, stripData } from "../src/agent/source.ts";
import { briefShape, briefText, probeShape, tryAutopilot, type GameBrief } from "../src/agent/study.ts";

test("stripData replaces encoded data, number tables and word lists, and leaves code alone", () => {
	const b64 = "A".repeat(5000);
	const src = `const img = "data:image/png;base64,${b64}"; const k = "${"QUJD".repeat(100)}";\nconst tbl = [${Array.from({ length: 300 }, (_, i) => i * 0.5).join(", ")}];\nconst words = [${Array.from({ length: 200 }, (_, i) => `"w${i}"`).join(", ")}];\nfunction update(dt) { player.x += vx * dt; if (hit(player, rock)) lives--; }`;
	const out = stripData(src);
	assert.ok(out.length < 1200, `stripped to ${out.length} chars`);
	assert.match(out, /data:image\/png;base64,<\d+ KB of encoded data>/);
	assert.match(out, /\/\* 300 numbers \*\//);
	assert.match(out, /short strings/);
	assert.ok(out.includes("function update(dt) { player.x += vx * dt; if (hit(player, rock)) lives--; }"));
});

test("a script with a licence header is a library; the game's own code is not", () => {
	assert.equal(libraryName(`/*! three.quarks 0.17.1 | MIT License | Copyright (c) 2019 */\n${"x=1;".repeat(3000)}`), "three.quarks 0.17.1 | MIT License | Copyright (c) 2019");
	assert.equal(libraryName(`// my game\nvar score = 0;\n${"x=1;".repeat(3000)}`), null);
	assert.equal(libraryName("/*! tiny MIT */ x=1;"), null, "small scripts are kept");
});

test("chunks cover the code exactly, also very long minified lines", () => {
	const code = `${"a=1;b=2;".repeat(2000)}\nfunction f(){return 1}\n${"line of code;\n".repeat(400)}`;
	const cs = chunks(code, 2500);
	assert.equal(cs.join(""), code);
	assert.ok(cs.every((c) => c.length <= 2500 * 1.5 + 2), `max chunk ${Math.max(...cs.map((c) => c.length))}`);
});

test("game logic outscores engine code", () => {
	assert.ok(gameScore("if (player.lives <= 0) { state = 'gameover'; showEndCard(); } score += combo * 10;") > gameScore("Matrix4.prototype.multiply = function (m) { const te = this.elements; return new Float32Array(16); }"));
});

test("prepareSource keeps everything under budget, and the game's code (not the engine's) over budget", () => {
	const game = { url: "file:///g.html", source: "function update(dt) { if (player.hit(enemy)) { lives--; if (lives <= 0) state = 'gameover'; } score += 10; }\n".repeat(20) };
	const engine = { url: "blob:null/1", source: "Matrix4.prototype.multiply = function (m) { const e = new Float32Array(16); return this; };\n".repeat(4000) };
	const lib = { url: "blob:null/2", source: `/*! fflate - MIT license - github.com/101arrowz/fflate */\n${"var q=1;".repeat(2000)}` };
	const small = prepareSource([game, lib], "<html><body><canvas></canvas></body></html>", 240_000);
	assert.ok(small.text.includes(game.source));
	assert.match(small.text, /third-party library, omitted: fflate/);
	const big = prepareSource([engine, game], "<html></html>", 30_000);
	assert.ok(big.chars <= 36_000, `${big.chars} chars`);
	assert.ok(big.text.includes("function update(dt)"), "the game's code is kept");
	assert.match(big.text, /omitted \(engine or library code\)/);
	assert.equal(prepareSource([game, game], "", 1e6).scripts.length, 1, "duplicates are dropped");
});

test("normalizeAction accepts the contract, clamps points and explains mistakes", () => {
	assert.deepEqual(normalizeAction(null).a, { kind: "none" });
	assert.deepEqual(normalizeAction({ tap: [500, 1200], why: "x" }), { a: { kind: "tap", at: [500, 1000] }, why: "x" });
	assert.deepEqual(normalizeAction({ swipe: "left" }).a, { kind: "swipe", dir: "left", at: [600, 500] });
	assert.deepEqual(normalizeAction({ touch: [800, 200] }).a, { kind: "touch", at: [800, 200] });
	assert.deepEqual(normalizeAction({ hold: [100, 100], ms: 99999 }).a, { kind: "hold", at: [100, 100], ms: 4000 });
	assert.equal(normalizeAction({ drag: [[1, 2], [3, 4]], ms: 300 }).a.kind, "drag");
	assert.deepEqual(normalizeAction({ release: true }).a, { kind: "release" });
	assert.deepEqual(normalizeAction({ yield: "popup" }).a, { kind: "yield", reason: "popup" });
	assert.deepEqual(normalizeAction({ type: "tap", point: [10, 20] }).a, { kind: "tap", at: [10, 20] }, "the planner's format works too");
	assert.match(normalizeAction({ swipe: "sideways" }).error!, /swipe must be/);
	assert.match(normalizeAction({ tap: [Number.NaN, 3] }).error!, /tap needs/);
	assert.match(normalizeAction({ jump: true }).error!, /unknown action/);
	assert.match(normalizeAction([1, 2]).error!, /array/);
});

test("toGesture maps 0-1000 [y, x] to CSS px", () => {
	assert.deepEqual(toGesture({ kind: "tap", at: [500, 250] }, 360, 640), { kind: "tap", points: [{ x: 90, y: 320 }] });
	const sw = toGesture({ kind: "swipe", dir: "up", at: [500, 500] }, 360, 640)!;
	assert.ok(sw.points[1]!.y < sw.points[0]!.y - 100);
	assert.equal(toGesture({ kind: "touch", at: [1, 1] }, 360, 640), null);
});

test("the controller runs in its own realm with a time limit, seeded randomness and memory", () => {
	const p = compilePolicy(`function lane(x) { return x < 120 ? 0 : x < 240 ? 1 : 2; }
		function decide(s, api, mem) { mem.n = (mem.n || 0) + 1; if (!Array.isArray(s.rocks)) throw new Error("not an array");
			const r = Math.random(); return s.rocks.some((k) => lane(k.x) === lane(s.px)) ? { swipe: "left", why: "rock " + mem.n + " " + api.latency_ms + " " + (api.prev ? 1 : 0) + " " + r.toFixed(3) } : null; }`, 7);
	const s = JSON.stringify({ px: 180, rocks: [{ x: 170 }] });
	const a = p.decide(s, null, { latency_ms: 210 }) as any;
	assert.match(a.why, /^rock 1 210 0 0\.\d{3}$/);
	const b = p.decide(s, s, { latency_ms: 210 }) as any;
	assert.match(b.why, /^rock 2 210 1/);
	assert.equal(compilePolicy("function decide(){ return { tap: [Math.random(), 1] }; }", 7).decide("{}", null, {}) as any instanceof Object, false, "objects come from the controller's own realm");
	const r1 = (compilePolicy("function decide(){ return Math.random(); }", 3).decide("{}", null, {})) as number;
	const r2 = (compilePolicy("function decide(){ return Math.random(); }", 3).decide("{}", null, {})) as number;
	assert.equal(r1, r2, "seeded");
	p.reset();
	assert.match((p.decide(s, null, {}) as any).why, /^rock 1 /, "reset clears mem");
	const loop = compilePolicy("function decide(){ for(;;){} }", 1, 30);
	assert.throws(() => loop.decide("{}", null, {}), /timed out/i);
	assert.throws(() => compilePolicy("const x = 1;"), /decide/);
	assert.throws(() => compilePolicy("function decide(s) { return process.exit(1); }").decide("{}", null, {}), /process is not defined/);
});

test("hudOf finds mode, lives, score and level by name; incidentsOf reports lost lives and fail modes", () => {
	assert.deepEqual(hudOf({ Mode: "play", lives: 3, score: 120, wave: 2, other: 1 }), { mode: "play", lives: 3, score: 120, level: 2 });
	assert.deepEqual(hudOf({ hud: { hp: 40 }, state: "run" }), { mode: "run", lives: 40, score: undefined, level: undefined });
	assert.deepEqual(hudOf(null), {});
	assert.deepEqual(incidentsOf({ mode: "play", lives: 3 }, { mode: "play", lives: 2 }, []), ["lives 3 → 2"]);
	assert.deepEqual(incidentsOf({ mode: "play" }, { mode: "over" }, ["over"]), ["mode play → over (a fail mode)"]);
	assert.deepEqual(incidentsOf({ mode: "over" }, { mode: "over" }, ["over"]), [], "only on entering it");
	assert.deepEqual(incidentsOf({ lives: 2 }, { lives: 3 }, []), []);
});

const brief: GameBrief = {
	title: "Rock Run", genre: "dodger", summary: "Dodge rocks.", controls: "Swipe left/right anywhere.", flow: "title → play → over → end card",
	rules: ["3 lives"], hazards: ["red rocks fall"], features: ["shield"], strategy: ["stay central"], realtime: true,
	probe: { anchor: "update(dt);", expr: "{ mode }", fail_modes: ["over"] }, autopilot: { code: "function decide(s){ return null; }" },
};

test("briefShape checks completeness and the realtime contract", () => {
	assert.deepEqual(briefShape(brief), []);
	assert.ok(briefShape({ ...brief, autopilot: null }).some((e) => e.includes("write the autopilot")));
	assert.ok(briefShape({ ...brief, probe: null }).some((e) => e.includes("needs a probe")));
	assert.ok(briefShape({ ...brief, realtime: "yes" as any }).some((e) => e.includes("realtime")));
	assert.ok(briefShape({ ...brief, rules: "many" as any }).some((e) => e.includes("rules")));
	assert.deepEqual(briefShape({ ...brief, realtime: false, probe: null, autopilot: null }), []);
	assert.ok(probeShape({ anchor: "x", expr: "{}" }).some((e) => e.includes("anchor")));
});

test("tryAutopilot compiles the controller and calls it on a real state", () => {
	assert.deepEqual(tryAutopilot({ code: "function decide(s, api){ return api.finger ? { release: true } : { touch: [800, s.x] }; }" }, '{"x":500}', 360, 640), []);
	assert.match(tryAutopilot({ code: "function decide(s){ return s.missing.x; }" }, '{"x":1}', 360, 640)[0]!, /threw/);
	assert.match(tryAutopilot({ code: "function decide(){ return { fly: 1 }; }" }, "{}", 360, 640)[0]!, /invalid action/);
	assert.match(tryAutopilot({ code: "function decide( {" }, "{}", 360, 640)[0]!, /does not compile/);
});

test("briefText is compact and complete", () => {
	const t = briefText(brief);
	assert.match(t, /^Rock Run \(dodger\): Dodge rocks\./);
	for (const k of ["Controls:", "Flow:", "Rules:", "Hazards:", "Features:", "Expert strategy:"]) assert.ok(t.includes(k), k);
	assert.ok(!t.includes("update(dt)"), "the probe is a tool, not reading for the planner");
});

test("the planner may hand play to the autopilot only when there is one, and only as the turn's only action", async () => {
	const { validatePlan } = await import("../src/agent/play.ts");
	const base = { screen: "s", phase: "gameplay", progress: "", notes: "", watch_ms: 500 };
	const ap = { type: "autopilot", duration_ms: 8000, intent: "dodge" };
	assert.deepEqual(validatePlan({ ...base, actions: [ap] } as any, 0, { autopilot: true }), []);
	assert.ok(validatePlan({ ...base, actions: [ap] } as any, 0).some((e) => e.includes("no autopilot")));
	assert.ok(validatePlan({ ...base, actions: [ap, { type: "tap", point: [1, 1] }] } as any, 0, { autopilot: true }).some((e) => e.includes("only action")));
	assert.ok(validatePlan({ ...base, actions: [{ ...ap, duration_ms: 99999 }] } as any, 0, { autopilot: true }).some((e) => e.includes("1000-20000")));
});
