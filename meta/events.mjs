// Every official Riftbound event worldwide, from Riot's own event site playriftbound.com, from the start of the season on.
// It opens the real pages in a browser, one at a time, slowly (one page every 25 to 40 seconds), and lets the site's own code fetch the data.
// Run every hour by .github/workflows/events.yml for about 50 minutes, so the reading is spread through the day; ladder.mjs builds the site files.
//
// How it finds events: the public search lists events near a point (100 miles at most) from a date on. A grid of points covers the world;
// points with nothing near them are dropped. The page's clock is set to the day being searched, so past days list too (the backfill).
// Each day is searched once it's two days old, so its events are over, then each event is read: every round's pairings with game scores,
// and the final standings. Each run saves the events it read as a new gzip file in data/events/<day>/, so git never rewrites big files.
// If the site ever answers with a block or a rate limit, the reader stops for six hours.
//
// Needs puppeteer-core and Chrome: CHROME_PATH, or Chrome where Windows and Ubuntu put it.
// Options: EVENTS_DIR (test data folder), --at=lat,lng (test: one point), BUDGET_MIN (minutes per run, default 50), PACE_S (seconds between pages, default 25 to 40), --points=N (test: only the first N points).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const here = dirname(fileURLToPath(import.meta.url));
const DATA = process.env.EVENTS_DIR ? resolve(process.env.EVENTS_DIR) : resolve(here, '../data/events');
const STATE = resolve(DATA, 'state.json');
const SITE = 'https://playriftbound.com/en-US/events';
/** Radiance, the season this starts from. */
const SEASON_START = '2026-11-23';
const RADIUS_M = 160934;
const DAY = 86_400_000;
const BUDGET = Number(process.env.BUDGET_MIN ?? 50) * 60_000;
const PACE = Number(process.env.PACE_S ?? 0) * 1000;
const COOL = 6 * 3_600_000;
/** Reading waits while this many events are queued, so the queue stays small. */
const QUEUE = 300;
/** Empty points are tried again after this long, in case a store opened. */
const RECHECK = 30 * DAY;
const testPoints = Number(process.argv.find((a) => a.startsWith('--points='))?.slice(9) ?? 0);
/** --at=lat,lng searches just that point (a test; use EVENTS_DIR so real data isn't touched). */
const at = process.argv.find((a) => a.startsWith('--at='))?.slice(5);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pause = () => sleep(PACE || 25_000 + Math.random() * 15_000);
const beat = () => sleep(1500 + Math.random() * 1000);
const iso = (t) => new Date(t).toISOString().slice(0, 10);
/** An error's first line. */
const why = (err) => String(err?.message ?? err).split('\n')[0];

/** Where Riftbound is played on Riot's site, as boxes: [south, north, west, east]. China plays on its own platform. */
const REGIONS = [
  [24, 50, -125, -66], [50, 56, -128, -60], [19.5, 22.5, -160, -154.5], [14, 24, -110, -86], [8, 19, -92, -60],
  [-35, 5, -80, -34], [-46, -35, -74, -56],
  [36, 60, -10, 30], [60, 64, 5, 31], [34, 42, 19, 30],
  [-9, 22, 95, 126], [21, 26, 113, 122], [33, 38, 126, 141],
  [-39, -26, 114, 154], [-47, -34, 166, 179],
];
/** A hex grid, about 160 miles apart: 100-mile circles overlap and miss nothing. */
function grid() {
  const step = 257 / 111;
  const out = [];
  for (const [s, n, w, e] of REGIONS) {
    for (let lat = s, row = 0; lat <= n; lat += step, row++) {
      const dLng = step / Math.cos((lat * Math.PI) / 180);
      for (let lng = w + (row % 2 ? dLng / 2 : 0); lng <= e; lng += dLng) out.push(`${lat.toFixed(2)},${lng.toFixed(2)}`);
    }
  }
  return out;
}

mkdirSync(DATA, { recursive: true });
const state = existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : {
  /** The next day to search, and how far through the grid that day's search is. */
  day: SEASON_START, point: 0,
  /** Points with nothing near them: point → date found empty. */
  empty: {},
  /** Found, not read yet: id → event. */
  pending: {},
  /** Ids found while searching the current day, so overlapping circles don't add one twice. */
  seen: [],
  coolUntil: 0,
};
if (Date.now() < state.coolUntil) { console.log(`Events: cooling off until ${new Date(state.coolUntil).toISOString()}.`); process.exit(0); }

const points = at ? [at] : grid().slice(0, testPoints || undefined);
const live = (p) => !state.empty[p] || Date.now() - Date.parse(state.empty[p]) > RECHECK;
/** A day can be searched once it's two days old: its events are over. */
const searchable = () => Date.parse(state.day) + 2 * DAY <= Date.now();

