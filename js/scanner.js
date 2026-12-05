// Kamera + OCR (Tesseract.js běží přímo v telefonu, nic se nikam neposílá).
const TESSERACT_URL = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';

let stream = null;
let workerPromise = null;

export async function startCamera(video) {
  stopCamera();
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('no-camera-api');
  stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
  });
  video.srcObject = stream;
  video.setAttribute('playsinline', '');
  video.muted = true;
  await video.play();
  // Zkusit zapnout kontinuální ostření, pokud to zařízení umí.
  try {
    const track = stream.getVideoTracks()[0];
    const caps = track.getCapabilities?.() || {};
    if (caps.focusMode?.includes('continuous')) await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] });
  } catch { /* nevadí */ }
  return stream;
}

export function stopCamera() {
  if (stream) stream.getTracks().forEach(t => t.stop());
  stream = null;
}

export async function toggleTorch(on) {
  const track = stream?.getVideoTracks()[0];
  if (!track) return false;
  const caps = track.getCapabilities?.() || {};
  if (!caps.torch) return false;
  await track.applyConstraints({ advanced: [{ torch: on }] });
  return true;
}

// Vyřízne z videa oblast, kterou ukazuje vodicí rámeček na obrazovce.
export function captureGuide(video, guide) {
  const vw = video.videoWidth, vh = video.videoHeight;
  const vr = video.getBoundingClientRect();
  const gr = guide.getBoundingClientRect();
  const scale = Math.max(vr.width / vw, vr.height / vh); // object-fit: cover
  const offX = (vw * scale - vr.width) / 2;
  const offY = (vh * scale - vr.height) / 2;
  let sx = (gr.left - vr.left + offX) / scale;
  let sy = (gr.top - vr.top + offY) / scale;
  let sw = gr.width / scale;
  let sh = gr.height / scale;
  sx = Math.max(0, sx); sy = Math.max(0, sy);
  sw = Math.min(vw - sx, sw); sh = Math.min(vh - sy, sh);
  const c = document.createElement('canvas');
  c.width = Math.round(sw); c.height = Math.round(sh);
  c.getContext('2d').drawImage(video, sx, sy, sw, sh, 0, 0, c.width, c.height);
  return c;
}

// Fotka z galerie / systémového fotoaparátu (záložní cesta, např. bez HTTPS kamery).
export function imageFileToCanvas(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const max = 2000;
      const k = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      resolve(c);
    };
    img.onerror = reject;
    img.src = url;
  });
}

function crop(src, x, y, w, h, targetW = 1600, invert = false) {
  const sx = Math.round(src.width * x), sy = Math.round(src.height * y);
  const sw = Math.round(src.width * w), sh = Math.round(src.height * h);
  const k = targetW / sw;
  const c = document.createElement('canvas');
  c.width = Math.round(sw * k); c.height = Math.round(sh * k);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, sx, sy, sw, sh, 0, 0, c.width, c.height);
  const im = ctx.getImageData(0, 0, c.width, c.height);
  const d = im.data;
  // šedotón + roztažení kontrastu (2.–98. percentil)
  const hist = new Uint32Array(256);
  for (let i = 0; i < d.length; i += 4) {
    const g = (d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114) | 0;
    d[i] = g; hist[g]++;
  }
  const n = d.length / 4;
  let lo = 0, hi = 255, acc = 0;
  for (let i = 0; i < 256; i++) { acc += hist[i]; if (acc > n * 0.02) { lo = i; break; } }
  acc = 0;
  for (let i = 255; i >= 0; i--) { acc += hist[i]; if (acc > n * 0.02) { hi = i; break; } }
  const span = Math.max(1, hi - lo);
  for (let i = 0; i < d.length; i += 4) {
    let v = ((d[i] - lo) * 255) / span;
    v = v < 0 ? 0 : v > 255 ? 255 : v;
    if (invert) v = 255 - v;
    d[i] = d[i + 1] = d[i + 2] = v;
  }
  ctx.putImageData(im, 0, 0);
  return c;
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    if (window.Tesseract) return resolve();
    const s = document.createElement('script');
    s.src = src; s.async = true;
    s.onload = resolve; s.onerror = () => reject(new Error('Nepodařilo se načíst OCR knihovnu'));
    document.head.appendChild(s);
  });
}

export function warmupOCR() {
  if (!workerPromise) {
    workerPromise = (async () => {
      await loadScript(TESSERACT_URL);
      const w = await window.Tesseract.createWorker('eng');
      return w;
    })().catch(e => { workerPromise = null; throw e; });
  }
  return workerPromise;
}

