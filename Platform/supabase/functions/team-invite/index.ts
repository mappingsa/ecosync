// Invite someone to an organisation (the Team page). Supabase Edge Function.
//
// The app calls this with the signed-in owner's own token; sending an invite
// email needs Supabase's admin key, which stays here, never in the app.
//
//   POST { org_id, email, role, job_ids?, project_ids?, action: "invite" | "resend", redirect_to }
//
// project_ids (030_project_access.sql): limit an editor or viewer to those projects,
// e.g. a contractor on 2026-007 only. Owners can't be limited.
//
// - Someone who already has an EcoSync account is added straight away (they
//   sign in with their own password; no email).
// - Anyone else gets Supabase's invite email; the link brings them to the app
//   to choose a password. The invite is kept in `invites` and becomes their
//   membership the moment their account is created (007_reporting_app.sql).
//
// Keep "Verify JWT" ON for this function: only signed-in people can call it,
// and it checks they are an owner of that organisation.

const ROLES = ["owner", "editor", "viewer"];
// where invite links may send people (must also be in Auth > URL Configuration)
const SITES = ["https://ecosync.fieldpointenvironmental.com.au", "https://ecosync-reporting.pages.dev", "https://localhost:5173"];

type Env = (k: string) => string | undefined;

export async function handle(req: Request, env: Env): Promise<Response> {
  const cors = {
    "Access-Control-Allow-Origin": SITES.includes(req.headers.get("origin") ?? "") ? req.headers.get("origin")! : SITES[0],
    "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
  };
  const reply = (body: unknown, status = 200) => Response.json(body, { status, headers: cors });
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });
  if (req.method !== "POST") return reply({ error: "POST only" }, 405);

  const url = env("SUPABASE_URL") ?? "";
  let key = env("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  if (!key) {
    try { key = JSON.parse(env("SUPABASE_SECRET_KEYS") ?? "{}").default ?? ""; } catch { /* below */ }
  }
  if (!url || !key) return reply({ error: "Supabase settings missing" }, 500);
  const admin: Record<string, string> = { apikey: key, "Content-Type": "application/json" };
  if (!key.startsWith("sb_")) admin.Authorization = `Bearer ${key}`;
  const call = async (path: string, init: RequestInit = {}) => {
    const r = await fetch(`${url}${path}`, { ...init, headers: { ...admin, ...(init.headers as Record<string, string> ?? {}) } });
    const text = await r.text();
    let body: any = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = text; }
    return { ok: r.ok, status: r.status, body };
  };

  // who is asking?
  const token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  const me = await fetch(`${url}/auth/v1/user`, { headers: { apikey: key, Authorization: `Bearer ${token}` } });
  if (!me.ok) return reply({ error: "Please sign in again." }, 401);
  const myId = (await me.json()).id as string;

  let b: any;
  try { b = await req.json(); } catch { return reply({ error: "Bad request" }, 400); }
  const org = String(b.org_id ?? "");
  const email = String(b.email ?? "").trim().toLowerCase();
  const role = String(b.role ?? "viewer");
  const jobIds = role === "viewer" && Array.isArray(b.job_ids) && b.job_ids.length ? b.job_ids.map(String) : null;
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const projectIds = role !== "owner" && Array.isArray(b.project_ids) && b.project_ids.length ? b.project_ids.map(String) : null;
  if (projectIds && !projectIds.every((x: string) => UUID.test(x))) return reply({ error: "Unknown project." }, 400);
  // only send project_ids when there is a limit, so this still works before 030 is run
  const limit = projectIds ? { project_ids: projectIds } : {};
  const redirect = SITES.includes(String(b.redirect_to ?? "")) ? String(b.redirect_to) : SITES[0];
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return reply({ error: "That email address doesn't look right." }, 400);
  if (!ROLES.includes(role)) return reply({ error: "Unknown role." }, 400);

  // only owners of this organisation
  const mine = await call(`/rest/v1/members?${new URLSearchParams({ org_id: `eq.${org}`, user_id: `eq.${myId}`, select: "role" })}`);
  if (!mine.ok || mine.body?.[0]?.role !== "owner") return reply({ error: "Only owners can invite people." }, 403);

  const existing = await call("/rest/v1/rpc/user_id_by_email", { method: "POST", body: JSON.stringify({ e: email }) });
  const userId: string | null = existing.ok ? existing.body : null;

  if (b.action === "resend") {
    if (!userId) return reply({ error: "No invite found for that email." }, 404);
    // a fresh invite if they never accepted; otherwise a set-a-password email
    const again = await call(`/auth/v1/invite?redirect_to=${encodeURIComponent(redirect)}`, { method: "POST", body: JSON.stringify({ email }) });
    if (again.ok) return reply({ status: "resent" });
    const rec = await call(`/auth/v1/recover?redirect_to=${encodeURIComponent(redirect)}`, { method: "POST", body: JSON.stringify({ email }) });
    return rec.ok ? reply({ status: "reset-sent" }) : reply({ error: msg(rec.body) }, 502);
  }

  if (userId) {
    // already has an account: add (or update) them directly
    const add = await call("/rest/v1/members?on_conflict=org_id,user_id", {
      method: "POST",
      headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify({ org_id: org, user_id: userId, role, job_ids: jobIds, ...limit }),
    });
    return add.ok ? reply({ status: "added" }) : reply({ error: msg(add.body) }, 502);
  }

  // new person: keep the invite, then ask Supabase to email them
  const inv = await call("/rest/v1/invites?on_conflict=org_id,email", {
    method: "POST",
    headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify({ org_id: org, email, role, job_ids: jobIds, invited_by: myId, ...limit }),
  });
  if (!inv.ok) return reply({ error: msg(inv.body) }, 502);
  const sent = await call(`/auth/v1/invite?redirect_to=${encodeURIComponent(redirect)}`, { method: "POST", body: JSON.stringify({ email }) });
  if (!sent.ok) {
    await call(`/rest/v1/invites?${new URLSearchParams({ org_id: `eq.${org}`, email: `eq.${email}` })}`, { method: "DELETE" });
    return reply({ error: `The invite email couldn't be sent: ${msg(sent.body)}` }, 502);
  }
  return reply({ status: "invited" });
}

const msg = (b: any) => (b && (b.msg || b.message || b.error_description || b.error)) || "unknown error";

const deno = (globalThis as any).Deno;
if (deno?.serve) deno.serve((req: Request) => handle(req, (k) => deno.env.get(k)));
