const express = require("express");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const app = express();
const PORT = process.env.PORT || 3000;
const DEVELOPER = "Mani Mode";
const SERVICE = "mani-mode-hosting";

const DATA_DIR = path.join(__dirname, "data");
const SITES_DIR = path.join(DATA_DIR, "sites");
const INDEX_FILE = path.join(DATA_DIR, "sites.json");
fs.mkdirSync(SITES_DIR, { recursive: true });

const MAX_HTML_BYTES = 2 * 1024 * 1024; // 2 MB per site
const MAX_SITES = 1000; // storage abuse cap
const NAME_RE = /^[a-z0-9][a-z0-9-]{2,30}$/;
const RESERVED = new Set([
  "admin", "api", "s", "www", "mail", "support", "help", "login", "signup",
  "mani", "manimode", "mani-mode", "hosting", "official", "root", "null",
  "undefined", "health", "sites", "deploy", "static", "public", "assets",
]);

function loadIndex() {
  try {
    return JSON.parse(fs.readFileSync(INDEX_FILE, "utf8"));
  } catch {
    return {};
  }
}
function saveIndex(idx) {
  fs.writeFileSync(INDEX_FILE, JSON.stringify(idx, null, 2));
}
function siteFile(name) {
  return path.join(SITES_DIR, `${name}.html`);
}
function hashKey(key) {
  return crypto.createHash("sha256").update(String(key)).digest("hex");
}

app.disable("x-powered-by");
app.set("trust proxy", 1); // Railway sits behind a proxy - needed for per-IP limits

// ---- Security: rate limiting (per IP, in-memory) ---------------------------
// Stops bulk scraping, deploy spam and edit-key brute force.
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

// The hosting homepage lives at the repo root as index.html (flat layout,
// same as the Mani Mode API repo). Served explicitly - no static folder,
// so the server code itself is never exposed.
app.get("/", (req, res) => {
  res.type("html").send(fs.readFileSync(path.join(__dirname, "index.html"), "utf8"));
});

app.get("/health", (req, res) => {
  res.json({ status: "ok", service: SERVICE, version: "1.0.0", developer: DEVELOPER });
});

app.get("/api/check", checkLimiter, (req, res) => {
  const name = String(req.query.name || "").toLowerCase().trim();
  if (!NAME_RE.test(name)) {
    return res.json({ ok: false, available: false, reason: "Name must be 3-31 characters: lowercase letters, numbers and dashes, starting with a letter or number." });
  }
  if (RESERVED.has(name)) {
    return res.json({ ok: false, available: false, reason: "This name is reserved. Please choose another." });
  }
  const idx = loadIndex();
  const taken = Boolean(idx[name]);
  return res.json({ ok: true, available: !taken, reason: taken ? "This name is already deployed. If it is yours, deploy again with your edit key to update it." : "Name is available." });
});

app.post("/api/deploy", deployLimiter, (req, res) => {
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

  const idx = loadIndex();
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

  fs.writeFileSync(siteFile(name), html, "utf8");
  idx[name] = {
    createdAt: existing ? existing.createdAt : new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    size: Buffer.byteLength(html, "utf8"),
    keyHash: existing ? existing.keyHash : hashKey(newKey),
  };
  saveIndex(idx);

  return res.json({
    status: true,
    Developer: DEVELOPER,
    name,
    url: `/s/${name}`,
    updated: Boolean(existing),
    editKey: newKey, // null on updates; shown once on first deploy
    message: existing ? "Site updated successfully." : "Deployment successful! Save your edit key - you will need it to update this site later.",
  });
});

app.get("/api/sites", (req, res) => {
  // Public list is deliberately minimal: only the latest few site names and
  // dates - no sizes or other metadata - so the full catalog cannot be
  // harvested in one call.
  const idx = loadIndex();
  const sites = Object.entries(idx)
    .map(([name, v]) => ({ name, url: `/s/${name}`, updatedAt: v.updatedAt }))
    .sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt))
    .slice(0, 8);
  res.json({ status: true, Developer: DEVELOPER, sites });
});

app.get("/s/:name", (req, res) => {
  const name = String(req.params.name || "").toLowerCase();
  if (!NAME_RE.test(name) || !fs.existsSync(siteFile(name))) {
    return res.status(404).send(`<!doctype html><html><head><meta charset="utf-8"><title>Site not found - Mani Mode Hosting</title><style>body{font-family:system-ui;background:#0b0f17;color:#e5e7eb;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}.box{text-align:center}a{color:#38bdf8}</style></head><body><div class="box"><h1>404 - Site not found</h1><p>No site named <b>${name.replace(/</g, "&lt;")}</b> is deployed here.</p><p><a href="/">Deploy it on Mani Mode Hosting</a></p></div></body></html>`);
  }
  res.type("html").send(fs.readFileSync(siteFile(name), "utf8"));
});

app.listen(PORT, () => {
  console.log(`${SERVICE} listening on port ${PORT} (Developer: ${DEVELOPER})`);
});
