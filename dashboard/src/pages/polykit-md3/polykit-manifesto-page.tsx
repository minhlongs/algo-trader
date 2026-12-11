/**
 * polykit-manifesto-page.tsx — M01 The Zero-Trust Quant Manifesto (100% MD3, Route: /manifesto).
 */

import { Link } from 'react-router-dom';
import { Md3MarketingShell } from '../../components/md3-marketing-shell';

const THESES = [
  {
    num: '01',
    icon: 'verified_user',
    title: 'Kill Fake X Screenshots / Khai tử ảnh khoe lãi',
    body: 'Ảnh chụp cắt xén che giấu drawdown và trượt giá. Sổ cái Cloudflare D1 chỉ-đọc công khai mọi lệnh khớp thật theo thời gian thực.',
    tag: 'D1: algo-trader-prod',
  },
  {
    num: '02',
    icon: 'candlestick_chart',
    title: 'Non-Candle L2 > TA / Sổ lệnh L2 vượt chỉ báo nến',
    body: 'Nến OHLCV luôn trễ nhịp thanh khoản. PolyKit v4 định giá bằng L2 microprice liên sàn và lọc độc tính dòng lệnh VPIN.',
    tag: 'L2 Microprice + VPIN < 0.65',
  },
  {
    num: '03',
    icon: 'analytics',
    title: 'Brier & CLV > Win-Rate / Hiệu chuẩn vượt tỷ lệ thắng',
    body: 'Tỷ lệ thắng dễ đánh lừa. Độ hiệu chuẩn xác suất (Brier <= 0.18) và Closing Line Value (CLV > 0 bps) mới chứng minh alpha lặp lại.',
    tag: 'Brier <= 0.18 · CLV > 0 bps',
  },
  {
    num: '04',
    icon: 'lock',
    title: 'Paper-to-Live D1 Audit / Kiểm toán bắt buộc',
    body: 'Không chiến lược nào chạm vào vốn thật nếu chưa vượt qua cổng 30/30 OOS Gate và Frozen OOS Benchmark 841/1000.',
    tag: '30/30 OOS Gate Mandatory',
  },
] as const;

export function PolykitManifestoPage() {
  return (
    <Md3MarketingShell>
      <div className="mx-auto max-w-5xl space-y-5">
        <section
          className="border p-5"
          style={{
            backgroundColor: 'var(--md-sys-color-surface-container-low)',
            borderColor: 'var(--md-sys-color-outline-variant)',
            borderRadius: 'var(--md-sys-shape-corner-extra-small)',
          }}
        >
          <div className="mb-1 text-[11px] font-semibold" style={{ fontFamily: 'var(--md-sys-typescale-mono-font)', color: 'var(--md-sys-color-primary-container)' }}>
            M01 // THE ZERO-TRUST QUANT MANIFESTO
          </div>
          <h1 className="text-2xl font-bold tracking-tight">Verify Every Tick. Trust Zero Screenshots.</h1>
          <p className="mt-1 text-sm font-medium" style={{ color: 'var(--md-sys-color-primary)' }}>
            Xác thực từng lệnh. Không tin ảnh chụp màn hình.
          </p>
          <p className="mt-2 text-xs leading-relaxed" style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>
            PolyKit v4 tách biệt tuyệt đối dòng tiền đã tất toán (SETTLED) khỏi định giá tạm tính (MTM Est.) và khóa chặt toàn bộ vốn thật sau cổng kiểm định 30/30 OOS Gate (Brier &lt;= 0.18, CLV &gt; 0 bps, Frozen OOS 841/1000).
          </p>
        </section>

        <section className="grid grid-cols-1 gap-4 md:grid-cols-2">
          {THESES.map((t) => (
            <article
              key={t.num}
              className="flex flex-col justify-between border p-4"
              style={{
                backgroundColor: 'var(--md-sys-color-surface-container-low)',
                borderColor: 'var(--md-sys-color-outline-variant)',
                borderRadius: 'var(--md-sys-shape-corner-extra-small)',
              }}
            >
              <div>
                <div className="mb-2 flex items-center justify-between">
                  <span className="text-xs font-bold" style={{ fontFamily: 'var(--md-sys-typescale-mono-font)', color: 'var(--md-sys-color-primary-container)' }}>
                    THESIS {t.num}
                  </span>
                  <span className="material-symbols-outlined text-[18px]" style={{ color: 'var(--md-sys-color-secondary-container)' }}>
                    {t.icon}
                  </span>
                </div>
                <h2 className="text-sm font-semibold leading-snug">{t.title}</h2>
                <p className="mt-1.5 text-xs leading-relaxed" style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>
                  {t.body}
                </p>
              </div>
              <div
                className="mt-3 inline-block self-start border px-2 py-0.5 text-[11px]"
                style={{
                  backgroundColor: 'var(--md-sys-color-surface-container-lowest)',
                  borderColor: 'var(--md-sys-color-outline-variant)',
                  color: 'var(--md-sys-color-tertiary)',
                  fontFamily: 'var(--md-sys-typescale-mono-font)',
                }}
              >
                {t.tag}
              </div>
            </article>
          ))}
        </section>

        <section
          className="flex flex-wrap items-center justify-between gap-3 border p-4"
          style={{
            backgroundColor: 'var(--md-sys-color-surface-container)',
            borderColor: 'var(--md-sys-color-outline-variant)',
            borderRadius: 'var(--md-sys-shape-corner-extra-small)',
          }}
        >
          <span className="text-xs font-semibold" style={{ fontFamily: 'var(--md-sys-typescale-mono-font)' }}>
            — CashClaw Quant Desk · Public Ledger. Quant Discipline. Zero Synthetic PnL.
          </span>
          <div className="flex items-center gap-2">
            <Link to="/terminal" className="px-3 py-1.5 text-xs font-bold" style={{ backgroundColor: 'var(--md-sys-color-primary-container)', color: 'var(--md-sys-color-on-primary-container)', borderRadius: 'var(--md-sys-shape-corner-extra-small)', fontFamily: 'var(--md-sys-typescale-mono-font)' }}>
              Inspect Public D1 Ledger
            </Link>
            <Link to="/methodology" className="border px-3 py-1.5 text-xs font-semibold" style={{ borderColor: 'var(--md-sys-color-outline-variant)', color: 'var(--md-sys-color-on-surface)', borderRadius: 'var(--md-sys-shape-corner-extra-small)', fontFamily: 'var(--md-sys-typescale-mono-font)' }}>
              Read Methodology
            </Link>
          </div>
        </section>
      </div>
    </Md3MarketingShell>
  );
}
