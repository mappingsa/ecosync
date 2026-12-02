// The page a client sees when they open a shared map link (/map/<token>).
// No sign-in and read-only: just the records the link allows, on a map, with a
// summary, a legend and (if the sharer allowed it) downloads.

import { useEffect, useMemo, useRef, useState } from "react";
import type maplibregl from "maplibre-gl";
import { CONFIG } from "../config";
import { logoUrl, type WorkspaceLayer } from "../data/platform";
import { colourKey, colourMap } from "../report/colours";
import { bounds, methodOf, speciesOf } from "../report/stats";
import { Icon, Logo } from "../ui/Icon";
import { useTheme } from "../ui/theme";
import { fmtArea, fmtLength, heatPoints, keyOf, LAYER_NAMES, toCsv, toGeoJson, toRow, totals, type Item } from "../workspace/logic";
import { WorkspaceMap, type Basemap, type Bbox } from "../workspace/WorkspaceMap";
import { describeRange, loadSharedMap, sharedSiteLayer, toItems, type SharedPayload } from "./shared";
import { SharedSiteCard, useSharedSites } from "./SharedSites";
import { isSiteKey } from "../layers/sites";
import { disclaimerFor, downloadMapPdf, printSites } from "../print/mapPrint";
import { DEFAULT_PURPOSE, fillDisclaimer } from "../print/layout";
import type { PaperSize } from "../print/mapPdf";
import type { TargetRow } from "../data/types";

const LAYERS: WorkspaceLayer[] = ["points", "lines", "polygons", "tracks"];
const LAYER_ICON: Record<WorkspaceLayer, string> = { points: "dot", lines: "line", polygons: "area", tracks: "track" };
const when = (ms: number) => (ms ? new Date(ms).toLocaleString("en-AU", { timeZone: CONFIG.timeZone, dateStyle: "medium", timeStyle: "short" }) : "–");
const clock = (iso: string) => new Date(iso).toLocaleString("en-AU", { timeZone: CONFIG.timeZone, dateStyle: "medium", timeStyle: "short" });

function download(name: string, text: string, type: string) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// The welcome box opens the first time someone opens a link; the "How to use" button
// brings it back. Browser storage can be missing or blocked - then it just opens each visit.
const introKey = (token: string) => `ecosync.intro.${token}`;
function introSeen(token: string) {
  try { return localStorage.getItem(introKey(token)) === "1"; } catch { return false; }
}
function markIntroSeen(token: string) {
  try { localStorage.setItem(introKey(token), "1"); } catch { /* not kept; it opens next visit too */ }
}

