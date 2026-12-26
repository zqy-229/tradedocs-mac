/* =============================================================
 * 定制版七号：常用单位偏好（单位列表 / 默认单位）
 * 存在 localStorage，离线可用；内置列表只是初始值，用户可增删、改默认。
 * 不删除历史单据里已经用过的单位，只影响下拉建议与新空白行默认值。
 * ============================================================= */
import {
  UNITS, PACK_UNITS, WEIGHT_UNITS, MEAS_UNITS,
  DEFAULT_PACK_UNIT, DEFAULT_WEIGHT_UNIT, DEFAULT_MEAS_UNIT,
} from './templates.js';

const STORE_KEY = 'tradedocs-pro7-unit-prefs-v1';

export const UNIT_GROUP_KEYS = ['unit', 'packUnit', 'weightUnit', 'measUnit'];
export const UNIT_GROUP_DEFS = {
  unit: { label: '数量单位', hint: '明细表的 Unit 列', fallback: 'pc', initial: UNITS },
  packUnit: { label: '包装单位', hint: '件数 / 箱数列', fallback: DEFAULT_PACK_UNIT, initial: PACK_UNITS },
  weightUnit: { label: '重量单位', hint: '毛重 / 净重列', fallback: DEFAULT_WEIGHT_UNIT, initial: WEIGHT_UNITS },
  measUnit: { label: '体积单位', hint: '体积列；cm 会切换成长×宽×高输入', fallback: DEFAULT_MEAS_UNIT, initial: MEAS_UNITS },
};

const clean = (v) => String(v == null ? '' : v).trim();
const uniq = (arr) => [...new Set((Array.isArray(arr) ? arr : []).map(clean).filter(Boolean))];

function fresh() {
  const out = {};
  for (const k of UNIT_GROUP_KEYS) out[k] = { list: uniq(UNIT_GROUP_DEFS[k].initial), default: UNIT_GROUP_DEFS[k].fallback };
  return out;
}

/** 读当前偏好（永远返回完整四组：单位、包装、重量、体积） */
export function getUnitPrefs() {
  const base = fresh();
  try {
    const raw = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
    if (!raw || typeof raw !== 'object') return base;
    for (const k of UNIT_GROUP_KEYS) {
      const r = raw[k];
      if (!r || typeof r !== 'object') continue;
      if (Array.isArray(r.list)) {
        const list = uniq(r.list);
        if (list.length) base[k].list = list;
      }
      const def = clean(r.default);
      if (def) {
        if (!base[k].list.includes(def)) base[k].list.push(def);
        base[k].default = def;
      }
      if (!base[k].list.includes(base[k].default)) base[k].default = base[k].list[0] || UNIT_GROUP_DEFS[k].fallback;
    }
  } catch (err) { /* localStorage 不可用时退回内置列表 */ }
  return base;
}

export function saveUnitPrefs(prefs) {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(prefs)); return true; } catch (err) { return false; }
}

/** 默认单位排第一，其余按当前列表顺序（下拉建议 / 对话框都用这个顺序） */
export function orderedUnitList(kind) {
  const g = getUnitPrefs()[kind];
  if (!g) return [];
  return [g.default, ...g.list.filter((x) => x !== g.default)];
}

/** 给“当前值不在列表里”的老单据也保留一个候选项 */
export function unitChoices(kind, current) {
  const arr = orderedUnitList(kind);
  const cur = clean(current);
  if (cur && !arr.includes(cur)) arr.push(cur);
  return arr;
}

export function getDefaultUnit(kind) {
  const g = getUnitPrefs()[kind];
  return (g && g.default) || UNIT_GROUP_DEFS[kind].fallback;
}

/** 返回 'added' | 'exists' | 'empty' */
export function addUnit(kind, value) {
  if (!UNIT_GROUP_DEFS[kind]) return 'empty';
  const v = clean(value);
  if (!v) return 'empty';
  const prefs = getUnitPrefs();
  if (prefs[kind].list.includes(v)) return 'exists';
  prefs[kind].list.push(v);
  saveUnitPrefs(prefs);
  return 'added';
}

/** 删除一个候选单位；至少保留一个，删到默认时把默认挪给剩下的第一个 */
export function removeUnit(kind, value) {
  if (!UNIT_GROUP_DEFS[kind]) return { ok: false, reason: 'empty' };
  const v = clean(value);
  const prefs = getUnitPrefs();
  const list = prefs[kind].list.filter((x) => x !== v);
  if (list.length === prefs[kind].list.length) return { ok: false, reason: 'missing' };
  if (!list.length) return { ok: false, reason: 'last' };
  prefs[kind].list = list;
  if (prefs[kind].default === v) prefs[kind].default = list[0];
  saveUnitPrefs(prefs);
  return { ok: true, newDefault: prefs[kind].default };
}

export function setDefaultUnit(kind, value) {
  if (!UNIT_GROUP_DEFS[kind]) return false;
  const v = clean(value);
  if (!v) return false;
  const prefs = getUnitPrefs();
  if (!prefs[kind].list.includes(v)) prefs[kind].list.push(v);
  prefs[kind].default = v;
  saveUnitPrefs(prefs);
  return true;
}

export function resetUnitPrefs() {
  try { localStorage.removeItem(STORE_KEY); } catch (err) { /* 忽略 */ }
  return fresh();
}
