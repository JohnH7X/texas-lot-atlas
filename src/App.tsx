import { useEffect, useRef, useState } from 'react';
import { ArrowUpRight, Check, ChevronDown, ChevronLeft, ChevronRight, Copy, Eye, FolderOpen, Info, Layers, MapPin, RotateCcw, Search, ShieldAlert, SlidersHorizontal, X } from 'lucide-react';
import MapView from './components/MapView';
import LotPanel from './components/LotPanel';
import Reports from './components/Reports';
import type { LotSnapshot } from './lib/files';
import { changeMilieu, selectDropdownZone, zonesForType } from './lib/zoning';
import { DEFAULT_VIEW, readOpen, readProps, encodeProps, encodeView, loadAtlas, readView } from './lib/data';
import MyPinsPanel from './components/MyPinsPanel';
import { useMyPins } from './lib/myPins';
import { BROWSE_CHIPS, browseCategory, searchAtlas, type BrowseChip } from './lib/search';
import { territoryAt } from './lib/territory';
import { useDrag } from './lib/useDrag';
import { findLot, findParcels, insidePoint, ID_COUNTIES, lotAtPoint, lotCenter, normalizeLot, pinParcelAt, streetViewUrl, type LotFeature } from './lib/lots';
import { FAMILIES, type Metadata, type Pin, type SearchResult, type ViewState, type Zone } from './lib/types';

const numberFormat = new Intl.NumberFormat('en-US');
const ZONING_GUIDE = 'https://www.nyc.gov/site/planning/zoning/districts-tools.page';

/** Due-date groups (the `due` property of each CMBS loan), same as the Florida atlas. */
const CMBS_BANDS = [
  { id: 'd12', label: 'Due within 12 months', color: '#b9533f' },
  { id: 'd24', label: 'Due in 13–24 months', color: '#e08a00' },
  { id: 'd60', label: 'Due in 25–60 months', color: '#1f4f7a' },
  { id: 'later', label: 'Due after 60 months', color: '#7a8794' },
  { id: 'verify', label: 'Due date past or unverified', color: '#7c3aed' },
];

