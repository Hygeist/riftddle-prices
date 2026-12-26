// Publishes the newest day in price-history.jsonl as site/prices.json, which riftddle.com lays over its shipped card list.
// Runs after snapshot.mjs, and works from the saved history, so a day TCGCSV is down still republishes the last good prices.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = process.argv[2] ? resolve(process.argv[2]) : join(here, '../site/prices.json');

const { updated, prices } = JSON.parse(readFileSync(join(here, 'price-history.jsonl'), 'utf8').trimEnd().split('\n').at(-1));
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify({ updated, prices }));
console.log(`${Object.keys(prices).length} prices from ${updated} published.`);
