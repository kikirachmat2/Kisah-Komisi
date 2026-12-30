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

## 2026-12-28 | `slice4-p0` | Zura Veto/Rewrite Contract, Lock Before Jitter, Geo/Math Guards, PRODUCT_INQUIRY & Valid LLM Defaults
- **Files**: `kisahkomisi-bot/src/index.js`, `kisahkomisi-bot/src/zuraGatekeeper.js`, `kisahkomisi-bot/src/editorialBoard.js`, `kisahkomisi-bot/src/contentMixer.js`, `kisahkomisi-bot/src/autoReplyEngine.js`, `kisahkomisi-bot/src/llmPool.js`, `kisahkomisi-bot/src/socialRadar.js`, `kisahkomisi-bot/tests/test_suite.js`, `kisahkomisi-bot/tests/test_chaos_p0.js`
- **Root Cause & Logic Trace**: `index.js` checked `zuraVerdict.is_approved` & `sanitized_slides` while `zuraGatekeeper.js` returned `{isApproved, slides}` (silently bypassing vetoes and discarding rewrites) and slept 10–30m jitter before setting `isPostingInProgress=true`; `editorialBoard.js` bypassed dedup/Zura for `micro_affiliate` and leaked raw Shopee URLs into Slide 2; `contentMixer.js` injected `KRL` for non-Jabodetabek/Jogja-Solo cities and could chop `sisaLine` when trimming >480 chars; `autoReplyEngine.js` dropped high-intent `PRODUCT_INQUIRY` buyers and ran `critiqueAndHumanize` after Zura/sanitization; `llmPool.js` defaulted to unverified `gemini-3.5-flash-lite` / `qwen/qwen3.8-27b` with silent `catch {}`; `test_suite.js:99` asserted slurs were safe.
- **Fix / Change**: Normalized Zura verdict contract + hard-abort fail-closed; moved publish lock before jitter; routed `micro_affiliate` through dedup+Zura+bio-catalog funnel (zero raw Shopee URLs); added `sanitizeGeoTransit()` + `sisaLine`-preserving trimmer; converted `PRODUCT_INQUIRY` into bio-catalog replies and ran `humanizerCritic` before Zura/sanitize; pinned verified LLM defaults (`gemini-2.5-flash-lite`, `llama-3.3-70b-versatile`) with structured warnings; folded SG2's 180MB RAM guard in `socialRadar.js`.
- **Verification**: `node --check` all modified `.js` files + `node kisahkomisi-bot/tests/test_chaos_p0.js` (6/6) + `check_secrets.py`, pushed `origin/main`, safely synced changed files to SG2 `/home/ubuntu/kisahkomisi-bot/kisahkomisi-bot/` (`zura-ops:zura-ops`), restarted & verified `kisahkomisi-bot.service`.
- **Upgrade Next**:
  1. Share the Meta `429`/368 `MetaCircuitBreaker` across read endpoints (`fetchPostComments`, insights) and auto-refresh Threads token when age >45d with exponential backoff.
  2. Clean SG2 local commit `6f6a922` (`data.stale_dec21/*.db`) so `/home/ubuntu/kisahkomisi-bot` tracks `origin/main` cleanly via fast-forward.

## 2026-12-29 | Wave 2 | Kisah Komisi Live Dec 2026 Models, metaFetch Breaker, Unified QC & SG2 Git Clean
- **Files**: `kisahkomisi-bot/src/llmPool.js`, `src/humanizerCritic.js`, `src/threads.js`, `src/growthEngine.js`, `src/index.js`, `src/editorialBoard.js`, `tests/test_chaos_p0.js`
- **Root Cause & Logic Trace**:
  1. Wave 1 swapped in `gemini-2.5-flash-lite`/`llama-3.3-70b-versatile`, which live SG2 probing confirmed are **retired (HTTP 404)** in Dec 2026. Live models are `gemini-3.5-flash-lite`, `gemini-3.7-flash`, `gemini-3.1-flash-lite`, `gemini-flash-latest`, and Groq `openai/gpt-oss-120b`, `qwen/qwen3.8-27b`, `openai/gpt-oss-20b`.
  2. `humanizerCritic.js` passed `?key=` in URL query instead of `x-goog-api-key` header.
  3. Read endpoints, token refresh, `growthEngine.js`, and `index.js` snapshot calls bypassed `db.isMetaCircuitBreakerActive()`/`tripMetaCircuitBreaker()`.
  4. `VetoWindow` disabled Slot #1 even when `maxPostsPerDay=2`, logging daily skips at 04:30 WIB.
  5. `story_affiliate` ran double LLM QC (`evaluateStoryWithQC` + `consultZuraForStory`) per attempt.
