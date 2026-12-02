import { useEffect, useMemo, useRef, useState } from "react";
import maplibregl from "maplibre-gl";
import { CONFIG } from "../config";
import type { Domains, EditableLayer, OrgInfo, PlatformSource, RefLayer, Role, WorkspaceLayer } from "../data/platform";
import { downloadMapPdf, printSites, type Bounds, type PrintData, type PrintTexts } from "../print/mapPrint";
import { LayoutDesigner } from "../print/LayoutDesigner";
import type { PaperSize } from "../print/mapPdf";
import type { Feature, Geometry } from "../data/types";
import type { Lookups } from "../data/types";
import { colourKey, colourMap } from "../report/colours";
import { areaM2, bounds, dayWindow, lengthM, methodOf, speciesOf } from "../report/stats";
import { Icon, type IconName } from "../ui/Icon";
import {
  applyFilters, facets, fmtArea, heatPoints, fmtCoord, fmtLength, fmtScale, jobOf, keyOf, LAYER_NAMES, measure, NO_FILTERS, parseLatLon,
  scaleDenominator, sortRows, toCsv, toGeoJson, toKml, toShapefileZip, toRow, totals,
  applySurveyFilters, mergeFacets, NO_SURVEY_FILTERS, surveyFacets, svActivity, svColour, svJob, svKey, svSpecies, svSurvey, svValue,
  type Facet, type Filters, type Item, type SortKey, type SurveyFilters,
} from "./logic";
import { WorkspaceMap, type Basemap, type Bbox, type HandleEvent } from "./WorkspaceMap";
import {
  addrKey, deleteVertex, fromDrawing, fromGeometry, fromLocalInput, insertVertex, isValid, minPoints, moveVertex, parseAddr,
  toEwkt, toGeometry, toLocalInput, type Addr, type Pt, type Shape,
} from "./edit";
import { EditForm, type FormValues } from "./EditForm";
import { ACCEPT, geomToEwkt, NeedsZone, readFiles, type InFile } from "./importers";
import { ImportCard, RefDetails, RefLayerList, REF_COLOURS, ZoneCard, type PendingLayer } from "./RefLayers";
import { refKey, type RefDraw } from "./WorkspaceMap";
import { buildIndex, splitLine, nearestOnLine } from "./snap";
import type { ShareDraft } from "../share/ShareMaps";
import { fmtCoord as siteWhere, shrinkImage, SiteCard, SiteForm, SiteLayerEntry, type ExportFormat } from "../layers/SiteCard";
import { LayerBuilder } from "../layers/LayerBuilder";
import { RoundSummary } from "../layers/RoundSummary";
import { FieldPanel } from "../layers/FieldPanel";
import type { Fix } from "../layers/field";
import { FieldSource, keptNote, type SyncStatus } from "../data/fieldSource";
import { draftFromFile, layerGeoJson, layerKml, layerShapefileZip, prepareImport, sitesCsvFull, splitByKind, visitsCsv, type Kind } from "../layers/transfer";
import {
  applySymbology, filterSites, inProject, isSiteKey, projectTitle, searchSites, siteColour, siteIdOf, siteKey, siteLabel, hasVisits, siteShape, siteSize,
  type LayerDraft, type Product, type Project, type Site, type SiteLayer, type Symbology,
} from "../layers/sites";

type SavedRef = RefLayer & { visible: boolean; features: Feature[] | null };

interface FormState {
  mode: "new" | "edit";
  layer: EditableLayer;
  id?: string;
  v: FormValues;
}
const ONE: Record<EditableLayer, string> = { points: "point", lines: "line", polygons: "area" };
const LAST_KEY = "ecosync.lastUsed"; // job / species / method last saved, as defaults for the next new record

interface Props {
  source: PlatformSource;
  lookups: Lookups | null;
  /** Owners and editors: share what's showing as a client map. */
  onShare?: (d: ShareDraft) => void;
  /** The signed-in organisation, for the PDF map's title block. */
  org?: OrgInfo | null;
}

type PanelTab = "layers" | "filters" | "details" | "edit" | "field";

