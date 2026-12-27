import React, { useState, useMemo } from 'react';
import {
  ArrowLeft,
  Upload,
  FileSpreadsheet,
  CheckCircle2,
  AlertCircle,
  FileText,
  Check,
} from 'lucide-react';
import {
  BoundaryLevel,
  CustomLayer,
  LiveAggregate,
  LiveSourceConfig,
  Region,
  detectBestBoundaryLevel,
  sanitizeText,
  sanitizeUrl,
} from '../types';
import {
  buildChoropleth,
  buildPoints,
  fetchLiveRows,
  formatFilters,
  matchRegion,
  parseFilterText,
} from '../lib/liveSource';
import { VERIFIED_API_PRESETS } from '../data/ncrDefaults';

interface UploadDataPageProps {
  allRegions: Region[];
  regionsReady: boolean;
  isDarkMode: boolean;
  onBackToMap: () => void;
  onPublishLayer: (layer: CustomLayer) => Promise<void>;
}

type SourceTab = 'csv' | 'json' | 'api' | 'catalog';

interface LiveSourceRef {
  portal: 'data.gov.in' | 'ckan';
  resourceId: string;
  filters: Record<string, string>;
  total: number;
}

interface CkanResource {
  id: string;
  name?: string;
  format?: string;
  datastore_active?: boolean;
}
interface CkanPackage {
  id: string;
  name: string;
  title: string;
  notes?: string;
  organization?: { title?: string } | null;
  resources: CkanResource[];
}

const PREVIEW_ROWS = 200;
const FULL_ROWS = 5000;

const CSV_NUMBER_RE = /^-?(\d+|\d{1,3}(,\d{3})+|\d{1,2}(,\d{2})+,\d{3})(\.\d+)?$/;

