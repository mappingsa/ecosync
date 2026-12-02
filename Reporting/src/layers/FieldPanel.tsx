// The Field tab on the Map: where you are, the nearest sites (how far, which way),
// add a site where you're standing, and what's waiting to be sent.

import { useMemo, useState } from "react";
import type { SyncStatus } from "../data/fieldSource";
import type { Op } from "../data/offline";
import { Icon } from "../ui/Icon";
import { compass, fixQuality, fmtDistance, nearestSites, type Fix } from "./field";
import { siteLabel, visitWhen, type Site, type SiteLayer } from "./sites";

interface Props {
  layers: SiteLayer[];
  sitesBy: Record<string, Site[] | undefined>;
  colourOf: (l: SiteLayer, s: Site) => string;
  fix: Fix | null;
  gpsError: string | null;
  follow: boolean;
  onFollow: (on: boolean) => void;
  canEdit: boolean;
  onPick: (layer: SiteLayer, site: Site) => void;
  onAddHere: (layer: SiteLayer) => void;
  sync: SyncStatus | null;
  onSendNow: () => void;
  onRetry: () => void;
  onDiscard: (op: Op) => void;
}

const KIND: Record<Op["kind"], string> = { site: "New site", "site-edit": "Site change", visit: "Visit", photo: "Photo" };

