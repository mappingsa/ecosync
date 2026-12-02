// The round summary: per council (or whatever the layer is grouped by), what was
// inspected in a date range. Print it (or save as PDF) for the council, or download the table.

import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { CONFIG } from "../config";
import type { PlatformSource } from "../data/platform";
import { dayWindow } from "../report/stats";
import { Icon } from "../ui/Icon";
import { displayValue, treatmentText, visitWhen, type Site, type SiteLayer, type Visit } from "./sites";
import { fmtProduct, roundSummary, summaryCsv } from "./summary";

const TZ = CONFIG.timeZone;
const localDate = (ms: number) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(new Date(ms));
const longDay = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString("en-AU", { day: "numeric", month: "long", year: "numeric" });

interface Props {
  layer: SiteLayer;
  sites: Site[];
  source: PlatformSource;
  orgName: string;
  onClose: () => void;
}

export function RoundSummary({ layer, sites, source, orgName, onClose }: Props) {
  const groupable = layer.fields.filter((f) => f.type === "choice" && (f.options?.length ?? 0) > 0);
  const [groupBy, setGroupBy] = useState<string>(groupable.find((f) => /lga|council/i.test(f.key + f.label))?.key ?? groupable[0]?.key ?? "");
  const [values, setValues] = useState<string[]>([]);
  const today = localDate(Date.now());
  const [from, setFrom] = useState(localDate(Date.now() - 13 * 864e5));
  const [to, setTo] = useState(today);
  const [visits, setVisits] = useState<Visit[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    source.layerVisits(layer.id).then(setVisits, (e) => setError(e.message ?? String(e)));
  }, [source, layer.id]);
  useEffect(() => {
    const esc = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [onClose]);

  const field = groupable.find((f) => f.key === groupBy);
  const range = useMemo(() => ({
    from: from ? new Date(dayWindow(from, TZ)[0]).toISOString() : null,
    to: to ? new Date(dayWindow(to, TZ)[1]).toISOString() : null,
  }), [from, to]);
  const groups = useMemo(() => (visits ? roundSummary(layer, sites, visits, { groupBy: groupBy || null, values, ...range }) : []), [layer, sites, visits, groupBy, values, range]);
  const preset = (days: number) => { setFrom(localDate(Date.now() - (days - 1) * 864e5)); setTo(today); };
  const dates = `${from ? longDay(from) : "the start"} to ${to ? longDay(to) : "today"}`;
  const siteFields = layer.fields.filter((f) => f.type === "choice" && f.key !== groupBy);
  const vf = layer.visit_fields.filter((f) => f.type !== "photos" && f.type !== "longtext");

  function print() {
    document.documentElement.classList.add("print-summary");
    const done = () => { document.documentElement.classList.remove("print-summary"); window.removeEventListener("afterprint", done); };
    window.addEventListener("afterprint", done);
    window.print();
    setTimeout(done, 1500); // some browsers don't send afterprint
  }
  function csv() {
    const url = URL.createObjectURL(new Blob(["﻿" + summaryCsv(layer, groups, TZ)], { type: "text/csv" }));
    const a = Object.assign(document.createElement("a"), { href: url, download: `${layer.name.replace(/\W+/g, "_")}_summary_${from}_${to}.csv` });
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return createPortal(
    <div className="lb-modal summary-portal" role="dialog" aria-modal="true" aria-label="Round summary">
      <div className="lb-modal-inner summary-inner">
        <div className="summary-tools">
          <h2>Round summary <span className="h-note">{layer.name}</span></h2>
          <div className="summary-controls">
            {groupable.length > 0 && (
              <label>By
                <select value={groupBy} onChange={(e) => { setGroupBy(e.target.value); setValues([]); }}>
                  <option value="">No split (whole layer)</option>
                  {groupable.map((f) => <option key={f.key} value={f.key}>{f.label}</option>)}
                </select>
              </label>
            )}
            <label>From <input type="date" value={from} max={to || undefined} onChange={(e) => setFrom(e.target.value)} /></label>
            <label>To <input type="date" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} /></label>
            <div className="seg small">
              <button type="button" onClick={() => preset(7)}>7 days</button>
              <button type="button" onClick={() => preset(14)}>14 days</button>
              <button type="button" onClick={() => preset(28)}>28 days</button>
            </div>
          </div>
          {field && (
            <div className="job-chips">
              {(field.options ?? []).map((o) => (
                <label key={o.value} className={`chip ${values.includes(o.value) ? "on" : ""}`}>
                  <input type="checkbox" checked={values.includes(o.value)} onChange={() => setValues(values.includes(o.value) ? values.filter((x) => x !== o.value) : [...values, o.value])} />
                  {o.label ?? o.value}
                </label>
              ))}
              <span className="muted small">{values.length ? "" : `All ${field.label.toLowerCase()}s, one section each`}</span>
            </div>
          )}
          <div className="btn-row">
            <button className="primary" onClick={print} disabled={!groups.length}><Icon name="printer" size={15} />Print / save as PDF</button>
            <button className="ghost" onClick={csv} disabled={!groups.length}><Icon name="download" size={15} />Table (CSV)</button>
            <button className="ghost" onClick={onClose}>Close</button>
          </div>
          <p className="muted small">Each site's latest visit in the dates is counted once. Products add up every visit in the dates. Retired sites aren't included.</p>
        </div>

        {error && <p className="error">{error}</p>}
        {!visits && !error && <p className="muted"><span className="spinner" />Reading the visits…</p>}

        <div className="summary-doc">
          {groups.map((g) => (
            <section key={g.value ?? "all"} className="summary-group">
              <header className="sg-head">
                <div>
                  <h1>{layer.name}{g.value !== null ? ` - ${g.label}` : ""}</h1>
                  <p>Inspections {dates}{orgName ? ` · ${orgName}` : ""}</p>
                </div>
              </header>
              <div className="sg-stats">
                <div><b>{g.sites}</b><span>sites</span></div>
                <div><b>{g.visited}</b><span>inspected ({g.sites ? Math.round((g.visited / g.sites) * 100) : 0}%)</span></div>
                <div><b>{g.notVisited.length}</b><span>not inspected</span></div>
                <div><b>{g.inspections}</b><span>visits</span></div>
              </div>
              {(g.tallies.length > 0 || g.numbers.length > 0 || g.products.length > 0) && (
                <div className="sg-tallies">
                  {g.tallies.map((t) => (
                    <table key={t.field.key}>
                      <thead><tr><th colSpan={2}>{t.field.label} <span>(latest visit)</span></th></tr></thead>
                      <tbody>{t.rows.map((r) => <tr key={r.value}><td>{r.label}</td><td>{r.n}</td></tr>)}</tbody>
                    </table>
                  ))}
                  {g.numbers.map((n) => (
                    <table key={n.field.key}>
                      <thead><tr><th colSpan={2}>{n.field.label}</th></tr></thead>
                      <tbody>
                        <tr><td>Total</td><td>{n.total.toLocaleString("en-AU")}</td></tr>
                        <tr><td>Highest</td><td>{n.max.toLocaleString("en-AU")}</td></tr>
                        <tr><td>Sites above 0 (latest)</td><td>{n.sitesOver0}</td></tr>
                      </tbody>
                    </table>
                  ))}
                  {g.products.length > 0 && (
                    <table>
                      <thead><tr><th colSpan={3}>Products used</th></tr></thead>
                      <tbody>{g.products.map((p) => <tr key={p.product + p.unit}><td>{p.product}</td><td>{fmtProduct(p)}</td><td className="muted">{p.uses} visit{p.uses === 1 ? "" : "s"}</td></tr>)}</tbody>
                    </table>
                  )}
                </div>
              )}
              {g.rows.length > 0 && (
                <table className="sg-sites">
                  <thead>
                    <tr><th>Site</th>{siteFields.map((f) => <th key={f.key}>{f.label}</th>)}<th>Latest visit</th>{vf.map((f) => <th key={f.key}>{f.label}</th>)}</tr>
                  </thead>
                  <tbody>
                    {g.rows.map((r) => (
                      <tr key={r.site.id} className={r.last ? "" : "nv"}>
                        <td><b>{r.name}</b></td>
                        {siteFields.map((f) => <td key={f.key}>{displayValue(f, r.site.attrs?.[f.key], TZ)}</td>)}
                        <td>{r.last ? visitWhen(r.last, TZ) : "Not inspected"}{r.visits > 1 ? <span className="muted"> ({r.visits})</span> : null}</td>
                        {vf.map((f) => <td key={f.key}>{r.last ? (f.type === "treatments" ? (r.last.treatments ?? []).map(treatmentText).join("; ") : displayValue(f, r.last.attrs?.[f.key], TZ)) : ""}</td>)}
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              <p className="sg-foot">Produced {longDay(today)} from EcoSync{orgName ? ` by ${orgName}` : ""}. Counts use each site's latest inspection in the dates.</p>
            </section>
          ))}
          {visits && !groups.length && <p className="muted">No sites to summarise.</p>}
        </div>
      </div>
    </div>,
    document.body,
  );
}