function parseCsvRows(text: string): string[][] {
  const cleaned = text.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (inQuotes) {
      if (ch === '"') {
        if (cleaned[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\r') {
      if (cleaned[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  row.push(cell);
  rows.push(row);

  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}

function parseCsvText(text: string): Array<Record<string, unknown>> {
  const rawRows = parseCsvRows(text);
  if (rawRows.length < 2) return [];
  const seenHeaders = new Map<string, number>();
  const headers = rawRows[0].map((h) => {
    const clean = sanitizeText(h, 80);
    if (!clean) return '';
    const count = (seenHeaders.get(clean) || 0) + 1;
    seenHeaders.set(clean, count);
    return count === 1 ? clean : `${clean} (${count})`;
  });
  return rawRows.slice(1).map((vals) => {
    const row: Record<string, unknown> = {};
    headers.forEach((h, i) => {
      if (!h) return;
      const raw = vals[i] ?? '';
      const trimmed = raw.trim();
      if (trimmed !== '' && CSV_NUMBER_RE.test(trimmed)) {
        row[h] = Number(trimmed.replace(/,/g, ''));
      } else {
        row[h] = sanitizeText(raw, 200);
      }
    });
    return row;
  });
}

export const UploadDataPage: React.FC<UploadDataPageProps> = ({
  allRegions,
  regionsReady,
  isDarkMode,
  onBackToMap,
  onPublishLayer,
}) => {
  // Step 3: Provenance is collected after the data has been matched and previewed.
  const [title, setTitle] = useState('');
  const [publisher, setPublisher] = useState('');
  const [sourceUrl, setSourceUrl] = useState('');
  const [description, setDescription] = useState('');
  const [methodology] = useState('');
  const [targetState, setTargetState] = useState('All NCR');
  const [mappingMode, setMappingMode] = useState<'choropleth' | 'point'>('choropleth');
  const [boundaryLevel, setBoundaryLevel] = useState<BoundaryLevel>('assembly');
  const [metricLabel, setMetricLabel] = useState('');
  const [unit, setUnit] = useState('');
  const [layerColor, setLayerColor] = useState('#14b8a6');

  // Step 1: File / API Data Input
  const [sourceTab, setSourceTab] = useState<SourceTab>('csv');
  const [wizardStep, setWizardStep] = useState<1 | 2 | 3>(1);
  const [rawCsvInput, setRawCsvInput] = useState('');
  const [rows, setRows] = useState<Array<Record<string, unknown>>>([]);
  const [fileName, setFileName] = useState('');
  const [apiResourceId, setApiResourceId] = useState('3b01bcb8-0b14-4abf-b6f2-c1bfd384ba69');
  const [apiKey, setApiKey] = useState('');
  const [loadingApi, setLoadingApi] = useState(false);
  const [filterText, setFilterText] = useState('');
  const [sourceFields, setSourceFields] = useState<string[]>([]);

  // Live linking: when the rows come from a portal API we can store only the mapping
  const [liveSource, setLiveSource] = useState<LiveSourceRef | null>(null);
  const [storeMode, setStoreMode] = useState<'live' | 'snapshot'>('live');
  const [aggregate, setAggregate] = useState<LiveAggregate>('avg');
  const [nameOverrides, setNameOverrides] = useState<Record<string, string>>({});

  // Catalog search (OpenCity CKAN)
  const [catalogQuery, setCatalogQuery] = useState('');
  const [catalogResults, setCatalogResults] = useState<CkanPackage[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(false);

  // Step 2: Column Mapping and live boundary-match preview
  const [areaColumn, setAreaColumn] = useState('');
  const [stateColumn, setStateColumn] = useState('');
  const [valueColumn, setValueColumn] = useState('');
  const [dateColumn, setDateColumn] = useState('');
  const [latColumn, setLatColumn] = useState('');
  const [lonColumn, setLonColumn] = useState('');
  const [labelColumn, setLabelColumn] = useState('');

  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const columns = useMemo(() => {
    if (rows.length === 0) return [];
    return Object.keys(rows[0]);
  }, [rows]);

  const autoDetectColumns = (parsedRows: Array<Record<string, unknown>>) => {
    if (parsedRows.length === 0) return;
    const cols = Object.keys(parsedRows[0]);
    const lowerCols = cols.map((c) => c.toLowerCase());

    // Detect area/constituency column
    const areaIdx = lowerCols.findIndex((c) =>
      /(constituency|assembly|ac_name|ac_no|district|ward|pc_name|region|area|city|name)/i.test(c)
    );
    if (areaIdx >= 0) setAreaColumn(cols[areaIdx]);
    else if (cols[0]) setAreaColumn(cols[0]);

    // Detect state column
    const stIdx = lowerCols.findIndex((c) => /(state|st_name|ulb|parent)/i.test(c));
    if (stIdx >= 0) setStateColumn(cols[stIdx]);

    // Detect date column
    const dtIdx = lowerCols.findIndex((c) => /(date|year|month|period|last_update)/i.test(c));
    if (dtIdx >= 0) setDateColumn(cols[dtIdx]);

    // Detect lat/lon if point dataset
    const latIdx = lowerCols.findIndex((c) => /^(lat|latitude|y)$/i.test(c));
    const lonIdx = lowerCols.findIndex((c) => /^(lon|lng|longitude|x)$/i.test(c));
    if (latIdx >= 0 && lonIdx >= 0) {
      setLatColumn(cols[latIdx]);
      setLonColumn(cols[lonIdx]);
      setLabelColumn(cols[areaIdx >= 0 ? areaIdx : 0]);
    }

    // Detect numeric metric column
    const numericCols = cols.filter((col) => {
      if (col === cols[areaIdx] || col === cols[stIdx] || col === cols[dtIdx]) return false;
      if (latIdx >= 0 && (col === cols[latIdx] || col === cols[lonIdx])) return false;
      if (/^(ac_no|pc_no|ward_no|id|sl_no|s_no)$/i.test(col)) return false;
      const sampleVal = parsedRows[0][col];
      return typeof sampleVal === 'number' || !Number.isNaN(Number(sampleVal));
    });
    if (numericCols.length > 0) {
      setValueColumn(numericCols[0]);
      if (!metricLabel) setMetricLabel(numericCols[0].replace(/_/g, ' '));
    }

    // Auto-detect best boundary tier from the area names
    if (areaIdx >= 0 && allRegions.length > 0) {
      const sampleAreas = parsedRows
        .slice(0, 100)
        .map((r) => String(r[cols[areaIdx]] ?? ''));
      const hints =
        stIdx >= 0
          ? parsedRows.slice(0, 100).map((r) => String(r[cols[stIdx]] ?? ''))
          : undefined;
      const det = detectBestBoundaryLevel(sampleAreas, allRegions, hints);
      if (det.scoresByLevel[det.bestLevel].matched > 0) {
        setBoundaryLevel(det.bestLevel);
      }
    }
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setErrorMsg(null);
    setFileName(file.name);
    setLiveSource(null);
    setNameOverrides({});

    try {
      const lowerName = file.name.toLowerCase();
      if (lowerName.endsWith('.csv') || lowerName.endsWith('.txt')) {
        const text = await file.text();
        const parsed = parseCsvText(text);
        if (parsed.length === 0) {
          setErrorMsg('Could not parse any rows from CSV. Check header and data rows.');
          return;
        }
        setRows(parsed);
        autoDetectColumns(parsed);
      } else if (lowerName.endsWith('.json') || lowerName.endsWith('.geojson')) {
        const text = await file.text();
        const json = JSON.parse(text);
        const extracted: Array<Record<string, unknown>> = Array.isArray(json)
          ? json
          : Array.isArray(json.features)
            ? json.features.map((f: any) => ({ ...(f.properties || {}) }))
            : Array.isArray(json.records)
              ? json.records
              : [];
        if (extracted.length === 0) {
          setErrorMsg('JSON file must contain an array of objects, records, or GeoJSON features.');
          return;
        }
        setRows(extracted);
        autoDetectColumns(extracted);
      } else {
        setErrorMsg('Please upload a .csv, .json, or .geojson file, or paste tabular data below.');
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to parse file.');
    }
  };

  const handleParsePastedCsv = () => {
    setErrorMsg(null);
    const parsed = parseCsvText(rawCsvInput);
    if (parsed.length === 0) {
      setErrorMsg('Please enter valid CSV text with a header row and at least one data row.');
      return;
    }
    setFileName('Pasted CSV Table');
    setLiveSource(null);
    setNameOverrides({});
    setRows(parsed);
    autoDetectColumns(parsed);
  };

  // Shared by the Resource-ID tab and the catalog picker
  const loadSourceRows = async (
    ref: { portal: 'data.gov.in' | 'ckan'; resourceId: string; filters: Record<string, string> },
    maxRows: number
  ) => {
    setLoadingApi(true);
    setErrorMsg(null);
    try {
      const res = await fetchLiveRows(ref, { maxRows, apiKey: apiKey.trim() || undefined });
      setRows(res.rows);
      setSourceFields(res.fields);
      setLiveSource({ ...ref, total: res.total });
      setNameOverrides({});
      setFileName(
        `${ref.portal === 'ckan' ? 'OpenCity' : 'data.gov.in'} (${ref.resourceId.slice(0, 8)}…) — ${res.rows.length} of ${res.total} rows`
      );
      autoDetectColumns(res.rows);
      return true;
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to fetch from the source portal.');
      return false;
    } finally {
      setLoadingApi(false);
    }
  };

  const handleFetchGovernmentApi = async () => {
    const id = apiResourceId.trim();
    const ok = await loadSourceRows(
      { portal: 'data.gov.in', resourceId: id, filters: parseFilterText(filterText) },
      PREVIEW_ROWS
    );
    if (ok && !sourceUrl) setSourceUrl(`https://data.gov.in/resource/${id}`);
  };

  const handleLoadAllRows = async () => {
    if (!liveSource) return;
    await loadSourceRows(
      { portal: liveSource.portal, resourceId: liveSource.resourceId, filters: liveSource.filters },
      FULL_ROWS
    );
  };

  const handleCatalogSearch = async () => {
    setCatalogLoading(true);
    setErrorMsg(null);
    try {
      const q = new URLSearchParams({ action: 'package_search', q: catalogQuery.trim(), rows: '10' });
      const res = await fetch(`/api/ckan?${q.toString()}`);
      const data = await res.json();
      if (!res.ok || data?.success === false) {
        throw new Error(data?.error?.message || data?.error || `Catalog search failed (HTTP ${res.status})`);
      }
      setCatalogResults(Array.isArray(data?.result?.results) ? data.result.results : []);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Catalog search failed.');
    } finally {
      setCatalogLoading(false);
    }
  };

  const handlePickCkanResource = async (pkg: CkanPackage, resource: CkanResource) => {
    const ok = await loadSourceRows(
      { portal: 'ckan', resourceId: resource.id, filters: parseFilterText(filterText) },
      PREVIEW_ROWS
    );
    if (!ok) return;
    if (!title) setTitle(pkg.title);
    if (!publisher) setPublisher(pkg.organization?.title || 'OpenCity');
    if (!sourceUrl) setSourceUrl(`https://data.opencity.in/dataset/${pkg.name}`);
    if (!description && pkg.notes) setDescription(sanitizeText(pkg.notes, 400));
  };

  // Live boundary match verification preview
  const matchPreview = useMemo(() => {
    if (rows.length === 0 || mappingMode !== 'choropleth' || !areaColumn) {
      return {
        tierRegions: [] as Region[],
        matchedRows: [] as Array<{
          rawArea: string;
          matchedRegion: Region | null;
          value: number;
          date: string;
        }>,
        matchedCount: 0,
        detection: null,
      };
    }

    const areaNames = rows.map((r) => String(r[areaColumn] ?? ''));
    const stateHints = stateColumn
      ? rows.map((r) => String(r[stateColumn] ?? ''))
      : targetState !== 'All NCR'
        ? rows.map(() => targetState)
        : undefined;

    const detection = detectBestBoundaryLevel(areaNames, allRegions, stateHints);
    const tierRegions = allRegions.filter((r) => r.level === boundaryLevel);

    let matchedCount = 0;
    const matchedRows = rows.map((r, idx) => {
      const rawArea = String(r[areaColumn] ?? '');
      const matchedRegion = matchRegion(rawArea, stateHints?.[idx], tierRegions, nameOverrides);
      if (matchedRegion) matchedCount++;
      const rawValStr = String(r[valueColumn] ?? '').trim();
      const parsedVal = rawValStr === '' ? NaN : Number(rawValStr.replace(/,/g, ''));
      const isValidNum = rawValStr !== '' && Number.isFinite(parsedVal);
      const dateStr = dateColumn ? String(r[dateColumn] ?? 'Latest') : 'Latest';
      return {
        rawArea,
        matchedRegion,
        value: isValidNum ? parsedVal : null,
        date: dateStr,
      };
    });

    return { tierRegions, matchedRows, matchedCount, detection };
  }, [rows, mappingMode, areaColumn, stateColumn, valueColumn, dateColumn, boundaryLevel, allRegions, targetState, nameOverrides]);

  // Column mapping shared by the live link and the snapshot path, so both produce identical data
  const mapping = useMemo(
    () => ({
      areaColumn,
      stateColumn: stateColumn || undefined,
      valueColumn,
      dateColumn: dateColumn || undefined,
      latColumn,
      lonColumn,
      labelColumn,
      aggregate,
      nameOverrides,
      stateHint: targetState !== 'All NCR' ? targetState : undefined,
    }),
    [areaColumn, stateColumn, valueColumn, dateColumn, latColumn, lonColumn, labelColumn, aggregate, nameOverrides, targetState]
  );

  // Distinct source names the matcher could not place, so the user can assign them by hand
  const unmatchedStats = useMemo(() => {
    const counts = new Map<string, number>();
    let blankRows = 0;
    for (const row of matchPreview.matchedRows) {
      if (!row.matchedRegion) {
        const name = row.rawArea.trim();
        if (name) counts.set(name, (counts.get(name) || 0) + 1);
        else blankRows++;
      }
    }
    return {
      entries: [...counts.entries()].slice(0, 40),
      totalDistinct: counts.size,
      blankRows,
    };
  }, [matchPreview]);

  const handlePublish = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    const cleanTitle = sanitizeText(title, 140);
    const cleanPublisher = sanitizeText(publisher, 120);
    const cleanUrl = sanitizeUrl(sourceUrl);
    const cleanDesc = sanitizeText(description, 1000);
    const cleanMethod = sanitizeText(methodology, 1000);
    const cleanMetric = sanitizeText(metricLabel || valueColumn || 'Metric Value', 80);
    const cleanUnit = sanitizeText(unit, 30);

    if (!cleanTitle) {
      setErrorMsg('Please enter a Dataset Title.');
      return;
    }
    if (!cleanPublisher) {
      setErrorMsg('Please enter the Publisher / Contributor or Department name.');
      return;
    }
    if (!cleanUrl) {
      setErrorMsg(
        'Please provide a valid official https:// Source URL so users can verify the data.'
      );
      return;
    }
    if (cleanDesc.length < 15) {
      setErrorMsg(
        'Please explain what this dataset measures and how regions/constituencies are mapped (at least 15 characters).'
      );
      return;
    }
    if (!cleanMetric || !cleanUnit) {
      setErrorMsg('Please provide both a metric name and measurement unit.');
      return;
    }
    if (rows.length === 0) {
      setErrorMsg('Please upload or load a dataset table first.');
      return;
    }

    // Live link: persist only the mapping; the rows stay at the source portal
    const isLiveStore = storeMode === 'live' && liveSource !== null;
    const buildLiveConfig = (): LiveSourceConfig => ({
      portal: liveSource!.portal,
      resourceId: liveSource!.resourceId,
      filters: liveSource!.filters,
      ...mapping,
      maxRows: FULL_ROWS,
    });
    const liveFields = (matched: number, total: number, unmatched: string[]) =>
      isLiveStore
        ? {
            sourceMode: 'live' as const,
            liveConfig: buildLiveConfig(),
            liveLoaded: true,
            liveInfo: { state: 'ready' as const, fetchedAt: Date.now(), matched, total, unmatched },
          }
        : { sourceMode: 'snapshot' as const };

    setSubmitting(true);
    try {
      const slug = `comm-${cleanTitle.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${Date.now().toString().slice(-5)}`;

      if (mappingMode === 'choropleth') {
        if (!areaColumn || !valueColumn) {
          setErrorMsg('Please select both the Region/Constituency Column and the Metric Value Column.');
          setSubmitting(false);
          return;
        }
        if (matchPreview.matchedCount === 0) {
          setErrorMsg(
            `0 rows matched the selected ${boundaryLevel} tier. Check your Region Column or switch the Administrative Boundary Tier.`
          );
          setSubmitting(false);
          return;
        }

        const built = buildChoropleth(rows, mapping, matchPreview.tierRegions);
        const choroplethByDate = built.choroplethByDate;
        const availableDates = built.availableDates;
        if (availableDates.length === 0) {
          setErrorMsg('No rows with a numeric value matched a boundary. Check the Metric Value column.');
          setSubmitting(false);
          return;
        }
        const activeDate = availableDates[availableDates.length - 1] || 'Latest';

        const newLayer: CustomLayer = {
          id: slug,
          slug,
          name: cleanTitle,
          description: cleanDesc,
          methodology: cleanMethod,
          targetState,
          type: 'choropleth',
          boundaryLevel,
          category: 'Uploaded Civic Dataset',
          metricLabel: cleanMetric,
          unit: cleanUnit,
          publisher: cleanPublisher,
          sourceUrl: cleanUrl,
          license: 'GODL-India / Verified Source',
          color: layerColor,
          visible: true,
          opacity: 0.78,
          featureCount: built.matchedRegions,
          availableDates,
          activeDate,
          choroplethByDate,
          geojson: { type: 'FeatureCollection', features: [] },
          rawRows: isLiveStore ? undefined : rows,
          ...liveFields(built.matchedRows, built.totalRows, built.unmatched),
        };

        await onPublishLayer(newLayer);
      } else {
        if (!latColumn || !lonColumn || !valueColumn) {
          setErrorMsg('Please select Latitude, Longitude, and Metric Value columns.');
          setSubmitting(false);
          return;
        }

        const builtPoints = buildPoints(rows, mapping, {
          slug,
          unit: cleanUnit,
          sourceUrl: cleanUrl,
          publisher: cleanPublisher,
        });
        const pointsByDate = builtPoints.pointsByDate;
        const features = builtPoints.features;

        if (features.length === 0) {
          setErrorMsg('No valid India GPS coordinates (Lat 6..38, Lon 68..98) found in the selected columns.');
          setSubmitting(false);
          return;
        }

        const availableDates = builtPoints.availableDates;
        const activeDate = availableDates[availableDates.length - 1] || 'Latest';

        const newLayer: CustomLayer = {
          id: slug,
          slug,
          name: cleanTitle,
          description: cleanDesc,
          methodology: cleanMethod,
          targetState,
          type: 'point',
          category: 'Uploaded Point Layer',
          metricLabel: cleanMetric,
          unit: cleanUnit,
          publisher: cleanPublisher,
          sourceUrl: cleanUrl,
          license: 'GODL-India / Verified Source',
          color: layerColor,
          visible: true,
          opacity: 0.9,
          featureCount: features.length,
          availableDates,
          activeDate,
          pointsByDate,
          geojson: { type: 'FeatureCollection', features },
          rawRows: isLiveStore ? undefined : rows,
          ...liveFields(features.length, rows.length, []),
        };

        await onPublishLayer(newLayer);
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      data-theme={isDarkMode ? 'dark' : 'light'}
      data-boundaries-ready={regionsReady ? 'true' : 'false'}
      className={`upload-page min-h-screen w-full transition-colors ${
        isDarkMode ? 'bg-slate-950 text-slate-100' : 'bg-slate-50 text-slate-900'
      }`}
    >
      {/* Top Bar */}
      <header
        className={`upload-header sticky top-0 z-30 border-b px-6 py-4 backdrop-blur-md flex items-center justify-between ${
          isDarkMode
            ? 'bg-slate-900/90 border-slate-800'
            : 'bg-white/90 border-slate-200'
        }`}
      >
        <div className="flex items-center gap-4">
          <button
            aria-label="Back to Map"
            onClick={onBackToMap}
            className={`flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs font-semibold border transition-all cursor-pointer ${
              isDarkMode
                ? 'bg-slate-800 hover:bg-slate-700 border-slate-700 text-slate-200'
                : 'bg-slate-100 hover:bg-slate-200 border-slate-300 text-slate-800'
            }`}
          >
            <ArrowLeft className="w-4 h-4" />
              Back to Map
          </button>
          <div>
            <h1 className="text-base font-bold tracking-tight flex items-center gap-2">
              <Upload className="w-4 h-4 text-teal-400" />
              Publish & Map Verified Civic Dataset
            </h1>
            <p className="text-xs text-slate-400">
              Document your dataset provenance, map rows to official State / Assembly / District / Ward boundaries, and view it live on the Home Map.
            </p>
          </div>
        </div>
        <div className="text-[11px] font-medium text-teal-400 bg-teal-500/10 border border-teal-500/20 px-3 py-1.5 rounded-lg">
          Zero-GeoJSON Auto-Mapper • Verified Sources Only
        </div>
      </header>

      <main className="max-w-6xl mx-auto px-6 py-8">
        <form onSubmit={handlePublish} className="space-y-8">
          <nav aria-label="Upload steps" className="upload-stepper grid grid-cols-3 gap-2">
            {([
              [1, 'Add data'],
              [2, 'Match & preview'],
              [3, 'Style, provenance & publish'],
            ] as const).map(([step, label]) => (
              <button key={step} type="button" onClick={() => setWizardStep(step)} disabled={step > 1 && rows.length === 0}
                className={`rounded-xl border px-3 py-2 text-left text-xs font-semibold ${wizardStep === step ? 'border-teal-500 bg-teal-500/10 text-teal-600' : isDarkMode ? 'border-slate-700 text-slate-400' : 'border-slate-200 text-slate-500'}`}
                aria-current={wizardStep === step ? 'step' : undefined}>
                <span className="mr-2 inline-flex h-5 w-5 items-center justify-center rounded-full bg-teal-500 text-[10px] text-slate-950">{step}</span>{label}
              </button>
            ))}
          </nav>
          {errorMsg && (
            <div className="p-4 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs flex items-center gap-3">
              <AlertCircle className="w-5 h-5 text-rose-400 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          )}

          {/* STEP 3: PROVENANCE & ADMINISTRATIVE TARGET */}
          <section
            hidden={wizardStep !== 3}
            className={`p-6 rounded-2xl border ${
              isDarkMode
                ? 'bg-slate-900/70 border-slate-800'
                : 'bg-white border-slate-200 shadow-sm'
            }`}
          >
            <div className="flex items-center gap-2.5 mb-4">
              <span className="w-6 h-6 rounded-full bg-teal-500 text-slate-950 font-bold text-xs flex items-center justify-center">
                3
              </span>
              <h2 className="upload-section-title text-sm font-bold tracking-wider">
                  Provenance: Dataset Details & Administrative Mapping
              </h2>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
              <div>
                <label className="block text-xs font-semibold mb-1.5">
                  Dataset Title <span className="text-rose-400">*</span>
                </label>
                <input
                  type="text"
                  required={wizardStep === 3}
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="e.g., Delhi Assembly Rooftop Solar Installations (2025)"
                  className={`w-full px-3.5 py-2.5 rounded-xl text-xs border ${
                    isDarkMode
                      ? 'bg-slate-950 border-slate-800 text-slate-100'
                      : 'bg-slate-50 border-slate-300 text-slate-900'
                  }`}
                />
              </div>

              <div>
                <label className="block text-xs font-semibold mb-1.5">
                  Official Publisher / Organization <span className="text-rose-400">*</span>
                </label>
                <input
                  type="text"
                  required={wizardStep === 3}
                  value={publisher}
                  onChange={(e) => setPublisher(e.target.value)}
                  placeholder="e.g., Ministry of New & Renewable Energy / Delhi Statistical Handbook"
                  className={`w-full px-3.5 py-2.5 rounded-xl text-xs border ${
                    isDarkMode
                      ? 'bg-slate-950 border-slate-800 text-slate-100'
                      : 'bg-slate-50 border-slate-300 text-slate-900'
                  }`}
                />
              </div>

              <div>
                <label className="block text-xs font-semibold mb-1.5">
                  Official Verification Link (URL) <span className="text-rose-400">*</span>
                </label>
                <input
                  type="url"
                  required={wizardStep === 3}
                  value={sourceUrl}
                  onChange={(e) => setSourceUrl(e.target.value)}
                  placeholder="https://data.gov.in/resource/... or official government report link"
                  className={`w-full px-3.5 py-2.5 rounded-xl text-xs border ${
                    isDarkMode
                      ? 'bg-slate-950 border-slate-800 text-slate-100'
                      : 'bg-slate-50 border-slate-300 text-slate-900'
                  }`}
                />
                <p className="text-[11px] text-slate-400 mt-1">
                  Shown as a clickable verification link when a user clicks any region on the map.
                </p>
              </div>

              <div className="md:col-span-2">
                <label className="block text-xs font-semibold mb-1.5">
                  Dataset Explanation & Mapping Context <span className="text-rose-400">*</span>
                </label>
                <textarea
                  required={wizardStep === 3}
                  rows={3}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="Explain what this dataset measures, the time period covered, how each row corresponds to a State Assembly Constituency / District / Ward, and any methodology notes..."
                  className={`w-full px-3.5 py-2.5 rounded-xl text-xs border ${
                    isDarkMode
                      ? 'bg-slate-950 border-slate-800 text-slate-100'
                      : 'bg-slate-50 border-slate-300 text-slate-900'
                  }`}
                />
              </div>

              <div>
                <label className="block text-xs font-semibold mb-1.5">
                  Metric Name (shown on Hover & Legend) <span className="text-rose-400">*</span>
                </label>
                <input
                  type="text"
                  required={wizardStep === 3}
                  value={metricLabel}
                  onChange={(e) => setMetricLabel(e.target.value)}
                  placeholder="e.g., Installed Solar Capacity or Voter Turnout"
                  className={`w-full px-3.5 py-2.5 rounded-xl text-xs border ${
                    isDarkMode
                      ? 'bg-slate-950 border-slate-800 text-slate-100'
                      : 'bg-slate-50 border-slate-300 text-slate-900'
                  }`}
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold mb-1.5">
                    Measurement Unit <span className="text-rose-400">*</span>
                  </label>
                  <input
                    type="text"
                  required={wizardStep === 3}
                    value={unit}
                    onChange={(e) => setUnit(e.target.value)}
                    placeholder="e.g., %, MW, µg/m³, ₹ Cr"
                    className={`w-full px-3.5 py-2.5 rounded-xl text-xs border ${
                      isDarkMode
                        ? 'bg-slate-950 border-slate-800 text-slate-100'
                        : 'bg-slate-50 border-slate-300 text-slate-900'
                    }`}
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold mb-1.5">Layer Accent Color</label>
                  <input
                    type="color"
                    value={layerColor}
                    onChange={(e) => setLayerColor(e.target.value)}
                    className="w-full h-10 rounded-xl cursor-pointer bg-transparent"
                  />
                </div>
              </div>
            </div>
          </section>

          {/* STEP 1: ADD DATA */}
          <section
            hidden={wizardStep !== 1}
            className={`upload-source-section p-6 rounded-2xl border ${
              isDarkMode
                ? 'bg-slate-900/70 border-slate-800'
                : 'bg-white border-slate-200 shadow-sm'
            }`}
          >
            <div className="flex items-center justify-between mb-4">
              <div className="flex items-center gap-2.5">
                <span className="w-6 h-6 rounded-full bg-teal-500 text-slate-950 font-bold text-xs flex items-center justify-center">
                  1
                </span>
                <h2 className="text-sm font-bold uppercase tracking-wider text-teal-400">
                  Add a Dataset and Choose a Source
                </h2>
              </div>

              <div className="upload-source-tabs flex gap-1.5">
                {(
                  [
                    { id: 'csv', label: 'CSV / Paste Table' },
                    { id: 'json', label: 'JSON / GeoJSON' },
                    { id: 'api', label: 'data.gov.in API' },
                    { id: 'catalog', label: 'Search OpenCity Catalog' },
                  ] as const
                ).map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => setSourceTab(t.id)}
                    className={`px-3 py-1.5 rounded-lg text-xs font-semibold cursor-pointer transition-all ${
                      sourceTab === t.id
                        ? 'bg-teal-500 text-slate-950'
                        : isDarkMode
                          ? 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                          : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                    }`}
                  >
                    {t.label}
                  </button>
                ))}
              </div>
            </div>

            {sourceTab === 'csv' && (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
                <div
                  className={`border-2 border-dashed rounded-xl p-6 flex flex-col items-center justify-center text-center ${
                    isDarkMode ? 'border-slate-700 bg-slate-950/50' : 'border-slate-300 bg-slate-50'
                  }`}
                >
                  <FileSpreadsheet className="w-8 h-8 text-teal-400 mb-2" />
                  <p className="text-xs font-semibold mb-1">Upload .CSV File</p>
                  <p className="text-[11px] text-slate-400 mb-3">
                    Include a column with Assembly Constituency, District, PC, or Ward names/numbers.
                  </p>
                  <input
                    type="file"
                    accept=".csv,.txt"
                    onChange={handleFileChange}
                    className="text-xs file:mr-3 file:py-1.5 file:px-3 file:rounded-lg file:border-0 file:bg-teal-500 file:text-slate-950 file:font-semibold hover:file:bg-teal-400 cursor-pointer"
                  />
                  {fileName && (
                    <span className="mt-2 text-[11px] text-emerald-400 font-medium">
                      Loaded: {fileName} ({rows.length} rows)
                    </span>
                  )}
                </div>

                <div>
                  <label className="block text-xs font-semibold mb-1.5">
                    Or Paste CSV Rows Directly (Header + Data Rows)
                  </label>
                  <textarea
                    rows={4}
                    value={rawCsvInput}
                    onChange={(e) => setRawCsvInput(e.target.value)}
                    placeholder={`Constituency,State,Value\nNew Delhi,NCT of Delhi,33.29\nKalkaji,NCT of Delhi,16.84\nGurgaon,Haryana,9.12`}
                    className={`w-full px-3 py-2 rounded-xl text-xs font-mono border ${
                      isDarkMode
                        ? 'bg-slate-950 border-slate-800 text-slate-200'
                        : 'bg-slate-50 border-slate-300 text-slate-900'
                    }`}
                  />
                  <button
                    type="button"
                    onClick={handleParsePastedCsv}
                    className="mt-2 px-3.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-teal-400 border border-slate-700 text-xs font-semibold cursor-pointer"
                  >
                    Parse Pasted CSV Table
                  </button>
                </div>
              </div>
            )}

            {sourceTab === 'json' && (
              <div
                className={`border-2 border-dashed rounded-xl p-6 flex flex-col items-center justify-center text-center ${
                  isDarkMode ? 'border-slate-700 bg-slate-950/50' : 'border-slate-300 bg-slate-50'
                }`}
              >
                <FileText className="w-8 h-8 text-teal-400 mb-2" />
                <p className="text-xs font-semibold mb-1">Upload .JSON or .GeoJSON File</p>
                <input
                  type="file"
                  accept=".json,.geojson"
                  onChange={handleFileChange}
                  className="text-xs file:mr-3 file:py-1.5 file:px-3 file:rounded-lg file:border-0 file:bg-teal-500 file:text-slate-950 file:font-semibold cursor-pointer"
                />
              </div>
            )}

            {sourceTab === 'api' && (
              <div className="space-y-4">
                <div>
                  <label className="block text-[11px] font-bold uppercase tracking-wider text-slate-400 mb-2">
                    Verified data.gov.in & Open Government Catalog Presets
                  </label>
                  <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2">
                    {VERIFIED_API_PRESETS.map((preset) => (
                      <button
                        key={preset.id}
                        type="button"
                        onClick={() => {
                          setApiResourceId(preset.resourceId);
                          setTitle(preset.label);
                          setPublisher(preset.publisher);
                          setSourceUrl(preset.sourceUrl);
                          setDescription(preset.description);
                          setMetricLabel(preset.category);
                          setUnit(preset.unit);
                        }}
                        className={`text-left p-2.5 rounded-xl border transition-all cursor-pointer ${
                          apiResourceId === preset.resourceId
                            ? 'bg-teal-500/15 border-teal-500/50 text-teal-200'
                            : isDarkMode
                              ? 'bg-slate-950/60 border-slate-800 hover:border-slate-700 text-slate-300'
                              : 'bg-slate-50 border-slate-200 hover:border-slate-300 text-slate-800'
                        }`}
                      >
                        <div className="text-xs font-bold truncate">{preset.label}</div>
                        <div className="text-[10px] text-slate-400 truncate mt-0.5">
                          {preset.publisher}
                        </div>
                        <div className="text-[10px] font-mono text-teal-400 mt-1 truncate">
                          ID: {preset.resourceId}
                        </div>
                      </button>
                    ))}
                  </div>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-3 gap-4 items-end">
                  <div>
                    <label className="block text-xs font-semibold mb-1">
                      data.gov.in Resource ID
                    </label>
                    <input
                      type="text"
                      value={apiResourceId}
                      onChange={(e) => setApiResourceId(e.target.value)}
                      className={`w-full px-3 py-2 rounded-xl text-xs border ${
                        isDarkMode
                          ? 'bg-slate-950 border-slate-800 text-slate-100'
                          : 'bg-slate-50 border-slate-300 text-slate-900'
                      }`}
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold mb-1">
                      API Key (Optional — uses proxy key if blank)
                    </label>
                    <input
                      type="password"
                      value={apiKey}
                      onChange={(e) => setApiKey(e.target.value)}
                      placeholder="Optional data.gov.in key"
                      className={`w-full px-3 py-2 rounded-xl text-xs border ${
                        isDarkMode
                          ? 'bg-slate-950 border-slate-800 text-slate-100'
                          : 'bg-slate-50 border-slate-300 text-slate-900'
                      }`}
                    />
                  </div>
                  <button
                    type="button"
                    onClick={handleFetchGovernmentApi}
                    disabled={loadingApi}
                    className="px-4 py-2.5 rounded-xl bg-teal-500 hover:bg-teal-400 text-slate-950 font-bold text-xs cursor-pointer"
                  >
                    {loadingApi ? 'Fetching Live Records…' : 'Fetch Live API Records'}
                  </button>
                </div>
              </div>
            )}

            {sourceTab === 'catalog' && (
              <div className="space-y-3">
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={catalogQuery}
                    onChange={(e) => setCatalogQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleCatalogSearch();
                      }
                    }}
                    placeholder="Search OpenCity datasets, e.g. ward population, air quality"
                    className={`w-full px-3 py-2 rounded-xl text-xs border ${isDarkMode ? 'bg-slate-950 border-slate-800 text-slate-100' : 'bg-slate-50 border-slate-300 text-slate-900'}`}
                  />
                  <button
                    type="button"
                    onClick={handleCatalogSearch}
                    disabled={catalogLoading}
                    className="px-4 py-2 rounded-xl bg-teal-500 hover:bg-teal-400 text-slate-950 font-bold text-xs cursor-pointer disabled:opacity-50"
                  >
                    {catalogLoading ? 'Searching…' : 'Search'}
                  </button>
                </div>
                <p className="text-[11px] text-slate-400">
                  Only resources with an active datastore can be linked live. For data.gov.in, use the Resource ID in the data.gov.in tab.
                </p>
                <div className="space-y-2 max-h-72 overflow-y-auto">
                  {catalogResults.map((pkg) => (
                    <div
                      key={pkg.id}
                      className={`p-3 rounded-xl border ${isDarkMode ? 'border-slate-800 bg-slate-950/50' : 'border-slate-200 bg-slate-50'}`}
                    >
                      <div className="text-xs font-bold">{pkg.title}</div>
                      <div className="text-[11px] text-slate-400 mb-2">
                        {pkg.organization?.title || 'OpenCity'}
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {pkg.resources.map((res) =>
                          res.datastore_active ? (
                            <button
                              key={res.id}
                              type="button"
                              disabled={loadingApi}
                              onClick={() => handlePickCkanResource(pkg, res)}
                              className="px-2.5 py-1 rounded-lg bg-teal-500/15 border border-teal-500/40 text-teal-300 text-[11px] font-semibold cursor-pointer hover:bg-teal-500/25"
                            >
                              {res.name || res.format || res.id.slice(0, 8)} · {res.format || 'data'}
                            </button>
                          ) : (
                            <span
                              key={res.id}
                              className="px-2.5 py-1 rounded-lg border border-slate-700 text-slate-500 text-[11px]"
                              title="No live datastore API for this file"
                            >
                              {res.name || res.format || res.id.slice(0, 8)} · no live API
                            </span>
                          )
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {(sourceTab === 'api' || sourceTab === 'catalog') && (
              <div className="mt-4">
                <label className="block text-xs font-semibold mb-1">
                  Server-side filters (optional): column=value, comma separated
                </label>
                <input
                  type="text"
                  value={filterText}
                  onChange={(e) => setFilterText(e.target.value)}
                  placeholder="e.g. State=Delhi, District=South Delhi"
                  className={`w-full px-3 py-2 rounded-xl text-xs border ${isDarkMode ? 'bg-slate-950 border-slate-800 text-slate-100' : 'bg-slate-50 border-slate-300 text-slate-900'}`}
                />
                {sourceFields.length > 0 && (
                  <p className="text-[11px] text-slate-400 mt-1">
                    Columns in this resource (names are case-sensitive): {sourceFields.join(', ')}
                  </p>
                )}
              </div>
            )}
          </section>

          {/* STEP 2: COLUMN MAPPING & LIVE BOUNDARY VERIFICATION */}
          {rows.length > 0 && (
            <section
              hidden={wizardStep !== 2}
              className={`p-6 rounded-2xl border ${
                isDarkMode
                  ? 'bg-slate-900/70 border-slate-800'
                  : 'bg-white border-slate-200 shadow-sm'
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
                <div className="flex items-center gap-2.5">
                  <span className="w-6 h-6 rounded-full bg-teal-500 text-slate-950 font-bold text-xs flex items-center justify-center">
                    2
                  </span>
                  <h2 className={`text-sm font-bold uppercase tracking-wider ${isDarkMode ? 'text-teal-400' : 'text-teal-700'}`}>
                    Column Mapping & Boundary Match Verification ({rows.length} rows loaded)
                  </h2>
                </div>

                {mappingMode === 'choropleth' && matchPreview.detection && (
                  <div className="flex flex-wrap items-center gap-2 text-[11px]">
                    <span className={isDarkMode ? 'text-slate-400' : 'text-slate-600'}>Auto-Match Scores:</span>
                    {(['assembly', 'district', 'constituency', 'ward'] as BoundaryLevel[]).map(
                      (lvl) => {
                        const sc = matchPreview.detection!.scoresByLevel[lvl];
                        return (
                          <button
                            key={lvl}
                            type="button"
                            onClick={() => setBoundaryLevel(lvl)}
                            className={`px-2.5 py-1 rounded-lg border font-semibold cursor-pointer ${
                              boundaryLevel === lvl
                                ? isDarkMode
                                  ? 'bg-teal-500/20 border-teal-400 text-teal-300'
                                  : 'bg-teal-50 border-teal-600 text-teal-800'
                                : isDarkMode
                                  ? 'bg-slate-800/60 border-slate-700 text-slate-400'
                                  : 'bg-slate-100 border-slate-300 text-slate-700 hover:bg-slate-200'
                            }`}
                          >
                            {lvl}: {sc.matched}/{sc.total}
                          </button>
                        );
                      }
                    )}
                  </div>
                )}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mb-5">
                <label className="block text-xs font-semibold">
                  Target State / Region
                  <select value={targetState} onChange={(e) => setTargetState(e.target.value)} className={`mt-1.5 w-full px-3 py-2.5 rounded-xl text-xs border ${isDarkMode ? 'bg-slate-950 border-slate-800 text-slate-100' : 'bg-slate-50 border-slate-300 text-slate-900'}`}>
                    <option value="All NCR">All NCR (Delhi, Haryana, UP)</option>
                    <option value="NCT of Delhi">NCT of Delhi</option>
                    <option value="Haryana">Haryana (NCR Districts)</option>
                    <option value="Uttar Pradesh">Uttar Pradesh (NCR Districts)</option>
                  </select>
                </label>
                <label className="block text-xs font-semibold">
                  Administrative Level
                  <select value={mappingMode === 'point' ? 'point' : boundaryLevel} onChange={(e) => {
                    const val = e.target.value;
                    if (val === 'point') setMappingMode('point');
                    else { setMappingMode('choropleth'); setBoundaryLevel(val as BoundaryLevel); }
                  }} className={`mt-1.5 w-full px-3 py-2.5 rounded-xl text-xs border ${isDarkMode ? 'bg-slate-950 border-slate-800 text-slate-100' : 'bg-slate-50 border-slate-300 text-slate-900'}`}>
                    <option value="assembly">State Assembly Constituency (AC)</option>
                    <option value="district">District (LGD District)</option>
                    <option value="constituency">Lok Sabha Constituency (PC)</option>
                    <option value="ward">Municipal Ward (MCD / ULB)</option>
                    <option value="point">GPS Point Coordinates (Lat/Lon)</option>
                  </select>
                </label>
              </div>

              {mappingMode === 'choropleth' ? (
                <div className="grid grid-cols-1 md:grid-cols-4 gap-4 mb-5">
                  <div>
                    <label className="block text-xs font-semibold mb-1">
                      Region / Constituency Column <span className="text-rose-400">*</span>
                    </label>
                    <select
                      value={areaColumn}
                      onChange={(e) => setAreaColumn(e.target.value)}
                      className={`w-full px-3 py-2 rounded-xl text-xs border ${
                        isDarkMode
                          ? 'bg-slate-950 border-slate-800 text-slate-100'
                          : 'bg-slate-50 border-slate-300 text-slate-900'
                      }`}
                    >
                      <option value="">-- Select Column --</option>
                      {columns.map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="block text-xs font-semibold mb-1">
                      Metric Value Column <span className="text-rose-400">*</span>
                    </label>
                    <select
                      value={valueColumn}
                      onChange={(e) => setValueColumn(e.target.value)}
                      className={`w-full px-3 py-2 rounded-xl text-xs border ${
                        isDarkMode
                          ? 'bg-slate-950 border-slate-800 text-slate-100'
                          : 'bg-slate-50 border-slate-300 text-slate-900'
                      }`}
                    >
                      <option value="">-- Select Column --</option>
                      {columns.map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="block text-xs font-semibold mb-1">
                      State / District Hint Column (Optional)
                    </label>
                    <select
                      value={stateColumn}
                      onChange={(e) => setStateColumn(e.target.value)}
                      className={`w-full px-3 py-2 rounded-xl text-xs border ${
                        isDarkMode
                          ? 'bg-slate-950 border-slate-800 text-slate-100'
                          : 'bg-slate-50 border-slate-300 text-slate-900'
                      }`}
                    >
                      <option value="">-- None --</option>
                      {columns.map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="block text-xs font-semibold mb-1">
                      Date / Year Column (Optional)
                    </label>
                    <select
                      value={dateColumn}
                      onChange={(e) => setDateColumn(e.target.value)}
                      className={`w-full px-3 py-2 rounded-xl text-xs border ${
                        isDarkMode
                          ? 'bg-slate-950 border-slate-800 text-slate-100'
                          : 'bg-slate-50 border-slate-300 text-slate-900'
                      }`}
                    >
                      <option value="">-- Single Snapshot --</option>
                      {columns.map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-4 gap-4 mb-5">
                  <div>
                    <label className="block text-xs font-semibold mb-1">Latitude Column *</label>
                    <select
                      value={latColumn}
                      onChange={(e) => setLatColumn(e.target.value)}
                      className={`w-full px-3 py-2 rounded-xl text-xs border ${
                        isDarkMode
                          ? 'bg-slate-950 border-slate-800 text-slate-100'
                          : 'bg-slate-50 border-slate-300 text-slate-900'
                      }`}
                    >
                      <option value="">-- Select --</option>
                      {columns.map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-semibold mb-1">Longitude Column *</label>
                    <select
                      value={lonColumn}
                      onChange={(e) => setLonColumn(e.target.value)}
                      className={`w-full px-3 py-2 rounded-xl text-xs border ${
                        isDarkMode
                          ? 'bg-slate-950 border-slate-800 text-slate-100'
                          : 'bg-slate-50 border-slate-300 text-slate-900'
                      }`}
                    >
                      <option value="">-- Select --</option>
                      {columns.map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-semibold mb-1">Station / Point Label *</label>
                    <select
                      value={labelColumn}
                      onChange={(e) => setLabelColumn(e.target.value)}
                      className={`w-full px-3 py-2 rounded-xl text-xs border ${
                        isDarkMode
                          ? 'bg-slate-950 border-slate-800 text-slate-100'
                          : 'bg-slate-50 border-slate-300 text-slate-900'
                      }`}
                    >
                      <option value="">-- Select --</option>
                      {columns.map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-semibold mb-1">Metric Value Column *</label>
                    <select
                      value={valueColumn}
                      onChange={(e) => setValueColumn(e.target.value)}
                      className={`w-full px-3 py-2 rounded-xl text-xs border ${
                        isDarkMode
                          ? 'bg-slate-950 border-slate-800 text-slate-100'
                          : 'bg-slate-50 border-slate-300 text-slate-900'
                      }`}
                    >
                      <option value="">-- Select --</option>
                      {columns.map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              )}

              {/* Live Mapping Preview Table */}
              {mappingMode === 'choropleth' && (
                <div className={`rounded-xl border overflow-hidden ${isDarkMode ? 'border-slate-800' : 'border-slate-200'}`}>
                  <div className={`px-4 py-2.5 border-b flex flex-wrap items-center justify-between gap-2 text-xs ${isDarkMode ? 'bg-slate-950/80 border-slate-800' : 'bg-teal-50/70 border-slate-200'}`}>
                    <span className={`font-semibold ${isDarkMode ? 'text-teal-400' : 'text-teal-800'}`}>
                      Boundary Match Preview: {matchPreview.matchedCount} of {rows.length} rows mapped to official{' '}
                      <span className="uppercase">{boundaryLevel}</span> GIS polygons
                    </span>
                    <span className={isDarkMode ? 'text-slate-400' : 'text-slate-600'}>Showing first 12 rows</span>
                  </div>
                  <div className="overflow-x-auto max-h-64">
                    <table className="w-full text-left text-xs">
                      <thead className={`border-b ${isDarkMode ? 'bg-slate-900/90 text-slate-400 border-slate-800' : 'bg-slate-100 text-slate-600 border-slate-200'}`}>
                        <tr>
                          <th className="py-2 px-3">Uploaded Region Value</th>
                          <th className="py-2 px-3">Matched Official GIS Boundary</th>
                          <th className="py-2 px-3">Boundary Code</th>
                          <th className="py-2 px-3">State / Hub</th>
                          <th className="py-2 px-3 text-right">
                            {metricLabel || valueColumn || 'Value'}{unit.trim() ? ` (${unit.trim()})` : ''}
                          </th>
                        </tr>
                      </thead>
                      <tbody className={`divide-y ${isDarkMode ? 'divide-slate-800/60' : 'divide-slate-200 bg-white'}`}>
                        {matchPreview.matchedRows.slice(0, 12).map((row, i) => (
                          <tr key={i}>
                            <td className="py-2 px-3 font-medium">{row.rawArea}</td>
                            <td className="py-2 px-3">
                              {row.matchedRegion ? (
                                <span className={`inline-flex items-center gap-1 font-medium ${isDarkMode ? 'text-emerald-400' : 'text-emerald-700'}`}>
                                  <Check className="w-3.5 h-3.5" />
                                  {row.matchedRegion.name}
                                </span>
                              ) : (
                                <span className={isDarkMode ? 'text-amber-400' : 'text-amber-700'}>Unmatched on {boundaryLevel} tier</span>
                              )}
                            </td>
                            <td className={`py-2 px-3 font-mono text-[11px] ${isDarkMode ? 'text-slate-400' : 'text-slate-600'}`}>
                              {row.matchedRegion?.code || '—'}
                            </td>
                            <td className={isDarkMode ? 'py-2 px-3 text-slate-400' : 'py-2 px-3 text-slate-600'}>
                              {row.matchedRegion?.state || '—'}
                            </td>
                            <td className={`py-2 px-3 text-right font-mono font-semibold ${row.value === null ? (isDarkMode ? 'text-amber-400' : 'text-amber-700') : (isDarkMode ? 'text-teal-300' : 'text-teal-700')}`}>
                              {row.value === null ? (
                                <span>Invalid (skipped)</span>
                              ) : (
                                <>
                                  {row.value}{unit.trim() ? ` ${unit.trim()}` : ''}
                                </>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </section>
          )}

          {mappingMode === 'choropleth' && rows.length > 0 && (
            <section
              hidden={wizardStep !== 2}
              className={`p-6 rounded-2xl border ${isDarkMode ? 'bg-slate-900/70 border-slate-800' : 'bg-white border-slate-200 shadow-sm'}`}
            >
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4 items-start">
                <div>
                  <label className="block text-xs font-semibold mb-1">
                    When several rows hit the same region
                  </label>
                  <select
                    value={aggregate}
                    onChange={(e) => setAggregate(e.target.value as LiveAggregate)}
                    className={`w-full px-3 py-2 rounded-xl text-xs border ${isDarkMode ? 'bg-slate-950 border-slate-800 text-slate-100' : 'bg-slate-50 border-slate-300 text-slate-900'}`}
                  >
                    <option value="avg">Average the values</option>
                    <option value="sum">Add the values (counts, totals)</option>
                    <option value="max">Take the highest</option>
                    <option value="min">Take the lowest</option>
                    <option value="last">Take the last row</option>
                  </select>
                </div>
              </div>

              {(unmatchedStats.totalDistinct > 0 || unmatchedStats.blankRows > 0) && (
                <div className="mt-5">
                  <h3 className={`text-xs font-bold uppercase tracking-wider mb-1 ${isDarkMode ? 'text-amber-400' : 'text-amber-700'}`}>
                    {unmatchedStats.totalDistinct} source names did not match {boundaryLevel === 'assembly' ? 'an' : 'a'} {boundaryLevel}
                    {unmatchedStats.totalDistinct > 40 ? ' (showing first 40)' : ''}
                  </h3>
                  {unmatchedStats.blankRows > 0 && (
                    <p className={`text-[11px] mb-2 ${isDarkMode ? 'text-amber-300/90' : 'text-amber-800'}`}>
                      {unmatchedStats.blankRows} row(s) with blank or invalid area names will be skipped.
                    </p>
                  )}
                  <p className="text-[11px] text-slate-400 mb-3">
                    Assign them to the standard boundary. Your choices are saved with the layer, so the mapping survives every future refresh.
                  </p>
                  {unmatchedStats.entries.length > 0 && (
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-2 max-h-72 overflow-y-auto">
                      {unmatchedStats.entries.map(([name, count]) => (
                        <div key={name} className="flex items-center gap-2 text-xs">
                          <span className="flex-1 truncate" title={name}>
                            {name} <span className="text-slate-500">×{count}</span>
                          </span>
                          <select
                            value={nameOverrides[name] || ''}
                            onChange={(e) =>
                              setNameOverrides((prev) => {
                                const next = { ...prev };
                                if (e.target.value) next[name] = e.target.value;
                                else delete next[name];
                                return next;
                              })
                            }
                            className={`w-44 px-2 py-1.5 rounded-lg text-xs border ${isDarkMode ? 'bg-slate-950 border-slate-800 text-slate-100' : 'bg-slate-50 border-slate-300 text-slate-900'}`}
                          >
                            <option value="">Skip</option>
                            {[...matchPreview.tierRegions]
                              .sort((x, y) => x.name.localeCompare(y.name))
                              .map((r) => (
                                <option key={r.code} value={r.code}>
                                  {r.name}
                                </option>
                              ))}
                          </select>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </section>
          )}

          {liveSource && rows.length > 0 && (
            <section
              hidden={wizardStep !== 2}
              className={`p-6 rounded-2xl border ${isDarkMode ? 'bg-slate-900/70 border-slate-800' : 'bg-white border-slate-200 shadow-sm'}`}
            >
              <h2 className="text-sm font-bold uppercase tracking-wider text-teal-400 mb-2">
                How should this dataset be stored?
              </h2>
              <p className="text-[11px] text-slate-400 mb-3">
                Loaded {rows.length} of {liveSource.total} rows from{' '}
                {liveSource.portal === 'ckan' ? 'OpenCity' : 'data.gov.in'}.
              </p>
              {rows.length < liveSource.total && (
                <button
                  type="button"
                  onClick={handleLoadAllRows}
                  disabled={loadingApi}
                  className="mb-4 px-3.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-teal-400 border border-slate-700 text-xs font-semibold cursor-pointer disabled:opacity-50"
                >
                  {loadingApi ? 'Loading…' : `Load more rows (up to ${FULL_ROWS})`}
                </button>
              )}
              <div className="space-y-2">
                <label className="flex items-start gap-2 text-xs cursor-pointer">
                  <input
                    type="radio"
                    name="storeMode"
                    checked={storeMode === 'live'}
                    onChange={() => setStoreMode('live')}
                    className="mt-0.5"
                  />
                  <span>
                    <strong>Link live (recommended).</strong> Saves only the Resource ID, filters and column mapping. Values are fetched from the portal each time the layer is shown, so they never go stale.
                  </span>
                </label>
                <label className="flex items-start gap-2 text-xs cursor-pointer">
                  <input
                    type="radio"
                    name="storeMode"
                    checked={storeMode === 'snapshot'}
                    onChange={() => setStoreMode('snapshot')}
                    className="mt-0.5"
                  />
                  <span>
                    <strong>Save a snapshot copy.</strong> Stores the {rows.length} loaded rows in the database. Use this only if the portal may remove or change the data.
                  </span>
                </label>
              </div>
              {storeMode === 'live' && formatFilters(liveSource.filters) && (
                <p className="text-[11px] text-slate-500 mt-3">
                  Filters kept with the link: {formatFilters(liveSource.filters)}
                </p>
              )}
            </section>
          )}

          {/* SUBMIT BUTTON */}
          <div className="flex items-center justify-between gap-4">
            <button type="button" onClick={() => setWizardStep((step) => step === 3 ? 2 : 1)} disabled={wizardStep === 1}
              className="rounded-xl border px-4 py-2.5 text-xs font-semibold disabled:opacity-40">Back</button>
            <button
              hidden={wizardStep === 3}
              type="button"
              disabled={wizardStep === 1 && rows.length === 0}
              onClick={() => setWizardStep((step) => step === 1 ? 2 : 3)}
              className="rounded-xl bg-teal-500 px-5 py-2.5 text-xs font-bold text-slate-950">
              {wizardStep === 1 ? 'Continue to boundary preview' : 'Continue to provenance'}
            </button>
              <button
              hidden={wizardStep !== 3}
              type="button"
              onClick={onBackToMap}
              className="px-5 py-2.5 rounded-xl border border-slate-700 text-xs font-semibold text-slate-300 hover:bg-slate-800 cursor-pointer"
            >
              Cancel
            </button>
            <button
              hidden={wizardStep !== 3}
              type="submit"
              disabled={submitting || rows.length === 0}
              className="flex items-center gap-2 px-6 py-3 rounded-xl bg-teal-500 hover:bg-teal-400 disabled:opacity-50 text-slate-950 font-bold text-xs shadow-lg shadow-teal-500/20 cursor-pointer"
            >
              <CheckCircle2 className="w-4 h-4" />
              {submitting
                ? 'Publishing & Mapping Layer…'
                : liveSource && storeMode === 'live'
                  ? 'Publish Live Link & Open on Home Map'
                  : 'Publish Dataset & Open on Home Map'}
            </button>
          </div>
        </form>
      </main>
    </div>
  );
};
