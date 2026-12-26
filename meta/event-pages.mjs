// The site's tournament pages (#events): the newest big events since the ban list, as site/events.json. Run by .github/workflows/sync.yml after report.mjs, players.mjs and decks.mjs.
// Placings and Legends come from the saved zero.gg report, lists from site/tournament-decks.json (TopDeck.gg and Riot's posts). It asks no site for anything.
// meta/event-names.json gives an event a shorter name and a country. "top" there holds the top 10's Legends for an event the weekly report hasn't reached yet.
// Big means 500+ players, or a championship or Regional of any size. Side events are left out (Hiro, 2026-12-26).
// Usage: node meta/event-pages.mjs cards.json

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bare } from './zero.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const read = (path) => JSON.parse(readFileSync(path, 'utf8'));
const site = (name) => resolve(here, '../site', name);

const champions = new Map();
for (const c of read(resolve(process.argv[2])).cards) {
  if (c.type !== 'Legend') continue;
  const [champion, title] = c.name.split(', ');
  if (title) champions.set(title, champion);
}
const championOf = (title) => (champions.get(bare(title)) ?? bare(title)).replace("Rek'sai", "Rek'Sai");

const BIG = 500;
const SHOWN = 10;
const isBig = (name, players) => !/side event/i.test(name) && (players >= BIG || /championship|regional/i.test(name));

const names = read(resolve(here, 'event-names.json'));
const report = read(resolve(here, 'report.json'));
const finishes = read(resolve(here, 'finishes.json'));
const since = report.set.cut ?? report.set.from;
const slugOf = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const same = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();

const reported = report.events.filter((e) => e.top?.length);
const early = finishes.events.filter((e) => names[e.id]?.top && !reported.some((r) => r.id === e.id))
  .map((e) => ({ ...e, top: names[e.id].top.map((legend, i) => ({ rank: e.rows[i][0], player: e.rows[i][2], legend, record: e.rows[i][3] })) }));
const events = [...reported, ...early].filter((e) => isBig(e.name, e.players) && e.date >= since).map((e) => ({
  id: e.id, name: names[e.id]?.name ?? e.name, country: names[e.id]?.country, date: e.date, players: e.players,
  sources: [['zero.gg', `https://zero.gg/riftbound/events/${e.id}/standings`]],
  rows: e.top.map((t) => ({ rank: t.rank, player: t.player.trim(), legend: championOf(t.legend), record: t.record })),
}));

// Lists, grouped by the page they came from. A group belongs to the event whose placings it matches best.
const groups = new Map();
for (const d of read(site('tournament-decks.json')).decks) {
  const at = /^(\d+)(?:st|nd|rd|th) of ([\d,]+)(?: at (.+) on (\w+ \d+), going ([\d-]+))?/.exec(d.note);
  if (!at) continue;
  const list = { rank: Number(at[1]), players: Number(at[2].replace(/,/g, '')), event: at[3], day: at[4], record: at[5] ?? /\d+-\d+-\d+/.exec(d.note)?.[0] ?? '', d };
  groups.set(d.source, [...(groups.get(d.source) ?? []), list]);
}
for (const [source, lists] of groups) {
  const hits = (e) => lists.filter((l) => e.rows.some((r) => r.rank === l.rank && same(r.player, l.d.author) && same(r.legend, l.d.legend))).length;
  let event = [...events].sort((a, b) => hits(b) - hits(a))[0];
  if (!event || !hits(event)) {
    const { event: name, day, players } = lists[0];
    if (!name || !isBig(name, players)) continue;
    // Notes give no year: a day later in the year than today was last year's.
    const now = new Date();
    const date = new Date(`${day} ${now.getUTCFullYear()} UTC`);
    if (date > now) date.setUTCFullYear(date.getUTCFullYear() - 1);
    const id = source.split('/').at(-1);
    event = { id, name: names[id]?.name ?? name, country: names[id]?.country ?? lists[0].d.country, date: date.toISOString().slice(0, 10), players, sources: [], rows: [] };
    events.push(event);
  }
  event.sources.push([lists[0].d.sourceName, source]);
  event.country ??= lists[0].d.country;
  for (const l of lists) {
    const row = event.rows.find((r) => r.rank === l.rank && same(r.legend, l.d.legend));
    if (row) row.deck = l.d.slug;
    else if (!event.rows.some((r) => r.rank === l.rank)) event.rows.push({ rank: l.rank, player: l.d.author, legend: l.d.legend, record: l.record, deck: l.d.slug });
  }
}

// China plays on its own platform, so those results are added by hand from the game's official China account.
events.push(...read(resolve(here, 'event-extra.json')).filter((e) => e.date >= since));

const taken = new Set();
for (const e of events.sort((a, b) => b.date.localeCompare(a.date) || b.players - a.players)) {
  const slug = slugOf(e.name) || String(e.id);
  e.id = taken.has(slug) ? `${slug}-${e.date}` : slug;
  taken.add(e.id);
  e.rows.sort((a, b) => a.rank - b.rank);
}
if (!events.length) throw new Error('No events, so the site keeps its own copy');
const shown = events.slice(0, SHOWN);
writeFileSync(site('events.json'), JSON.stringify(shown));
console.log(`Tournament pages: ${shown.map((e) => `${e.name} (${e.rows.filter((r) => r.deck).length} lists)`).join('; ')}.`);
