// Map production: lay out a printed map on a page, ArcMap-style. Drag and resize
// elements, pan and zoom the map inside its frame (or lock it to a scale), save
// layouts as templates for the team, and export a PDF drawn the same way as the
// quick "PDF map" button.

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import maplibregl from "maplibre-gl";
import { CONFIG } from "../config";
import type { PlatformSource, SavedLayout } from "../data/platform";
import { Icon, Logo } from "../ui/Icon";
import { fmtDistance, niceLength } from "./layout";
import {
  KIND_NAMES, PAPERS, defaultLayout, elPx, expandText, hitBox, mapEl, newElement, pageSize, resizeLayout, scaleForZoom,
  scaleText, snapValue, viewForBounds, zoomForScale, type ElKind, type Layout, type LayoutContent, type LayoutEl, type Orientation, type Paper,
} from "./layout";
import { addPrintLayers, disclaimerFor, imageBytes, mapDetails, layoutPdf, legendRows, printStyle, rectFeature, safeFileName, saveFile, summaryRows, type Bounds, type PrintData, type PrintTexts } from "./mapPrint";

/** The parts of a React pointer event the designer uses. */
type RPointerEvent = { clientX: number; clientY: number; stopPropagation(): void; preventDefault(): void };
type View = { center: [number, number]; zoom: number }; // zoom for the map frame drawn at 96 CSS px per inch

interface Props {
  data: PrintData;
  texts: PrintTexts;
  startBounds: Bounds;
  source: PlatformSource | null;
  canSave: boolean;
  onClose: () => void;
}

const SCALES = [500, 1000, 2500, 5000, 10000, 25000, 50000, 100000, 250000];
const ADDABLE: ElKind[] = ["text", "legend", "scalebar", "north", "inset", "summary", "jobs", "logo", "ecosync", "line", "map"];
const ADD_ICON: Record<ElKind, string> = {
  text: "type", legend: "layers", scalebar: "ruler", north: "compass", inset: "extent", summary: "table", jobs: "info", logo: "image",
  ecosync: "check", line: "minus", map: "map",
};
const TOKENS = ["{title}", "{subtitle}", "{org}", "{compiled}", "{ref}", "{purpose}", "{date}", "{prepared}", "{note}", "{disclaimer}", "{scale}", "{credits}"];
const PT_MM = 25.4 / 72;

const cosLat = (lat: number) => Math.cos((lat * Math.PI) / 180);
/** Ground metres per mm of paper, for a view. */
const metresPerMm = (v: View) => ((78271.51696 * cosLat(v.center[1])) / 2 ** v.zoom) * (96 / 25.4);

