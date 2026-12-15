/**
 * qk-tui-glossary.mjs — Bilingual Parallel (VI có dấu NFC + EN) Non-Quant Dictionary,
 * Traffic-Light Evaluators, Colored Progress Bars, and Exception-First Priority Banner.
 */

import { C } from './qk-tui-primitives.mjs';

export const GLOSSARY_ENTRIES = Object.freeze([
  {
    rawKey: 'KILL_ALL.flag',
    vi: { label: 'Cầu dao tổng toàn cụm', explain: 'Khi bật, mọi bot trên tất cả máy M1 dừng mở lệnh ngay lập tức.' },
    en: { label: 'Fleet Master Breaker', explain: 'When active, all bots across every M1 node halt new entries immediately.' },
    sop: 2,
  },
  {
    rawKey: 'fastTrackBugsP0',
    vi: { label: 'Lỗi kỹ thuật nghiêm trọng (P0)', explain: 'Lỗi code/sổ kế toán cần sửa ngay (N>=1), không phải do thị trường.' },
    en: { label: 'Critical System Bugs (P0)', explain: 'Deterministic code/ledger defects requiring immediate fix (N>=1).' },
    sop: 4,
  },
  {
    rawKey: 'brier',
    vi: { label: 'Độ chuẩn dự đoán AI (Brier)', explain: 'Càng thấp càng chuẩn (<0.20 tốt; >0.25 tệ hơn tung xu; cần N>=30).' },
    en: { label: 'AI Forecast Accuracy (Brier)', explain: 'Lower is better (<0.20 good; >0.25 worse than coin flip; needs N>=30).' },
    sop: 3,
  },
  {
    rawKey: 'avgClvBps',
    vi: { label: 'Lợi thế giá mua (CLV)', explain: 'Dương (>+20 bps) là mua rẻ hơn giá chốt thị trường; âm là mua đắt.' },
    en: { label: 'Entry Price Edge (CLV)', explain: 'Positive (>+20 bps) beats closing price; negative means overpaying.' },
    sop: 4,
  },
  {
    rawKey: 'EDGE_OR_BOOK_UNFILLABLE',
    vi: { label: 'Cơ hội tốt nhưng sổ lệnh mỏng', explain: 'Thấy chênh lệch giá nhưng sàn chưa đủ thanh khoản để khớp an toàn.' },
    en: { label: 'High Edge / Thin Orderbook', explain: 'Spread spotted, but venue depth was too thin for safe fill.' },
    sop: 4,
  },
  {
    rawKey: 'STAT_DRIFT',
    vi: { label: 'Chiến lược giảm hiệu quả thật', explain: 'Chỉ cảnh báo khi đủ >=30 lệnh độc lập và CI95 âm (chống overfit).' },
    en: { label: 'Verified Strategy Drift', explain: 'Only triggers with >=30 unique trades and negative 95% CI (anti-overfit).' },
    sop: 4,
  },
  {
    rawKey: 'unwindPct',
    vi: { label: 'Tỷ lệ hủy lệnh khẩn cấp', explain: 'Số lần phải đóng gấp do 1 chân không khớp (<=2% tốt; >5% nguy hiểm).' },
    en: { label: 'Emergency Unwind Rate', explain: 'Share of trades unwound due to missed hedge (<=2% good; >5% critical).' },
    sop: 3,
  },
  {
    rawKey: 'exportedAtMs',
    vi: { label: 'Độ mới dữ liệu máy M1', explain: 'Thời gian kể từ lần đồng bộ gần nhất (<15p xanh; >=60p cảnh báo).' },
    en: { label: 'M1 Node Sync Freshness', explain: 'Time since last fleet sync (<15m green; >=60m stale alert).' },
    sop: 1,
  },
]);

