import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	backstopCompactionFailedError,
	COMPACTION_RECOVERY_ENTRY_TYPE,
	compactionFailedError,
	type CompactionBackstopInput,
	DEFAULT_COMPACTION_RESERVE_TOKENS,
	decideCompactionBackstop,
	decideCompactionRecovery,
	isCompressionFailure,
	MAX_COMPACTION_RECOVERIES_PER_PROMPT,
	readCompactionRecoveryEntry,
	readCompactionThresholdSettings,
} from "./compaction-recovery.ts";

const PROXY_503 =
	'503 {"error":{"type":"server_error","code":"preflight_compress_failed","message":"context ~301227 tokens exceeds the model window 200000 (model=claude-opus-5-5), with 11 compressible range(s) still visible and preflight compression could not bring it under","retryable":false}}';
const PROXY_413 =
	'413 {"error":{"type":"server_error","code":"preflight_compress_failed","message":"payload core text alone is ~2570486 bytes","retryable":false}}';

function response(stopReason: string, errorMessage: string | undefined): AssistantMessage {
	return {
		role: "assistant",
		provider: "anthropic",
		model: "claude-opus-5-5",
		stopReason,
		errorMessage,
		content: [],
	} as unknown as AssistantMessage;
}

test("a failed response carrying the proxy's preflight_compress_failed code is a compression failure", () => {
	assert.equal(isCompressionFailure(response("error", PROXY_503)), true);
	assert.equal(isCompressionFailure(response("error", PROXY_413)), true);
});

test("other errors, missing error text and completed responses are not compression failures", () => {
	assert.equal(isCompressionFailure(response("error", '429 {"type":"error","error":{"type":"rate_limit_error","message":"Error"}}')), false);
	assert.equal(isCompressionFailure(response("error", undefined)), false);
	assert.equal(isCompressionFailure(response("stop", "preflight_compress_failed")), false);
});

test("the first compression failure of a prompt compacts and names the proxy's reason without its JSON", () => {
	const decision = decideCompactionRecovery(response("error", PROXY_503), 0);
	assert.equal(decision.kind, "compact");
	if (decision.kind !== "compact") return;
	assert.match(decision.notice, /^Auto model: context compression failed \(context ~301227 tokens exceeds the model window 200000/);
	assert.match(decision.notice, /\); compacting the session, then continuing$/);
	assert.doesNotMatch(decision.notice, /[{}]/);
});

test("a second compression failure in the same prompt stops with a visible error instead of looping", () => {
	const decision = decideCompactionRecovery(response("error", PROXY_503), MAX_COMPACTION_RECOVERIES_PER_PROMPT);
	assert.equal(decision.kind, "give-up");
	if (decision.kind !== "give-up") return;
	assert.match(decision.error, /^Auto model: context compression failed again after an automatic compaction \(context ~301227/);
	assert.match(decision.error, /\); stopped\. Run \/compact, then continue$/);
});

test("the detail is cut to 160 characters, and an unparsable error falls back to its first line", () => {
	const longMessage = "x".repeat(400);
	const longDecision = decideCompactionRecovery(
		response("error", `503 {"error":{"code":"preflight_compress_failed","message":"${longMessage}"}}`),
		0,
	);
	assert.equal(longDecision.kind === "compact" && longDecision.notice.includes(`(${"x".repeat(160)})`), true);
	const plainDecision = decideCompactionRecovery(response("error", "proxy said preflight_compress_failed\nsecond line"), 0);
	assert.equal(plainDecision.kind === "compact" && plainDecision.notice.includes("(proxy said preflight_compress_failed)"), true);
});

test("errors that are not compression failures are left to the failover", () => {
	assert.equal(decideCompactionRecovery(response("error", "overloaded_error"), 0).kind, "not-compression-failure");
	assert.equal(decideCompactionRecovery(response("stop", undefined), 0).kind, "not-compression-failure");
});

test("a failed compaction names the failed action and how to recover by hand", () => {
	assert.equal(
		compactionFailedError(new Error("Nothing to compact (session too small)")),
		"Auto model: compaction after the failed context compression failed (Nothing to compact (session too small)); run /compact, then continue",
	);
	assert.equal(
		compactionFailedError(new Error("")),
		"Auto model: compaction after the failed context compression failed (unknown error); run /compact, then continue",
	);
});

