import { SHEET_HEADERS } from '@/domain/sheetsSchema';
import type { FormulaVersion } from '@/domain/formulaVersion';
import {
  appendFormulaVersion,
  getFormulaVersionById,
  getLatestFormulaVersion,
  listFormulaVersions,
} from './formulaRepository';

function jsonResponse(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as Response;
}

function deps(body?: unknown): { fetch: jest.Mock; getAccessToken: jest.Mock } {
  return {
    fetch: jest.fn().mockResolvedValue(jsonResponse(body ?? {})),
    getAccessToken: jest.fn().mockResolvedValue('t'),
  };
}

const fixture: FormulaVersion = {
  versionId: 'v1',
  parentVersionId: null,
  protocolVersion: 3,
  protocolSnapshotRef: 'https://drive/snap',
  formulaMd: '## PubMed/MEDLINE\n\n```\n#1 x\n```\n',
  createdBy: 'ai_draft',
  createdAt: '2026-04-19T00:00:00.000Z',
  note: null,
  model: null,
};

describe('appendFormulaVersion', () => {
  test('SHEET_HEADERS.FormulaVersions 順で 1 行追記する', async () => {
    const d = deps();
    await appendFormulaVersion('sid', fixture, d);
    const [url, init] = d.fetch.mock.calls.find(([url]) => url.includes(':append'))!;
    expect(url).toContain('FormulaVersions');
    expect(url).toContain(':append');
    const body = JSON.parse((init as RequestInit).body as string) as {
      values: (string | number | boolean | null)[][];
    };
    const row = body.values[0]!;
    expect(row).toHaveLength(SHEET_HEADERS.FormulaVersions.length);
    const map: Record<string, string | number | boolean | null> = {};
    SHEET_HEADERS.FormulaVersions.forEach((key, i) => {
      map[key] = row[i] as string | number | boolean | null;
    });
    expect(map['version_id']).toBe('v1');
    expect(map['protocol_version']).toBe(3);
    expect(map['created_by']).toBe('ai_draft');
    // null は appendRow 側で '' に変換される
    expect(map['parent_version_id']).toBe('');
    expect(map['note']).toBe('');
  });

  test('parent_version_id / note ありも列に反映される', async () => {
    const d = deps();
    await appendFormulaVersion(
      'sid',
      { ...fixture, parentVersionId: 'v0', note: 'memo', createdBy: 'user_edit' },
      d
    );
    const body = JSON.parse((d.fetch.mock.calls.find(([url]) => url.includes(':append'))![1] as RequestInit).body as string) as {
      values: (string | number | boolean | null)[][];
    };
    const row = body.values[0]!;
    const map: Record<string, string | number | boolean | null> = {};
    SHEET_HEADERS.FormulaVersions.forEach((key, i) => {
      map[key] = row[i] as string | number | boolean | null;
    });
    expect(map['parent_version_id']).toBe('v0');
    expect(map['note']).toBe('memo');
    expect(map['created_by']).toBe('user_edit');
  });

  test('model ありは model 列に反映される', async () => {
    const d = deps();
    await appendFormulaVersion('sid', { ...fixture, model: 'gemini-3.5-flash' }, d);
    const body = JSON.parse((d.fetch.mock.calls.find(([url]) => url.includes(':append'))![1] as RequestInit).body as string) as {
      values: (string | number | boolean | null)[][];
    };
    const row = body.values[0]!;
    const map: Record<string, string | number | boolean | null> = {};
    SHEET_HEADERS.FormulaVersions.forEach((key, i) => {
      map[key] = row[i] as string | number | boolean | null;
    });
    expect(map['model']).toBe('gemini-3.5-flash');
  });
});

