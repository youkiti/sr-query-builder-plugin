import { t } from '@/lib/i18n';
import { parsePubmedFormulaMd, type FormulaBlock } from '@/lib/search-formula-md';
import { buildBlockTable, type TableStage } from '@/lib/search-formula-md/blockTable';
import { ROUTE_LABELS } from '../router';
import type { AppState } from '../store';
import { renderOriginalBlock, resolveBlockLabel } from './formulaDisplay';
import { conditionText, copyText, hitsText, namesNote, reviewHtml, tableHtml, type DisplayBlock } from './formulaTableText';
import { readStoredSummary } from './validationResults';

function parseBlocks(md: string): FormulaBlock[] {
  try {
    return parsePubmedFormulaMd(md).blocks;
  } catch {
    return [];
  }
}

function displayBlocks(state: AppState, blocks: FormulaBlock[]): DisplayBlock[] {
  // 件数は、測った式と一字一句同じ行にだけ付ける。組み合わせの行は、参照先も含めて全行が同じときだけ。
  const lines = readStoredSummary(state)?.lineHits ?? [];
  const measured = (block: FormulaBlock) =>
    lines.find(line => line.blockId === block.id && line.expression === block.expression);
  const allMeasured = lines.length === blocks.length && blocks.every(measured);
  // 名前は並び順で対応づける。概念ブロックの数が違えば対応が取れないので付けない。
  const concepts = blocks.filter(block => /^\d+$/.test(block.id) && !block.isCombination);
  const named = concepts.length === state.blocksDraft?.blocks.length;
  return blocks.map(block => {
    const label = named && concepts.includes(block)
      ? resolveBlockLabel(state.blocksDraft, block.id) : null;
    const line = block.isCombination && !allMeasured ? undefined : measured(block);
    return {
      ...block,
      heading: label ? `#${block.id} ${label}` : `#${block.id}`,
      hits: line?.error === null ? line.hitCount : undefined,
      table: block.isCombination ? null : buildBlockTable(block.id, block.expression),
    };
  });
}

function addToggle(parent: HTMLElement, stage: TableStage, key: string, id: string, open: Set<string>): void {
  let visible = 0;
  let limit = 0;
  for (const item of stage.items) {
    if (visible && visible + item.terms.length > 14) break;
    visible += item.terms.length;
    limit++;
  }
  if (visible === stage.count) return;
  const doc = parent.ownerDocument;
  const tail = doc.createElement('span');
  tail.id = id;
  const items = parent.querySelectorAll('.formula-table__item');
  for (const item of Array.from(items).slice(limit)) tail.appendChild(item);
  const button = doc.createElement('button');
  button.type = 'button';
  button.className = 'formula-table__toggle';
  button.setAttribute('aria-controls', id);
  function update(): void {
    const expanded = open.has(key);
    tail.hidden = !expanded;
    button.setAttribute('aria-expanded', String(expanded));
    button.textContent = expanded ? t('common.formulaTable.less') : t('common.formulaTable.more', { n: stage.count - visible });
  }
  button.addEventListener('click', () => {
    if (open.has(key)) open.delete(key);
    else open.add(key);
    update();
  });
  update();
  parent.append(tail, button);
}