test("recovery entries of a session file are read with their status", () => {
	const entry = (data: unknown) => ({ type: "custom", id: "a1", customType: COMPACTION_RECOVERY_ENTRY_TYPE, data });
	assert.deepEqual(readCompactionRecoveryEntry(entry({ status: "compacting" })), { status: "compacting" });
	assert.deepEqual(readCompactionRecoveryEntry(entry({ status: "continued", extra: 1 })), { status: "continued" });
	assert.deepEqual(readCompactionRecoveryEntry(entry({ status: "failed", reason: "boom" })), { status: "failed", reason: "boom" });
});

test("anything else is not a recovery entry", () => {
	assert.equal(readCompactionRecoveryEntry({ type: "custom", customType: "auto-model-route", data: { status: "compacting" } }), undefined);
	assert.equal(readCompactionRecoveryEntry({ type: "custom_message", customType: COMPACTION_RECOVERY_ENTRY_TYPE, data: { status: "compacting" } }), undefined);
	assert.equal(readCompactionRecoveryEntry({ type: "custom", customType: COMPACTION_RECOVERY_ENTRY_TYPE, data: { status: "failed" } }), undefined);
	assert.equal(readCompactionRecoveryEntry({ type: "custom", customType: COMPACTION_RECOVERY_ENTRY_TYPE, data: { status: "done" } }), undefined);
	assert.equal(readCompactionRecoveryEntry({ type: "custom", customType: COMPACTION_RECOVERY_ENTRY_TYPE }), undefined);
	assert.equal(readCompactionRecoveryEntry(null), undefined);
	assert.equal(readCompactionRecoveryEntry("compacting"), undefined);
	assert.equal(readCompactionRecoveryEntry([]), undefined);
});

const GEMINI_WINDOW = 512_000;
const PI_THRESHOLD = GEMINI_WINDOW - DEFAULT_COMPACTION_RESERVE_TOKENS;

function backstopInput(tokens: number | null, overrides: Partial<CompactionBackstopInput> = {}): CompactionBackstopInput {
	return {
		usage: { tokens, contextWindow: GEMINI_WINDOW },
		settings: { isAutoCompactionEnabled: true, reserveTokens: DEFAULT_COMPACTION_RESERVE_TOKENS },
		recoveriesThisPrompt: 0,
		isRecoveryRunning: false,
		...overrides,
	};
}

test("the backstop compacts only past Pi's own threshold of contextWindow - reserveTokens", () => {
	assert.equal(PI_THRESHOLD, 495_616);
	assert.deepEqual(decideCompactionBackstop(backstopInput(PI_THRESHOLD)), { kind: "below-threshold" });
	assert.deepEqual(decideCompactionBackstop(backstopInput(100_000)), { kind: "below-threshold" });
	assert.deepEqual(decideCompactionBackstop(backstopInput(PI_THRESHOLD + 1)), {
		kind: "compact",
		notice: "Auto model: the context holds 495617 of 512000 tokens, past the compaction threshold of 495616; compacting the session, then continuing",
	});
});

test("a fractional token count past the threshold compacts", () => {
	assert.deepEqual(decideCompactionBackstop(backstopInput(495_616.5)), {
		kind: "compact",
		notice: "Auto model: the context holds 495617 of 512000 tokens, past the compaction threshold of 495616; compacting the session, then continuing",
	});
});

test("the backstop honours the configured reserve", () => {
	const settings = { isAutoCompactionEnabled: true, reserveTokens: 100_000 };
	assert.deepEqual(decideCompactionBackstop(backstopInput(412_000, { settings })), { kind: "below-threshold" });
	assert.equal(decideCompactionBackstop(backstopInput(412_001, { settings })).kind, "compact");
});

test("without a usage reading or a window the backstop does nothing", () => {
	assert.deepEqual(decideCompactionBackstop(backstopInput(null)), { kind: "no-usage" });
	assert.deepEqual(decideCompactionBackstop(backstopInput(700_000, { usage: undefined })), { kind: "no-usage" });
	assert.deepEqual(decideCompactionBackstop(backstopInput(700_000, { usage: { tokens: 700_000, contextWindow: 0 } })), { kind: "no-usage" });
	assert.deepEqual(decideCompactionBackstop(backstopInput(700_000, { usage: { tokens: 700_000, contextWindow: Number.NaN } })), { kind: "no-usage" });
	assert.deepEqual(decideCompactionBackstop(backstopInput(700_000, { usage: { tokens: 700_000, contextWindow: 100_000.5 } })), { kind: "no-usage" });
	assert.deepEqual(decideCompactionBackstop(backstopInput(Number.NaN)), { kind: "no-usage" });
	assert.deepEqual(decideCompactionBackstop(backstopInput(1.5)), { kind: "below-threshold" });
	const missingWindow = { tokens: 700_000 } as unknown as CompactionBackstopInput["usage"];
	assert.deepEqual(decideCompactionBackstop(backstopInput(700_000, { usage: missingWindow })), { kind: "no-usage" });
});

