import { useEffect, useRef, useState, type FormEvent } from "react";
import { CONFIG } from "../config";
import type { OrgInfo, PlatformSource, Role, TeamMember } from "../data/platform";
import { Icon } from "../ui/Icon";
import { standardDisclaimer } from "../print/layout";
import { Units } from "./Units";
import { projectTitle, type Project } from "../layers/sites";

const ROLE_HELP: Record<Role, string> = {
  owner: "Everything, plus the team, lists and settings.",
  editor: "Add and edit records, draw, import files, fill in job sheets and issue reports.",
  viewer: "See maps, records, photos and issued reports. Changes nothing.",
};
const ROLE_NAME: Record<Role, string> = { owner: "Owner", editor: "Editor", viewer: "Viewer" };
const day = (s: string | null) => (s ? new Date(s).toLocaleDateString("en-AU", { day: "numeric", month: "short", year: "numeric", timeZone: CONFIG.timeZone }) : "");

type Job = { id: string; job_number: string; active: boolean };

/** Owners: who is in the organisation, their roles and job limits, and invites. */
export function Team({ source, me, org, onOrgChange }: { source: PlatformSource; me: string; org: OrgInfo | null; onOrgChange: (o: OrgInfo) => void }) {
  const logoInput = useRef<HTMLInputElement>(null);
  const [people, setPeople] = useState<TeamMember[] | null>(null);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null); // which row (or "invite") is saving
  const [editing, setEditing] = useState<string | null>(null); // whose job list is open

  // invite form
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Role>("editor");
  const [inviteJobs, setInviteJobs] = useState<string[] | null>(null);
  const [inviteProjects, setInviteProjects] = useState<string[] | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [editingProj, setEditingProj] = useState<string | null>(null); // whose project list is open

  async function load() {
    try {
      setPeople(await source.teamMembers());
    } catch (e: any) {
      setError(e.message ?? String(e));
    }
  }
  useEffect(() => {
    load();
    source.domains().then((d) => setJobs(d.jobs), () => undefined);
    source.projects().then(setProjects, () => undefined);
  }, [source]);

  const tell = (msg: string) => {
    setNote(msg);
    setError(null);
    setTimeout(() => setNote((n) => (n === msg ? null : n)), 6000);
  };
  const fail = (e: any) => { setError(e.message ?? String(e)); setNote(null); };

  async function invite(e: FormEvent) {
    e.preventDefault();
    setBusy("invite");
    try {
      const got = await source.invite(email.trim(), role, role === "viewer" ? inviteJobs : null, "invite", role === "owner" ? null : inviteProjects);
      tell(got === "added"
        ? `${email.trim()} already had an EcoSync account and has been added. They can sign in now.`
        : `Invite sent to ${email.trim()}. They'll get an email with a link to choose a password.`);
      setEmail("");
      setInviteJobs(null);
      setInviteProjects(null);
      await load();
    } catch (x) { fail(x); } finally { setBusy(null); }
  }

  async function change(p: TeamMember, v: { role?: Role; job_ids?: string[] | null; project_ids?: string[] | null }) {
    setBusy(p.user_id);
    try {
      await source.setMember(p.user_id, v);
      await load();
      tell(`${p.email} updated.`);
    } catch (x) { fail(x); } finally { setBusy(null); }
  }

  async function remove(p: TeamMember) {
    if (!confirm(`Remove ${p.email} from the organisation? They'll no longer see any of its data.`)) return;
    setBusy(p.user_id);
    try {
      await source.removeMember(p.user_id);
      await load();
      tell(`${p.email} removed.`);
    } catch (x) { fail(x); } finally { setBusy(null); }
  }

  async function resend(p: TeamMember) {
    setBusy(p.user_id);
    try {
      const got = await source.invite(p.email, p.role, p.job_ids, "resend", p.project_ids ?? null);
      tell(got === "resent" ? `Invite sent to ${p.email} again.` : `${p.email} was sent an email to set their password.`);
    } catch (x) { fail(x); } finally { setBusy(null); }
  }

  async function setLogo(file: File | null) {
    if (logoInput.current) logoInput.current.value = "";
    setBusy("logo");
    try {
      await source.setOrgLogo(file);
      onOrgChange(await source.myOrg());
      tell(file ? "Logo updated." : "Logo removed.");
    } catch (x) { fail(x); } finally { setBusy(null); }
  }

  const [disc, setDisc] = useState<string | null>(null); // being edited; null = not yet
  const discShown = disc ?? org?.disclaimer ?? standardDisclaimer(org?.name ?? "");
  async function saveDisclaimer(text: string | null) {
    setBusy("disc");
    try {
      const standard = standardDisclaimer(org?.name ?? "");
      await source.setOrgDisclaimer(text && text.trim() !== standard ? text : null);
      onOrgChange(await source.myOrg());
      setDisc(null);
      tell(text ? "Disclaimer saved. New PDF maps and client maps use it." : "Back to the standard disclaimer.");
    } catch (x) { fail(x); } finally { setBusy(null); }
  }

  const jobName = (id: string) => jobs.find((j) => j.id === id)?.job_number ?? "(removed job)";
  const projName = (id: string) => { const x = projects.find((q) => q.id === id); return x ? projectTitle(x) : "(removed project)"; };

  return (
    <main className="page">
      <div className="page-inner team">
        <div className="page-head">
          <h1>Team</h1>
          <p className="muted">Who can see and change your organisation's EcoSync data.</p>
        </div>

        {error && <p className="error">{error}</p>}
        {note && <p className="note-ok"><Icon name="check" size={16} />{note}</p>}

        <section className="card-block org-card">
          <h2>Organisation</h2>
          <div className="org-row">
            <div className="org-logo">{org?.logoUrl ? <img src={org.logoUrl} alt="" /> : <span className="muted small">No logo</span>}</div>
            <div>
              <b>{org?.name || "…"}</b>
              <p className="muted small">The logo shows beside EcoSync at the top of the app for everyone in your organisation.</p>
              <div className="btn-row-inline">
                <button className="ghost" disabled={busy === "logo"} onClick={() => logoInput.current?.click()}>
                  {busy === "logo" ? <><span className="spinner" />Saving…</> : <><Icon name="upload" size={15} />Change logo</>}
                </button>
                {org?.logoUrl && <button className="link" disabled={busy === "logo"} onClick={() => setLogo(null)}>remove</button>}
              </div>
              <input ref={logoInput} type="file" accept="image/png,image/jpeg,image/svg+xml,image/webp" hidden onChange={(e) => setLogo(e.target.files?.[0] ?? null)} />
            </div>
          </div>
          <div className="disc-row">
            <label htmlFor="disc"><b>Map disclaimer</b></label>
            <p className="muted small">Printed on every PDF map and shown on client maps. {org?.disclaimer ? "Your own wording." : "This is the standard wording - change it to suit, e.g. on your insurer's advice."} These fill in for each map: <code>{"{compiled}"}</code> the date, <code>{"{ref}"}</code> the map reference, <code>{"{purpose}"}</code> what it's for, <code>{"{org}"}</code> your organisation's name. Each goes on its own line where you start a new line.</p>
            <textarea id="disc" rows={4} maxLength={1200} value={discShown} onChange={(e) => setDisc(e.target.value)} />
            <div className="btn-row-inline">
              <button className="ghost" disabled={busy === "disc" || disc === null} onClick={() => saveDisclaimer(disc)}>{busy === "disc" ? <><span className="spinner" />Saving…</> : "Save disclaimer"}</button>
              {disc !== null && <button className="link" onClick={() => setDisc(null)}>cancel</button>}
              {org?.disclaimer && disc === null && <button className="link" disabled={busy === "disc"} onClick={() => saveDisclaimer(null)}>use the standard wording</button>}
            </div>
          </div>
        </section>

        <section className="card-block">
          <h2>Invite someone</h2>
          <form className="invite-form" onSubmit={invite}>
            <label className="grow">
              <span>Email</span>
              <input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="name@example.com.au" autoComplete="off" />
            </label>
            <label>
              <span>Role</span>
              <select value={role} onChange={(e) => setRole(e.target.value as Role)}>
                <option value="viewer">Viewer</option>
                <option value="editor">Editor</option>
                <option value="owner">Owner</option>
              </select>
            </label>
            <button type="submit" className="primary" disabled={busy === "invite" || !email.trim()}>
              {busy === "invite" ? <><span className="spinner" />Sending…</> : <><Icon name="upload" size={15} />Send invite</>}
            </button>
          </form>
          <p className="muted small">{ROLE_NAME[role]}: {ROLE_HELP[role]}</p>
          {role !== "owner" && projects.length > 0 && (
            <ProjectLimit projects={projects} value={inviteProjects} onChange={setInviteProjects}
              note="Limited to projects: they see only those projects' jobs, records and layers, and (as an editor) add sites, visits and photos on those layers - nothing else. Good for contractors." />
          )}
          {role === "viewer" && !inviteProjects && <JobLimit jobs={jobs} value={inviteJobs} onChange={setInviteJobs} />}
        </section>

        <section className="card-block">
          <h2>People {people && <span className="muted">· {people.length}</span>}</h2>
          {!people && !error && <p className="muted"><span className="spinner" /> Loading…</p>}
          {people && (
            <div className="team-list">
              {people.map((p) => {
                const isMe = p.user_id === me;
                return (
                  <div key={p.user_id} className={`person ${busy === p.user_id ? "busy" : ""}`}>
                    <div className="who">
                      <span className="avatar">{p.email.slice(0, 1).toUpperCase()}</span>
                      <div>
                        <b>{p.email}</b>{isMe && <span className="you">you</span>}
                        <div className="muted small">
                          {p.accepted
                            ? (p.last_sign_in ? `Last signed in ${day(p.last_sign_in)}` : `Joined ${day(p.joined)}`)
                            : <>Invited {day(p.joined)}, not accepted yet · <button className="link" onClick={() => resend(p)} disabled={busy === p.user_id}>resend invite</button></>}
                        </div>
                      </div>
                    </div>
                    <div className="role">
                      <select value={p.role} disabled={busy === p.user_id} onChange={(e) => change(p, { role: e.target.value as Role })} aria-label={`Role for ${p.email}`}>
                        <option value="owner">Owner</option>
                        <option value="editor">Editor</option>
                        <option value="viewer">Viewer</option>
                      </select>
                    </div>
                    <div className="scope">
                      {p.role !== "owner" && projects.length > 0 && (
                        <div>
                          <span>{p.project_ids?.length ? p.project_ids.map(projName).join(", ") : <span className="muted">All projects</span>}</span>{" "}
                          <button className="link" onClick={() => setEditingProj(editingProj === p.user_id ? null : p.user_id)}>{editingProj === p.user_id ? "close" : "change"}</button>
                        </div>
                      )}
                      {p.project_ids?.length ? null : p.role !== "viewer" ? <span className="muted">All jobs</span> : (
                        <>
                          <span>{p.job_ids?.length ? p.job_ids.map(jobName).join(", ") : "All jobs"}</span>{" "}
                          <button className="link" onClick={() => setEditing(editing === p.user_id ? null : p.user_id)}>{editing === p.user_id ? "close" : "change"}</button>
                        </>
                      )}
                    </div>
                    <div className="actions">
                      <button className="icon-btn danger-ico" onClick={() => remove(p)} disabled={busy === p.user_id} title="Remove from the organisation" aria-label={`Remove ${p.email}`}><Icon name="trash" size={16} /></button>
                    </div>
                    {editingProj === p.user_id && p.role !== "owner" && (
                      <div className="limit">
                        <ProjectLimit projects={projects} value={p.project_ids ?? null} onChange={(ids) => change(p, { project_ids: ids })} />
                      </div>
                    )}
                    {editing === p.user_id && p.role === "viewer" && (
                      <div className="limit">
                        <JobLimit jobs={jobs} value={p.job_ids} onChange={(ids) => change(p, { job_ids: ids })} />
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>

        <Units source={source} fail={fail} tell={tell} />

        <section className="card-block roles-help">
          <h2>Roles</h2>
          <dl>
            {(["owner", "editor", "viewer"] as Role[]).map((r) => <div key={r}><dt>{ROLE_NAME[r]}</dt><dd>{ROLE_HELP[r]}</dd></div>)}
          </dl>
          <p className="muted small">An editor or viewer can be limited to particular projects, for example a contractor on the mosquito project. A viewer can also be limited to particular jobs, for example a board officer who should see only their own work orders. There's always at least one owner, and owners always see everything.</p>
        </section>
      </div>
    </main>
  );
}

/** All projects, or only the ticked ones (editors and viewers). */
function ProjectLimit({ projects, value, onChange, note }: { projects: Project[]; value: string[] | null; onChange: (v: string[] | null) => void; note?: string }) {
  const [some, setSome] = useState(!!value?.length);
  const set = new Set(value ?? []);
  const list = projects.filter((p) => p.active || set.has(p.id));
  return (
    <div className="job-limit">
      <div className="seg small">
        <button type="button" className={!some ? "on" : ""} onClick={() => { setSome(false); onChange(null); }}>All projects</button>
        <button type="button" className={some ? "on" : ""} onClick={() => setSome(true)}>Only some projects</button>
      </div>
      {some && (
        <>
          <div className="job-chips">
            {list.map((p) => (
              <label key={p.id} className={`chip ${set.has(p.id) ? "on" : ""}`}>
                <input type="checkbox" checked={set.has(p.id)} onChange={() => {
                  const next = set.has(p.id) ? (value ?? []).filter((x) => x !== p.id) : [...(value ?? []), p.id];
                  onChange(next.length ? next : null);
                }} />
                {projectTitle(p)}
              </label>
            ))}
          </div>
          {!value?.length && <p className="field-note">Tick the project(s) - until one is ticked they can see every project.</p>}
          {note && !!value?.length && <p className="muted small">{note}</p>}
        </>
      )}
    </div>
  );
}

/** All jobs, or only the ticked ones (viewers). */
function JobLimit({ jobs, value, onChange }: { jobs: Job[]; value: string[] | null; onChange: (v: string[] | null) => void }) {
  const set = new Set(value ?? []);
  const list = jobs.filter((j) => j.active || set.has(j.id));
  return (
    <div className="job-limit">
      <div className="seg small">
        <button type="button" className={!value?.length ? "on" : ""} onClick={() => onChange(null)}>All jobs</button>
        <button type="button" className={value?.length ? "on" : ""} onClick={() => onChange(value?.length ? value : list.slice(0, 1).map((j) => j.id))}>Only some jobs</button>
      </div>
      {!!value?.length && (
        <div className="job-chips">
          {list.map((j) => (
            <label key={j.id} className={`chip ${set.has(j.id) ? "on" : ""}`}>
              <input type="checkbox" checked={set.has(j.id)} onChange={() => {
                const next = set.has(j.id) ? value.filter((x) => x !== j.id) : [...value, j.id];
                onChange(next.length ? next : null);
              }} />
              {j.job_number}
            </label>
          ))}
        </div>
      )}
    </div>
  );
}
