/* =============================================================
 * 定制版七号：阶梯报价（矩阵）公共逻辑
 *
 * 设计（1.0.19 起）：
 *   · 产品库只存物料基本信息（不含阶梯价）
 *   · 阶梯报价做在「报价单」上：
 *       doc.tierPricing = true
 *       doc.tierQs      = [50, 2500, 5000, 10000]   ← 数量档（列）
 *       item.tierPrices = [200, 180, 165, 154]       ← 每档对应单价（和 tierQs 同下标）
 *       item.process    = 'cnc加工'                  ← 加工内容
 *   · item.priceTiers 由矩阵自动折算（达到某数量 → 用该档价），
 *     供「同客户上次报价」与「后续下单按数量落档」使用。
 * ============================================================= */
import { num } from './util.js';

/** 开启阶梯报价时默认的数量档 */
export const PRO7_DEFAULT_TIER_QS = [50, 2500, 5000, 10000];

/** 是否「阶梯报价单」：只有报价单支持，其它单据（PI / CI / 合同…）仍按普通单价 */
export function pro7IsTierQuote(doc) {
  return !!(doc && doc.type === 'quotation' && doc.tierPricing === true);
}

/** 当前的阶梯列：[{ i: 下标, q: 数量 }]；老数据没有 tierQs 时给默认四档 */
export function pro7TierCols(doc) {
  const qs = doc && Array.isArray(doc.tierQs) && doc.tierQs.length ? doc.tierQs : PRO7_DEFAULT_TIER_QS;
  return qs.map((q, i) => ({ i, q: num(q) }));
}

/**
 * 把一行商品的矩阵价折算成「达到某数量取某价」的阶梯数组。
 * 只收数量 > 0 且单价 > 0 的格子。
 */
export function pro7TiersFromMatrix(doc, it) {
  const out = [];
  const qs = doc && Array.isArray(doc.tierQs) ? doc.tierQs : [];
  qs.forEach((q, i) => {
    const qq = num(q);
    const p = it && Array.isArray(it.tierPrices) ? num(it.tierPrices[i]) : 0;
    if (qq > 0 && p > 0) out.push({ min: qq, price: p });
  });
  out.sort((a, b) => a.min - b.min);
  return out;
}

export function pro7SyncItemTiers(doc, it) {
  if (!it) return;
  it.priceTiers = pro7TiersFromMatrix(doc, it);
}

export function pro7SyncDocTiers(doc) {
  if (!doc) return;
  (doc.items || []).forEach((it) => pro7SyncItemTiers(doc, it));
}

/** 一行商品身上的阶梯记忆（只保留有效档位，按数量升序） */
export function pro7ItemPriceMemory(it) {
  const arr = Array.isArray(it && it.priceTiers) ? it.priceTiers : [];
  return arr
    .filter((t) => t && num(t.min) > 0 && num(t.price) > 0)
    .map((t) => ({ min: num(t.min), price: num(t.price) }))
    .sort((a, b) => a.min - b.min);
}

/** 取一行的阶梯记忆；老数据 priceTiers 为空时，从矩阵（数量档 × 各档价格）补算 */
export function pro7ItemPriceMemoryFromDoc(owner, it) {
  const direct = pro7ItemPriceMemory(it);
  if (direct.length) return direct;
  if (owner && Array.isArray(owner.tierQs) && it && Array.isArray(it.tierPrices) && it.tierPrices.length) {
    return pro7TiersFromMatrix(owner, it);
  }
  return [];
}

export function pro7DocHasPriceMemory(doc) {
  if (!doc || !Array.isArray(doc.items)) return false;
  return doc.items.some((it) => pro7ItemPriceMemoryFromDoc(doc, it).length > 0);
}

/** 同一客户的其它单据，按最近编辑时间排序（不含当前单据） */
export function pro7CustomerMemoryCandidates(doc, docs) {
  const key = String((doc && doc.buyer && doc.buyer.companyName) || '').trim().toLowerCase();
  if (!key) return [];
  return (Array.isArray(docs) ? docs : [])
    .filter((x) => x && x.id !== doc.id && String((x.buyer && x.buyer.companyName) || '').trim().toLowerCase() === key)
    .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
}

/**
 * 该客户最近一条「带价格记忆」的记录：
 *   · 优先该客户最近一张带阶梯记忆的报价单（价格梯度通常是在这里维护的）
 *   · 其次任意一张有价格记忆的同客户单据
 *   · 最后才是该客户最近一张报价单（普通单价也可以沿用）
 */
export function pro7BestCustomerMemoryDoc(doc, docs) {
  const list = pro7CustomerMemoryCandidates(doc, docs);
  return list.find((x) => pro7IsTierQuote(x) && pro7DocHasPriceMemory(x))
    || list.find((x) => x.type === 'quotation' && pro7DocHasPriceMemory(x))
    || list.find((x) => pro7DocHasPriceMemory(x))
    || list.find((x) => x.type === 'quotation')
    || null;
}

