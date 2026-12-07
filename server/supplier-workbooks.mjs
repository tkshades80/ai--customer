import { createHash } from 'node:crypto';
import { convertDocument } from './docling.mjs';
import * as XLSX from 'xlsx/xlsx.mjs';
import { sheetLayout } from '../src/domain/workbook-layout.mjs';
import { checkOfficeArchive } from './product-workbooks.mjs';
import { hasModelHeader, mentionsModel } from './model-parameters.mjs';

const fail = (status, message) => Object.assign(new Error(message), { status });
const roles = {
  model:
    /^(型号或品名|型号|产品型号|完整型号|货号|完整货号|货号全称|产品编码|编码|sku|model(?:no|number|code)?|productcode|productioncode)$/u,
  name: /^(品名|产品名称|商品名称|item|itemname|productname)$/u,
  price:
    /^(外销参考|外销参考价|对客参考价|对客单价|参考价格|参考单价|报价|单价|价格|unitprice|referenceprice|price)$/u,
  configuration: /^(配置|工艺|款式|销售组合|销售配置|variant|configuration|workmanship)$/u,
  currency: /^(币种|货币|currency)$/u,
  unit: /^(计价单位|报价单位|单位|unit|uom)$/u,
  minimum:
    /^(起订量|起订数量|最少订数|最低订量|最小订购量|最少订购数量|moq|minimumorder(?:quantity)?)$/u,
  conditions:
    /^(适用条件|条件|报价条件|价格条件|数量条件|数量档|数量范围|交货条件|terms|conditions|qtybreak|quantitybreak)$/u,
  photo: /^(图片|产品图片|配图|规格图|型号图|photos?|pictures?|images?)$/u,
};
const labels = {
  model: '型号或品名',
  name: '品名',
  price: '参考价格',
  configuration: '配置',
  currency: '币种',
  unit: '单位',
  minimum: '起订量',
  conditions: '适用条件',
};
const currencies = 'USD|CNY|RMB|EUR|GBP|CAD|AUD|HKD|JPY|CHF|NZD|SGD';
const currencyPattern = new RegExp('(?<![A-Z])(?:' + currencies + ')(?![A-Z])|[€£¥]', 'iu');
const normalized = (value) =>
  String(value ?? '')
    .normalize('NFKC')
    .trim();
const headerKey = (value) =>
  normalized(value)
    .toLowerCase()
    .replace(/[\s().：:_-]/gu, '');
