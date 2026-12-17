// Gitup worker (https://git.paniaguai.workers.dev)
//  1) Google Maps link or "name, city" -> business data via Google Places API (New)
//  2) POST /api/github-token -> exchanges a GitHub OAuth `code` for an access_token (client secret never reaches the browser)
//
// Secrets in Cloudflare (Workers & Pages -> your worker -> Settings -> Variables and Secrets):
//   GOOGLE_PLACES_KEY    (required for Fill from Google)
//   OWNER_KEY            (32+ random chars; sent by the app as the x-owner-key header; unlimited access)
//   GITHUB_CLIENT_ID     (required for publishing: Client ID of the Gitup GitHub OAuth App)
//   GITHUB_CLIENT_SECRET (required for publishing: Client secret of that OAuth App)
// Optional KV binding:
//   RATE_LIMIT           (KV namespace; makes the daily caps real instead of per-instance)

const ALLOWED = [
  "https://easylandx.github.io",
  "http://localhost:8000",
  "http://127.0.0.1:8000"
];

const HOSTS = /(^|\.)(google\.[a-z.]+|goo\.gl|g\.page)$/i;
const FIELDS = "id,displayName,formattedAddress,nationalPhoneNumber,internationalPhoneNumber,websiteUri,googleMapsUri,rating,userRatingCount,regularOpeningHours.weekdayDescriptions,editorialSummary,primaryTypeDisplayName,reviews,photos,location";

// ---- Limits for everyone except the owner (all tunable) ----
const MIN_OWNER_KEY = 16;          // an OWNER_KEY shorter than this is ignored (too easy to guess)
const BURST_WINDOW_MS = 60_000;
const BURST_MAX = 60;              // requests per IP per minute (one fill is about 11)
const FREE_BURST_MAX = 150;        // same, for free calls (GitHub publishing, whoami)
// Daily budget in "units", because a Google search costs far more than a photo
const COST = { search: 5, details: 5, lookup: 10, photo: 1 }; // lookup = q= (Maps link or name; may need search + details)
const DAILY_UNITS_PER_IP = 150;    // about 8 full fills per visitor per day
const DAILY_UNITS_GLOBAL = 800;    // about 45 full fills per day across all non-owners
const SITE_MAX_PER_IP = 40;        // ?site= reads per IP per day (costs Google nothing, so a separate small cap)

const mem = { burst: new Map(), day: "", counts: new Map() };

const json = (o, status, cors) =>
  new Response(JSON.stringify(o), {
    status,
    headers: { "content-type": "application/json", ...cors }
  });

const today = () => new Date().toISOString().slice(0, 10);

