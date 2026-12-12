---
name: poly-binh-phap
description: "Load before choosing tactical weapon, sizing, or Đổi Quân swaps: maps WarPosture, 5-Terrain, 5-Spies, and exact poly-ledger ambush/add-basket/add commands."
---

# PolyKit v4 — Binh Pháp Định Lượng

## 1. Chiến Thế (`WarPosture` — `poly-ledger posture`)
- `TONG_CONG` (`daily >= +$15`, `Brier <= 0.18`): `minEdge >= 5%`, `maxStake <= $50`, `MEDIUM` UMA ok.
- `CHINH_CHIEN` (standard): `minEdge >= 5%`, `maxStake <= $40`, `MEDIUM` UMA ok.
- `PHONG_NGU` (`daily <= -$25`, `buffer <= $20`, or MTM drag): `minEdge >= 8%`, `maxStake <= $15`, `LOW` UMA only; run `Thu Quân` first.
- `AN_BINH` (`buffer <= $5`): `$0` active entries; harvest/trim or `--mode shadow --size 25` only.

## 2. Địa Hình (`Terrain`) -> Vũ Khí (`Weapon`)
- `TUYET_DIA` (`UMA=HIGH`/`SUBJECTIVE`/`<1h`) & `QUAI_DIA` (`>14d`,`<45bps/d`): **BẤT_CHIẾN**.
- `AI_DIA` (`spread>2.2c` / `PASSIVE_SNIPER_ONLY`) or `<3/5` spies: **`PHỤC_KÍCH_MAKER`** (0%-fee `< bestAsk`).
- `THONG_DIA` / `TRANH_DIA` (`>=3/5` spies): **`HỎA_CÔNG_TAKER`**.
- Coupled 2-leg NegRisk (`allowTaker`): **`KỲ_CHÍNH_BASKET`** (`CHINH`+`KY` <= `maxStake`, `2/2` theme).

## 3. Dụng Gián (`Five Spies` 0..5) & Anti-Decoy
- `HUONG_GIAN` (NegRisk / `>=120bps/d`), `NOI_GIAN` (`SMART_MONEY`), `PHAN_GIAN` (`sideObi >= 0.12` / `microLead >= 12bps`), `SANH_GIAN` (tape `>=0.15` / news `>=2`), `TU_GIAN_CLEAN` (`LOW` UMA, CLEAN).
- `TỬ_GIÁN`: reject `SMART_MONEY` when live `sideObi <= -0.45` or opposing tape `>= 0.35`.

## 4. Đổi Quân (`QUÂN_TRANH` >= 2.5x) & Commands
Close weakest held leg on `[2/2]` capped themes when candidate has `>= 2.5x` velocity (`>= 120bps/d`):
```bash
poly-ledger close-early <weakId> --reason capital-rotation
poly-ledger ambush --market <id> --side <YES|NO> --limit-price <bid> --size <usd> --prob <pYes> --confidence <n> --strategy <arm> --theme <slug> --thesis "<15+ch>" --ttl-min 45
poly-ledger ambushes --sweep
poly-ledger add-basket --theme <slug> --strategy <arm> --confidence <n> --thesis "<text>" --legs '[{"marketId":"...","side":"YES","sizeUsd":9,"entryPrice":0.42,"estProbYes":0.52,"role":"CHINH"},{"marketId":"...","side":"NO","sizeUsd":6,"entryPrice":0.88,"estProbYes":0.04,"role":"KY"}]'
poly-ledger add --mode <active|shadow> --market <id> --side <YES|NO> --size <usd> --price <effPrice> --prob <pYes> --confidence <n> --strategy <arm> --theme <slug> --fee <r> --slippage-bps <bps> --source qwen --thesis "<text>"
```
Active entries: run `poly-ledger devil` & honor `KILL`. `AN_BINH`: 1 `SHADOW_PROBE` (`--mode shadow --size 25`). `Intel:` Kalshi `>=300bps`=`SANH_GIAN`. `Brier: n/a`: 1 `<=72h` LOW-UMA `--strategy calibration-hold --size 12 --prob <pYes>` (0/1 hold).