const denomKey = (value) => headerKey(value).replace(/\//gu, '');
const keyOfRole = (value) => {
  const key = headerKey(value).replace(new RegExp('(?:' + currencies + ')(?:/[^/]+)?$', 'iu'), '');
  return Object.entries(roles).find(([, pattern]) => pattern.test(key))?.[0];
};
const ref = (r, c) => XLSX.utils.encode_cell({ r, c });
const displayCell = (cell) => {
  if (cell == null || cell.v == null || cell.t === 'e') return '';
  if (cell.t === 'n' && (!cell.z || cell.z === 'General'))
    return String(Number(cell.v.toPrecision(15)));
  return String(cell.w ?? cell.v).trim();
};
const sheetRange = (sheet) => XLSX.utils.decode_range(sheet['!ref'] ?? 'A1');
const originalAt = (sheet, r, c) => {
  const cell = sheet['!data']?.[r]?.[c];
  return { ref: ref(r, c), text: displayCell(cell), ...(cell?.f && { formula: cell.f }) };
};
function openWorkbook(bytes) {
  checkOfficeArchive(bytes);
  let book;
  try {
    book = XLSX.read(bytes, {
      type: 'buffer',
      dense: true,
      cellStyles: true,
      cellNF: true,
      cellFormula: true,
      bookFiles: true,
    });
  } catch (cause) {
    throw Object.assign(fail(422, '无法读取 XLSX 工作簿，请检查原件。'), { cause });
  }
  // SheetJS tolerates truncated worksheet XML as an empty sheet.
  const worksheets = book.keys.filter((path) => /^xl\/worksheets\/[^/]+\.xml$/iu.test(path));
  if (
    book.SheetNames.some((name) => !book.Sheets[name]) ||
    worksheets.some((path) => {
      const xml = Buffer.from(book.files[path].content || []).toString('utf8');
      return (
        !/<\/(?:[\w.-]+:)?worksheet\s*>\s*$/u.test(xml) &&
        !/<(?:[\w.-]+:)?worksheet(?:\s[^<>]*)?\/>\s*$/u.test(xml)
      );
    })
  )
    throw fail(422, '工作簿包含无法读取的工作表。');
  if (book.SheetNames.length > 150) throw fail(413, '工作簿最多 150 张工作表');
  for (const sheet of Object.values(book.Sheets)) {
    const { e } = sheetRange(sheet);
    if (e.r >= 20000 || e.c >= 150) throw fail(413, '每张工作表最多 20000 行、150 列');
  }
  return book;
}

function rowColumns(sheet, row) {
  if (sheet['!rows']?.[row]?.hidden) return [];
  const cells = sheet['!data']?.[row] ?? [];
  return cells.flatMap((cell, column) => {
    const { text } = originalAt(sheet, row, column);
    return text ? [{ column, text, role: keyOfRole(text) }] : [];
  });
}

// Repeated header rows delimit vertical blocks. The same row can contain two
// side-by-side blocks when each starts with its own area and has a price header.
function headerBlocks(sheet) {
  const { s, e } = sheetRange(sheet);
  const result = [];
  for (let r = s.r; r <= e.r; r++) {
    const columns = rowColumns(sheet, r);
    if (columns.length < 2) continue;
    const parts = [[]];
    for (const col of columns) {
      const part = parts.at(-1);
      if (part.length && col.column - part.at(-1).column > 1) parts.push([]);
      parts.at(-1).push(col);
    }
    const modelPrice = (cols) =>
      cols.some((c) => ['model', 'name'].includes(c.role)) &&
      cols.some((c) => c.role === 'price' || /价|price|cost/iu.test(c.text));
    const split = parts.filter(modelPrice).length >= 2;
    for (const cols of split ? parts.filter(modelPrice) : [columns]) {
      if (!modelPrice(cols)) continue;
      result.push({
        r,
        start: split ? cols[0].column : s.c,
        end: split ? cols.at(-1).column : e.c,
        hasPriceRole: cols.some((column) => column.role === 'price'),
      });
    }
  }
  return result;
}

export function hasSupplierQuote(bytes) {
  let book;
  try {
    book = openWorkbook(bytes);
  } catch (error) {
    if (error.status >= 400 && error.status < 500) return false;
    throw error;
  }
  const sheets = book.SheetNames.flatMap((name, index) =>
    book.Workbook?.Sheets?.[index]?.Hidden ? [] : [book.Sheets[name]],
  );
  // Mixed reply-rule workbooks keep their existing per-sheet views.
  if (
    sheets.some((sheet) =>
      (sheet['!data'] || [])
        .slice(0, 20)
        .some(
          (_, row) =>
            sheetLayout(rowColumns(sheet, row).map(({ text }) => text)).kind === 'knowledge',
        ),
    )
  )
    return false;
  return sheets.some((sheet) => headerBlocks(sheet).some((block) => block.hasPriceRole));
}

function columnsFor(sheet, mapping, bounds) {
  const columns = [];
  for (let c = bounds.start; c <= bounds.end; c++) {
    const sources = new Map();
    for (let row = mapping.headerStart - 1; row < mapping.headerEnd; row++) {
      const merge = sheet['!merges']?.find(
        (x) => x.s.r <= row && x.e.r >= row && x.s.c <= c && x.e.c >= c,
      );
      const origin = originalAt(sheet, merge?.s.r ?? row, merge?.s.c ?? c);
      if (origin.text)
        sources.set(
          origin.ref,
          merge ? { ...origin, range: XLSX.utils.encode_range(merge) } : origin,
        );
    }
    const originals = [...sources.values()];
    const label = originals.at(-1)?.text || '';
    columns.push({ column: c + 1, label, role: keyOfRole(label), sources: originals });
  }
  return columns;
}

function defaultFields(columns) {
  return Object.fromEntries(
    Object.keys(roles).flatMap((role) => {
      const found = columns.filter((c) => c.role === role);
      return found.length === 1 ? [[role, found[0].column]] : [];
    }),
  );
}

function regionSpec(sheet, { r, start, end }, next, fallback) {
  const parent = (sheet['!merges'] || []).some(
    (m) => m.s.r === r - 1 && m.e.r <= r && m.s.c >= start && m.e.c <= end,
  );
  const last = next ? next.r - 1 : sheetRange(sheet).e.r;
  let dataEnd = r + 1;
  for (let i = r + 1; i <= last; i++) {
    const hasValues = rowColumns(sheet, i).some((c) => c.column >= start && c.column <= end);
    if (!hasValues && next && dataEnd > r + 1) break;
    if (hasValues) dataEnd = i + 1;
  }
  if (
    next &&
    (sheet['!merges'] || []).some(
      (m) => m.s.r === next.r - 1 && m.s.c >= next.start && m.e.c <= next.end,
    )
  )
    dataEnd = Math.min(dataEnd, next.r - 1);
  const mapping = {
    headerStart: r + (parent ? 0 : 1),
    headerEnd: r + 1,
    dataStart: r + 2,
    dataEnd: Math.max(r + 1, dataEnd),
    fields: {},
  };
  const columns = columnsFor(sheet, mapping, { start, end });
  mapping.fields = defaultFields(columns);
  const ambiguousPrice = columns.some(
    (c) => c.role !== 'price' && /price|cost|税价|进价|成本|采购价|阶梯价/iu.test(c.label),
  );
  return {
    mapping,
    columns,
    recognized:
      !fallback &&
      !ambiguousPrice &&
      Boolean((mapping.fields.model || mapping.fields.name) && mapping.fields.price),
  };
}

function validateMapping(mapping, bounds, sheet) {
  const integers = ['headerStart', 'headerEnd', 'dataStart', 'dataEnd'];
  const fields = mapping?.fields;
  if (
    !integers.every((key) => Number.isSafeInteger(mapping?.[key])) ||
    mapping.headerStart < 1 ||
    mapping.headerEnd < mapping.headerStart ||
    mapping.headerEnd - mapping.headerStart >= 8 ||
    mapping.dataStart <= mapping.headerEnd ||
    mapping.dataEnd < mapping.dataStart ||
    mapping.dataEnd > sheetRange(sheet).e.r + 1 ||
    !fields ||
    Array.isArray(fields) ||
    typeof fields !== 'object' ||
    !(fields.model || fields.name) ||
    !fields.price ||
    Object.keys(fields).some((key) => !Object.hasOwn(roles, key)) ||
    Object.values(fields).some(
      (c) => !Number.isSafeInteger(c) || c <= bounds.start || c > bounds.end + 1,
    ) ||
    new Set(Object.values(fields)).size !== Object.keys(fields).length
  )
    throw fail(400, '请检查表头、数据范围和列映射。型号和单价必须映射到不同的列。');
  return mapping;
}

function suggestedFields(previous, columns) {
  const fields = {};
  if (!previous) return fields;
  for (const [role, col] of Object.entries(previous.mapping.fields)) {
    const old = previous.columns.find((c) => c.column === col);
    const found = columns.filter(
      (c) =>
        old &&
        (headerKey(c.label) === headerKey(old.label) || (old.role === role && c.role === role)),
    );
    if (found.length === 1) fields[role] = found[0].column;
  }
  return fields;
}

function denominations(text, unitColumn = false) {
  const value = normalized(text);
  const currency = currencyPattern.exec(value)?.[0].toUpperCase() ?? '';
  const unit =
    /\/\s*([\p{Script=Han}a-z0-9²³]+)(?=[\s）),.;；。]|$)/iu.exec(value)?.[1] ??
    (unitColumn && /^[\p{Script=Han}a-z0-9²³]+$/iu.test(value) && !currency ? value : '');
  const alias = { RMB: 'CNY', '¥': 'CNY', '€': 'EUR', '£': 'GBP' };
  return { currency: alias[currency] ?? currency, unit };
}
const unitKey = (unit) => {
  const key = denomKey(unit);
  return (
    {
      pc: '件',
      pcs: '件',
      piece: '件',
      pieces: '件',
      set: '套',
      sets: '套',
      box: '盒',
      boxes: '盒',
    }[key] ?? key
  );
};
function currencyUnits(origins, role) {
  return origins.flatMap(({ source, unitColumn }) => {
    const value = denominations(source.text, unitColumn)[role];
    return value ? [{ value, source }] : [];
  });
}

