// Komunikace s TCGdex API (zdarma, bez klíče) + výpočty cen a odkazy na trhy.
import { db } from './db.js';

const BASE = 'https://api.tcgdex.net/v2/en';
const SETS_TTL = 3 * 24 * 3600 * 1000;

async function getJSON(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`API ${res.status}`);
  return res.json();
}

/* ---------- Sety (expanze) ---------- */
let setsCache = null;
export async function getSets(force = false) {
  if (setsCache && !force) return setsCache;
  const cached = await db.getMeta('sets');
  if (cached && !force && Date.now() - cached.at < SETS_TTL) {
    setsCache = cached.list;
    return setsCache;
  }
  try {
    const list = await getJSON(`${BASE}/sets`);
    setsCache = list.map((s, i) => ({
      id: s.id, name: s.name, logo: s.logo || null, symbol: s.symbol || null,
      official: s.cardCount?.official ?? null, total: s.cardCount?.total ?? null, order: i,
    }));
    await db.setMeta('sets', { at: Date.now(), list: setsCache });
  } catch (e) {
    if (cached) setsCache = cached.list; else throw e;
  }
  return setsCache;
}

export async function setsMap() {
  const sets = await getSets();
  return new Map(sets.map(s => [s.id, s]));
}

export async function getSetCards(setId) {
  const key = 'set:' + setId;
  const cached = await db.getMeta(key);
  if (cached && Date.now() - cached.at < SETS_TTL) return cached.data;
  try {
    const data = await getJSON(`${BASE}/sets/${encodeURIComponent(setId)}`);
    const slim = {
      id: data.id, name: data.name, logo: data.logo, cardCount: data.cardCount,
      releaseDate: data.releaseDate,
      cards: (data.cards || []).map(c => ({ id: c.id, localId: c.localId, name: c.name, image: c.image })),
    };
    await db.setMeta(key, { at: Date.now(), data: slim });
    return slim;
  } catch (e) {
    if (cached) return cached.data;
    throw e;
  }
}

/* ---------- Karty ---------- */
export function setIdFromCardId(cardId) {
  const i = cardId.lastIndexOf('-');
  return i > 0 ? cardId.slice(0, i) : cardId;
}

export function imageUrl(image, quality = 'low') {
  if (!image) return null;
  return `${image}/${quality}.webp`;
}

// Načte plná data karty (včetně cen). Při výpadku sítě vrátí poslední uloženou verzi.
export async function getCard(cardId, { fresh = false } = {}) {
  const cached = await db.get('cards', cardId);
  if (cached && !fresh && Date.now() - (cached._at || 0) < 6 * 3600 * 1000) return cached;
  try {
    const c = await getJSON(`${BASE}/cards/${encodeURIComponent(cardId)}`);
    const card = {
      id: c.id, localId: c.localId, name: c.name, image: c.image || null,
      rarity: c.rarity || null, category: c.category || null, illustrator: c.illustrator || null,
      hp: c.hp || null, types: c.types || null,
      set: c.set ? { id: c.set.id, name: c.set.name, logo: c.set.logo || null, symbol: c.set.symbol || null,
        official: c.set.cardCount?.official ?? null, total: c.set.cardCount?.total ?? null } : null,
      variants: c.variants || null,
      pricing: c.pricing || null,
      _at: Date.now(),
    };
    await db.put('cards', card);
    await recordPrice(card);
    return card;
  } catch (e) {
    if (cached) return cached;
    throw e;
  }
}

// Vyhledání karet podle jména a/nebo čísla.
export async function searchCards({ name, number }) {
  const params = new URLSearchParams();
  if (name) params.set('name', name.trim());
  if (number) params.set('localId', 'eq:' + localIdVariants(number).join('|'));
  if (![...params.keys()].length) return [];
  const list = await getJSON(`${BASE}/cards?${params.toString()}`);
  return Array.isArray(list) ? list : [];
}

export function localIdVariants(num) {
  const raw = String(num).trim().toUpperCase().replace(/\s+/g, '');
  const m = raw.match(/^([A-Z]*)(\d+)$/);
  if (!m) return [raw];
  const [, prefix, digits] = m;
  const n = String(parseInt(digits, 10));
  const out = new Set([prefix + n, prefix + n.padStart(2, '0'), prefix + n.padStart(3, '0')]);
  // promo karty bývají v databázi někdy i bez prefixu
  if (prefix) [n, n.padStart(2, '0'), n.padStart(3, '0')].forEach(v => out.add(v));
  return [...out];
}

