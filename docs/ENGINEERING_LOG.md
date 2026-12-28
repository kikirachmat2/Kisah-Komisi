# Engineering Log — Kisah Komisi (`kisahkomisi-bot`)

Persistent technical memory for `@kikipunyacerita` content engine, deterministic math guards, auto-reply circuit breaker, and conversion funnel upgrades.

## Entry Template
```markdown
## YYYY-MM-DD | `<short-sha>` | <Scope / Title>
- **Files**: `<path1>`, `<path2>`
- **Root Cause & Logic Trace**: `<cron/scheduler -> generator/math -> Zura advisory -> Threads API/auto-reply -> SQLite>`
- **Fix / Change**: `<concise diff summary>`
- **Verification**: `<node --check + npm test + live PM2/systemd log proof>`
- **Upgrade Next**: `<1-2 concrete next-level reach/conversion/reliability upgrades>`
```

---

## 2026-12-28 | `baseline` | Permanent Rules & Engineering Log Bootstrap
- **Files**: `AGENTS.md`, `docs/ENGINEERING_LOG.md`
- **Root Cause & Logic Trace**: Editorial invariants (`STRATEGY_RULES.md`) and technical deploy/verification gates were not unified in a root `AGENTS.md`.
- **Fix / Change**: Added `AGENTS.md` binding `STRATEGY_RULES.md`, deterministic syntax/test gates, and initialized `docs/ENGINEERING_LOG.md`.
- **Verification**: `node --check kisahkomisi-bot/src/index.js` passed; pushed to `origin/main`.
- **Upgrade Next**:
  1. Add a deterministic pre-publish assertion test in `tests/test_suite.js` enforcing Zero-Link Body, exact JS arithmetic reconciliation, and fail-closed auto-reply when Zura returns non-JSON or `is_relevant: false`.

## 2026-12-28 | `rules-v2` | Mac-Clean, Zero-HITL Cashflow & Human Voice Rules
- **Files**: `AGENTS.md`, `docs/ENGINEERING_LOG.md`
- **Root Cause & Logic Trace**: Added explicit Zero-HITL cashflow autonomy, ultra-human Indonesian voice, self-healing fail-closed backoff, and Mac code-only execution rules tied to global hooks.
- **Fix / Change**: Added Autonomy, Self-Healing & Mac-Clean Execution section to `AGENTS.md`.
- **Verification**: `node --check kisahkomisi-bot/src/index.js`, secret scan clean, pushed to `origin/main` and synced to SG2 (preserving local `6f6a922`).
- **Upgrade Next**:
  1. Reconcile SG2 local commit `6f6a922` (cherry-pick only `socialRadar.js` changes without `.db` artifacts) so SG2 tracks `origin/main` cleanly via fast-forward.
