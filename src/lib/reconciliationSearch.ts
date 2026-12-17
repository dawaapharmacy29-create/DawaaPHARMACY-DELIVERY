/** Search is compiled once per input, and normalized once per row, not once per card/field. */
export function normalizeReviewSearch(value: unknown): string {
  return String(value ?? '').trim().toLowerCase()
    .replace(/[٠-٩]/g, digit => String(digit.charCodeAt(0) - 0x660))
    .replace(/[۰-۹]/g, digit => String(digit.charCodeAt(0) - 0x6f0))
    .replace(/[\u064b-\u065f\u0670ـ]/g, '')
    .replace(/[أإآ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه')
    .replace(/\s+/g, ' ')
}

export function compileReviewSearch(raw: string): (fields: readonly string[]) => boolean {
  const parts = normalizeReviewSearch(raw).split('*').map(part => part.trim()).filter(Boolean)
  if (!parts.length) return () => true
  if (parts.length === 1) return fields => fields.some(field => field.includes(parts[0]))
  return fields => fields.some(field => {
    let cursor = 0
    for (const part of parts) {
      const index = field.indexOf(part, cursor)
      if (index < 0) return false
      cursor = index + part.length
    }
    return true
  })
}

export function pageBounds(total: number, requestedPage: number, pageSize: number) {
  const pages = Math.max(1, Math.ceil(total / pageSize))
  const page = Math.max(0, Math.min(requestedPage, pages - 1))
  return { page, pages, start: page * pageSize, end: Math.min(total, (page + 1) * pageSize) }
}
