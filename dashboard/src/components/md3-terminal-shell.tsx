/**
 * md3-terminal-shell.tsx — 100% Material Design 3 Quant Terminal App Shell (< 125 LOC).
 *
 * 44px Topbar + 56px Left Navigation Rail shared across S02–S06 (/terminal/* and /app/*).
 * Strictly consumes `--md-sys-*` CSS variables and Material Symbols Outlined icons.
 */

import type { ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';

const RAIL_ITEMS = [
  { to: '/terminal', appTo: '/app', icon: 'terminal', label: 'Desk' },
  { to: '/terminal/strategies', appTo: '/app/strategies', icon: 'radar', label: '8-Arm' },
  { to: '/terminal/reporting', appTo: '/app/reporting', icon: 'receipt_long', label: 'Ledger' },
  { to: '/terminal/sleeve', appTo: '/app/subscriber/overview', icon: 'account_balance_wallet', label: 'Sleeve' },
  { to: '/terminal/risk', appTo: '/app/risk-settings', icon: 'shield', label: 'Risk' },
] as const;

export function Md3TerminalShell({
  title,
  postureMode = 'AN_BINH',
  sessionSeq = 0,
  children,
}: {
  title: string;
  postureMode?: string;
  sessionSeq?: number;
  children: ReactNode;
}) {
  const { pathname } = useLocation();
  const isAppPrefix = pathname.startsWith('/app');
  const postureColor =
    postureMode === 'AN_BINH'
      ? 'var(--md-sys-color-error)'
      : postureMode === 'PHONG_NGU'
        ? 'var(--md-sys-color-primary-container)'
        : 'var(--md-sys-color-tertiary)';

  return (
    <div
      className="flex min-h-screen flex-col antialiased"
      style={{
        backgroundColor: 'var(--md-sys-color-surface)',
        color: 'var(--md-sys-color-on-surface)',
        fontFamily: 'var(--md-sys-typescale-brand-font)',
        fontVariantNumeric: 'tabular-nums',
      }}
    >
      <header
        className="sticky top-0 z-40 flex h-11 w-full items-center justify-between border-b px-3"
        style={{
          backgroundColor: 'var(--md-sys-color-surface-container-lowest)',
          borderColor: 'var(--md-sys-color-outline-variant)',
        }}
      >
        <div className="flex items-center gap-3">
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
          <span className="hidden sm:inline text-xs font-semibold tracking-tight">{title}</span>
          <span
            className="border px-2 py-0.5 text-[11px] font-semibold"
            style={{
              backgroundColor: 'var(--md-sys-color-surface-container)',
              borderColor: 'var(--md-sys-color-outline-variant)',
              color: postureColor,
              borderRadius: 'var(--md-sys-shape-corner-extra-small)',
              fontFamily: 'var(--md-sys-typescale-mono-font)',
            }}
          >
            [{postureMode}]
          </span>
        </div>

        <div className="flex items-center gap-2.5 text-[11px]" style={{ fontFamily: 'var(--md-sys-typescale-mono-font)' }}>
          <span
            className="flex items-center gap-1.5 border px-2 py-0.5"
            style={{
              backgroundColor: 'var(--md-sys-color-surface-container-low)',
              borderColor: 'var(--md-sys-color-outline-variant)',
              borderRadius: 'var(--md-sys-shape-corner-extra-small)',
            }}
          >
            <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: 'var(--md-sys-color-tertiary)' }} />
            <span style={{ color: 'var(--md-sys-color-tertiary)' }}>LIVE</span>
            <span style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>| SEQ #{sessionSeq} | 100% PAPER</span>
          </span>
          <Link
            to="/"
            className="border px-2 py-0.5 transition-colors duration-150"
            style={{
              borderColor: 'var(--md-sys-color-outline-variant)',
              color: 'var(--md-sys-color-on-surface-variant)',
              borderRadius: 'var(--md-sys-shape-corner-extra-small)',
            }}
          >
            Public Proof
          </Link>
        </div>
      </header>

      <div className="flex flex-1">
        <aside
          aria-label="Terminal Navigation Rail"
          className="flex w-14 shrink-0 flex-col items-center gap-1 border-r py-2"
          style={{
            backgroundColor: 'var(--md-sys-color-surface-container-lowest)',
            borderColor: 'var(--md-sys-color-outline-variant)',
          }}
        >
          {RAIL_ITEMS.map((item) => {
            const target = isAppPrefix ? item.appTo : item.to;
            const active = pathname === item.to || pathname === item.appTo;
            return (
              <Link
                key={item.to}
                to={target}
                title={item.label}
                className="flex h-11 w-full flex-col items-center justify-center gap-0.5 transition-colors duration-150"
                style={{
                  color: active ? 'var(--md-sys-color-primary-container)' : 'var(--md-sys-color-on-surface-variant)',
                  backgroundColor: active ? 'var(--md-sys-color-surface-container-low)' : 'transparent',
                  borderLeft: active ? '2px solid var(--md-sys-color-primary-container)' : '2px solid transparent',
                }}
              >
                <span className="material-symbols-outlined text-[18px]">{item.icon}</span>
                <span className="text-[9px] leading-none" style={{ fontFamily: 'var(--md-sys-typescale-mono-font)' }}>
                  {item.label}
                </span>
              </Link>
            );
          })}
        </aside>

        <main className="flex-1 overflow-x-hidden p-3">{children}</main>
      </div>
    </div>
  );
}
