export const openAIOrigin = 'https://api.openai.com'
export const openAIPermission = { origins: [openAIOrigin + '/*'] }
export const luna = 'gpt-6-luna'
export const sol = 'gpt-6.2-sol'
export const deepseek = 'deepseek-flash'
export type Model = typeof luna | typeof sol | typeof deepseek
export function service(prefs: Record<string, unknown>) {
  const openAI = prefs.provider === 'openai'
  const field = openAI ? 'openaiKey' : 'key'
  const model: Model = openAI ? (prefs.openaiModel === sol ? sol : luna) : deepseek
  return {
    provider: openAI ? 'openai' : 'deepseek',
    name: openAI ? 'OpenAI' : 'DeepSeek',
    field,
    model,
    fatal: openAI ? 'fatal:openai' : 'fatal',
    key: typeof prefs[field] === 'string' ? prefs[field] : '',
  }
}
