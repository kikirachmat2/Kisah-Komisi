# AGENTS.md — Kisah Komisi (`Kisah Komisi` / `kikirachmat2/Kisah-Komisi`)

Inherits global right-hand rules from `~/.gemini/GEMINI.md` (token efficiency first, 1-prompt closed-loop, zero-FAIL verification, auto commit/push/deploy, root-cause logging, upgrade thinking).

## 1. System Map & Non-Negotiable Editorial Charter
- **Git Root**: repo root contains `deploy.sh` and bot package under `kisahkomisi-bot/` (`src/index.js`, `tests/test_suite.js`, `rules/STRATEGY_RULES.md`).
- **Priority #1 Cashflow Asset (`@kikipunyacerita`)**: Before editing content generation, scheduler, affiliate funnel, or auto-reply logic, read `kisahkomisi-bot/rules/STRATEGY_RULES.md` (and sibling `Personal AI/config/STRATEGY_RULES.md`).
- **Inviolable Domain Rules**:
  1. **Zero-Link Body Penalty**: NEVER place affiliate links in main regular thread slides; only bumper reply or designated surge slot.
  2. **Zero Math Hallucination**: ALL currency/budget arithmetic MUST be computed deterministically in JavaScript — never by LLM text generation.
  3. **Persona & Geographic Truth**: Kiki Rachmat (26, Jakarta Pusat); outside-Jakarta stories must use curator/observer POV; accurate regional transit & rent realism.
  4. **Auto-Reply Circuit Breaker**: Fail-closed (`return null`) when Zura advisory is offline/irrelevant — NEVER emit generic filler fallback replies.
  5. **Zura Advisory Contract**: Any integration calling `zura_advisory.py` relies on pure valid JSON `stdout`.

## 2. Extra-Detail Verification Gate (Zero-FAIL Before Push/Deploy)
1. **Syntax Check (mandatory contract)**:
   ```bash
   node --check kisahkomisi-bot/src/index.js
   ```
   (Plus `node --check` on every modified `.js` file under `kisahkomisi-bot/src/`.)
2. **Test Suite**:
   ```bash
   cd kisahkomisi-bot && npm test
   ```
   Run via `context-mode` (`ctx_execute`) if output >20 lines; fix 100% of failures before commit.
3. **Secret & Hygiene Check**: Never commit `.env`, `data/*.db*`, `SERVER_ACCESS_GUIDE.md`, screenshots `*.png`, or `node_modules/`.

## 3. Deploy & Live Server Verification
- **Official Deploy**: `./deploy.sh` (from repo root) or `kisahkomisi-bot/deploy.sh` — syncs `kisahkomisi-bot/` to server and reloads PM2 `kisahkomisi-bot` (or `kisahkomisi-bot.service` per `fleet_contracts.yaml`).
- **Protected Runtime State (NEVER overwrite)**: `.env`, `data/*.db*`, `node_modules/`.
- **Live Verification (code/config changes)**: Confirm service `online`/`active`, restart counter stable, 30–60s logs clean of unhandled rejections/syntax errors, and original symptom resolved.
- **Docs/Rules-only changes**: Commit + push to `origin/main` without restarting live PM2 worker unnecessarily.

## 4. Autonomy, Self-Healing & Mac-Clean Execution
- **Zero-HITL Cashflow Engine**: Operate scheduling, deterministic JS math, Zura advisory gating, publish, bumper-reply, and insights feedback loop autonomously without human operational approval.
- **Ultra-Human Voice & Self-Healing**: Write natural Indonesian copy with zero bot tells/templates. On Zura/API failure, fail-closed with bounded retry/backoff — never emit canned fallback replies.
- **Mac = Code-Only**: Author, `node --check`, and run unit tests on Mac; execute live `src/index.js` bot & PM2/systemd reloads strictly on `SG2 Executor` (`213.35.118.26`, `/home/ubuntu/kisahkomisi-bot`).

## 5. Mandatory Engineering Log & Upgrade Thinking
- Append every non-trivial change to `docs/ENGINEERING_LOG.md` with root-to-leaf trace (scheduler -> generator -> JS math -> Zura advisory -> publish/auto-reply), verification proof, and 1–2 concrete Next-Level Upgrade proposals.
