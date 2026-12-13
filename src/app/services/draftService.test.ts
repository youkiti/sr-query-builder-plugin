import * as extensionVersion from '@/utils/extensionVersion';
import { SHEET_HEADERS } from '@/domain/sheetsSchema';
import type { ChatMessage, ChatResponse, LLMProvider } from '@/lib/llm';
import { createStore, type AppState } from '../store';
import { generateDraft, generateDraftFormula, type DraftProgress } from './draftService';

function jsonResponse(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as Response;
}

function makeState(): AppState {
  return {
    route: 'draft',
    project: { projectId: 'p', spreadsheetId: 'SHEET-1', driveFolderId: 'D', title: 'T' },
    cumulativeCostUsd: null,
    blocksDraft: {
      blocks: [
        { blockLabel: 'Population', description: '対象', aiGenerated: true, note: '' },
        { blockLabel: 'Intervention', description: '介入', aiGenerated: true, note: '' },
      ],
      combinationExpression: '#1 AND #2',
    },
    protocolDraftPersisted: false,
    protocolDraft: {
      frameworkType: 'pico',
      researchQuestion: 'RQ',
      inclusionCriteria: 'inc',
      exclusionCriteria: 'exc',
      studyDesign: 'RCT',
      sourceType: 'manual',
      sourceFilename: null,
      rawTextRef: null,
      rawTextPreview: 'p',
      rawTextInline: '本文',
    },
    currentProtocolVersion: 3,
    currentFormulaVersionId: null,
    currentFormulaMarkdown: null,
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
  };
}

function skillProviderFor(purpose: string): LLMProvider {
  return {
    providerId: 'gemini',
    model: 'test',
    chat: async (_messages: readonly ChatMessage[]): Promise<ChatResponse> => {
      const text =
        purpose === 'draft_block'
          ? JSON.stringify({
              concept_summary: 'concept',
              mesh_requirements: ['req'],
              freeword_requirements: ['fw req'],
              rationale: 'memo',
            })
          : purpose === 'suggest_mesh'
            ? JSON.stringify({
                suggestions: [
                  {
                    descriptor: 'Desc',
                    tag_syntax: '"Desc"[Mesh]',
                    rationale: 'ok',
                  },
                ],
              })
            : JSON.stringify({
                freewords: [{ query: 'term[tiab]', rationale: 'ok' }],
              });
      return { text, tokensIn: null, tokensOut: null, raw: {} };
    },
  };
}

function setupDeps(extra: { onProgress?: (p: DraftProgress) => void } = {}): {
  store: ReturnType<typeof createStore>;
  fetchMock: jest.Mock;
  purposes: string[];
  deps: Parameters<typeof generateDraft>[0];
} {
  const store = createStore(makeState());
  const fetchMock = jest.fn().mockResolvedValue(jsonResponse({}));
  const purposes: string[] = [];
  const deps: Parameters<typeof generateDraft>[0] = {
    google: {
      fetch: fetchMock as unknown as typeof fetch,
      getAccessToken: jest.fn().mockResolvedValue('t'),
    },
    store,
    eutils: {
      fetch: fetchMock as unknown as typeof fetch,
      tool: 'test',
      email: 'test@example.com',
    },
    llmFactory: {
      model: 'gemini-test',
      forPurpose: (purpose) => {
        purposes.push(purpose);
        return skillProviderFor(purpose);
      },
    },
    newUuid: () => 'new-version-id',
    now: () => '2026-04-19T00:00:00.000Z',
    ...(extra.onProgress ? { onProgress: extra.onProgress } : {}),
  };
  return { store, fetchMock, purposes, deps };
}

