// Sestaví „vizuální index“ všech karet z TCGdex: pro každou kartu stáhne obrázek,
// spočítá jeho otisk (embedding) modelem DINOv2 a uloží do site/index/.
// Běží v GitHub Actions (viz .github/workflows/deploy.yml). Je inkrementální –
// už spočítané karty přeskočí.
//
// Výstup:
//   index/info.json  – { model, dtype, dim, count, built }
//   index/cards.json – [[id, jméno, číslo, setId, cesta obrázku], ...]   (pořadí = řádky v emb.bin)
//   index/emb.bin    – Int8Array count × dim (L2-normalizované vektory × 127)

import fs from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { pipeline, RawImage, env } from '@huggingface/transformers';
import { MODEL_ID, MODEL_DTYPE, EMBED_SIZE, toVector, quantize } from '../js/embed-core.js';

const OUT = process.argv[2] || 'index';
const API = process.env.TCGDEX_API || 'https://api.tcgdex.net/v2/en';
const LIMIT = parseInt(process.env.INDEX_LIMIT || '0', 10); // pro testování
const MOCK = process.env.MOCK_EMBED === '1';                // test bez modelu

env.cacheDir = process.env.HF_CACHE || path.resolve('.hf-cache');

async function getJSON(url, tries = 4) {
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(url);
      if (!r.ok) throw new Error(`${r.status} ${url}`);
      return await r.json();
    } catch (e) {
      if (i >= tries) throw e;
      await new Promise(res => setTimeout(res, 1000 * (i + 1)));
    }
  }
}

async function getBuffer(url, tries = 3) {
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(url);
      if (r.status === 404) return null;
      if (!r.ok) throw new Error(`${r.status} ${url}`);
      return Buffer.from(await r.arrayBuffer());
    } catch (e) {
      if (i >= tries) return null;
      await new Promise(res => setTimeout(res, 800 * (i + 1)));
    }
  }
}

async function loadExisting() {
  try {
    const info = JSON.parse(await fs.readFile(path.join(OUT, 'info.json'), 'utf8'));
    if (info.model !== MODEL_ID || info.dtype !== MODEL_DTYPE || info.dim !== EMBED_SIZE) {
      console.log('Index byl z jiného modelu – stavím znovu.');
      return new Map();
    }
    const cards = JSON.parse(await fs.readFile(path.join(OUT, 'cards.json'), 'utf8'));
    const emb = new Int8Array((await fs.readFile(path.join(OUT, 'emb.bin'))).buffer.slice(0));
    const map = new Map();
    cards.forEach((c, i) => map.set(c[0], { meta: c, vec: emb.slice(i * EMBED_SIZE, (i + 1) * EMBED_SIZE) }));
    console.log(`Načten existující index: ${map.size} karet`);
    return map;
  } catch {
    console.log('Existující index nenalezen – stavím od nuly.');
    return new Map();
  }
}

async function save(map, order) {
  await fs.mkdir(OUT, { recursive: true });
  const ids = order.filter(id => map.has(id));
  const emb = new Int8Array(ids.length * EMBED_SIZE);
  const cards = ids.map((id, i) => { const e = map.get(id); emb.set(e.vec, i * EMBED_SIZE); return e.meta; });
  await fs.writeFile(path.join(OUT, 'emb.bin'), Buffer.from(emb.buffer));
  await fs.writeFile(path.join(OUT, 'cards.json'), JSON.stringify(cards));
  await fs.writeFile(path.join(OUT, 'info.json'), JSON.stringify({
    model: MODEL_ID, dtype: MODEL_DTYPE, dim: EMBED_SIZE, count: ids.length, built: new Date().toISOString(),
  }));
  console.log(`Uloženo ${ids.length} karet (${(emb.length / 1e6).toFixed(1)} MB)`);
}

async function main() {
  const existing = await loadExisting();
  console.log('Stahuji seznam karet…');
  let all = (await getJSON(`${API}/cards`)).filter(c => c.image);
  if (LIMIT) all = all.slice(0, LIMIT);
  const order = all.map(c => c.id);
  const IMG = 'https://assets.tcgdex.net/';
  const meta = (c) => [c.id, c.name, c.localId, c.id.slice(0, c.id.lastIndexOf('-')),
    c.image.startsWith(IMG) ? c.image.slice(IMG.length) : c.image];
  // aktualizovat jména/čísla i u hotových karet
  all.forEach(c => { const e = existing.get(c.id); if (e) e.meta = meta(c); });
  const todo = all.filter(c => !existing.has(c.id));
  console.log(`Karet celkem: ${all.length}, nových ke zpracování: ${todo.length}`);
  if (!todo.length) { await save(existing, order); return; }

  let extractor = null;
  if (!MOCK) {
    console.log(`Načítám model ${MODEL_ID} (${MODEL_DTYPE})…`);
    extractor = await pipeline('image-feature-extraction', MODEL_ID, { dtype: MODEL_DTYPE });
  }

  // Stahování obrázků paralelně, výpočet postupně.
  const queue = [...todo];
  const ready = [];
  let downloading = 0, done = 0, failed = 0;
  const t0 = Date.now();
  const fetchNext = async () => {
    while (queue.length) {
      if (ready.length > 64) { await new Promise(r => setTimeout(r, 50)); continue; }
      const c = queue.shift();
      downloading++;
      const buf = await getBuffer(`${c.image}/low.webp`);
      downloading--;
      ready.push({ c, buf });
    }
  };
  const fetchers = Array.from({ length: 12 }, fetchNext);

  while (queue.length || ready.length || downloading) {
    const item = ready.shift();
    if (!item) { await new Promise(r => setTimeout(r, 20)); continue; }
    const { c, buf } = item;
    try {
      if (!buf) throw new Error('bez obrázku');
      const { data, info } = await sharp(buf).removeAlpha().resize(256, 256, { fit: 'fill' }).raw()
        .toBuffer({ resolveWithObject: true });
      let vec;
      if (MOCK) {
        vec = new Float32Array(EMBED_SIZE).map((_, i) => data[(i * 97) % data.length] - 128);
      } else {
        const out = await extractor(new RawImage(new Uint8ClampedArray(data), info.width, info.height, 3));
        vec = toVector(out);
      }
      existing.set(c.id, { meta: meta(c), vec: quantize(vec) });
    } catch (e) {
      failed++;
    }
    done++;
    if (done % 250 === 0) {
      const rate = done / ((Date.now() - t0) / 1000);
      console.log(`${done}/${todo.length} (${rate.toFixed(1)}/s, chyb ${failed}), zbývá ~${Math.round((todo.length - done) / rate / 60)} min`);
    }
    if (done % 3000 === 0) await save(existing, order);
  }
  await Promise.all(fetchers);
  console.log(`Hotovo: ${done - failed} nových, ${failed} se nepodařilo.`);
  await save(existing, order);
}

main().catch(e => { console.error(e); process.exit(1); });