const { default: puppeteer } = await import('puppeteer-core');
const chrome = process.env.CHROME_PATH ?? [
  'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium-browser',
].find((p) => existsSync(p));
const browser = await puppeteer.launch({ executablePath: chrome, headless: true, args: ['--no-sandbox'], protocolTimeout: 90_000 });
const started = Date.now();
const outOfTime = () => Date.now() - started > BUDGET;
const read = {};
let blocked = false, searched = 0, errors = 0;

/** A page that believes it's midnight UTC on `day`, so the search lists that day's events. One per day searched. */
let searchPage = null, searchDay = null;
async function pageFor(day) {
  if (searchDay === day) return searchPage;
  await searchPage?.close();
  searchPage = await browser.newPage();
  await searchPage.setViewport({ width: 1280, height: 900 });
  await searchPage.evaluateOnNewDocument((target) => {
    const R = Date, shift = target - R.now();
    class D extends R { constructor(...a) { super(...(a.length ? a : [R.now() + shift])); } static now() { return R.now() + shift; } }
    window.Date = D;
  }, Date.parse(`${day}T00:00:00Z`));
  searchDay = day;
  return searchPage;
}
let readPage = await browser.newPage();
await readPage.setViewport({ width: 1280, height: 900 });
/** After a page hangs: fresh pages, so one bad page doesn't stop the run. */
async function freshPages() {
  await searchPage?.close().catch(() => {}); searchPage = null; searchDay = null;
  await readPage.close().catch(() => {});
  readPage = await browser.newPage();
  await readPage.setViewport({ width: 1280, height: 900 });
}

/** A block, a rate limit or a challenge page: stop for a while. */
function refused(res) {
  const status = res?.status() ?? 0;
  return status === 403 || status === 429 || status === 503;
}

/** Search one point for the current day: events that start that day (UTC). */
async function searchPoint(p) {
  const page = await pageFor(state.day);
  const [lat, lng] = p.split(',');
  const listed = [];
  let answered = false;
  const take = async (r) => {
    if (!r.url().includes('operationName=CompeteTournamentSearch')) return;
    answered = true;
    if (refused(r)) { blocked = true; return; }
    try { listed.push(...((await r.json())?.data?.competeTournamentSearch?.edges ?? [])); } catch { /* not JSON */ }
  };
  page.on('response', take);
  const res = await page.goto(`${SITE}?lat=${lat}&lng=${lng}&distance=${RADIUS_M}`, { waitUntil: 'networkidle2', timeout: 60_000 }).catch(() => null);
  if (refused(res)) blocked = true;
  await sleep(1500);
  const end = new Date(Date.parse(state.day) + DAY).toISOString();
  // Scroll the list, like someone reading it, until it passes the end of the day.
  for (let k = 0, before = -1; k < 40 && listed.length !== before && !listed.some(({ node }) => (node?.tournament?.startsAt ?? '') >= end); k++) {
    before = listed.length;
    await page.evaluate(() => { for (const el of document.querySelectorAll('main *')) if (el.scrollHeight > el.clientHeight + 50 && /auto|scroll/.test(getComputedStyle(el).overflowY)) el.scrollTop = el.scrollHeight; });
    await sleep(2000 + Math.random() * 1500);
  }
  page.off('response', take);
  if (!answered || blocked) return false;
  // Nothing listed from this day on, anywhere within 100 miles: no stores near this point.
  if (!listed.length) { state.empty[p] = iso(Date.now()); return true; }
  delete state.empty[p];
  const seen = new Set(state.seen);
  for (const { node } of listed) {
    const t = node?.tournament;
    if (!t?.id || seen.has(t.id) || !(t.startsAt >= state.day && t.startsAt < end)) continue;
    const where = t.tournamentLocation ?? {};
    state.pending[t.id] = {
      name: t.name, startsAt: t.startsAt, type: t.config?.tournamentType ?? null, format: t.config?.format ?? null,
      store: node.organizer?.name ?? null, storeId: node.organizer?.id ?? null, area: where.adminArea1 ?? null,
      country: (where.formattedAddress ?? '').split(', ').at(-1) || null,
    };
    seen.add(t.id);
  }
  state.seen = [...seen];
  console.log(`  ${state.day} ${p}: ${listed.length} listed, ${Object.keys(state.pending).length} queued.`);
  return true;
}

/** In the page: the matches of the round on screen. [name, games, won] for each side; BYE shows as a name. */
const tables = (page) => page.evaluate(() => {
  const out = [];
  for (const w of document.querySelectorAll('[role=tabpanel] [data-winner]')) {
    const side = w.parentElement, block = side.parentElement;
    if (block.firstElementChild?.nextElementSibling !== side) continue;
    const sides = [...block.children].filter((x) => x.querySelector(':scope > [data-winner]'));
    if (sides.length !== 2) continue;
    out.push(sides.map((s) => [s.querySelector('p')?.textContent.trim() ?? '', s.querySelector(':scope > [data-winner]').textContent.trim(), s.querySelector(':scope > [data-winner]').getAttribute('data-winner') === 'true']));
  }
  return out;
});