describe('generateDraft', () => {
  test('各ブロックに対して 3 skill（block/mesh/freeword）を順に呼び、FormulaVersions に追記', async () => {
    const progress: DraftProgress[] = [];
    const { store, fetchMock, purposes, deps } = setupDeps({
      onProgress: (p) => progress.push(p),
    });
    const result = await generateDraft(deps);

    expect(result.versionId).toBe('new-version-id');
    expect(result.markdown).toContain('## PubMed/MEDLINE');
    expect(result.blockSkeletons).toHaveLength(2);
    expect(result.meshSuggestions).toHaveLength(2);
    expect(result.freewordSuggestions).toHaveLength(2);
    // filter-designer は決定論的（LLM 不要）
    expect(result.filter.filters[0]?.blockId).toBe('RCTfilter');

    // 2 ブロック × 3 skill = 6 回の LLM 呼び出し
    expect(purposes).toEqual([
      'draft_block',
      'suggest_mesh',
      'expand_freeword',
      'draft_block',
      'suggest_mesh',
      'expand_freeword',
    ]);

    // FormulaVersions タブへの append が発火した
    const appendCall = fetchMock.mock.calls.find((c) =>
      (c[0] as string).includes('FormulaVersions') && (c[0] as string).includes(':append')
    );
    expect(appendCall).toBeTruthy();
    const body = JSON.parse((appendCall![1] as RequestInit).body as string) as {
      values: (string | number | boolean | null)[][];
    };
    const row = body.values[0]!;
    const map: Record<string, unknown> = {};
    SHEET_HEADERS.FormulaVersions.forEach((k, i) => {
      map[k] = row[i];
    });
    expect(map['version_id']).toBe('new-version-id');
    expect(map['protocol_version']).toBe(3);
    expect(map['created_by']).toBe('ai_draft');
    // 生成に使ったモデル ID が model 列に記録される
    expect(map['model']).toBe('gemini-test');

    // store に currentFormulaVersionId / markdown / model / createdBy が入る
    expect(store.getState().currentFormulaVersionId).toBe('new-version-id');
    expect(store.getState().currentFormulaMarkdown).toContain('## PubMed/MEDLINE');
    expect(store.getState().currentFormulaModel).toBe('gemini-test');
    // 生成完了時は常に 'ai_draft'（issue #40: 手編集版の破棄確認を draftView が
    // この値で判定するため）
    expect(store.getState().currentFormulaCreatedBy).toBe('ai_draft');

    // onProgress の呼び出し順（step 列挙）
    const steps = progress.map((p) => p.step);
    expect(steps[0]).toBe('block-designer');
    expect(steps[steps.length - 1]).toBe('done');
    expect(steps).toContain('assemble');
    expect(steps).toContain('save');
  });

  test('currentProtocolVersion が未設定なら 0 で保存する', async () => {
    const { store, fetchMock, deps } = setupDeps();
    store.setState((s) => ({ ...s, currentProtocolVersion: null }));
    await generateDraft(deps);
    const appendCall = fetchMock.mock.calls.find((c) =>
      (c[0] as string).includes('FormulaVersions') && (c[0] as string).includes(':append')
    );
    const body = JSON.parse((appendCall![1] as RequestInit).body as string) as {
      values: (string | number | boolean | null)[][];
    };
    const protocolVersionIdx = SHEET_HEADERS.FormulaVersions.indexOf('protocol_version');
    expect(body.values[0]![protocolVersionIdx]).toBe(0);
  });

  test('protocol.rawTextRef があればそれを snapshot_ref に使う', async () => {
    const { store, fetchMock, deps } = setupDeps();
    store.setState((s) => ({
      ...s,
      protocolDraft: { ...s.protocolDraft!, rawTextRef: 'https://drive/snap', rawTextInline: null },
    }));
    await generateDraft(deps);
    const body = JSON.parse(
      (fetchMock.mock.calls.find((c) =>
        (c[0] as string).includes('FormulaVersions') && (c[0] as string).includes(':append')
      )![1] as RequestInit).body as string
    ) as { values: (string | number | boolean | null)[][] };
    const idx = SHEET_HEADERS.FormulaVersions.indexOf('protocol_snapshot_ref');
    expect(body.values[0]![idx]).toBe('https://drive/snap');
  });

  test('rawTextRef / rawTextInline がどちらも null なら snapshot_ref は空文字', async () => {
    const { store, fetchMock, deps } = setupDeps();
    store.setState((s) => ({
      ...s,
      protocolDraft: { ...s.protocolDraft!, rawTextRef: null, rawTextInline: null },
    }));
    await generateDraft(deps);
    const body = JSON.parse(
      (fetchMock.mock.calls.find((c) =>
        (c[0] as string).includes('FormulaVersions') && (c[0] as string).includes(':append')
      )![1] as RequestInit).body as string
    ) as { values: (string | number | boolean | null)[][] };
    const idx = SHEET_HEADERS.FormulaVersions.indexOf('protocol_snapshot_ref');
    expect(body.values[0]![idx]).toBe('');
  });

  test('parent_version_id は store の currentFormulaVersionId から引き継ぐ', async () => {
    const { store, fetchMock, deps } = setupDeps();
    store.setState((s) => ({ ...s, currentFormulaVersionId: 'prev-v' }));
    await generateDraft(deps);
    const body = JSON.parse(
      (fetchMock.mock.calls.find((c) =>
        (c[0] as string).includes('FormulaVersions') && (c[0] as string).includes(':append')
      )![1] as RequestInit).body as string
    ) as { values: (string | number | boolean | null)[][] };
    const idx = SHEET_HEADERS.FormulaVersions.indexOf('parent_version_id');
    expect(body.values[0]![idx]).toBe('prev-v');
  });

  test('プロジェクト未選択ならエラー', async () => {
    const { store, deps } = setupDeps();
    store.setState((s) => ({ ...s, project: null }));
    await expect(generateDraft(deps)).rejects.toThrow(/プロジェクト/);
  });

  test('protocolDraft 未設定ならエラー', async () => {
    const { store, deps } = setupDeps();
    store.setState((s) => ({ ...s, protocolDraft: null }));
    await expect(generateDraft(deps)).rejects.toThrow(/protocolDraft/);
  });

  test('blocksDraft 未設定ならエラー', async () => {
    const { store, deps } = setupDeps();
    store.setState((s) => ({ ...s, blocksDraft: null }));
    await expect(generateDraft(deps)).rejects.toThrow(/blocksDraft/);
  });

  test('blocks 空ならエラー', async () => {
    const { store, deps } = setupDeps();
    store.setState((s) => ({
      ...s,
      blocksDraft: { blocks: [], combinationExpression: '' },
    }));
    await expect(generateDraft(deps)).rejects.toThrow(/blocksDraft/);
  });

  test('seed あり → 各 skill に seed のタイトル・抄録・MeSH が渡る（§4.4）', async () => {
    // SeedPapers に適格 seed 1 件、efetch でその論文の MeSH/抄録を返すように fetch を分岐する
    const seedRow = [
      '111', 'Seed title', '2020', 'initial', 'pmid_direct', '',
      'true', '', '', '', '', '', '',
    ];
    const efetchXml =
      '<PubmedArticleSet><PubmedArticle><MedlineCitation><PMID>111</PMID>' +
      '<Article><ArticleTitle>Thrombolysis for acute stroke</ArticleTitle>' +
      '<Abstract><AbstractText>We studied alteplase in ischemic stroke.</AbstractText></Abstract></Article>' +
      '<MeshHeadingList>' +
      '<MeshHeading><DescriptorName MajorTopicYN="Y">Stroke</DescriptorName>' +
      '<QualifierName>drug therapy</QualifierName></MeshHeading>' +
      '<MeshHeading><DescriptorName>Thrombolytic Therapy</DescriptorName></MeshHeading>' +
      '<MeshHeading><DescriptorName>Humans</DescriptorName></MeshHeading>' +
      '</MeshHeadingList></MedlineCitation></PubmedArticle></PubmedArticleSet>';
    const fetchMock = jest.fn((input: string) => {
      const url = String(input);
      if (url.includes('/values/SeedPapers')) {
        return Promise.resolve(jsonResponse({ values: [SHEET_HEADERS.SeedPapers, seedRow] }));
      }
      if (url.includes('efetch.fcgi')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({}),
          text: async () => efetchXml,
        } as Response);
      }
      return Promise.resolve(jsonResponse({}));
    });
    const prompts: Record<string, string[]> = {};
    const store = createStore(makeState());
    const deps: Parameters<typeof generateDraft>[0] = {
      google: {
        fetch: fetchMock as unknown as typeof fetch,
        getAccessToken: jest.fn().mockResolvedValue('t'),
      },
      store,
      eutils: { fetch: fetchMock as unknown as typeof fetch, tool: 'test' },
      llmFactory: {
        model: 'gemini-test',
        forPurpose: (purpose) => {
          const base = skillProviderFor(purpose);
          return {
            ...base,
            chat: async (messages) => {
              (prompts[purpose] ??= []).push(messages.map((m) => m.content).join('\n'));
              return base.chat(messages);
            },
          };
        },
      },
      newUuid: () => 'v',
      now: () => '2026-04-19T00:00:00.000Z',
    };
    await generateDraft(deps);
    // block-designer プロンプトに seed タイトルが含まれる
    expect(prompts['draft_block']![0]).toContain('- Thrombolysis for acute stroke');
    // suggest_mesh プロンプトにカバレッジ付き MeSH が含まれ、チェックタグは分離される
    expect(prompts['suggest_mesh']![0]).toContain('Stroke* (1/1)');
    expect(prompts['suggest_mesh']![0]).toContain('drug therapy');
    expect(prompts['suggest_mesh']![0]).toContain('チェックタグ');
    expect(prompts['suggest_mesh']![0]).not.toContain('(seed 論文の MeSH なし)');
    // freeword-designer プロンプトに seed の抄録が含まれる
    expect(prompts['expand_freeword']![0]).toContain('We studied alteplase in ischemic stroke.');
  });

  test('seed なし → suggestMesh に空配列が渡る（プロンプトは「MeSH なし」）', async () => {
    const meshPrompts: string[] = [];
    const { store, deps } = setupDeps();
    deps.llmFactory = {
      model: 'gemini-test',
      forPurpose: (purpose) => {
        const base = skillProviderFor(purpose);
        if (purpose !== 'suggest_mesh') return base;
        return {
          ...base,
          chat: async (messages) => {
            meshPrompts.push(messages.map((m) => m.content).join('\n'));
            return base.chat(messages);
          },
        };
      },
    };
    await generateDraft(deps);
    expect(store.getState().currentFormulaVersionId).toBe('new-version-id');
    expect(meshPrompts[0]).toContain('(seed 論文の MeSH なし)');
  });

  test('countBlockHits 注入時はブロックごとにヒット数を計測し blockHits を返す', async () => {
    const { deps } = setupDeps();
    const counted: string[] = [];
    const onCounted: string[] = [];
    const result = await generateDraft({
      ...deps,
      countBlockHits: async (expression) => {
        counted.push(expression);
        return 42;
      },
      onBlockCounted: (hit) => onCounted.push(`${hit.blockId}:${hit.hitCount}`),
    });
    // 2 ブロックそれぞれで計測（葉式がそのまま渡る）
    expect(counted).toHaveLength(2);
    expect(counted[0]).toContain('[Mesh]');
    expect(result.blockHits).toHaveLength(2);
    expect(result.blockHits[0]).toMatchObject({ blockId: '1', hitCount: 42, error: null });
    expect(result.blockHits[1]).toMatchObject({ blockId: '2', blockLabel: 'Intervention' });
    expect(onCounted).toEqual(['1:42', '2:42']);
  });

  test('countBlockHits が投げてもブロックは error 付きで継続し、生成は完了する', async () => {
    const { store, deps } = setupDeps();
    const result = await generateDraft({
      ...deps,
      countBlockHits: async () => {
        throw new Error('esearch failed');
      },
    });
    expect(result.blockHits).toHaveLength(2);
    expect(result.blockHits[0]?.hitCount).toBeNull();
    expect(result.blockHits[0]?.error).toContain('esearch failed');
    // 計測が失敗しても式の生成・保存は通る
    expect(store.getState().currentFormulaVersionId).toBe('new-version-id');
  });

  test('countBlockHits 未注入なら計測せず blockHits は空（line-hits step も出ない）', async () => {
    const progress: DraftProgress[] = [];
    const { deps } = setupDeps({ onProgress: (p) => progress.push(p) });
    const result = await generateDraft(deps);
    expect(result.blockHits).toHaveLength(0);
    expect(progress.map((p) => p.step)).not.toContain('line-hits');
  });

  test('newUuid / now を省略しても動く', async () => {
    const { store, deps } = setupDeps();
    const overridden = { ...deps };
    delete (overridden as { newUuid?: unknown }).newUuid;
    delete (overridden as { now?: unknown }).now;
    await generateDraft(overridden);
    expect(store.getState().currentFormulaVersionId).toBeDefined();
  });
});


