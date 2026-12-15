/**
 * fleet-dashboard-html.ts — Order Polling Page (`/order/:id`) & Web War Room PWA (`/dashboard`).
 *
 * Zero Apple App Store dependency: works on Mac Safari, Chrome, and iPhone Safari (Add to Home Screen).
 */

export function renderPwaManifestJson(): string {
  return JSON.stringify({
    name: 'QuantKit War Room',
    short_name: 'QuantKit',
    start_url: '/dashboard',
    display: 'standalone',
    background_color: '#0b0f14',
    theme_color: '#0b0f14',
  });
}

export function renderOrderStatusHtml(origin: string, orderId: string): string {
  const safeOrigin = origin.replace(/[<>"'`]/g, '');
  const safeOrderId = orderId.replace(/[^a-zA-Z0-9_-]/g, '');
  return `<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>QuantKit — Trạng thái đơn hàng</title>
<style>
  :root { color-scheme: dark; --bg:#0b0f14; --card:#121821; --line:#233042; --fg:#e8eef5; --muted:#8ea1b8; --accent:#2dd4bf; --ok:#22c55e; }
  body { margin:0; font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text",sans-serif; background:var(--bg); color:var(--fg); padding:24px 16px; }
  .wrap { max-width:620px; margin:0 auto; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:14px; padding:24px; }
  .cmd { display:none; background:#070a0f; border:1px solid var(--accent); border-radius:10px; padding:14px; font-family:ui-monospace,Menlo,monospace; font-size:13px; word-break:break-all; color:#a7f3d0; margin:14px 0; }
  button { display:none; width:100%; padding:13px; border:0; border-radius:10px; background:var(--accent); color:#05201d; font-weight:700; font-size:15px; cursor:pointer; }
  .muted { color:var(--muted); font-size:14px; }
</style>
</head>
<body>
<div class="wrap"><div class="card">
  <h1>Đơn hàng Crypto: ${safeOrderId}</h1>
  <p id="st" class="muted">Đang chờ xác nhận blockchain từ NOWPayments (tự làm mới mỗi 5 giây)...</p>
  <div id="cmd" class="cmd"></div>
  <button id="cp" type="button">Copy Lệnh Cài Đặt 1 Dòng</button>
</div></div>
<script>
const ORIGIN = ${JSON.stringify(safeOrigin)};
const ORDER_ID = ${JSON.stringify(safeOrderId)};
const hashTok = (location.hash.match(/t=([a-f0-9]+)/i) || [])[1] || '';
if (hashTok) sessionStorage.setItem('qk_order_' + ORDER_ID, hashTok);
const tok = hashTok || sessionStorage.getItem('qk_order_' + ORDER_ID) || '';
const st = document.getElementById('st');
const cmd = document.getElementById('cmd');
const cp = document.getElementById('cp');
let lastCmd = '';

async function poll() {
  if (!tok) { st.textContent = 'Thiếu mã xác thực đơn hàng (#t=...).'; return; }
  try {
    const res = await fetch(ORIGIN + '/v1/portal/orders/' + encodeURIComponent(ORDER_ID), { headers: { 'X-Order-Token': tok } });
    const d = await res.json();
    if (!res.ok || !d.ok) { st.textContent = 'Lỗi kiểm tra đơn: ' + (d.error || res.status); return; }
    if (d.status === 'paid' && d.installCmd) {
      st.textContent = 'Thanh toán thành công! Dán lệnh dưới đây vào Terminal trên Mac M1 Max:';
      lastCmd = d.installCmd;
      cmd.textContent = lastCmd;
      cmd.style.display = 'block';
      cp.style.display = 'block';
      return;
    }
    st.textContent = 'Trạng thái: ' + d.status + ' — đang chờ hoàn tất (tự cập nhật 5s)...';
    setTimeout(poll, 5000);
  } catch { setTimeout(poll, 5000); }
}
cp.addEventListener('click', async () => {
  if (!lastCmd) return;
  try { await navigator.clipboard.writeText(lastCmd); cp.textContent = 'Đã Copy! Mở Terminal -> Cmd + V -> Enter'; } catch {}
});
poll();
</script>
</body>
</html>`;
}

export function renderDashboardHtml(origin: string): string {
  const safeOrigin = origin.replace(/[<>"'`]/g, '');
  return `<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<link rel="manifest" href="/manifest.json" />
<meta name="apple-mobile-web-app-capable" content="yes" />
<title>QuantKit War Room — Fleet PWA</title>
<style>
  :root { color-scheme: dark; --bg:#0b0f14; --card:#121821; --line:#233042; --fg:#e8eef5; --muted:#8ea1b8; --accent:#2dd4bf; --ok:#22c55e; --err:#f87171; }
  * { box-sizing:border-box; }
  body { margin:0; font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text",sans-serif; background:var(--bg); color:var(--fg); padding:20px 14px; }
  .wrap { max-width:960px; margin:0 auto; }
  .top { display:flex; gap:10px; flex-wrap:wrap; align-items:center; justify-content:space-between; margin-bottom:16px; }
  input { padding:9px 12px; border-radius:8px; border:1px solid var(--line); background:#0c1118; color:var(--fg); min-width:240px; }
  button { padding:9px 14px; border:0; border-radius:8px; background:var(--accent); color:#05201d; font-weight:700; cursor:pointer; }
  .btn-sm { padding:5px 9px; font-size:12px; margin-right:6px; }
  .btn-danger { background:var(--err); color:#1a0505; }
  .grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(290px,1fr)); gap:12px; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:16px; }
  .k { color:var(--muted); font-size:12px; }
  .v { font-size:20px; font-weight:700; }
  .pos { color:var(--ok); } .neg { color:var(--err); }
</style>
</head>
<body>
<div class="wrap">
  <div class="top">
    <div><h1 style="margin:0;font-size:20px">QuantKit War Room (PWA)</h1><div class="k" id="meta">D1 Fleet Roster · Mac &amp; iPhone</div></div>
    <div><input id="tok" type="password" placeholder="Admin token..." /><button id="load" type="button">Kết nối</button></div>
  </div>
  <div id="grid" class="grid"></div>
</div>
<script>
const ORIGIN = ${JSON.stringify(safeOrigin)};
const tokEl = document.getElementById('tok');
const grid = document.getElementById('grid');
const meta = document.getElementById('meta');
tokEl.value = sessionStorage.getItem('qk_admin_tok') || '';

async function sendCmd(nodeId, cmd) {
  const t = tokEl.value.trim();
  if (!t) return;
  if (cmd === 'kill' && !confirm('Xác nhận kích hoạt KILL_ALL cho máy ' + nodeId + '?')) return;
  await fetch(ORIGIN + '/v1/admin/nodes/' + encodeURIComponent(nodeId) + '/cmd', {
    method: 'POST', headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' },
    body: JSON.stringify({ command: cmd }),
  });
  await refresh();
}

async function refresh() {
  const t = tokEl.value.trim();
  if (!t) return;
  sessionStorage.setItem('qk_admin_tok', t);
  const res = await fetch(ORIGIN + '/v1/fleet/nodes', { headers: { Authorization: 'Bearer ' + t } });
  const d = await res.json();
  if (!res.ok || !d.ok) { meta.textContent = 'Lỗi xác thực (' + res.status + ')'; return; }
  meta.textContent = d.count + ' node(s) · cập nhật ' + new Date().toLocaleTimeString();
  grid.textContent = '';
  for (const n of (d.nodes || [])) {
    const c = document.createElement('div');
    c.className = 'card';
    const eq = typeof n.equityUsd === 'number' ? '$' + n.equityUsd.toFixed(2) : 'n/a';
    const pnl = Number(n.realizedPnlUsd || 0);
    const mtm = Number(n.openMtmUsd || 0);
    const ageMin = Math.max(0, Math.round((Date.now() - Number(n.reportedAtMs || 0)) / 60000));
    const h = document.createElement('div'); h.style.fontWeight = '700'; h.textContent = n.nodeId + ' · v' + (n.version || '?');
    const sub = document.createElement('div'); sub.className = 'k'; sub.textContent = (n.mode || 'paper') + ' · ' + ageMin + 'm ago · open=' + (n.openTrades || 0);
    const val = document.createElement('div'); val.className = 'v ' + (pnl + mtm >= 0 ? 'pos' : 'neg'); val.textContent = 'EQ ' + eq;
    const det = document.createElement('div'); det.className = 'k'; det.style.margin = '6px 0 12px'; det.textContent = 'Realized ' + (pnl >= 0 ? '+' : '') + pnl.toFixed(2) + ' | MTM ' + (mtm >= 0 ? '+' : '') + mtm.toFixed(2) + ' | P0=' + (n.p0Count || 0);
    const acts = document.createElement('div');
    for (const [label, cmd, cls] of [['Pause', 'pause', ''], ['Resume', 'resume', ''], ['KILL', 'kill', 'btn-danger']]) {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'btn-sm ' + cls; b.textContent = label;
      b.onclick = () => sendCmd(n.nodeId, cmd);
      acts.appendChild(b);
    }
    c.append(h, sub, val, det, acts);
    grid.appendChild(c);
  }
}
document.getElementById('load').addEventListener('click', refresh);
if (tokEl.value) refresh();
setInterval(() => { if (tokEl.value.trim()) refresh(); }, 30000);
</script>
</body>
</html>`;
}