describe('getLatestFormulaVersion', () => {
  const header = [...SHEET_HEADERS.FormulaVersions];
  function row(overrides: Partial<Record<string, string>> = {}): string[] {
    const base: Record<string, string> = {
      version_id: 'v1',
      parent_version_id: '',
      protocol_version: '3',
      protocol_snapshot_ref: 'snap',
      formula_md: '#1 x',
      created_by: 'ai_draft',
      created_at: '2026',
      note: '',
    };
    return header.map((key) => overrides[key] ?? base[key] ?? '');
  }

  test('ヘッダのみなら null', async () => {
    const d = deps({ values: [header] });
    await expect(getLatestFormulaVersion('sid', d)).resolves.toBeNull();
  });

  test('空レスポンス（values なし）でも null', async () => {
    const d = deps({});
    await expect(getLatestFormulaVersion('sid', d)).resolves.toBeNull();
  });

  test('末尾行を FormulaVersion に変換して返す', async () => {
    const d = deps({
      values: [
        header,
        row({ version_id: 'v1', protocol_version: '1' }),
        row({
          version_id: 'v2',
          parent_version_id: 'v1',
          protocol_version: '2',
          note: 'latest',
          created_by: 'user_edit',
          model: 'gemini-3.5-flash',
        }),
      ],
    });
    const result = await getLatestFormulaVersion('sid', d);
    expect(result?.versionId).toBe('v2');
    expect(result?.parentVersionId).toBe('v1');
    expect(result?.protocolVersion).toBe(2);
    expect(result?.note).toBe('latest');
    expect(result?.createdBy).toBe('user_edit');
    expect(result?.model).toBe('gemini-3.5-flash');
  });

  test('model 列導入前の行（列なし）は model が null になる', async () => {
    const d = deps({ values: [header, row()] });
    const result = await getLatestFormulaVersion('sid', d);
    expect(result?.model).toBeNull();
  });

  test('created_by が想定外なら ai_draft にフォールバック', async () => {
    const d = deps({ values: [header, row({ created_by: 'unknown' })] });
    const result = await getLatestFormulaVersion('sid', d);
    expect(result?.createdBy).toBe('ai_draft');
  });

  test('protocol_version が数値化不能なら 0 にフォールバック', async () => {
    const d = deps({ values: [header, row({ protocol_version: 'abc' })] });
    const result = await getLatestFormulaVersion('sid', d);
    expect(result?.protocolVersion).toBe(0);
  });

  test('列が足りない短い行でも落ちずに空文字で埋める', async () => {
    const d = deps({ values: [header, ['v-short']] });
    const result = await getLatestFormulaVersion('sid', d);
    expect(result?.versionId).toBe('v-short');
    expect(result?.note).toBeNull();
    expect(result?.createdAt).toBe('');
  });

  test('末尾行が undefined でも落ちずに null を返す', async () => {
    const mockFetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ values: [header, undefined] }),
      text: async () => '',
    } as Response);
    const d = { fetch: mockFetch, getAccessToken: jest.fn().mockResolvedValue('t') };
    await expect(getLatestFormulaVersion('sid', d)).resolves.toBeNull();
  });
});

describe('listFormulaVersions', () => {
  const header = [...SHEET_HEADERS.FormulaVersions];
  function row(overrides: Partial<Record<string, string>> = {}): string[] {
    const base: Record<string, string> = {
      version_id: 'v1',
      parent_version_id: '',
      protocol_version: '1',
      protocol_snapshot_ref: 'snap',
      formula_md: '#1 x',
      created_by: 'ai_draft',
      created_at: '2026',
      note: '',
    };
    return header.map((key) => overrides[key] ?? base[key] ?? '');
  }

  test('ヘッダのみなら空配列', async () => {
    const d = deps({ values: [header] });
    await expect(listFormulaVersions('sid', d)).resolves.toEqual([]);
  });

  test('values なしでも空配列', async () => {
    const d = deps({});
    await expect(listFormulaVersions('sid', d)).resolves.toEqual([]);
  });

  test('末尾が先頭にくる逆順で返す', async () => {
    const d = deps({
      values: [
        header,
        row({ version_id: 'v1', protocol_version: '1' }),
        row({ version_id: 'v2', parent_version_id: 'v1', protocol_version: '2' }),
        row({ version_id: 'v3', parent_version_id: 'v2', protocol_version: '3' }),
      ],
    });
    const result = await listFormulaVersions('sid', d);
    expect(result.map((v) => v.versionId)).toEqual(['v3', 'v2', 'v1']);
  });

  test('非配列の行は除外する', async () => {
    const mockFetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ values: [header, row({ version_id: 'v1' }), undefined] }),
      text: async () => '',
    } as Response);
    const d = { fetch: mockFetch, getAccessToken: jest.fn().mockResolvedValue('t') };
    const result = await listFormulaVersions('sid', d);
    expect(result).toHaveLength(1);
    expect(result[0]?.versionId).toBe('v1');
  });
});

