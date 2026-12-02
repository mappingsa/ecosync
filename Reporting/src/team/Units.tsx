import { useEffect, useState, type FormEvent } from "react";
import { CONFIG } from "../config";
import { unitSyncUrl, type PlatformSource, type UnitRow } from "../data/platform";
import { Icon } from "../ui/Icon";

/** "3 min ago", "Yesterday 4:12 pm", "12 Nov 2026" */
export function synced(s: string | null, now = Date.now()): string {
  if (!s) return "Never synced";
  const t = Date.parse(s), mins = Math.round((now - t) / 60000);
  if (mins < 1) return "Synced just now";
  if (mins < 60) return `Synced ${mins} min ago`;
  if (mins < 24 * 60) return `Synced ${Math.round(mins / 60)} h ago`;
  return `Synced ${new Date(t).toLocaleDateString("en-AU", { day: "numeric", month: "short", year: "numeric", timeZone: CONFIG.timeZone })}`;
}

/** Owners: the organisation's EcoSyncField units and their sync keys. */
export function Units({ source, fail, tell }: { source: PlatformSource; fail: (x: unknown) => void; tell: (s: string) => void }) {
  const [units, setUnits] = useState<UnitRow[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [shown, setShown] = useState<{ id: string; key: string } | null>(null); // a new key, shown once
  const [copied, setCopied] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [serial, setSerial] = useState("");
  const [name, setName] = useState("");

  const load = () => source.units().then(setUnits).catch(fail);
  useEffect(() => { load(); }, []);

  async function makeKey(u: UnitRow) {
    if (u.key_prefix && !confirm(`Make a new key for ${u.name || u.serial}?\n\nThe old key stops working straight away, so the unit can't sync until the new key is entered on its admin page.`)) return;
    setBusy(u.id);
    try {
      setShown({ id: u.id, key: await source.newUnitKey(u.id) });
      setCopied(null);
      await load();
    } catch (x) { fail(x); } finally { setBusy(null); }
  }

  async function toggle(u: UnitRow) {
    setBusy(u.id);
    try {
      await source.updateUnit(u.id, { active: !u.active });
      tell(u.active ? `${u.name || u.serial} is turned off - it can't send records or download lists.` : `${u.name || u.serial} is turned on.`);
      await load();
    } catch (x) { fail(x); } finally { setBusy(null); }
  }

  async function rename(u: UnitRow) {
    const v = prompt("Name for this unit", u.name ?? "");
    if (v === null || v.trim() === (u.name ?? "")) return;
    setBusy(u.id);
    try { await source.updateUnit(u.id, { name: v.trim() || null }); await load(); } catch (x) { fail(x); } finally { setBusy(null); }
  }

  async function add(e: FormEvent) {
    e.preventDefault();
    setBusy("add");
    try {
      await source.addUnit(serial, name);
      tell(`${serial.trim()} added. Make it a key next.`);
      setSerial(""); setName(""); setAdding(false);
      await load();
    } catch (x) { fail(x); } finally { setBusy(null); }
  }

  async function copy(text: string, what: string) {
    try { await navigator.clipboard.writeText(text); setCopied(what); } catch { setCopied(null); }
  }

  return (
    <section className="card-block units-card">
      <h2>EcoSyncField units {units && <span className="muted">· {units.length}</span>}</h2>
      <p className="muted small">
        A unit with a key sends its records straight to EcoSync and downloads your active jobs, species and methods for its drop-down lists.
        Enter the key on the unit's protected admin page. Units without a key keep working as before.
      </p>
      {!units && <p className="muted"><span className="spinner" /> Loading…</p>}
      {units && (
        <div className="unit-list">
          {units.map((u) => (
            <div key={u.id} className={`unit ${u.active ? "" : "off"} ${busy === u.id ? "busy" : ""}`}>
              <div className="who">
                <b>{u.name || u.serial}</b> <button className="link small" onClick={() => rename(u)} disabled={busy === u.id}>rename</button>
                <div className="muted small">
                  {u.serial}{u.firmware ? ` · firmware ${u.firmware}` : ""} · {synced(u.last_sync_at)}
                </div>
              </div>
              <div className="key muted small">
                {u.key_prefix ? <>Key <code>{u.key_prefix}…</code></> : "No key - not sending to EcoSync"}
              </div>
              <div className="actions">
                <button className="ghost" onClick={() => makeKey(u)} disabled={busy === u.id}>
                  {busy === u.id ? <span className="spinner" /> : u.key_prefix ? "New key" : "Make key"}
                </button>
                <label className="switch" title={u.active ? "Turn off: stops this unit syncing" : "Turn on"}>
                  <input type="checkbox" checked={u.active} disabled={busy === u.id} onChange={() => toggle(u)} />
                  <span>{u.active ? "On" : "Off"}</span>
                </label>
              </div>
              {shown?.id === u.id && (
                <div className="new-key">
                  <p><b>The unit's new key</b> - copy it now. It isn't shown again; if it's lost, make another.</p>
                  <div className="key-box">
                    <code>{shown.key}</code>
                    <button className="ghost" onClick={() => copy(shown.key, "key")}><Icon name="check" size={15} />{copied === "key" ? "Copied" : "Copy"}</button>
                  </div>
                  <p className="muted small">On the unit's admin page, under EcoSync: Sync address <code>{unitSyncUrl()}</code>{" "}
                    <button className="link small" onClick={() => copy(unitSyncUrl(), "url")}>{copied === "url" ? "copied" : "copy"}</button>, and this key.</p>
                  <button className="link" onClick={() => setShown(null)}>done</button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
      {adding ? (
        <form className="invite-form" onSubmit={add}>
          <label className="grow"><span>Serial</span><input required value={serial} onChange={(e) => setSerial(e.target.value)} placeholder="FPE_EcoSync_004" autoComplete="off" /></label>
          <label className="grow"><span>Name</span><input value={name} onChange={(e) => setName(e.target.value)} placeholder="Unit 004" autoComplete="off" /></label>
          <button type="submit" className="primary" disabled={busy === "add" || !serial.trim()}>{busy === "add" ? <><span className="spinner" />Adding…</> : "Add unit"}</button>
          <button type="button" className="link" onClick={() => setAdding(false)}>cancel</button>
        </form>
      ) : (
        <button className="ghost" onClick={() => setAdding(true)}><Icon name="plus" size={15} />Add a unit</button>
      )}
    </section>
  );
}
