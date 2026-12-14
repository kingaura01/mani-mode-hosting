const express = require("express");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const app = express();
const PORT = process.env.PORT || 3000;
const DEVELOPER = "Mani Mode";
const SERVICE = "mani-mode-hosting";

const MAX_HTML_BYTES = 2 * 1024 * 1024; // 2 MB per site
const MAX_SITES = 1000; // storage abuse cap
const NAME_RE = /^[a-z0-9][a-z0-9-]{2,30}$/;
const RESERVED = new Set([
  "admin", "api", "s", "www", "mail", "support", "help", "login", "signup",
  "mani", "manimode", "mani-mode", "hosting", "official", "root", "null",
  "undefined", "health", "sites", "deploy", "static", "public", "assets",
]);

function hashKey(key) {
  return crypto.createHash("sha256").update(String(key)).digest("hex");
}

/* ------------------------------- Storage ---------------------------------
   Two backends behind one async interface:
   - Vercel Blob (when BLOB_READ_WRITE_TOKEN is set): sites survive
     serverless restarts — this is what makes the hosting work on Vercel.
   - Local disk (fallback): the original behaviour for Railway / local runs.
   ------------------------------------------------------------------------- */
const USE_BLOB = Boolean(process.env.BLOB_READ_WRITE_TOKEN);
let blob = null;
if (USE_BLOB) {
  blob = require("@vercel/blob");
}

const DATA_DIR = path.join(__dirname, "data");
const SITES_DIR = path.join(DATA_DIR, "sites");
const INDEX_FILE = path.join(DATA_DIR, "sites.json");
if (!USE_BLOB) fs.mkdirSync(SITES_DIR, { recursive: true });

function siteFile(name) {
  return path.join(SITES_DIR, `${name}.html`);
}

const META_PATH = "meta/sites.json";
const sitePath = (name) => `sites/${name}.html`;

const store = {
  async getIndex() {
    if (!USE_BLOB) {
      try {
        return JSON.parse(fs.readFileSync(INDEX_FILE, "utf8"));
      } catch {
        return {};
      }
    }
    try {
      const info = await blob.head(META_PATH);
      if (!info) return {};
      // Cache-busting query so an update is never hidden by the blob CDN.
      const r = await fetch(`${info.url}?t=${Date.now()}`);
      if (!r.ok) return {};
      return await r.json();
    } catch {
      return {};
    }
  },
  async saveIndex(idx) {
    if (!USE_BLOB) {
      fs.writeFileSync(INDEX_FILE, JSON.stringify(idx, null, 2));
      return;
    }
    await blob.put(META_PATH, JSON.stringify(idx), {
      access: "public",
      contentType: "application/json",
      addRandomSuffix: false,
      allowOverwrite: true,
      cacheControlMaxAge: 60,
    });
  },
  async getSite(name, versionTag) {
    if (!USE_BLOB) {
      try {
        return fs.readFileSync(siteFile(name), "utf8");
      } catch {
        return null;
      }
    }
    try {
      const info = await blob.head(sitePath(name));
      if (!info) return null;
      // versionTag = the site's updatedAt from the index, so each update
      // gets a fresh URL and the CDN can never serve the previous version.
      const bust = versionTag ? `?v=${encodeURIComponent(versionTag)}` : `?t=${Date.now()}`;
      const r = await fetch(info.url + bust);
      if (!r.ok) return null;
      return await r.text();
    } catch {
      return null;
    }
  },
  async putSite(name, html) {
    if (!USE_BLOB) {
      fs.writeFileSync(siteFile(name), html, "utf8");
      return;
    }
    await blob.put(sitePath(name), html, {
      access: "public",
      contentType: "text/html; charset=utf-8",
      addRandomSuffix: false,
      allowOverwrite: true,
      cacheControlMaxAge: 60,
    });
  },
  async deleteSite(name) {
    if (!USE_BLOB) {
      fs.rmSync(siteFile(name), { force: true });
      return;
    }
    await blob.del(sitePath(name));
  },
};

/* ------------------------------ App setup -------------------------------- */
app.disable("x-powered-by");
app.set("trust proxy", 1); // hosts sit behind a proxy - needed for per-IP limits

