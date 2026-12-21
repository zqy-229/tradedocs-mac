/* =============================================================
 * 跨电脑同步：选择性导出 + 智能合并导入
 *
 * 三条原则（对应客户提的三个问题）：
 *   ① 导入不会覆盖别的电脑上"自己建的单据"——按 id 判断是不是同一条；
 *   ② 可以只导出需要的那几张单 / 那个客户；
 *   ③ 导入前给出预览（新增 / 更新 / 跳过 / 冲突），并自动留一份快照可撤销。
 *
 * id 说明：单据/资料库的 id 是创建时随机生成的（uid），不是单据编号；
 *   - 两台电脑各自新建 → id 不同 → 合并时都保留
 *   - 同一张单从 A 传到 B → id 相同 → 视为同一条，比 updatedAt
 * ============================================================= */

import * as db from './db.js';
import { STORES } from './db.js';

export const IMPORT_MODES = {
  ADD_ONLY: 'add',
  MERGE: 'merge',
  REPLACE: 'replace',
};

export const MODE_LABEL = {
  add: '仅新增（本机已有的不动）',
  merge: '合并（同一条以修改时间新的为准）',
  replace: '覆盖（整体替换，仅用于换电脑）',
};

/** 参与导入/导出的数据仓库（历史快照与输入历史不参与同步） */
export const SYNC_STORES = [
  { name: STORES.docs, label: '单据', key: 'id', time: 'updatedAt' },
  { name: STORES.customers, label: '客户', key: 'id', time: 'updatedAt' },
  { name: STORES.products, label: '产品', key: 'id', time: 'updatedAt' },
  { name: STORES.clauses, label: '条款', key: 'id', time: 'updatedAt' },
  { name: STORES.banks, label: '银行', key: 'id', time: 'updatedAt' },
  { name: STORES.profiles, label: '常用公司', key: 'id', time: 'updatedAt' },
];

const LIB_STORES = SYNC_STORES.filter((s) => s.name !== STORES.docs);

/* ---------------- 导出 ---------------- */

/**
 * 选择性导出
 * @param {object} opts { types?: string[], from?: 'YYYY-MM-DD', to?: string, customerId?: string,
 *                        includeLibraries?: boolean, includeSettings?: boolean }
 */
export async function buildSelectivePackage(opts = {}) {
  const {
    types = null,
    from = '',
    to = '',
    customerId = '',
    includeLibraries = true,
    includeSettings = false,
    docIds = null,
  } = opts;

  const docsAll = await db.getAll(STORES.docs);
  const idSet = Array.isArray(docIds) && docIds.length ? new Set(docIds) : null;
  const docs = docsAll.filter((d) => {
    if (idSet) return idSet.has(d.id);
    if (types && types.length && !types.includes(d.type)) return false;
    if (customerId && d.customerId !== customerId && (d.buyer?.id || '') !== customerId) return false;
    const day = String(d.date || '').slice(0, 10);
    if (from && day && day < from) return false;
    if (to && day && day > to) return false;
    return true;
  });

  const data = { [STORES.docs]: docs };
  if (includeLibraries) {
    for (const s of LIB_STORES) data[s.name] = await db.getAll(s.name);
  }
  if (includeSettings) {
    data[STORES.settings] = await db.getAll(STORES.settings);
  }

  return {
    app: 'TradeDocs',
    kind: 'partial',
    schemaVersion: 2,
    exportedAt: new Date().toISOString(),
    scope: {
      types: types || null,
      from: from || '',
      to: to || '',
      customerId: customerId || '',
      includeLibraries,
    },
    data,
  };
}

/* ---------------- 分析（不写库） ---------------- */

/**
 * 分析导入包，给出「新增 / 更新 / 跳过 / 冲突」清单，不修改任何数据。
 */