function actions(doc: Document, blocks: DisplayBlock[], title: string, version: string | null): HTMLElement {
  const bar = doc.createElement('div');
  bar.className = 'formula-table__actions';
  const heading = doc.createElement('h3');
  heading.textContent = t('common.formulaTable.title');
  const copy = doc.createElement('button');
  copy.type = 'button';
  copy.textContent = t('common.formulaTable.copy');
  const text = copyText(blocks);
  copy.disabled = !text;
  const status = doc.createElement('span');
  status.setAttribute('aria-live', 'polite');
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(text);
      status.textContent = t('common.formulaTable.copied');
    } catch {
      status.textContent = t('common.formulaTable.failed');
    }
  });
  const download = doc.createElement('a');
  download.textContent = t('common.formulaTable.download');
  const filename = (version ?? 'draft').replace(/[<>:"/\\|?*\p{Cc}]/gu, '-');
  download.download = `search-formula-table-${filename}.html`;
  // 単独のサロゲートが入力に残っても、URL の作成で画面全体を止めない。
  const html = reviewHtml(title, version, blocks).replace(/[\uD800-\uDFFF]/gu, '\uFFFD');
  download.href = 'data:text/html;charset=utf-8,' + encodeURIComponent(html);
  bar.append(heading, copy, download, status);
  return bar;
}

export function createFormulaTableRenderer() {
  const open = new Set<string>();
  return (doc: Document, state: AppState, md: string, parsed = parseBlocks(md)): HTMLElement | null => {
    if (!parsed.length) return null;
    const changed = md !== state.currentFormulaMarkdown;
    const blocks = displayBlocks(state, parsed);
    const root = doc.createElement('section');
    root.className = 'formula-table';
    if (changed) {
      const note = doc.createElement('p');
      note.textContent = t('common.formulaTable.editing');
      root.appendChild(note);
    }
    root.appendChild(actions(doc, blocks, state.project?.title ?? '', changed ? null : state.currentFormulaVersionId));

    for (const block of blocks.filter(b => b.isCombination)) {
      const line = doc.createElement('div');
      line.className = 'formula-table__line';
      const code = doc.createElement('code');
      code.textContent = `#${block.id} = ${block.expression}`;
      line.append(code, hitsText(block));
      root.appendChild(line);
    }
    for (const block of blocks.filter(b => !b.isCombination)) {
      const heading = doc.createElement('h4');
      heading.className = 'formula-table__line';
      heading.id = `formula-table-block-${block.id}`;
      const name = doc.createElement('span');
      name.textContent = block.heading;
      heading.append(name, hitsText(block));
      root.appendChild(heading);
      const note = doc.createElement('p');
      const table = block.table;
      if (!table) {
        note.textContent = t('common.formulaTable.fallback', { id: block.id });
        root.append(note, renderOriginalBlock(doc, block));
        continue;
      }
      const region = doc.createElement('div');
      region.className = 'formula-table__scroll';
      region.tabIndex = 0;
      region.setAttribute('role', 'region');
      region.setAttribute('aria-label', `${block.heading} ${t('common.formulaTable.title')}`);
      region.innerHTML = tableHtml(table, heading.id);
      const parts = region.querySelectorAll<HTMLElement>('.formula-table__stage');
      let index = 0;
      for (const row of table.rows) {
        row.stages.forEach((stage, i) => {
          const key = JSON.stringify([state.project?.projectId, state.currentFormulaVersionId, block.id, row.number, i]);
          addToggle(parts[index++]!, stage, key, `${heading.id}-${row.number}-${i}`, open);
        });
      }
      root.appendChild(region);
      if (table.condition) {
        const link = doc.createElement('a');
        link.href = '#/blocks';
        link.textContent = t('common.formulaTable.openBlocks', { blocks: ROUTE_LABELS.blocks });
        note.append(conditionText(table), ' ', link);
        root.appendChild(note);
      }
    }
    const footer = doc.createElement('p');
    footer.textContent = [t('common.formulaTable.note'), namesNote(blocks)].filter(Boolean).join(' ');
    root.appendChild(footer);
    return root;
  };
}

/** toggle イベントの発火前に再描画されても、直前の open を読み取れるようにする。 */
export function createFormulaDetails() {
  let previous: HTMLDetailsElement | undefined;
  let lastKey: string | undefined;
  return (doc: Document, state: AppState, label: string) => {
    const key = JSON.stringify([state.project?.projectId, state.currentFormulaVersionId]);
    const details = doc.createElement('details');
    details.open = key === lastKey && !!previous?.open;
    const summary = doc.createElement('summary');
    summary.textContent = label;
    details.appendChild(summary);
    previous = details;
    lastKey = key;
    return details;
  };
}
