import { SHEET_HEADERS } from '@/domain/sheetsSchema';
import { LlmResponseError, type LLMProvider } from '@/lib/llm';
import {
  createStore,
  type AppState,
  type BlocksDraft,
  type ProtocolDraft,
} from '../store';
import {
  fetchBoundaryCandidates,
  recordDecision,
  type ExpandServiceDeps,
} from './expandService';

function jsonResponse(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as Response;
}

function textResponse(text: string): Response {
  return {
    ok: true,
    status: 200,
    text: async () => text,
    json: async () => ({}),
  } as Response;
}

function makeProtocolDraft(overrides: Partial<ProtocolDraft> = {}): ProtocolDraft {
  return {
    frameworkType: 'pico',
    researchQuestion: 'RQ',
    inclusionCriteria: 'inc',
    exclusionCriteria: 'exc',
    studyDesign: 'RCT',
    sourceType: 'manual',
    sourceFilename: null,
    rawTextRef: null,
    rawTextPreview: 'プレビュー',
    rawTextInline: '本文',
    ...overrides,
  };
}

function makeBlocksDraft(): BlocksDraft {
  return {
    blocks: [{ blockLabel: 'P', description: 'pop', aiGenerated: true, note: '' }],
    combinationExpression: '#1',
  };
}

function makeState(overrides: Partial<AppState> = {}): AppState {
  return {
    route: 'expand',
    project: {
      projectId: 'p',
      spreadsheetId: 'SHEET',
      driveFolderId: 'D',
      title: 'T',
    },
    cumulativeCostUsd: null,
    blocksDraft: makeBlocksDraft(),
    protocolDraftPersisted: false,
    protocolDraft: makeProtocolDraft(),
    currentProtocolVersion: 1,
    currentFormulaVersionId: 'v1',
    currentFormulaMarkdown:
      '## PubMed/MEDLINE\n\n```\n#1 asthma[tiab]\n#2 children[tiab]\n#3 #1 AND #2\n```\n',
    currentFormulaModel: null,
    currentFormulaCreatedBy: null,
    draftRun: null,
    expandRun: null,
    queryOptimizationRun: null,
    queryOptimizationSetup: null,
    validationResult: null,
    missedAnalysis: null,
    excessFilterProposal: null,
    formulaEditDraft: null,
    blockImprovement: null,
    formulaSave: null,
    formulaEditNote: null,
    blockImprovementInstruction: null,
    blockImprovementManualEditDraft: null,
    blocksDraftSavedAt: null,
    hydrateError: null,
    expandInsideStrategy: 'specific',
    ...overrides,
  };
}

function mockProvider(json: string): LLMProvider {
  return {
    providerId: 'gemini',
    model: 'test',
    chat: async () => ({ text: json, tokensIn: null, tokensOut: null, raw: {} }),
  };
}

/** 検索式 makeState（#1,#2 が概念ブロック）に対する既定の拡張語。margin を非空にするため #1 を広げる。 */
const DEFAULT_RECALL_BLOCKS = [
  { id: '1', additions: [{ term: '"Lung Diseases"[Mesh]', axis: 'mesh', rationale: 'broader' }] },
];

/**
 * 1 つの provider で expand-query-for-recall（拡張語提案）と pick-boundary-cases（候補選定）の
 * 両方に応じる。system プロンプトに 'recall' が含まれるかで返す JSON を切り替える。
 */
function branchingProvider(
  opts: { blocks?: unknown[]; picks?: unknown[] } = {}
): LLMProvider {
  return {
    providerId: 'gemini',
    model: 'test',
    chat: async (messages: readonly { content: string }[]) => {
      const sys = messages[0]?.content ?? '';
      const isRecall = sys.includes('recall');
      const text = isRecall
        ? JSON.stringify({ blocks: opts.blocks ?? DEFAULT_RECALL_BLOCKS })
        : JSON.stringify({ picks: opts.picks ?? [] });
      return { text, tokensIn: null, tokensOut: null, raw: {} };
    },
  };
}

function buildEfetchXml(
  pmids: Array<{ pmid: string; title: string; year?: number; abstract?: string }>
): string {
  const articles = pmids
    .map(
      (p) => `
    <PubmedArticle>
      <MedlineCitation>
        <PMID>${p.pmid}</PMID>
        <Article>
          <ArticleTitle>${p.title}</ArticleTitle>
          ${p.abstract ? `<Abstract><AbstractText>${p.abstract}</AbstractText></Abstract>` : ''}
          <Journal>
            <JournalIssue>
              <PubDate><Year>${p.year ?? 2020}</Year></PubDate>
            </JournalIssue>
          </Journal>
        </Article>
      </MedlineCitation>
    </PubmedArticle>`
    )
    .join('\n');
  return `<?xml version="1.0"?><PubmedArticleSet>${articles}</PubmedArticleSet>`;
}

function emptyDeps(
  store: ReturnType<typeof createStore>,
  provider: LLMProvider = mockProvider('{}')
): ExpandServiceDeps {
  const noop = jest.fn();
  return {
    google: {
      fetch: noop as unknown as typeof fetch,
      getAccessToken: jest.fn().mockResolvedValue('t'),
    },
    eutils: {
      fetch: noop as unknown as typeof fetch,
      sleep: async () => undefined,
      maxRetries: 0,
    },
    store,
    llmFactory: { forPurpose: () => provider, model: 'gemini-test' },
  };
}

function seedRowWithPmid(pmid: string, isValid = true): string[] {
  const row = SHEET_HEADERS.SeedPapers.map(() => '');
  row[SHEET_HEADERS.SeedPapers.indexOf('pmid')] = pmid;
  row[SHEET_HEADERS.SeedPapers.indexOf('is_valid')] = isValid ? 'true' : 'false';
  return row;
}

function formulaVersionRow(
  versionId: string,
  protocolVersion: string,
  formulaMd: string
): string[] {
  return SHEET_HEADERS.FormulaVersions.map((key) => {
    if (key === 'version_id') return versionId;
    if (key === 'protocol_version') return protocolVersion;
    if (key === 'formula_md') return formulaMd;
    if (key === 'created_by') return 'ai_draft';
    if (key === 'created_at') return '2026';
    return '';
  });
}

function protocolRow(version: string, overrides: Partial<Record<string, string>> = {}): string[] {
  const base: Record<string, string> = {
    version,
    framework_type: 'pico',
    research_question: 'RQ from sheet',
    inclusion_criteria: 'inc from sheet',
    exclusion_criteria: 'exc from sheet',
    study_design: 'RCT',
    block_count: '1',
    combination_expression: '#1',
    source_type: 'manual',
    source_filename: '',
    raw_text_ref: '',
    raw_text_preview: '',
    raw_text_inline: '',
    created_at: '2026',
    created_by: 'me@example.com',
  };
  return SHEET_HEADERS.Protocol.map((key) => overrides[key] ?? base[key] ?? '');
}

