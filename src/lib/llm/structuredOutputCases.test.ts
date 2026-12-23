import type { JsonSchema } from './LLMProvider';
import { structuredOutputCases } from './structuredOutputCases.testFixtures';

const allowed = new Set(['type', 'properties', 'required', 'additionalProperties', 'items', 'enum',
  'description', 'anyOf', 'const', '$ref', '$defs', 'format']);

function checkSchema(schema: JsonSchema): void {
  expect(Object.keys(schema).filter(key => !allowed.has(key))).toEqual([]);
  if (schema.type === 'object') expect(schema.additionalProperties).toBe(false);
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'properties' || key === '$defs') {
      Object.values(value as Record<string, JsonSchema>).forEach(checkSchema);
    } else if (key === 'items') {
      checkSchema(value as JsonSchema);
    } else if (key === 'anyOf') {
      (value as JsonSchema[]).forEach(checkSchema);
    }
  }
}

test.each(structuredOutputCases)('$name が標準の鍵だけで閉じたオブジェクトを送る', async ({ name, run }) => {
  const schemas: JsonSchema[] = [];
  await run({
    providerId: 'anthropic', model: 'claude-opus-5-6',
    chat: async (_, options) => {
      if (options?.responseSchema) schemas.push(options.responseSchema);
      return { text: '{}', tokensIn: null, tokensOut: null, raw: {} };
    },
  }).catch(() => undefined); // 偽の本文を解釈できない場合も送信内容を検査する。
  expect(schemas.length).toBeGreaterThan(0);
  schemas.forEach(checkSchema);
  if (name.startsWith('extractProtocol')) {
    expect(Object.keys(schemas[0]!.properties as JsonSchema).includes('suggested_filter_ids')).toBe(name.includes('道具'));
  }
});