const scopedNote = /^(?:本表|本区(?:域)?|本组|以上(?:报价|产品)|all (?:prices|items))/iu;
const noteRow =
  /^(?:说明|备注|注意|注[:：]|本表|本区|本组|以上|交期|付款|包装|note(?:\b|:)|all (?:prices|items))/iu;
function minimumNote(text) {
  const value = normalized(text).replace(
    /^(?:(?:本表|本区(?:域)?|本组|以上)(?:所列)?(?:报价|产品)?(?:均为|均按|均|为)?|all (?:prices|items))\s*[:：]?\s*/iu,
    '',
  );
  const amount =
    /^(\d+(?:\.\d+)?)\s*([\p{Script=Han}a-z]+)\s*起(?:订)?[。.]?$/iu.exec(value) ||
    /^(?:最低订量|起订量|MOQ|minimum order(?: quantity)?)\s*(?:为|是|[:=])?\s*(\d+(?:\.\d+)?)\s*([\p{Script=Han}a-z]+)[。.]?$/iu.exec(
      value,
    );
  return amount ? amount[1] + ' ' + amount[2] : '';
}

function rowEntry(sheet, region, row, scopedNotes, ambiguousMinimum) {
  const { mapping, columns, id, status } = region;
  const { fields } = mapping;
  const get = (key) => (fields[key] ? originalAt(sheet, row, fields[key] - 1) : undefined);
  const model = get(fields.model ? 'model' : 'name');
  if (!model?.text || model.text.length > 300) return null;
  const amount = get('price');
  const evidence = { model };
  const issues = [],
    conflicts = [];
  if (!fields.model) issues.push('缺少完整型号列');
  const cells = [{ field: labels.model, ...model, value: model.text }];
  const cellFor = (role, source, value = source?.text || '') => {
    if (
      !source &&
      !value &&
      !['currency', 'unit', 'configuration', 'minimum', 'conditions'].includes(role)
    )
      return;
    if (source) evidence[role] = source;
    // Virtual fields retain the real source; their ref stays on the product row
    // and cannot overlap a real cell correction.
    const base = source && XLSX.utils.decode_cell(source.ref);
    const cellRef =
      base?.r === row && !cells.some((c) => c.ref === source.ref)
        ? source.ref
        : ref(row, 150 + Object.keys(labels).indexOf(role));
    cells.push({
      field: labels[role],
      ref: cellRef,
      value,
      ...(source && {
        sourceRef: source.ref,
        raw: source.text,
        ...(source.formula && { formula: source.formula }),
      }),
    });
  };
  const originalAmount = normalized(amount?.text);
  const number = new RegExp(
    '^(?:' +
      currencies +
      '|[€£¥$])?\\s*(\\d+(?:,\\d{3})*(?:\\.\\d+)?|\\.\\d+)\\s*(?:' +
      currencies +
      '|[€£¥$])?(?:\\s*/\\s*[\\p{Script=Han}a-z0-9²³]+)?$',
    'iu',
  ).exec(originalAmount)?.[1];
  cellFor('price', amount, number?.replace(/,/gu, '') ?? '');
  if (!number) issues.push(originalAmount ? '金额需要核对' : '缺少金额');
  const header = columns.find((c) => c.column === fields.price)?.sources || [];
  const rowDenominations = [
    { source: get('currency') },
    { source: get('unit'), unitColumn: true },
    { source: amount },
  ].filter((entry) => entry.source?.text);
  const allDenominations = [
    ...header.map((source) => ({ source })),
    ...scopedNotes.map((source) => ({ source })),
    ...rowDenominations,
  ];
  const chosen = {};
  for (const role of ['unit', 'currency']) {
    const alternatives = currencyUnits(allDenominations, role);
    const preferred = currencyUnits(rowDenominations, role)[0] || alternatives[0];
    const kind = role === 'unit' ? '计价单位' : '币种';
    if (!preferred) issues.push('缺少' + kind);
    if (
      new Set(alternatives.map(({ value }) => (role === 'unit' ? unitKey(value) : value))).size > 1
    ) {
      issues.push(kind + '与表头或原行不一致');
      for (const { source } of alternatives)
        if (!conflicts.some((item) => item.ref === source.ref)) conflicts.push(source);
    }
    chosen[role] = preferred;
  }
  for (const role of ['unit', 'currency']) {
    const match = chosen[role];
    cellFor(role, match?.source ?? get(role), match?.value || '');
  }
  if (fields.model) cellFor('name', get('name'));
  cellFor('configuration', get('configuration'));
  const rowMinimum = get('minimum');
  const minimums = scopedNotes
    .map((source) => ({ source, value: minimumNote(source.text) }))
    .filter(({ value }) => value);
  const fallback = minimums[0];
  const minimumSource = rowMinimum?.text ? rowMinimum : fallback?.source || ambiguousMinimum;
  const minimum = rowMinimum?.text || fallback?.value || '';
  cellFor('minimum', minimumSource, minimum);
  const minimumKey = (value) => {
    const [, number, unit = ''] =
      /^(\d+(?:\.\d+)?)\s*([\p{Script=Han}a-z]+)?$/iu.exec(normalized(value)) || [];
    return number
      ? JSON.stringify([Number(number), unitKey(unit || chosen.unit?.value || '')])
      : '';
  };
  const differentMinimums =
    new Set(
      [rowMinimum?.text, ...minimums.map(({ value }) => value)].filter(Boolean).map(minimumKey),
    ).size > 1;
  if (ambiguousMinimum || differentMinimums || (minimum && !minimumKey(minimum))) {
    issues.push('起订量需要核对');
    for (const source of [rowMinimum, ambiguousMinimum, ...minimums.map(({ source }) => source)])
      if (source?.text && !conflicts.some((item) => item.ref === source.ref))
        conflicts.push(source);
  }
  for (const column of columns) {
    if (!column.label || Object.values(fields).includes(column.column)) continue;
    const source = originalAt(sheet, row, column.column - 1);
    if (source.text && !column.role)
      cells.push({ field: column.label, ref: source.ref, value: source.text });
  }
  const terms = scopedNotes.filter(
    (note) => !minimumNote(note.text) && /起订|起订量|\bmoq\b|条件|最少/iu.test(note.text),
  );
  if (terms.length && !get('conditions')?.text)
    cellFor('conditions', terms[0], terms.map((term) => term.text).join('；'));
  else cellFor('conditions', get('conditions'));
  if (
    cells.some(
      (cell) =>
        cell.field !== '型号或品名' &&
        /^(?:已?(?:撤销|撤回|取消)(?:该款?报价|此报价)?|已停供|withdrawn|discontinued)$/iu.test(
          normalized(cell.value),
        ),
    )
  )
    issues.push('供应商已撤销该条报价');
  cells[0].quote = {
    regionId: id,
    sheet: region.sheet,
    mappingStatus: status,
    issues,
    conflicts,
    evidence,
  };
  cells.push({
    field: '来源',
    ref: ref(row, 180),
    value: region.sheet + '!' + (amount?.ref || model.ref),
  });
  return { sheet: region.sheet, number: row + 1, cells, photoColumn: fields.photo };
}