export function LayoutDesigner({ data, texts, startBounds, source, canSave, onClose }: Props) {
  const [layout, setLayout] = useState<Layout>(() => defaultLayout("A4", "landscape", amounts(data, texts, null)));
  const [history, setHistory] = useState<Layout[]>([]);
  const [future, setFuture] = useState<Layout[]>([]);
  const [sel, setSel] = useState<string | null>(null);
  const [t, setT] = useState<PrintTexts>(() => ({
    ...texts, disclaimer: disclaimerFor(texts),
    compiled: texts.compiled || new Intl.DateTimeFormat("en-CA", { timeZone: CONFIG.timeZone }).format(new Date()),
    ref: texts.ref || "", purpose: texts.purpose || mapDetails(texts).purpose,
  }));
  const [draft, setDraft] = useState(false);
  const [basemap, setBasemap] = useState(data.basemap);
  const [view, setView] = useState<View>(() => {
    const m = mapEl(layout);
    const px = m ? elPx(m) : { w: 800, h: 600 };
    return viewForBounds(startBounds, px.w, px.h);
  });
  const [logo, setLogo] = useState<{ url: string; aspect: number } | null>(null);
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<{ text: string; ok?: boolean } | null>(null);
  const [saved, setSaved] = useState<SavedLayout[] | null>(null);
  const [saveName, setSaveName] = useState("");
  const area = useRef<HTMLDivElement>(null);
  const [areaSize, setAreaSize] = useState({ w: 800, h: 600 });

  const d: PrintData = useMemo(() => ({ ...data, basemap }), [data, basemap]);
  const [W, H] = pageSize(layout.paper, layout.orientation);
  const k = Math.max(0.5, Math.min((areaSize.w - 48) / W, (areaSize.h - 48) / H)); // screen px per mm
  const selected = layout.elements.find((e) => e.id === sel) ?? null;
  const map = mapEl(layout);

  const flash = (text: string, ok = false) => {
    setNote({ text, ok });
    setTimeout(() => setNote((n) => (n?.text === text ? null : n)), 5000);
  };

  // the organisation's logo: its shape sets the standard layout's logo box
  useEffect(() => {
    let live = true;
    imageBytes(texts.orgLogoUrl).then((im) => {
      if (!live || !im || !texts.orgLogoUrl) return;
      setLogo({ url: texts.orgLogoUrl, aspect: im.aspect });
      if (!touched) setLayout((l) => defaultLayout(l.paper, l.orientation, amounts(data, texts, im.aspect)));
    });
    return () => { live = false; };
  }, [texts.orgLogoUrl]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const el = area.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setAreaSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (source) source.mapLayouts().then(setSaved, () => setSaved([]));
  }, [source]);

  /** Change the layout; `record` puts the old one on the undo list. */
  const commit = useCallback((next: Layout, record = true) => {
    setLayout((prev) => {
      if (record) {
        setHistory((h) => [...h.slice(-49), prev]);
        setFuture([]);
      }
      return next;
    });
    setTouched(true);
  }, []);
  const patchEl = (id: string, patch: Partial<LayoutEl>, record = true) =>
    commit({ ...layout, elements: layout.elements.map((e) => (e.id === id ? { ...e, ...patch } : e)) }, record);

  function undo() {
    if (!history.length) return;
    setFuture((f) => [layout, ...f]);
    setLayout(history[history.length - 1]);
    setHistory((h) => h.slice(0, -1));
  }
  function redo() {
    if (!future.length) return;
    setHistory((h) => [...h, layout]);
    setLayout(future[0]);
    setFuture((f) => f.slice(1));
  }
  const remove = (id: string) => { commit({ ...layout, elements: layout.elements.filter((e) => e.id !== id) }); setSel(null); };
  const duplicate = (e: LayoutEl) => {
    const c = { ...e, id: `${e.id}c${Date.now().toString(36)}`, x: Math.min(W - e.w, e.x + 5), y: Math.min(H - Math.max(e.h, 0), e.y + 5) };
    commit({ ...layout, elements: [...layout.elements, c] });
    setSel(c.id);
  };
  const add = (kind: ElKind) => {
    const e = newElement(kind, layout);
    commit({ ...layout, elements: [...layout.elements, e] });
    setSel(e.id);
  };
  const order = (e: LayoutEl, dir: 1 | -1) => {
    const els = layout.elements.filter((x) => x.id !== e.id);
    const i = layout.elements.findIndex((x) => x.id === e.id) + dir;
    els.splice(Math.max(0, Math.min(els.length, i)), 0, e);
    commit({ ...layout, elements: els });
  };

  // keyboard: delete, nudge, undo
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      const typing = /INPUT|TEXTAREA|SELECT/.test((ev.target as HTMLElement)?.tagName ?? "");
      if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "z") { if (!typing) { ev.preventDefault(); ev.shiftKey ? redo() : undo(); } return; }
      if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "y") { if (!typing) { ev.preventDefault(); redo(); } return; }
      if (typing) return;
      if (ev.key === "Escape") setSel(null);
      if (!selected) return;
      if (ev.key === "Delete" || ev.key === "Backspace") { ev.preventDefault(); remove(selected.id); }
      const step = ev.shiftKey ? 5 : 1;
      const mv: Record<string, [number, number]> = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
      if (mv[ev.key]) { ev.preventDefault(); patchEl(selected.id, { x: selected.x + mv[ev.key][0], y: selected.y + mv[ev.key][1] }); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // dragging and resizing, in mm, snapping to the margins and other elements' edges
  const drag = useRef<{ id: string; mode: "move" | "size"; sx: number; sy: number; start: LayoutEl; before: Layout } | null>(null);
  function startDrag(ev: RPointerEvent, e: LayoutEl, mode: "move" | "size") {
    ev.stopPropagation();
    ev.preventDefault();
    setSel(e.id);
    drag.current = { id: e.id, mode, sx: ev.clientX, sy: ev.clientY, start: e, before: layout };
    const guidesX = [10, W - 10, W / 2, ...layout.elements.filter((o) => o.id !== e.id).flatMap((o) => [o.x, o.x + o.w])];
    const guidesY = [10, H - 10, H / 2, ...layout.elements.filter((o) => o.id !== e.id).flatMap((o) => [o.y, o.y + o.h])];
    const move = (pe: PointerEvent) => {
      const g = drag.current;
      if (!g) return;
      const dx = (pe.clientX - g.sx) / k, dy = (pe.clientY - g.sy) / k;
      const s = g.start;
      let patch: Partial<LayoutEl>;
      if (g.mode === "move") {
        let x = s.x + dx, y = s.y + dy;
        if (!pe.altKey) {
          const sx = snapValue(x, guidesX), ex = snapValue(x + s.w, guidesX) - s.w;
          x = Math.abs(sx - x) <= Math.abs(ex - x) ? sx : ex;
          const sy = snapValue(y, guidesY), ey = snapValue(y + s.h, guidesY) - s.h;
          y = Math.abs(sy - y) <= Math.abs(ey - y) ? sy : ey;
        }
        patch = { x: Math.max(-s.w + 2, Math.min(W - 2, x)), y: Math.max(-Math.max(s.h, 0) + 2, Math.min(H - 2, y)) };
      } else if (s.kind === "line") {
        const horiz = s.h <= s.w;
        patch = horiz ? { w: Math.max(2, pe.altKey ? s.w + dx : snapValue(s.x + s.w + dx, guidesX) - s.x) } : { h: Math.max(2, pe.altKey ? s.h + dy : snapValue(s.y + s.h + dy, guidesY) - s.y) };
      } else {
        let w = Math.max(4, s.w + dx), h = Math.max(3, s.h + dy);
        if (!pe.altKey) { w = Math.max(4, snapValue(s.x + w, guidesX) - s.x); h = Math.max(3, snapValue(s.y + h, guidesY) - s.y); }
        if (pe.shiftKey) h = (w * s.h) / s.w; // keep its shape
        patch = { w, h };
      }
      setLayout((l) => ({ ...l, elements: l.elements.map((x) => (x.id === g.id ? { ...x, ...patch } : x)) }));
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      const g = drag.current;
      drag.current = null;
      if (g) { setHistory((h) => [...h.slice(-49), g.before]); setFuture([]); setTouched(true); }
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }

  // scale lock: the map's zoom follows the chosen scale
  const locked = map?.scale ?? null;
  useEffect(() => {
    if (locked) setView((v) => ({ ...v, zoom: zoomForScale(locked, v.center[1]) }));
  }, [locked]);
  const scaleNow = scaleForZoom(view.zoom, view.center[1]);

  // what the page shows: the same words and numbers the PDF gets
  const content: LayoutContent = useMemo(() => ({
    title: t.title, subtitle: t.subtitle, org: t.orgName, note: t.note, disclaimer: disclaimerFor(t), ...mapDetails(t),
    ref: draft ? "DRAFT" : t.ref?.trim() || (source ? "(next number)" : mapDetails(t).ref),
    date: new Date().toLocaleString("en-AU", { timeZone: CONFIG.timeZone, dateStyle: "medium", timeStyle: "short" }),
    credits: basemap === "imagery" ? CONFIG.basemap.attribution : "Map data © OpenStreetMap contributors",
    map: null, inset: null, orgLogo: null, ecoSyncLogo: null,
    legend: legendRows(d.items, d.targets, d.colours, d.refs, d.sites), summary: summaryRows(d.items, d.sites), jobs: t.jobs,
  }), [t, basemap, d, draft, source]);

  async function exportPdf() {
    setBusy("pdf");
    try {
      const paper = `${layout.paper} ${layout.orientation}`;
      let issued: { id: string | null; ref: string } | null = null;
      const { bytes, ref } = await layoutPdf(layout, d, view, t,
        draft ? async () => "DRAFT"
          : source ? async () => (issued = await source.issueMap({ jobs: t.mainJobs ?? t.jobs.map((j) => j.split(" · ")[0]), title: t.title, paper, compiled: t.compiled ?? null, typedRef: t.ref?.trim() || null })).ref
          : undefined);
      const keep = issued as { id: string | null; ref: string } | null;
      if (source && keep?.id) source.uploadMapPdf(keep.id, bytes).catch((e) => flash(`The PDF was saved, but its copy for the register wasn't: ${e.message ?? e}`));
      saveFile(`${draft ? "DRAFT " : ref ? `${safeFileName(ref)} ` : ""}${safeFileName(t.title)} - ${paper}.pdf`, bytes);
      if (!draft && source) setT((x) => ({ ...x, ref })); // exporting again keeps this number
      flash(draft ? "Draft PDF saved - not numbered or registered." : source ? `PDF saved as ${ref} and added to the map register.` : "PDF saved to your downloads.", true);
    } catch (e: any) {
      flash(`Couldn't make the PDF: ${e.message ?? e}`);
    } finally {
      setBusy(null);
    }
  }

  function setPage(paper: Paper, orientation: Orientation) {
    if (paper === layout.paper && orientation === layout.orientation) return;
    const m0 = mapEl(layout);
    const next = touched ? resizeLayout(layout, paper, orientation) : defaultLayout(paper, orientation, amounts(data, t, logo?.aspect ?? null));
    commit(next);
    // keep the same ground in the map frame unless the scale is locked
    const m1 = mapEl(next);
    if (m0 && m1 && !m1.scale) setView((v) => ({ ...v, zoom: v.zoom + Math.log2(Math.min(m1.w / m0.w, m1.h / m0.h)) }));
  }

  function standardLayout() {
    commit(defaultLayout(layout.paper, layout.orientation, amounts(data, t, logo?.aspect ?? null)));
    setSel(null);
  }

  async function saveTemplate() {
    if (!source || !saveName.trim()) return;
    setBusy("save");
    try {
      const s = await source.saveMapLayout(saveName, layout);
      setSaved((list) => [...(list ?? []).filter((x) => x.id !== s.id && x.name !== s.name), s].sort((a, b) => a.name.localeCompare(b.name)));
      flash(`Saved as "${s.name}". Everyone in your team can use it.`, true);
    } catch (e: any) {
      flash(e.message ?? String(e));
    } finally {
      setBusy(null);
    }
  }
  function useTemplate(s: SavedLayout) {
    const l = s.layout;
    commit({ paper: l.paper, orientation: l.orientation, elements: l.elements.map((e) => ({ ...e })) });
    setSaveName(s.name);
    setSel(null);
    flash(`Using "${s.name}".`, true);
  }
  async function deleteTemplate(s: SavedLayout) {
    if (!source) return;
    try {
      await source.deleteMapLayout(s.id);
      setSaved((list) => (list ?? []).filter((x) => x.id !== s.id));
    } catch (e: any) {
      flash(e.message ?? String(e));
    }
  }

  return (
    <div className="ld">
      <header className="ld-top">
        <button className="ghost" onClick={onClose}><Icon name="chevronLeft" size={16} />Back to the map</button>
        <h2>Map layout</h2>
        <div className="ld-top-r">
          <button className="icon-btn" disabled={!history.length} onClick={undo} title="Undo (Ctrl+Z)" aria-label="Undo"><Icon name="undo" /></button>
          <button className="icon-btn flip" disabled={!future.length} onClick={redo} title="Redo (Ctrl+Y)" aria-label="Redo"><Icon name="undo" /></button>
          <button className="primary" disabled={busy === "pdf"} onClick={exportPdf}>
            {busy === "pdf" ? <><span className="spinner" />Drawing…</> : <><Icon name="download" size={16} />Export PDF</>}
          </button>
        </div>
      </header>

      <div className="ld-body">
        <aside className="ld-add" aria-label="Add to the page">
          <p>Add</p>
          {ADDABLE.filter((kd) => kd !== "map" || !map).map((kd) => (
            <button key={kd} className="tool" onClick={() => add(kd)} title={`Add ${KIND_NAMES[kd].toLowerCase()}`}>
              <Icon name={ADD_ICON[kd] as any} size={18} />{KIND_NAMES[kd]}
            </button>
          ))}
        </aside>

        <div className="ld-area" ref={area} onPointerDown={() => setSel(null)}>
          <div className="ld-page" style={{ width: W * k, height: H * k }}>
            {layout.elements.map((e) => (
              <Element
                key={e.id}
                e={e}
                k={k}
                selected={e.id === sel}
                content={content}
                view={view}
                mapEl={map}
                data={d}
                logoUrl={logo?.url ?? texts.orgLogoUrl}
                paper={layout.paper}
                onPointerDown={(ev, mode) => startDrag(ev, e, mode)}
                onView={(v) => setView(locked ? { ...v, zoom: zoomForScale(locked, v.center[1]) } : v)}
                locked={!!locked}
              />
            ))}
          </div>
          {note && <div className={`ld-note ${note.ok ? "ok" : ""}`}>{note.text}</div>}
        </div>

        <aside className="ld-props">
          {selected ? (
            <Properties
              e={selected}
              view={view}
              scaleNow={scaleNow}
              basemap={basemap}
              onBasemap={setBasemap}
              onChange={(p, record = true) => patchEl(selected.id, p, record)}
              onDelete={() => remove(selected.id)}
              onDuplicate={() => duplicate(selected)}
              onOrder={(dir) => order(selected, dir)}
              onDone={() => setSel(null)}
            />
          ) : (
            <>
              <section className="pcard">
                <h3><Icon name="report" size={15} />Page</h3>
                <div className="seg small">
                  {PAPERS.map((p) => <button key={p} className={layout.paper === p ? "on" : ""} onClick={() => setPage(p, layout.orientation)}>{p}</button>)}
                </div>
                <div className="seg small">
                  {(["landscape", "portrait"] as Orientation[]).map((o) => <button key={o} className={layout.orientation === o ? "on" : ""} onClick={() => setPage(layout.paper, o)}>{o === "landscape" ? "Landscape" : "Portrait"}</button>)}
                </div>
                <button className="ghost wide" onClick={standardLayout}><Icon name="refresh" size={15} />Standard layout</button>
              </section>
              <section className="pcard">
                <h3><Icon name="edit" size={15} />Wording</h3>
                <label className="ld-field">Title<input value={t.title} maxLength={120} onChange={(e) => setT({ ...t, title: e.target.value })} /></label>
                <label className="ld-field">Subtitle<input value={t.subtitle} maxLength={160} onChange={(e) => setT({ ...t, subtitle: e.target.value })} /></label>
                <div className="ld-nums">
                  <label className="ld-num">Map reference<input value={draft ? "DRAFT" : t.ref ?? ""} disabled={draft} maxLength={40} placeholder="Next number" onChange={(e) => setT({ ...t, ref: e.target.value })} /></label>
                  <label className="ld-num">Compiled<input type="date" value={t.compiled ?? ""} onChange={(e) => setT({ ...t, compiled: e.target.value })} /></label>
                </div>
                <label className="toggle-row"><input type="checkbox" checked={draft} onChange={(e) => setDraft(e.target.checked)} /><span className="lname">Draft - don't number it</span></label>
                <p className="muted small">Leave the reference empty and Export gives it the next number (e.g. 2026-004-M03) and adds it to the map register.</p>
                <label className="ld-field">Purpose<input value={t.purpose ?? ""} maxLength={120} onChange={(e) => setT({ ...t, purpose: e.target.value })} /></label>
                <label className="ld-field">Note<textarea rows={2} maxLength={600} value={t.note ?? ""} onChange={(e) => setT({ ...t, note: e.target.value })} placeholder="Optional - add a Text box with {note} to show it" /></label>
                <label className="ld-field">Disclaimer<textarea rows={4} maxLength={1200} value={t.disclaimer ?? ""} onChange={(e) => setT({ ...t, disclaimer: e.target.value })} /></label>
                <p className="muted small">Change it here for this map only. Your organisation's standard disclaimer is set on the Team page.</p>
              </section>
              <section className="pcard">
                <h3><Icon name="layers" size={15} />Templates</h3>
                {saved === null && <p className="muted small"><span className="spinner" />Loading…</p>}
                {saved && !saved.length && <p className="muted small">No saved layouts yet.</p>}
                {saved && saved.length > 0 && (
                  <ul className="ld-templates">
                    {saved.map((s) => (
                      <li key={s.id}>
                        <button className="link" onClick={() => useTemplate(s)}>{s.name}</button>
                        <span className="muted small">{s.layout.paper} {s.layout.orientation === "portrait" ? "portrait" : "landscape"}</span>
                        {canSave && <button className="icon-btn sm" onClick={() => deleteTemplate(s)} title={`Delete "${s.name}"`} aria-label={`Delete ${s.name}`}><Icon name="trash" size={14} /></button>}
                      </li>
                    ))}
                  </ul>
                )}
                {canSave && source && (
                  <div className="ld-save">
                    <input value={saveName} maxLength={80} placeholder="e.g. FPE client map A3" onChange={(e) => setSaveName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && saveTemplate()} />
                    <button className="ghost" disabled={!saveName.trim() || busy === "save"} onClick={saveTemplate}>Save</button>
                  </div>
                )}
                <p className="muted small">A template keeps the page and where things sit - not the records or map position - so it suits any job.</p>
              </section>
              <p className="muted small ld-help">Click something on the page to change it. Drag to move, drag its corner to resize (Shift keeps its shape, Alt stops snapping). Arrow keys nudge by 1 mm.</p>
            </>
          )}
        </aside>
      </div>
    </div>
  );
}

function amounts(d: PrintData, t: PrintTexts, logoAspect: number | null) {
  return {
    legend: legendRows(d.items, d.targets, d.colours, d.refs, d.sites).length,
    summary: summaryRows(d.items, d.sites).length,
    jobs: t.jobs.length,
    note: t.note,
    logoAspect,
    disclaimer: disclaimerFor(t),
  };
}

// --- one element on the page --------------------------------------------------------

interface ElProps {
  e: LayoutEl;
  k: number;
  selected: boolean;
  content: LayoutContent;
  view: View;
  mapEl: LayoutEl | null;
  data: PrintData;
  logoUrl: string | null;
  paper: Paper;
  locked: boolean;
  onPointerDown: (ev: RPointerEvent, mode: "move" | "size") => void;
  onView: (v: View) => void;
}

function Element({ e, k, selected, content, view, mapEl: mEl, data, logoUrl, paper, locked, onPointerDown, onView }: ElProps) {
  const hb = hitBox(e);
  const style = { left: hb.x * k, top: hb.y * k, width: Math.max(hb.w, 0.5) * k, height: Math.max(hb.h, 0.5) * k };
  const fs = (pt: number) => pt * PT_MM * k; // points to screen px
  const isMap = e.kind === "map";
  const scaleStr = scaleText(scaleForZoom(view.zoom, view.center[1]));
  const cls = `ld-el k-${e.kind} ${selected ? "sel" : ""} ${e.fill ? "fill" : ""} ${e.frame ? "frame" : ""}`;
  const head = (h?: string) => (h ? <div className="ld-h" style={{ fontSize: fs(7.5), paddingBottom: 1.2 * k, marginBottom: 1.2 * k, marginTop: 1.4 * k }}>{h.toUpperCase()}</div> : null);

  let body: ReactNode = null;
  switch (e.kind) {
    case "map":
      body = <LiveMap data={data} wMm={e.w} hMm={e.h} k={k} view={view} onView={onView} interactive={selected} locked={locked} />;
      break;
    case "inset":
      body = mEl ? <LiveMap data={data} wMm={e.w} hMm={e.h} k={k} view={{ center: view.center, zoom: Math.max(1, view.zoom - (e.zoomOut ?? 4)) }} rect={frameBounds(view, mEl)} interactive={false} /> : <div className="ld-empty">Needs a map</div>;
      break;
    case "text": {
      const txt = expandText(e.text ?? "", content, scaleStr, paper);
      body = (
        <div style={{ padding: e.fill || e.frame ? 1.5 * k : 0 }}>
          {head(e.heading)}
          <div className={`ld-text tone-${e.tone ?? "ink"}`} style={{ fontSize: fs(e.size ?? 9), fontWeight: e.bold ? 700 : 400, textAlign: e.align ?? "left", lineHeight: 1.22 }}>
            {txt || <span className="ld-empty">Empty text</span>}
          </div>
        </div>
      );
      break;
    }
    case "legend":
      body = (
        <div style={{ padding: e.fill || e.frame ? 1.5 * k : 0 }}>
          {head(e.heading)}
          {content.legend.map((r, i) => (
            <div key={i} className="ld-leg" style={{ height: 4.6 * k, fontSize: fs(8) }}>
              <span className={`ld-sym ${r.shape}`} style={{ width: 4 * k, ["--c" as any]: r.colour }} />
              <b>{r.label}</b> <span className="q" style={{ fontSize: fs(7.5) }}>{r.detail}</span>
              {e.counts !== false && r.count != null && <span className="n" style={{ fontSize: fs(7.5) }}>{r.count.toLocaleString("en-AU")}</span>}
            </div>
          ))}
          {!content.legend.length && <div className="ld-empty">No records showing</div>}
        </div>
      );
      break;
    case "summary":
      body = (
        <div style={{ padding: e.fill || e.frame ? 1.5 * k : 0 }}>
          {head(e.heading)}
          {content.summary.map(([a, b]) => (
            <div key={a} className="ld-kv" style={{ height: 4.2 * k }}><span style={{ fontSize: fs(8.5) }}>{a}</span><b style={{ fontSize: fs(9.5) }}>{b}</b></div>
          ))}
        </div>
      );
      break;
    case "jobs":
      body = (
        <div style={{ padding: e.fill || e.frame ? 1.5 * k : 0 }}>
          {head(e.heading)}
          {content.jobs.map((j) => <div key={j} style={{ fontSize: fs(7.5), lineHeight: 1.45 }}>{j}</div>)}
        </div>
      );
      break;
    case "scalebar": {
      const mpm = metresPerMm(view);
      const len = niceLength(mpm * (e.w - 14) * 0.98);
      const barMm = len / mpm;
      body = (
        <div className="ld-scale" style={{ padding: `${1.6 * k}px ${2.5 * k}px` }}>
          <div className="ticks" style={{ width: barMm * k, fontSize: fs(6.5) }}><span>0</span><span>{fmtDistance(len / 2)}</span><span>{fmtDistance(len)}</span></div>
          <div className="bar" style={{ width: barMm * k, height: 1.6 * k }}><i /><i /><i /><i /></div>
          <div style={{ fontSize: fs(6.5) }} className="q">Scale {scaleStr} at {paper}</div>
        </div>
      );
      break;
    }
    case "north":
      body = (
        <svg viewBox="0 0 20 36" className="ld-north" preserveAspectRatio="xMidYMid meet">
          <text x="10" y="9" textAnchor="middle" fontSize="8" fontWeight="700" fill="#1a2429">N</text>
          <path d="M10 11 L15 30 L10 26 Z" fill="#1a2429" />
          <path d="M10 11 L5 30 L10 26 Z" fill="#fff" stroke="#1a2429" strokeWidth="0.7" />
        </svg>
      );
      break;
    case "logo":
      body = logoUrl ? <img src={logoUrl} alt="" className={`ld-logo a-${e.align ?? "left"}`} draggable={false} /> : <div className="ld-empty">Add a logo on the Team page</div>;
      break;
    case "ecosync":
      body = (
        <div className="ld-eco">
          <Logo size={Math.min(e.h * 0.8, 11) * k} />
          <div><span style={{ fontSize: fs(6.5) }}>Data from</span><b style={{ fontSize: fs(12) }}>EcoSync</b></div>
        </div>
      );
      break;
    case "line":
      body = <div className={`ld-line c-${e.colour ?? "ink"}`} style={e.h > e.w ? { left: k, top: k, width: Math.max(1, fs(e.thickness ?? 0.8)), height: e.h * k } : { left: k, top: k, height: Math.max(1, fs(e.thickness ?? 0.8)), width: e.w * k }} />;
      break;
  }

  return (
    <div className={cls} style={style} onPointerDown={(ev) => (isMap && selected ? ev.stopPropagation() : onPointerDown(ev, "move"))}>
      {body}
      {selected && (
        <>
          {isMap && <button className="ld-grip" onPointerDown={(ev) => onPointerDown(ev, "move")} title="Drag to move the frame">Move frame</button>}
          <span className="ld-handle" onPointerDown={(ev) => onPointerDown(ev, "size")} />
        </>
      )}
    </div>
  );
}

/** The ground a map frame covers, for the locator map's red box. */
function frameBounds(v: View, el: LayoutEl): Bounds {
  const px = elPx(el);
  const world = 512 * 2 ** v.zoom;
  const cx = ((v.center[0] + 180) / 360) * world;
  const yOf = (lat: number) => ((1 - Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360)) / Math.PI) / 2) * world;
  const latOf = (y: number) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / world))) * 180) / Math.PI;
  const cy = yOf(v.center[1]);
  return [((cx - px.w / 2) / world) * 360 - 180, latOf(cy + px.h / 2), ((cx + px.w / 2) / world) * 360 - 180, latOf(cy - px.h / 2)];
}