/**
 * 初始化 / 补齐一行的矩阵价。
 *   · 已有矩阵价（重新开启阶梯报价）→ 保留
 *   · 旧 priceTiers（「数量=单价」）→ 按各列数量取对应档
 *   · 都没有 → 用基础单价填充
 * 同时补上「加工内容」（旧数据从规格/补充说明带过来）。
 */
export function pro7InitItemTier(doc, it, basePrice) {
  if (!doc || !it) return;
  if (!Array.isArray(doc.tierQs) || !doc.tierQs.length) doc.tierQs = PRO7_DEFAULT_TIER_QS.slice();
  if (!Array.isArray(it.tierPrices)) it.tierPrices = [];
  const old = Array.isArray(it.priceTiers) ? it.priceTiers.slice().sort((a, b) => num(a.min) - num(b.min)) : [];
  doc.tierQs.forEach((q, i) => {
    const cur = it.tierPrices[i];
    if (cur !== undefined && cur !== null && cur !== '') return;
    let p = 0;
    const qq = num(q);
    if (old.length) {
      let hit = null;
      for (const t of old) if (qq >= num(t.min)) hit = t;
      if (hit) p = num(hit.price);
    }
    if (!p) p = num(basePrice !== undefined ? basePrice : it.unitPrice);
    it.tierPrices[i] = p > 0 ? p : '';
  });
  if (it.tierPrices.length > doc.tierQs.length) it.tierPrices.length = doc.tierQs.length;
  if (!String(it.process || '').trim()) it.process = String(it.size || it.specNote || '');
  pro7SyncItemTiers(doc, it);
}

/** 打开「阶梯报价」：保证列存在，并把每一行的矩阵价初始化 */
export function pro7EnableTier(doc) {
  if (!doc) return;
  if (!Array.isArray(doc.tierQs) || !doc.tierQs.length) doc.tierQs = PRO7_DEFAULT_TIER_QS.slice();
  (doc.items || []).forEach((it) => {
    // 已经填好的矩阵价保留；空槽再按旧阶梯 / 基础价初始化
    pro7InitItemTier(doc, it, it.unitPrice);
    pro7SyncItemTiers(doc, it);
  });
  doc.tierPricing = true;
}

/** 关闭「阶梯报价」：矩阵里的数据保留（重新开启还在）。
 *  1.0.23 起把矩阵折算成 priceTiers 留在行上 → 普通模式下填数量也能自动按档取价。 */
export function pro7DisableTier(doc) {
  if (!doc) return;
  doc.tierPricing = false;
  pro7SyncDocTiers(doc);
}

/**
 * 兜底整理阶梯矩阵的形状（1.0.23）：
 *   · 不论单据是从历史/备份/复制/套用哪种方式来的，只要有 tierPricing，
 *     每个商品行的 tierPrices 一定补齐到和 tierQs 同长度
 *   · 如果整行 tierPrices 全空、但行上还带着旧的 priceTiers，就按当时的数量档还原各档价
 * 这样就不会出现「明明开着阶梯报价，有时候某些列 / 某些行却是空的」。
 */
export function pro7EnsureTierShape(doc) {
  if (!doc || doc.type !== 'quotation' || !doc.tierPricing) return;
  if (!Array.isArray(doc.tierQs) || !doc.tierQs.length) doc.tierQs = PRO7_DEFAULT_TIER_QS.slice();
  const qs = doc.tierQs;
  (doc.items || []).forEach((it) => {
    if (!it) return;
    if (!Array.isArray(it.tierPrices)) it.tierPrices = [];
    const allEmpty = it.tierPrices.every((v) => v === '' || v === undefined || v === null);
    if (allEmpty) {
      const old = Array.isArray(it.priceTiers) ? it.priceTiers.slice().sort((a, b) => num(a.min) - num(b.min)) : [];
      qs.forEach((q, i) => {
        let p = 0;
        const qq = num(q);
        if (old.length) { let hit = null; for (const t of old) { if (qq >= num(t.min)) hit = t; } if (hit) p = num(hit.price); }
        if (!p) p = num(it.unitPrice) || 0;
        if (p > 0) it.tierPrices[i] = p;
      });
    }
    for (let i = 0; i < qs.length; i++) {
      if (it.tierPrices[i] === undefined || it.tierPrices[i] === null) it.tierPrices[i] = '';
    }
    if (it.tierPrices.length > qs.length) it.tierPrices.length = qs.length;
    pro7SyncItemTiers(doc, it);
  });
}

/** 在阶梯数组里按数量取对应档价；没有命中返回 null */
export function pro7TierPriceAtQty(priceTiers, qty) {
  const q = num(qty);
  const ts = Array.isArray(priceTiers) ? priceTiers.slice().sort((a, b) => num(b.min) - num(a.min)) : [];
  for (const t of ts) if (q >= num(t.min)) return num(t.price);
  return null;
}

/** 是否阶梯报价的一行有内容（用于过滤空行） */
export function pro7TierRowHasContent(it) {
  if (!it) return false;
  if (String(it.model || '').trim() || String(it.description || '').trim() || String(it.process || '').trim()) return true;
  return (Array.isArray(it.tierPrices) ? it.tierPrices : []).some((p) => num(p) > 0);
}