describe('fetchBoundaryCandidates', () => {
  test('プロジェクト未選択なら例外', async () => {
    const store = createStore(makeState({ project: null }));
    await expect(fetchBoundaryCandidates(emptyDeps(store))).rejects.toThrow('プロジェクト');
  });

  test('protocolDraft 未設定なら例外', async () => {
    const store = createStore(
      makeState({ protocolDraft: null, currentFormulaVersionId: null, currentProtocolVersion: null })
    );
    await expect(fetchBoundaryCandidates(emptyDeps(store))).rejects.toThrow('protocolDraft');
  });

  test('検索式未生成なら例外', async () => {
    const store = createStore(makeState({ currentFormulaMarkdown: null }));
    await expect(fetchBoundaryCandidates(emptyDeps(store))).rejects.toThrow('検索式ドラフト');
  });

  test('展開結果が空なら例外', async () => {
    const store = createStore(
      makeState({ currentFormulaMarkdown: '## PubMed/MEDLINE\n\n```\n\n```\n' })
    );
    await expect(fetchBoundaryCandidates(emptyDeps(store))).rejects.toThrow('展開結果が空');
  });

  test('既存 seed を除外した上位候補を skill に渡し、結果を view に変換する', async () => {
    const store = createStore(makeState());
    const googleFetch = jest.fn();
    googleFetch.mockImplementation(async (url: string) => {
      if (typeof url === 'string' && url.includes('/values/SeedPapers')) {
        return jsonResponse({
          values: [SHEET_HEADERS.SeedPapers, seedRowWithPmid('111', true)],
        });
      }
      return jsonResponse({});
    });
    const eutilsFetch = jest.fn();
    eutilsFetch.mockImplementation(async (url: string) => {
      if (url.includes('esearch.fcgi')) {
        return jsonResponse({
          esearchresult: { count: '1000', idlist: ['111', '222', '333', '444'] },
        });
      }
      if (url.includes('efetch.fcgi')) {
        return textResponse(
          buildEfetchXml([
            { pmid: '222', title: 'Paper 222', abstract: 'Background of 222.' },
            { pmid: '333', title: 'Paper 333' },
            { pmid: '444', title: 'Paper 444' },
          ])
        );
      }
      return jsonResponse({});
    });
    const forPurpose = jest.fn().mockReturnValue(
      branchingProvider({
        picks: [
          { pmid: '222', reason: 'subset match' },
          { pmid: '333', reason: 'intervention varies' },
        ],
      })
    );
    const result = await fetchBoundaryCandidates({
      google: {
        fetch: googleFetch as unknown as typeof fetch,
        getAccessToken: jest.fn().mockResolvedValue('t'),
      },
      eutils: {
        fetch: eutilsFetch as unknown as typeof fetch,
        sleep: async () => undefined,
        maxRetries: 0,
      },
      store,
      llmFactory: { forPurpose, model: 'gemini-test' },
    });
    // 現式ヒット数（original count）と外側ヒット数（margin count）はモックの count を反映する
    expect(result.originalHits).toBe(1000);
    expect(result.marginHits).toBe(1000);
    expect(result.broadenedHits).toBe(2000);
    expect(result.additions.length).toBeGreaterThan(0);
    expect(result.evaluatedCount).toBe(3);
    expect(result.candidates.map((c) => c.pmid)).toEqual(['222', '333']);
    expect(result.candidates[0]).toMatchObject({
      pmid: '222',
      title: 'Paper 222',
      reason: 'subset match',
      abstract: 'Background of 222.',
      meshHeadings: [],
    });
    // Abstract が無い候補は null になる
    expect(result.candidates[1]).toMatchObject({ pmid: '333', abstract: null });
    expect(forPurpose).toHaveBeenCalledWith('expand_recall');
    expect(forPurpose).toHaveBeenCalledWith('pick_boundary');
  });

  test('expand_recall が #1 形式の ID を返しても margin クエリで検索する', async () => {
    const store = createStore(makeState());
    const googleFetch = jest.fn().mockImplementation(async (url: string) => {
      if (url.includes('/values/SeedPapers')) {
        return jsonResponse({ values: [SHEET_HEADERS.SeedPapers, seedRowWithPmid('111', true)] });
      }
      return jsonResponse({});
    });
    const esearchTerms: string[] = [];
    const eutilsFetch = jest.fn().mockImplementation(async (url: string) => {
      if (url.includes('esearch.fcgi')) {
        const term = new URL(url).searchParams.get('term') ?? '';
        esearchTerms.push(term);
        return jsonResponse({
          esearchresult: { count: term.includes(') NOT (') ? '0' : '10', idlist: [] },
        });
      }
      return jsonResponse({});
    });
    const additions = [{ term: '"Lung Diseases"[Mesh]', axis: 'mesh', rationale: '親概念' }];
    const forPurpose = jest.fn().mockReturnValue(
      branchingProvider({ blocks: [{ id: '#1', additions }] })
    );
    const result = await fetchBoundaryCandidates({
      google: {
        fetch: googleFetch as unknown as typeof fetch,
        getAccessToken: jest.fn().mockResolvedValue('t'),
      },
      eutils: {
        fetch: eutilsFetch as unknown as typeof fetch,
        sleep: async () => undefined,
        maxRetries: 0,
      },
      store,
      llmFactory: { forPurpose, model: 'gemini-test' },
    });
    expect(forPurpose).toHaveBeenCalledWith('expand_recall');
    expect(result.additions).toEqual([{ blockId: '1', additions }]);
    expect(esearchTerms).toEqual(expect.arrayContaining([
      expect.stringContaining(') NOT ('),
    ]));
    expect(esearchTerms.find((term) => term.includes(') NOT ('))).toContain('"Lung Diseases"[Mesh]');
  });

  test('新規候補が 0 件なら skill を呼ばず空の結果を返す', async () => {
    const store = createStore(makeState());
    const googleFetch = jest.fn();
    googleFetch.mockImplementation(async (url: string) => {
      if (url.includes('/values/SeedPapers')) {
        return jsonResponse({
          values: [SHEET_HEADERS.SeedPapers, seedRowWithPmid('111', true)],
        });
      }
      return jsonResponse({});
    });
    const eutilsFetch = jest.fn();
    eutilsFetch.mockImplementation(async (url: string) => {
      if (url.includes('esearch.fcgi')) {
        return jsonResponse({
          esearchresult: { count: '10', idlist: ['111'] },
        });
      }
      return jsonResponse({});
    });
    const forPurpose = jest.fn().mockImplementation(() => branchingProvider());
    const result = await fetchBoundaryCandidates({
      google: {
        fetch: googleFetch as unknown as typeof fetch,
        getAccessToken: jest.fn().mockResolvedValue('t'),
      },
      eutils: {
        fetch: eutilsFetch as unknown as typeof fetch,
        sleep: async () => undefined,
        maxRetries: 0,
      },
      store,
      llmFactory: { forPurpose, model: 'gemini-test' },
    });
    // margin が既存 seed のみ（111）→ 新規候補 0。pick_boundary は呼ばれない
    expect(result.candidates).toEqual([]);
    expect(result.evaluatedCount).toBe(0);
    expect(result.originalHits).toBe(10);
    expect(result.marginHits).toBe(10);
    expect(forPurpose).toHaveBeenCalledWith('expand_recall');
    expect(forPurpose).not.toHaveBeenCalledWith('pick_boundary');
  });

  test('efetch で取れなかった候補は candidates から除外される', async () => {
    const store = createStore(makeState());
    const googleFetch = jest.fn();
    googleFetch.mockImplementation(async (url: string) => {
      if (url.includes('/values/SeedPapers')) {
        // 有効 seed を 1 件置いて margin モードを選ばせる（inside モードに落ちないように）
        return jsonResponse({ values: [SHEET_HEADERS.SeedPapers, seedRowWithPmid('111', true)] });
      }
      return jsonResponse({});
    });
    const eutilsFetch = jest.fn();
    eutilsFetch.mockImplementation(async (url: string) => {
      if (url.includes('esearch.fcgi')) {
        return jsonResponse({
          esearchresult: { count: '2', idlist: ['555', '666'] },
        });
      }
      return textResponse(buildEfetchXml([{ pmid: '666', title: 'Only 666' }]));
    });
    const result = await fetchBoundaryCandidates({
      google: {
        fetch: googleFetch as unknown as typeof fetch,
        getAccessToken: jest.fn().mockResolvedValue('t'),
      },
      eutils: {
        fetch: eutilsFetch as unknown as typeof fetch,
        sleep: async () => undefined,
        maxRetries: 0,
      },
      store,
      llmFactory: {
        forPurpose: () => branchingProvider({ picks: [{ pmid: '666', reason: 'ok' }] }),
        model: 'gemini-test',
      },
    });
    expect(result.candidates).toEqual([
      {
        pmid: '666',
        title: 'Only 666',
        year: 2020,
        reason: 'ok',
        abstract: null,
        meshHeadings: [],
      },
    ]);
    expect(result.evaluatedCount).toBe(1);
  });

  // 意図した仕様変更（issue #154）: fetchBoundaryCandidates（margin モード）の既定の取得方法が
  // head（margin をまとめて 1 回で取得）から per-term（語ごとの margin を均等配分して取得）に
  // 変わった。fetchBoundaryCandidates は retrieval を指定できる経路が無い（常に既定を使う）ため、
  // ここではスタブ側を語ごとのクエリにも対応させ、retmax が「語ごとの取得」に配られることを見る。
  // DEFAULT_RECALL_BLOCKS は語が 1 つだけなので、その語の margin クエリは全体の margin クエリと
  // 同一文字列になり、通信は「全体件数（NOT・retmax=0）→ 語の件数（NOT・retmax=0、同一クエリ）
  // → 語の取得（NOT・retmax=5・sort=relevance）→ 現式件数（NOT 無し・retmax=0）」の 4 回になる。
  test('retmax / skillCandidateLimit を反映する（per-term で語ごとの取得に retmax が配られる）', async () => {
    const store = createStore(makeState());
    const googleFetch = jest.fn();
    googleFetch.mockImplementation(async (url: string) => {
      if (url.includes('/values/SeedPapers')) {
        // 有効 seed '999' を 1 件置き margin モードへ。候補（1..5）とは衝突しない PMID にする
        return jsonResponse({ values: [SHEET_HEADERS.SeedPapers, seedRowWithPmid('999', true)] });
      }
      return jsonResponse({});
    });
    const eutilsFetch = jest.fn();
    eutilsFetch.mockImplementation(async (url: string) => {
      if (url.includes('esearch.fcgi')) {
        if (url.includes('NOT') && url.includes('sort=relevance')) {
          // 語ごとの取得（割当済み）だけが retmax=5（deps.retmax）を反映する。
          expect(url).toContain('retmax=5');
        } else {
          // 全体件数・語の件数（NOT 含む・sort 無し）と現式件数（NOT 無し）はすべて retmax=0。
          expect(url).toContain('retmax=0');
        }
        return jsonResponse({
          esearchresult: { count: '100', idlist: ['1', '2', '3', '4', '5'] },
        });
      }
      if (url.includes('efetch.fcgi')) {
        expect(url).toContain('id=1%2C2');
        return textResponse(
          buildEfetchXml([
            { pmid: '1', title: 'p1' },
            { pmid: '2', title: 'p2' },
          ])
        );
      }
      return jsonResponse({});
    });
    await fetchBoundaryCandidates({
      google: {
        fetch: googleFetch as unknown as typeof fetch,
        getAccessToken: jest.fn().mockResolvedValue('t'),
      },
      eutils: {
        fetch: eutilsFetch as unknown as typeof fetch,
        sleep: async () => undefined,
        maxRetries: 0,
      },
      store,
      llmFactory: { forPurpose: () => branchingProvider({ picks: [] }), model: 'gemini-test' },
      retmax: 5,
      skillCandidateLimit: 2,
    });
  });

  test('protocolDraft が無くても親 FormulaVersion と Protocol 行から候補取得できる', async () => {
    const store = createStore(
      makeState({
        protocolDraft: null,
        currentProtocolVersion: null,
        currentFormulaVersionId: 'v-from-history',
      })
    );
    const googleFetch = jest.fn().mockImplementation(async (url: string) => {
      if (url.includes('/values/SeedPapers')) {
        return jsonResponse({ values: [SHEET_HEADERS.SeedPapers, seedRowWithPmid('111', true)] });
      }
      if (url.includes('/values/FormulaVersions')) {
        return jsonResponse({
          values: [
            SHEET_HEADERS.FormulaVersions,
            formulaVersionRow(
              'v-from-history',
              '7',
              '## PubMed/MEDLINE\n\n```\n#1 asthma[tiab]\n#2 children[tiab]\n#3 #1 AND #2\n```\n'
            ),
          ],
        });
      }
      if (url.includes('/values/Protocol')) {
        return jsonResponse({
          values: [SHEET_HEADERS.Protocol, protocolRow('7')],
        });
      }
      return jsonResponse({});
    });
    const eutilsFetch = jest.fn().mockImplementation(async (url: string) => {
      if (url.includes('esearch.fcgi')) {
        return jsonResponse({
          esearchresult: { count: '10', idlist: ['222'] },
        });
      }
      return textResponse(buildEfetchXml([{ pmid: '222', title: 'Sheet-backed candidate' }]));
    });
    const chat = jest
      .fn()
      .mockImplementation(async (messages: Array<{ content: string }>) => {
        const sys = messages[0]?.content ?? '';
        const isRecall = sys.includes('recall');
        return {
          text: isRecall
            ? JSON.stringify({ blocks: DEFAULT_RECALL_BLOCKS })
            : JSON.stringify({ picks: [{ pmid: '222', reason: 'sheet protocol used' }] }),
          tokensIn: null,
          tokensOut: null,
          raw: {},
        };
      });
    const provider: LLMProvider = { providerId: 'gemini', model: 'test', chat };
    const result = await fetchBoundaryCandidates({
      google: {
        fetch: googleFetch as unknown as typeof fetch,
        getAccessToken: jest.fn().mockResolvedValue('t'),
      },
      eutils: {
        fetch: eutilsFetch as unknown as typeof fetch,
        sleep: async () => undefined,
        maxRetries: 0,
      },
      store,
      llmFactory: { forPurpose: () => provider, model: 'gemini-test' },
    });
    expect(result.candidates).toEqual([
      {
        pmid: '222',
        title: 'Sheet-backed candidate',
        year: 2020,
        reason: 'sheet protocol used',
        abstract: null,
        meshHeadings: [],
      },
    ]);
    expect(provider.chat).toHaveBeenCalled();
  });

  test('Sheet 由来 Protocol の inclusion / exclusion が空でも candidate 取得が成立する', async () => {
    const store = createStore(
      makeState({
        protocolDraft: null,
        currentProtocolVersion: null,
        currentFormulaVersionId: 'v-from-history',
      })
    );
    const googleFetch = jest.fn().mockImplementation(async (url: string) => {
      if (url.includes('/values/SeedPapers')) {
        return jsonResponse({ values: [SHEET_HEADERS.SeedPapers, seedRowWithPmid('111', true)] });
      }
      if (url.includes('/values/FormulaVersions')) {
        return jsonResponse({
          values: [
            SHEET_HEADERS.FormulaVersions,
            formulaVersionRow(
              'v-from-history',
              '5',
              '## PubMed/MEDLINE\n\n```\n#1 asthma[tiab]\n#2 #1\n```\n'
            ),
          ],
        });
      }
      if (url.includes('/values/Protocol')) {
        return jsonResponse({
          values: [
            SHEET_HEADERS.Protocol,
            protocolRow('5', { inclusion_criteria: '', exclusion_criteria: '' }),
          ],
        });
      }
      return jsonResponse({});
    });
    const eutilsFetch = jest.fn().mockImplementation(async (url: string) => {
      if (url.includes('esearch.fcgi')) {
        return jsonResponse({
          esearchresult: { count: '1', idlist: ['999'] },
        });
      }
      return textResponse(buildEfetchXml([{ pmid: '999', title: 'p999' }]));
    });
    const capturedPrompts: string[] = [];
    const provider: LLMProvider = {
      providerId: 'gemini',
      model: 'test',
      chat: jest.fn().mockImplementation(async (messages: Array<{ content: string }>) => {
        capturedPrompts.push(messages.map((m) => m.content).join('\n'));
        const sys = messages[0]?.content ?? '';
        const isRecall = sys.includes('recall');
        return {
          text: isRecall
            ? JSON.stringify({ blocks: DEFAULT_RECALL_BLOCKS })
            : JSON.stringify({ picks: [{ pmid: '999', reason: 'any' }] }),
          tokensIn: null,
          tokensOut: null,
          raw: {},
        };
      }),
    };
    await fetchBoundaryCandidates({
      google: {
        fetch: googleFetch as unknown as typeof fetch,
        getAccessToken: jest.fn().mockResolvedValue('t'),
      },
      eutils: {
        fetch: eutilsFetch as unknown as typeof fetch,
        sleep: async () => undefined,
        maxRetries: 0,
      },
      store,
      llmFactory: { forPurpose: () => provider, model: 'gemini-test' },
    });
    expect(provider.chat).toHaveBeenCalled();
  });

  describe('inside モード（有効 seed 0 件）', () => {
    test('有効 seed が 0 件なら式の内側から代表例を pick_seed で選ぶ', async () => {
      const store = createStore(makeState());
      const googleFetch = jest.fn().mockImplementation(async (url: string) => {
        if (url.includes('/values/SeedPapers')) {
          // ヘッダのみ = 有効 seed 0 件 → inside モード
          return jsonResponse({ values: [SHEET_HEADERS.SeedPapers] });
        }
        return jsonResponse({});
      });
      const esearchUrls: string[] = [];
      const eutilsFetch = jest.fn().mockImplementation(async (url: string) => {
        if (url.includes('esearch.fcgi')) {
          esearchUrls.push(url);
          return jsonResponse({
            esearchresult: { count: '300', idlist: ['222', '333', '444'] },
          });
        }
        return textResponse(
          buildEfetchXml([
            { pmid: '222', title: 'Core paper 222', abstract: 'Clearly relevant.' },
            { pmid: '333', title: 'Core paper 333' },
            { pmid: '444', title: 'Core paper 444' },
          ])
        );
      });
      const forPurpose = jest
        .fn()
        .mockReturnValue(branchingProvider({ picks: [{ pmid: '222', reason: '組入基準に明確に合致' }] }));
      const result = await fetchBoundaryCandidates({
        google: {
          fetch: googleFetch as unknown as typeof fetch,
          getAccessToken: jest.fn().mockResolvedValue('t'),
        },
        eutils: {
          fetch: eutilsFetch as unknown as typeof fetch,
          sleep: async () => undefined,
          maxRetries: 0,
        },
        store,
        llmFactory: { forPurpose, model: 'gemini-test' },
        insideStrategy: 'current',
      });
      expect(result.mode).toBe('inside');
      expect(result.insideStrategy).toBe('current');
      expect(result.specific).toBeNull();
      expect(result.originalHits).toBe(300);
      expect(result.broadenedHits).toBe(300);
      expect(result.marginHits).toBe(0);
      expect(result.additions).toEqual([]);
      expect(result.candidates.map((c) => c.pmid)).toEqual(['222']);
      // 式は広げない: pick_seed を使い、expand_recall / pick_boundary は呼ばない
      expect(forPurpose).toHaveBeenCalledWith('pick_seed');
      expect(forPurpose).not.toHaveBeenCalledWith('expand_recall');
      expect(forPurpose).not.toHaveBeenCalledWith('pick_boundary');
      // 内側検索なので NOT を含む margin クエリは投げない
      expect(esearchUrls.some((u) => u.includes('NOT'))).toBe(false);
      // current 戦略は従来どおり NCBI 既定順（sort を付けない）で、specific 式の設計も呼ばない
      expect(esearchUrls.some((u) => u.includes('sort='))).toBe(false);
      expect(forPurpose).not.toHaveBeenCalledWith('design_specific_query');
    });

    test('exclude / maybe だけの seed も有効 0 件として inside モードになり、判定済み PMID は再提示しない', async () => {
      const store = createStore(makeState());
      const excludeRow = SHEET_HEADERS.SeedPapers.map(() => '');
      excludeRow[SHEET_HEADERS.SeedPapers.indexOf('pmid')] = '222';
      excludeRow[SHEET_HEADERS.SeedPapers.indexOf('is_valid')] = 'true';
      excludeRow[SHEET_HEADERS.SeedPapers.indexOf('user_decision')] = 'exclude';
      const googleFetch = jest.fn().mockImplementation(async (url: string) => {
        if (url.includes('/values/SeedPapers')) {
          return jsonResponse({ values: [SHEET_HEADERS.SeedPapers, excludeRow] });
        }
        return jsonResponse({});
      });
      const eutilsFetch = jest.fn().mockImplementation(async (url: string) => {
        if (url.includes('esearch.fcgi')) {
          return jsonResponse({
            esearchresult: { count: '2', idlist: ['222', '333'] },
          });
        }
        return textResponse(buildEfetchXml([{ pmid: '333', title: 'Core 333' }]));
      });
      const forPurpose = jest
        .fn()
        .mockReturnValue(branchingProvider({ picks: [{ pmid: '333', reason: 'ok' }] }));
      const result = await fetchBoundaryCandidates({
        google: {
          fetch: googleFetch as unknown as typeof fetch,
          getAccessToken: jest.fn().mockResolvedValue('t'),
        },
        eutils: {
          fetch: eutilsFetch as unknown as typeof fetch,
          sleep: async () => undefined,
          maxRetries: 0,
        },
        store,
        llmFactory: { forPurpose, model: 'gemini-test' },
        insideStrategy: 'current',
      });
      expect(result.mode).toBe('inside');
      // 既に exclude 判定済みの 222 は除かれ、333 のみが候補
      expect(result.candidates.map((c) => c.pmid)).toEqual(['333']);
      expect(forPurpose).toHaveBeenCalledWith('pick_seed');
    });

    test('内側の新規候補が 0 件なら skill を呼ばず空で返す', async () => {
      const store = createStore(makeState());
      const googleFetch = jest.fn().mockImplementation(async (url: string) => {
        if (url.includes('/values/SeedPapers')) {
          return jsonResponse({ values: [SHEET_HEADERS.SeedPapers] });
        }
        return jsonResponse({});
      });
      const eutilsFetch = jest.fn().mockImplementation(async (url: string) => {
        if (url.includes('esearch.fcgi')) {
          return jsonResponse({ esearchresult: { count: '0', idlist: [] } });
        }
        return jsonResponse({});
      });
      const forPurpose = jest.fn().mockImplementation(() => branchingProvider());
      const result = await fetchBoundaryCandidates({
        google: {
          fetch: googleFetch as unknown as typeof fetch,
          getAccessToken: jest.fn().mockResolvedValue('t'),
        },
        eutils: {
          fetch: eutilsFetch as unknown as typeof fetch,
          sleep: async () => undefined,
          maxRetries: 0,
        },
        store,
        llmFactory: { forPurpose, model: 'gemini-test' },
        insideStrategy: 'current',
      });
      expect(result.mode).toBe('inside');
      expect(result.candidates).toEqual([]);
      expect(result.originalHits).toBe(0);
      expect(forPurpose).not.toHaveBeenCalledWith('pick_seed');
    });
  });

  describe('inside モード（specific 戦略・既定。issue #93）', () => {
    const SPECIFIC_QUERY = '("Asthma"[Majr]) AND ("Child"[Majr]) AND "Randomized Controlled Trial"[pt]';

    /** SeedPapers がヘッダのみ（有効 seed 0 件）の Google fetch */
    function emptySeedGoogleFetch(): jest.Mock {
      return jest.fn().mockImplementation(async (url: string) => {
        if (url.includes('/values/SeedPapers')) {
          return jsonResponse({ values: [SHEET_HEADERS.SeedPapers] });
        }
        return jsonResponse({});
      });
    }

    /**
     * design-specific-query（system に 'specific' を含む）と pick-seed-candidates の両方に応じる
     * provider。user プロンプトも記録して「最大 5 件」等の指示を検証できるようにする。
     */
    function insideProvider(opts: {
      designText?: string;
      picks?: unknown[];
      userPrompts?: string[];
    }): LLMProvider {
      return {
        providerId: 'gemini',
        model: 'test',
        chat: async (messages: readonly { content: string }[]) => {
          const sys = messages[0]?.content ?? '';
          opts.userPrompts?.push(messages[1]?.content ?? '');
          const text = sys.includes('specific')
            ? (opts.designText ??
              JSON.stringify({ specific_query: SPECIFIC_QUERY, rationale: 'Majr に絞った' }))
            : JSON.stringify({ picks: opts.picks ?? [] });
          return { text, tokensIn: null, tokensOut: null, raw: {} };
        },
      };
    }

    function eutilsDeps(fetchMock: jest.Mock): ExpandServiceDeps['eutils'] {
      return {
        fetch: fetchMock as unknown as typeof fetch,
        sleep: async () => undefined,
        maxRetries: 0,
      };
    }

    test('既定で LLM に specific 式を設計させ、その relevance 上位 50 件を母集団にして最大 5 件を選ぶ', async () => {
      const store = createStore(makeState());
      const esearchUrls: string[] = [];
      const eutilsFetch = jest.fn().mockImplementation(async (url: string) => {
        if (url.includes('esearch.fcgi')) {
          esearchUrls.push(url);
          const decoded = decodeURIComponent(url);
          if (decoded.includes('[Majr]')) {
            // specific 式: 60 件中、relevance 上位 3 件を返す
            return jsonResponse({ esearchresult: { count: '60', idlist: ['901', '902', '903'] } });
          }
          // 現式（件数のみ）
          return jsonResponse({ esearchresult: { count: '3000', idlist: [] } });
        }
        return textResponse(
          buildEfetchXml([
            { pmid: '901', title: 'Core 901', abstract: 'Squarely relevant.' },
            { pmid: '902', title: 'Core 902' },
            { pmid: '903', title: 'Core 903' },
          ])
        );
      });
      const userPrompts: string[] = [];
      const forPurpose = jest
        .fn()
        .mockReturnValue(
          insideProvider({ picks: [{ pmid: '902', reason: '代表例' }], userPrompts })
        );
      const onProgress = jest.fn();
      const result = await fetchBoundaryCandidates({
        google: {
          fetch: emptySeedGoogleFetch() as unknown as typeof fetch,
          getAccessToken: jest.fn().mockResolvedValue('t'),
        },
        eutils: eutilsDeps(eutilsFetch),
        store,
        llmFactory: { forPurpose, model: 'gemini-test' },
        onProgress,
      });

      expect(result.mode).toBe('inside');
      expect(result.insideStrategy).toBe('specific');
      expect(result.specific).toEqual({
        query: SPECIFIC_QUERY,
        rationale: 'Majr に絞った',
        hits: 60,
        fallback: null,
      });
      // originalHits は現式の件数、evaluatedCount は specific 式の上位（3 件全部）
      expect(result.originalHits).toBe(3000);
      expect(result.broadenedHits).toBe(3000);
      expect(result.evaluatedCount).toBe(3);
      expect(result.candidates.map((c) => c.pmid)).toEqual(['902']);
      expect(result.candidates[0]?.abstract).toBeNull();

      // 設計 → 選定の順に purpose を使う。式は広げない
      expect(forPurpose.mock.calls.map((c) => c[0])).toEqual(['design_specific_query', 'pick_seed']);
      expect(forPurpose).not.toHaveBeenCalledWith('expand_recall');
      // 設計プロンプトには現式のブロックと研究デザインが載る
      expect(userPrompts[0]).toContain('#1 asthma[tiab]');
      expect(userPrompts[0]).toContain('研究デザイン: RCT');
      // 選定は「最大 5 件」
      expect(userPrompts[1]).toContain('最大 5 件まで');

      // specific 式は relevance 順・retmax 50、現式は件数のみ（retmax 0）
      const specificUrl = esearchUrls.find((u) => decodeURIComponent(u).includes('[Majr]'))!;
      expect(specificUrl).toContain('sort=relevance');
      expect(specificUrl).toContain('retmax=50');
      const originalUrl = esearchUrls.find((u) => !decodeURIComponent(u).includes('[Majr]'))!;
      expect(originalUrl).toContain('retmax=0');
      expect(esearchUrls).toHaveLength(2);

      // 進捗: 設計ステップが inside-esearch の前に入る
      expect(onProgress.mock.calls.map((c) => c[0])).toEqual([
        'protocol',
        'inside-design',
        'inside-esearch',
        'inside-dedup',
        'inside-efetch',
        'pick-seed',
      ]);
    });

    test('specific 式の母集団は skillCandidateLimit 未指定なら retmax と同じ件数まで渡す', async () => {
      const store = createStore(makeState());
      const pool = Array.from({ length: 30 }, (_, i) => String(1000 + i));
      const eutilsFetch = jest.fn().mockImplementation(async (url: string) => {
        if (url.includes('esearch.fcgi')) {
          return decodeURIComponent(url).includes('[Majr]')
            ? jsonResponse({ esearchresult: { count: '30', idlist: pool } })
            : jsonResponse({ esearchresult: { count: '999', idlist: [] } });
        }
        return textResponse(buildEfetchXml(pool.map((pmid) => ({ pmid, title: `T${pmid}` }))));
      });
      const userPrompts: string[] = [];
      const forPurpose = jest.fn().mockReturnValue(insideProvider({ userPrompts }));
      const result = await fetchBoundaryCandidates({
        google: {
          fetch: emptySeedGoogleFetch() as unknown as typeof fetch,
          getAccessToken: jest.fn().mockResolvedValue('t'),
        },
        eutils: eutilsDeps(eutilsFetch),
        store,
        llmFactory: { forPurpose, model: 'gemini-test' },
      });
      // 従来の既定 20 件で切らず 30 件すべてを評価対象にする
      expect(result.evaluatedCount).toBe(30);
      expect(userPrompts[1]).toContain('候補（30 件）');
    });

    test('specific 式が 0 件なら現式の relevance 上位へフォールバックし、理由を残す', async () => {
      const store = createStore(makeState());
      const esearchUrls: string[] = [];
      const eutilsFetch = jest.fn().mockImplementation(async (url: string) => {
        if (url.includes('esearch.fcgi')) {
          esearchUrls.push(url);
          return decodeURIComponent(url).includes('[Majr]')
            ? jsonResponse({ esearchresult: { count: '0', idlist: [] } })
            : jsonResponse({ esearchresult: { count: '300', idlist: ['222', '333'] } });
        }
        return textResponse(
          buildEfetchXml([
            { pmid: '222', title: 'Core 222' },
            { pmid: '333', title: 'Core 333' },
          ])
        );
      });
      const forPurpose = jest
        .fn()
        .mockReturnValue(insideProvider({ picks: [{ pmid: '333', reason: 'ok' }] }));
      const onProgress = jest.fn();
      const result = await fetchBoundaryCandidates({
        google: {
          fetch: emptySeedGoogleFetch() as unknown as typeof fetch,
          getAccessToken: jest.fn().mockResolvedValue('t'),
        },
        eutils: eutilsDeps(eutilsFetch),
        store,
        llmFactory: { forPurpose, model: 'gemini-test' },
        onProgress,
      });
      expect(result.insideStrategy).toBe('specific');
      expect(result.specific).toEqual({
        query: SPECIFIC_QUERY,
        rationale: 'Majr に絞った',
        hits: 0,
        fallback: 'zero_hits',
      });
      expect(result.originalHits).toBe(300);
      expect(result.evaluatedCount).toBe(2);
      expect(result.candidates.map((c) => c.pmid)).toEqual(['333']);
      // フォールバック時の現式検索は母集団として使うので retmax 50・relevance 順
      const originalUrl = esearchUrls.find((u) => !decodeURIComponent(u).includes('[Majr]'))!;
      expect(originalUrl).toContain('retmax=50');
      expect(originalUrl).toContain('sort=relevance');
      // inside-esearch は specific 式と現式で 2 回通知される（トラッカーは同じ段に留まる）
      expect(onProgress.mock.calls.map((c) => c[0])).toEqual([
        'protocol',
        'inside-design',
        'inside-esearch',
        'inside-esearch',
        'inside-dedup',
        'inside-efetch',
        'pick-seed',
      ]);
    });

    test('specific 式が PubMed の構文エラー（恒久エラー）なら現式へフォールバックする', async () => {
      const store = createStore(makeState());
      const eutilsFetch = jest.fn().mockImplementation(async (url: string) => {
        if (url.includes('esearch.fcgi')) {
          return decodeURIComponent(url).includes('[Majr]')
            ? jsonResponse({
                esearchresult: {
                  count: '0',
                  idlist: [],
                  errorlist: { fieldsnotfound: ['Majrr'], phrasesnotfound: [] },
                },
              })
            : jsonResponse({ esearchresult: { count: '10', idlist: ['222'] } });
        }
        return textResponse(buildEfetchXml([{ pmid: '222', title: 'Core 222' }]));
      });
      const forPurpose = jest
        .fn()
        .mockReturnValue(insideProvider({ picks: [{ pmid: '222', reason: 'ok' }] }));
      const result = await fetchBoundaryCandidates({
        google: {
          fetch: emptySeedGoogleFetch() as unknown as typeof fetch,
          getAccessToken: jest.fn().mockResolvedValue('t'),
        },
        eutils: eutilsDeps(eutilsFetch),
        store,
        llmFactory: { forPurpose, model: 'gemini-test' },
      });
      expect(result.specific?.fallback).toBe('search_failed');
      expect(result.specific?.query).toBe(SPECIFIC_QUERY);
      expect(result.specific?.hits).toBe(0);
      expect(result.candidates.map((c) => c.pmid)).toEqual(['222']);
    });

    test('specific 式の検索が一時エラー（HTTP 5xx）なら例外として伝播する', async () => {
      const store = createStore(makeState());
      const eutilsFetch = jest.fn().mockImplementation(async (url: string) => {
        if (url.includes('esearch.fcgi') && decodeURIComponent(url).includes('[Majr]')) {
          return { ok: false, status: 503, json: async () => ({}), text: async () => '' } as Response;
        }
        return jsonResponse({ esearchresult: { count: '10', idlist: ['222'] } });
      });
      const forPurpose = jest.fn().mockReturnValue(insideProvider({}));
      await expect(
        fetchBoundaryCandidates({
          google: {
            fetch: emptySeedGoogleFetch() as unknown as typeof fetch,
            getAccessToken: jest.fn().mockResolvedValue('t'),
          },
          eutils: eutilsDeps(eutilsFetch),
          store,
          llmFactory: { forPurpose, model: 'gemini-test' },
        })
      ).rejects.toThrow('esearch failed: HTTP 503');
    });

    test.each(['不正な形式', '途中終了'])('specific 式の応答が%sなら現式へフォールバックする（design_failed）', async reason => {
      const store = createStore(makeState());
      const esearchUrls: string[] = [];
      const eutilsFetch = jest.fn().mockImplementation(async (url: string) => {
        if (url.includes('esearch.fcgi')) {
          esearchUrls.push(url);
          return jsonResponse({ esearchresult: { count: '10', idlist: ['222'] } });
        }
        return textResponse(buildEfetchXml([{ pmid: '222', title: 'Core 222' }]));
      });
      const forPurpose = jest
        .fn()
        .mockReturnValue(
          insideProvider({ designText: 'not json at all', picks: [{ pmid: '222', reason: 'ok' }] })
        );
      if (reason === '途中終了') {
        forPurpose.mockReturnValueOnce({
          chat: jest.fn().mockRejectedValue(new LlmResponseError('truncated', 'anthropic',
            { text: '', tokensIn: 1, tokensOut: 1, raw: {} })),
        });
      }
      const result = await fetchBoundaryCandidates({
        google: {
          fetch: emptySeedGoogleFetch() as unknown as typeof fetch,
          getAccessToken: jest.fn().mockResolvedValue('t'),
        },
        eutils: eutilsDeps(eutilsFetch),
        store,
        llmFactory: { forPurpose, model: 'gemini-test' },
      });
      expect(result.specific).toEqual({
        query: null,
        rationale: null,
        hits: 0,
        fallback: 'design_failed',
      });
      expect(result.candidates.map((c) => c.pmid)).toEqual(['222']);
      // specific 式は検索しない（現式 1 回だけ）
      expect(esearchUrls).toHaveLength(1);
      expect(esearchUrls[0]).toContain('sort=relevance');
      expect(forPurpose).toHaveBeenCalledWith('pick_seed');
    });

    test('設計 LLM の呼び出しが応答以外の理由で失敗したら伝播する（API キー欠落等）', async () => {
      const store = createStore(makeState());
      const eutilsFetch = jest.fn();
      const forPurpose = jest.fn().mockReturnValue({
        providerId: 'gemini',
        model: 'test',
        chat: async () => {
          throw new Error('Gemini の API キーが未設定です');
        },
      } satisfies LLMProvider);
      await expect(
        fetchBoundaryCandidates({
          google: {
            fetch: emptySeedGoogleFetch() as unknown as typeof fetch,
            getAccessToken: jest.fn().mockResolvedValue('t'),
          },
          eutils: eutilsDeps(eutilsFetch),
          store,
          llmFactory: { forPurpose, model: 'gemini-test' },
        })
      ).rejects.toThrow('API キー');
      expect(eutilsFetch).not.toHaveBeenCalled();
    });

    test('specific 式の上位がすべて既存 seed（判定済み）と重複していれば選定を呼ばず空で返す', async () => {
      const store = createStore(makeState());
      const excludeRow = SHEET_HEADERS.SeedPapers.map(() => '');
      excludeRow[SHEET_HEADERS.SeedPapers.indexOf('pmid')] = '901';
      excludeRow[SHEET_HEADERS.SeedPapers.indexOf('is_valid')] = 'true';
      excludeRow[SHEET_HEADERS.SeedPapers.indexOf('user_decision')] = 'exclude';
      const googleFetch = jest.fn().mockImplementation(async (url: string) => {
        if (url.includes('/values/SeedPapers')) {
          return jsonResponse({ values: [SHEET_HEADERS.SeedPapers, excludeRow] });
        }
        return jsonResponse({});
      });
      const eutilsFetch = jest.fn().mockImplementation(async (url: string) => {
        return decodeURIComponent(url).includes('[Majr]')
          ? jsonResponse({ esearchresult: { count: '1', idlist: ['901'] } })
          : jsonResponse({ esearchresult: { count: '500', idlist: [] } });
      });
      const forPurpose = jest.fn().mockReturnValue(insideProvider({}));
      const result = await fetchBoundaryCandidates({
        google: {
          fetch: googleFetch as unknown as typeof fetch,
          getAccessToken: jest.fn().mockResolvedValue('t'),
        },
        eutils: eutilsDeps(eutilsFetch),
        store,
        llmFactory: { forPurpose, model: 'gemini-test' },
      });
      expect(result.candidates).toEqual([]);
      expect(result.evaluatedCount).toBe(0);
      expect(result.specific?.hits).toBe(1);
      expect(result.specific?.fallback).toBeNull();
      expect(result.originalHits).toBe(500);
      expect(forPurpose).not.toHaveBeenCalledWith('pick_seed');
    });

    test('Sheet 由来 Protocol（studyDesign null）でも specific 式の設計プロンプトが組める', async () => {
      const store = createStore(makeState({ protocolDraft: null, currentFormulaVersionId: null }));
      const protocolRow = SHEET_HEADERS.Protocol.map(() => '');
      protocolRow[SHEET_HEADERS.Protocol.indexOf('version')] = '1';
      protocolRow[SHEET_HEADERS.Protocol.indexOf('research_question')] = 'Sheet RQ';
      const googleFetch = jest.fn().mockImplementation(async (url: string) => {
        if (url.includes('/values/SeedPapers')) {
          return jsonResponse({ values: [SHEET_HEADERS.SeedPapers] });
        }
        if (url.includes('/values/Protocol')) {
          return jsonResponse({ values: [SHEET_HEADERS.Protocol, protocolRow] });
        }
        return jsonResponse({});
      });
      const eutilsFetch = jest.fn().mockImplementation(async (url: string) => {
        if (url.includes('esearch.fcgi')) {
          return decodeURIComponent(url).includes('[Majr]')
            ? jsonResponse({ esearchresult: { count: '5', idlist: ['901'] } })
            : jsonResponse({ esearchresult: { count: '50', idlist: [] } });
        }
        return textResponse(buildEfetchXml([{ pmid: '901', title: 'Core 901' }]));
      });
      const userPrompts: string[] = [];
      const forPurpose = jest
        .fn()
        .mockReturnValue(insideProvider({ picks: [{ pmid: '901', reason: 'ok' }], userPrompts }));
      const result = await fetchBoundaryCandidates({
        google: {
          fetch: googleFetch as unknown as typeof fetch,
          getAccessToken: jest.fn().mockResolvedValue('t'),
        },
        eutils: eutilsDeps(eutilsFetch),
        store,
        llmFactory: { forPurpose, model: 'gemini-test' },
      });
      expect(result.candidates.map((c) => c.pmid)).toEqual(['901']);
      expect(userPrompts[0]).toContain('RQ: Sheet RQ');
      expect(userPrompts[0]).toContain('研究デザイン: (未指定)');
    });
  });

  test('指定 protocol version が Sheet に存在しなければ例外', async () => {
    const store = createStore(
      makeState({
        protocolDraft: null,
        currentProtocolVersion: null,
        currentFormulaVersionId: 'v-dangling',
      })
    );
    const googleFetch = jest.fn().mockImplementation(async (url: string) => {
      if (url.includes('/values/FormulaVersions')) {
        return jsonResponse({
          values: [
            SHEET_HEADERS.FormulaVersions,
            formulaVersionRow(
              'v-dangling',
              '42',
              '## PubMed/MEDLINE\n\n```\n#1 asthma[tiab]\n#2 #1\n```\n'
            ),
          ],
        });
      }
      if (url.includes('/values/Protocol')) {
        return jsonResponse({ values: [SHEET_HEADERS.Protocol] });
      }
      return jsonResponse({});
    });
    await expect(
      fetchBoundaryCandidates({
        google: {
          fetch: googleFetch as unknown as typeof fetch,
          getAccessToken: jest.fn().mockResolvedValue('t'),
        },
        eutils: {
          fetch: jest.fn() as unknown as typeof fetch,
          sleep: async () => undefined,
          maxRetries: 0,
        },
        store,
        llmFactory: { forPurpose: () => mockProvider('{}'), model: 'gemini-test' },
      })
    ).rejects.toThrow('Protocol version 42');
  });
});

