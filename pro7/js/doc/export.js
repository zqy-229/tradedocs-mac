/* =============================================================
 * 多格式导出：Word (.docx) · Excel (.xlsx) · CSV · HTML
 *
 * 全部**零依赖**、纯前端生成，不联网、不装库：
 *   · Excel —— 手写 OOXML + ZIP，产出真 .xlsx（3 张工作表，数字是数字）
 *   · Word  —— 手写 WordprocessingML + ZIP，产出真 .docx（带表格样式）
 * 为什么不用老办法（Office HTML 存成 .doc）：
 *   实测 LibreOffice 直接拒收（要求 OLE compound document），
 *   真 Word 打开会弹「文件格式与扩展名不符」的警告，用户会以为文件坏了。
 * ============================================================= */

import { docMeta, itemColumns, columnsHiddenByRows } from '../core/schema.js';
import { otherFeeRows, amountInWords } from '../core/calc.js';
import { getTemplate, tableLabels } from '../core/templates.js';
import { t } from '../core/i18n.js';
import * as toast from '../ui/toast.js';
import { makeZip } from './zip.js';
import { buildDocumentXml, packDocx } from './docx.js';
import { THEME_DOC_VARS } from './render.js';

/* ============================ 通用小工具 ============================ */

/** 生成安全文件名（不含扩展名） */
export function baseFileName(doc, suffix = '') {
  const who = (doc.buyer && doc.buyer.companyName) || 'customer';
  return [doc.docNo || doc.type, who, suffix]
    .filter(Boolean)
    .join('_')
    .replace(/[\\/:*?"<>|\r\n\t]+/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80) || 'document';
}

/** 触发浏览器下载 */
function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function plainNumber(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function withUnit(v, unit, digits = 3) {
  const n = plainNumber(v);
  if (!n) return '';
  return `${Number(n.toFixed(Math.max(digits, 12)))} ${unit || ''}`.trim();
}

function humanType(type) {
  return t(`doc.${type}`);
}

/* ============================ 收集单据数据 ============================ */

/**
 * 把单据整理成结构化表格：Word / Excel / CSV 三种导出共用这一份数据
 */
export function collectDocData(doc) {
  const tpl = getTemplate(doc.docLang);
  const labels = tpl.label || {};
  const L = tableLabels(doc.docLang);
  const meta = docMeta(doc.type);
  // 必须传 doc：列集合由单据的显示开关决定，不传的话导出会和单据上看到的不一致。
  // 再滤掉「所有行都不需要」的列 —— 用户要的是整列不显示，导出里也不该有这一列。
  const drop = columnsHiddenByRows(doc);
  const cols = itemColumns(doc.type, doc).filter((c) => !drop.has(c.key));
  const packing = meta.mode === 'packing';

  /* --- 抬头信息 --- */
  const head = [];
  const push = (k, v) => { if (String(v || '').trim()) head.push([k, String(v)]); };
  const noLabel = {
    quotation: labels.quotationNo, pi: labels.piNo, contract: labels.contractNo,
    ci: labels.invoiceNo, pl: labels.plNo,
  }[doc.type] || labels.docNo;
  push(noLabel || 'No.', doc.docNo);
  push(labels.date || 'Date', doc.date);
  push(labels.validUntil || 'Valid Until', doc.validUntil);
  push(labels.incoterms || 'Incoterms', doc.incoterms);
  push(labels.destination || 'Destination', doc.destination);
  push(labels.loadingPort || 'Port of Loading', doc.loadingPort);
  push(labels.leadTime || 'Lead Time', doc.leadTime);
  push(labels.paymentTerms || 'Payment Terms', doc.paymentTerms);
  if (!packing) push(labels.currency || 'Currency', doc.currency);
  push(labels.customerCode || 'Customer Code', doc.customerCode);
  push(labels.poNo || 'PO / Reference No.', doc.poNo);
  push(labels.lcNo || 'L/C No.', doc.lcNo);
  push(labels.awbNo || 'AWB / B/L No.', doc.awbNo);
  push(labels.shippingMethod || 'Shipping Method', doc.shippingMethod);
  push(labels.countryOfExport || 'Country of Export', doc.countryOfExport || doc.seller?.country);
  push(labels.countryOfOrigin || 'Country of Origin', doc.countryOfOrigin);
  push(labels.reasonForExport || 'Reason for Export', doc.reasonForExport);
  push(labels.tradeTermsPlace || 'Trade Terms Place', doc.tradeTermsPlace);
  push(labels.preparedBy || 'Prepared By', doc.preparedBy);

  /* --- 双方 / 收货人 --- */
  const partyRows = (p) => {
    if (!p) return [];
    const rows = [];
    const add = (k, v) => { if (String(v || '').trim()) rows.push([k, String(v)]); };
    add(labels.address || 'Address', p.address);
    add(labels.city || 'City', p.city);
    add(labels.state || 'State', p.state);
    add(labels.zip || 'Zip Code', p.zip);
    add(labels.country || 'Country', p.country);
    add(labels.attn || 'Attn', p.contact);
    add(labels.tel || 'Tel', p.tel);
    add(labels.fax || 'Fax', p.fax);
    add(labels.email || 'E-mail', p.email);
    add(labels.taxId || 'Tax ID', p.taxId);
    return rows;
  };

  const parties = [
    { title: labels.from || 'FROM', company: doc.seller?.companyName, rows: partyRows(doc.seller) },
    { title: labels.to || 'TO', company: doc.buyer?.companyName, rows: partyRows(doc.buyer) },
  ];
  if (doc.type === 'ci' || doc.type === 'pl') {
    const same = !doc.consignee?.companyName || doc.consignee.companyName === doc.buyer?.companyName;
    parties.push({
      title: labels.consignee || 'CONSIGNEE',
      company: same ? doc.buyer?.companyName : doc.consignee?.companyName,
      rows: partyRows(same ? doc.buyer : doc.consignee),
    });
  }

  /* --- 产品明细 --- */
  const itemCols = cols.map((c) => ({
    key: c.key,
    label: L[c.label] || c.label,
    align: ['qty', 'unitPrice', 'amount', 'nw', 'gw', 'meas'].includes(c.key) ? 'right' : 'left',
    // 描述列最宽；表头文字长的列（Photo / HS Code / No.）都要给够，否则表头会折行很难看
    width: c.key === 'description' ? 2.6
      : (c.key === 'photo' ? 0.85
        : (c.key === 'hsCode' ? 1.15
          : (c.key === 'no' ? 0.55 : 1))),
  }));

  const wi = (doc.items || []).find((it) => it.weightUnit) || {};
  const mi = (doc.items || []).find((it) => it.measUnit) || {};
  const wUnit = wi.weightUnit || 'kg';
  const mUnit = mi.measUnit || 'm³';

  const items = (doc.items || []).map((it, i) => cols.map((c) => {
    switch (c.key) {
      case 'no': return i + 1;
      case 'photo': return it.photo ? t('exp.hasPhoto') : '';
      case 'description': {
        const spec = [];
        if (it.size) spec.push(`${L.size}: ${it.size}`);
        if (it.color) spec.push(`${L.color}: ${it.color}`);
        if (it.material) spec.push(`${L.material}: ${it.material}`);
        if (it.styleName) spec.push(`${L.styleName}: ${it.styleName}`);
        if (plainNumber(it.moq)) spec.push(`${L.moq}: ${plainNumber(it.moq)}`);
        if (it.specNote) spec.push(it.specNote);
        if (it.remark) spec.push(it.remark);
        return [it.description, ...spec].filter(Boolean).join('\n');
      }
      case 'qty': return packing ? plainNumber(it.ctns || it.qty) : plainNumber(it.qty);
      case 'unitPrice': return plainNumber(it.unitPrice);
      case 'amount': return packing ? '' : plainNumber(it.amount);
      case 'nw': return plainNumber(it.nw);
      case 'gw': return plainNumber(it.gw);
      case 'meas': return plainNumber(it.meas);
      default: return it[c.key] ?? '';
    }
  }));

  /* --- 合计 --- */
  const tt = doc.totals || {};
  const totals = [];
  if (packing) {
    totals.push([tpl.sum?.totalCtn || 'Total Cartons', plainNumber(tt.totalQty)]);
    totals.push([tpl.sum?.totalNw || 'Total N.W.', withUnit(tt.totalNw, wUnit)]);
    totals.push([tpl.sum?.totalGw || 'Total G.W.', withUnit(tt.totalGw, wUnit)]);
    totals.push([tpl.sum?.totalMeas || 'Total Meas.', withUnit(tt.totalMeas, mUnit, 4)]);
  } else {
    totals.push([tpl.sum?.totalQty || 'Total Qty', plainNumber(tt.totalQty)]);
    const hasExtra = doc.discount || doc.taxRate || doc.shippingFee
      || doc.insuranceFee || doc.toolingFee || otherFeeRows(doc).length;
    if (hasExtra) {
      totals.push([t('sum.subtotal'), plainNumber(tt.subtotal)]);
      if (plainNumber(doc.discount)) totals.push([t('sum.discount'), -plainNumber(tt.discount)]);
      if (plainNumber(doc.taxRate)) totals.push([`${t('sum.tax')} ${plainNumber(doc.taxRate)}%`, plainNumber(tt.taxAmount)]);
      if (plainNumber(doc.insuranceFee)) totals.push([t('sum.insurance'), plainNumber(tt.insuranceFee)]);
      if (plainNumber(doc.shippingFee)) totals.push([t('sum.shipping'), plainNumber(tt.shippingFee)]);
      // 其它费用逐项导出，和单据上看到的一致
      for (const r of otherFeeRows(doc)) totals.push([r.label || t('sum.other'), plainNumber(r.amount)]);
      if (plainNumber(doc.toolingFee)) totals.push([t('sum.tooling'), plainNumber(tt.toolingFee)]);
      totals.push([t('sum.grandTotal'), plainNumber(tt.grandTotal)]);
    } else {
      totals.push([tpl.sum?.totalAmount || 'Total Amount', plainNumber(tt.totalAmount)]);
    }
    if (plainNumber(tt.totalGw)) totals.push([tpl.sum?.totalGw || 'Total G.W.', withUnit(tt.totalGw, wUnit)]);
    if (doc.toolingRefund) totals.push([t('sum.tooling'), doc.toolingRefund]);
  }
  totals.push([t('f.currency'), doc.currency || '']);

  /* --- 附加区块 --- */
  const extras = [];
  const addBlock = (title, rows) => {
    const r = rows.filter(([, v]) => String(v || '').trim());
    if (r.length) extras.push({ title, rows: r });
  };
  if (doc.contractClauses && doc.contractClauses.length) {
    extras.push({
      title: labels.terms || 'Terms',
      rows: doc.contractClauses.map((c, i) => [`${i + 1}. ${c.title || ''}`, c.body || '']),
    });
  } else if (doc.terms) {
    addBlock(labels.terms || 'Terms', [[labels.terms || 'Terms', doc.terms]]);
  }
  addBlock(labels.marks || 'Shipping Marks', [[labels.marks || 'Marks', doc.marks]]);
  addBlock(t('tab.logistics'), [
    [labels.deliveryPlace || t('f.deliveryPlace'), doc.deliveryPlace],
    [labels.productionTime || t('f.productionTime'), doc.productionTime],
    [labels.warranty || t('f.warranty'), doc.warranty],
    [labels.invoiceType || t('f.invoiceType'), doc.invoiceType],
    [labels.payingBank || t('f.payingBank'), doc.payingBank],
    [labels.sampleNote || t('f.sampleNote'), doc.sampleNote],
  ]);
  addBlock(labels.bankInfo || t('tab.bank'), [
    [labels.beneficiary || 'Beneficiary', doc.beneficiaryAccount || doc.bank?.beneficiary],
    [labels.bankName || 'Bank Name', doc.bank?.bankName],
    [labels.bankAddress || 'Bank Address', doc.bank?.bankAddress],
    [labels.accountNo || 'Account No.', doc.bank?.accountNo],
    [labels.swift || 'SWIFT', doc.bank?.swift],
    [labels.iban || 'IBAN', doc.bank?.iban],
  ]);
  addBlock(labels.remarks || 'Remarks', [[labels.remarks || 'Remarks', doc.remarks]]);

  return {
    title: `${humanType(doc.type)} ${doc.docNo || ''}`.trim(),
    docTitle: doc.titleOverride || tpl.docTitle?.[doc.type] || humanType(doc.type),
    seller: doc.seller?.companyName || '',
    meta: head,
    parties,
    itemCols,
    items,
    totals,
    extras,
    packing,
  };
}

/* ============================ Word (.docx) ============================ */

/** 导出 Word：真 .docx，Word / WPS / Pages 双击即开，无格式警告 */
export async function exportWord(doc) {
  if (!doc) { toast.warn(t('msg.needDoc')); return false; }
  const d = collectDocData(doc);

  const blocks = [];
  blocks.push({ type: 'para', text: d.seller, opts: { bold: true, size: 32 } });
  blocks.push({
    type: 'para',
    text: [d.docTitle, doc.docNo, doc.date].filter(Boolean).join('  ·  '),
    opts: { size: 18, color: '666666' },
  });

  blocks.push({ type: 'title', text: t('tab.basic') });
  blocks.push({ type: 'table', rows: d.meta, opts: { widths: [1, 3] } });

  for (const p of d.parties) {
    if (!p.company && !p.rows.length) continue;
    blocks.push({ type: 'title', text: `${p.title}${p.company ? ' — ' + p.company : ''}` });
    if (p.rows.length) blocks.push({ type: 'table', rows: p.rows, opts: { widths: [1, 3] } });
  }

  blocks.push({ type: 'title', text: t('tab.items') });
  blocks.push({
    type: 'table',
    rows: [d.itemCols.map((c) => c.label), ...d.items],
    opts: {
      head: true,
      widths: d.itemCols.map((c) => c.width),
      align: d.itemCols.map((c) => c.align),
    },
  });

  blocks.push({ type: 'title', text: `${t('sum.totalAmount')}${d.packing ? '' : '  ' + (doc.currency || '')}` });
  blocks.push({
    type: 'table',
    rows: d.totals.map(([k, v]) => [
      k,
      typeof v === 'number' && !d.packing
        ? v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 12 })
        : v,
    ]),
    opts: { widths: [2, 1], align: ['left', 'right'] },
  });

  for (const b of d.extras) {
    blocks.push({ type: 'title', text: b.title });
    blocks.push({ type: 'table', rows: b.rows, opts: { widths: [1, 3] } });
  }

  blocks.push({ type: 'para', text: t('exp.wordFooter'), opts: { size: 16, color: '888888' } });

  const blob = await packDocx(buildDocumentXml(blocks));
  downloadBlob(blob, `${baseFileName(doc)}.docx`);
  toast.ok(t('exp.wordDone'), 2600);
  return true;
}

/* ============================ Excel (.xlsx) ============================ */
/*
 * 设计目标：打开就是一张「能直接发客户」的单据，不是数据表。
 *  · 每个区块都是完整的方框（外框四边 + 内部横线连续，不是半截线）；
 *  · 抬头 = 左侧 Logo + 中间公司信息，右侧单据名；
 *  · 买卖双方左右两块，各自一个完整框；
 *  · 明细表逐格有框，产品照片真正嵌进单元格（oneCellAnchor）；
 *  · 合计行/合计块都有边框底色；签字区带手写签名 + 印章图片。
 */

const XL_COLS_P = [3.4, 8.8, 8.8, 8.8, 8.8, 8.8, 8.8, 8.8, 8.8, 8.8, 8.8, 8.8];
const XL_COLS_L = Array.from({ length: 18 }, () => 5.6);

function colName(i) {
  let n = i + 1;
  let s = '';
  while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - m) / 26); }
  return s;
}