/** The "How to use this map" box, like the splash screen of an ArcGIS web app. */
export function MapIntro({ p, logo, hasWork, onClose }: { p: SharedPayload; logo: string | null; hasWork: boolean; onClose: () => void }) {
  const sitesOnly = !!p.sites && !p.jobs.length;
  const ref = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    ref.current?.focus({ preventScroll: true });
    const esc = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, []);
  const steps: { icon: Parameters<typeof Icon>[0]["name"]; title: string; text: string }[] = [
    { icon: "pointer", title: "Move around the map", text: "Drag to move, and scroll or pinch to zoom. The zoom-to-work button, under the + and − buttons, brings you back to all the work." },
    sitesOnly
      ? { icon: "info", title: "See each site", text: "Click or tap a site to see its details, its latest visit and, if shown, every visit in these dates." }
      : { icon: "info", title: "See what was done", text: "Click or tap a point, line or area to see the weed, the control method, the date and time, its size and the GPS accuracy." },
    sitesOnly
      ? { icon: "layers", title: "Legend", text: "The side panel (swipe it up on a phone) shows what the colours and shapes mean. Tap a legend row to hide or show those sites. Switch between aerial imagery and streets there too." }
      : { icon: "layers", title: "Layers and legend", text: "The side panel (swipe it up on a phone) turns points, lines, areas and tracks on or off. Colours show the weed and method, as in the legend. Switch between aerial imagery and streets there too." },
    { icon: "printer", title: "Print a map", text: "Make an A4 or A3 PDF of the view you're looking at, with a legend and summary, from the PDF map buttons in the panel." },
  ];
  if (p.allow_download) steps.push({ icon: "download", title: "Download the data", text: "Download the records showing as a CSV spreadsheet or GeoJSON for your own GIS." });
  return (
    <div className="intro-back" role="presentation" onClick={onClose}>
      <div className="intro" role="dialog" aria-modal="true" aria-labelledby="intro-title" onClick={(e) => e.stopPropagation()}>
        <div className="intro-head">
          {logo ? <span className="org-badge"><img src={logo} alt={p.org?.name ?? ""} /></span> : <Logo size={34} />}
          <div>
            <h2 id="intro-title">{p.title}</h2>
            <span className="muted">{p.org?.name}{p.org?.name ? " · " : ""}{describeRange(p.from, p.to)}</span>
          </div>
        </div>
        {p.message && <p className="intro-message">{p.message}</p>}
        <p className="intro-lead">
          {sitesOnly
            ? `This map shows ${p.sites!.layer.name.toLowerCase()} and the visits recorded in the field`
            : hasWork ? "This map shows the weed control work recorded in the field" : "This map will show the weed control work as it's recorded in the field"}
          {p.jobs.length ? ` for ${p.jobs.map((j) => j.job_number).join(", ")}` : ""}.
          {!p.to && " It updates as new work comes in; use refresh at the bottom of the panel to see the latest."}
        </p>
        <h3>How to use this map</h3>
        <ol className="intro-steps">
          {steps.map((s) => (
            <li key={s.title}><span className="intro-ico"><Icon name={s.icon} size={16} /></span><div><b>{s.title}</b><span>{s.text}</span></div></li>
          ))}
        </ol>
        <p className="muted small intro-note">The map is read-only. Positions come from GPS in the field; please read the disclaimer at the bottom of the panel before relying on them.</p>
        <div className="intro-foot">
          <span className="share-made"><Logo size={14} />Recorded and mapped with EcoSync</span>
          <button ref={ref} className="primary" onClick={onClose}>Open the map</button>
        </div>
      </div>
    </div>
  );
}

