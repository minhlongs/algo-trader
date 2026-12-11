# Hồ Sơ Cứu Dự Án & Cơ Sở Pháp Lý - Toán Học (Hợp Thức Hoá 100%)

**Ngày lập:** 2026-12-11  
**Trạng thái hệ thống:** `LIVE_TRADING_ENABLED=false` | `REAL_MONEY_TRADING=DISABLED` | `IC_DAY_0=null` | `W_SKILL=0`  
**Mục đích:** Cung cấp bằng chứng pháp lý và kiểm toán kỹ thuật minh bạch để bên phát triển (`algo-trader`) làm việc với khách hàng Việt Nam, chốt nghiệm thu bàn giao phần mềm hợp lệ hoặc thanh lý êm hợp đồng mà **không kích hoạt giao dịch tiền thật trái phép**.

---

## 1. Tại sao KHÔNG ĐƯỢC bật bot chạy tiền thật để "thu hồi vốn trong < 6 tháng"?

### A. Rào cản pháp lý Việt Nam (Cả bên bán bot lẫn khách hàng đều rủi ro)
1. **Nghị định 284/2026/NĐ-CP** (ban hành `16/07/2026`, hiệu lực `01/09/2026`):
   - **Điều 7:** Phạt `180–200 triệu VNĐ` đối với tổ chức (`90–100 triệu VNĐ` đối với cá nhân) về hành vi cung cấp dịch vụ liên quan đến tài sản mã hoá hoặc quảng cáo/tiếp thị khi chưa được Bộ Tài chính cấp phép (kèm biện pháp khắc phục hậu quả).
   - **Điều 9 Khoản 1:** Phạt `30–50 triệu VNĐ` đối với tổ chức (`15–25 triệu VNĐ` đối với cá nhân) đối với nhà đầu tư trong nước giao dịch tài sản mã hoá **không qua CASP được Bộ Tài chính cấp phép** sau thời hạn **06 tháng chuyển tiếp** kể từ ngày CASP đầu tiên chính thức được cấp phép (theo Khoản 2 Điều 7 Nghị quyết `05/2025/NQ-CP`).
2. **Thuế chuyển nhượng 0.1% (Thông tư 32/2026/TT-BTC & 41/2026/TT-BTC):**
   - Áp thuế TNCN `0.1%` (`10 bps`) trên giá trị chuyển nhượng từng lần giao dịch tài sản số. Trên các chiến lược quay vòng nhanh (arbitrage / scalping), phần thuế `10 bps` trên chân bán cộng với phí sàn hai chiều dễ xoá sạch biên lợi nhuận mỏng.
   - Ví dụ kiểm chứng ngay bằng `src/desk/compliance/vn-tax-ledger.ts`: trên lệnh `\$1,000` notional có biên gộp `+24 bps` (`\$2.40`) và phí sàn `15.5 bps` (`\$1.55`), lãi trước thuế chỉ đạt `+\$0.85`, sau khi trừ `10 bps` thuế bán (`\$1.00`) lập tức chuyển thành **lỗ ròng `-\$0.15`**.
3. **Polymarket & Prediction Markets:**
   - Codebase `#POLY-G10.5` đã khóa cứng `TARGET_VIETNAM_CUSTOMERS=false`, `DATA_LICENSE=HOLD`, `LEGAL_G12=HOLD` (xem `docs/poly-g10/10-LEGAL-G12-COUNSEL-BRIEF.md` và `14-JURISDICTION-AND-RESEARCH-RIGHTS-MATRIX.md`).
   - Tham gia prediction-market bằng tiền thật từ Việt Nam còn đối mặt rủi ro theo **Điều 321–322 Bộ luật Hình sự 100/2015/QH13** và điều khoản chống lách vị trí của Polymarket ToS.

### B. Thực tế kiểm chứng kỹ thuật trong codebase (Zero Fake Promises)
1. **Polymarket (`PolyKit`):** Theo `docs/poly-g10/01-PDF-TO-CODE-GAP-MATRIX.md`, hiện tại `W_SKILL=0`, `30_DAY_L2=INSUFFICIENT_DATA`, `MAKER_ALPHA=INSUFFICIENT_DATA`, `NEGRISK_ALPHA=INSUFFICIENT_DATA`, `MARKET_BLIND_ALPHA=INSUFFICIENT_DATA`. Hệ thống chưa đủ `30 ngày L2 + 500 maker fills + 150 OOS resolutions` để chứng minh alpha tiền thật.
2. **CEX Arbitrage quay vòng nhanh:** Phí giao dịch VIP 0 hai chiều cộng ma sát khớp lệch, trượt giá sổ lệnh và `10 bps` thuế TNCN theo Thông tư `32/2026/TT-BTC` khiến mọi kỳ vọng "bật bot chạy vài tháng là hoàn vốn" đều không có cơ sở định lượng trong repo.

**Kết luận trung thực:** Cố bật live bot để "cày lại vốn trong vài tháng trước hạn 6 tháng" sẽ vừa đẩy khách vào rủi ro mất thêm vốn thực tế, vừa đẩy bên phát triển vào diện **vi phạm Điều 7 Nghị định 284/2026/NĐ-CP** và tranh chấp bồi thường.

---

## 2. Đường thoát hợp pháp 100%: Chuẩn hoá thành Software-Only Delivery

Hoạt động **lập trình, nghiên cứu thuật toán, mô phỏng Paper Trading và kiểm định dữ liệu giả lập (`OFFLINE_SYNTHETIC_RESEARCH`)** hợp lệ khi giữ chặt 4 ranh giới kỹ thuật sau:
1. **Non-Custodial 100%:** Không giữ tiền, không nắm private key/seed/withdrawal permission của khách.
2. **`LIVE_TRADING_ENABLED=false` mặc định:** Giao phần mềm dưới dạng công cụ nghiên cứu & sandbox mô phỏng (`npx tsx src/desk/cli/cashclaw-cli.ts paper`, `npx tsx src/desk/cli/cashclaw-cli.ts alpha backtest <experiment>`, `npx tsx src/desk/cli/cashclaw-cli.ts compliance-check`).
3. **Không cam kết lợi nhuận / không môi giới crypto:** Hợp đồng/biên bản ghi nhận đúng bản chất **gia công phần mềm công cụ phân tích định lượng**, không phải dịch vụ đầu tư hay bot đảm bảo PnL.
4. **Minh bạch thuế & tuân thủ:** Tích hợp sẵn `vn-compliance-guard.ts` và `vn-tax-ledger.ts` (`0.1%` TT 32/2026) để chứng minh trách nhiệm kỹ thuật khi bàn giao.