function xescXml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '');
}

function xlTheme(doc) {
  const th = (typeof THEME_DOC_VARS !== 'undefined' && THEME_DOC_VARS[doc.theme]) || {
    ink: '#16233a', line: '#c8d1de', accent: '#1f5fd6', band: '#f2f5f9', headBg: '#dce4f0',
  };
  const hex = (c) => `FF${String(c).replace('#', '').toUpperCase()}`;
  return {
    ink: hex(th.ink || '#16233a'),
    line: 'FF9AA7BC',
    accent: hex(th.accent || '#1f5fd6'),
    headBg: hex(th.headBg || '#dce4f0'),
    band: hex(th.band || '#f2f5f9'),
  };
}

/* ---------- 图片：dataURL → 二进制 + PNG ---------- */
async function xlImage(dataUrl, maxW = 220, maxH = 220) {
  if (!dataUrl || typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) return null;
  try {
    const img = await new Promise((res, rej) => {
      const im = new Image();
      im.onload = () => res(im);
      im.onerror = rej;
      im.src = dataUrl;
    });
    const scale = Math.min(1, maxW / (img.naturalWidth || 1), maxH / (img.naturalHeight || 1));
    const w = Math.max(1, Math.round((img.naturalWidth || 1) * scale));
    const h = Math.max(1, Math.round((img.naturalHeight || 1) * scale));
    const cv = document.createElement('canvas');
    cv.width = w; cv.height = h;
    const ctx = cv.getContext('2d');
    ctx.drawImage(img, 0, 0, w, h);
    const blob = await new Promise((res) => cv.toBlob(res, 'image/png'));
    const bytes = new Uint8Array(await blob.arrayBuffer());
    return { bytes, w, h };
  } catch (e) {
    console.warn('[excel image]', e);
    return null;
  }
}

