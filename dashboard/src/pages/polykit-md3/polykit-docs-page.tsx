/**
 * polykit-docs-page.tsx — M04 Zero-Trust API, CLI & Audit Docs Hub (100% MD3, Route: /docs).
 */

import { Link } from 'react-router-dom';
import { Md3MarketingShell } from '../../components/md3-marketing-shell';

const SNIPPETS = [
  { title: '1. Local Bloomberg Quant Cockpit (127.0.0.1)', cmd: 'cashclaw paper-ledger desk-ui --port 4190' },
  { title: '2. Live Cloudflare D1 Stats Endpoint', cmd: 'curl -s https://api.cashclaw.cc/api/stats' },
  { title: '3. Verify D1 paper_trades_v3 Schema', cmd: 'wrangler d1 execute STATS_DB --command "SELECT COUNT(*) AS trades, AVG(edge) AS avg_edge FROM paper_trades_v3;"' },
] as const;

export function PolykitDocsPage() {
  return (
    <Md3MarketingShell>
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <aside className="border p-3 lg:col-span-3" style={{ backgroundColor: 'var(--md-sys-color-surface-container-low)', borderColor: 'var(--md-sys-color-outline-variant)', borderRadius: 'var(--md-sys-shape-corner-extra-small)' }}>
          <div className="mb-2 text-[10px] font-bold uppercase" style={{ color: 'var(--md-sys-color-primary-container)', fontFamily: 'var(--md-sys-typescale-mono-font)' }}>
            Documentation
          </div>
          <ul className="space-y-1.5 text-xs" style={{ color: 'var(--md-sys-color-on-surface-variant)', fontFamily: 'var(--md-sys-typescale-mono-font)' }}>
            <li style={{ color: 'var(--md-sys-color-primary)' }}>▸ Quickstart &amp; Audit</li>
            <li><Link to="/terminal">▸ CLI: paper-ledger desk-ui</Link></li>
            <li><Link to="/terminal/reporting">▸ D1: paper_trades_v3</Link></li>
            <li><Link to="/terminal/risk">▸ Guardrails: QWEN_KILL</Link></li>
          </ul>
        </aside>

        <section className="space-y-4 lg:col-span-6">
          <div className="border-b pb-3" style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}>
            <div className="text-[11px] font-semibold" style={{ fontFamily: 'var(--md-sys-typescale-mono-font)', color: 'var(--md-sys-color-primary-container)' }}>
              M04 // ZERO-TRUST API, CLI &amp; AUDIT DOCS
            </div>
            <h1 className="text-xl font-bold">Audit the Ledger Yourself.</h1>
            <p className="text-xs" style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>
              Tự kiểm toán sổ cái trực tiếp qua CLI local hoặc REST API chỉ-đọc trên Cloudflare Pages.
            </p>
          </div>

          {SNIPPETS.map((s) => (
            <div key={s.title} className="border p-3" style={{ backgroundColor: 'var(--md-sys-color-surface-container-low)', borderColor: 'var(--md-sys-color-outline-variant)', borderRadius: 'var(--md-sys-shape-corner-extra-small)' }}>
              <div className="mb-1.5 text-xs font-semibold">{s.title}</div>
              <pre className="overflow-x-auto border p-2.5 text-[11px]" style={{ backgroundColor: 'var(--md-sys-color-surface-container-lowest)', borderColor: 'var(--md-sys-color-outline-variant)', color: 'var(--md-sys-color-secondary)', fontFamily: 'var(--md-sys-typescale-mono-font)' }}>
                {s.cmd}
              </pre>
            </div>
          ))}
        </section>

        <aside className="border p-3 lg:col-span-3" style={{ backgroundColor: 'var(--md-sys-color-surface-container-low)', borderColor: 'var(--md-sys-color-outline-variant)', borderRadius: 'var(--md-sys-shape-corner-extra-small)' }}>
          <div className="mb-2 text-[10px] font-bold uppercase" style={{ color: 'var(--md-sys-color-primary-container)', fontFamily: 'var(--md-sys-typescale-mono-font)' }}>
            Endpoint Health
          </div>
          <div className="space-y-2 text-xs" style={{ fontFamily: 'var(--md-sys-typescale-mono-font)' }}>
            <div className="flex justify-between"><span>API Host</span><span style={{ color: 'var(--md-sys-color-tertiary)' }}>api.cashclaw.cc</span></div>
            <div className="flex justify-between"><span>D1 Mirror</span><span>STATS_DB</span></div>
            <div className="flex justify-between"><span>Mode</span><span style={{ color: 'var(--md-sys-color-secondary-container)' }}>100% READ-ONLY</span></div>
          </div>
        </aside>
      </div>
    </Md3MarketingShell>
  );
}
