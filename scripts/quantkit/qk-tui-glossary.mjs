/**
 * qk-tui-glossary.mjs — Non-Quant Translation Dictionary, Traffic-Light Evaluators,
 * and Exception-First Priority Banner for QuantKit Command Canvas (`qk canvas`).
 */

export const GLOSSARY_ENTRIES = Object.freeze([
  {
    rawKey: 'KILL_ALL.flag',
    vi: { label: 'Cau dao tong toan cum', explain: 'Khi bat, moi bot tren tat ca may M1 dung mo lenh ngay lap tuc.' },
    en: { label: 'Fleet Master Breaker', explain: 'When active, all bots across every M1 node halt new entries immediately.' },
    sop: 2,
  },
  {
    rawKey: 'fastTrackBugsP0',
    vi: { label: 'Loi ky thuat nghiem trong (P0)', explain: 'Loi code/so ke toan can sua ngay (N>=1), khong phai do thi truong.' },
    en: { label: 'Critical System Bugs (P0)', explain: 'Deterministic code/ledger defects requiring immediate fix (N>=1).' },
    sop: 4,
  },
  {
    rawKey: 'brier',
    vi: { label: 'Do chuan du doan AI (Brier)', explain: 'Cang thap cang chuan (<0.20 tot; >0.25 te hon tung xu; can N>=30).' },
    en: { label: 'AI Forecast Accuracy (Brier)', explain: 'Lower is better (<0.20 good; >0.25 worse than coin flip; needs N>=30).' },
    sop: 3,
  },
  {
    rawKey: 'avgClvBps',
    vi: { label: 'Loi the gia mua (CLV)', explain: 'Duong (>+20 bps) la mua re hon gia chot thi truong; am la mua dat.' },
    en: { label: 'Entry Price Edge (CLV)', explain: 'Positive (>+20 bps) beats closing price; negative means overpaying.' },
    sop: 4,
  },
  {
    rawKey: 'EDGE_OR_BOOK_UNFILLABLE',
    vi: { label: 'Co hoi tot nhung so lenh mong', explain: 'Thay chenh lech gia nhung san chua du thanh khoan de khop an toan.' },
    en: { label: 'High Edge / Thin Orderbook', explain: 'Spread spotted, but venue depth was too thin for safe fill.' },
    sop: 4,
  },
  {
    rawKey: 'STAT_DRIFT',
    vi: { label: 'Chien luoc giam hieu qua that', explain: 'Chi canh bao khi du >=30 lenh doc lap va CI95 am (chong overfit).' },
    en: { label: 'Verified Strategy Drift', explain: 'Only triggers with >=30 unique trades and negative 95% CI (anti-overfit).' },
    sop: 4,
  },
  {
    rawKey: 'unwindPct',
    vi: { label: 'Ty le huy lenh khan cap', explain: 'So lan phai dong gap do 1 chan khong khop (<=2% tot; >5% nguy hiem).' },
    en: { label: 'Emergency Unwind Rate', explain: 'Share of trades unwound due to missed hedge (<=2% good; >5% critical).' },
    sop: 3,
  },
  {
    rawKey: 'exportedAtMs',
    vi: { label: 'Do moi du lieu may M1', explain: 'Thoi gian ke tu lan dong bo gan nhat (<15p xanh; >=60p canh bao).' },
    en: { label: 'M1 Node Sync Freshness', explain: 'Time since last fleet sync (<15m green; >=60m stale alert).' },
    sop: 1,
  },
]);

export const UI_STRINGS = Object.freeze({
  vi: {
    title: 'QUANTKIT COMMAND CANVAS v1.0',
    modePaper: 'PAPER $0 - AN TOAN',
    modeLive: 'LIVE - TIEN THAT',
    statusSafe: 'AN TOAN',
    statusWarn: 'CHU Y',
    statusCritical: 'KHAN CAP',
    nodesLabel: 'MAY',
    updatedLabel: 'Cap nhat',
    bannerOk: '[OK] HE THONG ON DINH: Khong co canh bao khan cap. Khong can thao tac.',
    bannerActionHeader: '[!] CAN XU LY NGAY (Exception-First):',
    notEnoughData: 'Chua du mau',
    breakerOpen: 'MO (BINH THUONG)',
    breakerTripped: 'DA CAT CAU DAO',
    sopBar: 'SOP NHANH: [1] Sang 60s  [2] KHAN CAP/Cau dao  [3] Dieu kien Live  [4] R&D Kongming  [5] Sao luu',
    ctrlBar: 'DIEU KHIEN: [s] Dong bo 2 may  [d] Bac si  [Tab] Chon the  [Enter] Chi tiet  [?] Giai thich  [q] Thoat',
    helpTitle: 'TU DIEN GIAI THICH CHO NON-QUANT (Bam [ESC] hoac [?] de dong)',
    sopHint: 'PHIM: [Up/Down] Chon buoc  [Enter] Chay buoc  [a] Chay tu dong  [ESC] Ve Canvas',
  },
  en: {
    title: 'QUANTKIT COMMAND CANVAS v1.0',
    modePaper: 'PAPER $0 - SAFE',
    modeLive: 'LIVE - REAL CAPITAL',
    statusSafe: 'SAFE',
    statusWarn: 'ATTENTION',
    statusCritical: 'CRITICAL',
    nodesLabel: 'NODES',
    updatedLabel: 'Updated',
    bannerOk: '[OK] FLEET HEALTHY: No urgent exceptions. No operator action needed.',
    bannerActionHeader: '[!] ACTION REQUIRED (Exception-First):',
    notEnoughData: 'Insufficient sample',
    breakerOpen: 'OPEN (NORMAL)',
    breakerTripped: 'TRIPPED (HALTED)',
    sopBar: 'QUICK SOPs: [1] Morning 60s  [2] EMERGENCY/Breaker  [3] Live Gate  [4] R&D Kongming  [5] Backup',
    ctrlBar: 'CONTROLS: [s] Fleet Sync  [d] Doctor  [Tab] Select Card  [Enter] Inspect  [?] Glossary  [q] Quit',
    helpTitle: 'NON-QUANT GLOSSARY (Press [ESC] or [?] to close)',
    sopHint: 'KEYS: [Up/Down] Select step  [Enter] Run step  [a] Auto-run safe steps  [ESC] Back',
  },
});

