import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { CONFIG } from "../config";
import { areaM2, lengthM } from "../report/stats";
import type { PlatformSource } from "../data/platform";
import { keptNote } from "../data/fieldSource";
import type { Geometry } from "../data/types";
import { Icon } from "../ui/Icon";
import { fromLocalInput, toLocalInput } from "../workspace/edit";
import {
  cleanValues, colourFields, displayValue, hasVisits, legend, optionSize, shapeLegend, siteLabel, SIZES, SHAPES, SYMBOL_COLOURS, symbologyEmpty, treatmentText, validate, visitWhen,
  type Shape, type Symbology,
  type FieldDef, type Product, type Site, type SiteLayer, type SitePhoto, type Treatment, type Values, type Visit,
} from "./sites";

const TZ = CONFIG.timeZone;
const NOTHING = "\u0000"; // legend filter value that matches no site ("all off")
/** Where a site is: a point's coordinates, or a line's length / an area's size. */
export const fmtCoord = (g: Geometry | null) => {
  if (!g) return "";
  if (g.type === "Point") {
    const [x, y] = g.coordinates as number[];
    return `${y.toFixed(6)}, ${x.toFixed(6)}`;
  }
  const f = { type: "Feature" as const, geometry: g, properties: {} };
  if (g.type === "LineString" || g.type === "MultiLineString") {
    const m = lengthM(f);
    return `line, ${m >= 1000 ? `${(m / 1000).toFixed(2)} km` : `${m.toFixed(0)} m`}`;
  }
  const a = areaM2(f);
  return `area, ${a >= 10000 ? `${(a / 10000).toFixed(2)} ha` : `${a.toFixed(0)} m²`}`;
};

/** A phone photo made smaller before it's sent: longest side 2000 px, JPEG. */
export async function shrinkImage(file: File, max = 2000): Promise<Blob> {
  if (!/^image\/(jpeg|png|webp|heic|heif)/i.test(file.type)) return file;
  try {
    const bmp = await createImageBitmap(file);
    const k = Math.min(1, max / Math.max(bmp.width, bmp.height));
    if (k === 1 && file.type === "image/jpeg" && file.size < 1.5e6) return file;
    const c = document.createElement("canvas");
    c.width = Math.round(bmp.width * k);
    c.height = Math.round(bmp.height * k);
    c.getContext("2d")!.drawImage(bmp, 0, 0, c.width, c.height);
    return await new Promise<Blob>((ok) => c.toBlob((b) => ok(b ?? file), "image/jpeg", 0.85));
  } catch {
    return file; // a browser that can't read it: send it as it is
  }
}

// ---------------------------------------------------------------------------
// The layer's entry in the Layers panel
// ---------------------------------------------------------------------------

interface LayerEntryProps {
  layer: SiteLayer;
  sites: Site[] | null;
  shown: number;
  visible: boolean;
  colourBy: string | null;
  filter: string[];
  /** sites before the shape filter, for the shape legend's counts */
  shapeBy: string | null;
  shapeFilter: string[];
  onShapeFilter: (values: string[]) => void;
  canEdit: boolean;
  adding: boolean;
  /** this person's symbol changes (colours, shapes, size) */
  sym: Symbology | null;
  onSym: (s: Symbology | null) => void;
  /** owners: save the symbol changes to the layer for everyone */
  onSaveSymbols?: () => void;
  savingSymbols?: boolean;
  onVisible: (v: boolean) => void;
  onColourBy: (key: string | null) => void;
  labels: boolean;
  onLabels: (on: boolean) => void;
  onFilter: (values: string[]) => void;
  onAdd: () => void;
  onFind: (q: string) => void;
  onDownload: (format: ExportFormat) => void;
  /** the round summary (per council, for some dates) */
  onSummary?: () => void;
  downloading?: boolean;
}

export type ExportFormat = "shp" | "geojson" | "kml" | "csv" | "visits";
const EXPORTS: { format: ExportFormat; label: string; note: (l: SiteLayer) => string }[] = [
  { format: "shp", label: "Shapefile (.zip)", note: (l) => `ArcGIS, QGIS.${hasVisits(l) ? " Visits as a table that joins on SITE_ID." : ""}` },
  { format: "geojson", label: "GeoJSON", note: (l) => `Web maps, QGIS.${hasVisits(l) ? " Each site's visits included." : ""}` },
  { format: "kml", label: "KML", note: (l) => `Google Earth: coloured as on the map${hasVisits(l) ? ", visit history in each pop-up" : ""}.` },
  { format: "csv", label: "Sites (CSV)", note: (l) => `Excel: one row per site${hasVisits(l) ? " with its latest visit" : ""}.` },
  { format: "visits", label: "Visits (CSV)", note: () => "Excel: one row per visit, with Site ID." },
];

