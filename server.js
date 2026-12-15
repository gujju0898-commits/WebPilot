const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { chromium: playwright } = require('playwright-core');
const chromium = require('@sparticuz/chromium');

const PORT = process.env.PORT || 3000;
const MAX_SITES = 5; // Keep Chromium memory use modest on Render Free.
const MIN_WAIT_SECONDS = 10;
const MAX_WAIT_SECONDS = 3600;
const NAVIGATION_TIMEOUT_MS = 30000;
const GH_OWNER = process.env.GITHUB_OWNER;
const GH_REPO = process.env.GITHUB_REPO;
const GH_PATH = process.env.GITHUB_FILE_PATH || 'urls.json';
const GH_TOKEN = process.env.GITHUB_TOKEN;

const sites = new Map();
const logs = [];
const activity = [];
let running = false;
let workerPromise = null;
let browser = null;
let githubSha = null;
let saveQueue = Promise.resolve();
let activeSiteId = null;

function log(message) {
  logs.unshift(`${new Date().toISOString()} ${message}`);
  logs.splice(0, 50);
  console.log(message);
}
function validPublicUrl(value) {
  try {
    const u = new URL(value);
    if (!['http:', 'https:'].includes(u.protocol)) return false;
    const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return false;
    if (h === '::1' || h === '::' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80:')) return false;
    if (/^(127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h)) return false;
    return true;
  } catch { return false; }
}
function makeSite(id, url, name = '', waitSeconds = 30) {
  return { id, name, url, waitSeconds: clampWait(waitSeconds), visits: 0, lastStatus: 'Saved — not running', lastVisitedAt: null, nextVisitAt: null, lastTitle: '' };
}
function recordVisit(site, result, statusCode = null) {
  activity.unshift({ id: crypto.randomUUID(), at: new Date().toISOString(), siteId: site.id, name: site.name || site.url, url: site.url, result, statusCode, waitSeconds: site.waitSeconds, visitNumber: site.visits });
  activity.splice(100);
}
function clampWait(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 30;
  return Math.min(MAX_WAIT_SECONDS, Math.max(MIN_WAIT_SECONDS, Math.round(n)));
}
function snapshot() {
  return { running, activeSiteId, minWaitSeconds: MIN_WAIT_SECONDS, maxWaitSeconds: MAX_WAIT_SECONDS, sites: [...sites.values()], logs, activity };
}
function githubConfigured() { return Boolean(GH_OWNER && GH_REPO && GH_TOKEN); }
async function githubRequest(method, body) {
  const url = `https://api.github.com/repos/${encodeURIComponent(GH_OWNER)}/${encodeURIComponent(GH_REPO)}/contents/${GH_PATH.split('/').map(encodeURIComponent).join('/')}`;
  const response = await fetch(url, { method, headers: { Authorization: `Bearer ${GH_TOKEN}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'Website-Browser-QA-Monitor' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`GitHub API ${response.status}: ${data.message || 'request failed'}`);
  return data;
}
async function loadSavedSites() {
  if (!githubConfigured()) throw new Error('GitHub storage environment variables are missing.');
  const data = await githubRequest('GET'); githubSha = data.sha;
  const parsed = JSON.parse(Buffer.from(data.content || '', 'base64').toString('utf8') || '{"urls":[]}');
  sites.clear();
  for (const item of (Array.isArray(parsed.urls) ? parsed.urls : []).slice(0, MAX_SITES)) {
    const url = typeof item === 'string' ? item : item.url;
    if (!validPublicUrl(url)) continue;
    const id = typeof item === 'string' ? crypto.randomUUID() : (item.id || crypto.randomUUID());
    sites.set(id, makeSite(id, url, typeof item === 'string' ? '' : item.name, typeof item === 'string' ? 30 : item.waitSeconds));
  }
  log(`Loaded ${sites.size} saved website(s) from GitHub.`);
}
async function persistSites() {
  if (!githubConfigured()) throw new Error('GitHub storage is not configured.');
  const urls = [...sites.values()].map(s => ({ id: s.id, name: s.name, url: s.url, waitSeconds: s.waitSeconds }));
  const content = Buffer.from(JSON.stringify({ urls }, null, 2)).toString('base64');
  const result = await githubRequest('PUT', { message: 'Update browser QA website list', content, ...(githubSha ? { sha: githubSha } : {}) });
  githubSha = result.content?.sha || githubSha;
}
function queueSave() { saveQueue = saveQueue.then(persistSites); return saveQueue; }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function getBrowser() {
  if (browser && browser.isConnected()) return browser;
  browser = await playwright.launch({ args: chromium.args, executablePath: await chromium.executablePath(), headless: true });
  browser.on('disconnected', () => { browser = null; });
  return browser;
}
async function visitSite(site, page) {
  if (!running || !sites.has(site.id)) return;
  activeSiteId = site.id;
  site.lastStatus = 'Opening page…'; site.nextVisitAt = null;
  try {
    const response = await page.goto(site.url, { waitUntil: 'domcontentloaded', timeout: NAVIGATION_TIMEOUT_MS });
    site.visits++;
    site.lastVisitedAt = new Date().toISOString();
    site.lastTitle = await page.title().catch(() => '');
    site.lastStatus = response ? `Loaded — HTTP ${response.status()}` : 'Loaded — no HTTP response';
    recordVisit(site, site.lastStatus, response ? response.status() : null);
    log(`Opened ${site.url} — ${site.lastStatus}; waiting ${site.waitSeconds}s.`);
  } catch (error) {
    site.visits++;
    site.lastVisitedAt = new Date().toISOString();
    site.lastStatus = `Navigation failed — ${error.message.slice(0, 100)}`;
    recordVisit(site, site.lastStatus, null);
    log(`Could not open ${site.url}: ${error.message.slice(0, 140)}`);
  }
  const deadline = Date.now() + site.waitSeconds * 1000;
  site.nextVisitAt = new Date(deadline).toISOString();
  while (running && sites.has(site.id) && Date.now() < deadline) await sleep(Math.min(1000, deadline - Date.now()));
}
async function runWorker() {
  let page;
  try {
    const b = await getBrowser();
    const context = await b.newContext({ viewport: { width: 1280, height: 800 } });
    page = await context.newPage();
    page.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT_MS);
    log('Headless Chromium browser worker started.');
    while (running) {
      const current = [...sites.values()];
      if (!current.length) { await sleep(1000); continue; }
      for (const site of current) {
        if (!running) break;
        if (sites.has(site.id)) await visitSite(site, page);
      }
    }
    await context.close().catch(() => {});
  } catch (error) {
    log(`Browser worker error: ${error.message}`);
    running = false;
  } finally {
    activeSiteId = null;
    workerPromise = null;
    if (browser) { await browser.close().catch(() => {}); browser = null; }
  }
}
function start() {
  if (running || !sites.size) return;
  running = true;
  log(`Browser automation started for ${sites.size} website(s).`);
  workerPromise = runWorker();
}
function stop() {
  running = false;
  for (const site of sites.values()) site.nextVisitAt = null;
  log('Browser automation stop requested.');
}
function sendJson(res, status, data) { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(data)); }
function readJson(req) { return new Promise(resolve => { let body = ''; req.on('data', c => { body += c; if (body.length > 10000) req.destroy(); }); req.on('end', () => { try { resolve(JSON.parse(body || '{}')); } catch { resolve({}); } }); req.on('error', () => resolve({})); }); }

http.createServer(async (req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  try {
    if (req.method === 'GET' && pathname === '/healthz') { res.writeHead(200); return res.end('ok'); }
    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(fs.readFileSync(path.join(__dirname, 'public', 'index.html'))); }
    if (req.method === 'GET' && pathname === '/api/status') return sendJson(res, 200, snapshot());
    if (req.method === 'POST' && pathname === '/api/sites') {
      const body = await readJson(req);
      const entries = Array.isArray(body.urls) ? body.urls : [{ url: body.url, name: body.name, waitSeconds: body.waitSeconds }];
      const cleaned = entries.map(x => typeof x === 'string' ? { url: x.trim(), name: '', waitSeconds: 30 } : { url: String(x.url || '').trim(), name: String(x.name || '').trim().slice(0, 80), waitSeconds: clampWait(x.waitSeconds) }).filter(x => x.url);
      if (!cleaned.length) return sendJson(res, 400, { error: 'Enter a website URL.' });
      if (sites.size + cleaned.length > MAX_SITES) return sendJson(res, 400, { error: `Render Free browser mode is limited to ${MAX_SITES} websites to reduce memory use.` });
      const invalid = cleaned.find(x => !validPublicUrl(x.url));
      if (invalid) return sendJson(res, 400, { error: `Invalid or non-public URL: ${invalid.url}` });
      for (const item of cleaned) { const id = crypto.randomUUID(); sites.set(id, makeSite(id, item.url, item.name, item.waitSeconds)); }
      await queueSave(); log(`Saved ${cleaned.length} website(s) to GitHub.`);
      return sendJson(res, 200, { ok: true, state: snapshot() });
    }
    if (req.method === 'PATCH' && pathname.startsWith('/api/sites/')) {
      const id = decodeURIComponent(pathname.slice('/api/sites/'.length)); const site = sites.get(id);
      if (!site) return sendJson(res, 404, { error: 'Website not found.' });
      const body = await readJson(req);
      if (body.name !== undefined) site.name = String(body.name || '').trim().slice(0, 80);
      if (body.waitSeconds !== undefined) site.waitSeconds = clampWait(body.waitSeconds);
      await queueSave(); log(`Updated settings for ${site.url}.`);
      return sendJson(res, 200, { ok: true, state: snapshot() });
    }
    if (req.method === 'DELETE' && pathname.startsWith('/api/sites/')) {
      const id = decodeURIComponent(pathname.slice('/api/sites/'.length));
      if (!sites.has(id)) return sendJson(res, 404, { error: 'Website not found.' });
      sites.delete(id); await queueSave(); log(`Deleted website ${id}.`);
      return sendJson(res, 200, { ok: true, state: snapshot() });
    }
    if (req.method === 'POST' && pathname === '/api/start') { start(); return sendJson(res, 200, { ok: true, state: snapshot() }); }
    if (req.method === 'POST' && pathname === '/api/stop') { stop(); return sendJson(res, 200, { ok: true, state: snapshot() }); }
    return sendJson(res, 404, { error: 'Not found' });
  } catch (error) { log(`ERROR ${error.message}`); return sendJson(res, 500, { error: error.message }); }
}).listen(PORT, async () => {
  log(`Browser QA dashboard listening on port ${PORT}`);
  try { await loadSavedSites(); } catch (error) { log(`Could not load GitHub website list: ${error.message}`); }
});