- **Fix/Change**: Restored live Dec 2026 Gemini/Groq models + daily LLM call ceiling (`MAX_DAILY_LLM_CALLS=250`) + per-model 400/404 cooldown + Groq 400 `response_format` retry; moved Gemini auth to header; routed all Threads API fetches through `metaFetch()` with 429/code breaker + `minAgeDays` token refresh guard; fixed `slotDisabled = maxPostsPerDay <= 1 && slotConf.slotNumber !== 3`; unified `story_affiliate` to 1 Zura QC pass.
- **Verification Proof**: `node --check`, `test_chaos_p0.js`, `test_vera_unfreeze.js`, `test_suite.js`, SG2 git clean sync (`origin/main`) & live `kisahkomisi-bot.service` active.
- **Next-Level Upgrade Proposal**: Mirror refreshed Threads token atomically to `/etc/zura/secrets.env` or shared bus metadata so external health watchers never read stale `.env` token age.

## 2026-12-29 | Wave 3 | Unblock `PRODUCT_INQUIRY` Buyer Funnel, Zura Broker Fallback & Test 9 Fix
- **Files**: `kisahkomisi-bot/src/autoReplyEngine.js`, `src/llmPool.js`, `tests/test_suite.js`, `tests/test_chaos_p0.js`
- **Root Cause & Logic Trace**:
  1. `autoReplyEngine.js` instructed the LLM to direct warm buyers (`PRODUCT_INQUIRY`) to `jualan-gue.vercel.app`, then `sanitizeReply()` unconditionally rejected `jualan-gue`/`cek bio`/`link bio` — silently killing conversion replies.
  2. `llmPool.js` lacked fallback to `ZuraLocalBroker` (`http://127.0.0.1:8787/v1/llm/complete`).
  3. `tests/test_suite.js:175` failed because it called `.toLowerCase()` on `null` returned by fail-closed `sanitizeReply()` on AI-identity leaks.
- **Fix/Change**: Added `opts.allowBioCatalog` to `sanitizeReply()` (enabled strictly for `archetype === 'PRODUCT_INQUIRY'`, while keeping raw `shopee`/`https://`/`wa.me`/`t.me` permanently blocked); wired `_callZuraLocalBroker()` into `callSmartText`/`callFastText`; fixed Test 9 assertion to expect `null`.
- **Verification Proof**: `node --check`, `test_chaos_p0.js`, `test_vera_unfreeze.js`, full `test_suite.js` (100% PASS), SG2 pull & live `kisahkomisi-bot.service` active.
- **Next-Level Upgrade Proposal**: Add soft non-spam bio-pointer test on `growthEngine.js` once post views pass 100 (instead of starving affiliate slots completely at `< 500` views).

## 2026-12-29 | Wave 4 Slice 3 | Unlock 0-Commission Deadlock + Zura CEO Directive Consumer
- **Files**: `kisahkomisi-bot/src/zuraGatekeeper.js`, `src/growthEngine.js`, `src/index.js`, `src/editorialBoard.js`, `src/contentMixer.js`, `src/threadBumper.js`, `src/autoReplyEngine.js`, `tests/test_chaos_p0.js`
- **Root Cause & Logic Trace**:
  1. `growthEngine.js` locked `quota: 0, allowedSlots: []` at `<500` views (starving all affiliate hooks and contradicting Test 18).
  2. `index.js` throttled `micro_affiliate` to `dayNum % 5 === 0`; `contentMixer.js` omitted fallback product metadata on `wave_native`; `editorialBoard.js` asked the LLM for raw Shopee URLs then stripped them.
  3. `threadBumper.js` required `80` views & ignored `likes` and `forceAffiliate`.
  4. `autoReplyEngine.js` ran `isCommentSafe` and `>=15 chars / >=4 words` checks BEFORE `detectCommentArchetype`, silently dropping warm buyers saying `"beli dimana?"` / `"ada link shopee kak?"`, and had a prompt contradiction at L259.
  5. Zero consumer read `/var/lib/lazarus-bus/zura-out/ceo_directives_live.json`.
