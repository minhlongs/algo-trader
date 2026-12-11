/**
 * Client Handover & VN Compliance Gate Verifier (`npm run verify:handover`).
 *
 * Verifies fail-closed readiness for SOFTWARE_ONLY_SANDBOX client delivery:
 *   1. Required handover & settlement documentation exists
 *   2. Runtime env AND on-disk `.env` keep LIVE_TRADING_ENABLED / QWEN_LIVE_ELIGIBLE disabled
 *   3. Software-only handover evaluates to READY_FOR_SOFTWARE_ACCEPTANCE_SIGN_OFF
 *   4. Unsafe VN live routes remain strictly BLOCKED
 *   5. #POLY-G10.5 baseline remains fail-closed
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  evaluateVnClientHandoverCompliance,
  summarizeVnTaxLedger,
} from '../src/desk/compliance';
import { readDotEnvLiveFlags } from '../src/desk/cli/compliance-handover-commands';
import { evaluatePolymarketVenueEligibility } from '../src/desk/polymarket/venue-eligibility';

const REQUIRED_DOCS = [
  'docs/handover/00-LEGAL-AND-MATH-RESCUE-BRIEF.md',
  'docs/handover/01-CLIENT-SETTLEMENT-OPTIONS.md',
  'docs/handover/02-CLIENT-DELIVERY-CHECKLIST.md',
] as const;

function main(): void {
  const root = process.cwd();
  const missingDocs = REQUIRED_DOCS.filter((rel) => !fs.existsSync(path.join(root, rel)));
  const diskAndProcEnv = readDotEnvLiveFlags(root);

  const softwareReport = evaluateVnClientHandoverCompliance({
    deliveryMode: 'SOFTWARE_ONLY_SANDBOX',
    clientResidency: 'VN',
    targetVenues: ['OFFLINE_SYNTHETIC'],
    ...diskAndProcEnv,
  });

  const blockedPolyReport = evaluateVnClientHandoverCompliance({
    deliveryMode: 'LIVE_CRYPTO_EXECUTION',
    clientResidency: 'VN',
    targetVenues: ['POLYMARKET'],
    liveTradingEnabled: true,
    envLiveTradingEnabled: 'false',
    envQwenLiveEligible: 'false',
  });

  const blockedPostTransitionCex = evaluateVnClientHandoverCompliance({
    deliveryMode: 'LIVE_CRYPTO_EXECUTION',
    clientResidency: 'VN',
    targetVenues: ['OFFSHORE_CEX'],
    liveTradingEnabled: true,
    monthsSinceFirstLicensedVnCasp: 6,
    envLiveTradingEnabled: 'false',
    envQwenLiveEligible: 'false',
  });

  const polyBaseline = evaluatePolymarketVenueEligibility();

  const taxDemo = summarizeVnTaxLedger([
    {
      tradeId: 'demo-sell-1',
      timestampIso: '2026-12-11T00:00:00Z',
      pair: 'SOL/USDT',
      venue: 'BITGET',
      side: 'SELL',
      notionalValue: 1000,
      exchangeFee: 1.55,
      grossPnl: 2.4,
      withholdingSource: 'PAPER_SIMULATION',
    },
  ]);

  const ok =
    missingDocs.length === 0 &&
    softwareReport.safeToDeliverToClient &&
    softwareReport.verdict === 'READY_FOR_SOFTWARE_ACCEPTANCE_SIGN_OFF' &&
    blockedPolyReport.verdict === 'BLOCKED' &&
    blockedPostTransitionCex.verdict === 'BLOCKED' &&
    polyBaseline.liveTradingEnabled === false &&
    taxDemo.summary.taxTurnedPositiveEdgeNegative;

  const lines = [
    '=== ALGO-TRADER :: CLIENT HANDOVER & VN COMPLIANCE CHECK ===',
    `Handover Docs      : ${missingDocs.length === 0 ? '3/3 PRESENT' : `MISSING (${missingDocs.join(', ')})`}`,
    `Delivery Profile   : ${softwareReport.deliveryMode}`,
    `Live Trading Lock  : ${softwareReport.effectiveLiveTradingEnabled ? 'ENABLED (BLOCKER)' : 'DISABLED (LIVE_TRADING_ENABLED=false)'}`,
    `Poly #POLY-G10.5   : venue=${polyBaseline.venueEligibility}, dataLicense=${polyBaseline.dataLicenseStatus}, live=${String(polyBaseline.liveTradingEnabled)}`,
    `Unsafe Route Guard : VN_POLY=${blockedPolyReport.verdict}, VN_CEX_6M=${blockedPostTransitionCex.verdict}`,
    `TT 32/2026 Tax Sim : $1000 notional +24bps -> netAfterFee=$${taxDemo.summary.totalNetPnlAfterFee.toFixed(2)}, tax=$${taxDemo.summary.totalPitTax01Pct.toFixed(2)}, netAfterTax=$${taxDemo.summary.totalNetPnlAfterTax.toFixed(2)}`,
    `Handover Verdict   : ${ok ? softwareReport.verdict : 'BLOCKED'}`,
  ];

  process.stdout.write(`${lines.join('\n')}\n`);

  if (!ok) {
    process.exitCode = 1;
  }
}

main();
