import { Region, MetricKey, METRIC_CONFIGS } from '../types';

interface BenchmarkProps {
  region: Region;
  peerRegions: Region[];
  mode: 'radar' | 'bar';
  activeMetrics?: MetricKey[];
}

const DEFAULT_BENCHMARK_KEYS: MetricKey[] = [
  'green_cover_pct',
  'aqi_pm25',
  'groundwater_extraction_pct',
  'hospital_beds_per_10k',
  'pupil_teacher_ratio',
  'literacy_rate',
];

export function BenchmarkChart({
  region,
  peerRegions,
  mode,
  activeMetrics,
}: BenchmarkProps) {
  const safePeers = peerRegions.length > 0 ? peerRegions : [region];

  // Build dynamic list of metrics (active checked metrics + core civic balance, 5 to 7 axes for radar)
  const chosenKeys: MetricKey[] = (() => {
    const merged = new Set<MetricKey>(activeMetrics || []);
    for (const k of DEFAULT_BENCHMARK_KEYS) {
      if (merged.size >= 6) break;
      merged.add(k);
    }
    return Array.from(merged).slice(0, 7);
  })();

  const metrics = chosenKeys.map((key) => {
    const cfg = METRIC_CONFIGS[key];
    const getVal = (r: Region): number | null => {
      const raw = key === 'population_density'
        ? (r.population_density ?? r.density)
        : r[key];
      if (raw === null || raw === undefined) return null;
      const value = Number(raw);
      return Number.isFinite(value) ? value : null;
    };

    const val = getVal(region);
    const peerValues = safePeers.map(getVal).filter((value): value is number => value !== null);
    const mean = peerValues.length
      ? peerValues.reduce((sum, value) => sum + value, 0) / peerValues.length
      : null;
    const peerMax = Math.max(...peerValues, cfg.benchmarkMax || 100, 1);

    return {
      key,
      label: cfg.shortLabel,
      unit: cfg.unit,
      val,
      mean,
      max: peerMax,
    };
  });

  if (mode === 'bar') {
    return (
      <div className="space-y-2.5 pt-1">
        {metrics.map((m) => {
          if (m.val === null || m.mean === null) {
            return (
              <div key={m.key} className="flex items-center justify-between gap-3 border-b pb-2 text-[11px]" style={{ borderColor: 'var(--glass-border)' }}>
                <span className="font-medium" style={{ color: 'var(--ink-2)' }}>{m.label}</span>
                <span style={{ color: 'var(--ink-3)' }}>Data unavailable</span>
              </div>
            );
          }
          const rPct = Math.min(100, Math.max(8, Math.round((m.val / m.max) * 100)));
          const mPct = Math.min(100, Math.max(8, Math.round((m.mean / m.max) * 100)));
          return (
            <div key={m.key} className="space-y-1">
              <div className="flex justify-between text-[11px] tabular-nums">
                <span className="font-medium" style={{ color: 'var(--ink-2)' }}>{m.label}</span>
                <span>
                    <strong style={{ color: 'var(--accent)' }}>
                    {m.val.toLocaleString('en-IN', { maximumFractionDigits: 1 })}{' '}
                    {m.unit}
                  </strong>{' '}
                  <span style={{ color: 'var(--ink-3)' }}>
                    vs avg {m.mean.toLocaleString('en-IN', { maximumFractionDigits: 1 })}
                  </span>
                </span>
              </div>
              <div className="space-y-1">
                <div className="h-1.5 rounded-full overflow-hidden" style={{ background: 'var(--glass-bg-soft)' }}>
                  <div
                    className="h-full rounded-full transition-all"
                    style={{ width: `${rPct}%`, background: 'var(--accent)' }}
                  />
                </div>
                <div className="h-1 rounded-full overflow-hidden" style={{ background: 'var(--glass-bg-soft)' }}>
                  <div
                    className="h-full rounded-full transition-all"
                    style={{ width: `${mPct}%`, background: 'var(--glass-border-strong)' }}
                  />
                </div>
              </div>
            </div>
          );
        })}
      </div>
    );
  }

  // Multi-Axis SVG Radar Chart
  const chartMetrics = metrics.filter((m) => m.val !== null && m.mean !== null);
  if (chartMetrics.length < 3) {
    return (
      <p className="py-5 text-center text-xs" style={{ color: 'var(--ink-3)' }}>
        Not enough comparable metrics are available to draw this chart.
      </p>
    );
  }
  const cx = 115;
  const cy = 95;
  const radius = 62;
  const count = chartMetrics.length;

  const getPoint = (idx: number, norm: number) => {
    const angle = (Math.PI * 2 * idx) / count - Math.PI / 2;
    const r = Math.min(1, Math.max(0.12, norm)) * radius;
    return [cx + r * Math.cos(angle), cy + r * Math.sin(angle)];
  };

  const regionPoly = chartMetrics
    .map((m, i) => getPoint(i, (m.val as number) / m.max).join(','))
    .join(' ');
  const meanPoly = chartMetrics
    .map((m, i) => getPoint(i, (m.mean as number) / m.max).join(','))
    .join(' ');

  return (
    <div className="flex flex-col items-center">
      <svg viewBox="0 0 230 190" className="w-full max-w-[240px] h-46 overflow-visible">
        {[0.33, 0.66, 1].map((step) => (
          <polygon
            key={step}
            points={chartMetrics.map((_, i) => getPoint(i, step).join(',')).join(' ')}
            fill="none"
            stroke="var(--glass-border-strong)"
            strokeWidth="0.8"
            strokeDasharray={step < 1 ? '2 2' : undefined}
          />
        ))}
        {chartMetrics.map((m, i) => {
          const [x, y] = getPoint(i, 1);
          const [lx, ly] = getPoint(i, 1.25);
          return (
            <g key={m.key}>
              <line
                x1={cx}
                y1={cy}
                x2={x}
                y2={y}
                stroke="var(--glass-border-strong)"
                strokeWidth="0.8"
              />
              <text
                x={lx}
                y={ly}
                textAnchor="middle"
                dominantBaseline="middle"
                className="text-[8.5px] font-medium"
                fill="var(--ink-3)"
              >
                {m.label}
              </text>
            </g>
          );
        })}
        <polygon
          points={meanPoly}
          fill="rgba(148, 163, 184, 0.18)"
          stroke="#94a3b8"
          strokeWidth="1.5"
          strokeDasharray="3 2"
        />
        <polygon
          points={regionPoly}
          fill="rgba(16, 185, 129, 0.28)"
          stroke="#10b981"
          strokeWidth="2"
        />
      </svg>
      <div className="flex items-center gap-4 text-[10px] -mt-1" style={{ color: 'var(--ink-3)' }}>
        <span className="flex items-center gap-1">
          <span className="w-2.5 h-2.5 rounded-sm inline-block" style={{ background: 'var(--accent)' }} />
          {region.name}
        </span>
        <span className="flex items-center gap-1">
          <span className="w-2.5 h-0.5 inline-block" style={{ background: 'var(--glass-border-strong)' }} />
          Tier Average ({safePeers.length})
        </span>
      </div>
    </div>
  );
}