export function FieldPanel(p: Props) {
  const [only, setOnly] = useState<string>(""); // a layer id, or "" for all
  const shown = p.layers.filter((l) => !only || l.id === only);
  const near = useMemo(() => {
    if (!p.fix) return [];
    const at: [number, number] = [p.fix.lng, p.fix.lat];
    return shown
      .flatMap((l) => nearestSites(p.sitesBy[l.id] ?? [], at, 12).map((n) => ({ ...n, layer: l })))
      .sort((a, b) => a.m - b.m)
      .slice(0, 12);
  }, [p.fix, shown, p.sitesBy]); // eslint-disable-line react-hooks/exhaustive-deps

  const nameOf = (op: Op) => {
    const id = op.kind === "visit" || op.kind === "photo" ? op.feature_id : op.id;
    for (const l of p.layers) {
      const s = p.sitesBy[l.id]?.find((x) => x.id === id);
      if (s) return siteLabel(l, s);
    }
    return op.kind === "site" ? String(Object.values(op.attrs)[0] ?? "new site") : "a site";
  };
  const q = p.fix ? fixQuality(p.fix.acc) : null;
  const sync = p.sync;
  const waiting = sync?.waiting.length ?? 0;

  return (
    <div className="field-panel">
      {/* what's waiting to send */}
      {sync && (
        <section className={`pcard sync-card ${waiting || sync.failed.length ? "warn" : ""}`}>
          {sync.offlineSince && <p className="sync-line"><Icon name="info" size={15} />No signal: showing what's kept on this phone. Changes are saved here and sent when the signal is back.</p>}
          {waiting > 0 ? (
            <div className="sync-line">
              <span>{sync.sending ? <span className="spinner" /> : <Icon name="upload" size={15} />}
                <b>{waiting} change{waiting === 1 ? "" : "s"} waiting to send</b> <span className="muted">({describe(sync.waiting)})</span></span>
              <button className="ghost small" onClick={p.onSendNow} disabled={sync.sending}>{sync.sending ? "Sending…" : "Send now"}</button>
            </div>
          ) : !sync.failed.length && <p className="sync-line ok"><Icon name="check" size={15} />Everything's sent.</p>}
          {sync.failed.length > 0 && (
            <div className="sync-failed">
              <p><b>{sync.failed.length} change{sync.failed.length === 1 ? "" : "s"} couldn't be saved</b> - the database turned {sync.failed.length === 1 ? "it" : "them"} down:</p>
              <ul>
                {sync.failed.map((op) => (
                  <li key={op.seq}>
                    <span>{KIND[op.kind]} · {nameOf(op)} · {new Date(op.at).toLocaleString("en-AU", { dateStyle: "short", timeStyle: "short" })}<br /><small className="muted">{op.error}</small></span>
                    <button className="link small" onClick={() => p.onDiscard(op)}>Discard</button>
                  </li>
                ))}
              </ul>
              <button className="ghost small" onClick={p.onRetry}>Try again</button>
            </div>
          )}
        </section>
      )}

      {/* where you are */}
      <section className="pcard">
        <h3><Icon name="locate" size={15} />Where you are</h3>
        {p.gpsError ? <p className="field-note">{p.gpsError}</p>
          : !p.fix ? <p className="muted"><span className="spinner" />Finding your position…</p>
          : (
            <p className="gps-line">
              <span className={`gps-dot ${q!.ok ? "" : "poor"}`} />
              ±{Math.round(p.fix.acc)} m <span className="muted">({q!.word})</span>
              <span className="muted"> · {p.fix.lat.toFixed(6)}, {p.fix.lng.toFixed(6)}</span>
            </p>
          )}
        <label className="toggle-row small-row">
          <input type="checkbox" checked={p.follow} onChange={(e) => p.onFollow(e.target.checked)} />
          <span>Keep the map on me</span>
        </label>
        {p.canEdit && p.fix && p.layers.some((l) => l.geometry_type === "point") && (
          <div className="btn-row wrap">
            {p.layers.filter((l) => l.geometry_type === "point").map((l) => (
              <button key={l.id} className="primary" onClick={() => p.onAddHere(l)}>
                <Icon name="addPoint" size={15} />Add site here<span className="btn-sub"> · {l.name}</span>
              </button>
            ))}
          </div>
        )}
        {p.canEdit && p.fix && q && !q.ok && <p className="field-note">The position is only good to ±{Math.round(p.fix.acc)} m. Wait a moment in the open, or tap the map instead (Add site on the Layers tab).</p>}
      </section>

      {/* nearest sites */}
      <section className="pcard">
        <h3>
          <Icon name="compass" size={15} />Nearest sites
          {p.layers.length > 1 && (
            <select className="near-layer" value={only} onChange={(e) => setOnly(e.target.value)} aria-label="Which layer">
              <option value="">All layers</option>
              {p.layers.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
            </select>
          )}
        </h3>
        {!p.layers.length ? <p className="muted">No site layers in this project.</p>
          : !p.fix ? <p className="muted">Once your position is found, the closest sites show here.</p>
          : !near.length ? <p className="muted">No sites showing.</p>
          : (
            <ul className="near-list">
              {near.map((n) => (
                <li key={n.site.id}>
                  <button onClick={() => p.onPick(n.layer, n.site)}>
                    <span className="swatch round" style={{ background: p.colourOf(n.layer, n.site) }} />
                    <span className="near-name">
                      <b>{siteLabel(n.layer, n.site)}</b>{n.site.pending && <span className="pending-tag">waiting to send</span>}
                      <small className="muted">{p.layers.length > 1 && !only ? `${n.layer.name} · ` : ""}{n.site.last_visited_at || n.site.last_visit_id ? `last visit ${visitWhen({ visited_at: n.site.last_visited_at, date_approx: !!n.site.last_date_approx })}` : n.layer.visit_fields.length ? "no visits yet" : ""}</small>
                    </span>
                    <span className="near-dist">
                      <b>{fmtDistance(n.m)}</b>
                      {n.m >= 1 && <small><span className="arrow" style={{ transform: `rotate(${n.deg}deg)` }}>↑</span>{compass(n.deg)}</small>}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        <p className="muted small">Directions are compass bearings from where you are (N is true north).</p>
      </section>
    </div>
  );
}

function describe(ops: Op[]): string {
  const n = { site: 0, visit: 0, photo: 0 };
  for (const o of ops) {
    if (o.kind === "site" || o.kind === "site-edit") n.site++;
    else n[o.kind]++;
  }
  return [n.site && `${n.site} site${n.site === 1 ? "" : "s"}`, n.visit && `${n.visit} visit${n.visit === 1 ? "" : "s"}`, n.photo && `${n.photo} photo${n.photo === 1 ? "" : "s"}`].filter(Boolean).join(", ");
}
