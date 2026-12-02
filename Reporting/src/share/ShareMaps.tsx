// Client maps page (owners and editors): make a read-only link to a map of some
// jobs for a client, see who has opened it, change it, or turn it off.

import { useEffect, useMemo, useState, type FormEvent } from "react";
import { CONFIG } from "../config";
import type { MapIssue, PlatformSource, WorkspaceLayer } from "../data/platform";
import { dayWindow } from "../report/stats";
import { Icon } from "../ui/Icon";
import { LAYER_NAMES } from "../workspace/logic";
import { describeRange, shareStatus, shareUrl, type SharedMapInput, type SharedMapRow } from "./shared";
import { optionLabel, type FieldDef, type SiteLayer } from "../layers/sites";

/** What the Map tab hands over when you press Share there. */
export interface ShareDraft {
  jobs: string[]; // job numbers
  from: string | null; // yyyy-mm-dd, local
  to: string | null;
}

type Job = { id: string; job_number: string; active: boolean };
type DateMode = "all" | "from" | "range";

interface FormState {
  id: string | null; // null = new link
  title: string;
  titleTouched: boolean;
  jobIds: string[];
  dateMode: DateMode;
  from: string;
  to: string;
  layers: WorkspaceLayer[];
  message: string;
  showNotes: boolean;
  allowDownload: boolean;
  showIntro: boolean;
  hasIntroCol: boolean; // the link was read with a show_intro column (025 run)
  expires: string; // yyyy-mm-dd, blank = never
  // a site layer (e.g. Mosquito Sites), optionally only sites with some values in one field (Council)
  siteLayerId: string; // "" = none
  siteField: string; // "" = every site
  siteValues: string[];
  showHistory: boolean;
  perValue: boolean; // new links only: one link for each value ticked
  hasSiteCols: boolean; // the link was read with site columns (031 run)
}

const LAYERS: WorkspaceLayer[] = ["points", "lines", "polygons", "tracks"];
const tz = CONFIG.timeZone;
const localDate = (ms: number) => new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(new Date(ms));
const today = () => localDate(Date.now());
const startOf = (d: string) => new Date(dayWindow(d, tz)[0]).toISOString();
const endOf = (d: string) => new Date(dayWindow(d, tz)[1]).toISOString(); // midnight after the day
const ago = (iso: string) => {
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (s < 90) return "just now";
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
};
const shortDay = (iso: string) => new Date(iso).toLocaleDateString("en-AU", { day: "numeric", month: "short", year: "numeric", timeZone: tz });

const blank = (): FormState => ({
  id: null, title: "", titleTouched: false, jobIds: [], dateMode: "all", from: today(), to: today(),
  layers: ["points", "lines", "polygons"], message: "", showNotes: false, allowDownload: false, showIntro: true, hasIntroCol: false, expires: "",
  siteLayerId: "", siteField: "", siteValues: [], showHistory: true, perValue: false, hasSiteCols: false,
});

function fromRow(r: SharedMapRow): FormState {
  return {
    id: r.id, title: r.title, titleTouched: true, jobIds: r.job_ids,
    dateMode: !r.from_at && !r.to_at ? "all" : r.to_at ? "range" : "from",
    from: r.from_at ? localDate(Date.parse(r.from_at)) : today(),
    to: r.to_at ? localDate(Date.parse(r.to_at) - 1) : today(),
    layers: r.layers, message: r.message ?? "", showNotes: r.show_notes, allowDownload: r.allow_download,
    showIntro: r.show_intro ?? true, hasIntroCol: r.show_intro !== undefined,
    expires: r.expires_at ? localDate(Date.parse(r.expires_at) - 1) : "",
    siteLayerId: r.site_layer_id ?? "", siteField: r.site_field ?? "", siteValues: r.site_values ?? [],
    showHistory: r.show_history ?? true, perValue: false, hasSiteCols: r.site_layer_id !== undefined,
  };
}

/** Fields a link can pick sites by: pick lists on the site (Council, Type...). */
const pickFields = (l: SiteLayer | undefined): FieldDef[] => (l?.fields ?? []).filter((f) => f.type === "choice" && (f.options?.length ?? 0) > 0);