// --- a live map inside a frame on the page ------------------------------------------

interface LiveMapProps {
  data: PrintData;
  wMm: number;
  hMm: number;
  k: number;
  view: View;
  onView?: (v: View) => void;
  rect?: Bounds | null;
  interactive: boolean;
  locked?: boolean;
}

/**
 * The frame on screen is smaller (or bigger) than the printed frame, so the live
 * map's zoom is offset to show exactly the same ground as the PDF will.
 */
function LiveMap({ data, wMm, hMm, k, view, onView, rect, interactive, locked }: LiveMapProps) {
  const box = useRef<HTMLDivElement>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const [ready, setReady] = useState(false);
  const fromUser = useRef(false);
  const offset = Math.log2((wMm * k) / elPx({ w: wMm, h: hMm }).w); // screen zoom - print zoom
  const off = useRef(offset);
  off.current = offset;
  const cb = useRef(onView);
  cb.current = onView;

  useEffect(() => {
    if (!box.current) return;
    const m = new maplibregl.Map({
      container: box.current,
      style: printStyle(data.basemap),
      center: view.center,
      zoom: view.zoom + offset,
      attributionControl: false,
      interactive: true,
      dragRotate: false,
      pitchWithRotate: false,
      touchPitch: false,
      fadeDuration: 0,
    });
    m.touchZoomRotate.disableRotation();
    m.on("load", () => {
      addPrintLayers(m, data, rect);
      setReady(true);
    });
    m.on("moveend", (ev: any) => {
      if (!ev.originalEvent && !fromUser.current) return;
      fromUser.current = false;
      const c = m.getCenter();
      cb.current?.({ center: [c.lng, c.lat], zoom: m.getZoom() - off.current });
    });
    m.on("movestart", (ev: any) => { if (ev.originalEvent) fromUser.current = true; });
    mapRef.current = m;
    return () => { m.remove(); mapRef.current = null; setReady(false); };
  }, [data]); // eslint-disable-line react-hooks/exhaustive-deps

  // follow the view and the frame's size
  useEffect(() => {
    const m = mapRef.current;
    if (!m) return;
    m.resize();
    const c = m.getCenter();
    const want = view.zoom + offset;
    if (Math.abs(c.lng - view.center[0]) > 1e-9 || Math.abs(c.lat - view.center[1]) > 1e-9 || Math.abs(m.getZoom() - want) > 1e-6) {
      m.jumpTo({ center: view.center, zoom: want });
    }
  }, [view, offset, ready]);

  useEffect(() => {
    const m = mapRef.current;
    if (!m || !ready) return;
    (m.getSource("rect") as maplibregl.GeoJSONSource | undefined)?.setData(rectFeature(rect) as any);
  }, [rect?.join(","), ready]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const m = mapRef.current;
    if (!m) return;
    const on = interactive;
    for (const h of [m.dragPan, m.keyboard, m.doubleClickZoom, m.touchZoomRotate]) on ? h.enable() : h.disable();
    on && !locked ? m.scrollZoom.enable() : m.scrollZoom.disable();
    if (locked) { m.doubleClickZoom.disable(); m.touchZoomRotate.disable(); }
  }, [interactive, locked, ready]);

  return <div ref={box} className={`ld-map ${interactive ? "live" : ""}`} />;
}