// ---- Security: rate limiting (per IP, in-memory) ---------------------------
// Stops bulk scraping, deploy spam and edit-key brute force. On serverless
// this is per-instance, so it is a speed bump, not a hard wall — the hard
// protections are the edit key, the size cap and the site-count cap.
function makeLimiter(max, windowMs, message) {
  const hits = new Map();
  return (req, res, next) => {
    const now = Date.now();
    const ip = req.ip || "unknown";
    const rec = hits.get(ip);
    if (!rec || now - rec.start > windowMs) {
      hits.set(ip, { start: now, count: 1 });
      return next();
    }
    rec.count += 1;
    if (rec.count > max) {
      return res.status(429).json({ status: false, error: message || "Too many requests. Please slow down and try again later." });
    }
    return next();
  };
}
const deployLimiter = makeLimiter(15, 60 * 60 * 1000, "Deploy limit reached for now (15 per hour). Please try again later.");
const checkLimiter = makeLimiter(60, 60 * 1000, "Too many checks. Please slow down.");
const apiLimiter = makeLimiter(300, 60 * 1000);

// ---- Security headers on the app's own pages/API (not on hosted sites) -----
app.use((req, res, next) => {
  if (!req.path.startsWith("/s/")) {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
  }
  if (req.path.startsWith("/api/")) {
    res.setHeader("Cache-Control", "no-store");
  }
  next();
});
app.use("/api", apiLimiter);

app.use(express.json({ limit: "3mb" }));

// Shared hosted-site lookup: the exact storage path /s/<name> uses
// (index lookup -> per-site fetch with the updatedAt version tag).
// Returns true when the site was served, false when it does not exist.
async function sendHostedSite(res, name) {
  const idx = await store.getIndex();
  const meta = idx[name];
  if (!meta) return false;
  const html = await store.getSite(name, meta.updatedAt);
  if (html == null) return false;
  res.type("html").send(html);
  return true;
}

// The hosting homepage lives at the repo root as index.html (flat layout,
// same as the Mani Mode API repo). Served explicitly - no static folder,
// so the server code itself is never exposed.
// Exception: on the game's own domain (play.manimode.site) the root IS the
// game landing page - the hosted "mani-gta" site, served with the same
// lookup and header treatment as /s/mani-gta. Every other host keeps the
// hosting homepage, and every other path on play.manimode.site is untouched.
const GAME_DOMAIN = "play.manimode.site";
const GAME_LANDING_SITE = "mani-gta";

app.get("/", async (req, res) => {
  if (String(req.hostname || "").toLowerCase() === GAME_DOMAIN) {
    // Match /s/ serving exactly: the app-page security headers above are
    // not applied to hosted sites.
    res.removeHeader("X-Content-Type-Options");
    res.removeHeader("X-Frame-Options");
    res.removeHeader("Referrer-Policy");
    if (await sendHostedSite(res, GAME_LANDING_SITE)) return;
    // Landing missing from storage - fall through to the homepage.
  }
  res.type("html").send(fs.readFileSync(path.join(__dirname, "index.html"), "utf8"));
});

app.get("/health", (req, res) => {
  res.json({ status: "ok", service: SERVICE, version: "2.0.0", developer: DEVELOPER, storage: USE_BLOB ? "database" : "disk" });
});

// ---- SEO: robots.txt + sitemap.xml for the MANI MINI CITY pages ----------
// The game's canonical home is play.manimode.site (same Vercel project).
const CANONICAL_ORIGIN = "https://play.manimode.site";
const SITEMAP_URLS = ["/s/mani-gta", "/s/mani-gta-play", "/s/rana-suleman"];

app.get("/robots.txt", (req, res) => {
  res.type("text/plain").send(
    `User-agent: *\nAllow: /\n\nSitemap: ${CANONICAL_ORIGIN}/sitemap.xml\n`
  );
});