/** A site layer: on/off, colour by a pick list, the legend (tap a row to show only those), find, add, download. */
export function SiteLayerEntry(p: LayerEntryProps) {
  const [q, setQ] = useState("");
  const [dl, setDl] = useState(false); // the download menu is open
  const [pick, setPick] = useState<{ key: string; label: string } | null>(null); // the legend row being changed ("<field>:<value>")
  const sym = p.sym ?? {};
  const setColour = (key: string, c: string) => {
    if (key.endsWith(":")) p.onSym({ ...sym, none: c });
    // colouring by the Shape by field itself: this is its colour, so take off any fixed colour
    else if (key.startsWith(`${p.shapeBy}:`)) p.onSym({ ...sym, colours: { ...sym.colours, [key]: c }, pins: { ...sym.pins, [key]: null } });
    else p.onSym({ ...sym, colours: { ...sym.colours, [key]: c } });
  };
  const setPin = (key: string, c: string | null) => p.onSym({ ...sym, pins: { ...sym.pins, [key]: c } });
  const setShape = (key: string, sh: Shape) => p.onSym({ ...sym, shapes: { ...sym.shapes, [key]: sh } });
  const setValueSize = (key: string, z: number) => p.onSym({ ...sym, sizes: { ...sym.sizes, [key]: z } });
  const fieldLabel = (k: string | null) => [...p.layer.fields, ...p.layer.visit_fields].find((f) => f.key === k)?.label ?? k ?? "";
  const open = (key: string, label: string) => setPick(pick?.key === key ? null : { key, label });
  /** Colour, shape and size for one legend value. Colour needs Colour by on the same field; shape needs Shape by on it. */
  const picker = (rowKey: string, cur: { colour?: string; shape?: Shape; pin?: string }) => {
    if (!pick || pick.key !== rowKey) return null;
    const fk = rowKey.slice(0, rowKey.indexOf(":"));
    const value = rowKey.slice(rowKey.indexOf(":") + 1);
    const none = value === "";
    const canColour = fk === p.colourBy;
    const canShape = !none && fk === (p.shapeBy ?? "");
    const z = sym.sizes?.[rowKey] ?? optionSize(p.layer, fk, value);
    return (
      <div className="sym-pick" role="group" aria-label={`Change ${pick.label}`}>
        <div className="sym-sec">
          <span className="sym-h">Colour</span>
          {canColour
            ? SYMBOL_COLOURS.map((c) => <button key={c} type="button" className={`sym-c${cur.colour?.toLowerCase() === c.toLowerCase() ? " on" : ""}`} style={{ background: c }} title={c} onClick={() => setColour(rowKey, c)} />)
            : SYMBOL_COLOURS.map((c) => <button key={c} type="button" className={`sym-c${cur.pin?.toLowerCase() === c.toLowerCase() ? " on" : ""}`} style={{ background: c }} title={c} onClick={() => setPin(rowKey, c)} />)}
        </div>
        {!canColour && (
          <p className="muted small sym-pin-note">
            {cur.pin
              ? <>These stay this colour whatever Colour by is. <button type="button" className="link small" onClick={() => setPin(rowKey, null)}>Use Colour by instead</button></>
              : <>Pick a colour to keep these one colour whatever Colour by is{p.colourBy ? ` (now ${fieldLabel(p.colourBy)})` : ""}.</>}
          </p>
        )}
        {canShape && (
          <div className="sym-sec">
            <span className="sym-h">Shape</span>
            {SHAPES.map((sh) => <button key={sh} type="button" className={`sym-s${cur.shape === sh ? " on" : ""}`} title={sh} onClick={() => setShape(rowKey, sh)}><span className={`shape-sym ${sh}`} /></button>)}
          </div>
        )}
        {!none && (
          <div className="sym-sec">
            <span className="sym-h">Size</span>
            {SIZES.map((s, i) => (
              <button key={s} type="button" className={`sym-z${z === s ? " on" : ""}`} title={`${Math.round(s * 100)}%`} onClick={() => setValueSize(rowKey, s)}>
                <span className="dot" style={{ width: 6 + i * 3, height: 6 + i * 3 }} />
              </button>
            ))}
          </div>
        )}
        <button type="button" className="link small sym-done" onClick={() => setPick(null)}>Done</button>
      </div>
    );
  };
  const rows = useMemo(() => (p.sites ? legend(p.layer, p.sites, p.colourBy) : []), [p.layer, p.sites, p.colourBy]);
  const fields = colourFields(p.layer);
  const shapes = useMemo(() => (p.sites ? shapeLegend(p.layer, p.sites, p.shapeBy) : []), [p.layer, p.sites, p.shapeBy]);
  const same = !!p.colourBy && p.colourBy === p.shapeBy; // one legend shows both
  /** Turn one legend group off or on. [] = all on; NOTHING keeps "all off" from reading as all on. */
  const flip = (all: string[], shown: string[], v: string) => {
    const cur = shown.length ? shown.filter((x) => x !== NOTHING) : all;
    const next = cur.includes(v) ? cur.filter((x) => x !== v) : [...cur, v];
    return next.length === 0 ? [NOTHING] : all.every((x) => next.includes(x)) ? [] : next;
  };
  return (
    <li className="site-layer">
      <label className="toggle-row">
        <input type="checkbox" checked={p.visible} onChange={(e) => p.onVisible(e.target.checked)} />
        <span className="lsym site" />
        <span className="lname">{p.layer.name}</span>
        <span className="count">{p.sites == null ? "…" : p.shown === p.sites.length ? p.sites.length.toLocaleString() : `${p.shown} of ${p.sites.length}`}</span>
      </label>
      {p.visible && p.sites && (
        <div className="site-layer-body">
          {fields.length > 0 && (
            <label className="inline-select">
              <span>Colour by</span>
              <select value={p.colourBy ?? ""} onChange={(e) => { p.onColourBy(e.target.value || null); p.onFilter([]); }}>
                <option value="">(one colour)</option>
                {fields.map((f) => <option key={f.key} value={f.key}>{f.label}</option>)}
              </select>
            </label>
          )}
          <ul className="legend site-legend">
            {rows.map((r) => {
              const on = p.filter.length === 0 || p.filter.includes(r.value);
              const key = `${p.colourBy ?? ""}:${r.value}`;
              return (
                <li key={r.label} className={on ? "" : "off"}>
                  <div className="legend-row">
                    <button className="sym-btn" onClick={() => p.colourBy && open(key, r.label)} disabled={!p.colourBy} title={p.colourBy ? "Change colour and size" : undefined}>
                      {same
                        ? <span className={`shape-sym ${shapes.find((x) => x.value === r.value)?.shape ?? "circle"}`} style={{ background: r.colour }} />
                        : <span className="swatch round" style={{ background: r.colour }} />}
                    </button>
                    <button className="legend-btn" onClick={() => p.colourBy && p.onFilter(flip(rows.map((x) => x.value), p.filter, r.value))} disabled={!p.colourBy} title={p.colourBy ? (on ? "Hide these" : "Show these") : undefined}>
                      {p.colourBy && <span className={`vis-tick${on ? " on" : ""}`} aria-hidden />}
                      <span className="lname">{r.label}</span>
                      <span className="count">{r.n.toLocaleString()}</span>
                    </button>
                  </div>
                  {picker(key, { colour: r.colour, shape: same ? shapes.find((x) => x.value === r.value)?.shape : undefined })}
                </li>
              );
            })}
          </ul>
          {shapes.length > 0 && !same && (
            <ul className="legend site-legend shapes">
              {shapes.map((r) => {
                const on = p.shapeFilter.length === 0 || p.shapeFilter.includes(r.value);
                const key = `${p.shapeBy}:${r.value}`;
                return (
                  <li key={r.label} className={on ? "" : "off"}>
                    <div className="legend-row">
                      <button className="sym-btn" onClick={() => r.value !== "" && open(key, r.label)} disabled={r.value === ""} title="Change shape, colour and size">
                        <span className={`shape-sym ${r.shape}`} style={r.pin ? { background: r.pin } : undefined} />
                      </button>
                      <button className="legend-btn" onClick={() => p.onShapeFilter(flip(shapes.map((x) => x.value), p.shapeFilter, r.value))} title={on ? "Hide these" : "Show these"}>
                        <span className={`vis-tick${on ? " on" : ""}`} aria-hidden />
                        <span className="lname">{r.label}</span>
                        <span className="count">{r.n.toLocaleString()}</span>
                      </button>
                    </div>
                    {picker(key, { shape: r.shape, pin: r.pin })}
                  </li>
                );
              })}
            </ul>
          )}
          {(p.filter.length > 0 || p.shapeFilter.length > 0) && <button className="link small" onClick={() => { p.onFilter([]); p.onShapeFilter([]); }}>Show all</button>}
          <label className="toggle-row small-row">
            <input type="checkbox" checked={p.labels} onChange={(e) => p.onLabels(e.target.checked)} />
            <span>Labels ({fieldLabel(p.layer.label_field ?? null) || "site name"})</span>
          </label>
          <div className="sym-size" role="group" aria-label="Symbol size">
            <span>Size</span>
            {SIZES.map((z, i) => (
              <button key={z} type="button" className={(p.layer.style?.size ?? 1) === z ? "on" : ""} onClick={() => p.onSym({ ...sym, size: z === 1 ? undefined : z })} title={`${Math.round(z * 100)}%`}>
                <span className="dot" style={{ width: 6 + i * 3, height: 6 + i * 3 }} />
              </button>
            ))}
          </div>
          <p className="muted small sym-help">Tap a name in the legend to hide or show those sites. Tap its symbol to change colour, shape or size. Size here changes the whole layer.</p>
          {!symbologyEmpty(p.sym) && (
            <p className="sym-note small">
              Changed on this device.{" "}
              {p.onSaveSymbols && <button className="link small" onClick={p.onSaveSymbols} disabled={p.savingSymbols}>{p.savingSymbols ? "Saving…" : "Save for everyone"}</button>}
              {p.onSaveSymbols && " · "}
              <button className="link small" onClick={() => p.onSym(null)}>Reset</button>
            </p>
          )}
          <form className="site-find" onSubmit={(e) => { e.preventDefault(); p.onFind(q); }}>
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a site (e.g. R1L65)" />
            <button type="submit" className="ghost" disabled={!q.trim()}><Icon name="search" size={15} /></button>
          </form>
          <div className="btn-row">
            {p.canEdit && (
              <button className={p.adding ? "primary" : "ghost"} onClick={p.onAdd}>
                <Icon name={p.layer.geometry_type === "point" ? "plus" : p.layer.geometry_type === "line" ? "addLine" : "addArea"} size={15} />
                {p.adding ? (p.layer.geometry_type === "point" ? "Tap the map…" : "Drawing…") : p.layer.geometry_type === "point" ? "Add site" : p.layer.geometry_type === "line" ? "Draw line" : "Draw area"}
              </button>
            )}
            {p.onSummary && <button className="ghost" onClick={p.onSummary} title="What was inspected, per council, for some dates - to print or save as PDF"><Icon name="report" size={15} />Summary</button>}
            <button className={dl ? "primary" : "ghost"} onClick={() => setDl(!dl)} disabled={p.downloading} aria-expanded={dl}>
              {p.downloading ? <><span className="spinner" />Preparing…</> : <><Icon name="download" size={15} />Download</>}
            </button>
          </div>
          {dl && !p.downloading && (
            <div className="dl-menu" role="menu">
              {EXPORTS.filter((x) => x.format !== "visits" || hasVisits(p.layer)).map((x) => (
                <button key={x.format} type="button" role="menuitem" onClick={() => { setDl(false); p.onDownload(x.format); }}>
                  <b>{x.label}</b><span>{x.note(p.layer)}</span>
                </button>
              ))}
              <p className="muted small">Everything in the layer, whatever the legend is showing.</p>
            </div>
          )}
        </div>
      )}
    </li>
  );
}

