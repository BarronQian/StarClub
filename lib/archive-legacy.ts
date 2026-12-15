/**
 * Shared between the public archive data layer and scripts/migrate-archive.ts.
 * Keys are built from the ORIGINAL static slugs, so they stay stable even if an
 * admin later renames a category or album.
 */
export const legacyKey = {
  category: (category: string) => `category:${category}`,
  album: (category: string, album: string) => `album:${category}/${album}`,
  session: (category: string, album: string, session: string) =>
    `session:${category}/${album}/${session}`,
  photo: (category: string, album: string, session: string, src: string) =>
    `photo:${category}/${album}/${session}/${src}`,
  video: (category: string, album: string, session: string, index: number) =>
    `video:${category}/${album}/${session}/${index}`,
}

export type LegacyLedgerRow = {
  legacy_key: string
  entity_type: 'category' | 'album' | 'session' | 'photo' | 'video'
  entity_id: string
  origin: 'created' | 'adopted'
  status: 'pending' | 'done'
}

/** '2025.04.22' -> '2025-04-22'; anything unparseable -> null. */
export function legacyDateToIso(date: string | undefined): string | null {
  if (!date) return null
  const match = date.trim().match(/^(\d{4})[.\-/](\d{1,2})[.\-/](\d{1,2})$/)
  if (!match) return null
  const [, y, m, d] = match
  return `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`
}

/** '2025-04-22' -> '2025.04.22', matching how the static archive renders dates. */
export function isoDateToDisplay(date: string | null): string | undefined {
  if (!date) return undefined
  const match = date.match(/^(\d{4})-(\d{2})-(\d{2})/)
  return match ? `${match[1]}.${match[2]}.${match[3]}` : date
}

export function inferVideoPlatform(url: string): 'youtube' | 'bilibili' | null {
  if (/bilibili\.com|b23\.tv/i.test(url)) return 'bilibili'
  if (/youtube\.com|youtu\.be/i.test(url)) return 'youtube'
  return null
}