export function SharedMap({ token }: { token: string }) {
  const [theme, toggleTheme] = useTheme();
  const [data, setData] = useState<{ p: SharedPayload; items: Item[]; targets: TargetRow[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const [visible, setVisible] = useState<Record<WorkspaceLayer, boolean>>({ points: true, lines: true, polygons: true, tracks: true });
  const [basemap, setBasemap] = useState<Basemap>("imagery");
  const [selected, setSelected] = useState<string | null>(null);
  const [fit, setFit] = useState<{ bbox: Bbox; n: number } | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [heatOn, setHeatOn] = useState(false);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const [pdfBusy, setPdfBusy] = useState(false);
  const [pdfError, setPdfError] = useState<string | null>(null);
  const [intro, setIntro] = useState(false);
  const closeIntro = () => { markIntroSeen(token); setIntro(false); };

  const zoomTo = (b: Bbox | null) => b && setFit((f) => ({ bbox: b, n: (f?.n ?? 0) + 1 }));

  async function load(first: boolean) {
    setBusy(true);
    try {
      const p = await loadSharedMap(token);
      const { items, targets } = toItems(p);
      setData({ p, items, targets });
      setError(null);
      document.title = `${p.title} · ${p.org?.name ?? "EcoSync"}`;
      if (first) {
        const sb = p.sites?.features.filter((x) => x.geometry).map((x) => ({ type: "Feature" as const, geometry: x.geometry, properties: {} })) ?? [];
        zoomTo(bounds([...items.map((i) => i.f), ...sb]));
      }
      // the welcome box, unless the sharer switched it off for this link or it's been seen here
      if (first && p.show_intro !== false && !introSeen(token)) setIntro(true);
    } catch (e: any) {
      setError(e.message ?? String(e));
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => { load(true); }, [token]); // eslint-disable-line react-hooks/exhaustive-deps

  const items = data?.items ?? [];
  const targets = data?.targets ?? [];
  const p = data?.p;
  const shown = useMemo(() => items.filter((i) => visible[i.layer]), [items, visible]);
  const colours = useMemo(() => {
    const pairs = new Map<string, { species: string; method: string }>();
    for (const i of items) {
      if (i.layer === "tracks") continue;
      const species = speciesOf(i.f.properties), method = methodOf(i.f.properties, targets);
      pairs.set(colourKey(species, method), { species, method });
    }
    return colourMap([...pairs.values()], targets);
  }, [items, targets]);
  const counts = useMemo(() => {
    const c: Record<WorkspaceLayer, number> = { points: 0, lines: 0, polygons: 0, tracks: 0 };
    for (const i of items) c[i.layer]++;
    return c;
  }, [items]);
  const tot = useMemo(() => totals(shown), [shown]);
  const legend = useMemo(() => {
    const m = new Map<string, { species: string; method: string; n: number }>();
    for (const i of shown) {
      if (i.layer === "tracks") continue;
      const r = toRow(i, targets);
      const k = colourKey(r.species, r.method);
      const e = m.get(k) ?? { species: r.species, method: r.method, n: 0 };
      e.n++;
      m.set(k, e);
    }
    return [...m.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [shown, targets]);
  const heat = useMemo(() => (heatOn ? { features: heatPoints(items), radius: 20 } : null), [heatOn, items]);
  const byKey = useMemo(() => new Map(shown.map((i) => [keyOf(i), i])), [shown]);
  const sel = selected ? byKey.get(selected) ?? null : null;
  const selRow = sel ? toRow(sel, targets) : null;
  const fileBase = (p?.title ?? "map").replace(/[^\w.-]+/g, "_").slice(0, 60);
  const sv = useSharedSites(p?.sites, sharedSiteLayer, { allowDownload: !!p?.allow_download, fileBase, dated: !!(p?.from || p?.to), download });
  const selSite = sv && isSiteKey(selected) ? sv.all.find((x) => `site:${x.id}` === selected) ?? null : null;
  const workBox = (): Bbox | null => {
    const b = bounds(shown.map((i) => i.f)) as Bbox | null;
    const c = sv?.bbox ?? null;
    if (!b) return c;
    if (!c) return b;
    return [Math.min(b[0], c[0]), Math.min(b[1], c[1]), Math.max(b[2], c[2]), Math.max(b[3], c[3])] as Bbox;
  };
  const logo = logoUrl(p?.org?.logo_path);

  async function pdf(paper: PaperSize) {
    const map = mapRef.current;
    if (!map || !p) return;
    setPdfBusy(true);
    setPdfError(null);
    try {
      const b = map.getBounds();
      await downloadMapPdf({
        paper,
        bounds: [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()],
        items: shown,
        targets,
        colours,
        basemap,
        sites: sv && sv.shown.length ? [printSites(sv.layer, sv.shown, sv.colourBy, sv.draw.some((x) => !!x.label))] : [],
        title: p.title,
        subtitle: [p.org?.name, describeRange(p.from, p.to)].filter(Boolean).join(" · "),
        orgLogoUrl: logo,
        orgName: p.org?.name ?? "",
        jobs: p.jobs.map((j) => [j.job_number, j.address].filter(Boolean).join(" · ")),
        note: p.message,
        disclaimer: p.org?.disclaimer ?? null,
        compiled: p.generated_at.slice(0, 10),
      });
    } catch (e: any) {
      setPdfError(`Couldn't make the PDF: ${e.message ?? e}`);
    } finally {
      setPdfBusy(false);
    }
  }

  if (!data) {
    return (
      <div className="share-msg">
        <Logo size={40} />
        {busy ? <p><span className="spinner" />Opening map…</p> : (
          <>
            <h1>This map can't be shown</h1>
            <p className="muted">{error}</p>
            <button className="ghost" onClick={() => load(true)}><Icon name="refresh" size={15} />Try again</button>
          </>
        )}
      </div>
    );
  }

  return (
    <div className="app share">
      <header className="topbar share-top">
        <div className="brand">
          {logo ? <span className="org-badge"><img src={logo} alt={p!.org?.name ?? ""} /></span> : <Logo />}
          <div className="share-title">
            <h1>{p!.title}</h1>
            <span>{p!.org?.name}{p!.org?.name ? " · " : ""}{describeRange(p!.from, p!.to)}</span>
          </div>
        </div>
        <div className="topbar-right">
          <button className="ghost help-btn" onClick={() => setIntro(true)} title="How to use this map"><Icon name="info" size={16} /><span>How to use</span></button>
          <span className="share-by" title="Spray records captured and mapped with EcoSync">
            <span className="share-by-txt">Data from</span><Logo size={22} /><b>EcoSync</b>
          </span>
          <button className="icon-btn" onClick={toggleTheme} title={theme === "dark" ? "Light mode" : "Dark mode"} aria-label="Switch light or dark mode">
            <Icon name={theme === "dark" ? "sun" : "moon"} />
          </button>
        </div>
      </header>

      <div className="ws share-ws">
        <aside className={`ws-panel ${sheetOpen ? "open" : ""}`}>
          <button className="sheet-handle" onClick={() => setSheetOpen(!sheetOpen)} aria-label={sheetOpen ? "Close panel" : "Open panel"}><span /></button>
          <div className="pbody">
            {p!.message && <section className="pcard share-message"><p>{p!.message}</p></section>}

            {sv?.panel}

            {p!.jobs.length > 0 && <section className="pcard">
              <h3><Icon name="report" size={15} />Work shown{!p!.to && <span className="h-note live-note"><i />live</span>}</h3>
              <div className="share-stats">
                {counts.points > 0 && <div><b>{tot.points.toLocaleString()}</b><span>points treated</span></div>}
                {counts.polygons > 0 && <div><b>{fmtArea(tot.areaM2)}</b><span>{tot.areas.toLocaleString()} area{tot.areas === 1 ? "" : "s"}</span></div>}
                {counts.lines > 0 && <div><b>{fmtLength(tot.lengthM)}</b><span>{tot.lines.toLocaleString()} line{tot.lines === 1 ? "" : "s"}</span></div>}
                {counts.tracks > 0 && <div><b>{fmtLength(tot.trackM)}</b><span>tracked</span></div>}
                {!items.length && <p className="muted small">No work recorded for these dates yet.</p>}
              </div>
              <ul className="share-jobs">
                {p!.jobs.map((j) => (
                  <li key={j.job_number}><b>{j.job_number}</b>{j.address && <div className="muted small">{j.address}</div>}</li>
                ))}
              </ul>
            </section>}

            {p!.jobs.length > 0 && <section className="pcard">
              <h3><Icon name="layers" size={15} />Layers</h3>
              <ul className="layer-list">
                {LAYERS.filter((l) => counts[l] > 0).map((l) => (
                  <li key={l}>
                    <label className="toggle-row">
                      <input type="checkbox" checked={visible[l]} onChange={(e) => setVisible({ ...visible, [l]: e.target.checked })} />
                      <span className={`lsym ${LAYER_ICON[l]}`} />
                      <span className="lname">{LAYER_NAMES[l]}</span>
                      <span className="count">{counts[l].toLocaleString()}</span>
                    </label>
                  </li>
                ))}
              </ul>
              {items.length > 0 && (
                <div className="heat-row">
                  <label className="toggle-row">
                    <input type="checkbox" checked={heatOn} onChange={(e) => setHeatOn(e.target.checked)} />
                    <span className="lsym heat" />
                    <span className="lname">Heat map</span>
                  </label>
                </div>
              )}
              {legend.length > 0 && (
                <ul className="legend">
                  {legend.map(([k, l]) => (
                    <li key={k}><span className="swatch" style={{ background: colours.get(k) }} /><span className="lname">{l.species}<em>{l.method}</em></span><span className="count">{l.n.toLocaleString()}</span></li>
                  ))}
                </ul>
              )}
            </section>}

            <section className="pcard">
              <h3><Icon name="map" size={15} />Basemap</h3>
              <div className="seg small">
                <button className={basemap === "imagery" ? "on" : ""} onClick={() => setBasemap("imagery")}>Imagery</button>
                <button className={basemap === "streets" ? "on" : ""} onClick={() => setBasemap("streets")}>Streets</button>
              </div>
            </section>

            {(items.length > 0 || (sv?.all.length ?? 0) > 0) && (
              <section className="pcard">
                <h3><Icon name="report" size={15} />PDF map</h3>
                <div className="btn-row">
                  <button className="ghost" disabled={pdfBusy} onClick={() => pdf("A4")}>A4</button>
                  <button className="ghost" disabled={pdfBusy} onClick={() => pdf("A3")}>A3</button>
                </div>
                <p className="muted small">{pdfBusy ? <><span className="spinner" />Drawing the map…</> : pdfError ?? "A printable map of this view, with legend and summary."}</p>
              </section>
            )}

            {p!.allow_download && items.length > 0 && (
              <section className="pcard">
                <h3><Icon name="download" size={15} />Download</h3>
                <div className="btn-row">
                  <button className="ghost" onClick={() => download(`${fileBase}.csv`, toCsv(shown, targets, CONFIG.timeZone), "text/csv")}>CSV</button>
                  <button className="ghost" onClick={() => download(`${fileBase}.geojson`, toGeoJson(shown, targets, CONFIG.timeZone), "application/geo+json")}>GeoJSON</button>
                </div>
                <p className="muted small">The records showing, for a spreadsheet or GIS.</p>
              </section>
            )}

            <p className="share-foot">
              {busy ? <><span className="spinner" />Updating…</> : <>As at {clock(p!.generated_at)} · <button className="link" onClick={() => load(false)}>refresh</button></>}
              <br />
              <span className="share-made"><Logo size={14} />Recorded and mapped with EcoSync{p!.org?.name ? ` by ${p!.org.name}` : ""}</span>
            </p>
            <p className="share-disclaimer">{fillDisclaimer(disclaimerFor({ disclaimer: p!.org?.disclaimer, orgName: p!.org?.name ?? "" }), {
              org: p!.org?.name ?? "", compiled: new Date(p!.generated_at).toLocaleDateString("en-AU", { timeZone: CONFIG.timeZone, day: "numeric", month: "long", year: "numeric" }),
              ref: p!.jobs.map((j) => j.job_number).join(", "), purpose: DEFAULT_PURPOSE,
            })}</p>
          </div>
        </aside>

        <div className="ws-stage">
          <WorkspaceMap
            items={shown}
            colours={colours}
            targets={targets}
            visible={visible}
            basemap={basemap}
            selected={selected}
            onSelect={setSelected}
            measuring={false}
            measureCoords={[]}
            onMeasureClick={() => undefined}
            heat={heat}
            fit={fit}
            onMap={(m) => (mapRef.current = m)}
            sites={sv?.draw}
          />

          <div className="navctl">
            <button onClick={() => mapRef.current?.zoomIn()} title="Zoom in" aria-label="Zoom in"><Icon name="plus" /></button>
            <button onClick={() => mapRef.current?.zoomOut()} title="Zoom out" aria-label="Zoom out"><Icon name="minus" /></button>
            <button onClick={() => zoomTo(workBox())} disabled={!shown.length && !sv?.all.length} title="Zoom to the work" aria-label="Zoom to the work"><Icon name="extent" /></button>
          </div>

          {intro && <MapIntro p={p!} logo={logo} hasWork={items.length > 0} onClose={closeIntro} />}

          {selSite && sv && <SharedSiteCard v={sv} site={selSite} onClose={() => setSelected(null)} />}

          {selRow && sel && (
            <div className="share-pop" role="dialog" aria-label="Record details">
              <div className="share-pop-head">
                {selRow.layer !== "tracks" && <span className="swatch" style={{ background: colours.get(colourKey(selRow.species, selRow.method)) }} />}
                <b>{selRow.layer === "tracks" ? "Track" : selRow.species || LAYER_NAMES[selRow.layer]}</b>
                <button className="icon-btn sm" onClick={() => setSelected(null)} aria-label="Close"><Icon name="close" size={15} /></button>
              </div>
              <dl className="kv">
                {selRow.layer !== "tracks" && <><dt>Method</dt><dd>{selRow.method}</dd></>}
                <dt>Job</dt><dd>{selRow.job}</dd>
                <dt>{selRow.layer === "tracks" ? "Started" : "When"}</dt><dd>{when(selRow.time)}</dd>
                {selRow.size != null && <><dt>{selRow.layer === "polygons" ? "Area" : "Length"}</dt><dd>{selRow.layer === "polygons" ? fmtArea(selRow.size) : fmtLength(selRow.size)}</dd></>}
                {selRow.accuracy != null && <><dt>GPS accuracy</dt><dd>{selRow.accuracy.toFixed(2)} m</dd></>}
              </dl>
              {sel.f.properties.notes ? <p className="notes">{String(sel.f.properties.notes)}</p> : null}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
