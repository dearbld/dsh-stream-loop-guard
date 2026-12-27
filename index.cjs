"use strict";
// dsh-stream-loop-guard — host-level stream-frame loop detection gate for DSH agents.
//
// Monitors agent/assistant-stream frames globally; detects "same-unit consecutive
// repetition loops" in text output and cancels the offending attempt.
//
// Mechanism (zero vendor intrusion; uninstall = full rollback):
//   Detection: ctx.on("agent/assistant-stream", …, {global:true})
//   Cancellation: agent.cancel({kind:"hook", reason:…}, {keepInbox:true})
//     — cause belongs to the closed union AgentCancelCause; "hook" is the only
//       variant that carries a custom string.
//   Complements dsh-loop-breaker (same-argument tool-call circuit breaker) — different
//   detection surface, zero conflict.
//
// Detection criteria:
//   Per-session accumulation of current attempt text (text-delta append); each frame
//   takes a tail window of 256 characters; candidate unit length L ∈ 12..32:
//   P = last L chars, count consecutive repetitions k leftward (leftmost partial = 0.5).
//   Trigger: k ≥ 8 AND P.trim() ≥ 12 chars (excludes table separators and single-char repeats).
//   Attempt boundary (start/end frame) resets; post-cancel fuse prevents re-fire.
//
// Observability: loopGuardFrames / loopGuardTriggers / loopGuardSuppressedChars.
// Kill switch: LOOP_GUARD_OFF=1 (first-line short-circuit, zero overhead).

const TAIL_WINDOW = 256;
const MIN_UNIT = 12;
const MAX_UNIT = 32;
const MIN_TRIM = 12;
const TRIGGER_K = 8;
const MIN_TEXT = TRIGGER_K * MIN_UNIT; // 96 — minimum trigger length

const stats = { loopGuardFrames: 0, loopGuardTriggers: 0, loopGuardSuppressedChars: 0 };

/** Minimum period length of a unit (irreducible = unit.length). */
function minPeriod(unit) {
	for (let p = 1; p <= unit.length >> 1; p++) {
		if (unit.length % p !== 0) continue;
		let ok = true;
		for (let i = p; i < unit.length; i++) if (unit[i] !== unit[i - p]) { ok = false; break; }
		if (ok) return p;
	}
	return unit.length;
}

/** Tail-window minimum repeating unit detection: hit → { unit, k }, miss → null. */
function detectLoop(text) {
	const tail = text.length > TAIL_WINDOW ? text.slice(-TAIL_WINDOW) : text;
	for (let L = MIN_UNIT; L <= MAX_UNIT && L <= tail.length; L++) {
		const unit = tail.slice(-L);
		if (unit.trim().length < MIN_TRIM) continue;
		// Period reduction: units like "啊×12" or "==×6" reduce to <12-char periods;
		// trim length can fool the lower bound, but reduced period excludes them.
		if (minPeriod(unit) < MIN_UNIT) continue;
		let k = 0;
		let pos = tail.length;
		while (pos - L >= 0 && tail.slice(pos - L, pos) === unit) { k++; pos -= L; }
		if (pos > 0 && tail.slice(0, pos) === unit.slice(L - pos)) k += 0.5; // leftmost partial
		if (k >= TRIGGER_K) return { unit, k };
	}
	return null;
}

module.exports = {
	name: "dsh-stream-loop-guard",
	// Test hooks (direct invocation of detection logic):
	_detectLoop: detectLoop,
	_stats: stats,
	apply(ctx) {
		const logger = ctx.logger?.("loop-guard") ?? console;
		if (process.env.LOOP_GUARD_OFF === "1") {
			logger.info("[loop-guard] LOOP_GUARD_OFF=1 — gate disabled (env short-circuit)");
			return;
		}
		const attempts = new Map(); // sessionId -> { text, attemptId, fired }
		const reset = (sid, attemptId) => {
			const st = { text: "", attemptId, fired: false };
			attempts.set(sid, st);
			return st;
		};
		const offStream = ctx.on("agent/assistant-stream", ({ agent, frame }) => {
			try { // Any gate exception → pass through; never become a new fault source.
				const sid = agent?.session?.id;
				if (sid === undefined) return;
				if (frame.type === "start") { reset(sid, frame.attemptId); return; }
				if (frame.type === "end") { attempts.delete(sid); return; }
				if (frame.type !== "chunk") return;
				const chunk = frame.chunk;
				if (chunk?.type !== "text-delta" || typeof chunk.text !== "string") return;
				let st = attempts.get(sid);
				if (st === undefined || st.attemptId !== frame.attemptId) st = reset(sid, frame.attemptId);
				if (st.fired) return;
				st.text += chunk.text;
				stats.loopGuardFrames++;
				if (st.text.length < MIN_TEXT) return;
				const hit = detectLoop(st.text);
				if (hit === null) return;
				st.fired = true;
				stats.loopGuardTriggers++;
				stats.loopGuardSuppressedChars += st.text.length;
				const preview = hit.unit.trim().slice(0, 40);
				logger.warn(`[loop-guard] loop aborted (#${stats.loopGuardTriggers}): unit "${preview}…" ×${hit.k} (session ${sid}, attempt ${frame.attemptId})`);
				agent.cancel({ kind: "hook", reason: `loop-guard: unit×${hit.k}` }, { keepInbox: true });
			} catch { /* pass through */ }
		}, { global: true });
		const offDisposed = ctx.on("agent/disposed", ({ agent }) => {
			attempts.delete(agent?.session?.id);
		}, { global: true });
		ctx.effect(() => () => {
			try { offStream?.(); } catch { /* ignore */ }
			try { offDisposed?.(); } catch { /* ignore */ }
			attempts.clear();
		}, "loop-guard: detach stream listeners");
		logger.info("[loop-guard] loop detection gate active (tail 256, unit 12-32 chars, ≥8 periods triggers; LOOP_GUARD_OFF=1 to disable)");
	},
};
