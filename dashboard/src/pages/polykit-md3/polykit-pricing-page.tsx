/**
 * polykit-pricing-page.tsx — M03 Transparent RaaS Pricing & Open Paper Audit (100% MD3, Route: /pricing).
 */

import { Link } from 'react-router-dom';
import { Md3MarketingShell } from '../../components/md3-marketing-shell';

const TIERS = [
  {
    name: 'Open Paper Audit',
    price: '$0 / mo',
    highlight: false,
    cta: 'Start Free Audit',
    to: '/terminal',
    features: [
      'Public Cloudflare D1 read-only mirror',
      'SETTLED vs MTM Est. transparent feed',
      'Local CLI Mentor (cashclaw paper-ledger desk-ui)',
      'Frozen OOS 841/1000 audit verification',
    ],
  },
  {
    name: 'Quant Desk Pro',
    price: '$49 / mo',
    highlight: true,
    cta: 'Deploy Quant Desk',
    to: '/terminal',
    features: [
      'Full Live Quant Terminal (/app)',
      '8-Arm Thompson Bandit Signals',
      'Real-time CLV & Brier calibration alerts',
      'Cross-Venue L2 Microprice Scanner',
    ],
  },
  {
    name: 'Sovereign Multi-Fund',
    price: '$249 / mo',
    highlight: false,
    cta: 'Inspect Multi-Fund Sleeve',
    to: '/terminal/sleeve',
    features: [
      'Unified PolyKit v4 + HyperForest CEX/HL Sleeve',
      'Full read/webhook telemetry API',
      'Custom halt guardrails & QWEN_KILL policy',
      'Priority quant infrastructure audit support',
    ],
  },
] as const;

const FAQS = [
  { q: 'Guaranteed ROI? / Cam kết lãi không?', a: 'Không bao giờ. Giao dịch luôn có rủi ro mất vốn; chúng tôi chỉ cấp phép hạ tầng định lượng có thể kiểm toán.' },
  { q: 'SETTLED vs MTM Est. khác nhau sao?', a: 'SETTLED là dòng tiền đã tất toán thực tế; MTM Est. là định giá tạm thời của vị thế đang mở.' },
  { q: 'Thanh toán qua kênh nào?', a: 'Chuyển khoản VietQR tức thì qua SePay (VN) hoặc thẻ quốc tế / hóa đơn qua Polar (Global).' },
  { q: 'Điều kiện mở khóa chạy vốn thật?', a: 'Bắt buộc vượt qua cổng 30/30 OOS Gate (Brier <= 0.18, CLV > 0 bps) trước khi định tuyến lệnh thật.' },
] as const;

export function PolykitPricingPage() {
  return (
    <Md3MarketingShell>
      <div className="space-y-5">
        <section className="flex flex-wrap items-end justify-between gap-2 border-b pb-3" style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}>
          <div>
            <div className="text-[11px] font-semibold" style={{ fontFamily: 'var(--md-sys-typescale-mono-font)', color: 'var(--md-sys-color-primary-container)' }}>
              M03 // ZERO-TRUST PRICING
            </div>
            <h1 className="text-xl font-bold">Audit First. Pay Only After Verification.</h1>
            <p className="text-xs" style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>
              Kiểm chứng trước. Trả phí sau khi xác thực.
            </p>
          </div>
          <span className="border px-2.5 py-1 text-[11px]" style={{ borderColor: 'var(--md-sys-color-outline-variant)', color: 'var(--md-sys-color-on-surface-variant)', fontFamily: 'var(--md-sys-typescale-mono-font)' }}>
            Zero ROI Guarantees — Infrastructure &amp; Research License Only
          </span>
        </section>

        <section className="grid grid-cols-1 gap-4 md:grid-cols-3">
          {TIERS.map((tier) => (
            <div
              key={tier.name}
              className="flex flex-col justify-between border p-5"
              style={{
                backgroundColor: tier.highlight ? 'var(--md-sys-color-surface-container-high)' : 'var(--md-sys-color-surface-container-low)',
                borderColor: tier.highlight ? 'var(--md-sys-color-primary-container)' : 'var(--md-sys-color-outline-variant)',
                borderWidth: tier.highlight ? '2px' : '1px',
                borderRadius: 'var(--md-sys-shape-corner-extra-small)',
              }}
            >
              <div>
                <div className="flex items-center justify-between">
                  <h2 className="text-sm font-bold">{tier.name}</h2>
                  {tier.highlight && (
                    <span className="px-1.5 py-0.5 text-[10px] font-bold" style={{ backgroundColor: 'var(--md-sys-color-primary-container)', color: 'var(--md-sys-color-on-primary-container)', fontFamily: 'var(--md-sys-typescale-mono-font)' }}>
                      RECOMMENDED
                    </span>
                  )}
                </div>
                <div className="mt-2 text-2xl font-bold" style={{ fontFamily: 'var(--md-sys-typescale-mono-font)', color: tier.highlight ? 'var(--md-sys-color-primary-container)' : 'var(--md-sys-color-on-surface)' }}>
                  {tier.price}
                </div>
                <ul className="mt-4 space-y-2 text-xs" style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>
                  {tier.features.map((f) => (
                    <li key={f} className="flex items-start gap-2">
                      <span className="material-symbols-outlined text-[15px]" style={{ color: 'var(--md-sys-color-tertiary)' }}>check_circle</span>
                      <span>{f}</span>
                    </li>
                  ))}
                </ul>
              </div>
              <Link
                to={tier.to}
                className="mt-5 block py-2 text-center text-xs font-bold"
                style={{
                  backgroundColor: tier.highlight ? 'var(--md-sys-color-primary-container)' : 'var(--md-sys-color-surface-container)',
                  color: tier.highlight ? 'var(--md-sys-color-on-primary-container)' : 'var(--md-sys-color-on-surface)',
                  border: tier.highlight ? 'none' : '1px solid var(--md-sys-color-outline-variant)',
                  borderRadius: 'var(--md-sys-shape-corner-extra-small)',
                  fontFamily: 'var(--md-sys-typescale-mono-font)',
                }}
              >
                {tier.cta}
              </Link>
            </div>
          ))}
        </section>

        <section className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {FAQS.map((f) => (
            <div key={f.q} className="border p-3.5" style={{ backgroundColor: 'var(--md-sys-color-surface-container-low)', borderColor: 'var(--md-sys-color-outline-variant)', borderRadius: 'var(--md-sys-shape-corner-extra-small)' }}>
              <div className="text-xs font-semibold">{f.q}</div>
              <p className="mt-1 text-xs leading-relaxed" style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>{f.a}</p>
            </div>
          ))}
        </section>
      </div>
    </Md3MarketingShell>
  );
}
