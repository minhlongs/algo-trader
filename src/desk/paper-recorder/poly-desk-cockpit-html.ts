/**
 * poly-desk-cockpit-html.ts — Bloomberg Dark Obsidian + Amber Single-Page Cockpit UI (< 185 LOC).
 *
 * Zero external assets/CDN, strict XSS escaping (`esc`), high-density tabular numerals,
 * live SSE 3s updates, SVG MTM sparkline, CLV heatmap, 8-Arm Bandit, and Quant Mentor 5 Pillars.
 */

export function renderDeskCockpitHtml(): string {
  return `<!doctype html>
<html lang="vi">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>POLYKIT &lt;GO&gt; — Bloomberg Quant Mentor Cockpit</title>
<style>
  :root{--bg:#090c12;--panel:#111621;--panel2:#161c2a;--line:#222c3f;--amber:#ff9e00;--green:#00e676;--red:#ff3d57;--cyan:#00d4ff;--txt:#e6edf7;--dim:#7d8ca3;}
  *{box-sizing:border-box;margin:0;padding:0}
  body{background:var(--bg);color:var(--txt);font:13px/1.45 "JetBrains Mono",ui-monospace,SFMono-Regular,Menlo,monospace;font-variant-numeric:tabular-nums;padding:12px}
  .top{display:flex;justify-content:space-between;align-items:center;background:var(--panel);border:1px solid var(--line);border-left:4px solid var(--amber);padding:8px 14px;border-radius:4px;margin-bottom:10px}
  .brand{display:flex;align-items:center;gap:10px;font-weight:700;letter-spacing:.4px}
  .go{background:var(--amber);color:#090c12;padding:2px 7px;border-radius:2px;font-weight:800}
  .badge{padding:2px 7px;border-radius:2px;font-size:11px;font-weight:700;border:1px solid currentColor}
  .pos{color:var(--green)}.neg{color:var(--red)}.amb{color:var(--amber)}.cyn{color:var(--cyan)}.dim{color:var(--dim)}
  .kpis{display:grid;grid-template-columns:repeat(5,minmax(140px,1fr));gap:8px;margin-bottom:10px}
  .kpi{background:var(--panel);border:1px solid var(--line);padding:9px 12px;border-radius:4px}
  .kpi .lbl{font-size:10px;color:var(--dim);letter-spacing:.6px;text-transform:uppercase}
  .kpi .val{font-size:19px;font-weight:700;margin-top:2px}
  .kpi .sub{font-size:11px;color:var(--dim);margin-top:3px}
  .bar{height:6px;background:#1d2536;border-radius:2px;overflow:hidden;margin-top:5px}
  .bar>i{display:block;height:100%;transition:width 140ms ease}
  .grid{display:grid;grid-template-columns:1.35fr 1fr;gap:10px}
  .card{background:var(--panel);border:1px solid var(--line);border-radius:4px;padding:10px 12px;margin-bottom:10px}
  .card h2{font-size:11px;color:var(--amber);letter-spacing:.8px;text-transform:uppercase;border-bottom:1px solid var(--line);padding-bottom:5px;margin-bottom:8px;display:flex;justify-content:space-between}
  table{width:100%;border-collapse:collapse;font-size:12px}
  th{text-align:left;color:var(--dim);font-weight:600;padding:4px 6px;border-bottom:1px solid var(--line);font-size:11px}
  td{padding:5px 6px;border-bottom:1px solid #182030}
  tr:nth-child(even) td{background:rgba(255,255,255,.018)}
  .heat{width:92px;height:10px;background:#1a2233;border-radius:2px;overflow:hidden;display:inline-block;vertical-align:middle}
  .heat>i{display:block;height:100%}
  .pillar{padding:5px 7px;background:var(--panel2);border-left:2px solid var(--cyan);margin-bottom:5px;border-radius:2px;font-size:12px}
  .feed{background:#0d121c;border:1px solid var(--line);padding:8px;border-radius:3px;font-size:12px;white-space:pre-wrap}
  .gloss{padding:5px 7px;background:rgba(255,61,87,.08);border-left:2px solid var(--red);margin-bottom:5px;font-size:12px}
  .dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--cyan);margin-right:5px;transition:opacity 140ms}
  @media(max-width:980px){.kpis{grid-template-columns:repeat(2,1fr)}.grid{grid-template-columns:1fr}}
</style>
</head>
<body>
<div class="top">
  <div class="brand"><span class="go">POLYKIT &lt;GO&gt;</span><span>QUANT MENTOR COCKPIT</span><span id="posture" class="badge amb">LOADING</span><span id="wd" class="badge dim">WD: --</span></div>
  <div class="dim"><span class="dot" id="dot"></span><span id="meta">Connecting SSE...</span></div>
</div>
<div class="kpis" id="kpis"></div>
<div class="grid">
  <div>
    <div class="card"><h2><span>Open Positions &amp; CLV Heatmap</span><span class="dim">CLV &gt; 0 = Vao re hon thi truong</span></h2><div id="positions"></div></div>
    <div class="card"><h2><span>8-Arm Strategy Tournament Leaderboard</span><span class="dim">Thompson Bandit</span></h2><div id="arms"></div></div>
  </div>
  <div>
    <div class="card"><h2><span>Live MTM Sparkline &amp; qwen-poly Feed</span><span id="seq" class="cyn"></span></h2><svg id="spark" width="100%" height="58" viewBox="0 0 320 58" style="display:block;margin-bottom:8px;background:#0d121c;border:1px solid var(--line);border-radius:3px"></svg><div id="feed" class="feed"></div></div>
    <div class="card"><h2><span>5 Quant Pillars (Hoc Truc Tiep)</span><span class="dim">100% Paper Mode</span></h2><div id="pillars"></div></div>
    <div class="card"><h2><span>Glossary &amp; Unified Multi-Fund Sleeve</span><span class="dim">Read-Only</span></h2><div id="glossary"></div><div id="hf" style="margin-top:8px;font-size:12px"></div></div>
  </div>
</div>
<script>
const esc = s => String(s ?? '').replace(/[&<>"']/g, m => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m]));
const num = (v, fb = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : fb);
const mtmHist = [];
let pulse = 0;

function drawSpark(vals) {
  const svg = document.getElementById('spark');
  if (vals.length < 2) { svg.innerHTML = '<text x="10" y="34" fill="#7d8ca3" font-size="11">Collecting live MTM ticks...</text>'; return; }
  const mn = Math.min(...vals), mx = Math.max(...vals), span = Math.max(0.05, mx - mn);
  const pts = vals.map((v, i) => [(i / (vals.length - 1)) * 304 + 8, 50 - ((v - mn) / span) * 40].map(n => n.toFixed(1)).join(',')).join(' ');
  const col = vals[vals.length - 1] >= 0 ? '#00e676' : '#ff3d57';
  svg.innerHTML = '<polyline fill="none" stroke="' + col + '" stroke-width="2" points="' + pts + '"/>';
}

function render(d) {
  d = d || {};
  pulse ^= 1;
  document.getElementById('dot').style.opacity = pulse ? '1' : '0.35';
  const pb = document.getElementById('posture');
  pb.textContent = String(d.postureMode || 'UNKNOWN');
  pb.className = 'badge ' + (d.postureMode === 'AN_BINH' ? 'neg' : d.postureMode === 'PHONG_NGU' ? 'amb' : 'pos');
  const wd = d.watchdog || {};
  const wdb = document.getElementById('wd');
  const wds = String(wd.status || 'OFF');
  wdb.textContent = 'WD: ' + wds + (wd.restartsLastHourTotal ? ' (' + num(wd.restartsLastHourTotal) + '/h)' : '');
  wdb.className = 'badge ' + (wds === 'HEALTHY' ? 'pos' : wds === 'RECOVERING' ? 'amb' : wds === 'DEGRADED_HALT' ? 'neg' : 'dim');
  const ho = d.handoff || {};
  document.getElementById('meta').textContent = 'SEQ #' + num(ho.sessionSeq) + ' | LIVE ' + new Date(d.timestampIso || Date.now()).toLocaleTimeString();
  document.getElementById('seq').textContent = String(ho.lastMode || 'watch');

  const sc = d.scorecard || {};
  const openMtm = num(sc.openMtmPnl), dailyPnl = num(sc.dailyRealizedPnl), closed = num(sc.closed), openCnt = num(sc.open), expUsd = num(sc.totalOpenExposureUsd);
  const streak = num(ho.consecutiveZeroTradeTurns);
  const hf = d.hyperforest || {};
  mtmHist.push(openMtm);
  if (mtmHist.length > 40) mtmHist.shift();
  drawSpark(mtmHist);

  const oosPct = Math.max(0, Math.min(100, Math.round((closed / 30) * 100)));
  document.getElementById('kpis').innerHTML = [
    ['Daily Realized PnL', (dailyPnl >= 0 ? '+' : '-') + '$' + Math.abs(dailyPnl).toFixed(2), dailyPnl >= 0 ? 'pos' : 'neg', 'Halt floor: -$50.00'],
    ['Open MTM PnL', (openMtm >= 0 ? '+' : '-') + '$' + Math.abs(openMtm).toFixed(2), openMtm >= 0 ? 'pos' : 'neg', openCnt + '/20 open ($' + expUsd.toFixed(0) + ')'],
    ['OOS Sample Progress', closed + '/30', 'cyn', '<div class="bar"><i style="width:' + oosPct + '%;background:var(--cyan)"></i></div>'],
    ['Zero-Trade Streak', String(streak), streak >= 5 ? 'amb' : 'pos', streak >= 5 ? 'Suggest $0 shadow probe' : 'Active cadence'],
    ['HyperForest CEX/HL', hf.available ? '$' + num(hf.cashBalanceUsd).toFixed(0) : 'OFF', hf.available ? 'pos' : 'dim', hf.available ? (num(hf.openPositions) + ' open | ' + num(hf.tradeHistoryCount) + ' hist') : 'No portfolio JSON'],
  ].map(([l, v, cls, sub]) => '<div class="kpi"><div class="lbl">' + l + '</div><div class="val ' + cls + '">' + esc(v) + '</div><div class="sub">' + sub + '</div></div>').join('');

  const posList = Array.isArray(d.positions) ? d.positions : [];
  document.getElementById('positions').innerHTML = posList.length === 0 ? '<div class="dim">Chua co vi the mo nao.</div>' :
    '<table><thead><tr><th>ID</th><th>SIDE</th><th>ENTRY</th><th>MTM</th><th>CLV</th><th>HEATMAP</th><th>STATUS</th></tr></thead><tbody>' +
    posList.map(p => {
      const m = num(p.mtmPnl), ent = num(p.entryPrice);
      const clv = typeof p.clvBps === 'number' && Number.isFinite(p.clvBps) ? p.clvBps : null;
      const mCls = m >= 0 ? 'pos' : 'neg';
      const cCls = clv === null ? 'dim' : clv >= 0 ? 'pos' : 'neg';
      const w = clv === null ? 0 : Math.min(100, Math.round((Math.abs(clv) / 600) * 100));
      const hCol = clv !== null && clv >= 0 ? 'var(--green)' : 'var(--red)';
      const st = p.harvestReason ? '<span class="go">HARVEST</span>' : (clv !== null && clv >= 50 ? '<span class="pos">HOLD (+CLV)</span>' : clv !== null && clv <= -50 ? '<span class="neg">WATCH (-CLV)</span>' : '<span class="dim">NEUTRAL</span>');
      return '<tr><td><b>' + esc(p.shortId) + '</b></td><td>' + esc(p.side) + '</td><td>' + ent.toFixed(3) + '</td><td class="' + mCls + '">' + (m >= 0 ? '+' : '-') + '$' + Math.abs(m).toFixed(2) + '</td><td class="' + cCls + '">' + (clv === null ? 'n/a' : (clv >= 0 ? '+' : '') + clv + 'bps') + '</td><td><span class="heat"><i style="width:' + w + '%;background:' + hCol + '"></i></span></td><td>' + st + '</td></tr>';
    }).join('') + '</tbody></table>';

  const armList = Array.isArray(d.strategies) ? d.strategies : [];
  document.getElementById('arms').innerHTML = '<table><thead><tr><th>ARM</th><th>STATUS</th><th>KELLY</th><th>A/B</th><th>GEN</th></tr></thead><tbody>' +
    armList.map(s => '<tr><td>' + esc(s.name) + '</td><td class="' + (s.status === 'active' ? 'pos' : 'dim') + '">' + esc(String(s.status ?? '').toUpperCase()) + '</td><td>' + num(s.kellyMultiplier, 1).toFixed(2) + 'x</td><td>' + num(s.alpha, 1) + '/' + num(s.beta, 1) + '</td><td>g' + num(s.generation, 1) + '</td></tr>').join('') + '</tbody></table>';

  document.getElementById('feed').innerHTML = '<span class="amb">&#9656;</span> ' + esc(ho.lastSummary) + '<br><span class="cyn">Next:</span> ' + esc(ho.firstSafeStep);
  document.getElementById('pillars').innerHTML = (Array.isArray(d.mentorPillars) ? d.mentorPillars : []).map(p => '<div class="pillar">' + esc(p) + '</div>').join('');
  const gList = Array.isArray(d.glossary) ? d.glossary : [];
  document.getElementById('glossary').innerHTML = gList.length === 0 ? '<div class="dim">Khong co ma canh bao VETO nao dang bat.</div>' :
    gList.map(g => '<div class="gloss"><b>' + esc(g.code) + ':</b> ' + esc(g.meaning) + '</div>').join('');
  const ma = d.multiAsset;
  const maHtml = ma && ma.available
    ? '<div style="margin-top:6px"><span class="dim">Multi-Asset 4-Sleeve:</span> <span class="' + (ma.stale ? 'dim' : 'pos') + '">' + esc(ma.regimeState) + (ma.stale ? ' (STALE)' : '') + '</span> | <span class="cyn">' + esc(ma.fundingSummary) + '</span> | <span class="amb">' + esc(ma.statArbSummary) + '</span> | Shadow=' + num(ma.shadowTradeCount) + '</div>'
    : '';
  document.getElementById('hf').innerHTML = '<span class="dim">Unified Sleeve:</span> <span class="amb">PolyKit v4 (' + armList.length + ' arms)</span> + <span class="cyn">HyperForest CEX/HL (Funding Carry &amp; L2 Maker)</span>' + maHtml;
}

fetch('/api/snapshot').then(r => r.ok ? r.json() : null).then(d => { if (d) render(d); }).catch(() => {});
const es = new EventSource('/api/stream');
es.onmessage = e => { try { render(JSON.parse(e.data)); } catch {} };
es.onerror = () => { document.getElementById('meta').textContent = 'Reconnecting SSE...'; };
</script>
</body>
</html>`;
}
