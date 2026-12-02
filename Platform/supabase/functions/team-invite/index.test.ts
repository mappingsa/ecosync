// Run: npx tsx --test index.test.ts  (fake Supabase)
import { test } from "node:test";
import assert from "node:assert/strict";
import { handle } from "./index.ts";

const env = (k: string) => ({ SUPABASE_URL: "https://db.test", SUPABASE_SERVICE_ROLE_KEY: "sb_secret_x" } as Record<string, string>)[k];
type Call = { method: string; path: string; q: URLSearchParams; body: any };

function server(o: { myRole?: string; existing?: string | null; inviteFails?: boolean } = {}) {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: string, init: any = {}) => {
    const u = new URL(input);
    const c = { method: init.method ?? "GET", path: u.pathname, q: u.searchParams, body: init.body ? JSON.parse(init.body) : null };
    calls.push(c);
    const json = (x: unknown, status = 200) => new Response(x === undefined ? "" : JSON.stringify(x), { status });
    if (c.path === "/auth/v1/user") return init.headers.Authorization === "Bearer owner-jwt" ? json({ id: "me" }) : json({ msg: "bad jwt" }, 401);
    if (c.path === "/rest/v1/members" && c.method === "GET") return json(o.myRole ? [{ role: o.myRole }] : []);
    if (c.path === "/rest/v1/rpc/user_id_by_email") return json(o.existing ?? null);
    if (c.path === "/auth/v1/invite") return o.inviteFails ? json({ msg: "Email rate limit exceeded" }, 429) : json({ id: "new-user" });
    return json(undefined, 201);
  }) as typeof fetch;
  return calls;
}
const ask = (body: object, jwt = "owner-jwt") => handle(new Request("https://db.test/functions/v1/team-invite", {
  method: "POST", headers: { authorization: `Bearer ${jwt}`, origin: "https://ecosync-reporting.pages.dev" },
  body: JSON.stringify({ org_id: "org1", redirect_to: "https://ecosync-reporting.pages.dev", ...body }),
}), env);

test("only a signed-in owner of that organisation can invite", async () => {
  server({ myRole: "owner" });
  assert.equal((await ask({ email: "c@x.au", role: "editor" }, "nope")).status, 401);
  server({ myRole: "editor" });
  const r = await ask({ email: "c@x.au", role: "editor" });
  assert.equal(r.status, 403);
  assert.equal(r.headers.get("access-control-allow-origin"), "https://ecosync-reporting.pages.dev");
});

test("checks the email and role", async () => {
  server({ myRole: "owner" });
  assert.equal((await ask({ email: "not an email", role: "editor" })).status, 400);
  assert.equal((await ask({ email: "c@x.au", role: "god" })).status, 400);
});

test("someone with an account is added straight away, no email", async () => {
  const calls = server({ myRole: "owner", existing: "u-calvin" });
  const r = await (await ask({ email: " Calvin@X.au ", role: "viewer", job_ids: ["j1"] })).json();
  assert.equal(r.status, "added");
  const add = calls.find((c) => c.method === "POST" && c.path === "/rest/v1/members")!;
  assert.deepEqual(add.body, { org_id: "org1", user_id: "u-calvin", role: "viewer", job_ids: ["j1"] });
  assert.equal(calls.some((c) => c.path === "/auth/v1/invite"), false);
});

test("a new person: invite kept, then Supabase emails them a link back to the app", async () => {
  const calls = server({ myRole: "owner" });
  const r = await (await ask({ email: "board@landscape.sa.gov.au", role: "editor", job_ids: ["j1"] })).json();
  assert.equal(r.status, "invited");
  const inv = calls.find((c) => c.path === "/rest/v1/invites")!;
  assert.deepEqual(inv.body, { org_id: "org1", email: "board@landscape.sa.gov.au", role: "editor", job_ids: null, invited_by: "me" });
  const mail = calls.find((c) => c.path === "/auth/v1/invite")!;
  assert.equal(mail.q.get("redirect_to"), "https://ecosync-reporting.pages.dev");
  assert.deepEqual(mail.body, { email: "board@landscape.sa.gov.au" });
});

test("if the email can't be sent, the invite is taken back and the reason given", async () => {
  const calls = server({ myRole: "owner", inviteFails: true });
  const r = await ask({ email: "x@y.au", role: "viewer" });
  assert.equal(r.status, 502);
  assert.match((await r.json()).error, /rate limit/);
  assert.ok(calls.some((c) => c.method === "DELETE" && c.path === "/rest/v1/invites"));
});

test("resend: a new invite, or a set-a-password email if that fails", async () => {
  server({ myRole: "owner", existing: "u1" });
  assert.equal((await (await ask({ email: "c@x.au", role: "viewer", action: "resend" })).json()).status, "resent");
  const calls = server({ myRole: "owner", existing: "u1", inviteFails: true });
  assert.equal((await (await ask({ email: "c@x.au", role: "viewer", action: "resend" })).json()).status, "reset-sent");
  assert.ok(calls.some((c) => c.path === "/auth/v1/recover"));
  server({ myRole: "owner", existing: null });
  assert.equal((await ask({ email: "c@x.au", role: "viewer", action: "resend" })).status, 404);
});

test("an unknown site can't be used as the link destination", async () => {
  const calls = server({ myRole: "owner" });
  await ask({ email: "a@b.au", role: "viewer", redirect_to: "https://evil.example" });
  assert.equal(calls.find((c) => c.path === "/auth/v1/invite")!.q.get("redirect_to"), "https://ecosync.fieldpointenvironmental.com.au");
});

test("a contractor limited to one project", async () => {
  const P = "3f1c2a9e-5b7d-4e2f-9a1b-0c8d7e6f5a4b";
  let calls = server({ myRole: "owner" });
  assert.equal((await (await ask({ email: "contractor@pest.com.au", role: "editor", project_ids: [P] })).json()).status, "invited");
  assert.deepEqual(calls.find((c) => c.path === "/rest/v1/invites")!.body, { org_id: "org1", email: "contractor@pest.com.au", role: "editor", job_ids: null, invited_by: "me", project_ids: [P] });
  calls = server({ myRole: "owner", existing: "u-c" });
  await ask({ email: "c@x.au", role: "viewer", project_ids: [P] });
  assert.deepEqual(calls.find((c) => c.path === "/rest/v1/members" && c.method === "POST")!.body, { org_id: "org1", user_id: "u-c", role: "viewer", job_ids: null, project_ids: [P] });
  // owners can't be limited; nonsense ids are refused
  calls = server({ myRole: "owner" });
  await ask({ email: "o@x.au", role: "owner", project_ids: [P] });
  assert.equal("project_ids" in calls.find((c) => c.path === "/rest/v1/invites")!.body, false);
  server({ myRole: "owner" });
  assert.equal((await ask({ email: "c@x.au", role: "editor", project_ids: ["2026-007"] })).status, 400);
});
