// The global ladder, from every event events.mjs has read (data/events/<day>/*.json.gz). No browser; sync.yml runs it on every run.
// Elo for everyone from every match, oldest first (start 1500, K 32), with peak, record, streaks, biggest upset, nemesis and recent events.
// Players go by name: Riot's event pages show no player ids.
// Writes site/ladder/top.json (the ranking) and site/ladder/p/<0-63>.json (every player, split by a hash of the name, for Recall and player pages),
// plus site/asia-players.json, the older file Recall read before the ladder (Indonesian players only).

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const here = dirname(fileURLToPath(import.meta.url));
const DATA = process.env.EVENTS_DIR ? resolve(process.env.EVENTS_DIR) : resolve(here, '../data/events');
const OUT = process.env.LADDER_OUT ? resolve(process.env.LADDER_OUT) : resolve(here, '../site/ladder');
const START = 1500, K = 32;
/** The ranking lists players with this many matches or more. */
const RANKED_AT = 10;
const TOP = 500;
const SHARDS = 64;
/** Countries EloShowdown doesn't read: Recall adds these to a linked player's EloShowdown numbers. Elsewhere it would count matches twice. */
const ES_MISSES = ['Indonesia'];

/** Which file a player is in: the same hash Recall uses (djb2 of the lower-case name). */
export function shard(name) {
  let h = 5381;
  for (const ch of name.trim().toLowerCase()) h = ((h * 33) ^ ch.codePointAt(0)) >>> 0;
  return h % SHARDS;
}

const events = [];
if (existsSync(DATA)) {
  for (const day of readdirSync(DATA).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort()) {
    for (const f of readdirSync(resolve(DATA, day)).filter((f) => f.endsWith('.json.gz')).sort()) {
      const batch = JSON.parse(gunzipSync(readFileSync(resolve(DATA, day, f))).toString('utf8'));
      for (const [id, e] of Object.entries(batch.events)) events.push({ id, ...e });
    }
  }
}
const byId = new Map(events.map((e) => [e.id, e]));
const done = [...byId.values()].sort((a, b) => a.startsAt.localeCompare(b.startsAt));

const players = new Map();
const get = (name, e) => {
  const key = name.trim().toLowerCase();
  let p = players.get(key);
  if (!p) players.set(key, p = { name: name.trim(), countries: {}, elo: START, peak: START, peakDate: null, wins: 0, losses: 0, draws: 0, events: 0, firsts: 0,
    streak: 0, best: 0, giant: null, foes: new Map(), recent: [], miss: [0, 0, 0, 0], first: null, last: null });
  return p;
};
let matchCount = 0;
for (const e of done) {
  const date = e.startsAt.slice(0, 10), missed = ES_MISSES.includes(e.country);
  const inEvent = new Map();
  for (const [, n1, n2, , , won] of e.matches ?? []) {
    const a = get(n1, e), b = get(n2, e);
    const ea = 1 / (1 + 10 ** ((b.elo - a.elo) / 400)), sa = won === 1 ? 1 : won === 2 ? 0 : 0.5;
    const da = Math.round(K * (sa - ea));
    matchCount++;
    for (const [p, o, s] of [[a, b, sa], [b, a, 1 - sa]]) {
      const rec = inEvent.get(p) ?? [0, 0, 0]; inEvent.set(p, rec);
      const foe = p.foes.get(o.name) ?? [0, 0]; p.foes.set(o.name, foe);
      if (s === 1) { p.wins++; rec[0]++; foe[0]++; p.streak++; p.best = Math.max(p.best, p.streak); if (o.elo - p.elo > (p.giant?.gap ?? 0)) p.giant = { opponent: o.name, theirElo: o.elo, yourElo: p.elo, gap: o.elo - p.elo, date }; }
      else if (s === 0) { p.losses++; rec[1]++; foe[1]++; p.streak = 0; } else { p.draws++; rec[2]++; }
      if (missed) p.miss[s === 1 ? 0 : s === 0 ? 1 : 2]++;
    }
    a.elo += da; b.elo -= da;
    for (const p of [a, b]) if (p.elo > p.peak) { p.peak = p.elo; p.peakDate = date; }
  }
  const ranks = new Map((e.standings ?? []).map(([rank, name]) => [name.trim().toLowerCase(), rank]));
  const field = Math.max(e.standings?.length ?? 0, inEvent.size);
  for (const name of new Set([...(e.standings ?? []).map(([, n]) => n), ...[...inEvent.keys()].map((p) => p.name)])) {
    const p = get(name, e), rank = ranks.get(name.trim().toLowerCase()) ?? null, rec = inEvent.get(p) ?? [0, 0, 0];
    p.events++; if (rank === 1) p.firsts++;
    if (missed) p.miss[3]++;
    if (e.country) p.countries[e.country] = (p.countries[e.country] ?? 0) + 1;
    p.first ??= date; p.last = date;
    // [date, event, store, rank, players, wins, losses, draws, Elo after]
    p.recent.push([date, e.name, e.store, rank, field, ...rec, p.elo]);
    if (p.recent.length > 12) p.recent.shift();
  }
}

