import { formatCompact } from '../lib/format';

export interface BarDatum {
  label: string;
  /** Stacked from the bottom: [ok, error] etc. */
  values: number[];
}

const W = 640;
const H = 220;
const PAD = { top: 12, right: 12, bottom: 28, left: 46 };

/** Left margin wide enough for the longest tick label (about 6.5px per character at 11px). */
function leftFor(format: (n: number) => string, max: number, step: number): number {
  let longest = 0;
  for (let v = 0; v <= max + step / 1000; v += step) longest = Math.max(longest, format(v).length);
  return Math.max(PAD.left, Math.ceil(longest * 6.5) + 14);
}

/** "Nice" axis maximum and tick step for a positive value. */
export function niceScale(max: number, ticks = 4): { max: number; step: number } {
  if (!(max > 0)) return { max: 1, step: 1 / ticks };
  const raw = max / ticks;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10) * mag;
  return { max: step * Math.ceil(max / step), step };
}

function Axes({ max, step, format, labels, plotW, plotH, left }: { max: number; step: number; format: (n: number) => string; labels: string[]; plotW: number; plotH: number; left: number }) {
  const ticks: number[] = [];
  for (let v = 0; v <= max + step / 1000; v += step) ticks.push(v);
  const every = Math.max(1, Math.ceil(labels.length / 8));
  return (
    <g>
      {ticks.map((t) => {
        const y = PAD.top + plotH - (t / max) * plotH;
        return (
          <g key={t}>
            <line x1={left} x2={left + plotW} y1={y} y2={y} className="chart-grid" />
            <text x={left - 6} y={y + 4} textAnchor="end" className="chart-text">
              {format(t)}
            </text>
          </g>
        );
      })}
      {labels.map((l, i) =>
        i % every === 0 ? (
          <text key={i} x={left + (plotW / labels.length) * (i + 0.5)} y={H - 8} textAnchor="middle" className="chart-text">
            {l.length > 5 ? l.slice(5) : l}
          </text>
        ) : null,
      )}
    </g>
  );
}

export function BarChart({ data, series, format = formatCompact, label }: { data: BarDatum[]; series: Array<{ name: string; className: string }>; format?: (n: number) => string; label: string }) {
  if (data.length === 0) return <p className="muted">No data in this range.</p>;
  const plotH = H - PAD.top - PAD.bottom;
  const totals = data.map((d) => d.values.reduce((a, b) => a + b, 0));
  const { max, step } = niceScale(Math.max(...totals, 0));
  const left = leftFor(format, max, step);
  const plotW = W - left - PAD.right;
  const slot = plotW / data.length;
  const bw = Math.max(2, Math.min(40, slot * 0.7));
  return (
    <figure className="chart">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={label} preserveAspectRatio="xMidYMid meet">
        <Axes max={max} step={step} format={format} labels={data.map((d) => d.label)} plotW={plotW} plotH={plotH} left={left} />
        {data.map((d, i) => {
          let y = PAD.top + plotH;
          const x = left + slot * i + (slot - bw) / 2;
          return (
            <g key={d.label} data-testid="bar">
              <title>{`${d.label}: ${d.values.map((v, k) => `${series[k]?.name ?? ''} ${v}`).join(', ')}`}</title>
              {d.values.map((v, k) => {
                const h = (v / max) * plotH;
                y -= h;
                return h > 0 ? <rect key={k} x={x} y={y} width={bw} height={h} className={series[k]?.className} rx={1.5} /> : null;
              })}
            </g>
          );
        })}
      </svg>
      <Legend series={series} />
    </figure>
  );
}

export function LineChart({ data, format, label, seriesName }: { data: Array<{ label: string; value: number }>; format: (n: number) => string; label: string; seriesName: string }) {
  if (data.length === 0) return <p className="muted">No data in this range.</p>;
  const plotH = H - PAD.top - PAD.bottom;
  const { max, step } = niceScale(Math.max(...data.map((d) => d.value), 0));
  const left = leftFor(format, max, step);
  const plotW = W - left - PAD.right;
  const slot = plotW / data.length;
  const pts = data.map((d, i) => [left + slot * (i + 0.5), PAD.top + plotH - (d.value / max) * plotH] as const);
  const line = pts.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const area = `${line} L${pts[pts.length - 1]![0].toFixed(1)},${PAD.top + plotH} L${pts[0]![0].toFixed(1)},${PAD.top + plotH} Z`;
  return (
    <figure className="chart">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={label}>
        <Axes max={max} step={step} format={format} labels={data.map((d) => d.label)} plotW={plotW} plotH={plotH} left={left} />
        <path d={area} className="chart-area" />
        <path d={line} className="chart-line" fill="none" />
        {pts.map(([x, y], i) => (
          <circle key={i} cx={x} cy={y} r={3} className="chart-dot" data-testid="point">
            <title>{`${data[i]!.label}: ${format(data[i]!.value)}`}</title>
          </circle>
        ))}
      </svg>
      <Legend series={[{ name: seriesName, className: 'chart-swatch-line' }]} />
    </figure>
  );
}

function Legend({ series }: { series: Array<{ name: string; className: string }> }) {
  return (
    <figcaption className="legend">
      {series.map((s) => (
        <span key={s.name}>
          <i className={`swatch ${s.className}`} /> {s.name}
        </span>
      ))}
    </figcaption>
  );
}