async function copy(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export function ShareMaps({ source, draft, onDraftUsed }: { source: PlatformSource; draft: ShareDraft | null; onDraftUsed: () => void }) {
  const [rows, setRows] = useState<SharedMapRow[] | null>(null);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [siteLayers, setSiteLayers] = useState<SiteLayer[]>([]);
  const [form, setForm] = useState<FormState | null>(null);
  const [jobQuery, setJobQuery] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [fresh, setFresh] = useState<string | null>(null); // id of the link just made: show it big
  const [sure, setSure] = useState<string | null>(null); // delete asks twice

  const tell = (msg: string) => {
    setNote(msg);
    setError(null);
    setTimeout(() => setNote((n) => (n === msg ? null : n)), 5000);
  };
  const fail = (e: any) => { setError(e.message ?? String(e)); setNote(null); };

  async function load() {
    try { setRows(await source.sharedMaps()); } catch (e) { fail(e); }
  }
  useEffect(() => {
    load();
    source.domains().then((d) => setJobs(d.jobs), fail);
    source.siteLayers().then(setSiteLayers, () => setSiteLayers([]));
  }, [source]); // eslint-disable-line react-hooks/exhaustive-deps

  // Arriving from the Map tab's Share button: start a link for what was showing there
  useEffect(() => {
    if (!draft || !jobs.length) return;
    const want = new Set(draft.jobs.map((j) => j.trim().toLowerCase()));
    const ids = jobs.filter((j) => want.has(j.job_number.trim().toLowerCase())).map((j) => j.id);
    // "Everything" on the Map tab starts in 2015; a range ending today means "and keep going"
    const all = !draft.from || draft.from <= "2015-01-01";
    const mode: DateMode = all ? "all" : !draft.to || draft.to >= today() ? "from" : "range";
    setForm({ ...blank(), jobIds: ids, dateMode: mode, from: all ? today() : draft.from!, to: draft.to ?? today() });
    setFresh(null);
    onDraftUsed();
  }, [draft, jobs]); // eslint-disable-line react-hooks/exhaustive-deps

  const jobName = (id: string) => jobs.find((j) => j.id === id)?.job_number ?? "(removed job)";
  const siteLayer = siteLayers.find((l) => l.id === form?.siteLayerId);
  const siteFieldDef = pickFields(siteLayer).find((f) => f.key === form?.siteField);
  const valueLabel = (l: SiteLayer | undefined, field: string | null | undefined, v: string) => {
    const f = l?.fields.find((x) => x.key === field);
    return f ? optionLabel(f, v) : v;
  };
  /** "Mosquito Sites - Renmark Paringa Council" */
  const sitesTitle = (l: SiteLayer | undefined, field: string, values: string[]) =>
    l ? [l.name, field && values.length ? values.map((v) => valueLabel(l, field, v)).join(", ") : ""].filter(Boolean).join(" - ") : "";
  const autoTitle = (f: FormState) =>
    [f.jobIds.map(jobName).sort().join(", "), sitesTitle(siteLayer, f.siteField, f.perValue ? [] : f.siteValues)].filter(Boolean).join(" · ").slice(0, 120);
  const title = form ? (form.titleTouched ? form.title : autoTitle(form)) : "";
  const shownJobs = useMemo(() => {
    const q = jobQuery.trim().toLowerCase();
    const sel = new Set(form?.jobIds ?? []);
    return jobs.filter((j) => (j.active || sel.has(j.id)) && (!q || j.job_number.toLowerCase().includes(q) || sel.has(j.id)));
  }, [jobs, jobQuery, form?.jobIds]);

  const problem = !form ? null
    : !form.jobIds.length && !form.siteLayerId ? "Pick at least one job, or a site layer."
    : form.siteField && !form.siteValues.length ? `Tick at least one ${siteFieldDef?.label ?? "value"}, or show every site.`
    : !title.trim() ? "Give the map a title."
    : form.jobIds.length > 0 && !form.layers.length ? "Pick at least one layer."
    : form.dateMode === "range" && form.to < form.from ? "The end date is before the start date."
    : form.expires && form.expires < today() ? "The expiry date has already passed."
    : null;

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!form || problem) return;
    const v: SharedMapInput = {
      title: title.trim(),
      message: form.message.trim() || null,
      job_ids: form.jobIds,
      from_at: form.dateMode === "all" ? null : startOf(form.from),
      to_at: form.dateMode === "range" ? endOf(form.to) : null,
      layers: form.layers,
      show_notes: form.showNotes,
      allow_download: form.allowDownload,
      expires_at: form.expires ? endOf(form.expires) : null,
      // only sent when it matters, so saving still works before 025_share_intro.sql is run
      ...(form.hasIntroCol || !form.showIntro ? { show_intro: form.showIntro } : {}),
      // likewise the site columns (031_council_maps.sql)
      ...(form.hasSiteCols || form.siteLayerId ? {
        site_layer_id: form.siteLayerId || null,
        site_field: form.siteLayerId && form.siteField ? form.siteField : null,
        site_values: form.siteLayerId && form.siteField ? form.siteValues : null,
        show_history: form.showHistory,
      } : {}),
    };
    setBusy("form");
    try {
      if (!form.id && form.perValue && form.siteField && form.siteValues.length > 1) {
        // one link per council (or whatever the field is): each with that value only
        for (const val of form.siteValues) {
          await source.createSharedMap({ ...v, site_values: [val], title: `${title.trim()} - ${valueLabel(siteLayer, form.siteField, val)}`.slice(0, 120) });
        }
        tell(`${form.siteValues.length} links made, one for each ${siteFieldDef?.label.toLowerCase() ?? "value"}. Copy each one below.`);
        setForm(null);
        await load();
        return;
      }
      if (form.id) {
        await source.updateSharedMap(form.id, v);
        tell("Changes saved. Anyone with the link sees them next time they open it.");
      } else {
        const made = await source.createSharedMap(v);
        setFresh(made.id);
        const ok = await copy(shareUrl(made.token));
        tell(ok ? "Link made and copied - paste it into an email or message to your client." : "Link made - copy it below.");
      }
      setForm(null);
      await load();
    } catch (x) { fail(x); } finally { setBusy(null); }
  }

  async function setOff(r: SharedMapRow, off: boolean) {
    setBusy(r.id);
    try {
      await source.updateSharedMap(r.id, { revoked_at: off ? new Date().toISOString() : null });
      await load();
      tell(off ? `"${r.title}" turned off. The link no longer opens.` : `"${r.title}" turned back on.`);
    } catch (x) { fail(x); } finally { setBusy(null); }
  }

  async function remove(r: SharedMapRow) {
    if (sure !== r.id) return setSure(r.id);
    setSure(null);
    setBusy(r.id);
    try {
      await source.deleteSharedMap(r.id);
      await load();
      tell(`"${r.title}" deleted.`);
    } catch (x) { fail(x); } finally { setBusy(null); }
  }

  const set = (v: Partial<FormState>) => form && setForm({ ...form, ...v });
  const toggleJob = (id: string) => form && set({ jobIds: form.jobIds.includes(id) ? form.jobIds.filter((x) => x !== id) : [...form.jobIds, id] });
  const toggleLayer = (l: WorkspaceLayer) => form && set({ layers: form.layers.includes(l) ? form.layers.filter((x) => x !== l) : LAYERS.filter((x) => x === l || form.layers.includes(x)) });

  return (
    <main className="page">
      <div className="page-inner team shares">
        <div className="page-head">
          <h1>Client maps</h1>
          <p className="muted">Send a client a link to a live, read-only map of their jobs or sites (e.g. a council's mosquito sites). They don't need an account, and they only see what you choose here.</p>
        </div>

        {error && <p className="error">{error}</p>}
        {note && <p className="note-ok"><Icon name="check" size={16} />{note}</p>}

        {!form ? (
          <button className="primary new-share" onClick={() => { setForm(blank()); setFresh(null); }}><Icon name="plus" size={16} />New client map</button>
        ) : (
          <section className="card-block share-form">
            <h2>{form.id ? "Change client map" : "New client map"}</h2>
            <form onSubmit={save}>
              <div className="sf-row">
                <span className="sf-label">Jobs</span>
                <div>
                  <input className="sf-search" value={jobQuery} onChange={(e) => setJobQuery(e.target.value)} placeholder="Find a job" />
                  <div className="job-chips">
                    {shownJobs.map((j) => (
                      <label key={j.id} className={`chip ${form.jobIds.includes(j.id) ? "on" : ""}`}>
                        <input type="checkbox" checked={form.jobIds.includes(j.id)} onChange={() => toggleJob(j.id)} />
                        {j.job_number}
                      </label>
                    ))}
                    {!shownJobs.length && <span className="muted small">No jobs match.</span>}
                  </div>
                </div>
              </div>

              {siteLayers.length > 0 && (
                <div className="sf-row">
                  <span className="sf-label">Sites</span>
                  <div className="sf-sites">
                    <select value={form.siteLayerId} onChange={(e) => set({ siteLayerId: e.target.value, siteField: "", siteValues: [], perValue: false })} aria-label="Site layer">
                      <option value="">None - spray records only</option>
                      {siteLayers.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
                    </select>
                    {siteLayer && (
                      <>
                        {pickFields(siteLayer).length > 0 && (
                          <label className="sf-inline">
                            <span>Which sites</span>
                            <select value={form.siteField} onChange={(e) => set({ siteField: e.target.value, siteValues: [], perValue: false })}>
                              <option value="">Every site</option>
                              {pickFields(siteLayer).map((f) => <option key={f.key} value={f.key}>Only some - by {f.label}</option>)}
                            </select>
                          </label>
                        )}
                        {siteFieldDef && (
                          <div className="job-chips">
                            {(siteFieldDef.options ?? []).map((o) => (
                              <label key={o.value} className={`chip ${form.siteValues.includes(o.value) ? "on" : ""}`}>
                                <input type="checkbox" checked={form.siteValues.includes(o.value)}
                                  onChange={() => set({ siteValues: form.siteValues.includes(o.value) ? form.siteValues.filter((x) => x !== o.value) : [...form.siteValues, o.value] })} />
                                {o.label ?? o.value}
                              </label>
                            ))}
                          </div>
                        )}
                        {!form.id && siteFieldDef && form.siteValues.length > 1 && (
                          <label className="sf-inline"><input type="checkbox" checked={form.perValue} onChange={(e) => set({ perValue: e.target.checked })} />
                            Make a separate link for each {siteFieldDef.label.toLowerCase()} ({form.siteValues.length} links)</label>
                        )}
                        {siteLayer.visit_fields.length > 0 && (
                          <label className="sf-inline"><input type="checkbox" checked={form.showHistory} onChange={(e) => set({ showHistory: e.target.checked })} />
                            Show each site's visit history<span className="muted small"> (otherwise just the latest visit)</span></label>
                        )}
                        <p className="muted small">The dates below choose which visits show. Photos, who recorded each visit, and retired sites aren't shown; comments only with "Show record notes".</p>
                      </>
                    )}
                  </div>
                </div>
              )}

              <label className="sf-row">
                <span className="sf-label">Title</span>
                <input value={title} maxLength={120} placeholder="e.g. Boxthorn control, Lot 4" onChange={(e) => set({ title: e.target.value, titleTouched: true })} />
              </label>

              <div className="sf-row">
                <span className="sf-label">Dates</span>
                <div>
                  <div className="seg small">
                    <button type="button" className={form.dateMode === "all" ? "on" : ""} onClick={() => set({ dateMode: "all" })}>All work</button>
                    <button type="button" className={form.dateMode === "from" ? "on" : ""} onClick={() => set({ dateMode: "from" })}>From a date</button>
                    <button type="button" className={form.dateMode === "range" ? "on" : ""} onClick={() => set({ dateMode: "range" })}>Between dates</button>
                  </div>
                  {form.dateMode !== "all" && (
                    <div className="sf-dates">
                      <input type="date" value={form.from} onChange={(e) => set({ from: e.target.value })} aria-label="From" />
                      {form.dateMode === "range" && <><span>to</span><input type="date" value={form.to} onChange={(e) => set({ to: e.target.value })} aria-label="To" /></>}
                    </div>
                  )}
                  <p className="muted small">{form.dateMode === "range" ? "A fixed record of that period, e.g. one inspection round." : form.jobIds.length ? "New work on these jobs appears on the map as it's recorded." : "New visits appear on the map as they're recorded."}</p>
                </div>
              </div>

              {form.jobIds.length > 0 && <div className="sf-row">
                <span className="sf-label">Show</span>
                <div className="sf-checks">
                  {LAYERS.map((l) => (
                    <label key={l}><input type="checkbox" checked={form.layers.includes(l)} onChange={() => toggleLayer(l)} />{LAYER_NAMES[l]}</label>
                  ))}
                </div>
              </div>}

              <label className="sf-row">
                <span className="sf-label">Message</span>
                <textarea rows={2} maxLength={1000} value={form.message} onChange={(e) => set({ message: e.target.value })} placeholder="Optional: shown at the top of the map, e.g. Follow-up spray booked for early December." />
              </label>

              <div className="sf-row">
                <span className="sf-label">Options</span>
                <div className="sf-checks col">
                  <label><input type="checkbox" checked={form.showNotes} onChange={(e) => set({ showNotes: e.target.checked })} />Show record notes<span className="muted small"> - check they hold nothing private, like gate codes</span></label>
                  <label><input type="checkbox" checked={form.allowDownload} onChange={(e) => set({ allowDownload: e.target.checked })} />Let them download the records (CSV, GeoJSON)</label>
                  <label><input type="checkbox" checked={form.showIntro} onChange={(e) => set({ showIntro: e.target.checked })} />Open with the "How to use this map" box<span className="muted small"> - shown once; they can open it again from "How to use"</span></label>
                </div>
              </div>

              <label className="sf-row">
                <span className="sf-label">Expires</span>
                <div className="sf-dates">
                  <input type="date" value={form.expires} min={today()} onChange={(e) => set({ expires: e.target.value })} aria-label="Link stops working after" />
                  {form.expires ? <button type="button" className="link" onClick={() => set({ expires: "" })}>never</button> : <span className="muted small">Never - leave blank, or pick the last day it should work</span>}
                </div>
              </label>

              <div className="sf-actions">
                {problem && <span className="field-note">{problem}</span>}
                <button type="button" className="ghost" onClick={() => setForm(null)} disabled={busy === "form"}>Cancel</button>
                <button type="submit" className="primary" disabled={!!problem || busy === "form"}>
                  {busy === "form" ? <><span className="spinner" />Saving…</> : form.id ? "Save changes" : <><Icon name="check" size={15} />{form.perValue && form.siteField && form.siteValues.length > 1 ? `Make ${form.siteValues.length} links` : "Make link"}</>}
                </button>
              </div>
            </form>
          </section>
        )}

        <section className="card-block">
          <h2>Your client maps {rows && <span className="muted">· {rows.length}</span>}</h2>
          {!rows && !error && <p className="muted"><span className="spinner" /> Loading…</p>}
          {rows && !rows.length && <p className="muted">None yet. Make one above, or press Share on the Map tab to share what's showing there.</p>}
          {rows && rows.length > 0 && (
            <div className="share-list">
              {rows.map((r) => {
                const st = shareStatus(r);
                const url = shareUrl(r.token);
                return (
                  <div key={r.id} className={`share-item ${fresh === r.id ? "fresh" : ""} ${busy === r.id ? "busy" : ""}`}>
                    <div className="si-main">
                      <div className="si-title">
                        <b>{r.title}</b>
                        <span className={`pill-status ${st}`}>{st === "live" ? "Live" : st === "off" ? "Turned off" : "Expired"}</span>
                      </div>
                      <div className="muted small">
                        {[r.job_ids.map(jobName).join(", "), r.site_layer_id ? sitesTitle(siteLayers.find((l) => l.id === r.site_layer_id), r.site_field ?? "", r.site_values ?? []) || "Site layer" : ""].filter(Boolean).join(" · ")} · {describeRange(r.from_at, r.to_at)}
                        {r.expires_at && st !== "expired" && <> · until {shortDay(new Date(Date.parse(r.expires_at) - 1).toISOString())}</>}
                      </div>
                      <div className="muted small">
                        {r.view_count ? `Opened ${r.view_count.toLocaleString()} time${r.view_count === 1 ? "" : "s"}, last ${ago(r.last_viewed_at!)}` : "Not opened yet"}
                        {r.show_notes && " · shows notes"}{r.allow_download && " · downloads on"}{r.show_intro === false && " · no welcome box"}
                      </div>
                      {st === "live" && (
                        <div className="si-link">
                          <input readOnly value={url} onFocus={(e) => e.target.select()} aria-label="Link" />
                          <button className="ghost" onClick={async () => tell((await copy(url)) ? "Link copied." : "Select the link and copy it.")}>Copy</button>
                          <a className="ghost btn" href={url} target="_blank" rel="noopener">Open</a>
                          <a className="ghost btn" href={`mailto:?subject=${encodeURIComponent(r.title)}&body=${encodeURIComponent(`Here's a live map of the work:\n\n${url}\n`)}`}>Email</a>
                        </div>
                      )}
                    </div>
                    <div className="si-actions">
                      <button className="ghost" onClick={() => { setForm(fromRow(r)); setFresh(null); window.scrollTo({ top: 0, behavior: "smooth" }); }} disabled={busy === r.id}><Icon name="edit" size={15} />Change</button>
                      <button className="ghost" onClick={() => setOff(r, !r.revoked_at)} disabled={busy === r.id}>{r.revoked_at ? "Turn on" : "Turn off"}</button>
                      <button className={`ghost danger ${sure === r.id ? "sure" : ""}`} onClick={() => remove(r)} onBlur={() => setSure(null)} disabled={busy === r.id}>
                        <Icon name="trash" size={15} />{sure === r.id ? "Sure?" : "Delete"}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        <MapRegister source={source} />

        <section className="card-block roles-help">
          <h2>What clients see</h2>
          <p className="muted small">The map, a summary of the work (points, area and length treated), a species legend, and the details of any record they tap. Never photos, other jobs, your team, or anything they could change. Turning a link off or deleting it stops it working straight away.</p>
          <p className="muted small">With a site layer (e.g. one council's mosquito sites): the sites, coloured as on your map, each site's fields and latest visit in the dates, and its visit history if that's on. Not photos, who recorded the visits, or retired sites.</p>
        </section>
      </div>
    </main>
  );
}

// --- the map register: every numbered PDF map ------------------------------------

const csvCell = (v: unknown) => {
  const t = v == null ? "" : String(v);
  return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
};

function MapRegister({ source }: { source: PlatformSource }) {
  const [rows, setRows] = useState<MapIssue[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [project, setProject] = useState("");
  const [q, setQ] = useState("");
  const [saving, setSaving] = useState<string | null>(null);

  useEffect(() => {
    source.mapIssues().then(setRows, (e) => {
      setRows([]);
      setError(/map_issues|relation|404/.test(String(e?.message)) ? "Run 019_map_register.sql in Supabase to start the register." : e.message ?? String(e));
    });
  }, [source]);

  const projects = useMemo(() => [...new Set((rows ?? []).map((r) => r.project_no).filter(Boolean) as string[])].sort().reverse(), [rows]);
  const shown = useMemo(() => {
    const t = q.trim().toLowerCase();
    return (rows ?? []).filter((r) => (!project || r.project_no === project)
      && (!t || [r.ref, r.title, r.sent_to, r.notes, ...r.jobs].some((v) => v?.toLowerCase().includes(t))));
  }, [rows, project, q]);

  async function save(r: MapIssue, patch: { sent_to?: string; notes?: string }) {
    const key = Object.keys(patch)[0] as "sent_to" | "notes";
    const v = (patch[key] ?? "").trim() || null;
    if ((r[key] ?? null) === v) return;
    setSaving(r.id);
    try {
      await source.updateMapIssue(r.id, { [key]: v });
      setRows((list) => (list ?? []).map((x) => (x.id === r.id ? { ...x, [key]: v } : x)));
    } catch (e: any) { setError(e.message ?? String(e)); } finally { setSaving(null); }
  }

  async function openPdf(r: MapIssue) {
    try {
      const url = await source.mapPdfUrl(r.pdf_path!);
      const a = Object.assign(document.createElement("a"), { href: url, target: "_blank", rel: "noopener", download: `${r.ref} ${r.title}.pdf` });
      a.click();
    } catch (e: any) { setError(e.message ?? String(e)); }
  }

  function csv() {
    const head = ["Map reference", "Title", "Jobs", "Paper", "Compiled", "Issued", "Issued by", "Sent to", "Notes"];
    const lines = shown.map((r) => [r.ref, r.title, r.jobs.join("; "), r.paper, r.compiled, new Date(r.issued_at).toLocaleString("en-AU", { timeZone: CONFIG.timeZone }), r.issued_by_email, r.sent_to, r.notes].map(csvCell).join(","));
    const url = URL.createObjectURL(new Blob([[head.join(","), ...lines].join("\r\n")], { type: "text/csv" }));
    const a = Object.assign(document.createElement("a"), { href: url, download: `map-register${project ? `-${project}` : ""}.csv` });
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return (
    <section className="card-block register">
      <h2>Map register {rows && <span className="muted">· {rows.length}</span>}</h2>
      <p className="muted small">Every numbered PDF map. Note who each went to, so you can always say which map a client has.</p>
      {error && <p className="error">{error}</p>}
      {rows && rows.length > 0 && (
        <div className="reg-tools">
          <select value={project} onChange={(e) => setProject(e.target.value)} aria-label="Project">
            <option value="">All projects</option>
            {projects.map((p) => <option key={p} value={p}>{p.length === 4 ? `${p} (no project)` : p}</option>)}
          </select>
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a map" aria-label="Find a map" />
          <button className="ghost" onClick={csv}><Icon name="download" size={15} />CSV</button>
        </div>
      )}
      {rows === null && <p className="muted"><span className="spinner" /> Loading…</p>}
      {rows && !rows.length && !error && <p className="muted">No maps yet. Print one from the Map tab and it appears here with its number.</p>}
      {shown.length > 0 && (
        <div className="reg-wrap">
          <table className="reg">
            <thead><tr><th>Reference</th><th>Map</th><th>Issued</th><th>Sent to</th><th>Notes</th><th aria-label="PDF" /></tr></thead>
            <tbody>
              {shown.map((r) => (
                <tr key={r.id} className={saving === r.id ? "busy" : ""}>
                  <td className="ref">{r.ref}</td>
                  <td><b>{r.title || "(untitled)"}</b><div className="muted small">{[r.jobs.join(", "), r.paper, r.compiled && `compiled ${shortDay(`${r.compiled}T12:00:00`)}`].filter(Boolean).join(" · ")}</div></td>
                  <td className="small">{shortDay(r.issued_at)}<div className="muted">{r.issued_by_email?.split("@")[0]}</div></td>
                  <td><input defaultValue={r.sent_to ?? ""} placeholder="e.g. DEW, emailed" onBlur={(e) => save(r, { sent_to: e.target.value })} aria-label={`Sent to, ${r.ref}`} /></td>
                  <td><input defaultValue={r.notes ?? ""} onBlur={(e) => save(r, { notes: e.target.value })} aria-label={`Notes, ${r.ref}`} /></td>
                  <td>{r.pdf_path ? <button className="ghost sm" onClick={() => openPdf(r)} title={`Download the PDF of ${r.ref} as issued`}><Icon name="download" size={14} />PDF</button> : <span className="muted small" title="Made before copies were kept, or still uploading">-</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
