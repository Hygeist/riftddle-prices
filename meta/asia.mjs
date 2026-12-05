// Store events across Asia-Pacific from Riot's own event site, playriftbound.com: every match, so we can keep our own Elo ladder.
// EloShowdown doesn't read Indonesia, so Indonesian players looked like 2-1 in Recall.
// Forward only: the public search lists today's and upcoming events, so each day this saves what's listed, then reads each event once it's over:
// every round's pairings with game scores, and the final standings. It opens the real pages in a browser, one at a time at a person's pace,
// and lets the site's own code fetch the data. Run daily by .github/workflows/events.yml, which keeps meta/asia.json in the repo.
// `node meta/asia.mjs --write-only` (sync.yml, every run) only turns meta/asia.json into site/asia-players.json, with no browser.
// Needs puppeteer-core and Chrome: CHROME_PATH, or Chrome where Windows and Ubuntu put it.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const SAVED = resolve(here, 'asia.json');
const OUT = resolve(here, '../site/asia-players.json');
const SITE = 'https://playriftbound.com/en-US/events';
/** Search centres by country. The site's search covers 20 miles round each (Jakarta's takes in Tangerang, Bekasi and Depok). Add a city to cover it. */
const CITIES = {
  Indonesia: [['Jakarta', -6.2, 106.82], ['Bogor', -6.6, 106.8], ['Bandung', -6.91, 107.61], ['Semarang', -6.97, 110.42], ['Yogyakarta', -7.8, 110.36],
    ['Surakarta', -7.57, 110.82], ['Surabaya', -7.25, 112.75], ['Malang', -7.98, 112.63], ['Denpasar', -8.65, 115.22], ['Medan', 3.6, 98.67],
    ['Palembang', -2.99, 104.76], ['Pekanbaru', 0.51, 101.45], ['Batam', 1.13, 104.05], ['Pontianak', -0.03, 109.33], ['Balikpapan', -1.24, 116.85],
    ['Makassar', -5.15, 119.43], ['Manado', 1.47, 124.84]],
  Singapore: [['Singapore', 1.35, 103.82]],
  Malaysia: [['Kuala Lumpur', 3.14, 101.69], ['Penang', 5.41, 100.33], ['Johor Bahru', 1.49, 103.74], ['Kota Kinabalu', 5.98, 116.07], ['Kuching', 1.55, 110.36]],
  Philippines: [['Manila', 14.6, 120.98], ['Cebu', 10.32, 123.89], ['Davao', 7.07, 125.61]],
  Thailand: [['Bangkok', 13.75, 100.5], ['Chiang Mai', 18.79, 98.98]],
  Vietnam: [['Ho Chi Minh City', 10.78, 106.7], ['Hanoi', 21.03, 105.85]],
  Taiwan: [['Taipei', 25.03, 121.56], ['Taichung', 24.15, 120.67], ['Kaohsiung', 22.63, 120.3]],
  'Hong Kong': [['Hong Kong', 22.32, 114.17]],
  Australia: [['Sydney', -33.87, 151.21], ['Melbourne', -37.81, 144.96], ['Brisbane', -27.47, 153.03], ['Perth', -31.95, 115.86], ['Adelaide', -34.93, 138.6]],
  'New Zealand': [['Auckland', -36.85, 174.76], ['Wellington', -41.29, 174.78], ['Christchurch', -43.53, 172.64]],
};
/** Countries EloShowdown doesn't read: Recall adds these to a linked player's EloShowdown numbers. Elsewhere it would count matches twice. */
const ES_MISSES = ['Indonesia'];
/** Events are read a day after the start, when even a long event is over. */
const READ_AFTER = 86_400_000;
/** Give up on an event that still shows nothing a week on (cancelled, or never reported). */
const GIVE_UP = 7 * 86_400_000;
/** Stop for the day after this long (BUDGET_MIN); the rest waits for tomorrow. */
const BUDGET = Number(process.env.BUDGET_MIN ?? 150) * 60_000;
/** Elo: everyone starts at 1500, K 32. */
const START = 1500, K = 32;
const started = Date.now();
const today = new Date().toISOString().slice(0, 10);
const force = process.argv.includes('--force');
/** --only=Jakarta,Singapore limits the search, for a test run. */
const only = process.argv.find((a) => a.startsWith('--only='))?.slice(7).split(',');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** A person's pace: 6 to 10 seconds between pages, 1.5 to 2.5 between clicks on a page. */
const pause = () => sleep(6000 + Math.random() * 4000);
const beat = () => sleep(1500 + Math.random() * 1000);

const saved = existsSync(SAVED) ? JSON.parse(readFileSync(SAVED, 'utf8')) : { lastRun: null, events: {} };
if (process.argv.includes('--write-only') || (saved.lastRun === today && !force)) {
  const t = writePlayers();
  console.log(`Store events: wrote ${t.players} players from ${t.events} events.`);
  process.exit(0);
}

