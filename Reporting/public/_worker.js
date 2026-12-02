// Cloudflare Pages "advanced mode" worker: serves the app, plus one small
// endpoint, /api/weather, that looks up past weather from OpenWeather's One Call
// 3.0 "timemachine". The API key lives only in Cloudflare (Settings >
// Variables and Secrets > OWM_API_KEY), never in the app.

const ALLOWED_ORIGINS = ["https://ecosync.fieldpointenvironmental.com.au", "https://ecosync-reporting.pages.dev", "https://localhost:5173"];

// The old address sends everyone to the FieldPoint one, keeping the page and
// any link details (client map links, sign-in links). Only the main old address:
// Cloudflare's preview copies (<id>.ecosync-reporting.pages.dev) still work.
const OLD_HOST = "ecosync-reporting.pages.dev";
const HOME = "https://ecosync.fieldpointenvironmental.com.au";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.hostname === OLD_HOST && (request.method === "GET" || request.method === "HEAD")) {
      return Response.redirect(HOME + url.pathname + url.search, 301);
    }
    if (url.pathname === "/api/weather") return weather(request, url, env);
    if (url.pathname.startsWith("/map/")) return sharedMapPage(request, url, env);
    return env.ASSETS.fetch(request);
  },
};

// A client's shared map (/map/<token>): the app's own page, which reads the
// token from the address. Kept out of search engines, and the address (which
// holds the token) is never sent on to other sites.
async function sharedMapPage(request, url, env) {
  const page = await env.ASSETS.fetch(new Request(new URL("/", url), request));
  const r = new Response(page.body, page);
  r.headers.set("X-Robots-Tag", "noindex, nofollow");
  r.headers.set("Referrer-Policy", "no-referrer");
  r.headers.set("Cache-Control", "no-cache");
  return r;
}

async function weather(request, url, env) {
  const origin = request.headers.get("Origin") || "";
  const cors = ALLOWED_ORIGINS.includes(origin) ? { "Access-Control-Allow-Origin": origin, Vary: "Origin" } : {};
  const reply = (status, body) =>
    new Response(JSON.stringify(body), {
      status,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": status === 200 ? "public, max-age=86400" : "no-store",
        ...cors,
      },
    });

  if (!env.OWM_API_KEY) return reply(500, { error: "Weather lookup is not set up yet: add OWM_API_KEY in Cloudflare." });

  const lat = Number(url.searchParams.get("lat"));
  const lon = Number(url.searchParams.get("lon"));
  const dt = Number(url.searchParams.get("dt")); // unix seconds
  // Only Australian locations and the last 60 days, so the key cannot be used for anything else.
  if (!(lat >= -45 && lat <= -9 && lon >= 112 && lon <= 155)) return reply(400, { error: "Location is outside Australia." });
  const now = Date.now() / 1000;
  if (!(dt > now - 60 * 86400 && dt < now + 3600)) return reply(400, { error: "Time must be within the last 60 days." });

  const q =
    "https://api.openweathermap.org/data/3.0/onecall/timemachine" +
    `?lat=${lat.toFixed(4)}&lon=${lon.toFixed(4)}&dt=${Math.round(dt)}&units=metric&appid=${env.OWM_API_KEY}`;
  const r = await fetch(q);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) return reply(502, { error: `OpenWeather: ${j.message || r.status}` });
  const d = (j.data || [])[0];
  if (!d) return reply(502, { error: "OpenWeather returned no data for that time." });
  return reply(200, {
    temp_c: d.temp,
    rh_pct: d.humidity,
    wind_kmh: d.wind_speed * 3.6, // metric units give m/s
    wind_deg: d.wind_deg,
    at: d.dt,
    source: "OpenWeather",
  });
}
