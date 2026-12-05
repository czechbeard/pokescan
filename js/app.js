import { db } from './db.js';
import * as api from './api.js';
import * as scan from './scanner.js';
import * as visual from './visual.js';
import { lineChart, sparkline } from './charts.js';

/* =========================================================
   Stav aplikace
   ========================================================= */
const state = {
  view: 'scan',
  items: [],
  cards: new Map(),   // cardId -> plná data karty (s cenami)
  prices: new Map(),  // cardId -> vlastní historie cen
  settings: {
    currency: 'EUR', rate: 25.0, ebay: 'ebay.com', autoRefresh: true,
  },
  collections: ['Hlavní sbírka'],
  filter: { q: '', col: '', sort: 'value' },
  refreshing: false,
};

const VARIANTS = { normal: 'Normal', reverse: 'Reverse holo', holo: 'Holo', firstEdition: '1st Edition' };
const CONDITIONS = ['MT', 'NM', 'EX', 'GD', 'LP', 'PL', 'PO'];

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
const today = () => new Date().toISOString().slice(0, 10);

/* =========================================================
   Formátování
   ========================================================= */
function money(eur, { sign = false, decimals } = {}) {
  if (eur == null || isNaN(eur)) return '–';
  const czk = state.settings.currency === 'CZK';
  const v = czk ? eur * state.settings.rate : eur;
  const d = decimals ?? (czk ? (Math.abs(v) >= 100 ? 0 : 1) : 2);
  const s = new Intl.NumberFormat('cs-CZ', { minimumFractionDigits: d, maximumFractionDigits: d }).format(Math.abs(v));
  const pre = v < 0 ? '−' : sign && v > 0 ? '+' : '';
  return `${pre}${s} ${czk ? 'Kč' : '€'}`;
}
const usd = (v) => (v == null ? '–' : `$${v.toFixed(2)}`);
function pct(p) {
  if (p == null || !isFinite(p)) return '';
  const cls = p > 0.005 ? 'up' : p < -0.005 ? 'down' : 'flat';
  const arrow = cls === 'up' ? '▲' : cls === 'down' ? '▼' : '•';
  return `<span class="chg ${cls}">${arrow} ${Math.abs(p * 100).toFixed(1)} %</span>`;
}
function timeAgo(ts) {
  if (!ts) return 'nikdy';
  const m = Math.round((Date.now() - ts) / 60000);
  if (m < 1) return 'právě teď';
  if (m < 60) return `před ${m} min`;
  const h = Math.round(m / 60);
  if (h < 24) return `před ${h} h`;
  return `před ${Math.round(h / 24)} dny`;
}

/* =========================================================
   Výpočty hodnot
   ========================================================= */
function unitPrice(item) {
  const c = state.cards.get(item.cardId);
  return c ? api.cmPrice(c.pricing, item.variant) : null;
}
function itemValue(item) {
  const p = unitPrice(item);
  return p == null ? 0 : p * item.qty;
}
function itemChange(item) {
  const c = state.cards.get(item.cardId);
  return c ? api.marketChange(c.pricing, item.variant) : null;
}
// Změna od přidání do sbírky (z vlastní historie cen)
function ownChange(item) {
  const series = api.historySeries(state.prices.get(item.cardId), item.variant);
  if (series.length < 2) return null;
  const since = series.find(p => p.d >= (item.addedAt || '').slice(0, 10)) || series[0];
  const last = series[series.length - 1];
  if (!since.v) return null;
  return (last.v - since.v) / since.v;
}
function totals(items = state.items) {
  let value = 0, invested = 0, count = 0, priced = 0;
  for (const it of items) {
    value += itemValue(it);
    count += it.qty;
    if (it.buyPrice) invested += it.buyPrice * it.qty;
    if (unitPrice(it) != null) priced += it.qty;
  }
  return { value, invested, count, priced };
}

/* =========================================================
   Načtení dat
   ========================================================= */
async function loadAll() {
  state.settings = { ...state.settings, ...(await db.getMeta('settings', {})) };
  state.collections = await db.getMeta('collections', state.collections);
  state.items = await db.getAll('items');
  const cards = await db.getAll('cards');
  state.cards = new Map(cards.map(c => [c.id, c]));
  const prices = await db.getAll('prices');
  state.prices = new Map(prices.map(p => [p.cardId, p]));
}
const saveSettings = () => db.setMeta('settings', state.settings);
const saveCollections = () => db.setMeta('collections', state.collections);

async function refreshCard(cardId) {
  const c = await api.getCard(cardId, { fresh: true });
  state.cards.set(c.id, c);
  const p = await db.get('prices', c.id);
  if (p) state.prices.set(c.id, p);
  return c;
}