// --- the properties of the selected element ------------------------------------------

interface PropsPanel {
  e: LayoutEl;
  view: View;
  scaleNow: number;
  basemap: "imagery" | "streets";
  onBasemap: (b: "imagery" | "streets") => void;
  onChange: (p: Partial<LayoutEl>, record?: boolean) => void;
  onDelete: () => void;
  onDuplicate: () => void;
  onOrder: (dir: 1 | -1) => void;
  onDone: () => void;
}

function Properties({ e, scaleNow, basemap, onBasemap, onChange, onDelete, onDuplicate, onOrder, onDone }: PropsPanel) {
  const num = (label: string, key: "x" | "y" | "w" | "h") => (
    <label className="ld-num">{label}
      <input type="number" step={0.5} value={Math.round(e[key] * 10) / 10} onChange={(ev) => { const v = Number(ev.target.value); if (Number.isFinite(v)) onChange({ [key]: v }); }} />
    </label>
  );
  const has = (kinds: ElKind[]) => kinds.includes(e.kind);
  return (
    <>
      <section className="pcard">
        <h3>{KIND_NAMES[e.kind]}<button className="link h-act" onClick={onDone}>Done</button></h3>
        {e.kind === "map" && <p className="muted small">Drag inside the frame to move the map; scroll or pinch to zoom. Drag <b>Move frame</b> to move the frame itself.</p>}
        <div className="ld-nums">{num("X", "x")}{num("Y", "y")}{e.kind !== "line" || e.w >= e.h ? num("Width", "w") : null}{e.kind !== "line" || e.h > e.w ? num("Height", "h") : null}</div>
        <p className="muted small">Millimetres from the top-left of the page.</p>
      </section>

      {e.kind === "map" && (
        <section className="pcard">
          <h3><Icon name="ruler" size={15} />Scale</h3>
          <div className="seg small">
            <button className={!e.scale ? "on" : ""} onClick={() => onChange({ scale: null })}>Free</button>
            <button className={e.scale ? "on" : ""} onClick={() => onChange({ scale: Math.round(scaleNow / 50) * 50 || 1000 })}>Locked</button>
          </div>
          {e.scale ? (
            <label className="ld-field">1 :
              <input list="ld-scales" type="number" min={100} step={50} value={e.scale} onChange={(ev) => { const v = Number(ev.target.value); if (v >= 100) onChange({ scale: v }); }} />
              <datalist id="ld-scales">{SCALES.map((s) => <option key={s} value={s} />)}</datalist>
            </label>
          ) : <p className="muted small">Now {scaleText(scaleNow)}. Lock it to print at an exact scale such as 1:2,500.</p>}
          <h3><Icon name="map" size={15} />Basemap</h3>
          <div className="seg small">
            <button className={basemap === "imagery" ? "on" : ""} onClick={() => onBasemap("imagery")}>Imagery</button>
            <button className={basemap === "streets" ? "on" : ""} onClick={() => onBasemap("streets")}>Streets</button>
          </div>
        </section>
      )}

      {e.kind === "inset" && (
        <section className="pcard">
          <h3>How far out</h3>
          <input type="range" min={2} max={9} step={0.5} value={e.zoomOut ?? 4} onChange={(ev) => onChange({ zoomOut: Number(ev.target.value) }, false)} onPointerUp={(ev) => onChange({ zoomOut: Number((ev.target as HTMLInputElement).value) })} />
          <p className="muted small">Shows the area around the main map, with its extent as a red box.</p>
        </section>
      )}

      {e.kind === "text" && (
        <section className="pcard">
          <h3>Text</h3>
          <textarea className="ld-ta" rows={3} value={e.text ?? ""} onChange={(ev) => onChange({ text: ev.target.value }, false)} onBlur={(ev) => onChange({ text: ev.target.value })} />
          <div className="ld-tokens">{TOKENS.map((tk) => <button key={tk} className="chip" onClick={() => onChange({ text: `${e.text ?? ""}${e.text ? " " : ""}${tk}` })}>{tk}</button>)}</div>
          <p className="muted small">The words in braces fill themselves in - {"{title}"} is the title under Wording, {"{scale}"} the map's scale.</p>
          <div className="ld-row">
            <label className="ld-num">Size<input type="number" min={5} max={72} value={e.size ?? 9} onChange={(ev) => onChange({ size: Number(ev.target.value) || 9 })} /></label>
            <button className={`icon-btn ${e.bold ? "on" : ""}`} onClick={() => onChange({ bold: !e.bold })} title="Bold" aria-pressed={!!e.bold}><b>B</b></button>
            <div className="seg small">
              {(["left", "center", "right"] as const).map((a) => <button key={a} className={(e.align ?? "left") === a ? "on" : ""} onClick={() => onChange({ align: a })}>{a === "left" ? "Left" : a === "center" ? "Centre" : "Right"}</button>)}
            </div>
          </div>
          <div className="seg small">
            {(["ink", "quiet", "green"] as const).map((tn) => <button key={tn} className={(e.tone ?? "ink") === tn ? "on" : ""} onClick={() => onChange({ tone: tn })}>{tn === "ink" ? "Dark" : tn === "quiet" ? "Grey" : "Green"}</button>)}
          </div>
        </section>
      )}

      {has(["legend", "summary", "jobs", "text"]) && (
        <section className="pcard">
          <label className="ld-field">Heading<input value={e.heading ?? ""} placeholder="(none)" onChange={(ev) => onChange({ heading: ev.target.value }, false)} onBlur={(ev) => onChange({ heading: ev.target.value })} /></label>
          {e.kind === "legend" && <label className="toggle-row"><input type="checkbox" checked={e.counts !== false} onChange={(ev) => onChange({ counts: ev.target.checked })} /><span className="lname">Show how many of each</span></label>}
        </section>
      )}

      {e.kind === "logo" && (
        <section className="pcard">
          <h3>Line up</h3>
          <div className="seg small">
            {(["left", "center", "right"] as const).map((a) => <button key={a} className={(e.align ?? "left") === a ? "on" : ""} onClick={() => onChange({ align: a })}>{a === "left" ? "Left" : a === "center" ? "Centre" : "Right"}</button>)}
          </div>
          <p className="muted small">The organisation's logo, set on the Team page.</p>
        </section>
      )}

      {e.kind === "line" && (
        <section className="pcard">
          <h3>Line</h3>
          <div className="ld-row">
            <label className="ld-num">Weight (pt)<input type="number" min={0.25} max={6} step={0.25} value={e.thickness ?? 0.8} onChange={(ev) => onChange({ thickness: Number(ev.target.value) || 0.8 })} /></label>
            <button className="ghost" onClick={() => onChange(e.h > e.w ? { w: e.h, h: 0 } : { h: e.w, w: 0 })}>{e.h > e.w ? "Make horizontal" : "Make vertical"}</button>
          </div>
          <div className="seg small">
            {(["ink", "rule", "green"] as const).map((c) => <button key={c} className={(e.colour ?? "ink") === c ? "on" : ""} onClick={() => onChange({ colour: c })}>{c === "ink" ? "Dark" : c === "rule" ? "Light grey" : "Green"}</button>)}
          </div>
        </section>
      )}

      {!has(["line", "map"]) && (
        <section className="pcard">
          <label className="toggle-row"><input type="checkbox" checked={!!e.fill} onChange={(ev) => onChange({ fill: ev.target.checked })} /><span className="lname">White background</span></label>
          <label className="toggle-row"><input type="checkbox" checked={!!e.frame} onChange={(ev) => onChange({ frame: ev.target.checked })} /><span className="lname">Border</span></label>
        </section>
      )}
      {e.kind === "map" && (
        <section className="pcard">
          <label className="toggle-row"><input type="checkbox" checked={e.frame !== false} onChange={(ev) => onChange({ frame: ev.target.checked })} /><span className="lname">Border</span></label>
        </section>
      )}

      <div className="ld-actions">
        <button className="ghost" onClick={() => onOrder(1)} title="Bring forward">Forward</button>
        <button className="ghost" onClick={() => onOrder(-1)} title="Send back">Back</button>
        <button className="ghost" onClick={onDuplicate}>Duplicate</button>
        <button className="ghost danger" onClick={onDelete}><Icon name="trash" size={15} />Delete</button>
      </div>
    </>
  );
}
