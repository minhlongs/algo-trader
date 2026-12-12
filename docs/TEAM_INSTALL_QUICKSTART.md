# PolyKit Metal — Team Alpha Quickstart (Apple Silicon, 100% Paper Mode `$0`)

> **Chế độ mặc định:** `100% Paper Mode / Read-Only ($0 vốn thật, LIVE_TRADING_ENABLED=false)`.
> **Không cần API Key sàn** (Polymarket / Hyperliquid / Binance đều đọc dữ liệu công khai).

---

## 1. Yêu cầu máy (Apple Silicon — Tự động chọn Quant theo RAM)

| Cấu hình RAM máy Mac | Quant `Qwen4-35B-A3B` tự chọn | Ổ trống cần | Context / KV |
|---|---|---|---|
| **`>= 48 GB`** (M1/M2/M3/M4 Max `48/64/96/128 GB`) | `UD-IQ4_XS` (`~30 GB`) | `>= 35 GB` | `73k pool / 65k slot`, `q8/q8` |
| **`24–47 GB`** (M1 Max `32 GB`, M3/M4 Max `36 GB`, Pro `24 GB`) | `UD-IQ3_XXS` (`~18 GB`) | `>= 22 GB` | `36k pool / 32k slot`, `q8/q4`, `--fit on` |
| **`< 24 GB`** (Air / Pro `8/16 GB`) | Chạy Remote (`POLYKIT_REMOTE_URL` + `--skip-model`) | `>= 5 GB` | Remote |

- **Công cụ:** `Node.js >= 22.5` (cho `node:sqlite`), `curl`, `uv` (`curl -LsSf https://astral.sh/uv/install.sh | sh` để kéo GGUF), `pnpm` (`corepack enable`), và `Claude Code CLI` (`npm install -g @anthropic-ai/claude-code`).

---

## 2. Cài đặt 1 lệnh (5 phút)

```bash
# 1. Clone repo (nhánh main mới nhất)
git clone https://github.com/minhlongs/algo-trader.git && cd algo-trader

# 2. Kiểm tra điều kiện máy trước (không sửa file nào)
./scripts/polykit-metal/install.sh --check

# 3. Cài đặt trọn gói (llama.cpp + Qwen4 ~30 GB + workspace + shims)
./scripts/polykit-metal/install.sh
```

> Đảm bảo `~/.local/bin` nằm trong `PATH` (`echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zshrc && source ~/.zshrc`).
> Mặc định hệ thống chạy hồ sơ **`POLYKIT_THERMAL_PROFILE=cool-fast`** (`ctx=32768`, `ubatch=512`, `threads=4/6`) để máy mát, quạt êm trên M1/M2/M3/M4 Max.

---

## 3. Khởi động đúng thứ tự (tránh mở trùng tab)

```bash
# Bước 1: Bật Metal LLM Server (:8090) + Gateway (:8091)
polykit-metal start

# Bước 2: Mở Terminal AI Agent chạy vòng lặp Paper Trading
polykit-metal ui --open-terminal

# Bước 3: Bật Watchdog tự phục hồi (tự hồi sinh qwen-poly + tự quét Multi-Asset mỗi 30 phút)
node scripts/polykit-metal/desk-watchdog.mjs start
```

**Mở một tab Terminal riêng** để bật Bloomberg Dark Cockpit tại `http://127.0.0.1:4190`:
```bash
poly-ledger desk-ui --port 4190
# (hoặc: pnpm exec tsx src/desk/cli/cashclaw-cli.ts paper-ledger desk-ui --port 4190)
```

### Kiểm tra nhanh trạng thái & tiến độ OOS `30/30`

```bash
# Xem sức khỏe toàn bộ dịch vụ (trên máy team, `code` tự ở trạng thái PAUSED)
node scripts/polykit-metal/desk-watchdog.mjs status

# Quét nhanh 4-Sleeve Multi-Asset (Hyperliquid + Binance công khai, $0)
poly-ledger multi-asset-scan --live

# Xem bảng điểm OOS & cổng kiểm định 1.5x stress
poly-ledger multi-asset-scorecard --live
```

---

## 4. Cập nhật thuật toán mới từ team (`qwen-code`)

Mỗi khi team push thuật toán mới lên `main`, chỉ cần kéo code và reload nhẹ (không cần tải lại model ~30 GB):

```bash
git pull --ff-only origin main
pnpm install --config.verify-deps-before-run=false
node scripts/polykit-metal/desk-watchdog.mjs stop && node scripts/polykit-metal/desk-watchdog.mjs start
polykit-metal restart
```

---

## 5. Dừng toàn bộ (0W GPU ngay lập tức)

```bash
node scripts/polykit-metal/desk-watchdog.mjs stop
polykit-metal stop
```

---

## 6. Xử lý nhanh lỗi thường gặp

| Triệu chứng | Cách xử lý |
|---|---|
| `command not found: polykit-metal` | Thêm `export PATH="$HOME/.local/bin:$PATH"` vào `~/.zshrc` rồi chạy `source ~/.zshrc`. |
| `Node.js >= 22.5 required` | Chạy `brew install node` hoặc `nvm install 22 && nvm use 22`. |
| `Model downloader missing (uvx)` | Chạy `curl -LsSf https://astral.sh/uv/install.sh \| sh` (hoặc `brew install uv`) rồi mở lại terminal. |
| Lỗi quyền `osascript` mở Terminal | Cấp quyền trong *System Settings → Privacy & Security → Automation*, hoặc chạy trực tiếp `polykit-metal ui` ngay tại tab hiện tại. |
| Muốn tạm dừng AI không cho tự restart | Chạy `touch "$(node -e "const os=require('os'),p=require('path');console.log(p.join(os.tmpdir(),'polykit-metal-'+os.userInfo().username,'pause-all'))")"` (xóa file đó để chạy lại). |
