import { evaluatePolymarketVenueEligibility } from '../polymarket/venue-eligibility';
import type { PolymarketVenueEligibilityReport } from '../polymarket/venue-eligibility-types';

export type ClientDeliveryMode =
  | 'SOFTWARE_ONLY_SANDBOX'
  | 'PAPER_ONLY_ANALYTICS'
  | 'MANAGED_TRADING_BOT'
  | 'LIVE_CRYPTO_EXECUTION';

export type ClientResidency = 'VN' | 'INTERNATIONAL';

export type HandoverTargetVenue =
  | 'OFFLINE_SYNTHETIC'
  | 'DOMESTIC_CASP_LICENSED'
  | 'DOMESTIC_SECURITIES_OR_MXV'
  | 'OFFSHORE_CEX'
  | 'POLYMARKET';

export type VnComplianceVerdict =
  | 'READY_FOR_SOFTWARE_ACCEPTANCE_SIGN_OFF'
  | 'HOLD_PENDING_PREREQUISITES'
  | 'BLOCKED';

export interface VnComplianceFinding {
  readonly code: string;
  readonly severity: 'BLOCKER' | 'WARNING' | 'INFO';
  readonly statute: string;
  readonly detail: string;
}

export interface VnClientHandoverInput {
  readonly deliveryMode?: ClientDeliveryMode;
  readonly clientResidency?: ClientResidency;
  readonly targetVenues?: readonly HandoverTargetVenue[];
  readonly liveTradingEnabled?: boolean;
  readonly realMoneyCustodyOrSigning?: boolean;
  readonly profitOrRecoveryPromise?: boolean;
  readonly clientHasMofCaspLicense?: boolean;
  readonly monthsSinceFirstLicensedVnCasp?: number | null;
  readonly circumventionAttempted?: boolean;
  readonly envLiveTradingEnabled?: string | undefined;
  readonly envQwenLiveEligible?: string | undefined;
}

export interface VnClientHandoverReport {
  readonly verdict: VnComplianceVerdict;
  readonly safeToDeliverToClient: boolean;
  readonly deliveryMode: ClientDeliveryMode;
  readonly clientResidency: ClientResidency;
  readonly effectiveLiveTradingEnabled: boolean;
  readonly findings: readonly VnComplianceFinding[];
  readonly polymarketReport: PolymarketVenueEligibilityReport | null;
}

const VN_TRANSITION_WINDOW_MONTHS = 6;
const TRUTHY_ENV_VALUES = new Set(['true', '1', 'yes', 'on']);

function isTruthyEnvFlag(raw: string | undefined): boolean {
  if (!raw) return false;
  return TRUTHY_ENV_VALUES.has(raw.trim().toLowerCase());
}

function addFinding(
  findings: VnComplianceFinding[],
  code: string,
  severity: VnComplianceFinding['severity'],
  statute: string,
  detail: string,
): void {
  findings.push({ code, severity, statute, detail });
}

/**
 * Evaluates whether delivering algo-trader to a client satisfies fail-closed
 * Vietnamese legal boundaries (Decree 284/2026, Resolution 05/2025, Circular 32/2026)
 * and existing #POLY-G10.5 Polymarket governance locks.
 */