// ---------------------------------------------------------------------------
// Field inputs
// ---------------------------------------------------------------------------

function TreatmentRows({ value, products, onChange }: { value: Treatment[]; products: Product[]; onChange: (v: Treatment[]) => void }) {
  const list = value.length ? value : [];
  const set = (i: number, t: Partial<Treatment>) => onChange(list.map((x, k) => (k === i ? { ...x, ...t } : x)));
  const unitText = (u: string) => (u === "count" ? "no." : u);
  return (
    <div className="treat-rows">
      {list.map((t, i) => {
        const prod = products.find((p) => p.id === t.product_id || p.name === t.product);
        return (
          <div key={i} className="treat-row">
            <select value={prod?.id ?? ""} onChange={(e) => {
              const np = products.find((p) => p.id === e.target.value);
              set(i, np ? { product_id: np.id, product: np.name, unit: np.unit } : { product_id: null, product: "" });
            }}>
              <option value="">Product…</option>
              {products.filter((p) => p.active || p.id === prod?.id).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
            <input
              type="number" inputMode="decimal" min={0} step={t.unit === "count" ? 1 : "any"}
              value={t.amount == null ? "" : String(t.amount)}
              onChange={(e) => set(i, { amount: e.target.value === "" ? null : (e.target.value as unknown as number) })}
              placeholder="amount"
            />
            <span className="amt-unit">{unitText(t.unit || prod?.unit || "")}</span>
            <button type="button" className="icon-btn" onClick={() => onChange(list.filter((_, k) => k !== i))} title="Remove"><Icon name="close" size={14} /></button>
            {prod?.rate_notes && <p className="field-note">{prod.rate_notes}</p>}
          </div>
        );
      })}
      <button type="button" className="ghost small" onClick={() => onChange([...list, { product_id: null, product: "", amount: null, unit: "" }])}>
        <Icon name="plus" size={14} />Add a product
      </button>
    </div>
  );
}

function FieldInput({ f, value, error, products, onChange }: { f: FieldDef; value: unknown; error?: string; products: Product[]; onChange: (v: unknown) => void }) {
  const label = <span>{f.label}{f.required && <em className="req"> *</em>}{f.unit && <em className="f-unit"> ({f.unit})</em>}</span>;
  if (f.type === "photos") return null; // the form handles photos itself
  const input = (() => {
  switch (f.type) {
    case "choice":
      // big buttons for short lists (easy with a gloved finger), a drop-down for long ones
      return (f.options?.length ?? 0) <= 4 ? (
        <div className="choice-btns">
          {f.options!.map((o) => (
            <button type="button" key={o.value} className={value === o.value ? "on" : ""} onClick={() => onChange(value === o.value ? "" : o.value)}>
              {o.colour && <span className="swatch round" style={{ background: o.colour }} />}{o.label ?? o.value}
            </button>
          ))}
        </div>
      ) : (
        <select value={value == null ? "" : String(value)} onChange={(e) => onChange(e.target.value)}>
          <option value="">(none)</option>
          {f.options?.map((o) => <option key={o.value} value={o.value}>{o.label ?? o.value}</option>)}
        </select>
      );
    case "longtext":
      return <textarea rows={3} value={value == null ? "" : String(value)} onChange={(e) => onChange(e.target.value)} />;
    case "number":
    case "integer":
      return (
        <input type="number" inputMode={f.type === "integer" ? "numeric" : "decimal"} step={f.type === "integer" ? 1 : "any"} min={f.min} max={f.max}
          value={value == null ? "" : String(value)} onChange={(e) => onChange(e.target.value)} />
      );
    case "date":
      return <input type="date" value={value == null ? "" : String(value).slice(0, 10)} onChange={(e) => onChange(e.target.value)} />;
    case "datetime":
      return <input type="datetime-local" value={value ? toLocalInput(Date.parse(String(value)), TZ) : ""} onChange={(e) => onChange(e.target.value ? new Date(fromLocalInput(e.target.value, TZ)).toISOString() : "")} />;
    case "treatments":
      return <TreatmentRows value={Array.isArray(value) ? (value as Treatment[]) : []} products={products.filter((p) => !f.category || p.category === f.category)} onChange={onChange} />;
    default:
      return <input value={value == null ? "" : String(value)} onChange={(e) => onChange(e.target.value)} />;
  }
  })();
  // a list of buttons or product rows can't sit inside a <label> (a tap anywhere would press the first one)
  const Wrap = f.type === "choice" || f.type === "treatments" ? "div" : "label";
  return (
    <Wrap className={`field ${error ? "has-error" : ""}`}>
      {label}
      {input}
      {error && <span className="field-error">{error}</span>}
    </Wrap>
  );
}

function PhotoPicker({ files, onChange }: { files: File[]; onChange: (f: File[]) => void }) {
  const ref = useRef<HTMLInputElement>(null);
  const urls = useMemo(() => files.map((f) => URL.createObjectURL(f)), [files]);
  useEffect(() => () => urls.forEach((u) => URL.revokeObjectURL(u)), [urls]);
  return (
    <div className="field">
      <span>Photos</span>
      <div className="photo-pick">
        {urls.map((u, i) => (
          <div key={u} className="thumb">
            <img src={u} alt="" />
            <button type="button" className="icon-btn" onClick={() => onChange(files.filter((_, k) => k !== i))} title="Remove"><Icon name="close" size={12} /></button>
          </div>
        ))}
        <button type="button" className="ghost add-photo" onClick={() => ref.current?.click()}><Icon name="image" size={16} />Add photo</button>
        <input ref={ref} type="file" accept="image/*" capture="environment" multiple hidden
          onChange={(e) => { onChange([...files, ...(Array.from(e.target.files ?? []) as File[])]); e.target.value = ""; }} />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Forms: a site's own fields, and a visit
// ---------------------------------------------------------------------------

interface SiteFormProps {
  layer: SiteLayer;
  title: string;
  values: Values;
  location?: string;
  saving: boolean;
  onSave: (attrs: Values, photos: File[]) => void;
  onCancel: () => void;
}

export function SiteForm({ layer, title, values, location, saving, onSave, onCancel }: SiteFormProps) {
  const [v, setV] = useState<Values>(values);
  const [photos, setPhotos] = useState<File[]>([]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const save = () => {
    const e = validate(layer.fields, v);
    setErrors(e);
    // keep anything the form doesn't show (fields removed from the layer, imported extras)
    const keep = Object.fromEntries(Object.entries(values).filter(([k]) => !layer.fields.some((f) => f.key === k)));
    if (Object.keys(e).length === 0) onSave({ ...keep, ...cleanValues(layer.fields, v).attrs }, photos);
  };
  return (
    <form className="pcard editform siteform" onSubmit={(e) => { e.preventDefault(); save(); }}>
      <h3><Icon name="edit" size={15} />{title}</h3>
      {location && <p className="muted small">Location: {location}</p>}
      {layer.fields.map((f) => <FieldInput key={f.key} f={f} value={v[f.key]} error={errors[f.key]} products={[]} onChange={(x) => setV({ ...v, [f.key]: x })} />)}
      {layer.fields.some((f) => f.type === "photos") && <PhotoPicker files={photos} onChange={setPhotos} />}
      <div className="btn-row">
        <button type="submit" className="primary" disabled={saving}>{saving ? <><span className="spinner" />Saving…</> : <><Icon name="check" size={15} />Save</>}</button>
        <button type="button" className="ghost" onClick={onCancel} disabled={saving}><Icon name="close" size={15} />Cancel</button>
      </div>
    </form>
  );
}

interface VisitFormProps {
  layer: SiteLayer;
  products: Product[];
  title: string;
  visit?: Visit | null;
  saving: boolean;
  onSave: (v: { visited_at: string; attrs: Values; treatments: Treatment[] }, photos: File[]) => void;
  onCancel: () => void;
}

export function VisitForm({ layer, products, title, visit, saving, onSave, onCancel }: VisitFormProps) {
  const [when, setWhen] = useState(() => toLocalInput(visit?.visited_at ? Date.parse(visit.visited_at) : Date.now(), TZ));
  const [v, setV] = useState<Values>(() => ({ ...(visit?.attrs ?? {}), treatments: visit?.treatments ?? [] }));
  const [photos, setPhotos] = useState<File[]>([]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const hasPhotos = layer.visit_fields.some((f) => f.type === "photos");
  const save = () => {
    const e = validate(layer.visit_fields, v);
    setErrors(e);
    const t = fromLocalInput(when, TZ);
    if (!Number.isFinite(t) || Object.keys(e).length) return;
    const { attrs, treatments } = cleanValues(layer.visit_fields, v);
    // keep anything the form doesn't show (e.g. an imported note)
    const keep = Object.fromEntries(Object.entries(visit?.attrs ?? {}).filter(([k]) => !layer.visit_fields.some((f) => f.key === k)));
    onSave({ visited_at: new Date(t).toISOString(), attrs: { ...keep, ...attrs }, treatments }, photos);
  };
  return (
    <form className="pcard editform visitform" onSubmit={(e) => { e.preventDefault(); save(); }}>
      <h3><Icon name="calendar" size={15} />{title}</h3>
      <label className="field">
        <span>Date and time</span>
        <input type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} required />
      </label>
      {visit?.date_approx && <p className="field-note">The imported date was the last edit, not the visit. Saving keeps the date shown here.</p>}
      {layer.visit_fields.map((f) => <FieldInput key={f.key} f={f} value={v[f.key]} error={errors[f.key]} products={products} onChange={(x) => setV({ ...v, [f.key]: x })} />)}
      {hasPhotos && <PhotoPicker files={photos} onChange={setPhotos} />}
      <div className="btn-row">
        <button type="submit" className="primary" disabled={saving}>{saving ? <><span className="spinner" />Saving…</> : <><Icon name="check" size={15} />Save visit</>}</button>
        <button type="button" className="ghost" onClick={onCancel} disabled={saving}><Icon name="close" size={15} />Cancel</button>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------------------
// The selected site: its fields, latest visit, history, photos
// ---------------------------------------------------------------------------

interface CardProps {
  layer: SiteLayer;
  site: Site;
  source: PlatformSource;
  products: Product[];
  canEdit: boolean;
  moving: boolean;
  onChanged: () => void;
  onZoom: () => void;
  onMove: () => void;
  onClose: () => void;
  onToast: (msg: string, ok?: boolean) => void;
}

type Mode = { kind: "view" } | { kind: "visit"; visit: Visit | null } | { kind: "site" } | { kind: "retire" };

export function SiteCard({ layer, site, source, products, canEdit, moving, onChanged, onZoom, onMove, onClose, onToast }: CardProps) {
  const [visits, setVisits] = useState<Visit[] | null>(null);
  const [photos, setPhotos] = useState<SitePhoto[]>([]);
  const [mode, setMode] = useState<Mode>({ kind: "view" });
  const [saving, setSaving] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [why, setWhy] = useState("");
  const [big, setBig] = useState<SitePhoto | null>(null);

  const load = async () => {
    try {
      const [vs, ps] = await Promise.all([source.siteVisits(site.id), source.sitePhotos(site.id)]);
      setVisits(vs);
      setPhotos(ps);
    } catch (e: any) {
      onToast(e.message ?? String(e));
    }
  };
  useEffect(() => { setVisits(null); setPhotos([]); setMode({ kind: "view" }); setOpen(null); load(); }, [site.id, site.visit_count, site.photo_count]); // eslint-disable-line react-hooks/exhaustive-deps

  const run = async (what: () => Promise<void>, done: string) => {
    setSaving(true);
    try {
      await what();
      setMode({ kind: "view" });
      onToast(done + keptNote(source), true);
      onChanged();
      await load();
    } catch (e: any) {
      onToast(e.message ?? String(e));
    } finally {
      setSaving(false);
    }
  };

  const saveVisit = (v: { visited_at: string; attrs: Values; treatments: Treatment[] }, files: File[], existing: Visit | null) =>
    run(async () => {
      const id = existing ? (await source.updateVisit(existing.id, v), existing.id) : await source.addVisit(layer.id, site.id, v);
      for (const f of files) await source.addSitePhoto(site.id, id, await shrinkImage(f), f.name || "photo.jpg");
    }, existing ? "Visit updated" : `Visit saved${files.length ? ` with ${files.length} photo${files.length === 1 ? "" : "s"}` : ""}`);

  const label = siteLabel(layer, site);
  const withVisits = hasVisits(layer);
  const lastVisit = visits?.[0] ?? null;
  const photosOf = (visitId: string | null) => photos.filter((p) => p.visit_id === visitId);

  if (mode.kind === "visit") {
    return <VisitForm layer={layer} products={products} title={mode.visit ? `Edit visit – ${label}` : `New visit – ${label}`} visit={mode.visit} saving={saving}
      onSave={(v, files) => saveVisit(v, files, mode.visit)} onCancel={() => setMode({ kind: "view" })} />;
  }
  if (mode.kind === "site") {
    return <SiteForm layer={layer} title={`Edit ${label}`} values={site.attrs} location={fmtCoord(site.geometry)} saving={saving}
      onSave={(attrs, files) => run(async () => {
        await source.saveSite(layer.id, site.id, null, attrs);
        for (const f of files) await source.addSitePhoto(site.id, null, await shrinkImage(f), f.name || "photo.jpg");
      }, "Site updated")} onCancel={() => setMode({ kind: "view" })} />;
  }

  const visitBody = (v: Visit) => (
    <>
      <dl className="kv">
        {layer.visit_fields.filter((f) => f.type !== "photos").map((f) => {
          const raw = f.type === "treatments" ? v.treatments : v.attrs?.[f.key];
          const text = displayValue(f, raw, TZ);
          if (!text) return null;
          const opt = f.type === "choice" ? f.options?.find((o) => o.value === raw) : null;
          return <Fragment key={f.key}><dt>{f.label}</dt><dd>{opt?.colour && <span className="swatch round" style={{ background: opt.colour }} />}{f.type === "treatments" ? v.treatments.map((t, i) => <div key={i}>{treatmentText(t)}</div>) : text}</dd></Fragment>;
        })}
        {v.attrs?.treatment_note ? <><dt>Note</dt><dd>{String(v.attrs.treatment_note)}</dd></> : null}
      </dl>
      {photosOf(v.id).length > 0 && (
        <div className="photo-strip">{photosOf(v.id).map((p) => <button key={p.id} className="thumb" onClick={() => setBig(p)}><img src={p.url} alt={p.name} loading="lazy" /></button>)}</div>
      )}
      <p className="muted small">
        {v.source === "arcgis" ? "From ArcGIS" : v.created_by ? `By ${v.created_by}` : ""}
        {v.updated_by && v.updated_by !== v.created_by && v.source !== "arcgis" ? ` · changed by ${v.updated_by}` : ""}
      </p>
    </>
  );

  return (
    <section className="pcard selected sitecard">
      <h3><Icon name="pointer" size={15} />{label}<span className="h-note">{layer.name}</span></h3>
      {site.pending && <p className="pending-note"><Icon name="upload" size={14} />Changes to this site are on this phone, waiting to send (they go when there's signal).</p>}
      <dl className="kv">
        {layer.fields.filter((f) => f.key !== layer.label_field).map((f) => {
          const text = displayValue(f, site.attrs?.[f.key], TZ);
          return text ? <Fragment key={f.key}><dt>{f.label}</dt><dd className={f.type === "longtext" ? "long" : ""}>{text}</dd></Fragment> : null;
        })}
        <dt>Location</dt><dd>{fmtCoord(site.geometry)}</dd>
        {site.gnss && <><dt>GNSS fix</dt><dd>{fmtCoord(site.gnss)}</dd></>}
      </dl>

      <div className="btn-row">
        {canEdit && withVisits && <button className="primary" onClick={() => setMode({ kind: "visit", visit: null })}><Icon name="plus" size={15} />New visit</button>}
        {canEdit && !withVisits && <button className="primary" onClick={() => setMode({ kind: "site" })}><Icon name="edit" size={15} />Edit</button>}
        <button className="ghost" onClick={onZoom}><Icon name="extent" size={15} />Zoom</button>
        <button className="ghost" onClick={onClose}><Icon name="close" size={15} />Close</button>
      </div>

      {withVisits && <h4 className="sub">Latest visit</h4>}
      {!withVisits ? null : visits == null ? <p className="muted">Loading…</p> : !lastVisit ? <p className="muted">No visits recorded yet.</p> : (
        <div className="visit latest">
          <p className="visit-when">{visitWhen(lastVisit, TZ)}{lastVisit.pending && <span className="pending-tag">waiting to send</span>}</p>
          {visitBody(lastVisit)}
        </div>
      )}

      {visits && visits.length > 1 && (
        <>
          <h4 className="sub">Earlier visits <span className="h-note">{visits.length - 1}</span></h4>
          <ul className="visit-list">
            {visits.slice(1).map((v) => (
              <li key={v.id} className={open === v.id ? "open" : ""}>
                <button className="visit-head" onClick={() => setOpen(open === v.id ? null : v.id)}>
                  <span>{visitWhen(v, TZ)}{v.pending && <span className="pending-tag">waiting to send</span>}</span>
                  <span className="muted small">{[v.attrs?.activity, v.attrs?.risk].filter(Boolean).join(" · ")}{v.treatments.length ? " · treated" : ""}</span>
                </button>
                {open === v.id && (
                  <div className="visit">
                    {visitBody(v)}
                    {canEdit && (
                      <div className="btn-row">
                        <button className="ghost small" onClick={() => setMode({ kind: "visit", visit: v })}><Icon name="edit" size={14} />Edit</button>
                        <button className="ghost small" onClick={() => { if (confirm("Hide this visit? It's kept in the database but no longer shows.")) run(() => source.hideVisit(v.id), "Visit hidden"); }}><Icon name="trash" size={14} />Hide</button>
                      </div>
                    )}
                  </div>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
      {canEdit && withVisits && lastVisit && (
        <div className="btn-row">
          <button className="ghost small" onClick={() => setMode({ kind: "visit", visit: lastVisit })}><Icon name="edit" size={14} />Edit latest visit</button>
        </div>
      )}

      {photosOf(null).length > 0 && (
        <>
          <h4 className="sub">Site photos</h4>
          <div className="photo-strip">{photosOf(null).map((p) => <button key={p.id} className="thumb" onClick={() => setBig(p)}><img src={p.url} alt={p.name} loading="lazy" /></button>)}</div>
        </>
      )}

      {canEdit && (
        <>
          <h4 className="sub">Site</h4>
          <div className="btn-row">
            <button className="ghost small" onClick={() => setMode({ kind: "site" })}><Icon name="edit" size={14} />Edit details</button>
            {layer.geometry_type === "point"
              ? <button className={moving ? "primary small" : "ghost small"} onClick={onMove}><Icon name="pointer" size={14} />{moving ? "Tap the new spot…" : "Move"}</button>
              : <button className={moving ? "primary small" : "ghost small"} onClick={onMove} disabled={!site.geometry}><Icon name="shape" size={14} />{moving ? "Reshaping…" : "Reshape"}</button>}
            <button className="ghost small" onClick={() => setMode({ kind: "retire" })}><Icon name="trash" size={14} />Retire</button>
          </div>
          {mode.kind === "retire" && (
            <form className="retire" onSubmit={(e) => { e.preventDefault(); run(() => source.retireSite(site.id, why), `${label} retired`).then(onClose); }}>
              <p className="muted small">Retiring takes the site off the map. Its visits and photos are kept.</p>
              <input value={why} onChange={(e) => setWhy(e.target.value)} placeholder="Why (e.g. drain filled in)" />
              <div className="btn-row">
                <button type="submit" className="danger small" disabled={saving}>Retire {label}</button>
                <button type="button" className="ghost small" onClick={() => setMode({ kind: "view" })}>Cancel</button>
              </div>
            </form>
          )}
        </>
      )}
      <p className="muted small">
        {site.source === "arcgis" ? "Imported from ArcGIS" : site.created_by ? `Added by ${site.created_by}` : ""}
        {site.updated_by?.includes("@") ? ` · last changed by ${site.updated_by}` : ""}
      </p>

      {big && (
        <div className="photo-view" role="dialog" onClick={() => setBig(null)}>
          <img src={big.url} alt={big.name} />
          <div className="photo-view-bar" onClick={(e) => e.stopPropagation()}>
            <span>{new Date(big.created_at).toLocaleString("en-AU", { timeZone: TZ, dateStyle: "medium", timeStyle: "short" })}{big.created_by ? ` · ${big.created_by}` : ""}</span>
            <a className="ghost small" href={big.url} target="_blank" rel="noreferrer"><Icon name="download" size={14} />Open</a>
            {canEdit && <button className="ghost small" onClick={() => { if (confirm("Delete this photo?")) run(() => source.deleteSitePhoto(big.id), "Photo deleted").then(() => setBig(null)); }}><Icon name="trash" size={14} />Delete</button>}
            <button className="ghost small" onClick={() => setBig(null)}><Icon name="close" size={14} />Close</button>
          </div>
        </div>
      )}
    </section>
  );
}