export const UI_STRINGS = Object.freeze({
  bi: {
    title: 'BẢNG ĐIỆN TỬ QUANTKIT (Command Board)',
    modePaper: 'PAPER $0 · AN TOÀN',
    modeLive: 'LIVE · TIỀN THẬT',
    statusSafe: 'AN TOÀN / SAFE',
    statusWarn: 'CHÚ Ý / WARN',
    statusCritical: 'KHẨN CẤP / CRIT',
    nodesLabel: 'Máy M1 (Nodes)',
    updatedLabel: 'Cập nhật (Time)',
    bannerOk: '[OK] HỆ THỐNG ỔN ĐỊNH (Fleet Healthy): Không có cảnh báo khẩn cấp — Không cần thao tác.',
    bannerActionHeader: '◆ CẦN XỬ LÝ NGAY (Exception-First):',
    notEnoughData: 'Chưa đủ mẫu (Low N)',
    breakerOpen: 'MỞ (OPEN)',
    breakerTripped: 'ĐÃ CẮT (TRIPPED)',
    sopBar: 'SOP NHANH: [1] Sáng 60s  [2] KHẨN CẤP/Cầu dao  [3] Cổng Live  [4] R&D Kongming  [5] Sao lưu (Backup)',
    ctrlBar: 'PHÍM: [0/p/h/c] Kit │ [v] Summary/Tactical/WarRoom │ [e] Tape │ [z] Zoom │ [Tab/i] Học │ [l] BI/VI/EN │ [s] Sync │ [?] │ [q]',
    helpTitle: 'TỪ ĐIỂN NON-QUANT SONG NGỮ (Bilingual Glossary — Bấm [ESC] hoặc [?] để đóng)',
    sopHint: 'PHÍM: [↑/↓] Chọn bước │ [Enter] Chạy bước │ [a] Chạy tự động (Auto) │ [l] Ngôn ngữ │ [ESC] Về bảng',
  },
  vi: {
    title: 'BẢNG ĐIỆN TỬ QUANTKIT',
    modePaper: 'PAPER $0 · AN TOÀN',
    modeLive: 'LIVE · TIỀN THẬT',
    statusSafe: 'AN TOÀN',
    statusWarn: 'CHÚ Ý',
    statusCritical: 'KHẨN CẤP',
    nodesLabel: 'Máy M1',
    updatedLabel: 'Cập nhật',
    bannerOk: '[OK] HỆ THỐNG ỔN ĐỊNH: Không có cảnh báo khẩn cấp. Không cần thao tác.',
    bannerActionHeader: '◆ CẦN XỬ LÝ NGAY:',
    notEnoughData: 'Chưa đủ mẫu',
    breakerOpen: 'MỞ (BÌNH THƯỜNG)',
    breakerTripped: 'ĐÃ CẮT CẦU DAO',
    sopBar: 'SOP NHANH: [1] Sáng 60s  [2] KHẨN CẤP/Cầu dao  [3] Điều kiện Live  [4] R&D Kongming  [5] Sao lưu',
    ctrlBar: 'PHÍM: [0/p/h/c] Kit │ [v] Tóm tắt/Tactical/Binh Pháp │ [e] Tape │ [z] Zoom │ [Tab/i] Học │ [l] Ngôn ngữ │ [s] Sync │ [?] │ [q]',
    helpTitle: 'TỪ ĐIỂN GIẢI THÍCH CHO NON-QUANT (Bấm [ESC] hoặc [?] để đóng)',
    sopHint: 'PHÍM: [↑/↓] Chọn bước │ [Enter] Chạy bước │ [a] Chạy tự động │ [ESC] Quay lại',
  },
  en: {
    title: 'QUANTKIT COMMAND BOARD',
    modePaper: 'PAPER $0 · SAFE',
    modeLive: 'LIVE · REAL CAPITAL',
    statusSafe: 'SAFE',
    statusWarn: 'ATTENTION',
    statusCritical: 'CRITICAL',
    nodesLabel: 'Nodes',
    updatedLabel: 'Updated',
    bannerOk: '[OK] FLEET HEALTHY: No urgent exceptions. No operator action needed.',
    bannerActionHeader: '◆ ACTION REQUIRED (Exception-First):',
    notEnoughData: 'Insufficient sample',
    breakerOpen: 'OPEN (NORMAL)',
    breakerTripped: 'TRIPPED (HALTED)',
    sopBar: 'QUICK SOPs: [1] Morning 60s  [2] EMERGENCY/Breaker  [3] Live Gate  [4] R&D Kongming  [5] Backup',
    ctrlBar: 'KEYS: [0/p/h/c] Kit │ [v] Summary/Tactical/WarRoom │ [e] Tape │ [z] Zoom │ [Tab/i] Study │ [l] BI/VI/EN │ [s] Sync │ [?] │ [q]',
    helpTitle: 'NON-QUANT GLOSSARY (Press [ESC] or [?] to close)',
    sopHint: 'KEYS: [↑/↓] Select step │ [Enter] Run step │ [a] Auto-run safe steps │ [ESC] Back',
  },
});

export function normalizeLang(lang) {
  if (lang === 'en' || lang === 'vi' || lang === 'bi') return lang;
  return 'bi';
}

export function t(lang, key) {
  const norm = normalizeLang(lang);
  return UI_STRINGS[norm][key] || UI_STRINGS.bi[key] || key;
}

