/* =============================================================
 * 单据类型 × 左侧区块 可见性矩阵
 *
 * 依据：把每种单据真实渲染一遍，看它到底印了哪些内容（2026-11-23 实测）
 *   quotation/pi      : seller buyer bank terms remarks logi items
 *   contract          : seller buyer bank remarks logi items          （没有 terms，但有合同条款）
 *   ci                : seller buyer bank terms remarks logi items + preparedBy
 *   pl                : seller buyer terms logi items                 （无银行、无备注）
 *   bank（水单）      : seller buyer
 *   bill_of_lading    : seller remarks items                          （收货人/通知方是提单自己的字段）
 *   shipping_instruction: seller remarks items
 *   shipping_advice   : seller items
 *   declaration_elements: items                                       （只有表）
 *   customs_declaration : seller buyer remarks items
 *   其它证书 / 保险单 / 成本估算：全都有（走通用版式）
 *
 * 用法：form.js 渲染完表单后，把不在白名单里的区块隐藏掉。
 *   —— 只隐藏界面，数据照旧保存，切换单据类型不会丢内容。
 * ============================================================= */

/** 区块 key（与 form.js 里 section(key, ...) 一致） */
export const ALL_SECTION_KEYS = [
  'basic', 'seller', 'buyer', 'pricing', 'cols', 'logistics', 'terms',
  'quotationSign', 'contractSign', 'bank', 'containers',
];

const FULL = ['basic', 'seller', 'buyer', 'pricing', 'cols', 'logistics', 'terms', 'bank'];
const NO_BANK = FULL.filter((k) => k !== 'bank');

export const SECTION_MATRIX = {
  quotation: FULL,
  pi: FULL,
  contract: FULL,
  ci: FULL,
  pl: ['basic', 'seller', 'buyer', 'cols', 'logistics', 'terms'],
  bank: ['basic'],
  bill_of_lading: ['basic', 'seller', 'cols', 'terms'],
  shipping_instruction: ['basic', 'seller', 'cols', 'terms'],
  shipping_advice: ['basic', 'seller', 'cols'],
  certificate_of_origin: FULL,
  declaration_elements: ['basic', 'cols'],
  customs_declaration: ['basic', 'seller', 'buyer', 'pricing', 'cols', 'terms'],
  inspection_certificate: FULL,
  fumigation_certificate: FULL,
  beneficiary_certificate: FULL,
  shipper_letter_instruction: FULL,
  insurance_policy: FULL,
  cost_estimation: FULL,
  // 定制版三号的销售发票（专用表单，不走矩阵）
  sales_invoice: [],
};

/** 该单据类型允许显示的区块 */
export function allowedSections(type) {
  const list = SECTION_MATRIX[type];
  if (!list) return ALL_SECTION_KEYS;      // 没登记的类型：全显示，保持原样
  return list;
}

/** 是否有「买卖双方与银行」这些块 */
export function hasPartySections(type) {
  const a = allowedSections(type);
  return ['seller', 'buyer', 'bank'].some((k) => a.includes(k));
}

/** 是否有明细 */
export function hasItemsSection(type) {
  return type !== 'bank';
}