app.get("/sitemap.xml", (req, res) => {
  const lastmod = "2026-12-06";
  const items = SITEMAP_URLS.map(
    (u) => `  <url>\n    <loc>${CANONICAL_ORIGIN}${u}</loc>\n    <lastmod>${lastmod}</lastmod>\n  </url>`
  ).join("\n");
  res.type("application/xml").send(
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${items}\n</urlset>\n`
  );
});

app.get("/api/check", checkLimiter, async (req, res) => {
  const name = String(req.query.name || "").toLowerCase().trim();
  if (!NAME_RE.test(name)) {
    return res.json({ ok: false, available: false, reason: "Name must be 3-31 characters: lowercase letters, numbers and dashes, starting with a letter or number." });
  }
  if (RESERVED.has(name)) {
    return res.json({ ok: false, available: false, reason: "This name is reserved. Please choose another." });
  }
  const idx = await store.getIndex();
  const taken = Boolean(idx[name]);
  return res.json({ ok: true, available: !taken, reason: taken ? "This name is already deployed. If it is yours, deploy again with your edit key to update it." : "Name is available." });
});

app.post("/api/deploy", deployLimiter, async (req, res) => {
  const name = String((req.body && req.body.name) || "").toLowerCase().trim();
  const html = req.body && req.body.html;
  const editKey = (req.body && req.body.editKey) || "";

  if (!NAME_RE.test(name)) {
    return res.status(400).json({ status: false, error: "Invalid site name. Use 3-31 characters: lowercase letters, numbers and dashes." });
  }
  if (RESERVED.has(name)) {
    return res.status(400).json({ status: false, error: "This site name is reserved. Please choose another." });
  }
  if (typeof html !== "string" || !html.trim()) {
    return res.status(400).json({ status: false, error: "HTML content is empty. Paste code or upload an .html file first." });
  }
  if (Buffer.byteLength(html, "utf8") > MAX_HTML_BYTES) {
    return res.status(413).json({ status: false, error: "HTML is too large. Maximum size is 2 MB." });
  }

  try {
    const idx = await store.getIndex();
    const existing = idx[name];
    let newKey = null;

    if (!existing && Object.keys(idx).length >= MAX_SITES) {
      return res.status(503).json({ status: false, error: "Hosting storage is full right now. Please try again later." });
    }

    if (existing) {
      // Updating an existing site requires its edit key.
      if (!editKey || hashKey(editKey) !== existing.keyHash) {
        return res.status(403).json({ status: false, error: "This site already exists. To update it, provide the edit key you received when it was first deployed.", needsKey: true });
      }
    } else {
      newKey = crypto.randomBytes(9).toString("base64url"); // shown once to the creator
    }

    await store.putSite(name, html);
    idx[name] = {
      createdAt: existing ? existing.createdAt : new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      size: Buffer.byteLength(html, "utf8"),
      keyHash: existing ? existing.keyHash : hashKey(newKey),
    };
    await store.saveIndex(idx);

    return res.json({
      status: true,
      Developer: DEVELOPER,
      name,
      url: `/s/${name}`,
      updated: Boolean(existing),
      editKey: newKey, // null on updates; shown once on first deploy
      message: existing ? "Site updated successfully." : "Deployment successful! Save your edit key - you will need it to update this site later.",
    });
  } catch (e) {
    return res.status(502).json({ status: false, error: "Storage is not responding right now. Please try again in a moment." });
  }
});

app.post("/api/delete", deployLimiter, async (req, res) => {
  const name = String((req.body && req.body.name) || "").toLowerCase().trim();
  const editKey = (req.body && req.body.editKey) || "";

  if (!NAME_RE.test(name)) {
    return res.status(400).json({ status: false, error: "Invalid site name. Use 3-31 characters: lowercase letters, numbers and dashes." });
  }
  if (RESERVED.has(name)) {
    return res.status(400).json({ status: false, error: "This site name is reserved. Please choose another." });
  }

  try {
    const idx = await store.getIndex();
    const existing = idx[name];

    if (!existing) {
      return res.status(404).json({ status: false, error: "No site with this name is deployed here." });
    }

    // Deleting a site requires its edit key - the same check as updating.
    if (!editKey || hashKey(editKey) !== existing.keyHash) {
      return res.status(403).json({ status: false, error: "Wrong edit key. To delete this site, provide the edit key you received when it was first deployed.", needsKey: true });
    }

    await store.deleteSite(name);
    delete idx[name];
    await store.saveIndex(idx);

    return res.json({
      status: true,
      Developer: DEVELOPER,
      name,
      message: "Site deleted successfully.",
    });
  } catch (e) {
    return res.status(502).json({ status: false, error: "Storage is not responding right now. Please try again in a moment." });
  }
});


// ---- MANI MINI CITY: APK download + app icon -------------------------------
// The APK and icon live in Blob storage (uploaded by the owner); these
// routes serve them from this domain so the landing page buttons and the
// favicon stay on play.manimode.site.
async function sendBlobFile(res, blobPath, contentType, downloadName) {
  if (!USE_BLOB) return res.status(404).json({ status: false, error: "Not available." });
  try {
    const info = await blob.head(blobPath);
    if (!info) return res.status(404).json({ status: false, error: "File not found." });
    const r = await fetch(info.url);
    if (!r.ok) return res.status(502).json({ status: false, error: "Storage is not responding right now. Please try again in a moment." });
    const buf = Buffer.from(await r.arrayBuffer());
    res.setHeader("Content-Type", contentType);
    res.setHeader("Content-Length", buf.length);
    res.setHeader("Cache-Control", "public, max-age=3600");
    if (downloadName) res.setHeader("Content-Disposition", `attachment; filename="${downloadName}"`);
    return res.send(buf);
  } catch {
    return res.status(502).json({ status: false, error: "Storage is not responding right now. Please try again in a moment." });
  }
}

app.get("/download/mani-mini-city.apk", (req, res) =>
  sendBlobFile(res, "downloads/mani-mini-city.apk", "application/vnd.android.package-archive", "MANI-MINI-CITY.apk"));

app.get("/mani-mini-city-icon.png", (req, res) =>
  sendBlobFile(res, "assets/mani-mini-city-icon.png", "image/png", null));

app.get("/favicon.ico", (req, res) =>
  sendBlobFile(res, "assets/mani-mini-city-icon.png", "image/png", null));


// TEMPORARY owner update endpoint (added 2026-12-15, owner-approved).
// The hosted-site edit keys for mani-gta / mani-gta-play were lost, so the
// owner authorised a one-time update through the codebase instead. Guarded
// by a long random token (only its SHA-256 hash is in code) and limited to
// those two sites plus the APK/icon files. REMOVE after the update is done.
const OWNER_UPDATE_HASH = "d0f8e623fe77908d7003afcf7a28e34525b07d6c73b5b4ef2ebcfa038c57e955";
app.post("/api/owner-update", deployLimiter, async (req, res) => {
  const token = String(req.get("x-owner-token") || "");
  const given = Buffer.from(hashKey(token), "hex");
  const expected = Buffer.from(OWNER_UPDATE_HASH, "hex");
  if (!token || given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    return res.status(403).json({ status: false, error: "Forbidden." });
  }
  try {
    const action = req.body && req.body.action;
    if (action === "putSite") {
      const name = String(req.body.name || "");
      if (!["mani-gta", "mani-gta-play"].includes(name)) {
        return res.status(400).json({ status: false, error: "Site not allowed." });
      }
      const html = req.body.html;
      if (typeof html !== "string" || !html.trim() || Buffer.byteLength(html, "utf8") > MAX_HTML_BYTES) {
        return res.status(400).json({ status: false, error: "Bad HTML." });
      }
      const idx = await store.getIndex();
      const existing = idx[name];
      if (!existing) return res.status(404).json({ status: false, error: "Site not found." });
      await store.putSite(name, html);
      idx[name] = {
        createdAt: existing.createdAt,
        updatedAt: new Date().toISOString(),
        size: Buffer.byteLength(html, "utf8"),
        keyHash: existing.keyHash,
      };
      await store.saveIndex(idx);
      return res.json({ status: true, name, size: idx[name].size, updatedAt: idx[name].updatedAt });
    }
    if (action === "putBlob") {
      const allowed = {
        "downloads/mani-mini-city.apk": "application/vnd.android.package-archive",
        "assets/mani-mini-city-icon.png": "image/png",
      };
      const p = String(req.body.path || "");
      if (!allowed[p]) return res.status(400).json({ status: false, error: "Path not allowed." });
      const buf = Buffer.from(String(req.body.base64 || ""), "base64");
      if (!buf.length || buf.length > 2 * 1024 * 1024) {
        return res.status(400).json({ status: false, error: "Bad file." });
      }
      await blob.put(p, buf, {
        access: "public",
        contentType: allowed[p],
        addRandomSuffix: false,
        allowOverwrite: true,
        cacheControlMaxAge: 3600,
      });
      return res.json({ status: true, path: p, size: buf.length });
    }
    return res.status(400).json({ status: false, error: "Unknown action." });
  } catch (e) {
    return res.status(502).json({ status: false, error: "Storage is not responding right now. Please try again in a moment." });
  }
});

app.get("/api/sites", async (req, res) => {
  // Public list is deliberately minimal: only the latest few site names and
  // dates - no sizes or other metadata - so the full catalog cannot be
  // harvested in one call.
  const idx = await store.getIndex();
  const sites = Object.entries(idx)
    .map(([name, v]) => ({ name, url: `/s/${name}`, updatedAt: v.updatedAt }))
    .sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt))
    .slice(0, 8);
  res.json({ status: true, Developer: DEVELOPER, sites });
});

app.get("/s/:name", async (req, res) => {
  const name = String(req.params.name || "").toLowerCase();
  const notFound = () =>
    res.status(404).send(`<!doctype html><html><head><meta charset="utf-8"><title>Site not found - Mani Mode Hosting</title><style>body{font-family:system-ui;background:#0b0f17;color:#e5e7eb;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}.box{text-align:center}a{color:#38bdf8}</style></head><body><div class="box"><h1>404 - Site not found</h1><p>No site named <b>${name.replace(/</g, "&lt;")}</b> is deployed here.</p><p><a href="/">Deploy it on Mani Mode Hosting</a></p></div></body></html>`);
  if (!NAME_RE.test(name)) return notFound();
  if (!(await sendHostedSite(res, name))) return notFound();
});

// On Vercel the app is used as a serverless function (no listen);
// locally and on Railway it listens as a normal server.
if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`${SERVICE} listening on port ${PORT} (Developer: ${DEVELOPER}, storage: ${USE_BLOB ? "database" : "disk"})`);
  });
}

module.exports = app;
