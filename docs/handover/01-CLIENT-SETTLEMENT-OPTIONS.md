# Kịch Bản Đàm Phán & 3 Phương Án Thanh Lý Hợp Đồng Với Khách Việt Nam

> **Lưu ý:** Phần khung điều khoản dưới đây là tài liệu chuẩn bị làm việc thương mại & rà soát kỹ thuật. Trước khi ký phụ lục/biên bản thanh lý chính thức, hãy gửi rà soát với **luật sư hành nghề tại Việt Nam**.

---

## Tổng quan chiến lược đàm phán (1 câu chốt trọng tâm)

> *"Phần mềm lõi nghiên cứu, backtest, quản trị rủi ro và sổ cái mô phỏng đã hoàn thiện theo chuẩn an toàn; tuy nhiên theo Nghị định 284/2026/NĐ-CP (hiệu lực 01/09/2026) và cơ chế tính thuế 0.1% (Thông tư 32/2026/TT-BTC), việc bật bot trade tiền thật cho khách trên sàn chưa cấp phép sẽ khiến cả hai bên vi phạm pháp luật và đối mặt rủi ro thua lỗ ròng. Do đó mình đề xuất 1 trong 3 phương án chốt thanh lý sạch dưới đây."*

---

## So sánh 3 Phương Án Thanh Lý (Chọn 1 để ký Biên Bản)

| Tiêu chí | Phương án A (Khuyến nghị #1): Bàn giao Software-Only Research Sandbox | Phương án B: Chuyển hướng sang Thị trường Hợp pháp tại VN | Phương án C: Thanh lý êm / Khấu trừ & Hoàn trả có điều kiện |
|---|---|---|---|
| **Bản chất pháp lý** | Hợp đồng gia công & chuyển giao phần mềm công cụ phân tích/mô phỏng (`LIVE_TRADING_ENABLED=false`) | Đổi target venue sang chứng khoán/phái sinh VN (HOSE/HNX) hoặc hàng hoá (MXV), hoặc chờ CASP được Bộ Tài chính cấp phép | Chấm dứt hợp đồng cũ, khấu trừ công R&D minh bạch và thanh toán/hoàn phần chênh lệch |
| **Sản phẩm bàn giao** | Toàn bộ source `algo-trader`, Paper Sandbox, CLI `compliance-check`, sổ thuế `0.1%`, dashboard & test suite | Giữ lõi chiến lược + backtester của `algo-trader`; bổ sung adapter sàn nội địa hợp pháp theo phạm vi phụ lục mới | Bản snapshot code/tài liệu nghiên cứu tính đến ngày thanh lý + Biên bản Thanh lý hết nghĩa vụ |
| **Rủi ro NĐ 284/2026** | **Rất thấp / kiểm soát được** (không giữ ví, không môi giới, không hứa lời crypto) | **Rất thấp** khi chạy trên hạ tầng được cấp phép tại Việt Nam | **0** (chấm dứt triệt để rủi ro kéo dài) |
| **Khi nào dùng** | Khách chấp nhận nghiệm thu phần mềm kỹ thuật để tự nghiên cứu offline | Khách thực sự muốn một công cụ giao dịch tự động hợp pháp dài hạn tại VN | Hợp đồng cũ từng cam kết mơ hồ về "bot sinh lời crypto" và khách không dùng bản Paper |

---

## Hướng dẫn xử lý phản đối thường gặp từ khách

1. **Khách nói:** *"Còn 6 tháng kể từ lúc sàn nội địa mở mới phạt cơ mà, cứ bật chạy đỡ thu hồi vốn đi!"*
   - **Cách trả lời chuẩn:** Đưa bảng kiểm chứng trong `00-LEGAL-AND-MATH-RESCUE-BRIEF.md` và chạy `npm run verify:handover`:
     - Ngay trên bài test chuẩn `10 bps` thuế bán + phí VIP 0 (`15.5 bps`), chênh lệch gộp `+24 bps` đã cho kết quả **âm ròng sau thuế (`-$0.15` mỗi `\$1,000` notional)**; phía Polymarket vẫn khóa `W_SKILL=0` và `30_DAY_L2=INSUFFICIENT_DATA`. Bật tiền thật lúc này có nguy cơ làm khách **mất thêm vốn**, không phải thu hồi vốn.
     - Ngoài ra **Điều 7 Nghị định 284/2026/NĐ-CP** (xử phạt cung cấp dịch vụ tài sản mã hoá trái phép) có hiệu lực theo Nghị định từ **01/09/2026**, không áp dụng cửa sổ chuyển tiếp 6 tháng như Khoản 1 Điều 9 dành cho nhà đầu tư.
2. **Khách nói:** *"Vậy gần 1 năm nay tôi chờ được cái gì?"*
   - **Cách trả lời chuẩn:** Chạy trực tiếp 3 lệnh kiểm chứng trước mặt khách (`npm run verify:handover`, `npm run typecheck`, `npm run poly:governance`) để chứng minh hệ thống đã có engine thật, paper ledger thật, kiểm toán dữ liệu chặt chẽ, cùng bộ tính thuế `0.1%` và tường lửa an toàn hoàn chỉnh.

---

## Khung Biên Bản Bàn Giao & Miễn Trừ [DRAFT — REVIEW WITH COUNSEL BEFORE SIGNING]

Các điều khoản bắt buộc phải có trong Phụ lục Thanh lý / Biên bản Nghiệm thu (dưới dạng Software Delivery):

1. **Xác nhận phạm vi sản phẩm (Scope Clarification):**
   - Bên A (Bên phát triển) bàn giao phần mềm **công cụ phân tích định lượng, kiểm thử lịch sử (backtest) và mô phỏng giả lập (paper trading)** ở trạng thái mặc định `LIVE_TRADING_ENABLED = false`, không kết nối ví tiền thật và không nắm giữ tài sản của Bên B (Khách hàng).
2. **Không cam kết lợi nhuận & Không tư vấn tài chính (No Financial Advice / No Profit Guarantee):**
   - Bên A không cam kết bất kỳ tỷ suất lợi nhuận, thời gian hoàn vốn hay kết quả giao dịch thực tế nào; mọi số liệu mô phỏng chỉ mang tính chất kỹ thuật trong điều kiện giả định.
3. **Trách nhiệm tuân thủ pháp luật (Regulatory Responsibility):**
   - Bên B xác nhận tự chịu hoàn toàn trách nhiệm tuân thủ pháp luật Việt Nam (`Nghị định 284/2026/NĐ-CP`, `Nghị quyết 05/2025/NQ-CP`, `Thông tư 32/2026/TT-BTC`) và điều khoản sử dụng của bất kỳ nền tảng thứ ba nào nếu Bên B tự ý thay đổi cấu hình, nạp khoá API cá nhân hoặc triển khai ngoài môi trường mô phỏng.
4. **Hoàn tất nghĩa vụ & Chấm dứt khiếu nại (Full & Final Settlement):**
   - Kể từ thời điểm ký Biên bản này (kèm thoả thuận tài chính theo Phương án A/B/C), hai bên hoàn tất nghĩa vụ hợp đồng; không bên nào tiếp tục khiếu nại về kỳ vọng lợi nhuận ngoài phần mềm đã bàn giao.
