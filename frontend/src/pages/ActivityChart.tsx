import { CircleX } from 'lucide-react';
import { useState } from 'react';
import type { Overview } from '../lib/api.ts';
import { Segmented } from '../lib/ui.tsx';

type Day = Overview['activity'][number];

const W = 640;
const H = 200;
const PAD = { top: 12, right: 8, bottom: 24, left: 32 };

function niceMax(v: number) {
  if (v <= 4) return 4;
  const step = Math.pow(10, Math.floor(Math.log10(v)));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * step >= v) return m * step;
  return 10 * step;
}

/** Bar with 4px rounded top, square bottom anchored to the baseline. */
function barPath(x: number, y: number, w: number, h: number, r = 4) {
  if (h <= 0) return '';
  const rr = Math.min(r, h, w / 2);
  return `M${x},${y + h} V${y + rr} Q${x},${y} ${x + rr},${y} H${x + w - rr} Q${x + w},${y} ${x + w},${y + rr} V${y + h} Z`;
}

const label = (day: string) => new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });

export function ActivityChart({ data }: { data: Day[] }) {
  const [view, setView] = useState<'chart' | 'table'>('chart');
  const [hover, setHover] = useState<number | null>(null);
  const max = niceMax(Math.max(1, ...data.map((d) => Math.max(d.tickets, d.completed + d.failed))));
  const innerW = W - PAD.left - PAD.right;
  const innerH = H - PAD.top - PAD.bottom;
  const band = innerW / data.length;
  const barW = Math.min(18, band * 0.5);
  const y = (v: number) => PAD.top + innerH - (v / max) * innerH;
  const ticks = [0, max / 2, max];
  const linePts = data.map((d, i) => [PAD.left + band * i + band / 2, y(d.tickets)] as const);
  const empty = data.every((d) => d.tickets === 0 && d.completed === 0 && d.failed === 0);

  return (
    <div className="stack" style={{ gap: 12 }}>
      <div className="row-between wrap">
        <div className="legend" aria-label="Legend">
          <span className="legend-item">
            <span className="legend-line" style={{ background: 'var(--series-tickets)' }} /> Tickets received
          </span>
          <span className="legend-item">
            <span className="legend-swatch" style={{ background: 'var(--series-runs)' }} /> Runs completed
          </span>
          <span className="legend-item">
            <CircleX size={12} style={{ color: 'var(--series-failed)' }} aria-hidden /> Runs failed
          </span>
        </div>
        <Segmented
          label="Chart view"
          value={view}
          onChange={setView}
          options={[
            { value: 'chart', label: 'Chart' },
            { value: 'table', label: 'Table' },
          ]}
        />
      </div>
      {view === 'table' ? (
        <div className="table-wrap" style={{ maxHeight: 240, overflowY: 'auto' }}>
          <table className="table">
            <thead>
              <tr>
                <th>Day (UTC)</th>
                <th className="num">Tickets</th>
                <th className="num">Completed</th>
                <th className="num">Failed</th>
                <th className="num">Tool calls</th>
              </tr>
            </thead>
            <tbody>
              {[...data].reverse().map((d) => (
                <tr key={d.day}>
                  <td>{label(d.day)}</td>
                  <td className="num">{d.tickets}</td>
                  <td className="num">{d.completed}</td>
                  <td className="num">{d.failed}</td>
                  <td className="num">{d.tools}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="chart" onMouseLeave={() => setHover(null)}>
          <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Daily agent activity for the last ${data.length} days. Switch to table view for exact values.`}>
            <g className="chart-grid">
              {ticks.map((t) => (
                <line key={t} x1={PAD.left} x2={W - PAD.right} y1={y(t)} y2={y(t)} />
              ))}
            </g>
            <g className="chart-axis">
              {ticks.map((t) => (
                <text key={t} x={PAD.left - 8} y={y(t) + 4} textAnchor="end">
                  {Number.isInteger(t) ? t : t.toFixed(1)}
                </text>
              ))}
              {data.map((d, i) =>
                i % 2 === (data.length - 1) % 2 ? (
                  <text key={d.day} x={PAD.left + band * i + band / 2} y={H - 6} textAnchor="middle">
                    {label(d.day)}
                  </text>
                ) : null,
              )}
            </g>
            {hover !== null && <rect x={PAD.left + band * hover} y={PAD.top} width={band} height={innerH} fill="var(--surface-hover)" opacity={0.6} />}
            {data.map((d, i) => {
              const x = PAD.left + band * i + (band - barW) / 2;
              const hc = (d.completed / max) * innerH;
              const hf = (d.failed / max) * innerH;
              const base = PAD.top + innerH;
              // Stack: completed at the baseline, failed on top, separated by a 2px surface gap.
              const gap = hc > 0 && hf > 0 ? 2 : 0;
              return (
                <g key={d.day}>
                  {hc > 0 && <path d={hf > 0 ? `M${x},${base} V${base - hc} H${x + barW} V${base} Z` : barPath(x, base - hc, barW, hc)} fill="var(--series-runs)" />}
                  {hf > 0 && <path d={barPath(x, base - hc - gap - hf, barW, hf)} fill="var(--series-failed)" />}
                </g>
              );
            })}
            <polyline points={linePts.map((p) => p.join(',')).join(' ')} fill="none" stroke="var(--series-tickets)" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
            {linePts.map(([cx, cy], i) => (
              <circle key={i} cx={cx} cy={cy} r={hover === i ? 5 : 3.5} fill="var(--series-tickets)" stroke="var(--surface)" strokeWidth={2} />
            ))}
            {data.map((d, i) => (
              <rect
                key={d.day}
                x={PAD.left + band * i}
                y={PAD.top}
                width={band}
                height={innerH}
                fill="transparent"
                tabIndex={0}
                aria-label={`${label(d.day)}: ${d.tickets} tickets, ${d.completed} runs completed, ${d.failed} failed`}
                onMouseEnter={() => setHover(i)}
                onFocus={() => setHover(i)}
                onBlur={() => setHover(null)}
              />
            ))}
          </svg>
          {empty && (
            <p className="muted small" style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', pointerEvents: 'none' }}>
              No activity in the last 14 days
            </p>
          )}
          {hover !== null && data[hover] && (
            <div className="chart-tooltip" style={{ left: `${((PAD.left + band * hover + band / 2) / W) * 100}%`, top: `${(Math.min(y(data[hover].tickets), y(data[hover].completed + data[hover].failed)) / H) * 100}%` }}>
              <div className="chart-tooltip-title">{label(data[hover].day)}</div>
              <div className="chart-tooltip-row">
                <span className="row" style={{ gap: 6 }}>
                  <span className="legend-line" style={{ background: 'var(--series-tickets)' }} /> Tickets
                </span>
                <strong>{data[hover].tickets}</strong>
              </div>
              <div className="chart-tooltip-row">
                <span className="row" style={{ gap: 6 }}>
                  <span className="legend-swatch" style={{ background: 'var(--series-runs)' }} /> Completed
                </span>
                <strong>{data[hover].completed}</strong>
              </div>
              <div className="chart-tooltip-row">
                <span className="row" style={{ gap: 6 }}>
                  <CircleX size={11} style={{ color: 'var(--series-failed)' }} /> Failed
                </span>
                <strong>{data[hover].failed}</strong>
              </div>
              <div className="chart-tooltip-row">
                <span>Tool calls</span>
                <strong>{data[hover].tools}</strong>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