function safeEqual(a, b) { // constant-time string compare
  const n = Math.max(a.length, b.length);
  let d = a.length ^ b.length;
  for (let i = 0; i < n; i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0;
}

function isOwnerRequest(req, env) {
  const secret = (env.OWNER_KEY || "").trim();
  if (secret.length < MIN_OWNER_KEY) return false;
  const provided = (req.headers.get("x-owner-key") || "").trim();
  return provided.length > 0 && safeEqual(provided, secret);
}

// Per-minute guard, in memory (good enough to slow bursts down)
function burst(ip, bucket, max) {
  const now = Date.now(), k = bucket + ":" + ip, b = mem.burst.get(k);
  if (!b || now - b.start > BURST_WINDOW_MS) {
    if (mem.burst.size > 5000) mem.burst.clear();
    mem.burst.set(k, { start: now, count: 1 });
    return true;
  }
  return ++b.count <= max;
}

// Daily budget. KV binding RATE_LIMIT makes it real; without it, it is per-instance and weak.
// Throws if KV fails, the caller turns that into a clean 503.
async function spend(env, scope, ip, cost, ipMax, globalMax) {
  const day = today();
  const ipKey = `rl:${day}:${scope}:ip:${ip}`, glKey = `rl:${day}:${scope}:global`;
  const useGlobal = Number.isFinite(globalMax);
  const kv = env.RATE_LIMIT && typeof env.RATE_LIMIT.get === "function" ? env.RATE_LIMIT : null;
  let ipRaw, glRaw;
  if (kv) {
    [ipRaw, glRaw] = await Promise.all([kv.get(ipKey), useGlobal ? kv.get(glKey) : null]);
  } else {
    if (mem.day !== day) { mem.day = day; mem.counts.clear(); }
    ipRaw = mem.counts.get(ipKey);
    glRaw = mem.counts.get(glKey);
  }
  const ipN = Number(ipRaw || 0) + cost, glN = Number(glRaw || 0) + cost;
  if (ipN > ipMax || (useGlobal && glN > globalMax)) return false;
  if (kv) {
    await Promise.all([
      kv.put(ipKey, String(ipN), { expirationTtl: 172800 }),
      useGlobal ? kv.put(glKey, String(glN), { expirationTtl: 172800 }) : null
    ]);
  } else {
    mem.counts.set(ipKey, ipN);
    if (useGlobal) mem.counts.set(glKey, glN);
  }
  return true;
}

async function resolveInput(q) {
  if (!/^https?:\/\//i.test(q)) return { text: q };
  let u = new URL(q);
  if (!HOSTS.test(u.hostname)) throw new Error("Use a Google Maps link, or type the name and city.");
  if (/(goo\.gl|g\.page)$/i.test(u.hostname) || u.searchParams.get("cid")) {
    const r = await fetch(u, {
      redirect: "follow",
      headers: { "user-agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(6000)
    });
    u = new URL(r.url);
    if (/^consent\./.test(u.hostname) && u.searchParams.get("continue")) {
      u = new URL(u.searchParams.get("continue"));
    }
    if (!HOSTS.test(u.hostname)) throw new Error("Use a Google Maps link, or type the name and city.");
  }
  const p = u.searchParams, out = {};
  out.placeId = p.get("placeid") || p.get("query_place_id") || (u.href.match(/ChIJ[\w-]{20,}/) || [])[0];
  const name = (u.pathname.match(/\/place\/([^/]+)/) || [])[1];
  if (name) out.text = decodeURIComponent(name.replace(/\+/g, " "));
  else out.text = p.get("query") || p.get("q") || "";
  const c = u.href.match(/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/) || u.href.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/);
  if (c) {
    out.lat = +c[1];
    out.lng = +c[2];
  }
  return out;
}

/* ---- Read a business's own website (public meta tags and links only) ---- */
const PRIVATE_HOST = /^(localhost|.*\.local|.*\.internal|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.|\[)/i;
const NUMERIC_OR_HEX_IP = /^(?:\d+|0x[0-9a-f]+)$/i;
const decode = s =>
  s.replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();

function isBlockedHost(hostname) {
  const h = (hostname || "").toLowerCase();
  if (!h || !h.includes(".") || PRIVATE_HOST.test(h) || NUMERIC_OR_HEX_IP.test(h)) return true;
  if (h.endsWith(".localhost") || h.endsWith(".local")) return true;
  return false;
}

async function readSite(raw, lang) {
  const bad = lang === "es" ? "Dirección web no válida." : "Invalid web address.";
  let u;
  try {
    u = new URL(/^https?:\/\//i.test(raw) ? raw : "https://" + raw);
  } catch {
    throw new Error(bad);
  }
  if (!/^https?:$/.test(u.protocol) || isBlockedHost(u.hostname)) throw new Error(bad);
  if (/(^|\.)(instagram|facebook)\.com$/i.test(u.hostname)) {
    return {
      instagram: /instagram/i.test(u.hostname) ? u.href : "",
      facebook: /facebook/i.test(u.hostname) ? u.href : ""
    };
  }
  const r = await fetch(u, {
    redirect: "follow",
    headers: { "user-agent": "Mozilla/5.0 (compatible; GitupBot/1.0)", accept: "text/html" },
    signal: AbortSignal.timeout(7000)
  }).catch(() => null);
  if (!r || !r.ok || isBlockedHost(new URL(r.url).hostname)) {
    throw new Error(lang === "es" ? "No se pudo leer esa web." : "Could not read that website.");
  }
  const html = (await r.text()).slice(0, 400000);
  const base = new URL(r.url);
  const meta = {};
  for (const m of html.matchAll(/<meta\s[^>]*>/gi)) {
    const k = (m[0].match(/(?:name|property)\s*=\s*["']([^"']+)["']/i) || [])[1];
    const c = (m[0].match(/content\s*=\s*["']([^"']*)["']/i) || [])[1];
    if (k && c && !(k.toLowerCase() in meta)) meta[k.toLowerCase()] = decode(c);
  }
  const hrefs = [...html.matchAll(/href\s*=\s*["']([^"']+)["']/gi)].map(m => decode(m[1]));
  const first = re => hrefs.find(h => re.test(h)) || "";
  const social = (host, skip) => {
    const h = first(new RegExp("^https?://(www\\.)?" + host + "/(?!" + skip + ")[\\w.-]+/?(\\?.*)?$", "i"));
    return h.replace(/\?.*$/, "");
  };
  const wa = (first(/wa\.me\/\d+|whatsapp\.com\/send\?phone=\d+/i).match(/(\d{8,15})/) || [])[1] || "";
  const tel = first(/^tel:/i).replace(/^tel:/i, "").replace(/[^\d+]/g, "");
  const mail = first(/^mailto:/i).replace(/^mailto:/i, "").split("?")[0];
  const color = /^#[0-9a-f]{6}$/i.test(meta["theme-color"] || "") ? meta["theme-color"] : "";
  let image = "";
  if (meta["og:image"]) {
    try {
      const imgUrl = new URL(meta["og:image"], base);
      if (/^https?:$/.test(imgUrl.protocol) && !isBlockedHost(imgUrl.hostname)) image = imgUrl.href;
    } catch {
      image = "";
    }
  }
  return {
    title: meta["og:site_name"] || meta["og:title"] || (html.match(/<title[^>]*>([^<]*)/i) || [])[1]?.trim() || "",
    description: (meta["og:description"] || meta.description || "").slice(0, 300),
    instagram: social("instagram\\.com", "p/|reel/|explore|accounts|share|sharer"),
    facebook: social("facebook\\.com", "sharer|share|dialog|tr\\b|plugins"),
    whatsapp: wa,
    phone: tel,
    email: mail,
    color,
    image
  };
}

/* One Google place -> the JSON the app uses */
const card = place => ({
  name: place.displayName?.text || "",
  bio: place.editorialSummary?.text || place.primaryTypeDisplayName?.text || "",
  address: place.formattedAddress || "",
  phone: place.internationalPhoneNumber || place.nationalPhoneNumber || "",
  website: place.websiteUri || "",
  mapsUrl: place.googleMapsUri || "",
  rating: place.rating || 0,
  count: place.userRatingCount || 0,
  hours: place.regularOpeningHours?.weekdayDescriptions || [],
  reviews: (place.reviews || [])
    .filter(r => r.rating >= 4 && (r.text?.text || "").length > 20)
    .slice(0, 3)
    .map(r => ({ author: r.authorAttribution?.displayName || "Google", rating: r.rating, text: r.text.text })),
  photos: (place.photos || []).slice(0, 8).map(p => p.name)
});

// The page that starts the OAuth flow. Must equal the "Authorization callback URL" of the GitHub OAuth App.
const GITHUB_REDIRECTS = ["https://easylandx.github.io/git/", "https://easylandx.github.io/git"];

// POST /api/github-token  { code, redirect_uri }  ->  { access_token }
async function githubToken(req, env, cors) {
  const h = { ...cors, "cache-control": "no-store" };
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405, h);
  if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) return json({ error: "GitHub OAuth is not configured" }, 500, h);
  const { code, redirect_uri } = await req.json().catch(() => ({}));
  if (typeof code !== "string" || !/^[\w-]{10,100}$/.test(code) || !GITHUB_REDIRECTS.includes(redirect_uri)) {
    return json({ error: "Bad request" }, 400, h);
  }
  const r = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json", "user-agent": "Gitup-Worker" },
    body: JSON.stringify({
      client_id: env.GITHUB_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      code,
      redirect_uri
    })
  });
  // GitHub answers 200 even on failure, with { error: "bad_verification_code", ... }
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.access_token) return json({ error: "Token exchange failed" }, 400, h);
  return json({ access_token: d.access_token }, 200, h);
}