/* ---------- Ceny ---------- */
// Vrátí cenu v EUR (Cardmarket trend) pro danou variantu, případně null.
export function cmPrice(pricing, variant = 'normal', field = 'trend') {
  const cm = pricing?.cardmarket;
  if (!cm) return null;
  const holo = variant === 'holo' || variant === 'reverse';
  const pick = (k) => (typeof cm[k] === 'number' && cm[k] > 0 ? cm[k] : null);
  if (holo) return pick(`${field}-holo`) ?? pick(field);
  return pick(field) ?? pick(`${field}-holo`);
}

export function tcpPrice(pricing, variant = 'normal') {
  const t = pricing?.tcgplayer;
  if (!t) return null;
  const order = variant === 'reverse' ? ['reverse', 'reverse-holofoil', 'reverseHolofoil', 'holo', 'normal']
    : variant === 'holo' ? ['holo', 'holofoil', 'normal', 'reverse']
    : ['normal', 'holo', 'holofoil', 'reverse'];
  for (const k of order) {
    const v = t[k];
    if (v && typeof v.marketPrice === 'number') return v.marketPrice;
    if (v && typeof v.midPrice === 'number') return v.midPrice;
  }
  for (const v of Object.values(t)) if (v && typeof v.marketPrice === 'number') return v.marketPrice;
  return null;
}

// Změna trhu podle Cardmarketu: průměr za 7 dní vs. průměr za 30 dní.
export function marketChange(pricing, variant = 'normal') {
  const a7 = cmPrice(pricing, variant, 'avg7');
  const a30 = cmPrice(pricing, variant, 'avg30');
  if (!a7 || !a30) return null;
  return (a7 - a30) / a30;
}

const today = () => new Date().toISOString().slice(0, 10);

// Uloží denní snímek ceny do vlastní historie (max 1 záznam za den).
export async function recordPrice(card) {
  if (!card?.pricing) return;
  const n = cmPrice(card.pricing, 'normal');
  const h = cmPrice(card.pricing, 'holo');
  const u = tcpPrice(card.pricing, 'normal');
  if (n == null && h == null && u == null) return;
  const rec = (await db.get('prices', card.id)) || { cardId: card.id, history: [] };
  const d = today();
  const entry = { d, n, h, u };
  const last = rec.history[rec.history.length - 1];
  if (last && last.d === d) rec.history[rec.history.length - 1] = entry;
  else rec.history.push(entry);
  if (rec.history.length > 1000) rec.history = rec.history.slice(-1000);
  rec.updated = Date.now();
  await db.put('prices', rec);
}

export function historySeries(rec, variant = 'normal') {
  if (!rec?.history) return [];
  const key = variant === 'normal' ? 'n' : 'h';
  return rec.history
    .map(e => ({ d: e.d, v: e[key] ?? (key === 'h' ? e.n : e.h) }))
    .filter(e => typeof e.v === 'number');
}

/* ---------- Odkazy ---------- */
export function cardmarketUrl(card) {
  const q = card.name;
  return `https://www.cardmarket.com/en/Pokemon/Products/Search?searchString=${encodeURIComponent(q)}`;
}

export function ebaySoldUrl(card, domain = 'ebay.com') {
  const parts = [card.name];
  const official = card.set?.official;
  if (card.localId) parts.push(official ? `${card.localId}/${official}` : card.localId);
  if (card.set?.name) parts.push(card.set.name);
  const q = encodeURIComponent(parts.join(' '));
  return `https://www.${domain}/sch/i.html?_nkw=${q}&LH_Sold=1&LH_Complete=1&_sop=13`;
}

/* ---------- Kurz EUR/CZK ---------- */
export async function fetchEurCzk() {
  const urls = [
    'https://api.frankfurter.dev/v1/latest?base=EUR&symbols=CZK',
    'https://api.frankfurter.app/latest?from=EUR&to=CZK',
  ];
  for (const u of urls) {
    try {
      const r = await getJSON(u);
      if (r?.rates?.CZK) return r.rates.CZK;
    } catch { /* zkusit další */ }
  }
  throw new Error('Kurz se nepodařilo načíst');
}
