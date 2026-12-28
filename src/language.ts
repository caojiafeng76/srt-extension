import { isChinese } from './core'

// ASR sometimes returns only text. Short or ambiguous results must not
// authorize an open-ended stream of audio requests.
export function transcriptLanguage(text: string, detected?: string) {
  const spoken = text.replace(/\[[^\]]*\]|【[^】]*】|\([^)]*\)|（[^）]*）/gu, '').trim()
  if (
    /^(music|applause|silence|background noise|laughter|inaudible|音乐|掌声|背景音乐)[.。!！]*$/iu.test(
      spoken,
    )
  )
    return ''
  const letters = spoken.replace(/[^\p{L}]/gu, '')
  if (letters.length < 3) return ''
  const kana = /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(letters)
  const han = /\p{Script=Han}/u.test(letters)
  if (kana) return 'ja'
  if (han && /[a-z]{3}/i.test(letters)) return ''
  if (detected && detected !== 'und' && detected !== 'unknown') return detected
  if (han) return 'zh'
  if (/^[a-z]{6,}$/i.test(letters)) return 'auto'
  if (/^\p{Script=Hangul}+$/u.test(letters)) return 'ko'
  return ''
}

export class LanguageProbe {
  lang = ''
  attempted = false
  async recognize(request: (probe: boolean) => Promise<any>) {
    if (isChinese(this.lang)) return { error: 'chinese' }
    if (this.lang) return request(false)
    if (this.attempted) return { error: 'probe' }
    this.attempted = true
    const answer = await request(true)
    if (answer.error) return answer
    const lang = transcriptLanguage(answer.text, answer.lang)
    if (!lang) return { error: 'probe' }
    this.lang = lang
    return isChinese(lang) ? { error: 'chinese' } : answer
  }
}
