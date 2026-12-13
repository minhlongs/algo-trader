/**
 * polykit-multi-fund-sleeve-page.tsx — S05 Unified Multi-Fund Sleeve (PolyKit v4 + HyperForest CEX/HL, 100% MD3).
 */

import { Md3TerminalShell } from '../../components/md3-terminal-shell';
import { usePolykitTerminalData } from '../../hooks/use-polykit-terminal-data';

export function PolykitMultiFundSleevePage() {
  const d = usePolykitTerminalData();
  const hf = d.hyperforest;

  return (
    <Md3TerminalShell title="S05 UNIFIED MULTI-FUND SLEEVE (POLYKIT + HYPERFOREST)" postureMode={d.postureMode} sessionSeq={d.handoff.sessionSeq}>
      <section className="mb-3 grid grid-cols-1 gap-3 md:grid-cols-3">
        <div className="border p-3" style={{ backgroundColor: 'var(--md-sys-color-surface-container-low)', borderColor: 'var(--md-sys-color-outline-variant)', borderRadius: 'var(--md-sys-shape-corner-extra-small)' }}>
          <div className="text-[10px] uppercase" style={{ color: 'var(--md-sys-color-primary-container)', fontFamily: 'var(--md-sys-typescale-mono-font)' }}>
            Sleeve A — PolyKit v4 (Polymarket)
          </div>
          <div className="mt-1 text-lg font-bold" style={{ fontFamily: 'var(--md-sys-typescale-mono-font)' }}>
            {d.scorecard.open} open · ${d.scorecard.totalOpenExposureUsd.toFixed(0)} exp
          </div>
          <div className="text-[11px]" style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>8-Arm Thompson Bandit + Non-Candle L2</div>
        </div>

        <div className="border p-3" style={{ backgroundColor: 'var(--md-sys-color-surface-container-low)', borderColor: 'var(--md-sys-color-outline-variant)', borderRadius: 'var(--md-sys-shape-corner-extra-small)' }}>
          <div className="text-[10px] uppercase" style={{ color: 'var(--md-sys-color-secondary-container)', fontFamily: 'var(--md-sys-typescale-mono-font)' }}>
            Sleeve B — HyperForest CEX/HL
          </div>
          <div className="mt-1 text-lg font-bold" style={{ fontFamily: 'var(--md-sys-typescale-mono-font)' }}>
            {hf.available ? `$${hf.cashBalanceUsd.toFixed(2)}` : 'Read-Only Standby'}
          </div>
          <div className="text-[11px]" style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>
            {hf.openPositions} open · {hf.tradeHistoryCount} hist (Funding Carry &amp; L2 Maker)
          </div>
        </div>

        <div className="border p-3" style={{ backgroundColor: 'var(--md-sys-color-surface-container-low)', borderColor: 'var(--md-sys-color-outline-variant)', borderRadius: 'var(--md-sys-shape-corner-extra-small)' }}>
          <div className="text-[10px] uppercase" style={{ color: 'var(--md-sys-color-tertiary)', fontFamily: 'var(--md-sys-typescale-mono-font)' }}>
            Read-Only Provenance
          </div>
          <div className="mt-1 text-sm font-bold" style={{ fontFamily: 'var(--md-sys-typescale-mono-font)' }}>
            PRAGMA query_only = ON
          </div>
          <div className="text-[11px]" style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>
            Sources: paper-trades.db + paper_portfolio.json
          </div>
        </div>
      </section>
    </Md3TerminalShell>
  );
}
