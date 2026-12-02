import type { Backend } from "../data/types";
import { Icon, Logo } from "./Icon";
import type { Theme } from "./theme";

export type Tab = "report" | "map" | "projects" | "jobs" | "shares" | "team";

interface Props {
  tab: Tab;
  onTab: ((t: Tab) => void) | null; // null: only the report is available
  showTeam?: boolean; // owners
  showShares?: boolean; // owners and editors
  mapOnly?: boolean; // limited to projects: just the Map
  org?: { name: string; logoUrl: string | null } | null; // the signed-in organisation
  theme: Theme;
  onTheme: () => void;
  backend: Backend;
  user: string;
  onSignOut: () => void;
}

const SOURCE: Record<Backend, string> = { arcgis: "ArcGIS", platform: "EcoSync database" };

export function TopBar({ tab, onTab, showTeam, showShares, mapOnly, org, theme, onTheme, backend, user, onSignOut }: Props) {
  return (
    <header className="topbar">
      <div className="brand">
        <Logo />
        <span className="brand-name">EcoSync</span>
        <span className="brand-sub">Platform</span>
        {org && (org.logoUrl || org.name) && (
          <span className="org-badge" title={org.name}>
            {org.logoUrl ? <img src={org.logoUrl} alt={org.name} /> : <b>{org.name}</b>}
          </span>
        )}
      </div>

      {onTab && !mapOnly && (
        <nav className="seg" aria-label="Views">
          <button className={tab === "report" ? "on" : ""} onClick={() => onTab("report")}><Icon name="report" size={16} /><span className="lbl">Report</span></button>
          <button className={tab === "map" ? "on" : ""} onClick={() => onTab("map")}><Icon name="map" size={16} /><span className="lbl">Map</span></button>
          {showShares && <button className={tab === "projects" ? "on" : ""} onClick={() => onTab("projects")}><Icon name="layers" size={16} /><span className="lbl">Projects</span></button>}
          {showShares && <button className={tab === "jobs" ? "on" : ""} onClick={() => onTab("jobs")}><Icon name="table" size={16} /><span className="lbl">Jobs</span></button>}
          {showShares && <button className={tab === "shares" ? "on" : ""} onClick={() => onTab("shares")}><Icon name="share" size={16} /><span className="lbl">Client maps</span></button>}
          {showTeam && <button className={tab === "team" ? "on" : ""} onClick={() => onTab("team")}><Icon name="users" size={16} /><span className="lbl">Team</span></button>}
        </nav>
      )}

      <div className="topbar-right">
        <span className={`source ${backend}`} title={`Data from ${SOURCE[backend]}`}><i />{SOURCE[backend]}</span>
        <span className="user" title={user}>{user}</span>
        <button className="icon-btn" onClick={onTheme} title={theme === "dark" ? "Light mode" : "Dark mode"} aria-label="Switch light or dark mode">
          <Icon name={theme === "dark" ? "sun" : "moon"} />
        </button>
        <button className="icon-btn" onClick={onSignOut} title="Sign out" aria-label="Sign out"><Icon name="logout" /></button>
      </div>
    </header>
  );
}
