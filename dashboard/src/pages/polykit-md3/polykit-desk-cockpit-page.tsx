/**
 * polykit-desk-cockpit-page.tsx — S02 Live Quant Desk & CLV Cockpit (100% MD3, Route: /terminal & /app).
 */

import { Md3TerminalShell } from '../../components/md3-terminal-shell';
import { usePolykitTerminalData } from '../../hooks/use-polykit-terminal-data';

export function PolykitDeskCockpitPage() {
  const d = usePolykitTerminalData();
  const sc = d.scorecard;

  return (
    <Md3TerminalShell title="S02 LIVE QUANT DESK & CLV COCKPIT" postureMode={d.postureMode} sessionSeq={d.handoff.sessionSeq}>
      <section className="mb-3 grid grid-cols-2 gap-2.5 lg:grid-cols-5">
        <div className="border p-2.5" style={{ backgroundColor: 'var(--md-sys-color-surface-container-low)', borderColor: 'var(--md-sys-color-outline-variant)', borderRadius: 'var(--md-sys-shape-corner-extra-small)' }}>
          <div className="text-[10px] uppercase" style={{ color: 'var(--md-sys-color-on-surface-variant)', fontFamily: 'var(--md-sys-typescale-mono-font)' }}>Daily Realized PnL</div>
          <div className="mt-1 text-base font-bold" style={{ fontFamily: 'var(--md-sys-typescale-mono-font)', color: sc.dailyRealizedPnl >= 0 ? 'var(--md-sys-color-tertiary)' : 'var(--md-sys-color-error)' }}>
            {sc.dailyRealizedPnl >= 0 ? '+' : '-'}${Math.abs(sc.dailyRealizedPnl).toFixed(2)}
          </div>
          <div className="text-[10px]" style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>Halt floor: -$50.00</div>
        </div>

        <div className="border border-dashed p-2.5" style={{ backgroundColor: 'var(--md-sys-color-surface-container-low)', borderColor: 'var(--md-sys-color-secondary-container)', borderRadius: 'var(--md-sys-shape-corner-extra-small)' }}>
          <div className="flex justify-between text-[10px] uppercase" style={{ color: 'var(--md-sys-color-on-surface-variant)', fontFamily: 'var(--md-sys-typescale-mono-font)' }}>
            <span>Open MTM PnL</span>
            <span style={{ color: 'var(--md-sys-color-secondary-container)' }}>Est.</span>
          </div>
          <div className="mt-1 text-base font-bold" style={{ fontFamily: 'var(--md-sys-typescale-mono-font)', color: sc.openMtmPnl >= 0 ? 'var(--md-sys-color-tertiary)' : 'var(--md-sys-color-error)' }}>
            {sc.openMtmPnl >= 0 ? '+' : '-'}${Math.abs(sc.openMtmPnl).toFixed(2)}
          </div>
          <div className="text-[10px]" style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>{sc.open}/20 open</div>
        </div>

        <div className="border p-2.5" style={{ backgroundColor: 'var(--md-sys-color-surface-container-low)', borderColor: 'var(--md-sys-color-outline-variant)', borderRadius: 'var(--md-sys-shape-corner-extra-small)' }}>
          <div className="text-[10px] uppercase" style={{ color: 'var(--md-sys-color-on-surface-variant)', fontFamily: 'var(--md-sys-typescale-mono-font)' }}>OOS Sample Gate</div>
          <div className="mt-1 text-base font-bold" style={{ fontFamily: 'var(--md-sys-typescale-mono-font)', color: 'var(--md-sys-color-secondary-container)' }}>{sc.closed} / 30</div>
          <div className="text-[10px]" style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>Paper-to-Live Lock</div>
        </div>

        <div className="border p-2.5" style={{ backgroundColor: 'var(--md-sys-color-surface-container-low)', borderColor: 'var(--md-sys-color-outline-variant)', borderRadius: 'var(--md-sys-shape-corner-extra-small)' }}>
          <div className="text-[10px] uppercase" style={{ color: 'var(--md-sys-color-on-surface-variant)', fontFamily: 'var(--md-sys-typescale-mono-font)' }}>Zero-Trade Streak</div>
          <div className="mt-1 text-base font-bold" style={{ fontFamily: 'var(--md-sys-typescale-mono-font)' }}>{d.handoff.consecutiveZeroTradeTurns}</div>
          <div className="text-[10px]" style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>Active cadence guard</div>
        </div>

        <div className="border p-2.5" style={{ backgroundColor: 'var(--md-sys-color-surface-container-low)', borderColor: 'var(--md-sys-color-outline-variant)', borderRadius: 'var(--md-sys-shape-corner-extra-small)' }}>
          <div className="text-[10px] uppercase" style={{ color: 'var(--md-sys-color-on-surface-variant)', fontFamily: 'var(--md-sys-typescale-mono-font)' }}>HyperForest Sleeve</div>
          <div className="mt-1 text-base font-bold" style={{ fontFamily: 'var(--md-sys-typescale-mono-font)', color: d.hyperforest.available ? 'var(--md-sys-color-tertiary)' : 'var(--md-sys-color-on-surface-variant)' }}>
            {d.hyperforest.available ? `$${d.hyperforest.cashBalanceUsd.toFixed(0)}` : 'STANDBY'}
          </div>
          <div className="text-[10px]" style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>CEX/HL Read-Only</div>
        </div>
      </section>

      <section className="grid grid-cols-1 gap-3 lg:grid-cols-12">
        <div className="border p-3 lg:col-span-7" style={{ backgroundColor: 'var(--md-sys-color-surface-container-low)', borderColor: 'var(--md-sys-color-outline-variant)', borderRadius: 'var(--md-sys-shape-corner-extra-small)' }}>
          <div className="mb-2 flex items-center justify-between border-b pb-1.5 text-xs font-bold uppercase" style={{ borderColor: 'var(--md-sys-color-outline-variant)', color: 'var(--md-sys-color-primary-container)', fontFamily: 'var(--md-sys-typescale-mono-font)' }}>
            <span>Open Positions &amp; 2D CLV Heatmap ({d.positions.length})</span>
            <span style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>CLV &gt; 0 = Beat Closing Line</span>
          </div>
          {d.positions.length === 0 ? (
            <div className="py-6 text-center text-xs" style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>
              Đang chờ đồng bộ vị thế mở từ D1 <code>paper_trades_v3</code> hoặc local <code>127.0.0.1:4190</code>.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs" style={{ fontFamily: 'var(--md-sys-typescale-mono-font)' }}>
                <thead>
                  <tr className="border-b text-[10px]" style={{ borderColor: 'var(--md-sys-color-outline-variant)', color: 'var(--md-sys-color-on-surface-variant)' }}>
                    <th className="py-1.5">ID</th><th>SIDE</th><th>ARM</th><th className="text-right">ENTRY</th><th className="text-right">MTM</th><th className="text-right">CLV</th>
                  </tr>
                </thead>
                <tbody>
                  {d.positions.map((p) => (
                    <tr key={p.id} className="border-b" style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}>
                      <td className="py-2 font-semibold">{p.shortId}</td>
                      <td>{p.side}</td>
                      <td style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>{p.strategy}</td>
                      <td className="text-right">{p.entryPrice.toFixed(3)}</td>
                      <td className="text-right" style={{ color: p.mtmPnl >= 0 ? 'var(--md-sys-color-tertiary)' : 'var(--md-sys-color-error)' }}>
                        {p.mtmPnl >= 0 ? '+' : '-'}${Math.abs(p.mtmPnl).toFixed(2)}
                      </td>
                      <td className="text-right">{p.clvBps === null ? '—' : `${p.clvBps >= 0 ? '+' : ''}${p.clvBps}bps`}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="space-y-3 lg:col-span-5">
          <div className="border p-3" style={{ backgroundColor: 'var(--md-sys-color-surface-container-low)', borderColor: 'var(--md-sys-color-outline-variant)', borderRadius: 'var(--md-sys-shape-corner-extra-small)' }}>
            <div className="mb-2 border-b pb-1.5 text-xs font-bold uppercase" style={{ borderColor: 'var(--md-sys-color-outline-variant)', color: 'var(--md-sys-color-primary-container)', fontFamily: 'var(--md-sys-typescale-mono-font)' }}>
              5 Quant Pillars — Mentor Desk (VI)
            </div>
            <div className="space-y-1.5 text-xs leading-relaxed">
              {d.mentorPillars.map((line) => (
                <div key={line} className="border-l-2 px-2.5 py-1.5" style={{ backgroundColor: 'var(--md-sys-color-surface-container)', borderColor: 'var(--md-sys-color-secondary-container)' }}>
                  {line}
                </div>
              ))}
            </div>
          </div>

          <div className="border p-3" style={{ backgroundColor: 'var(--md-sys-color-surface-container-low)', borderColor: 'var(--md-sys-color-outline-variant)', borderRadius: 'var(--md-sys-shape-corner-extra-small)' }}>
            <div className="mb-1.5 text-xs font-bold uppercase" style={{ color: 'var(--md-sys-color-primary-container)', fontFamily: 'var(--md-sys-typescale-mono-font)' }}>
              qwen-poly Live Session Feed
            </div>
            <p className="text-xs leading-relaxed" style={{ color: 'var(--md-sys-color-on-surface-variant)', fontFamily: 'var(--md-sys-typescale-mono-font)' }}>
              ▸ {d.handoff.lastSummary}
            </p>
            <p className="mt-1 text-xs" style={{ color: 'var(--md-sys-color-secondary-container)', fontFamily: 'var(--md-sys-typescale-mono-font)' }}>
              Next: {d.handoff.firstSafeStep}
            </p>
          </div>
        </div>
      </section>
    </Md3TerminalShell>
  );
}