- **Fix/Change**: Added fail-open TTL+clamped `readCeoDirectivesForKisahKomisi()` + forwarded `force_affiliate`; unlocked Slot 3 bio-catalog anchor at `BASELINE` (`quota: 1, allowedSlots: [3]`, Slide 1 100% zero-link per `STRATEGY_RULES.md` Rule 1); switched cadence default `5 -> 2` (or `1` via CEO directive); populated contextual product metadata on `wave_native`; taught `editorialBoard.js` native `jualan-gue.vercel.app` bio reply; lowered `threadBumper` threshold `80 -> 45`, accepted `likes >= 2`, forwarded `forceAffiliate`; triaged `PRODUCT_INQUIRY` before length/non-URL spam checks (5m minAge, still blocking real URLs/WA/toxic/injection) & fixed L259 contradiction.
- **Verification Proof**: `node --check src/*.js`, `KISAH_KOMISI_CHAOS_P0_PASS: 7/7`, `KISAH_KOMISI_UNFREEZE_TESTS_PASSED`, SG2 pull & `kisahkomisi-bot.service` active.
- **Next-Level Upgrade Proposal**: Track bio-catalog click-through events (`?sub_id=`) from `jualan-gue.vercel.app` back into `kisahkomisi.db` so Zura optimizes hooks by real CTR, not views alone.

---

### 2026-12-30 | `Kisah Komisi` | P0 `growthEngine` Crash Fix, Prime-Time Protection, Clean Trimming & Funnel Unlock
- **Files**: `kisahkomisi-bot/src/index.js`, `src/llmPool.js`, `src/humanizerCritic.js`, `src/editorialBoard.js`, `src/database.js`, `src/socialRadar.js`, `src/contentMixer.js`, `src/zuraGatekeeper.js`, `src/autoReplyEngine.js`, `deploy.sh`, `tests/test_chaos_p0.js`.
- **Root Cause & Trace**:
  1. `index.js` destructured `require('./growthEngine')` without binding `growthEngine`, throwing `ReferenceError: growthEngine is not defined` in Slot 3, VetoWindow, QuotaCatchUp, and the 10m heartbeat (`kisahkomisi.json` stale 33.2h).
  2. `QuotaCatchUp` fired at `10:15 WIB` even when `maxPostsPerDay=1` (Slot 3 `19:45 WIB`), hijacking prime-time reach.
  3. `editorialBoard.js` chopped `micro_affiliate` posts mid-word with `.slice(0, 220)`, `database.js` seeded a duplicate Shopee URL, and `autoReplyEngine.js` -> `zuraGatekeeper.js` didn't forward `allowBioCatalog` for `PRODUCT_INQUIRY` warm buyers.
  4. `llmPool.js` & `humanizerCritic.js` called dead/hanging `gemini-3.7-flash` / `gemini-flash-latest`.
- **Fix**: Bound `growthEngine`, logged bus heartbeat errors, set `minCatchUpHour = 21` for 1-post/day mode, replaced `.slice(0, 220)` with `smartTrimComplete`, added `syncCatalogFromZuraAdaptiveConfig()`, supported `samples`/`items` in `socialRadar.js`, forwarded `allowBioCatalog`, updated live Gemini 3.x models + 12KB Groq trim.
- **Verification**: `node --check src/*.js` PASS; `test_chaos_p0.js` PASS (7/7), `test_llm_pool.js` PASS, `test_vera_unfreeze.js` PASS.
- **Upgrade Next**:
  1. Schedule Shopee Affiliate CSV conversion import so `product_bank.total_commission` auto-weights top-converting items.
  2. Add 1-click Telegram `/sync_catalog` command to pull newly verified `jualan-gue.vercel.app` products on demand.