/* ---------- 文字测宽（决定行高） ---------- */
let XL_CTX = null;
function measureCtx() {
  if (XL_CTX === null && typeof document !== 'undefined') {
    XL_CTX = document.createElement('canvas').getContext('2d');
  }
  return XL_CTX;
}
function wrappedLines(text, colWidthUnits, fontPt) {
  const ctx = measureCtx();
  if (!ctx) return String(text).split('\n').length;
  ctx.font = `${fontPt * 1.333}px Arial, "Microsoft YaHei", sans-serif`;
  const pxLimit = Math.max(24, colWidthUnits * 7.2);
  let lines = 0;
  for (const seg of String(text).split('\n')) {
    if (!seg) { lines += 1; continue; }
    let cur = ''; let n = 0;
    for (const ch of seg) {
      if (ctx.measureText(cur + ch).width > pxLimit && cur) { n += 1; cur = ch; } else cur += ch;
    }
    lines += n + 1;
  }
  return Math.max(1, lines);
}

/* ---------- 单据模型：12 列网格，块与块之间空一行 ---------- */
function makeSheet(widths, theme) {
  const rows = [];
  const images = []; // { rowIdx, c0, image }
  const N = widths.length;

  function addRow(cells, opts = {}) {
    let c = 0;
    const out = [];
    for (const raw of cells) {
      const cell = typeof raw === 'string' || typeof raw === 'number' ? { v: raw } : raw;
      const span = Math.max(1, Math.min(N - c, cell.span || 1));
      out.push({
        c0: c, c1: c + span - 1,
        v: cell.v ?? '',
        bold: !!cell.bold, size: cell.size || 9,
        color: cell.color || theme.ink,
        fill: cell.fill || '',
        align: cell.align || 'center',
        wrap: cell.wrap !== false,
        border: cell.border === undefined ? 'all' : cell.border,
        fmt: cell.fmt || null,
      });
      c += span;
    }
    let h = opts.h;
    if (!h) {
      let lines = 1; let fontPt = 9;
      for (const x of out) {
        if (!x.wrap || typeof x.v !== 'string' || !x.v) continue;
        const w = widths.slice(x.c0, x.c1 + 1).reduce((a, b) => a + b, 0);
        lines = Math.max(lines, wrappedLines(x.v, w * 0.9, x.size));
        fontPt = Math.max(fontPt, x.size);
      }
      h = Math.min(340, Math.max(26, Math.ceil(lines * (fontPt * 1.62)) + 6));
    }
    rows.push({ cells: out, h });
    return rows.length - 1;
  }
  const blank = (h = 6) => addRow([{ v: '', span: N, border: 'none' }], { h });

  /** 两侧各一块「标题 + 键值」：每行都写满两侧 6+6，保证中间和边缘线连续 */
  function twoPanes(left, right) {
    // left/right: { title, lines: [[k,v],...] } 允许 null
    const n = Math.max(left ? left.lines.length : 0, right ? right.lines.length : 0) + 1;
    for (let i = 0; i < n; i++) {
      const cells = [];
      const emit = (pane, isLeft) => {
        if (i === 0) {
          cells.push({
            v: pane ? pane.title : '', span: N / 2, bold: true,
            fill: pane ? theme.headBg : '', color: pane ? theme.accent : theme.ink,
          });
        } else {
          const ln = pane && pane.lines[i - 1];
          cells.push({ v: ln ? ln[0] : '', span: 2, fill: ln ? theme.band : '' });
          cells.push({ v: ln ? ln[1] : '', span: N / 2 - 2 });
        }
      };
      emit(left, true);
      emit(right, false);
      addRow(cells);
    }
  }

  /** 通栏键值：标签列浅色底，值跨到行尾 */
  function kv(k, v, ls = 2) {
    addRow([{ v: k, span: ls, fill: theme.band }, { v, span: N - ls }]);
  }
  /** 区块标题（通栏，带底色） */
  function band(title) {
    addRow([{ v: title, span: N, bold: true, fill: theme.headBg, color: theme.accent }], { h: 18 });
  }
  /** 通栏正文 */
  function text(v, opts = {}) {
    addRow([{ v, span: N, bold: !!opts.bold, size: opts.size || 9, fill: opts.fill || '', align: 'left' }]);
  }

  return { widths, N, rows, images, addRow, blank, twoPanes, kv, band, text, theme };
}

