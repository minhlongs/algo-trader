/**
 * polykit-methodology-page.tsx — M02 8-Arm Thompson Bandit & 5 Quant Pillars (100% MD3, Route: /methodology).
 */

import { Link } from 'react-router-dom';
import { Md3MarketingShell } from '../../components/md3-marketing-shell';

const PIPELINE = [
  '1. Context Router',
  '2. 8 Strategy Arms',
  '3. Thompson Bandit',
  '4. L2 Risk Guard (-$50)',
  '5. SETTLED / MTM D1',
] as const;

const PILLARS = [
  { id: 'P1', title: 'Probability / EV & Brier', metric: 'Brier <= 0.18', desc: 'Định giá xác suất thực bằng mô hình hiệu chuẩn, loại bỏ ảo tưởng tỷ lệ thắng.' },
  { id: 'P2', title: 'L2 Microstructure & VPIN', metric: 'VPIN < 0.65', desc: 'Không dùng nến trễ; đo mất cân bằng sổ lệnh L2 và độc tính dòng lệnh theo tick.' },
  { id: 'P3', title: 'Maker Execution & CLV', metric: 'CLV > 0 bps', desc: 'Khớp lệnh Maker thụ động thu chênh lệch, kiểm chứng lợi thế giá vào bằng CLV.' },
  { id: 'P4', title: 'Quarter-Kelly & Halt Floor', metric: '-$50/day · QWEN_KILL', desc: 'Định cỡ vị thế Quarter-Kelly kết hợp cầu chì ngắt mạch cơ học không cảm tính.' },
  { id: 'P5', title: 'Frozen OOS 1.5x Stress', metric: '841/1000 · DSR 0.653', desc: 'Vượt qua bài kiểm định đóng băng chịu áp lực phí/trượt giá 1.5x ($260.11) với Overfit Gap 0.0051.' },
] as const;

export function PolykitMethodologyPage() {
  return (
    <Md3MarketingShell>
      <div className="space-y-5">
        <section className="flex flex-wrap items-end justify-between gap-2 border-b pb-3" style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}>
          <div>
            <div className="text-[11px] font-semibold" style={{ fontFamily: 'var(--md-sys-typescale-mono-font)', color: 'var(--md-sys-color-primary-container)' }}>
              M02 // EMPIRICAL ARCHITECTURE
            </div>
            <h1 className="text-xl font-bold">Empirical Microstructure. Zero Discretion.</h1>
            <p className="text-xs" style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>
              Cấu trúc vi mô thực chứng. Không cảm tính.
            </p>
          </div>
          <span className="border px-2.5 py-1 text-xs font-bold" style={{ backgroundColor: 'var(--md-sys-color-surface-container-low)', borderColor: 'var(--md-sys-color-tertiary)', color: 'var(--md-sys-color-tertiary)', fontFamily: 'var(--md-sys-typescale-mono-font)' }}>
            FROZEN OOS: 841/1000 PASS
          </span>
        </section>

        <section className="grid grid-cols-1 gap-2 sm:grid-cols-5">
          {PIPELINE.map((step) => (
            <div key={step} className="border px-3 py-2.5 text-center text-xs font-semibold" style={{ backgroundColor: 'var(--md-sys-color-surface-container-low)', borderColor: 'var(--md-sys-color-outline-variant)', fontFamily: 'var(--md-sys-typescale-mono-font)', borderRadius: 'var(--md-sys-shape-corner-extra-small)' }}>
              {step}
            </div>
          ))}
        </section>

        <section className="grid grid-cols-1 gap-3 md:grid-cols-3 lg:grid-cols-5">
          {PILLARS.map((p) => (
            <div key={p.id} className="flex flex-col justify-between border p-3.5" style={{ backgroundColor: 'var(--md-sys-color-surface-container-low)', borderColor: 'var(--md-sys-color-outline-variant)', borderRadius: 'var(--md-sys-shape-corner-extra-small)' }}>
              <div>
                <div className="mb-1 text-[10px] font-bold" style={{ fontFamily: 'var(--md-sys-typescale-mono-font)', color: 'var(--md-sys-color-primary-container)' }}>
                  PILLAR {p.id}
                </div>
                <h2 className="text-sm font-semibold">{p.title}</h2>
                <p className="mt-1.5 text-xs leading-relaxed" style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>
                  {p.desc}
                </p>
              </div>
              <div className="mt-3 border-t pt-2 text-[11px] font-semibold" style={{ borderColor: 'var(--md-sys-color-outline-variant)', color: 'var(--md-sys-color-secondary-container)', fontFamily: 'var(--md-sys-typescale-mono-font)' }}>
                {p.metric}
              </div>
            </div>
          ))}
        </section>

        <section className="flex flex-wrap items-center justify-between gap-3 border p-4" style={{ backgroundColor: 'var(--md-sys-color-surface-container)', borderColor: 'var(--md-sys-color-outline-variant)', borderRadius: 'var(--md-sys-shape-corner-extra-small)' }}>
          <div className="text-xs" style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>
            Xem trực tiếp 8 nhánh Thompson Bandit &amp; hàng đợi Cross-Venue L2 trên Terminal:
          </div>
          <div className="flex gap-2">
            <Link to="/terminal/strategies" className="px-3 py-1.5 text-xs font-bold" style={{ backgroundColor: 'var(--md-sys-color-primary-container)', color: 'var(--md-sys-color-on-primary-container)', borderRadius: 'var(--md-sys-shape-corner-extra-small)', fontFamily: 'var(--md-sys-typescale-mono-font)' }}>
              Open 8-Arm Bandit Scanner
            </Link>
            <Link to="/pricing" className="border px-3 py-1.5 text-xs font-semibold" style={{ borderColor: 'var(--md-sys-color-outline-variant)', color: 'var(--md-sys-color-on-surface)', borderRadius: 'var(--md-sys-shape-corner-extra-small)', fontFamily: 'var(--md-sys-typescale-mono-font)' }}>
              Start Free Paper Audit ($0)
            </Link>
          </div>
        </section>
      </div>
    </Md3MarketingShell>
  );
}