function phaseFor(sheet, region) {
  if (
    !region.mapping.fields.price ||
    !(region.mapping.fields.model || region.mapping.fields.name) ||
    region.status === 'unmapped'
  )
    return [];
  const rows = [];
  const { dataStart, dataEnd } = region.mapping;
  const notes = [];
  const inferredMinimums = [];
  const entries = [];
  for (let i = dataStart - 1; i < dataEnd; i++) {
    const nonempty = rowColumns(sheet, i).filter(
      (c) => c.column >= region.start && c.column <= region.end,
    );
    if (!nonempty.length) continue;
    if (nonempty.length === 1) {
      const note = originalAt(sheet, i, nonempty[0].column);
      if (scopedNote.test(note.text)) {
        notes.push(note);
        continue;
      }
      if (minimumNote(note.text)) {
        inferredMinimums.push({ row: i, note });
        continue;
      }
      if (noteRow.test(note.text)) continue;
    }
    entries.push(i);
  }
  let ambiguousMinimum;
  for (const { row, note } of inferredMinimums)
    if (row === entries.at(-1) + 1) notes.push(note);
    else ambiguousMinimum ||= note;
  for (const i of entries) {
    const row = rowEntry(sheet, region, i, notes, ambiguousMinimum);
    if (row) rows.push(row);
  }
  return rows;
}

