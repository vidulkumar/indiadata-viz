import { useEffect, useMemo, useRef, useState } from 'react';
import { LocateFixed, MapPin, Search, X } from 'lucide-react';
import type { FocusHubKey, Region } from '../types';
import { FOCUS_NCR_HUBS } from '../data/ncrDefaults';

type Pick = { kind: 'hub'; key: FocusHubKey } | { kind: 'region'; region: Region } | { kind: 'coords'; lat: number; lon: number; label: string };

interface Props {
  regions: Region[];
  focusHub: FocusHubKey;
  onClose: () => void;
  onPick: (pick: Pick) => void;
  onGps: () => void;
  onMapPick: () => void;
  gpsStatus: 'detecting' | 'gps' | 'default';
}

export type LocationPick = Pick;

export function LocationPickerModal({ regions, focusHub, onClose, onPick, onGps, onMapPick, gpsStatus }: Props) {
  const [query, setQuery] = useState('');
  const [lat, setLat] = useState('');
  const [lon, setLon] = useState('');
  const [error, setError] = useState('');
  const rootRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const results = useMemo(() => {
    const q = query.trim().toLocaleLowerCase();
    if (!q) return [];
    return regions.filter((r) => [r.name, r.district_name, r.parent_region, r.rep_name, r.code].some((v) => v?.toLocaleLowerCase().includes(q))).slice(0, 25);
  }, [query, regions]);

  useEffect(() => {
    closeRef.current?.focus();
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.stopPropagation(); onClose(); }
      if (event.key === 'Tab' && rootRef.current) {
        const nodes = [...rootRef.current.querySelectorAll<HTMLElement>('button:not(:disabled),input:not(:disabled),[tabindex="0"]')];
        if (!nodes.length) return;
        const first = nodes[0], last = nodes[nodes.length - 1];
        const active = document.activeElement;
        if (active !== first && active !== last && !nodes.includes(active as HTMLElement)) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
        } else if (event.shiftKey && active === first) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      }
    };
    document.addEventListener('keydown', keydown, true);
    return () => document.removeEventListener('keydown', keydown, true);
  }, [onClose]);

  const submitCoords = () => {
    const latitude = Number(lat), longitude = Number(lon);
    if (!lat.trim() || !lon.trim() || !Number.isFinite(latitude) || !Number.isFinite(longitude) || latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
      setError('Enter a valid latitude (−90 to 90) and longitude (−180 to 180).'); return;
    }
    setError('');
    onPick({ kind: 'coords', lat: latitude, lon: longitude, label: `${latitude.toFixed(4)}, ${longitude.toFixed(4)}` });
  };
  const levelLabel = (level: Region['level']) => ({ district: 'DIST', constituency: 'PC', assembly: 'AC', ward: 'WARD' })[level];
  return <div className="location-overlay fixed inset-0 z-[70] flex items-center justify-center p-3 sm:p-5" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
    <section ref={rootRef} role="dialog" aria-modal="true" aria-labelledby="location-title" className="location-shell hud-glass hud-glass-strong w-full max-w-xl overflow-hidden">
      <header className="flex items-center justify-between border-b p-4" style={{ borderColor: 'var(--glass-border)' }}>
        <div><h2 id="location-title" className="text-base font-bold">Choose a location</h2><p className="mt-1 text-xs" style={{ color: 'var(--ink-2)' }}>Set the map focus by district, search, coordinates, or map.</p></div>
        <button ref={closeRef} className="hud-btn hud-drawer-close" aria-label="Close location picker" title="Close location picker" onClick={onClose}><X className="h-4 w-4" /></button>
      </header>
      <div className="hud-scroll max-h-[min(76dvh,680px)] space-y-5 overflow-y-auto p-4">
        <section><h3 className="mb-2 text-xs font-bold uppercase tracking-wide">Your location</h3>
          <div className="flex flex-wrap items-center gap-2"><button className="hud-btn" onClick={onGps}><LocateFixed className="h-4 w-4" />Use GPS</button><span className="text-xs" style={{ color: 'var(--ink-2)' }}>{gpsStatus === 'gps' ? 'GPS location active' : gpsStatus === 'detecting' ? 'Location not yet detected' : 'GPS unavailable or outside the NCR; NCT of Delhi is the fallback.'}</span></div>
        </section>
        <section><h3 className="mb-2 text-xs font-bold uppercase tracking-wide">Quick focus</h3><div className="flex flex-wrap gap-2">
          {FOCUS_NCR_HUBS.filter((hub) => hub.key !== 'current').map((hub) => <button key={hub.key} className="hud-btn" data-active={focusHub === hub.key} aria-pressed={focusHub === hub.key} onClick={() => onPick({ kind: 'hub', key: hub.key })}>{hub.key === 'all' ? 'All NCR' : hub.label}</button>)}
        </div></section>
        <section><label htmlFor="location-search" className="mb-2 block text-xs font-bold uppercase tracking-wide">Search NCR areas</label><div className="relative"><Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2" style={{ color: 'var(--ink-3)' }} /><input id="location-search" className="hud-input h-11 w-full pl-10 pr-3 text-sm" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Name, district, representative, or code" /></div>
          {query && <ul className="mt-2 max-h-52 overflow-y-auto rounded border" style={{ borderColor: 'var(--glass-border)' }}>{results.map((r) => <li key={r.code}><button className="flex min-h-11 w-full items-center justify-between gap-3 px-3 text-left text-sm hover:bg-black/5 dark:hover:bg-white/5" onClick={() => onPick({ kind: 'region', region: r })}><span><span className="font-semibold">{r.name}</span><span className="ml-2 text-xs" style={{ color: 'var(--ink-2)' }}>{r.district_name || r.state}</span></span><span className="hud-chip px-1.5 py-1 text-[10px]">{levelLabel(r.level)}</span></button></li>)}{!results.length && <li className="p-3 text-xs" style={{ color: 'var(--ink-2)' }}>No matching loaded areas.</li>}</ul>}
        </section>
        <section><h3 className="mb-2 text-xs font-bold uppercase tracking-wide">Coordinates</h3><div className="flex flex-wrap gap-2"><input aria-label="Latitude" className="hud-input h-11 min-w-0 flex-1 px-3 text-sm" inputMode="decimal" placeholder="Latitude" value={lat} onChange={(e) => setLat(e.target.value)} /><input aria-label="Longitude" className="hud-input h-11 min-w-0 flex-1 px-3 text-sm" inputMode="decimal" placeholder="Longitude" value={lon} onChange={(e) => setLon(e.target.value)} /><button className="hud-btn" onClick={submitCoords}><MapPin className="h-4 w-4" />Go</button></div>{error && <p role="alert" className="mt-2 text-xs text-red-600">{error}</p>}<p className="mt-2 text-xs" style={{ color: 'var(--ink-2)' }}>Coordinates outside the loaded NCR boundaries can still be viewed; district detection is available inside the NCR.</p></section>
        <button className="hud-btn w-full" onClick={onMapPick}><MapPin className="h-4 w-4" />Pick on map</button>
      </div>
    </section>
  </div>;
}
