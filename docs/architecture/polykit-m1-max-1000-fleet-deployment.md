# PolyKit v4 × Qwen4 — 1,000-Node Apple M1 Max Fleet & RaaS Deployment Blueprint

> **Current Stage:** `100% Paper Mode / Read-Only ($0 real capital, LIVE_TRADING_ENABLED=false)`
> **Status:** Architecture Specification (Implementation deferred until OOS `>= 30/30` gate PASS & first beta cohort)

---

## 1. Strategic Foundation: Paper-First (`$0`) & Non-Custodial Security Boundary

Shipping a Paper-First installer (`$0` real capital) is **advantageous**, not premature, *provided* live execution remains hard-locked until OOS gates pass and **exchange API keys never touch the RaaS database**.

### Where Do Exchange API Keys Live? (RaaS DB vs. Local macOS Keychain)

| Data Asset | RaaS Control Plane DB (Cloudflare D1 / Postgres) | User's M1 Max (`macOS Keychain` / Secure Enclave) |
|---|---|---|
| Account email, billing tier, `RaaS License Token`, Canary ring | **Stored** | Cached short-lived token only |
| Anonymous OOS telemetry (win rate, Brier, uptime, version) | **Stored** | Emitted asynchronously |
| Signed Alpha OTA Manifest & Tarball (`~2–5 MB`) | **Served via R2 / CDN** | Verified by SHA-256 + Ed25519 |
| **Exchange API Keys / Polymarket Wallet Private Key** | **NEVER STORED (`$0` custodial liability)** | **Stored locally only (encrypted, Trade-only, No-Withdraw)** |

**Why Non-Custodial is Non-Negotiable:**
1. **Zero Blast Radius on RaaS Breach:** If the RaaS database is compromised, attacker steals `$0` of customer funds.
2. **Legal & Regulatory Safety:** Software remains a **non-custodial local trading terminal** (same legal posture as Freqtrade / Hummingbot / MetaTrader), avoiding money-transmitter / custodial fund-management licensing.
3. **Seamless `$0` → Live Transition:** During the `$0` Paper phase, users authenticate only with a `RaaS License Token` and run against live public market feeds (`Polymarket + Hyperliquid + Binance`). Once a sleeve clears `>= 30/30` OOS + `1.5x` cost-shock gates, an OTA update unlocks the optional local Keychain setup screen without requiring a reinstall.

---

## 2. Two-Layer Architecture: Keeping 1,000 Nodes Synced With Continuous `qwen-code` Updates

When `qwen-code` continuously ships improved quant strategies, re-downloading a ~22 GB GGUF model or reinstalling `node_modules` across 1,000 machines (~22–30 TB egress) is impossible. The runtime is strictly split into **two layers**:

```text
  [ qwen-code Continuous Alpha R&D ]
                  |
                  v  (Hard Gate: alpha-rd-benchmark + 1.5x stress + 100% tests PASS)
  [ Release Pipeline -> R2 / LAN CDN Mirror ]
    - release-manifest.json (version, channel, tarballUrl, sha256, harnessManifestSha256, ed25519Sig)
    - polykit-alpha-vX.Y.Z.tar.gz (~2-5 MB; code + harness ONLY, zero 22 GB GGUF)
                  |
                  v  (Staggered Jitter by NODE_ID hash | Canary: 5 -> 50 -> 200 -> 745)
  [ 1,000x Apple M1 Max — Atomic A/B Swap ]
    ~/polykit/
      ├── shared/data/          <-- IMMUTABLE USER STATE (paper-trades.db, shadow-ledger, config)
      ├── models/qwen4.gguf     <-- LAYER 1: Downloaded ONCE, stays hot in GPU RAM (:8090)
      ├── bin/llama-server      <-- LAYER 1: Pinned arm64 Metal binary (SHA-256 verified)
      ├── releases/v1.0.0/      <-- Previous release (instant <1s rollback target)
      ├── releases/v1.0.1/      <-- New OTA release (verified before symlink flip)
      └── current -> v1.0.1     <-- Atomic symlink; auto-reverts to v1.0.0 if 60s healthcheck fails
```

- **Zero GPU Reload Downtime:** `llama-server` (`:8090`) holds the 22 GB `Qwen4` GGUF in unified memory independently of `current/`. Swapping `current` only restarts the lightweight Node/TSX worker (`< 2s`).
- **Zero Data Loss:** `shared/data/` lives outside `releases/` so `paper-trades.db`, `multi-asset-shadow-ledger.jsonl`, and local Keychain entries are never overwritten during continuous OTA updates.

---

## 3. Eliminating the 5 Failure Modes at 1,000-Machine Scale