const LAYERS: WorkspaceLayer[] = ["points", "lines", "polygons", "tracks"];
const LAYER_ICON: Record<WorkspaceLayer, string> = { points: "dot", lines: "line", polygons: "area", tracks: "track" };
const TABLE_PAGE = 200;
const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: CONFIG.timeZone }).format(new Date());
const daysAgo = (n: number) => {
  const d = new Date(`${today()}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
};
const when = (ms: number) => (ms ? new Date(ms).toLocaleString("en-AU", { timeZone: CONFIG.timeZone, dateStyle: "short", timeStyle: "short" }) : "–");
const shortDate = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-AU", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const sizeText = (layer: WorkspaceLayer, v: number | null) => (v == null ? "–" : layer === "polygons" ? fmtArea(v) : fmtLength(v));
const QUICK: [string, number | null][] = [["Today", 0], ["7 days", 7], ["30 days", 30], ["Year", 365], ["Everything", null]];

function download(name: string, text: string | Uint8Array, type: string) {
  const url = URL.createObjectURL(new Blob([text as BlobPart], { type }));
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** The field GIS workspace: every record in a date range, filtered, mapped and listed; editors can draw and edit. */
const todayIso = () => new Intl.DateTimeFormat("en-CA", { timeZone: CONFIG.timeZone }).format(new Date());

export function Workspace({ source, lookups, onShare, org }: Props) {
  const targets = lookups?.targets ?? [];
  const [from, setFrom] = useState(daysAgo(30));
  const [to, setTo] = useState(today());
  const [rawItems, setItems] = useState<Item[] | null>(null);
  // survey records: pest animals, tree health, vegetation, weed observations, general lines
  const [rawSv, setSvItems] = useState<Feature[]>([]);
  // --- projects (029): the picker shows one project's records and layers, or all work ---
  const [projects, setProjects] = useState<Project[]>([]);
  const [jobProj, setJobProj] = useState<Map<string, string>>(new Map());
  // The picker: "none" = no project, a blank map (only layers that belong to no project);
  // "all" = all work; or a project's id. A blank map until something's picked; the last pick is remembered.
  const [choice, setChoice] = useState<string>(() => { try { return localStorage.getItem("ecosync.project") || "none"; } catch { return "none"; } });
  const blank = choice === "none";
  const project = blank || choice === "all" ? null : choice;
  /** Is a layer (with this project, or none) on the map for the current pick? */
  const showsLayer = (layerProject: string | null | undefined) => (blank ? !layerProject : inProject(layerProject, project));
  const [newProject, setNewProject] = useState<{ no: string; name: string; busy: boolean } | null>(null);
  const proj = projects.find((x) => x.id === project) ?? null;
  const projHasJobs = !blank && (!proj || [...jobProj.values()].includes(proj.project_no)); // a sites-only project (or a blank map) has no spray records to load
  const items = useMemo(() => (blank ? null : rawItems && proj ? rawItems.filter((i) => jobProj.get(jobOf(i)) === proj.project_no) : rawItems), [rawItems, proj, jobProj, blank]);
  const svItems = useMemo(() => (blank ? [] : proj ? rawSv.filter((f) => jobProj.get(svJob(f)) === proj.project_no) : rawSv), [rawSv, proj, jobProj, blank]);
  const [svFilters, setSvFilters] = useState<SurveyFilters>(NO_SURVEY_FILTERS);
  const [showSurveys, setShowSurveys] = useState(true);
  const [loaded, setLoaded] = useState<{ from: string; to: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const [visible, setVisible] = useState<Record<WorkspaceLayer, boolean>>({ points: true, lines: true, polygons: true, tracks: true });
  const [basemap, setBasemap] = useState<Basemap>("imagery");
  const [selected, setSelected] = useState<string | null>(null);
  const [sort, setSort] = useState<{ key: SortKey; asc: boolean }>({ key: "time", asc: false });
  const [limit, setLimit] = useState(TABLE_PAGE);
  const [measuring, setMeasuring] = useState(false);
  const [mpts, setMpts] = useState<[number, number][]>([]);
  const [fit, setFit] = useState<{ bbox: Bbox; n: number } | null>(null);
  const [panel, setPanel] = useState<PanelTab>("layers");
  const [sheetOpen, setSheetOpen] = useState(false); // phones: the panel is a bottom sheet
  const [tableOpen, setTableOpen] = useState(false);
  const [menu, setMenu] = useState(false);
  const [pointer, setPointer] = useState<[number, number] | null>(null);
  const [view, setView] = useState<{ lat: number; zoom: number } | null>(null);
  const [query, setQuery] = useState("");
  const [welcomeClosed, setWelcomeClosed] = useState(false);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const pin = useRef<maplibregl.Marker | null>(null);
  // --- field mode: GPS, nearest sites, changes waiting to send ---
  const [fix, setFix] = useState<Fix | null>(null);
  const [gpsError, setGpsError] = useState<string | null>(null);
  const [follow, setFollow] = useState(false);
  const [sync, setSync] = useState<SyncStatus | null>(null);
  const meMarker = useRef<maplibregl.Marker | null>(null);
  const [toastOk, setToastOk] = useState(false);

  // --- editing state ---
  const [role, setRole] = useState<Role | null>(null);
  const [domains, setDomains] = useState<Domains | null>(null);
  const [drawLayer, setDrawLayer] = useState<EditableLayer | null>(null); // set while drawing
  const [reshaping, setReshaping] = useState(false);
  const [draft, setDraft] = useState<Shape | null>(null);
  const [history, setHistory] = useState<Shape[]>([]);
  const [selVertex, setSelVertex] = useState<string | null>(null);
  const [form, setForm] = useState<FormState | null>(null);
  const [saving, setSaving] = useState(false);
  const dragAddr = useRef<Addr | null>(null);
  const [snapping, setSnapping] = useState(() => { try { return localStorage.getItem("ecosync.snap") !== "off"; } catch { return true; } });
  const [pickTool, setPickTool] = useState<"split" | "merge" | null>(null); // choosing where to split, or what to merge with
  const [cutFor, setCutFor] = useState<string | null>(null); // the area being split by a drawn line
  const [heatOn, setHeatOn] = useState(false);
  const [heatRadius, setHeatRadius] = useState(20);
  const toggleSnap = () => setSnapping((v) => { try { localStorage.setItem("ecosync.snap", v ? "off" : "on"); } catch { /* */ } return !v; });
  // limited to projects (030): edits sites on their projects' layers, nothing else
  const [limited, setLimited] = useState(false);
  const canEditSites = role === "owner" || role === "editor";
  const canEdit = canEditSites && !limited;
  // --- site layers (mosquito sites etc.): sites with a history of visits ---
  const [siteLayers, setSiteLayers] = useState<SiteLayer[]>([]);
  const siteLayersRef = useRef<SiteLayer[]>([]);
  siteLayersRef.current = siteLayers;
  const [products, setProducts] = useState<Product[]>([]);
  const [sitesBy, setSitesBy] = useState<Record<string, Site[] | null>>({});
  const [sitePrefs, setSitePrefs] = useState<Record<string, { visible: boolean; colourBy: string | null; filter: string[]; shapeFilter?: string[]; sym?: Symbology | null; labels?: boolean }>>(() => {
    try { return JSON.parse(localStorage.getItem("ecosync.sitePrefs") ?? "{}"); } catch { return {}; }
  });
  const [addingTo, setAddingTo] = useState<string | null>(null); // layer id: the next map tap places a new site
  const [newSite, setNewSite] = useState<{ layer: SiteLayer; geometry: Geometry; acc?: number } | null>(null);
  const [siteDrawFor, setSiteDrawFor] = useState<SiteLayer | null>(null); // drawing a new line / area site on this layer
  const [siteReshape, setSiteReshape] = useState<{ layer: SiteLayer; site: Site } | null>(null); // reshaping a line / area site
  const [movingSite, setMovingSite] = useState<string | null>(null);
  const [siteSaving, setSiteSaving] = useState(false);
  const [lastImport, setLastImport] = useState<{ at: number; ok: boolean; summary: string } | null>(null);

  // --- reference layers (imported files) ---
  const [refs, setRefs] = useState<SavedRef[]>([]);
  const [pending, setPending] = useState<{ label: string; layers: PendingLayer[] } | null>(null);
  const [importEditable, setImportEditable] = useState(false); // make an editable site layer, not a view-only one
  // editable layers still to check, one at a time, in the layer builder
  const [toBuild, setToBuild] = useState<{ file: string; items: { name: string; kind: Kind; features: Feature[] }[]; done: number; at: number } | null>(null);
  const [exporting, setExporting] = useState<string | null>(null); // layer id
  const [summaryFor, setSummaryFor] = useState<SiteLayer | null>(null);
  const buildItem = toBuild ? toBuild.items[toBuild.at] : null;
  const buildDraft = useMemo(() => (buildItem ? draftFromFile(buildItem.name, buildItem.kind, buildItem.features) : null), [buildItem]);
  const [needZone, setNeedZone] = useState<{ files: InFile[]; label: string; zone: number } | null>(null);
  const [importBusy, setImportBusy] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  async function loadRefs() {
    let list: RefLayer[];
    try { list = await source.refLayers(); } catch { return; } // before 011_reference_layers.sql: nothing to show
    setRefs((cur) => list.map((l) => {
      const was = cur.find((c) => c.id === l.id);
      return { ...l, visible: was?.visible ?? true, features: was?.features ?? null };
    }));
    for (const l of list) {
      source.refFeatures(l.id).then(
        (features) => setRefs((cur) => cur.map((c) => (c.id === l.id ? { ...c, features } : c))),
        () => undefined,
      );
    }
  }
  useEffect(() => { loadRefs(); }, [source]);

  // when ArcGIS records last came across (checked every 5 minutes)
  useEffect(() => {
    const check = () => source.lastImport().then(setLastImport, () => undefined);
    check();
    const t = setInterval(check, 5 * 60_000);
    return () => clearInterval(t);
  }, [source]);

  async function importNow() {
    try {
      await source.importNow();
      flash("ArcGIS import started. New records arrive in about a minute; press Load records to see them.", true);
      setTimeout(() => source.lastImport().then(setLastImport, () => undefined), 90_000);
    } catch (e: any) {
      flash(e.message ?? String(e));
    }
  }

  useEffect(() => {
    source.myProjectLimit().then((l) => {
      setLimited(!!l);
      // someone limited to some projects (a contractor) opens straight into theirs
      if (l?.length) setChoice((cur) => (l.includes(cur) ? cur : l[0]));
    }, () => undefined);
    source.myRole().then((r) => {
      setRole(r);
      if (r !== "viewer") source.domains().then(setDomains, () => undefined);
    }, () => undefined);
  }, [source]);

  // GPS: watched while the Field tab is open or the map is following you
  const gpsOn = panel === "field" || follow;
  useEffect(() => {
    if (!gpsOn) return;
    if (!navigator.geolocation) { setGpsError("This device can't share its location."); return; }
    setGpsError(null);
    const id = navigator.geolocation.watchPosition(
      (p) => { setFix({ lng: p.coords.longitude, lat: p.coords.latitude, acc: p.coords.accuracy, at: p.timestamp }); setGpsError(null); },
      (err) => setGpsError(err.code === 1 ? "Location is turned off for EcoSync. Allow it in the phone's settings (or the browser's site settings) to see the nearest sites." : "Can't get a position at the moment."),
      { enableHighAccuracy: true, maximumAge: 5000, timeout: 30000 },
    );
    return () => navigator.geolocation.clearWatch(id);
  }, [gpsOn]);
  // where you are, on the map; and keep the map on you if asked
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !fix || !gpsOn) { meMarker.current?.remove(); meMarker.current = null; return; }
    if (!meMarker.current) {
      const el = document.createElement("div");
      el.className = "pin-you live";
      meMarker.current = new maplibregl.Marker({ element: el }).setLngLat([fix.lng, fix.lat]).addTo(map);
    } else meMarker.current.setLngLat([fix.lng, fix.lat]);
    if (follow) map.easeTo({ center: [fix.lng, fix.lat], zoom: Math.max(map.getZoom(), 16), duration: 600 });
  }, [fix, follow, gpsOn]);
  // changes waiting to send; re-read the sites once something has gone
  useEffect(() => {
    if (!(source instanceof FieldSource)) return;
    let last = -1;
    return source.onStatus((st) => {
      setSync(st);
      if (last >= 0 && st.sent !== last) for (const l of siteLayersRef.current) loadSites(l.id);
      last = st.sent;
    });
  }, [source]); // eslint-disable-line react-hooks/exhaustive-deps
  const addHere = (l: SiteLayer) => {
    if (!fix) return;
    stopEditing();
    setAddingTo(null);
    setNewSite({ layer: l, geometry: { type: "Point", coordinates: [fix.lng, fix.lat] }, acc: fix.acc });
    setSelected(null);
    setPanel("details");
    setSheetOpen(true);
  };

  const loadSites = async (layerId: string) => {
    try {
      const rows = await source.sites(layerId);
      setSitesBy((m) => ({ ...m, [layerId]: rows }));
    } catch (e: any) {
      setSitesBy((m) => ({ ...m, [layerId]: [] }));
      flash(e.message ?? String(e));
    }
  };
  useEffect(() => {
    let live = true;
    Promise.all([source.projects(), source.jobProjects()]).then(([ps, jp]) => {
      if (!live) return;
      setProjects(ps);
      setJobProj(jp);
      setChoice((cur) => (cur === "none" || cur === "all" || ps.some((x) => x.id === cur) ? cur : "none")); // a project since removed: blank map
    }, () => undefined);
    Promise.all([source.siteLayers(), source.products()]).then(([ls, ps]) => {
      if (!live) return;
      setSiteLayers(ls);
      setProducts(ps);
      for (const l of ls) loadSites(l.id);
    }, () => undefined);
    return () => { live = false; };
  }, [source]); // eslint-disable-line react-hooks/exhaustive-deps
  const prefOf = (l: SiteLayer) => sitePrefs[l.id] ?? { visible: true, colourBy: l.style?.colour_by ?? null, filter: [], shapeFilter: [] };
  const setPref = (l: SiteLayer, v: Partial<{ visible: boolean; colourBy: string | null; filter: string[]; shapeFilter: string[]; sym: Symbology | null; labels: boolean }>) =>
    setSitePrefs((m) => {
      // build on the latest prefs (m), not this render's copy: two changes in one tap (e.g. Colour by, then clear the filter) must both stick
      const cur = m[l.id] ?? { visible: true, colourBy: l.style?.colour_by ?? null, filter: [], shapeFilter: [] };
      const next = { ...m, [l.id]: { ...cur, ...v } };
      try { localStorage.setItem("ecosync.sitePrefs", JSON.stringify(next)); } catch { /* private mode */ }
      return next;
    });

  const chooseProject = (c: string) => {
    setChoice(c);
    try { localStorage.setItem("ecosync.project", c); } catch { /* private mode */ }
    setSelected(null);
    if (c === "none") return; // a blank map: stay where you are
    const id = c === "all" ? null : c;
    const p = projects.find((x) => x.id === id) ?? null;
    // zoom to what the project holds: its sites, and any loaded records on its jobs
    const fs: Feature[] = [];
    for (const l of siteLayers) if (inProject(l.project_id, id) && (id ? l.project_id === id : true)) for (const s of sitesBy[l.id] ?? []) if (s.geometry) fs.push({ type: "Feature", geometry: s.geometry, properties: {} });
    for (const i of rawItems ?? []) if (!p || jobProj.get(jobOf(i)) === p.project_no) fs.push(i.f);
    if (fs.length) zoomTo(bounds(fs));
  };
  const addProject = async () => {
    if (!newProject) return;
    const no = newProject.no.trim(), name = newProject.name.trim();
    if (!/^\d{4}-\d{3}$/.test(no)) return flash("Project numbers look like 2026-007 - the number at the front of the Drive project folder.");
    if (!name) return flash("Give the project a name.");
    if (projects.some((x) => x.project_no === no)) return flash(`${no} is already a project.`);
    setNewProject({ ...newProject, busy: true });
    try {
      const p = await source.createProject({ project_no: no, name });
      setProjects((cur) => [...cur, p].sort((a, b) => a.project_no.localeCompare(b.project_no)));
      setNewProject(null);
      chooseProject(p.id);
      flash(`${projectTitle(p)} created. Jobs with project number ${no} (Jobs page) show here.`, true);
    } catch (e: any) {
      setNewProject({ ...newProject, busy: false });
      flash(e.message ?? String(e));
    }
  };

  const zoomTo = (b: Bbox | null) => {
    if (b) setFit((f) => ({ bbox: b, n: (f?.n ?? 0) + 1 }));
  };
  const flash = (msg: string, ok = false) => {
    setToast(msg);
    setToastOk(ok);
    setTimeout(() => setToast((t) => (t === msg ? null : t)), ok ? 3000 : 6000);
  };

  async function load(f = from, t = to) {
    if (f > t) return flash("The start date is after the end date.");
    setBusy(true);
    setToast(null);
    try {
      const t0 = dayWindow(f, CONFIG.timeZone)[0];
      const t1 = dayWindow(t, CONFIG.timeZone)[1];
      const [got, svs] = await Promise.all([
        Promise.all(LAYERS.map((l) => source.rangeFeatures(l, t0, t1))),
        source.surveyFeatures(t0, t1),
      ]);
      const all = LAYERS.flatMap((layer, i) => got[i].map((ft): Item => ({ layer, f: ft })));
      setItems(all);
      setSvItems(svs);
      setLoaded({ from: f, to: t });
      setSelected(null);
      setLimit(TABLE_PAGE);
      if (all.length === 0 && svs.length === 0) flash(`No records between ${shortDate(f)} and ${shortDate(t)}.`);
      zoomTo(bounds([...all.map((i) => i.f), ...svs]));
    } catch (e: any) {
      flash(e.message ?? String(e));
    } finally {
      setBusy(false);
    }
  }

  const quick = (days: number | null) => {
    const f = days == null ? "2015-01-01" : daysAgo(days);
    const t = today();
    setFrom(f);
    setTo(t);
    load(f, t);
  };

  const treatFac = useMemo(() => facets(items ?? [], targets), [items, targets]);
  const svFac = useMemo(() => surveyFacets(svItems, svFilters), [svItems, svFilters]);
  // the Job and Species lists cover treatments and survey records together
  const fac = useMemo(() => ({
    jobs: mergeFacets(treatFac.jobs, svFac.jobs), species: mergeFacets(treatFac.species, svFac.species), methods: treatFac.methods,
  }), [treatFac, svFac]);
  const svShown = useMemo(() => applySurveyFilters(svItems, filters, svFilters), [svItems, filters, svFilters]);
  const svByKey = useMemo(() => new Map(svShown.map((f) => [svKey(f), f])), [svShown]);
  const svDraw = useMemo(() => svShown.map((f) => ({ key: svKey(f), colour: svColour(f), treatment: f.properties.record_type === "treatment", f })), [svShown]);
  const svLegend = useMemo(() => {
    const m = new Map<string, number>();
    for (const f of svShown) m.set(svSurvey(f), (m.get(svSurvey(f)) ?? 0) + 1);
    return [...m.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [svShown]);
  const filtered = useMemo(() => applyFilters(items ?? [], filters, targets), [items, filters, targets]);
  const shown = useMemo(() => filtered.filter((i) => visible[i.layer]), [filtered, visible]);
  const onMap = useMemo(() => (reshaping && selected ? shown.filter((i) => keyOf(i) !== selected) : shown), [shown, reshaping, selected]);
  const colours = useMemo(() => {
    const pairs = new Map<string, { species: string; method: string }>();
    for (const i of items ?? []) {
      if (i.layer === "tracks") continue;
      const species = speciesOf(i.f.properties), method = methodOf(i.f.properties, targets);
      pairs.set(colourKey(species, method), { species, method });
    }
    return colourMap([...pairs.values()], targets);
  }, [items, targets]);
  const rows = useMemo(() => sortRows(shown.map((i) => toRow(i, targets)), sort.key, sort.asc), [shown, targets, sort]);
  const byKey = useMemo(() => new Map(shown.map((i) => [keyOf(i), i])), [shown]);
  const tot = useMemo(() => totals(shown), [shown]);
  const counts = useMemo(() => {
    const c: Record<WorkspaceLayer, number> = { points: 0, lines: 0, polygons: 0, tracks: 0 };
    for (const i of filtered) c[i.layer]++;
    return c;
  }, [filtered]);
  const legend = useMemo(() => {
    const m = new Map<string, { species: string; method: string; n: number }>();
    for (const r of rows) {
      if (r.layer === "tracks") continue;
      const k = colourKey(r.species, r.method);
      const e = m.get(k) ?? { species: r.species, method: r.method, n: 0 };
      e.n++;
      m.set(k, e);
    }
    return [...m.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [rows]);
  const nFilters = filters.jobs.length + filters.species.length + filters.methods.length + svFilters.surveys.length + svFilters.activities.length;
  const m = measure(mpts);
  const sel = selected ? byKey.get(selected) ?? null : null;
  const selRow = sel ? toRow(sel, targets) : null;

  const svSel = selected?.startsWith("sv:") ? svByKey.get(selected) ?? null : null;

  // The layers as drawn: with this person's symbol changes (colours, shapes, size)
  const viewLayers = useMemo(() => siteLayers.map((l) => applySymbology(l, sitePrefs[l.id]?.sym)), [siteLayers, sitePrefs]);
  const [savingSym, setSavingSym] = useState(false);
  const saveSymbols = async (l: SiteLayer) => {
    const v = viewLayers.find((x) => x.id === l.id);
    if (!v) return;
    setSavingSym(true);
    try {
      const saved = await source.updateLayer(l.id, { fields: v.fields, visit_fields: v.visit_fields, style: v.style });
      setSiteLayers((ls) => ls.map((x) => (x.id === l.id ? { ...x, ...saved } : x)));
      setPref(l, { sym: null });
      flash(`${l.name}: symbols saved for everyone.`, true);
    } catch (e: any) {
      flash(e.message ?? String(e));
    } finally {
      setSavingSym(false);
    }
  };

  // Sites as drawn: visible layers, legend filter applied
  const siteShown = useMemo(() => {
    const out: { layer: SiteLayer; sites: Site[] }[] = [];
    for (const l of viewLayers) {
      if (!showsLayer(l.project_id)) continue;
      const pr = prefOf(l);
      const all = sitesBy[l.id] ?? [];
      const byShape = filterSites(l, all, l.style?.shape_by ?? null, pr.shapeFilter ?? []);
      out.push({ layer: l, sites: pr.visible ? filterSites(l, byShape, pr.colourBy, pr.filter) : [] });
    }
    return out;
  }, [viewLayers, sitesBy, sitePrefs, project]); // eslint-disable-line react-hooks/exhaustive-deps
  const siteDraw = useMemo(() => siteShown.flatMap(({ layer, sites }) => sites.filter((s) => s.geometry && s.id !== siteReshape?.site.id).map((s) => ({
    key: siteKey(s.id), colour: siteColour(layer, s, prefOf(layer).colourBy), shape: siteShape(layer, s, layer.style?.shape_by), size: siteSize(layer, s, prefOf(layer).colourBy), label: prefOf(layer).labels ? siteLabel(layer, s) : undefined, geometry: s.geometry!,
  }))), [siteShown, siteReshape]); // eslint-disable-line react-hooks/exhaustive-deps
  const siteSel = useMemo(() => {
    if (!isSiteKey(selected)) return null;
    const id = siteIdOf(selected!);
    for (const l of viewLayers) {
      const s = sitesBy[l.id]?.find((x) => x.id === id);
      if (s) return { layer: l, site: s };
    }
    return null;
  }, [selected, viewLayers, sitesBy]);
  const siteFeature = (s: Site): Feature => ({ type: "Feature", geometry: s.geometry, properties: {} });
  const findSite = (l: SiteLayer, q: string) => {
    const hits = searchSites(l, sitesBy[l.id] ?? [], q);
    if (!hits.length) return flash(`No ${l.name.toLowerCase()} match "${q}".`);
    const exact = hits.find((s) => siteLabel(l, s).toLowerCase() === q.trim().toLowerCase()) ?? hits[0];
    if (!prefOf(l).visible) setPref(l, { visible: true });
    if (prefOf(l).filter.length) setPref(l, { filter: [] });
    pick(siteKey(exact.id), true);
    if (hits.length > 1 && exact !== hits[0]) flash(`${hits.length} sites match; showing ${siteLabel(l, exact)}.`, true);
  };
  const placeSite = async (pt: Pt) => {
    if (addingTo) {
      const l = siteLayers.find((x) => x.id === addingTo);
      setAddingTo(null);
      if (l) { setNewSite({ layer: l, geometry: { type: "Point", coordinates: pt } }); setSelected(null); setPanel("details"); setSheetOpen(true); }
      return;
    }
    if (movingSite && siteSel) {
      const { layer, site } = siteSel;
      setMovingSite(null);
      try {
        await source.saveSite(layer.id, site.id, { type: "Point", coordinates: pt }, null);
        await loadSites(layer.id);
        flash(`${siteLabel(layer, site)} moved`, true);
      } catch (e: any) {
        flash(e.message ?? String(e));
      }
    }
  };
  const saveNewSite = async (attrs: Record<string, unknown>, photos: File[]) => {
    if (!newSite) return;
    setSiteSaving(true);
    try {
      const id = await source.saveSite(newSite.layer.id, null, newSite.geometry, attrs);
      for (const f of photos) await source.addSitePhoto(id, null, await shrinkImage(f), f.name || "photo.jpg");
      await loadSites(newSite.layer.id);
      setNewSite(null);
      setSelected(siteKey(id));
      setPanel("details");
      const kept = keptNote(source);
      flash(kept ? `Site added${kept}.` : newSite.layer.visit_fields.length ? "Site added. Record the first visit with New visit." : "Site added.", true);
    } catch (e: any) {
      flash(e.message ?? String(e));
    } finally {
      setSiteSaving(false);
    }
  };

  const pick = (key: string | null, zoom = false) => {
    if (isSiteKey(key)) {
      setSelected(key);
      setPanel("details");
      setMovingSite(null);
      const id = siteIdOf(key!);
      const s = siteLayers.flatMap((l) => sitesBy[l.id] ?? []).find((x) => x.id === id);
      if (zoom && s?.geometry) zoomTo(bounds([siteFeature(s)]));
      return;
    }
    if (key?.startsWith("sv:")) {
      setSelected(key);
      setPanel("details");
      const f = svByKey.get(key);
      if (zoom && f) zoomTo(bounds([f]));
      return;
    }
    if (key?.startsWith("ref:")) {
      setSelected(key);
      setPanel("details");
      const r = refIndex.get(key);
      if (zoom && r) zoomTo(bounds([r.feature]));
      return;
    }
    setSelected(key);
    const it = key ? byKey.get(key) : null;
    if (key) setPanel("details");
    if (zoom && it) zoomTo(bounds([it.f]));
  };

  function search(e: { preventDefault(): void }) {
    e.preventDefault();
    const q = query.trim();
    if (!q) return;
    const ll = parseLatLon(q);
    if (ll) {
      dropPin(ll, "searched");
      return;
    }
    const job = fac.jobs.map(([j]) => j).find((j) => j.toLowerCase() === q.toLowerCase())
      ?? fac.jobs.map(([j]) => j).find((j) => j.toLowerCase().includes(q.toLowerCase()));
    if (!job && blank) return flash("This is a blank map. Pick All work or a project above to find a job, or type a lat / lon.");
    if (!job) return flash(items ? `No job matching “${q}” in the loaded dates, and it isn't a lat / lon.` : "Load some dates first, or type a lat / lon.");
    setFilters({ ...NO_FILTERS, jobs: [job] });
    setSvFilters(NO_SURVEY_FILTERS);
    zoomTo(bounds([...(items ?? []).filter((i) => jobOf(i) === job).map((i) => i.f), ...svItems.filter((f) => svJob(f) === job)]));
    setPanel("filters");
  }

  function dropPin(ll: [number, number], kind: "searched" | "you") {
    const map = mapRef.current;
    if (!map) return;
    pin.current?.remove();
    const el = document.createElement("div");
    el.className = kind === "you" ? "pin-you" : "pin-search";
    pin.current = new maplibregl.Marker({ element: el }).setLngLat(ll).addTo(map);
    map.flyTo({ center: ll, zoom: Math.max(map.getZoom(), 16) });
  }

  function locate() {
    if (!navigator.geolocation) return flash("This device can't share its location.");
    navigator.geolocation.getCurrentPosition(
      (p) => dropPin([p.coords.longitude, p.coords.latitude], "you"),
      (err) => flash(err.code === 1 ? "Location is turned off for this site. Allow it in the browser to use Locate." : "Couldn't get your location."),
      { enableHighAccuracy: true, timeout: 15000 },
    );
  }

  // --- importing files ---------------------------------------------------------------

  const refDraws = useMemo<RefDraw[]>(() => [
    ...refs.filter((r) => r.visible && r.features && showsLayer(r.project_id)).map((r) => ({ id: r.id, colour: r.colour, features: r.features! })),
    ...(pending?.layers ?? []).filter((l) => l.include).map((l, i) => ({ id: `preview-${i}`, colour: l.colour, features: l.features })),
  ], [refs, pending, project]);
  const refIndex = useMemo(() => {
    const m = new Map<string, { name: string; colour: string; feature: Feature }>();
    for (const r of refs) r.features?.forEach((f, i) => m.set(refKey(r.id, f, i), { name: r.name, colour: r.colour, feature: f }));
    pending?.layers.forEach((l, k) => l.features.forEach((f, i) => m.set(refKey(`preview-${k}`, f, i), { name: `${l.name} (not saved yet)`, colour: l.colour, feature: f })));
    return m;
  }, [refs, pending]);
  const refSel = selected?.startsWith("ref:") ? refIndex.get(selected) ?? null : null;

  async function chooseFiles(list: FileList | null) {
    if (!list?.length) return;
    const files: InFile[] = await Promise.all([...list].map(async (f) => ({ name: f.name, data: new Uint8Array(await f.arrayBuffer()) })));
    const label = files.length === 1 ? files[0].name : `${files.length} files`;
    if (fileInput.current) fileInput.current.value = ""; // so the same file can be chosen again
    await readChosen(files, label);
  }

  async function readChosen(files: InFile[], label: string, zone?: number) {
    stopEditing();
    setImportBusy("Reading…");
    try {
      const layers = await readFiles(files, { zone });
      const used = new Set(refs.map((r) => r.colour));
      const free = REF_COLOURS.filter((c) => !used.has(c));
      setPending({ label, layers: layers.map((l, i) => ({ ...l, include: l.features.length > 0, colour: free[i % Math.max(1, free.length)] ?? REF_COLOURS[i % REF_COLOURS.length] })) });
      setNeedZone(null);
      setPanel("layers");
      setSheetOpen(true);
      zoomTo(bounds(layers.flatMap((l) => l.features)));
    } catch (e) {
      if (e instanceof NeedsZone) setNeedZone({ files, label, zone: 54 });
      else flash((e as Error).message ?? String(e));
    } finally {
      setImportBusy(null);
    }
  }

  async function saveImport() {
    if (!pending) return;
    const todo = pending.layers.filter((l) => l.include && l.features.length);
    if (importEditable) {
      const items = todo.flatMap((l) => splitByKind({ ...l, name: l.name.trim() || "Imported layer" }));
      if (items.length) setToBuild({ file: pending.label, items, done: 0, at: 0 });
      return;
    }
    try {
      for (const [k, l] of todo.entries()) {
        const rows = l.features.map((f) => ({ props: Object.fromEntries(Object.entries(f.properties).filter(([, v]) => v !== undefined)), ewkt: geomToEwkt(f.geometry!) }));
        const tag = todo.length > 1 ? `${k + 1}/${todo.length}: ` : "";
        setImportBusy(`${tag}saving…`);
        await source.createRefLayer(
          { name: l.name.trim() || "Imported layer", colour: l.colour, source_file: pending.label, projection: l.projection },
          rows,
          (done) => setImportBusy(`${tag}${Math.round((done / rows.length) * 100)}%`),
        );
      }
      setPending(null);
      setSelected(null);
      await loadRefs();
      flash(todo.length === 1 ? `“${todo[0].name}” saved as a layer.` : `${todo.length} layers saved.`, true);
    } catch (e) {
      flash((e as Error).message ?? String(e));
    } finally {
      setImportBusy(null);
    }
  }

  /** Create the editable layer being checked, with its sites; then the next one, if the file had more. */
  async function buildFromFile(d: LayerDraft) {
    if (!toBuild) return;
    const item = toBuild.items[toBuild.at];
    const { draft, rows, skipped } = prepareImport(d, item.features, geomToEwkt);
    setImportBusy("Saving…");
    try {
      const made = await source.createLayerFromFile(draft, project, rows, (n) => setImportBusy(`Saving… ${Math.round((n / rows.length) * 100)}%`));
      setSiteLayers((ls) => [...ls, made]);
      setPref(made, { visible: true });
      await loadSites(made.id);
      const left = toBuild.at + 1 < toBuild.items.length;
      flash(`“${made.name}” made with ${rows.length.toLocaleString()} sites${skipped ? ` (${skipped} without a usable shape left out)` : ""}.${left ? " Next layer…" : ""}`, true);
      if (left) setToBuild({ ...toBuild, at: toBuild.at + 1, done: toBuild.done + 1 });
      else {
        setToBuild(null);
        setPending(null);
        setImportEditable(false);
        if (selected?.startsWith("ref:preview")) setSelected(null);
      }
    } catch (e) {
      flash((e as Error).message ?? String(e));
    } finally {
      setImportBusy(null);
    }
  }
  const skipBuild = () => {
    if (!toBuild) return;
    if (toBuild.at + 1 < toBuild.items.length) setToBuild({ ...toBuild, at: toBuild.at + 1 });
    else setToBuild(null);
  };

  /** Download a site layer: everything in it, not just what the legend shows. */
  async function exportLayer(l: SiteLayer, format: ExportFormat) {
    const sites = sitesBy[l.id] ?? [];
    const name = `${l.name.replace(/[^\w\-]+/g, "_").replace(/^_+|_+$/g, "") || "layer"}_${todayIso()}`;
    setExporting(l.id);
    try {
      const visits = format !== "csv" && hasVisits(l) ? await source.layerVisits(l.id) : [];
      if (format === "shp") download(`${name}.zip`, layerShapefileZip(l, sites, visits), "application/zip");
      else if (format === "geojson") download(`${name}.geojson`, layerGeoJson(l, sites, visits), "application/geo+json");
      else if (format === "kml") download(`${name}.kml`, layerKml(l, sites, visits, prefOf(l).colourBy), "application/vnd.google-earth.kml+xml");
      else if (format === "csv") download(`${name}.csv`, "\ufeff" + sitesCsvFull(l, sites), "text/csv");
      else download(`${name}_visits.csv`, "\ufeff" + visitsCsv(l, sites, visits), "text/csv");
    } catch (e) {
      flash((e as Error).message ?? String(e));
    } finally {
      setExporting(null);
    }
  }

  async function deleteRef(id: string) {
    const r = refs.find((x) => x.id === id);
    if (!r || !confirm(`Delete the layer “${r.name}” for everyone in your organisation?`)) return;
    try {
      await source.deleteRefLayer(id);
      setRefs((cur) => cur.filter((x) => x.id !== id));
      if (selected?.startsWith(`ref:${id}:`)) setSelected(null);
      flash("Layer deleted.", true);
    } catch (e) {
      flash((e as Error).message ?? String(e));
    }
  }

  // --- drawing and editing ---------------------------------------------------------

  const busyEditing = drawLayer != null || reshaping || form != null || pickTool != null;
  const pushDraft = (next: Shape | null) => {
    if (draft) setHistory((h) => [...h.slice(-49), draft]);
    setDraft(next);
  };
  const undo = () => {
    if (!history.length) return void (drawLayer && setDraft(null));
    setDraft(history[history.length - 1]);
    setHistory((h) => h.slice(0, -1));
    setSelVertex(null);
  };
  const stopEditing = () => {
    setSiteDrawFor(null);
    setSiteReshape(null);
    setPickTool(null);
    setCutFor(null);
    setDrawLayer(null);
    setReshaping(false);
    setDraft(null);
    setHistory([]);
    setSelVertex(null);
    setForm(null);
  };

  function lastUsed(): Partial<FormValues> {
    try { return JSON.parse(localStorage.getItem(LAST_KEY) || "{}"); } catch { return {}; }
  }

  function startDraw(layer: EditableLayer) {
    stopEditing();
    setMeasuring(false);
    setMpts([]);
    setSelected(null);
    setDrawLayer(layer);
  }

  function drawClick(pt: Pt) {
    if (!drawLayer) return;
    const ring = draft?.parts[0][0] ?? [];
    const prev = ring[ring.length - 1];
    if (prev && Math.abs(prev[0] - pt[0]) < 1e-9 && Math.abs(prev[1] - pt[1]) < 1e-9) return; // the 2nd tap of a double-tap
    if (drawLayer === "polygons" && ring.length >= 3 && Math.abs(ring[0][0] - pt[0]) < 1e-12 && Math.abs(ring[0][1] - pt[1]) < 1e-12) {
      return finishDraw(); // tapped (snapped onto) the first corner: close the area
    }
    const next = fromDrawing(drawLayer, [...ring, pt]);
    pushDraft(next);
    if (drawLayer === "points") finishDraw(next);
  }

  function finishDraw(shape = draft) {
    if (!drawLayer) return;
    if (!shape || !isValid(shape)) return flash(`An ${ONE[drawLayer]} needs at least ${minPoints(drawLayer)} points.`);
    if (cutFor) return void cutArea(shape);
    if (siteDrawFor) {
      // a new line or area site: its fields next
      setNewSite({ layer: siteDrawFor, geometry: toGeometry(shape) });
      setSiteDrawFor(null);
      setDrawLayer(null);
      setDraft(null);
      setHistory([]);
      setSelected(null);
      setPanel("details");
      setSheetOpen(true);
      return;
    }
    const last = lastUsed();
    const has = <T extends { id: string; active: boolean }>(xs: T[] | undefined, id?: string) => !!id && !!xs?.some((x) => x.id === id && x.active);
    setForm({
      mode: "new",
      layer: drawLayer,
      v: {
        // start from what was used last, if it is still on the lists
        job_id: has(domains?.jobs, last.job_id) ? last.job_id! : "",
        species_id: has(domains?.species, last.species_id) ? last.species_id! : "",
        method_id: has(domains?.methods, last.method_id) ? last.method_id! : "",
        when: toLocalInput(Date.now(), CONFIG.timeZone),
        notes: "",
      },
    });
    setDrawLayer(null);
    setPanel("details");
    setSheetOpen(true);
  }

  /** Put a saved record (re-read from the database) into the loaded set and select it. */
  async function refresh(layer: EditableLayer, id: string) {
    const f = await source.featureById(layer, id);
    const key = `${layer}:${id}`;
    setItems((cur) => {
      const rest = (cur ?? []).filter((i) => keyOf(i) !== key);
      return f ? [...rest, { layer, f }] : rest;
    });
    setSelected(f ? key : null);
  }

  async function saveForm() {
    if (!form) return;
    const t = fromLocalInput(form.v.when, CONFIG.timeZone);
    if (Number.isNaN(t)) return flash("Check the date and time.");
    const values = {
      job_id: form.v.job_id || null,
      species_id: form.v.species_id || null,
      method_id: form.v.method_id || null,
      treated_at: new Date(t).toISOString(),
      notes: form.v.notes.trim() || null,
    };
    setSaving(true);
    try {
      let id = form.id;
      if (form.mode === "new") {
        if (!draft || !isValid(draft)) throw new Error("The shape is missing; draw it again.");
        id = await source.createFeature(form.layer, { ...values, geom: toEwkt(draft) });
      } else {
        await source.updateFeature(form.layer, id!, values);
      }
      try {
        localStorage.setItem(LAST_KEY, JSON.stringify({ job_id: form.v.job_id, species_id: form.v.species_id, method_id: form.v.method_id }));
      } catch { /* private mode */ }
      await refresh(form.layer, id!);
      flash(form.mode === "new" ? `New ${ONE[form.layer]} saved.` : "Changes saved.", true);
      stopEditing();
    } catch (e: any) {
      flash(e.message ?? String(e));
    } finally {
      setSaving(false);
    }
  }

  function editDetails() {
    if (!sel || sel.layer === "tracks") return;
    const p = sel.f.properties;
    setForm({
      mode: "edit",
      layer: sel.layer,
      id: String(p.id),
      v: {
        job_id: String(p.job_id ?? ""),
        species_id: String(p.species_id ?? ""),
        method_id: String(p.method_id ?? ""),
        when: toLocalInput(Number(p.treatment_time ?? Date.now()), CONFIG.timeZone),
        notes: String(p.notes ?? ""),
      },
    });
  }

  function editShape() {
    if (!sel || sel.layer === "tracks" || !sel.f.geometry) return;
    setMeasuring(false);
    setDraft(fromGeometry(sel.f.geometry, sel.layer));
    setHistory([]);
    setSelVertex(null);
    setReshaping(true);
  }

  async function saveShape() {
    if (siteReshape && draft) {
      if (!isValid(draft)) return flash("The shape needs more points.");
      const { layer, site } = siteReshape;
      setSaving(true);
      try {
        await source.saveSite(layer.id, site.id, toGeometry(draft), null);
        await loadSites(layer.id);
        flash(`${siteLabel(layer, site)}: shape saved.`, true);
        stopEditing();
        setSelected(siteKey(site.id));
      } catch (e: any) {
        flash(e.message ?? String(e));
      } finally {
        setSaving(false);
      }
      return;
    }
    if (!sel || sel.layer === "tracks" || !draft) return;
    if (!isValid(draft)) return flash("The shape needs more points.");
    setSaving(true);
    try {
      await source.updateFeature(sel.layer, String(sel.f.properties.id), { geom: toEwkt(draft) });
      await refresh(sel.layer, String(sel.f.properties.id));
      flash("Shape saved.", true);
      stopEditing();
    } catch (e: any) {
      flash(e.message ?? String(e));
    } finally {
      setSaving(false);
    }
  }

  async function remove() {
    if (!sel || sel.layer === "tracks") return;
    if (!confirm(`Delete this ${ONE[sel.layer]}? It will no longer appear on the map or in reports.`)) return;
    const key = keyOf(sel);
    try {
      await source.deleteFeature(sel.layer, String(sel.f.properties.id));
      setItems((cur) => (cur ?? []).filter((i) => keyOf(i) !== key));
      setSelected(null);
      flash("Deleted.", true);
    } catch (e: any) {
      flash(e.message ?? String(e));
    }
  }

  // --- split a line / merge two lines or areas -------------------------------------

  function startCut() {
    if (!sel || sel.layer !== "polygons") return;
    setMeasuring(false);
    setMpts([]);
    setDraft(null);
    setHistory([]);
    setCutFor(keyOf(sel));
    setDrawLayer("lines");
  }

  async function cutArea(shape: Shape) {
    const area = cutFor ? byKey.get(cutFor) : null;
    if (!area) return stopEditing();
    const id = String(area.f.properties.id);
    setSaving(true);
    try {
      const made = await source.splitArea(id, geomToEwkt({ type: "LineString", coordinates: shape.parts[0][0] }));
      for (const n of made) await refresh("polygons", n);
      await refresh("polygons", id);
      flash(`Area split into ${made.length + 1} pieces. Each keeps the same job, species, method and time - select one to change it.`, true);
      stopEditing();
    } catch (e: any) {
      flash(e.message ?? String(e)); // keep the line so it can be fixed and finished again
    } finally {
      setSaving(false);
    }
  }

  async function splitAt(pt: Pt) {
    if (!sel || sel.layer !== "lines" || !sel.f.geometry) return;
    const parts = sel.f.geometry.type === "LineString" ? [sel.f.geometry.coordinates] : sel.f.geometry.type === "MultiLineString" ? sel.f.geometry.coordinates : [];
    const near = nearestOnLine(parts, pt);
    const mpp = view ? (156543.03 * Math.cos((pt[1] * Math.PI) / 180)) / 2 ** view.zoom : 1; // metres per screen pixel
    if (!near || near.distM > 25 * mpp) return flash("Tap on the line itself, where it should be cut.");
    const halves = splitLine(sel.f.geometry, near.pt);
    if (!halves) return flash("Tap nearer the middle of the line - there'd be nothing left on one side.");
    const p = sel.f.properties;
    const id = String(p.id);
    setSaving(true);
    try {
      await source.updateFeature("lines", id, { geom: toEwkt(fromGeometry(halves[0], "lines")) });
      const newId = await source.createFeature("lines", {
        geom: toEwkt(fromGeometry(halves[1], "lines")),
        job_id: (p.job_id as string) ?? null, species_id: (p.species_id as string) ?? null, method_id: (p.method_id as string) ?? null,
        treated_at: new Date(Number(p.treatment_time ?? Date.now())).toISOString(), notes: (p.notes as string) ?? null,
      });
      await refresh("lines", newId);
      await refresh("lines", id);
      flash("Line split in two. Both halves keep the same job, species, method and time.", true);
      stopEditing();
    } catch (e: any) {
      flash(e.message ?? String(e));
    } finally {
      setSaving(false);
    }
  }

  async function mergeWith(key: string | null) {
    if (!sel || !key || (sel.layer !== "lines" && sel.layer !== "polygons")) return;
    const other = byKey.get(key);
    if (!other || keyOf(other) === keyOf(sel)) return;
    if (other.layer !== sel.layer) return flash(`Choose another ${ONE[sel.layer]} - an ${ONE[sel.layer]} can only merge with an ${ONE[sel.layer]}.`);
    if (!confirm(`Merge these two ${ONE[sel.layer]}s into one? The selected one keeps its job, species, method and time.`)) return;
    const keep = String(sel.f.properties.id), gone = String(other.f.properties.id);
    setSaving(true);
    try {
      await source.mergeRecords(sel.layer, keep, gone);
      setItems((cur) => (cur ?? []).filter((i) => keyOf(i) !== key));
      await refresh(sel.layer, keep);
      flash(`Merged into one ${ONE[sel.layer]}.`, true);
      stopEditing();
    } catch (e: any) {
      flash(e.message ?? String(e));
    } finally {
      setSaving(false);
    }
  }

  // heat map: every filtered spray record, whatever layers are ticked
  const heat = useMemo(() => (heatOn ? { features: heatPoints(filtered), radius: heatRadius } : null), [heatOn, heatRadius, filtered]);

  // what taps and drags snap to: the records showing and the visible reference layers
  // (built only while drawing, reshaping or picking; the record being reshaped is left out)
  const snapIndex = useMemo(() => {
    if (!drawLayer && !reshaping && pickTool !== "split") return null;
    const idx = buildIndex(onMap.filter((i) => i.layer !== "tracks").map((i) => i.f.geometry));
    for (const r of refDraws) buildIndex(r.features.map((f) => f.geometry), idx);
    // and the sites showing (not the one being reshaped)
    for (const { sites } of siteShown) buildIndex(sites.filter((x) => x.id !== siteReshape?.site.id).map((x) => x.geometry), idx);
    return idx;
  }, [drawLayer, reshaping, pickTool, onMap, refDraws, siteShown, siteReshape]);

  function onHandle(e: HandleEvent) {
    if (!draft) return;
    if (e.phase === "down") {
      setHistory((h) => [...h.slice(-49), draft]);
      if (e.kind === "mid") {
        setDraft(insertVertex(draft, e.addr, e.pt));
        dragAddr.current = { ...e.addr, i: e.addr.i + 1 };
      } else {
        dragAddr.current = e.addr;
      }
    } else if (e.phase === "move" && dragAddr.current) {
      setDraft((d) => (d ? moveVertex(d, dragAddr.current!, e.pt) : d));
    } else if (e.phase === "up") {
      if (!e.moved && e.kind === "vertex") {
        setHistory((h) => h.slice(0, -1)); // a tap, not an edit
        const k = addrKey(e.addr);
        setSelVertex((cur) => (cur === k ? null : k));
      } else {
        setSelVertex(null);
      }
      dragAddr.current = null;
    }
  }

  function deletePoint() {
    if (!draft || !selVertex) return;
    const next = deleteVertex(draft, parseAddr(selVertex));
    if (!next) return flash(`A ${ONE[draft.layer]} can't have fewer than ${minPoints(draft.layer)} points.`);
    pushDraft(next);
    setSelVertex(null);
  }

  // Keyboard: Esc cancels, Enter finishes drawing, Delete removes the chosen point
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT")) return;
      if (e.key === "Escape") {
        if (drawLayer || reshaping || pickTool) stopEditing();
        else if (measuring) { setMeasuring(false); setMpts([]); }
      } else if (e.key === "Enter" && drawLayer) finishDraw();
      else if ((e.key === "Delete" || e.key === "Backspace") && reshaping && selVertex) deletePoint();
      else if (e.key === "z" && (e.ctrlKey || e.metaKey) && (drawLayer || reshaping)) { e.preventDefault(); undo(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const draftSize = draft && draft.layer !== "points" ? measure(draft.parts[0][0]) : null;

  const head = (key: SortKey, label: string) => (
    <th onClick={() => setSort((s) => ({ key, asc: s.key === key ? !s.asc : key !== "time" }))} className="sortable">
      {label}<span className="sort">{sort.key === key ? (sort.asc ? "▲" : "▼") : ""}</span>
    </th>
  );
  const fileBase = loaded ? `ecosync_${loaded.from}_to_${loaded.to}` : "ecosync";

  // A PDF map of exactly what's on screen: this view, these layers and filters
  const [pdfBusy, setPdfBusy] = useState(false);
  const [printMenu, setPrintMenu] = useState(false);
  const [pdfTitle, setPdfTitle] = useState<string | null>(null); // null = the suggested title
  const [pdfRef, setPdfRef] = useState(""); // map reference; empty = the job numbers
  const [pdfDate, setPdfDate] = useState(""); // compiled date (yyyy-mm-dd); empty = today
  const [pdfDraft, setPdfDraft] = useState(false); // drafts aren't numbered or registered

  // Job numbers on screen, and a title that doesn't depend on the species (they change day to day)
  const pdfJobs = useMemo(() => [...new Set(shown.map((i) => jobOf(i)).filter((j) => j !== "(no job)"))].sort(), [shown]);
  // most records first: a map mixing jobs takes the main job's project number
  const jobsByCount = useMemo(() => {
    const n = new Map<string, number>();
    for (const i of shown) { const j = jobOf(i); if (j !== "(no job)") n.set(j, (n.get(j) ?? 0) + 1); }
    return [...n.entries()].sort((a, b) => b[1] - a[1]).map(([j]) => j);
  }, [shown]);
  const jobRow = (j: string) => lookups?.jobs.find((x) => x.job_number.toLowerCase() === j.toLowerCase());
  const suggestedTitle = pdfJobs.length === 1
    ? [pdfJobs[0], jobRow(pdfJobs[0])?.property_address].filter(Boolean).join(" · ")
    : pdfJobs.length ? pdfJobs.slice(0, 3).join(", ") + (pdfJobs.length > 3 ? ` + ${pdfJobs.length - 3} more` : "") : "EcoSync map";
  // what's on screen, for printing: the records, and the words around them
  const printData = (): PrintData => ({
    items: shown, targets, colours, basemap,
    refs: refs.filter((r) => r.visible && r.features && showsLayer(r.project_id)).map((r) => ({ name: r.name, colour: r.colour, features: r.features! })),
    // site layers showing, as on screen (legend groups turned off are left out)
    sites: siteShown.filter((x) => x.sites.length).map(({ layer, sites }) => printSites(layer, sites, prefOf(layer).colourBy, !!prefOf(layer).labels)),
  });
  const printTexts = (): PrintTexts => {
    const dates = loaded ? (loaded.from === loaded.to ? shortDate(loaded.from) : `${shortDate(loaded.from)} – ${shortDate(loaded.to)}`) : "";
    return {
      title: (pdfTitle ?? suggestedTitle).trim() || suggestedTitle,
      subtitle: [org?.name, dates].filter(Boolean).join(" · "),
      orgLogoUrl: org?.logoUrl ?? null,
      orgName: org?.name ?? "",
      disclaimer: org?.disclaimer ?? null,
      ref: pdfRef.trim() || null,
      compiled: pdfDate || null,
      jobs: pdfJobs.map((j) => [j, jobRow(j)?.property_address].filter(Boolean).join(" · ")),
      mainJobs: jobsByCount,
    };
  };
  const viewBounds = (): Bounds => {
    const b = mapRef.current!.getBounds();
    return [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()];
  };
  const [designer, setDesigner] = useState<{ data: PrintData; texts: PrintTexts; bounds: Bounds } | null>(null);

  async function pdfMap(paper: PaperSize) {
    const map = mapRef.current;
    if (!map) return;
    setPrintMenu(false);
    setPdfBusy(true);
    try {
      const texts = printTexts();
      const numberer = "issueMapRef" in source ? (source as unknown as PlatformSource) : null;
      let issued: { id: string | null; ref: string } | null = null;
      const ref = await downloadMapPdf({
        paper, bounds: viewBounds(), ...printData(), ...texts,
        getRef: pdfDraft ? async () => "DRAFT"
          : numberer ? async () => (issued = await numberer.issueMap({ jobs: jobsByCount, title: texts.title, paper: `${paper} landscape`, compiled: pdfDate || todayIso(), typedRef: pdfRef.trim() || null })).ref
          : undefined,
        // keep a copy with the register entry (in the background: the download doesn't wait)
        onBytes: (b) => { if (numberer && issued?.id) numberer.uploadMapPdf(issued.id, b).catch((e) => flash(`The PDF was saved, but its copy for the register wasn't: ${e.message ?? e}`)); },
      });
      flash(pdfDraft ? "Draft PDF saved - not numbered or registered." : numberer ? `PDF saved as ${ref}. It's in the map register on the Client maps page.` : "PDF saved.", true);
    } catch (e: any) {
      flash(`PDF map: ${e.message ?? e}`);
    } finally {
      setPdfBusy(false);
    }
  }
  const tabBtn = (t: PanelTab, icon: IconName, label: string, badge?: number) => (
    <button className={panel === t ? "on" : ""} onClick={() => { setPanel(t); setSheetOpen(true); }}>
      <Icon name={icon} size={17} />{label}{badge ? <span className="badge">{badge}</span> : null}
    </button>
  );

  return (
    <div className={`ws ${tableOpen && items ? "with-table" : ""}`}>
      <aside className={`ws-panel ${sheetOpen ? "open" : ""}`}>
        <button className="sheet-handle" onClick={() => setSheetOpen(!sheetOpen)} aria-label={sheetOpen ? "Close panel" : "Open panel"}><span /></button>
        {(projects.length > 0 || canEdit) && (
          <div className="project-bar">
            <select value={blank ? "none" : project ?? "all"} onChange={(e) => chooseProject(e.target.value)} aria-label="Project" title="Show one project's records and layers">
              <option value="none">No project (blank map)</option>
              <option value="all">All work</option>
              {projects.filter((x) => x.active || x.id === project).map((x) => <option key={x.id} value={x.id}>{projectTitle(x)}</option>)}
            </select>
            {canEdit && <button type="button" className="icon-btn" onClick={() => { setNewProject(newProject ? null : { no: "", name: "", busy: false }); setPanel("layers"); setSheetOpen(true); }} title="New project" aria-label="New project"><Icon name="plus" size={16} /></button>}
          </div>
        )}
        <form className="ws-search" onSubmit={search}>
          <Icon name="search" size={16} />
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search job, or lat, lon" list="ws-jobs" enterKeyHint="search" />
          <datalist id="ws-jobs">{fac.jobs.map(([j]) => <option key={j} value={j} />)}</datalist>
          {query && <button type="button" className="icon-btn sm" onClick={() => setQuery("")} aria-label="Clear search"><Icon name="close" size={14} /></button>}
        </form>
        <nav className="ptabs">
          {tabBtn("layers", "layers", "Layers")}
          {tabBtn("filters", "filter", "Filters", nFilters)}
          {tabBtn("details", "info", "Details")}
          {canEdit && tabBtn("edit", "edit", "Edit")}
          {siteLayers.length > 0 && tabBtn("field", "compass", "Field", (sync?.waiting.length ?? 0) + (sync?.failed.length ?? 0))}
        </nav>

        <div className="pbody">
          {panel === "field" && (
            <FieldPanel
              layers={viewLayers.filter((l) => showsLayer(l.project_id) && prefOf(l).visible)}
              sitesBy={Object.fromEntries(siteShown.map((x) => [x.layer.id, x.sites]))}
              colourOf={(l, st) => siteColour(l, st, prefOf(l).colourBy)}
              fix={fix}
              gpsError={gpsError}
              follow={follow}
              onFollow={setFollow}
              canEdit={canEditSites}
              onPick={(_l, st) => pick(siteKey(st.id), true)}
              onAddHere={addHere}
              sync={sync}
              onSendNow={() => source instanceof FieldSource && void source.flush()}
              onRetry={() => source instanceof FieldSource && void source.retryFailed()}
              onDiscard={(op) => { if (source instanceof FieldSource && confirm("Throw this change away? It won't be saved.")) void source.discard(op.seq!); }}
            />
          )}
          {panel === "edit" && canEdit && (
            <>
              <section className="pcard">
                <h3><Icon name="plus" size={15} />Add to the map</h3>
                <div className="draw-grid">
                  {(["points", "lines", "polygons"] as EditableLayer[]).map((l) => (
                    <button key={l} className={`draw-btn ${drawLayer === l && !cutFor ? "on" : ""}`} disabled={reshaping || !!form}
                      onClick={() => { if (drawLayer === l) stopEditing(); else { startDraw(l); setSheetOpen(false); } }}>
                      <Icon name={l === "points" ? "addPoint" : l === "lines" ? "addLine" : "addArea"} size={20} />
                      {l === "points" ? "Point" : l === "lines" ? "Line" : "Area"}
                    </button>
                  ))}
                </div>
                <p className="muted small">Tap the map to place it. Lines and areas: tap each corner, double-tap (or Finish) to end.</p>
                <label className="toggle-row">
                  <input type="checkbox" checked={snapping} onChange={toggleSnap} />
                  <Icon name="magnet" size={15} />
                  <span className="lname">Snap to corners and edges</span>
                </label>
              </section>
              <section className="pcard">
                <h3><Icon name="upload" size={15} />Import a file</h3>
                <button className="ghost wide" disabled={busyEditing || !!importBusy} onClick={() => fileInput.current?.click()}>
                  <Icon name="upload" size={15} />{importBusy ? "Reading…" : "Choose files"}
                </button>
                <p className="muted small">Shapefile (.zip or its parts), KML/KMZ, GeoJSON, GPX or CSV - shown as a reference layer under Layers.</p>
              </section>
              <section className="pcard">
                <h3><Icon name="shape" size={15} />Change a record</h3>
                <p className="muted small">Pick it on the map. Its <b>Details</b> tab has Change, Shape, Split, Merge and Delete.</p>
              </section>
            </>
          )}
          {panel === "layers" && (
            <>
              {newProject && (
                <form className="pcard project-new" onSubmit={(e) => { e.preventDefault(); addProject(); }}>
                  <h3><Icon name="plus" size={15} />New project</h3>
                  <div className="row">
                    <input value={newProject.no} onChange={(e) => setNewProject({ ...newProject, no: e.target.value })} placeholder="2026-008" aria-label="Project number" />
                    <input value={newProject.name} onChange={(e) => setNewProject({ ...newProject, name: e.target.value })} placeholder="Name" aria-label="Project name" />
                  </div>
                  <p className="muted small">Jobs join a project through their project number on the Jobs page; their EcoSyncField records then show in it (and still under All work).</p>
                  <div className="btn-row">
                    <button type="submit" className="primary" disabled={newProject.busy}>{newProject.busy ? <><span className="spinner" />Saving…</> : <><Icon name="check" size={15} />Create</>}</button>
                    <button type="button" className="ghost" onClick={() => setNewProject(null)}><Icon name="close" size={15} />Cancel</button>
                  </div>
                </form>
              )}
              {blank && (
                <p className="muted small project-note">
                  <b>Blank map.</b> Only layers that aren't in a project show here (such as a file you import now). Pick a project or All work above to see work.
                </p>
              )}
              {proj && (() => {
                const js = [...jobProj.entries()].filter(([, v]) => v === proj.project_no).map(([k]) => k).sort();
                const nl = siteLayers.filter((l) => l.project_id === proj.id).length;
                return (
                  <p className="muted small project-note">
                    <b>{projectTitle(proj)}</b>
                    {js.length ? <> · jobs {js.join(", ")}</> : " · no jobs"}
                    {nl ? ` · ${nl} site layer${nl === 1 ? "" : "s"}` : ""}.{" "}
                    <button className="link small" onClick={() => chooseProject("all")}>Show all work</button>
                  </p>
                );
              })()}
              {needZone && (
                <ZoneCard
                  file={needZone.label}
                  zone={needZone.zone}
                  onZone={(zone) => setNeedZone({ ...needZone, zone })}
                  onRead={() => readChosen(needZone.files, needZone.label, needZone.zone)}
                  onCancel={() => setNeedZone(null)}
                />
              )}
              {pending && (
                <ImportCard
                  fileLabel={pending.label}
                  layers={pending.layers}
                  busy={importBusy}
                  onChange={(i, v) => setPending({ ...pending, layers: pending.layers.map((l, k) => (k === i ? { ...l, ...v } : l)) })}
                  onSave={saveImport}
                  onCancel={() => { setPending(null); setImportEditable(false); if (selected?.startsWith("ref:preview")) setSelected(null); }}
                  editable={{ on: importEditable, allowed: role === "owner" && !limited, project: proj ? projectTitle(proj) : null, onChange: setImportEditable }}
                />
              )}
              {projHasJobs && <section className="pcard">
                <h3><Icon name="calendar" size={15} />Dates</h3>
                <div className="date-row">
                  <label><span>From</span><input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
                  <label><span>To</span><input type="date" value={to} onChange={(e) => setTo(e.target.value)} /></label>
                </div>
                <div className="chips">
                  {QUICK.map(([label, d]) => <button key={label} className="chip" onClick={() => quick(d)} disabled={busy}>{label}</button>)}
                </div>
                <button className="primary wide" onClick={() => load()} disabled={busy}>
                  {busy ? <><span className="spinner" />Loading…</> : <><Icon name="refresh" size={16} />Load records</>}
                </button>
                {loaded && items && <p className="muted">{shortDate(loaded.from)} – {shortDate(loaded.to)} · {(items.length + svItems.length).toLocaleString()} records</p>}
              </section>}

              <section className="pcard">
                <h3><Icon name="layers" size={15} />Layers</h3>
                <ul className="layer-list">
                  {projHasJobs && LAYERS.map((l) => (
                    <li key={l}>
                      <label className="toggle-row">
                        <input type="checkbox" checked={visible[l]} onChange={(e) => setVisible({ ...visible, [l]: e.target.checked })} />
                        <span className={`lsym ${LAYER_ICON[l]}`} />
                        <span className="lname">{LAYER_NAMES[l]}</span>
                        <span className="count">{counts[l].toLocaleString()}</span>
                      </label>
                    </li>
                  ))}
                  {svItems.length > 0 && (
                    <li>
                      <label className="toggle-row">
                        <input type="checkbox" checked={showSurveys} onChange={(e) => setShowSurveys(e.target.checked)} />
                        <span className="lsym survey" />
                        <span className="lname">Survey records</span>
                        <span className="count">{svShown.length.toLocaleString()}</span>
                      </label>
                      {showSurveys && svLegend.length > 0 && (
                        <ul className="legend sv-legend">
                          {svLegend.map(([name, n]) => <li key={name}><span className="lname">{name}</span><span className="count">{n.toLocaleString()}</span></li>)}
                        </ul>
                      )}
                    </li>
                  )}
                  {viewLayers.filter((l) => showsLayer(l.project_id)).map((l) => {
                    const pr = prefOf(l);
                    return (
                      <SiteLayerEntry
                        key={l.id}
                        layer={l}
                        sites={sitesBy[l.id] ?? null}
                        shown={siteShown.find((x) => x.layer.id === l.id)?.sites.length ?? 0}
                        visible={pr.visible}
                        colourBy={pr.colourBy}
                        filter={pr.filter}
                        shapeBy={l.style?.shape_by ?? null}
                        shapeFilter={pr.shapeFilter ?? []}
                        onShapeFilter={(f) => setPref(l, { shapeFilter: f })}
                        canEdit={canEditSites}
                        adding={addingTo === l.id || siteDrawFor?.id === l.id}
                        sym={pr.sym ?? null}
                        onSym={(v) => setPref(l, { sym: v })}
                        onSaveSymbols={role === "owner" && !limited ? () => saveSymbols(l) : undefined}
                        savingSymbols={savingSym}
                        onVisible={(v) => setPref(l, { visible: v })}
                        onColourBy={(k) => setPref(l, { colourBy: k, filter: [] })}
                        labels={!!pr.labels}
                        onLabels={(v) => setPref(l, { labels: v })}
                        onFilter={(f) => setPref(l, { filter: f })}
                        onAdd={() => {
                          if (l.geometry_type !== "point") {
                            if (siteDrawFor?.id === l.id) return stopEditing();
                            startDraw(l.geometry_type === "line" ? "lines" : "polygons");
                            setSiteDrawFor(l);
                            setNewSite(null);
                            setSheetOpen(false);
                            return;
                          }
                          setAddingTo(addingTo === l.id ? null : l.id); setMovingSite(null); if (addingTo !== l.id) { setSheetOpen(false); flash(`Tap the map where the new site is.`, true); }
                        }}
                        onFind={(q) => findSite(l, q)}
                        onDownload={(f) => exportLayer(l, f)}
                        onSummary={() => setSummaryFor(l)}
                        downloading={exporting === l.id}
                      />
                    );
                  })}
                </ul>
                <div className="heat-row">
                  <label className="toggle-row">
                    <input type="checkbox" checked={heatOn} onChange={(e) => setHeatOn(e.target.checked)} />
                    <span className="lsym heat" />
                    <span className="lname">Heat map</span>
                    <span className="count">{heatOn ? `${heat?.features.length.toLocaleString() ?? 0}` : ""}</span>
                  </label>
                  {heatOn && (
                    <div className="heat-opts">
                      <label>Spread <input type="range" min={6} max={60} value={heatRadius} onChange={(e) => setHeatRadius(Number(e.target.value))} /></label>
                      <div className="heat-ramp"><span>fewer</span><i /><span>more</span></div>
                      <p className="muted small">Follows your filters. Areas and lines count for more the bigger they are. Untick Points to see only the heat.</p>
                    </div>
                  )}
                </div>
                {legend.length > 0 && (
                  <ul className="legend">
                    {legend.map(([k, l]) => (
                      <li key={k}><span className="swatch" style={{ background: colours.get(k) }} /><span className="lname">{l.species}<em>{l.method}</em></span><span className="count">{l.n.toLocaleString()}</span></li>
                    ))}
                  </ul>
                )}
              </section>

              <RefLayerList
                layers={refs.filter((r) => showsLayer(r.project_id)).map((r) => ({ id: r.id, name: r.name, colour: r.colour, count: r.feature_count, visible: r.visible, loading: r.visible && !r.features }))}
                canEdit={canEdit}
                onToggle={(id, visible) => setRefs((cur) => cur.map((c) => (c.id === id ? { ...c, visible } : c)))}
                onZoom={(id) => zoomTo(bounds(refs.find((r) => r.id === id)?.features ?? []))}
                onDelete={deleteRef}
              />

              <section className="pcard">
                <h3><Icon name="map" size={15} />Basemap</h3>
                <div className="seg small">
                  <button className={basemap === "imagery" ? "on" : ""} onClick={() => setBasemap("imagery")}>Imagery</button>
                  <button className={basemap === "streets" ? "on" : ""} onClick={() => setBasemap("streets")}>Streets</button>
                </div>
              </section>
            </>
          )}

          {panel === "filters" && (
            <>
              {!items && <p className="empty">Load some dates first; the jobs, species and methods in them appear here.</p>}
              {items && nFilters > 0 && (
                <button className="ghost wide" onClick={() => { setFilters(NO_FILTERS); setSvFilters(NO_SURVEY_FILTERS); }}><Icon name="close" size={14} />Clear {nFilters} filter{nFilters === 1 ? "" : "s"}</button>
              )}
              <FacetBox title="Job" facet={fac.jobs} picked={filters.jobs} onChange={(jobs) => setFilters({ ...filters, jobs })} />
              <FacetBox title="Species" facet={fac.species} picked={filters.species} onChange={(species) => setFilters({ ...filters, species })} />
              <FacetBox title="Method" facet={fac.methods} picked={filters.methods} onChange={(methods) => setFilters({ ...filters, methods })} />
              <FacetBox title="Survey" facet={svFac.surveys} picked={svFilters.surveys}
                onChange={(surveys) => setSvFilters({ surveys, activities: svFilters.activities.filter((a) => svItems.some((f) => svActivity(f) === a && (!surveys.length || surveys.includes(svSurvey(f))))) })} />
              <FacetBox title="Activity" facet={svFac.activities} picked={svFilters.activities} onChange={(activities) => setSvFilters({ ...svFilters, activities })} />
              {filters.methods.length > 0 && svItems.length > 0 && <p className="muted small">A method is picked, so only treatments show. Clear Method to see survey records.</p>}
            </>
          )}

          {panel === "details" && (
            <>
              {form && (
                <EditForm
                  title={form.mode === "new" ? `New ${ONE[form.layer]}` : `Edit ${ONE[form.layer]}`}
                  layer={form.layer}
                  values={form.v}
                  domains={domains}
                  saving={saving}
                  onChange={(v) => setForm({ ...form, v })}
                  onSave={saveForm}
                  onCancel={stopEditing}
                />
              )}
              {!form && refSel && (
                <RefDetails layerName={refSel.name} colour={refSel.colour} feature={refSel.feature}
                  onZoom={() => zoomTo(bounds([refSel.feature]))} onClear={() => setSelected(null)} />
              )}
              {!form && svSel && <SurveyDetails f={svSel} onZoom={() => zoomTo(bounds([svSel]))} onClear={() => setSelected(null)} />}
              {!form && newSite && (
                <SiteForm
                  layer={newSite.layer}
                  title={`New site – ${newSite.layer.name}`}
                  values={{}}
                  location={`${siteWhere(newSite.geometry)}${newSite.acc != null ? ` (GPS ±${Math.round(newSite.acc)} m)` : ""}`}
                  saving={siteSaving}
                  onSave={saveNewSite}
                  onCancel={() => setNewSite(null)}
                />
              )}
              {!form && !newSite && siteSel && (
                <SiteCard
                  layer={siteSel.layer}
                  site={siteSel.site}
                  source={source}
                  products={products}
                  canEdit={canEditSites}
                  moving={movingSite === siteSel.site.id || siteReshape?.site.id === siteSel.site.id}
                  onChanged={() => loadSites(siteSel.layer.id)}
                  onZoom={() => siteSel.site.geometry && zoomTo(bounds([siteFeature(siteSel.site)]))}
                  onMove={() => {
                    const { layer, site } = siteSel;
                    if (layer.geometry_type !== "point") {
                      if (siteReshape) return stopEditing();
                      if (!site.geometry) return;
                      stopEditing();
                      setMeasuring(false);
                      setDraft(fromGeometry(site.geometry, layer.geometry_type === "line" ? "lines" : "polygons"));
                      setReshaping(true);
                      setSiteReshape({ layer, site });
                      setSheetOpen(false);
                      return;
                    }
                    setMovingSite(movingSite ? null : site.id); setAddingTo(null); if (!movingSite) setSheetOpen(false);
                  }}
                  onClose={() => { setSelected(null); setMovingSite(null); }}
                  onToast={flash}
                />
              )}
              {form || refSel || svSel || newSite || siteSel ? null : selRow ? (
                <section className="pcard selected">
                  <h3><Icon name="pointer" size={15} />Selected {LAYER_NAMES[selRow.layer].toLowerCase().replace(/s$/, "")}</h3>
                  <dl className="kv">
                    <dt>Job</dt><dd>{selRow.job}</dd>
                    {selRow.layer !== "tracks" && <><dt>Species</dt><dd><span className="swatch" style={{ background: colours.get(colourKey(selRow.species, selRow.method)) }} />{selRow.species}</dd><dt>Method</dt><dd>{selRow.method}</dd></>}
                    <dt>{selRow.layer === "tracks" ? "Started" : "Time"}</dt><dd>{when(selRow.time)}</dd>
                    {selRow.accuracy != null && <><dt>Accuracy</dt><dd>{selRow.accuracy.toFixed(2)} m</dd></>}
                    {selRow.size != null && <><dt>{selRow.layer === "polygons" ? "Area" : "Length"}</dt><dd>{sizeText(selRow.layer, selRow.size)}</dd></>}
                  </dl>
                  {sel?.f.properties.notes ? <p className="notes">{String(sel.f.properties.notes)}</p> : null}
                  <div className="btn-row">
                    <button className="ghost" onClick={() => pick(selected, true)}><Icon name="extent" size={15} />Zoom to</button>
                    <button className="ghost" onClick={() => setSelected(null)} disabled={reshaping}><Icon name="close" size={15} />Clear</button>
                  </div>
                  {canEdit && selRow.layer !== "tracks" && !reshaping && (
                    <div className="btn-row edit-row">
                      <button className="ghost" onClick={editDetails}><Icon name="edit" size={15} />Details</button>
                      <button className="ghost" onClick={editShape}><Icon name="shape" size={15} />Shape</button>
                      <button className="ghost danger" onClick={remove}><Icon name="trash" size={15} />Delete</button>
                    </div>
                  )}
                  {canEdit && (selRow.layer === "lines" || selRow.layer === "polygons") && !reshaping && (
                    <div className="btn-row edit-row">
                      <button className="ghost" onClick={() => (selRow.layer === "lines" ? (setPickTool("split"), setMeasuring(false)) : startCut())}><Icon name="scissors" size={15} />Split</button>
                      <button className="ghost" onClick={() => { setPickTool("merge"); setMeasuring(false); }}><Icon name="merge" size={15} />Merge</button>
                    </div>
                  )}
                  {sel?.f.properties.edited_at ? <p className="muted small">Edited here · the ArcGIS import no longer changes it</p> : null}
                </section>
              ) : (
                <p className="empty">{items ? "Tap a record on the map or in the table to see its details." : "Load some dates to start."}</p>
              )}
              {items && (
                <section className="pcard">
                  <h3><Icon name="info" size={15} />Showing</h3>
                  <div className="stats">
                    <div><b>{tot.points.toLocaleString()}</b><span>points</span></div>
                    <div><b>{fmtArea(tot.areaM2)}</b><span>{tot.areas} area{tot.areas === 1 ? "" : "s"}</span></div>
                    <div><b>{fmtLength(tot.lengthM)}</b><span>{tot.lines} line{tot.lines === 1 ? "" : "s"}</span></div>
                    <div><b>{fmtLength(tot.trackM)}</b><span>{tot.tracks} track run{tot.tracks === 1 ? "" : "s"}</span></div>
                    {svItems.length > 0 && <div><b>{(showSurveys ? svShown.length : 0).toLocaleString()}</b><span>survey record{svShown.length === 1 ? "" : "s"}</span></div>}
                  </div>
                </section>
              )}
            </>
          )}
        </div>
      </aside>

      <div className="ws-stage">
        <WorkspaceMap
          items={onMap}
          surveys={svDraw}
          sites={siteDraw}
          showSurveys={showSurveys}
          colours={colours}
          targets={targets}
          visible={visible}
          basemap={basemap}
          selected={selected}
          onSelect={(k) => { if (pickTool === "merge") mergeWith(k); else if (!busyEditing) pick(k); }}
          measuring={measuring}
          measureCoords={mpts}
          onMeasureClick={(pt) => setMpts((c) => [...c, pt])}
          drawing={drawLayer != null}
          onDrawClick={drawClick}
          onDrawFinish={() => finishDraw()}
          draft={draft}
          editing={reshaping}
          onHandle={onHandle}
          selectedVertex={selVertex}
          refs={refDraws}
          snapIndex={snapIndex}
          snapping={snapping}
          picking={pickTool === "split" || !!addingTo || !!movingSite}
          onPickPoint={(pt) => (addingTo || movingSite ? placeSite(pt) : splitAt(pt))}
          heat={heat}
          fit={fit}
          onMap={(mp) => (mapRef.current = mp)}
          onPointer={setPointer}
          onView={setView}
        />

        <div className="toolbar" role="toolbar" aria-label="Map tools">
          <ToolBtn icon="pointer" label="Select" on={!measuring && !drawLayer && !reshaping} disabled={busyEditing} onClick={() => { setMeasuring(false); setMpts([]); }} />
          <ToolBtn icon="ruler" label="Measure" on={measuring} disabled={busyEditing} onClick={() => { setMeasuring(!measuring); setMpts([]); }} />
          {siteLayers.length > 0 && <ToolBtn icon="compass" label="Field" on={panel === "field" && sheetOpen} onClick={() => { setPanel("field"); setSheetOpen(true); }} />}
          {canEdit && (
            <>
              <ToolBtn icon="edit" label="Edit" on={!!drawLayer} onClick={() => { setPanel("edit"); setSheetOpen(true); }} />
              <input ref={fileInput} type="file" multiple accept={ACCEPT} hidden onChange={(e) => chooseFiles(e.target.files)} />
            </>
          )}
          {onShare && (
            <ToolBtn icon="share" label="Share" disabled={busyEditing} onClick={() => onShare({
              jobs: filters.jobs.length ? filters.jobs : [...new Set(filtered.map((i) => jobOf(i)).filter(Boolean))],
              from: loaded?.from ?? null,
              to: loaded?.to ?? null,
            })} />
          )}
          <div className="tb-menu">
            <ToolBtn icon="printer" label="Print" on={printMenu || pdfBusy} disabled={pdfBusy} onClick={() => { setPrintMenu(!printMenu); setMenu(false); }} />
            {printMenu && (
              <div className="popover">
                <p>A PDF map of this view: what's showing, with legend, scale bar and summary</p>
                <label className="pop-field">Title
                  <input value={pdfTitle ?? suggestedTitle} maxLength={90} onChange={(e) => setPdfTitle(e.target.value)} onKeyDown={(e) => e.key === "Enter" && pdfMap("A4")} />
                </label>
                {pdfTitle !== null && pdfTitle !== suggestedTitle && <button className="link pop-reset" onClick={() => setPdfTitle(null)}>Use the suggested title</button>}
                <div className="pop-pair">
                  <label className="pop-field">Map reference
                    <input value={pdfDraft ? "DRAFT" : pdfRef} disabled={pdfDraft} maxLength={40} placeholder="Next number" title="Leave empty for the next number, e.g. 2026-004-M03" onChange={(e) => setPdfRef(e.target.value)} />
                  </label>
                  <label className="pop-field">Compiled
                    <input type="date" value={pdfDate || todayIso()} onChange={(e) => setPdfDate(e.target.value)} />
                  </label>
                </div>
                <label className="pop-check"><input type="checkbox" checked={pdfDraft} onChange={(e) => setPdfDraft(e.target.checked)} />Draft - don't number it</label>
                <button onClick={() => pdfMap("A4")}>A4 <span>landscape</span></button>
                <button onClick={() => pdfMap("A3")}>A3 <span>landscape</span></button>
                <p className="pop-sep">Your own page: any size, drag things where you want them</p>
                <button onClick={() => { if (!mapRef.current) return; setPrintMenu(false); setDesigner({ data: printData(), texts: printTexts(), bounds: viewBounds() }); }}>Layout designer <span>A4 – A2</span></button>
              </div>
            )}
          </div>
          <span className="tb-sep" />
          <ToolBtn icon="table" label="Table" on={tableOpen} disabled={!items} onClick={() => setTableOpen(!tableOpen)} />
          <div className="tb-menu">
            <ToolBtn icon="download" label="Download" on={menu} disabled={!items || shown.length === 0} onClick={() => { setMenu(!menu); setPrintMenu(false); }} />
            {menu && (
              <div className="popover" onMouseLeave={() => setMenu(false)}>
                <p>Download the {shown.length.toLocaleString()} records showing</p>
                <button onClick={() => { download(`${fileBase}.csv`, toCsv(shown, targets, CONFIG.timeZone), "text/csv"); setMenu(false); }}>CSV <span>spreadsheet</span></button>
                <button onClick={() => { download(`${fileBase}.geojson`, toGeoJson(shown, targets, CONFIG.timeZone), "application/geo+json"); setMenu(false); }}>GeoJSON <span>QGIS, RustGIS, ArcGIS</span></button>
                <button onClick={() => { download(`${fileBase}_shapefile.zip`, toShapefileZip(shown, targets, CONFIG.timeZone, fileBase), "application/zip"); setMenu(false); }}>Shapefile <span>ArcGIS, QGIS (.zip, one per points / lines / areas / tracks)</span></button>
                <button onClick={() => { download(`${fileBase}.kml`, toKml(shown, targets, CONFIG.timeZone, fileBase, (it) => (it.layer === "tracks" ? "#00E5FF" : colours.get(colourKey(speciesOf(it.f.properties), methodOf(it.f.properties, targets))) ?? "#9E9E9E")), "application/vnd.google-earth.kml+xml"); setMenu(false); }}>KML <span>Google Earth, coloured as on the map</span></button>
              </div>
            )}
          </div>
        </div>

        <div className="navctl">
          <button onClick={() => mapRef.current?.zoomIn()} title="Zoom in" aria-label="Zoom in"><Icon name="plus" /></button>
          <button onClick={() => mapRef.current?.zoomOut()} title="Zoom out" aria-label="Zoom out"><Icon name="minus" /></button>
          <button onClick={() => zoomTo(bounds(shown.map((i) => i.f)))} disabled={!shown.length} title="Zoom to what's showing" aria-label="Zoom to what's showing"><Icon name="extent" /></button>
          <button onClick={locate} title="Where am I" aria-label="Where am I"><Icon name="locate" /></button>
        </div>

        {pdfBusy && <div className="float-card loading"><span className="spinner" />Drawing the PDF map…</div>}
        {designer && (
          <LayoutDesigner
            data={designer.data}
            texts={designer.texts}
            startBounds={designer.bounds}
            source={"mapLayouts" in source ? (source as unknown as PlatformSource) : null}
            canSave={canEdit}
            onClose={() => setDesigner(null)}
          />
        )}

        {measuring && (
          <div className="float-card measure-card">
            <Icon name="ruler" size={16} />
            {mpts.length < 2
              ? <span>Tap the map to measure</span>
              : <span><b>{fmtLength(m.lengthM)}</b>{m.areaM2 != null && <> · <b>{fmtArea(m.areaM2)}</b></>}</span>}
            <button className="icon-btn sm" disabled={!mpts.length} onClick={() => setMpts(mpts.slice(0, -1))} title="Undo last point" aria-label="Undo last point"><Icon name="undo" size={15} /></button>
            <button className="icon-btn sm" onClick={() => { setMeasuring(false); setMpts([]); }} title="Finish" aria-label="Finish measuring"><Icon name="check" size={15} /></button>
          </div>
        )}

        {drawLayer && (
          <div className="float-card edit-card">
            <Icon name={cutFor ? "scissors" : drawLayer === "points" ? "addPoint" : drawLayer === "lines" ? "addLine" : "addArea"} size={16} />
            <span>
              {saving ? "Saving…"
                : cutFor ? (!draft ? "Draw a line right across the area - start outside it" : <>{draft.parts[0][0].length} point{draft.parts[0][0].length === 1 ? "" : "s"}<span className="hint-inline"> · finish outside the area</span></>)
                : drawLayer === "points" ? "Tap the map to place the point"
                : !draft ? (siteDrawFor ? `${siteDrawFor.name}: tap the map to start the ${ONE[drawLayer]}` : `Tap the map to start the ${ONE[drawLayer]}`)
                : <>{draft.parts[0][0].length} point{draft.parts[0][0].length === 1 ? "" : "s"}
                    {draftSize && draftSize.lengthM > 0 && drawLayer === "lines" && <> · <b>{fmtLength(draftSize.lengthM)}</b></>}
                    {draftSize?.areaM2 != null && drawLayer === "polygons" && <> · <b>{fmtArea(draftSize.areaM2)}</b></>}
                    <span className="hint-inline"> · double-tap to finish</span></>}
            </span>
            <button className={`icon-btn sm snap-btn ${snapping ? "on" : ""}`} onClick={toggleSnap} title={snapping ? "Snapping on (hold Alt to skip once)" : "Snapping off"} aria-label="Snapping" aria-pressed={snapping}><Icon name="magnet" size={15} /></button>
            {drawLayer !== "points" && <button className="icon-btn sm" disabled={!draft} onClick={undo} title="Undo (Ctrl+Z)" aria-label="Undo"><Icon name="undo" size={15} /></button>}
            {drawLayer !== "points" && <button className="pill primary" disabled={!draft || !isValid(draft) || saving} onClick={() => finishDraw()}>{cutFor ? "Split" : "Finish"}</button>}
            <button className="icon-btn sm" onClick={stopEditing} title="Cancel (Esc)" aria-label="Cancel drawing"><Icon name="close" size={15} /></button>
          </div>
        )}

        {reshaping && draft && (
          <div className="float-card edit-card">
            <Icon name="shape" size={16} />
            <span>{draft.layer === "points" ? "Drag the point to move it" : selVertex ? "Point selected" : "Drag points · drag a small dot to add one · tap a point to select it"}</span>
            {selVertex && <button className="pill danger" onClick={deletePoint}><Icon name="trash" size={14} />Delete point</button>}
            <button className={`icon-btn sm snap-btn ${snapping ? "on" : ""}`} onClick={toggleSnap} title={snapping ? "Snapping on (hold Alt to skip once)" : "Snapping off"} aria-label="Snapping" aria-pressed={snapping}><Icon name="magnet" size={15} /></button>
            <button className="icon-btn sm" disabled={!history.length} onClick={undo} title="Undo (Ctrl+Z)" aria-label="Undo"><Icon name="undo" size={15} /></button>
            <button className="pill primary" disabled={saving || !isValid(draft)} onClick={saveShape}>{saving ? <span className="spinner" /> : null}Save shape</button>
            <button className="icon-btn sm" onClick={stopEditing} title="Cancel (Esc)" aria-label="Cancel reshaping"><Icon name="close" size={15} /></button>
          </div>
        )}

        {pickTool && (
          <div className="float-card edit-card">
            <Icon name={pickTool === "split" ? "scissors" : "merge"} size={16} />
            <span>{saving ? "Saving…" : pickTool === "split" ? "Tap the line where it should be cut" : `Tap the ${sel ? ONE[sel.layer as EditableLayer] ?? "record" : "record"} to merge into the selected one`}</span>
            {pickTool === "split" && <button className={`icon-btn sm snap-btn ${snapping ? "on" : ""}`} onClick={toggleSnap} title={snapping ? "Snapping on (hold Alt to skip once)" : "Snapping off"} aria-label="Snapping" aria-pressed={snapping}><Icon name="magnet" size={15} /></button>}
            <button className="icon-btn sm" onClick={stopEditing} disabled={saving} title="Cancel (Esc)" aria-label="Cancel"><Icon name="close" size={15} /></button>
          </div>
        )}

        {busy && <div className="float-card loading"><span className="spinner" />Loading records…</div>}
        {importBusy === "Reading…" && <div className="float-card loading"><span className="spinner" />Reading file…</div>}
        {toast && !busy && <div className={`float-card toast ${toastOk ? "good" : ""}`} onClick={() => setToast(null)}>{toastOk && <Icon name="check" size={16} />}{toast}</div>}

        {!items && !busy && !busyEditing && !welcomeClosed && !pending && !needZone && projHasJobs && (
          <div className="welcome">
            <button className="icon-btn sm welcome-close" onClick={() => setWelcomeClosed(true)} title="Just show the map" aria-label="Close and just show the map"><Icon name="close" size={16} /></button>
            <h2>Your field records</h2>
            <p>Spray points, areas and tracks from EcoSyncField, with survey records and weed observations. Choose how far back to look, or close this to just use the map.</p>
            {siteLayers.length > 0 && <p className="muted small">{siteLayers.map((l) => l.name).join(", ")} {siteLayers.length === 1 ? "is" : "are"} already on the map, with every visit.</p>}
            <div className="chips">
              {QUICK.map(([label, d]) => <button key={label} className="chip lg" onClick={() => quick(d)}>{label}</button>)}
            </div>
          </div>
        )}

        {items && tableOpen && (
          <div className="drawer">
            <div className="drawer-head">
              <Icon name="table" size={15} />
              <b>Attribute table</b>
              <span className="muted">{rows.length.toLocaleString()} records</span>
              <button className="icon-btn sm" onClick={() => setTableOpen(false)} aria-label="Close table"><Icon name="close" size={15} /></button>
            </div>
            <div className="drawer-body">
              <table className="grid">
                <thead>
                  <tr>{head("layer", "Layer")}{head("job", "Job")}{head("species", "Species")}{head("method", "Method")}{head("time", "Time")}{head("accuracy", "Accuracy")}{head("size", "Length / area")}</tr>
                </thead>
                <tbody>
                  {rows.slice(0, limit).map((r) => (
                    <tr key={r.key} className={r.key === selected ? "sel" : ""} onClick={() => pick(r.key, true)}>
                      <td>{LAYER_NAMES[r.layer]}</td>
                      <td>{r.job}</td>
                      <td>{r.layer !== "tracks" && <span className="swatch" style={{ background: colours.get(colourKey(r.species, r.method)) }} />}{r.species}</td>
                      <td>{r.method}</td>
                      <td>{when(r.time)}</td>
                      <td className="num">{r.accuracy == null ? "–" : `${r.accuracy.toFixed(2)} m`}</td>
                      <td className="num">{sizeText(r.layer, r.size)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {rows.length > limit && (
                <button className="ghost wide" onClick={() => setLimit(limit + TABLE_PAGE * 5)}>
                  Showing {limit.toLocaleString()} of {rows.length.toLocaleString()} · show more
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      <footer className="statusbar">
        <span className="mono">{pointer ? fmtCoord(pointer) : "–"}</span>
        <span>{view ? `Zoom ${view.zoom.toFixed(1)}` : ""}</span>
        <span>{view ? fmtScale(scaleDenominator(view.lat, view.zoom)) : ""}</span>
        <span className="grow" />
        <span>{items ? `${shown.length.toLocaleString()} of ${items.length.toLocaleString()} records showing` : "No records loaded"}</span>
        <span>{selected ? "1 selected" : ""}</span>
        {lastImport && (
          <span className={`import ${lastImport.ok ? "" : "bad"}`} title={`${lastImport.summary}${canEdit ? "\n\nClick to import now" : ""}`}>
            {canEdit
              ? <button className="link" onClick={importNow}>ArcGIS import {when(lastImport.at)} {lastImport.ok ? "✓" : "failed"}</button>
              : <>ArcGIS import {when(lastImport.at)} {lastImport.ok ? "✓" : "failed"}</>}
          </span>
        )}
        <span className="src"><i />EcoSync database · Sydney</span>
      </footer>
      {summaryFor && (
        <RoundSummary layer={viewLayers.find((x) => x.id === summaryFor.id) ?? summaryFor} sites={sitesBy[summaryFor.id] ?? []} source={source} orgName={org?.name ?? ""} onClose={() => setSummaryFor(null)} />
      )}
      {toBuild && (() => {
        const item = toBuild.items[toBuild.at];
        return (
          <div className="lb-modal" role="dialog" aria-modal="true" aria-label="New editable layer">
            <div className="lb-modal-inner">
              <LayerBuilder
                key={toBuild.at}
                otherNames={siteLayers.map((x) => x.name)}
                categories={[...new Set(products.map((x) => x.category).filter((c): c is string => !!c))]}
                projectName={proj ? projectTitle(proj) : null}
                saving={!!importBusy}
                fromFile={{
                  draft: buildDraft!, file: toBuild.file, count: item.features.length,
                  step: toBuild.items.length > 1 ? `(${toBuild.at + 1} of ${toBuild.items.length})` : undefined,
                }}
                onSave={buildFromFile}
                onCancel={skipBuild}
              />
              {importBusy && <p className="muted small">{importBusy}</p>}
            </div>
          </div>
        );
      })()}
    </div>
  );
}

function ToolBtn({ icon, label, on, disabled, onClick }: { icon: IconName; label: string; on?: boolean; disabled?: boolean; onClick: () => void }) {
  return (
    <button className={`tool ${on ? "on" : ""}`} onClick={onClick} disabled={disabled} title={label} aria-label={label} aria-pressed={on}>
      <Icon name={icon} size={19} />
      <span>{label}</span>
    </button>
  );
}

/** A survey record: survey, activity, species, value, when, and where. */
function SurveyDetails({ f, onZoom, onClear }: { f: Feature; onZoom: () => void; onClear: () => void }) {
  const p = f.properties;
  const value = svValue(f);
  const label = p.value_label ? String(p.value_label) : "Value";
  const acc = p.gps_accuracy_m == null ? null : Number(p.gps_accuracy_m);
  return (
    <section className="pcard selected">
      <h3><Icon name="pointer" size={15} />{svSurvey(f)}</h3>
      <dl className="kv">
        <dt>Activity</dt><dd>{svActivity(f)}{p.record_type === "treatment" && <em className="tag">treatment</em>}</dd>
        {svSpecies(f) && <><dt>Species</dt><dd><span className="swatch" style={{ background: svColour(f) }} />{svSpecies(f)}</dd></>}
        {value && <><dt>{label}</dt><dd>{value}</dd></>}
        {p.count != null && <><dt>Count</dt><dd>{String(p.count)}</dd></>}
        <dt>Job</dt><dd>{svJob(f)}</dd>
        <dt>Time</dt><dd>{when(Number(p.treatment_time ?? 0))}</dd>
        {acc != null && Number.isFinite(acc) && <><dt>Accuracy</dt><dd>{acc.toFixed(2)} m</dd></>}
        {f.geometry && f.geometry.type !== "Point" && (
          <><dt>{/Polygon/.test(f.geometry.type) ? "Area" : "Length"}</dt><dd>{/Polygon/.test(f.geometry.type) ? fmtArea(areaM2(f)) : fmtLength(lengthM(f))}</dd></>
        )}
      </dl>
      {p.location_blurred ? <p className="muted small">Sensitive species: location shown to about 1 km.</p> : null}
      {p.notes ? <p className="notes">{String(p.notes)}</p> : null}
      <div className="btn-row">
        <button className="ghost" onClick={onZoom}><Icon name="extent" size={15} />Zoom to</button>
        <button className="ghost" onClick={onClear}><Icon name="close" size={15} />Clear</button>
      </div>
    </section>
  );
}

function FacetBox({ title, facet, picked, onChange }: { title: string; facet: Facet; picked: string[]; onChange: (v: string[]) => void }) {
  const [q, setQ] = useState("");
  if (facet.length === 0) return null;
  const set = new Set(picked);
  const toggle = (v: string) => onChange(set.has(v) ? picked.filter((x) => x !== v) : [...picked, v]);
  const list = q ? facet.filter(([v]) => v.toLowerCase().includes(q.toLowerCase())) : facet;
  return (
    <section className="pcard">
      <h3>
        {title}
        <span className="h-note">{picked.length ? `${picked.length} of ${facet.length}` : "all"}</span>
        {picked.length > 0 && <button className="link small" onClick={() => onChange([])}>clear</button>}
      </h3>
      {facet.length > 8 && <input className="facet-search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={`Find ${title.toLowerCase()}`} />}
      <ul className="facet">
        {list.map(([v, n]) => (
          <li key={v}>
            <label className="toggle-row">
              <input type="checkbox" checked={set.has(v)} onChange={() => toggle(v)} />
              <span className="lname">{v}</span>
              <span className="count">{n.toLocaleString()}</span>
            </label>
          </li>
        ))}
      </ul>
    </section>
  );
}
