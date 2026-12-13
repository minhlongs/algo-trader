/**
 * md3-marketing-shell.tsx — 100% Material Design 3 Top App Bar & Footer for Public Routes (< 115 LOC).
 *
 * Shared across S01 (/), M01 (/manifesto), M02 (/methodology), M03 (/pricing), M04 (/docs).
 * Strictly consumes `--md-sys-*` CSS variables and Material Symbols Outlined icons.
 */

import type { ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';

const NAV_LINKS = [
  { to: '/', label: 'Track Record' },
  { to: '/manifesto', label: 'Manifesto' },
  { to: '/methodology', label: 'Methodology' },
  { to: '/pricing', label: 'Pricing' },
  { to: '/docs', label: 'Docs' },
] as const;

export function Md3MarketingShell({
  children,
  statusLabel = 'SYNCED D1 READ-ONLY',
}: {
  children: ReactNode;
  statusLabel?: string;
}) {
  const { pathname } = useLocation();

  return (
    <div
      className="min-h-screen flex flex-col antialiased"
      style={{
        backgroundColor: 'var(--md-sys-color-surface)',
        color: 'var(--md-sys-color-on-surface)',
        fontFamily: 'var(--md-sys-typescale-brand-font)',
        fontVariantNumeric: 'tabular-nums',
      }}
    >
      <header
        className="sticky top-0 z-50 h-12 w-full border-b"
        style={{
          backgroundColor: 'var(--md-sys-color-surface-container-lowest)',
          borderColor: 'var(--md-sys-color-outline-variant)',
        }}
      >
        <div className="mx-auto flex h-full max-w-7xl items-center justify-between px-4">
          <div className="flex items-center gap-6">
            <Link
              to="/"
              className="px-2 py-0.5 text-xs font-bold tracking-tight"
              style={{
                backgroundColor: 'var(--md-sys-color-primary-container)',
                color: 'var(--md-sys-color-on-primary-container)',
                borderRadius: 'var(--md-sys-shape-corner-extra-small)',
                fontFamily: 'var(--md-sys-typescale-mono-font)',
              }}
            >
              POLYKIT &lt;GO&gt;
            </Link>
            <nav aria-label="Public Navigation" className="hidden md:flex items-center gap-5 text-xs">
              {NAV_LINKS.map((item) => {
                const active = pathname === item.to;
                return (
                  <Link
                    key={item.to}
                    to={item.to}
                    className="pb-1 transition-colors duration-150"
                    style={{
                      color: active ? 'var(--md-sys-color-primary)' : 'var(--md-sys-color-on-surface-variant)',
                      borderBottom: active ? '2px solid var(--md-sys-color-primary-container)' : '2px solid transparent',
                      fontWeight: active ? 600 : 400,
                    }}
                  >
                    {item.label}
                  </Link>
                );
              })}
            </nav>
          </div>
          <div className="flex items-center gap-3">
            <div
              className="hidden sm:flex items-center gap-1.5 border px-2.5 py-1 text-[11px]"
              style={{
                backgroundColor: 'var(--md-sys-color-surface-container-low)',
                borderColor: 'var(--md-sys-color-outline-variant)',
                color: 'var(--md-sys-color-on-surface-variant)',
                borderRadius: 'var(--md-sys-shape-corner-extra-small)',
                fontFamily: 'var(--md-sys-typescale-mono-font)',
              }}
            >
              <span
                className="h-1.5 w-1.5 rounded-full"
                style={{ backgroundColor: 'var(--md-sys-color-secondary-container)' }}
              />
              <span>{statusLabel}</span>
            </div>
            <Link
              to="/terminal"
              className="border px-3 py-1 text-xs font-semibold transition-colors duration-150"
              style={{
                borderColor: 'var(--md-sys-color-primary-container)',
                color: 'var(--md-sys-color-primary-container)',
                borderRadius: 'var(--md-sys-shape-corner-extra-small)',
                fontFamily: 'var(--md-sys-typescale-mono-font)',
              }}
            >
              Open Quant Terminal
            </Link>
          </div>
        </div>
      </header>

      <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-5">{children}</main>

      <footer
        className="mt-auto w-full border-t"
        style={{
          backgroundColor: 'var(--md-sys-color-surface-container-lowest)',
          borderColor: 'var(--md-sys-color-outline-variant)',
        }}
      >
        <div
          className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs"
          style={{
            color: 'var(--md-sys-color-on-surface-variant)',
            fontFamily: 'var(--md-sys-typescale-mono-font)',
          }}
        >
          <span>PolyKit v4 (CashClaw) — 100% Paper-to-Live Auditable Quantitative Execution</span>
          <div className="flex items-center gap-4">
            <Link to="/" style={{ color: 'var(--md-sys-color-primary)' }}>Track Record</Link>
            <Link to="/manifesto">Manifesto</Link>
            <Link to="/methodology">Methodology</Link>
            <Link to="/pricing">Pricing</Link>
            <Link to="/docs">Docs</Link>
          </div>
        </div>
      </footer>
    </div>
  );
}