export async function analyzePackage(payload, mode = IMPORT_MODES.MERGE) {
  if (!payload || !payload.data) throw new Error('备份文件格式不正确');

  const plan = { mode, stores: {}, docs: { add: [], update: [], skip: [], conflict: [] }, duplicateDocNo: [] };

  for (const s of SYNC_STORES) {
    const incoming = Array.isArray(payload.data[s.name]) ? payload.data[s.name] : [];
    if (!incoming.length) continue;
    const local = await db.getAll(s.name);
    const byKey = new Map(local.map((r) => [String(r[s.key]), r]));
    const bucket = { add: [], update: [], skip: [], conflict: [] };

    for (const row of incoming) {
      const k = String(row[s.key]);
      const cur = byKey.get(k);
      if (!cur) { bucket.add.push(row); continue; }
      if (mode === IMPORT_MODES.ADD_ONLY) { bucket.skip.push(row); continue; }
      if (mode === IMPORT_MODES.REPLACE) { bucket.update.push(row); continue; }

      const tIn = Number(row[s.time]) || 0;
      const tCur = Number(cur[s.time]) || 0;
      if (tIn > tCur) bucket.update.push(row);
      else if (tIn === tCur) bucket.skip.push(row);
      else {
        // 本机更新：内容不同则记为"冲突"（保留本机，提示用户）
        if (JSON.stringify(row) !== JSON.stringify(cur)) bucket.conflict.push(row);
        else bucket.skip.push(row);
      }
    }
    plan.stores[s.name] = bucket;
  }

  // 单据编号重复检测（同号不同 id）
  const docsPlan = plan.stores[STORES.docs] || { add: [], update: [], skip: [], conflict: [] };
  const localDocs = await db.getAll(STORES.docs);
  const localNos = new Map(localDocs.map((d) => [String(d.docNo || ''), d]));
  const seen = new Set();
  for (const d of [...docsPlan.add, ...docsPlan.update]) {
    const no = String(d.docNo || '');
    if (!no) continue;
    const hitLocal = localNos.get(no);
    const hitBatch = seen.has(no);
    if ((hitLocal && hitLocal.id !== d.id) || hitBatch) {
      plan.duplicateDocNo.push({ docNo: no, id: d.id, localId: hitLocal && hitLocal.id !== d.id ? hitLocal.id : '' });
    }
    seen.add(no);
  }

  plan.docs = docsPlan;
  plan.summary = summarize(plan);
  return plan;
}

function summarize(plan) {
  const out = { add: 0, update: 0, skip: 0, conflict: 0 };
  for (const b of Object.values(plan.stores)) {
    out.add += b.add.length;
    out.update += b.update.length;
    out.skip += b.skip.length;
    out.conflict += b.conflict.length;
  }
  return out;
}

/* ---------------- 应用 ---------------- */

/**
 * 按分析结果写库。
 * @returns {object} 统计
 */
export async function applyPackage(payload, plan) {
  const mode = plan.mode;
  const stats = { add: 0, update: 0, skip: 0, conflict: 0, numbering: 0 };

  if (mode === IMPORT_MODES.REPLACE) {
    for (const s of SYNC_STORES) {
      const rows = Array.isArray(payload.data[s.name]) ? payload.data[s.name] : [];
      await db.clear(s.name);
      if (rows.length) await db.putAll(s.name, rows);
      stats.update += rows.length;
    }
    return stats;
  }

  for (const [name, bucket] of Object.entries(plan.stores)) {
    if (bucket.add.length) await db.putAll(name, bucket.add);
    if (mode !== IMPORT_MODES.ADD_ONLY && bucket.update.length) await db.putAll(name, bucket.update);
    stats.add += bucket.add.length;
    stats.update += mode === IMPORT_MODES.ADD_ONLY ? 0 : bucket.update.length;
    stats.skip += bucket.skip.length;
    stats.conflict += bucket.conflict.length;
  }

  /* 编号计数取两边较大值，避免导入后新建单据撞号 */
  try {
    const remoteSettings = Array.isArray(payload.data[STORES.settings]) ? payload.data[STORES.settings] : [];
    const remoteNum = remoteSettings.find((r) => r && r.key === 'numbering');
    const localNum = await db.getSetting('numbering', null);
    if (remoteNum && remoteNum.value && localNum) {
      const merged = { ...localNum };
      for (const [type, cfg] of Object.entries(remoteNum.value)) {
        const a = Number(localNum[type]?.next) || 1;
        const b = Number(cfg?.next) || 1;
        if (!merged[type]) merged[type] = { ...cfg };
        else merged[type] = { ...merged[type], next: Math.max(a, b) };
      }
      await db.setSetting('numbering', merged);
      stats.numbering = 1;
    }
  } catch { /* 编号合并失败不影响主流程 */ }

  return stats;
}

/* ---------------- 快照（撤销用） ---------------- */

/** 生成可撤销快照（完整导出） */
export async function snapshotNow() {
  return db.exportAll();
}

/** 用快照整体还原 */
export async function restoreSnapshot(snap) {
  if (!snap) throw new Error('没有可用快照');
  await db.importAll(snap, { merge: false });
}
