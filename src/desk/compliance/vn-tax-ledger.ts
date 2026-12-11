/**
 * Vietnam Personal Income Tax (0.1% / 10 bps per transfer) Ledger & Net-Edge Model.
 *
 * Models Circular 32/2026/TT-BTC and 41/2026/TT-BTC transfer taxation so client
 * backtests and handover packs report true after-tax, after-fee net edge.
 */

export const VN_CRYPTO_TRANSFER_TAX_RATE = 0.001; // 0.1% = 10 bps
export const VN_CRYPTO_TRANSFER_TAX_BPS = 10;

export type TaxWithholdingSource = 'DOMESTIC_CASP_WITHHELD' | 'SELF_DECLARED_ETAX' | 'PAPER_SIMULATION';

export interface VnTaxableTradeInput {
  readonly tradeId: string;
  readonly timestampIso: string;
  readonly pair: string;
  readonly venue: string;
  readonly side: 'BUY' | 'SELL';
  /** Gross transfer / disposal value (VND or USD equivalent). */
  readonly notionalValue: number;
  /** Exchange trading fee in same currency unit as notionalValue. */
  readonly exchangeFee: number;
  /** Realized gross spread/trade PnL before fees and tax (same currency unit). */
  readonly grossPnl: number;
  readonly withholdingSource?: TaxWithholdingSource;
}

export interface VnTaxLedgerRow extends VnTaxableTradeInput {
  readonly withholdingSource: TaxWithholdingSource;
  readonly pitTax01Pct: number;
  readonly taxBpsApplied: number;
  readonly netPnlAfterFee: number;
  readonly netPnlAfterTax: number;
}

export interface VnTaxLedgerSummary {
  readonly tradeCount: number;
  readonly taxableTransferCount: number;
  readonly totalTaxableNotional: number;
  readonly totalPitTax01Pct: number;
  readonly totalExchangeFees: number;
  readonly totalGrossPnl: number;
  readonly totalNetPnlAfterFee: number;
  readonly totalNetPnlAfterTax: number;
  readonly taxTurnedPositiveEdgeNegative: boolean;
}

const FLOAT_BREAKEVEN_EPSILON = 1e-9;

function assertFiniteNonNegative(value: number, label: string): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${label} must be a finite non-negative number`);
  }
  return Object.is(value, -0) ? 0 : value;
}

function escapeCsvCell(raw: string): string {
  const sanitized = /^(?:[\s\t\r\n]*[=+\-@]|[\t\r\n])/.test(raw) ? `'${raw}` : raw;
  if (/[",\n\r]/.test(sanitized)) {
    return `"${sanitized.replace(/"/g, '""')}"`;
  }
  return sanitized;
}

/**
 * Under Circular 32/2026/TT-BTC, the 0.1% transfer PIT applies on the transfer/sale value.
 * Callers can inspect SELL events (or both legs if transferring assets) deterministically.
 */
export function computeVnTransferTaxRow(input: VnTaxableTradeInput): VnTaxLedgerRow {
  if (input.side !== 'BUY' && input.side !== 'SELL') {
    throw new RangeError(`side must be BUY or SELL, received ${String(input.side)}`);
  }
  const notionalValue = assertFiniteNonNegative(input.notionalValue, 'notionalValue');
  const exchangeFee = assertFiniteNonNegative(input.exchangeFee, 'exchangeFee');
  if (!Number.isFinite(input.grossPnl)) {
    throw new RangeError('grossPnl must be finite');
  }
  const grossPnl = Object.is(input.grossPnl, -0) ? 0 : input.grossPnl;

  const taxApplies = input.side === 'SELL';
  const pitTax01Pct = taxApplies ? notionalValue * VN_CRYPTO_TRANSFER_TAX_RATE : 0;
  const netPnlAfterFee = grossPnl - exchangeFee;
  const netPnlAfterTax = netPnlAfterFee - pitTax01Pct;

  return {
    ...input,
    notionalValue,
    exchangeFee,
    grossPnl,
    withholdingSource: input.withholdingSource ?? 'PAPER_SIMULATION',
    pitTax01Pct,
    taxBpsApplied: taxApplies ? VN_CRYPTO_TRANSFER_TAX_BPS : 0,
    netPnlAfterFee,
    netPnlAfterTax,
  };
}

export function summarizeVnTaxLedger(trades: readonly VnTaxableTradeInput[]): {
  readonly rows: readonly VnTaxLedgerRow[];
  readonly summary: VnTaxLedgerSummary;
} {
  const rows = trades.map(computeVnTransferTaxRow);

  let taxableTransferCount = 0;
  let totalTaxableNotional = 0;
  let totalPitTax01Pct = 0;
  let totalExchangeFees = 0;
  let totalGrossPnl = 0;
  let totalNetPnlAfterFee = 0;
  let totalNetPnlAfterTax = 0;

  for (const row of rows) {
    if (row.pitTax01Pct > 0) {
      taxableTransferCount += 1;
      totalTaxableNotional += row.notionalValue;
    }
    totalPitTax01Pct += row.pitTax01Pct;
    totalExchangeFees += row.exchangeFee;
    totalGrossPnl += row.grossPnl;
    totalNetPnlAfterFee += row.netPnlAfterFee;
    totalNetPnlAfterTax += row.netPnlAfterTax;
  }

  return {
    rows,
    summary: {
      tradeCount: rows.length,
      taxableTransferCount,
      totalTaxableNotional,
      totalPitTax01Pct,
      totalExchangeFees,
      totalGrossPnl,
      totalNetPnlAfterFee,
      totalNetPnlAfterTax,
      taxTurnedPositiveEdgeNegative:
        totalNetPnlAfterFee > FLOAT_BREAKEVEN_EPSILON &&
        totalNetPnlAfterTax <= FLOAT_BREAKEVEN_EPSILON,
    },
  };
}

function formatDecimal6(value: number): string {
  const clean = Math.abs(value) < 1e-12 ? 0 : value;
  return clean.toFixed(6);
}

export function formatVnTaxLedgerCsv(rows: readonly VnTaxLedgerRow[]): string {
  const header = [
    'tradeId',
    'timestampIso',
    'pair',
    'venue',
    'side',
    'notionalValue',
    'taxBpsApplied',
    'pitTax01Pct',
    'exchangeFee',
    'grossPnl',
    'netPnlAfterFee',
    'netPnlAfterTax',
    'withholdingSource',
  ].join(',');

  const lines = rows.map((r) =>
    [
      escapeCsvCell(r.tradeId),
      escapeCsvCell(r.timestampIso),
      escapeCsvCell(r.pair),
      escapeCsvCell(r.venue),
      escapeCsvCell(r.side),
      formatDecimal6(r.notionalValue),
      String(r.taxBpsApplied),
      formatDecimal6(r.pitTax01Pct),
      formatDecimal6(r.exchangeFee),
      formatDecimal6(r.grossPnl),
      formatDecimal6(r.netPnlAfterFee),
      formatDecimal6(r.netPnlAfterTax),
      escapeCsvCell(r.withholdingSource),
    ].join(','),
  );

  return `${header}\n${lines.join('\n')}${lines.length > 0 ? '\n' : ''}`;
}
