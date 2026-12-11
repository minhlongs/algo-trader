/**
 * polykit-ledger-brier-page.tsx — S04 Trade Ledger, Brier & OOS Analytics (100% MD3).
 */

import { Md3TerminalShell } from '../../components/md3-terminal-shell';
import { usePolykitTerminalData } from '../../hooks/use-polykit-terminal-data';

export function PolykitLedgerBrierPage() {
  const d = usePolykitTerminalData();
  const sc = d.scorecard;

  return (
    <Md3TerminalShell title="S04 TRADE LEDGER, BRIER & OOS ANALYTICS" postureMode={d.postureMode} sessionSeq={d.handoff.sessionSeq}>
      <section className="mb-3 grid grid-cols-2 gap-2.5 lg:grid-cols-4">
        <div className="border p-2.5" style={{ backgroundColor: 'var(--md-sys-color-surface-container-low)', borderColor: 'var(--md-sys-color-outline-variant)', borderRadius: 'var(--md-sys-shape-corner-extra-small)' }}>
          <div className="text-[10px] uppercase" style={{ color: 'var(--md-sys-color-on-surface-variant)', fontFamily: 'var(--md-sys-typescale-mono-font)' }}>Settled Realized PnL</div>
          <div className="mt-1 text-base font-bold" style={{ fontFamily: 'var(--md-sys-typescale-mono-font)', color: sc.totalRealizedPnl >= 0 ? 'var(--md-sys-color-tertiary)' : 'var(--md-sys-color-error)' }}>
            {sc.totalRealizedPnl >= 0 ? '+' : '-'}${Math.abs(sc.totalRealizedPnl).toFixed(2)}
          </div>
          <div className="text-[10px]" style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>ACTUAL_CASH_SETTLED</div>
        </div>

        <div className="border border-dashed p-2.5" style={{ backgroundColor: 'var(--md-sys-color-surface-container-low)', borderColor: 'var(--md-sys-color-secondary-container)', borderRadius: 'var(--md-sys-shape-corner-extra-small)' }}>
          <div className="text-[10px] uppercase" style={{ color: 'var(--md-sys-color-on-surface-variant)', fontFamily: 'var(--md-sys-typescale-mono-font)' }}>Open MTM PnL (Est.)</div>
          <div className="mt-1 text-base font-bold" style={{ fontFamily: 'var(--md-sys-typescale-mono-font)', color: 'var(--md-sys-color-secondary-container)' }}>
            {sc.openMtmPnl >= 0 ? '+' : '-'}${Math.abs(sc.openMtmPnl).toFixed(2)}
          </div>
          <div className="text-[10px]" style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>ESTIMATED · Dashed</div>
        </div>

        <div className="border p-2.5" style={{ backgroundColor: 'var(--md-sys-color-surface-container-low)', borderColor: 'var(--md-sys-color-outline-variant)', borderRadius: 'var(--md-sys-shape-corner-extra-small)' }}>
          <div className="text-[10px] uppercase" style={{ color: 'var(--md-sys-color-on-surface-variant)', fontFamily: 'var(--md-sys-typescale-mono-font)' }}>Brier Score</div>
          <div className="mt-1 text-base font-bold" style={{ fontFamily: 'var(--md-sys-typescale-mono-font)' }}>
            {sc.brierScore === null ? '—' : sc.brierScore.toFixed(3)}
          </div>
          <div className="text-[10px]" style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>Target &lt;= 0.180</div>
        </div>

        <div className="border p-2.5" style={{ backgroundColor: 'var(--md-sys-color-surface-container-low)', borderColor: 'var(--md-sys-color-outline-variant)', borderRadius: 'var(--md-sys-shape-corner-extra-small)' }}>
          <div className="text-[10px] uppercase" style={{ color: 'var(--md-sys-color-on-surface-variant)', fontFamily: 'var(--md-sys-typescale-mono-font)' }}>Frozen OOS Fitness</div>
          <div className="mt-1 text-base font-bold" style={{ fontFamily: 'var(--md-sys-typescale-mono-font)', color: 'var(--md-sys-color-primary-container)' }}>841 / 1000</div>
          <div className="text-[10px]" style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>Stress 1.5x $260.11 · Gap 0.0051</div>
        </div>
      </section>

      <section className="border p-3" style={{ backgroundColor: 'var(--md-sys-color-surface-container-low)', borderColor: 'var(--md-sys-color-outline-variant)', borderRadius: 'var(--md-sys-shape-corner-extra-small)' }}>
        <div className="mb-2 flex items-center justify-between border-b pb-1.5 text-xs font-bold uppercase" style={{ borderColor: 'var(--md-sys-color-outline-variant)', color: 'var(--md-sys-color-primary-container)', fontFamily: 'var(--md-sys-typescale-mono-font)' }}>
          <span>paper_trades_v3 — D1 Read-Only Audit Ledger</span>
          <span style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>Total: {sc.total} trades</span>
        </div>
        <p className="text-xs leading-relaxed" style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>
          Bảng sổ cái chỉ-đọc đồng bộ từ <code>data/paper-trades.db</code> lên Cloudflare D1 (<code>STATS_DB</code>). Mọi dòng lệnh đều gắn nhãn chứng cứ <code>SETTLED</code> (viền liền) hoặc <code>MTM Est.</code> (viền đứt) để không bao giờ trộn tiền thật với định giá tạm tính.
        </p>
      </section>
    </Md3TerminalShell>
  );
}
