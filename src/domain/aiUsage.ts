export interface AiUsage {
  /** モデルの記録がなく、過去の利用開始日を確定できない。 */
  unknownHistory?: boolean;
  models: string[];
  firstUsedOn: string | null;
  lastUsedOn: string | null;
}

export interface AiUsageDates {
  aiFirstUsedOn?: string | null;
  aiLastUsedOn?: string | null;
}

/** UTC の日付（YYYY-MM-DD）は文字列のまま比較できる。 */
export function mergeAiUsage(...usages: AiUsage[]): AiUsage {
  const active = usages.filter((usage) => usage.models.length > 0 || usage.unknownHistory);
  const models = [...new Set(active.flatMap((usage) => usage.models))];
  const first = active.map((usage) => usage.firstUsedOn);
  const last = active.map((usage) => usage.lastUsedOn).filter((day): day is string => day !== null).sort();
  return {
    ...(models.length === 0 && active.length > 0 ? { unknownHistory: true } : {}),
    models,
    // 日付を記録していない旧版が混じると、利用開始日は確定できない。
    firstUsedOn: first.includes(null) ? null : first.sort()[0] ?? null,
    lastUsedOn: last[last.length - 1] ?? null,
  };
}

export function formulaAiUsage(source: AiUsageDates & {
  modelsUsed?: string | string[] | null;
  model?: string | null;
}): AiUsage {
  const list = source.modelsUsed;
  const models = (Array.isArray(list) ? list : list?.split(';') ?? []).filter(Boolean);
  return mergeAiUsage({
    models: models.length || !source.model ? models : [source.model],
    firstUsedOn: source.aiFirstUsedOn ?? null,
    lastUsedOn: source.aiLastUsedOn ?? null,
  });
}