export function evaluateVnClientHandoverCompliance(
  input: VnClientHandoverInput = {},
): VnClientHandoverReport {
  const deliveryMode = input.deliveryMode ?? 'SOFTWARE_ONLY_SANDBOX';
  const clientResidency = input.clientResidency ?? 'VN';
  const targetVenues = input.targetVenues ?? ['OFFLINE_SYNTHETIC'];
  const findings: VnComplianceFinding[] = [];

  const envLive = isTruthyEnvFlag(input.envLiveTradingEnabled ?? process.env.LIVE_TRADING_ENABLED);
  const envQwenLive = isTruthyEnvFlag(input.envQwenLiveEligible ?? process.env.QWEN_LIVE_ELIGIBLE);
  const effectiveLive = Boolean(input.liveTradingEnabled || envLive || envQwenLive);

  if (envLive || envQwenLive) {
    addFinding(
      findings,
      'ENV_LIVE_FLAGS_ACTIVE',
      'BLOCKER',
      'Internal Safety Lock (#POLY-G10.5)',
      'LIVE_TRADING_ENABLED=true or QWEN_LIVE_ELIGIBLE=true is active in runtime env; must be false for software-only client handover.',
    );
  }

  if (input.circumventionAttempted) {
    addFinding(
      findings,
      'CIRCUMVENTION_FORBIDDEN',
      'BLOCKER',
      'Polymarket ToS §1/§4 & Compliance Red Line',
      'VPN, proxy, geo-spoofing, or nominee circumvention is strictly prohibited and blocks delivery.',
    );
  }

  if (input.profitOrRecoveryPromise) {
    addFinding(
      findings,
      'DEC284_ART7_UNLICENSED_PROFIT_PROMISE',
      'BLOCKER',
      'Nghị định 284/2026/NĐ-CP Điều 7',
      'Promising trading ROI or capital recovery on unlicensed crypto services triggers 90–100M VND individual / 180–200M VND org fines plus disgorgement.',
    );
  }

  if (deliveryMode === 'MANAGED_TRADING_BOT' || input.realMoneyCustodyOrSigning) {
    addFinding(
      findings,
      'DEC284_ART7_UNLICENSED_MANAGED_SERVICE',
      'BLOCKER',
      'Nghị định 284/2026/NĐ-CP Điều 7 & Nghị quyết 05/2025/NQ-CP',
      'Operating a managed trading service or holding client custody/signing keys without a MoF CASP license is prohibited.',
    );
  }

  if (
    input.monthsSinceFirstLicensedVnCasp !== undefined &&
    input.monthsSinceFirstLicensedVnCasp !== null &&
    (!Number.isFinite(input.monthsSinceFirstLicensedVnCasp) || input.monthsSinceFirstLicensedVnCasp < 0)
  ) {
    addFinding(
      findings,
      'INVALID_MONTHS_POST_CASP',
      'BLOCKER',
      'Input Validation Guard',
      'monthsSinceFirstLicensedVnCasp must be null or a finite non-negative number.',
    );
  }

  if (clientResidency === 'VN' && targetVenues.includes('POLYMARKET')) {
    addFinding(
      findings,
      effectiveLive || deliveryMode === 'LIVE_CRYPTO_EXECUTION'
        ? 'VN_POLYMARKET_LIVE_BLOCKED'
        : 'VN_POLYMARKET_CUSTOMER_EXCLUDED',
      'BLOCKER',
      '#POLY-G10.5 & BLHS 100/2015 Điều 321–322',
      'Vietnam customers are excluded across Polymarket customer/research scoping (#POLY-G10.5 TARGET_VIETNAM_CUSTOMERS=false; DATA_LICENSE=HOLD). Deliver OFFLINE_SYNTHETIC tooling instead.',
    );
  }

  if (clientResidency === 'VN' && targetVenues.includes('OFFSHORE_CEX')) {
    const rawMonths = input.monthsSinceFirstLicensedVnCasp ?? null;
    const monthsElapsed = rawMonths !== null && Number.isFinite(rawMonths) && rawMonths >= 0 ? rawMonths : null;
    if (effectiveLive || deliveryMode === 'LIVE_CRYPTO_EXECUTION') {
      if (monthsElapsed !== null && monthsElapsed >= VN_TRANSITION_WINDOW_MONTHS) {
        addFinding(
          findings,
          'DEC284_ART9_POST_TRANSITION_CEX_FINE',
          'BLOCKER',
          'Nghị định 284/2026/NĐ-CP Điều 9 Khoản 1',
          'Domestic investors trading outside MoF-licensed CASPs after the 6-month transition face 15–25M VND (individual) / 30–50M VND (org) fines.',
        );
      } else {
        addFinding(
          findings,
          'OFFSHORE_CEX_LIVE_HANDOVER_UNSAFE',
          'BLOCKER',
          'Nghị định 284/2026/NĐ-CP Điều 7/9 & Thông tư 32/2026/TT-BTC',
          'Delivering pre-enabled live CEX arbitrage execution to a VN client incurs regulatory risk and fails net-of-tax edge checks.',
        );
      }
    } else {
      addFinding(
        findings,
        'OFFSHORE_CEX_SANDBOX_ONLY',
        'INFO',
        'Thông tư 32/2026/TT-BTC (0.1% PIT net-edge model)',
        'Software-only paper/backtest mode allowed; any future client live self-execution requires legal review and 0.1% PIT tracking.',
      );
    }
  }

  if (targetVenues.includes('DOMESTIC_CASP_LICENSED') && !input.clientHasMofCaspLicense && effectiveLive) {
    addFinding(
      findings,
      'DOMESTIC_CASP_OPERATOR_UNVERIFIED',
      'BLOCKER',
      'Nghị quyết 05/2025/NQ-CP',
      'Live routing to a MoF-licensed CASP requires explicit verification of the active licensed venue account.',
    );
  }

  const polymarketReport = targetVenues.includes('POLYMARKET')
    ? evaluatePolymarketVenueEligibility({
        customerJurisdiction: { countryCode: clientResidency === 'VN' ? 'VN' : 'NO' },
        targetVietnamCustomers: false,
        requestedDataUseCase:
          deliveryMode === 'SOFTWARE_ONLY_SANDBOX' || deliveryMode === 'PAPER_ONLY_ANALYTICS'
            ? 'OFFLINE_SYNTHETIC_RESEARCH'
            : 'PROPRIETARY_TRADING',
        antiCircumvention: input.circumventionAttempted
          ? { usesVpnOrProxy: true }
          : undefined,
      })
    : null;

  const hasBlocker = findings.some((f) => f.severity === 'BLOCKER');
  const isCleanSoftwareMode =
    (deliveryMode === 'SOFTWARE_ONLY_SANDBOX' || deliveryMode === 'PAPER_ONLY_ANALYTICS') &&
    !effectiveLive;

  if (hasBlocker) {
    return {
      verdict: 'BLOCKED',
      safeToDeliverToClient: false,
      deliveryMode,
      clientResidency,
      effectiveLiveTradingEnabled: effectiveLive,
      findings,
      polymarketReport,
    };
  }

  if (!isCleanSoftwareMode) {
    addFinding(
      findings,
      'NON_SANDBOX_LIVE_REQUIRES_COUNSEL_CLEARANCE',
      'WARNING',
      'LEGAL_G12=HOLD',
      'Live non-sandbox deployment requires external licensed counsel sign-off and verified venue registration.',
    );
    return {
      verdict: 'HOLD_PENDING_PREREQUISITES',
      safeToDeliverToClient: false,
      deliveryMode,
      clientResidency,
      effectiveLiveTradingEnabled: effectiveLive,
      findings,
      polymarketReport,
    };
  }

  addFinding(
    findings,
    'SOFTWARE_ONLY_NON_CUSTODIAL_CLEAR',
    'INFO',
    'Clean-Room Software Delivery',
    'Offline/paper research delivery preserves LIVE_TRADING_ENABLED=false, zero custody, and zero unlicensed crypto profit guarantees.',
  );

  return {
    verdict: 'READY_FOR_SOFTWARE_ACCEPTANCE_SIGN_OFF',
    safeToDeliverToClient: true,
    deliveryMode,
    clientResidency,
    effectiveLiveTradingEnabled: effectiveLive,
    findings,
    polymarketReport,
  };
}
