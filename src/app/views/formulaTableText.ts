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
      sections.push(`# ${heading}${t('common.formulaTable.unsplit')}\n${expression}`);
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
    if (plain.length) sections.push([`# ${heading}${t('common.formulaTable.plain')}`, ...plain].join('\n'));
    if (conditional.length) sections.push([`# ${heading}${t('common.formulaTable.conditional')}`, ...conditional].join('\n'));
  }
  return sections.join('\n\n');
}

export function hitsText(block: DisplayBlock): string {
  return block.hits == null ? '' : t('common.formulaTable.hits', { count: block.hits.toLocaleString(getUiLanguage()) });
}

/** 名前の出どころを書く。古い版の式では、いまの承認内容と食い違うことがあるため。 */
export function namesNote(blocks: DisplayBlock[]): string {
  return blocks.some(b => b.heading !== `#${b.id}`)
    ? t('common.formulaTable.names', { blocks: ROUTE_LABELS.blocks }) : '';
}

export function conditionText(table: BlockTable): string {
  const info = table.condition;
  if (!info) return '';
  const range = (text: string) => getUiLanguage() === 'en' ? text.replace('〜', '–') : text;
  return t(info.both ? 'common.formulaTable.both' : 'common.formulaTable.all', {
    plain: range(info.plain),
    required: info.required.map(range).join(t('common.formulaTable.separator')),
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
    ? `<small>${t('common.formulaTable.part', { n: i + 1 })}</small> ` : '';
  const stages = row.stages.map((stage, i) => {
    const join = stage.join ? `<strong class="formula-table__join">${stage.join}</strong>` : '';
    return `${join}<div class="formula-table__stage">${part(i)}${stage.items.map(itemHtml).join('')}</div>`;
  });
  const counts = row.stages.map((s, i) => `<div>${part(i)}${s.count}</div>`);
  return `<tr><th scope="row">${escapeHtml(row.number)}</th><td>${t(`common.formulaTable.${kind}`)}</td>
    <td>${stages.join('')}</td><td>${counts.join('')}</td></tr>`;
}

/** 画面と印刷で同じ表を使う。式に由来する文字列はすべてエスケープする。 */
export function tableHtml(table: BlockTable, headingId: string): string {
  const columns = ['row', 'kind', 'terms', 'count'] as const;
  return `<table aria-labelledby="${escapeHtml(headingId)}"><thead><tr>${columns.map(key =>
    `<th scope="col">${t(`common.formulaTable.${key}`)}</th>`).join('')}</tr></thead>
    <tbody>${table.rows.map(rowHtml).join('')}</tbody></table>`;
}

export function reviewHtml(project: string, version: string | null, blocks: DisplayBlock[]): string {
  const title = escapeHtml(t('common.formulaTable.reviewTitle'));
  const label = version === null ? t('common.formulaTable.draft') : t('common.formulaTable.version', { id: version });
  const details = [project.trim(), label].filter(Boolean).join(' · ');
  const combinations = blocks.filter(b => b.isCombination).map(b =>
    `<p><code>${escapeHtml(`#${b.id} = ${b.expression}`)}</code> ${hitsText(b)}</p>`);
  const sections = blocks.filter(b => !b.isCombination).map((b, i) => {
    const id = `block-${i}`;
    const hits = hitsText(b);
    const heading = `<h2 id="${id}">${escapeHtml(b.heading)}</h2>` + (hits ? `<p>${hits}</p>` : '');
    if (!b.table) return heading + `<p>${escapeHtml(t('common.formulaTable.fallback', { id: b.id }))}</p><pre>${escapeHtml(b.expression)}</pre>`;
    const note = conditionText(b.table);
    return heading + tableHtml(b.table, id) + (note ? `<p>${escapeHtml(note)}</p>` : '');
  });
  return `<!doctype html>
<html lang="${getUiLanguage()}"><head><meta charset="utf-8"><title>${title}</title>
<style>
body{font:14px/1.6 sans-serif;color:#1a1a1f;overflow-wrap:anywhere}
table{border-collapse:collapse;table-layout:fixed;width:100%;min-width:640px}
th,td{box-sizing:border-box;border:1px solid #aaa;padding:6px;vertical-align:top;text-align:left}
th:first-child{width:9%;overflow-wrap:break-word}th:nth-child(2){width:18%}th:nth-child(3){width:59%}
th:last-child,td:last-child{width:14%;text-align:right;white-space:nowrap}h2{break-after:avoid}
pre,.formula-table__expression{white-space:pre-wrap;font-family:monospace}
.formula-table__join,.formula-table__stage small{display:block}
.formula-table__term--mesh{color:#1f6b3a;background:rgba(46,140,79,0.12)}
.formula-table__term--freeword{color:#1f4fb8;background:rgba(42,99,214,0.1)}
.formula-table__term--proximity{color:#6b3a94;background:#f3ebfa}.formula-table__term--other{background:#f7f7f9}
</style></head><body><h1>${title}</h1><p>${escapeHtml(details)}</p>
<p><strong>${escapeHtml(t(version === null ? 'common.formulaTable.draftNotice' : 'common.formulaTable.notice',
    { screen: ROUTE_LABELS.export }))}</strong></p>
${combinations.join('\n')}${sections.join('\n')}<p>${t('common.formulaTable.note')} ${escapeHtml(namesNote(blocks))}</p></body></html>`;
}
