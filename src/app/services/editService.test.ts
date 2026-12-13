import * as extensionVersion from '@/utils/extensionVersion';
import { SHEET_HEADERS } from '@/domain/sheetsSchema';
import {
  createStore,
  type AppState,
  type BlocksDraft,
  type ProtocolDraft,
} from '../store';
import {
  applyBlockImprovement,
  getBlockImprovementContext,
  requestBlockImprovement,
  saveEditedFormula,
  type BlockImprovementDeps,
  type SiblingBlockContext,
} from './editService';
import type { LlmProviderFactory } from './llmProviderService';
import type { LLMProvider } from '@/lib/llm';

function jsonResponse(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as Response;
}

/** SeedPapers タブが空（ヘッダのみ）で返る Google モック。seed 文脈を空にしたいとき用。 */
function emptySeedsGoogle(): { fetch: jest.Mock; getAccessToken: jest.Mock } {
  return {
    fetch: jest.fn().mockResolvedValue(jsonResponse({ values: [SHEET_HEADERS.SeedPapers] })),
    getAccessToken: jest.fn().mockResolvedValue('t'),
  };
}

/** 指定した SeedPapers の行（seed オブジェクト → 行配列）を返す Google モック。 */
function seedsGoogle(rows: Record<string, string | number | boolean>[]): {
  fetch: jest.Mock;
  getAccessToken: jest.Mock;
} {
  const header = [...SHEET_HEADERS.SeedPapers];
  const values = [header, ...rows.map((r) => header.map((key) => r[key] ?? ''))];
  return {
    fetch: jest.fn().mockResolvedValue(jsonResponse({ values })),
    getAccessToken: jest.fn().mockResolvedValue('t'),
  };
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
    blocks: [
      { blockLabel: 'Population', description: 'pop', aiGenerated: true, note: '' },
    ],
    combinationExpression: '#1',
  };
}

