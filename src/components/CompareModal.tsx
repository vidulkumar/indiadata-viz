import { useState, useEffect, useRef } from 'react';
import {
  Region,
  METRIC_CONFIGS,
  ALL_METRIC_KEYS,
  MetricKey,
  BoundaryLevel,
  CustomLayer,
} from '../types';
import { X, ArrowLeftRight, ShieldCheck, ExternalLink } from 'lucide-react';

interface Props {
  isOpen: boolean;
  onClose: () => void;
  regions: Region[];
  regionsReady: boolean;
  initialRegionA?: Region | null;
  customLayers?: CustomLayer[];
}

type CompareCategoryGroup =
  | 'all'
  | 'env_water'
  | 'health_edu'
  | 'safety_infra'
  | 'demographics';

export default function CompareModal({
  isOpen,
  onClose,
  regions,
  regionsReady,
  initialRegionA,
  customLayers = [],
}: Props) {
  const [tierFilter, setTierFilter] = useState<BoundaryLevel | 'all'>('all');
  const [catGroup, setCatGroup] = useState<CompareCategoryGroup>('all');
  const [codeA, setCodeA] = useState<string>(() => new URLSearchParams(window.location.search).get('areaA') || 'dl-nct');
  const [codeB, setCodeB] = useState<string>(() => new URLSearchParams(window.location.search).get('areaB') || 'hr-ggn');
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!isOpen) return;
    const previouslyFocused = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
    closeButtonRef.current?.focus();
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab') return;

      const focusable = Array.from(
        dialogRef.current?.querySelectorAll<HTMLElement>(
          'a[href], area[href], button, input:not([type="hidden"]), select, textarea, iframe, object, embed, summary, [contenteditable="true"], [tabindex]:not([tabindex="-1"])'
        ) ?? []
      ).filter((element) =>
        element.getClientRects().length > 0 &&
        element.tabIndex >= 0 &&
        !element.matches(':disabled') &&
        !element.closest('[aria-hidden="true"], [inert]') &&
        getComputedStyle(element).visibility !== 'hidden'
      );
      if (focusable.length === 0) {
        event.preventDefault();
        dialogRef.current?.focus();
        return;
      }

      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      const activeIsFocusable = active instanceof HTMLElement && focusable.includes(active);
      if (event.shiftKey && (active === first || !activeIsFocusable)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (active === last || !activeIsFocusable)) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      if (previouslyFocused?.isConnected) previouslyFocused.focus();
    };
  }, [isOpen]);

  useEffect(() => {
    if (initialRegionA && regionsReady) {
      const params = new URLSearchParams(window.location.search);
      if (!params.has('areaA')) setCodeA(initialRegionA.code);
      if (!params.has('areaB')) {
        const sameTierPeer = regions.find(
          (r) => r.level === initialRegionA.level && r.code !== initialRegionA.code
        );
        if (sameTierPeer) setCodeB(sameTierPeer.code);
      }
    }
  }, [initialRegionA, regions, regionsReady]);

  const filteredPool =
    tierFilter === 'all' ? regions : regions.filter((r) => r.level === tierFilter);

  useEffect(() => {
    if (!regionsReady || !filteredPool.length) return;
    if (!filteredPool.some((r) => r.code === codeA)) setCodeA(filteredPool[0].code);
    if (!filteredPool.some((r) => r.code === codeB)) setCodeB(filteredPool[Math.min(1, filteredPool.length - 1)].code);
  }, [tierFilter, regions, regionsReady, filteredPool, codeA, codeB]);

  useEffect(() => {
    if (!isOpen || !regionsReady) return;
    const params = new URLSearchParams(window.location.search);
    if (codeA) params.set('areaA', codeA);
    if (codeB) params.set('areaB', codeB);
    const query = params.toString();
    window.history.replaceState({}, '', `${window.location.pathname}${query ? `?${query}` : ''}`);
  }, [isOpen, regionsReady, codeA, codeB]);

  if (!isOpen) return null;

  const regionA = filteredPool.find((r) => r.code === codeA) || filteredPool[0];
  const regionB =
    filteredPool.find((r) => r.code === codeB) ||
    filteredPool[1] ||
    filteredPool[0];

  function handleSwap() {
    if (!regionA || !regionB) return;
    setCodeA(regionB.code);
    setCodeB(regionA.code);
  }

  const visibleMetrics: MetricKey[] = ALL_METRIC_KEYS.filter((key) => {
    const cat = METRIC_CONFIGS[key].category;
    if (catGroup === 'all') return true;
    if (catGroup === 'env_water') return cat === 'environment' || cat === 'water';
    if (catGroup === 'health_edu') return cat === 'health' || cat === 'education';
    if (catGroup === 'safety_infra')
      return cat === 'safety' || cat === 'infrastructure';
    if (catGroup === 'demographics') return cat === 'demographics';
    return true;
  });

  const comparableCustomLayers = customLayers.filter(
    (l) => l.type === 'choropleth' && l.choroplethByDate
  );

  return (
      <div className="compare-overlay fixed inset-0 z-60 flex items-center justify-center p-4" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div ref={dialogRef} tabIndex={-1} className="compare-shell hud-glass w-full max-w-4xl max-h-[92vh] flex flex-col overflow-hidden" role="dialog" aria-modal="true" aria-labelledby="compare-title">
        <div className="px-4 sm:px-6 py-4 border-b border-slate-800 flex items-center justify-between gap-3">
          <div className="min-w-0">
            <h2 id="compare-title" className="text-base font-bold flex items-center gap-2">
              <ArrowLeftRight className="w-5 h-5 text-sky-400 shrink-0" />
              Compare Regions
            </h2>
            <p className="text-xs mt-0.5" style={{ color: 'var(--ink-2)' }}>
              Compare verified civic indicators across regions
            </p>
          </div>
          <button
            ref={closeButtonRef}
            onClick={onClose}
            aria-label="Close comparison"
            title="Close comparison"
            className="hud-btn hud-drawer-close shrink-0 text-slate-400 hover:text-slate-700 dark:hover:text-white p-1 rounded-lg cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-6 overflow-y-auto space-y-5 text-sm">
          {/* Tier Filter Pills + Swap */}
          <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="compare-tier-controls flex items-center gap-1.5">
              <span className="text-xs text-slate-400">Filter Tier:</span>
              {(['all', 'district', 'constituency', 'assembly', 'ward'] as const).map(
                (t) => (
                  <button
                    key={t}
                    onClick={() => setTierFilter(t)}
                    aria-pressed={tierFilter === t}
                    className={`px-2.5 py-1 rounded-lg text-xs font-medium cursor-pointer ${
                      tierFilter === t
                        ? 'bg-emerald-600 text-white'
                        : 'bg-slate-950 text-slate-400 hover:text-white border border-slate-800'
                    }`}
                  >
                    <span className="hidden sm:inline">{t === 'all' ? 'All Tiers' : t.toUpperCase()}</span>
                    <span className="sm:hidden">{t === 'all' ? 'All' : ({ district: 'Dist', constituency: 'PC', assembly: 'AC', ward: 'Ward' } as const)[t]}</span>
                  </button>
                )
              )}
            </div>

            <button
              onClick={handleSwap}
              className="compare-swap flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-200 font-medium cursor-pointer"
            >
              <ArrowLeftRight className="w-3.5 h-3.5 text-sky-400" /> Swap Area A &harr; Area B
            </button>
          </div>

          {/* Selectors + Elected Representative Cards */}
          <div className="compare-area-cards grid grid-cols-1 md:grid-cols-2 gap-4">
            {[
              {
                label: 'Area A',
                reg: regionA,
                setCode: setCodeA,
                border: 'border-emerald-500/40',
                accent: 'text-emerald-400',
              },
              {
                label: 'Area B',
                reg: regionB,
                setCode: setCodeB,
                border: 'border-sky-500/40',
                accent: 'text-sky-400',
              },
            ].map((side) => (
              <div
                key={side.label}
                className={`p-4 rounded-xl bg-slate-950 border ${side.border} space-y-3`}
              >
                <div>
                  <label
                    htmlFor={`compare-region-${side.label === 'Area A' ? 'a' : 'b'}`}
                    className={`text-[10px] uppercase tracking-wider font-semibold ${side.accent} block mb-1`}
                  >
                    {side.label} ({side.reg?.level.toUpperCase()})
                  </label>
                  <select
                    id={`compare-region-${side.label === 'Area A' ? 'a' : 'b'}`}
                    value={side.reg?.code || ''}
                    onChange={(e) => side.setCode(e.target.value)}
                    className="w-full bg-slate-900 border border-slate-700 rounded-lg px-3 py-2 text-xs text-white font-medium"
                  >
                    {filteredPool.map((r) => (
                      <option key={r.code} value={r.code}>{r.name} ({r.level === 'constituency' ? 'PC' : r.level === 'assembly' ? 'AC' : r.level === 'district' ? 'DIST' : 'WARD'})</option>
                    ))}
                  </select>
                </div>

                {side.reg && (
                  <details className="governance-details overflow-hidden p-3 rounded-lg bg-slate-900/90 border border-slate-800 text-xs">
                    <summary className="cursor-pointer font-semibold">Governance &amp; Admin</summary>
                    <div className="mt-2 space-y-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <span className="min-w-0 break-words text-[10px] uppercase tracking-wider text-slate-400 flex items-center gap-1">
                        <ShieldCheck className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                        {side.reg.rep_role || 'Governance'}
                      </span>
                      {side.reg.rep_party && (
                        <span className="max-w-full break-words whitespace-normal leading-tight px-1.5 py-0.5 rounded bg-slate-800 text-[10px] font-semibold text-amber-300">
                          {side.reg.rep_party}
                        </span>
                      )}
                    </div>
                    <div className="font-semibold text-white">
                      {side.reg.rep_name || 'Official Administrative Jurisdiction'}
                    </div>
                    <div className="flex flex-wrap items-center gap-2 pt-1 text-[11px]">
                      {side.reg.rep_source_url && (
                        <a
                          href={side.reg.rep_source_url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 text-emerald-400 hover:underline"
                        >
                          {side.reg.rep_source_label || 'Official Portal'}{' '}
                          <ExternalLink className="w-3 h-3" />
                        </a>
                      )}
                      {side.reg.rep_affidavit_url && (
                        <a
                          href={side.reg.rep_affidavit_url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 text-sky-400 hover:underline"
                        >
                          MyNeta / SEC Roll <ExternalLink className="w-3 h-3" />
                        </a>
                      )}
                    </div>
                    </div>
                  </details>
                )}
              </div>
            ))}
          </div>

          {/* Sector Filter Tabs */}
          <div className="sector-filter-tabs flex flex-wrap items-center gap-1.5 border-b border-slate-800 pb-2.5">
            {(
              [
                { id: 'all', label: `All (${ALL_METRIC_KEYS.length})` },
                { id: 'env_water', label: 'Env & Water' },
                { id: 'health_edu', label: 'Health & Edu' },
                { id: 'safety_infra', label: 'Safety & Fuel' },
                { id: 'demographics', label: 'Demographics' },
              ] as const
            ).map((tab) => (
                <button
                  key={tab.id}
                  onClick={() => setCatGroup(tab.id)}
                  aria-pressed={catGroup === tab.id}
                className={`px-2.5 py-1.5 rounded-lg text-xs font-semibold cursor-pointer transition-colors ${
                  catGroup === tab.id
                    ? 'bg-teal-500 text-slate-950'
                    : 'bg-slate-950 text-slate-400 hover:text-white border border-slate-800'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          {/* Metrics Comparison Bars with % Delta, Polarity Badge & Source Link */}
          {regionA && regionB && (
            <div className="space-y-2.5">
              {visibleMetrics.map((key) => {
                const cfg = METRIC_CONFIGS[key];
                const rawA = key === 'population_density' ? regionA.population_density ?? regionA.density : regionA[key];
                const rawB = key === 'population_density' ? regionB.population_density ?? regionB.density : regionB[key];
                const valA = rawA == null ? null : Number(rawA);
                const valB = rawB == null ? null : Number(rawB);
                const safeA = valA ?? 0;
                const safeB = valB ?? 0;
                const maxVal = Math.max(safeA, safeB, 1);
                const pctA = Math.round((safeA / maxVal) * 100);
                const pctB = Math.round((safeB / maxVal) * 100);
                const deltaPct =
                  valA !== null && valB !== null && valB !== 0 ? (((valA - valB) / valB) * 100).toFixed(1) : null;
                const aIsBetter =
                  valA === null || valB === null || valA === valB || cfg.polarity === 'neutral'
                    ? null
                    : cfg.polarity === 'higher_better'
                      ? valA > valB
                      : valA < valB;

                return (
                  <div
                    key={key}
                    className="p-3 rounded-xl bg-slate-950 border border-slate-800 space-y-1.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <a
                          href={cfg.sourceUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="font-medium text-slate-200 hover:text-teal-400 inline-flex items-center gap-1"
                          title={cfg.sourceLabel}
                        >
                          {cfg.label}
                          <ExternalLink className="w-3 h-3 text-slate-500" />
                        </a>
                        {cfg.dataGovUrl && (
                          <a
                            href={cfg.dataGovUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-[10px] px-1.5 py-0.5 rounded bg-slate-900 text-sky-400 hover:underline inline-flex items-center gap-0.5"
                          >
                            Catalog <ExternalLink className="w-2.5 h-2.5" />
                          </a>
                        )}
                        <span className={`compare-delta ${aIsBetter === null ? 'is-neutral' : aIsBetter ? 'is-better' : 'is-worse'}`}>
                          {deltaPct === null ? '↔ Δ unavailable' : `${aIsBetter ? '▲' : aIsBetter === false ? '▼' : '↔'} ${Number(deltaPct) > 0 ? '+' : ''}${deltaPct}% Δ`}
                        </span>
                      </div>
                    </div>
                    <div className="flex items-center justify-between gap-3 text-xs tabular-nums">
                      <span className="whitespace-nowrap font-semibold text-emerald-400 font-mono">
                        {valA === null ? '—' : `${valA.toLocaleString('en-IN', { maximumFractionDigits: 1 })} ${cfg.unit}`}
                      </span>
                      <span className="whitespace-nowrap font-semibold text-sky-400 font-mono">
                        {valB === null ? '—' : `${valB.toLocaleString('en-IN', { maximumFractionDigits: 1 })} ${cfg.unit}`}
                      </span>
                    </div>
                    <div className="grid grid-cols-2 gap-2 items-center">
                      <div className="h-2 bg-slate-900 rounded-full overflow-hidden flex justify-end">
                        <div
                          className="h-full bg-emerald-500 rounded-full"
                          style={{ width: `${pctA}%` }}
                        />
                      </div>
                      <div className="h-2 bg-slate-900 rounded-full overflow-hidden">
                        <div
                          className="h-full bg-sky-500 rounded-full"
                          style={{ width: `${pctB}%` }}
                        />
                      </div>
                    </div>
                  </div>
                );
              })}

              {/* Any Custom Uploaded Choropleth Layers */}
              {comparableCustomLayers.map((layer) => {
                const dKey = layer.activeDate || layer.availableDates?.[0] || 'Latest';
                const rawA = layer.choroplethByDate?.[dKey]?.[regionA.code];
                const rawB = layer.choroplethByDate?.[dKey]?.[regionB.code];
                const valA = rawA == null ? null : Number(rawA);
                const valB = rawB == null ? null : Number(rawB);
                const maxVal = Math.max(valA ?? 0, valB ?? 0, 1);
                const pctA = Math.round(((valA ?? 0) / maxVal) * 100);
                const pctB = Math.round(((valB ?? 0) / maxVal) * 100);
                return (
                  <div
                    key={layer.id}
                    className="p-3 rounded-xl bg-slate-950 border border-sky-500/30 space-y-1.5"
                  >
                    <div className="flex items-center justify-between text-xs tabular-nums">
                      <span className="font-semibold text-emerald-400 font-mono">
                        {valA === null ? '—' : `${valA.toLocaleString('en-IN')} ${layer.unit}`}
                      </span>
                      <div className="flex items-center gap-2">
                        <span className="font-medium text-sky-400">{layer.name}</span>
                        {layer.sourceUrl && (
                          <a
                            href={layer.sourceUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-slate-400 hover:text-white"
                          >
                            <ExternalLink className="w-3 h-3" />
                          </a>
                        )}
                      </div>
                      <span className="font-semibold text-sky-400 font-mono">
                        {valB === null ? '—' : `${valB.toLocaleString('en-IN')} ${layer.unit}`}
                      </span>
                    </div>
                    <div className="grid grid-cols-2 gap-2 items-center">
                      <div className="h-2 bg-slate-900 rounded-full overflow-hidden flex justify-end">
                        <div
                          className="h-full bg-emerald-500 rounded-full"
                          style={{ width: `${pctA}%` }}
                        />
                      </div>
                      <div className="h-2 bg-slate-900 rounded-full overflow-hidden">
                        <div
                          className="h-full bg-sky-500 rounded-full"
                          style={{ width: `${pctB}%` }}
                        />
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
