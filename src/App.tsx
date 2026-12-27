import { useEffect, useState, useMemo, useRef, useCallback } from 'react';
import {
  BoundaryLevel,
  MetricKey,
  LayerCategory,
  METRIC_CONFIGS,
  ALL_METRIC_KEYS,
  Region,
  AqiStation,
  CustomLayer,
  AqiDisplayMode,
  FocusHubKey,
  CommunityCatalogLayer,
  LiveSourceConfig,
  VIRIDIS_TEAL_AMBER,
  VerifiedOverlayLayerConfig,
  VerifiedPointFeature,
  VerifiedLineCorridor,
} from './types';
import {
  FOCUS_NCR_HUBS,
  CPCB_SOURCE_URL,
  CPCB_DATAGOV_URL,
  getRegionMetricSource,
} from './data/ncrDefaults';
import { UploadDataPage } from './components/UploadDataPage';
import { LocationPickerModal, LocationPick } from './components/LocationPickerModal';
import CompareModal from './components/CompareModal';
import { BenchmarkChart } from './components/CivicCharts';
import { applyLiveData, fetchLiveRows } from './lib/liveSource';
import {
  Map as MapIcon,
  Layers,
  Upload,
  Search,
  Sun,
  Moon,
  ArrowLeftRight,
  ExternalLink,
  CheckCircle2,
  ShieldCheck,
  LocateFixed,
  BarChart3,
  Info,
  Sliders,
  Filter,
  Check,
  X,
  Sparkles,
  PanelLeftClose,
  PanelLeftOpen,
  ChevronUp,
  ChevronDown,
  Compass,
  Plus,
  Minus,
  CircleAlert,
  RefreshCw,
  Database,
  Download,
} from 'lucide-react';

declare global {
  interface Window {
    maplibregl: any;
  }
}

const DARK_STYLE = 'https://tiles.openfreemap.org/styles/fiord';
const LIGHT_STYLE = 'https://tiles.openfreemap.org/styles/positron';

type LayerCategoryFilter =
  | 'all'
  | 'env_water'
  | 'health_edu'
  | 'transit_infra'
  | 'safety_census'
  | 'uploaded';

interface UnifiedCatalogItem {
  id: string;
  kind: 'builtin-metric' | 'builtin-overlay' | 'custom';
  metricKey?: MetricKey;
  overlayConfig?: VerifiedOverlayLayerConfig;
  customLayer?: CustomLayer;
  title: string;
  shortTitle: string;
  category: LayerCategory;
  categoryLabel: string;
  geometryLabel: string;
  unit: string;
  publisher: string;
  sourceUrl: string;
  dataGovUrl?: string;
  description?: string;
  checked: boolean;
  opacity: number;
  color: string;
  supportsMapFill: boolean;
}

function getColorForValue(val: number, stops: [number, string][]): string {
  for (let i = stops.length - 1; i >= 0; i--) {
    if (val >= stops[i][0]) return stops[i][1];
  }
  return stops[0]?.[1] || '#14b8a6';
}

function pointInRing(pt: [number, number], ring: number[][]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0],
      yi = ring[i][1];
    const xj = ring[j][0],
      yj = ring[j][1];
    const intersect =
      yi > pt[1] !== yj > pt[1] &&
      pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi || 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function pointInGeometry(pt: [number, number], geom: any): boolean {
  if (!geom) return false;
  if (geom.type === 'Polygon') {
    return pointInRing(pt, geom.coordinates[0] || []);
  }
  if (geom.type === 'MultiPolygon') {
    return geom.coordinates.some((poly: number[][][]) => pointInRing(pt, poly[0] || []));
  }
  return false;
}

