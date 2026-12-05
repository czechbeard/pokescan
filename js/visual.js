// Rozpoznání karty podle vzhledu (ilustrace). V telefonu běží model DINOv2,
// který z fotky spočítá „otisk“. Ten se porovná s předpočítanými otisky všech
// karet (soubor index/emb.bin, staví ho GitHub Actions).
import { MODEL_ID, MODEL_DTYPE, EMBED_SIZE, INPUT_SIZE, toVector } from './embed-core.js';

const TRANSFORMERS_URL = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/dist/transformers.min.js';

let indexPromise = null;
let modelPromise = null;
let T = null; // modul transformers.js

/* ---------- Index ---------- */
export function loadIndex() {
  if (!indexPromise) {
    indexPromise = (async () => {
      const infoRes = await fetch('./index/info.json', { cache: 'no-cache' });
      if (!infoRes.ok) return null; // index ještě není postavený
      const info = await infoRes.json();
      if (info.model !== MODEL_ID || info.dim !== EMBED_SIZE) return null;
      const v = encodeURIComponent(info.built);
      const [cards, buf] = await Promise.all([
        fetch(`./index/cards.json?v=${v}`).then(r => r.json()),
        fetch(`./index/emb.bin?v=${v}`).then(r => r.arrayBuffer()),
      ]);
      const emb = new Int8Array(buf);
      const n = cards.length;
      const norms = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        let s = 0;
        const o = i * EMBED_SIZE;
        for (let j = 0; j < EMBED_SIZE; j++) s += emb[o + j] * emb[o + j];
        norms[i] = Math.sqrt(s) || 1;
      }
      const pos = new Map(cards.map((c, i) => [c[0], i]));
      return { info, cards, emb, norms, pos };
    })().catch(e => { indexPromise = null; throw e; });
  }
  return indexPromise;
}

/* ---------- Model ---------- */
export function loadModel(onProgress = () => {}) {
  if (!modelPromise) {
    modelPromise = (async () => {
      T = await import(TRANSFORMERS_URL);
      T.env.allowLocalModels = false;
      const files = {};
      return T.pipeline('image-feature-extraction', MODEL_ID, {
        dtype: MODEL_DTYPE,
        device: 'wasm',
        progress_callback: (p) => {
          if (p.status === 'progress' && p.total) {
            files[p.file] = [p.loaded, p.total];
            const [l, t] = Object.values(files).reduce((a, [x, y]) => [a[0] + x, a[1] + y], [0, 0]);
            onProgress(Math.round((l / t) * 100));
          }
        },
      });
    })().catch(e => { modelPromise = null; throw e; });
  }
  return modelPromise;
}

export async function isAvailable() {
  try { return !!(await loadIndex()); } catch { return false; }
}

/* ---------- Otisk z fotky ---------- */
// inset = kolik procent okraje oříznout (pro případ, že karta nevyplňuje celý rámeček)
async function embedCanvas(extractor, src, inset = 0) {
  const c = document.createElement('canvas');
  c.width = c.height = INPUT_SIZE;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  const dx = src.width * inset, dy = src.height * inset;
  ctx.drawImage(src, dx, dy, src.width - 2 * dx, src.height - 2 * dy, 0, 0, INPUT_SIZE, INPUT_SIZE);
  const rgba = ctx.getImageData(0, 0, INPUT_SIZE, INPUT_SIZE).data;
  const rgb = new Uint8ClampedArray(INPUT_SIZE * INPUT_SIZE * 3);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
    rgb[j] = rgba[i]; rgb[j + 1] = rgba[i + 1]; rgb[j + 2] = rgba[i + 2];
  }
  const out = await extractor(new T.RawImage(rgb, INPUT_SIZE, INPUT_SIZE, 3));
  return toVector(out);
}

function scoreAll(idx, queries) {
  const { emb, norms, cards } = idx;
  const n = cards.length;
  const scores = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const o = i * EMBED_SIZE;
    let best = -1;
    for (const q of queries) {
      let s = 0;
      for (let j = 0; j < EMBED_SIZE; j++) s += q[j] * emb[o + j];
      s /= norms[i];
      if (s > best) best = s;
    }
    scores[i] = best;
  }
  return scores;
}

// Hlavní funkce: vrátí seřazené kandidáty { id, name, localId, setId, sim }
// a funkci simOf(id) pro dopočítání podobnosti libovolné karty.
export async function recognize(canvas, { onStep = () => {}, topK = 40 } = {}) {
  onStep('Načítám databázi karet…');
  const idx = await loadIndex();
  if (!idx) return null;
  onStep('Načítám model pro rozpoznání…');
  const extractor = await loadModel((p) => onStep(`Stahuji model (jen poprvé)… ${p} %`));
  onStep('Porovnávám ilustraci…');
  const queries = [await embedCanvas(extractor, canvas, 0), await embedCanvas(extractor, canvas, 0.06)];
  const scores = scoreAll(idx, queries);
  const order = Array.from(scores.keys()).sort((a, b) => scores[b] - scores[a]).slice(0, topK);
  const list = order.map(i => {
    const [id, name, localId, setId, img] = idx.cards[i];
    return { id, name, localId, setId, sim: scores[i], image: imageFor(img) };
  });
  const simOf = (id) => { const i = idx.pos.get(id); return i == null ? null : scores[i]; };
  return { list, simOf };
}

function imageFor(img) {
  if (!img) return null;
  return /^https?:/.test(img) ? img : 'https://assets.tcgdex.net/' + img;
}