describe('getFormulaVersionById', () => {
  const header = [...SHEET_HEADERS.FormulaVersions];
  function row(overrides: Partial<Record<string, string>> = {}): string[] {
    const base: Record<string, string> = {
      version_id: 'v1',
      parent_version_id: '',
      protocol_version: '1',
      protocol_snapshot_ref: 'snap',
      formula_md: '#1 x',
      created_by: 'ai_draft',
      created_at: '2026',
      note: '',
    };
    return header.map((key) => overrides[key] ?? base[key] ?? '');
  }

  test('ヘッダのみなら null', async () => {
    const d = deps({ values: [header] });
    await expect(getFormulaVersionById('sid', 'v1', d)).resolves.toBeNull();
  });

  test('values なしでも null', async () => {
    const d = deps({});
    await expect(getFormulaVersionById('sid', 'v1', d)).resolves.toBeNull();
  });

  test('一致する行を返す', async () => {
    const d = deps({
      values: [
        header,
        row({ version_id: 'v1' }),
        row({ version_id: 'v2', note: 'target' }),
      ],
    });
    const result = await getFormulaVersionById('sid', 'v2', d);
    expect(result?.versionId).toBe('v2');
    expect(result?.note).toBe('target');
  });

  test('一致しなければ null', async () => {
    const d = deps({ values: [header, row({ version_id: 'v1' })] });
    await expect(getFormulaVersionById('sid', 'v9', d)).resolves.toBeNull();
  });

  test('非配列の行はスキップする', async () => {
    const mockFetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ values: [header, undefined, row({ version_id: 'v1' })] }),
      text: async () => '',
    } as Response);
    const d = { fetch: mockFetch, getAccessToken: jest.fn().mockResolvedValue('t') };
    const result = await getFormulaVersionById('sid', 'v1', d);
    expect(result?.versionId).toBe('v1');
  });
});

test('古い行の追加列は null、新しい行では末尾のメタ情報を復元する', async () => {
  const header = SHEET_HEADERS.FormulaVersions;
  const row = ['v1', '', '1', 'snapshot', 'md', 'ai_draft', 'time', '', 'model'];
  const old = await getLatestFormulaVersion('s', deps({ values: [header.slice(0, 9), row] }));
  expect(old).toMatchObject({ savedBy: null, appVersion: null, modelsUsed: null });
  const current = await getLatestFormulaVersion('s', deps({ values: [header, [...row, 'saver@example.com', '1.2.3', 'model;other']] }));
  expect(current).toMatchObject({ savedBy: 'saver@example.com', appVersion: '1.2.3', modelsUsed: 'model;other' });
});

test.each(['GET', 'PUT'])('見出しの %s 失敗でも検索式の版を追記し、次回は見出しを再確認する', async (method) => {
  const d = deps();
  let failed = false;
  d.fetch.mockImplementation(async (_url: string, init: RequestInit) => {
    if (!failed && init.method === method) {
      failed = true;
      throw new Error('見出しの通信失敗');
    }
    return jsonResponse({ values: [SHEET_HEADERS.FormulaVersions.slice(0, -3)] });
  });
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    await expect(appendFormulaVersion('s', fixture, d)).resolves.toBeUndefined();
    await expect(appendFormulaVersion('s', { ...fixture, versionId: 'v2' }, d)).resolves.toBeUndefined();
    expect(d.fetch.mock.calls.filter(([url]) => url.includes(':append'))).toHaveLength(2);
    expect(d.fetch.mock.calls.filter(([, init]) => init.method === 'GET')).toHaveLength(2);
    expect(warn).toHaveBeenCalledTimes(1);
  } finally { warn.mockRestore(); }
});

test('モデル一覧までの見出しを補い、使用日を往復し、旧行と空セルは不明として読む', async () => {
  const header = SHEET_HEADERS.FormulaVersions;
  const d = deps({ values: [header.slice(0, -2)] });
  const dates = { aiFirstUsedOn: '2026-12-10', aiLastUsedOn: '2026-12-13' };
  await appendFormulaVersion('s', { ...fixture, model: 'a', modelsUsed: 'a;b', ...dates }, d);
  const put = d.fetch.mock.calls.find(([, init]) => init.method === 'PUT')!;
  expect(JSON.parse(put[1].body).values[0]).toEqual(header);
  const append = d.fetch.mock.calls.find(([url]) => url.includes(':append'))!;
  const row = JSON.parse(append[1].body).values[0] as string[];
  expect(row.slice(-3)).toEqual(['a;b', '2026-12-10', '2026-12-13']);
  await expect(getLatestFormulaVersion('s', deps({ values: [header, row] }))).resolves.toMatchObject(dates);
  for (const old of [row.slice(0, -2), [...row.slice(0, -2), '', '']]) {
    await expect(getLatestFormulaVersion('s', deps({ values: [header, old] }))).resolves.toMatchObject({
      modelsUsed: 'a;b', aiFirstUsedOn: null, aiLastUsedOn: null,
    });
  }
});
