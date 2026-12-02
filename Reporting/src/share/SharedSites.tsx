// A site layer on a client map link (e.g. one council's mosquito sites):
// the summary and legend in the panel, and the card for a site that's tapped.

import { useMemo, useState, type ReactNode } from "react";
import { CONFIG } from "../config";
import { Icon } from "../ui/Icon";
import { bounds } from "../report/stats";
import type { Bbox } from "../workspace/WorkspaceMap";
import {
  displayValue, filterSites, legend, optionLabel, shapeLegend, siteColour, siteKey, siteLabel, siteShape, siteSize, visitWhen,
  type Site, type SiteLayer,
} from "../layers/sites";
import { layerGeoJson, layerKml, sitesCsvFull, visitsCsv } from "../layers/transfer";
import type { SharedSites } from "./shared";
import type { Visit } from "../layers/sites";

const TZ = CONFIG.timeZone;

export interface SitesView {
  layer: SiteLayer;
  all: Site[];
  shown: Site[];
  visits: Visit[];
  draw: { key: string; colour: string; shape?: string; size?: number; label?: string; geometry: NonNullable<Site["geometry"]> }[];
  bbox: Bbox | null;
  colourBy: string | null;
  dated: boolean;
  panel: ReactNode;
}

/** Everything the shared map needs for its site layer. */
export function useSharedSites(s: SharedSites | null | undefined, conv: (s: SharedSites) => { layer: SiteLayer; sites: Site[] }, opts: { allowDownload: boolean; fileBase: string; dated: boolean; download: (name: string, text: string, type: string) => void }): SitesView | null {
  const base = useMemo(() => (s ? conv(s) : null), [s]); // eslint-disable-line react-hooks/exhaustive-deps
  const [hide, setHide] = useState<string[]>([]); // Colour by values turned off
  const [hideShape, setHideShape] = useState<string[]>([]);
  const [labels, setLabels] = useState(false);
  if (!base || !s) return null;
  const { layer, sites: all } = base;
  const colourBy = layer.style?.colour_by ?? null;
  const shapeBy = layer.style?.shape_by ?? null;
  const rows = legend(layer, all, colourBy);
  const shapes = shapeLegend(layer, all, shapeBy);
  let shown = all;
  if (colourBy && hide.length) shown = filterSites(layer, shown, colourBy, rows.map((r) => r.value).filter((v) => !hide.includes(v)).concat(hide.length === rows.length ? ["\u0000"] : []));
  if (shapeBy && hideShape.length) shown = filterSites(layer, shown, shapeBy, shapes.map((r) => r.value).filter((v) => !hideShape.includes(v)).concat(hideShape.length === shapes.length ? ["\u0000"] : []));
  const visits = s.visits as Visit[];
  const draw = shown.filter((x) => x.geometry).map((x) => ({
    key: siteKey(x.id), colour: siteColour(layer, x, colourBy), shape: siteShape(layer, x, shapeBy), size: siteSize(layer, x, colourBy),
    label: labels ? siteLabel(layer, x) : undefined, geometry: x.geometry!,
  }));
  const bbox = bounds(all.filter((x) => x.geometry).map((x) => ({ type: "Feature", geometry: x.geometry, properties: {} }))) as Bbox | null;
  const visited = all.filter((x) => x.visit_count > 0).length;
  const filterField = s.filter ? layer.fields.find((f) => f.key === s.filter!.field) : null;
  const flip = (list: string[], set: (v: string[]) => void, v: string) => set(list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);
  const hasVisits = layer.visit_fields.length > 0;

  const panel = (
    <>
      <section className="pcard">
        <h3><Icon name="pointer" size={15} />{layer.name}</h3>
        {filterField && <p className="muted small">{filterField.label}: {s.filter!.values.map((v) => optionLabel(filterField, v)).join(", ")}</p>}
        <div className="share-stats">
          <div><b>{all.length.toLocaleString()}</b><span>site{all.length === 1 ? "" : "s"}</span></div>
          {hasVisits && <div><b>{visited.toLocaleString()}</b><span>{opts.dated ? "visited in these dates" : "visited"}</span></div>}
          {hasVisits && <div><b>{(all.length - visited).toLocaleString()}</b><span>not visited</span></div>}
        </div>
        {rows.length > 0 && colourBy && (
          <>
            <p className="legend-head">{[...layer.fields, ...layer.visit_fields].find((f) => f.key === colourBy)?.label ?? colourBy}{layer.fields.some((f) => f.key === colourBy) ? "" : " (latest visit)"}</p>
            <ul className="legend site-legend">
              {rows.map((r) => {
                const on = !hide.includes(r.value);
                return (
                  <li key={`c${r.value}`} className={on ? "" : "off"}>
                    <button className="legend-btn" onClick={() => flip(hide, setHide, r.value)} title={on ? "Hide these" : "Show these"}>
                      <span className={`vis-tick${on ? " on" : ""}`} aria-hidden /><span className="swatch round" style={{ background: r.colour }} />
                      <span className="lname">{r.label}</span><span className="count">{r.n.toLocaleString()}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </>
        )}
        {shapes.length > 0 && shapeBy !== colourBy && (
          <>
            <p className="legend-head">{layer.fields.find((f) => f.key === shapeBy)?.label ?? shapeBy}</p>
            <ul className="legend site-legend shapes">
              {shapes.map((r) => {
                const on = !hideShape.includes(r.value);
                return (
                  <li key={`s${r.value}`} className={on ? "" : "off"}>
                    <button className="legend-btn" onClick={() => flip(hideShape, setHideShape, r.value)} title={on ? "Hide these" : "Show these"}>
                      <span className={`vis-tick${on ? " on" : ""}`} aria-hidden /><span className={`shape-sym ${r.shape}`} style={r.pin ? { background: r.pin } : undefined} />
                      <span className="lname">{r.label}</span><span className="count">{r.n.toLocaleString()}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </>
        )}
        <label className="toggle-row small-row">
          <input type="checkbox" checked={labels} onChange={(e) => setLabels(e.target.checked)} />
          <span>Site names on the map</span>
        </label>
      </section>
      {opts.allowDownload && (
        <section className="pcard">
          <h3><Icon name="download" size={15} />Download sites</h3>
          <div className="btn-row wrap">
            <button className="ghost" onClick={() => opts.download(`${opts.fileBase}_sites.csv`, "﻿" + sitesCsvFull(layer, all), "text/csv")}>Sites (CSV)</button>
            {hasVisits && visits.length > 0 && <button className="ghost" onClick={() => opts.download(`${opts.fileBase}_visits.csv`, "﻿" + visitsCsv(layer, all, visits), "text/csv")}>Visits (CSV)</button>}
            <button className="ghost" onClick={() => opts.download(`${opts.fileBase}_sites.geojson`, layerGeoJson(layer, all, visits), "application/geo+json")}>GeoJSON</button>
            <button className="ghost" onClick={() => opts.download(`${opts.fileBase}_sites.kml`, layerKml(layer, all, visits, colourBy), "application/vnd.google-earth.kml+xml")}>KML</button>
          </div>
          <p className="muted small">Every site in this map, with its visits{opts.dated ? " in these dates" : ""}.</p>
        </section>
      )}
    </>
  );
  return { layer, all, shown, visits, draw, bbox, colourBy, dated: opts.dated, panel };
}

/** The card for a tapped site: its fields, latest visit, and visit history. */
export function SharedSiteCard({ v, site, onClose }: { v: SitesView; site: Site; onClose: () => void }) {
  const { layer } = v;
  const history = v.visits.filter((x) => x.feature_id === site.id).sort((a, b) => (b.visited_at ?? "").localeCompare(a.visited_at ?? ""));
  const vf = layer.visit_fields;
  const last = site.last_visit_id ? { attrs: site.last_attrs, treatments: site.last_treatments } : null;
  return (
    <div className="share-pop site-pop" role="dialog" aria-label="Site details">
      <div className="share-pop-head">
        <span className="swatch round" style={{ background: siteColour(layer, site, v.colourBy) }} />
        <b>{siteLabel(layer, site)}</b>
        <button className="icon-btn sm" onClick={onClose} aria-label="Close"><Icon name="close" size={15} /></button>
      </div>
      <dl className="kv">
        {layer.fields.filter((f) => f.key !== layer.label_field && site.attrs?.[f.key] != null && site.attrs[f.key] !== "").map((f) => (
          <FragmentKV key={f.key} k={f.label} v={displayValue(f, site.attrs[f.key], TZ)} />
        ))}
      </dl>
      {vf.length > 0 && (
        last ? (
          <>
            <p className="visit-when"><b>Latest visit</b> · {visitWhen({ visited_at: site.last_visited_at, date_approx: !!site.last_date_approx }, TZ)}</p>
            <dl className="kv">
              {vf.map((f) => {
                const val = displayValue(f, f.type === "treatments" ? last.treatments : last.attrs?.[f.key], TZ);
                return val ? <FragmentKV key={f.key} k={f.label} v={val} /> : null;
              })}
            </dl>
          </>
        ) : <p className="muted small">No visits recorded{v.dated ? " in these dates" : ""}.</p>
      )}
      {history.length > 1 && (
        <details className="site-history">
          <summary>All {history.length} visits</summary>
          <ul>
            {history.map((h) => (
              <li key={h.id}>
                <b>{visitWhen(h, TZ)}</b>
                <span className="muted small">{vf.map((f) => displayValue(f, f.type === "treatments" ? h.treatments : h.attrs?.[f.key], TZ)).filter(Boolean).join(" · ")}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

function FragmentKV({ k, v }: { k: string; v: string }) {
  return <><dt>{k}</dt><dd>{v}</dd></>;
}
