/**
 * fleet-portal-html.ts — Vietnamese Self-Serve Web Key Portal (Coupon $0 + NOWPayments Crypto).
 *
 * Served directly at `GET /` on `quantkit-fleet` (domain-independent via `origin`).
 * Tab 1: Coupon $0 (e.g. MYTHO100) -> 1-line Terminal install command + /Applications/QuantKit.app.
 * Tab 2: Crypto Checkout (NOWPayments USDT/USDC/BTC) -> Redirect to invoice -> Auto-poll /order/:id.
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
  .sub { color: var(--muted); font-size: 14px; margin: 0 0 18px; }
  .toprow { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 10px; }
  .badge { display: inline-block; background: rgba(45,212,191,.14); color: var(--accent); border: 1px solid rgba(45,212,191,.35); padding: 2px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; }
  .link { color: var(--accent); font-size: 13px; text-decoration: none; }
  .tabs { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-bottom: 14px; }
  .tab { padding: 10px; border-radius: 9px; border: 1px solid var(--line); background: #0c1118; color: var(--muted); font-weight: 600; font-size: 14px; cursor: pointer; margin: 0; }
  .tab.on { border-color: var(--accent); color: var(--fg); background: rgba(45,212,191,.12); }
  label { display: block; font-size: 13px; color: var(--muted); margin: 12px 0 6px; }
  input, select { width: 100%; padding: 11px 13px; border-radius: 9px; border: 1px solid var(--line); background: #0c1118; color: var(--fg); font-size: 15px; }
  input:focus, select:focus { outline: none; border-color: var(--accent); }
  .row { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
  @media (max-width: 520px) { .row { grid-template-columns: 1fr; } }
  button.primary { margin-top: 16px; width: 100%; padding: 13px 16px; border: 0; border-radius: 10px; background: var(--accent); color: #05201d; font-weight: 700; font-size: 15px; cursor: pointer; }
  button:disabled { opacity: .6; cursor: wait; }
  .price { display: flex; justify-content: space-between; align-items: center; margin-top: 14px; padding: 10px 14px; border-radius: 9px; background: #0c1118; border: 1px solid var(--line); font-size: 14px; }
  .strike { text-decoration: line-through; color: var(--muted); margin-right: 8px; }
  .free { color: var(--ok); font-weight: 700; font-size: 16px; }
  .err { color: var(--err); font-size: 13px; margin-top: 10px; min-height: 18px; }
  .out, .hide { display: none; }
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
    <div class="toprow">
      <span class="badge">QuantKit v1.4 · Mac M1 Max (100% Paper Mode $0)</span>
      <a class="link" href="/dashboard">Mở War Room PWA →</a>
    </div>
    <h1>Nhận Key &amp; Cài Đặt Trong 1 Lệnh</h1>
    <p class="sub">Tự động cài Node 22, Metal AI cục bộ (:8090), QuantKit + 3 kit con (PolyKit · CashClawKit · HyperForestKit), tạo biểu tượng <b>QuantKit.app</b> trong Applications &amp; tự kích hoạt bản quyền theo máy.</p>

    <div class="tabs">
      <button type="button" class="tab on" id="tabCoupon">Mã Giảm Giá ($0)</button>
      <button type="button" class="tab" id="tabCrypto">Thanh Toán Crypto (USDT)</button>
    </div>

    <form id="fCoupon">
      <div class="row">
        <div>
          <label for="email">Email hoặc tên của bạn</label>
          <input id="email" type="text" required placeholder="vd: mytho@quantkit.us" autocomplete="email" />
        </div>
        <div>
          <label for="nodeLabel">Tên máy (không dấu)</label>
          <input id="nodeLabel" type="text" placeholder="vd: mytho-m1max" pattern="[a-zA-Z0-9._-]{2,32}" />
        </div>
      </div>
      <label for="coupon">Mã giảm giá (Coupon RaaS)</label>
      <input id="coupon" type="text" required placeholder="Nhập mã (vd: MYTHO100)" style="text-transform:uppercase" />
      <div class="price">
        <span>Gói QuantKit Pro (1 năm · 3 Kit · OTA)</span>
        <span><span class="strike">$99/tháng</span><span class="free" id="priceTag">Mã 100% → $0</span></span>
      </div>
      <button type="submit" class="primary" id="btnCoupon">Nhận Key $0 &amp; Tạo Lệnh Cài 1 Dòng</button>
    </form>

    <form id="fCrypto" class="hide">
      <div class="row">
        <div>
          <label for="cEmail">Email nhận Key &amp; hóa đơn</label>
          <input id="cEmail" type="email" required placeholder="vd: trader@quantkit.us" autocomplete="email" />
        </div>
        <div>
          <label for="cNode">Tên máy (không dấu)</label>
          <input id="cNode" type="text" placeholder="vd: m1max-desk" pattern="[a-zA-Z0-9._-]{2,32}" />
        </div>
      </div>
      <label for="planId">Chọn gói QuantKit RaaS (NOWPayments USDT / USDC / BTC)</label>
      <select id="planId">
        <option value="pro_monthly">QuantKit Pro — $99 / 30 ngày (3 Kit + OTA + War Room)</option>
        <option value="pro_yearly">QuantKit Pro — $890 / 365 ngày (Tiết kiệm 25%)</option>
      </select>
      <button type="submit" class="primary" id="btnCrypto">Thanh Toán Crypto qua NOWPayments →</button>
    </form>
    <div class="err" id="err"></div>
  </div>

  <div class="card out" id="outBox">
    <span class="badge" style="color:var(--ok);border-color:rgba(34,197,94,.4)">Đã cấp mã kích hoạt (hiệu lực 15 phút)</span>
    <div class="cmd" id="cmdBox"></div>
    <button type="button" class="primary" id="copyBtn">Copy Lệnh Cài Đặt</button>
    <ol class="steps">
      <li>Nhấn <b>Cmd + Space</b> (Spotlight), gõ <b>Terminal</b> rồi nhấn <b>Enter</b>.</li>
      <li>Nhấn <b>Cmd + V</b> để dán lệnh vừa copy rồi nhấn <b>Enter</b>.</li>
      <li>Sau khi cài xong, mở <b>QuantKit</b> ngay từ Spotlight hoặc Applications.</li>
    </ol>
    <details>
      <summary>Phương án dự phòng cho VPS / máy RAM nhỏ (Cloud BYOK)</summary>
      <p>Thêm cờ <code>--byok</code> vào cuối lệnh trên nếu bạn muốn dùng API Key đám mây (OpenRouter / DeepSeek / Qwen) thay cho Metal M1 Max.</p>
    </details>
  </div>
</div>
<script>
const ORIGIN = ${JSON.stringify(safeOrigin)};
const err = document.getElementById('err');
const tabCoupon = document.getElementById('tabCoupon');
const tabCrypto = document.getElementById('tabCrypto');
const fCoupon = document.getElementById('fCoupon');
const fCrypto = document.getElementById('fCrypto');
const outBox = document.getElementById('outBox');
const cmdBox = document.getElementById('cmdBox');
const copyBtn = document.getElementById('copyBtn');
const priceTag = document.getElementById('priceTag');
let lastCmd = '';

function setTab(mode) {
  err.textContent = '';
  const isCoupon = mode === 'coupon';
  tabCoupon.classList.toggle('on', isCoupon);
  tabCrypto.classList.toggle('on', !isCoupon);
  fCoupon.classList.toggle('hide', !isCoupon);
  fCrypto.classList.toggle('hide', isCoupon);
}
tabCoupon.addEventListener('click', () => setTab('coupon'));
tabCrypto.addEventListener('click', () => setTab('crypto'));

fCoupon.addEventListener('submit', async (e) => {
  e.preventDefault(); err.textContent = '';
  const btn = document.getElementById('btnCoupon'); btn.disabled = true;
  try {
    const res = await fetch(ORIGIN + '/v1/portal/redeem', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: document.getElementById('email').value.trim(),
        nodeLabel: document.getElementById('nodeLabel').value.trim(),
        couponCode: document.getElementById('coupon').value.trim().toUpperCase(),
      }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) { err.textContent = data.message || ('Lỗi: ' + (data.error || res.status)); return; }
    priceTag.textContent = '$0 (Đã áp dụng mã ' + data.couponCode + ')';
    lastCmd = data.installCmd; cmdBox.textContent = lastCmd;
    outBox.style.display = 'block'; outBox.scrollIntoView({ behavior: 'smooth' });
  } catch { err.textContent = 'Không kết nối được máy chủ cấp key.'; }
  finally { btn.disabled = false; }
});

fCrypto.addEventListener('submit', async (e) => {
  e.preventDefault(); err.textContent = '';
  const btn = document.getElementById('btnCrypto'); btn.disabled = true;
  try {
    const res = await fetch(ORIGIN + '/v1/portal/checkout', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: document.getElementById('cEmail').value.trim(),
        nodeLabel: document.getElementById('cNode').value.trim(),
        planId: document.getElementById('planId').value,
      }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok || !data.invoiceUrl) { err.textContent = data.message || ('Lỗi tạo hóa đơn: ' + (data.error || res.status)); return; }
    location.href = data.invoiceUrl;
  } catch { err.textContent = 'Không kết nối được cổng thanh toán Crypto.'; }
  finally { btn.disabled = false; }
});

copyBtn.addEventListener('click', async () => {
  if (!lastCmd) return;
  try { await navigator.clipboard.writeText(lastCmd); copyBtn.textContent = 'Đã Copy! Mở Terminal và nhấn Cmd + V'; setTimeout(() => { copyBtn.textContent = 'Copy Lệnh Cài Đặt'; }, 3000); }
  catch { copyBtn.textContent = 'Hãy bôi đen dòng lệnh phía trên và nhấn Cmd + C'; }
});
</script>
</body>
</html>`;
}