const FMT = { int: 164, d1: 165, d2: 166, d3: 167 };

/* ---------- 明细列宽分配（保证金额列有 2 列宽，总列数刚好铺满） ---------- */
function spansOfContent(cols, items, N) {
  const need = cols.map((c, i) => {
    if (c.key === 'description') return 4;
    if (c.key === 'amount' || c.key === 'unitPrice') {
      let mx = String(c.label || '').length;
      for (const row of items) if (typeof row[i] === 'number') mx = Math.max(mx, String(row[i].toFixed(2)).length);
      return Math.max(2, Math.min(3, Math.ceil((mx + 2) / 8.4)));
    }
    if (c.key === 'hsCode') return 2;
    if (c.key === 'photo') return 1;
    const texts = [String(c.label || '')];
    for (const row of items) {
      const v = row[i];
      if (typeof v === 'string') for (const seg of v.split('\n')) texts.push(seg);
      else if (v !== undefined && v !== null) texts.push(String(v));
    }
    const maxLen = texts.reduce((a, s) => Math.max(a, s.length), 0);
    return Math.max(1, Math.min(2, Math.ceil((maxLen + 2) / 8.4)));
  });
  const descIdx = cols.findIndex((c) => c.key === 'description');
  const moneyIdx = cols.map((c, i) => (['amount', 'unitPrice'].includes(c.key) ? i : -1)).filter((i) => i >= 0);
  let sum = need.reduce((a, b) => a + b, 0);
  const shrink = () => {
    if (descIdx >= 0 && need[descIdx] > 3) { need[descIdx] -= 1; return true; }
    let idx = -1; let max = 1;
    need.forEach((s, i) => {
      if (i === descIdx || moneyIdx.includes(i) || cols[i].key === 'hsCode') return;
      if (s > max) { max = s; idx = i; }
    });
    if (idx >= 0) { need[idx] -= 1; return true; }
    if (descIdx >= 0 && need[descIdx] > 2) { need[descIdx] -= 1; return true; }
    return false;
  };
  while (sum > N) { if (!shrink()) break; sum -= 1; }
  while (sum < N) { const i = descIdx >= 0 ? descIdx : 0; need[i] += 1; sum += 1; }
  return need;
}

