// The site's tournament pages (#events): the newest big events since the ban list, as site/events.json. Run by .github/workflows/sync.yml after report.mjs, players.mjs and decks.mjs.
// Placings and Legends come from the saved zero.gg report, lists from site/tournament-decks.json (TopDeck.gg and Riot's posts). It asks no site for anything.
// meta/event-names.json gives an event a shorter name and a country. "top" there holds the top 10's Legends for an event the weekly report hasn't reached yet.
// Big means 500+ players, or a championship or Regional of any size. Side events are left out (Hiro, 2026-12-26).
// Usage: node meta/event-pages.mjs cards.json

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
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

// The pulse: a short note for each big event the first time it shows up, newest first, for scripts and videos to start from.
// Saved in meta/pulse.json and published as site/whats-new.md. A note is rewritten while its event's results still change.
const PULSE = resolve(here, 'pulse.json');
const saved = existsSync(PULSE) ? read(PULSE) : [];
const ordered = [...events].sort((a, b) => b.date.localeCompare(a.date) || b.players - a.players);
const countOf = (e) => {
  const counts = new Map();
  for (const r of e.rows.filter((x) => x.rank <= 8)) counts.set(r.legend, (counts.get(r.legend) ?? 0) + 1);
  return counts;
};
/** "Nasus 2, Vex": most first. */
const said = (counts) => [...counts].sort((a, b) => b[1] - a[1]).map(([name, n]) => (n > 1 ? `${name} ${n}` : name)).join(', ');
/** Only an event whose whole top 8 is known can be compared. */
const hasTop8 = (e) => e.rows.filter((r) => r.rank <= 8).length >= 8;

function noteOn(e, before) {
  const won = e.rows[0];
  const lines = [`${won.player} won with ${won.legend}${won.record ? ` at ${won.record}` : ''}, ${e.players.toLocaleString('en-US')} players.`];
  if (hasTop8(e)) {
    lines.push(`Top 8: ${said(countOf(e))}.`);
    if (before) {
      const now = countOf(e), then = countOf(before);
      const fresh = [...now.keys()].filter((l) => !then.has(l)), gone = [...then.keys()].filter((l) => !now.has(l));
      lines.push(`Since ${before.name}: ${[fresh.length && `new in the top 8 are ${fresh.join(', ')}`, gone.length && `${gone.join(', ')} dropped out`].filter(Boolean).join('; ') || 'the same Legends made the top 8'}.`);
    }
  } else lines.push('The rest of the top 8 isn\'t in our data.');
  const lists = e.rows.filter((r) => r.deck).length;
  lines.push(lists ? `${lists} deck lists on the site.` : 'No deck lists yet.');
  return lines;
}

const today = new Date().toISOString().slice(0, 10);
const notes = ordered.map((e, i) => ({
  id: e.id, name: e.name, country: e.country, date: e.date, found: saved.find((n) => n.id === e.id)?.found ?? today,
  lines: noteOn(e, ordered.slice(i + 1).find(hasTop8)), sources: e.sources,
}));
const added = notes.filter((n) => !saved.some((s) => s.id === n.id));
const all = [...notes, ...saved.filter((s) => !notes.some((n) => n.id === s.id))].sort((a, b) => b.date.localeCompare(a.date));
writeFileSync(PULSE, `${JSON.stringify(all, null, 1)}\n`);
writeFileSync(site('whats-new.md'), `# What's new in Riftbound tournaments\nBig events only, newest first. Made by the riftddle-prices job.\n\n${all.map((n) => `## ${n.name}${n.country ? `, ${n.country}` : ''} (${n.date}, added ${n.found})\n${n.lines.map((l) => `- ${l}`).join('\n')}\n- Source: ${n.sources.map(([name, url]) => `[${name}](${url})`).join(', ')}`).join('\n\n')}\n`);
console.log(added.length ? `New: ${added.map((n) => n.name).join(', ')}.` : 'No new big events.');