function sheetRegions(sheet, name, known, suggested, update) {
  const { s, e } = sheetRange(sheet);
  const blocks = headerBlocks(sheet);
  const first = (sheet['!data'] || []).findIndex((_, i) => rowColumns(sheet, i).length);
  if (!blocks.length && first < 0) return [];
  const guesses = blocks.length ? blocks : [{ r: first, start: s.c, end: e.c }];
  const candidates = guesses.map((bounds, index) => {
    const id = name + ':' + ref(bounds.r, bounds.start);
    const prior = known.find((item) => item.id === id);
    const next = guesses
      .slice(index + 1)
      .find((item) => item.r > bounds.r && item.start <= bounds.end && item.end >= bounds.start);
    const spec = regionSpec(sheet, bounds, next, !blocks.length);
    return { id, prior, bounds, spec };
  });
  return candidates.map(({ id, prior, bounds, spec }, index) => {
    const selected = update?.region === id;
    const headings = rowColumns(sheet, spec.mapping.headerStart - 2).filter(
      (c) => c.column >= bounds.start && c.column <= bounds.end,
    );
    const title = headings.length === 1 ? headings[0].text : '';
    const matching = suggested.filter(
      (item) =>
        (item.sheet === name || suggested.length === 1) &&
        Object.keys(suggestedFields(item, spec.columns)).length >= 2,
    );
    const named = title && matching.find((item) => item.title === title);
    const historical = named
      ? suggestedFields(named, spec.columns)
      : matching.length === 1
        ? suggestedFields(matching[0], spec.columns)
        : {};
    const history = Object.keys(historical).length > 0;
    const mapping = selected
      ? validateMapping(update.mapping, bounds, sheet)
      : (prior?.mapping ?? {
          ...spec.mapping,
          fields: { ...spec.mapping.fields, ...historical },
        });
    if (
      selected &&
      candidates.some((other) => {
        const columnsOverlap = other.bounds.start <= bounds.end && other.bounds.end >= bounds.start;
        const extent = other.prior?.mapping ?? other.spec.mapping;
        return (
          other.id !== id &&
          columnsOverlap &&
          mapping.headerStart <= extent.dataEnd &&
          mapping.dataEnd >= extent.headerStart
        );
      })
    )
      throw fail(400, '数据范围与同一工作表的其他区域重叠。');
    const status =
      selected || prior?.status === 'confirmed'
        ? 'confirmed'
        : spec.recognized
          ? 'suggested'
          : 'unmapped';
    return {
      id,
      sheet: name,
      ...(title && { title }),
      index: index + 1,
      start: bounds.start,
      end: bounds.end,
      mapping,
      columns: columnsFor(sheet, mapping, bounds),
      status,
      historical: prior?.historical || history,
      ...(prior?.reviewEdits?.length && { reviewEdits: prior.reviewEdits }),
    };
  });
}