/** Read one finished event: every round, then the standings. */
async function readEvent(id, e) {
  const page = readPage;
  const res = await page.goto(`${SITE}/${id}`, { waitUntil: 'networkidle2', timeout: 60_000 }).catch(() => null);
  if (refused(res)) { blocked = true; return; }
  await beat();
  const matches = [];
  const picker = await page.$('[role=tabpanel] [role=combobox]');
  if (picker) {
    await picker.click(); await sleep(700);
    const rounds = await page.$$eval('[role=option]', (os) => os.map((o) => o.textContent.trim()));
    await page.keyboard.press('Escape');
    for (let r = 0; r < rounds.length; r++) {
      await (await page.$('[role=tabpanel] [role=combobox]'))?.click(); await sleep(600);
      const opts = await page.$$('[role=option]');
      if (!opts[r]) break;
      await opts[r].click(); await beat();
      // [round, player 1, player 2, games 1, games 2, winner: 1, 2, or 0 for a draw]
      for (const [[n1, g1, w1], [n2, g2, w2]] of await tables(page)) {
        if (!n1 || !n2 || /^BYE$/i.test(n1) || /^BYE$/i.test(n2)) continue;
        matches.push([rounds[r], n1, n2, Number(g1) || 0, Number(g2) || 0, w1 && !w2 ? 1 : w2 && !w1 ? 2 : 0]);
      }
    }
  }
  let standings = [];
  const tab = await page.evaluate(() => {
    const t = [...document.querySelectorAll('[role=tab]')].find((x) => x.textContent.trim() === 'Standings');
    if (!t) return false;
    t.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); t.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); t.click();
    return true;
  });
  if (tab) {
    await sleep(2500);
    standings = await page.evaluate(() => {
      const out = [];
      for (const rec of document.querySelectorAll('main *')) {
        if (rec.children.length || !/^\d+\s*-\s*\d+\s*-\s*\d+$/.test(rec.textContent.trim())) continue;
        let row = rec.parentElement;
        while (row && !/PTS/i.test(row.textContent)) row = row.parentElement;
        if (!row) continue;
        const leaves = [...row.querySelectorAll('*')].filter((x) => !x.children.length).map((x) => x.textContent.trim()).filter(Boolean);
        const at = leaves.indexOf(rec.textContent.trim());
        const rank = Number(leaves[at - 2]), name = leaves[at - 1];
        const [w, l, d] = rec.textContent.split('-').map((n) => Number(n.trim()));
        if (name && Number.isFinite(rank)) out.push([rank, name, w, l, d]);
      }
      return out;
    });
  }
  // An event with nothing to show was cancelled or never reported: kept out of the files.
  const { tries, ...info } = e;
  if (matches.length || standings.length) read[id] = { ...info, matches, standings };
  delete state.pending[id];
}

try {
  while (!outOfTime() && !blocked) {
    const queued = Object.keys(state.pending).length;
    if (searchable() && queued < QUEUE) {
      // Next point for the current day; at the end of the grid, move to the next day.
      while (state.point < points.length && !live(points[state.point])) state.point++;
      if (state.point >= points.length) {
        state.day = iso(Date.parse(state.day) + DAY); state.point = 0; state.seen = [];
        console.log(`Searched ${iso(Date.parse(state.day) - DAY)}; now ${state.day}.`);
        continue;
      }
      try { if (await searchPoint(points[state.point])) state.point++; }
      catch (err) { console.log(`  Search ${points[state.point]} failed: ${why(err)}`); if (++errors > 5) break; await freshPages(); }
      searched++;
    } else if (queued) {
      const [id, e] = Object.entries(state.pending).sort((a, b) => a[1].startsAt.localeCompare(b[1].startsAt))[0];
      try { await readEvent(id, e); }
      catch (err) {
        console.log(`  Reading ${id} failed: ${why(err)}`);
        // Twice and it's dropped, so one broken page can't block the queue.
        if (e.tries) delete state.pending[id]; else e.tries = 1;
        if (++errors > 5) break; await freshPages();
      }
    } else break;
    await pause();
  }
} catch (err) {
  console.log(`Events: stopped on an error: ${why(err)}`);
} finally {
  await browser.close().catch(() => {});
}

if (blocked) { state.coolUntil = Date.now() + COOL; console.log('Events: the site refused us. Cooling off for six hours.'); }
const ids = Object.keys(read);
if (ids.length) {
  const day = iso(Date.now());
  const dir = resolve(DATA, day);
  mkdirSync(dir, { recursive: true });
  writeFileSync(resolve(dir, `${new Date().toISOString().slice(11, 19).replace(/:/g, '')}.json.gz`), gzipSync(JSON.stringify({ read: new Date().toISOString(), events: read })));
}
writeFileSync(STATE, `${JSON.stringify(state)}\n`);
console.log(`Events: searched ${searched} points (day ${state.day}, point ${state.point}/${points.length}), read ${ids.length} events, ${Object.keys(state.pending).length} queued, ${Object.keys(state.empty).length} empty points.`);
