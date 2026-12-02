// The layer builder: a new site layer (or a change to one), like making a feature
// class - its shape on the map, the fields its sites have, and the fields filled in
// at each visit. Owners only; the database refuses anyone else.

import { useMemo, useState } from "react";
import { Icon } from "../ui/Icon";
import {
  compatibleTypes, FIELD_TYPES, finaliseKeys, keyFromLabel, layerProblems, newField, SHAPES,
  type FieldDef, type FieldOption, type FieldType, type LayerDraft, type Shape, type SiteLayer,
} from "./sites";

const SWATCHES = ["#EF5350", "#FFA726", "#FFCA28", "#66BB6A", "#26A69A", "#29B6F6", "#42A5F5", "#AB47BC", "#8D6E63", "#9E9E9E"];
const SHAPE_NAME: Record<Shape, string> = { circle: "Circle", square: "Square", triangle: "Triangle", diamond: "Diamond" };
const GEOM: { v: LayerDraft["geometry_type"]; label: string; note: string }[] = [
  { v: "point", label: "Points", note: "Sites you go back to: traps, bait stations, photo points, larval sites." },
  { v: "line", label: "Lines", note: "Fences, tracks, drains, survey transects." },
  { v: "polygon", label: "Areas", note: "Paddocks, wetlands, treatment blocks, revegetation sites." },
];

function OptionsEditor({ opts, onChange }: { opts: FieldOption[]; onChange: (o: FieldOption[]) => void }) {
  const set = (i: number, v: Partial<FieldOption>) => onChange(opts.map((o, k) => (k === i ? { ...o, ...v } : o)));
  return (
    <div className="opt-list">
      {opts.map((o, i) => (
        <div className="opt-row" key={i}>
          <input value={o.value} onChange={(e) => set(i, { value: e.target.value, label: o.label === o.value || !o.label ? undefined : o.label })} placeholder="Value (stored)" aria-label="Value" />
          <input value={o.label ?? ""} onChange={(e) => set(i, { label: e.target.value || undefined })} placeholder="Shown as (optional)" aria-label="Shown as" />
          <select value={o.colour ?? ""} onChange={(e) => set(i, { colour: e.target.value || undefined })} aria-label="Colour" style={{ background: o.colour ?? undefined, color: o.colour ? "#fff" : undefined }}>
            <option value="">Colour</option>
            {SWATCHES.map((c) => <option key={c} value={c} style={{ background: c, color: "#fff" }}>{c}</option>)}
          </select>
          <select value={o.shape ?? ""} onChange={(e) => set(i, { shape: (e.target.value || undefined) as Shape | undefined })} aria-label="Shape">
            <option value="">Shape</option>
            {SHAPES.map((s) => <option key={s} value={s}>{SHAPE_NAME[s]}</option>)}
          </select>
          <button type="button" className="icon-btn" onClick={() => onChange(opts.filter((_, k) => k !== i))} title="Remove this choice" disabled={opts.length <= 1}><Icon name="close" size={14} /></button>
        </div>
      ))}
      <button type="button" className="ghost small" onClick={() => onChange([...opts, { value: "" }])}><Icon name="plus" size={14} />Add a choice</button>
    </div>
  );
}