function makeState(overrides: Partial<AppState> = {}): AppState {
  return {
    route: 'edit',
    project: {
      projectId: 'p',
      spreadsheetId: 'SHEET-1',
      driveFolderId: 'D',
      title: 'Test',
    },
    cumulativeCostUsd: null,
    blocksDraft: makeBlocksDraft(),
    protocolDraftPersisted: false,
    protocolDraft: makeProtocolDraft(),
    currentProtocolVersion: 3,
    currentFormulaVersionId: 'parent-v',
    currentFormulaMarkdown: '## PubMed/MEDLINE\n\n```\n#1 old\n```\n',
    currentFormulaModel: null,
    currentFormulaCreatedBy: 'ai_draft',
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

const VALID_MD = '## PubMed/MEDLINE\n\n```\n#1 asthma[tiab]\n#2 children[tiab]\n#3 #1 AND #2\n```\n';

function getAppendBody(fetchMock: jest.Mock): {
  values: (string | number | boolean | null)[][];
} {
  const appendCall = fetchMock.mock.calls.find((c) =>
    (c[0] as string).includes('FormulaVersions') && (c[0] as string).includes(':append')
  );
  expect(appendCall).toBeTruthy();
  return JSON.parse((appendCall![1] as RequestInit).body as string) as {
    values: (string | number | boolean | null)[][];
  };
}

describe('saveEditedFormula', () => {
  test('プロジェクト未選択なら例外', async () => {
    const store = createStore(makeState({ project: null }));
    const google = { fetch: jest.fn(), getAccessToken: jest.fn().mockResolvedValue('t') };
    await expect(
      saveEditedFormula({ formulaMd: VALID_MD, note: '' }, { google, store })
    ).rejects.toThrow('プロジェクト');
  });

  test('protocolDraft 未設定なら例外', async () => {
    const store = createStore(
      makeState({ protocolDraft: null, currentFormulaVersionId: null })
    );
    const google = { fetch: jest.fn(), getAccessToken: jest.fn().mockResolvedValue('t') };
    await expect(
      saveEditedFormula({ formulaMd: VALID_MD, note: '' }, { google, store })
    ).rejects.toThrow('protocolDraft');
  });

  test('空の formula は例外', async () => {
    const store = createStore(makeState());
    const google = { fetch: jest.fn(), getAccessToken: jest.fn().mockResolvedValue('t') };
    await expect(
      saveEditedFormula({ formulaMd: '   \n', note: '' }, { google, store })
    ).rejects.toThrow('検索式が空');
  });

  test('フォーマット不正はパースエラー', async () => {
    const store = createStore(makeState());
    const google = { fetch: jest.fn(), getAccessToken: jest.fn().mockResolvedValue('t') };
    await expect(
      saveEditedFormula({ formulaMd: 'no section', note: '' }, { google, store })
    ).rejects.toThrow();
  });

  test('user_edit として FormulaVersions に追記し、store を更新する', async () => {
    const store = createStore(makeState());
    const fetchMock = jest.fn().mockResolvedValue(jsonResponse({}));
    const google = { fetch: fetchMock, getAccessToken: jest.fn().mockResolvedValue('t') };
    const result = await saveEditedFormula(
      { formulaMd: VALID_MD, note: '手で調整' },
      { google, store, newUuid: () => 'new-id', now: () => '2026-04-19T00:00:00.000Z' }
    );
    expect(result).toEqual({ versionId: 'new-id', parentVersionId: 'parent-v' });
    const [url] = fetchMock.mock.calls.find((c) =>
      (c[0] as string).includes('FormulaVersions') && (c[0] as string).includes(':append')
    )!;
    expect(url).toContain('FormulaVersions');
    const body = getAppendBody(fetchMock);
    const row = body.values[0]!;
    const map: Record<string, string | number | boolean | null> = {};
    SHEET_HEADERS.FormulaVersions.forEach((key, i) => {
      map[key] = row[i] as string | number | boolean | null;
    });
    expect(map['version_id']).toBe('new-id');
    expect(map['parent_version_id']).toBe('parent-v');
    expect(map['protocol_version']).toBe(3);
    expect(map['created_by']).toBe('user_edit');
    expect(map['note']).toBe('手で調整');
    expect(map['created_at']).toBe('2026-04-19T00:00:00.000Z');
    expect(store.getState().currentFormulaVersionId).toBe('new-id');
    expect(store.getState().currentFormulaMarkdown).toBe(VALID_MD);
    // 保存後は 'user_edit' になる（issue #40: draftView の再生成確認がこの値を見る）
    expect(store.getState().currentFormulaCreatedBy).toBe('user_edit');
  });

  test('store の currentFormulaModel を model 列に引き継ぐ（手編集は AI 不使用のため）', async () => {
    const store = createStore(makeState({ currentFormulaModel: 'gemini-3.5-flash' }));
    const fetchMock = jest.fn().mockResolvedValue(jsonResponse({}));
    const google = { fetch: fetchMock, getAccessToken: jest.fn().mockResolvedValue('t') };
    await saveEditedFormula(
      { formulaMd: VALID_MD, note: '' },
      { google, store, newUuid: () => 'n', now: () => 'now' }
    );
    const body = getAppendBody(fetchMock);
    const row = body.values[0]!;
    const modelIdx = SHEET_HEADERS.FormulaVersions.indexOf('model');
    expect(row[modelIdx]).toBe('gemini-3.5-flash');
    // store の値は保存後も変わらない
    expect(store.getState().currentFormulaModel).toBe('gemini-3.5-flash');
  });

  test('元のモデル群と採用した AI 提案のモデルを重複なく保存する', async () => {
    const manifest = jest.spyOn(extensionVersion, 'getExtensionVersion').mockReturnValue('1.2.3');
    const store = createStore(makeState({ currentFormulaModelsUsed: 'original;prior',
      formulaEditDraft: { formulaVersionId: 'parent-v', markdown: VALID_MD, modelsUsed: ['prior', 'new-model'] } }));
    const fetch = jest.fn().mockResolvedValue(jsonResponse({}));
    const google = { fetch, getAccessToken: async () => 'fake' };
    await saveEditedFormula({ formulaMd: VALID_MD, note: '' }, { google, store, getSavedBy: async () => 'editor@example.com' });
    const row = getAppendBody(fetch).values[0]!;
    expect(row[SHEET_HEADERS.FormulaVersions.indexOf('models_used')]).toBe('original;prior;new-model');
    expect(row[SHEET_HEADERS.FormulaVersions.indexOf('saved_by')]).toBe('editor@example.com');
    expect(row[SHEET_HEADERS.FormulaVersions.indexOf('app_version')]).toBe('1.2.3');
    manifest.mockRestore();
    expect(store.getState().currentFormulaModelsUsed).toBe('original;prior;new-model');
  });

  test('note 空白は null として保存される', async () => {
    const store = createStore(makeState());
    const fetchMock = jest.fn().mockResolvedValue(jsonResponse({}));
    const google = { fetch: fetchMock, getAccessToken: jest.fn().mockResolvedValue('t') };
    await saveEditedFormula(
      { formulaMd: VALID_MD, note: '   ' },
      { google, store, newUuid: () => 'n', now: () => 'now' }
    );
    const body = getAppendBody(fetchMock);
    const row = body.values[0]!;
    const noteIdx = SHEET_HEADERS.FormulaVersions.indexOf('note');
    expect(row[noteIdx]).toBe('');
  });

  test('currentProtocolVersion が null なら 0 で埋める', async () => {
    const store = createStore(makeState({ currentProtocolVersion: null }));
    const fetchMock = jest.fn().mockResolvedValue(jsonResponse({}));
    const google = { fetch: fetchMock, getAccessToken: jest.fn().mockResolvedValue('t') };
    await saveEditedFormula(
      { formulaMd: VALID_MD, note: '' },
      { google, store, newUuid: () => 'n', now: () => 'now' }
    );
    const body = getAppendBody(fetchMock);
    const row = body.values[0]!;
    const pvIdx = SHEET_HEADERS.FormulaVersions.indexOf('protocol_version');
    expect(row[pvIdx]).toBe(0);
  });

  test('親 FormulaVersion があれば protocolDraft 未設定でも親の系譜を引き継ぐ', async () => {
    const store = createStore(
      makeState({
        protocolDraft: null,
        currentProtocolVersion: null,
        currentFormulaVersionId: 'parent-v',
      })
    );
    const fetchMock = jest.fn().mockImplementation(async (url: string) => {
      if ((url as string).includes('/values/FormulaVersions')) {
        const header = [...SHEET_HEADERS.FormulaVersions];
        const row = header.map((key) => {
          if (key === 'version_id') return 'parent-v';
          if (key === 'protocol_version') return '7';
          if (key === 'protocol_snapshot_ref') return 'https://drive/parent';
          if (key === 'formula_md') return VALID_MD;
          if (key === 'created_by') return 'ai_draft';
          if (key === 'created_at') return '2026';
          return '';
        });
        return jsonResponse({ values: [header, row] });
      }
      return jsonResponse({});
    });
    const google = { fetch: fetchMock, getAccessToken: jest.fn().mockResolvedValue('t') };
    await saveEditedFormula(
      { formulaMd: VALID_MD, note: '' },
      { google, store, newUuid: () => 'n', now: () => 'now' }
    );
    const appendCall = fetchMock.mock.calls.find((c) =>
      (c[0] as string).includes('FormulaVersions') && (c[0] as string).includes(':append')
    )!;
    const body = JSON.parse((appendCall[1] as RequestInit).body as string) as {
      values: (string | number | boolean | null)[][];
    };
    const row = body.values[0]!;
    expect(row[SHEET_HEADERS.FormulaVersions.indexOf('protocol_version')]).toBe(7);
    expect(row[SHEET_HEADERS.FormulaVersions.indexOf('protocol_snapshot_ref')]).toBe(
      'https://drive/parent'
    );
  });

  test('rawTextRef があれば protocol_snapshot_ref に使う', async () => {
    const store = createStore(
      makeState({
        protocolDraft: makeProtocolDraft({ rawTextRef: 'https://drive/snap', rawTextInline: null }),
      })
    );
    const fetchMock = jest.fn().mockResolvedValue(jsonResponse({}));
    const google = { fetch: fetchMock, getAccessToken: jest.fn().mockResolvedValue('t') };
    await saveEditedFormula(
      { formulaMd: VALID_MD, note: '' },
      { google, store, newUuid: () => 'n', now: () => 'now' }
    );
    const body = getAppendBody(fetchMock);
    const row = body.values[0]!;
    const ref = row[SHEET_HEADERS.FormulaVersions.indexOf('protocol_snapshot_ref')];
    expect(ref).toBe('https://drive/snap');
  });

  test('rawTextRef も rawTextInline も null なら空文字', async () => {
    const store = createStore(
      makeState({
        protocolDraft: makeProtocolDraft({ rawTextRef: null, rawTextInline: null }),
      })
    );
    const fetchMock = jest.fn().mockResolvedValue(jsonResponse({}));
    const google = { fetch: fetchMock, getAccessToken: jest.fn().mockResolvedValue('t') };
    await saveEditedFormula(
      { formulaMd: VALID_MD, note: '' },
      { google, store, newUuid: () => 'n', now: () => 'now' }
    );
    const body = getAppendBody(fetchMock);
    const row = body.values[0]!;
    const ref = row[SHEET_HEADERS.FormulaVersions.indexOf('protocol_snapshot_ref')];
    expect(ref).toBe('');
  });

  test('newUuid / now が省略された場合はデフォルト実装が使われる', async () => {
    const store = createStore(makeState());
    const fetchMock = jest.fn().mockResolvedValue(jsonResponse({}));
    const google = { fetch: fetchMock, getAccessToken: jest.fn().mockResolvedValue('t') };
    const result = await saveEditedFormula(
      { formulaMd: VALID_MD, note: '' },
      { google, store }
    );
    expect(typeof result.versionId).toBe('string');
    expect(result.versionId.length).toBeGreaterThan(0);
  });
});

function fakeLlmFactory(
  responseJson: string
): { factory: LlmProviderFactory; captured: { purpose: string | null } } {
  const captured = { purpose: null as string | null };
  const provider: LLMProvider = {
    providerId: 'gemini',
    model: 'test',
    chat: async () => ({ text: responseJson, tokensIn: null, tokensOut: null, raw: {} }),
  };
  return {
    captured,
    factory: {
      model: 'gemini-test',
      forPurpose: (purpose) => {
        captured.purpose = purpose;
        return provider;
      },
    },
  };
}

describe('requestBlockImprovement', () => {
  test('blockId が見つかれば improve-block skill を `improve_block` purpose で呼び結果を返す', async () => {
    const store = createStore(
      makeState({
        currentFormulaMarkdown: VALID_MD,
      })
    );
    const { factory, captured } = fakeLlmFactory(
      JSON.stringify({
        proposed_expression: '"Asthma"[Mesh] OR asthma*[tiab]',
        rationale: 'MeSH 追加で感度向上',
      })
    );
    const deps: BlockImprovementDeps = { store, google: emptySeedsGoogle(), llmFactory: factory };
    const result = await requestBlockImprovement({ blockId: '1' }, deps);
    expect(captured.purpose).toBe('improve_block');
    expect(result).toEqual({
      modelUsed: 'gemini-test',
      blockId: '1',
      currentExpression: 'asthma[tiab]',
      proposedExpression: '"Asthma"[Mesh] OR asthma*[tiab]',
      rationale: 'MeSH 追加で感度向上',
    });
  });

  test('formula_md が未設定なら例外', async () => {
    const store = createStore(makeState({ currentFormulaMarkdown: null }));
    const { factory } = fakeLlmFactory('{}');
    await expect(
      requestBlockImprovement({ blockId: '1' }, { store, google: emptySeedsGoogle(), llmFactory: factory })
    ).rejects.toThrow(/検索式/);
  });

  test('formula_md が空白のみでも「検索式」エラー', async () => {
    const store = createStore(makeState({ currentFormulaMarkdown: '   \n  ' }));
    const { factory } = fakeLlmFactory('{}');
    await expect(
      requestBlockImprovement({ blockId: '1' }, { store, google: emptySeedsGoogle(), llmFactory: factory })
    ).rejects.toThrow(/検索式/);
  });

  test('blockId が見つからないと例外', async () => {
    const store = createStore(makeState({ currentFormulaMarkdown: VALID_MD }));
    const { factory } = fakeLlmFactory('{}');
    await expect(
      requestBlockImprovement({ blockId: '99' }, { store, google: emptySeedsGoogle(), llmFactory: factory })
    ).rejects.toThrow(/#99/);
  });

  test('blocksDraft が無ければ blockLabel / description は空文字で渡す', async () => {
    const store = createStore(
      makeState({
        currentFormulaMarkdown: VALID_MD,
        blocksDraft: null,
      })
    );
    const calls: string[] = [];
    const provider: LLMProvider = {
      providerId: 'gemini',
      model: 'test',
      chat: async (messages) => {
        const user = messages.find((m) => m.role === 'user')!.content;
        calls.push(user);
        return {
          text: JSON.stringify({ proposed_expression: 'x', rationale: 'y' }),
          tokensIn: null,
          tokensOut: null,
          raw: {},
        };
      },
    };
    const factory: LlmProviderFactory = { forPurpose: () => provider, model: 'gemini-test' };
    await requestBlockImprovement({ blockId: '1' }, { store, google: emptySeedsGoogle(), llmFactory: factory });
    // label と description が空なので description は「(不明)」で埋められる
    expect(calls[0]).toContain('(不明)');
  });

  test('数値でない blockId（例: `RCTfilter`）は blocksDraft 参照せずに空 context で通す', async () => {
    const mdWithRct = [
      '## PubMed/MEDLINE',
      '',
      '```',
      '#1 asthma[tiab]',
      '#RCTfilter "randomized controlled trial"[pt]',
      '#2 #1 AND #RCTfilter',
      '```',
      '',
    ].join('\n');
    const store = createStore(makeState({ currentFormulaMarkdown: mdWithRct }));
    const { factory } = fakeLlmFactory(
      JSON.stringify({ proposed_expression: 'updated', rationale: 'r' })
    );
    const result = await requestBlockImprovement(
      { blockId: 'RCTfilter' },
      { store, google: emptySeedsGoogle(), llmFactory: factory }
    );
    expect(result.currentExpression).toBe('"randomized controlled trial"[pt]');
    expect(result.proposedExpression).toBe('updated');
  });

  test('blocksDraft の範囲外の blockId（例: 2 だが blocks 1 個だけ）は空 context', async () => {
    const mdMulti = [
      '## PubMed/MEDLINE',
      '',
      '```',
      '#1 asthma[tiab]',
      '#2 children[tiab]',
      '#3 #1 AND #2',
      '```',
      '',
    ].join('\n');
    const store = createStore(makeState({ currentFormulaMarkdown: mdMulti }));
    const calls: string[] = [];
    const provider: LLMProvider = {
      providerId: 'gemini',
      model: 'test',
      chat: async (messages) => {
        calls.push(messages.find((m) => m.role === 'user')!.content);
        return {
          text: JSON.stringify({ proposed_expression: 'new', rationale: 'r' }),
          tokensIn: null,
          tokensOut: null,
          raw: {},
        };
      },
    };
    await requestBlockImprovement(
      { blockId: '2' },
      { store, google: emptySeedsGoogle(), llmFactory: { forPurpose: () => provider, model: 'gemini-test' } }
    );
    expect(calls[0]).toContain('(不明)');
  });

  test('protocolDraft が null なら RQ 欄は空文字で送る', async () => {
    const store = createStore(
      makeState({
        currentFormulaMarkdown: VALID_MD,
        protocolDraft: null,
      })
    );
    const calls: string[] = [];
    const provider: LLMProvider = {
      providerId: 'gemini',
      model: 'test',
      chat: async (messages) => {
        calls.push(messages.find((m) => m.role === 'user')!.content);
        return {
          text: JSON.stringify({ proposed_expression: 'x', rationale: 'r' }),
          tokensIn: null,
          tokensOut: null,
          raw: {},
        };
      },
    };
    await requestBlockImprovement(
      { blockId: '1' },
      { store, google: emptySeedsGoogle(), llmFactory: { forPurpose: () => provider, model: 'gemini-test' } }
    );
    // RQ: の直後に空行がくる（`RQ: \n` パターン）
    expect(calls[0]).toMatch(/RQ:\s*\n/);
  });
});

describe('requestBlockImprovement - シード / 検証文脈', () => {
  function capturingFactory(): { factory: LlmProviderFactory; calls: string[] } {
    const calls: string[] = [];
    const provider: LLMProvider = {
      providerId: 'gemini',
      model: 'test',
      chat: async (messages) => {
        calls.push(messages.find((m) => m.role === 'user')!.content);
        return {
          text: JSON.stringify({ proposed_expression: 'x', rationale: 'r' }),
          tokensIn: null,
          tokensOut: null,
          raw: {},
        };
      },
    };
    return { calls, factory: { forPurpose: () => provider, model: 'gemini-test' } };
  }

  test.each([
    { captureRate: null, finalQueryError: null, expected: '捕捉率: (未計測)' },
    { captureRate: 0, finalQueryError: null, expected: '捕捉率: 0%（0/1 件捕捉）' },
    { captureRate: null, finalQueryError: 'NCBI down', expected: '(未検証)' },
    { captureRate: null, finalQueryError: '', expected: '(未検証)' },
  ])('捕捉率 $captureRate・エラー $finalQueryError の文脈とプロンプトを区別する', async ({ captureRate, finalQueryError, expected }) => {
    const validation = { captureRate, capturedPmids: [], missedPmids: captureRate === 0 ? ['111'] : [] };
    const store = createStore(makeState({
      currentFormulaMarkdown: VALID_MD,
      currentFormulaVersionId: 'v-now',
      validationResult: {
        formulaVersionId: 'v-now',
        summary: { finalQuery: validation, finalQueryError },
      } as unknown as AppState['validationResult'],
    }));
    const google = emptySeedsGoogle();
    const ctx = await getBlockImprovementContext('1', [], { store, google });
    expect(ctx!.validation).toEqual(finalQueryError === null ? validation : null);
    const { factory, calls } = capturingFactory();
    await requestBlockImprovement({ blockId: '1' }, { store, google, llmFactory: factory });
    expect(calls[0]).toContain(expected);
    if (finalQueryError !== null) expect(calls[0]).not.toContain('捕捉率:');
    if (captureRate === null) expect(calls[0]).not.toMatch(/0(?:\.0)?%/);
  });

  test('SeedPapers の include / 初期シードがプロンプトに載り、exclude は除外される', async () => {
    const store = createStore(makeState({ currentFormulaMarkdown: VALID_MD }));
    const google = seedsGoogle([
      { pmid: '111', title: 'Seed A', source: 'initial', is_valid: 'true', user_decision: 'include' },
      { pmid: '222', title: 'Seed B', source: 'interactive', is_valid: 'true', user_decision: 'include' },
      { pmid: '999', title: 'Excluded', source: 'interactive', is_valid: 'true', user_decision: 'exclude' },
    ]);
    const { factory, calls } = capturingFactory();
    await requestBlockImprovement({ blockId: '1' }, { store, google, llmFactory: factory });
    expect(calls[0]).toContain('PMID 111 [include]: Seed A');
    expect(calls[0]).toContain('PMID 222 [include]: Seed B');
    expect(calls[0]).not.toContain('999');
  });

  test('現バージョンと一致する検証結果（捕捉率・取りこぼし）がプロンプトに載る', async () => {
    const store = createStore(
      makeState({
        currentFormulaMarkdown: VALID_MD,
        currentFormulaVersionId: 'v-now',
        validationResult: {
          formulaVersionId: 'v-now',
          summary: {
            finalQuery: { captureRate: 0.5, capturedPmids: ['111'], missedPmids: ['222'] },
          },
        } as unknown as AppState['validationResult'],
      })
    );
    const { factory, calls } = capturingFactory();
    await requestBlockImprovement(
      { blockId: '1' },
      { store, google: emptySeedsGoogle(), llmFactory: factory }
    );
    expect(calls[0]).toContain('捕捉率: 50%');
    expect(calls[0]).toContain('取りこぼし PMID: 222');
  });

  test('検証結果が別バージョンのものなら stale 扱いで載せない', async () => {
    const store = createStore(
      makeState({
        currentFormulaMarkdown: VALID_MD,
        currentFormulaVersionId: 'v-now',
        validationResult: {
          formulaVersionId: 'v-old',
          summary: {
            finalQuery: { captureRate: 0.9, capturedPmids: ['111'], missedPmids: [] },
          },
        } as unknown as AppState['validationResult'],
      })
    );
    const { factory, calls } = capturingFactory();
    await requestBlockImprovement(
      { blockId: '1' },
      { store, google: emptySeedsGoogle(), llmFactory: factory }
    );
    expect(calls[0]).toContain('(未検証)');
    expect(calls[0]).not.toContain('捕捉率: 90%');
  });

  test('ユーザー指示がプロンプトに載る', async () => {
    const store = createStore(makeState({ currentFormulaMarkdown: VALID_MD }));
    const { factory, calls } = capturingFactory();
    await requestBlockImprovement(
      { blockId: '1', instruction: 'tiab を増やして' },
      { store, google: emptySeedsGoogle(), llmFactory: factory }
    );
    expect(calls[0]).toContain('tiab を増やして');
  });

  test('Sheets 読み取りが失敗してもシードは空で改善は続行する', async () => {
    const store = createStore(makeState({ currentFormulaMarkdown: VALID_MD }));
    const google = {
      fetch: jest.fn().mockRejectedValue(new Error('network')),
      getAccessToken: jest.fn().mockResolvedValue('t'),
    };
    const { factory, calls } = capturingFactory();
    const result = await requestBlockImprovement(
      { blockId: '1' },
      { store, google, llmFactory: factory }
    );
    expect(result.proposedExpression).toBe('x');
    expect(calls[0]).toContain('(なし)');
  });

  test('インスペクタが計測した currentHits / keywordHits / freewordDedupTotal が improve-block のプロンプトに転記される（issue #58 chunk 3c: 渡し手の検証）', async () => {
    const store = createStore(makeState({ currentFormulaMarkdown: VALID_MD }));
    const { factory, calls } = capturingFactory();
    await requestBlockImprovement(
      {
        blockId: '1',
        currentHits: 12345,
        keywordHits: [
          { term: 'Asthma', kind: 'mesh', hits: 50000 },
          { term: 'asthma*[tiab]', kind: 'freeword', hits: 300, delta: 300, status: 'normal' },
          { term: 'wheeze[tiab]', kind: 'freeword', hits: 10, delta: 0, status: 'redundant' },
        ],
        freewordDedupTotal: 310,
      },
      { store, google: emptySeedsGoogle(), llmFactory: factory }
    );
    expect(calls[0]).toContain('現在のヒット数（PubMed esearch）: 12,345 件');
    expect(calls[0]).toContain('- Asthma [MeSH]: 50,000 件');
    expect(calls[0]).toContain('- asthma*[tiab] [tiab]: 300 件・純増Δ +300');
    expect(calls[0]).toContain('- wheeze[tiab] [tiab]: 10 件・純増Δ +0 ⚠ 他語に内包＝削除候補');
    expect(calls[0]).toContain('（フリーワード OR 合計・重複除去後: 310 件）');
  });

  test('currentHits / keywordHits / freewordDedupTotal が未指定なら従来どおり (未計測)', async () => {
    const store = createStore(makeState({ currentFormulaMarkdown: VALID_MD }));
    const { factory, calls } = capturingFactory();
    await requestBlockImprovement(
      { blockId: '1' },
      { store, google: emptySeedsGoogle(), llmFactory: factory }
    );
    expect(calls[0]).toContain('現在のヒット数（PubMed esearch）: (未計測)');
    expect(calls[0]).toContain('キーワード別ヒット数（単体）:\n(未計測)');
  });

  test('siblings（兄弟ブロックとの共有語）が improve-block のプロンプトに転記される（issue #89）', async () => {
    const store = createStore(makeState({ currentFormulaMarkdown: VALID_MD }));
    const { factory, calls } = capturingFactory();
    await requestBlockImprovement(
      {
        blockId: '1',
        siblings: [
          {
            id: '2',
            label: 'Outcome',
            expression: 'children[tiab] OR asthma[tiab]',
            sharedTerms: [{ term: 'asthma[tiab]', kind: 'freeword' }],
          },
        ],
      },
      { store, google: emptySeedsGoogle(), llmFactory: factory }
    );
    expect(calls[0]).toContain('#2 Outcome: children[tiab] OR asthma[tiab]');
    expect(calls[0]).toContain('共有語: asthma[tiab]');
  });

  test('siblings 未指定なら (渡されていない)', async () => {
    const store = createStore(makeState({ currentFormulaMarkdown: VALID_MD }));
    const { factory, calls } = capturingFactory();
    await requestBlockImprovement(
      { blockId: '1' },
      { store, google: emptySeedsGoogle(), llmFactory: factory }
    );
    expect(calls[0]).toContain('他ブロック（掛け合わせる相手）:\n(渡されていない)');
  });
});

describe('getBlockImprovementContext', () => {
  test('式が未生成なら null', async () => {
    const store = createStore(makeState({ currentFormulaMarkdown: null }));
    const ctx = await getBlockImprovementContext('1', [], { store, google: emptySeedsGoogle() });
    expect(ctx).toBeNull();
  });

  test('存在しない blockId は null', async () => {
    const store = createStore(makeState({ currentFormulaMarkdown: VALID_MD }));
    const ctx = await getBlockImprovementContext('99', [], { store, google: emptySeedsGoogle() });
    expect(ctx).toBeNull();
  });

  test('RQ / ブロック定義 / シード / 検証捕捉情報を返す', async () => {
    const store = createStore(
      makeState({
        currentFormulaMarkdown: VALID_MD,
        currentFormulaVersionId: 'v-now',
        validationResult: {
          formulaVersionId: 'v-now',
          summary: {
            finalQuery: { captureRate: 0.5, capturedPmids: ['111'], missedPmids: ['222'] },
          },
        } as unknown as AppState['validationResult'],
      })
    );
    const google = seedsGoogle([
      { pmid: '111', title: 'Seed A', source: 'initial', is_valid: 'true', user_decision: 'include' },
    ]);
    const ctx = await getBlockImprovementContext('1', [], { store, google });
    expect(ctx).not.toBeNull();
    expect(ctx!.researchQuestion).toBe('RQ');
    expect(ctx!.blockLabel).toBe('Population');
    expect(ctx!.currentExpression).toBe('asthma[tiab]');
    expect(ctx!.seedPapers).toEqual([
      { pmid: '111', title: 'Seed A', decision: 'include', source: 'initial' },
    ]);
    expect(ctx!.validation).toEqual({
      captureRate: 0.5,
      capturedPmids: ['111'],
      missedPmids: ['222'],
    });
    expect(ctx!.siblings).toEqual([]);
  });

  test('siblings は渡された値をそのまま context に載せる（issue #89）', async () => {
    const store = createStore(makeState({ currentFormulaMarkdown: VALID_MD }));
    const siblings: SiblingBlockContext[] = [
      { id: '2', label: 'Outcome', expression: 'children[tiab]', sharedTerms: [{ term: 'Asthma', kind: 'mesh' }] },
    ];
    const ctx = await getBlockImprovementContext('1', siblings, {
      store,
      google: emptySeedsGoogle(),
    });
    expect(ctx!.siblings).toEqual(siblings);
  });

  test('formulaEditDraft が現バージョンと一致すれば currentExpression は下書きの内容になる（issue #92 C-2）', async () => {
    // editView.ts の siblings（兄弟ブロックの式・共有語）は編集中の下書き
    // （parsePubmedFormulaMd(editor.getMd())）から計算される。currentExpression が
    // 保存版のままだと、下書き基準の共有語が「同一バージョンには存在しない語」を
    // 指してしまう。formulaEditDraft が現在の formulaVersionId と一致する間は
    // 下書きを優先して読むことを確認する。
    const store = createStore(
      makeState({
        currentFormulaMarkdown: VALID_MD,
        currentFormulaVersionId: 'v-now',
        formulaEditDraft: {
          formulaVersionId: 'v-now',
          markdown:
            '## PubMed/MEDLINE\n\n```\n#1 asthma[tiab] OR wheeze[tiab]\n#2 children[tiab]\n#3 #1 AND #2\n```\n',
        },
      })
    );
    const ctx = await getBlockImprovementContext('1', [], { store, google: emptySeedsGoogle() });
    expect(ctx!.currentExpression).toBe('asthma[tiab] OR wheeze[tiab]');
  });

  test('formulaEditDraft が別バージョン（stale）なら保存版にフォールバックする', async () => {
    const store = createStore(
      makeState({
        currentFormulaMarkdown: VALID_MD,
        currentFormulaVersionId: 'v-now',
        formulaEditDraft: {
          formulaVersionId: 'v-old',
          markdown: '## PubMed/MEDLINE\n\n```\n#1 stale-edit[tiab]\n```\n',
        },
      })
    );
    const ctx = await getBlockImprovementContext('1', [], { store, google: emptySeedsGoogle() });
    expect(ctx!.currentExpression).toBe('asthma[tiab]');
  });

  test('formulaEditDraft が無ければ（未編集）従来どおり保存版を使う', async () => {
    const store = createStore(
      makeState({
        currentFormulaMarkdown: VALID_MD,
        currentFormulaVersionId: 'v-now',
        formulaEditDraft: null,
      })
    );
    const ctx = await getBlockImprovementContext('1', [], { store, google: emptySeedsGoogle() });
    expect(ctx!.currentExpression).toBe('asthma[tiab]');
  });
});

describe('applyBlockImprovement', () => {
  test('指定行の expression を差し替える（他行はそのまま）', () => {
    const result = applyBlockImprovement(VALID_MD, '1', '"Asthma"[Mesh]');
    expect(result).toContain('#1 "Asthma"[Mesh]');
    expect(result).toContain('#2 children[tiab]');
    expect(result).toContain('#3 #1 AND #2');
  });

  test('新 expression の前後空白は trim される', () => {
    const result = applyBlockImprovement(VALID_MD, '1', '   new-expr   ');
    expect(result).toContain('#1 new-expr');
  });

  test('英数混在 blockId（`RCTfilter` など）も差し替えできる', () => {
    const md = [
      '## PubMed/MEDLINE',
      '',
      '```',
      '#1 x',
      '#RCTfilter "randomized controlled trial"[pt]',
      '```',
      '',
    ].join('\n');
    const result = applyBlockImprovement(md, 'RCTfilter', 'updated');
    expect(result).toContain('#RCTfilter updated');
  });

  test('見つからない blockId は例外', () => {
    expect(() => applyBlockImprovement(VALID_MD, 'ZZ', 'x')).toThrow(/#ZZ/);
  });

  test('空文字への差し替えは例外', () => {
    expect(() => applyBlockImprovement(VALID_MD, '1', '   ')).toThrow(/#1/);
  });
});

describe('applyBlockImprovement - 参照整合性ガード（issue #88）', () => {
  test('掛け合わせ行から参照を失う差し替えは拒否される', () => {
    // #3 は "#1 AND #2"（掛け合わせ行）。参照を含まない式に差し替えようとすると拒否する。
    expect(() => applyBlockImprovement(VALID_MD, '3', 'asthma[tiab]')).toThrow(
      /#3 は他のブロックを掛け合わせる行です（#1, #2 を参照）/
    );
  });

  test('概念ブロックへ他ブロック参照を混入させる差し替えは拒否される', () => {
    // #1 は参照を持たない概念ブロック。#2 への参照を持ち込もうとすると拒否する。
    expect(() => applyBlockImprovement(VALID_MD, '1', '#2 AND extra[tiab]')).toThrow(
      /#1 に他のブロックへの参照（#2）を含めることはできません/
    );
  });

  test('掛け合わせ行同士の構造編集（参照→参照）は許可される', () => {
    // #1 AND #2 → #1 OR #2 のような構造の書き換えは、参照が失われないので通す。
    const result = applyBlockImprovement(VALID_MD, '3', '#1 OR #2');
    expect(result).toContain('#3 #1 OR #2');
  });

  test('パース不能な formula_md ではガードをスキップして従来どおり置換する', () => {
    const brokenMd = '#1 foo\n#2 #1\n';
    const result = applyBlockImprovement(brokenMd, '1', '#2 contaminated[tiab]');
    expect(result).toContain('#1 #2 contaminated[tiab]');
  });
});

test.each([
  { name: 'AI なし', parent: null, first: null, proposal: false, models: null, last: null },
  { name: '元の版のみ', parent: 'a', first: '2026-12-10', proposal: false, models: 'a', last: '2026-12-10' },
  { name: '改善案のみ', parent: null, first: null, proposal: true, models: 'b', last: '2026-12-13' },
  { name: '旧版と改善案', parent: 'a', first: null, proposal: true, models: 'a;b', last: '2026-12-13' },
  { name: '元の版と改善案', parent: 'a', first: '2026-12-10', proposal: true, models: 'a;b', last: '2026-12-13' },
])('手編集の利用期間を保存する（$name）', async ({ parent, first, proposal, models, last }) => {
  const store = createStore(makeState({ currentFormulaCreatedBy: parent ? 'ai_draft' : 'user_edit',
    currentFormulaModel: parent, currentFormulaAiFirstUsedOn: first,
    currentFormulaAiLastUsedOn: first, formulaEditDraft: proposal ? {
      formulaVersionId: 'parent-v', markdown: VALID_MD, modelsUsed: ['b'],
      aiFirstUsedOn: '2026-12-12', aiLastUsedOn: '2026-12-13',
    } : null }));
  const fetch = jest.fn().mockResolvedValue(jsonResponse({}));
  await saveEditedFormula({ formulaMd: VALID_MD, note: '' }, { store, google: { fetch, getAccessToken: async () => 't' } });
  const start = first ?? (proposal && !parent ? '2026-12-12' : null);
  expect(getAppendBody(fetch).values[0]!.slice(-3)).toEqual([models ?? '', start ?? '', last ?? '']);
  expect(store.getState()).toMatchObject({ currentFormulaModelsUsed: models,
    currentFormulaAiFirstUsedOn: start, currentFormulaAiLastUsedOn: last });
});

test.each([
  { createdBy: 'ai_draft', appVersion: '1.0', first: '' },
  { createdBy: 'auto_optimize', appVersion: null, first: '' },
  { createdBy: 'auto_optimize', appVersion: '1.0', first: '2026-12-12' },
] as const)('モデル記録のない $createdBy（アプリ版 $appVersion）からの手編集', async ({ createdBy, appVersion, first }) => {
  for (const proposal of [false, true]) {
    const store = createStore(makeState({ currentFormulaCreatedBy: createdBy, currentFormulaAppVersion: appVersion,
      formulaEditDraft: proposal ? { formulaVersionId: 'parent-v', markdown: VALID_MD, modelsUsed: ['edit'],
        aiFirstUsedOn: '2026-12-12', aiLastUsedOn: '2026-12-13' } : null }));
    const google = emptySeedsGoogle();
    await saveEditedFormula({ formulaMd: VALID_MD, note: '' }, { store, google });
    const row = getAppendBody(google.fetch).values[0]!;
    expect(row[SHEET_HEADERS.FormulaVersions.indexOf('model')]).toBe('');
    expect(row.slice(-3)).toEqual(proposal ? ['edit', first, '2026-12-13'] : ['', '', '']);
  }
});

test.each([true, false])('調整結果の編集では初期式を含む履歴と採用した提案を使う（履歴あり=%s）', async (known) => {
  const store = createStore(makeState({ currentFormulaModel: 'other',
    currentFormulaAiFirstUsedOn: '2026-12-01', currentFormulaAiLastUsedOn: '2026-12-02',
    formulaEditDraft: { formulaVersionId: 'parent-v', markdown: VALID_MD, modelsUsed: ['edit'],
      aiFirstUsedOn: '2026-12-13', aiLastUsedOn: '2026-12-13',
      optimizationOrigin: { projectId: 'p', runId: 'run', model: 'opt',
        aiUsage: known ? { models: ['base', 'opt'], firstUsedOn: '2026-12-10', lastUsedOn: '2026-12-12' } : undefined },
    } }));
  const google = emptySeedsGoogle();
  await saveEditedFormula({ formulaMd: VALID_MD, note: '' }, { store, google });
  expect(getAppendBody(google.fetch).values[0]!.slice(-3)).toEqual(known
    ? ['base;opt;edit', '2026-12-10', '2026-12-13']
    : ['other;opt;edit', '', '2026-12-13']);
});