// Loaded only now, so --write-only needs no browser installed.
const { default: puppeteer } = await import('puppeteer-core');
const chrome = process.env.CHROME_PATH ?? [
  'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium-browser',
].find((p) => existsSync(p));
const browser = await puppeteer.launch({ executablePath: chrome, headless: true, args: ['--no-sandbox'] });
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 900 });
const outOfTime = () => Date.now() - started > BUDGET;
let found = 0, read = 0;

/** In the page: the matches of the round on screen. [name, games, won] for each side; BYE shows as a name. */
const tables = () => page.evaluate(() => {
  const out = [];
  for (const table of document.querySelectorAll('[role=tabpanel] [data-winner]')) {
    const side = table.parentElement, block = side.parentElement;
    if (block.firstElementChild?.nextElementSibling !== side) continue; // the second side of a table: read with the first
    const sides = [...block.children].filter((x) => x.querySelector(':scope > [data-winner]'));
    if (sides.length !== 2) continue;
    out.push(sides.map((s) => [s.querySelector('p')?.textContent.trim() ?? '', s.querySelector(':scope > [data-winner]').textContent.trim(), s.querySelector(':scope > [data-winner]').getAttribute('data-winner') === 'true']));
  }
  return out;
});
const clickTab = (name) => page.evaluate((n) => {
  const tab = [...document.querySelectorAll('[role=tab]')].find((t) => t.textContent.trim() === n);
  if (!tab) return false;
  tab.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
  tab.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  tab.click();
  return true;
}, name);