async function refreshAll({ silent = false } = {}) {
  if (state.refreshing) return;
  const ids = [...new Set(state.items.map(i => i.cardId))];
  if (!ids.length) { if (!silent) toast('Sbírka je prázdná'); return; }
  state.refreshing = true;
  const btn = $('#btn-refresh');
  btn.classList.add('spin');
  let done = 0, failed = 0;
  const progress = () => { $('#refresh-status').textContent = `Aktualizuji ceny ${done}/${ids.length}…`; };
  progress();
  const queue = [...ids];
  const worker = async () => {
    while (queue.length) {
      const id = queue.shift();
      try { await refreshCard(id); } catch { failed++; }
      done++; progress();
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  await recordPortfolio();
  await db.setMeta('lastRefresh', Date.now());
  state.refreshing = false;
  btn.classList.remove('spin');
  $('#refresh-status').textContent = '';
  if (!silent || failed) toast(failed ? `Aktualizováno, ${failed} karet se nepodařilo načíst` : 'Ceny aktualizovány');
  render();
}

async function recordPortfolio() {
  const t = totals();
  const hist = await db.getMeta('portfolio', []);
  const entry = { d: today(), v: +t.value.toFixed(2), inv: +t.invested.toFixed(2), n: t.count };
  if (hist.length && hist[hist.length - 1].d === entry.d) hist[hist.length - 1] = entry;
  else hist.push(entry);
  await db.setMeta('portfolio', hist.slice(-1500));
}

/* =========================================================
   Navigace
   ========================================================= */
function go(view) {
  state.view = view;
  $$('.view').forEach(v => v.hidden = v.id !== `view-${view}`);
  $$('.tabbar button').forEach(b => b.classList.toggle('active', b.dataset.view === view));
  if (view === 'scan') startScanner(); else scan.stopCamera();
  render();
  window.scrollTo(0, 0);
}

function render() {
  const t = totals();
  $('#hdr-value').textContent = money(t.value);
  if (state.view === 'collection') renderCollection();
  if (state.view === 'sets') renderSets();
  if (state.view === 'stats') renderStats();
  if (state.view === 'settings') renderSettings();
}

/* =========================================================
   SKEN
   ========================================================= */
let scanning = false;
async function startScanner() {
  const video = $('#video');
  const msg = $('#cam-msg');
  msg.hidden = true;
  try {
    await scan.startCamera(video);
    scan.warmupOCR().catch(() => {});
    visual.isAvailable().then(ok => { if (ok) visual.loadModel().catch(() => {}); });
  } catch (e) {
    msg.hidden = false;
    msg.innerHTML = location.protocol !== 'https:' && location.hostname !== 'localhost'
      ? 'Kamera funguje jen přes <b>HTTPS</b> (GitHub Pages to splňuje).<br>Zatím můžete použít tlačítko <b>Fotka</b>.'
      : 'Kameru se nepodařilo spustit. Povolte přístup ke kameře v prohlížeči, nebo použijte tlačítko <b>Fotka</b>.';
  }
}

async function handleCapture(canvas) {
  if (scanning) return;
  scanning = true;
  const status = $('#scan-status');
  const results = $('#scan-results');
  const step = (t) => { status.innerHTML = `<span class="loader"></span> ${t}`; };
  $('#scan-preview').innerHTML = '';
  $('#scan-preview').appendChild(Object.assign(canvas, { className: 'preview-canvas' }));
  results.innerHTML = '';
  $('#scan-debug').innerHTML = '';
  let vis = null;
  try {
    // 1) podle ilustrace
    if (await visual.isAvailable()) {
      try {
        vis = await visual.recognize(canvas, { onStep: step });
        if (vis) renderCandidates(await withSets(vis.list.slice(0, 12)), results, { visual: true });
      } catch (e) {
        console.error(e);
        vis = null;
      }
    }
    // 2) OCR čísla a jména – zpřesní výsledek
    const r = await scan.recognizeCard(canvas, step);
    renderDebug(r);
    const chips = [];
    if (r.number) chips.push(`<b>${esc(r.number.number)}${r.number.total ? ' / ' + r.number.total : ''}</b>`);
    if (r.name) chips.push(esc(r.name));
    $('#q-name').value = r.name || '';
    $('#q-num').value = r.number ? r.number.number + (r.number.total ? '/' + r.number.total : '') : '';
    step('Hledám…');
    const ocrList = r.number ? await findCandidates(r.number, r.name).catch(() => []) : [];
    const list = await mergeCandidates(vis, ocrList, r);
    const how = vis ? 'podle ilustrace' : '';
    const read = chips.length ? `přečteno ${chips.join(' · ')}` : (vis ? 'číslo se nepřečetlo' : '');
    if (!list.length) {
      status.innerHTML = 'Kartu se nepodařilo rozpoznat. Zkuste lepší světlo, kartu bez lesklého obalu, nebo hledejte ručně níže.';
      results.innerHTML = '';
    } else {
      status.innerHTML = `Rozpoznáno ${[how, read].filter(Boolean).join(', ')}`;
      renderCandidates(list, results, { visual: !!vis });
    }
    if (!vis) {
      const ok = await visual.isAvailable();
      if (!ok) status.innerHTML += '<br><span class="small muted">Rozpoznávání podle ilustrace zatím není aktivní – databáze otisků karet ještě není na GitHubu postavená.</span>';
    }
  } catch (e) {
    console.error(e);
    status.textContent = 'Chyba: ' + e.message;
  } finally {
    scanning = false;
  }
}

async function withSets(list) {
  const sets = await api.setsMap().catch(() => new Map());
  return list.map(c => ({ ...c, setId: c.setId || api.setIdFromCardId(c.id), set: sets.get(c.setId || api.setIdFromCardId(c.id)) }));
}

// Spojí výsledky podle ilustrace a podle čísla do jednoho pořadí.
async function mergeCandidates(vis, ocrList, r) {
  if (!vis) return ocrList;
  const pool = new Map();
  vis.list.forEach(c => pool.set(c.id, c));
  ocrList.forEach(c => { if (!pool.has(c.id)) pool.set(c.id, { ...c, sim: vis.simOf(c.id) ?? 0 }); });
  const list = await withSets([...pool.values()]);
  const num = r.number;
  const norm = (x) => String(x || '').toUpperCase().replace(/^([A-Z]*)0+(\d)/, '$1$2');
  for (const c of list) {
    let score = c.sim ?? 0;
    if (num && norm(c.localId) === norm(num.number)) score += 0.12;
    if (num?.total && c.set?.official === num.total) score += 0.08;
    if (r.name) score += 0.05 * scan.nameSimilarity(r.name, c.name);
    c.score = score;
  }
  list.sort((a, b) => b.score - a.score);
  return list.slice(0, 20);
}

function renderDebug(r) {
  const el = $('#scan-debug');
  el.innerHTML = `<details><summary>Co appka viděla (pro ladění)</summary>
    ${r.debug.map((d, i) => `<div class="dbg"><div class="small muted">${esc(d.label)}: <code>${esc(d.text || '(nic)')}</code></div><div class="dbg-img" data-i="${i}"></div></div>`).join('')}
  </details>`;
  r.debug.forEach((d, i) => {
    d.canvas.className = 'dbg-canvas';
    el.querySelector(`[data-i="${i}"]`).appendChild(d.canvas);
  });
}

async function findCandidates(number, name) {
  const sets = await api.setsMap().catch(() => new Map());
  let list = [];
  if (number) list = await api.searchCards({ number: number.number });
  let withSet = list.map(c => ({ ...c, setId: api.setIdFromCardId(c.id) }))
    .map(c => ({ ...c, set: sets.get(c.setId) }));
  if (number?.total) {
    const exact = withSet.filter(c => c.set && c.set.official === number.total);
    if (exact.length) withSet = exact;
  }
  if (number?.promo) {
    const promo = withSet.filter(c => /p$|promo/i.test(c.setId) || /promo/i.test(c.set?.name || ''));
    if (promo.length) withSet = promo;
  }
  if (!withSet.length && name) {
    const byName = await api.searchCards({ name });
    withSet = byName.map(c => ({ ...c, setId: api.setIdFromCardId(c.id) })).map(c => ({ ...c, set: sets.get(c.setId) }));
  }
  withSet.forEach(c => { c.score = name ? scan.nameSimilarity(name, c.name) : 0; });
  withSet.sort((a, b) => (b.score - a.score) || ((b.set?.order ?? 0) - (a.set?.order ?? 0)));
  return withSet.slice(0, 30);
}

function candidateRow(c, best = false) {
  const img = api.imageUrl(c.image, 'low');
  const setName = c.set?.name || c.setId || '';
  const num = c.set?.official ? `${c.localId}/${c.set.official}` : c.localId;
  const owned = state.items.filter(i => i.cardId === c.id).reduce((a, i) => a + i.qty, 0);
  return `<button class="row" data-card="${esc(c.id)}">
    <div class="thumb">${img ? `<img loading="lazy" src="${img}" alt="">` : '<div class="noimg">?</div>'}</div>
    <div class="row-main">
      <div class="row-title">${esc(c.name)} ${owned ? `<span class="badge">máte ${owned}×</span>` : ''}</div>
      <div class="row-sub">${esc(setName)} · ${esc(num)}</div>
      ${best ? '<span class="badge best">nejlepší shoda</span>' : ''}
    </div>
    <div class="row-side" data-price-for="${esc(c.id)}"><span class="muted small">…</span></div>
  </button>`;
}

function renderCandidates(list, el, { visual: isVisual = false } = {}) {
  if (!list.length) {
    el.innerHTML = '<p class="empty">Nic nenalezeno. Zkuste upravit jméno nebo číslo a hledat ručně.</p>';
    return;
  }
  el.innerHTML = `<h3 class="section-title">${isVisual ? 'Nejpodobnější karty' : 'Vyberte svou kartu'} (${list.length})</h3>` +
    list.map((c, i) => candidateRow(c, i === 0 && isVisual)).join('');
  // dočíst ceny pro prvních pár kandidátů
  list.slice(0, 8).forEach(async (c) => {
    try {
      const full = await api.getCard(c.id);
      state.cards.set(full.id, full);
      const p = api.cmPrice(full.pricing, 'normal');
      const cell = el.querySelector(`[data-price-for="${CSS.escape(c.id)}"]`);
      if (cell) cell.innerHTML = `<b>${money(p)}</b>${pct(api.marketChange(full.pricing))}`;
    } catch {
      const cell = el.querySelector(`[data-price-for="${CSS.escape(c.id)}"]`);
      if (cell) cell.innerHTML = '';
    }
  });
  list.slice(8).forEach(c => {
    const cell = el.querySelector(`[data-price-for="${CSS.escape(c.id)}"]`);
    if (cell) cell.innerHTML = '';
  });
}

async function manualSearch(e) {
  e?.preventDefault();
  const name = $('#q-name').value.trim();
  const num = $('#q-num').value.trim();
  const results = $('#scan-results');
  if (!name && !num) return;
  results.innerHTML = '<p class="muted"><span class="loader"></span> Hledám…</p>';
  try {
    let number = null;
    if (num) {
      const m = num.match(/^([A-Za-z]*\d+)\s*(?:\/\s*[A-Za-z]*(\d+))?$/);
      number = m ? { number: m[1].toUpperCase(), total: m[2] ? parseInt(m[2], 10) : null } : { number: num };
    }
    let list;
    if (number) list = await findCandidates(number, name || null);
    else {
      const sets = await api.setsMap().catch(() => new Map());
      list = (await api.searchCards({ name }))
        .map(c => ({ ...c, setId: api.setIdFromCardId(c.id) }))
        .map(c => ({ ...c, set: sets.get(c.setId) }))
        .sort((a, b) => (b.set?.order ?? 0) - (a.set?.order ?? 0))
        .slice(0, 60);
    }
    renderCandidates(list, results);
  } catch (err) {
    results.innerHTML = `<p class="empty">Chyba hledání: ${esc(err.message)}. Jste online?</p>`;
  }
}

/* =========================================================
   DETAIL KARTY (spodní panel)
   ========================================================= */
async function openCard(cardId) {
  openSheet(`<div class="sheet-loading"><span class="loader"></span> Načítám kartu…</div>`);
  let card;
  try {
    card = await api.getCard(cardId);
    state.cards.set(card.id, card);
    const p = await db.get('prices', card.id);
    if (p) state.prices.set(card.id, p);
  } catch (e) {
    setSheet(`<p class="empty">Kartu se nepodařilo načíst (${esc(e.message)}).</p>`);
    return;
  }
  renderCardSheet(card);
}

function variantOptions(card) {
  const v = card.variants || {};
  const keys = Object.keys(VARIANTS).filter(k => v[k]);
  return keys.length ? keys : ['normal'];
}

function renderCardSheet(card, defaultVariant) {
  const pr = card.pricing || {};
  const cm = pr.cardmarket;
  const variants = variantOptions(card);
  const variant = defaultVariant || variants[0];
  const hasHolo = cm && (cm['trend-holo'] || cm['avg-holo']);
  const owned = state.items.filter(i => i.cardId === card.id);
  const series = api.historySeries(state.prices.get(card.id), variant);
  const num = card.set?.official ? `${card.localId}/${card.set.official}` : card.localId;
  const img = api.imageUrl(card.image, 'high');

  const cmRow = (label, f) => `<tr><td>${label}</td><td>${money(api.cmPrice(pr, 'normal', f))}</td>${hasHolo ? `<td>${money(cm[f + '-holo'] || null)}</td>` : ''}</tr>`;
  const tcp = pr.tcgplayer ? Object.entries(pr.tcgplayer).filter(([, v]) => v && typeof v === 'object' && (v.marketPrice || v.midPrice)) : [];

  setSheet(`
    <div class="card-head">
      <div class="card-img">${img ? `<img src="${img}" alt="${esc(card.name)}">` : '<div class="noimg big">Bez obrázku</div>'}</div>
      <div class="card-meta">
        <h2>${esc(card.name)}</h2>
        <p class="muted">${esc(card.set?.name || '')}<br>${esc(num)}${card.rarity ? ' · ' + esc(card.rarity) : ''}</p>
        <div class="big-price">${money(api.cmPrice(pr, variant))}</div>
        <div class="small muted">Cardmarket trend · ${esc(VARIANTS[variant] || variant)}</div>
        <div class="mt8">${pct(api.marketChange(pr, variant))} <span class="small muted">7 dní vs. 30 dní</span></div>
      </div>
    </div>

    <div class="links">
      <a class="btn ghost" target="_blank" rel="noopener" href="${api.cardmarketUrl(card)}">Cardmarket ↗</a>
      <a class="btn ghost" target="_blank" rel="noopener" href="${api.ebaySoldUrl(card, state.settings.ebay)}">eBay prodané ↗</a>
    </div>

    ${cm ? `
    <h3 class="section-title">Cardmarket${state.settings.currency === 'CZK' ? ' (přepočet z EUR)' : ''}</h3>
    <table class="ptable">
      <thead><tr><th></th><th>Normal</th>${hasHolo ? '<th>Holo / Reverse</th>' : ''}</tr></thead>
      <tbody>
        ${cmRow('Trend', 'trend')}
        ${cmRow('Průměr prodejů', 'avg')}
        ${cmRow('Nejnižší nabídka', 'low')}
        ${cmRow('Průměr 1 den', 'avg1')}
        ${cmRow('Průměr 7 dní', 'avg7')}
        ${cmRow('Průměr 30 dní', 'avg30')}
      </tbody>
    </table>
    <p class="small muted">Aktualizováno ${cm.updated ? new Date(cm.updated).toLocaleDateString('cs-CZ') : '?'}</p>` : '<p class="muted">Cardmarket cenu pro tuto kartu nemá.</p>'}

    ${tcp.length ? `
    <h3 class="section-title">TCGplayer (USA)</h3>
    <table class="ptable"><tbody>
      ${tcp.map(([k, v]) => `<tr><td>${esc(k)}</td><td>${usd(v.marketPrice ?? v.midPrice)}</td></tr>`).join('')}
    </tbody></table>` : ''}

    <h3 class="section-title">Váš vývoj ceny</h3>
    ${lineChart(series, { fmt: (v) => money(v), empty: 'Historie se buduje každým otevřením appky (1 bod denně).' })}

    ${owned.length ? `<h3 class="section-title">Ve sbírce</h3>
      <div class="owned">${owned.map(ownedRow).join('')}</div>` : ''}

    <h3 class="section-title">Přidat do sbírky</h3>
    <form id="add-form" class="add-form">
      <label>Varianta
        <select name="variant">${variants.map(k => `<option value="${k}" ${k === variant ? 'selected' : ''}>${VARIANTS[k]}</option>`).join('')}</select>
      </label>
      <label>Stav
        <select name="condition">${CONDITIONS.map(c => `<option ${c === 'NM' ? 'selected' : ''}>${c}</option>`).join('')}</select>
      </label>
      <label>Počet
        <input name="qty" type="number" min="1" value="1" inputmode="numeric">
      </label>
      <label>Nákupní cena / ks (${state.settings.currency === 'CZK' ? 'Kč' : '€'})
        <input name="buy" type="number" min="0" step="0.01" inputmode="decimal" placeholder="nepovinné">
      </label>
      <label class="full">Sbírka
        <select name="col">${state.collections.map(c => `<option>${esc(c)}</option>`).join('')}</select>
      </label>
      <button class="btn primary full" type="submit">＋ Přidat do sbírky</button>
    </form>
  `);

  const form = $('#add-form');
  form.variant.addEventListener('change', () => renderCardSheet(card, form.variant.value));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const buyRaw = parseFloat(form.buy.value);
    const buyEur = isNaN(buyRaw) ? null : (state.settings.currency === 'CZK' ? buyRaw / state.settings.rate : buyRaw);
    await addItem(card, {
      variant: form.variant.value, condition: form.condition.value,
      qty: Math.max(1, parseInt(form.qty.value, 10) || 1), buyPrice: buyEur, collection: form.col.value,
    });
    renderCardSheet(card, form.variant.value);
  });
  bindOwned(card);
}