export function formatProgressBar(current, target, width = 10, { warnAtRatio = null } = {}) {
  const safeTarget = Math.max(1, Number(target) || 1);
  const ratio = Math.max(0, Math.min(1, (Number(current) || 0) / safeTarget));
  const filled = Math.round(ratio * width);
  const barColor = warnAtRatio !== null
    ? (ratio >= 1 ? C.red : ratio >= warnAtRatio ? C.yellow : C.green)
    : (ratio >= 1 ? C.green : C.cyan);
  return `[${barColor}${'█'.repeat(filled)}${C.dim}${'░'.repeat(width - filled)}${C.reset}]`;
}

export function formatBrierHuman(brier, resolvedN, lang = 'bi') {
  const n = Number(resolvedN) || 0;
  const norm = normalizeLang(lang);
  if (brier === null || brier === undefined || !Number.isFinite(Number(brier)) || n < 30) {
    if (norm === 'en') return `Insufficient sample (${n}/30 trades)`;
    if (norm === 'vi') return `Chưa đủ mẫu (${n}/30 lệnh, cần >=30)`;
    return `Chưa đủ mẫu (${n}/30 · Brier >=30)`;
  }
  const v = Number(brier);
  if (v < 0.2) return norm === 'en' ? `Good (${v.toFixed(3)})` : norm === 'vi' ? `Tốt (${v.toFixed(3)})` : `Tốt / Good (${v.toFixed(3)})`;
  if (v <= 0.25) return norm === 'en' ? `Watch (${v.toFixed(3)})` : norm === 'vi' ? `Theo dõi (${v.toFixed(3)})` : `Theo dõi / Watch (${v.toFixed(3)})`;
  return norm === 'en' ? `Poor (${v.toFixed(3)})` : norm === 'vi' ? `Kém (${v.toFixed(3)})` : `Kém / Poor (${v.toFixed(3)})`;
}

export function formatSyncAge(exportedAtMs, nowMs = Date.now(), lang = 'bi') {
  const norm = normalizeLang(lang);
  if (!exportedAtMs || !Number.isFinite(Number(exportedAtMs))) {
    return { level: 'CRITICAL', text: norm === 'en' ? 'never synced' : 'chưa đồng bộ' };
  }
  const mins = Math.max(0, Math.floor((nowMs - Number(exportedAtMs)) / 60_000));
  const level = mins >= 60 ? 'CRITICAL' : mins >= 15 ? 'WARN' : 'SAFE';
  const text = norm === 'en' ? `${mins}m ago` : `${mins} phút trước`;
  return { level, text, mins };
}

export function evaluateFleetStatus(state, lang = 'bi') {
  const isEn = normalizeLang(lang) === 'en';
  const exceptions = [];

  if (state.killAllActive) {
    exceptions.push({
      level: 'CRITICAL',
      sop: 2,
      text: isEn
        ? 'Master Breaker KILL_ALL.flag is ACTIVE — all bots halted across fleet.'
        : 'Cầu dao tổng KILL_ALL.flag ĐANG BẬT (ACTIVE) — mọi bot đã dừng mở lệnh.',
      action: isEn ? 'Press [2] to inspect reason before running revive-all.' : 'Bấm [2] để kiểm tra nguyên nhân trước khi mở lại cầu dao (Revive).',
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
        : `Có ${p0Bugs.length} lỗi hệ thống P0 (${first.kit}/${first.nodeId}: ${first.eventType}). ${state.isLive ? 'RỦI RO TIỀN THẬT!' : 'Không mất tiền thật (PAPER $0).'}`,
      action: isEn ? 'Press [4] to inspect P0 details or [1] for Morning Check.' : 'Bấm [4] xem chi tiết lỗi P0 (R&D Dossier) hoặc [1] chạy Kiểm tra sáng 60s.',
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
        : `Máy M1 bị trễ đồng bộ (>60 phút / Stale): ${names}.`,
      action: isEn ? 'Press [s] to sync fleet or [1] to run Morning Check.' : 'Bấm [s] đồng bộ lại 2 máy hoặc [1] chạy Kiểm tra sáng 60s.',
    });
  }

  const drift = Array.isArray(state.dossier?.statDriftClusters) ? state.dossier.statDriftClusters : [];
  if (drift.length > 0) {
    exceptions.push({
      level: 'WARN',
      sop: 4,
      text: isEn
        ? `${drift.length} verified strategy drift cluster(s) (N>=30, CI95<0).`
        : `${drift.length} chiến lược giảm hiệu quả thật sự (Verified Drift: N>=30, CI95<0).`,
      action: isEn ? 'Press [4] to review Kongming R&D digest.' : 'Bấm [4] để xem hồ sơ R&D Kongming.',
    });
  }

  let overallLevel = 'SAFE';
  if (exceptions.some((e) => e.level === 'CRITICAL')) overallLevel = 'CRITICAL';
  else if (exceptions.length > 0) overallLevel = 'WARN';

  return { overallLevel, exceptions };
}