export function t(lang, key) {
  const dict = lang === 'en' ? UI_STRINGS.en : UI_STRINGS.vi;
  return dict[key] || UI_STRINGS.vi[key] || key;
}

export function formatProgressBar(current, target, width = 10) {
  const safeTarget = Math.max(1, Number(target) || 1);
  const ratio = Math.max(0, Math.min(1, (Number(current) || 0) / safeTarget));
  const filled = Math.round(ratio * width);
  return `[${'='.repeat(filled)}${'.'.repeat(width - filled)}]`;
}

export function formatBrierHuman(brier, resolvedN, lang = 'vi') {
  if (brier === null || brier === undefined || !Number.isFinite(Number(brier)) || (Number(resolvedN) || 0) < 30) {
    return lang === 'en'
      ? `Insufficient sample (${Number(resolvedN) || 0}/30 trades)`
      : `Chua du mau (can >=30 lenh, hien ${Number(resolvedN) || 0})`;
  }
  const v = Number(brier);
  if (v < 0.2) return lang === 'en' ? `Good (${v.toFixed(3)})` : `Tot (${v.toFixed(3)})`;
  if (v <= 0.25) return lang === 'en' ? `Watch (${v.toFixed(3)})` : `Can theo doi (${v.toFixed(3)})`;
  return lang === 'en' ? `Poor (${v.toFixed(3)})` : `Kem (${v.toFixed(3)})`;
}

export function formatSyncAge(exportedAtMs, nowMs = Date.now(), lang = 'vi') {
  if (!exportedAtMs || !Number.isFinite(Number(exportedAtMs))) {
    return { level: 'CRITICAL', text: lang === 'en' ? 'never synced' : 'chua dong bo' };
  }
  const mins = Math.max(0, Math.floor((nowMs - Number(exportedAtMs)) / 60_000));
  const level = mins >= 60 ? 'CRITICAL' : mins >= 15 ? 'WARN' : 'SAFE';
  const text = lang === 'en' ? `${mins}m ago` : `${mins} phut truoc`;
  return { level, text, mins };
}

export function evaluateFleetStatus(state, lang = 'vi') {
  const isEn = lang === 'en';
  const exceptions = [];

  if (state.killAllActive) {
    exceptions.push({
      level: 'CRITICAL',
      sop: 2,
      text: isEn
        ? 'Master Breaker KILL_ALL.flag is ACTIVE — all bots halted across fleet.'
        : 'Cau dao tong KILL_ALL.flag DANG BAT — tat ca bot da dung mo lenh.',
      action: isEn ? 'Press [2] to inspect reason before running revive-all.' : 'Bam [2] de kiem tra nguyen nhan truoc khi mo lai cau dao.',
    });
  }

  const p0Bugs = Array.isArray(state.dossier?.fastTrackBugsP0) ? state.dossier.fastTrackBugsP0 : [];
  if (p0Bugs.length > 0) {
    const first = p0Bugs[0];
    exceptions.push({
      level: 'WARN',
      sop: 4,
      text: isEn
        ? `${p0Bugs.length} P0 system bug(s) (${first.kit}/${first.nodeId}: ${first.eventType}). ${state.isLive ? 'LIVE RISK!' : 'No real money lost (PAPER).'}`
        : `Co ${p0Bugs.length} loi he thong P0 (${first.kit}/${first.nodeId}: ${first.eventType}). ${state.isLive ? 'RUI RO TIEN THAT!' : 'Khong mat tien that (dang PAPER).'}`,
      action: isEn ? 'Press [4] to inspect P0 details or [1] for Morning Check.' : 'Bam [4] de xem chi tiet loi P0 hoac [1] chay Kiem tra sang 60s.',
    });
  }

  const staleNodes = (state.nodes || []).filter((n) => n.ageLevel === 'CRITICAL');
  if (staleNodes.length > 0) {
    const names = staleNodes.map((n) => n.nodeId).join(', ');
    exceptions.push({
      level: 'CRITICAL',
      sop: 1,
      text: isEn
        ? `Stale M1 node(s) (>60m without sync): ${names}.`
        : `May M1 bi tre dong bo (>60 phut): ${names}.`,
      action: isEn ? 'Press [s] to sync fleet or [1] to run Morning Check.' : 'Bam [s] de dong bo lai 2 may hoac [1] chay Kiem tra sang.',
    });
  }

  const drift = Array.isArray(state.dossier?.statDriftClusters) ? state.dossier.statDriftClusters : [];
  if (drift.length > 0) {
    exceptions.push({
      level: 'WARN',
      sop: 4,
      text: isEn
        ? `${drift.length} verified strategy drift cluster(s) (N>=30, CI95<0).`
        : `${drift.length} chien luoc giam hieu qua that su (du >=30 mau, CI95<0).`,
      action: isEn ? 'Press [4] to review Kongming R&D digest.' : 'Bam [4] de xem ho so R&D Kongming.',
    });
  }

  let overallLevel = 'SAFE';
  if (exceptions.some((e) => e.level === 'CRITICAL')) overallLevel = 'CRITICAL';
  else if (exceptions.length > 0) overallLevel = 'WARN';

  return { overallLevel, exceptions };
}
