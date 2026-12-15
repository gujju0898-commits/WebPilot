# Browser Visit Monitor (Render Free test build)

A small dashboard that uses headless Chromium to load pages you own or are authorized to test. It visits each saved page in sequence, waits the configured number of seconds, and continues through the list.

## Important Render Free limitations
- This is a **best-effort test build**, not an always-on service. Render Free web services can sleep after inactivity; automation pauses while the service sleeps and starts again only when the service wakes.
- Chromium is memory-intensive. Render Free instances have limited memory, so some pages or multiple tabs may cause a restart. This build uses one browser tab and visits sites sequentially to reduce memory use.
- Maximum 5 saved websites; wait time is 10–3600 seconds per page.
- Only use this for QA/testing of sites you own or have permission to test. Do not use it to create artificial visitor counts, ad impressions, affiliate clicks, or manipulate analytics.

## GitHub persistence environment variables
Set these in Render (Environment):
- `GITHUB_OWNER` = GitHub username/organization
- `GITHUB_REPO` = repository name
- `GITHUB_TOKEN` = fine-grained token with Contents read/write permission for this repository
- `GITHUB_FILE_PATH` = `urls.json` (optional)

## Deploy
Build command: `npm install`
Start command: `npm start`
Health check path: `/healthz`
