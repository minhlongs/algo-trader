/**
 * polykit-bandit-scanner-page.tsx — S03 8-Arm Thompson Bandit & Cross-Venue Scanner (100% MD3).
 */

import { Md3TerminalShell } from '../../components/md3-terminal-shell';
import { usePolykitTerminalData } from '../../hooks/use-polykit-terminal-data';

export function PolykitBanditScannerPage() {
  const d = usePolykitTerminalData();

  return (
    <Md3TerminalShell title="S03 8-ARM THOMPSON BANDIT & CROSS-VENUE SCANNER" postureMode={d.postureMode} sessionSeq={d.handoff.sessionSeq}>
      <section className="mb-3 border p-3" style={{ backgroundColor: 'var(--md-sys-color-surface-container-low)', borderColor: 'var(--md-sys-color-outline-variant)', borderRadius: 'var(--md-sys-shape-corner-extra-small)' }}>
        <div className="mb-2 flex items-center justify-between border-b pb-1.5 text-xs font-bold uppercase" style={{ borderColor: 'var(--md-sys-color-outline-variant)', color: 'var(--md-sys-color-primary-container)', fontFamily: 'var(--md-sys-typescale-mono-font)' }}>
          <span>8-Arm Thompson Bandit Leaderboard</span>
          <span style={{ color: 'var(--md-sys-color-tertiary)' }}>Non-Candle L2 Enabled</span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs" style={{ fontFamily: 'var(--md-sys-typescale-mono-font)' }}>
            <thead>
              <tr className="border-b text-[10px]" style={{ borderColor: 'var(--md-sys-color-outline-variant)', color: 'var(--md-sys-color-on-surface-variant)' }}>
                <th className="py-1.5">ARM NAME</th><th>STATUS</th><th className="text-right">KELLY</th><th className="text-right">ALPHA / BETA</th><th className="text-right">GEN</th>
              </tr>
            </thead>
            <tbody>
              {d.strategies.map((s) => (
                <tr key={s.name} className="border-b" style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}>
                  <td className="py-2 font-semibold">{s.name}</td>
                  <td style={{ color: s.status === 'active' ? 'var(--md-sys-color-tertiary)' : 'var(--md-sys-color-secondary-container)' }}>
                    {s.status.toUpperCase()}
                  </td>
                  <td className="text-right">{s.kellyMultiplier.toFixed(2)}x</td>
                  <td className="text-right">{s.alpha} / {s.beta}</td>
                  <td className="text-right">g{s.generation}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="border p-3" style={{ backgroundColor: 'var(--md-sys-color-surface-container-low)', borderColor: 'var(--md-sys-color-outline-variant)', borderRadius: 'var(--md-sys-shape-corner-extra-small)' }}>
        <div className="mb-1.5 text-xs font-bold uppercase" style={{ color: 'var(--md-sys-color-secondary-container)', fontFamily: 'var(--md-sys-typescale-mono-font)' }}>
          Cross-Venue Price-Transfer &amp; VPIN Guardrail
        </div>
        <p className="text-xs leading-relaxed" style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>
          Nhánh thứ 8 <code>cross-venue-price-transfer</code> chỉ cấp tín hiệu khi L2 microprice liên sàn hội tụ, <code>VPIN &lt; 0.65</code>, không dính lỗi lệch kỳ hạn/chủ thể và vượt kiểm định <code>poly-risk-guard.cjs</code>.
        </p>
      </section>
    </Md3TerminalShell>
  );
}
