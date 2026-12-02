// A round summary: for a site layer, one section per council (or whatever field
// it's grouped by), covering the visits in a date range.

import { displayValue, optionLabel, siteLabel, treatmentText, type FieldDef, type Site, type SiteLayer, type Treatment, type Visit } from "./sites";

export interface SummaryOptions {
  /** a site pick list to split by (e.g. "lga"), or null for one section */
  groupBy: string | null;
  /** which of its values (empty = all of them) */
  values: string[];
  /** ISO, inclusive / exclusive; null = open */
  from: string | null;
  to: string | null;
}

export interface Tally { value: string; label: string; n: number }
export interface ProductTotal { product: string; unit: string | null; total: number; uses: number; unrecorded: number }

export interface SummaryRow {
  site: Site;
  name: string;
  /** the latest visit in the dates, if any */
  last: Visit | null;
  visits: number;
}

export interface SummaryGroup {
  value: string | null;
  label: string;
  sites: number;
  visited: number;
  inspections: number;
  /** the latest visit's value, per site, for each visit pick list (e.g. Risk: High 5, Medium 3...) */
  tallies: { field: FieldDef; rows: Tally[] }[];
  /** whole numbers and numbers in the visits (e.g. mosquito count): total, highest, sites above nothing */
  numbers: { field: FieldDef; total: number; max: number; sitesOver0: number; recorded: number }[];
  products: ProductTotal[];
  rows: SummaryRow[];
  notVisited: SummaryRow[];
}

const inRange = (v: Visit, o: SummaryOptions) =>
  !!v.visited_at && (!o.from || v.visited_at >= o.from) && (!o.to || v.visited_at < o.to);

export function roundSummary(layer: SiteLayer, sites: Site[], visits: Visit[], o: SummaryOptions): SummaryGroup[] {
  const groupField = o.groupBy ? layer.fields.find((f) => f.key === o.groupBy) ?? null : null;
  const byGroup = new Map<string | null, Site[]>();
  const keys: (string | null)[] = groupField
    ? (o.values.length ? o.values : [...(groupField.options ?? []).map((x) => x.value), ""])
    : [null];
  for (const k of keys) byGroup.set(k, []);
  for (const s of sites) {
    const k = groupField ? String(s.attrs?.[groupField.key] ?? "") : null;
    if (byGroup.has(k)) byGroup.get(k)!.push(s);
  }
  const vBySite = new Map<string, Visit[]>();
  for (const v of visits) {
    if (!inRange(v, o)) continue;
    if (!vBySite.has(v.feature_id)) vBySite.set(v.feature_id, []);
    vBySite.get(v.feature_id)!.push(v);
  }
  for (const list of vBySite.values()) list.sort((a, b) => (b.visited_at ?? "").localeCompare(a.visited_at ?? ""));

  const choice = layer.visit_fields.filter((f) => f.type === "choice");
  const nums = layer.visit_fields.filter((f) => f.type === "integer" || f.type === "number");
  const prodField = layer.visit_fields.find((f) => f.type === "treatments");
  const byName = (a: SummaryRow, b: SummaryRow) => a.name.localeCompare(b.name, "en-AU", { numeric: true });

  const out: SummaryGroup[] = [];
  for (const [k, list] of byGroup) {
    if (k === "" && !list.length) continue; // "no council" only if there are some
    const rows: SummaryRow[] = list.map((s) => {
      const vs = vBySite.get(s.id) ?? [];
      return { site: s, name: siteLabel(layer, s), last: vs[0] ?? null, visits: vs.length };
    }).sort(byName);
    const visitedRows = rows.filter((r) => r.last);
    const allVisits = visitedRows.flatMap((r) => vBySite.get(r.site.id) ?? []);
    const tallies = choice.map((f) => {
      const counts = new Map<string, number>();
      for (const r of visitedRows) {
        const v = String(r.last!.attrs?.[f.key] ?? "");
        counts.set(v, (counts.get(v) ?? 0) + 1);
      }
      const order = [...(f.options ?? []).map((x) => x.value), ""];
      const rowsT = order.filter((v) => counts.has(v)).map((v) => ({ value: v, label: v ? optionLabel(f, v) : "Not recorded", n: counts.get(v)! }));
      return { field: f, rows: rowsT };
    }).filter((t) => t.rows.length);
    const numbers = nums.map((f) => {
      let total = 0, max = 0, sitesOver0 = 0, recorded = 0;
      for (const v of allVisits) {
        const n = Number(v.attrs?.[f.key]);
        if (v.attrs?.[f.key] == null || v.attrs[f.key] === "" || !Number.isFinite(n)) continue;
        total += n; max = Math.max(max, n); recorded++;
      }
      for (const r of visitedRows) if (Number(r.last!.attrs?.[f.key]) > 0) sitesOver0++;
      return { field: f, total, max, sitesOver0, recorded };
    }).filter((x) => x.recorded);
    const prod = new Map<string, ProductTotal>();
    if (prodField) {
      for (const v of allVisits) {
        for (const t of (v.treatments ?? []) as Treatment[]) {
          const key = `${t.product}|${t.unit ?? ""}`;
          const p = prod.get(key) ?? { product: t.product, unit: t.unit ?? null, total: 0, uses: 0, unrecorded: 0 };
          p.uses++;
          if (t.amount == null) p.unrecorded++;
          else p.total += Number(t.amount) || 0;
          prod.set(key, p);
        }
      }
    }
    out.push({
      value: k,
      label: groupField ? (k ? optionLabel(groupField, k) : `No ${groupField.label.toLowerCase()}`) : layer.name,
      sites: rows.length,
      visited: visitedRows.length,
      inspections: allVisits.length,
      tallies,
      numbers,
      products: [...prod.values()].sort((a, b) => a.product.localeCompare(b.product)),
      rows,
      notVisited: rows.filter((r) => !r.last),
    });
  }
  return out;
}