describe('generateDraftFormula', () => {
  const seedContext = { titles: [], samples: [], meshSummary: { seedCount: 0, concepts: [], checkTags: [] } };

  test.each<{
    descriptor: string;
    heading: string;
    resolution: import('@/lib/ncbi/mesh').MeshResolution;
    expected: string[];
    replaced?: boolean;
  }>([
    { descriptor: 'Aorta/surgery', heading: 'Aorta', resolution: { status: 'resolved', headings: ['Aorta'] }, expected: ['Aorta/surgery'] },
    { descriptor: 'Heart Attack/therapy', heading: 'Heart Attack', resolution: { status: 'resolved', headings: ['Myocardial Infarction'] }, expected: ['Myocardial Infarction/therapy'], replaced: true },
    { descriptor: 'Tobacco/adverse effects', heading: 'Tobacco', resolution: { status: 'resolved', headings: ['Tobacco Products', 'Nicotiana'] }, expected: ['Tobacco Products/adverse effects', 'Nicotiana/adverse effects'], replaced: true },
    { descriptor: 'Missing/surgery', heading: 'Missing', resolution: { status: 'missing' }, expected: [] },
    { descriptor: 'Aorta/surgery', heading: 'Aorta', resolution: { status: 'unknown' }, expected: ['Aorta/surgery'] },
    { descriptor: 'Aorta / surgery', heading: 'Aorta', resolution: { status: 'resolved', headings: ['Aorta'] }, expected: ['Aorta/surgery'] },
    { descriptor: 'aorta/surgery', heading: 'aorta', resolution: { status: 'resolved', headings: ['Aorta'] }, expected: ['Aorta/surgery'] },
    { descriptor: '/surgery', heading: '/surgery', resolution: { status: 'missing' }, expected: [] },
    { descriptor: 'Aorta/', heading: 'Aorta/', resolution: { status: 'missing' }, expected: [] },
    { descriptor: ' / surgery', heading: '/ surgery', resolution: { status: 'missing' }, expected: [] },
    { descriptor: 'Aorta/ ', heading: 'Aorta/', resolution: { status: 'missing' }, expected: [] },
    { descriptor: 'Aorta/surgery/other', heading: 'Aorta', resolution: { status: 'resolved', headings: ['Aorta'] }, expected: ['Aorta/surgery/other'] },
    { descriptor: 'Tobacco/adverse effects', heading: 'Tobacco', resolution: { status: 'resolved', headings: ['Tobacco', 'Nicotiana'] }, expected: ['Tobacco/adverse effects', 'Nicotiana/adverse effects'], replaced: true },
  ])('サブヘッディング付き候補 $descriptor の辞書結果 $resolution.status を反映する', async ({ descriptor, heading, resolution, expected, replaced }) => {
    const { deps, store } = setupDeps();
    deps.llmFactory.forPurpose = (purpose) => {
      const provider = skillProviderFor(purpose);
      if (purpose === 'suggest_mesh') provider.chat = async () => ({ text: JSON.stringify({ suggestions: [
        { descriptor, tag_syntax: `${descriptor}[Mesh]`, rationale: '理由' },
      ] }), tokensIn: null, tokensOut: null, raw: {} });
      return provider;
    };
    deps.resolveMeshDescriptors = jest.fn().mockResolvedValue(new Map([[heading, resolution]]));
    const state = store.getState();
    const result = await generateDraftFormula({ protocol: state.protocolDraft!, blocks: state.blocksDraft!, seedContext }, deps);
    expect(deps.resolveMeshDescriptors).toHaveBeenCalledTimes(2);
    expect(deps.resolveMeshDescriptors).toHaveBeenNthCalledWith(1, [heading]);
    expect(deps.resolveMeshDescriptors).toHaveBeenNthCalledWith(2, [heading]);
    expect(result.meshSuggestions).toEqual([0, 1].map(() => expected.map((value) => ({
      descriptor: value,
      tagSyntax: resolution.status === 'unknown' ? `${descriptor}[Mesh]` : `"${value}"[Mesh]`,
      rationale: '理由',
    }))));
    for (const value of expected) expect(result.markdown).toContain(`"${value}"[Mesh]`);
    if (resolution.status === 'missing') expect(result.markdown).not.toContain(descriptor.trim());
    const blockRefs = ['Population', 'Intervention'].map((blockLabel, blockIndex) => ({ blockIndex, blockId: String(blockIndex + 1), blockLabel }));
    expect(result.removedMeshHeadings).toEqual(resolution.status === 'missing'
      ? blockRefs.map((blockRef) => ({ ...blockRef, descriptor: descriptor.trim() })) : []);
    expect(result.replacedMeshHeadings).toEqual(replaced
      ? blockRefs.map((blockRef) => ({ ...blockRef, from: descriptor, to: expected })) : []);
  });

  test.each(['Mesh', 'Mesh:NoExp', 'Majr'])('サブヘッディング付きのタグ %s を保ち、見出しだけの候補も残して辞書照会は重複を除く', async (tag) => {
    const { deps, store } = setupDeps();
    deps.llmFactory.forPurpose = (purpose) => {
      const provider = skillProviderFor(purpose);
      if (purpose === 'suggest_mesh') provider.chat = async () => ({ text: JSON.stringify({ suggestions:
        ['Aorta/surgery', 'Aorta', 'Aorta/surgery'].map((descriptor) => ({ descriptor, tag_syntax: `"${descriptor}"[${tag}]`, rationale: '理由' })),
      }), tokensIn: null, tokensOut: null, raw: {} });
      return provider;
    };
    deps.resolveMeshDescriptors = jest.fn().mockResolvedValue(new Map([
      ['Aorta', { status: 'resolved', headings: ['Aorta'] }],
    ]));
    const state = store.getState();
    const result = await generateDraftFormula({ protocol: state.protocolDraft!, blocks: state.blocksDraft!, seedContext }, deps);
    expect(deps.resolveMeshDescriptors).toHaveBeenCalledWith(['Aorta']);
    expect(result.meshSuggestions).toEqual([0, 1].map(() => ['Aorta/surgery', 'Aorta'].map((descriptor) => ({
      descriptor, tagSyntax: `"${descriptor}"[${tag}]`, rationale: '理由',
    }))));
    expect(result.markdown).toContain(`"Aorta/surgery"[${tag}]`);
    expect(result.markdown).toContain(`"Aorta"[${tag}]`);
    expect(result.removedMeshHeadings).toEqual([]);
    expect(result.replacedMeshHeadings).toEqual([]);
  });

  test('保存先・store を使わず生成し、版の採番も保存進捗の通知もしない', async () => {
    const progress: DraftProgress[] = [];
    const { deps, store, fetchMock } = setupDeps({ onProgress: (p) => progress.push(p) });
    const state = store.getState();
    const update = jest.spyOn(store, 'setState');
    const uuid = jest.fn();
    const result = await generateDraftFormula({ protocol: state.protocolDraft!, blocks: state.blocksDraft!, seedContext }, {
      ...deps, ...{ newUuid: uuid },
    });
    expect(result.markdown).toContain('## PubMed/MEDLINE');
    expect(result).not.toHaveProperty('versionId');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(uuid).not.toHaveBeenCalled();
    expect(store.getState()).toBe(state);
    expect(progress.map((p) => p.step)).not.toContain('save');
    expect(progress.map((p) => p.step)).not.toContain('done');
  });

  test('空の承認ブロックは生成前に拒否する', async () => {
    const { deps, store, fetchMock } = setupDeps();
    await expect(generateDraftFormula({ protocol: store.getState().protocolDraft!, blocks: {
      blocks: [], combinationExpression: '',
    }, seedContext }, deps)).rejects.toThrow('ブロック承認');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

test.each(['generateDraftFormula', 'generateDraft'] as const)('%s が目安を全ブロックの設計だけに転送する', async (entry) => {
  const { deps, store } = setupDeps();
  const prompts: Record<string, string[]> = {};
  deps.llmFactory = { model: 'test', forPurpose: (purpose) => {
    const base = skillProviderFor(purpose);
    return { ...base, chat: async (messages) => {
      (prompts[purpose] ??= []).push(messages.find((m) => m.role === 'user')!.content);
      return base.chat(messages);
    } };
  } };
  if (entry === 'generateDraft') {
    await generateDraft(deps, { targetHits: 1234 });
  } else {
    const state = store.getState();
    await generateDraftFormula({ protocol: state.protocolDraft!, blocks: state.blocksDraft!, targetHits: 1234,
      seedContext: { titles: [], samples: [], meshSummary: { seedCount: 0, concepts: [], checkTags: [] } } }, deps);
  }
  expect(prompts.draft_block).toHaveLength(2);
  for (const prompt of prompts.draft_block!) expect(prompt).toContain('目安であって上限ではない）: 1234');
  for (const purpose of ['suggest_mesh', 'expand_freeword']) {
    expect(prompts[purpose]).toHaveLength(2);
    for (const prompt of prompts[purpose]!) expect(prompt).not.toContain('1234');
  }
});


test('辞書の missing だけを外し、後続設計・式・版の記録に反映する', async () => {
  const { deps, fetchMock } = setupDeps();
  const missing = 'Diabetic Retinopathy, Proliferative';
  const freewordChat = jest.fn().mockResolvedValue({ text: JSON.stringify({ freewords: [{ query: 'term[tiab]', rationale: '' }] }), tokensIn: null, tokensOut: null, raw: {} });
  deps.llmFactory.forPurpose = (purpose) => {
    const provider = skillProviderFor(purpose);
    if (purpose === 'suggest_mesh') provider.chat = async () => ({ text: JSON.stringify({ suggestions:
      [missing, 'Neoplasms', 'Unknown'].map((descriptor) => ({ descriptor, tag_syntax: `${descriptor}[Mesh]`, rationale: '' })) }),
      tokensIn: null, tokensOut: null, raw: {} });
    if (purpose === 'expand_freeword') provider.chat = freewordChat;
    return provider;
  };
  deps.resolveMeshDescriptors = jest.fn().mockResolvedValue(new Map<string, import('@/lib/ncbi/mesh').MeshResolution>([[missing, { status: 'missing' }], ['Neoplasms', { status: 'resolved', headings: ['Neoplasms'] }], ['Unknown', { status: 'unknown' }]]));
  const result = await generateDraft(deps);
  expect(deps.resolveMeshDescriptors).toHaveBeenCalledWith([missing, 'Neoplasms', 'Unknown']);
  expect(result.meshSuggestions.map((items) => items.map((item) => item.descriptor))).toEqual([
    ['Neoplasms', 'Unknown'], ['Neoplasms', 'Unknown'],
  ]);
  expect(result.removedMeshHeadings).toEqual([
    { blockIndex: 0, blockId: '1', blockLabel: 'Population', descriptor: missing },
    { blockIndex: 1, blockId: '2', blockLabel: 'Intervention', descriptor: missing },
  ]);
  expect(result.markdown).not.toContain(missing);
  expect(result.markdown).toContain('"Unknown"[Mesh]');
  expect(result.markdown).toContain('"Neoplasms"[Mesh]');
  const messages = JSON.stringify(freewordChat.mock.calls);
  expect(messages).not.toContain(missing);
  expect(messages).toContain('Neoplasms');
  expect(messages).toContain('Unknown');
  const append = fetchMock.mock.calls.find((call) => String(call[0]).includes('FormulaVersions') && String(call[0]).includes(':append'))!;
  const row = JSON.parse(append[1].body as string).values[0] as string[];
  expect(row[SHEET_HEADERS.FormulaVersions.indexOf('note')]).toBe(`MeSH 辞書に無い見出しを外しました: #1 ${missing}、#2 ${missing}`);
});

test('辞書確認の注入なしでは全候補を引用符付きで残す', async () => {
  const { deps, fetchMock } = setupDeps();
  const result = await generateDraft(deps);
  expect(result.removedMeshHeadings).toEqual([]);
  expect(result.replacedMeshHeadings).toEqual([]);
  expect(result.meshSuggestions.flat().map((item) => item.descriptor)).toEqual(['Desc', 'Desc']);
  expect(result.markdown).toContain('"Desc"[Mesh]');
  const append = fetchMock.mock.calls.find((call) => String(call[0]).includes('FormulaVersions') && String(call[0]).includes(':append'))!;
  const row = JSON.parse(append[1].body as string).values[0] as string[];
  expect(row[SHEET_HEADERS.FormulaVersions.indexOf('note')]).toBe('');
});


test('正式名への展開と重複除去を後続設計・式・版へ反映し、タグ指定と理由を保つ', async () => {
  const { deps, fetchMock } = setupDeps();
  const freewordChat = jest.fn().mockResolvedValue({ text: JSON.stringify({ freewords: [{ query: 'term[tiab]', rationale: '' }] }), tokensIn: null, tokensOut: null, raw: {} });
  deps.llmFactory.forPurpose = (purpose) => {
    const provider = skillProviderFor(purpose);
    if (purpose === 'suggest_mesh') provider.chat = async () => ({ text: JSON.stringify({ suggestions: [
      { descriptor: 'Heart Attack', tag_syntax: 'Heart Attack[Mesh:NoExp]', rationale: '理由' },
      { descriptor: 'Tobacco', tag_syntax: 'Tobacco[Majr]', rationale: '理由' },
      { descriptor: 'myocardial infarction', tag_syntax: 'myocardial infarction[Mesh]', rationale: '' },
      { descriptor: 'neoplasms', tag_syntax: 'neoplasms[Mesh]', rationale: '' },
      { descriptor: 'Missing', tag_syntax: 'Missing[Mesh]', rationale: '' },
    ] }), tokensIn: null, tokensOut: null, raw: {} });
    if (purpose === 'expand_freeword') provider.chat = freewordChat;
    return provider;
  };
  deps.resolveMeshDescriptors = async () => new Map<string, import('@/lib/ncbi/mesh').MeshResolution>([
    ['Heart Attack', { status: 'resolved', headings: ['Myocardial Infarction'] }],
    ['Tobacco', { status: 'resolved', headings: ['Tobacco Products', 'Nicotiana'] }],
    ['myocardial infarction', { status: 'resolved', headings: ['Myocardial Infarction'] }],
    ['neoplasms', { status: 'resolved', headings: ['Neoplasms'] }],
    ['Missing', { status: 'missing' }],
  ]);
  const result = await generateDraft(deps);
  expect(result.meshSuggestions[0]).toEqual([
    { descriptor: 'Myocardial Infarction', tagSyntax: '"Myocardial Infarction"[Mesh:NoExp]', rationale: '理由' },
    { descriptor: 'Tobacco Products', tagSyntax: '"Tobacco Products"[Majr]', rationale: '理由' },
    { descriptor: 'Nicotiana', tagSyntax: '"Nicotiana"[Majr]', rationale: '理由' },
    { descriptor: 'Myocardial Infarction', tagSyntax: '"Myocardial Infarction"[Mesh]', rationale: '' },
    { descriptor: 'Neoplasms', tagSyntax: '"Neoplasms"[Mesh]', rationale: '' },
  ]);
  expect(result.replacedMeshHeadings).toEqual(['Population', 'Intervention'].flatMap((blockLabel, blockIndex) => [
    { blockIndex, blockId: String(blockIndex + 1), blockLabel, from: 'Heart Attack', to: ['Myocardial Infarction'] },
    { blockIndex, blockId: String(blockIndex + 1), blockLabel, from: 'Tobacco', to: ['Tobacco Products', 'Nicotiana'] },
  ]));
  const prompts = JSON.stringify(freewordChat.mock.calls);
  for (const heading of ['Myocardial Infarction', 'Tobacco Products', 'Nicotiana', 'Neoplasms']) {
    expect(prompts).toContain(heading);
    expect(result.markdown).toContain(`"${heading}"[`);
  }
  expect(prompts).not.toContain('Heart Attack');
  expect(result.markdown).not.toContain('Heart Attack');
  expect(result.markdown).toContain('"Myocardial Infarction"[Mesh:NoExp]');
  expect(result.markdown).toContain('"Myocardial Infarction"[Mesh]');
  const append = fetchMock.mock.calls.find((call) => String(call[0]).includes('FormulaVersions') && String(call[0]).includes(':append'))!;
  const row = JSON.parse(append[1].body as string).values[0] as string[];
  expect(row[SHEET_HEADERS.FormulaVersions.indexOf('note')]).toBe('MeSH 辞書に無い見出しを外しました: #1 Missing、#2 Missing／MeSH の同義語を正式な見出しに置き換えました: #1 Heart Attack → Myocardial Infarction、#1 Tobacco → Tobacco Products、Nicotiana、#2 Heart Attack → Myocardial Infarction、#2 Tobacco → Tobacco Products、Nicotiana');
});

test.each(['Mesh', 'Mesh:NoExp', 'Majr'])('正式名とタグ %s が同じ候補は大文字小文字を無視してブロックごとに最初の候補だけ残す', async (tag) => {
  const { deps } = setupDeps();
  deps.llmFactory.forPurpose = (purpose) => {
    const provider = skillProviderFor(purpose);
    if (purpose === 'suggest_mesh') provider.chat = async () => ({ text: JSON.stringify({ suggestions: [
      { descriptor: 'Heart Attack', tag_syntax: `Heart Attack[${tag}]`, rationale: '最初の理由' },
      { descriptor: 'Myocardial Infarction', tag_syntax: `Myocardial Infarction[${tag.toLowerCase()}]`, rationale: '後の理由' },
    ] }), tokensIn: null, tokensOut: null, raw: {} });
    return provider;
  };
  deps.resolveMeshDescriptors = async () => new Map<string, import('@/lib/ncbi/mesh').MeshResolution>([
    ['Heart Attack', { status: 'resolved', headings: ['Myocardial Infarction'] }],
    ['Myocardial Infarction', { status: 'resolved', headings: ['myocardial infarction'] }],
  ]);
  const result = await generateDraft(deps);
  expect(result.meshSuggestions).toEqual([0, 1].map(() => [
    { descriptor: 'Myocardial Infarction', tagSyntax: `"Myocardial Infarction"[${tag}]`, rationale: '最初の理由' },
  ]));
});

test.each([
  ['observational', ['RCTfilter'], true, false],
  ['RCT', [], false, false],
  ['RCT / observational', undefined, false, true],
  ['RCT / observational', [], false, false],
  ['RCT', undefined, true, false],
] as const)('生成は研究デザイン %s と選択 %j に従う', async (studyDesign, selected, rct, notice) => {
  const { deps, store } = setupDeps();
  const state = store.getState();
  const result = await generateDraftFormula({
    protocol: { ...state.protocolDraft!, studyDesign },
    blocks: { ...state.blocksDraft!, selectedFilterIds: selected ? [...selected] : undefined },
    seedContext: { titles: [], samples: [], meshSummary: { seedCount: 0, concepts: [], checkTags: [] } },
  }, deps);
  expect(result.filter.filters.some((f) => f.blockId === 'RCTfilter')).toBe(rct);
  expect(result.filter.filters.some((f) => f.blockId === 'DateFilter')).toBe(false);
  expect(result.filterNotice !== null).toBe(notice);
  expect(result.parenthesizedTerms).toEqual([]);
});

test.each([true, false])('括弧補完を記録し保存する（複数語: %s）', async (multiple) => {
  const { deps, store, fetchMock } = setupDeps();
  store.setState((s) => ({ ...s, protocolDraft: { ...s.protocolDraft!, studyDesign: 'RCT / observational' } }));
  const term = '"NaCl"[tiab] AND "chitosan"[tiab]';
  deps.llmFactory.forPurpose = (purpose) => {
    if (purpose === 'draft_block' || (multiple && purpose === 'suggest_mesh')) return skillProviderFor(purpose);
    return { ...skillProviderFor(purpose), chat: async () => ({
      text: JSON.stringify(purpose === 'suggest_mesh' ? { suggestions: [] }
        : { freewords: [{ query: term, rationale: '' }, { query: ' ', rationale: '' }] }),
      tokensIn: null, tokensOut: null, raw: {},
    }) };
  };
  const count = jest.fn().mockResolvedValue(10);
  const result = await generateDraft({ ...deps, countBlockHits: count });
  expect(result.parenthesizedTerms).toEqual(multiple ? [
    { blockIndex: 0, blockId: '1', blockLabel: 'Population', term },
    { blockIndex: 1, blockId: '2', blockLabel: 'Intervention', term },
  ] : []);
  expect(count.mock.calls[0]![0]).toBe(multiple ? `("Desc"[Mesh] OR (${term}))` : term);
  const call = fetchMock.mock.calls.find((c) => String(c[0]).includes('FormulaVersions') && String(c[0]).includes(':append'))!;
  const body = JSON.parse((call[1] as RequestInit).body as string) as { values: string[][] };
  const note = body.values[0]![SHEET_HEADERS.FormulaVersions.indexOf('note')]!;
  expect(note).toContain(result.filterNotice);
  if (multiple) expect(note).toContain(`#1 Population: (${term})`);
  else expect(note).not.toContain('括弧で囲みました');
});

describe('道具による生成', () => {
  const content = '## PubMed/MEDLINE\n\n```\n#1 disease[tiab]\n#2 treatment[tiab]\n```';
  const reply = (name?: string, input: unknown = {}, text = '') => ({
    text, content: [], tokensIn: null, tokensOut: null, raw: {}, stopReason: null,
    toolCalls: name ? [{ id: 't', name, input }] : [],
  });
  function setup(replies = [reply('write_formula', { content }), reply('tool', { command: 'submit' }), reply(undefined, {}, '完了')]) {
    const base = setupDeps();
    const chatWithTools = jest.fn().mockImplementation(async () => replies.shift() ?? reply('tool', { command: 'check' }));
    const chat = jest.fn();
    const forPurpose = jest.fn(() => ({ providerId: 'anthropic' as const, model: 'claude-test', chat, chatWithTools }));
    const deps = { ...base.deps, llmFactory: { providerId: 'anthropic' as const, model: 'claude-test', forPurpose },
      countBlockHits: jest.fn().mockResolvedValue(42),
      resolveMeshDescriptors: jest.fn().mockResolvedValue(new Map([['Disease', { status: 'resolved', headings: ['Disease'] }]])),
      fetchMeshTreeNumbers: jest.fn().mockResolvedValue({ trees: new Map(), reasons: new Map() }),
      onProgress: jest.fn(),
    };
    const state = base.store.getState();
    const input = { protocol: state.protocolDraft!, blocks: { ...state.blocksDraft!, combinationExpression: ' #1 and #2 ', selectedFilterIds: ['RCTfilter'] },
      seedContext: { titles: ['使わないシード'], samples: [], meshSummary: { seedCount: 0, concepts: [], checkTags: [] } }, targetHits: 12345 };
    return { ...base, deps, input, chatWithTools, chat, forPurpose };
  }

  test.each([
    ['openrouter', 'qwen/qwen4-35b-a3b'], ['openai', 'gpt-6.3-astra'], ['openai', 'gpt-6.2-sol'],
  ] as const)('%s の %s は道具で初期式を作る', async (providerId, model) => {
    const s = setup();
    const forPurpose = jest.fn(() => ({ providerId, model, chat: s.chat, chatWithTools: s.chatWithTools }));
    const result = await generateDraftFormula(s.input, { ...s.deps, llmFactory: { providerId, model, forPurpose } });
    expect(forPurpose.mock.calls).toEqual([['draft_agent']]);
    expect(s.chatWithTools).toHaveBeenCalledTimes(3);
    expect(s.chat).not.toHaveBeenCalled();
    expect(result.markdown).toContain('disease[tiab]');
  });

  test('承認済みフィルタ・正規化した結合式を足し、道具ごとに通知する', async () => {
    const s = setup([reply('write_formula', { content }), ...['check', 'count', 'mesh', 'submit'].map((command) =>
      reply('tool', { command, argument: 'Disease' })), reply(undefined, {}, '完了')]);
    const result = await generateDraftFormula(s.input, s.deps);
    expect(s.forPurpose.mock.calls).toEqual([['draft_agent']]);
    expect(s.chat).not.toHaveBeenCalled();
    expect(result.formula.combinationExpression).toBe('#1 AND #2 AND #RCTfilter');
    expect(result.markdown).toContain('#RCTfilter ' + result.filter.filters[0]!.expression);
    expect(result.formula.blocks.map((b) => b.id)).toEqual(['1', '2', 'RCTfilter', '3']);
    expect(result.blockSkeletons).toEqual([0, 1].map(() => ({ conceptSummary: '', meshRequirements: [], freewordRequirements: [], rationale: '' })));
    expect(result.meshSuggestions).toEqual([[], []]);
    expect(result.freewordSuggestions).toEqual([[], []]);
    for (const key of ['parenthesizedTerms', 'removedMeshHeadings', 'replacedMeshHeadings', 'blockHits'] as const) expect(result[key]).toEqual([]);
    expect(s.deps.resolveMeshDescriptors).toHaveBeenCalledWith(['Disease']);
    expect(s.deps.fetchMeshTreeNumbers).toHaveBeenCalledWith(['Disease']);
    const progress = s.deps.onProgress.mock.calls.map(([p]) => p);
    expect(progress.map((p) => p.agent.lastCommand)).toEqual([null, 'write_formula', 'check', 'count', 'mesh', 'submit']);
    expect(progress[0]).toEqual({ step: 'agent', blockCount: 2, agent: { modelCalls: 0, measurements: 0, submissions: 0, maxMeasurements: 20, maxSubmissions: 4, lastCommand: null, lastExitCode: null } });
    expect(progress[5].agent).toMatchObject({ modelCalls: 5, measurements: 2, submissions: 1 });
    expect(JSON.stringify(s.chatWithTools.mock.calls[0])).not.toMatch(/使わないシード|12345/);
  });

  test('長い報告は status を残したまま note の 500 字以内に収める', async () => {
    const s = setup([reply('write_formula', { content }), reply('tool', { command: 'submit' }), reply(undefined, {}, '報告'.repeat(500))]);
    await generateDraft(s.deps);
    const call = s.fetchMock.mock.calls.find(([url]) => String(url).includes('FormulaVersions') && String(url).includes('append'))!;
    const note = JSON.parse(call[1].body).values[0][SHEET_HEADERS.FormulaVersions.indexOf('note')];
    expect(note).toHaveLength(500);
    expect(note).toMatch(/^agent_draft: status=completed;/);
  });

  test('提出後の呼び出し失敗の note を保存版へ残す', async () => {
    const s = setup();
    s.chatWithTools.mockResolvedValueOnce(reply('write_formula', { content }))
      .mockResolvedValueOnce(reply('tool', { command: 'submit' })).mockRejectedValueOnce(new Error('失敗'));
    await generateDraft(s.deps);
    const call = s.fetchMock.mock.calls.find(([url]) => String(url).includes('FormulaVersions') && String(url).includes('append'))!;
    expect(JSON.parse(call[1].body).values[0][SHEET_HEADERS.FormulaVersions.indexOf('note')])
      .toContain('agent_draft: status=completed; note=提出のあとのモデルの呼び出しに失敗しました');
  });

  test('上限に達しても受け付け済みの提出を返す', async () => {
    const s = setup([reply('write_formula', { content }), reply('tool', { command: 'submit' })]);
    expect((await generateDraftFormula(s.input, s.deps)).markdown).toContain('disease[tiab]');
    expect(s.chatWithTools).toHaveBeenCalledTimes(60);
  });

  test.each([false, true])('提出が無ければ回数を含む例外（上限到達: %s）', async (limit) => {
    const s = setup(limit ? [] : [reply(undefined, {}, '終了')]);
    await expect(generateDraftFormula(s.input, s.deps)).rejects.toThrow(`AI が検索式を提出できませんでした（モデルの呼び出し ${limit ? 60 : 1} 回、測定 0 回、提出の試行 0 回）`);
  });

  test.each(['通信失敗', '中断'])('例外をそのまま返す: %s', async (message) => {
    const s = setup();
    const error = new Error(message);
    s.chatWithTools.mockRejectedValue(error);
    await expect(generateDraftFormula(s.input, s.deps)).rejects.toBe(error);
  });

  test.each(['countBlockHits', 'resolveMeshDescriptors', 'fetchMeshTreeNumbers'] as const)('依存 %s が無ければモデルを呼ばない', async (key) => {
    const s = setup();
    await expect(generateDraftFormula(s.input, { ...s.deps, [key]: undefined })).rejects.toThrow(key);
    expect(s.forPurpose).not.toHaveBeenCalled();
  });

  test('FormulaVersions に ai_draft とモデルを保存して save / done を通知する', async () => {
    const manifest = jest.spyOn(extensionVersion, 'getExtensionVersion').mockReturnValue('1.2.3');
    const s = setup();
    const result = await generateDraft({ ...s.deps, llmFactory: { ...s.deps.llmFactory, executedBy: 'author@example.com' } });
    expect(s.store.getState()).toMatchObject({ currentFormulaMarkdown: result.markdown, currentFormulaModel: 'claude-test', currentFormulaCreatedBy: 'ai_draft' });
    const call = s.fetchMock.mock.calls.find(([url]) => String(url).includes('FormulaVersions') && String(url).includes('append'))!;
    const row = JSON.parse(call[1].body).values[0];
    expect(row[SHEET_HEADERS.FormulaVersions.indexOf('created_by')]).toBe('ai_draft');
    expect(row[SHEET_HEADERS.FormulaVersions.indexOf('model')]).toBe('claude-test');
    expect(row[SHEET_HEADERS.FormulaVersions.indexOf('note')]).toBe('agent_draft: status=completed; finalReport=完了');
    expect(row[SHEET_HEADERS.FormulaVersions.indexOf('models_used')]).toBe('claude-test');
    expect(row[SHEET_HEADERS.FormulaVersions.indexOf('app_version')]).toBe('1.2.3');
    expect(row[SHEET_HEADERS.FormulaVersions.indexOf('saved_by')]).toBe('author@example.com');
    manifest.mockRestore();
    expect(s.deps.onProgress.mock.calls.slice(-2).map(([p]) => p.step)).toEqual(['save', 'done']);
  });
});

test.each(['gemini', 'openrouter'] as const)('従来プロバイダの生成呼び出し順を維持: %s', async (providerId) => {
  const { deps, purposes, store } = setupDeps();
  deps.llmFactory.providerId = providerId;
  const state = store.getState();
  await generateDraftFormula({ protocol: state.protocolDraft!, blocks: state.blocksDraft!,
    seedContext: { titles: [], samples: [], meshSummary: { seedCount: 0, concepts: [], checkTags: [] } } }, deps);
  expect(purposes).toEqual(['draft_block', 'suggest_mesh', 'expand_freeword', 'draft_block', 'suggest_mesh', 'expand_freeword']);
});

test('下書きは親の使用日を引き継がず生成に使った期間を記録する', async () => {
  const { store, deps, fetchMock } = setupDeps();
  store.setState((s) => ({ ...s, currentFormulaVersionId: 'old', currentFormulaModel: 'old',
    currentFormulaAiFirstUsedOn: '2026-01-01', currentFormulaAiLastUsedOn: '2026-01-02' }));
  deps.llmFactory.usedOn = () => ({ first: '2026-12-10', last: '2026-12-13' });
  await generateDraft(deps);
  const append = fetchMock.mock.calls.find(([url]) => url.includes('FormulaVersions') && url.includes(':append'))!;
  expect(JSON.parse(append[1].body).values[0].slice(-3)).toEqual(['gemini-test', '2026-12-10', '2026-12-13']);
  expect(store.getState()).toMatchObject({ currentFormulaAiFirstUsedOn: '2026-12-10', currentFormulaAiLastUsedOn: '2026-12-13' });
});

test('OpenRouter の別モデルは従来のブロック生成から始める', async () => {
  const { deps, purposes, store } = setupDeps();
  deps.llmFactory.providerId = 'openrouter';
  deps.llmFactory.model = 'qwen/qwen3-235b-a22b-2507';
  const state = store.getState();
  await generateDraftFormula({ protocol: state.protocolDraft!, blocks: state.blocksDraft!,
    seedContext: { titles: [], samples: [], meshSummary: { seedCount: 0, concepts: [], checkTags: [] } } }, deps);
  expect(purposes[0]).toBe('draft_block');
});
