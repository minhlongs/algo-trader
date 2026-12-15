/**
 * fleet-portal-html.ts — Minimal Vietnamese Self-Serve Web Key Portal for Non-Tech M1 Max Users.
 *
 * Served directly at `GET /` on `quantkit-fleet` ($0 infra, zero external JS/CSS dependencies).
 * Flow A: Enter email + coupon (e.g. MYTHO100 -> $0) -> Copy 1 single Terminal command -> Done.
 */

export function renderPortalHtml(origin: string): string {
  const safeOrigin = origin.replace(/[<>"'`]/g, '');
  return `<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>QuantKit RaaS — Cài 1 Lệnh Cho Mac M1 Max</title>
<style>
  :root { color-scheme: dark; --bg: #0b0f14; --card: #121821; --line: #233042; --fg: #e8eef5; --muted: #8ea1b8; --accent: #2dd4bf; --ok: #22c55e; --err: #f87171; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", sans-serif; background: var(--bg); color: var(--fg); line-height: 1.5; padding: 24px 16px; }
  .wrap { max-width: 640px; margin: 0 auto; }
  .card { background: var(--card); border: 1px solid var(--line); border-radius: 14px; padding: 24px; margin-bottom: 16px; }
  h1 { margin: 0 0 6px; font-size: 24px; letter-spacing: -0.02em; }
  .sub { color: var(--muted); font-size: 14px; margin: 0 0 20px; }
  .badge { display: inline-block; background: rgba(45,212,191,.14); color: var(--accent); border: 1px solid rgba(45,212,191,.35); padding: 2px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; margin-bottom: 10px; }
  label { display: block; font-size: 13px; color: var(--muted); margin: 12px 0 6px; }
  input { width: 100%; padding: 11px 13px; border-radius: 9px; border: 1px solid var(--line); background: #0c1118; color: var(--fg); font-size: 15px; }
  input:focus { outline: none; border-color: var(--accent); }
  .row { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
  @media (max-width: 520px) { .row { grid-template-columns: 1fr; } }
  button { margin-top: 16px; width: 100%; padding: 13px 16px; border: 0; border-radius: 10px; background: var(--accent); color: #05201d; font-weight: 700; font-size: 15px; cursor: pointer; }
  button:disabled { opacity: .6; cursor: wait; }
  .price { display: flex; justify-content: space-between; align-items: center; margin-top: 14px; padding: 10px 14px; border-radius: 9px; background: #0c1118; border: 1px solid var(--line); font-size: 14px; }
  .strike { text-decoration: line-through; color: var(--muted); margin-right: 8px; }
  .free { color: var(--ok); font-weight: 700; font-size: 16px; }
  .err { color: var(--err); font-size: 13px; margin-top: 10px; min-height: 18px; }
  .out { display: none; }
  .cmd { background: #070a0f; border: 1px solid var(--accent); border-radius: 10px; padding: 14px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; word-break: break-all; color: #a7f3d0; }
  .steps { margin: 14px 0 0; padding-left: 18px; color: var(--muted); font-size: 14px; }
  .steps li { margin: 6px 0; }
  .steps b { color: var(--fg); }
  details { margin-top: 14px; color: var(--muted); font-size: 13px; }
  summary { cursor: pointer; color: var(--accent); }
</style>
</head>
<body>
<div class="wrap">
  <div class="card">
    <span class="badge">QuantKit v1.3 · Mac M1 Max (100% Paper Mode $0)</span>
    <h1>Nhận Key &amp; Cài Đặt Trong 1 Lệnh</h1>
    <p class="sub">Tự động cài Node 22, Metal AI cục bộ (:8090), QuantKit + 3 kit con (PolyKit · CashClawKit · HyperForestKit), tự kích hoạt bản quyền theo máy &amp; mở War Room. Không cần Homebrew, không cần mật khẩu sudo.</p>

    <form id="f">
      <div class="row">
        <div>
          <label for="email">Email hoặc tên của bạn</label>
          <input id="email" name="email" type="text" required placeholder="vd: mytho@quantkit.vn" autocomplete="email" />
        </div>
        <div>
          <label for="nodeLabel">Tên máy (không dấu)</label>
          <input id="nodeLabel" name="nodeLabel" type="text" placeholder="vd: mytho-m1max" pattern="[a-zA-Z0-9._-]{2,32}" />
        </div>
      </div>
      <label for="coupon">Mã giảm giá (Coupon RaaS)</label>
      <input id="coupon" name="coupon" type="text" required placeholder="Nhập mã (vd: MYTHO100)" style="text-transform:uppercase" />

      <div class="price">
        <span>Gói QuantKit Pro (1 năm · 3 Kit · OTA)</span>
        <span><span class="strike">$99/tháng</span><span class="free" id="priceTag">Nhập mã giảm 100% → $0</span></span>
      </div>

      <button type="submit" id="btn">Nhận Key $0 &amp; Tạo Lệnh Cài 1 Dòng</button>
      <div class="err" id="err"></div>
    </form>
  </div>

  <div class="card out" id="outBox">
    <span class="badge" style="color:var(--ok);border-color:rgba(34,197,94,.4)">Đã cấp mã kích hoạt (hiệu lực 15 phút)</span>
    <div class="cmd" id="cmdBox"></div>
    <button type="button" id="copyBtn">Copy Lệnh Cài Đặt</button>
    <ol class="steps">
      <li>Nhấn <b>Cmd + Space</b> (Spotlight), gõ <b>Terminal</b> rồi nhấn <b>Enter</b>.</li>
      <li>Nhấn <b>Cmd + V</b> để dán lệnh vừa copy rồi nhấn <b>Enter</b>.</li>
      <li>Chờ máy tự cài xong &amp; tự mở bảng điều khiển <b>QuantKit War Room</b>.</li>
    </ol>
    <details>
      <summary>Phương án dự phòng cho VPS / máy RAM nhỏ (Cloud BYOK)</summary>
      <p>Thêm cờ <code>--byok</code> vào cuối lệnh trên nếu bạn muốn dùng API Key đám mây (OpenRouter / DeepSeek / Qwen) thay cho Metal M1 Max.</p>
    </details>
  </div>
</div>
<script>
const ORIGIN = ${JSON.stringify(safeOrigin)};
const f = document.getElementById('f');
const err = document.getElementById('err');
const btn = document.getElementById('btn');
const outBox = document.getElementById('outBox');
const cmdBox = document.getElementById('cmdBox');
const copyBtn = document.getElementById('copyBtn');
const priceTag = document.getElementById('priceTag');
let lastCmd = '';

f.addEventListener('submit', async (e) => {
  e.preventDefault();
  err.textContent = '';
  btn.disabled = true;
  try {
    const res = await fetch(ORIGIN + '/v1/portal/redeem', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: document.getElementById('email').value.trim(),
        nodeLabel: document.getElementById('nodeLabel').value.trim(),
        couponCode: document.getElementById('coupon').value.trim().toUpperCase(),
      }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      err.textContent = data.message || ('Lỗi: ' + (data.error || res.status));
      return;
    }
    priceTag.textContent = '$0 (Đã áp dụng mã ' + data.couponCode + ')';
    lastCmd = data.installCmd;
    cmdBox.textContent = lastCmd;
    outBox.style.display = 'block';
    outBox.scrollIntoView({ behavior: 'smooth' });
  } catch {
    err.textContent = 'Không kết nối được máy chủ cấp key. Vui lòng thử lại.';
  } finally {
    btn.disabled = false;
  }
});

copyBtn.addEventListener('click', async () => {
  if (!lastCmd) return;
  try {
    await navigator.clipboard.writeText(lastCmd);
    copyBtn.textContent = 'Đã Copy! Mở Terminal và nhấn Cmd + V';
    setTimeout(() => { copyBtn.textContent = 'Copy Lệnh Cài Đặt'; }, 3000);
  } catch {
    copyBtn.textContent = 'Hãy bôi đen dòng lệnh phía trên và nhấn Cmd + C';
  }
});
</script>
</body>
</html>`;
}