| Failure Mode (Naive `install.sh`) | 1,000-Node Production Solution |
|---|---|
| **1. Download Stampede (22–30 TB)** | Pre-stage `qwen4.gguf`, `llama-server-arm64.tar.gz`, and `node_modules-arm64.tar.gz` on a **LAN HTTP/10GbE Mirror** (or Cloudflare R2 + macOS Content Caching). Pin every artifact by **SHA-256**; fail-closed on mismatch. |
| **2. Interactive macOS / CLI Prompts** | Zero-touch provisioning via **signed `.pkg` + MDM** (`FleetDM` / `Jamf` / `Kandji`) or **1-line `curl -fsSL <mirror>/bootstrap.sh \| bash`**. Pre-seed Claude Code workspace trust using `buildTrustedClaudeJson()` (`scripts/polykit-metal/polykit-metal.mjs`) and run headless via `LaunchAgent` plist (`RunAtLoad`, `KeepAlive`). |
| **3. Power & Heat Budget (60 kW peak)** | Default every node to `POLYKIT_THERMAL_PROFILE=cool-fast` (`ctx=32768`, `parallel=2`, `ubatch=512`, `threads=4/6`), cutting fleet draw from **~60 kW** (`max`) to **~25–35 kW** (`cool-fast`) with dramatically lower fan noise. Apply `pmset -a sleep 0 displaysleep 10 autorestart 1`. |
| **4. Thundering Herd & Self-Competition** | Assign each machine a deterministic `NODE_ID` (hardware UUID hash) to compute **staggered poll/OTA jitter** (`0..1800s`). For an **Internal Sharded Cluster**, partition markets/sleeves across shards; for **RaaS Customers**, isolate 1 Mac = 1 tenant with rate-limit-safe public feed caching via central CDN. |
| **5. Bad Push / Runaway Fleet** | **4-Ring Canary Rollout**: `Ring 0 (5 nodes, 60m soak)` → `Ring 1 (50 nodes)` → `Ring 2 (200 nodes)` → `Ring 3 (745 nodes)`. Abort rollout automatically if error rate `> 5%`. Maintain a **Global Fleet Kill-Switch** (`QWEN_KILL=1` in signed manifest / `pause-all` flag) halting all 1,000 nodes within `< 30s`. |

---

## 4. Packaging & Distribution Channels

1. **Channel A — Internal / Power-User 1-Line Bootstrap (`curl | bash`):**
   - `curl -fsSL https://mirror.internal/polykit/fleet-bootstrap.sh | bash -s -- --mirror-url https://mirror.internal/polykit --gguf-sha256 <sha> --ring canary --thermal-profile cool-fast`
   - Verifies `Darwin/arm64`, RAM `>= 32 GB`, free disk `>= 40 GB`, Node `>= 22`, downloads pinned Base Runtime once, installs `LaunchAgent`, and starts `desk-watchdog`.
2. **Channel B — Customer / MDM Signed macOS Installer (`PolyKit-Qwen4-arm64.pkg`):**
   - Built with `pkgbuild` + `productbuild`, signed with Apple Developer ID Installer cert (`codesign` / `notarytool`) so Gatekeeper never blocks installation on customer M1 Max machines.
   - Installs into `/Applications/PolyKit/` + `~/Library/LaunchAgents/com.polykit.metal.plist` with `LIVE_TRADING_ENABLED=false` hard-defaulted.
3. **Channel C — Bulk Rollout Orchestrator (MDM / SSH Canary):**
   - Drives Ring `0 → 1 → 2 → 3` with bounded concurrency (`--concurrency 20`), health-check verification (`:8091/health` + `desk-watchdog.mjs status`), and automatic abort if failure rate exceeds `--max-fail-rate 0.05`.

---

## 5. Trigger Gates — When to Build the Fleet Scripts (YAGNI Discipline)

Do **not** write or maintain fleet provisioning/OTA scripts prematurely while the system is still accumulating initial `$0` OOS samples. Build each tier only when its trigger gate is met:

| Phase | Trigger Condition | Deliverable to Build |
|---|---|---|
| **Now (Current)** | Accumulating `30/30` OOS paper trades on local M1 Max | Keep `qwen-poly` + `qwen-code` + `desk-watchdog` (30m multi-asset shadow scan) running cleanly; zero fleet code bloat. |
| **Beta (5–50 Macs)** | `>= 30/30` OOS PASS + `1.5x` stress PASS + first 5 beta users | Build `fleet-bootstrap.sh`, `build-macos-pkg.sh`, `com.polykit.metal.plist.tmpl`, and `fleet-ota-updater.mjs` (Paper-First + A/B rollback). |
| **Scale (50–1,000 Macs)** | `>= 50` active nodes + paid RaaS tier validated | Add R2 CDN Mirror, Ed25519 release signing, `fleet-rollout.mjs` 4-ring Canary controller, and optional local **macOS Keychain** Live key binding. |
