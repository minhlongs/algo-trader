/**
 * polykit-track-record-page.tsx — S01 Public Verified Track Record (100% MD3, Route: /).
 */

import { Link } from 'react-router-dom';
import { Md3MarketingShell } from '../../components/md3-marketing-shell';
import { usePolykitTerminalData } from '../../hooks/use-polykit-terminal-data';

export function PolykitTrackRecordPage() {
  const data = usePolykitTerminalData();
  const sc = data.scorecard;

  return (
    <Md3MarketingShell statusLabel={data.sourceLabel}>
      <section
        className="mb-4 flex flex-col justify-between gap-2 border-b pb-3 md:flex-row md:items-end"
        style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}
      >
        <div>
          <div className="mb-1 flex items-center gap-2 text-[11px]" style={{ fontFamily: 'var(--md-sys-typescale-mono-font)' }}>
            <span style={{ color: 'var(--md-sys-color-primary-container)' }}>S01 // PUBLIC VERIFIED LEDGER</span>
            <span style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>•</span>
            <span style={{ color: 'var(--md-sys-color-tertiary)' }}>FROZEN OOS: 841/1000 PASS</span>
          </div>
          <h1 className="text-xl font-bold tracking-tight">PolyKit v4 — Zero-Trust Verified Quant Ledger</h1>
          <p className="mt-1 max-w-3xl text-xs leading-relaxed" style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>
            Sổ cái công khai chỉ-đọc trên Cloudflare D1 (<code>algo-trader-prod</code>). Tách bạch tuyệt đối tiền đã tất toán (SETTLED) và định giá tạm tính (MTM Est.) trước khi mở vốn thật.
          </p>
        </div>
        <div className="text-[11px]" style={{ fontFamily: 'var(--md-sys-typescale-mono-font)', color: 'var(--md-sys-color-on-surface-variant)' }}>
          AS_OF_UTC: <span style={{ color: 'var(--md-sys-color-on-surface)' }}>{data.timestampIso.slice(0, 19)}Z</span>
        </div>
      </section>

      <section className="mb-4 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="border p-3" style={{ backgroundColor: 'var(--md-sys-color-surface-container-low)', borderColor: 'var(--md-sys-color-outline-variant)', borderRadius: 'var(--md-sys-shape-corner-extra-small)' }}>
          <div className="flex items-center justify-between text-[10px] uppercase" style={{ color: 'var(--md-sys-color-on-surface-variant)', fontFamily: 'var(--md-sys-typescale-mono-font)' }}>
            <span>Settled Realized PnL</span>
            <span className="material-symbols-outlined text-[14px]" style={{ color: 'var(--md-sys-color-tertiary)' }}>verified</span>
          </div>
          <div className="mt-1 text-lg font-bold" style={{ fontFamily: 'var(--md-sys-typescale-mono-font)', color: sc.totalRealizedPnl >= 0 ? 'var(--md-sys-color-tertiary)' : 'var(--md-sys-color-error)' }}>
            {sc.totalRealizedPnl >= 0 ? '+' : '-'}${Math.abs(sc.totalRealizedPnl).toFixed(2)}
          </div>
          <div className="text-[11px]" style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>{sc.closed} settled trades · Solid Cash</div>
        </div>

        <div className="border border-dashed p-3" style={{ backgroundColor: 'var(--md-sys-color-surface-container-low)', borderColor: 'var(--md-sys-color-secondary-container)', borderRadius: 'var(--md-sys-shape-corner-extra-small)' }}>
          <div className="flex items-center justify-between text-[10px] uppercase" style={{ color: 'var(--md-sys-color-on-surface-variant)', fontFamily: 'var(--md-sys-typescale-mono-font)' }}>
            <span>Open MTM PnL</span>
            <span className="border px-1 text-[10px]" style={{ borderColor: 'var(--md-sys-color-outline-variant)', color: 'var(--md-sys-color-secondary-container)' }}>Est.</span>
          </div>
          <div className="mt-1 text-lg font-bold" style={{ fontFamily: 'var(--md-sys-typescale-mono-font)', color: 'var(--md-sys-color-secondary-container)' }}>
            {sc.openMtmPnl >= 0 ? '+' : '-'}${Math.abs(sc.openMtmPnl).toFixed(2)}
          </div>
          <div className="text-[11px]" style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>{sc.open} open positions · Mark-to-Market</div>
        </div>

        <div className="border p-3" style={{ backgroundColor: 'var(--md-sys-color-surface-container-low)', borderColor: 'var(--md-sys-color-outline-variant)', borderRadius: 'var(--md-sys-shape-corner-extra-small)' }}>
          <div className="flex items-center justify-between text-[10px] uppercase" style={{ color: 'var(--md-sys-color-on-surface-variant)', fontFamily: 'var(--md-sys-typescale-mono-font)' }}>
            <span>OOS Sample Gate</span>
            <span className="material-symbols-outlined text-[14px]" style={{ color: 'var(--md-sys-color-primary-container)' }}>lock</span>
          </div>
          <div className="mt-1 text-lg font-bold" style={{ fontFamily: 'var(--md-sys-typescale-mono-font)', color: 'var(--md-sys-color-primary)' }}>
            {sc.closed} / 30 OOS
          </div>
          <div className="text-[11px]" style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>Mandatory Paper-to-Live Gate</div>
        </div>

        <div className="border p-3" style={{ backgroundColor: 'var(--md-sys-color-surface-container-low)', borderColor: 'var(--md-sys-color-outline-variant)', borderRadius: 'var(--md-sys-shape-corner-extra-small)' }}>
          <div className="flex items-center justify-between text-[10px] uppercase" style={{ color: 'var(--md-sys-color-on-surface-variant)', fontFamily: 'var(--md-sys-typescale-mono-font)' }}>
            <span>Frozen OOS Benchmark</span>
            <span className="material-symbols-outlined text-[14px]" style={{ color: 'var(--md-sys-color-tertiary)' }}>analytics</span>
          </div>
          <div className="mt-1 text-lg font-bold" style={{ fontFamily: 'var(--md-sys-typescale-mono-font)', color: 'var(--md-sys-color-tertiary)' }}>
            841 / 1000
          </div>
          <div className="text-[11px]" style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>Stress 1.5x $260.11 · DSR 0.653</div>
        </div>
      </section>

      <section className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <div className="border p-4 lg:col-span-7" style={{ backgroundColor: 'var(--md-sys-color-surface-container-low)', borderColor: 'var(--md-sys-color-outline-variant)', borderRadius: 'var(--md-sys-shape-corner-extra-small)' }}>
          <div className="mb-3 flex items-center justify-between border-b pb-2" style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}>
            <h2 className="text-xs font-bold uppercase tracking-wider" style={{ fontFamily: 'var(--md-sys-typescale-mono-font)', color: 'var(--md-sys-color-primary-container)' }}>
              Zero-Trust Architecture &amp; Audit Flow
            </h2>
            <span className="text-[11px]" style={{ fontFamily: 'var(--md-sys-typescale-mono-font)', color: 'var(--md-sys-color-tertiary)' }}>
              100% PAPER READ-ONLY
            </span>
          </div>
          <p className="mb-3 text-xs leading-relaxed" style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>
            Mọi lệnh của hệ thống đa quỹ (Polymarket 8-Arm Thompson Bandit + HyperForest CEX/HL Funding Carry) đều ghi bất biến vào SQLite <code>paper_trades_v3</code> và đồng bộ chỉ-đọc lên Cloudflare D1 <code>algo-trader-prod</code>.
          </p>
          <div className="flex flex-wrap gap-2">
            <Link to="/terminal" className="px-3 py-1.5 text-xs font-bold" style={{ backgroundColor: 'var(--md-sys-color-primary-container)', color: 'var(--md-sys-color-on-primary-container)', borderRadius: 'var(--md-sys-shape-corner-extra-small)', fontFamily: 'var(--md-sys-typescale-mono-font)' }}>
              Inspect Live Quant Terminal
            </Link>
            <Link to="/manifesto" className="border px-3 py-1.5 text-xs font-semibold" style={{ borderColor: 'var(--md-sys-color-outline-variant)', color: 'var(--md-sys-color-on-surface)', borderRadius: 'var(--md-sys-shape-corner-extra-small)', fontFamily: 'var(--md-sys-typescale-mono-font)' }}>
              Read Zero-Trust Manifesto
            </Link>
            <Link to="/methodology" className="border px-3 py-1.5 text-xs font-semibold" style={{ borderColor: 'var(--md-sys-color-outline-variant)', color: 'var(--md-sys-color-on-surface)', borderRadius: 'var(--md-sys-shape-corner-extra-small)', fontFamily: 'var(--md-sys-typescale-mono-font)' }}>
              Verify 8-Arm Methodology
            </Link>
          </div>
        </div>

        <div className="border p-4 lg:col-span-5" style={{ backgroundColor: 'var(--md-sys-color-surface-container-low)', borderColor: 'var(--md-sys-color-outline-variant)', borderRadius: 'var(--md-sys-shape-corner-extra-small)' }}>
          <h2 className="mb-2 border-b pb-2 text-xs font-bold uppercase tracking-wider" style={{ borderColor: 'var(--md-sys-color-outline-variant)', fontFamily: 'var(--md-sys-typescale-mono-font)', color: 'var(--md-sys-color-primary-container)' }}>
            8-Arm Thompson Bandit Roster
          </h2>
          <div className="text-xs" style={{ fontFamily: 'var(--md-sys-typescale-mono-font)' }}>
            {data.strategies.map((arm) => (
              <div
                key={arm.name}
                className="flex items-center justify-between border-b py-1.5 last:border-b-0"
                style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}
              >
                <span>{arm.name}</span>
                <span style={{ color: arm.status === 'active' ? 'var(--md-sys-color-tertiary)' : 'var(--md-sys-color-on-surface-variant)' }}>
                  {arm.status.toUpperCase()} · {arm.kellyMultiplier.toFixed(2)}x
                </span>
              </div>
            ))}
          </div>
        </div>
      </section>
    </Md3MarketingShell>
  );
}