describe('recordDecision', () => {
  test('プロジェクト未選択なら例外', async () => {
    const store = createStore(makeState({ project: null }));
    await expect(
      recordDecision(
        { pmid: '222', title: null, year: null, decision: 'include', reason: 'r' },
        emptyDeps(store)
      )
    ).rejects.toThrow('プロジェクト');
  });

  test('include は is_valid=true、exclusion_reason=null', async () => {
    const store = createStore(makeState());
    const fetchMock = jest.fn().mockResolvedValue(jsonResponse({}));
    const result = await recordDecision(
      { pmid: '222', title: 'T', year: 2021, decision: 'include', reason: 'looks good' },
      {
        google: {
          fetch: fetchMock as unknown as typeof fetch,
          getAccessToken: jest.fn().mockResolvedValue('t'),
        },
        eutils: {
          fetch: jest.fn() as unknown as typeof fetch,
          sleep: async () => undefined,
          maxRetries: 0,
        },
        store,
        llmFactory: { forPurpose: () => mockProvider('{}'), model: 'gemini-test' },
        now: () => '2026-04-19T00:00:00.000Z',
      }
    );
    expect(result.seed.isValid).toBe(true);
    expect(result.seed.exclusionReason).toBeNull();
    expect(result.seed.userDecision).toBe('include');
    expect(result.seed.source).toBe('interactive');
    expect(result.seed.ingestFormat).toBe('interactive');
    expect(result.seed.decidedAt).toBe('2026-04-19T00:00:00.000Z');
    expect(result.seed.note).toBe('looks good');
    const body = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string) as {
      values: (string | number | boolean | null)[][];
    };
    const row = body.values[0]!;
    const map: Record<string, string | number | boolean | null> = {};
    SHEET_HEADERS.SeedPapers.forEach((k, i) => {
      map[k] = row[i] as string | number | boolean | null;
    });
    expect(map['pmid']).toBe('222');
    expect(map['source']).toBe('interactive');
    expect(map['is_valid']).toBe(true);
  });

  // 仕様変更（§4.5）: is_valid は「E-utilities で存在確認できたか」を表す列であり、
  // exclude / maybe でも候補は efetch 済み = 存在確認済みなので is_valid=true で保存する。
  // 検証からの除外は user_decision 列のフィルタ（isSeedEligibleForValidation）が担う。
  test('exclude でも is_valid=true、exclusion_reason=null（検証除外は user_decision で）', async () => {
    const store = createStore(makeState());
    const fetchMock = jest.fn().mockResolvedValue(jsonResponse({}));
    const result = await recordDecision(
      { pmid: '333', title: null, year: null, decision: 'exclude', reason: '' },
      {
        google: {
          fetch: fetchMock as unknown as typeof fetch,
          getAccessToken: jest.fn().mockResolvedValue('t'),
        },
        eutils: {
          fetch: jest.fn() as unknown as typeof fetch,
          sleep: async () => undefined,
          maxRetries: 0,
        },
        store,
        llmFactory: { forPurpose: () => mockProvider('{}'), model: 'gemini-test' },
      }
    );
    expect(result.seed.isValid).toBe(true);
    expect(result.seed.exclusionReason).toBeNull();
    expect(result.seed.userDecision).toBe('exclude');
    expect(result.seed.note).toBeNull();
  });

  test('maybe も is_valid=true + note 反映', async () => {
    const store = createStore(makeState());
    const fetchMock = jest.fn().mockResolvedValue(jsonResponse({}));
    const result = await recordDecision(
      { pmid: '444', title: null, year: null, decision: 'maybe', reason: 'unsure' },
      {
        google: {
          fetch: fetchMock as unknown as typeof fetch,
          getAccessToken: jest.fn().mockResolvedValue('t'),
        },
        eutils: {
          fetch: jest.fn() as unknown as typeof fetch,
          sleep: async () => undefined,
          maxRetries: 0,
        },
        store,
        llmFactory: { forPurpose: () => mockProvider('{}'), model: 'gemini-test' },
      }
    );
    expect(result.seed.isValid).toBe(true);
    expect(result.seed.exclusionReason).toBeNull();
    expect(result.seed.userDecision).toBe('maybe');
    expect(result.seed.note).toBe('unsure');
  });

  test('userEmail を渡すと decided_by に記録される（§4.5）', async () => {
    const store = createStore(makeState());
    const fetchMock = jest.fn().mockResolvedValue(jsonResponse({}));
    const result = await recordDecision(
      { pmid: '666', title: null, year: null, decision: 'include', reason: '' },
      {
        google: {
          fetch: fetchMock as unknown as typeof fetch,
          getAccessToken: jest.fn().mockResolvedValue('t'),
        },
        eutils: {
          fetch: jest.fn() as unknown as typeof fetch,
          sleep: async () => undefined,
          maxRetries: 0,
        },
        store,
        userEmail: 'reviewer@example.com',
        llmFactory: { forPurpose: () => mockProvider('{}'), model: 'gemini-test' },
      }
    );
    expect(result.seed.decidedBy).toBe('reviewer@example.com');
    const body = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string) as {
      values: (string | number | boolean | null)[][];
    };
    const row = body.values[0]!;
    const idx = SHEET_HEADERS.SeedPapers.indexOf('decided_by');
    expect(row[idx]).toBe('reviewer@example.com');
  });

  test('userEmail 未指定なら decided_by は null', async () => {
    const store = createStore(makeState());
    const fetchMock = jest.fn().mockResolvedValue(jsonResponse({}));
    const result = await recordDecision(
      { pmid: '777', title: null, year: null, decision: 'include', reason: '' },
      {
        google: {
          fetch: fetchMock as unknown as typeof fetch,
          getAccessToken: jest.fn().mockResolvedValue('t'),
        },
        eutils: {
          fetch: jest.fn() as unknown as typeof fetch,
          sleep: async () => undefined,
          maxRetries: 0,
        },
        store,
        llmFactory: { forPurpose: () => mockProvider('{}'), model: 'gemini-test' },
      }
    );
    expect(result.seed.decidedBy).toBeNull();
  });

  test('now / newUuid 未指定でも動く（既定実装）', async () => {
    const store = createStore(makeState());
    const fetchMock = jest.fn().mockResolvedValue(jsonResponse({}));
    const result = await recordDecision(
      { pmid: '555', title: null, year: null, decision: 'include', reason: '' },
      {
        google: {
          fetch: fetchMock as unknown as typeof fetch,
          getAccessToken: jest.fn().mockResolvedValue('t'),
        },
        eutils: {
          fetch: jest.fn() as unknown as typeof fetch,
          sleep: async () => undefined,
          maxRetries: 0,
        },
        store,
        llmFactory: { forPurpose: () => mockProvider('{}'), model: 'gemini-test' },
      }
    );
    expect(typeof result.seed.decidedAt).toBe('string');
    expect(result.seed.decidedAt?.length).toBeGreaterThan(0);
  });
});