/* ---------- 通用单据 ---------- */
function layoutTradeDoc(doc, s) {
  const d = collectDocData(doc);
  const th = s.theme;
  const N = s.N;
  const packing = d.packing;
  const labels = getTemplate(doc.docLang).label || {};

  /* 抬头：完整闭合外框；Logo 独立一栏，公司名与单据名各占 5 列 */
  const logoImg = doc.seller?.logo ? doc.__xlLogo : null;
  const headLines = [];
  const sellerRows = d.parties[0] ? d.parties[0].rows : [];
  if (doc.seller?.website && !sellerRows.some(([k]) => String(k).toLowerCase().includes('website'))) {
    sellerRows.push(['Website', doc.seller.website]);
  }

  const r0 = s.rows.length;
  const headerRows = Math.max(4, sellerRows.length + 2);
  // 公司名 + 单据名：左右各 5 列，标题不折行，避免被固定行高裁切。
  s.addRow([
    { v: '', span: 2, border: { t: 1, l: 1, r: 1 } },
    { v: d.seller, span: 5, bold: true, size: 15, border: { t: 1 }, wrap: false },
    { v: d.docTitle, span: 5, bold: true, size: 14, align: 'center', color: th.accent, border: { t: 1, r: 1 }, wrap: false },
  ], { h: 32 });
  // 公司信息行：行高统一 15pt，所有内容垂直居中。
  for (let i = 0; i < sellerRows.length; i++) {
    const [k, v] = sellerRows[i];
    const infoW = s.widths.slice(4, 9).reduce((a, b) => a + b, 0);
    const infoH = wrappedLines(v, infoW * 0.9, 8.5) > 1 ? 30 : 15;
    s.addRow([
      { v: '', span: 2, border: { l: 1, r: 1 } },
      { v: k, span: 2, size: 8.5, color: 'FF5B6B83', border: 'none', wrap: false },
      { v, span: 5, size: 8.5, border: 'none', align: 'left' },
      { v: '', span: 3, border: { r: 1 } },
    ], { h: infoH });
  }
  // 单号 + 日期，同时作为抬头框的封闭底边。
  s.addRow([
    { v: '', span: 2, border: { l: 1, r: 1, b: 1 } },
    { v: `${labels.docNo || 'No.'} ${doc.docNo || ''}`, span: 5, size: 10, bold: true, border: { b: 1 }, wrap: false },
    { v: doc.date || '', span: 5, size: 10, align: 'center', border: { b: 1, r: 1 }, wrap: false },
  ], { h: 22 });
  if (logoImg) {
    s.images.push({ rowIdx: r0, c0: 0, image: logoImg, pad: 2 });
    for (let r = r0; r < r0 + headerRows; r++) {
      if (s.rows[r]) s.rows[r].h = Math.max(s.rows[r].h, 13);
    }
  }
  s.blank(6);

  /* 单据信息：两列并排，有框 */
  const meta = d.meta.slice();
  for (let i = 0; i < meta.length; i += 2) {
    const cells = [];
    for (const m of [meta[i], meta[i + 1]]) {
      if (!m) { cells.push({ v: '', span: 2, fill: th.band }, { v: '', span: N / 2 - 2 }); continue; }
      cells.push({ v: m[0], span: 2, fill: th.band }, { v: m[1], span: N / 2 - 2 });
    }
    s.addRow(cells);
  }
  s.blank(6);

  /* 买卖双方（收货人同买方时不再重复） */
  const parties = [];
  const seen = new Set();
  for (const p of d.parties) {
    if (!p.company && !p.rows.length) continue;
    if (p.title === 'CONSIGNEE' && p.company && p.company === (doc.buyer && doc.buyer.companyName)) continue;
    if (seen.has(p.company) && p.title !== 'CONSIGNEE') continue;
    if (!p.company && parties.some((x) => !x.company)) continue;
    seen.add(p.company);
    parties.push(p);
  }
  while (parties.length && parties.length < 2) parties.push(null);
  const pane = (p) => (p ? {
    title: `${p.title || ''}${p.title && p.company ? '   ' : ''}${p.company || ''}`.trim(),
    lines: p.rows,
  } : null);
  s.twoPanes(pane(parties[0]), pane(parties[1]));
  for (const p of parties.slice(2)) {
    if (!p) continue;
    s.band(`${p.title}   ${p.company || ''}`);
    for (const [k, v] of p.rows) s.kv(k, v);
  }
  s.blank(6);

  /* 银行信息：带框键值表 */
  const bank = d.extras.find((e) => e.title === (labels.bankInfo || t('tab.bank')));
  if (bank && bank.rows.length) {
    s.band(bank.title);
    for (const [k, v] of bank.rows) s.kv(k, v);
    s.blank(6);
  }

  /* 明细表 */
  const cols = d.itemCols;
  const spans = spansOfContent(cols, d.items, N);
  s.addRow(cols.map((c, i) => ({
    v: c.label, span: spans[i], bold: true, align: 'center', fill: th.headBg,
  })), { h: 30 });
  const photoColIdx = cols.findIndex((c) => c.key === 'photo');
  const photoColStart = photoColIdx >= 0 ? spans.slice(0, photoColIdx).reduce((a, b) => a + b, 0) : -1;
  const docItems = doc.items || [];

  d.items.forEach((it, rowIdx) => {
    const rIdx = s.addRow(cols.map((c, i) => {
      const raw = it[i];
      const isNum = typeof raw === 'number';
      const fmt = c.key === 'unitPrice' || c.key === 'amount' ? FMT.d2
        : (c.key === 'nw' || c.key === 'gw' || c.key === 'meas') ? FMT.d3 : FMT.int;
      if (c.key === 'description') {
        return { v: String(raw || ''), span: spans[i], size: 9, bold: false, align: 'left' };
      }
      if (c.key === 'photo') return { v: '', span: spans[i] };
      return {
        v: raw, span: spans[i],
        align: c.align === 'right' ? 'right' : (['description', 'model', 'size', 'spec', 'marks', 'origin', 'dest', 'domesticSource'].includes(c.key) ? 'left' : 'center'),
        fmt: isNum ? fmt : null,
        size: 9,
      };
    }));
    // 给 WPS 的实际字体换行留余量，避免最后一条说明被 TOTAL 行裁掉。
    s.rows[rIdx].h += 10;
    const photo = docItems[rowIdx] && docItems[rowIdx].photo;
    if (photo && photoColStart >= 0) {
      const ph = (doc.__xlPhotos && doc.__xlPhotos[rowIdx]) || null;
      if (ph) {
        s.images.push({ rowIdx: rIdx, c0: photoColStart, image: ph, pad: 3 });
        s.rows[rIdx].h = Math.max(s.rows[rIdx].h, ph.h * 0.75 + 6);
      }
    }
  });

  /* TOTAL 行 */
  const tt = doc.totals || {};
  const qtyKey = packing ? 'ctns' : 'qty';
  const qtyIdx = cols.findIndex((c) => c.key === qtyKey || c.key === 'qty');
  const leadSpan = spans.slice(0, Math.max(1, qtyIdx)).reduce((a, b) => a + b, 0);
  const totalCells = [{ v: 'TOTAL', span: leadSpan, bold: true, align: 'center', fill: th.headBg, size: 11 }];
  for (let i = Math.max(1, qtyIdx); i < cols.length; i++) {
    const key = cols[i].key;
    const val = packing
      ? (key === 'ctns' || key === 'qty' ? plainNumber(tt.totalQty)
        : key === 'nw' ? plainNumber(tt.totalNw)
          : key === 'gw' ? plainNumber(tt.totalGw)
            : key === 'meas' ? plainNumber(tt.totalMeas) : '')
      : (key === 'qty' ? plainNumber(tt.totalQty) : key === 'amount' ? plainNumber(tt.totalAmount) : '');
    totalCells.push({
      v: val, span: spans[i], bold: true, align: 'right', fill: th.headBg, size: 10,
      fmt: typeof val === 'number' ? (key === 'amount' ? FMT.d2 : key === 'meas' ? FMT.d3 : FMT.int) : null,
    });
  }
  s.addRow(totalCells, { h: 22 });
  s.blank(6);

  /* 合计块：靠右，每行标签 + 值都带框 */
  if (d.totals.length) {
    for (let i = 0; i < d.totals.length; i++) {
      const [label, value] = d.totals[i];
      const isGrand = !packing && (label === t('sum.grandTotal') || label === (getTemplate(doc.docLang).sum?.totalAmount || ''));
      s.addRow([
        { v: '', span: N - 6, border: 'none' },
        { v: label, span: 4, align: 'right', bold: isGrand, fill: isGrand ? th.headBg : th.band },
        { v: value, span: 2, align: 'right', bold: isGrand, fill: isGrand ? th.headBg : '',
          fmt: typeof value === 'number' ? (i === 0 ? FMT.int : FMT.d2) : null },
      ], { h: 18 });
    }
    s.blank(8);
  }

  /* 大写金额 */
  const words = amountInWords(tt.grandTotal || tt.totalAmount, doc.docLang, doc.currency || '');
  if (words) {
    s.addRow([
      { v: 'SAY TOTAL', span: 2, bold: true, fill: th.band },
      { v: words, span: N - 2, bold: true },
    ], { h: 22 });
    s.blank(8);
  }

  /* 附加块 */
  for (const ex of d.extras) {
    if (ex === bank) continue;
    s.band(ex.title);
    for (const [k, v] of ex.rows) {
      if (!k || k === ex.title) s.text(v);
      else s.kv(k, v, 3);
    }
    s.blank(6);
  }

  /* 签字区：签名图 / 印章图嵌入 */
  s.blank(10);
  s.addRow([
    { v: 'THE SELLER', span: N / 2, bold: true, border: 'none', size: 10 },
    { v: 'THE BUYER', span: N / 2, bold: true, border: 'none', size: 10 },
  ], { h: 16 });
  const sigRow = s.addRow([
    { v: '', span: 4, border: 'none' },
    { v: '', span: 2, border: 'none' },
    { v: '', span: 4, border: 'none' },
    { v: '', span: 2, border: 'none' },
  ], { h: 84 });
  if (doc.__xlSignature) s.images.push({ rowIdx: sigRow, c0: 0, image: doc.__xlSignature, pad: 4 });
  if (doc.__xlStamp) s.images.push({ rowIdx: sigRow, c0: 2, image: doc.__xlStamp, pad: 4 });
  // 签名下方横线
  s.addRow([
    { v: '', span: 5, border: 'bottom' },
    { v: '', span: 1, border: 'none' },
    { v: '', span: 5, border: 'bottom' },
    { v: '', span: 1, border: 'none' },
  ], { h: 4 });
  s.addRow([
    { v: d.seller, span: N / 2, border: 'none', size: 9 },
    { v: (doc.buyer && doc.buyer.companyName) || '', span: N / 2, border: 'none', size: 9 },
  ], { h: 18 });
  // 报价单填了签署人/职务/日期也一并输出
  if (doc.type === 'quotation' && (doc.signatureName || doc.signatureTitle || doc.signatureDate)) {
    s.blank(6);
    if (doc.signatureName) s.kv(labels.signatureName || 'Signed by', doc.signatureName, 3);
    if (doc.signatureTitle) s.kv(labels.signerTitle || 'Title', doc.signatureTitle, 3);
    if (doc.signatureDate) s.kv(labels.signDate || 'Date', doc.signatureDate, 3);
  }

  /* 页脚 */
  s.addRow([
    { v: `${d.seller}${doc.docNo ? ' · ' + doc.docNo : ''}`, span: 8, size: 8, color: 'FF8A94A6', border: 'top' },
    { v: doc.date || '', span: N - 8, size: 8, align: 'right', color: 'FF8A94A6', border: 'top' },
  ], { h: 16 });
}