export default {
  async fetch(req, env) {
    const origin = req.headers.get("origin") || "";
    const allowedOrigin = ALLOWED.includes(origin);
    const cors = {
      "access-control-allow-origin": allowedOrigin ? origin : ALLOWED[0],
      vary: "origin"
    };

    if (req.method === "OPTIONS") {
      if (!allowedOrigin) return new Response(null, { status: 403, headers: cors });
      return new Response(null, {
        headers: {
          ...cors,
          "access-control-allow-methods": "GET, POST",
          "access-control-allow-headers": "authorization, content-type, x-owner-key",
          "access-control-max-age": "86400"
        }
      });
    }

    // Light filter only (a script can fake Origin). The real protection is the owner key + limits.
    if (!allowedOrigin) return json({ error: "Forbidden" }, 403, cors);

    const url = new URL(req.url);
    const lang = url.searchParams.get("lang") === "es" ? "es" : "en";
    const es = lang === "es";
    const owner = isOwnerRequest(req, env);
    const ip = req.headers.get("cf-connecting-ip") || "unknown";
    const free = url.pathname === "/api/github-token" || url.searchParams.get("whoami") === "1";

    if (!owner && !burst(ip, free ? "free" : "g", free ? FREE_BURST_MAX : BURST_MAX)) {
      return json({ error: es ? "Demasiadas solicitudes. Espera un momento." : "Too many requests. Please wait a moment and try again." }, 429, cors);
    }

    // Charges the daily budget for non-owners. Returns a Response to send back, or null to continue.
    const charge = async (cost, scope = "g", ipMax = DAILY_UNITS_PER_IP, globalMax = DAILY_UNITS_GLOBAL) => {
      if (owner) return null;
      try {
        if (await spend(env, scope, ip, cost, ipMax, globalMax)) return null;
        return json({ error: es ? "Límite diario alcanzado. Inténtalo mañana." : "Daily usage limit reached. Try again tomorrow." }, 429, cors);
      } catch {
        return json({ error: es ? "No se pudo comprobar el uso. Inténtalo en unos minutos." : "Usage check unavailable. Please try again in a few minutes." }, 503, cors);
      }
    };

    try {
      // Lets the app confirm that the owner key works. Free, no Google call.
      if (url.searchParams.get("whoami") === "1") {
        return json({ owner }, 200, { ...cors, "cache-control": "no-store" });
      }

      // GitHub publishing: costs you nothing, so it only has the burst guard above.
      // (The app calls api.github.com straight from the browser with the user's own token; only the token exchange needs the Worker.)
      if (url.pathname === "/api/github-token") {
        return await githubToken(req, env, cors);
      }

      // Reading a business website: free for Google, separate small daily cap
      const site = (url.searchParams.get("site") || "").trim().slice(0, 300);
      if (site) {
        const lim = await charge(1, "site", SITE_MAX_PER_IP, Infinity);
        if (lim) return lim;
        return json(await readSite(site, lang), 200, cors);
      }

      // Everything below uses Google
      const key = env.GOOGLE_PLACES_KEY;
      if (!key) return json({ error: "Missing GOOGLE_PLACES_KEY" }, 500, cors);

      const img = url.searchParams.get("img");
      if (img) {
        if (!/^places\/[\w-]+\/photos\/[\w-]+$/.test(img)) return json({ error: "Bad photo" }, 400, cors);
        const lim = await charge(COST.photo);
        if (lim) return lim;
        const r = await fetch(`https://places.googleapis.com/v1/${img}/media?maxWidthPx=1000&key=${key}`);
        return new Response(r.body, {
          status: r.status,
          headers: {
            "content-type": r.headers.get("content-type") || "image/jpeg",
            "cache-control": "no-store",
            ...cors
          }
        });
      }

      const h = {
        "X-Goog-Api-Key": key,
        "X-Goog-FieldMask": FIELDS,
        "content-type": "application/json"
      };
      const notFound = es
        ? "No se encontró el negocio. Prueba con nombre y ciudad, o busca en Google Maps y pega el enlace."
        : "Business not found. Try the name and city, or find it on Google Maps and paste the link.";

      const id = url.searchParams.get("id");
      if (id) {
        if (!/^[\w-]{10,200}$/.test(id)) return json({ error: "Bad id" }, 400, cors);
        const lim = await charge(COST.details);
        if (lim) return lim;
        const r = await fetch(`https://places.googleapis.com/v1/places/${id}?languageCode=${lang}`, { headers: h });
        if (!r.ok) return json({ error: notFound }, 404, cors);
        return json(card(await r.json()), 200, cors);
      }

      const q = (url.searchParams.get("q") || "").trim().slice(0, 300);
      if (!q) return json({ error: "Missing q" }, 400, cors);

      if (url.searchParams.get("list") === "1" && !/^https?:\/\//i.test(q)) {
        const lim = await charge(COST.search);
        if (lim) return lim;
        const r = await fetch("https://places.googleapis.com/v1/places:searchText", {
          method: "POST",
          headers: {
            ...h,
            "X-Goog-FieldMask": "places.id,places.displayName,places.formattedAddress,places.primaryTypeDisplayName"
          },
          body: JSON.stringify({ textQuery: q, languageCode: lang, pageSize: 5 })
        });
        const d = await r.json().catch(() => ({}));
        return json({
          candidates: (d.places || []).map(p => ({
            id: p.id,
            name: p.displayName?.text || "",
            address: p.formattedAddress || "",
            type: p.primaryTypeDisplayName?.text || ""
          }))
        }, 200, cors);
      }

      const lim = await charge(COST.lookup);
      if (lim) return lim;
      const i = await resolveInput(q);
      let place;
      if (i.placeId) {
        const r = await fetch(`https://places.googleapis.com/v1/places/${i.placeId}?languageCode=${lang}`, { headers: h });
        if (r.ok) place = await r.json();
      }
      if (!place && i.text) {
        const body = { textQuery: i.text, languageCode: lang, pageSize: 1 };
        if (i.lat) {
          body.locationBias = {
            circle: { center: { latitude: i.lat, longitude: i.lng }, radius: 200 }
          };
        }
        const r = await fetch("https://places.googleapis.com/v1/places:searchText", {
          method: "POST",
          headers: {
            ...h,
            "X-Goog-FieldMask": FIELDS.split(",").map(f => "places." + f).join(",")
          },
          body: JSON.stringify(body)
        });
        place = (await r.json()).places?.[0];
      }
      if (!place) return json({ error: notFound }, 404, cors);
      return json(card(place), 200, cors);
    } catch (e) {
      const msg = e instanceof Error && e.message ? e.message : "Request failed";
      return json({ error: msg }, 500, cors);
    }
  }
};
