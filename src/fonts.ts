export const minFont = 10
export const maxFont = 48
export const defaultColors = { zh: '#719ea0', original: '#f2f6fa' }
export const defaultFonts = { zh: 20, original: 16, colors: defaultColors }
export type Fonts = typeof defaultFonts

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
    colors: {
      zh: hexColor(stored?.colors?.zh) ?? defaultColors.zh,
      original: hexColor(stored?.colors?.original) ?? defaultColors.original,
    },
  }
}