function ownedRow(it) {
  return `<div class="owned-row" data-uid="${it.uid}">
    <div><b>${it.qty}×</b> ${esc(VARIANTS[it.variant] || it.variant)} · ${esc(it.condition)}
      <div class="small muted">${esc(it.collection)}${it.buyPrice ? ' · nákup ' + money(it.buyPrice) : ''}</div></div>
    <div class="owned-actions">
      <button class="icon-btn" data-act="minus" aria-label="Ubrat">−</button>
      <button class="icon-btn" data-act="plus" aria-label="Přidat">＋</button>
      <button class="icon-btn danger" data-act="del" aria-label="Smazat">🗑</button>
    </div>
  </div>`;
}

function bindOwned(card) {
  $$('.owned-row').forEach(row => {
    row.addEventListener('click', async (e) => {
      const act = e.target.closest('[data-act]')?.dataset.act;
      if (!act) return;
      const it = state.items.find(i => i.uid === row.dataset.uid);
      if (!it) return;
      if (act === 'plus') it.qty++;
      if (act === 'minus') it.qty--;
      if (act === 'del' && !confirm('Odebrat kartu ze sbírky?')) return;
      if (act === 'del' || it.qty <= 0) {
        await db.del('items', it.uid);
        state.items = state.items.filter(i => i.uid !== it.uid);
      } else await db.put('items', it);
      renderCardSheet(card, it.variant);
      render();
    });
  });
}

