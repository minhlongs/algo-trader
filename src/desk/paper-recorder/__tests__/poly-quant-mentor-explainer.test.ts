import { describe, expect, it } from 'vitest';
import {
  decodeSignalGlossaries,
  formatCompactQuantMentorLines,
  formatDetailedQuantMentorReport,
} from '../poly-quant-mentor-explainer';
import { renderBloombergQuantTerminal } from '../poly-quant-mentor-tui';

describe('poly-quant-mentor-explainer', () => {
  const sampleScorecard = {
    total: 20,
    open: 6,
    closed: 8,
    winRate: 0.25,
    dailyRealizedPnl: -67.94,
    totalRealizedPnl: -67.94,
    brierScore: null,
    scoredCount: 0,
    totalOpenExposureUsd: 162,
  };

  const sampleOpenTrades = [
    { id: 'kex20', side: 'YES', mode: 'active', entry_price: 0.35, mtm_price: 0.53, mtm_pnl: 4.22, est_prob: 0.55, clv_bps: 180 },
    { id: 'emvil', side: 'NO', mode: 'active', entry_price: 0.84, mtm_price: 0.78, mtm_pnl: -4.73, est_prob: 0.1, clv_bps: -120 },
  ];

  it('renders exactly 5 Quant Pillar lines in compact mode with AN_BINH and HARVEST_NOW explanations', () => {
    const lines = formatCompactQuantMentorLines({
      scorecard: sampleScorecard,
      openTrades: sampleOpenTrades,
      handoff: {
        sessionSeq: 479,
        lastMode: 'deep-tournament',
        lastSummary: 'AN_BINH VETO TUYET_DIA (INTRADAY_CANDLE_TOUCH/TIMEZONE_CUTOFF)',
        consecutiveZeroTradeTurns: 31,
      },
    });

    expect(lines).toHaveLength(6); // header + 5 pillars
    expect(lines[1]).toContain('1. Xác suất & EV');
    expect(lines[1]).toContain('Mẫu 8/30');
    expect(lines[2]).toContain('2. Vi mô sổ lệnh');
    expect(lines[2]).toContain('TUYET_DIA');
    expect(lines[3]).toContain('zeroStreak=31');
    expect(lines[4]).toContain('AN_BINH');
    expect(lines[5]).toContain('[HARVEST_NOW]');
  });

  it('decodes VETO/risk glossaries and renders detailed Vietnamese mentor report with CLV interpretation', () => {
    const gloss = decodeSignalGlossaries('VETO TUYET_DIA INTRADAY_CANDLE_TOUCH TIMEZONE_CUTOFF L4_ZERO_STREAK');
    expect(gloss.map((g) => g.code)).toEqual([
      'TUYET_DIA',
      'INTRADAY_CANDLE_TOUCH',
      'TIMEZONE_CUTOFF',
      'L4_ZERO_STREAK',
    ]);

    const report = formatDetailedQuantMentorReport({
      scorecard: sampleScorecard,
      openTrades: sampleOpenTrades,
      handoff: {
        sessionSeq: 479,
        lastMode: 'watch',
        lastSummary: 'VETO TUYET_DIA INTRADAY_CANDLE_TOUCH',
        consecutiveZeroTradeTurns: 12,
      },
    });

    expect(report).toContain('GOC QUANT MENTOR (REALTIME)');
    expect(report).toContain('DIEN BIEN PHIEN GAN NHAT CUA QWEN-POLY');
    expect(report).toContain('kex20 YES@0.350');
    expect(report).toContain('CLV=+180bps (tot: vao re hon gia hien tai)');
    expect(report).toContain('CLV=-120bps (xau: gia di nguoc chieu)');
    expect(report).toContain('[HARVEST_NOW:');
    expect(report).toContain('INTRADAY_CANDLE_TOUCH:');
  });

  it('fails closed on NaN/null inputs and respects brierScore gate for TONG_CONG', () => {
    const nanLines = formatCompactQuantMentorLines({
      scorecard: {
        total: 0,
        open: Number.NaN,
        closed: Number.NaN,
        winRate: Number.NaN,
        dailyRealizedPnl: Number.NaN,
        totalRealizedPnl: Number.NaN,
        brierScore: Number.NaN,
        scoredCount: 0,
        totalOpenExposureUsd: 0,
      },
      openTrades: [],
      handoff: null,
    });
    expect(nanLines[1]).toContain('Mẫu 0/30');
    expect(nanLines[1]).toContain('Win=n/a');
    expect(nanLines[4]).toContain('AN_BINH'); // NaN dailyRealizedPnl fails closed to AN_BINH

    // High daily PnL (+20) with poor Brier (0.25 > 0.18) must NOT display TONG_CONG
    const brierLines = formatCompactQuantMentorLines({
      scorecard: {
        ...sampleScorecard,
        dailyRealizedPnl: 20,
        brierScore: 0.25,
      },
      openTrades: [],
      handoff: null,
    });
    expect(brierLines[4]).toContain('CHINH_CHIEN');

    const emptyReport = formatDetailedQuantMentorReport({
      scorecard: { ...sampleScorecard, dailyRealizedPnl: -46 },
      openTrades: [{ id: 't1', side: 'YES', entry_price: Number.NaN, mtm_pnl: null, clv_bps: null }],
      handoff: null,
    });
    expect(emptyReport).toContain('t1 YES@n/a');
    expect(emptyReport).toContain('AN_BINH:');
  });

  it('renders Bloomberg Quant Terminal TUI with aligned box borders, ANSI colors, CLV bars, and clean narrow wrapping', () => {
    const ansiOut = renderBloombergQuantTerminal(
      {
        scorecard: sampleScorecard,
        openTrades: sampleOpenTrades,
        handoff: {
          sessionSeq: 523,
          lastMode: 'deep-tournament',
          lastSummary: 'AN_BINH VETO TIMEZONE_CUTOFF on Elon tweets market',
          firstSafeStep: 'Run poly-ledger watch --timeout 35 --top 2',
          consecutiveZeroTradeTurns: 43,
        },
      },
      { columns: 88, color: true, tickIndex: 0 },
    );
    expect(ansiOut).toContain('POLYKIT <GO>');
    expect(ansiOut).toContain('\x1b[38;5;214m'); // Bloomberg Amber
    expect(ansiOut).toContain('● LIVE');
    expect(ansiOut).toContain('43 [SHADOW]');
    expect(ansiOut).toContain('HARVEST');
    expect(ansiOut).toContain('█');

    const ansiStrip = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');
    for (const rawLine of ansiOut.trim().split('\n')) {
      const clean = rawLine.replace(ansiStrip, '');
      if (clean.startsWith('│') || clean.startsWith('┌') || clean.startsWith('├') || clean.startsWith('└')) {
        expect(clean.length).toBe(88);
      }
    }

    // NaN columns & NaN fields must fail closed cleanly with valid box borders
    const nanTui = renderBloombergQuantTerminal(
      {
        scorecard: { ...sampleScorecard, dailyRealizedPnl: Number.NaN, closed: Number.NaN },
        openTrades: [{ id: 'x1', side: 'YES', entry_price: Number.NaN, mtm_pnl: Number.NaN, clv_bps: Number.NaN }],
        handoff: null,
      },
      { columns: Number.NaN, color: false },
    );
    expect(nanTui).toContain('[AN_BINH]');
    expect(nanTui).toContain('┌' + '─'.repeat(82) + '┐');

    // Narrow 74-col color mode: header must keep amber pill + LIVE timestamp intact and footer <= 74 chars
    const narrowColor = renderBloombergQuantTerminal(
      {
        scorecard: sampleScorecard,
        openTrades: [],
        handoff: { sessionSeq: 529, lastMode: 'watch' },
      },
      { columns: 74, color: true, tickIndex: 0, now: new Date('2026-12-11T23:18:22') },
    );
    const narrowLines = narrowColor.trim().split('\n');
    expect(narrowLines[1]).toContain('\x1b[48;5;214;38;5;16;1m POLYKIT <GO> \x1b[0m');
    expect(narrowLines[1]).toContain('23:18:22');
    expect(narrowLines[narrowLines.length - 1].replace(ansiStrip, '').length).toBeLessThanOrEqual(74);

    // Narrow non-color mode: every box border line must fit <= 68 visible chars
    const narrowPlain = renderBloombergQuantTerminal(
      { scorecard: sampleScorecard, openTrades: [], handoff: null },
      { columns: 68, color: false, tickIndex: 1 },
    );
    expect(narrowPlain).toContain('○ LIVE');
    for (const line of narrowPlain.trim().split('\n')) {
      if (line.startsWith('│') || line.startsWith('┌') || line.startsWith('├') || line.startsWith('└')) {
        expect(line.length).toBeLessThanOrEqual(68);
      }
    }
  });
});