async function ocr(canvas, whitelist = '') {
  const w = await warmupOCR();
  await w.setParameters({
    tessedit_char_whitelist: whitelist,
    tessedit_pageseg_mode: '6',
  });
  const { data } = await w.recognize(canvas);
  return data.text || '';
}

/* ---------- Rozbor textu ---------- */
const fixDigits = (s) => s.replace(/[Oo]/g, '0').replace(/[Il|!]/g, '1').replace(/[S]/g, '5').replace(/[B]/g, '8').replace(/[Z]/g, '2');

export function parseNumber(text) {
  const t = text.replace(/\n/g, ' ');
  // 136/189, 012/198, TG05/TG30, GG35/GG70, SV049/SV094
  const re = /\b([A-Z]{0,3})\s?([0-9OIlSBZ|!]{1,3})\s?[\/⁄∕]\s?([A-Z]{0,3})\s?([0-9OIlSBZ]{2,3})\b/g;
  const found = [];
  let m;
  while ((m = re.exec(t))) {
    const prefix = /^(TG|GG|SV|RC|H)$/.test(m[1]) ? m[1] : '';
    const num = fixDigits(m[2]);
    const total = fixDigits(m[4]);
    if (/^\d+$/.test(num) && /^\d+$/.test(total) && parseInt(total, 10) >= 5) {
      found.push({ number: prefix + num, total: parseInt(total, 10), prefixTotal: m[3] || '' });
    }
  }
  if (found.length) return found[0];
  // Promo karty: SWSH050, SVP 085, SM210, XY123, BW45
  const p = t.match(/\b(SWSH|SVP|SM|XY|BW|DP|HGSS|MEP)\s?([0-9OIl]{2,3})\b/);
  if (p) return { number: p[1] + fixDigits(p[2]), total: null, promo: p[1] };
  return null;
}

const STOP = new Set(['BASIC', 'STAGE', 'STAGE1', 'STAGE2', 'HP', 'EVOLVES', 'FROM', 'TRAINER', 'ITEM', 'SUPPORTER',
  'STADIUM', 'ENERGY', 'POKEMON', 'POKÉMON', 'TOOL', 'PUT', 'THIS', 'CARD', 'ON', 'THE', 'RULE', 'TERA', 'MEGA', 'BREAK', 'LV']);

export function parseName(text) {
  const words = text.replace(/evolves\s+from\s+\S+/gi, ' ').replace(/[^A-Za-zÀ-ž'.\- ]/g, ' ').split(/\s+/)
    .filter(w => w.length >= 3 && !STOP.has(w.toUpperCase().replace(/[^A-ZÉ0-9]/g, '')));
  if (!words.length) return null;
  // nejdelší souvislé slovo s velkým písmenem na začátku je nejčastěji jméno
  const cap = words.filter(w => /^[A-Z]/.test(w));
  const pool = cap.length ? cap : words;
  return pool.sort((a, b) => b.length - a.length)[0];
}

// Hlavní funkce: z fotky karty vytáhne číslo (a jméno).
export async function recognizeCard(cardCanvas, onStep = () => {}) {
  onStep('Načítám OCR…');
  await warmupOCR();
  onStep('Čtu číslo karty…');
  const WL = '0123456789/ABCDEFGHIJKLMNOPQRSTUVWXYZ ';
  let numText = await ocr(crop(cardCanvas, 0, 0.86, 1, 0.14), WL);
  let number = parseNumber(numText);
  if (!number) {
    numText += '\n' + await ocr(crop(cardCanvas, 0, 0.86, 1, 0.14, 1600, true), WL);
    number = parseNumber(numText);
  }
  if (!number) {
    // starší karty mají číslo výš nebo menší – zkusit širší pruh
    numText += '\n' + await ocr(crop(cardCanvas, 0, 0.78, 1, 0.22, 1800), WL);
    number = parseNumber(numText);
  }
  onStep('Čtu jméno…');
  const nameText = await ocr(crop(cardCanvas, 0.04, 0.02, 0.72, 0.1, 1400), '');
  const name = parseName(nameText);
  return { number, name, raw: { numText, nameText } };
}

/* ---------- Podobnost jmen pro řazení kandidátů ---------- */
export function nameSimilarity(a, b) {
  if (!a || !b) return 0;
  a = a.toLowerCase(); b = b.toLowerCase();
  if (b.includes(a) || a.includes(b)) return 1;
  const grams = (s) => { const g = new Set(); for (let i = 0; i < s.length - 2; i++) g.add(s.slice(i, i + 3)); return g; };
  const ga = grams(a), gb = grams(b);
  if (!ga.size || !gb.size) return 0;
  let inter = 0;
  ga.forEach(x => { if (gb.has(x)) inter++; });
  return (2 * inter) / (ga.size + gb.size);
}
