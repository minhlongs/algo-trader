/**
 * SQLite Paper Store — realized closing-line-value derivation (PM-LIVE-V5TIE).
 *
 * `updateTradeMtm` is the ONLY writer of `paper_trades_v3.clv_bps`, and it is
 * gated `WHERE status = 'open'`. Every early-exit path therefore freezes the
 * column at whatever the last pre-close MTM tick observed, while the trade's
 * economics are settled against a *different* (later, more adverse) price.
 * 78 of 85 closed stop-loss rows in the live ledger carry a stale `clv_bps`;
 * for the post-mortem trade `paper-1797152710478-v5tie` the ledger said -481bps
 * when the realized closing-line move was -595bps.
 *
 * Downstream consumers all read that column — the `core-opt-metrics` finding
 * gate (`clv <= -350`), `poly-devil-ab-report` avgClvBps, `experiment-ledger`,
 * and the cockpit — so a stale value understates loss severity and mis-ranks
 * tournament arms.
 *
 * The fix must NOT live in `closeEarly`'s SQL. The bandit's Zombie-Resurrection
 * promotion gate uses a *CLV sample floor* (`shadowClvs.length >= reqShadowTrades`)
 * that deliberately counts only rows with a finite `clv_bps`; recomputing from
 * `exit_price` inside the UPDATE would synthesize samples for trades that were
 * never marked, silently promoting pruned arms. Instead, each close path that
 * actually observes a live mid hands its own value here, and rows closed
 * without one keep `clv_bps` untouched.
 */

/**
 * Settlement convergence bounds for pre-settlement CLV freezing.
 *
 * Once a binary leg's mid reaches >= 0.95 or <= 0.05 (e.g. during `auto-tp-95c`
 * or `ws-take-profit` right before resolution), the market is already pricing
 * settlement convergence rather than an informative closing line. Freezing CLV
 * at the last pre-convergence mark prevents survivorship/convergence illusions.
 */
export const CLV_CONVERGENCE_LOW = 0.05;
export const CLV_CONVERGENCE_HIGH = 0.95;

/** Return true when a binary leg price has entered the settlement convergence zone. */
export function isClvConvergenceZone(price: number): boolean {
  return !Number.isFinite(price) || price <= CLV_CONVERGENCE_LOW || price >= CLV_CONVERGENCE_HIGH;
}

/**
 * Derive the realized closing-line move in basis points for an early exit.
 *
 * CLV is measured against the *mid* of the book the exit was priced from, not
 * the post-fee fill price — it is a signal-quality metric ("did we exit at a
 * better line than the market's fair value at that moment?"), so mixing the
 * taker fee into it would confound execution cost with line quality.
 *
 * Returns `null` when the inputs cannot produce a trustworthy value — including
 * when `mid` is in the settlement convergence zone (`<= 0.05` or `>= 0.95`) — in
 * which case callers must leave the stored `clv_bps` frozen at its last
 * pre-convergence mark rather than stamp a fabricated or converged sample.
 */
export function deriveRealizedClvBps(
  entryPrice: number,
  mid: number | null | undefined,
  opts?: { priorClvBps?: number | null },
): number | null {
  if (!Number.isFinite(entryPrice) || entryPrice <= 0) return null;
  if (mid === null || mid === undefined) return null;
  if (!Number.isFinite(mid)) return null;
  // Reject probabilities outside (0, 1).
  if (mid <= 0 || mid >= 1) return null;
  // Freeze CLV at the last pre-convergence mark once the leg enters settlement
  // convergence (<= 0.05 or >= 0.95) so auto-tp-95c / ws-take-profit exits do
  // not overwrite a real pre-settlement line with post-outcome convergence.
  if (
    isClvConvergenceZone(mid) &&
    opts?.priorClvBps !== null &&
    opts?.priorClvBps !== undefined &&
    Number.isFinite(opts.priorClvBps)
  ) {
    return null;
  }
  return Math.round((mid - entryPrice) * 10_000);
}