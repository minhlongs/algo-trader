# Checklist Nghiệm Thu Kỹ Thuật Bàn Giao Sạch (Software-Only Handover)

Thực hiện đầy đủ các lệnh dưới đây tại thư mục gốc `/Users/macbookprom1/algo-trader` trước khi gửi gói bàn giao hoặc demo nghiệm thu cho khách hàng.

---

## 1. Kiểm định tự động 1 lệnh (Fail-Closed Gate)

```bash
npm run verify:handover
```

Kỳ vọng đạt `EXIT CODE = 0` và in ra `Handover Verdict   : READY_FOR_SOFTWARE_ACCEPTANCE_SIGN_OFF`:
- Cả `process.env` và file `.env` trên đĩa đều giữ `LIVE_TRADING_ENABLED` và `QWEN_LIVE_ELIGIBLE` không bật (`false`/unset).
- Không bật cờ hứa lợi nhuận (`profitOrRecoveryPromise = false`) hay lưu ký (`realMoneyCustodyOrSigning = false`).
- Đầy đủ tài liệu `docs/handover/00..02`.

## 2. Chạy CLI Compliance Check theo từng kịch bản khách hỏi

- **Chuẩn bàn giao khuyến nghị (Software-Only Offline Sandbox):**
  ```bash
  npx tsx src/desk/cli/cashclaw-cli.ts compliance-check --mode SOFTWARE_ONLY_SANDBOX --venue OFFLINE_SYNTHETIC
  ```
- **Chứng minh fail-closed chặn kèo vi phạm (trả về `BLOCKED` + exit code `1`):**
  ```bash
  # Chặn hứa ROI theo NĐ 284/2026 Điều 7
  npx tsx src/desk/cli/cashclaw-cli.ts compliance-check --mode SOFTWARE_ONLY_SANDBOX --promise-roi

  # Chặn bàn giao hướng Polymarket cho khách VN theo #POLY-G10.5
  npx tsx src/desk/cli/cashclaw-cli.ts compliance-check --mode SOFTWARE_ONLY_SANDBOX --venue POLYMARKET

  # Chặn CEX ngoài CASP sau 6 tháng theo NĐ 284/2026 Điều 9.1
  npx tsx src/desk/cli/cashclaw-cli.ts compliance-check --mode LIVE_CRYPTO_EXECUTION --venue OFFSHORE_CEX --live --months-post-casp 6
  ```

## 3. Kiểm tra Build, Typecheck, Tests & Governance (Offline 100%)

```bash
npm run typecheck
npx vitest run tests/compliance/vn-compliance-and-tax.test.ts tests/polymarket/poly-g10-5-venue-eligibility-and-gates.test.ts
npm run poly:governance
```

## 4. Vệ sinh trước khi đóng gói giao khách (Zero Secrets / Zero Custody)

- [ ] Xoá toàn bộ `.env` chứa API key cá nhân, private key, hoặc webhook bí mật; chỉ giữ `.env.example` với `LIVE_TRADING_ENABLED=false` và `QWEN_LIVE_ELIGIBLE=false`.
- [ ] Xác nhận không giao kèm file dữ liệu nội bộ (`data/paper-trades.db` chứa cấu hình cá nhân nếu không thuộc phạm vi hợp đồng) và không cấp quyền Cloudflare/VPS nội bộ.
- [ ] Chạy thử kịch bản mô phỏng offline nội bộ (`npx tsx src/desk/cli/cashclaw-cli.ts alpha --help` và `npx vitest run tests/compliance/vn-compliance-and-tax.test.ts`); lưu ý lệnh `cashclaw doctor` sẽ gọi API từ xa (`api.cashclaw.cc`) nếu kiểm tra dữ liệu live của platform.
