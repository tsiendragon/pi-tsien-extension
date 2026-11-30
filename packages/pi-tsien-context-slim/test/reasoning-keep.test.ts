/**
 * 历史思考剥离的保留策略（PI_SLIM_KEEP_REASONING_TURNS）。
 *
 * 锁死的行为：
 *   - 默认保留最近 1 轮 assistant 的 thinking/reasoning（一轮里多条 assistant 全留）；
 *   - 更早轮次的 assistant 仍被剥（删 reasoning_content/reasoning 字段 + 过滤 thinking 块）；
 *   - =0 等价旧行为（全剥）；=N 保留最近 N 轮；
 *   - 没有 user 消息（或丢弃后轮数不足 N）：没有可识别的更早轮次边界，全部保留；
 *   - 尾部空轮（当轮还没产出 assistant，如刚发出的 user）不计入 N，
 *     所以上一轮真正跑过的 thinking 仍被保留；
 *   - 丢弃尾部空轮后一轮不剩（只有 user 消息）：空集，handler 不做改动。
 *
 * 开关在 factory 调用时读取 process.env，所以每个 case 都要重新调用 factory。
 * tool 外包一律关闭，避免触发小模型摘要（测试不依赖网络）。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import contextSlimExtension, { reasoningKeepIndexes } from "../src/index.ts";

type Msg = Record<string, unknown>;
type Handler = (event: unknown, ctx: ExtensionContext) => Promise<Record<string, unknown> | undefined>;

const ENV_KEYS = [
	"PI_SLIM_KEEP_REASONING_TURNS",
	"PI_SLIM_STRIP_REASONING",
	"PI_SLIM_TOOL_OUTPUT",
	"PI_SLIM_HISTORY",
	"PI_SLIM_LLM_SUMMARY",
	"PI_SLIM_BLOCK_CODE",
	"PI_SLIM_BLOCK_WEB",
	"PI_SLIM_BLOCK_RUN_CODE",
	"PI_SLIM_POLL_INTERVAL",
	"PI_SLIM_OUT_DIR",
	"PI_CODING_AGENT_DIR",
] as const;

/** 在指定 env 下重新构造扩展，拿到 context handler。 */
function contextHandler(env: Partial<Record<(typeof ENV_KEYS)[number], string>>): Handler {
	const saved = new Map<string, string | undefined>();
	for (const key of ENV_KEYS) saved.set(key, process.env[key]);
	// 默认全关：不外包、不摘要、不拦工具，只测思考剥离。
	const base: Partial<Record<(typeof ENV_KEYS)[number], string>> = {
		PI_SLIM_TOOL_OUTPUT: "0",
		PI_SLIM_HISTORY: "0",
		PI_SLIM_LLM_SUMMARY: "0",
		PI_SLIM_BLOCK_CODE: "0",
		PI_SLIM_BLOCK_WEB: "0",
		PI_SLIM_BLOCK_RUN_CODE: "0",
		PI_SLIM_OUT_DIR: "/tmp/pi-tsien-context-slim-test",
	};
	try {
		for (const key of ENV_KEYS) {
			const value = env[key] ?? base[key];
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		const handlers = new Map<string, Handler>();
		const pi = {
			on(name: string, handler: Handler) {
				handlers.set(name, handler);
				return pi;
			},
		} as unknown as ExtensionAPI;
		contextSlimExtension(pi);
		const handler = handlers.get("context");
		assert.ok(handler, "context handler must be registered");
		return handler;
	} finally {
		for (const key of ENV_KEYS) {
			const value = saved.get(key);
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

/** provider 非 anthropic，走剥离分支；sessionManager 只提供 getId。 */
const ctx = {
	ui: { notify: () => undefined },
	model: { provider: "openai", id: "test-model" },
	sessionManager: { getSessionId: () => "test-session" },
} as unknown as ExtensionContext;

function user(text: string): Msg {
	return { role: "user", content: [{ type: "text", text }] };
}

function assistant(text: string, reasoning = `why-${text}`): Msg {
	return {
		role: "assistant",
		reasoning_content: `rc-${text}`,
		reasoning: `rs-${text}`,
		content: [
			{ type: "text", text },
			{ type: "thinking", thinking: reasoning },
		],
	};
}

function toolResult(text: string): Msg {
	return { role: "toolResult", toolName: "bash", toolCallId: `call-${text}`, content: [{ type: "text", text }], isError: false };
}

async function run(handler: Handler, messages: Msg[]): Promise<Msg[]> {
	const result = await handler({ messages }, ctx);
	return result ? (result.messages as Msg[]) : messages;
}

/** 该消息是否还带着 thinking（字段或 content 块）。 */
function hasThinking(m: Msg): boolean {
	const fields = typeof m.reasoning_content === "string" || typeof m.reasoning === "string";
	const blocks = Array.isArray(m.content)
		&& (m.content as Msg[]).some((b) => b.type === "thinking" || b.type === "reasoning");
	return fields || blocks;
}

test("默认保留最后一轮：最后一条 user 之后的多条 assistant 全留，更早的被剥", async () => {
	const handler = contextHandler({ PI_SLIM_KEEP_REASONING_TURNS: undefined });
	const messages = [
		user("u1"),
		assistant("a1"), // 上一轮 → 剥
		user("u2"),
		assistant("a2"), // 本轮首次工具调用 → 留
		toolResult("ok 0"),
		assistant("a3"), // 本轮第二次 → 留
	];
	const out = await run(handler, messages);

	assert.equal(hasThinking(out[1]!), false, "更早轮次的 assistant 应被剥");
	assert.equal("reasoning_content" in out[1]!, false);
	assert.equal("reasoning" in out[1]!, false);
	assert.deepEqual((out[1]!.content as Msg[]).map((b) => b.type), ["text"]);

	// hasThinking 是「字段 OR 块」的弱断言：只断言它存在，会被「保留 reasoning 字段
	// 但误删 content 里 thinking 块」的实现蒙过去，所以保留侧必须再断言 content 块类型。
	assert.equal(hasThinking(out[3]!), true, "本轮 assistant 的 thinking 应保留");
	assert.equal(out[3]!.reasoning_content, "rc-a2");
	assert.equal(out[3]!.reasoning, "rs-a2");
	assert.deepEqual((out[3]!.content as Msg[]).map((b) => b.type), ["text", "thinking"]);
	assert.equal(hasThinking(out[5]!), true, "本轮最后一条 assistant 也应保留");
	assert.equal(out[5]!.reasoning_content, "rc-a3");
	assert.deepEqual((out[5]!.content as Msg[]).map((b) => b.type), ["text", "thinking"]);

	// 非 assistant 消息不受影响
	assert.equal(out[0], messages[0]);
	assert.equal(out[2], messages[2]);
	assert.equal(out[4], messages[4]);
});

test("没有 user 消息：无更早轮次边界，全部保留（不返回改动）", async () => {
	const handler = contextHandler({ PI_SLIM_KEEP_REASONING_TURNS: "1" });
	const messages = [assistant("a1"), toolResult("ok"), assistant("a2")];
	const result = await handler({ messages }, ctx);
	assert.equal(result, undefined, "无需改动时应返回 undefined");
	assert.equal(hasThinking(messages[0]!), true);
	assert.deepEqual((messages[0]!.content as Msg[]).map((b) => b.type), ["text", "thinking"]);
	assert.equal(hasThinking(messages[2]!), true);
	assert.deepEqual((messages[2]!.content as Msg[]).map((b) => b.type), ["text", "thinking"]);
});

test("最后一条是 user（尾部空轮不计入 1 轮）：上一轮 assistant 的 thinking 仍保留", async () => {
	const handler = contextHandler({ PI_SLIM_KEEP_REASONING_TURNS: "1" });
	const messages = [user("u1"), assistant("a1"), user("u2")];
	const out = await run(handler, messages);
	assert.equal(hasThinking(out[1]!), true, "u2 当轮还没有 assistant，不应占据 1 轮名额");
	assert.equal(out[1]!.reasoning_content, "rc-a1");
	assert.equal(out[1]!.reasoning, "rs-a1");
	assert.deepEqual((out[1]!.content as Msg[]).map((b) => b.type), ["text", "thinking"]);
	// 没有任何消息被改动，handler 应返回 undefined。
	assert.deepEqual([...reasoningKeepIndexes(messages, 1)], [1]);
});

test("尾部空轮只跳过：更早的轮次仍被剥离", async () => {
	const handler = contextHandler({ PI_SLIM_KEEP_REASONING_TURNS: "1" });
	const messages = [user("u1"), assistant("a1"), user("u2"), assistant("a2"), user("u3")];
	const out = await run(handler, messages);
	assert.equal(hasThinking(out[1]!), false, "a1 属于更早轮次，应被剥");
	assert.equal(hasThinking(out[3]!), true, "a2 属于最近一个真正跑过的轮次，应保留");
	assert.deepEqual((out[3]!.content as Msg[]).map((b) => b.type), ["text", "thinking"]);
});

test("无尾部空轮：keepTurns=1 只保留最后一轮，不多留", async () => {
	const handler = contextHandler({ PI_SLIM_KEEP_REASONING_TURNS: "1" });
	const messages = [user("u1"), assistant("a1"), user("u2"), assistant("a2")];
	const out = await run(handler, messages);
	assert.equal(hasThinking(out[1]!), false, "最后一轮已有 assistant，a1 应被剥");
	assert.equal(hasThinking(out[3]!), true);
	assert.equal(out[3]!.reasoning_content, "rc-a2");
	assert.deepEqual((out[3]!.content as Msg[]).map((b) => b.type), ["text", "thinking"]);
});

test("全是 user 消息：没有真正跑过的轮次，空集且 handler 不做改动", async () => {
	const handler = contextHandler({ PI_SLIM_KEEP_REASONING_TURNS: "1" });
	for (const messages of [[user("u1")], [user("u1"), user("u2")]] as Msg[][]) {
		assert.deepEqual([...reasoningKeepIndexes(messages, 1)], []);
		const result = await handler({ messages }, ctx);
		assert.equal(result, undefined, "没有 assistant 可剥时应返回 undefined");
	}
});

test("PI_SLIM_KEEP_REASONING_TURNS=0：等价旧行为，所有 assistant 思考都被剥", async () => {
	const handler = contextHandler({ PI_SLIM_KEEP_REASONING_TURNS: "0" });
	const messages = [
		user("u1"),
		assistant("a1"),
		user("u2"),
		assistant("a2"),
		toolResult("ok"),
		assistant("a3"),
	];
	const out = await run(handler, messages);
	for (const i of [1, 3, 5]) {
		assert.equal(hasThinking(out[i]!), false, `assistant #${i} 的思考应被剥`);
		assert.deepEqual((out[i]!.content as Msg[]).map((b) => b.type), ["text"]);
	}
});

test("PI_SLIM_KEEP_REASONING_TURNS=2：最近两轮保留，第三轮及更早被剥", async () => {
	const handler = contextHandler({ PI_SLIM_KEEP_REASONING_TURNS: "2" });
	const messages = [
		user("u1"),
		assistant("a1"), // 第 1 轮 → 剥
		user("u2"),
		assistant("a2"), // 第 2 轮 → 留
		user("u3"),
		assistant("a3"), // 第 3 轮 → 留
		toolResult("ok"),
		assistant("a4"), // 第 3 轮内 → 留
	];
	const out = await run(handler, messages);
	assert.equal(hasThinking(out[1]!), false);
	assert.equal(hasThinking(out[3]!), true);
	assert.equal(hasThinking(out[5]!), true);
	assert.equal(hasThinking(out[7]!), true);
	assert.deepEqual((out[3]!.content as Msg[]).map((b) => b.type), ["text", "thinking"]);
	assert.deepEqual((out[5]!.content as Msg[]).map((b) => b.type), ["text", "thinking"]);
	assert.deepEqual((out[7]!.content as Msg[]).map((b) => b.type), ["text", "thinking"]);
});

test("reasoningKeepIndexes：分轮边界（含 N 大于现有轮数）", () => {
	const plain = (...roles: string[]) => roles.map((role) => ({ role }));
	assert.deepEqual([...reasoningKeepIndexes(plain("user", "assistant", "user", "assistant"), 1)], [3]);
	assert.deepEqual([...reasoningKeepIndexes(plain("user", "assistant", "user", "assistant"), 2)], [1, 3]);
	assert.deepEqual([...reasoningKeepIndexes(plain("user", "assistant", "user", "assistant"), 3)], [1, 3]);
	assert.deepEqual([...reasoningKeepIndexes(plain("user", "assistant"), 0)], []);
	assert.deepEqual([...reasoningKeepIndexes(plain("assistant"), 1)], [0]);
	// 尾部空轮不计入 N。
	assert.deepEqual([...reasoningKeepIndexes(plain("user", "assistant", "user"), 1)], [1]);
	assert.deepEqual([...reasoningKeepIndexes(plain("user"), 1)], []);
	// 首个 user 之前的内容并入第 0 轮，不会被当作空轮丢掉。
	assert.deepEqual([...reasoningKeepIndexes(plain("assistant", "user", "assistant"), 1)], [2]);
	assert.deepEqual([...reasoningKeepIndexes(plain("assistant", "user", "assistant"), 2)], [0, 2]);
});