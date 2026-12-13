import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { App } from '../../../App';

describe('PolyKit v4 100% Material Design 3 Full UI Routes (S01–S06 + M01–M04)', () => {
  const routes: Array<[string, RegExp]> = [
    ['/', /PolyKit v4 — Zero-Trust Verified Quant Ledger/i],
    ['/manifesto', /Verify Every Tick\. Trust Zero Screenshots\./i],
    ['/methodology', /Empirical Microstructure\. Zero Discretion\./i],
    ['/pricing', /Audit First\. Pay Only After Verification\./i],
    ['/docs', /Audit the Ledger Yourself\./i],
    ['/terminal', /S02 LIVE QUANT DESK & CLV COCKPIT/i],
    ['/terminal/strategies', /8-Arm Thompson Bandit Leaderboard/i],
    ['/terminal/reporting', /paper_trades_v3 — D1 Read-Only Audit Ledger/i],
    ['/terminal/sleeve', /Sleeve A — PolyKit v4/i],
    ['/terminal/risk', /LIVE_TRADING_ENABLED=false/i],
  ];

  it.each(routes)('renders route %s cleanly with MD3 shell and key heading', (path, expected) => {
    render(
      <MemoryRouter initialEntries={[path]}>
        <App />
      </MemoryRouter>,
    );
    expect(screen.getByText(expected)).toBeTruthy();
  });
});
