// Model access. Two kinds of calls:
//   chatJson()  — a VLM/LLM that answers with one JSON object (images and video in, JSON out), retried on transport,
//                 parse and validation errors; validation errors are sent back to the model to fix. A bare `claude-*`
//                 model id goes to the Anthropic API (ANTHROPIC_API_KEY); every other id goes to OpenRouter.
//   decide()    — the Decisions API on OpenRouter (typed, probabilistic answers: noul / choice / score), used for the
//                 cheap, high-frequency judgments: screen phase, "did that tap work", excitement of a frame, clarity.
// Every call is written to the ledger (cost, tokens, latency) and guarded by the budget.
import Anthropic from "@anthropic-ai/sdk";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isAnthropicModel, type Reasoning } from "./config.ts";
import type { CostKind, Ledger } from "./ledger.ts";
import { errMsg, log, run, sleep } from "./util/core.ts";

const OR = "https://openrouter.ai/api";

function headers() {
	const key = process.env.OPENROUTER_API_KEY;
	if (!key) throw new Error("OPENROUTER_API_KEY is not set (put it in .env or the environment)");
	return { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "HTTP-Referer": "https://github.com/simula-playable-agent", "X-Title": "simula-playable-agent" };
}

export type Part = { text: string } | { image: string | Buffer; mime?: string } | { video: string | Buffer };

function toContent(parts: Part[]): unknown[] {
	return parts.map((p) => {
		if ("text" in p) return { type: "text", text: p.text };
		if ("image" in p) {
			const buf = typeof p.image === "string" ? readFileSync(p.image) : p.image;
			return { type: "image_url", image_url: { url: `data:${p.mime ?? "image/jpeg"};base64,${buf.toString("base64")}` } };
		}
		const buf = typeof p.video === "string" ? readFileSync(p.video) : p.video;
		return { type: "video_url", video_url: { url: `data:video/mp4;base64,${buf.toString("base64")}` } };
	});
}

export function extractJson(text: string): unknown {
	const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
	const body = fence ? fence[1]! : text;
	const start = body.indexOf("{");
	const end = body.lastIndexOf("}");
	if (start < 0 || end <= start) throw new Error("no JSON object in model answer");
	return JSON.parse(body.slice(start, end + 1));
}

export type ChatResult<T> = { value: T; raw: string; ms: number; usd: number; tokens_in: number; tokens_out: number; attempts: number };
type ChatArgs<T> = {
	model: string;
	system: string;
	parts: Part[];
	ledger: Ledger;
	phase: string;
	kind: CostKind;
	reasoning?: Reasoning;
	/** Problems with an answer, sent back to the model to fix. May be async (e.g. trying the answer out in the browser). */
	validate?: (v: T) => string[] | Promise<string[]>;
	maxAttempts?: number;
	maxTokens?: number;
	temperature?: number;
	estimateUsd?: number;
	timeoutMs?: number;
};

/** One answer from a provider: `value` when it came as a tool call, otherwise JSON to find in `text`. `usage` is set whenever the call was billed, also when it ends in `error`. */
type Turn = { text: string; value?: unknown; usage?: { model: string; usd: number; tokens_in: number; tokens_out: number }; error?: Error };
/** A conversation with one provider: ask() sends what has been said so far, object() appends the last answer and our reply to it. */
type Chat = { ask(maxTokens: number, reasoning: Reasoning | undefined): Promise<Turn>; object(feedback: string): void };
/** The answer was cut off by the output-token limit. */
class OutOfTokens extends Error {}
/** Retrying cannot help (bad key, unknown model, rejected request). */
class Fatal extends Error {}