async function extractPictures(bytes, book, rows) {
  const figures = [];
  if (!bytes.includes(Buffer.from('xl/drawings/'))) return figures;
  const { pictures } = await convertDocument(bytes, 'xlsx', { quote: 'quote-pictures' });
  const owners = new Map(
    rows.map((row) => [
      JSON.stringify([row.originalSheet || row.sheet, row.number, row.photoColumn]),
      row,
    ]),
  );
  const description = (record) => ({
    key: JSON.stringify([record.sheet, record.number]),
    sheet: record.originalSheet || record.sheet,
    model: record.cells[0].value,
    configuration: record.cells.find((cell) => cell.field === labels.configuration)?.value || '',
  });
  const identifiable = (record) =>
    !record.cells[0].quote.issues.some((issue) =>
      ['缺少完整型号列', '缺少区分重复型号的配置', '同型号的配置及价格条件重复'].includes(issue),
    );
  for (const { sheet, row, col, source, fits, data } of pictures) {
    const jpeg = Buffer.from(data, 'base64');
    if (jpeg.length > 524288) continue;
    const owner = owners.get(JSON.stringify([sheet, row, col]));
    const range = source.split('!').at(-1);
    const first = XLSX.utils.decode_cell(range.split(':')[0]);
    const last = XLSX.utils.decode_cell(range.split(':').at(-1));
    const caption = originalAt(book.Sheets[sheet], last.r + 1, col - 1);
    const hasCaption = /^(?:共用图|适用型号|适用款式|models?[:：])/iu.test(caption.text);
    const exclusive = fits && owner && identifiable(owner);
    const candidates = exclusive
      ? [description(owner)]
      : hasCaption
        ? rows
            .filter(
              (record) => (record.originalSheet || record.sheet) === sheet && identifiable(record),
            )
            .map(description)
            .filter((record, _, sameSheet) => {
              const token = tokensMentioning(caption.text, record.model);
              return (
                token &&
                (!sameSheet.some(
                  (other) =>
                    other.key !== record.key &&
                    other.model.toLowerCase() === record.model.toLowerCase() &&
                    other.configuration !== record.configuration,
                ) ||
                  token.some(
                    (text) =>
                      record.configuration &&
                      Array.from(text.matchAll(/[（(]([^）)]+)[）)]/gu), (match) =>
                        normalized(match[1]),
                      ).includes(normalized(record.configuration)),
                  ))
              );
            })
        : [];
    const sha = createHash('sha256').update(jpeg).digest('hex');
    const reviewKey = createHash('sha256').update(source).update(jpeg).digest('hex');
    if (figures.some((figure) => figure.reviewKey === reviewKey)) continue;
    figures.push({
      label: hasCaption
        ? caption.text
        : exclusive
          ? '同行配图建议'
          : first.r === last.r && !owner
            ? '原表参考图'
            : '待核对图片',
      ...(hasCaption && { captionRef: caption.ref, caption: caption.text }),
      source,
      sheet,
      range,
      jpeg,
      sha,
      reviewKey,
      candidates,
      suggestion: exclusive ? 'main' : first.r === last.r && !owner ? 'reference' : undefined,
    });
  }
  return figures;
}

function tokensMentioning(caption, model) {
  const mentions = caption.split(/[、,，;；及与和]/u).filter((part) => mentionsModel(part, model));
  return mentions.length ? mentions : null;
}

