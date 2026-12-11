---
name: poly-uma-lawyer
description: "Load before any entry when UMA != LOW, rules mention thresholds/cutoffs, or market is NegRisk multi-condition."
---

# PolyKit v4 — `[LAWYER]` UMA Resolution & Clause Audit

Before locking `--prob` or calling `poly-ledger add` / `ambush` / `add-basket`, audit the full Polymarket rules text and `inspect.uma.flags`:

## 1. Six Mandatory Trap Codes
- `INTRADAY_CANDLE_TOUCH`: check whether resolution uses any 1-minute Binance/Coinbase **wick** vs official daily **close** price; barrier touch vs settlement close drastically alters `pYes`.
- `TIMEZONE_CUTOFF`: verify exact cutoff timezone (`ET` vs `UTC` vs local exchange close) and holiday schedule ambiguity.
- `MULTI_CONDITION_OR_INDEX`: compound AND/OR legs or composite index weights — one unexpected sub-clause voids the thesis. On NegRisk multi-condition events, check for mutually non-exclusive outcome loopholes ("Other" / annulment /tie-break rules).
- `SUBJECTIVE_WORDING`: words like "generally considered", "major", "official announcement" -> **hard veto (`TUYET_DIA` / `AVOID`)**; UMA dispute juries resolve subjectively against retail holders.
- `SPARSE_RULES`: `<50` chars description or missing primary resolution source URL -> **veto (`AVOID`)** unless official source is explicitly named and verified.
- `IMMINENT_EXPIRY_24H`: `<24h` expiry magnifies oracle lag and last-minute settlement ambiguity; `<1h` is `TUYET_DIA`.

## 2. Required `[LAWYER]` Verdict & Gate
Emit one explicit line in your War-Room summary:
`[LAWYER] VERDICT=<SAFE|CAUTION|AVOID> | flags=<codes|CLEAN> | note=<oracle source + boundary check>`
- `AVOID`: do **NOT** trade (`BẤT_CHIẾN`).
- `CAUTION` (`MEDIUM` UMA): strictly disallowed in `PHONG_NGU` / `AN_BINH` (`allowMediumUma = false`); in `CHINH_CHIEN` / `TONG_CONG`, demand **>= 10.0% net edge** (`pWin - effPrice >= 0.10`) or switch to `0%`-fee `PHỤC_KÍCH_MAKER` at deeper discount.
- `SAFE` (`LOW` UMA, `CLEAN`): normal `Chiến Thế` edge floor applies (`>= 5.0%` standard, `>= 8.0%` `PHONG_NGU`).
