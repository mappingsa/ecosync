// Jobs page (owners and editors): the works orders and contracts records are
// logged against, and the Drive project each belongs to - which is what numbers
// its PDF maps (2026-004-M03).

import { useEffect, useMemo, useState, type FormEvent } from "react";
import type { JobRow, PlatformSource } from "../data/platform";
import { Icon } from "../ui/Icon";

type Client = { id: string; code: string; name: string };
type Draft = Omit<JobRow, "id" | "aliases"> & { id: string | null; aliases: string[] };

const blank = (): Draft => ({
  id: null, job_number: "", client_id: null, letterhead: "FPE", title: "", property_address: "", owner_contact: "",
  default_equipment: "", default_chemicals: "", aliases: [], active: true, notes: "", project_no: "",
});

/** Plain-English problems with a job number or project number, or null. */
export function jobProblem(d: Pick<Draft, "job_number" | "project_no">, taken: string[]): string | null {
  const n = d.job_number.trim();
  if (!n) return "Give the job a number, e.g. EP-C493.3.";
  if (/[_\s]/.test(n)) return "Use a hyphen in job numbers, not an underscore or a space (EP-C493.3) - client maps and reports match on it.";
  if (taken.some((t) => t.toLowerCase() === n.toLowerCase())) return `There's already a job ${n}.`;
  if (d.project_no && !/^\d{4}-\d{3}$/.test(d.project_no.trim())) return "Project numbers look like 2026-004 - the number at the front of the Drive project folder.";
  return null;
}

const friendly = (e: any) => {
  const m = String(e?.message ?? e);
  if (/duplicate key|jobs_org_id_job_number_key/.test(m)) return "There's already a job with that number.";
  if (/project_no/.test(m) && /column/.test(m)) return "Run 019_map_register.sql in Supabase to add project numbers.";
  return m;
};