const isLocalhost =
  typeof window !== 'undefined' &&
  (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1');

export function App() {
  const [currentPage, setCurrentPage] = useState<'map' | 'upload'>(() =>
    typeof window !== 'undefined' && window.location.pathname === '/upload'
      ? 'upload'
      : 'map'
  );

  const navigateTo = useCallback((page: 'map' | 'upload') => {
    setCurrentPage(page);
    if (typeof window !== 'undefined') {
        const targetPath = page === 'upload' ? '/upload' : '/';
        if (window.location.pathname !== targetPath) {
          window.history.pushState({}, '', `${targetPath}${window.location.search}`);
      }
    }
  }, []);

  useEffect(() => {
    const onPopState = () => {
      setCurrentPage(window.location.pathname === '/upload' ? 'upload' : 'map');
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  // Theme & Map state
  const [isDarkMode, setIsDarkMode] = useState<boolean>(() => new URLSearchParams(window.location.search).get('theme') === 'dark');
  const [boundaryLevel, setBoundaryLevel] = useState<BoundaryLevel>(() => {
    const value = new URLSearchParams(window.location.search).get('tier');
    return value === 'constituency' || value === 'assembly' || value === 'ward' ? value : 'district';
  });
  const [focusHub, setFocusHub] = useState<FocusHubKey>(() => {
    const value = new URLSearchParams(window.location.search).get('focus');
    if (FOCUS_NCR_HUBS.some((hub) => hub.key === value)) return value as FocusHubKey;
    try {
      const saved = JSON.parse(localStorage.getItem('indiadata_manual_location') || 'null');
      if (FOCUS_NCR_HUBS.some((hub) => hub.key === saved?.focusHub)) return saved.focusHub;
    } catch { /* ignore invalid saved location */ }
    return 'current';
  });
  const [detectedDistrictCode, setDetectedDistrictCode] = useState<string>('dl-nct');
  const [detectedDistrictName, setDetectedDistrictName] = useState<string>('NCT of Delhi');
  const [gpsStatus, setGpsStatus] = useState<'detecting' | 'gps' | 'default'>('detecting');
  const [isLocationOpen, setIsLocationOpen] = useState(false);
  const [isMapPickingLocation, setIsMapPickingLocation] = useState(false);
  const isMapPickingLocationRef = useRef(false);
  const handleLocationPickRef = useRef<(pick: LocationPick) => void>(() => {});
  const [manualCoordinate, setManualCoordinate] = useState<[number, number] | null>(null);
  const initialLocationSource = (() => {
    try {
      const focusParam = new URLSearchParams(window.location.search).get('focus');
      if (focusParam && focusParam !== 'current' && FOCUS_NCR_HUBS.some((h) => h.key === focusParam)) return 'manual';
      if (localStorage.getItem('indiadata_manual_location')) return 'manual';
    } catch { /* ignore storage errors */ }
    return 'auto';
  })() as 'auto' | 'gps' | 'manual' | 'default';
  const [locationSource, setLocationSource] = useState<'auto' | 'gps' | 'manual' | 'default'>(initialLocationSource);
  const locationSourceRef = useRef<'auto' | 'gps' | 'manual' | 'default'>(initialLocationSource);
  const updateLocationSource = useCallback((source: 'auto' | 'gps' | 'manual' | 'default') => {
    locationSourceRef.current = source;
    setLocationSource(source);
  }, []);
  const locationModalTriggerRef = useRef<HTMLElement | null>(null);

  // Default selected metrics: Green Cover (ISFR 2023) & CPCB Air Quality
  const [activeMetric, setActiveMetric] = useState<MetricKey>(() => {
    const value = new URLSearchParams(window.location.search).get('metric') as MetricKey | null;
    return value && ALL_METRIC_KEYS.includes(value) ? value : 'green_cover_pct';
  });
  const [activeLens, setActiveLens] = useState<string>(() => {
    const value = new URLSearchParams(window.location.search).get('lens');
    return ['balanced', 'environment', 'wellbeing', 'opportunity', 'safety'].includes(value || '') ? value! : 'balanced';
  });
  const [selectedMetrics, setSelectedMetrics] = useState<MetricKey[]>(() => {
    const params = new URLSearchParams(window.location.search);
    const lens = params.get('lens');
    const urlMetrics = params.get('metrics')?.split(',') as MetricKey[] | undefined;
    if (urlMetrics?.length && urlMetrics.every((metric) => ALL_METRIC_KEYS.includes(metric))) return urlMetrics;
    const presets: Record<string, MetricKey[]> = {
      environment: ['green_cover_pct', 'aqi_pm25', 'groundwater_extraction_pct'],
      wellbeing: ['clean_fuel_pct', 'piped_water_pct', 'stunting_pct', 'hospital_beds_per_10k'],
      opportunity: ['pupil_teacher_ratio', 'literacy_rate', 'population_density'],
      safety: ['crime_rate_per_lakh', 'sex_ratio', 'population_density'],
    };
    return presets[lens || ''] || ['green_cover_pct', 'aqi_pm25'];
  });
  const [metricOpacities, setMetricOpacities] = useState<Record<MetricKey, number>>(() => {
    const init = {} as Record<MetricKey, number>;
    for (const k of ALL_METRIC_KEYS) {
      init[k] = k === 'aqi_pm25' ? 0.78 : k === 'green_cover_pct' ? 0.62 : 0.68;
    }
    return init;
  });

  // Verified Spatial Overlay Layers state (loaded from Database via /api/spatial-layers)
  const [verifiedOverlayLayers, setVerifiedOverlayLayers] = useState<
    VerifiedOverlayLayerConfig[]
  >([]);
  const verifiedOverlayLayersRef = useRef<VerifiedOverlayLayerConfig[]>([]);
  useEffect(() => {
    verifiedOverlayLayersRef.current = verifiedOverlayLayers;
  }, [verifiedOverlayLayers]);

  const [activeOverlayIds, setActiveOverlayIds] = useState<string[]>([]);
  const [overlayOpacities, setOverlayOpacities] = useState<Record<string, number>>({});

  const [showAqiLayer, setShowAqiLayer] = useState<boolean>(() =>
    selectedMetrics.includes('aqi_pm25')
  );
  const [aqiDisplayMode, setAqiDisplayMode] = useState<AqiDisplayMode>('both');

  // Left Panel Search & Category Filter
  const [layerSearchQuery, setLayerSearchQuery] = useState<string>('');
  const [layerCategoryFilter, setLayerCategoryFilter] =
    useState<LayerCategoryFilter>('all');

  // Region, Station & Verified Overlay Feature Selection
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [selectedRegion, setSelectedRegion] = useState<Region | null>(null);
  const requestedRegionCodeRef = useRef<string | null>(
    typeof window !== 'undefined' ? new URLSearchParams(window.location.search).get('region') : null
  );
  const [selectedStation, setSelectedStation] = useState<AqiStation | null>(null);
  const [selectedOverlayPoint, setSelectedOverlayPoint] = useState<{
    point: VerifiedPointFeature;
    layer: VerifiedOverlayLayerConfig;
  } | null>(null);
  const [selectedTransitLine, setSelectedTransitLine] = useState<{
    line: VerifiedLineCorridor;
    layer: VerifiedOverlayLayerConfig;
  } | null>(null);

  const [hoveredFeature, setHoveredFeature] = useState<{
    region: Region;
    x: number;
    y: number;
  } | null>(null);
  const [hoveredStation, setHoveredStation] = useState<{
    station: AqiStation;
    x: number;
    y: number;
  } | null>(null);
  const [hoveredOverlayPoint, setHoveredOverlayPoint] = useState<{
    point: VerifiedPointFeature;
    layer: VerifiedOverlayLayerConfig;
    x: number;
    y: number;
  } | null>(null);

  const [chartMode, setChartMode] = useState<'radar' | 'bar'>('radar');

  // HUD / responsive sheet state
  const [isLayerDrawerOpen, setIsLayerDrawerOpen] = useState<boolean>(false);
  const [isInspectorOpen, setIsInspectorOpen] = useState<boolean>(false);
  const [statsTrayOpen, setStatsTrayOpen] = useState<boolean>(false);
  const [mobileSheetSnap, setMobileSheetSnap] = useState<'peek' | 'half' | 'full'>('peek');
  const [mobileTab, setMobileTab] = useState<'layers' | 'inspect' | 'stats'>('layers');
  const [isMobileHudMinimized, setIsMobileHudMinimized] = useState<boolean>(false);
  const [isDesktopViewport, setIsDesktopViewport] = useState<boolean>(() =>
    typeof window !== 'undefined' && window.matchMedia('(min-width: 1024px)').matches
  );

  // Boundaries & Data state
  const [regionsByTier, setRegionsByTier] = useState<Record<BoundaryLevel, Region[]>>({
    district: [],
    constituency: [],
    assembly: [],
    ward: [],
  });
  const [, setLoadingTier] = useState<boolean>(true);
  const [boundaryStatus, setBoundaryStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [boundaryError, setBoundaryError] = useState<string | null>(null);
  const [boundaryReloadKey, setBoundaryReloadKey] = useState<number>(0);

  // Mobile sheet drag state
  const sheetRef = useRef<HTMLElement | null>(null);
  const sheetDragRef = useRef<{
    startY: number;
    startHeight: number;
    moved: boolean;
    pointerId: number;
  } | null>(null);

  // Verified CPCB stations loaded from Database + optional live sync from data.gov.in
  const [aqiStations, setAqiStations] = useState<AqiStation[]>([]);
  const [syncingLiveAqi, setSyncingLiveAqi] = useState<boolean>(false);
  const [liveAqiMessage, setLiveAqiMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  // Uploaded / Community Layers (zero mock layers)
  const [customLayers, setCustomLayers] = useState<CustomLayer[]>([]);
  const [activeCustomChoroplethId, setActiveCustomChoroplethId] = useState<string | null>(
    null
  );

  // Compare Modal
  const [isCompareOpen, setIsCompareOpen] = useState<boolean>(() => {
    const params = new URLSearchParams(window.location.search);
    return Boolean(params.get('areaA')?.trim() || params.get('areaB')?.trim());
  });
  const initialCompareUrlCheckedRef = useRef<boolean>(false);

  // MapLibre refs
  const mapContainerRef = useRef<HTMLDivElement | null>(null);
  const hudHeaderRef = useRef<HTMLElement | null>(null);
  const locationMarkerRef = useRef<any>(null);
  const mapRef = useRef<any>(null);
  const mapReadyRef = useRef<boolean>(false);
  const [mapStyleReady, setMapStyleReady] = useState(false);
  const [mapIdle, setMapIdle] = useState(false);
  const stationMarkersRef = useRef<any[]>([]);
  const overlayMarkersRef = useRef<any[]>([]);
  const customPointMarkersRef = useRef<any[]>([]);
  const allRegionsRef = useRef<Region[]>([]);

  // Reveal the inspector on desktop and open the Inspect tab on mobile/tablet.
  const openInspector = useCallback(() => {
    setIsLayerDrawerOpen(false);
    setIsInspectorOpen(true);
    setMobileTab('inspect');
    setMobileSheetSnap('half');
    const map = mapRef.current;
    if (map) {
      const mobile = window.matchMedia('(max-width: 1023px)').matches;
      map.easeTo({
        padding: mobile
          ? { top: 120, right: 16, bottom: Math.round(window.innerHeight * 0.45), left: 16 }
          : { top: 76, right: 392, bottom: 16, left: 16 },
        duration: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 350,
      });
    }
  }, []);

  const closeInspector = useCallback(() => {
    setIsInspectorOpen(false);
    setMobileTab('layers');
    setMobileSheetSnap('peek');
    const map = mapRef.current;
    if (map) map.easeTo({
      padding: { top: 16, right: 16, bottom: 16, left: 16 },
      duration: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 300,
    });
  }, []);

  const openLayers = useCallback(() => {
    setIsInspectorOpen(false);
    const nextOpen = !isLayerDrawerOpen;
    setIsLayerDrawerOpen(nextOpen);
    setMobileTab('layers');
    const map = mapRef.current;
    if (map) {
      map.easeTo({
        padding: nextOpen
          ? { top: 108, right: 16, bottom: 16, left: 416 }
          : { top: 16, right: 16, bottom: 16, left: 16 },
        duration: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 350,
      });
    }
  }, [isLayerDrawerOpen]);

  const closeCompare = useCallback(() => {
    setIsCompareOpen(false);
    const params = new URLSearchParams(window.location.search);
    params.delete('areaA');
    params.delete('areaB');
    const query = params.toString();
    window.history.replaceState({}, '', `${window.location.pathname}${query ? `?${query}` : ''}`);
  }, []);

  // ─── 1. Load Verified GIS Boundaries & Spatial Layers via Database APIs ──────
  const fetchTierBoundaries = useCallback(
    async (tier: BoundaryLevel): Promise<Region[]> => {
      const endpoint = isLocalhost
        ? `/api/local/boundaries?level=${tier}`
        : `/api/boundaries?level=${tier}`;
      const apiRes = await fetch(endpoint, { headers: { Accept: 'application/json' } });
      const contentType = apiRes.headers.get('content-type') || '';
      if (!apiRes.ok) {
        let detail = `HTTP ${apiRes.status}`;
        try {
          const body = await apiRes.json();
          if (body && typeof body.error === 'string') detail = body.error;
        } catch {
          // non-JSON error response
        }
        throw new Error(`Boundary API (${tier}): ${detail}`);
      }
      if (!contentType.includes('json')) {
        throw new Error(
          `Boundary API (${tier}) returned ${contentType || 'non-JSON content'} — the spatial database is unreachable.`
        );
      }
      const fc = await apiRes.json();
      if (fc && typeof fc.error === 'string') {
        throw new Error(fc.error);
      }
      if (Array.isArray(fc.features) && fc.features.length > 0) {
        return fc.features.map((f: any) => ({
          ...f.properties,
          geojson: f.geometry,
        }));
      }
      return [];
    },
    []
  );

  // Load Spatial Overlay Layers & CPCB Stations from Database (/api/spatial-layers)
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const endpoint = isLocalhost
          ? '/api/local/spatial-layers'
          : '/api/spatial-layers';
        const res = await fetch(endpoint);
        if (!res.ok) return;
        const data = await res.json();
        if (cancelled) return;
        if (Array.isArray(data.overlayLayers)) {
          setVerifiedOverlayLayers(data.overlayLayers);
          const initOpacities: Record<string, number> = {};
          for (const ov of data.overlayLayers) {
            initOpacities[ov.id] = ov.defaultOpacity ?? 0.9;
          }
          setOverlayOpacities((prev) => ({ ...initOpacities, ...prev }));
        }
        if (Array.isArray(data.cpcbStations) && data.cpcbStations.length > 0) {
          setAqiStations(data.cpcbStations);
        }
      } catch (err) {
        console.error('Failed to load spatial layers from DB API:', err);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoadingTier(true);
      setBoundaryStatus('loading');
      setBoundaryError(null);
      try {
        const districts = await fetchTierBoundaries('district');
        if (cancelled) return;
        setRegionsByTier((prev) => ({ ...prev, district: districts }));
        if (districts.length > 0) {
          const defaultDist =
            districts.find((d) => d.code === 'dl-nct') || districts[0];
          if (!requestedRegionCodeRef.current) setSelectedRegion(defaultDist);
        }
        setLoadingTier(false);

        const [pcs, acs, wards] = await Promise.all([
          fetchTierBoundaries('constituency'),
          fetchTierBoundaries('assembly'),
          fetchTierBoundaries('ward'),
        ]);
        if (cancelled) return;
        setRegionsByTier({
          district: districts,
          constituency: pcs,
          assembly: acs,
          ward: wards,
        });
        setBoundaryStatus('ready');
      } catch (err) {
        if (cancelled) return;
        console.error('Failed to load boundary tiers from DB API:', err);
        setBoundaryError(
          err instanceof Error ? err.message : 'Could not load verified boundary data.'
        );
        setBoundaryStatus('error');
        setLoadingTier(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [fetchTierBoundaries, boundaryReloadKey]);

  // Load user-uploaded layers
  useEffect(() => {
    (async () => {
      try {
        const endpoint = isLocalhost
          ? '/api/local/community-layers'
          : '/api/community-layers';
        const res = await fetch(endpoint);
        if (!res.ok) return;
        const data = await res.json();
        const records: CommunityCatalogLayer[] = Array.isArray(data.records)
          ? data.records
          : Array.isArray(data)
            ? data
            : [];

        const validLayers: CustomLayer[] = records
          .filter(
            (r) =>
              r.category !== 'archived' &&
              r.slug !== 'ncr-assembly-crime-index-2024-2025' &&
              r.slug !== 'ncr-district-winter-pm25-progression'
          )
          .map((r) => {
            const dates =
              Array.isArray(r.available_dates) && r.available_dates.length > 0
                ? r.available_dates
                : Object.keys(r.choropleth_by_date || {});
            const activeDate = dates[dates.length - 1] || 'Latest';
            const isLive = r.source_mode === 'live' && Boolean(r.live_config);
            return {
              id: r.slug,
              slug: r.slug,
              sourceMode: isLive ? 'live' : 'snapshot',
              liveConfig: isLive ? (r.live_config as LiveSourceConfig) : undefined,
              liveLoaded: false,
              liveInfo: isLive ? { state: 'idle' } : undefined,
              name: r.name,
              description: r.description || '',
              methodology: r.methodology || '',
              targetState: r.target_state || 'All NCR',
              type: r.layer_type,
              boundaryLevel: (r.boundary_level as BoundaryLevel) || 'district',
              category: r.category,
              metricLabel: r.metric_label,
              unit: r.unit,
              publisher: r.publisher,
              sourceUrl: r.source_url,
              license: r.license,
              color: r.color || '#14b8a6',
              visible: false,
              opacity: 0.75,
              featureCount: r.feature_count,
              availableDates: dates,
              activeDate,
              choroplethByDate: r.choropleth_by_date || {},
              pointsByDate: r.points_by_date || {},
              geojson: { type: 'FeatureCollection', features: [] },
            };
          });

        setCustomLayers(validLayers);
      } catch {
        // ignore
      }
    })();
  }, []);

  // Live-linked layers: rows are pulled from the source portal when the layer is shown and
  // joined to the standard boundary codes in memory. Nothing is written back to the database.
  const liveInFlightRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const pending = customLayers.filter(
      (l) =>
        l.sourceMode === 'live' &&
        l.visible &&
        !l.liveLoaded &&
        l.liveConfig &&
        l.liveInfo?.state !== 'error' &&
        !liveInFlightRef.current.has(l.id)
    );
    for (const layer of pending) {
      const cfg = layer.liveConfig as LiveSourceConfig;
      const tier = regionsByTier[layer.boundaryLevel || 'district'] || [];
      if (layer.type === 'choropleth' && tier.length === 0) continue; // boundaries still loading

      liveInFlightRef.current.add(layer.id);
      setCustomLayers((prev) =>
        prev.map((x) => (x.id === layer.id ? { ...x, liveInfo: { state: 'loading' } } : x))
      );
      fetchLiveRows(cfg, { maxRows: cfg.maxRows ?? 2000 })
        .then((res) => {
          setCustomLayers((prev) =>
            prev.map((x) => (x.id === layer.id ? applyLiveData(x, res.rows, tier) : x))
          );
        })
        .catch((err: unknown) => {
          setCustomLayers((prev) =>
            prev.map((x) =>
              x.id === layer.id
                ? {
                    ...x,
                    liveInfo: {
                      state: 'error',
                      message: err instanceof Error ? err.message : 'Could not reach the source portal',
                    },
                  }
                : x
            )
          );
        })
        .finally(() => {
          liveInFlightRef.current.delete(layer.id);
        });
    }
  }, [customLayers, regionsByTier]);

  // Detect user's current district via GPS + Point-in-Polygon check
  useEffect(() => {
    const districts = regionsByTier.district;
    if (districts.length === 0) return;
    const focusParam = new URLSearchParams(window.location.search).get('focus');
    const hasValidFocusParam = FOCUS_NCR_HUBS.some((hub) => hub.key === focusParam);
    if (locationSourceRef.current === 'manual' || hasValidFocusParam) return;
    if (!navigator.geolocation) {
      setGpsStatus('default');
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const pt: [number, number] = [pos.coords.longitude, pos.coords.latitude];
        const found = districts.find((d) => pointInGeometry(pt, d.geojson));
        if (found) {
          setDetectedDistrictCode(found.code);
          setDetectedDistrictName(found.name);
          setGpsStatus('gps');
          if (locationSourceRef.current !== 'manual') updateLocationSource('gps');
          if (!requestedRegionCodeRef.current && locationSourceRef.current !== 'manual') setSelectedRegion(found);
        } else {
          setGpsStatus('default');
          if (locationSourceRef.current !== 'manual') updateLocationSource('default');
        }
      },
      () => {
        setGpsStatus('default');
        if (locationSourceRef.current !== 'manual') updateLocationSource('default');
      },
      { timeout: 5000 }
    );
  }, [regionsByTier.district]);

  const allRegions = useMemo(
    () => [
      ...regionsByTier.district,
      ...regionsByTier.constituency,
      ...regionsByTier.assembly,
      ...regionsByTier.ward,
    ],
    [regionsByTier]
  );

  // If URL areaA/areaB auto-opened Compare on load, close it if neither code matches a loaded region
  useEffect(() => {
    if (initialCompareUrlCheckedRef.current) return;
    if (boundaryStatus !== 'ready' || allRegions.length === 0) return;
    initialCompareUrlCheckedRef.current = true;
    const params = new URLSearchParams(window.location.search);
    const rawA = params.get('areaA')?.trim();
    const rawB = params.get('areaB')?.trim();
    if (!rawA && !rawB) return;
    const validCodes = new Set(allRegions.map((r) => r.code));
    if ((rawA && validCodes.has(rawA)) || (rawB && validCodes.has(rawB))) return;
    closeCompare();
  }, [boundaryStatus, allRegions, closeCompare]);

  const restoredManualLocationRef = useRef(false);
  useEffect(() => {
    if (!allRegions.length || restoredManualLocationRef.current) return;
    try {
      const params = new URLSearchParams(window.location.search);
      const focusParam = params.get('focus');
      const hasValidFocusParam = Boolean(focusParam && FOCUS_NCR_HUBS.some((hub) => hub.key === focusParam));
      const hasUrlRegion = Boolean(params.get('region'));
      const hasUrlTier = Boolean(params.get('tier'));
      const hasUrlCenter = Boolean(params.get('center'));
      const saved = JSON.parse(localStorage.getItem('indiadata_manual_location') || 'null');
      const effectiveHub = hasValidFocusParam
        ? (focusParam as FocusHubKey)
        : (saved?.focusHub && FOCUS_NCR_HUBS.some((hub) => hub.key === saved.focusHub) ? saved.focusHub as FocusHubKey : null);

      if (!saved && (!hasValidFocusParam || focusParam === 'current')) return;

      restoredManualLocationRef.current = true;
      if (effectiveHub && effectiveHub !== 'current') {
        updateLocationSource('manual');
        setFocusHub(effectiveHub);
      }
      if (saved?.kind === 'region' && !hasUrlRegion && !hasUrlTier) {
        updateLocationSource('manual');
        const region = allRegions.find((r) => r.code === saved.regionCode);
        if (region) {
          setSelectedRegion(region);
          setBoundaryLevel(region.level);
          if (!hasUrlCenter && region.center && mapRef.current) {
            mapRef.current.jumpTo({ center: region.center, zoom: region.level === 'district' ? 10.3 : 11.4 });
          }
        }
      } else if (saved?.kind === 'coords' && !hasUrlRegion && !hasUrlTier && Number.isFinite(saved.lat) && Number.isFinite(saved.lon)) {
        updateLocationSource('manual');
        const point: [number, number] = [saved.lon, saved.lat];
        setManualCoordinate(point);
        const district = regionsByTier.district.find((r) => pointInGeometry(point, r.geojson));
        if (district) { setDetectedDistrictCode(district.code); setDetectedDistrictName(district.name); }
        else setSelectedRegion(null);
        const region = allRegions.find((r) => r.code === saved.regionCode) || district;
        if (region) { setSelectedRegion(region); setBoundaryLevel(region.level); }
        if (!hasUrlCenter && mapRef.current) {
          mapRef.current.jumpTo({ center: point, zoom: 11 });
        }
      } else if (effectiveHub && effectiveHub !== 'current') {
        const hubCfg = FOCUS_NCR_HUBS.find((h) => h.key === effectiveHub);
        if (hubCfg?.regionCode) {
          const dist = regionsByTier.district.find((d) => d.code === hubCfg.regionCode);
          if (dist) {
            setDetectedDistrictCode(dist.code);
            setDetectedDistrictName(dist.name);
            if (!hasUrlRegion && !hasUrlTier && !requestedRegionCodeRef.current) {
              setSelectedRegion(dist);
            }
          }
        }
        if (hubCfg && !hasUrlCenter && mapRef.current) {
          mapRef.current.jumpTo({ center: hubCfg.center, zoom: hubCfg.zoom });
        }
      }
    } catch { /* ignore invalid saved location */ }
  }, [allRegions, regionsByTier.district, updateLocationSource]);

  useEffect(() => {
    allRegionsRef.current = allRegions;
  }, [allRegions]);

  // Filter current tier regions by Focus Hub (Current Location District by default)
  const activeTierRegions = useMemo(() => {
    const raw = regionsByTier[boundaryLevel] || [];
    if (focusHub === 'all') return raw;

    const targetCode = focusHub === 'current' ? detectedDistrictCode : focusHub;
    const hubCfg = FOCUS_NCR_HUBS.find((h) => h.regionCode === targetCode);
    const parentName = hubCfg?.parentMatch || detectedDistrictName;

    return raw.filter((r) => {
      if (r.level === 'district') return r.code === targetCode;
      return (
        r.parent_region === parentName ||
        r.state === parentName ||
        r.district_name?.toLowerCase() === parentName.toLowerCase()
      );
    });
  }, [regionsByTier, boundaryLevel, focusHub, detectedDistrictCode, detectedDistrictName]);

  const searchedRegions = useMemo(() => {
    if (!searchQuery.trim()) return activeTierRegions;
    const q = searchQuery.toLowerCase().trim();
    return activeTierRegions.filter(
      (r) =>
        r.name.toLowerCase().includes(q) ||
        r.state.toLowerCase().includes(q) ||
        (r.rep_name || '').toLowerCase().includes(q) ||
        r.code.toLowerCase().includes(q)
    );
  }, [activeTierRegions, searchQuery]);

  // Active Custom Choropleth Layer
  const activeCustomChoropleth = useMemo(() => {
    if (activeCustomChoroplethId) {
      const found = customLayers.find(
        (l) => l.id === activeCustomChoroplethId && l.visible && l.type === 'choropleth'
      );
      if (found) return found;
    }
    return customLayers.find((l) => l.visible && l.type === 'choropleth') || null;
  }, [customLayers, activeCustomChoroplethId]);

  // Active Choropleth Fill Opacity
  const activeChoroplethOpacity = useMemo(() => {
    if (activeCustomChoropleth) {
      return activeCustomChoropleth.opacity ?? 0.72;
    }
    if (selectedMetrics.includes(activeMetric)) {
      return metricOpacities[activeMetric] ?? 0.68;
    }
    const firstCheckedChoropleth =
      selectedMetrics.find((m) => m !== 'aqi_pm25') || selectedMetrics[0];
    if (firstCheckedChoropleth) {
      return metricOpacities[firstCheckedChoropleth] ?? 0.68;
    }
    return 0.08;
  }, [activeCustomChoropleth, selectedMetrics, activeMetric, metricOpacities]);

  // Effective Metric Key coloring the polygons
  const effectiveChoroplethMetric = useMemo<MetricKey | null>(() => {
    if (activeCustomChoropleth) return null;
    if (selectedMetrics.includes(activeMetric)) return activeMetric;
    const fallback = selectedMetrics.find((k) => k !== 'aqi_pm25') || selectedMetrics[0];
    return fallback || null;
  }, [activeCustomChoropleth, selectedMetrics, activeMetric]);

  const hasActiveChoropleth = Boolean(activeCustomChoropleth || selectedMetrics.length > 0);

  const getRegionChoroplethValue = useCallback(
    (region: Region): number => {
      if (
        activeCustomChoropleth &&
        activeCustomChoropleth.boundaryLevel === region.level &&
        activeCustomChoropleth.choroplethByDate
      ) {
        const dateKey =
          activeCustomChoropleth.activeDate ||
          activeCustomChoropleth.availableDates?.[0] ||
          'Latest';
        const val = activeCustomChoropleth.choroplethByDate[dateKey]?.[region.code];
        if (typeof val === 'number') return val;
      }
      const mKey = effectiveChoroplethMetric || 'green_cover_pct';
      if (mKey === 'population_density') {
        return Number(region.population_density || region.density || 0);
      }
      return Number(region[mKey] ?? 0);
    },
    [activeCustomChoropleth, effectiveChoroplethMetric]
  );

  // ─── Unified Left-Panel Catalog (Checked on Top, then Alphabetical A→Z) ────
  const unifiedCatalogItems = useMemo<UnifiedCatalogItem[]>(() => {
    // 1. All 13 Verified Built-in Choropleth Metrics
    const builtins: UnifiedCatalogItem[] = ALL_METRIC_KEYS.map((key) => {
      const cfg = METRIC_CONFIGS[key];
      const checked =
        key === 'aqi_pm25'
          ? selectedMetrics.includes('aqi_pm25') || showAqiLayer
          : selectedMetrics.includes(key);

      return {
        id: `builtin-${key}`,
        kind: 'builtin-metric',
        metricKey: key,
        title: cfg.label,
        shortTitle: cfg.shortLabel,
        category: cfg.category,
        categoryLabel: cfg.categoryLabel,
        geometryLabel:
          key === 'aqi_pm25' ? 'Stations + IDW + Fill' : 'Polygon Choropleth',
        unit: cfg.unit,
        publisher: cfg.sourceLabel,
        sourceUrl: cfg.sourceUrl,
        dataGovUrl: cfg.dataGovUrl,
        description: cfg.description,
        checked,
        opacity: metricOpacities[key] ?? 0.68,
        color: cfg.stops[2]?.[1] || '#10b981',
        supportsMapFill: true,
      };
    });

    // 2. All 5 Verified Spatial Overlay Layers (GPS Points & Transit Line Networks loaded from DB)
    const overlays: UnifiedCatalogItem[] = verifiedOverlayLayers.map((ov) => ({
      id: `overlay-${ov.id}`,
      kind: 'builtin-overlay',
      overlayConfig: ov,
      title: ov.title,
      shortTitle: ov.shortTitle,
      category: ov.category,
      categoryLabel: ov.categoryLabel,
      geometryLabel: ov.geometryLabel,
      unit: ov.unit,
      publisher: ov.publisher,
      sourceUrl: ov.sourceUrl,
      dataGovUrl: ov.dataGovUrl,
      description: ov.description,
      checked: activeOverlayIds.includes(ov.id),
      opacity: overlayOpacities[ov.id] ?? ov.defaultOpacity,
      color: ov.color,
      supportsMapFill: false,
    }));

    // 3. Uploaded / Community Layers
    const uploaded: UnifiedCatalogItem[] = customLayers.map((layer) => ({
      id: layer.id,
      kind: 'custom',
      customLayer: layer,
      title: layer.name,
      shortTitle: layer.metricLabel || layer.name,
      category: 'uploaded',
      categoryLabel: `Uploaded (${layer.boundaryLevel?.toUpperCase() || 'GPS'})`,
      geometryLabel: (() => {
        const base =
          layer.type === 'point'
            ? `GPS Points (${layer.featureCount})`
            : layer.type === 'line'
              ? `Corridor Lines (${layer.featureCount})`
              : `${layer.boundaryLevel?.toUpperCase()} Polygons (${layer.featureCount})`;
        if (layer.sourceMode !== 'live') return base;
        const info = layer.liveInfo;
        if (info?.state === 'loading') return 'LIVE · fetching from source…';
        if (info?.state === 'error') return `LIVE · source unavailable (${info.message || 'error'})`;
        if (info?.state === 'ready') {
          const unmatched = info.unmatched?.length || 0;
          return `LIVE · ${info.matched}/${info.total} rows mapped${unmatched ? ` · ${unmatched} names unmatched` : ''}`;
        }
        return 'LIVE · fetched when shown';
      })(),
      unit: layer.unit || '',
      publisher: layer.publisher || 'Community-contributed',
      sourceUrl: layer.sourceUrl || '',
      description: layer.description,
      checked: Boolean(layer.visible),
      opacity: layer.opacity ?? 0.75,
      color: layer.color || '#14b8a6',
      supportsMapFill: layer.type === 'choropleth',
    }));

    const combined = [...builtins, ...overlays, ...uploaded];

    // Filter by category group pill and search input
    const q = layerSearchQuery.toLowerCase().trim();
    const filtered = combined.filter((item) => {
      if (layerCategoryFilter !== 'all') {
        if (layerCategoryFilter === 'env_water') {
          if (item.category !== 'environment' && item.category !== 'water') return false;
        } else if (layerCategoryFilter === 'health_edu') {
          if (item.category !== 'health' && item.category !== 'education') return false;
        } else if (layerCategoryFilter === 'transit_infra') {
          if (item.category !== 'transport' && item.category !== 'infrastructure')
            return false;
        } else if (layerCategoryFilter === 'safety_census') {
          if (item.category !== 'safety' && item.category !== 'demographics')
            return false;
        } else if (layerCategoryFilter === 'uploaded') {
          if (item.category !== 'uploaded') return false;
        }
      }
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        item.shortTitle.toLowerCase().includes(q) ||
        item.publisher.toLowerCase().includes(q) ||
        item.categoryLabel.toLowerCase().includes(q) ||
        item.geometryLabel.toLowerCase().includes(q) ||
        (item.description || '').toLowerCase().includes(q)
      );
    });

    // Sort: Checked items on TOP (alphabetical A→Z), then Unchecked items below (alphabetical A→Z)
    return filtered.sort((a, b) => {
      if (a.checked !== b.checked) {
        return a.checked ? -1 : 1;
      }
      return a.title.localeCompare(b.title);
    });
  }, [
    selectedMetrics,
    showAqiLayer,
    metricOpacities,
    verifiedOverlayLayers,
    activeOverlayIds,
    overlayOpacities,
    customLayers,
    layerSearchQuery,
    layerCategoryFilter,
  ]);

  // Toggle any layer cleanly (builtin choropleth metric, builtin spatial overlay, or custom layer)
  const handleToggleLayerCheck = (item: UnifiedCatalogItem) => {
    if (item.kind === 'builtin-metric' && item.metricKey) {
      const key = item.metricKey;
      const currentlyChecked = item.checked;

      if (key === 'aqi_pm25') {
        const nextChecked = !currentlyChecked;
        setShowAqiLayer(nextChecked);
        setSelectedMetrics((prev) =>
          nextChecked
            ? prev.includes('aqi_pm25')
              ? prev
              : [...prev, 'aqi_pm25']
            : prev.filter((k) => k !== 'aqi_pm25')
        );
        return;
      }

      setSelectedMetrics((prev) => {
        const next = currentlyChecked
          ? prev.filter((k) => k !== key)
          : [...prev, key];
        if (!currentlyChecked) {
          setActiveMetric(key);
          setActiveCustomChoroplethId(null);
        } else if (activeMetric === key) {
          const remaining = next.find((k) => k !== 'aqi_pm25') || next[0];
          if (remaining) setActiveMetric(remaining);
        }
        return next;
      });
    } else if (item.kind === 'builtin-overlay' && item.overlayConfig) {
      const ovId = item.overlayConfig.id;
      setActiveOverlayIds((prev) =>
        prev.includes(ovId) ? prev.filter((id) => id !== ovId) : [...prev, ovId]
      );
    } else if (item.kind === 'custom' && item.customLayer) {
      const targetId = item.customLayer.id;
      const nextVisible = !item.checked;
      // Live layers refetch when re-shown after a failure or once the 5-minute proxy cache has expired
      const staleLive =
        item.customLayer.sourceMode === 'live' &&
        nextVisible &&
        (item.customLayer.liveInfo?.state === 'error' ||
          Date.now() - (item.customLayer.liveInfo?.fetchedAt ?? 0) > 5 * 60 * 1000);
      setCustomLayers((prev) =>
        prev.map((l) =>
          l.id === targetId
            ? {
                ...l,
                visible: nextVisible,
                ...(staleLive ? { liveLoaded: false, liveInfo: { state: 'idle' as const } } : {}),
              }
            : l
        )
      );
      if (nextVisible && item.customLayer.type === 'choropleth') {
        setActiveCustomChoroplethId(targetId);
        if (item.customLayer.boundaryLevel) {
          setBoundaryLevel(item.customLayer.boundaryLevel);
        }
      } else if (!nextVisible && activeCustomChoroplethId === targetId) {
        setActiveCustomChoroplethId(null);
      }
    }
  };

  // Change opacity for any layer
  const handleLayerOpacityChange = (item: UnifiedCatalogItem, newOpacity: number) => {
    if (item.kind === 'builtin-metric' && item.metricKey) {
      setMetricOpacities((prev) => ({
        ...prev,
        [item.metricKey!]: newOpacity,
      }));
    } else if (item.kind === 'builtin-overlay' && item.overlayConfig) {
      setOverlayOpacities((prev) => ({
        ...prev,
        [item.overlayConfig!.id]: newOpacity,
      }));
    } else if (item.kind === 'custom' && item.customLayer) {
      const targetId = item.customLayer.id;
      setCustomLayers((prev) =>
        prev.map((l) => (l.id === targetId ? { ...l, opacity: newOpacity } : l))
      );
    }
  };

  // ─── Render High-Detail GIS Polygons on MapLibre (Dark & Light Mode Safe) ──
  const renderBoundariesOnMap = useCallback(() => {
    const map = mapRef.current;
    if (!map || !mapReadyRef.current) return;

    const mKey = effectiveChoroplethMetric || 'green_cover_pct';
    const cfg = METRIC_CONFIGS[mKey];
    let stops = cfg.stops;

    if (
      activeCustomChoropleth &&
      activeCustomChoropleth.boundaryLevel === boundaryLevel &&
      activeCustomChoropleth.choroplethByDate
    ) {
      const dateKey =
        activeCustomChoropleth.activeDate ||
        activeCustomChoropleth.availableDates?.[0] ||
        'Latest';
      const vals = Object.values(
        activeCustomChoropleth.choroplethByDate[dateKey] || {}
      ).filter((v) => Number.isFinite(v));
      if (vals.length > 0) {
        const minV = Math.min(...vals);
        const maxV = Math.max(...vals, minV + 1);
        const span = maxV - minV;
        stops = [
          [minV, VIRIDIS_TEAL_AMBER[0]],
          [minV + span * 0.25, VIRIDIS_TEAL_AMBER[1]],
          [minV + span * 0.5, VIRIDIS_TEAL_AMBER[2]],
          [minV + span * 0.75, VIRIDIS_TEAL_AMBER[3]],
          [maxV, VIRIDIS_TEAL_AMBER[4]],
        ];
      }
    }

    const hasActiveChoropleth =
      Boolean(activeCustomChoropleth) || Boolean(effectiveChoroplethMetric);

    const features = searchedRegions
      .filter((r) => r.geojson)
      .map((r) => {
        const val = getRegionChoroplethValue(r);
        // Regions the active custom layer has no value for stay neutral instead of borrowing a built-in metric's colour
        const customActive =
          Boolean(activeCustomChoropleth) && activeCustomChoropleth?.boundaryLevel === r.level;
        const customDate =
          activeCustomChoropleth?.activeDate ||
          activeCustomChoropleth?.availableDates?.[0] ||
          'Latest';
        const hasCustomValue =
          typeof activeCustomChoropleth?.choroplethByDate?.[customDate]?.[r.code] === 'number';
        const fillColor =
          customActive && !hasCustomValue ? '#334155' : getColorForValue(val, stops);
        return {
          type: 'Feature',
          properties: {
            code: r.code,
            name: r.name,
            fillColor,
            isSelected: selectedRegion?.code === r.code ? 1 : 0,
          },
          geometry: r.geojson,
        };
      });

    const fc = { type: 'FeatureCollection', features };

    // Parent district backdrop outline when viewing Municipal Wards
    const districtBackdropFeatures =
      boundaryLevel === 'ward'
        ? (regionsByTier.district || [])
            .filter((d) => d.geojson)
            .map((d) => ({
              type: 'Feature',
              properties: { code: d.code, name: d.name },
              geometry: d.geojson,
            }))
        : [];
    const backdropFc = {
      type: 'FeatureCollection',
      features: districtBackdropFeatures,
    };

    try {
      if (map.getSource('ncr-district-backdrop')) {
        map.getSource('ncr-district-backdrop').setData(backdropFc);
      } else {
        map.addSource('ncr-district-backdrop', {
          type: 'geojson',
          data: backdropFc,
        });
        map.addLayer({
          id: 'ncr-district-backdrop-line',
          type: 'line',
          source: 'ncr-district-backdrop',
          paint: {
            'line-color': isDarkMode ? '#64748b' : '#475569',
            'line-width': 1.5,
            'line-dasharray': [3, 2],
            'line-opacity': 0.55,
          },
        }, map.getStyle()?.layers?.find((layer: any) => layer.type === 'symbol')?.id);
      }

      if (map.getLayer('ncr-district-backdrop-line')) {
        map.setPaintProperty(
          'ncr-district-backdrop-line',
          'line-color',
          isDarkMode ? '#64748b' : '#475569'
        );
      }

      const baseFillOpacity = hasActiveChoropleth ? activeChoroplethOpacity : 0.04;
      const selectedFillOpacity = hasActiveChoropleth
        ? Math.min(0.92, activeChoroplethOpacity + 0.16)
        : 0.15;

      const baseStrokeColor = isDarkMode ? '#475569' : '#334155';
      const selectedStrokeColor = isDarkMode ? '#2dd4bf' : '#0f766e';

      if (map.getSource('ncr-boundaries')) {
        map.getSource('ncr-boundaries').setData(fc);
        if (map.getLayer('ncr-boundaries-fill')) {
          map.setPaintProperty('ncr-boundaries-fill', 'fill-opacity', [
            'case',
            ['==', ['get', 'isSelected'], 1],
            selectedFillOpacity,
            baseFillOpacity,
          ]);
        }
        if (map.getLayer('ncr-boundaries-line')) {
          map.setPaintProperty('ncr-boundaries-line', 'line-color', [
            'case',
            ['==', ['get', 'isSelected'], 1],
            selectedStrokeColor,
            baseStrokeColor,
          ]);
          map.setPaintProperty('ncr-boundaries-line', 'line-width', [
            'case',
            ['==', ['get', 'isSelected'], 1],
            2.8,
            boundaryLevel === 'ward' ? 0.75 : 1.25,
          ]);
        }
      } else {
        map.addSource('ncr-boundaries', {
          type: 'geojson',
          data: fc,
        });

        map.addLayer({
          id: 'ncr-boundaries-fill',
          type: 'fill',
          source: 'ncr-boundaries',
          paint: {
            'fill-color': ['get', 'fillColor'],
            'fill-opacity': [
              'case',
              ['==', ['get', 'isSelected'], 1],
              selectedFillOpacity,
              baseFillOpacity,
            ],
          },
        }, map.getStyle().layers.find((layer: any) => layer.type === 'symbol')?.id);

        map.addLayer({
          id: 'ncr-boundaries-line',
          type: 'line',
          source: 'ncr-boundaries',
          paint: {
            'line-color': [
              'case',
              ['==', ['get', 'isSelected'], 1],
              selectedStrokeColor,
              baseStrokeColor,
            ],
            'line-width': [
              'case',
              ['==', ['get', 'isSelected'], 1],
              2.8,
              boundaryLevel === 'ward' ? 0.75 : 1.25,
            ],
          },
        }, map.getStyle().layers.find((layer: any) => layer.type === 'symbol')?.id);
      }
    } catch {
      // style transition in progress
    }
  }, [
    searchedRegions,
    effectiveChoroplethMetric,
    activeCustomChoropleth,
    activeChoroplethOpacity,
    boundaryLevel,
    selectedRegion,
    isDarkMode,
    regionsByTier.district,
    regionsByTier[boundaryLevel],
    searchQuery,
    getRegionChoroplethValue,
  ]);
  const renderBoundariesOnMapRef = useRef(renderBoundariesOnMap);
  renderBoundariesOnMapRef.current = renderBoundariesOnMap;

  // ─── Render Verified Line Corridors (e.g., DMRC Metro, Aqua Line & Namo Bharat RRTS) ───
  const renderTransitCorridorsOnMap = useCallback(() => {
    const map = mapRef.current;
    if (!map || !mapReadyRef.current) return;

    const activeLineOverlays = verifiedOverlayLayers.filter(
      (ov) => activeOverlayIds.includes(ov.id) && Array.isArray(ov.lines) && ov.lines.length > 0
    );

    const lineFeatures: any[] = [];
    for (const ov of activeLineOverlays) {
      const op = overlayOpacities[ov.id] ?? ov.defaultOpacity;
      for (const line of ov.lines || []) {
        lineFeatures.push({
          type: 'Feature',
          properties: {
            id: line.id,
            overlayId: ov.id,
            name: line.name,
            code: line.code,
            color: line.color,
            opacity: op,
          },
          geometry: {
            type: 'LineString',
            coordinates: line.coordinates,
          },
        });
      }
    }

    const fc = { type: 'FeatureCollection', features: lineFeatures };

    try {
      if (map.getSource('ncr-transit-corridors')) {
        map.getSource('ncr-transit-corridors').setData(fc);
      } else {
        map.addSource('ncr-transit-corridors', {
          type: 'geojson',
          data: fc,
        });

        map.addLayer({
          id: 'ncr-transit-corridors-casing',
          type: 'line',
          source: 'ncr-transit-corridors',
          layout: {
            'line-join': 'round',
            'line-cap': 'round',
          },
          paint: {
            'line-color': isDarkMode ? '#020617' : '#ffffff',
            'line-width': 5.5,
            'line-opacity': ['get', 'opacity'],
          },
        }, map.getStyle().layers.find((layer: any) => layer.type === 'symbol')?.id);

        map.addLayer({
          id: 'ncr-transit-corridors-line',
          type: 'line',
          source: 'ncr-transit-corridors',
          layout: {
            'line-join': 'round',
            'line-cap': 'round',
          },
          paint: {
            'line-color': ['get', 'color'],
            'line-width': 3.5,
            'line-opacity': ['get', 'opacity'],
          },
        }, map.getStyle().layers.find((layer: any) => layer.type === 'symbol')?.id);
      }
    } catch {
      // style transition in progress
    }
  }, [verifiedOverlayLayers, activeOverlayIds, overlayOpacities, isDarkMode]);
  const renderTransitCorridorsOnMapRef = useRef(renderTransitCorridorsOnMap);
  renderTransitCorridorsOnMapRef.current = renderTransitCorridorsOnMap;

  // ─── Render IDW Continuous Pollution Field ─────────────────────────────────
  const renderIdwCanvasOverlay = useCallback(() => {
    const map = mapRef.current;
    if (!map || !mapReadyRef.current) return;

    const showField =
      showAqiLayer && (aqiDisplayMode === 'blended' || aqiDisplayMode === 'both');

    try {
      if (!showField || aqiStations.length === 0) {
        if (map.getLayer('cpcb-idw-layer')) map.removeLayer('cpcb-idw-layer');
        if (map.getSource('cpcb-idw-source')) map.removeSource('cpcb-idw-source');
        return;
      }

      const west = 76.5;
      const east = 77.75;
      const north = 29.15;
      const south = 28.2;
      const width = 180;
      const height = 140;

      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      const imgData = ctx.createImageData(width, height);
      const data = imgData.data;

      const aqiColorRgb = (aqi: number): [number, number, number] => {
        if (aqi <= 150) return [34, 197, 94];
        if (aqi <= 220) return [132, 204, 22];
        if (aqi <= 280) return [234, 179, 8];
        if (aqi <= 330) return [249, 115, 22];
        return [239, 68, 68];
      };

      const aqiLayerOpacity = metricOpacities.aqi_pm25 ?? 0.78;

      for (let y = 0; y < height; y++) {
        const lat = north - (y / height) * (north - south);
        for (let x = 0; x < width; x++) {
          const lon = west + (x / width) * (east - west);
          let weightSum = 0;
          let valSum = 0;
          let minDistKm = Infinity;

          for (const st of aqiStations) {
            const dLat = (lat - st.lat) * 111;
            const dLon = (lon - st.lon) * 97.5;
            const distSq = dLat * dLat + dLon * dLon;
            const distKm = Math.sqrt(distSq);
            if (distKm < minDistKm) minDistKm = distKm;
            const w = 1 / Math.max(distSq, 0.25);
            weightSum += w;
            valSum += w * st.aqi;
          }

          const idx = (y * width + x) * 4;
          if (minDistKm > 22) {
            data[idx + 3] = 0;
            continue;
          }
          const idwAqi = valSum / weightSum;
          const [r, g, b] = aqiColorRgb(idwAqi);
          const fade = Math.max(0, 1 - minDistKm / 22);
          data[idx] = r;
          data[idx + 1] = g;
          data[idx + 2] = b;
          data[idx + 3] = Math.round(fade * 95);
        }
      }

      ctx.putImageData(imgData, 0, 0);
      const dataUrl = canvas.toDataURL('image/png');

      if (map.getLayer('cpcb-idw-layer')) map.removeLayer('cpcb-idw-layer');
      if (map.getSource('cpcb-idw-source')) map.removeSource('cpcb-idw-source');

      map.addSource('cpcb-idw-source', {
        type: 'image',
        url: dataUrl,
        coordinates: [
          [west, north],
          [east, north],
          [east, south],
          [west, south],
        ],
      });

      map.addLayer({
        id: 'cpcb-idw-layer',
        type: 'raster',
        source: 'cpcb-idw-source',
        paint: { 'raster-opacity': aqiLayerOpacity },
      }, map.getStyle().layers.find((layer: any) => layer.type === 'symbol')?.id);
    } catch {
      // style transition in progress
    }
  }, [showAqiLayer, aqiDisplayMode, aqiStations, metricOpacities.aqi_pm25]);
  const renderIdwCanvasOverlayRef = useRef(renderIdwCanvasOverlay);
  renderIdwCanvasOverlayRef.current = renderIdwCanvasOverlay;

  // ─── Initialize MapLibre GL Map & Event Listeners ──────────────────────────
  useEffect(() => {
    if (currentPage !== 'map') return;
    if (!mapContainerRef.current || !window.maplibregl) return;
    if (mapRef.current) return;

    const map = new window.maplibregl.Map({
      container: mapContainerRef.current,
      style: isDarkMode ? DARK_STYLE : LIGHT_STYLE,
      center: (() => {
        const values = new URLSearchParams(window.location.search).get('center')?.split(',').map(Number);
        return values?.length === 2 && values.every(Number.isFinite) ? values : [77.209, 28.6139];
      })(),
      zoom: (() => {
        const value = Number(new URLSearchParams(window.location.search).get('zoom'));
        return Number.isFinite(value) && value > 0 ? value : 10.1;
      })(),
      bearing: Number(new URLSearchParams(window.location.search).get('bearing')) || 0,
      pitch: Number(new URLSearchParams(window.location.search).get('pitch')) || 0,
      attributionControl: false,
    });

    // No NavigationControl: the custom glass zoom/north/locate cluster replaces it (avoids duplicate controls).
    mapRef.current = map;

    map.on('style.load', () => {
      mapReadyRef.current = true;
      setMapStyleReady(true);
      setMapIdle(false);
      renderBoundariesOnMapRef.current();
      renderTransitCorridorsOnMapRef.current();
      renderIdwCanvasOverlayRef.current();
    });
    map.on('movestart', () => setMapIdle(false));
    map.on('dataloading', () => setMapIdle(false));
    map.on('idle', () => setMapIdle(true));
    map.on('moveend', () => {
      const params = new URLSearchParams(window.location.search);
      const center = map.getCenter();
      params.set('center', `${center.lng.toFixed(4)},${center.lat.toFixed(4)}`);
      params.set('zoom', map.getZoom().toFixed(2));
      params.set('bearing', map.getBearing().toFixed(1));
      params.set('pitch', map.getPitch().toFixed(1));
      const query = params.toString();
      window.history.replaceState({}, '', `${window.location.pathname}${query ? `?${query}` : ''}`);
    });

    map.on('mousemove', 'ncr-boundaries-fill', (e: any) => {
      map.getCanvas().style.cursor = 'pointer';
      const code = e.features?.[0]?.properties?.code;
      if (!code) return;
      const found = allRegionsRef.current.find((r) => r.code === code);
      if (found) {
        setHoveredFeature({
          region: found,
          x: e.point.x,
          y: e.point.y,
        });
      }
    });

    map.on('mouseleave', 'ncr-boundaries-fill', () => {
      map.getCanvas().style.cursor = '';
      setHoveredFeature(null);
    });

    map.on('click', 'ncr-transit-corridors-line', (e: any) => {
      if (isMapPickingLocationRef.current) return;
      const lineId = e.features?.[0]?.properties?.id;
      const overlayId = e.features?.[0]?.properties?.overlayId;
      const ov = verifiedOverlayLayersRef.current.find((o) => o.id === overlayId);
      const ln = ov?.lines?.find((l) => l.id === lineId);
      if (ov && ln) {
        setSelectedStation(null);
        setSelectedOverlayPoint(null);
        setSelectedTransitLine({ line: ln, layer: ov });
        openInspector();
      }
    });

    map.on('click', 'ncr-boundaries-fill', (e: any) => {
      if (isMapPickingLocationRef.current) return;
      const code = e.features?.[0]?.properties?.code;
      if (!code) return;
      const found = allRegionsRef.current.find((r) => r.code === code);
      if (found) {
        setSelectedStation(null);
        setSelectedOverlayPoint(null);
        setSelectedTransitLine(null);
        setSelectedRegion(found);
        openInspector();
        if (found.center) {
          map.easeTo({
            center: found.center,
            padding: window.matchMedia('(max-width: 1023px)').matches
              ? { top: 120, right: 16, bottom: Math.round(window.innerHeight * 0.45), left: 16 }
              : { top: 76, right: 392, bottom: 16, left: 16 },
            duration: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 650,
          });
        }
      }
    });
    map.on('click', (e: any) => {
      if (!isMapPickingLocationRef.current) return;
      const point: [number, number] = [e.lngLat.lng, e.lngLat.lat];
      handleLocationPickRef.current({ kind: 'coords', lon: point[0], lat: point[1], label: `${point[1].toFixed(4)}, ${point[0].toFixed(4)}` });
    });

    const resizeObserver = new ResizeObserver(() => {
      mapRef.current?.resize();
    });
    resizeObserver.observe(mapContainerRef.current);

    return () => {
      resizeObserver.disconnect();
      mapReadyRef.current = false;
      setMapStyleReady(false);
      setMapIdle(false);
      if (mapRef.current) {
        mapRef.current.remove();
        mapRef.current = null;
      }
    };
  }, [currentPage]);

  // Handle Dark / Light Mode Basemap Switch Cleanly (Wait for style.load!)
  const prevDarkModeRef = useRef<boolean>(isDarkMode);
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (prevDarkModeRef.current === isDarkMode) return;
    prevDarkModeRef.current = isDarkMode;

    mapReadyRef.current = false;
    setMapStyleReady(false);
    setMapIdle(false);
    map.setStyle(isDarkMode ? DARK_STYLE : LIGHT_STYLE, { diff: false });
  }, [isDarkMode, renderBoundariesOnMap, renderTransitCorridorsOnMap, renderIdwCanvasOverlay]);

  useEffect(() => {
    renderBoundariesOnMap();
  }, [renderBoundariesOnMap]);

  // Boundary responses can complete before MapLibre's style is ready. Re-apply
  // the complete feature collection once both sides have reached their ready state.
  useEffect(() => {
    if (currentPage !== 'map' || boundaryStatus !== 'ready' || !mapReadyRef.current) return;
    renderBoundariesOnMap();
  }, [currentPage, boundaryStatus, regionsByTier, renderBoundariesOnMap]);

  useEffect(() => {
    renderTransitCorridorsOnMap();
  }, [renderTransitCorridorsOnMap]);

  useEffect(() => {
    renderIdwCanvasOverlay();
  }, [renderIdwCanvasOverlay]);

  // Render CPCB Station HTML Markers (with live opacity support)
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    stationMarkersRef.current.forEach((m) => m.remove());
    stationMarkersRef.current = [];

    const showDots =
      showAqiLayer && (aqiDisplayMode === 'stations' || aqiDisplayMode === 'both');
    if (!showDots) return;

    const aqiOpacity = metricOpacities.aqi_pm25 ?? 0.78;

    aqiStations.forEach((st) => {
      const el = document.createElement('div');
      const bg =
        st.aqi >= 330
          ? '#ef4444'
          : st.aqi >= 280
            ? '#f97316'
            : st.aqi >= 220
              ? '#eab308'
              : '#22c55e';
      el.className =
        'px-1.5 py-0.5 rounded-full text-[10px] font-mono font-bold text-slate-950 shadow-lg border border-slate-950/60 cursor-pointer transition-transform hover:scale-110';
      el.style.backgroundColor = bg;
      el.style.opacity = String(Math.max(0.25, Math.min(1, aqiOpacity + 0.15)));
      el.textContent = `${st.aqi}`;
      el.setAttribute('aria-label', `${st.station} — AQI ${st.aqi}`);
      el.title = `${st.station} (${st.city}) — AQI ${st.aqi}`;

      el.addEventListener('mouseenter', (ev) => {
        const rect = mapContainerRef.current?.getBoundingClientRect();
        setHoveredStation({
          station: st,
          x: ev.clientX - (rect?.left || 0),
          y: ev.clientY - (rect?.top || 0),
        });
      });
      el.addEventListener('mouseleave', () => {
        setHoveredStation(null);
      });
      el.addEventListener('click', (ev) => {
        ev.stopPropagation();
        if (isMapPickingLocationRef.current) {
          handleLocationPickRef.current({ kind: 'coords', lon: st.lon, lat: st.lat, label: `${st.lat.toFixed(4)}, ${st.lon.toFixed(4)}` });
          return;
        }
        setSelectedOverlayPoint(null);
        setSelectedTransitLine(null);
        setSelectedStation(st);
        openInspector();
        map.flyTo({ center: [st.lon, st.lat], zoom: Math.max(map.getZoom(), 11.2) });
      });

      const marker = new window.maplibregl.Marker({ element: el })
        .setLngLat([st.lon, st.lat])
        .addTo(map);
      stationMarkersRef.current.push(marker);
    });
  }, [showAqiLayer, aqiDisplayMode, aqiStations, metricOpacities.aqi_pm25, currentPage]);

  // Render Verified Spatial Overlay Point Markers (CGWB DWLR Wells, Hospitals, Fire Stations, DMRC Hubs, WtE/EV/Solar)
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    overlayMarkersRef.current.forEach((m) => m.remove());
    overlayMarkersRef.current = [];

    const activeOverlays = verifiedOverlayLayers.filter((ov) =>
      activeOverlayIds.includes(ov.id)
    );

    activeOverlays.forEach((ov) => {
      const op = overlayOpacities[ov.id] ?? ov.defaultOpacity;
      (ov.points || []).forEach((pt) => {
        const el = document.createElement('div');
        const bg = pt.color || ov.color || '#0ea5e9';
        el.className =
          'px-1.5 py-0.5 rounded-md text-[9px] font-mono font-bold text-white shadow-lg border border-slate-950/80 cursor-pointer transition-transform hover:scale-110 flex items-center gap-1';
        el.style.backgroundColor = bg;
        el.style.opacity = String(Math.max(0.3, Math.min(1, op)));

        const shortVal =
          typeof pt.primaryMetricValue === 'number'
            ? `${pt.primaryMetricValue}${pt.primaryMetricUnit ? ' ' + pt.primaryMetricUnit.split(' ')[0] : ''}`
            : ov.badgeText || 'PIN';
        el.textContent = `${ov.badgeText || ''} ${shortVal}`.trim();
        el.setAttribute('aria-label', `${pt.name} — ${ov.shortTitle}`);
        el.title = pt.name;

        el.addEventListener('mouseenter', (ev) => {
          const rect = mapContainerRef.current?.getBoundingClientRect();
          setHoveredOverlayPoint({
            point: pt,
            layer: ov,
            x: ev.clientX - (rect?.left || 0),
            y: ev.clientY - (rect?.top || 0),
          });
        });
        el.addEventListener('mouseleave', () => {
          setHoveredOverlayPoint(null);
        });
        el.addEventListener('click', (ev) => {
          ev.stopPropagation();
          if (isMapPickingLocationRef.current) {
            handleLocationPickRef.current({ kind: 'coords', lon: pt.lon, lat: pt.lat, label: `${pt.lat.toFixed(4)}, ${pt.lon.toFixed(4)}` });
            return;
          }
          setSelectedStation(null);
          setSelectedTransitLine(null);
          setSelectedOverlayPoint({ point: pt, layer: ov });
          openInspector();
          map.flyTo({ center: [pt.lon, pt.lat], zoom: Math.max(map.getZoom(), 11.4) });
        });

        const marker = new window.maplibregl.Marker({ element: el })
          .setLngLat([pt.lon, pt.lat])
          .addTo(map);
        overlayMarkersRef.current.push(marker);
      });
    });
  }, [verifiedOverlayLayers, activeOverlayIds, overlayOpacities, currentPage]);

  // Render Custom Uploaded Point Layers
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    customPointMarkersRef.current.forEach((m) => m.remove());
    customPointMarkersRef.current = [];

    customLayers
      .filter((l) => l.visible && l.type === 'point')
      .forEach((layer) => {
        (layer.geojson?.features || []).forEach((f: any) => {
          const coords = f.geometry?.coordinates;
          if (!Array.isArray(coords) || coords.length < 2) return;
          const el = document.createElement('div');
          el.className =
            'w-3.5 h-3.5 rounded-full border-2 border-white shadow-md cursor-pointer';
          el.style.backgroundColor = layer.color || '#14b8a6';
          el.style.opacity = String(layer.opacity ?? 0.85);
          el.title = `${f.properties?.name || layer.name}: ${f.properties?.value ?? ''} ${layer.unit || ''}`;
          const marker = new window.maplibregl.Marker({ element: el })
            .setLngLat([coords[0], coords[1]])
            .addTo(map);
          customPointMarkersRef.current.push(marker);
        });
      });
  }, [customLayers, currentPage]);

  // Handle Focus Hub change
  const handleSelectFocusHub = (key: FocusHubKey) => {
    setFocusHub(key);
    setManualCoordinate(null);
    updateLocationSource(key === 'current' ? (gpsStatus === 'gps' ? 'gps' : 'default') : 'manual');
    if (key !== 'current') {
      try { localStorage.setItem('indiadata_manual_location', JSON.stringify({ kind: 'hub', focusHub: key })); } catch { /* storage may be disabled */ }
    } else {
      try { localStorage.removeItem('indiadata_manual_location'); } catch { /* storage may be disabled */ }
    }
    const map = mapRef.current;
    if (!map) return;
    if (key === 'current') {
      const dist = regionsByTier.district.find((d) => d.code === detectedDistrictCode);
      if (dist?.center) {
        map.flyTo({ center: dist.center, zoom: 10.3, duration: 750 });
        setSelectedRegion(dist);
        return;
      }
    }
    const cfg = FOCUS_NCR_HUBS.find((h) => h.key === key);
    if (cfg) {
      map.flyTo({ center: cfg.center, zoom: cfg.zoom, duration: 750 });
      if (cfg.regionCode) {
        const dist = regionsByTier.district.find((d) => d.code === cfg.regionCode);
        if (dist) setSelectedRegion(dist);
      }
    }
  };

  const handleLocationPick = (pick: LocationPick) => {
    setIsLocationOpen(false);
    setIsMapPickingLocation(false);
    requestAnimationFrame(() => locationModalTriggerRef.current?.focus());
    updateLocationSource('manual');
    const save = (value: Record<string, unknown>) => {
      try { localStorage.setItem('indiadata_manual_location', JSON.stringify(value)); } catch { /* storage may be disabled */ }
    };
    if (pick.kind === 'hub') {
      handleSelectFocusHub(pick.key);
      return;
    }
    const map = mapRef.current;
    if (pick.kind === 'region') {
      setManualCoordinate(null);
      const region = pick.region;
      setBoundaryLevel(region.level);
      setSelectedRegion(region);
      const district =
        region.level === 'district'
          ? region
          : regionsByTier.district.find(
              (d) =>
                d.name === region.parent_region ||
                d.name.toLowerCase() === region.district_name?.toLowerCase() ||
                d.name === region.state ||
                d.code === region.code
            );
      if (district) {
        setDetectedDistrictCode(district.code);
        setDetectedDistrictName(district.name);
      }
      const hub = FOCUS_NCR_HUBS.find((h) => h.key !== 'current' && h.regionCode === district?.code)?.key || 'all';
      setFocusHub(hub);
      save({ kind: 'region', regionCode: region.code, focusHub: hub, label: region.name });
      if (map && region.center) map.flyTo({ center: region.center, zoom: region.level === 'district' ? 10.3 : 12, duration: 700 });
      return;
    }
    const point: [number, number] = [pick.lon, pick.lat];
    const district = regionsByTier.district.find((d) => pointInGeometry(point, d.geojson));
    const child = (regionsByTier.ward.length ? regionsByTier.ward : regionsByTier.assembly).find((r) => pointInGeometry(point, r.geojson));
    if (district) {
      setDetectedDistrictCode(district.code);
      setDetectedDistrictName(district.name);
      setSelectedRegion(child || district);
      setBoundaryLevel((child || district).level);
      const hub = FOCUS_NCR_HUBS.find((h) => h.key !== 'current' && h.regionCode === district.code)?.key || 'all';
      setFocusHub(hub);
      save({ kind: 'coords', lat: pick.lat, lon: pick.lon, label: pick.label, regionCode: child?.code, districtCode: district.code, focusHub: hub });
    } else {
      setFocusHub('all');
      setSelectedRegion(null);
      save({ kind: 'coords', lat: pick.lat, lon: pick.lon, label: pick.label, focusHub: 'all' });
    }
    setManualCoordinate(point);
    if (map) map.flyTo({ center: point, zoom: Math.max(map.getZoom(), 11), duration: 700 });
  };
  handleLocationPickRef.current = handleLocationPick;
  isMapPickingLocationRef.current = isMapPickingLocation;

  const requestGpsLocation = () => {
    if (!navigator.geolocation) { setGpsStatus('default'); return; }
    setGpsStatus('detecting');
    navigator.geolocation.getCurrentPosition((pos) => {
      const point: [number, number] = [pos.coords.longitude, pos.coords.latitude];
      const district = regionsByTier.district.find((d) => pointInGeometry(point, d.geojson));
      if (!district) {
        setGpsStatus('default');
        return;
      }
      updateLocationSource('gps');
      setGpsStatus('gps');
      setDetectedDistrictCode(district.code);
      setDetectedDistrictName(district.name);
      setSelectedRegion(district);
      setFocusHub('current');
      setManualCoordinate(null);
      try { localStorage.removeItem('indiadata_manual_location'); } catch { /* storage may be disabled */ }
      mapRef.current?.flyTo({ center: point, zoom: 11, duration: 700 });
      setIsLocationOpen(false);
      requestAnimationFrame(() => locationModalTriggerRef.current?.focus());
    }, () => setGpsStatus('default'), { timeout: 8000, enableHighAccuracy: true });
  };

  useEffect(() => {
    const header = hudHeaderRef.current;
    if (!header || typeof ResizeObserver === 'undefined') return;
    const update = () => document.documentElement.style.setProperty('--hud-header-bottom', `${Math.ceil(header.getBoundingClientRect().bottom)}px`);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(header);
    window.addEventListener('resize', update);
    return () => { observer.disconnect(); window.removeEventListener('resize', update); };
  }, [currentPage]);

  useEffect(() => {
    const media = window.matchMedia('(min-width: 1024px)');
    const update = () => setIsDesktopViewport(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (isCompareOpen || isLocationOpen) return;
      if (isMapPickingLocation) { setIsMapPickingLocation(false); requestAnimationFrame(() => locationModalTriggerRef.current?.focus()); return; }
      if (isInspectorOpen) { closeInspector(); return; }
      if (isLayerDrawerOpen) { setIsLayerDrawerOpen(false); setMobileSheetSnap('peek'); return; }
      if (statsTrayOpen) { setStatsTrayOpen(false); setMobileTab('layers'); setMobileSheetSnap('peek'); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isCompareOpen, isLocationOpen, isMapPickingLocation, isInspectorOpen, isLayerDrawerOpen, statsTrayOpen, closeInspector]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    locationMarkerRef.current?.remove();
    locationMarkerRef.current = null;
    if (!manualCoordinate) return;
    const el = document.createElement('div');
    el.className = 'keep-round h-4 w-4 border-[3px] border-white bg-teal-600 shadow-lg';
    locationMarkerRef.current = new window.maplibregl.Marker({ element: el }).setLngLat(manualCoordinate).addTo(map);
    return () => { locationMarkerRef.current?.remove(); locationMarkerRef.current = null; };
  }, [manualCoordinate, mapStyleReady]);

  // Live CPCB Sync via /api/datagov
  const handleSyncLiveCpcb = async () => {
    setSyncingLiveAqi(true);
    setLiveAqiMessage(null);
    try {
      const res = await fetch(
        '/api/datagov?resource_id=3b01bcb8-0b14-4abf-b6f2-c1bfd384ba69&limit=100'
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const records = Array.isArray(data.records) ? data.records : [];
      const mapped: AqiStation[] = records
        .filter(
          (r: any) =>
            Number.isFinite(Number(r.latitude)) && Number.isFinite(Number(r.longitude))
        )
        .map((r: any) => {
          const pm25 = Number(r.pollutant_avg || r.pm25 || 185);
          return {
            station: String(r.station || 'CPCB Station'),
            city: String(r.city || 'NCR'),
            state: String(r.state || 'NCR'),
            lat: Number(r.latitude),
            lon: Number(r.longitude),
            aqi: Math.min(500, Math.round(pm25 * 1.45)),
            pm25,
            pm10: Number(r.pm10 || Math.round(pm25 * 1.6)),
            no2: Number(r.no2 || 48),
            updated: String(r.last_update || 'Live data.gov.in Sync'),
            sourceLabel: 'Live data.gov.in CPCB Resource (3b01bcb8)',
            sourceUrl: CPCB_DATAGOV_URL,
          };
        });
      if (mapped.length > 0) {
        setAqiStations(mapped);
        setLiveAqiMessage({ kind: 'ok', text: `Synced ${mapped.length} live CPCB stations` });
      } else {
        throw new Error('No live station records returned');
      }
    } catch {
      setLiveAqiMessage({
        kind: 'error',
        text: `Live sync unavailable — showing ${aqiStations.length} verified stations`,
      });
    } finally {
      setSyncingLiveAqi(false);
    }
  };

  // Publish layer from Dedicated Upload Page (`/upload`).
  // Live layers persist only their mapping definition; snapshot layers persist their rows.
  const handlePublishLayer = async (newLayer: CustomLayer) => {
    const isLive = newLayer.sourceMode === 'live' && Boolean(newLayer.liveConfig);
    try {
      const endpoint = isLocalhost
        ? '/api/local/community-layers'
        : '/api/community-layers';
      await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          slug: newLayer.slug || newLayer.id,
          name: newLayer.name,
          description: newLayer.description || '',
          methodology: newLayer.methodology || '',
          target_state: newLayer.targetState || 'All NCR',
          layer_type: newLayer.type,
          boundary_level: newLayer.boundaryLevel || 'district',
          category: newLayer.category || 'Uploaded Civic Dataset',
          metric_label: newLayer.metricLabel || 'Value',
          unit: newLayer.unit || '',
          publisher: newLayer.publisher || 'Civic Contributor',
          source_url: newLayer.sourceUrl || '',
          license: newLayer.license || 'GODL-India',
          color: newLayer.color,
          feature_count: newLayer.featureCount,
          source_mode: isLive ? 'live' : 'snapshot',
          live_config: isLive ? newLayer.liveConfig : null,
          available_dates: isLive ? [] : newLayer.availableDates || ['Latest'],
          choropleth_by_date: isLive ? {} : newLayer.choroplethByDate || {},
          points_by_date: isLive ? {} : newLayer.pointsByDate || {},
        }),
      });
    } catch {
      // still add to active client state
    }

    setCustomLayers((prev) => [newLayer, ...prev]);
    if (newLayer.type === 'choropleth' && newLayer.boundaryLevel) {
      setBoundaryLevel(newLayer.boundaryLevel);
      setActiveCustomChoroplethId(newLayer.id);
    }
    navigateTo('map');
  };

  useEffect(() => {
    if (boundaryStatus !== 'ready') return;
    const params = new URLSearchParams(window.location.search);
    params.set('tier', boundaryLevel);
    params.set('metric', activeMetric);
    params.set('metrics', selectedMetrics.join(','));
    params.set('lens', activeLens);
    params.set('focus', focusHub);
    if (selectedRegion) params.set('region', selectedRegion.code);
    else if (!allRegions.some((region) => region.code === params.get('region'))) {
      const hadRequestedRegion = params.has('region');
      params.delete('region');
      if (hadRequestedRegion && allRegions.length > 0) {
        requestedRegionCodeRef.current = null;
        const fallback = regionsByTier.district.find((region) => region.code === 'dl-nct') || regionsByTier.district[0];
        if (fallback) setSelectedRegion(fallback);
      }
    }
    if (isDarkMode) params.set('theme', 'dark');
    else params.delete('theme');
    const map = mapRef.current;
    if (map) {
      const center = map.getCenter();
      params.set('center', `${center.lng.toFixed(4)},${center.lat.toFixed(4)}`);
      params.set('zoom', map.getZoom().toFixed(2));
      params.set('bearing', map.getBearing().toFixed(1));
      params.set('pitch', map.getPitch().toFixed(1));
    }
    const query = params.toString();
    window.history.replaceState({}, '', `${window.location.pathname}${query ? `?${query}` : ''}`);
  }, [boundaryStatus, boundaryLevel, activeMetric, selectedMetrics, activeLens, focusHub, selectedRegion, isDarkMode, allRegions, regionsByTier.district]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const regionCode = params.get('region');
    if (regionCode && boundaryStatus === 'ready') {
      const match = allRegions.find((region) => region.code === regionCode);
      if (match) {
        setBoundaryLevel(match.level);
        setSelectedRegion(match);
      } else if (allRegions.length > 0) {
        requestedRegionCodeRef.current = null;
        const fallback = regionsByTier.district.find((region) => region.code === 'dl-nct') || regionsByTier.district[0];
        if (fallback) setSelectedRegion(fallback);
      }
    }
    const metric = params.get('metric') as MetricKey | null;
    if (metric && ALL_METRIC_KEYS.includes(metric)) setActiveMetric(metric);
    const metrics = params.get('metrics')?.split(',') as MetricKey[] | undefined;
    if (metrics?.length && metrics.every((key) => ALL_METRIC_KEYS.includes(key))) setSelectedMetrics(metrics);
  }, [allRegions, regionsByTier.district, boundaryStatus]);

  // ─── Render Dedicated Upload Data Page (`/upload`) ──────────────────────────
  if (currentPage === 'upload') {
    return (
      <UploadDataPage
        allRegions={allRegions}
        regionsReady={boundaryStatus === 'ready'}
        isDarkMode={isDarkMode}
        onBackToMap={() => navigateTo('map')}
        onPublishLayer={handlePublishLayer}
      />
    );
  }

  const activeMetricCfg = METRIC_CONFIGS[effectiveChoroplethMetric || 'green_cover_pct'];
  const totalCheckedCount =
    selectedMetrics.length +
    activeOverlayIds.length +
    customLayers.filter((l) => l.visible).length;

  const sheetSnapOrder = ['peek', 'half', 'full'] as const;
  const cycleSheetSnap = (dir: 1 | -1) => {
    setMobileSheetSnap((snap) => {
      const idx = sheetSnapOrder.indexOf(snap);
      return sheetSnapOrder[Math.min(2, Math.max(0, idx + dir))];
    });
  };
  const onSheetPointerDown = (e: React.PointerEvent) => {
    sheetDragRef.current = { startY: e.clientY, startHeight: sheetRef.current?.offsetHeight || 0, moved: false, pointerId: e.pointerId };
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
  };
  const onSheetPointerUp = (e: React.PointerEvent) => {
    const drag = sheetDragRef.current;
    sheetDragRef.current = null;
    if (!drag) return;
    const dy = drag.startY - e.clientY;
    if (dy > 36) cycleSheetSnap(1);
    else if (dy < -36) cycleSheetSnap(-1);
    else if (!drag.moved) cycleSheetSnap(1);
  };
  const sheetSnapClass =
    mobileSheetSnap === 'peek'
       ? 'max-lg:h-[62px]'
      : mobileSheetSnap === 'half'
        ? 'max-lg:h-[44dvh]'
        : 'max-lg:h-[88dvh]';
  const zoomBy = (delta: number) => {
    const map = mapRef.current;
    if (map) map.zoomTo(map.getZoom() + delta, { duration: 250 });
  };
  const resetNorth = () => {
    const map = mapRef.current;
    if (map) map.easeTo({ bearing: 0, pitch: 0, duration: 350 });
  };
  const applyLens = (lens: string) => {
    const presets: Record<string, MetricKey[]> = {
      balanced: ['green_cover_pct', 'aqi_pm25'],
      environment: ['green_cover_pct', 'aqi_pm25', 'groundwater_extraction_pct'],
      wellbeing: ['clean_fuel_pct', 'piped_water_pct', 'stunting_pct', 'hospital_beds_per_10k'],
      opportunity: ['pupil_teacher_ratio', 'literacy_rate', 'population_density'],
      safety: ['crime_rate_per_lakh', 'sex_ratio', 'population_density'],
    };
    const nextMetrics = presets[lens] || presets.balanced;
    setActiveLens(lens);
    setSelectedMetrics(nextMetrics);
    setShowAqiLayer(nextMetrics.includes('aqi_pm25'));
    setActiveMetric(nextMetrics[0]);
    setActiveCustomChoroplethId(null);
  };
  const handleSelectBoundaryLevel = (nextLevel: BoundaryLevel) => {
    setBoundaryLevel(nextLevel);
    const pool = regionsByTier[nextLevel] || [];
    if (focusHub === 'all') {
      if (pool[0]) setSelectedRegion(pool[0]);
      return;
    }
    const targetCode = focusHub === 'current' ? detectedDistrictCode : focusHub;
    const hubCfg = FOCUS_NCR_HUBS.find((h) => h.regionCode === targetCode);
    const parentName = hubCfg?.parentMatch || detectedDistrictName;
    const match = pool.find((r) =>
      r.level === 'district'
        ? r.code === targetCode
        : r.parent_region === parentName ||
          r.state === parentName ||
          r.district_name?.toLowerCase() === parentName.toLowerCase()
    );
    if (match) setSelectedRegion(match);
    else if (pool[0]) setSelectedRegion(pool[0]);
  };
  const legendStops: [number, string][] = (() => {
    if (activeCustomChoropleth && activeCustomChoropleth.choroplethByDate) {
      const dateKey =
        activeCustomChoropleth.activeDate ||
        activeCustomChoropleth.availableDates?.[0] ||
        'Latest';
      const vals = Object.values(
        activeCustomChoropleth.choroplethByDate[dateKey] || {}
      ).filter((v) => Number.isFinite(v));
      if (vals.length > 0) {
        const minV = Math.min(...vals);
        const maxV = Math.max(...vals, minV + 1);
        const span = maxV - minV;
        const fmt = (n: number) => (Number.isInteger(n) ? n : Number(n.toFixed(1)));
        return [
          [fmt(minV), VIRIDIS_TEAL_AMBER[0]],
          [fmt(minV + span * 0.25), VIRIDIS_TEAL_AMBER[1]],
          [fmt(minV + span * 0.5), VIRIDIS_TEAL_AMBER[2]],
          [fmt(minV + span * 0.75), VIRIDIS_TEAL_AMBER[3]],
          [fmt(maxV), VIRIDIS_TEAL_AMBER[4]],
        ];
      }
    }
    return activeMetricCfg.stops;
  })();
  const exportMapCard = () => {
    const canvas = document.createElement('canvas');
    canvas.width = 1600;
    canvas.height = 1000;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.fillStyle = isDarkMode ? '#0b1220' : '#f1f5f9';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = isDarkMode ? '#111c2d' : '#ffffff';
    ctx.fillRect(54, 54, 1492, 892);
    ctx.fillStyle = isDarkMode ? '#e2e8f0' : '#0f172a';
    ctx.font = '700 46px system-ui';
    ctx.fillText('IndiaData.viz · Civic Map Card', 92, 132);
    ctx.font = '500 26px system-ui';
    ctx.fillStyle = '#0f9f91';
    ctx.fillText(`${boundaryLevel.toUpperCase()} · ${activeMetricCfg.shortLabel}`, 92, 190);
    ctx.fillStyle = isDarkMode ? '#cbd5e1' : '#334155';
    ctx.font = '24px system-ui';
    ctx.fillText(selectedRegion ? `${selectedRegion.name}, ${selectedRegion.state}` : `${searchedRegions.length} mapped areas`, 92, 250);
    ctx.fillText(`Civic lens: ${activeLens}  ·  Focus: ${focusHub}`, 92, 300);
    ctx.fillStyle = '#0f9f91';
    ctx.fillRect(92, 350, 1416, 2);
    try {
      const mapCanvas = mapRef.current?.getCanvas?.();
      if (mapCanvas) {
        ctx.drawImage(mapCanvas, 92, 370, 1416, 360);
        ctx.strokeStyle = isDarkMode ? '#334155' : '#cbd5e1';
        ctx.strokeRect(92, 370, 1416, 360);
      }
    } catch {
      // Preserve the card data even when canvas snapshot access is blocked.
    }
    searchedRegions.slice(0, 5).forEach((region, index) => {
      const y = 760 + index * 30;
      ctx.fillStyle = isDarkMode ? '#e2e8f0' : '#0f172a';
      ctx.font = '22px system-ui';
      ctx.fillText(region.name, 100, y);
      const value = getRegionChoroplethValue(region);
      ctx.textAlign = 'right';
      ctx.fillText(Number.isFinite(value) ? `${value} ${activeMetricCfg.unit}` : 'No data', 1480, y);
      ctx.textAlign = 'left';
      ctx.fillStyle = isDarkMode ? '#334155' : '#e2e8f0';
      ctx.fillRect(100, y + 10, 1380, 1);
    });
    ctx.fillStyle = isDarkMode ? '#64748b' : '#475569';
    ctx.font = '18px system-ui';
    ctx.fillText(`Generated ${new Date().toLocaleDateString('en-IN')} · Verified source links remain available in the app`, 92, 930);
    const link = document.createElement('a');
    link.download = `indiadata-${boundaryLevel}-${activeLens}.png`;
    link.href = canvas.toDataURL('image/png');
    link.click();
  };

  return (
    <div
      data-theme={isDarkMode ? 'dark' : 'light'}
      data-map-ready={mapStyleReady ? 'true' : 'false'}
      data-map-idle={mapIdle ? 'true' : 'false'}
      data-boundaries-ready={boundaryStatus === 'ready' ? 'true' : 'false'}
      className={`relative h-[100dvh] w-full overflow-hidden select-none ${isDarkMode ? 'theme-dark bg-slate-950 text-slate-100' : 'theme-light bg-slate-100 text-slate-900'}`}
    >
      {/* ─── FLOATING COMMAND HUD: brand, tier, search, actions ─────────────── */}
      <header ref={hudHeaderRef} className="hud-glass hud-glass-strong mobile-command absolute left-2 right-2 top-2 z-40 px-2.5 py-2 sm:left-3 sm:right-3 sm:top-3">
        <div className="flex items-center gap-1.5 lg:gap-2">
          <div className="flex shrink-0 items-center gap-2 lg:min-w-0">
            <div className="hud-chip flex h-8 w-8 shrink-0 items-center justify-center" style={{ color: 'var(--accent)' }}>
              <MapIcon className="h-4 w-4" />
            </div>
            <div className="min-w-0 leading-tight">
              <div className="flex items-center gap-1.5">
                <span className="truncate text-[13px] font-bold tracking-tight">IndiaData.viz</span>
                <span className="hud-chip hidden px-1.5 py-0.5 text-[9px] font-bold sm:inline" style={{ color: 'var(--accent)' }}>VERIFIED GIS</span>
              </div>
              <p className="hidden truncate text-[9px] lg:block" style={{ color: 'var(--ink-3)' }}>ISFR 2023 · CPCB · CGWB · NFHS-5 · UDISE+ · NCRB · DMRC</p>
            </div>
          </div>
          <button
            type="button"
            className="location-selector-mobile hud-btn min-w-0 flex-1 justify-start gap-1 px-2 text-[11px] lg:hidden"
            title={`Location: ${focusHub === 'all' ? 'All NCR' : selectedRegion?.name || detectedDistrictName}${locationSource === 'manual' ? ' (Manual)' : locationSource === 'gps' ? ' (GPS)' : ''}`}
            aria-label="Choose map location"
            onClick={(event) => { locationModalTriggerRef.current = event.currentTarget; setIsLocationOpen(true); }}
          >
            <LocateFixed className="h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 truncate">{focusHub === 'all' ? 'All NCR' : selectedRegion?.name || detectedDistrictName}</span>
            {locationSource === 'manual' && <span className="location-badge-mobile shrink-0 rounded px-1 py-0.5 text-[9px] font-bold uppercase tracking-wide" style={{ background: 'var(--accent-dim)', color: 'var(--accent)' }}>Manual</span>}
            {locationSource === 'gps' && <span className="location-badge-mobile shrink-0 rounded px-1 py-0.5 text-[9px] font-bold uppercase tracking-wide" style={{ background: 'var(--accent-dim)', color: 'var(--accent)' }}>GPS</span>}
          </button>
          <div className="hud-seg seg-desktop mx-auto max-w-full overflow-x-auto hud-scroll" role="tablist" aria-label="Boundary level">
            {([{ id: 'district', label: 'Districts 7' }, { id: 'constituency', label: 'Lok Sabha 14' }, { id: 'assembly', label: 'Assemblies 107' }, { id: 'ward', label: 'Wards 612' }] as const).map((t) => (
              <button key={t.id} data-active={boundaryLevel === t.id} aria-pressed={boundaryLevel === t.id} onClick={() => handleSelectBoundaryLevel(t.id)}>{t.label}</button>
            ))}
          </div>
          <div className="ml-auto flex shrink-0 items-center gap-1 lg:gap-1.5">
            <button className="hud-btn max-lg:hidden" data-active={isLayerDrawerOpen} aria-label="Toggle layers drawer" title="Toggle layers drawer" onClick={openLayers}>{isLayerDrawerOpen ? <PanelLeftClose className="h-4 w-4" /> : <PanelLeftOpen className="h-4 w-4" />}<span className="hidden xl:inline">Layers · {totalCheckedCount} active</span></button>
            <button className="hud-btn max-lg:hidden" data-active={statsTrayOpen} aria-label="Toggle data table" title="Toggle data table" onClick={() => setStatsTrayOpen((v) => !v)}><BarChart3 className="h-4 w-4" /><span className="hidden xl:inline">Table</span></button>
            <button className="hud-btn" title="Compare regions" aria-label="Compare regions" onClick={() => setIsCompareOpen(true)}><ArrowLeftRight className="h-4 w-4" /><span className="hidden sm:inline">Compare</span></button>
            <button className="hud-btn" title="Export PNG map card" aria-label="Export PNG map card" onClick={exportMapCard}><Download className="h-4 w-4" /><span className="hidden xl:inline">PNG</span></button>
            <button className="hud-btn hud-btn-accent" title="Upload data" aria-label="Upload data" onClick={() => navigateTo('upload')}><Upload className="h-4 w-4" /><span className="hidden lg:inline">Upload</span></button>
            <button className="hud-btn px-2" title="Toggle dark or light basemap" aria-label="Toggle dark or light basemap" onClick={() => setIsDarkMode((d) => !d)}>{isDarkMode ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}</button>
            <button
              type="button"
              className="hud-btn px-2 lg:hidden"
              aria-label={isMobileHudMinimized ? 'Expand map filters' : 'Minimize map filters'}
              aria-expanded={!isMobileHudMinimized}
              title={isMobileHudMinimized ? 'Show tiers, search & lenses' : 'Minimize filters for more map space'}
              onClick={() => setIsMobileHudMinimized((m) => !m)}
            >
              {isMobileHudMinimized ? <ChevronDown className="h-4 w-4" /> : <ChevronUp className="h-4 w-4" />}
            </button>
          </div>
        </div>
          <div className={`map-search-row mt-2 flex gap-2 max-lg:flex-col max-lg:items-stretch lg:items-center ${isMobileHudMinimized ? 'max-lg:hidden' : ''}`}>
          <div className="hud-seg seg-mobile overflow-x-auto hud-scroll" aria-label="Boundary level">
            {([{ id: 'district', label: 'Districts' }, { id: 'constituency', label: 'Lok Sabha' }, { id: 'assembly', label: 'Assemblies' }, { id: 'ward', label: 'Wards' }] as const).map((t) => (
              <button key={t.id} data-active={boundaryLevel === t.id} onClick={() => handleSelectBoundaryLevel(t.id)}>{t.label}</button>
            ))}
          </div>
          <div className="relative min-w-0 flex-1">
            <Search className="absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2" style={{ color: 'var(--ink-3)' }} />
            <input aria-label="Search regions or representatives" type="text" value={searchQuery} onChange={(e) => setSearchQuery(e.target.value)} placeholder={`Search ${boundaryLevel}, MP or MLA…`} className="hud-input h-9 w-full pl-8 pr-8 text-[12px]" />
            {searchQuery && <button aria-label="Clear search" onClick={() => setSearchQuery('')} className="absolute right-1 top-1/2 flex h-8 w-8 -translate-y-1/2 items-center justify-center" style={{ color: 'var(--ink-3)' }}><X className="h-3.5 w-3.5" /></button>}
          </div>
          <button type="button" className="location-selector hud-btn shrink-0 px-2 gap-1 max-lg:hidden" title={`Location: ${focusHub === 'all' ? 'All NCR' : selectedRegion?.name || detectedDistrictName}${locationSource === 'manual' ? ' (Manual)' : locationSource === 'gps' ? ' (GPS)' : ''}`} aria-label="Choose map location" onClick={(event) => { locationModalTriggerRef.current = event.currentTarget; setIsLocationOpen(true); }}>
            <LocateFixed className="h-4 w-4 shrink-0" />
            <span className="max-w-[88px] truncate text-[11px] md:max-w-32">{focusHub === 'all' ? 'All NCR' : selectedRegion?.name || detectedDistrictName}</span>
            {locationSource === 'manual' && <span className="hidden sm:inline rounded px-1 py-0.5 text-[9px] font-bold uppercase tracking-wide" style={{ background: 'var(--accent-dim)', color: 'var(--accent)' }}>Manual</span>}
            {locationSource === 'gps' && <span className="hidden sm:inline rounded px-1 py-0.5 text-[9px] font-bold uppercase tracking-wide" style={{ background: 'var(--accent-dim)', color: 'var(--accent)' }}>GPS</span>}
          </button>
          <span className="hud-numeric hidden shrink-0 text-[11px] sm:inline" style={{ color: 'var(--ink-2)' }}><strong>{searchedRegions.length}</strong> areas · <strong>{totalCheckedCount}</strong> layers on</span>
        </div>
        <div className="mt-2 flex items-center gap-1 overflow-x-auto pb-0.5 hud-scroll focus-strip" aria-label="Focus district">
          <span className="flex shrink-0 items-center gap-1 text-[10px] font-semibold" style={{ color: 'var(--ink-3)' }}><LocateFixed className="h-3.5 w-3.5" style={{ color: 'var(--accent)' }} /> Focus</span>
          {FOCUS_NCR_HUBS.map((hub) => {
            const label = hub.key === 'current' ? `${detectedDistrictName} (${gpsStatus === 'gps' ? 'GPS' : 'Default'})` : hub.label;
            return <button key={hub.key} data-active={focusHub === hub.key} onClick={() => handleSelectFocusHub(hub.key)} className="hud-btn shrink-0 px-2 text-[11px]" style={focusHub === hub.key ? { background: 'var(--accent-dim)', color: 'var(--accent)', borderColor: 'var(--accent)' } : undefined}>{label}</button>;
          })}
        </div>
        <div className={`mt-1.5 flex items-center gap-1 overflow-x-auto pb-0.5 hud-scroll ${isMobileHudMinimized ? 'max-lg:hidden' : ''}`} aria-label="Civic lenses">
          <span className="shrink-0 text-[10px] font-semibold" style={{ color: 'var(--ink-3)' }}>Lens</span>
          {[
            ['balanced', 'Balanced'],
            ['environment', 'Environment'],
            ['wellbeing', 'Wellbeing'],
            ['opportunity', 'Opportunity'],
            ['safety', 'Safety'],
          ].map(([key, label]) => (
            <button key={key} className="hud-btn shrink-0 px-2 text-[10px]" data-active={activeLens === key} aria-pressed={activeLens === key} onClick={() => applyLens(key)}>{label}</button>
          ))}
        </div>
        {/* Mobile active-dataset pill */}
        <div className="mt-1.5 flex items-center gap-2 text-[10px] lg:hidden mobile-active-context" style={{ color: 'var(--ink-2)' }}>
          <span className="hud-chip truncate px-1.5 py-1 font-semibold" style={{ color: 'var(--accent)' }}>{activeCustomChoropleth ? activeCustomChoropleth.name : activeMetricCfg.shortLabel}</span>
          <span className="hud-numeric shrink-0">{boundaryLevel} · {searchedRegions.length} areas</span>
        </div>
      </header>

      {/* ─── MAIN WORKSPACE: full-bleed map + floating panels ───────────────── */}
      <div className="workspace-shell absolute inset-0">
        {/* ─── LEFT PANEL: GENERIC SEARCHABLE MULTI-SECTOR LAYER CATALOG ───── */}
        <aside
          ref={sheetRef}
          aria-label="Layer catalog"
          aria-hidden={(isDesktopViewport && !isLayerDrawerOpen) || (!isDesktopViewport && mobileTab !== 'layers')}
          inert={(isDesktopViewport && !isLayerDrawerOpen) || (!isDesktopViewport && mobileTab !== 'layers')}
          className={`hud-glass hud-rise mobile-sheet absolute z-30 flex flex-col overflow-hidden transition-[transform,opacity] duration-200 max-lg:inset-x-2 max-lg:bottom-[70px] lg:bottom-3 lg:left-3 lg:top-[158px] lg:w-[348px] ${sheetSnapClass} ${mobileSheetSnap === 'peek' ? 'mobile-sheet-peek' : ''} ${mobileTab === 'layers' ? '' : 'max-lg:hidden'} ${isLayerDrawerOpen ? '' : 'lg:pointer-events-none lg:-translate-x-[112%] lg:opacity-0'}`}
          style={{ borderRadius: 'var(--radius-panel)' }}
        >
          <div className="sheet-handle flex shrink-0 items-center justify-center lg:hidden" onPointerDown={onSheetPointerDown} onPointerUp={onSheetPointerUp} role="button" aria-label="Drag to resize panel" tabIndex={0} onKeyDown={(e) => { if (e.key === 'ArrowUp') cycleSheetSnap(1); if (e.key === 'ArrowDown') cycleSheetSnap(-1); }}>
            <span className="h-1 w-10 rounded-sm" style={{ background: 'var(--glass-border-strong)' }} />
          </div>
          <button type="button" className="mobile-peek-summary mx-3 hidden items-center justify-between gap-3 px-1 text-left text-xs lg:hidden" style={{ borderColor: 'var(--glass-border)' }} onClick={() => setMobileSheetSnap('half')}>
            <span className="flex min-w-0 items-center gap-2">
              <Layers className="h-4 w-4 shrink-0" style={{ color: 'var(--accent)' }} />
              <span className="truncate font-semibold">Layers</span>
            </span>
            <span className="shrink-0 text-[11px]" style={{ color: 'var(--ink-2)' }}>{totalCheckedCount} active · tap to open</span>
          </button>
          {/* Left Panel Sticky Header: Title + Search + Category Filter Pills */}
          <div
            className="layer-sheet-header space-y-1.5 p-2.5 lg:space-y-2.5 lg:p-3.5 shrink-0"
            style={{ borderBottom: '1px solid var(--glass-border)' }}
          >
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5">
                <Layers className="w-4 h-4 text-teal-500" />
                <span className="text-xs font-bold tracking-tight">
                  Data layers
                </span>
              </div>
              <span
                className={`text-[10px] px-2 py-0.5 rounded-full font-semibold ${
                  isDarkMode
                    ? 'bg-teal-500/15 text-teal-300 border border-teal-500/30'
                    : 'bg-teal-50 text-teal-700 border border-teal-200'
                }`}
              >
                {totalCheckedCount} on map
              </span>
              <div className="flex items-center gap-1 ml-1">
                <button
                  type="button"
                  className="hud-btn hud-drawer-close lg:hidden"
                  aria-label="Expand or collapse layers"
                  title="Expand or collapse layers"
                  onClick={() => cycleSheetSnap(mobileSheetSnap === 'full' ? -1 : 1)}
                >
                  {mobileSheetSnap === 'full' ? <ChevronDown className="h-4 w-4" /> : <ChevronUp className="h-4 w-4" />}
                </button>
                <button type="button" className="hud-btn hud-drawer-close" aria-label="Close layers" title="Close layers" onClick={() => { setIsLayerDrawerOpen(false); setMobileSheetSnap('peek'); setMobileTab('layers'); }}><X className="h-4 w-4" /></button>
              </div>
            </div>

            {/* Search through available data layers */}
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={layerSearchQuery}
                onChange={(e) => setLayerSearchQuery(e.target.value)}
                placeholder="Search CGWB, Hospitals, Metro, Crime, UDISE+…"
                className={`w-full pl-8 pr-7 py-1.5 lg:py-2 rounded-xl text-xs border transition-colors ${
                  isDarkMode
                    ? 'bg-slate-950 border-slate-800 text-slate-100 focus:border-teal-500/60'
                    : 'bg-white border-slate-300 text-slate-900 focus:border-teal-600'
                } outline-none`}
              />
              {layerSearchQuery && (
                <button
                  type="button"
                  onClick={() => setLayerSearchQuery('')}
                  className="layer-search-clear absolute right-2 top-1/2 -translate-y-1/2 flex items-center justify-center text-slate-400 hover:text-slate-200 cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            {/* Filter by Sector / Archetype Pills */}
            <div className="layer-category-strip flex flex-nowrap items-center gap-1.5 overflow-x-auto hud-scroll pb-0.5">
              <Filter className="w-3 h-3 text-slate-400 shrink-0 mr-0.5" />
              {(
                [
                  { id: 'all', label: 'All' },
                  { id: 'env_water', label: 'Env & Water' },
                  { id: 'health_edu', label: 'Health & Edu' },
                  { id: 'transit_infra', label: 'Transit & Infra' },
                  { id: 'safety_census', label: 'Safety & Census' },
                  { id: 'uploaded', label: 'Uploaded' },
                ] as const
              ).map((cat) => (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => setLayerCategoryFilter(cat.id)}
                  className={`shrink-0 px-2 py-0.5 rounded-lg text-[10px] font-semibold whitespace-nowrap cursor-pointer transition-colors ${
                    layerCategoryFilter === cat.id
                      ? 'bg-teal-500 text-slate-950'
                      : isDarkMode
                        ? 'bg-slate-950 text-slate-400 hover:text-slate-200 border border-slate-800'
                        : 'bg-white text-slate-600 hover:text-slate-900 border border-slate-200'
                  }`}
                >
                  {cat.label}
                </button>
              ))}
            </div>
          </div>

          {/* Scrollable Layer List: Checked on Top, then Available A–Z */}
          <div className="hud-scroll flex-1 overflow-y-auto p-3 space-y-2.5">
            {unifiedCatalogItems.length === 0 ? (
              <div className="hud-chip p-4 text-center text-xs leading-relaxed">
                <div className="font-bold" style={{ color: 'var(--ink)' }}>No datasets match “{layerSearchQuery}”</div>
                <p className="mt-1" style={{ color: 'var(--ink-2)' }}>A layer is a dataset shown on the map, such as air quality or groundwater. Try a shorter search or clear the category filter to see more layers.</p>
                <button className="hud-btn hud-btn-accent mt-3 w-full" onClick={() => { setLayerSearchQuery(''); setLayerCategoryFilter('all'); }}>Show all datasets</button>
              </div>
            ) : (
              unifiedCatalogItems.map((item, idx) => {
                const prevItem = idx > 0 ? unifiedCatalogItems[idx - 1] : null;
                const showSectionHeader =
                  idx === 0 || (prevItem && prevItem.checked !== item.checked);

                const isColoringMap =
                  item.kind === 'custom'
                    ? activeCustomChoropleth?.id === item.id
                    : item.kind === 'builtin-metric' &&
                      !activeCustomChoropleth &&
                      effectiveChoroplethMetric === item.metricKey;

                const badgeColors: Record<LayerCategory, string> = {
                  environment: 'bg-emerald-500/15 text-emerald-400',
                  water: 'bg-sky-500/15 text-sky-400',
                  health: 'bg-pink-500/15 text-pink-400',
                  transport: 'bg-cyan-500/15 text-cyan-400',
                  education: 'bg-indigo-500/15 text-indigo-400',
                  safety: 'bg-orange-500/15 text-orange-400',
                  infrastructure: 'bg-purple-500/15 text-purple-400',
                  demographics: 'bg-amber-500/15 text-amber-400',
                  uploaded: 'bg-teal-500/15 text-teal-400',
                };

                return (
                  <div key={item.id} className="space-y-2">
                    {showSectionHeader && (
                      <div className="flex items-center justify-between pt-1 px-1">
                        <span
                          className={`text-[10px] font-bold uppercase tracking-wider ${
                            item.checked
                              ? 'text-teal-500'
                              : isDarkMode
                                ? 'text-slate-500'
                                : 'text-slate-400'
                          }`}
                        >
                          {item.checked
                            ? 'Active on map'
                            : 'Data catalog'}
                        </span>
                      </div>
                    )}

                    <div
                      className={`rounded-xl border transition-all ${
                        item.checked
                          ? isDarkMode
                            ? 'bg-slate-950 border-teal-500/50 shadow-md shadow-teal-950/20'
                            : 'bg-teal-50/40 border-teal-500/50 shadow-xs'
                          : isDarkMode
                            ? 'bg-slate-950/40 border-slate-800/80 hover:border-slate-700'
                            : 'bg-white border-slate-200 hover:border-slate-300'
                      }`}
                    >
                      {/* Top Row: Checkbox + Title + Category Badge */}
                      <div className="p-3 flex items-start gap-2.5">
                        <button
                          type="button"
                          role="checkbox"
                          aria-checked={item.checked}
                          onClick={() => handleToggleLayerCheck(item)}
                          className={`mt-0.5 w-4 h-4 rounded-md flex items-center justify-center border transition-all cursor-pointer shrink-0 ${
                            item.checked
                              ? 'bg-teal-500 border-teal-500 text-slate-950'
                              : isDarkMode
                                ? 'bg-slate-900 border-slate-600 hover:border-teal-400'
                                : 'bg-white border-slate-300 hover:border-teal-600'
                          }`}
                        >
                          {item.checked && <Check className="w-3 h-3 stroke-[3]" />}
                        </button>

                        <div
                          onClick={() => handleToggleLayerCheck(item)}
                          className="flex-1 min-w-0 cursor-pointer"
                        >
                          <div className="flex items-center justify-between gap-1.5">
                            <span
                              className={`text-xs font-bold leading-snug ${
                                item.checked
                                  ? isDarkMode
                                    ? 'text-white'
                                    : 'text-slate-900'
                                  : isDarkMode
                                    ? 'text-slate-300'
                                    : 'text-slate-700'
                              }`}
                            >
                              {item.title}
                            </span>
                          </div>

                          <div className="flex flex-wrap items-center gap-1.5 mt-1">
                            <span
                              className={`text-[9px] px-1.5 py-0.5 rounded font-semibold ${
                                badgeColors[item.category] || 'bg-slate-800 text-slate-300'
                              }`}
                            >
                              {item.categoryLabel}
                            </span>
                            <span
                              className={`text-[10px] ${
                                isDarkMode ? 'text-slate-400' : 'text-slate-500'
                              }`}
                            >
                              • {item.geometryLabel}
                            </span>
                          </div>
                        </div>
                      </div>

                      {/* Expanded Controls When Checked: Description + Opacity Slider + Map Fill Switch + Source */}
                      {item.checked && (
                        <div
                          className={`px-3 pb-3 pt-2 border-t space-y-2.5 text-[11px] ${
                            isDarkMode ? 'border-slate-800/80' : 'border-slate-200/80'
                          }`}
                        >
                          {item.description && (
                            <p
                              className={`text-[10px] leading-relaxed ${
                                isDarkMode ? 'text-slate-400' : 'text-slate-600'
                              }`}
                            >
                              {item.description}
                            </p>
                          )}

                          {item.kind === 'custom' &&
                            item.customLayer?.sourceMode === 'live' &&
                            item.customLayer?.liveInfo?.state === 'error' && (
                              <div
                                role="alert"
                                className={`flex items-center justify-between gap-2 rounded-lg border px-2 py-1.5 text-[10px] ${
                                  isDarkMode
                                    ? 'border-amber-500/40 bg-amber-950/40 text-amber-300'
                                    : 'border-amber-300 bg-amber-50 text-amber-800'
                                }`}
                              >
                                <span className="min-w-0 truncate">
                                  {item.customLayer.liveInfo.message || 'Live fetch failed'}
                                </span>
                                <button
                                  type="button"
                                  onClick={() =>
                                    setCustomLayers((prev) =>
                                      prev.map((x) =>
                                        x.id === item.id
                                          ? { ...x, liveLoaded: false, liveInfo: { state: 'idle' } }
                                          : x
                                      )
                                    )
                                  }
                                  className={`shrink-0 font-semibold underline cursor-pointer ${
                                    isDarkMode ? 'text-amber-200 hover:text-white' : 'text-amber-900 hover:text-amber-700'
                                  }`}
                                >
                                  Retry fetch
                                </button>
                              </div>
                            )}

                          {/* Opacity Slider */}
                          <div className="space-y-1">
                            <div className="flex items-center justify-between">
                              <span
                                className={`text-[10px] font-medium flex items-center gap-1 ${
                                  isDarkMode ? 'text-slate-400' : 'text-slate-600'
                                }`}
                              >
                                <Sliders className="w-3 h-3 text-teal-500" />
                                Layer Opacity
                              </span>
                              <span className="font-mono text-[10px] font-bold text-teal-500">
                                {Math.round(item.opacity * 100)}%
                              </span>
                            </div>
                            <input
                              type="range"
                              aria-label={`Opacity for ${item.title}`}
                              min={0.1}
                              max={1}
                              step={0.05}
                              value={item.opacity}
                              onChange={(e) =>
                                handleLayerOpacityChange(item, Number(e.target.value))
                              }
                              className="w-full h-1.5 bg-slate-700 rounded-lg appearance-none cursor-pointer accent-teal-500"
                            />
                          </div>

                          {/* CPCB Air Quality Mode Switcher inside the Air Pollution Card */}
                          {item.metricKey === 'aqi_pm25' && (
                            <div className="space-y-1.5 pt-0.5">
                              <div className="flex items-center justify-between text-[10px]">
                                <span
                                  className={
                                    isDarkMode ? 'text-slate-400' : 'text-slate-600'
                                  }
                                >
                                  Overlay Mode ({aqiStations.length} CPCB Stations):
                                </span>
                                <button
                                  type="button"
                                  onClick={handleSyncLiveCpcb}
                                  disabled={syncingLiveAqi}
                                  className="text-sky-500 hover:underline font-semibold cursor-pointer"
                                >
                                  {syncingLiveAqi ? 'Syncing…' : 'Sync Live API'}
                                </button>
                              </div>
                              {liveAqiMessage && (
                                <p
                                  role={liveAqiMessage.kind === 'error' ? 'alert' : 'status'}
                                  className={`text-[10px] font-medium ${
                                    liveAqiMessage.kind === 'error'
                                      ? isDarkMode
                                        ? 'text-amber-400'
                                        : 'text-amber-700'
                                      : isDarkMode
                                        ? 'text-emerald-400'
                                        : 'text-emerald-700'
                                  }`}
                                >
                                  {liveAqiMessage.text}
                                </p>
                              )}
                              <div
                                className={`grid grid-cols-3 gap-1 p-1 rounded-lg ${
                                  isDarkMode ? 'bg-slate-900' : 'bg-slate-200/70'
                                }`}
                              >
                                {(
                                  [
                                    { id: 'stations', label: 'Stations' },
                                    { id: 'blended', label: 'IDW Field' },
                                    { id: 'both', label: 'Both' },
                                  ] as const
                                ).map((m) => (
                                  <button
                                    key={m.id}
                                    type="button"
                                    onClick={() => setAqiDisplayMode(m.id)}
                                    className={`py-1 rounded text-[10px] font-semibold cursor-pointer transition-colors ${
                                      aqiDisplayMode === m.id
                                        ? 'bg-amber-500 text-slate-950'
                                        : isDarkMode
                                          ? 'text-slate-400 hover:text-white'
                                          : 'text-slate-600 hover:text-slate-900'
                                    }`}
                                  >
                                    {m.label}
                                  </button>
                                ))}
                              </div>
                            </div>
                          )}

                          {/* Bottom Row: Color Map Button + Direct Source Link */}
                          <div className="flex items-center justify-between gap-2 pt-0.5">
                            <div className="flex items-center gap-2 min-w-0">
                              {item.sourceUrl ? (
                                <a
                                  href={item.sourceUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="text-[10px] font-semibold text-teal-500 hover:underline inline-flex items-center gap-1 min-w-0 max-w-full"
                                  title={item.publisher}
                                >
                                  <span className="truncate">{item.publisher}</span>
                                  <ExternalLink className="w-2.5 h-2.5 shrink-0" />
                                </a>
                              ) : (
                                <span className="text-[10px] text-slate-400 truncate">
                                  {item.publisher}
                                </span>
                              )}
                            </div>

                            {item.supportsMapFill && (
                              <button
                                type="button"
                                onClick={() => {
                                  if (item.kind === 'custom' && item.customLayer) {
                                    setActiveCustomChoroplethId(item.customLayer.id);
                                    if (item.customLayer.boundaryLevel) {
                                      setBoundaryLevel(item.customLayer.boundaryLevel);
                                    }
                                  } else if (item.metricKey) {
                                    setActiveCustomChoroplethId(null);
                                    setActiveMetric(item.metricKey);
                                  }
                                }}
                                className={`px-2 py-0.5 rounded-md text-[10px] font-bold cursor-pointer transition-colors shrink-0 ${
                                  isColoringMap
                                    ? 'bg-teal-500 text-slate-950'
                                    : isDarkMode
                                      ? 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                                      : 'bg-slate-200 text-slate-700 hover:bg-slate-300'
                                }`}
                              >
                                {isColoringMap ? 'Active Map Fill' : 'Set Map Fill'}
                              </button>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })
            )}

            {/* Upload Call-to-Action Footer Card */}
            <div
              className={`p-3.5 rounded-xl border text-xs space-y-2 mt-3 ${
                isDarkMode
                  ? 'bg-slate-950/70 border-slate-800 text-slate-300'
                  : 'bg-slate-50 border-slate-200 text-slate-700'
              }`}
            >
              <div className="font-bold flex items-center gap-1.5 text-teal-500">
                <Sparkles className="w-3.5 h-3.5" />
                <span>Add Any Custom / API Layer</span>
              </div>
              <p
                className={`text-[11px] leading-relaxed ${
                  isDarkMode ? 'text-slate-400' : 'text-slate-500'
                }`}
              >
                Import CSV, JSON, GeoJSON, or live data.gov.in API resources on the Upload Page to map additional Choropleths or GPS Points.
              </p>
              <button
                type="button"
                onClick={() => navigateTo('upload')}
                className="w-full py-2 rounded-lg bg-teal-500 hover:bg-teal-400 text-slate-950 font-bold text-xs cursor-pointer transition-colors"
              >
                Go to Upload Data Page &rarr;
              </button>
            </div>
          </div>
        </aside>

        {/* ─── CENTER INTERACTIVE MAPLIBRE CANVAS ─────────────────────────── */}
        <main className="absolute inset-0 overflow-hidden">
          <div ref={mapContainerRef} className={`absolute inset-0 h-full w-full ${isMapPickingLocation ? 'map-location-picking' : ''}`} aria-label="Interactive map of Delhi NCR civic data" role="application" />
          {isMapPickingLocation && <div className="hud-glass absolute left-1/2 top-[calc(var(--hud-header-bottom,168px)+8px)] z-40 flex -translate-x-1/2 items-center gap-3 px-3 py-2 text-xs"><span>Click the map to choose a location</span><button className="hud-btn" onClick={() => { setIsMapPickingLocation(false); requestAnimationFrame(() => locationModalTriggerRef.current?.focus()); }}>Cancel</button></div>}

          {/* Custom map controls: zoom, reset north, my district */}
          <div className="map-controls-cluster hud-glass absolute right-2 top-[142px] z-20 flex flex-col overflow-hidden sm:right-3 lg:top-[158px]" data-inspector-open={isInspectorOpen} role="group" aria-label="Map controls">
            <button className="hud-btn border-0 px-2" style={{ borderRadius: 0 }} aria-label="Zoom in" title="Zoom in" onClick={() => zoomBy(1)}><Plus className="h-4 w-4" /></button>
            <button className="hud-btn border-0 px-2" style={{ borderRadius: 0, borderTop: '1px solid var(--glass-border)' }} aria-label="Zoom out" title="Zoom out" onClick={() => zoomBy(-1)}><Minus className="h-4 w-4" /></button>
            <button className="hud-btn border-0 px-2" style={{ borderRadius: 0, borderTop: '1px solid var(--glass-border)' }} aria-label="Reset north" title="Reset north" onClick={resetNorth}><Compass className="h-4 w-4" /></button>
            <button className="hud-btn border-0 px-2" style={{ borderRadius: 0, borderTop: '1px solid var(--glass-border)' }} title="Choose location" aria-label="Choose location" onClick={(event) => { locationModalTriggerRef.current = event.currentTarget; setIsLocationOpen(true); }}><LocateFixed className="h-4 w-4" /></button>
          </div>

          {/* Boundary loading / error / ready status */}
          {boundaryStatus === 'loading' && (
            <div className="boundary-status hud-glass absolute left-1/2 top-[168px] z-20 w-[min(92vw,380px)] -translate-x-1/2 p-3 lg:top-[158px]" role="status" aria-live="polite">
              <div className="flex items-center gap-2 text-[11px] font-semibold"><Database className="h-4 w-4" style={{ color: 'var(--accent)' }} /> Loading verified boundaries…</div>
              <div className="mt-2 space-y-1.5"><div className="hud-skeleton h-3 w-full" /><div className="hud-skeleton h-3 w-2/3" /></div>
              <p className="mt-2 text-[10px]" style={{ color: 'var(--ink-3)' }}>Fetching the 740 official GIS polygons. The map fills in as soon as they arrive.</p>
            </div>
          )}
          {boundaryStatus === 'error' && (
            <div className="boundary-error-banner hud-glass absolute left-1/2 top-[168px] z-20 w-[min(92vw,400px)] -translate-x-1/2 p-3 lg:top-[158px]" role="alert">
              <div className="flex items-start gap-2">
                <CircleAlert className="mt-0.5 h-4 w-4 shrink-0" style={{ color: 'var(--danger)' }} />
                <div className="min-w-0"><div className="text-[12px] font-bold">Boundaries could not be loaded</div><p className="mt-1 break-words text-[11px]" style={{ color: 'var(--ink-2)' }}>{boundaryError || 'The spatial database is unreachable.'}</p></div>
              </div>
              <button className="hud-btn hud-btn-accent mt-2 w-full" onClick={() => setBoundaryReloadKey((k) => k + 1)}><RefreshCw className="h-3.5 w-3.5" /> Retry loading boundaries</button>
            </div>
          )}

          {/* Ward Rural / Industrial Gap Notice Banner */}
          {boundaryLevel === 'ward' && (
            <div className="ward-gap-banner hud-glass absolute left-2 right-2 top-[142px] z-10 flex items-start gap-2 p-2.5 text-[11px] sm:left-3 sm:right-auto sm:max-w-md lg:left-[416px] lg:top-[158px]">
              <Info className="w-4 h-4 text-teal-500 shrink-0 mt-0.5" />
              <span>
                Showing <strong>612 digitized Urban Local Body (ULB) wards</strong> across MCD, NDMC, Delhi Cantt, MCF, MCG, GMC &amp; Sonipat MC with parent district outlines. Unfilled gaps between cities represent rural Gram Panchayats or Industrial Authorities.
              </span>
            </div>
          )}

          {/* ─── DYNAMIC HOVER TOOLTIP FOR REGION POLYGONS ───────────────── */}
          {hoveredFeature && !hoveredStation && !hoveredOverlayPoint && (
            <div
              className={`pointer-events-none absolute z-30 w-80 p-3.5 rounded-2xl border shadow-2xl text-xs space-y-2 backdrop-blur-md ${
                isDarkMode
                  ? 'bg-slate-950/95 border-teal-500/40 text-slate-100'
                  : 'bg-white/95 border-teal-600/40 text-slate-900'
              }`}
              style={{
                left: Math.max(8, Math.min(hoveredFeature.x + 16, window.innerWidth - 336)),
                top: Math.max(168, hoveredFeature.y - 20),
              }}
            >
              <div
                className={`border-b pb-1.5 ${
                  isDarkMode ? 'border-slate-800' : 'border-slate-200'
                }`}
              >
                <div className="flex items-center justify-between">
                  <span className="text-[10px] uppercase tracking-wider font-bold text-teal-700">
                    {hoveredFeature.region.level} • {hoveredFeature.region.state}
                  </span>
                  <span
                    className={`text-[10px] font-mono ${
                      isDarkMode ? 'text-slate-400' : 'text-slate-500'
                    }`}
                  >
                    {hoveredFeature.region.area_sq_km} km²
                  </span>
                </div>
                <div className="font-bold text-sm mt-0.5">
                  {hoveredFeature.region.name}
                </div>
              </div>

              {/* All Checked Choropleth Metrics from Left Panel */}
              <div className="space-y-1">
                <div
                  className={`text-[10px] font-semibold uppercase tracking-wider ${
                    isDarkMode ? 'text-slate-400' : 'text-slate-500'
                  }`}
                >
                  Checked Region Metrics ({selectedMetrics.length}):
                </div>

                {selectedMetrics.map((mKey) => {
                  const mCfg = METRIC_CONFIGS[mKey];
                  const val =
                    mKey === 'population_density'
                      ? hoveredFeature.region.population_density ||
                        hoveredFeature.region.density
                      : hoveredFeature.region[mKey];
                  return (
                    <div
                      key={mKey}
                      className="flex items-center justify-between text-xs py-0.5"
                    >
                      <span className={isDarkMode ? 'text-slate-300' : 'text-slate-600'}>
                        {mCfg.shortLabel}:
                      </span>
                      <span className="font-mono font-bold text-teal-500">
                        {val !== undefined && val !== null ? String(val) : '—'} {mCfg.unit}
                      </span>
                    </div>
                  );
                })}

                {customLayers
                  .filter((l) => l.visible && l.type === 'choropleth')
                  .map((layer) => {
                    const dKey =
                      layer.activeDate || layer.availableDates?.[0] || 'Latest';
                    const val =
                      layer.choroplethByDate?.[dKey]?.[hoveredFeature.region.code];
                    return (
                      <div
                        key={layer.id}
                        className={`flex items-center justify-between text-xs py-0.5 border-t ${
                          isDarkMode ? 'border-slate-800/70' : 'border-slate-200'
                        }`}
                      >
                        <span className="text-sky-500 truncate max-w-[150px] font-medium">
                          {layer.metricLabel || layer.name}:
                        </span>
                        <span className="font-mono font-bold text-sky-500">
                          {val !== undefined ? `${val} ${layer.unit || ''}` : 'N/A'}
                        </span>
                      </div>
                    );
                  })}
              </div>

              <div
                className={`pt-1 border-t text-[10px] flex items-center justify-between ${
                  isDarkMode
                    ? 'border-slate-800 text-slate-400'
                    : 'border-slate-200 text-slate-500'
                }`}
              >
                <span className="truncate max-w-[165px]">
                  Rep: {hoveredFeature.region.rep_name || 'Verified'}
                </span>
                <span className="text-teal-500 font-semibold">
                  Click for Sources &rarr;
                </span>
              </div>
            </div>
          )}

          {/* Hover Tooltip for CPCB Air Quality Station Marker */}
          {hoveredStation && (
            <div
              className={`pointer-events-none absolute z-30 w-68 p-3 rounded-2xl border shadow-2xl text-xs space-y-1.5 ${
                isDarkMode
                  ? 'bg-slate-950/95 border-amber-500/50 text-slate-100'
                  : 'bg-white/95 border-amber-500 text-slate-900'
              }`}
              style={{
                left: Math.max(8, Math.min(hoveredStation.x + 14, window.innerWidth - 288)),
                top: Math.max(12, hoveredStation.y - 20),
              }}
            >
              <div className="text-[10px] font-bold uppercase tracking-wider text-amber-500">
                CPCB CAAQMS Monitoring Station
              </div>
              <div className="font-bold">{hoveredStation.station.station}</div>
              <div className="grid grid-cols-3 gap-2 pt-1 text-center">
                <div
                  className={`p-1.5 rounded ${
                    isDarkMode ? 'bg-slate-900' : 'bg-slate-100'
                  }`}
                >
                  <div className="text-[9px] text-slate-400">AQI</div>
                  <div className="font-mono font-bold text-amber-500">
                    {hoveredStation.station.aqi}
                  </div>
                </div>
                <div
                  className={`p-1.5 rounded ${
                    isDarkMode ? 'bg-slate-900' : 'bg-slate-100'
                  }`}
                >
                  <div className="text-[9px] text-slate-400">PM2.5</div>
                  <div className="font-mono font-bold text-rose-500">
                    {hoveredStation.station.pm25}
                  </div>
                </div>
                <div
                  className={`p-1.5 rounded ${
                    isDarkMode ? 'bg-slate-900' : 'bg-slate-100'
                  }`}
                >
                  <div className="text-[9px] text-slate-400">PM10</div>
                  <div className="font-mono font-bold text-sky-500">
                    {hoveredStation.station.pm10}
                  </div>
                </div>
              </div>
              <div className="text-[10px] text-slate-400 pt-1">
                Click station pin to open source link in side panel
              </div>
            </div>
          )}

          {/* Hover Tooltip for Any Verified Spatial Overlay Point (Hospital, DWLR Well, Fire Station, Metro Hub, WtE/EV) */}
          {hoveredOverlayPoint && (
            <div
              className={`pointer-events-none absolute z-30 w-76 p-3.5 rounded-2xl border shadow-2xl text-xs space-y-1.5 ${
                isDarkMode
                  ? 'bg-slate-950/95 border-sky-500/50 text-slate-100'
                  : 'bg-white/95 border-sky-500 text-slate-900'
              }`}
              style={{
                left: Math.max(8, Math.min(hoveredOverlayPoint.x + 14, window.innerWidth - 320)),
                top: Math.max(12, hoveredOverlayPoint.y - 20),
              }}
            >
              <div className="flex items-center justify-between">
                <span className="text-[10px] font-bold uppercase tracking-wider text-sky-400">
                  {hoveredOverlayPoint.layer.shortTitle}
                </span>
                {hoveredOverlayPoint.point.statusBadge && (
                  <span className="text-[9px] px-1.5 py-0.5 rounded bg-sky-500/20 text-sky-300 font-semibold">
                    {hoveredOverlayPoint.point.statusBadge}
                  </span>
                )}
              </div>
              <div className="font-bold text-sm leading-snug">
                {hoveredOverlayPoint.point.name}
              </div>
              <div className="text-[11px] text-slate-400">
                {hoveredOverlayPoint.point.city}, {hoveredOverlayPoint.point.state}
              </div>
              <div
                className={`p-2 rounded-lg border flex items-center justify-between ${
                  isDarkMode
                    ? 'bg-slate-900 border-slate-800'
                    : 'bg-slate-50 border-slate-200'
                }`}
              >
                <span className="text-[10px] text-slate-400">
                  {hoveredOverlayPoint.point.primaryMetricLabel}:
                </span>
                <span className="font-mono font-bold text-teal-400">
                  {hoveredOverlayPoint.point.primaryMetricValue}{' '}
                  {hoveredOverlayPoint.point.primaryMetricUnit}
                </span>
              </div>
              <div className="text-[10px] text-teal-400 font-semibold pt-0.5">
                Click pin to inspect &amp; open official source link &rarr;
              </div>
            </div>
          )}

          {/* Legend Card — offset past the drawer tray on desktop, hidden under the sheet on mobile */}
          <div className={`map-legend hud-glass absolute z-10 hidden w-[260px] space-y-2 p-3 text-xs lg:bottom-3 lg:block ${isLayerDrawerOpen ? 'lg:left-[416px]' : 'lg:left-3'} ${statsTrayOpen ? 'lg:bottom-[240px]' : ''}`}>
            {hasActiveChoropleth ? (
              <>
                <div className="flex items-center justify-between gap-3">
                  <span className="font-bold">
                    {activeCustomChoropleth
                      ? `${activeCustomChoropleth.name} (${activeCustomChoropleth.unit})`
                      : activeMetricCfg.label}
                  </span>
                </div>
                <div className="flex items-center gap-1">
                  {legendStops.map(([val, col], idx) => (
                    <div key={idx} className="flex-1 text-center">
                      <div
                        className="h-2.5 w-full rounded-sm mb-1"
                        style={{ backgroundColor: col }}
                      />
                      <span
                        className={`text-[9px] font-mono ${
                          isDarkMode ? 'text-slate-400' : 'text-slate-500'
                        }`}
                      >
                        {val}
                      </span>
                    </div>
                  ))}
                </div>
                <div
                  className={`pt-1 border-t flex items-center justify-between text-[10px] ${
                    isDarkMode ? 'border-slate-800' : 'border-slate-200'
                  }`}
                >
                  <a
                    href={
                      activeCustomChoropleth?.sourceUrl || activeMetricCfg.sourceUrl
                    }
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-teal-500 hover:underline inline-flex items-center gap-1 font-semibold"
                  >
                    Verify Legend Source <ExternalLink className="w-2.5 h-2.5" />
                  </a>
                  <span
                    className={`font-mono ${
                      isDarkMode ? 'text-slate-400' : 'text-slate-500'
                    }`}
                  >
                    Opacity: {Math.round(activeChoroplethOpacity * 100)}%
                  </span>
                </div>
              </>
            ) : (
              <div className="space-y-1">
                <div className="font-bold">No active map fill layers</div>
                <p
                  className={`text-[10px] leading-snug ${
                    isDarkMode ? 'text-slate-400' : 'text-slate-500'
                  }`}
                >
                  Select a dataset in Layers to color the map.
                </p>
              </div>
            )}
          </div>

          {/* Bottom stats tray: filtered regions as a table (desktop tray / mobile Stats tab) */}
          <div className={`hud-glass absolute z-20 overflow-hidden max-lg:inset-x-2 max-lg:bottom-[74px] lg:bottom-3 ${isLayerDrawerOpen ? 'lg:left-[416px]' : 'lg:left-3'} ${isInspectorOpen ? 'lg:right-[392px]' : 'lg:right-3'} ${sheetSnapClass} ${mobileTab === 'stats' && statsTrayOpen ? 'max-lg:block' : 'max-lg:hidden'} ${statsTrayOpen ? 'lg:block' : 'lg:hidden'}`} role="region" aria-label="Region data table" aria-hidden={!statsTrayOpen || (!isDesktopViewport && mobileTab !== 'stats')} inert={!statsTrayOpen || (!isDesktopViewport && mobileTab !== 'stats')}>
            <div className="sheet-handle flex items-center justify-center lg:hidden" onPointerDown={onSheetPointerDown} onPointerUp={onSheetPointerUp} role="button" aria-label="Drag to resize table" tabIndex={0} onKeyDown={(e) => { if (e.key === 'ArrowUp') cycleSheetSnap(1); if (e.key === 'ArrowDown') cycleSheetSnap(-1); }}><span className="h-1 w-10 rounded-sm" style={{ background: 'var(--glass-border-strong)' }} /></div>
            <div className="flex items-center justify-between gap-2 px-3 pt-2.5">
              <span className="text-[11px] font-bold">{boundaryLevel} — {searchedRegions.length} {searchedRegions.length === 1 ? 'area' : 'areas'} · {activeMetricCfg.shortLabel} ({activeMetricCfg.unit})</span>
              <button className="hud-btn hud-drawer-close px-2" aria-label="Close data table" title="Close data table" onClick={() => { setStatsTrayOpen(false); setMobileSheetSnap('peek'); setMobileTab('layers'); }}><X className="h-4 w-4" /></button>
            </div>
            <p className="px-3 pt-0.5 text-[10px]" style={{ color: 'var(--ink-3)' }}>Tap a row to inspect it on the map. Values use the dataset that is currently colouring the map.</p>
            <div className="hud-scroll mt-2 max-h-[180px] overflow-auto px-2 pb-2 lg:max-h-[190px]">
              {searchedRegions.length === 0 ? (
                <div className="p-4 text-center text-[11px]" style={{ color: 'var(--ink-2)' }}>No areas match “{searchQuery}”. Clear the search or pick a different focus district — every polygon at this level will reappear here.</div>
              ) : (
                <table className="w-full sm:min-w-[520px] border-collapse text-[11px]">
                  <thead><tr style={{ color: 'var(--ink-3)' }}><th className="px-2 py-1.5 text-left font-semibold">Area</th><th className="table-col-desktop px-2 py-1.5 text-left font-semibold">State / Parent</th><th className="px-2 py-1.5 text-right font-semibold whitespace-nowrap">{activeMetricCfg.shortLabel}</th><th className="table-col-desktop px-2 py-1.5 text-right font-semibold">Area km²</th></tr></thead>
                  <tbody>
                    {searchedRegions.slice(0, 120).map((r) => (
                      <tr key={r.code} onClick={() => { setSelectedRegion(r); setSelectedStation(null); setSelectedOverlayPoint(null); setSelectedTransitLine(null); openInspector(); const map = mapRef.current; if (map && r.center) map.flyTo({ center: r.center, duration: 600 }); }} className="cursor-pointer" style={{ borderTop: '1px solid var(--glass-border)', background: selectedRegion?.code === r.code ? 'var(--accent-dim)' : undefined }}>
                        <td className="max-w-[180px] sm:max-w-[220px] truncate px-2 py-1.5 font-semibold">{r.name}</td>
                        <td className="table-col-desktop max-w-[180px] truncate px-2 py-1.5" style={{ color: 'var(--ink-2)' }}>{r.state}{r.parent_region ? ` · ${r.parent_region}` : ''}</td>
                        <td className="hud-numeric whitespace-nowrap px-2 py-1.5 text-right font-bold" style={{ color: 'var(--accent)' }}>{(() => { const v = getRegionChoroplethValue(r); return Number.isFinite(v) ? `${v} ${activeCustomChoropleth ? (activeCustomChoropleth.unit || '') : activeMetricCfg.unit}` : '—'; })()}</td>
                        <td className="table-col-desktop hud-numeric px-2 py-1.5 text-right" style={{ color: 'var(--ink-2)' }}>{r.area_sq_km ?? '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </main>

        {/* ─── RIGHT SIDE PANEL: VERIFIED DATA & CLICKABLE SOURCE LINKS ───── */}
        <aside
          aria-label="Inspector"
          aria-hidden={(isDesktopViewport && !isInspectorOpen) || (!isDesktopViewport && (mobileTab !== 'inspect' || mobileSheetSnap === 'peek'))}
          inert={(isDesktopViewport && !isInspectorOpen) || (!isDesktopViewport && (mobileTab !== 'inspect' || mobileSheetSnap === 'peek'))}
          className={`mobile-sheet hud-glass hud-rise hud-scroll absolute z-30 flex flex-col overflow-y-auto transition-[transform,opacity] duration-200 max-lg:inset-x-2 max-lg:bottom-[74px] lg:bottom-3 lg:right-3 lg:top-[158px] lg:w-[372px] ${sheetSnapClass} ${mobileTab === 'inspect' ? '' : 'max-lg:hidden'} ${isInspectorOpen ? '' : 'lg:pointer-events-none lg:translate-x-[112%] lg:opacity-0'}`}
        >
          <div className="sheet-handle flex shrink-0 items-center justify-center lg:hidden" onPointerDown={onSheetPointerDown} onPointerUp={onSheetPointerUp} role="button" aria-label="Drag to resize panel" tabIndex={0} onKeyDown={(e) => { if (e.key === 'ArrowUp') cycleSheetSnap(1); if (e.key === 'ArrowDown') cycleSheetSnap(-1); }}>
            <span className="h-1 w-10 rounded-sm" style={{ background: 'var(--glass-border-strong)' }} />
          </div>
          <div className="sticky top-0 z-10 flex shrink-0 items-center justify-between gap-2 px-3 py-2" style={{ background: 'var(--glass-bg-strong)', borderBottom: '1px solid var(--glass-border)' }}>
            <span className="hud-label">Inspector {selectedRegion ? `· ${selectedRegion.name}` : ''}</span>
            <div className="flex items-center gap-1">
              <button className="hud-btn px-2 lg:hidden" aria-label="Expand or collapse panel" title="Expand or collapse panel" onClick={() => cycleSheetSnap(mobileSheetSnap === 'full' ? -1 : 1)}>{mobileSheetSnap === 'full' ? <ChevronDown className="h-4 w-4" /> : <ChevronUp className="h-4 w-4" />}</button>
              <button className="hud-btn hud-drawer-close px-2" aria-label="Close inspector" title="Close inspector" onClick={closeInspector}><X className="h-4 w-4" /></button>
            </div>
          </div>
          {selectedOverlayPoint ? (
            <div className="p-5 space-y-4">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <span className="text-[10px] uppercase tracking-wider font-bold text-sky-400">
                    {selectedOverlayPoint.layer.title}
                  </span>
                  <h2 className="text-base font-bold mt-0.5">
                    {selectedOverlayPoint.point.name}
                  </h2>
                  <p
                    className={`text-xs mt-0.5 ${
                      isDarkMode ? 'text-slate-400' : 'text-slate-500'
                    }`}
                  >
                    {selectedOverlayPoint.point.city}, {selectedOverlayPoint.point.state} • (
                    {selectedOverlayPoint.point.lat.toFixed(4)},{' '}
                    {selectedOverlayPoint.point.lon.toFixed(4)})
                  </p>
                </div>
                <button
                  onClick={() => setSelectedOverlayPoint(null)}
                  className="text-xs text-teal-500 hover:underline cursor-pointer font-semibold shrink-0"
                >
                  Back to Region
                </button>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div
                  className={`p-3 rounded-xl border ${
                    isDarkMode
                      ? 'bg-slate-950 border-slate-800'
                      : 'bg-slate-50 border-slate-200'
                  }`}
                >
                  <div className="text-[10px] text-slate-400">
                    {selectedOverlayPoint.point.primaryMetricLabel}
                  </div>
                  <div className="text-base font-mono font-bold text-teal-400 mt-0.5">
                    {selectedOverlayPoint.point.primaryMetricValue}{' '}
                    <span className="text-xs">
                      {selectedOverlayPoint.point.primaryMetricUnit}
                    </span>
                  </div>
                </div>
                {selectedOverlayPoint.point.secondaryMetricLabel && (
                  <div
                    className={`p-3 rounded-xl border ${
                      isDarkMode
                        ? 'bg-slate-950 border-slate-800'
                        : 'bg-slate-50 border-slate-200'
                    }`}
                  >
                    <div className="text-[10px] text-slate-400">
                      {selectedOverlayPoint.point.secondaryMetricLabel}
                    </div>
                    <div className="text-sm font-mono font-bold text-amber-400 mt-0.5">
                      {selectedOverlayPoint.point.secondaryMetricValue}{' '}
                      <span className="text-xs">
                        {selectedOverlayPoint.point.secondaryMetricUnit}
                      </span>
                    </div>
                  </div>
                )}
              </div>

              <div
                className={`p-4 rounded-xl border space-y-2.5 text-xs ${
                  isDarkMode
                    ? 'bg-slate-950 border-slate-800'
                    : 'bg-slate-50 border-slate-200'
                }`}
              >
                <div className="font-bold flex items-center gap-1.5">
                  <CheckCircle2 className="w-4 h-4 text-emerald-500" />
                  Official Agency &amp; Verification Links
                </div>
                <div
                  className={`text-[11px] ${
                    isDarkMode ? 'text-slate-300' : 'text-slate-700'
                  }`}
                >
                  <strong>Operating Agency:</strong> {selectedOverlayPoint.point.agency}
                </div>
                {selectedOverlayPoint.point.statusBadge && (
                  <div className="text-[11px] text-sky-400 font-semibold">
                    Classification: {selectedOverlayPoint.point.statusBadge}
                  </div>
                )}
                <div className="flex flex-col gap-1.5 pt-1">
                  <a
                    href={selectedOverlayPoint.point.sourceUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={`inline-flex items-center justify-between px-3 py-2 rounded-lg font-semibold ${
                      isDarkMode
                        ? 'bg-slate-900 hover:bg-slate-800 text-teal-400'
                        : 'bg-white hover:bg-slate-100 text-teal-600 border border-slate-200'
                    }`}
                  >
                    <span>{selectedOverlayPoint.point.sourceLabel}</span>
                    <ExternalLink className="w-3.5 h-3.5 shrink-0" />
                  </a>
                  {(selectedOverlayPoint.point.dataGovUrl ||
                    selectedOverlayPoint.layer.dataGovUrl) && (
                    <a
                      href={
                        selectedOverlayPoint.point.dataGovUrl ||
                        selectedOverlayPoint.layer.dataGovUrl
                      }
                      target="_blank"
                      rel="noopener noreferrer"
                      className={`inline-flex items-center justify-between px-3 py-2 rounded-lg font-semibold ${
                        isDarkMode
                          ? 'bg-slate-900 hover:bg-slate-800 text-sky-400'
                          : 'bg-white hover:bg-slate-100 text-sky-600 border border-slate-200'
                      }`}
                    >
                      <span>Open National Data Catalog / Portal</span>
                      <ExternalLink className="w-3.5 h-3.5 shrink-0" />
                    </a>
                  )}
                </div>
              </div>
            </div>
          ) : selectedTransitLine ? (
            <div className="p-5 space-y-4">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <span className="text-[10px] uppercase tracking-wider font-bold text-cyan-400">
                    Verified Rapid Transit Corridor
                  </span>
                  <h2 className="text-base font-bold mt-0.5">
                    {selectedTransitLine.line.name}
                  </h2>
                  <p
                    className={`text-xs mt-0.5 ${
                      isDarkMode ? 'text-slate-400' : 'text-slate-500'
                    }`}
                  >
                    {selectedTransitLine.line.operator}
                  </p>
                </div>
                <button
                  onClick={() => setSelectedTransitLine(null)}
                  className="text-xs text-teal-500 hover:underline cursor-pointer font-semibold shrink-0"
                >
                  Back to Region
                </button>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div
                  className={`p-3 rounded-xl border ${
                    isDarkMode
                      ? 'bg-slate-950 border-slate-800'
                      : 'bg-slate-50 border-slate-200'
                  }`}
                >
                  <div className="text-[10px] text-slate-400">Operational Route Length</div>
                  <div className="text-lg font-mono font-bold text-cyan-400 mt-0.5">
                    {selectedTransitLine.line.routeLengthKm} km
                  </div>
                </div>
                <div
                  className={`p-3 rounded-xl border ${
                    isDarkMode
                      ? 'bg-slate-950 border-slate-800'
                      : 'bg-slate-50 border-slate-200'
                  }`}
                >
                  <div className="text-[10px] text-slate-400">Stations on Corridor</div>
                  <div className="text-lg font-mono font-bold text-emerald-400 mt-0.5">
                    {selectedTransitLine.line.stationsCount} Stations
                  </div>
                </div>
              </div>

              <div
                className={`p-4 rounded-xl border space-y-2 text-xs ${
                  isDarkMode
                    ? 'bg-slate-950 border-slate-800'
                    : 'bg-slate-50 border-slate-200'
                }`}
              >
                <div className="font-bold">Terminal Endpoints:</div>
                <div className="text-slate-300">
                  {selectedTransitLine.line.terminalEndpoints}
                </div>
                {selectedTransitLine.line.dailyRidershipEst && (
                  <div className="text-teal-400 font-semibold pt-1">
                    Ridership / Design: {selectedTransitLine.line.dailyRidershipEst}
                  </div>
                )}
                <div className="pt-2">
                  <a
                    href={selectedTransitLine.line.sourceUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 text-teal-400 hover:underline font-semibold"
                  >
                    <span>{selectedTransitLine.line.sourceLabel}</span>
                    <ExternalLink className="w-3.5 h-3.5" />
                  </a>
                </div>
              </div>
            </div>
          ) : selectedStation ? (
            <div className="p-5 space-y-4">
              <div className="flex items-start justify-between">
                <div>
                  <span className="text-[10px] uppercase tracking-wider font-bold text-amber-500">
                    Verified CPCB Air Quality Station
                  </span>
                  <h2 className="text-base font-bold mt-0.5">
                    {selectedStation.station}
                  </h2>
                  <p
                    className={`text-xs ${
                      isDarkMode ? 'text-slate-400' : 'text-slate-500'
                    }`}
                  >
                    {selectedStation.city}, {selectedStation.state} • (
                    {selectedStation.lat.toFixed(4)}, {selectedStation.lon.toFixed(4)})
                  </p>
                </div>
                <button
                  onClick={() => setSelectedStation(null)}
                  className="text-xs text-teal-500 hover:underline cursor-pointer font-semibold"
                >
                  Back to Region
                </button>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div
                  className={`p-3 rounded-xl border ${
                    isDarkMode
                      ? 'bg-slate-950 border-slate-800'
                      : 'bg-slate-50 border-slate-200'
                  }`}
                >
                  <div className="text-[10px] text-slate-400">National AQI</div>
                  <div className="text-xl font-mono font-bold text-amber-500 mt-0.5">
                    {selectedStation.aqi}
                  </div>
                </div>
                <div
                  className={`p-3 rounded-xl border ${
                    isDarkMode
                      ? 'bg-slate-950 border-slate-800'
                      : 'bg-slate-50 border-slate-200'
                  }`}
                >
                  <div className="text-[10px] text-slate-400">PM2.5 Concentration</div>
                  <div className="text-xl font-mono font-bold text-rose-500 mt-0.5">
                    {selectedStation.pm25} <span className="text-xs">µg/m³</span>
                  </div>
                </div>
                <div
                  className={`p-3 rounded-xl border ${
                    isDarkMode
                      ? 'bg-slate-950 border-slate-800'
                      : 'bg-slate-50 border-slate-200'
                  }`}
                >
                  <div className="text-[10px] text-slate-400">PM10 Concentration</div>
                  <div className="text-lg font-mono font-bold text-sky-500 mt-0.5">
                    {selectedStation.pm10} <span className="text-xs">µg/m³</span>
                  </div>
                </div>
                <div
                  className={`p-3 rounded-xl border ${
                    isDarkMode
                      ? 'bg-slate-950 border-slate-800'
                      : 'bg-slate-50 border-slate-200'
                  }`}
                >
                  <div className="text-[10px] text-slate-400">NO2 Concentration</div>
                  <div className="text-lg font-mono font-bold text-emerald-500 mt-0.5">
                    {selectedStation.no2 ?? '—'} <span className="text-xs">µg/m³</span>
                  </div>
                </div>
              </div>

              <div
                className={`p-4 rounded-xl border space-y-2 text-xs ${
                  isDarkMode
                    ? 'bg-slate-950 border-slate-800'
                    : 'bg-slate-50 border-slate-200'
                }`}
              >
                <div className="font-bold flex items-center gap-1.5">
                  <CheckCircle2 className="w-4 h-4 text-emerald-500" />
                  Official Data Source Verification Links
                </div>
                <p
                  className={`text-[11px] ${
                    isDarkMode ? 'text-slate-400' : 'text-slate-600'
                  }`}
                >
                  Measurements sourced from Continuous Ambient Air Quality Monitoring Stations (CAAQMS) operated by CPCB, DPCC, HSPCB, and UPPCB.
                </p>
                <div className="flex flex-col gap-1.5 pt-1">
                  <a
                    href={selectedStation.sourceUrl || CPCB_SOURCE_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={`inline-flex items-center justify-between px-3 py-2 rounded-lg font-semibold ${
                      isDarkMode
                        ? 'bg-slate-900 hover:bg-slate-800 text-amber-400'
                        : 'bg-white hover:bg-slate-100 text-amber-600 border border-slate-200'
                    }`}
                  >
                    <span>Open CPCB CAAQMS Live Portal</span>
                    <ExternalLink className="w-3.5 h-3.5" />
                  </a>
                  <a
                    href={CPCB_DATAGOV_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={`inline-flex items-center justify-between px-3 py-2 rounded-lg font-semibold ${
                      isDarkMode
                        ? 'bg-slate-900 hover:bg-slate-800 text-teal-400'
                        : 'bg-white hover:bg-slate-100 text-teal-600 border border-slate-200'
                    }`}
                  >
                    <span>Open data.gov.in CPCB API Dataset</span>
                    <ExternalLink className="w-3.5 h-3.5" />
                  </a>
                </div>
              </div>
            </div>
          ) : selectedRegion ? (
            <div className="p-5 space-y-5">
              {/* Region Header */}
              <div
                className={`border-b pb-3 ${
                  isDarkMode ? 'border-slate-800' : 'border-slate-200'
                }`}
              >
                <div className="flex items-center justify-between">
                  <span className="text-[10px] uppercase tracking-wider font-bold text-teal-500">
                    {selectedRegion.level} • {selectedRegion.state}
                  </span>
                  <span
                    className={`text-[11px] font-mono ${
                      isDarkMode ? 'text-slate-400' : 'text-slate-500'
                    }`}
                  >
                    GIS Area: {selectedRegion.area_sq_km} km²
                  </span>
                </div>
                <h2 className="text-lg font-bold mt-0.5">{selectedRegion.name}</h2>
                {selectedRegion.pc_name && (
                  <p
                    className={`text-xs ${
                      isDarkMode ? 'text-slate-400' : 'text-slate-500'
                    }`}
                  >
                    Lok Sabha PC: {selectedRegion.pc_name} • District:{' '}
                    {selectedRegion.district_name || selectedRegion.parent_region}
                  </p>
                )}
              </div>

              {/* ─── GENERIC SELECTED LAYERS WITH DIRECT SOURCE LINKS ──────── */}
              <div className="space-y-3">
                <div className="text-xs font-bold uppercase tracking-wider text-teal-500 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                  <span>Selected Layers &amp; Source Links</span>
                  <span
                    className={`text-[10px] font-normal whitespace-nowrap ${
                      isDarkMode ? 'text-slate-400' : 'text-slate-500'
                    }`}
                  >
                    Click any link to verify
                  </span>
                </div>

                {/* Render every checked MetricKey generically */}
                {selectedMetrics.map((mKey) => {
                  const cfg = METRIC_CONFIGS[mKey];
                  const val =
                    mKey === 'population_density'
                      ? selectedRegion.population_density || selectedRegion.density
                      : selectedRegion[mKey];
                  const src = getRegionMetricSource(selectedRegion, mKey);

                  return (
                    <div
                      key={mKey}
                      className={`p-3.5 rounded-xl border space-y-2 ${
                        isDarkMode
                          ? 'bg-slate-950 border-slate-800'
                          : 'bg-slate-50 border-slate-200'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-bold text-teal-400">
                          {cfg.label}
                        </span>
                        <span className="text-base font-mono font-bold whitespace-nowrap">
                          {val !== undefined && val !== null ? String(val) : '—'}{' '}
                          <span className="text-xs font-normal text-slate-400">
                            {cfg.unit}
                          </span>
                        </span>
                      </div>

                      {/* Domain-specific enrichment details */}
                      {mKey === 'green_cover_pct' &&
                        selectedRegion.isfr_benchmark_region && (
                          <div className="text-[11px] text-slate-400">
                            Benchmark Zone: {selectedRegion.isfr_benchmark_region}
                          </div>
                        )}

                      {mKey === 'aqi_pm25' && (
                        <div className="grid grid-cols-3 gap-2 text-center text-[11px] pt-0.5">
                          <div
                            className={`p-1.5 rounded ${
                              isDarkMode
                                ? 'bg-slate-900'
                                : 'bg-white border border-slate-200'
                            }`}
                          >
                            <div className="text-[9px] text-slate-400">PM2.5</div>
                            <div className="font-mono font-bold text-rose-500">
                              {selectedRegion.pm25_ugm3 ?? '—'} µg/m³
                            </div>
                          </div>
                          <div
                            className={`p-1.5 rounded ${
                              isDarkMode
                                ? 'bg-slate-900'
                                : 'bg-white border border-slate-200'
                            }`}
                          >
                            <div className="text-[9px] text-slate-400">PM10</div>
                            <div className="font-mono font-bold text-sky-500">
                              {selectedRegion.pm10_ugm3 ?? '—'} µg/m³
                            </div>
                          </div>
                          <div
                            className={`p-1.5 rounded ${
                              isDarkMode
                                ? 'bg-slate-900'
                                : 'bg-white border border-slate-200'
                            }`}
                          >
                            <div className="text-[9px] text-slate-400">NO2</div>
                            <div className="font-mono font-bold text-emerald-500">
                              {selectedRegion.no2_ugm3 ?? '—'} µg/m³
                            </div>
                          </div>
                        </div>
                      )}

                      {(mKey === 'groundwater_extraction_pct' ||
                        mKey === 'groundwater_depth_m') &&
                        selectedRegion.cgwb_category && (
                          <div className="flex items-center justify-between text-[11px] text-sky-400">
                            <span>
                              CGWB Block Status: <strong>{selectedRegion.cgwb_category}</strong>
                            </span>
                            <span>
                              Depth: <strong>{selectedRegion.groundwater_depth_m} m bgl</strong>
                            </span>
                          </div>
                        )}

                      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                        <a
                          href={src.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 text-[11px] font-semibold text-teal-500 hover:underline"
                        >
                          <span>Source: {src.label}</span>
                          <ExternalLink className="w-3 h-3 shrink-0" />
                        </a>
                        {cfg.dataGovUrl && (
                          <a
                            href={cfg.dataGovUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 text-[10px] font-semibold text-sky-400 hover:underline"
                          >
                            <span>Catalog</span>
                            <ExternalLink className="w-2.5 h-2.5 shrink-0" />
                          </a>
                        )}
                      </div>
                    </div>
                  );
                })}

                {/* Any Selected Uploaded Datasets */}
                {customLayers
                  .filter((l) => l.visible && l.type === 'choropleth')
                  .map((layer) => {
                    const dKey =
                      layer.activeDate || layer.availableDates?.[0] || 'Latest';
                    const val =
                      layer.choroplethByDate?.[dKey]?.[selectedRegion.code];
                    return (
                      <div
                        key={layer.id}
                        className={`p-3.5 rounded-xl border space-y-1.5 ${
                          isDarkMode
                            ? 'bg-slate-950 border-sky-500/40'
                            : 'bg-sky-50/40 border-sky-500/40'
                        }`}
                      >
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-bold text-sky-500">
                            {layer.name}
                          </span>
                          <span className="text-sm font-mono font-bold">
                            {val !== undefined
                              ? `${val} ${layer.unit || ''}`
                              : `Not mapped on ${selectedRegion.level}`}
                          </span>
                        </div>
                        {layer.description && (
                          <p
                            className={`text-[11px] ${
                              isDarkMode ? 'text-slate-400' : 'text-slate-600'
                            }`}
                          >
                            {layer.description}
                          </p>
                        )}
                        <div className="flex items-center justify-between text-[11px] pt-1">
                          <span
                            className={
                              isDarkMode ? 'text-slate-400' : 'text-slate-500'
                            }
                          >
                            Publisher: {layer.publisher}
                          </span>
                          {layer.sourceUrl && (
                            <a
                              href={layer.sourceUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 font-semibold text-teal-500 hover:underline"
                            >
                              Verify Dataset Source <ExternalLink className="w-3 h-3" />
                            </a>
                          )}
                        </div>
                      </div>
                    );
                  })}
              </div>

              {/* ─── VERIFIED ELECTED REPRESENTATIVE & BOUNDARY PROVENANCE ─ */}
              <div
                className={`p-4 rounded-xl border space-y-2.5 text-xs ${
                  isDarkMode
                    ? 'bg-slate-950 border-slate-800'
                    : 'bg-slate-50 border-slate-200'
                }`}
              >
                <div className="flex items-center justify-between">
                  <span
                    className={`text-[10px] uppercase tracking-wider font-bold flex items-center gap-1 ${
                      isDarkMode ? 'text-slate-400' : 'text-slate-500'
                    }`}
                  >
                    <ShieldCheck className="w-3.5 h-3.5 text-emerald-500" />
                    {selectedRegion.rep_role || 'Elected Representative'}
                  </span>
                  {selectedRegion.rep_party && (
                    <span
                      className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                        isDarkMode
                          ? 'bg-slate-800 text-amber-300'
                          : 'bg-amber-100 text-amber-800'
                      }`}
                    >
                      {selectedRegion.rep_party}
                    </span>
                  )}
                </div>

                <div className="text-sm font-bold">
                  {selectedRegion.rep_name || 'Verified Official Jurisdiction'}
                </div>

                {selectedRegion.rep_votes && (
                  <div
                    className={`text-[11px] ${
                      isDarkMode ? 'text-slate-400' : 'text-slate-600'
                    }`}
                  >
                    Winning Votes (ECI Official Tally):{' '}
                    <strong className="font-mono">
                      {selectedRegion.rep_votes.toLocaleString('en-IN')}
                    </strong>{' '}
                    ({selectedRegion.rep_term})
                  </div>
                )}

                <div
                  className={`pt-2 border-t flex flex-col gap-1.5 text-[11px] ${
                    isDarkMode ? 'border-slate-800/80' : 'border-slate-200'
                  }`}
                >
                  {selectedRegion.rep_source_url && (
                    <a
                      href={selectedRegion.rep_source_url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center justify-between text-emerald-500 hover:underline font-medium"
                    >
                      <span>
                        {selectedRegion.rep_source_label ||
                          'Official Representative Record'}
                      </span>
                      <ExternalLink className="w-3 h-3" />
                    </a>
                  )}
                  {selectedRegion.rep_affidavit_url && (
                    <a
                      href={selectedRegion.rep_affidavit_url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center justify-between text-sky-500 hover:underline font-medium"
                    >
                      <span>MyNeta / SEC Candidate Affidavit</span>
                      <ExternalLink className="w-3 h-3" />
                    </a>
                  )}
                  {selectedRegion.boundary_source_url && (
                    <a
                      href={selectedRegion.boundary_source_url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className={`inline-flex items-center justify-between hover:text-teal-500 hover:underline ${
                        isDarkMode ? 'text-slate-400' : 'text-slate-500'
                      }`}
                    >
                      <span>
                        GIS Polygon:{' '}
                        {selectedRegion.boundary_source_label ||
                          'LGD / DataMeet Spatial Repo'}
                      </span>
                      <ExternalLink className="w-3 h-3" />
                    </a>
                  )}
                </div>
              </div>

              {/* ─── REGIONAL BENCHMARK CHART ─────────────────────────────── */}
              <div
                className={`p-4 rounded-xl border space-y-3 ${
                  isDarkMode
                    ? 'bg-slate-950 border-slate-800'
                    : 'bg-slate-50 border-slate-200'
                }`}
              >
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold flex items-center gap-1.5">
                    <BarChart3 className="w-4 h-4 text-teal-500" />
                    Tier Benchmark ({selectedRegion.level.toUpperCase()})
                  </span>
                  <div className="flex gap-1">
                    {(['radar', 'bar'] as const).map((m) => (
                      <button
                        key={m}
                        onClick={() => setChartMode(m)}
                        className={`px-2 py-0.5 rounded text-[10px] font-semibold uppercase cursor-pointer ${
                          chartMode === m
                            ? 'bg-teal-500 text-slate-950'
                            : isDarkMode
                              ? 'bg-slate-900 text-slate-400'
                              : 'bg-slate-200 text-slate-600'
                        }`}
                      >
                        {m}
                      </button>
                    ))}
                  </div>
                </div>
                <BenchmarkChart
                  region={selectedRegion}
                  peerRegions={activeTierRegions}
                  mode={chartMode}
                  activeMetrics={selectedMetrics}
                />
              </div>
            </div>
          ) : null}
          {!selectedRegion && !selectedStation && !selectedOverlayPoint && !selectedTransitLine && (
            <div className="p-5 text-[12px] leading-relaxed" style={{ color: 'var(--ink-2)' }}>
              <div className="text-[13px] font-bold" style={{ color: 'var(--ink)' }}>Tap any area on the map to inspect it</div>
              <p className="mt-1.5">You will see every dataset you have switched on for that area, the official source behind each number, and who represents it. Switch datasets on in Layers, then tap a coloured area.</p>
            </div>
          )}
        </aside>

        {mobileTab === 'inspect' && mobileSheetSnap === 'peek' && (
          <button type="button" className="inspector-peek-summary hud-glass absolute inset-x-3 bottom-[70px] z-40 flex min-h-11 items-center justify-between gap-3 px-3 text-left text-xs lg:hidden" aria-label="Open inspector" onClick={() => { setMobileSheetSnap('half'); setIsInspectorOpen(true); }}>
            <span className="flex min-w-0 items-center gap-2"><Info className="h-4 w-4 shrink-0" style={{ color: 'var(--accent)' }} /><span className="truncate font-semibold">{selectedRegion?.name || selectedStation?.station || 'Inspector'}</span></span>
            <span style={{ color: 'var(--ink-2)' }}>Tap to open</span>
          </button>
        )}

        {/* Re-open rails when panels are collapsed (desktop) */}
        {!isLayerDrawerOpen && (
          <button className="hud-btn hud-glass absolute left-3 top-[158px] z-30 max-lg:hidden" aria-label="Open layers drawer" title="Open layers drawer" onClick={openLayers}><PanelLeftOpen className="h-4 w-4" /> Layers</button>
        )}
        {!isInspectorOpen && (
          <button className="hud-btn hud-glass absolute right-3 top-[108px] z-30 max-lg:hidden" aria-label="Open inspector" title="Open inspector" onClick={openInspector}><Info className="h-4 w-4" /> Inspector</button>
        )}
      </div>

      {/* Mobile bottom tab bar */}
      <nav className="hud-glass hud-glass-strong absolute inset-x-2 bottom-2 z-40 grid grid-cols-4 gap-1 p-1 lg:hidden" style={{ paddingBottom: 'max(4px, env(safe-area-inset-bottom))' }} aria-label="Map panels">
        {([{ id: 'layers', label: `Layers ${totalCheckedCount}`, icon: Layers }, { id: 'inspect', label: 'Inspect', icon: Info }, { id: 'stats', label: 'Table', icon: BarChart3 }, { id: 'compare', label: 'Compare', icon: ArrowLeftRight }] as const).map((tab) => (
          <button key={tab.id} data-active={tab.id !== 'compare' && mobileTab === tab.id && mobileSheetSnap !== 'peek'} aria-label={tab.id === 'compare' ? 'Compare regions' : tab.label} aria-pressed={tab.id !== 'compare' && mobileTab === tab.id && mobileSheetSnap !== 'peek'} onClick={() => {
            if (tab.id === 'compare') { setIsCompareOpen(true); return; }
            const same = mobileTab === tab.id && mobileSheetSnap !== 'peek';
            if (same) { setMobileSheetSnap('peek'); setIsInspectorOpen(false); setIsLayerDrawerOpen(false); setStatsTrayOpen(false); return; }
            setIsInspectorOpen(tab.id === 'inspect'); setIsLayerDrawerOpen(tab.id === 'layers'); setStatsTrayOpen(tab.id === 'stats'); setMobileTab(tab.id); setMobileSheetSnap('half');
          }} className="hud-btn flex-col gap-0.5 py-1 text-[10px]" style={tab.id !== 'compare' && mobileTab === tab.id && mobileSheetSnap !== 'peek' ? { background: 'var(--accent)', color: 'var(--accent-ink)', borderColor: 'var(--accent)' } : undefined}><tab.icon className="h-4 w-4" />{tab.label}</button>
        ))}
      </nav>

      {/* Compare Modal */}
      <CompareModal
        isOpen={isCompareOpen}
        onClose={closeCompare}
        regions={allRegions}
        regionsReady={boundaryStatus === 'ready'}
        initialRegionA={selectedRegion}
        customLayers={customLayers}
      />
      {isLocationOpen && <LocationPickerModal regions={allRegions} focusHub={focusHub} gpsStatus={gpsStatus} onPick={handleLocationPick} onGps={requestGpsLocation} onMapPick={() => { setIsLocationOpen(false); setIsMapPickingLocation(true); }} onClose={() => { setIsLocationOpen(false); locationModalTriggerRef.current?.focus(); }} />}
    </div>
  );
}

export default App;
