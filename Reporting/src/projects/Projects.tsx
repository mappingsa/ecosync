// Projects page (owners and editors): one project per piece of work - 2026-004 Eyre
// Peninsula Landscape Board, 2026-007 Mosquito Riverland Councils - with its jobs
// (works orders) and its layers. Picking a project on the Map shows just that work.

import { useEffect, useMemo, useState, type FormEvent } from "react";
import type { JobRow, PlatformSource, RefLayer } from "../data/platform";
import { LayerBuilder } from "../layers/LayerBuilder";
import { projectTitle, type LayerDraft, type Project, type SiteLayer } from "../layers/sites";
import { Icon } from "../ui/Icon";

type Client = { id: string; code: string; name: string };
type Layer = SiteLayer & { active: boolean };

const GEOM_NAME = { point: "points", line: "lines", polygon: "areas" } as const;

export function Projects({ source, isOwner }: { source: PlatformSource; isOwner: boolean }) {
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [jobs, setJobs] = useState<JobRow[]>([]);
  const [clients, setClients] = useState<Client[]>([]);
  const [layers, setLayers] = useState<Layer[]>([]);
  const [refs, setRefs] = useState<RefLayer[]>([]);
  const [categories, setCategories] = useState<string[]>([]);
  const [edit, setEdit] = useState<(Partial<Project> & { project_no: string; name: string }) | null>(null);
  const [builder, setBuilder] = useState<{ layer: Layer | null; projectId: string | null } | null>(null);
  const [showOld, setShowOld] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const load = () => {
    source.projects().then(setProjects, (e) => { setProjects([]); setError(String(e?.message ?? e)); });
    source.jobRows().then(setJobs, () => setJobs([]));
    source.clientList().then(setClients, () => setClients([]));
    source.allSiteLayers().then(setLayers, () => setLayers([]));
    source.refLayers().then(setRefs, () => setRefs([]));
    source.products().then((ps) => setCategories([...new Set(ps.map((p) => p.category).filter((c): c is string => !!c))]), () => undefined);
  };
  useEffect(load, [source]); // eslint-disable-line react-hooks/exhaustive-deps

  const done = (msg: string) => { setNote(msg); setError(null); };
  const fail = (e: any) => { setError(String(e?.message ?? e).replace(/.*duplicate key.*/, "That project number is already used.")); setNote(null); };

  const shown = useMemo(() => (projects ?? []).filter((p) => showOld || p.active), [projects, showOld]);
  const jobsOf = (p: Project) => jobs.filter((j) => j.project_no === p.project_no).sort((a, b) => a.job_number.localeCompare(b.job_number));
  const clientOf = (id: string | null | undefined) => clients.find((c) => c.id === id);
  const problem = edit ? (!/^\d{4}-\d{3}$/.test(edit.project_no.trim()) ? "Project numbers look like 2026-007 - the number on the Drive project folder."
    : !edit.name.trim() ? "Give the project a name." : !edit.id && (projects ?? []).some((p) => p.project_no === edit.project_no.trim()) ? `${edit.project_no} is already a project.` : null) : null;

  async function saveProject(e: FormEvent) {
    e.preventDefault();
    if (!edit || problem) return;
    setBusy(true);
    try {
      const v = { name: edit.name.trim(), description: edit.description?.trim() || null, client_id: edit.client_id ?? null, active: edit.active ?? true };
      const p = edit.id ? await source.updateProject(edit.id, v) : await source.createProject({ project_no: edit.project_no.trim(), ...v });
      if (!edit.id && (v.client_id || v.active === false)) await source.updateProject(p.id, { client_id: v.client_id, active: v.active });
      setProjects((list) => [...(list ?? []).filter((x) => x.id !== p.id), { ...(list ?? []).find((x) => x.id === p.id), ...p, ...v }].sort((a, b) => a.project_no.localeCompare(b.project_no)));
      setEdit(null);
      done(`${projectTitle(p)} saved.`);
    } catch (x) {
      fail(x);
    } finally {
      setBusy(false);
    }
  }

  async function saveLayer(d: LayerDraft) {
    if (!builder) return;
    setBusy(true);
    try {
      const l = builder.layer ? await source.updateLayer(builder.layer.id, d) : await source.createLayer(d, builder.projectId);
      setLayers((list) => [...list.filter((x) => x.id !== l.id), { ...l, active: (l as Layer).active ?? true }].sort((a, b) => a.name.localeCompare(b.name)));
      setBuilder(null);
      done(builder.layer ? `${l.name} saved.` : `${l.name} created. Add sites to it on the Map.`);
    } catch (x) {
      fail(x);
    } finally {
      setBusy(false);
    }
  }

  async function moveLayer(kind: "site" | "reference", id: string, projectId: string | null) {
    try {
      await source.setLayerProject(kind, id, projectId);
      if (kind === "site") setLayers((ls) => ls.map((l) => (l.id === id ? { ...l, project_id: projectId } : l)));
      else setRefs((rs) => rs.map((r) => (r.id === id ? { ...r, project_id: projectId } : r)));
      done(projectId ? `Moved to ${projectTitle(projects!.find((p) => p.id === projectId)!)}.` : "Now shown in every project.");
    } catch (x) {
      fail(x);
    }
  }

  async function layerOnOff(l: Layer) {
    try {
      const u = await source.updateLayer(l.id, { active: !l.active });
      setLayers((ls) => ls.map((x) => (x.id === l.id ? { ...x, ...u, active: !l.active } : x)));
      done(l.active ? `${l.name} hidden from the Map (its sites are kept).` : `${l.name} back on the Map.`);
    } catch (x) {
      fail(x);
    }
  }

  const movePicker = (kind: "site" | "reference", id: string, current: string | null | undefined) => (
    <select className="move-sel" value={current ?? ""} onChange={(e) => moveLayer(kind, id, e.target.value || null)} aria-label="Project" disabled={kind === "site" && !isOwner}>
      <option value="">Every project</option>
      {(projects ?? []).map((p) => <option key={p.id} value={p.id}>{projectTitle(p)}</option>)}
    </select>
  );

  const layerRows = (projectId: string | null) => {
    const ls = layers.filter((l) => (l.project_id ?? null) === projectId);
    const rs = refs.filter((r) => (r.project_id ?? null) === projectId);
    if (!ls.length && !rs.length) return <p className="muted small">No layers{projectId ? " in this project yet" : ""}.</p>;
    return (
      <ul className="proj-layers">
        {ls.map((l) => (
          <li key={l.id} className={l.active !== false ? "" : "inactive"}>
            <span className="lsym site" />
            <span className="lname"><b>{l.name}</b><span className="muted small"> · {GEOM_NAME[l.geometry_type]} · {l.fields.length + l.visit_fields.length} fields{l.visit_fields.length ? " · visit history" : ""}{l.active !== false ? "" : " · hidden"}</span></span>
            {movePicker("site", l.id, l.project_id)}
            {isOwner && <button className="ghost sm" onClick={() => { setBuilder({ layer: l, projectId: l.project_id ?? null }); setEdit(null); window.scrollTo({ top: 0, behavior: "smooth" }); }}><Icon name="edit" size={14} />Fields</button>}
            {isOwner && <button className="ghost sm" onClick={() => layerOnOff(l)}>{l.active !== false ? "Hide" : "Show"}</button>}
          </li>
        ))}
        {rs.map((r) => (
          <li key={r.id}>
            <span className="swatch" style={{ background: r.colour }} />
            <span className="lname"><b>{r.name}</b><span className="muted small"> · reference layer · {r.feature_count.toLocaleString()} features</span></span>
            {movePicker("reference", r.id, r.project_id)}
          </li>
        ))}
      </ul>
    );
  };

  const projName = (id: string | null) => (id ? projectTitle((projects ?? []).find((p) => p.id === id) ?? { project_no: "", name: "" }) : null);

  return (
    <main className="page">
      <div className="page-inner team projects-page">
        <div className="page-head">
          <h1>Projects</h1>
          <p className="muted">Each project holds one piece of work: its jobs (works orders) and its layers. Pick a project on the Map to see just that work; "All work" shows everything.</p>
        </div>
        {error && <p className="error">{error}</p>}
        {note && <p className="note-ok"><Icon name="check" size={16} />{note}</p>}

        {builder && (
          <LayerBuilder
            layer={builder.layer}
            otherNames={layers.filter((l) => l.id !== builder.layer?.id).map((l) => l.name)}
            categories={categories}
            projectName={projName(builder.projectId)}
            saving={busy}
            onSave={saveLayer}
            onCancel={() => setBuilder(null)}
          />
        )}

        {!builder && (edit ? (
          <section className="card-block">
            <h2>{edit.id ? `Change ${edit.project_no}` : "New project"}</h2>
            <form className="job-form" onSubmit={saveProject}>
              <label className="jf"><span>Project number</span>
                <input value={edit.project_no} onChange={(e) => setEdit({ ...edit, project_no: e.target.value })} placeholder="e.g. 2026-008" maxLength={8} disabled={!!edit.id} autoFocus={!edit.id} />
                <small className="muted">The number on the Drive project folder. Jobs with this project number belong to it.</small>
              </label>
              <label className="jf"><span>Name</span><input value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} placeholder="e.g. Eyre Peninsula Landscape Board" maxLength={120} autoFocus={!!edit.id} /></label>
              <label className="jf"><span>Client</span>
                <select value={edit.client_id ?? ""} onChange={(e) => setEdit({ ...edit, client_id: e.target.value || null })}>
                  <option value="">(none)</option>
                  {clients.map((c) => <option key={c.id} value={c.id}>{c.code} · {c.name}</option>)}
                </select>
              </label>
              <label className="jf wide"><span>Description</span><textarea rows={2} value={edit.description ?? ""} onChange={(e) => setEdit({ ...edit, description: e.target.value })} maxLength={1000} /></label>
              <label className="toggle-row jf-check"><input type="checkbox" checked={edit.active ?? true} onChange={(e) => setEdit({ ...edit, active: e.target.checked })} /><span className="lname">Active - listed in the Map's project picker</span></label>
              <div className="sf-actions wide">
                {problem && <span className="field-note">{problem}</span>}
                <button type="button" className="ghost" onClick={() => setEdit(null)} disabled={busy}>Cancel</button>
                <button type="submit" className="primary" disabled={!!problem || busy}>{busy ? <><span className="spinner" />Saving…</> : edit.id ? "Save changes" : <><Icon name="check" size={15} />Add project</>}</button>
              </div>
            </form>
          </section>
        ) : (
          <button className="primary new-share" onClick={() => { setEdit({ project_no: "", name: "", active: true }); setNote(null); }}><Icon name="plus" size={16} />New project</button>
        ))}

        <div className="reg-tools">
          <label className="toggle-row"><input type="checkbox" checked={showOld} onChange={(e) => setShowOld(e.target.checked)} /><span className="lname">Show finished projects</span></label>
        </div>
        {!projects && <p className="muted"><span className="spinner" /> Loading…</p>}
        {projects && !projects.length && <p className="muted">No projects yet. Run 029_projects.sql in Supabase if you haven't, or add one above.</p>}

        {shown.map((p) => {
          const js = jobsOf(p);
          const c = clientOf(p.client_id);
          return (
            <section key={p.id} className={`card-block proj-card ${p.active ? "" : "inactive"}`}>
              <div className="proj-head">
                <h2><span className="ref">{p.project_no}</span> {p.name}{!p.active && <span className="muted small"> · finished</span>}</h2>
                <button className="ghost sm" onClick={() => { setEdit({ ...p }); setBuilder(null); setNote(null); window.scrollTo({ top: 0, behavior: "smooth" }); }}><Icon name="edit" size={14} />Change</button>
              </div>
              {(c || p.description) && <p className="muted">{[c && `${c.code} · ${c.name}`, p.description].filter(Boolean).join(" - ")}</p>}
              <h4 className="sub">Jobs <span className="muted small">· EcoSyncField records on these show in the project</span></h4>
              {js.length ? (
                <div className="job-chips">{js.map((j) => <span key={j.id} className={`job-chip ${j.active ? "" : "old"}`} title={j.title ?? undefined}>{j.job_number}{!j.active && " (finished)"}</span>)}</div>
              ) : <p className="muted small">None. A job joins this project when its project number on the Jobs page is {p.project_no}.</p>}
              <h4 className="sub">Layers</h4>
              {layerRows(p.id)}
              {isOwner && <button className="ghost sm" onClick={() => { setBuilder({ layer: null, projectId: p.id }); setEdit(null); window.scrollTo({ top: 0, behavior: "smooth" }); }}><Icon name="plus" size={14} />New layer</button>}
            </section>
          );
        })}

        {projects && (
          <section className="card-block proj-card">
            <h2>In every project</h2>
            <p className="muted small">Layers that aren't in a project show under All work and in every project. Move one into a project to keep it with that work.</p>
            {layerRows(null)}
            {isOwner && <button className="ghost sm" onClick={() => { setBuilder({ layer: null, projectId: null }); setEdit(null); window.scrollTo({ top: 0, behavior: "smooth" }); }}><Icon name="plus" size={14} />New layer</button>}
          </section>
        )}
      </div>
    </main>
  );
}