/* ---------- 报关单（横向） ---------- */
function layoutCustoms(doc, s) {
  const th = s.theme;
  const N = s.N;
  const d = collectDocData(doc);
  s.addRow([{ v: d.docTitle || '报关单', span: N, bold: true, size: 14, align: 'center', border: 'none' }], { h: 26 });
  s.addRow([
    { v: `No. ${doc.docNo || ''}`, span: N / 2, size: 9, border: 'none' },
    { v: doc.date || '', span: N / 2, size: 9, align: 'right', border: 'none' },
  ], { h: 14 });
  s.blank(4);

  const meta = d.meta.slice();
  for (let i = 0; i < meta.length; i += 2) {
    const cells = [];
    for (const m of [meta[i], meta[i + 1]]) {
      if (!m) { cells.push({ v: '', span: 2, fill: th.band }, { v: '', span: N / 2 - 2 }); continue; }
      cells.push({ v: m[0], span: 2, fill: th.band }, { v: m[1], span: N / 2 - 2 });
    }
    s.addRow(cells);
  }
  s.blank(6);

  const cols = d.itemCols;
  const spans = spansOfContent(cols, d.items, N);
  s.addRow(cols.map((c, i) => ({ v: c.label, span: spans[i], bold: true, fill: th.headBg, align: 'center' })), { h: 28 });
  for (const it of d.items) {
    s.addRow(cols.map((c, i) => ({
      v: it[i], span: spans[i], size: 8.5,
      align: c.align === 'right' ? 'right' : 'left',
      fmt: typeof it[i] === 'number' ? (c.key === 'unitPrice' || c.key === 'amount' ? FMT.d2 : FMT.int) : null,
    })));
  }
  const tt = doc.totals || {};
  s.addRow([
    { v: 'TOTAL', span: spans[0] + spans[1], bold: true, fill: th.headBg, align: 'center' },
    ...cols.slice(2).map((c, i) => ({
      v: c.key === 'amount' ? plainNumber(tt.totalAmount) : c.key === 'qty' ? plainNumber(tt.totalQty) : '',
      span: spans[i + 2], bold: true, align: 'right', fill: th.headBg,
      fmt: c.key === 'amount' ? FMT.d2 : c.key === 'qty' ? FMT.int : null,
    })),
  ], { h: 20 });
  s.blank(8);

  for (const ex of d.extras) {
    s.band(ex.title);
    for (const [k, v] of ex.rows) {
      if (!k || k === ex.title) s.text(v);
      else s.kv(k, v, 3);
    }
    s.blank(5);
  }
}

/* ---------- 申报要素表（横向） ---------- */
function layoutElements(doc, s) {
  const th = s.theme;
  const N = s.N;
  const d = collectDocData(doc);
  s.addRow([{ v: d.docTitle || '申报要素', span: N, bold: true, size: 14, align: 'center', border: 'none' }], { h: 26 });
  s.addRow([
    { v: `No. ${doc.docNo || ''}`, span: N / 2, border: 'none' },
    { v: doc.date || '', span: N / 2, align: 'right', border: 'none' },
  ], { h: 14 });
  s.blank(5);

  const cols = d.itemCols;
  const spans = spansOfContent(cols, d.items, N);
  s.addRow(cols.map((c, i) => ({ v: c.label, span: spans[i], bold: true, fill: th.headBg, align: 'center' })), { h: 28 });
  for (const it of d.items) {
    s.addRow(cols.map((c, i) => ({
      v: it[i], span: spans[i], size: 8.5, align: c.align === 'right' ? 'right' : 'left',
    })));
  }
}

