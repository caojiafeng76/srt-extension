export const minFont = 10
export const maxFont = 48
export const defaultColors = { zh: '#719ea0', original: '#f2f6fa' }
export const defaultFamilies = { zh: 'Microsoft YaHei', original: 'Arial' }
export const defaultFonts = {
  zh: 20,
  original: 16,
  colors: defaultColors,
  families: defaultFamilies,
}
export type Fonts = typeof defaultFonts
export type SubtitleRole = keyof typeof defaultFamilies
export type StyleChange = Partial<Record<SubtitleRole, number>> & {
  colors?: Partial<Fonts['colors']>
  families?: Partial<Fonts['families']>
}

// Accept one literal family name, never a caller-provided CSS font stack.
export function familyName(value: unknown) {
  if (typeof value !== 'string') return
  const name = value.trim()
  if (name && name.length <= 160 && !/["\\\x00-\x1f\x7f]/.test(name)) return name
}

export function applyStyle(target: HTMLElement, fonts: Fonts, role: SubtitleRole) {
  const fallback = role === 'zh' ? '"Microsoft YaHei", system-ui, sans-serif' : 'Arial, sans-serif'
  const name = familyName(fonts.families?.[role])
  target.style.fontFamily =
    !name || name === defaultFamilies[role] ? fallback : '"' + name + '", ' + fallback
  target.style.fontSize = fonts[role] + 'px'
  target.style.color = fonts.colors[role]
}

export function mergeStyle(saved: unknown, change: StyleChange): Fonts {
  const fonts = readFonts(saved)
  return readFonts({
    ...fonts,
    ...change,
    colors: { ...fonts.colors, ...change.colors },
    families: { ...fonts.families, ...change.families },
  })
}

export function hexColor(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^#?[0-9a-f]{6}$/i.test(value.trim())) return
  return '#' + value.trim().slice(-6).toLowerCase()
}

export function readFonts(value: unknown): Fonts {
  const stored = value as Partial<Fonts> | undefined
  function size(key: keyof typeof defaultColors) {
    const px = stored?.[key]
    return typeof px === 'number' && Number.isInteger(px) && px >= minFont && px <= maxFont
      ? px
      : defaultFonts[key]
  }
  return {
    zh: size('zh'),
    original: size('original'),
    families: {
      zh: familyName(stored?.families?.zh) ?? defaultFamilies.zh,
      original: familyName(stored?.families?.original) ?? defaultFamilies.original,
    },
    colors: {
      zh: hexColor(stored?.colors?.zh) ?? defaultColors.zh,
      original: hexColor(stored?.colors?.original) ?? defaultColors.original,
    },
  }
}
