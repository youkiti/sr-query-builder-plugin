import { getUiLanguage, t } from '@/lib/i18n';
import type { FormulaBlock } from '@/lib/search-formula-md';
import type { BlockTable, TableItem, TableRow } from '@/lib/search-formula-md/blockTable';
import { ROUTE_LABELS } from '../router';

export interface DisplayBlock extends FormulaBlock {
  heading: string;
  hits?: number;
  table: BlockTable | null;
}

export function copyText(blocks: DisplayBlock[]): string {
  const sections: string[] = [];
  for (const { heading, table, expression, isCombination } of blocks) {
    if (isCombination) continue;
    if (!table) {
      sections.push(`# ${heading}${t('formulaTable.unsplit')}\n${expression}`);
      continue;
    }
    const plain: string[] = [];
    const conditional: string[] = [];
    for (const row of table.rows) {
      const words = row.stages.flatMap(stage => stage.items.flatMap(item => item.terms))
        .filter(term => term.kind === 'freeword' || term.kind === 'proximity');
      if (row.kind === 'conditional') {
        if (words.length) conditional.push(row.source);
      } else {
        for (const word of words) plain.push(word.text);
      }
    }
    if (plain.length) sections.push([`# ${heading}${t('formulaTable.plain')}`, ...plain].join('\n'));
    if (conditional.length) sections.push([`# ${heading}${t('formulaTable.conditional')}`, ...conditional].join('\n'));
  }
  return sections.join('\n\n');
}

export function hitsText(block: DisplayBlock): string {
  return block.hits == null ? '' : t('formulaTable.hits', { count: block.hits.toLocaleString(getUiLanguage()) });
}

export function conditionText(table: BlockTable): string {
  const info = table.condition;
  if (!info) return '';
  const range = (text: string) => getUiLanguage() === 'en' ? text.replace('〜', '–') : text;
  return t(info.both ? 'formulaTable.both' : 'formulaTable.all', {
    plain: range(info.plain),
    required: info.required.map(range).join(t('formulaTable.separator')),
    blocks: ROUTE_LABELS.blocks,
  });
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function itemHtml(item: TableItem, index: number): string {
  let offset = 0;
  let html = '';
  for (const term of item.terms) {
    html += escapeHtml(item.text.slice(offset, term.start - item.start));
    html += `<span class="formula-table__term formula-table__term--${term.kind}">${escapeHtml(term.text)}</span>`;
    offset = term.end - item.start;
  }
  html += escapeHtml(item.text.slice(offset));
  const or = index ? '<span class="formula-table__or"> OR </span>' : '';
  return `<span class="formula-table__item">${or}<span class="formula-table__expression">${html}</span></span>`;
}

function rowHtml(row: TableRow): string {
  const kind = row.kind === 'conditional' ? (row.hasAnd ? 'and' : 'not') : row.kind;
  const part = (i: number) => row.kind === 'conditional'
    ? `<small>${t('formulaTable.part', { n: i + 1 })}</small> ` : '';
  const stages = row.stages.map((stage, i) => {
    const join = stage.join ? `<strong class="formula-table__join">${stage.join}</strong>` : '';
    return `${join}<div class="formula-table__stage">${part(i)}${stage.items.map(itemHtml).join('')}</div>`;
  });
  const counts = row.stages.map((s, i) => `<div>${part(i)}${s.count}</div>`);
  return `<tr><th scope="row">${escapeHtml(row.number)}</th><td>${t(`formulaTable.${kind}`)}</td>
    <td>${stages.join('')}</td><td>${counts.join('')}</td></tr>`;
}

/** 画面と印刷で同じ表を使う。式に由来する文字列はすべてエスケープする。 */
export function tableHtml(table: BlockTable, headingId: string): string {
  const columns = ['row', 'kind', 'terms', 'count'] as const;
  return `<table aria-labelledby="${escapeHtml(headingId)}"><thead><tr>${columns.map(key =>
    `<th scope="col">${t(`formulaTable.${key}`)}</th>`).join('')}</tr></thead>
    <tbody>${table.rows.map(rowHtml).join('')}</tbody></table>`;
}

export function reviewHtml(project: string, version: string | null, blocks: DisplayBlock[]): string {
  const title = escapeHtml(project);
  const label = version === null ? t('formulaTable.draft') : t('formulaTable.version', { id: version });
  const combinations = blocks.filter(b => b.isCombination).map(b =>
    `<p><code>${escapeHtml(`#${b.id} = ${b.expression}`)}</code> ${hitsText(b)}</p>`);
  const sections = blocks.filter(b => !b.isCombination).map((b, i) => {
    const id = `block-${i}`;
    const heading = `<h2 id="${id}">${escapeHtml(b.heading)} ${hitsText(b)}</h2>`;
    if (!b.table) return heading + `<p>${escapeHtml(t('formulaTable.fallback', { id: b.id }))}</p><pre>${escapeHtml(b.expression)}</pre>`;
    const note = conditionText(b.table);
    return heading + tableHtml(b.table, id) + (note ? `<p>${escapeHtml(note)}</p>` : '');
  });
  return `<!doctype html>
<html lang="${getUiLanguage()}"><head><meta charset="utf-8"><title>${title}</title>
<style>
body{font:14px/1.6 sans-serif;color:#1a1a1f;overflow-wrap:anywhere}
table{border-collapse:collapse;width:100%}th,td{border:1px solid #aaa;padding:6px;vertical-align:top;text-align:left}
th:last-child,td:last-child{text-align:right}h2{break-after:avoid}
pre,.formula-table__expression{white-space:pre-wrap;font-family:monospace}
.formula-table__join,.formula-table__stage small{display:block}
.formula-table__term--mesh{color:#1f6b3a}.formula-table__term--freeword{color:#1f4fb8}
.formula-table__term--proximity{color:#6b3a94}.formula-table__term--other{background:#f7f7f9}
</style></head><body><h1>${title}</h1><p>${escapeHtml(label)}</p>
<p>${escapeHtml(t('formulaTable.notice', { screen: ROUTE_LABELS.export }))}</p>
${combinations.join('\n')}${sections.join('\n')}<p>${t('formulaTable.note')}</p></body></html>`;
}