try {
  // 1. What's listed: the site's own search answers come back as JSON while the page loads and scrolls.
  for (const [country, cities] of Object.entries(CITIES)) for (const [city, lat, lng] of cities) {
    if (outOfTime()) break;
    if (only && !only.includes(city)) continue;
    const listed = [];
    const take = async (r) => {
      if (!r.url().includes('operationName=CompeteTournamentSearch')) return;
      try { listed.push(...((await r.json())?.data?.competeTournamentSearch?.edges ?? [])); } catch { /* not JSON */ }
    };
    page.on('response', take);
    await page.goto(`${SITE}?lat=${lat}&lng=${lng}`, { waitUntil: 'networkidle2', timeout: 60_000 }).catch(() => {});
    // Scroll for more, like someone reading the list, until nothing new turns up. The list scrolls inside its own panel.
    // Runs are daily, so three days ahead is enough: stop once the list passes that.
    const horizon = new Date(Date.now() + 3 * 86_400_000).toISOString();
    const far = () => listed.some(({ node }) => (node?.tournament?.startsAt ?? '') > horizon);
    for (let k = 0, before = -1; k < 30 && listed.length !== before && !far(); k++) {
      before = listed.length;
      await page.evaluate(() => {
        window.scrollTo(0, document.body.scrollHeight);
        for (const el of document.querySelectorAll('main *')) if (el.scrollHeight > el.clientHeight + 50 && /auto|scroll/.test(getComputedStyle(el).overflowY)) el.scrollTop = el.scrollHeight;
      });
      await sleep(2500 + Math.random() * 1500);
    }
    page.off('response', take);
    for (const { node } of listed) {
      const t = node?.tournament;
      if (!t?.id || saved.events[t.id]) continue;
      const where = t.tournamentLocation ?? {};
      const addr = (where.formattedAddress ?? '').split(', ').at(-1);
      saved.events[t.id] = {
        name: t.name, startsAt: t.startsAt, type: t.config?.tournamentType ?? null, store: node.organizer?.name ?? null,
        area: where.adminArea1 ?? null, country: Object.keys(CITIES).find((c) => addr?.includes(c)) ?? addr ?? country, status: 'pending',
      };
      found++;
    }
    console.log(`${city}: ${listed.length} listed`);
    await pause();
  }

  // 2. Finished events: every round's matches, then the final standings.
  const due = Object.entries(saved.events)
    .filter(([, e]) => e.status === 'pending' && Date.parse(e.startsAt) + READ_AFTER < Date.now())
    .sort((a, b) => a[1].startsAt.localeCompare(b[1].startsAt));
  for (const [id, e] of due) {
    if (outOfTime()) break;
    await page.goto(`${SITE}/${id}`, { waitUntil: 'networkidle2', timeout: 60_000 }).catch(() => {});
    await beat();
    // Rounds: open the round picker, pick each round in turn, read its tables.
    const matches = [];
    const picker = await page.$('[role=tabpanel] [role=combobox]');
    if (picker) {
      await picker.click(); await sleep(700);
      const rounds = (await page.$$eval('[role=option]', (os) => os.map((o) => o.textContent.trim())));
      await page.keyboard.press('Escape');
      for (let r = 0; r < rounds.length; r++) {
        await (await page.$('[role=tabpanel] [role=combobox]'))?.click(); await sleep(600);
        const opts = await page.$$('[role=option]');
        if (!opts[r]) break;
        await opts[r].click(); await beat();
        // [round, player 1, player 2, games 1, games 2, winner: 1, 2, or 0 for a draw]
        for (const [[n1, g1, w1], [n2, g2, w2]] of await tables()) {
          if (!n1 || !n2 || /^BYE$/i.test(n1) || /^BYE$/i.test(n2)) continue;
          matches.push([rounds[r], n1, n2, Number(g1) || 0, Number(g2) || 0, w1 && !w2 ? 1 : w2 && !w1 ? 2 : 0]);
        }
      }
    }
    // Standings: rank, name, "W - L - D". Leaf texts keep the name's real case.
    let standings = [];
    if (await clickTab('Standings')) {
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
    if (standings.length || matches.length) { e.standings = standings; e.matches = matches; e.players = standings.length; e.status = 'done'; read++; }
    else if (Date.parse(e.startsAt) + GIVE_UP < Date.now()) e.status = 'empty';
    console.log(`${e.name}: ${matches.length} matches, ${standings.length} players`);
    await pause();
  }
} finally {
  await browser.close();
}

saved.lastRun = today;
writeFileSync(SAVED, `${JSON.stringify(saved)}\n`);
const total = writePlayers();
console.log(`Store events: ${found} new listed, ${read} read, ${total.events} done in all, ${total.players} players.`);

/** Our own ladder from every match, oldest first: Elo, peak, record, streak, biggest upset. Players by name (the site shows no ids). */
function writePlayers() {
  const done = Object.values(saved.events).filter((e) => e.status === 'done').sort((a, b) => a.startsAt.localeCompare(b.startsAt));
  const players = new Map();
  const get = (name, e) => {
    const key = name.toLowerCase();
    let p = players.get(key);
    if (!p) players.set(key, p = { name, country: e.country, elo: START, peak: START, peakDate: null, wins: 0, losses: 0, draws: 0, events: 0, firsts: 0,
      streak: 0, best: 0, giant: null, last: '', miss: [0, 0, 0, 0], seen: new Set() });
    return p;
  };
  for (const e of done) {
    const date = e.startsAt.slice(0, 10), missed = ES_MISSES.includes(e.country);
    for (const [, n1, n2, , , won] of e.matches ?? []) {
      const a = get(n1, e), b = get(n2, e);
      const ea = 1 / (1 + 10 ** ((b.elo - a.elo) / 400)), sa = won === 1 ? 1 : won === 2 ? 0 : 0.5;
      const da = Math.round(K * (sa - ea));
      for (const [p, o, s, d] of [[a, b, sa, da], [b, a, 1 - sa, -da]]) {
        if (s === 1) { p.wins++; p.streak++; p.best = Math.max(p.best, p.streak); if (o.elo - p.elo > (p.giant?.gap ?? 0)) p.giant = { opponent: o.name, theirElo: o.elo, yourElo: p.elo, gap: o.elo - p.elo, date }; }
        else if (s === 0) { p.losses++; p.streak = 0; } else p.draws++;
        if (missed) p.miss[s === 1 ? 0 : s === 0 ? 1 : 2]++;
        p.pending = (p.pending ?? 0) + d;
      }
      for (const p of [a, b]) { p.elo += p.pending; p.pending = 0; if (p.elo > p.peak) { p.peak = p.elo; p.peakDate = date; } }
    }
    for (const [rank, name] of e.standings ?? []) {
      const p = get(name, e);
      if (!p.seen.has(e)) { p.seen.add(e); p.events++; if (missed) p.miss[3]++; }
      if (rank === 1) p.firsts++;
      if (date > p.last) p.last = date;
    }
  }
  const countries = {};
  for (const e of done) countries[e.country] = (countries[e.country] ?? 0) + 1;
  writeFileSync(OUT, JSON.stringify({
    updated: today, source: 'playriftbound.com store events', events: done.length, from: done[0]?.startsAt.slice(0, 10) ?? null, countries, esMisses: ES_MISSES,
    players: [...players.values()].filter((p) => p.events || p.wins + p.losses + p.draws).sort((a, b) => b.elo - a.elo).map((p) => ({
      name: p.name, country: p.country, elo: p.elo, peak: p.peak, peakDate: p.peakDate, wins: p.wins, losses: p.losses, draws: p.draws, events: p.events,
      firsts: p.firsts, bestStreak: p.best, giant: p.giant && { opponent: p.giant.opponent, theirElo: p.giant.theirElo, yourElo: p.giant.yourElo, date: p.giant.date },
      last: p.last, esMissed: p.miss,
    })),
  }));
  return { events: done.length, players: players.size };
}
