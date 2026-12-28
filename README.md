# dsh-stream-loop-guard

Host-level stream-frame loop detection gate for [DSH](https://github.com/deepseek-ai/dsh) agents.

## What it does

Monitors `agent/assistant-stream` frames globally across all sessions. When an agent's text output enters a repetitive loop (the same text unit repeated ≥8 consecutive times), the gate **cancels the current attempt** to prevent runaway token consumption.

This complements [dsh-loop-breaker](https://github.com/dearbld/dsh-loop-breaker) (which detects same-argument tool-call loops at the tool pipeline level). The two operate on different surfaces with zero conflict.

## Detection criteria

| Parameter | Value | Rationale |
|-----------|-------|-----------|
| Tail window | 256 chars | Sufficient context for period detection |
| Unit length | 12–32 chars | Excludes table separators (6–10) and single-char repeats |
| Trigger threshold | ≥8 consecutive periods | Case study: 434 repetitions → 54× earlier intervention |
| Minimum trimmed length | 12 chars | Prevents whitespace-only false positives |
| Period reduction | Irreducible period ≥12 | Excludes "啊×12", "==×6" etc. that reduce to short periods |

## Install

### From source (currently available)

```bash
dsh plugin --profile web add git+https://github.com/dearbld/dsh-stream-loop-guard.git
```

The spec is the GitHub repository address. DSH runs pnpm in the profile directory to fetch the package from git and checks the package's bundle declaration.

### From npm (not yet published)

```bash
dsh plugin --profile web add dsh-stream-loop-guard
```

This package is not on npm yet; use the source install above. The command will work once the package is published to the npm registry.

Or add to your profile's `package.json` dependencies:

```json
{ "dependencies": { "dsh-stream-loop-guard": "^0.1.1" } }
```

The `package.json` form resolves the version from the npm registry, so it also only works after publication.

## Configuration

| Environment variable | Effect |
|---------------------|--------|
| `LOOP_GUARD_OFF=1` | Disable the gate entirely (zero overhead, first-line short-circuit) |

No other configuration needed. The gate activates automatically on plugin load.

## Observability

Three counters exposed via `_stats`:

- `loopGuardFrames` — total text-delta frames processed
- `loopGuardTriggers` — number of loops detected and cancelled
- `loopGuardSuppressedChars` — total characters in cancelled attempts

## How it works

1. Listens to `agent/assistant-stream` events globally (`{global: true}`)
2. Accumulates text per session per attempt (reset on `start`/`end` frames)
3. On each `text-delta` chunk, checks the tail window for repeating units
4. On trigger: fires `agent.cancel({kind:"hook", reason:"loop-guard: unit×N"}, {keepInbox:true})`
5. Post-cancel fuse prevents re-firing within the same attempt
6. Any internal exception → pass through (the gate never becomes a fault source)

## Safety

- **Zero vendor intrusion** — uses only public DSH/Cordis APIs
- **Uninstall = full rollback** — no persistent state, no config changes
- **Fail-open** — any exception in the gate itself is silently caught; agent continues normally
- **`keepInbox: true`** — cancelled attempt's inbox messages are preserved

## License

MIT