async function addItem(card, { variant, condition, qty, buyPrice, collection }) {
  const same = state.items.find(i => i.cardId === card.id && i.variant === variant && i.condition === condition && i.collection === collection);
  if (same) {
    same.qty += qty;
    if (buyPrice != null) same.buyPrice = buyPrice;
    await db.put('items', same);
  } else {
    const it = {
      uid: uid(), cardId: card.id, name: card.name, localId: card.localId,
      setId: card.set?.id || api.setIdFromCardId(card.id), setName: card.set?.name || '',
      image: card.image, rarity: card.rarity, variant, condition, qty, buyPrice, collection,
      addedAt: new Date().toISOString(),
    };
    state.items.push(it);
    await db.put('items', it);
  }
  await api.recordPrice(card);
  const p = await db.get('prices', card.id);
  if (p) state.prices.set(card.id, p);
  await recordPortfolio();
  toast(`${card.name} přidána do sbírky`);
  if (navigator.vibrate) navigator.vibrate(30);
  render();
}

/* =========================================================
   SBÍRKA
   ========================================================= */
function renderCollection() {
  const el = $('#view-collection');
  const f = state.filter;
  let items = state.items.filter(i =>
    (!f.col || i.collection === f.col) &&
    (!f.q || (i.name + ' ' + i.setName + ' ' + i.localId).toLowerCase().includes(f.q.toLowerCase())));
  const sorters = {
    value: (a, b) => itemValue(b) - itemValue(a),
    name: (a, b) => a.name.localeCompare(b.name),
    added: (a, b) => (b.addedAt || '').localeCompare(a.addedAt || ''),
    up: (a, b) => (itemChange(b) ?? -9) - (itemChange(a) ?? -9),
    down: (a, b) => (itemChange(a) ?? 9) - (itemChange(b) ?? 9),
    set: (a, b) => a.setName.localeCompare(b.setName) || (parseInt(a.localId, 10) - parseInt(b.localId, 10)),
  };
  items.sort(sorters[f.sort] || sorters.value);
  const t = totals(items);
  const pl = t.invested ? t.value - t.invested : null;

  el.innerHTML = `
    <div class="summary">
      <div><div class="label">Hodnota</div><div class="val">${money(t.value)}</div></div>
      <div><div class="label">Karet</div><div class="val">${t.count}</div></div>
      <div><div class="label">Zisk/ztráta</div><div class="val">${pl == null ? '–' : `<span class="${pl >= 0 ? 'up' : 'down'}">${money(pl, { sign: true })}</span>`}</div></div>
    </div>
    <div class="filters">
      <input id="f-q" type="search" placeholder="Hledat ve sbírce…" value="${esc(f.q)}">
      <select id="f-col"><option value="">Všechny sbírky</option>${state.collections.map(c => `<option ${c === f.col ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select>
      <select id="f-sort">
        ${[['value', 'Nejdražší'], ['up', 'Nejvíc roste'], ['down', 'Nejvíc klesá'], ['added', 'Naposledy přidané'], ['set', 'Podle setu'], ['name', 'Podle jména']]
          .map(([k, l]) => `<option value="${k}" ${k === f.sort ? 'selected' : ''}>${l}</option>`).join('')}
      </select>
    </div>
    <div class="list">
      ${items.length ? items.map(collectionRow).join('') : `<p class="empty">${state.items.length ? 'Nic neodpovídá filtru.' : 'Sbírka je zatím prázdná.<br>Naskenujte první kartu na záložce <b>Sken</b>.'}</p>`}
    </div>`;
  $('#f-q').addEventListener('input', (e) => { f.q = e.target.value; renderCollectionList(); });
  $('#f-col').addEventListener('change', (e) => { f.col = e.target.value; renderCollection(); });
  $('#f-sort').addEventListener('change', (e) => { f.sort = e.target.value; renderCollection(); });
}
// při psaní nepřekreslovat celé (aby nezmizela klávesnice)
let qTimer;
function renderCollectionList() {
  clearTimeout(qTimer);
  qTimer = setTimeout(() => {
    const pos = $('#f-q').selectionStart;
    renderCollection();
    const q = $('#f-q'); q.focus(); q.setSelectionRange(pos, pos);
  }, 250);
}

function collectionRow(it) {
  const img = api.imageUrl(it.image, 'low');
  const unit = unitPrice(it);
  const series = api.historySeries(state.prices.get(it.cardId), it.variant).slice(-30);
  return `<button class="row" data-card="${esc(it.cardId)}">
    <div class="thumb">${img ? `<img loading="lazy" src="${img}" alt="">` : '<div class="noimg">?</div>'}${it.qty > 1 ? `<span class="qty">${it.qty}×</span>` : ''}</div>
    <div class="row-main">
      <div class="row-title">${esc(it.name)}</div>
      <div class="row-sub">${esc(it.setName)} · ${esc(it.localId)} · ${esc(VARIANTS[it.variant] || it.variant)} · ${esc(it.condition)}</div>
      ${sparkline(series)}
    </div>
    <div class="row-side">
      <b>${money(unit == null ? null : unit * it.qty)}</b>
      ${pct(itemChange(it))}
      ${it.qty > 1 && unit != null ? `<span class="small muted">${money(unit)}/ks</span>` : ''}
    </div>
  </button>`;
}

/* =========================================================
   SETY
   ========================================================= */
async function renderSets() {
  const el = $('#view-sets');
  const groups = new Map();
  for (const it of state.items) {
    if (!groups.has(it.setId)) groups.set(it.setId, { setId: it.setId, setName: it.setName, items: [] });
    groups.get(it.setId).items.push(it);
  }
  let sets = new Map();
  try { sets = await api.setsMap(); } catch { /* offline */ }
  const rows = [...groups.values()].map(g => {
    const s = sets.get(g.setId);
    const unique = new Set(g.items.map(i => i.cardId)).size;
    const total = s?.total || s?.official || null;
    return { ...g, s, unique, total, value: g.items.reduce((a, i) => a + itemValue(i), 0), order: s?.order ?? 0 };
  }).sort((a, b) => b.order - a.order);

  el.innerHTML = `
    <div class="filters">
      <input id="set-q" type="search" placeholder="Najít set (i ty, které nemáte)…">
    </div>
    <div id="set-search"></div>
    <h3 class="section-title">Vaše sety (${rows.length})</h3>
    <div class="sets">
      ${rows.length ? rows.map(r => setTile(r.setId, r.s?.name || r.setName, r.s?.logo, r.unique, r.total, r.value)).join('') : '<p class="empty">Zatím žádné karty.</p>'}
    </div>`;
  $('#set-q').addEventListener('input', (e) => {
    const q = e.target.value.trim().toLowerCase();
    const box = $('#set-search');
    if (q.length < 2) { box.innerHTML = ''; return; }
    const found = [...sets.values()].filter(s => s.name.toLowerCase().includes(q) || s.id.toLowerCase().includes(q))
      .sort((a, b) => b.order - a.order).slice(0, 20);
    box.innerHTML = `<div class="sets">${found.map(s => {
      const g = groups.get(s.id);
      return setTile(s.id, s.name, s.logo, g ? new Set(g.items.map(i => i.cardId)).size : 0, s.total || s.official, null);
    }).join('') || '<p class="empty">Nenalezeno.</p>'}</div>`;
  });
}

function setTile(id, name, logo, unique, total, value) {
  const p = total ? Math.min(100, (unique / total) * 100) : 0;
  return `<button class="set-tile" data-set="${esc(id)}">
    <div class="set-logo">${logo ? `<img loading="lazy" src="${logo}.webp" alt="" onerror="this.remove()">` : ''}</div>
    <div class="set-info">
      <div class="row-title">${esc(name)}</div>
      <div class="row-sub">${unique}${total ? ' / ' + total : ''} karet${value != null ? ' · ' + money(value) : ''}</div>
      <div class="progress"><span style="width:${p}%"></span></div>
    </div>
  </button>`;
}

async function openSet(setId) {
  openSheet(`<div class="sheet-loading"><span class="loader"></span> Načítám set…</div>`);
  let set;
  try { set = await api.getSetCards(setId); } catch (e) {
    setSheet(`<p class="empty">Set se nepodařilo načíst (${esc(e.message)}).</p>`); return;
  }
  const ownedIds = new Map();
  state.items.filter(i => i.setId === setId).forEach(i => ownedIds.set(i.cardId, (ownedIds.get(i.cardId) || 0) + i.qty));
  let onlyMissing = false;
  const draw = () => {
    const cards = set.cards.filter(c => !onlyMissing || !ownedIds.has(c.id));
    const have = set.cards.filter(c => ownedIds.has(c.id)).length;
    setSheet(`
      <div class="set-head">
        ${set.logo ? `<img src="${set.logo}.webp" alt="" onerror="this.remove()">` : ''}
        <div><h2>${esc(set.name)}</h2>
        <p class="muted">${have} / ${set.cards.length} karet${set.releaseDate ? ' · vydáno ' + esc(set.releaseDate) : ''}</p></div>
      </div>
      <div class="progress big"><span style="width:${set.cards.length ? (have / set.cards.length) * 100 : 0}%"></span></div>
      <label class="switch"><input type="checkbox" id="only-missing" ${onlyMissing ? 'checked' : ''}> Jen chybějící</label>
      <div class="grid">
        ${cards.map(c => {
          const n = ownedIds.get(c.id);
          const img = api.imageUrl(c.image, 'low');
          return `<button class="grid-card ${n ? 'owned' : 'missing'}" data-card="${esc(c.id)}">
            ${img ? `<img loading="lazy" src="${img}" alt="${esc(c.name)}">` : `<div class="noimg">${esc(c.name)}</div>`}
            <span class="gc-num">${esc(c.localId)}</span>${n ? `<span class="gc-own">${n}×</span>` : ''}
          </button>`;
        }).join('')}
      </div>`);
    $('#only-missing').addEventListener('change', (e) => { onlyMissing = e.target.checked; draw(); });
  };
  draw();
}

/* =========================================================
   PŘEHLED
   ========================================================= */
async function renderStats() {
  const el = $('#view-stats');
  const t = totals();
  const hist = await db.getMeta('portfolio', []);
  const last = await db.getMeta('lastRefresh', null);
  const pl = t.invested ? t.value - t.invested : null;
  const first = hist[0];
  const since = first && first.v ? (t.value - first.v) / first.v : null;

  const top = [...state.items].sort((a, b) => (unitPrice(b) ?? 0) - (unitPrice(a) ?? 0)).slice(0, 10);
  const withChg = state.items.map(i => ({ i, c: itemChange(i) })).filter(x => x.c != null);
  const gainers = [...withChg].sort((a, b) => b.c - a.c).filter(x => x.c > 0).slice(0, 5);
  const losers = [...withChg].sort((a, b) => a.c - b.c).filter(x => x.c < 0).slice(0, 5);

  const mini = ({ i }) => collectionRow(i);
  el.innerHTML = `
    <div class="hero">
      <div class="label">Celková hodnota sbírky</div>
      <div class="hero-val">${money(t.value)}</div>
      <div>${since != null ? pct(since) + ' <span class="small muted">od ' + new Date(first.d).toLocaleDateString('cs-CZ') + '</span>' : ''}</div>
      <div class="hero-grid">
        <div><div class="label">Karet</div><b>${t.count}</b></div>
        <div><div class="label">Investováno</div><b>${t.invested ? money(t.invested) : '–'}</b></div>
        <div><div class="label">Zisk/ztráta</div><b class="${pl == null ? '' : pl >= 0 ? 'up' : 'down'}">${pl == null ? '–' : money(pl, { sign: true })}</b></div>
      </div>
      ${t.count && t.priced < t.count ? `<p class="small muted">${t.count - t.priced} ks bez ceny na Cardmarketu</p>` : ''}
    </div>
    <button class="btn primary full" id="btn-refresh-big">↻ Aktualizovat ceny <span class="small">(${timeAgo(last)})</span></button>

    <h3 class="section-title">Vývoj hodnoty sbírky</h3>
    ${lineChart(hist.map(h => ({ d: h.d, v: h.v })), { height: 180, fmt: (v) => money(v), empty: 'Graf se začne kreslit po pár dnech používání.' })}

    ${gainers.length ? `<h3 class="section-title">Nejvíc rostou <span class="small muted">(7 vs. 30 dní)</span></h3><div class="list">${gainers.map(mini).join('')}</div>` : ''}
    ${losers.length ? `<h3 class="section-title">Nejvíc klesají</h3><div class="list">${losers.map(mini).join('')}</div>` : ''}
    ${top.length ? `<h3 class="section-title">Nejcennější karty</h3><div class="list">${top.map(i => collectionRow(i)).join('')}</div>` : ''}
  `;
  $('#btn-refresh-big').addEventListener('click', () => refreshAll());
}

/* =========================================================
   NASTAVENÍ
   ========================================================= */
async function renderSettings() {
  const el = $('#view-settings');
  const s = state.settings;
  let persisted = null;
  try { persisted = await navigator.storage?.persisted?.(); } catch { /* */ }
  el.innerHTML = `
    <section class="card-box">
      <h3>Měna</h3>
      <div class="seg" id="cur">
        <button data-v="EUR" class="${s.currency === 'EUR' ? 'on' : ''}">EUR €</button>
        <button data-v="CZK" class="${s.currency === 'CZK' ? 'on' : ''}">CZK Kč</button>
      </div>
      <label>Kurz EUR → CZK
        <div class="inline"><input id="rate" type="number" step="0.01" value="${s.rate}" inputmode="decimal"><button class="btn ghost" id="rate-fetch">Načíst aktuální</button></div>
      </label>
    </section>
    <section class="card-box">
      <h3>eBay</h3>
      <label>Hledat prodané na
        <select id="ebay">${['ebay.com', 'ebay.de', 'ebay.co.uk', 'ebay.fr', 'ebay.it'].map(d => `<option ${d === s.ebay ? 'selected' : ''}>${d}</option>`).join('')}</select>
      </label>
    </section>
    <section class="card-box">
      <h3>Ceny</h3>
      <label class="switch"><input type="checkbox" id="auto" ${s.autoRefresh ? 'checked' : ''}> Automaticky aktualizovat ceny při otevření (1× denně)</label>
      <p class="small muted">Ceny: Cardmarket trend (EUR) a TCGplayer (USD) přes TCGdex API. Historie cen se ukládá jen ve vašem telefonu.</p>
    </section>
    <section class="card-box">
      <h3>Sbírky / složky</h3>
      <div class="cols">${state.collections.map((c, i) => `<div class="col-row"><span>${esc(c)}</span>${i ? `<button class="icon-btn danger" data-del-col="${esc(c)}">🗑</button>` : ''}</div>`).join('')}</div>
      <form id="col-form" class="inline"><input name="n" placeholder="Nová sbírka, např. Na prodej" required><button class="btn ghost">Přidat</button></form>
    </section>
    <section class="card-box">
      <h3>Záloha dat</h3>
      <p class="small muted">Data jsou uložená jen v tomto prohlížeči. Pravidelně si stáhněte zálohu – hlavně na iPhonu, kde systém může data webových appek smazat.
      ${persisted === true ? '<br>✅ Trvalé úložiště je povolené.' : persisted === false ? '<br>⚠️ Trvalé úložiště není potvrzené.' : ''}</p>
      <div class="inline">
        <button class="btn ghost" id="exp">⬇ Stáhnout zálohu</button>
        <label class="btn ghost file-btn">⬆ Obnovit ze zálohy<input type="file" id="imp" accept="application/json,.json" hidden></label>
      </div>
      <button class="btn danger-ghost full mt8" id="wipe">Smazat všechna data</button>
    </section>
    <p class="small muted center">KartoScan · data karet a cen: <a href="https://tcgdex.dev" target="_blank" rel="noopener">TCGdex</a>.<br>Není spojeno s Nintendo, The Pokémon Company, Cardmarket ani eBay.</p>
  `;
  $$('#cur button').forEach(b => b.addEventListener('click', async () => { s.currency = b.dataset.v; await saveSettings(); render(); }));
  $('#rate').addEventListener('change', async (e) => { const v = parseFloat(e.target.value); if (v > 0) { s.rate = v; await saveSettings(); render(); } });
  $('#rate-fetch').addEventListener('click', async () => {
    try { s.rate = +(await api.fetchEurCzk()).toFixed(3); await saveSettings(); toast(`Kurz: ${s.rate} Kč/€`); render(); }
    catch { toast('Kurz se nepodařilo načíst'); }
  });
  $('#ebay').addEventListener('change', async (e) => { s.ebay = e.target.value; await saveSettings(); });
  $('#auto').addEventListener('change', async (e) => { s.autoRefresh = e.target.checked; await saveSettings(); });
  $('#col-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const n = e.target.n.value.trim();
    if (n && !state.collections.includes(n)) { state.collections.push(n); await saveCollections(); render(); }
  });
  $$('[data-del-col]').forEach(b => b.addEventListener('click', async () => {
    const c = b.dataset.delCol;
    const cnt = state.items.filter(i => i.collection === c).length;
    if (!confirm(cnt ? `Sbírka „${c}“ obsahuje ${cnt} položek. Přesunout je do „${state.collections[0]}“ a sbírku smazat?` : `Smazat sbírku „${c}“?`)) return;
    for (const it of state.items.filter(i => i.collection === c)) { it.collection = state.collections[0]; await db.put('items', it); }
    state.collections = state.collections.filter(x => x !== c);
    await saveCollections(); render();
  }));
  $('#exp').addEventListener('click', exportData);
  $('#imp').addEventListener('change', importData);
  $('#wipe').addEventListener('click', async () => {
    if (!confirm('Opravdu smazat celou sbírku a historii cen? Tohle nejde vrátit.')) return;
    for (const s of db.STORES) await db.clear(s);
    location.reload();
  });
}

async function exportData() {
  const data = {
    app: 'kartoscan', version: 1, exportedAt: new Date().toISOString(),
    items: state.items,
    prices: await db.getAll('prices'),
    settings: state.settings, collections: state.collections,
    portfolio: await db.getMeta('portfolio', []),
  };
  const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `kartoscan-zaloha-${today()}.json`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

async function importData(e) {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    if (data.app !== 'kartoscan' || !Array.isArray(data.items)) throw new Error('Neplatný soubor');
    if (!confirm(`Obnovit ${data.items.length} položek ze zálohy? Současná data se nahradí.`)) return;
    await db.clear('items'); await db.clear('prices');
    await db.putMany('items', data.items);
    if (Array.isArray(data.prices)) await db.putMany('prices', data.prices);
    if (data.settings) await db.setMeta('settings', data.settings);
    if (data.collections) await db.setMeta('collections', data.collections);
    if (data.portfolio) await db.setMeta('portfolio', data.portfolio);
    toast('Záloha obnovena');
    await loadAll();
    render();
  } catch (err) {
    toast('Import selhal: ' + err.message);
  } finally { e.target.value = ''; }
}

/* =========================================================
   Spodní panel, toast
   ========================================================= */
function openSheet(html) {
  $('#sheet-body').innerHTML = html;
  $('#sheet').hidden = false;
  document.body.classList.add('sheet-open');
  $('#sheet-body').scrollTop = 0;
  history.pushState({ sheet: true }, '');
}
function setSheet(html) { $('#sheet-body').innerHTML = html; }
function closeSheet(fromPop = false) {
  if ($('#sheet').hidden) return;
  $('#sheet').hidden = true;
  document.body.classList.remove('sheet-open');
  if (!fromPop && history.state?.sheet) history.back();
  render();
}
window.addEventListener('popstate', () => closeSheet(true));

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 2600);
}

/* =========================================================
   Start
   ========================================================= */
function bind() {
  $$('.tabbar button').forEach(b => b.addEventListener('click', () => go(b.dataset.view)));
  $('#btn-refresh').addEventListener('click', () => refreshAll());
  $('#sheet-close').addEventListener('click', () => closeSheet());
  $('#sheet-backdrop').addEventListener('click', () => closeSheet());
  $('#btn-shoot').addEventListener('click', () => {
    const v = $('#video');
    if (!v.videoWidth) { $('#file-in').click(); return; }
    handleCapture(scan.captureGuide(v, $('#guide')));
  });
  $('#file-in').addEventListener('change', async (e) => {
    const f = e.target.files[0];
    if (f) handleCapture(await scan.imageFileToCanvas(f));
    e.target.value = '';
  });
  let torch = false;
  $('#btn-torch').addEventListener('click', async () => {
    torch = !torch;
    const ok = await scan.toggleTorch(torch).catch(() => false);
    if (!ok) { torch = false; toast('Svítilna není na tomto zařízení dostupná'); }
    $('#btn-torch').classList.toggle('on', torch);
  });
  $('#search-form').addEventListener('submit', manualSearch);
  // delegace kliků na karty / sety kdekoli
  document.addEventListener('click', (e) => {
    const c = e.target.closest('[data-card]');
    if (c) { openCard(c.dataset.card); return; }
    const s = e.target.closest('[data-set]');
    if (s) openSet(s.dataset.set);
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) scan.stopCamera();
    else if (state.view === 'scan' && $('#sheet').hidden) startScanner();
  });
}

async function main() {
  bind();
  await loadAll();
  go(state.items.length ? 'collection' : 'scan');
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {});
  try { await navigator.storage?.persist?.(); } catch { /* */ }
  api.getSets().catch(() => {});
  const last = await db.getMeta('lastRefresh', 0);
  if (state.settings.autoRefresh && state.items.length && Date.now() - last > 20 * 3600 * 1000 && navigator.onLine) {
    refreshAll({ silent: true });
  }
}

main();
