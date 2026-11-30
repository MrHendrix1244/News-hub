# News Hub

Home-screen news app: Breaking, Football, EOTC, Transport, New Zealand, Auckland, Sports.

- `feeds.json` — topics and sources. Edit queries/feeds here.
- `scripts/build-news.mjs` — fetches every feed, de-duplicates, writes `public/news.json`.
- `.github/workflows/update-news.yml` — runs the script every ~10 min and publishes to GitHub Pages.
- `public/` — the app (installable PWA). Auto-refreshes every 5 min and when reopened.

## Setup (one time)
1. Create a public GitHub repo, upload all files (keep folder structure).
2. Settings → Pages → Source: **GitHub Actions**.
3. Actions tab → "Update news" → Run workflow.
4. Open `https://<username>.github.io/<repo>/` on your phone → Share → Add to Home Screen (iPhone, Safari) or ⋮ → Add to Home screen / Install app (Android, Chrome).