const country = (p) => Object.entries(p.countries).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
const full = (p) => {
  const nemesis = [...p.foes].filter(([, [w, l]]) => l > w && l >= 2).sort((a, b) => b[1][1] - a[1][1])[0];
  return {
    name: p.name, country: country(p), elo: p.elo, peak: p.peak, peakDate: p.peakDate, wins: p.wins, losses: p.losses, draws: p.draws,
    events: p.events, firsts: p.firsts, bestStreak: p.best, first: p.first, last: p.last,
    giant: p.giant && { opponent: p.giant.opponent, theirElo: p.giant.theirElo, yourElo: p.giant.yourElo, date: p.giant.date },
    nemesis: nemesis ? { name: nemesis[0], wins: nemesis[1][0], losses: nemesis[1][1] } : null,
    recent: p.recent.slice().reverse(), esMissed: p.miss,
  };
};
const all = [...players.values()];
const updated = new Date().toISOString().slice(0, 10);
const countries = {};
for (const e of done) if (e.country) countries[e.country] = (countries[e.country] ?? 0) + 1;

mkdirSync(resolve(OUT, 'p'), { recursive: true });
const ranked = all.filter((p) => p.wins + p.losses + p.draws >= RANKED_AT).sort((a, b) => b.elo - a.elo);
writeFileSync(resolve(OUT, 'top.json'), JSON.stringify({
  updated, source: 'playriftbound.com', events: done.length, matches: matchCount, players: all.length, from: done[0]?.startsAt.slice(0, 10) ?? null,
  to: done.at(-1)?.startsAt.slice(0, 10) ?? null, countries, rankedAt: RANKED_AT,
  // [rank, name, country, Elo, peak, wins, losses, draws, events, event wins]
  top: ranked.slice(0, TOP).map((p, i) => [i + 1, p.name, country(p), p.elo, p.peak, p.wins, p.losses, p.draws, p.events, p.firsts]),
}));
const shards = Array.from({ length: SHARDS }, () => ({}));
const rankOf = new Map(ranked.map((p, i) => [p, i + 1]));
for (const p of all) shards[shard(p.name)][p.name.toLowerCase()] = { ...full(p), rank: rankOf.get(p) ?? null };
shards.forEach((s, i) => writeFileSync(resolve(OUT, 'p', `${i}.json`), JSON.stringify(s)));
// The older file, for the Recall that's live until it's redeployed.
writeFileSync(resolve(OUT, '../asia-players.json'), JSON.stringify({
  updated, source: 'playriftbound.com store events', events: done.length, from: done[0]?.startsAt.slice(0, 10) ?? null, esMisses: ES_MISSES,
  players: all.filter((p) => p.miss[3]).map((p) => { const f = full(p); return { name: f.name, country: f.country, elo: f.elo, peak: f.peak, peakDate: f.peakDate, wins: f.wins, losses: f.losses, draws: f.draws, events: f.events, firsts: f.firsts, bestStreak: f.bestStreak, giant: f.giant, last: f.last, esMissed: f.esMissed }; }),
}));
console.log(`Ladder: ${done.length} events, ${matchCount} matches, ${all.length} players, ${ranked.length} ranked.`);