/** "3 count", "450 g" */
export function fmtProduct(p: ProductTotal): string {
  const amt = p.total ? `${+p.total.toFixed(2)}${p.unit === "count" || !p.unit ? "" : ` ${p.unit}`}` : "";
  const unrec = p.unrecorded ? `${p.unrecorded} use${p.unrecorded === 1 ? "" : "s"} with no amount` : "";
  return [amt, unrec].filter(Boolean).join(", ") || "-";
}

const csvCell = (v: unknown) => {
  const t = v == null ? "" : String(v);
  return /[",\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
};

/** The per-site table as a CSV: one row per site, its latest visit in the dates. */
export function summaryCsv(layer: SiteLayer, groups: SummaryGroup[], tz = "Australia/Adelaide"): string {
  const sf = layer.fields.filter((f) => f.type !== "photos" && f.type !== "longtext" && f.key !== layer.label_field);
  const vf = layer.visit_fields.filter((f) => f.type !== "photos");
  const head = ["Group", "Site", ...sf.map((f) => f.label), "Visits in dates", "Latest visit", ...vf.map((f) => f.label)];
  const lines = [head.map(csvCell).join(",")];
  for (const g of groups) {
    for (const r of g.rows) {
      lines.push([
        g.label, r.name, ...sf.map((f) => displayValue(f, r.site.attrs?.[f.key], tz)), r.visits,
        r.last ? new Date(r.last.visited_at!).toLocaleString("en-AU", { timeZone: tz, dateStyle: "short", timeStyle: "short" }) : "not visited",
        ...vf.map((f) => (r.last ? (f.type === "treatments" ? (r.last.treatments ?? []).map(treatmentText).join("; ") : displayValue(f, r.last.attrs?.[f.key], tz)) : "")),
      ].map(csvCell).join(","));
    }
  }
  return lines.join("\r\n");
}

