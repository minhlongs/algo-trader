/**
 * polykit-risk-control-plane-page.tsx — S06 Admin Control Plane & Risk Guardrails (100% MD3, Exception-First).
 */

import { Md3TerminalShell } from '../../components/md3-terminal-shell';
import { usePolykitTerminalData } from '../../hooks/use-polykit-terminal-data';

export function PolykitRiskControlPlanePage() {
  const d = usePolykitTerminalData();
  const sc = d.scorecard;

  return (
    <Md3TerminalShell title="S06 ADMIN CONTROL PLANE & RISK GUARDRAILS" postureMode={d.postureMode} sessionSeq={d.handoff.sessionSeq}>
      <section className="mb-3 flex flex-wrap items-center justify-between gap-2 border p-3" style={{ backgroundColor: 'var(--md-sys-color-surface-container-low)', borderColor: 'var(--md-sys-color-error)', borderRadius: 'var(--md-sys-shape-corner-extra-small)' }}>
        <div className="flex items-center gap-2 text-xs" style={{ fontFamily: 'var(--md-sys-typescale-mono-font)' }}>
          <span className="material-symbols-outlined text-[16px]" style={{ color: 'var(--md-sys-color-primary-container)' }}>lock</span>
          <span className="font-bold">LIVE_TRADING_ENABLED=false</span>
          <span style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>· 100% Paper Mode Read-Only</span>
        </div>
        <span className="border px-2.5 py-1 text-xs font-bold" style={{ backgroundColor: 'var(--md-sys-color-error-container)', borderColor: 'var(--md-sys-color-error)', color: 'var(--md-sys-color-error)', fontFamily: 'var(--md-sys-typescale-mono-font)', borderRadius: 'var(--md-sys-shape-corner-extra-small)' }}>
          EMERGENCY KILL SWITCH: QWEN_KILL (CLI SECRET)
        </span>
      </section>

      <section className="grid grid-cols-1 gap-3 lg:grid-cols-12">
        <div className="border p-3 lg:col-span-7" style={{ backgroundColor: 'var(--md-sys-color-surface-container-low)', borderColor: 'var(--md-sys-color-outline-variant)', borderRadius: 'var(--md-sys-shape-corner-extra-small)' }}>
          <div className="mb-2 border-b pb-1.5 text-xs font-bold uppercase" style={{ borderColor: 'var(--md-sys-color-outline-variant)', color: 'var(--md-sys-color-primary-container)', fontFamily: 'var(--md-sys-typescale-mono-font)' }}>
            Active Mechanical Risk Guardrails
          </div>
          <ul className="space-y-2 text-xs" style={{ fontFamily: 'var(--md-sys-typescale-mono-font)' }}>
            <li className="flex justify-between border-b pb-1.5" style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}>
              <span>Daily Realized Loss Floor</span>
              <span style={{ color: sc.dailyRealizedPnl <= -50 ? 'var(--md-sys-color-error)' : 'var(--md-sys-color-tertiary)' }}>
                ${sc.dailyRealizedPnl.toFixed(2)} / -$50.00
              </span>
            </li>
            <li className="flex justify-between border-b pb-1.5" style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}>
              <span>poly-risk-guard.cjs (Trade Hook)</span>
              <span style={{ color: 'var(--md-sys-color-tertiary)' }}>ARMED</span>
            </li>
            <li className="flex justify-between border-b pb-1.5" style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}>
              <span>core-safety-guard.cjs (Pre-Merge OOS Gate)</span>
              <span style={{ color: 'var(--md-sys-color-tertiary)' }}>ARMED (841/1000 PASS)</span>
            </li>
            <li className="flex justify-between">
              <span>Bulk Approve All (HIGH/CRITICAL)</span>
              <span style={{ color: 'var(--md-sys-color-error)' }}>FORBIDDEN BY POLICY</span>
            </li>
          </ul>
        </div>

        <div className="border p-3 lg:col-span-5" style={{ backgroundColor: 'var(--md-sys-color-surface-container-low)', borderColor: 'var(--md-sys-color-outline-variant)', borderRadius: 'var(--md-sys-shape-corner-extra-small)' }}>
          <div className="mb-2 border-b pb-1.5 text-xs font-bold uppercase" style={{ borderColor: 'var(--md-sys-color-outline-variant)', color: 'var(--md-sys-color-primary-container)', fontFamily: 'var(--md-sys-typescale-mono-font)' }}>
            Approval Governance Policy (A03)
          </div>
          <p className="text-xs leading-relaxed" style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>
            Mọi hành động cấp độ <code>HIGH</code> / <code>CRITICAL</code> (như bật <code>QWEN_KILL</code> hoặc thay đổi giới hạn rủi ro) đều yêu cầu <strong>EXPLICIT_HUMAN_APPROVAL</strong> riêng lẻ có đối chiếu dry-run diff — tuyệt đối không có nút Approve All.
          </p>
        </div>
      </section>
    </Md3TerminalShell>
  );
}
