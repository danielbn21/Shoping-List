import { blocks, fieldsOf } from './portals/xml.js';

// Promotions: the PromoFull files the chains publish next to their PriceFull files (in-store deals that are not in the shelf price).
// The parser follows the published format; chains differ in small ways (<Promotion> or <Sale>, date and hour in one field or two, items
// under <PromotionItems> or <Items>), so every field is optional and nothing is guessed: a deal that cannot be priced with certainty is
// kept as information (its description) and never changes a total.
const round2 = (n) => Math.round(n * 100) / 100;
const num = (s) => { const n = Number(String(s ?? '').trim()); return Number.isFinite(n) ? n : 0; };

/* ---------- dates: the files carry Israeli local time ---------- */
const zone = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Jerusalem', hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
function offsetAt(ms) {
  const p = Object.fromEntries(zone.formatToParts(ms).map((x) => [x.type, Number(x.value)]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}
export function israelMs(y, mo, d, h = 0, mi = 0, s = 0) {
  const guess = Date.UTC(y, mo - 1, d, h, mi, s);
  try { return guess - offsetAt(guess - offsetAt(guess)); } catch { return guess; }
}
// "2026-11-30" (+ "23:59:00" in the same or the next field) or "30/11/2026" -> a time; a date without a time is the start or the end of that day.
export function promoTime(date, hour, endOfDay) {
  const text = String(date ?? '').trim();
  if (!text) return null;
  let y, mo, d, hh, mi, ss;
  let m = /(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2}))?)?/.exec(text);
  if (m) [, y, mo, d, hh, mi, ss] = m;
  else if ((m = /(\d{1,2})[/.](\d{1,2})[/.](\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/.exec(text))) { [, d, mo, y, hh, mi, ss] = m; }
  else return null;
  if (hh === undefined) { const t = /(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(String(hour ?? '')); if (t) [, hh, mi, ss] = t; }
  if (hh === undefined) { hh = endOfDay ? 23 : 0; mi = endOfDay ? 59 : 0; ss = endOfDay ? 59 : 0; }
  return israelMs(Number(y), Number(mo), Number(d), Number(hh), Number(mi ?? 0), Number(ss ?? 0));
}

/* ---------- one PromoFull file -> promotions ---------- */
export function parsePromoXml(xml) {
  const promos = [];
  for (const tag of ['Promotion', 'Sale']) {
    for (const inner of blocks(xml, tag)) {
      const cut = inner.search(/<(PromotionItems|Items)[\s>]/i);
      const head = cut < 0 ? inner : inner.slice(0, cut);
      const f = fieldsOf(head);
      const id = (f.promotionid || f.saleid || '').trim();
      if (!id) continue;
      const clubIds = [...head.matchAll(/<ClubId>\s*([^<\s]*)\s*<\/ClubId>/gi)].map((m) => m[1]);
      const items = [];
      if (cut >= 0) for (const it of blocks(inner.slice(cut), 'Item')) { const g = fieldsOf(it); const code = (g.itemcode || '').trim(); if (code) items.push({ code, gift: g.isgiftitem === '1' }); }
      if (!items.length) continue;
      promos.push({
        id, description: (f.promotiondescription || f.saledescription || '').replace(/\s+/g, ' ').trim().slice(0, 200),
        startAt: promoTime(f.promotionstartdate, f.promotionstarthour, false), endAt: promoTime(f.promotionenddate, f.promotionendhour, true),
        minQty: num(f.minqty), maxQty: num(f.maxqty), dealPrice: num(f.discountedprice), rate: num(f.discountrate), minPurchase: num(f.minpurchaseamnt),
        // ClubId 0 (or none) is every customer; anything else is a members-only deal
        club: clubIds.length > 0 && !clubIds.includes('0'), coupon: /<AdditionalIsCoupon>\s*1/i.test(head), items,
      });
    }
  }
  return promos;
}

/* ---------- what a deal does to a line ---------- */
// A deal is priced only when it is a plain "N for a price" (DiscountedPrice for MinQty units, MinQty 1 = a reduced price), has no minimum
// basket, is not a coupon or gift, and the item is not sold by weight. A price more than 80% below the shelf price is treated as a
// misread file and left as information. Everything else is returned in `info` with its own description.
export function bestDeals(price, quantity, deals, { weighted = false } = {}) {
  const out = { open: null, club: null, info: [] };
  for (const d of deals) {
    if (d.gift) continue;
    const per = Math.round(d.min_qty);
    const plain = !weighted && !d.coupon && !(d.min_purchase > 0) && d.deal_price > 0 && per >= 1;
    if (!plain) { out.info.push(d); continue; }
    let bundles = Math.floor(quantity / per);
    if (d.max_qty > 0) bundles = Math.min(bundles, Math.floor(d.max_qty / per));
    const shelf = price * quantity, total = bundles * d.deal_price + (quantity - bundles * per) * price;
    if (bundles < 1 || d.deal_price < price * per * 0.2) { out.info.push(d); continue; } // quantity too small for the deal, or a price that looks misread
    if (!(shelf - total > 0.004)) continue;                                              // not cheaper than the shelf price
    const cand = { id: d.promo_id, description: d.description, per, dealPrice: d.deal_price, total: round2(total), saving: round2(shelf - total), endAt: d.end_at, club: !!d.club };
    const slot = d.club ? 'club' : 'open';
    if (!out[slot] || cand.saving > out[slot].saving) out[slot] = cand;
  }
  return out;
}

/* ---------- storage ---------- */
export function createPromos({ db, now = Date.now }) {
  const ins = db.prepare(`INSERT OR REPLACE INTO branch_promos(chain, store_id, promo_id, code, description, start_at, end_at, min_qty, max_qty, deal_price, discount_rate, min_purchase, club, coupon, gift)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  // A branch's promotions are replaced as a whole by every file: a deal that is gone from the file is gone.
  function replace(chain, storeId, promos) {
    let rows = 0;
    db.transaction(() => {
      db.prepare('DELETE FROM branch_promos WHERE chain = ? AND store_id = ?').run(chain, String(storeId));
      for (const p of promos) for (const it of p.items) { ins.run(chain, String(storeId), p.id, it.code, p.description, p.startAt, p.endAt, p.minQty, p.maxQty, p.dealPrice, p.rate, p.minPurchase, p.club ? 1 : 0, p.coupon ? 1 : 0, it.gift ? 1 : 0); rows++; }
    })();
    return rows;
  }
  // The deals that hold right now for a product at a branch (a deal that has ended is never shown, even before the next file arrives).
  const one = db.prepare('SELECT * FROM branch_promos WHERE chain = ? AND store_id = ? AND code = ? AND (start_at IS NULL OR start_at <= ?) AND (end_at IS NULL OR end_at >= ?)');
  const dealsFor = (chain, storeId, code, at = now()) => one.all(chain, String(storeId), String(code), at, at);
  const prune = () => db.prepare('DELETE FROM branch_promos WHERE NOT EXISTS (SELECT 1 FROM list_compare_stores s WHERE s.chain = branch_promos.chain AND s.branch_id = branch_promos.store_id)').run();
  return { replace, dealsFor, prune };
}