/* ---------- 样式 ---------- */
function buildStylesXml(st) {
  const fontXml = st.fonts.map((f) => `<font><sz val="${f.pt}"/>${f.bold ? '<b/>' : ''}`
    + `<color rgb="${f.color}"/><name val="Arial"/><charset val="134"/></font>`).join('');
  const fillXml = st.fills.map((c) => (c
    ? `<fill><patternFill patternType="solid"><fgColor rgb="${c}"/><bgColor indexed="64"/></patternFill></fill>`
    : '<fill><patternFill patternType="none"/></fill>')).join('');
  const borderXml = st.borders.map((b) => {
    if (!b) return '<border><left/><right/><top/><bottom/><diagonal/></border>';
    const side = (name, on, col) => `<${name}${on ? ' style="thin"' : ''}>${on ? `<color rgb="${col}"/>` : ''}</${name}>`;
    return `<border>${side('left', b.l, b.line)}${side('right', b.r, b.line)}${side('top', b.t, b.line)}${side('bottom', b.b, b.line)}<diagonal/></border>`;
  }).join('');
  const xfXml = st.xfs.map((x) => `<xf numFmtId="${x.n}" fontId="${x.f}" fillId="${x.fill}" borderId="${x.bd}" xfId="0"`
    + `${x.n ? ' applyNumberFormat="1"' : ''}${x.f ? ' applyFont="1"' : ''}${x.fill ? ' applyFill="1"' : ''}${x.bd ? ' applyBorder="1"' : ''}`
    + ` applyAlignment="1"><alignment horizontal="${x.h}" vertical="${x.va}" indent="${x.ind || 0}"${x.wrap ? ' wrapText="1"' : ''}/></xf>`).join('');
  const fmtXml = '<numFmt numFmtId="164" formatCode="#,##0"/><numFmt numFmtId="165" formatCode="#,##0.0"/>'
    + '<numFmt numFmtId="166" formatCode="#,##0.00"/><numFmt numFmtId="167" formatCode="#,##0.000"/>';
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<numFmts count="4">${fmtXml}</numFmts>
<fonts count="${st.fonts.length}">${fontXml}</fonts>
<fills count="${st.fills.length}">${fillXml}</fills>
<borders count="${st.borders.length}">${borderXml}</borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
<cellXfs count="${st.xfs.length}">${xfXml}</cellXfs>
</styleSheet>`;
}

/* ---------- 生成 sheet XML ---------- */
function sheetXmlOf(s, landscape, theme) {
  const st = {
    fonts: [{ pt: 9, bold: false, color: theme.ink }],
    fills: ['', 'gray125'],
    borders: [null],
    xfs: [{ n: 0, f: 0, fill: 0, bd: 0, h: 'left', va: 'center', wrap: false, ind: 1 }],
  };
  const kFont = new Map(); const kFill = new Map(); const kBorder = new Map(); const kXf = new Map();
  const fontId = (bold, pt, color) => {
    const k = `${bold}|${pt}|${color}`;
    if (kFont.has(k)) return kFont.get(k);
    st.fonts.push({ bold, pt, color });
    const id = st.fonts.length - 1; kFont.set(k, id); return id;
  };
  const fillId = (c) => {
    if (!c) return 0;
    if (kFill.has(c)) return kFill.get(c);
    st.fills.push(c);
    const id = st.fills.length - 1; kFill.set(c, id); return id;
  };
  const borderId = (b, line) => {
    const o = { t: !!b.t, b: !!b.b, l: !!b.l, r: !!b.r, line };
    const k = `${o.t}|${o.b}|${o.l}|${o.r}|${line}`;
    if (kBorder.has(k)) return kBorder.get(k);
    st.borders.push(o);
    const id = st.borders.length - 1; kBorder.set(k, id); return id;
  };
  const xfId = (n, f, fill, bd, h, va, wrap) => {
    const k = `${n}|${f}|${fill}|${bd}|${h}|${va}|${wrap}`;
    if (kXf.has(k)) return kXf.get(k);
    st.xfs.push({ n, f, fill, bd, h, va, wrap, ind: 1 });
    const id = st.xfs.length - 1; kXf.set(k, id); return id;
  };

  const merges = [];
  const rowXml = [];
  s.rows.forEach((row, r) => {
    if (!row.cells.length) { rowXml.push(`<row r="${r + 1}" ht="${row.h}" customHeight="1"/>`); return; }
    const cs = [];
    for (const x of row.cells) {
      const bd0 = typeof x.border === 'string'
        ? (x.border === 'none' ? null
          : x.border === 'top' ? { t: 1 }
            : x.border === 'bottom' ? { b: 1 }
              : x.border === 'tb' ? { t: 1, b: 1 }
                : { t: 1, b: 1, l: 1, r: 1 })
        : (x.border || null);
      const fId = fontId(x.bold, x.size, x.color);
      const flId = fillId(x.fill);
      const isNum = typeof x.v === 'number';
      const va = (isNum || !x.wrap) ? 'center' : 'top';
      // 合并区域的**每个底层单元格**都写边框/底色：
      // 只写左上角会让 WPS 丢失合并区右边/下边，出现半截框。
      for (let cc = x.c0; cc <= x.c1; cc++) {
        const ref = `${colName(cc)}${r + 1}`;
        const bd = bd0 ? {
          t: bd0.t, b: bd0.b,
          l: cc === x.c0 ? bd0.l : 0,
          r: cc === x.c1 ? bd0.r : 0,
        } : null;
        const bId = bd ? borderId(bd, theme.line) : 0;
        const xf = xfId(cc === x.c0 && isNum && x.fmt ? x.fmt : 0, fId, flId, bId, x.align, va, x.wrap);
        if (cc !== x.c0) cs.push(`<c r="${ref}" s="${xf}"/>`);
        else if (isNum) cs.push(`<c r="${ref}" s="${xf}"><v>${x.v}</v></c>`);
        else if (String(x.v) === '') cs.push(`<c r="${ref}" s="${xf}"/>`);
        else cs.push(`<c r="${ref}" s="${xf}" t="inlineStr"><is><t xml:space="preserve">${xescXml(x.v)}</t></is></c>`);
      }
      if (x.c1 > x.c0) merges.push(`${colName(x.c0)}${r + 1}:${colName(x.c1)}${r + 1}`);
    }
    rowXml.push(`<row r="${r + 1}" ht="${row.h}" customHeight="1">${cs.join('')}</row>`);
  });

  const colsXml = `<cols>${s.widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>`;
  const mergeXml = merges.length
    ? `<mergeCells count="${merges.length}">${merges.map((m) => `<mergeCell ref="${m}"/>`).join('')}</mergeCells>`
    : '';
  const drawingRef = s.images.length ? '<drawing r:id="rId2"/>' : '';

  const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>
<sheetViews><sheetView showGridLines="0" workbookViewId="0"/></sheetViews>
<sheetFormatPr defaultRowHeight="14"/>
${colsXml}
<sheetData>${rowXml.join('')}</sheetData>${mergeXml}
<printOptions horizontalCentered="1"/>
<pageMargins left="0.35" right="0.35" top="0.35" bottom="0.35" header="0.2" footer="0.2"/>
<pageSetup paperSize="9" orientation="${landscape ? 'landscape' : 'portrait'}" fitToWidth="1" fitToHeight="0"/>
${drawingRef}
</worksheet>`;
  return { xml, styles: buildStylesXml(st) };
}

/* ---------- 图片 drawing part ---------- */
const EMU_PX = 9525;
function drawingXml(s) {
  // 行 / 列起点（像素）
  const rowTop = [];
  let acc = 0;
  for (const r of s.rows) { rowTop.push(acc); acc += r.h * 1.333; }
  const colLeft = [];
  acc = 0;
  for (const w of s.widths) { colLeft.push(acc); acc += w * 7.2; }

  const anchors = s.images.map((im, i) => {
    const x = colLeft[im.c0] || 0;
    const y = rowTop[im.rowIdx] || 0;
    const w = im.image.w;
    const h = im.image.h;
    const pad = im.pad || 0;
    const colW = s.widths[im.c0] * 7.2;
    const dx = Math.max(0, (colW - w) / 2);
    return `<xdr:oneCellAnchor><xdr:from><xdr:col>${im.c0}</xdr:col><xdr:colOff>${Math.round(dx * EMU_PX)}</xdr:colOff><xdr:row>${im.rowIdx}</xdr:row><xdr:rowOff>${Math.round(pad * EMU_PX)}</xdr:rowOff></xdr:from><xdr:ext cx="${Math.round(w * EMU_PX)}" cy="${Math.round(h * EMU_PX)}"/><xdr:pic><xdr:nvPicPr><xdr:cNvPr id="${i + 2}" name="pic${i + 1}"/><xdr:cNvPicPr/></xdr:nvPicPr><xdr:blipFill><a:blip r:embed="rId${i + 1}"/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill><xdr:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${Math.round(w * EMU_PX)}" cy="${Math.round(h * EMU_PX)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></xdr:spPr></xdr:pic></xdr:oneCellAnchor>`;
  }).join('');
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">${anchors}</xdr:wsDr>`;
}

/* ---------- 打包 ---------- */
function xlsxFiles(sheet, styles, sheetName, doc, s) {
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Default Extension="png" ContentType="image/png"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
${s.images.length ? '<Override PartName="/xl/drawings/drawing1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>' : ''}
<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>
</Types>`;
  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>
</Relationships>`;
  const wbRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;
  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<bookViews><workbookView activeTab="0"/></bookViews>
<sheets><sheet name="${xescXml(sheetName)}" sheetId="1" r:id="rId1"/></sheets>
</workbook>`;
  const now = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  const coreXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
<dc:title>${xescXml(doc.docNo || sheetName)}</dc:title>
<dc:creator>外贸单证工作台</dc:creator>
<cp:lastModifiedBy>外贸单证工作台</cp:lastModifiedBy>
<dcterms:created xsi:type="dcterms:W3CDTF">${now}</dcterms:created>
<dcterms:modified xsi:type="dcterms:W3CDTF">${now}</dcterms:modified>
</cp:coreProperties>`;
  const appXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">
<Application>外贸单证工作台</Application>
<Sheets><vt:lpstr>${xescXml(sheetName)}</vt:lpstr></Sheets>
</Properties>`;
  const sheetRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${s.images.length ? '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing1.xml"/>' : ''}</Relationships>`;
  const drawingRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${s.images.map((im, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image${i + 1}.png"/>`).join('')}</Relationships>`;

  const files = [
    { name: '[Content_Types].xml', text: contentTypes },
    { name: '_rels/.rels', text: rootRels },
    { name: 'xl/workbook.xml', text: workbookXml },
    { name: 'xl/_rels/workbook.xml.rels', text: wbRels },
    { name: 'xl/styles.xml', text: styles },
    { name: 'xl/worksheets/sheet1.xml', text: sheet },
    { name: 'docProps/core.xml', text: coreXml },
    { name: 'docProps/app.xml', text: appXml },
  ];
  if (s.images.length) {
    files.push({ name: 'xl/worksheets/_rels/sheet1.xml.rels', text: sheetRels });
    files.push({ name: 'xl/drawings/drawing1.xml', text: drawingXml(s) });
    files.push({ name: 'xl/drawings/_rels/drawing1.xml.rels', text: drawingRels });
    s.images.forEach((im, i) => files.push({ name: `xl/media/image${i + 1}.png`, bytes: im.image.bytes }));
  }
  return files;
}

export async function exportExcel(doc) {
  if (!doc) { toast.warn(t('msg.needDoc')); return false; }
  try {
    // 图片预处理：logo / 印章 / 手写签名 / 产品照片
    doc.__xlLogo = await xlImage(doc.seller?.logo, 76, 76);
    doc.__xlStamp = await xlImage(doc.seller?.stamp, 76, 76);
    doc.__xlSignature = await xlImage(doc.seller?.signature, 120, 60);
    doc.__xlPhotos = [];
    for (const it of (doc.items || [])) {
      doc.__xlPhotos.push(it.photo ? await xlImage(it.photo, 52, 52) : null);
    }

    const landscape = !!docMeta(doc.type).landscape;
    const theme = xlTheme(doc);
    const s = makeSheet(landscape ? XL_COLS_L : XL_COLS_P, theme);

    if (doc.type === 'customs_declaration') layoutCustoms(doc, s);
    else if (doc.type === 'declaration_elements') layoutElements(doc, s);
    else layoutTradeDoc(doc, s);

    const name = String(humanType(doc.type) || '单据').replace(/[\\/?*[\]:]/g, ' ').slice(0, 28) || '单据';
    const { xml, styles } = sheetXmlOf(s, landscape, theme);
    const blob = await makeZip(xlsxFiles(xml, styles, name, doc, s),
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    downloadBlob(blob, `${baseFileName(doc)}.xlsx`);
    toast.ok('Excel 已导出（版式同 PDF）');
    return true;
  } catch (err) {
    console.error('[exportExcel]', err);
    toast.err(`导出失败：${err.message || err}`);
    return false;
  }
}

/* ============================ CSV ============================ */

export function exportCsv(doc) {
  if (!doc) { toast.warn(t('msg.needDoc')); return false; }
  const d = collectDocData(doc);
  const quote = (v) => {
    const s = String(v ?? '');
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [];
  lines.push([d.docTitle, doc.docNo || '', doc.date || ''].map(quote).join(','));
  lines.push('');
  lines.push(d.itemCols.map((c) => quote(c.label)).join(','));
  for (const row of d.items) lines.push(row.map(quote).join(','));
  lines.push('');
  for (const [k, v] of d.totals) lines.push([quote(k), quote(v)].join(','));

  const blob = new Blob(['\ufeff', lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
  downloadBlob(blob, `${baseFileName(doc)}.csv`);
  toast.ok(t('exp.csvDone'), 2400);
  return true;
}

/* ============================ 统一入口 ============================ */

export async function exportAs(doc, format) {
  if (!doc) { toast.warn(t('msg.needDoc')); return false; }
  if (format === 'word') return exportWord(doc);
  if (format === 'excel') return exportExcel(doc);
  if (format === 'csv') return exportCsv(doc);
  toast.warn(t('exp.unknownFormat'));
  return false;
}

export function exportFormats() {
  return [
    { key: 'word', icon: '📝', labelKey: 'exp.word', descKey: 'exp.wordDesc', ext: '.docx' },
    { key: 'excel', icon: '📊', labelKey: 'exp.excel', descKey: 'exp.excelDesc', ext: '.xlsx' },
    { key: 'csv', icon: '📑', labelKey: 'exp.csv', descKey: 'exp.csvDesc', ext: '.csv' },
  ];
}