function FieldsEditor({ title, note, fields, saved, taken, categories, onChange }: {
  title: string; note: string; fields: FieldDef[]; saved: Map<string, FieldType>; taken: string[]; categories: string[]; onChange: (f: FieldDef[]) => void;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const set = (i: number, v: Partial<FieldDef>) => onChange(fields.map((f, k) => (k === i ? { ...f, ...v } : f)));
  const move = (i: number, d: -1 | 1) => {
    const j = i + d;
    if (j < 0 || j >= fields.length) return;
    const next = [...fields];
    [next[i], next[j]] = [next[j], next[i]];
    onChange(next);
  };
  const add = (type: FieldType) => {
    const label = FIELD_TYPES.find((t) => t.type === type)!.label.replace(/ \(.*\)$/, "");
    const f = newField(type, type === "photos" ? "Photos" : `New ${label.toLowerCase()}`, taken);
    onChange([...fields, f]);
    setOpen(f.key);
  };
  return (
    <section className="lb-fields">
      <h3>{title}</h3>
      <p className="muted small">{note}</p>
      {fields.length === 0 && <p className="muted small">None yet.</p>}
      <ol className="lb-list">
        {fields.map((f, i) => {
          const was = saved.get(f.key);
          const types = was ? compatibleTypes(was) : FIELD_TYPES.map((t) => t.type);
          const isOpen = open === f.key;
          return (
            <li key={f.key} className={isOpen ? "open" : ""}>
              <div className="lb-row">
                <input value={f.label} onChange={(e) => set(i, { label: e.target.value })} aria-label="Field name" placeholder="Field name" />
                <select value={f.type} onChange={(e) => {
                  const t = e.target.value as FieldType;
                  set(i, { type: t, options: t === "choice" ? f.options ?? [{ value: "Yes" }, { value: "No" }] : undefined });
                }} aria-label="Field type" title={was ? "Saved fields can only change to a type that keeps their values" : undefined}>
                  {FIELD_TYPES.filter((t) => types.includes(t.type)).map((t) => <option key={t.type} value={t.type}>{t.label}</option>)}
                </select>
                <button type="button" className="icon-btn" onClick={() => setOpen(isOpen ? null : f.key)} title="More settings" aria-expanded={isOpen}><Icon name={isOpen ? "minus" : "plus"} size={15} /></button>
                <button type="button" className="icon-btn" onClick={() => move(i, -1)} disabled={i === 0} title="Move up"><span aria-hidden>↑</span></button>
                <button type="button" className="icon-btn" onClick={() => {
                  if (was && !confirm(`Remove "${f.label}"? Values already recorded are kept in the database but no longer shown.`)) return;
                  onChange(fields.filter((_, k) => k !== i));
                }} title="Remove field"><Icon name="trash" size={14} /></button>
              </div>
              {isOpen && (
                <div className="lb-more">
                  <label className="toggle-row"><input type="checkbox" checked={!!f.required} onChange={(e) => set(i, { required: e.target.checked || undefined })} /><span className="lname">Must be filled in</span></label>
                  {f.type === "choice" && <OptionsEditor opts={f.options ?? []} onChange={(o) => set(i, { options: o })} />}
                  {(f.type === "number" || f.type === "integer") && (
                    <div className="lb-nums">
                      <label>Unit<input value={f.unit ?? ""} onChange={(e) => set(i, { unit: e.target.value || undefined })} placeholder="e.g. m, L, %" /></label>
                      <label>Lowest<input type="number" value={f.min ?? ""} onChange={(e) => set(i, { min: e.target.value === "" ? undefined : Number(e.target.value) })} /></label>
                      <label>Highest<input type="number" value={f.max ?? ""} onChange={(e) => set(i, { max: e.target.value === "" ? undefined : Number(e.target.value) })} /></label>
                    </div>
                  )}
                  {f.type === "treatments" && (
                    <label className="lb-cat">Products from
                      <select value={f.category ?? ""} onChange={(e) => set(i, { category: e.target.value })}>
                        <option value="">all products</option>
                        {categories.map((c) => <option key={c} value={c}>{c}</option>)}
                      </select>
                    </label>
                  )}
                  <p className="muted small">Stored as <code>{was ? f.key : keyFromLabel(f.label, [])}</code>{was ? " (saved - can't change)" : ""}.</p>
                </div>
              )}
            </li>
          );
        })}
      </ol>
      <div className="lb-add">
        <span className="muted small">Add:</span>
        {FIELD_TYPES.map((t) => <button type="button" key={t.type} className="ghost small" onClick={() => add(t.type)}>{t.label.replace(/ \(.*\)$/, "")}</button>)}
      </div>
    </section>
  );
}

const blankDraft = (): LayerDraft => ({
  name: "", geometry_type: "point", description: "",
  fields: [{ key: "name", label: "Name", type: "text", required: true }],
  visit_fields: [
    { key: "comment", label: "Comment", type: "longtext" },
    { key: "photos", label: "Photos", type: "photos" },
  ],
  label_field: "name", style: {},
});

interface Props {
  layer?: SiteLayer | null; // null: a new layer
  otherNames: string[];
  categories: string[];
  projectName: string | null;
  saving: boolean;
  onSave: (d: LayerDraft) => void;
  onCancel: () => void;
  /** a new layer from an imported file: its fields as guessed, its shape fixed */
  fromFile?: { draft: LayerDraft; file: string; count: number; step?: string } | null;
}

export function LayerBuilder({ layer, otherNames, categories, projectName, saving, onSave, onCancel, fromFile }: Props) {
  const [d, setD] = useState<LayerDraft>(() => layer ? {
    name: layer.name, geometry_type: layer.geometry_type, description: layer.description ?? "",
    fields: layer.fields, visit_fields: layer.visit_fields, label_field: layer.label_field, style: layer.style ?? {},
  } : fromFile ? { ...fromFile.draft, visit_fields: blankDraft().visit_fields } : blankDraft());
  const [visits, setVisits] = useState(() => (layer ? layer.visit_fields.length > 0 : !fromFile));
  const shapeFixed = !!layer || !!fromFile;
  const saved = useMemo(() => new Map([...(layer?.fields ?? []), ...(layer?.visit_fields ?? [])].map((f) => [f.key, f.type])), [layer]);
  const draft: LayerDraft = { ...d, visit_fields: visits ? d.visit_fields : [] };
  const problems = layerProblems(draft, otherNames);
  const taken = [...d.fields, ...d.visit_fields].map((f) => f.key);
  const choices = [...draft.fields, ...draft.visit_fields].filter((f) => f.type === "choice");

  return (
    <section className="card-block layer-builder">
      <h2>{layer ? `Change ${layer.name}` : `New ${fromFile ? "editable " : ""}layer${projectName ? ` in ${projectName}` : ""}`}{fromFile?.step && <span className="h-note"> {fromFile.step}</span>}</h2>
      {fromFile && (
        <p className="field-note lb-from">
          From <b>{fromFile.file}</b>: {fromFile.count.toLocaleString()} {d.geometry_type === "point" ? "points" : d.geometry_type === "line" ? "lines" : "areas"}.
          The fields below were worked out from the file's columns - check the types (a column of codes may need to be a pick list, or a pick list just text),
          rename anything, and remove columns you don't need. Values are copied from each field's column.
        </p>
      )}
      <div className="lb-top">
        <label className="jf"><span>Name</span><input value={d.name} onChange={(e) => setD({ ...d, name: e.target.value })} placeholder="e.g. Bait stations" maxLength={80} autoFocus={!layer} /></label>
        <label className="jf"><span>Description</span><input value={d.description} onChange={(e) => setD({ ...d, description: e.target.value })} placeholder="What the layer is for" maxLength={300} /></label>
      </div>
      <div className="lb-geom" role="radiogroup" aria-label="Shape on the map">
        {GEOM.map((g) => (
          <button type="button" key={g.v} className={d.geometry_type === g.v ? "on" : ""} onClick={() => !shapeFixed && setD({ ...d, geometry_type: g.v })} disabled={shapeFixed && d.geometry_type !== g.v} aria-checked={d.geometry_type === g.v} role="radio">
            <b>{g.label}</b><span>{g.note}</span>
          </button>
        ))}
      </div>
      {d.geometry_type !== "point" && !fromFile && <p className="field-note">Draw {d.geometry_type === "line" ? "lines" : "areas"} on the map with the layer's Draw button, or bring them in from a file (Import on the map).</p>}

      <FieldsEditor title="Site fields" note="What each site is: filled in when it's added, rarely changed (name or code, type, owner, description)."
        fields={d.fields} saved={saved} taken={taken} categories={categories} onChange={(f) => setD({ ...d, fields: f })} />

      <label className="toggle-row lb-visits">
        <input type="checkbox" checked={visits} onChange={(e) => setVisits(e.target.checked)} />
        <span className="lname"><b>Keep a history of visits</b> - each inspection is saved with its date, and the map shows the latest. Untick for a layer that's just sites.</span>
      </label>
      {visits && (
        <FieldsEditor title="Visit fields" note="Filled in at every visit (condition, count, treatment, comment, photos)."
          fields={d.visit_fields} saved={saved} taken={taken} categories={categories} onChange={(f) => setD({ ...d, visit_fields: f })} />
      )}

      <div className="lb-style">
        <label className="jf"><span>Site name from</span>
          <select value={d.label_field ?? ""} onChange={(e) => setD({ ...d, label_field: e.target.value || null })}>
            <option value="">(none)</option>
            {d.fields.filter((f) => f.type === "text" || f.type === "choice" || f.type === "integer").map((f) => <option key={f.key} value={f.key}>{f.label}</option>)}
          </select>
        </label>
        <label className="jf"><span>Colour by</span>
          <select value={d.style.colour_by ?? ""} onChange={(e) => setD({ ...d, style: { ...d.style, colour_by: e.target.value || undefined } })}>
            <option value="">(one colour)</option>
            {choices.map((f) => <option key={f.key} value={f.key}>{f.label}</option>)}
          </select>
        </label>
        <label className="jf"><span>Shape by</span>
          <select value={d.style.shape_by ?? ""} onChange={(e) => setD({ ...d, style: { ...d.style, shape_by: e.target.value || undefined } })}>
            <option value="">(all circles)</option>
            {choices.map((f) => <option key={f.key} value={f.key}>{f.label}</option>)}
          </select>
        </label>
      </div>

      <div className="sf-actions">
        {problems.length > 0 && <span className="field-note">{problems[0]}</span>}
        <button type="button" className="ghost" onClick={onCancel} disabled={saving}>{fromFile?.step ? "Skip this layer" : "Cancel"}</button>
        <button type="button" className="primary" disabled={problems.length > 0 || saving} onClick={() => onSave(finaliseKeys(draft, new Set(saved.keys())))}>
          {saving ? <><span className="spinner" />Saving…</> : <><Icon name="check" size={15} />{layer ? "Save changes" : fromFile ? `Create layer with ${fromFile.count.toLocaleString()} sites` : "Create layer"}</>}
        </button>
      </div>
    </section>
  );
}
