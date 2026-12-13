import { renderPromptTemplate } from '../skills/renderPromptTemplate';
import { AGENT_DRAFT_PROCEDURE, AGENT_DRAFT_SETTINGS } from './procedure';

test('手順書と関数呼び出しの設定を保持し、上限を埋められる', () => {
  expect(AGENT_DRAFT_PROCEDURE).toContain('### 3. ブロックごとに MeSH 見出しを選ぶ');
  expect(AGENT_DRAFT_PROCEDURE).toContain('### 6. 確かめて提出する');
  expect(AGENT_DRAFT_PROCEDURE).toContain('## PubMed/MEDLINE\n\n```\n#1');
  expect(AGENT_DRAFT_SETTINGS).toContain('- 関数は 1 回の応答で 1 つずつ呼んでください。');
  expect(AGENT_DRAFT_SETTINGS).toContain('write_formula(content="...")');
  const rendered = renderPromptTemplate(AGENT_DRAFT_PROCEDURE, { MAX_MEASUREMENTS: '7', MAX_SUBMISSIONS: '2' });
  expect(rendered + AGENT_DRAFT_SETTINGS).not.toContain('{{');
  expect(rendered).toContain('合わせて 7 回まで');
  expect(rendered).toContain('`submit` は 2 回まで');
});

test('ブロック全体を絞らず、近接と OR の候補としての AND で広く拾う', () => {
  expect(AGENT_DRAFT_PROCEDURE).toContain('ブロックの全体に AND や NOT を付けて絞りません');
  expect(AGENT_DRAFT_PROCEDURE).toContain('「((語の集まり) AND (語の集まり))」を OR の候補の 1 つとして足せます');
  expect(AGENT_DRAFT_PROCEDURE).toContain('`"語1 語2"[tiab:~N]`。N は 3 前後から');
  expect(AGENT_DRAFT_PROCEDURE).toContain('近接の中では `*` を使わず');
  expect(AGENT_DRAFT_PROCEDURE).toContain('`TOOL count` で件数を確かめてから採ります');
  expect(AGENT_DRAFT_PROCEDURE).not.toContain('精度が必要なときだけ');
});
