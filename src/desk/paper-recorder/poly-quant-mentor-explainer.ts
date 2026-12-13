/**
 * poly-quant-mentor-explainer.ts — Deterministic Vietnamese Quant Mentor (< 195 LOC).
 *
 * Pure, zero-LLM, zero-network presenter translating live PolyKit numbers & VETO codes into
 * the 5 Quant Pillars so the Founder learns directly from live paper trading without LLM bloat.
 */

import { computeWarPosture } from './poly-binh-phap-engine';
import {
  evaluateHarvestCandidates,
  type OpenTradeHarvestInput,
} from './poly-harvest-and-shadow-weapons';

export interface MentorScorecardInput {
  total: number;
  open: number;
  closed: number;
  winRate: number;
  dailyRealizedPnl: number;
  totalRealizedPnl: number;
  brierScore: number | null;
  scoredCount: number;
  totalOpenExposureUsd: number;
}

export interface MentorHandoffInput {
  updatedAt?: string;
  sessionSeq?: number;
  lastMode?: string;
  lastSummary?: string;
  firstSafeStep?: string;
  consecutiveZeroTradeTurns?: number;
}

export interface MentorOpenTradeRow extends OpenTradeHarvestInput {
  clv_bps?: number | null;
  theme?: string | null;
}

export interface QuantMentorInput {
  scorecard: MentorScorecardInput;
  openTrades: readonly MentorOpenTradeRow[];
  handoff?: MentorHandoffInput | null;
}