export default function App() {
  const [initial] = useState(readView);
  const [view, setView] = useState<ViewState>(initial);
  const [pins, setPins] = useState<Pin[]>(() => readProps());
  const [activePin, setActivePin] = useState<number | null>(null);
  const [zones, setZones] = useState<Zone[]>([]);
  const [metadata, setMetadata] = useState<Metadata | null>(null);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<SearchResult[]>([]);
  const [searchState, setSearchState] = useState<'idle' | 'loading' | 'done' | 'error'>('idle');
  const [searchError, setSearchError] = useState('');
  const [browse, setBrowse] = useState<BrowseChip | null>(null);
  const [includeSmall, setIncludeSmall] = useState(false);
  const [browseList, setBrowseList] = useState<SearchResult[]>([]);
  const [browseState, setBrowseState] = useState<'idle' | 'loading' | 'done' | 'error'>('idle');
  const [placeFit, setPlaceFit] = useState(0);
  const mine = useMyPins('atlas-my-pins-fl');
  const [placing, setPlacing] = useState(false);
  const [activeMine, setActiveMine] = useState<string | null>(null);
  // Pins are stuck to parcels: a dropped or dragged pin moves to the centre of the parcel under it and remembers that parcel.
  const parcelOf = (lot: LotFeature) => { const pr = lot.properties as Record<string, unknown>; return { parcel: String(pr.PROP_ID || pr.GEO_ID || pr.NO_LOT || ''), address: String(pr.SITUS_ADDR || pr.LABEL || '').replace(/\s+,/g, ',').trim() }; };
  async function dropPin(lng: number, lat: number) {
    let at: [number, number] = [lng, lat], on: { parcel: string; address: string } | undefined;
    try { const lot = await pinParcelAt([lng, lat]); const c = lot && lotCenter(lot); if (lot && c) { at = c; on = parcelOf(lot); } } catch { /* no parcel here: keep the clicked spot */ }
    setActiveMine(mine.add(at[0], at[1], on?.address || '', on)); setRailOpen(true);
  }
  // Pins saved before pins stuck to parcels: snap each one (once) to the parcel under it, a few at a time. "-" marks a pin
  // with no parcel nearby so it isn't looked up again on every visit. Edits sync to the DRE cloud like any other change.
  const snapping = useRef(new Set<string>());
  useEffect(() => {
    const todo = mine.pins.filter(p => !p.parcel && !snapping.current.has(p.id));
    if (!todo.length) return;
    for (const p of todo) snapping.current.add(p.id);
    let i = 0;
    const worker = async () => {
      while (i < todo.length) {
        const p = todo[i++];
        try {
          const lot = await pinParcelAt([p.lng, p.lat]); const c = lot && lotCenter(lot);
          if (lot && c) {
            const on = parcelOf(lot);
            const auto = !p.label || /^Pin \d+$/.test(p.label);
            mine.update(p.id, { lng: c[0], lat: c[1], ...on, ...(auto && on.address ? { label: on.address } : {}) });
          } else mine.update(p.id, { parcel: '-' });
        } catch { snapping.current.delete(p.id); /* network trouble: try again next time */ }
      }
    };
    void Promise.all([worker(), worker(), worker()]);
  }, [mine.pins]); // eslint-disable-line react-hooks/exhaustive-deps
  async function movePin(id: string, lng: number, lat: number) {
    const old = mine.pins.find(p => p.id === id); if (!old) return;
    // The pin stays exactly where it was dropped; the parcel under it (if any) fills in its address and parcel.
    mine.update(id, { lng, lat });
    try {
      const lot = await pinParcelAt([lng, lat]);
      if (lot) {
        const on = parcelOf(lot);
        // Keep a name you typed; replace one that was just the old parcel's address or "Pin N".
        const auto = !old.label || /^Pin \d+$/.test(old.label) || old.label === old.address;
        mine.update(id, { ...on, ...(auto && on.address ? { label: on.address } : {}), lng, lat });
      }
    } catch { /* lookup failed: the pin still stays where it was dropped */ }
  }
  useEffect(() => {
    if (!placing) return;
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setPlacing(false); };
    window.addEventListener('keydown', esc); return () => window.removeEventListener('keydown', esc);
  }, [placing]);
  const [truncated, setTruncated] = useState(false);
  const [focus, setFocus] = useState<{ coordinates: [number, number]; zoom: number; serial: number } | null>(null);
  // A link with #cmbs=1 (or ?cmbs=1) opens with the CMBS loan layer and every due date switched on.
  const cmbsLink = (() => { try { return new URLSearchParams(location.hash.replace(/^#/, '')).get('cmbs') === '1' || new URLSearchParams(location.search).get('cmbs') === '1'; } catch { return false; } })();
  const [cmbsTxBands, setCmbsTxBands] = useState<string[]>(() => { if (!cmbsLink) try { const v = JSON.parse(localStorage.getItem('atlas-cmbs-tx-bands') || 'null'); if (Array.isArray(v)) return v.filter(x => CMBS_BANDS.some(b => b.id === x)); } catch { /* ignore */ } return CMBS_BANDS.map(b => b.id); });
  useEffect(() => { try { localStorage.setItem('atlas-cmbs-tx-bands', JSON.stringify(cmbsTxBands)); } catch { /* ignore */ } }, [cmbsTxBands]);
  const [cmbsTxOn, setCmbsTxOn] = useState(() => { if (cmbsLink) return true; try { return localStorage.getItem('atlas-cmbs-tx') === '1'; } catch { return false; } });
  useEffect(() => { try { localStorage.setItem('atlas-cmbs-tx', cmbsTxOn ? '1' : '0'); } catch { /* ignore */ } }, [cmbsTxOn]);
  const [selectedAddress, setSelectedAddress] = useState('');
  const [addressCoordinates, setAddressCoordinates] = useState<[number, number] | null>(null);
  const [opacity, setOpacity] = useState(0.45);
  const [about, setAbout] = useState(false);
  const [railOpen, setRailOpen] = useState(true);
  const [shareMessage, setShareMessage] = useState('');
  const [lotsVisible, setLotsVisible] = useState(true);
  const [lastLot, setLastLot] = useState('');
  const [parcelMatches, setParcelMatches] = useState<LotFeature[]>([]);
  const [missingParcels, setMissingParcels] = useState<string[]>([]);
  const [pinSource, setPinSource] = useState<'dre' | 'search'>('dre');
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [reportsOpen, setReportsOpen] = useState(false);
  const [reportLot, setReportLot] = useState<LotSnapshot | null>(null);
  const [selectedLot, setSelectedLot] = useState<LotFeature | null>(null);
  const [lotState, setLotState] = useState<'idle' | 'loading' | 'notfound' | 'nogeometry' | 'error' | 'invalid'>('idle');
  const [cityLinks, setCityLinks] = useState<Record<string, { zoning: string }>>({});
  const detailDrag = useDrag('detail');
  const railDrag = useDrag('rail');
  const lotSearchId = useRef(0);
  const linkedOpen = useRef(readOpen()); // read before the view effect rewrites the hash
  const linkedDone = useRef(false);
  const searchId = useRef(0);
  const [scope, setScope] = useState('');
  const zoneCity = (z: Zone) => z.city || 'New York City';
  const zonedCities = new Set(zones.map(zoneCity));
  const scopes = [...new Set([...zonedCities, ...(scope ? [scope] : [])])].sort((a, b) => a.localeCompare(b));
  const scopeHasZoning = !scope || zonedCities.has(scope);
  const cityScope = !!scope;
  const scopedZones = scope ? zones.filter(z => zoneCity(z) === scope) : zones;
  const selected = zones.find(z => z.code === view.zone) || null;
  const types = [...new Set(scopedZones.map(z => z.type))].sort((a, b) => a.localeCompare(b));
  const scopeTypes = scope ? (scopeHasZoning ? types : []) : null;
  const dropdownZones = zonesForType(scopedZones, view.milieu);
  const dropdownValue = dropdownZones.some(z => z.code === view.zone) ? view.zone : '';
  const visibleCount = scopedZones.filter(z => (!view.milieu || z.type === view.milieu) && (!view.zoneFilter || z.number === view.zoneFilter)).length;

  useEffect(() => {
    void loadAtlas().then(data => { setZones(data.zones); setMetadata(data.metadata); }).catch(e => setError(e.message));
    void fetch('/data/territory-links.json', { cache: 'no-cache' }).then(r => r.json()).then((links: Record<string, { zoning: string }>) => fetch('/data/territories.geojson').then(r => r.json()).then(t => {
      const byName: Record<string, { zoning: string }> = {};
      for (const f of t.features) if (links[f.properties.code]) byName[f.properties.name] = links[f.properties.code];
      setCityLinks(byName);
    })).catch(() => undefined);
    const onHash = () => {
      const next = readView();
      // A link that only carries properties (no lng/lat) must not reset the view: the map fits to those properties instead.
      if (/(^|[#&])lng=/.test(window.location.hash) || !readProps().length) { setView(next); setFocus({ coordinates: [next.lng, next.lat], zoom: next.zoom, serial: Date.now() }); }
      const o = readOpen(); if (o.open) void openLinked(o.addr, [next.lng, next.lat]);
      const np = readProps(); if (np.length) { setPins(np); setActivePin(null); }
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  // A link with open=1 (e.g. from the DRE app) opens the parcel card at those coordinates, like clicking the parcel.
  useEffect(() => {
    if (!metadata || linkedDone.current || !linkedOpen.current.open) return;
    linkedDone.current = true;
    const v = readView();
    void openLinked(linkedOpen.current.addr, [v.lng, v.lat]);
  }, [metadata]);

  useEffect(() => {
    if (!metadata) return;
    window.history.replaceState(null, '', window.location.pathname + window.location.search + encodeView(view) + encodeProps(pins));
  }, [view, metadata, pins]);

  useEffect(() => {
    const current = ++searchId.current;
    if (!metadata || query.trim().length < 2) { setResults([]); setSearchState('idle'); return; }
    const controller = new AbortController();
    setSearchState('loading');
    const timer = window.setTimeout(() => {
      void searchAtlas(query, zones, metadata.addressShards, controller.signal).then(found => {
        if (current !== searchId.current) return;
        setResults(found.results); setTruncated(found.truncated); setSearchState('done');
      }).catch(e => { if (!controller.signal.aborted && current === searchId.current) { setSearchError(e.message); setSearchState('error'); } });
    }, 300);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [query, metadata, zones]);

  // Hotels, attractions, ski/golf/parks: everything of that kind in the map view, nearest the centre first.
  useEffect(() => {
    if (!browse) { setBrowseList([]); setBrowseState('idle'); return; }
    const controller = new AbortController();
    setBrowseState('loading');
    const wide = view.zoom <= 7.5, half = Math.max(0.12, Math.min(2.5, 360 / 2 ** view.zoom * 1.2));
    const extent: [number, number, number, number] = wide ? [-87.7, 24.4, -79.9, 31.1] : [view.lng - half, view.lat - half * 0.75, view.lng + half, view.lat + half * 0.75];
    void browseCategory(browse, extent, [view.lng, view.lat], includeSmall, controller.signal)
      .then(list => { setBrowseList(list); setBrowseState('done'); if (list.length) setPlaceFit(n => n + 1); })
      .catch(e => { if (!controller.signal.aborted) { setSearchError(e.message); setBrowseState('error'); } });
    return () => controller.abort();
    // re-run when the chip or the size filter changes, not on every pan
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [browse, includeSmall]);

  async function scopeAt(point: [number, number], clearZone = false) {
    const t = await territoryAt(point).catch(() => null);
    setScope(!t ? '' : t.type === 'borough' ? 'New York City' : t.name);
    if (clearZone) setView(current => ({ ...current, milieu: '', zoneFilter: '', zone: '' }));
  }
  function clearLot() { setSelectedLot(null); setLotState('idle'); }

  async function choose(result: SearchResult) {
    setView(current => ({ ...current, zone: result.zoneCodes.length === 1 ? result.zoneCodes[0] : '', milieu: '', zoneFilter: '', visible: true }));
    void scopeAt(result.coordinates);
    setSelectedAddress(result.kind === 'address' || result.kind === 'poi' ? result.title : '');
    setAddressCoordinates(result.kind === 'address' || result.kind === 'poi' ? result.coordinates : null);
    setFocus({ coordinates: result.coordinates, zoom: result.zoom ?? (result.kind === 'address' ? 17.5 : 14), serial: Date.now() });
    setQuery(''); setResults([]); setSearchState('idle'); setBrowse(null);
    if (window.innerWidth < 760) setRailOpen(false);
    if (result.kind !== 'address' && result.kind !== 'poi') return;
    // An address opens the tax parcel it sits on, with its assessment record.
    const id = ++lotSearchId.current;
    setLotState('loading'); setLotsVisible(true);
    try {
      const lot = await lotAtPoint(result.coordinates, undefined, result.kind === 'poi' ? '' : result.title);
      if (id !== lotSearchId.current) return;
      setSelectedLot(lot); setLastLot(''); setLotState(lot ? 'idle' : 'notfound');
    } catch { if (id === lotSearchId.current) setLotState('error'); }
  }
  function choosePin(p: Pin) {
    setActivePin(p.n);
    if (window.innerWidth < 760) setRailOpen(false);
    void openLinked(p.addr, [p.lng, p.lat]);
  }
  async function openLinked(addr: string, coordinates: [number, number]) {
    const id = ++lotSearchId.current;
    setLotState('loading'); setLotsVisible(true);
    setSelectedAddress(addr); setAddressCoordinates(addr ? coordinates : null);
    try {
      const lot = await lotAtPoint(coordinates, undefined, addr);
      if (id !== lotSearchId.current) return;
      if (!lot) { setLotState('notfound'); return; }
      setSelectedLot(lot); setLastLot(''); setLotState('idle');
      const center = lotCenter(lot);
      if (center) { void scopeAt(center, true); setFocus({ coordinates: center, zoom: 18, serial: Date.now() }); }
    } catch { if (id === lotSearchId.current) setLotState('error'); }
  }
  async function lotAt(coordinates: [number, number]) {
    const id = ++lotSearchId.current;
    setLotState('loading'); setLotsVisible(true);
    try {
      const lot = await lotAtPoint(coordinates);
      if (id !== lotSearchId.current) return;
      if (!lot) { setLotState('notfound'); return; }
      setSelectedLot(lot); setSelectedAddress(''); setAddressCoordinates(null); setLastLot(''); setLotState('idle');
      const center = lotCenter(lot);
      if (center) { void scopeAt(center, true); setFocus({ coordinates: center, zoom: 18, serial: Date.now() }); }
    } catch { if (id === lotSearchId.current) setLotState('error'); }
  }
  /** Open a parcel by the ID typed in the search box (appraisal districts that publish searchable parcels). */
  async function searchLot(input: string) {
    const id = ++lotSearchId.current;
    if (!normalizeLot(input)) { setLotState('invalid'); return; }
    setLastLot(input.trim()); setParcelMatches([]); setMissingParcels([]); setLotState('loading');
    try {
      const found = await findParcels(input);
      if (id !== lotSearchId.current) return;
      if (!found.length) { setLotState('notfound'); return; }
      if (found.length > 1) { setParcelMatches(found); setLotState('idle'); return; }
      await openParcel(found[0]);
    } catch { if (id === lotSearchId.current) setLotState('error'); }
  }
  /** Open the statewide parcel card at a point inside a parcel found by ID. */
  async function openParcel(f: LotFeature) {
    setParcelMatches([]);
    const c = insidePoint(f); if (!c) { setLotState('nogeometry'); return; }
    setQuery(''); setResults([]); setLastLot(''); setLotsVisible(true);
    setFocus({ coordinates: c, zoom: 18.6, serial: Date.now() });
    if (window.innerWidth < 760) setRailOpen(false);
    await lotAt(c);
  }
  /** Several parcel IDs in the search box (split by commas, semicolons, new lines, or spaces when every word is an ID). */
  function parcelList(input: string): string[] {
    let parts = input.split(/[,;|\n\t]+/).map(s => s.trim()).filter(Boolean);
    if (parts.length < 2) { const words = input.trim().split(/\s+/); if (words.length > 1 && words.every(w => normalizeLot(w))) parts = words; }
    return parts.length > 1 && parts.every(s => normalizeLot(s)) ? [...new Set(parts)].slice(0, 100) : [];
  }
  /** Pin every parcel in a list on the map (numbered), and list them under the search box. */
  async function searchParcels(list: string[]) {
    const id = ++lotSearchId.current;
    setLastLot(''); setParcelMatches([]); setMissingParcels([]); setLotState('loading');
    const found: (LotFeature | null)[] = new Array(list.length).fill(null);
    let next = 0;
    const worker = async () => { while (next < list.length) { const i = next++; found[i] = (await findParcels(list[i]).catch(() => []))[0] || null; } };
    await Promise.all(Array.from({ length: Math.min(4, list.length) }, worker));
    if (id !== lotSearchId.current) return;
    const out: Pin[] = []; const missing: string[] = [];
    found.forEach((f, i) => {
      const c = f && insidePoint(f);
      if (!f || !c) { missing.push(list[i]); return; }
      out.push({ n: out.length + 1, lng: c[0], lat: c[1], stars: 0,
        addr: [String(f.properties.ADDRESS || '').trim() || `Parcel ${f.properties.LABEL}`, f.properties.COUNTY + ' County'].join(', ') });
    });
    setMissingParcels(missing);
    if (!out.length) { setLastLot(list.join(', ')); setLotState('notfound'); return; }
    setPins(out); setPinSource('search'); setActivePin(null); setLotState('idle'); setQuery(''); setResults([]); setLotsVisible(true);
    if (window.innerWidth < 760) setRailOpen(false);
  }
  async function openMapLot(input: string) {
    const id = ++lotSearchId.current;
    setLotState('loading');
    try {
      const lot = await findLot(input);
      if (id !== lotSearchId.current) return;
      if (!lot) { setSelectedLot(null); setLotState('notfound'); return; }
      setSelectedLot(lot); setSelectedAddress(''); setAddressCoordinates(null);
      const center = lotCenter(lot);
      if (center) void scopeAt(center, true);
      if (!center) { setLotState('nogeometry'); return; }
      setLotState('idle'); setLotsVisible(true); setQuery(''); setResults([]);
      setFocus({ coordinates: center, zoom: 18.6, serial: Date.now() });
      if (window.innerWidth < 760) setRailOpen(false);
    } catch { if (id === lotSearchId.current) setLotState('error'); }
  }
  function reset() {
    setView({ ...DEFAULT_VIEW }); setScope(''); setSelectedAddress(''); setQuery(''); setAddressCoordinates(null); clearLot();
    setFocus({ coordinates: [DEFAULT_VIEW.lng, DEFAULT_VIEW.lat], zoom: DEFAULT_VIEW.zoom, serial: Date.now() });
  }
  async function share() {
    try { await navigator.clipboard.writeText(window.location.href); setShareMessage('Link copied'); }
    catch { setShareMessage('Copy the URL from your browser address bar'); }
    window.setTimeout(() => setShareMessage(''), 3500);
  }
  function chooseMilieu(milieu: string) { setView(current => changeMilieu(current, milieu, zones)); }
  function chooseZone(code: string) {
    setView(current => selectDropdownZone(current, code, zones));
    const match = dropdownZones.find(zone => zone.code === code);
    if (match) {
      setFocus({ coordinates: match.center, zoom: 13.5, serial: Date.now() });
      if (window.innerWidth < 760) setRailOpen(false);
    }
  }
  const multiLots = parcelList(query);
  const lotLike = !multiLots.length && !!normalizeLot(query) && /\d{5}/.test(query.replace(/\D/g, '')) && !/^\d{5}$/.test(query.trim());
  function zoneSummary(z: Zone) {
    return <span className="zone-summary"><i style={{ background: FAMILIES[z.family]?.color }}/>{z.city ? `District ${z.number} · ${z.type.split(' · ')[1] || FAMILIES[z.family]?.label.replace('Zoning · ', '')}` : z.code}</span>;
  }
  function zoneText(z: Zone) {
    return z.city ? `District ${z.number} · ${z.type.split(' · ')[1] || FAMILIES[z.family]?.label.replace('Zoning · ', '')} (${z.city})` : z.code;
  }
  function zoneBody(z: Zone) {
    return z.city ? <>
      <p className="zone-note">NYC base zoning district. R = residential, C = commercial, M = manufacturing; the number sets bulk (FAR, height). Overlays and special districts are on the parcel card.</p>
      <a className="primary-link" href="https://zola.planning.nyc.gov/" target="_blank" rel="noreferrer">Open ZoLa (NYC zoning map) <ArrowUpRight size={15}/></a>
      <a className="secondary-link" href={ZONING_GUIDE} target="_blank" rel="noreferrer">What {z.number} allows <ArrowUpRight size={14}/></a>
      {z.grid && <a className="secondary-link" href={z.grid} target="_blank" rel="noreferrer">NYC Zoning Resolution <ArrowUpRight size={14}/></a>}
    </> : null;
  }
  const lotPoint = addressCoordinates;

  return <div className="atlas-app">
    <header className="topbar">
      <a className="brand" href="#" onClick={e => { e.preventDefault(); reset(); }} aria-label="Texas Lot Atlas home">
        <svg className="brand-mark" viewBox="0 0 40 40" fill="none" aria-hidden="true"><path d="M5 29 15 7l12 3 8 17-14 8L5 29Z" stroke="currentColor" strokeWidth="1.5"/><path d="m11 26 7-13 7 2 5 10-9 5-10-4Z" stroke="currentColor" strokeWidth="1.5"/><path d="m17 24 4-6 4 5-4 3-4-2Z" fill="currentColor"/></svg>
        <span className="wordmark">TEXAS <span>LOT ATLAS</span></span>
      </a>
      <div className="topbar-middle"><span className="edition">INDEPENDENT MAP EXPLORER</span><span className="pill">Texas, USA</span></div>
      <nav className="header-actions"><button className="quiet-button" onClick={() => { setReportLot(null); setReportsOpen(true); }}><FolderOpen size={16}/> Property files</button><button className="quiet-button about-button" onClick={() => setAbout(true)}><Info size={16}/> About the data</button><button className="share-button" onClick={share}>{shareMessage === 'Link copied' ? <Check size={16}/> : <Copy size={16}/>}<span>{shareMessage || 'Share view'}</span></button></nav>
    </header>
    <main className="workspace">
      {metadata && <MapView cmbsTx={cmbsTxOn} cmbsTxBands={cmbsTxBands} initial={initial} selected={selected} milieu={view.milieu} zoneFilter={view.zoneFilter} activityTypes={scopeTypes} visible={view.visible} opacity={opacity} focus={focus} addressCoordinates={addressCoordinates}
        lotsVisible={lotsVisible} selectedLot={selectedLot} myPins={mine.pins} activeMyPin={activeMine} placing={placing} onPlace={(lng, lat) => void dropPin(lng, lat)} onMyPinClick={id => { setActiveMine(id); setRailOpen(true); }} onMyPinMove={(id, lng, lat) => void movePin(id, lng, lat)} pins={pins} activePin={activePin} onPinClick={choosePin} placePins={!query && browse ? browseList.map(r => ({ id: r.id, title: r.title, coordinates: r.coordinates })) : undefined} placeFit={placeFit} onPlacePinClick={id => { const r = browseList.find(x => x.id === id); if (r) void choose(r); }} onLotClick={lot => void openMapLot(lot)} onPointClick={c => void lotAt(c)}
        onSelect={code => { setView(current => ({ ...current, zone: code })); const z = zones.find(x => x.code === code); if (z && scope && zoneCity(z) !== scope) setScope(zoneCity(z)); }}
        onMove={position => setView(current => ({ ...current, ...position }))}/>}
      {error && <div className="fatal-error" role="alert">{error}<button onClick={() => window.location.reload()}>Reload map</button></div>}
      <button className="rail-toggle" onClick={() => setRailOpen(!railOpen)} aria-label={railOpen ? 'Close explorer' : 'Open explorer'}>{railOpen ? <ChevronLeft size={18}/> : <SlidersHorizontal size={18}/>}</button>
      <aside className={`explorer-rail compact ${railOpen ? '' : 'collapsed'}`} aria-label="Map explorer" style={railOpen ? railDrag.style : undefined}>
        <div className="rail-heading drag-handle" {...railDrag.handle}><span className="grip" aria-hidden="true"/><div className="eyebrow">TEXAS · PARCELS, OWNERS & APPRAISED VALUES</div></div>
        <section className="search-section">
          <form className="search-input" onSubmit={e => { e.preventDefault(); if (multiLots.length) void searchParcels(multiLots); else if (lotLike) void searchLot(query); else if (results[0]) void choose(results[0]); }}><Search size={18}/><input id="atlas-search" value={query} onPaste={e => { const text = e.clipboardData.getData('text'); if (/\n/.test(text.trim())) { e.preventDefault(); setQuery(text.trim().split(/\s*\n\s*/).join(', ')); setLotState('idle'); setBrowse(null); } }} onChange={e => { setQuery(e.target.value); setLotState('idle'); setParcelMatches([]); if (e.target.value) setBrowse(null); }} placeholder="Address, property ID, city, ZIP or hotel" autoComplete="off" aria-label="Search a Texas address"/>{query && <button type="button" onClick={() => setQuery('')} aria-label="Clear search"><X size={15}/></button>}</form>
          {!query && <div className="browse-chips" role="group" aria-label="Browse places">{BROWSE_CHIPS.map(c => <button key={c.id} className={`chip ${browse?.id === c.id ? 'on' : ''}`} onClick={() => setBrowse(b => b?.id === c.id ? null : c)}>{c.label}</button>)}</div>}
          {!query && browse && <div className="search-results">
            <div className="result-heading"><span>{browse.label} {view.zoom <= 7.5 ? 'across Texas' : 'in the map view'} · nearest first</span></div>
            {browse.large && <label className="browse-filter"><input type="checkbox" checked={includeSmall} onChange={e => setIncludeSmall(e.target.checked)}/> Include small stays and rentals</label>}
            {browse.large && !includeSmall && <p className="search-hint">No room counts are published, so "large" is judged by name: resorts, casinos, conference hotels and major chains.</p>}
            {browseState === 'loading' && <div className="search-feedback" role="status"><span className="spinner"/> Looking around the map…</div>}
            {browseState === 'error' && <div className="search-feedback error" role="alert">{searchError}</div>}
            {browseState === 'done' && browseList.length === 0 && <div className="search-feedback">Nothing found in this view. Zoom out or pan, then pick the category again.</div>}
            {browseList.map(r => <button key={r.id} className="result" onClick={() => void choose(r)}><MapPin size={16}/><span><strong>{r.title}</strong><small>{r.subtitle}</small></span><ChevronRight size={14}/></button>)}
          </div>}
          {multiLots.length > 0 && <button className="result lot-result" onClick={() => void searchParcels(multiLots)}><span className="lot-dot"/><span><strong>Pin {multiLots.length} parcels</strong><small>{multiLots.slice(0, 4).join(' · ')}{multiLots.length > 4 ? ' …' : ''}</small></span><ChevronRight size={14}/></button>}
          {lotLike && <button className="result lot-result" onClick={() => void searchLot(query)}><span className="lot-dot"/><span><strong>Parcel {query.trim()}</strong><small>Open this property ID or account ({ID_COUNTIES.join(', ')} counties)</small></span><ChevronRight size={14}/></button>}
          {parcelMatches.length > 1 && <div className="results">{parcelMatches.map(f => <button key={String(f.properties.NO_LOT)} className="result lot-result" onClick={() => void openParcel(f)}><span className="lot-dot"/><span><strong>Parcel {String(f.properties.LABEL)}</strong><small>{[f.properties.ADDRESS, f.properties.COUNTY + ' County'].filter(Boolean).join(' · ')}</small></span><ChevronRight size={14}/></button>)}</div>}
          {searchState === 'loading' && !lotLike && <div className="search-feedback" role="status"><span className="spinner"/> Searching addresses…</div>}
          {searchState === 'error' && <div className="search-feedback error" role="alert">{searchError}</div>}
          {searchState === 'done' && results.length === 0 && !lotLike && <div className="search-feedback">No matching Texas address. Try number, street and city, e.g. 1100 Congress Ave Austin.</div>}
          {searchState === 'done' && results.length > 0 && <div className="search-results">{results.map(r => <button key={r.id} className="result" onClick={() => void choose(r)}><MapPin size={16}/><span><strong>{r.title}</strong><small>{r.subtitle}</small></span><ChevronRight size={14}/></button>)}{truncated && <div className="result-heading"><span>Refine your search</span></div>}</div>}
          {lotState === 'loading' && <div className="search-feedback" role="status"><span className="spinner"/> Opening parcel…</div>}
          {lotState === 'notfound' && <div className="search-feedback">{lastLot ? `No parcel ${lastLot} in ${ID_COUNTIES.join(', ')} counties.` : 'No tax parcel found at this point.'}</div>}
          {lotState === 'nogeometry' && <div className="search-feedback">Parcel {selectedLot?.properties.LABEL} has no outline.</div>}
          {lotState === 'error' && <div className="search-feedback error" role="alert">The Texas parcel service did not respond. Try again.</div>}
          {!query && !selectedLot && <p className="search-hint">Search an address, or zoom in and click any yellow parcel.</p>}
          {missingParcels.length > 0 && <div className="search-feedback">Not found: {missingParcels.join(', ')}</div>}
          {pins.length > 0 && <div className="pin-list">
            <div className="pin-list-head"><strong>{pinSource === 'search' ? 'Parcels you searched' : 'Properties sent from DRE'} ({pins.length})</strong><button className="text-button" onClick={() => { setPins([]); setActivePin(null); }}><X size={12}/> Clear</button></div>
            {pins.map(p => <button key={p.n} className={`pin-row ${activePin === p.n ? 'on' : ''}`} onClick={() => choosePin(p)}><i className={`dre-pin small${p.stars ? ' rated' : ''}`}>{p.n}</i><span>{p.addr || `${p.lat.toFixed(5)}, ${p.lng.toFixed(5)}`}</span>{p.stars > 0 && <em>{'★'.repeat(p.stars)}</em>}</button>)}
          </div>}
        </section>
        <MyPinsPanel pins={mine.pins} placing={placing} activeId={activeMine} fileName="my-texas-pins.csv" canPinParcel={!!selectedLot && !!lotCenter(selectedLot)}
          onTogglePlacing={() => setPlacing(v => !v)}
          onPinParcel={() => { const c = selectedLot && lotCenter(selectedLot); if (!c || !selectedLot) return; const on = parcelOf(selectedLot); setActiveMine(mine.add(c[0], c[1], on.address || 'Parcel', on)); }}
          onSelect={setActiveMine} onUpdate={mine.update} onRemove={mine.remove} onClear={() => { mine.clear(); setActiveMine(null); }}
          cloud={mine.cloud} onConnect={mine.connect} onDisconnect={mine.disconnect} onFly={pin => setFocus({ coordinates: [pin.lng, pin.lat], zoom: Math.max(view.zoom, 16.5), serial: Date.now() })}
          onOpenParcel={pin => void lotAt([pin.lng, pin.lat])}/>
        <details className="filters" open={filtersOpen} onToggle={e => setFiltersOpen((e.target as HTMLDetailsElement).open)}>
          <summary><Layers size={16}/> Layers & filters<span className="filters-state">{scope}{view.milieu ? ' · filtered' : ''}</span><ChevronDown size={14}/></summary>
          <div className="filters-body">
            <div className="toggle-row"><span>CMBS refinance gaps, Texas</span><button className={`toggle ${cmbsTxOn ? 'on' : ''}`} role="switch" aria-checked={cmbsTxOn} aria-label="Show Texas CMBS loans maturing 2026 to 2028 with a funding gap" onClick={() => { const on = !cmbsTxOn; setCmbsTxOn(on); if (on) setFocus({ coordinates: [-97.6, 30.6], zoom: 6, serial: Date.now() }); }}><span/></button></div>
            {cmbsTxOn && <div className="pb-layers">
              {CMBS_BANDS.map(b => <label key={b.id}><input type="checkbox" checked={cmbsTxBands.includes(b.id)} onChange={e => { const add = e.target.checked; setCmbsTxBands(cur => add ? [...cur, b.id] : cur.filter(x => x !== b.id)); }}/> <i className="pb-dot" style={{ background: b.color }}/>{b.label} ({({"verify": 4, "d12": 23, "d24": 30, "d60": 3} as Record<string, number>)[b.id] ?? 0})</label>)}
              <div className="fw-legend">{[['High priority', '#b9533f'], ['Medium', '#e08a00'], ['Monitor', '#1f4f7a'], ['Needs verification', '#7c3aed']].map(([l, c]) => <span key={l}><i className="pb-dot" style={{ background: c }}/>{l}</span>)}</div>
              <small>60 public CMBS loans maturing in 2026–2028 whose income would not cover a refinance at 7%, 25-yr amortization, 1.25x DSCR and 8% debt yield ($311.5M of modeled gaps). Purple: already past maturity or a multi-property loan. Not mapped (no usable address or geocode): Helios Plaza, Houston ($118.5M, Oct 2026); Aspen Heights, Corpus Christi; Southwood Tower, Shenandoah; Palmhurst Village; Parker Square Apartments and Keep Self Storage, Houston; San Antonio Multifamily Trio; Cen Tex Self Storage Portfolio; The Shoppes of Kemah. cmbs.news SEC data as of Nov 12, 2026.</small>
            </div>}
            <div className="toggle-row"><span>Tax parcels (yellow)</span><button className={`toggle ${lotsVisible ? 'on' : ''}`} role="switch" aria-checked={lotsVisible} aria-label="Show tax parcels" onClick={() => setLotsVisible(v => !v)}><span/></button></div>
            <div className="toggle-row"><span>Zoning (local, not statewide)</span><button className={`toggle ${view.visible ? 'on' : ''}`} role="switch" aria-checked={view.visible} aria-label="Show zoning layer" onClick={() => setView(current => ({ ...current, visible: !current.visible }))}><span/></button></div>
            <div className="opacity-row"><span>Opacity</span><input aria-label="Zoning overlay opacity" type="range" min="0.1" max="0.85" step="0.05" value={opacity} onChange={e => setOpacity(Number(e.target.value))}/><span>{Math.round(opacity * 100)}%</span></div>
            <div className="field-row"><label className="field-label" htmlFor="scope-filter">ZONING AREA</label><div className="select-wrap"><select id="scope-filter" value={scope} onChange={e => { setScope(e.target.value); setView(current => ({ ...current, milieu: '', zoneFilter: '', zone: '' })); }}><option value="">All areas</option>{scopes.map(c => <option key={c} value={c}>{zonedCities.has(c) ? `${c} — zoning districts` : `${c} — no open zoning data`}</option>)}</select><ChevronDown size={14}/></div></div>
            {!scopeHasZoning && <p className="context-warning">Zoning is set by each city (Houston has none) and is not published statewide. Select a parcel for a link to its local zoning map.</p>}
            {scopeHasZoning && <>
              <div className="field-row"><label className="field-label" htmlFor="milieu-filter">DISTRICT GROUP</label><div className="select-wrap"><select id="milieu-filter" value={view.milieu} onChange={e => chooseMilieu(e.target.value)}><option value="">All</option>{types.map(type => <option key={type} value={type}>{type}</option>)}</select><ChevronDown size={14}/></div></div>
              <div className="field-row"><label className="field-label" htmlFor="zone-filter">DISTRICT</label><div className="select-wrap"><select id="zone-filter" value={dropdownValue} onChange={e => chooseZone(e.target.value)} disabled={!zones.length}><option value="">{`All ${dropdownZones.length}`}</option>{view.milieu ? dropdownZones.map(z => <option key={z.code} value={z.code}>{z.number}</option>) : types.map(type => <optgroup key={type} label={type}>{dropdownZones.filter(z => z.type === type).map(z => <option key={z.code} value={z.code}>{z.city ? z.number : z.code}</option>)}</optgroup>)}</select><ChevronDown size={14}/></div></div>
            </>}
            <div className="filter-footer"><span><strong>{numberFormat.format(visibleCount)}</strong> {view.visible ? 'areas shown' : 'layer hidden'}</span><button className="text-button" onClick={() => { setScope(''); setView(current => ({ ...current, milieu: '', zoneFilter: '', zone: '' })); }}><RotateCcw size={12}/> Reset</button></div>
            <div className="legend-grid">{Object.entries(FAMILIES).filter(([code]) => !scope || code.startsWith('Z')).map(([code, item]) => <div className="legend-item" key={code}><i style={{ background: item.color }}/><small>{item.label.replace('Zoning · ', '')}</small></div>)}</div>
            <div className="legend-key"><span className="lot-key"/> Parcel <span className="city-key"/> County / borough <span className="selected-key"/> Selected</div>
            <div className="rail-data"><span className="live-dot"/><span>OPEN DATA</span><strong>{metadata?.unitsDate || 'Loading…'}</strong></div>
          </div>
        </details>
      </aside>
      {selectedLot?.geometry && lotState !== 'nogeometry'
        ? <LotPanel lot={selectedLot} address={selectedAddress} preferPoint={lotPoint} zoneLine={selected ? zoneSummary(selected) : undefined} zoneDetails={selected ? zoneBody(selected) : undefined} zoneText={selected ? zoneText(selected) : undefined} zoneGrid={selected?.grid} onReport={snap => { setReportLot(snap); setReportsOpen(true); }} onClose={() => { clearLot(); setSelectedAddress(''); setAddressCoordinates(null); }}/>
        : selected ? <section className="detail-card" aria-label="Selected zoning area" style={detailDrag.style}><header className="detail-head drag-handle" {...detailDrag.handle}><span className="grip" aria-hidden="true"/><div><div className="eyebrow">ZONING DISTRICT · NEW YORK CITY</div><h2>{`District ${selected.number}`}</h2><p className="detail-address">{zoneSummary(selected)}</p></div><button className="icon-button" onClick={() => chooseZone('')} aria-label="Close area details"><X size={18}/></button></header>{zoneBody(selected)}</section>
        : <div className="map-instruction"><MapPin size={17}/><span>Click a lot or area to explore it</span></div>}
      <button className="extent-button" onClick={reset}><RotateCcw size={14}/> Texas overview</button>
      <div className="disclaimer"><a className="maker-logo" href="https://garabedian.ai" target="_blank" rel="noreferrer" title="Made by Garabedian AI"><img src="/garabedian-ai-logo.svg" alt="Garabedian AI"/></a><ShieldAlert size={15}/><span><strong>Screening map only.</strong> Parcel outlines are county tax maps, not surveys. Values are the latest appraisal roll shared with the state. Verify with the county appraisal district.</span><button onClick={() => setAbout(true)}>Data notes <ArrowUpRight size={12}/></button></div>
    </main>
    {reportsOpen && <Reports pending={reportLot} onClose={() => setReportsOpen(false)} onShowLot={snap => { setReportsOpen(false); if (snap.center) setFocus({ coordinates: snap.center, zoom: 18, serial: Date.now() }); }}/>}
    {about && <div className="modal-backdrop" onClick={() => setAbout(false)}><section className="about-modal" role="dialog" aria-modal="true" aria-labelledby="about-title" onClick={e => e.stopPropagation()}><button className="modal-close" onClick={() => setAbout(false)} aria-label="Close data notes"><X size={20}/></button><div className="eyebrow">PROVENANCE & LIMITATIONS</div><h2 id="about-title">The data behind the map.</h2><p>This independent atlas uses Texas public data. It is not an official State or appraisal district application and implies no endorsement.</p>
      <div className="source-stat-grid"><div><strong>254</strong><span>Counties</span></div><div><strong>Live</strong><span>Parcel lookups</span></div><div><strong>0</strong><span>Sale prices (non-disclosure)</span></div></div>
      <h3>Parcels, owners and values</h3><p>Parcels come live from StratMap Land Parcels, which the Texas Geographic Information Office compiles from every county appraisal district: owner and mailing address, appraisal district property ID, legal description, acreage, and land, improvement and market value where the district shares them. Some large districts (Harris and Dallas among them) do not share values in this layer; use the district’s own property search.</p>
      <h3>No sale prices</h3><p>Texas is a non-disclosure state: sale prices are not recorded publicly. Use MLS data for comparables.</p>
      <h3>Zoning</h3><p>Zoning is set by each city (Houston has none; it uses deed restrictions). It is not published statewide. Each parcel links to a search for its local zoning map.</p>
      <div className="source-links"><a href="https://geographic.texas.gov/" target="_blank" rel="noreferrer">TxGIO StratMap parcels <ArrowUpRight size={14}/></a><a href="https://comptroller.texas.gov/taxes/property-tax/" target="_blank" rel="noreferrer">Texas property tax <ArrowUpRight size={14}/></a></div>
      <p className="modal-footer">Attribution: Texas Geographic Information Office, county appraisal districts. Geocoding © Esri. Imagery © Esri. Checked {metadata?.checkedDate}.</p></section></div>}
  </div>;
}
