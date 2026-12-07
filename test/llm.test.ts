// chatJson() on a Claude model, against a local stand-in for the Anthropic API (no key, no cost).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { isAnthropicModel, keysFor, type Config } from "../src/config.ts";
import { Ledger } from "../src/ledger.ts";
import { chatJson } from "../src/llm.ts";

/** One streamed Messages API answer: a thinking block, then either a `reply` tool call (an object) or text (a string). */
function sse(answer: string | object, signature: string): string {
	const tool = typeof answer !== "string";
	const events: [string, unknown][] = [
		["message_start", { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1000, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } }],
		["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } }],
		["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature } }],
		["content_block_stop", { type: "content_block_stop", index: 0 }],
		["content_block_start", { type: "content_block_start", index: 1, content_block: tool ? { type: "tool_use", id: "toolu_1", name: "reply", input: {} } : { type: "text", text: "" } }],
		["content_block_delta", { type: "content_block_delta", index: 1, delta: tool ? { type: "input_json_delta", partial_json: JSON.stringify(answer) } : { type: "text_delta", text: answer } }],
		["content_block_stop", { type: "content_block_stop", index: 1 }],
		["message_delta", { type: "message_delta", delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 500 } }],
		["message_stop", { type: "message_stop" }],
	];
	return events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join("");
}

test("bare claude-* ids are Anthropic models; the keys a config needs follow its LLM roles", () => {
	assert.equal(isAnthropicModel("claude-sonnet-5-5"), true);
	assert.equal(isAnthropicModel("anthropic/claude-sonnet-5-5"), false);
	assert.equal(isAnthropicModel("google/gemini-4-hydrogen"), false);
	const models = (planner: string, director: string, judge: string) => ({ models: { planner, director, judge, decider: "perplexity/pplx-decider-v1.3:free" } }) as Config;
	assert.deepEqual(keysFor(models("claude-sonnet-5-5", "claude-sonnet-5-5", "claude-sonnet-5-5")), { anthropic: true, openrouter: false });
	assert.deepEqual(keysFor(models("claude-sonnet-5-5", "google/gemini-4-hydrogen", "google/gemini-4-hydrogen")), { anthropic: true, openrouter: true });
	assert.deepEqual(keysFor(models("google/gemini-4-hydrogen", "google/gemini-4-hydrogen", "google/gemini-4-hydrogen")), { anthropic: false, openrouter: true });
});

test("chatJson() on a Claude model: request shape, answer by tool call, thinking returned unchanged on a retry, cost in the ledger", async () => {
	const requests: { url: string; beta: string; body: any }[] = [];
	// first a tool call with a wrong value, then (also accepted) the JSON as plain text
	const answers = [sse({ n: "three" }, "sig-1"), sse('```json\n{"n": 3}\n```', "sig-2")];
	const server = createServer((req, res) => {
		let raw = "";
		req.on("data", (d) => (raw += d));
		req.on("end", () => {
			requests.push({ url: req.url ?? "", beta: String(req.headers["anthropic-beta"] ?? ""), body: JSON.parse(raw) });
			res.writeHead(200, { "Content-Type": "text/event-stream" });
			res.end(answers[requests.length - 1]);
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const dir = mkdtempSync(join(tmpdir(), "llm-test-"));
	process.env.ANTHROPIC_API_KEY = "test-key";
	process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	try {
		const ledger = new Ledger(join(dir, "ledger.jsonl"), 1);
		const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
		const r = await chatJson<{ n: number }>({
			model: "claude-sonnet-5-5", reasoning: "xhigh", system: "Reply with JSON.", ledger, phase: "play", kind: "planner", maxTokens: 4000, temperature: 0.1,
			parts: [{ text: "How many?" }, { image: png }],
			validate: (v) => (typeof v.n === "number" ? [] : ["n must be a number"]),
		});
		assert.deepEqual(r.value, { n: 3 });
		assert.equal(r.attempts, 2);

		const [first, second] = requests.map((q) => q.body);
		assert.match(requests[0]!.url, /^\/v1\/messages/);
		assert.match(requests[0]!.beta, /server-side-fallback-2026-07-01/);
		assert.equal(first.model, "claude-sonnet-5-5");
		assert.deepEqual(first.output_config, { effort: "xhigh" });
		assert.equal(first.max_tokens, 32000, "thinking needs room: the caller's small max_tokens is raised");
		assert.deepEqual(first.tools.map((t: any) => t.name), ["reply"]);
		assert.equal("tool_choice" in first, false, "forcing a tool is rejected by current models");
		assert.equal(first.fallbacks, "default");
		assert.equal(first.stream, true);
		assert.equal("temperature" in first, false, "current Claude models reject a temperature");
		assert.equal("thinking" in first, false, "adaptive thinking is the default");
		assert.match(first.system[0].text, /^Reply with JSON\.\n\nGive your answer by calling the `reply` tool/);
		assert.deepEqual(first.system[0].cache_control, { type: "ephemeral" });
		assert.equal(first.messages[0].content[1].source.media_type, "image/png", "the image type is read from the bytes");

		assert.equal(second.messages.length, 3);
		assert.deepEqual(second.messages[0], first.messages[0], "earlier messages are sent again unchanged");
		assert.deepEqual(second.messages[1].content[0], { type: "thinking", thinking: "", signature: "sig-1" });
		assert.deepEqual(second.messages[1].content[1], { type: "tool_use", id: "toolu_1", name: "reply", input: { n: "three" } });
		assert.equal(second.messages[2].content[0].type, "tool_result");
		assert.equal(second.messages[2].content[0].tool_use_id, "toolu_1");
		assert.equal(second.messages[2].content[0].is_error, true);
		assert.match(second.messages[2].content[0].content, /n must be a number/);

		// two calls of 1000 input and 500 output tokens at $2 / $10 per million
		assert.equal(Math.round(ledger.total() * 1e6), 14000);
		assert.equal(Math.round(r.usd * 1e6), 14000);
		assert.deepEqual(ledger.all().map((e) => [e.kind, e.model, e.tokens_in, e.tokens_out]), [["planner", "claude-sonnet-5-5", 1000, 500], ["planner", "claude-sonnet-5-5", 1000, 500]]);
	} finally {
		delete process.env.ANTHROPIC_BASE_URL;
		delete process.env.ANTHROPIC_API_KEY;
		server.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
