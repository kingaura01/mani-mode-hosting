# MANI MODE HOSTING — Deploy Guide

Instant HTML hosting by **Mani Mode**: paste code or upload an .html file,
choose a site name, and get a live URL at `/s/<name>` — the same idea as
FTGM Hosting, built on our own stack.

## Files (flat layout for upload)
- `package.json` — app manifest (Express)
- `index.js` — the server (UI + deploy API + site serving)
- `index.html` — the hosting homepage UI (served at /)
- `README_DEPLOY.md` — this file
- `data/` is created at runtime (deployed sites are stored there)

## How it works
- `POST /api/deploy` { name, html, editKey? } → saves the site, returns its
  URL and, on first deploy, a one-time **edit key**. Updating an existing
  site requires that key (the homepage remembers it in the browser).
- `GET /s/:name` → serves the deployed HTML.
- `GET /api/check?name=` → name availability. `GET /api/sites` → recent sites.
- Rules: names are 3–31 chars (a-z, 0-9, dashes), max HTML size 2 MB,
  a small reserved-name list is blocked.

## Deploy on Railway
1. Push these files to a GitHub repo (e.g. `kingaura01/mani-mode-hosting`).
2. Railway → New Project → Deploy from GitHub repo → pick the repo.
3. Set the service variable `RAILPACK_NODE_VERSION=20` (same as the API).
4. Railway gives a public URL — that is the hosting homepage.

## Important limitation
Deployed sites are stored on the service's local disk (`data/`). They
survive normal running, but a redeploy/restart of the service can clear
them unless a Railway Volume is attached at the app root. Attach a volume
later if the service gets real users.