// ---------------------------------------------------------------------------------------------- OpenRouter
function openRouterChat(args: ChatArgs<any>): Chat {
	const messages: any[] = [{ role: "system", content: args.system }, { role: "user", content: toContent(args.parts) }];
	let last = "";
	return {
		async ask(maxTokens, reasoning) {
			const body: Record<string, unknown> = {
				model: args.model,
				messages,
				temperature: args.temperature ?? 0.4,
				max_tokens: maxTokens,
				response_format: { type: "json_object" },
			};
			if (reasoning) body.reasoning = reasoning === "none" ? { enabled: false } : { effort: reasoning };
			const r = await fetch(`${OR}/v1/chat/completions`, { method: "POST", headers: headers(), body: JSON.stringify(body), signal: AbortSignal.timeout(args.timeoutMs ?? 120_000) });
			const j: any = await r.json().catch(() => ({}));
			const turn: Turn = { text: j.choices?.[0]?.message?.content ?? "" };
			if (j.usage) turn.usage = { model: args.model, usd: Number(j.usage.cost ?? 0), tokens_in: j.usage.prompt_tokens ?? 0, tokens_out: j.usage.completion_tokens ?? 0 };
			if (!r.ok || !turn.text) {
				const why = j.error ?? j.choices?.[0]?.finish_reason ?? j;
				const msg = `HTTP ${r.status}: ${JSON.stringify(why).slice(0, 240)}`;
				turn.error = why === "length" ? new OutOfTokens(msg) : new Error(msg);
			}
			last = turn.text;
			return turn;
		},
		object(feedback) {
			messages.push({ role: "assistant", content: last }, { role: "user", content: feedback });
		},
	};
}

// ---------------------------------------------------------------------------------------------- Anthropic
// USD per million tokens: [input, output, cache read]. A 5-minute cache write costs 1.25 x input.
const ANTHROPIC_PRICES: Record<string, [number, number, number]> = {
	"claude-sonnet-5-5": [2, 10, 0.1],
	"claude-sonnet-5": [2, 10, 0.2],
	"claude-opus-5-5": [4, 20, 0.2],
	"claude-fable-5-2": [8, 40, 0.2],
};
const unpriced = new Set<string>();
function anthropicUsd(model: string, u: { input_tokens: number; output_tokens: number; cache_creation_input_tokens?: number | null; cache_read_input_tokens?: number | null }): number {
	let price = ANTHROPIC_PRICES[model];
	if (!price) {
		// Unknown model: charge the ledger at the highest rate in the table, so the budget guard errs on the safe side.
		if (!unpriced.has(model)) log.warn(`no price for ${model} in src/llm.ts; the ledger assumes the claude-fable-5-2 rate`);
		unpriced.add(model);
		price = ANTHROPIC_PRICES["claude-fable-5-2"]!;
	}
	const [pin, pout, pread] = price;
	return (u.input_tokens * pin + (u.cache_creation_input_tokens ?? 0) * pin * 1.25 + (u.cache_read_input_tokens ?? 0) * pread + u.output_tokens * pout) / 1e6;
}

