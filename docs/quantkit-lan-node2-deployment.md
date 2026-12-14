# QuantKit (`qk`) Multi-Node LAN Deployment Guide (2x M1 Max 64GB)

Recommended topology: **Specialist Split + Warm Standby** (100% Paper Mode / `$0` real money until Graduation Gate 7/7 passes).

## 1. Role Split

- **Node 1 (Primary Quant + Offline Issuer):**
  - Runs `PolyKit` realtime daemon (`P0`, 100% Paper, Maker-Only) + local `llama-server :8090` + `metal-gateway :8091` (`127.0.0.1`).
  - Sole holder of `~/.local/share/quantkit/issuer-private.pem` (`chmod 0600`). **Never copy the private key to Node 2.**
- **Node 2 (Ops / Lab / Warm Standby):**
  - Runs independent local `llama-server :8090` + `metal-gateway :8091` (`127.0.0.1`, own `api-key.secret`).
  - Hosts `CashClawKit` (`qk cashclaw ...`), `alpha-lab` / heavy backtests / `qwen-code` so Node 1's Metal KV cache is never evicted.
  - Warm Standby for `PolyKit` (daemon stays stopped unless Node 1 is down; never run two live writers against the same wallet or shared SQLite file).

## 2. Hard Safety Rules

1. **Loopback-only gateways:** Never bind `:8090` or `:8091` to `0.0.0.0`. For cross-node failover, use SSH local port forwarding:
   ```bash
   ssh -N -o ServerAliveInterval=15 -o ExitOnForwardFailure=yes \
     -L 127.0.0.1:18091:127.0.0.1:8091 <user>@<node1-lan-ip>
   ```
2. **Never share SQLite over SMB/NFS/iCloud:** Keep `data/paper-trades.db` strictly on local NVMe SSD. For read-only reporting snapshots, use `sqlite3 data/paper-trades.db ".backup /tmp/snap.db"` and `rsync` over SSH.
3. **Per-machine Ed25519 keys:** Issue a separate license with a unique `jti` bound to Node 2's 32-char `machineHash`.

## 3. Step-by-Step Node 2 Onboarding

### Step 1 — macOS 24/7 & Spotlight Hygiene (on Node 2)
```bash
sudo pmset -c sleep 0 disksleep 0 displaysleep 10 autorestart 1 womp 1
mkdir -p ~/projects ~/.local/share/polykit-metal/models
touch ~/.local/share/polykit-metal/.metadata_never_index
git clone <repo-url> ~/projects/algo-trader
```

### Step 2 — Transfer GGUF Weights Over LAN (from Node 1 -> Node 2)
```bash
rsync -avP ~/.local/share/polykit-metal/models/ <user>@<node2-lan-ip>:~/.local/share/polykit-metal/models/
```

### Step 3 — Bootstrap Node 2 (No Model Re-download)
```bash
cd ~/projects/algo-trader
./scripts/polykit-metal/install.sh --check
./scripts/polykit-metal/install.sh --skip-model
```
`install.sh` automatically links `~/.local/bin/qk -> scripts/quantkit/qk.mjs`.

### Step 4 — Issue & Activate Per-Machine Ed25519 License
1. **On Node 2** — get exact 32-char `machineHash`:
   ```bash
   qk auth machine-id
   ```
2. **On Node 1 (Issuer)** — sign per-machine key (`0600` enforced on `issuer-private.pem`):
   ```bash
   node scripts/quantkit/qk-issue.mjs \
     --machine-hash <32-char-hex-from-node2> \
     --sub founder-m1max-node2 \
     --tier founder \
     --kits polykit,cashclawkit \
     --days 365 \
     --out /tmp/node2.license.key
   scp /tmp/node2.license.key <user>@<node2-lan-ip>:/tmp/node2.license.key
   rm -f /tmp/node2.license.key
   ```
3. **On Node 2** — activate and verify:
   ```bash
   qk auth activate /tmp/node2.license.key && rm -f /tmp/node2.license.key
   polykit-metal start
   qk doctor --json
   qk kit list
   ```

## 4. Verification Criteria
- `qk doctor --json` returns `"ok": true` (`license.status: "active"`, `:8090` UP, `:8091` UP).
- `lsof -nP -iTCP:8090,8091 -sTCP:LISTEN` shows only `127.0.0.1` on both nodes.
- Copying Node 1's `license.key` to Node 2 fails closed with `machine_mismatch` (`exitCode=7`).
