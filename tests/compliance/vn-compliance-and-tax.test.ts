import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  VN_CRYPTO_TRANSFER_TAX_BPS,
  VN_CRYPTO_TRANSFER_TAX_RATE,
  computeVnTransferTaxRow,
  evaluateVnClientHandoverCompliance,
  formatVnTaxLedgerCsv,
  summarizeVnTaxLedger,
} from '../../src/desk/compliance';
import { createCashclawProgram } from '../../src/desk/cli/cashclaw-cli';
import { readDotEnvLiveFlags } from '../../src/desk/cli/compliance-handover-commands';

describe('VN Compliance Guard & Circular 32/2026 Tax Ledger', () => {
  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it('clears clean software-only non-custodial handover when live env flags are false', () => {
    const report = evaluateVnClientHandoverCompliance({
      deliveryMode: 'SOFTWARE_ONLY_SANDBOX',
      clientResidency: 'VN',
      targetVenues: ['OFFLINE_SYNTHETIC'],
      envLiveTradingEnabled: 'false',
      envQwenLiveEligible: 'false',
    });

    expect(report.verdict).toBe('READY_FOR_SOFTWARE_ACCEPTANCE_SIGN_OFF');
    expect(report.safeToDeliverToClient).toBe(true);
    expect(report.effectiveLiveTradingEnabled).toBe(false);
    expect(report.findings.some((f) => f.severity === 'BLOCKER')).toBe(false);
  });

  it('blocks handover immediately when ROI / capital recovery is promised (Decree 284 Art. 7)', () => {
    const report = evaluateVnClientHandoverCompliance({
      deliveryMode: 'SOFTWARE_ONLY_SANDBOX',
      clientResidency: 'VN',
      profitOrRecoveryPromise: true,
      envLiveTradingEnabled: 'false',
      envQwenLiveEligible: 'false',
    });

    expect(report.verdict).toBe('BLOCKED');
    expect(report.safeToDeliverToClient).toBe(false);
    expect(report.findings.some((f) => f.code === 'DEC284_ART7_UNLICENSED_PROFIT_PROMISE')).toBe(true);
  });

  it('blocks managed bot or client custody delivery without domestic license', () => {
    const report = evaluateVnClientHandoverCompliance({
      deliveryMode: 'MANAGED_TRADING_BOT',
      clientResidency: 'VN',
      realMoneyCustodyOrSigning: true,
      envLiveTradingEnabled: 'false',
      envQwenLiveEligible: 'false',
    });

    expect(report.verdict).toBe('BLOCKED');
    expect(report.findings.some((f) => f.code === 'DEC284_ART7_UNLICENSED_MANAGED_SERVICE')).toBe(true);
  });

  it('blocks VN customer handover targeting POLYMARKET even in SOFTWARE_ONLY_SANDBOX per #POLY-G10.5', () => {
    const report = evaluateVnClientHandoverCompliance({
      deliveryMode: 'SOFTWARE_ONLY_SANDBOX',
      clientResidency: 'VN',
      targetVenues: ['POLYMARKET'],
      envLiveTradingEnabled: 'false',
      envQwenLiveEligible: 'false',
    });

    expect(report.verdict).toBe('BLOCKED');
    expect(report.safeToDeliverToClient).toBe(false);
    expect(report.findings.some((f) => f.code === 'VN_POLYMARKET_CUSTOMER_EXCLUDED')).toBe(true);
    expect(report.polymarketReport?.dimensions.CUSTOMER_ELIGIBILITY.status).toBe('INELIGIBLE');
  });

  it('blocks offshore CEX live execution post-6-month CASP transition (Decree 284 Art. 9.1)', () => {
    const report = evaluateVnClientHandoverCompliance({
      deliveryMode: 'LIVE_CRYPTO_EXECUTION',
      clientResidency: 'VN',
      targetVenues: ['OFFSHORE_CEX'],
      liveTradingEnabled: true,
      monthsSinceFirstLicensedVnCasp: 6,
      envLiveTradingEnabled: 'false',
      envQwenLiveEligible: 'false',
    });

    expect(report.verdict).toBe('BLOCKED');
    expect(report.findings.some((f) => f.code === 'DEC284_ART9_POST_TRANSITION_CEX_FINE')).toBe(true);
  });

  it('rejects negative or NaN monthsSinceFirstLicensedVnCasp fail-closed', () => {
    const neg = evaluateVnClientHandoverCompliance({
      deliveryMode: 'SOFTWARE_ONLY_SANDBOX',
      monthsSinceFirstLicensedVnCasp: -1,
      envLiveTradingEnabled: 'false',
      envQwenLiveEligible: 'false',
    });
    expect(neg.verdict).toBe('BLOCKED');
    expect(neg.findings.some((f) => f.code === 'INVALID_MONTHS_POST_CASP')).toBe(true);

    const nan = evaluateVnClientHandoverCompliance({
      deliveryMode: 'SOFTWARE_ONLY_SANDBOX',
      monthsSinceFirstLicensedVnCasp: Number.NaN,
      envLiveTradingEnabled: 'false',
      envQwenLiveEligible: 'false',
    });
    expect(nan.verdict).toBe('BLOCKED');
    expect(nan.findings.some((f) => f.code === 'INVALID_MONTHS_POST_CASP')).toBe(true);
  });

  it('fails closed on truthy variants and whitespace in live env flags and disk .env', () => {
    for (const truthy of ['true', ' true ', '1', 'YES', 'on']) {
      const r = evaluateVnClientHandoverCompliance({
        deliveryMode: 'SOFTWARE_ONLY_SANDBOX',
        envLiveTradingEnabled: truthy,
        envQwenLiveEligible: 'false',
      });
      expect(r.verdict).toBe('BLOCKED');
      expect(r.findings.some((f) => f.code === 'ENV_LIVE_FLAGS_ACTIVE')).toBe(true);
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'algo-env-check-'));
    try {
      fs.writeFileSync(path.join(tmpDir, '.env'), 'LIVE_TRADING_ENABLED=yes\nQWEN_LIVE_ELIGIBLE=false\n');
      const diskFlags = readDotEnvLiveFlags(tmpDir);
      expect(diskFlags.envLiveTradingEnabled).toBe('yes');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('computes 0.1% (10 bps) PIT cleanly, handles exact breakeven float precision, and blocks CSV formula variants', () => {
    expect(VN_CRYPTO_TRANSFER_TAX_RATE).toBe(0.001);
    expect(VN_CRYPTO_TRANSFER_TAX_BPS).toBe(10);

    // Exact breakeven: 2.55 - 1.55 - 1.00 can leave ~2.22e-16 IEEE-754 dust; epsilon handles it cleanly
    const exactZeroAfterTax = summarizeVnTaxLedger([
      {
        tradeId: ' =cmd()',
        timestampIso: '2026-12-11T12:00:00Z',
        pair: 'SOL/USDT',
        venue: '\n=HYPERLINK("x")',
        side: 'SELL',
        notionalValue: 1000,
        exchangeFee: 1.55,
        grossPnl: 2.55,
        withholdingSource: 'SELF_DECLARED_ETAX',
      },
    ]);

    expect(exactZeroAfterTax.summary.totalPitTax01Pct).toBeCloseTo(1.0, 6);
    expect(exactZeroAfterTax.summary.taxTurnedPositiveEdgeNegative).toBe(true);

    const csv = formatVnTaxLedgerCsv(exactZeroAfterTax.rows);
    expect(csv).toContain(`' =cmd(),`);
    expect(csv).toContain(`"'\n=HYPERLINK(""x"")"`);
    expect(csv).toContain(',0.000000,SELF_DECLARED_ETAX');

    expect(() =>
      computeVnTransferTaxRow({
        tradeId: 'bad-side',
        timestampIso: '2026-12-11T12:00:00Z',
        pair: 'SOL/USDT',
        venue: 'BITGET',
        side: 'sell' as 'SELL',
        notionalValue: 100,
        exchangeFee: 0,
        grossPnl: 0,
      }),
    ).toThrow(RangeError);
  });

  it('validates cashclaw compliance-check CLI exit codes and invalid inputs', async () => {
    const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    const p1 = createCashclawProgram();
    await p1.parseAsync([
      'node',
      'cashclaw',
      'compliance-check',
      '--mode',
      'SOFTWARE_ONLY_SANDBOX',
      '--venue',
      'OFFLINE_SYNTHETIC',
    ]);
    expect(process.exitCode).toBeUndefined();
    expect(outSpy.mock.calls.map((c) => String(c[0])).join('')).toContain(
      'READY_FOR_SOFTWARE_ACCEPTANCE_SIGN_OFF',
    );

    const p2 = createCashclawProgram();
    await p2.parseAsync(['node', 'cashclaw', 'compliance-check', '--venue', ',,,']);
    expect(process.exitCode).toBe(1);
    expect(errSpy.mock.calls.map((c) => String(c[0])).join('')).toContain('Invalid --venue');
    process.exitCode = undefined;

    const p3 = createCashclawProgram();
    await p3.parseAsync(['node', 'cashclaw', 'compliance-check', '--months-post-casp', 'abc']);
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;

    const p4 = createCashclawProgram();
    await p4.parseAsync(['node', 'cashclaw', 'compliance-check', '--custody']);
    expect(process.exitCode).toBe(1);
  });
});