test("the backstop leaves a session alone when you turned automatic compaction off", () => {
	const settings = { isAutoCompactionEnabled: false, reserveTokens: DEFAULT_COMPACTION_RESERVE_TOKENS };
	assert.deepEqual(decideCompactionBackstop(backstopInput(700_000, { settings })), { kind: "auto-compaction-disabled" });
});

test("the backstop does not start a second recovery while one runs, nor past the per-prompt limit it shares", () => {
	assert.deepEqual(decideCompactionBackstop(backstopInput(700_000, { isRecoveryRunning: true })), { kind: "already-recovering" });
	assert.deepEqual(decideCompactionBackstop(backstopInput(700_000, { recoveriesThisPrompt: MAX_COMPACTION_RECOVERIES_PER_PROMPT })), {
		kind: "limit-reached",
	});
	assert.deepEqual(decideCompactionBackstop(backstopInput(PI_THRESHOLD, { isRecoveryRunning: true, recoveriesThisPrompt: 1 })), {
		kind: "below-threshold",
	});
});

test("Pi's compaction settings are read with its defaults and its per-model override", () => {
	assert.deepEqual(readCompactionThresholdSettings(undefined, "auto/auto"), { isAutoCompactionEnabled: true, reserveTokens: 16_384 });
	assert.deepEqual(readCompactionThresholdSettings({}, undefined), { isAutoCompactionEnabled: true, reserveTokens: 16_384 });
	const ordinary = { compaction: { reserveTokens: 50_000 } };
	assert.deepEqual(readCompactionThresholdSettings(ordinary, "auto/auto"), { isAutoCompactionEnabled: true, reserveTokens: 50_000 });
	const overridden = { compaction: { reserveTokens: 50_000, modelOverrides: { "auto/auto": { reserveTokens: 400_000 } } } };
	assert.equal(readCompactionThresholdSettings(overridden, "auto/auto").reserveTokens, 400_000);
	assert.equal(readCompactionThresholdSettings(overridden, "gemini-app/gemini-3-pro").reserveTokens, 50_000);
	assert.equal(readCompactionThresholdSettings(overridden, undefined).reserveTokens, 50_000);
	assert.equal(readCompactionThresholdSettings({ compaction: { reserveTokens: 0 } }, undefined).reserveTokens, 0);
	assert.deepEqual(readCompactionThresholdSettings({ compaction: { enabled: false } }, undefined), {
		isAutoCompactionEnabled: false,
		reserveTokens: 16_384,
	});
});

test("invalid compaction settings fall back to the next level instead of failing the turn", () => {
	for (const invalid of [-1, 1.5, "8000", null, Number.NaN]) {
		const settings = { compaction: { reserveTokens: 50_000, modelOverrides: { "auto/auto": { reserveTokens: invalid } } } };
		assert.equal(readCompactionThresholdSettings(settings, "auto/auto").reserveTokens, 50_000, `override ${String(invalid)}`);
		assert.equal(readCompactionThresholdSettings({ compaction: { reserveTokens: invalid } }, undefined).reserveTokens, 16_384);
	}
	assert.equal(readCompactionThresholdSettings({ compaction: { enabled: "no" } }, undefined).isAutoCompactionEnabled, true);
	assert.deepEqual(readCompactionThresholdSettings("garbage", "auto/auto"), { isAutoCompactionEnabled: true, reserveTokens: 16_384 });
	assert.deepEqual(readCompactionThresholdSettings({ compaction: { modelOverrides: { "auto/auto": 3 } } }, "auto/auto"), {
		isAutoCompactionEnabled: true,
		reserveTokens: 16_384,
	});
});

test("a failed backstop compaction names the action and how to recover by hand", () => {
	assert.equal(
		backstopCompactionFailedError(new Error("summarization timed out")),
		"Auto model: compaction of the oversized context failed (summarization timed out); run /compact, then continue",
	);
	assert.equal(
		backstopCompactionFailedError(new Error("")),
		"Auto model: compaction of the oversized context failed (unknown error); run /compact, then continue",
	);
});