export function Jobs({ source, onChanged }: { source: PlatformSource; onChanged?: () => void }) {
  const [rows, setRows] = useState<JobRow[] | null>(null);
  const [clients, setClients] = useState<Client[]>([]);
  const [edit, setEdit] = useState<Draft | null>(null);
  const [showOld, setShowOld] = useState(false);
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    source.jobRows().then(setRows, (e) => { setRows([]); setError(friendly(e)); });
    source.clientList().then(setClients, () => setClients([]));
  }, [source]);

  const hasProjects = useMemo(() => (rows ?? []).some((r) => "project_no" in r), [rows]);
  const clientOf = (id: string | null) => clients.find((c) => c.id === id);
  const shown = useMemo(() => {
    const t = q.trim().toLowerCase();
    return (rows ?? []).filter((r) => (showOld || r.active) && (!t || [r.job_number, r.title, r.property_address, r.project_no, clientOf(r.client_id)?.name, ...(r.aliases ?? [])].some((v) => v?.toLowerCase().includes(t))));
  }, [rows, q, showOld, clients]); // eslint-disable-line react-hooks/exhaustive-deps

  const old = edit?.id ? rows?.find((r) => r.id === edit.id) : undefined;
  const problem = edit ? jobProblem(edit, (rows ?? []).filter((r) => r.id !== edit.id).map((r) => r.job_number)) : null;

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!edit || problem) return;
    setBusy(true);
    try {
      const { id, ...v } = edit;
      const body: Partial<JobRow> = {
        ...v, job_number: v.job_number.trim(), project_no: hasProjects || !id ? (v.project_no ?? "").trim() || null : undefined,
        title: v.title?.trim() || null, property_address: v.property_address?.trim() || null, owner_contact: v.owner_contact?.trim() || null,
        default_equipment: v.default_equipment?.trim() || null, default_chemicals: v.default_chemicals?.trim() || null, notes: v.notes?.trim() || null,
      };
      if (!hasProjects) delete body.project_no;
      delete (body as any).aliases; // set by saveJob on a rename
      const saved = await source.saveJob(id, body, old);
      setRows((list) => [...(list ?? []).filter((r) => r.id !== saved.id), saved].sort((a, b) => a.job_number.localeCompare(b.job_number)));
      setEdit(null);
      setNote(old && old.job_number !== saved.job_number
        ? `Saved. ${old.job_number} is kept as an old name for ${saved.job_number}, so imports and reports still match it.`
        : `${saved.job_number} saved.`);
      setError(null);
      onChanged?.();
    } catch (x) {
      setError(friendly(x));
    } finally {
      setBusy(false);
    }
  }

  const set = (v: Partial<Draft>) => edit && setEdit({ ...edit, ...v });
  const field = (label: string, key: keyof Draft, extra: Record<string, unknown> = {}) => (
    <label className="jf"><span>{label}</span><input value={(edit?.[key] as string) ?? ""} onChange={(e) => set({ [key]: e.target.value } as Partial<Draft>)} {...extra} /></label>
  );

  return (
    <main className="page">
      <div className="page-inner team jobs">
        <div className="page-head">
          <h1>Jobs</h1>
          <p className="muted">The works orders and contracts that spray records are logged against, and the Drive project each belongs to.</p>
        </div>
        {error && <p className="error">{error}</p>}
        {note && <p className="note-ok"><Icon name="check" size={16} />{note}</p>}

        {edit ? (
          <section className="card-block">
            <h2>{edit.id ? `Change ${old?.job_number ?? "job"}` : "New job"}</h2>
            <form className="job-form" onSubmit={save}>
              {field("Job number", "job_number", { placeholder: "e.g. EP-C493.3", autoFocus: !edit.id, maxLength: 40 })}
              <label className="jf"><span>Project</span>
                <input value={edit.project_no ?? ""} onChange={(e) => set({ project_no: e.target.value })} placeholder="e.g. 2026-004" maxLength={8} disabled={!!rows?.length && !hasProjects} />
                <small className="muted">{!!rows?.length && !hasProjects ? "Run 019_map_register.sql in Supabase to add project numbers." : "The number on the Drive project folder. Numbers this job's PDF maps (2026-004-M03)."}</small>
              </label>
              <label className="jf"><span>Client</span>
                <select value={edit.client_id ?? ""} onChange={(e) => set({ client_id: e.target.value || null })}>
                  <option value="">(none)</option>
                  {clients.map((c) => <option key={c.id} value={c.id}>{c.code} · {c.name}</option>)}
                </select>
              </label>
              <label className="jf"><span>Letterhead</span>
                <select value={edit.letterhead ?? "FPE"} onChange={(e) => set({ letterhead: e.target.value })}>
                  <option value="FPE">FieldPoint Environmental</option>
                  <option value="MSA">Mapping Services Australia</option>
                </select>
              </label>
              {field("Report title", "title", { placeholder: "e.g. Boxthorn control", maxLength: 120 })}
              {field("Property / site", "property_address", { placeholder: "e.g. Lot 4 Sturt Hwy, Berri", maxLength: 200 })}
              {field("Owner / contact", "owner_contact", { maxLength: 200 })}
              {field("Usual equipment", "default_equipment", { maxLength: 200 })}
              {field("Usual chemicals", "default_chemicals", { maxLength: 300 })}
              <label className="jf wide"><span>Notes</span><textarea rows={2} value={edit.notes ?? ""} onChange={(e) => set({ notes: e.target.value })} maxLength={1000} /></label>
              <label className="toggle-row jf-check"><input type="checkbox" checked={edit.active} onChange={(e) => set({ active: e.target.checked })} /><span className="lname">Active - shown in job lists in the field and on the map</span></label>
              {!!edit.aliases?.length && <p className="muted small wide">Old names: {edit.aliases.join(", ")}</p>}
              {old && edit.job_number.trim() && edit.job_number.trim() !== old.job_number && (
                <p className="warn-box wide">
                  <b>Renaming changes this job everywhere, including its past records and reports.</b> If this is a new works order
                  (e.g. EP-C489.5 → EP-C493.3), cancel and use <b>New job</b> instead, then untick Active on the old one when it's finished.
                </p>
              )}
              <div className="sf-actions wide">
                {problem && <span className="field-note">{problem}</span>}
                <button type="button" className="ghost" onClick={() => setEdit(null)} disabled={busy}>Cancel</button>
                <button type="submit" className="primary" disabled={!!problem || busy}>{busy ? <><span className="spinner" />Saving…</> : edit.id ? "Save changes" : <><Icon name="check" size={15} />Add job</>}</button>
              </div>
            </form>
          </section>
        ) : (
          <button className="primary new-share" onClick={() => { setEdit(blank()); setNote(null); }}><Icon name="plus" size={16} />New job</button>
        )}

        <section className="card-block">
          <h2>{showOld ? "All jobs" : "Active jobs"} {rows && <span className="muted">· {shown.length}</span>}</h2>
          <div className="reg-tools">
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a job" aria-label="Find a job" />
            <label className="toggle-row"><input type="checkbox" checked={showOld} onChange={(e) => setShowOld(e.target.checked)} /><span className="lname">Show finished jobs</span></label>
          </div>
          {!rows && <p className="muted"><span className="spinner" /> Loading…</p>}
          {rows && !shown.length && <p className="muted">No jobs{q ? " match" : " yet"}.</p>}
          {shown.length > 0 && (
            <div className="reg-wrap">
              <table className="reg jobs-table">
                <thead><tr><th>Job</th><th>Project</th><th>Client</th><th>Title and site</th><th /></tr></thead>
                <tbody>
                  {shown.map((r) => (
                    <tr key={r.id} className={r.active ? "" : "inactive"}>
                      <td className="ref">{r.job_number}{!r.active && <div className="muted small">finished</div>}</td>
                      <td className="ref">{r.project_no || <span className="muted small" title="No project: its maps are numbered by year">-</span>}</td>
                      <td>{clientOf(r.client_id)?.code ?? <span className="muted">-</span>}</td>
                      <td>{r.title || <span className="muted">(no title)</span>}{r.property_address && <div className="muted small">{r.property_address}</div>}</td>
                      <td><button className="ghost sm" onClick={() => { setEdit({ ...blank(), ...r, project_no: r.project_no ?? "", aliases: r.aliases ?? [] }); setNote(null); window.scrollTo({ top: 0, behavior: "smooth" }); }}><Icon name="edit" size={14} />Change</button></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </main>
  );
}