const finiteOr = (v: unknown, fb: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? v : fb;

// Fail-closed seq label: NaN/Infinity/non-number sessionSeq must never leak into output (BUG-A/BUG-B).
const seqLabel = (v: unknown): string =>
  typeof v === 'number' && Number.isFinite(v) ? String(v) : '?';

const CODE_GLOSSARY: ReadonlyArray<[RegExp, string, string]> = [
  [/AN_BINH/i, 'AN_BINH', 'Khóa $0 vốn active mới do lỗ ngày chạm sàn (-$50); chỉ chốt lời/cắt lỗ vị thế cũ & bắn shadow $0-risk.'],
  [/TUYET_DIA/i, 'TUYET_DIA', 'Địa hình chết (rủi ro UMA/tranh chấp cao hoặc thanh khoản kiệt) — bắt buộc bỏ qua, không giao dịch.'],
  [/QUAI_DIA/i, 'QUAI_DIA', 'Địa hình quái (spread quá rộng hoặc thiếu depth) — dễ bị trượt giá nặng khi vào/ra.'],
  [/INTRADAY_CANDLE_TOUCH/i, 'INTRADAY_CANDLE_TOUCH', 'Kèo chạm râu nến trong ngày — dễ bị quét ảo & sai lệch nguồn chốt giá giữa sàn.'],
  [/TIMEZONE_CUTOFF/i, 'TIMEZONE_CUTOFF', 'Giờ chốt sổ (UTC/ET) dễ gây hiểu nhầm ngày tất toán — bẫy kinh điển trên prediction markets.'],
  [/SUBJECTIVE_WORDING/i, 'SUBJECTIVE_WORDING', 'Câu chữ định nghĩa mơ hồ, phụ thuộc bỏ phiếu UMA chủ quan thay vì dữ liệu vật lý.'],
  [/IMMINENT_EXPIRY/i, 'IMMINENT_EXPIRY', 'Sắp hết hạn (<24h) — rủi ro gamma/tin sốc cao, dễ bị adverse selection đớp lệnh.'],
  [/L4_ZERO_STREAK/i, 'L4_ZERO_STREAK', 'Chuỗi nhiều lượt không vào lệnh — nhắc bắn 1 lệnh shadow ($0 rủi ro) để tiếp tục gom dữ liệu học.'],
  [/P3_TAIL_RISK_STAKE_CAP/i, 'P3_TAIL_RISK_STAKE_CAP', 'Trần $17.50 cho kèo đuôi (<0.25 hoặc >0.85) nhằm tránh cháy tài khoản vì favorite-longshot bias.'],
];

export function decodeSignalGlossaries(text: string): Array<{ code: string; meaning: string }> {
  const src = String(text || '');
  const found: Array<{ code: string; meaning: string }> = [];
  for (const [rx, code, meaning] of CODE_GLOSSARY) {
    if (rx.test(src)) found.push({ code, meaning });
  }
  return found;
}

function explainPostureVi(mode: string, dailyPnl: number): string {
  if (mode === 'AN_BINH') {
    return `AN_BINH (lỗ ngày $${dailyPnl.toFixed(2)}) -> Khóa $0 vốn active để bảo toàn gốc; chờ chốt lời/ngày mới.`;
  }
  if (mode === 'PHONG_NGU') {
    return `PHONG_NGU (lỗ ngày $${dailyPnl.toFixed(2)}) -> Giảm size <=$15, chỉ đánh edge >=8% & UMA thấp.`;
  }
  if (mode === 'TONG_CONG') {
    return `TONG_CONG (lãi ngày +$${dailyPnl.toFixed(2)}) -> Được phép nâng trần size <=$50 khi đủ edge >=5%.`;
  }
  return `CHINH_CHIEN (lỗ/lãi ngày $${dailyPnl.toFixed(2)}) -> Quy mô chuẩn <=$40, yêu cầu edge >=5% & conf >=0.60.`;
}

function resolveMentorState(input: QuantMentorInput) {
  const sc = input.scorecard;
  const ho = input.handoff ?? {};
  // Fail-closed: non-finite dailyRealizedPnl defaults to -50 (AN_BINH freeze)
  const dailyPnl = finiteOr(sc.dailyRealizedPnl, -50);
  const closed = Math.max(0, Math.round(finiteOr(sc.closed, 0)));
  const open = Math.max(0, Math.round(finiteOr(sc.open, 0)));
  const brier = sc.brierScore !== null && Number.isFinite(sc.brierScore) ? sc.brierScore : null;
  const openMtm = input.openTrades.reduce((acc, t) => acc + finiteOr(t.mtm_pnl, 0), 0);
  const posture = computeWarPosture({ dailyRealizedPnl: dailyPnl, openMtmPnl: openMtm, brierScore: brier });
  const harvests = evaluateHarvestCandidates(input.openTrades);
  const streak = Math.max(0, Math.round(finiteOr(ho.consecutiveZeroTradeTurns, 0)));
  return { sc, ho, dailyPnl, closed, open, brier, openMtm, posture, harvests, streak };
}

/**
 * Compact 5-line Vietnamese Quant Mentor block appended to `poly-ledger scorecard` (zero LLM tokens).
 */
export function formatCompactQuantMentorLines(input: QuantMentorInput): string[] {
  const { sc, ho, dailyPnl, closed, open, brier, openMtm, posture, harvests, streak } = resolveMentorState(input);
  const gloss = decodeSignalGlossaries(`${posture.mode} ${ho.lastSummary || ''}`);

  // Win% only when a real sample exists AND winRate is a valid fraction in [0,1] (BUG-C: 5 -> 500% leak).
  const winOk =
    closed > 0 && Number.isFinite(sc.winRate) && sc.winRate >= 0 && sc.winRate <= 1;
  const winStr = winOk ? `${(sc.winRate * 100).toFixed(1)}%` : 'n/a';
  const brierStr = brier !== null ? brier.toFixed(3) : 'n/a';
  const sampleNote =
    closed < 30
      ? `Mẫu ${closed}/30 CHƯA đủ ý nghĩa thống kê — chưa kết luận vội.`
      : closed < 150
        ? `Mẫu ${closed}/150 (đạt sơ bộ, cần thêm để đạt chuẩn quỹ).`
        : `Mẫu ${closed} đủ chuẩn kiểm chứng OOS.`;
  const microNote =
    gloss.length > 0
      ? `Vừa kích hoạt [${gloss.slice(0, 2).map((g) => g.code).join(', ')}] -> Chặn bẫy định nghĩa/rủi ro.`
      : 'Ưu tiên Maker 0% phí + chặn bẫy UMA/Longshot (<0.25).';
  const expNote =
    harvests.length > 0
      ? `${harvests.length} kèo đạt [HARVEST_NOW] (${harvests[0].tradeId} +$${harvests[0].mtmPnlUsd.toFixed(2)}) -> Nên chốt lời sớm.`
      : `${open} lệnh mở (MTM ${openMtm >= 0 ? '+' : ''}$${openMtm.toFixed(2)}) -> Giữ theo dõi CLV & biên edge còn lại.`;

  return [
    `--- GÓC QUANT MENTOR (5 Trụ Cột | Seq #${seqLabel(ho.sessionSeq)}) ---`,
    `1. Xác suất & EV : Closed=${closed} (Win=${winStr}, Brier=${brierStr}) | ${sampleNote}`,
    `2. Vi mô sổ lệnh : ${microNote}`,
    `3. Chống Overfit : Tiến độ mẫu ${closed}/30 (quỹ 150) | zeroStreak=${streak}${streak >= 5 ? ' -> Nên bắn 1 shadow $0-risk.' : '.'}`,
    `4. Quản trị vốn  : ${explainPostureVi(posture.mode, dailyPnl)}`,
    `5. Thực nghiệm   : ${expNote}`,
  ];
}

/**
 * Detailed Vietnamese Quant Mentor dashboard for `poly-ledger mentor [--watch]`.
 */
export function formatDetailedQuantMentorReport(input: QuantMentorInput): string {
  const { ho, posture, harvests } = resolveMentorState(input);
  const harvestMap = new Map(harvests.map((h) => [h.tradeId, h]));
  const gloss = decodeSignalGlossaries(`${posture.mode} ${ho.lastSummary || ''}`);

  const lines: string[] = [
    '======================================================================',
    `  GOC QUANT MENTOR (REALTIME) — Seq #${seqLabel(ho.sessionSeq)} | Mode=${ho.lastMode ?? 'n/a'} | ${ho.updatedAt ?? 'live'}`,
    '======================================================================',
    ...formatCompactQuantMentorLines(input).slice(1),
  ];
  if (ho.lastSummary) {
    lines.push('', '-- DIEN BIEN PHIEN GAN NHAT CUA QWEN-POLY --', `  * ${ho.lastSummary}`);
    if (ho.firstSafeStep) lines.push(`  * Buoc ke tiep: ${ho.firstSafeStep}`);
  }
  lines.push('', `-- PHAN TICH VI THE DANG MO (${input.openTrades.length}) --`);

  if (input.openTrades.length === 0) {
    lines.push('  (Chua co vi the mo nao trong so paper-trades.db)');
  } else {
    for (const t of input.openTrades.slice(0, 12)) {
      const entryStr = Number.isFinite(t.entry_price) ? t.entry_price.toFixed(3) : 'n/a';
      const mtmPnl = finiteOr(t.mtm_pnl, 0);
      const clv = t.clv_bps != null && Number.isFinite(t.clv_bps) ? t.clv_bps : null;
      const clvExplain =
        clv === null
          ? 'CLV=n/a'
          : clv >= 50
            ? `CLV=+${clv}bps (tot: vao re hon gia hien tai)`
            : clv <= -50
              ? `CLV=${clv}bps (xau: gia di nguoc chieu)`
              : `CLV=${clv >= 0 ? '+' : ''}${clv}bps (trung tinh)`;
      const h = harvestMap.get(t.id);
      const tag = h ? ` [HARVEST_NOW: ${h.reason}]` : '';
      lines.push(
        `  - ${t.id} ${t.side}@${entryStr} | MTM=${mtmPnl >= 0 ? '+' : ''}$${mtmPnl.toFixed(2)} | ${clvExplain}${tag}`,
      );
    }
  }

  if (gloss.length > 0) {
    lines.push('', '-- GIAI MA MA CANH BAO PHIEN GAN NHAT --');
    for (const g of gloss) lines.push(`  * ${g.code}: ${g.meaning}`);
  }

  lines.push(
    '',
    '-- GOI Y HOC NHANH HOM NAY --',
    '  * CLV (Closing Line Value): Duong nghia la ban mua duoc gia tot hon thi truong ve sau — chi bao som hon Win-Rate.',
    '  * Brier Score (<0.20 tot, <0.12 sac): Do do chinh xac xac suat du bao; tranh mua keo <0.25 kieu ve so.',
  );
  return lines.join('\n') + '\n';
}
