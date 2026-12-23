export const llmJa = {
  "llm.responseError.schema_enforcement_failed": "AI が決められた形式で応答できませんでした。時間をおいてやり直すか、別のモデルを選んでください。",
  "llm.responseError.truncated": "AI の応答が長さの上限で途中で切れました。入力を短くするか、別のモデルを選んでください。",
  "llm.responseError.refusal": "AI がこの内容への応答を断りました。入力を見直すか、別のモデルを選んでください。",
  "llm.responseError.unexpected_stop": "AI の応答が想定外の理由で終わりました。やり直してください。",
} as const;

export const llmEn: Record<keyof typeof llmJa, string> = {
  "llm.responseError.schema_enforcement_failed": "The AI could not respond in the required format. Try again later or choose another model.",
  "llm.responseError.truncated": "The AI response reached the length limit and was cut short. Shorten your input or choose another model.",
  "llm.responseError.refusal": "The AI declined to respond to this content. Review your input or choose another model.",
  "llm.responseError.unexpected_stop": "The AI response ended unexpectedly. Please try again.",
};