export async function readSupplierQuote(bytes, { known = [], suggested = [], update } = {}) {
  const book = openWorkbook(bytes);
  const regions = [],
    rows = [],
    sheets = [];
  for (const [i, sheet] of book.SheetNames.entries()) {
    if (book.Workbook?.Sheets?.[i]?.Hidden) continue;
    const native = book.Sheets[sheet];
    const current = sheetRegions(native, sheet, known, suggested, update);
    for (const reg of current) {
      const horizontalNeighbor = current.some(
        (other) =>
          other !== reg &&
          (other.end < reg.start || other.start > reg.end) &&
          other.mapping.headerEnd === reg.mapping.headerEnd,
      );
      if (reg.start > 0 && horizontalNeighbor) reg.rowSheet = sheet + ' · 区域 ' + reg.index;
    }
    const records = current.flatMap((region) =>
      phaseFor(native, region).map((row) =>
        region.rowSheet ? { ...row, sheet: region.rowSheet, originalSheet: sheet } : row,
      ),
    );
    regions.push(...current);
    rows.push(...records);
    const rowSheets = [sheet, ...current.flatMap((reg) => reg.rowSheet || [])];
    for (const name of rowSheets) {
      const subset = current.filter((region) => (region.rowSheet || sheet) === name);
      if (!subset.length) continue;
      sheets.push({
        name,
        rows: records.filter((rec) => rec.sheet === name).length,
        kind: 'quote',
        fields: subset.some((reg) => reg.mapping.fields.photo) ? { photo: '配图' } : {},
      });
    }
  }
  const keyForRow = (row) => row.cells[0].value.toLowerCase();
  const occurrences = new Map();
  const identities = new Map();
  const keyForIdentity = (row) =>
    JSON.stringify([
      row.cells[0].quote.regionId,
      keyForRow(row),
      row.cells
        .filter((cell) =>
          [labels.configuration, labels.minimum, labels.conditions].includes(cell.field),
        )
        .map((cell) => cell.value),
    ]);
  for (const row of rows) {
    const model = keyForRow(row);
    occurrences.set(model, (occurrences.get(model) || 0) + 1);
    const key = keyForIdentity(row);
    identities.set(key, (identities.get(key) || 0) + 1);
  }
  for (const row of rows) {
    if (
      occurrences.get(keyForRow(row)) > 1 &&
      !row.cells.some((cell) => cell.field === labels.configuration && cell.value)
    )
      row.cells[0].quote.issues.push('缺少区分重复型号的配置');
    if (identities.get(keyForIdentity(row)) > 1)
      row.cells[0].quote.issues.push('同型号的配置及价格条件重复');
  }
  if (update && !regions.some((r) => r.id === update.region)) throw fail(404, '报价区域不存在');
  if (!regions.length) throw fail(422, '没有可预览的工作表，请核对原件。');
  if (rows.length > 3000 || regions.length > 150)
    throw fail(413, '单份报价最多 3000 条、150 个区域，请分册导入');
  const figures = update?.preview ? [] : await extractPictures(bytes, book, rows);
  return {
    rows: rows.map(({ sheet, number, cells }) => [
      sheet,
      number,
      cells[0].value,
      JSON.stringify(cells),
    ]),
    figures,
    extraction: {
      model: '本机报价表解析',
      mode: 'quote_catalog',
      sheets,
      quoteRegions: regions,
      rowCount: rows.length,
      terms: [],
      facts: [],
      warnings: [],
      figures: figures.map(({ jpeg: _jpeg, ...figure }, index) => ({ ...figure, index })),
      extractedAt: new Date().toISOString(),
    },
  };
}

export function supplierQuoteSource(bytes, region, number, sourceRef, role, value) {
  const sheet = openWorkbook(bytes).Sheets[region.sheet];
  const { r, c } = XLSX.utils.decode_cell(sourceRef);
  const row = r + 1;
  const { headerStart, headerEnd, dataStart, dataEnd } = region.mapping;
  const source = originalAt(sheet, r, c);
  const note =
    row >= dataStart &&
    row <= dataEnd &&
    rowColumns(sheet, r).filter((cell) => cell.column >= region.start && cell.column <= region.end)
      .length === 1 &&
    (scopedNote.test(source.text) || (role === 'minimum' && !!minimumNote(source.text)));
  if (
    c < region.start ||
    c > region.end ||
    !source.text ||
    (row !== number && !(row >= headerStart && row <= headerEnd) && !note)
  )
    throw fail(400, '所填单元格不在该报价行、表头或区域说明内');
  const requested = normalized(value);
  const original = normalized(source.text);
  const unitColumn =
    c + 1 === region.mapping.fields.unit ||
    /^(?:件|套|盒|箱|卷|米|平方米|千克|个|包|袋|片|组|pcs?|pieces?|sets?|boxes?|cartons?|rolls?|kg|m[²23]?|sqm|units?|each)$/iu.test(
      original,
    );
  const denomination = denominations(original, unitColumn);
  let compatible = original === requested;
  if (role === 'currency')
    compatible = denomination.currency && denomination.currency === requested;
  if (role === 'unit')
    compatible = denomination.unit && unitKey(denomination.unit) === unitKey(requested);
  if (role === 'minimum' && minimumNote(original)) compatible = minimumNote(original) === requested;
  if (role === 'price') {
    const numeric = original.match(/\d[\d,]*(?:\.\d+)?|\.\d+/u)?.[0];
    compatible =
      row === number &&
      c + 1 === region.mapping.fields.price &&
      numeric &&
      Number(numeric.replace(/,/gu, '')) === Number(requested);
  }
  if (!compatible) throw fail(400, '校正值与所选原文不一致，请核对单元格或使用原位改价');
  return source;
}