// Claude has no "none" or "minimal": thinking is always adaptive and effort sets its depth.
const EFFORT: Record<Reasoning, "low" | "medium" | "high" | "xhigh" | "max"> = { none: "low", minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" };
// Thinking counts against max_tokens, so Claude always gets at least this much room (streamed, so no HTTP timeout).
const ANTHROPIC_MIN_TOKENS = 32_000;
const ANTHROPIC_MAX_TOKENS = 128_000;

// Claude answers through a tool call. Asked for bare JSON with no tool defined, Sonnet 5.5 often wrote a made-up
// tool call into its text instead (sometimes looping on it until max_tokens); with a real tool it calls the tool.
const REPLY_TOOL: Anthropic.Beta.BetaTool = {
	name: "reply",
	description: "Send your answer. The arguments are the answer itself: pass the top-level fields of the JSON object the instructions describe directly as arguments, not wrapped in another field.",
	input_schema: { type: "object", additionalProperties: true },
};
const REPLY_RULE = "Give your answer by calling the `reply` tool exactly once. Its arguments are the top-level fields of the JSON object described above. It is the only tool there is; write no other text.";

let anthropic: Anthropic | undefined;
function anthropicClient(): Anthropic {
	if (!process.env.ANTHROPIC_API_KEY) throw new Fatal("ANTHROPIC_API_KEY is not set (put it in .env or the environment)");
	return (anthropic ??= new Anthropic());
}

// Claude takes images, not video: a video part is sent as still frames with their times.
const VIDEO_FPS = 2;
const VIDEO_MAX_FRAMES = 120;
const VIDEO_FRAME_WIDTH = 360;

export async function videoFrames(video: string | Buffer): Promise<{ duration: number; step: number; frames: { t: number; jpeg: Buffer }[] }> {
	const dir = mkdtempSync(join(tmpdir(), "playable-frames-"));
	try {
		const src = typeof video === "string" ? video : join(dir, "in.mp4");
		if (typeof video !== "string") writeFileSync(src, video);
		const probe = await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", src]);
		const duration = Number(probe.stdout.trim());
		if (probe.code !== 0 || !(duration > 0)) throw new Error(`ffprobe could not read ${src}: ${probe.stderr.slice(0, 200)}`);
		const fps = Math.min(VIDEO_FPS, VIDEO_MAX_FRAMES / duration);
		const r = await run("ffmpeg", ["-loglevel", "error", "-y", "-i", src, "-vf", `fps=${fps.toFixed(4)},scale='min(${VIDEO_FRAME_WIDTH},iw)':-2`, "-q:v", "4", join(dir, "f_%05d.jpg")]);
		const files = readdirSync(dir).filter((f) => f.endsWith(".jpg")).sort().slice(0, VIDEO_MAX_FRAMES);
		if (r.code !== 0 || !files.length) throw new Error(`ffmpeg could not extract frames from ${src}: ${r.stderr.slice(0, 200)}`);
		return { duration, step: 1 / fps, frames: files.map((f, i) => ({ t: i / fps, jpeg: readFileSync(join(dir, f)) })) };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

type ImageMime = "image/jpeg" | "image/png" | "image/gif" | "image/webp";
/** The API rejects an image whose declared type does not match its bytes, so read the type from the bytes. */
function imageMime(buf: Buffer): ImageMime {
	if (buf[0] === 0x89 && buf[1] === 0x50) return "image/png";
	if (buf[0] === 0x47 && buf[1] === 0x49) return "image/gif";
	if (buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
	return "image/jpeg";
}

async function toAnthropicContent(parts: Part[]): Promise<Anthropic.Beta.BetaContentBlockParam[]> {
	const out: Anthropic.Beta.BetaContentBlockParam[] = [];
	const image = (buf: Buffer): Anthropic.Beta.BetaImageBlockParam => ({ type: "image", source: { type: "base64", media_type: imageMime(buf), data: buf.toString("base64") } });
	for (const p of parts) {
		if ("text" in p) out.push({ type: "text", text: p.text });
		else if ("image" in p) out.push(image(typeof p.image === "string" ? readFileSync(p.image) : p.image));
		else {
			const v = await videoFrames(p.video);
			out.push({ type: "text", text: `(This video is ${v.duration.toFixed(1)} s long. It is given as ${v.frames.length} still frames in order, one every ${v.step.toFixed(2)} s, without audio. The label before each frame is its time in the video.)` });
			for (const f of v.frames) out.push({ type: "text", text: `t=${f.t.toFixed(2)}s` }, image(f.jpeg));
		}
	}
	return out;
}

function anthropicChat(args: ChatArgs<any>): Chat {
	const messages: Anthropic.Beta.BetaMessageParam[] = [];
	let last: Anthropic.Beta.BetaContentBlock[] = [];
	return {
		async ask(maxTokens, reasoning) {
			const client = anthropicClient();
			if (!messages.length) messages.push({ role: "user", content: await toAnthropicContent(args.parts) });
			let msg: Anthropic.Beta.BetaMessage;
			try {
				// No `thinking` field: adaptive thinking is the default. No temperature: current models reject it.
				msg = await client.beta.messages.stream({
					model: args.model,
					max_tokens: Math.min(ANTHROPIC_MAX_TOKENS, Math.max(ANTHROPIC_MIN_TOKENS, maxTokens)),
					system: [{ type: "text", text: `${args.system}\n\n${REPLY_RULE}`, cache_control: { type: "ephemeral" } }],
					tools: [REPLY_TOOL],
					messages,
					...(reasoning ? { output_config: { effort: EFFORT[reasoning] } } : {}),
					// A request the model declines for policy reasons is retried by the API on its default fallback model.
					betas: ["server-side-fallback-2026-07-01"],
					fallbacks: "default",
				}, { timeout: Math.max(args.timeoutMs ?? 0, 600_000) }).finalMessage();
			} catch (e) {
				if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError || e instanceof Anthropic.NotFoundError || e instanceof Anthropic.BadRequestError) throw new Fatal(`Anthropic API ${e.status}: ${e.message}`);
				throw e;
			}
			const u = msg.usage;
			const reply = msg.content.find((b) => b.type === "tool_use" && b.name === REPLY_TOOL.name);
			const turn: Turn = {
				text: reply?.type === "tool_use" ? JSON.stringify(reply.input) : msg.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join(""),
				value: reply?.type === "tool_use" ? reply.input : undefined,
				usage: { model: msg.model, usd: anthropicUsd(msg.model, u), tokens_in: u.input_tokens + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0), tokens_out: u.output_tokens },
			};
			if (msg.stop_reason === "refusal") turn.error = new Error(`the model declined the request (${msg.stop_details?.category ?? "no category"})`);
			else if (msg.stop_reason === "max_tokens") turn.error = new OutOfTokens("the answer was cut off at max_tokens");
			else if (!turn.text) turn.error = new Error(`no answer (stop_reason ${msg.stop_reason})`);
			// The whole answer goes back on a retry, thinking blocks included: they must be returned unchanged.
			last = msg.content;
			return turn;
		},
		object(feedback) {
			// Every tool call needs its result in the next message; the objection goes back as the tool's error.
			const calls = last.flatMap((b) => (b.type === "tool_use" ? [b.id] : []));
			const content: Anthropic.Beta.BetaContentBlockParam[] = calls.length
				? calls.map((id) => ({ type: "tool_result", tool_use_id: id, is_error: true, content: feedback }))
				: [{ type: "text", text: `${feedback} Call the \`reply\` tool.` }];
			messages.push({ role: "assistant", content: last as Anthropic.Beta.BetaContentBlockParam[] }, { role: "user", content });
		},
	};
}

// ---------------------------------------------------------------------------------------------- chatJson
export async function chatJson<T>(args: ChatArgs<T>): Promise<ChatResult<T>> {
	const claude = isAnthropicModel(args.model);
	const chat = claude ? anthropicChat(args) : openRouterChat(args);
	let lastErr = "";
	let usd = 0, tin = 0, tout = 0;
	const t0 = Date.now();
	const maxAttempts = args.maxAttempts ?? 3;
	let maxTokens = claude ? Math.max(ANTHROPIC_MIN_TOKENS, args.maxTokens ?? 0) : args.maxTokens ?? 3000;
	let reasoning = args.reasoning;
	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		args.ledger.guard(args.estimateUsd ?? 0.02, `${args.kind} call`);
		let text = "";
		let value: unknown;
		const ts = Date.now();
		try {
			const turn = await chat.ask(maxTokens, reasoning);
			if (turn.usage) {
				usd += turn.usage.usd; tin += turn.usage.tokens_in; tout += turn.usage.tokens_out;
				args.ledger.record({ phase: args.phase, kind: args.kind, model: turn.usage.model, usd: turn.usage.usd, tokens_in: turn.usage.tokens_in, tokens_out: turn.usage.tokens_out, ms: Date.now() - ts });
			}
			if (turn.error) throw turn.error;
			text = turn.text;
			value = turn.value;
		} catch (e) {
			if (e instanceof Fatal) throw new Error(`${args.kind}: ${e.message}`);
			lastErr = errMsg(e);
			// Ran out of output tokens (reasoning ate the budget): give the next attempt more room and, on OpenRouter,
			// less thinking. Claude starts with far more room and keeps the effort it was configured with.
			if (e instanceof OutOfTokens) { maxTokens *= 2; if (!claude && reasoning && reasoning !== "none") reasoning = "low"; }
			log.warn(`${args.kind} call failed (attempt ${attempt} of ${maxAttempts}): ${lastErr.slice(0, 200)}`);
			if (attempt < maxAttempts) await sleep(1200 * attempt);
			continue;
		}
		try {
			const v = (value ?? extractJson(text)) as T;
			const problems = (await args.validate?.(v)) ?? [];
			if (problems.length === 0) return { value: v, raw: text, ms: Date.now() - t0, usd, tokens_in: tin, tokens_out: tout, attempts: attempt };
			lastErr = problems.join("; ");
			log.info(`${args.kind} answer rejected (attempt ${attempt} of ${maxAttempts}): ${lastErr.slice(0, 300)}`);
			chat.object(`Your JSON has problems:\n- ${problems.join("\n- ")}\nReturn the corrected full JSON object only.`);
		} catch (e) {
			lastErr = errMsg(e);
			chat.object(`I could not parse that (${lastErr}). Return exactly one JSON object.`);
		}
	}
	throw new Error(`${args.kind}: no valid answer after ${maxAttempts} attempts: ${lastErr}`);
}

// ---------------------------------------------------------------------------------------------- Decisions API
export type Question =
	| { type: "noul"; instructions: string; criteria?: { true: string; false: string } }
	| { type: "choice"; instructions: string; criteria: Record<string, string | null> }
	| { type: "score"; instructions: string; criteria: string[] };
export type Answer =
	| { type: "noul"; noul: number }
	| { type: "choice"; choice: string; probabilities: Record<string, number>; confidence?: number }
	| { type: "score"; score: number; probabilities?: number[] };
export type StateItem = string | { image: string | Buffer; mime?: string };

let deciderDown = 0; // consecutive failures: after a few, callers fall back to heuristics for the rest of the session

export async function decide(args: {
	model: string;
	state: StateItem[];
	questions: Record<string, Question>;
	ledger: Ledger;
	phase: string;
	maxAttempts?: number;
}): Promise<{ answers: Record<string, Answer>; ms: number } | null> {
	if (deciderDown >= 6) return null;
	const state = args.state.map((s) => (typeof s === "string" ? s : { type: "image_url", image_url: { url: `data:${s.mime ?? "image/jpeg"};base64,${(typeof s.image === "string" ? readFileSync(s.image) : s.image).toString("base64")}` } }));
	const t0 = Date.now();
	let last = "";
	for (let attempt = 1; attempt <= (args.maxAttempts ?? 3); attempt++) {
		try {
			const r = await fetch(`${OR}/alpha/decisions`, { method: "POST", headers: headers(), body: JSON.stringify({ model: args.model, state, questions: args.questions }), signal: AbortSignal.timeout(45_000) });
			const j: any = await r.json().catch(() => ({}));
			if (r.ok && j.answers) {
				deciderDown = 0;
				args.ledger.record({ phase: args.phase, kind: "decider", model: args.model, usd: Number(j.usage?.cost ?? 0), tokens_in: j.usage?.input_tokens, ms: Date.now() - t0 });
				return { answers: j.answers, ms: Date.now() - t0 };
			}
			last = `HTTP ${r.status}: ${JSON.stringify(j.error ?? j).slice(0, 200)}`;
			if (r.status === 400) break; // our request is wrong; retrying will not help
			await sleep((r.status === 429 ? 2500 : 800) * attempt);
		} catch (e) {
			last = errMsg(e);
			await sleep(800 * attempt);
		}
	}
	deciderDown++;
	log.warn(`decider failed (${deciderDown}): ${last}`);
	return null;
}

export const noul = (a: Answer | undefined): number | undefined => (a && a.type === "noul" ? a.noul : undefined);
export const choice = (a: Answer | undefined): string | undefined => (a && a.type === "choice" ? a.choice : undefined);
export const score = (a: Answer | undefined): number | undefined => (a && a.type === "score" ? a.score : undefined);