export function quotePreviewPage(bytes, { sheet: name, q = '', page = '1' }) {
  const number = Number(page);
  if (
    !Number.isSafeInteger(number) ||
    number < 1 ||
    number > 20000 ||
    typeof name !== 'string' ||
    !name ||
    typeof q !== 'string' ||
    q.length > 200
  )
    throw fail(400, '工作表、查询或页码无效');
  const book = openWorkbook(bytes);
  const sheet = book.Sheets[name];
  if (!sheet || book.Workbook?.Sheets?.[book.SheetNames.indexOf(name)]?.Hidden)
    throw fail(404, '原工作表不存在');

  const { s, e } = sheetRange(sheet);
  const fields = new Map();
  let firstRow = s.r;
  let modelColumn;
  let nameColumn;
  for (let r = s.r; r <= Math.min(e.r, s.r + 19); r++) {
    const cells = rowColumns(sheet, r);
    const known = cells.flatMap(({ column, text }) => {
      const parts = text.split(/[\n&]/u).map((part) => part.trim());
      const role = parts.some(hasModelHeader)
        ? 'model'
        : parts
            .map((part) => (/^(名称|name)$/iu.test(part) ? 'name' : keyOfRole(part)))
            .find(Boolean);
      return role ? [{ column, role }] : [];
    });
    if (known.length < 2 || !known.some(({ role }) => role === 'model' || role === 'name')) {
      if (fields.size) break;
      continue;
    }
    for (const { column, text } of cells) {
      const prior = fields.get(column);
      fields.set(column, prior && prior !== text ? prior + ' / ' + text : text);
    }
    modelColumn = known.find(({ role }) => role === 'model')?.column ?? modelColumn;
    nameColumn = known.find(({ role }) => role === 'name')?.column ?? nameColumn;
    firstRow = r + 1;
  }

  const needle = q.trim().toLowerCase(),
    pageSize = 12;
  const rows = [];
  let total = 0;
  for (let r = firstRow; r <= e.r; r++) {
    if (sheet['!rows']?.[r]?.hidden) continue;
    const source = sheet['!data']?.[r] ?? [];
    if (needle && !source.some((cell) => displayCell(cell).toLowerCase().includes(needle)))
      continue;
    const identity = [modelColumn, nameColumn].find((column) => displayCell(source[column]));
    if (identity === undefined && !source.some((cell) => displayCell(cell))) continue;
    if (identity === undefined && (modelColumn !== undefined || nameColumn !== undefined)) continue;
    total++;
    if (total <= (number - 1) * pageSize || rows.length >= pageSize) continue;
    const cells = source.flatMap((cell, c) => {
      const value = displayCell(cell);
      return value
        ? [{ ref: ref(r, c), field: fields.get(c) || XLSX.utils.encode_col(c), value }]
        : [];
    });
    const selected =
      identity === undefined ? 0 : cells.findIndex((cell) => cell.ref === ref(r, identity));
    if (selected > 0) cells.unshift(cells.splice(selected, 1)[0]);
    rows.push({ number: r + 1, cells });
  }
  return { rows, total, pageSize };
}

export function sourceRows(bytes, sheetName, start, focus) {
  const sheet = openWorkbook(bytes).Sheets[sheetName];
  if (!sheet) throw fail(404, '原工作表不存在');
  const { e } = sheetRange(sheet);
  const row = Number(start);
  if (!Number.isSafeInteger(row) || row < 1 || row > e.r + 1) throw fail(400, '原表行号无效');
  const end = Math.min(row + 11, e.r + 1);
  const highlighted = typeof focus === 'string' ? focus.toUpperCase().split(',').slice(0, 20) : [];
  return {
    sheet: sheetName,
    start: row,
    end,
    total: e.r + 1,
    rows: Array.from({ length: end - row + 1 }, (_, i) => {
      const number = row + i;
      return {
        number,
        cells: Array.from({ length: e.c + 1 }, (_, c) => {
          const original = originalAt(sheet, number - 1, c);
          return { ...original, highlighted: highlighted.includes(original.ref) };
        }).filter((cell) => cell.text || cell.formula || cell.highlighted),
      };
    }),
  };
}
