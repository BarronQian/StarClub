import { cache } from 'react'
import {
  ARCHIVE,
  type ArchiveAlbum,
  type ArchiveCategory,
  type ArchiveSession,
} from '@/lib/archive'
import {
  getArchiveFromDb,
  type ArchiveDbAlbum,
  type ArchiveDbCategory,
  type ArchiveDbSession,
} from '@/lib/archive-db'
import {
  isoDateToDisplay,
  legacyKey,
  type LegacyLedgerRow,
} from '@/lib/archive-legacy'
import { createAdminClient } from '@/lib/supabase-admin'

/**
 * Public read model for /archive, its sub-pages, the header menu and sitemap.
 *
 * Server-only (uses the service-role client). Drafts never leave this module:
 * only published categories / albums / sessions from the database are mapped.
 *
 * While the legacy import is in progress, every static album from lib/archive.ts
 * is still served unless the database already holds a replacement:
 *   - a PUBLISHED database album with the same (category, album) slug, or
 *   - a ledger entry the import script CREATED and finished (status done). From
 *     then on the database copy is authoritative, so an admin can unpublish or
 *     delete it without the static version reappearing.
 * Set ARCHIVE_STATIC_FALLBACK=off once the import is verified in production.
 * If the database is unreachable the static archive is served as-is.
 */

export type ArchiveSource = 'static' | 'database' | 'database+static'

export type FallbackAlbum = {
  categorySlug: string
  albumSlug: string
  title: string
  reason: 'not-imported' | 'import-pending' | 'adopted-draft'
}

export type PublicArchive = {
  categories: ArchiveCategory[]
  source: ArchiveSource
  /** Static albums currently rendered from lib/archive.ts. */
  fallbackAlbums: FallbackAlbum[]
  /** Old path (`category` or `category/album`) -> new path, when an imported row was renamed. */
  redirects: Map<string, string>
  error: string | null
}

const STATIC_FALLBACK_ENABLED = process.env.ARCHIVE_STATIC_FALLBACK !== 'off'

function staticOnly(error: string | null): PublicArchive {
  return {
    categories: ARCHIVE,
    source: 'static',
    fallbackAlbums: ARCHIVE.flatMap((c) =>
      c.albums.map((a) => ({
        categorySlug: c.slug,
        albumSlug: a.slug,
        title: a.title,
        reason: 'not-imported' as const,
      })),
    ),
    redirects: new Map(),
    error,
  }
}

async function loadLedger(): Promise<Map<string, LegacyLedgerRow>> {
  const supabase = createAdminClient()
  const ledger = new Map<string, LegacyLedgerRow>()
  const pageSize = 1000

  for (let from = 0; ; from += pageSize) {
    const { data, error } = await supabase
      .from('archive_legacy_imports')
      .select('legacy_key, entity_type, entity_id, origin, status')
      .in('entity_type', ['category', 'album'])
      .range(from, from + pageSize - 1)

    // Migration not applied yet: behave as if nothing was imported.
    if (error) return ledger

    for (const row of (data ?? []) as LegacyLedgerRow[]) {
      ledger.set(row.legacy_key, row)
    }
    if (!data || data.length < pageSize) return ledger
  }
}

function toPublicSession(row: ArchiveDbSession): ArchiveSession {
  const embedded = row.videos.filter((v) => v.embedUrl)
  const linkOnly = row.videos.find((v) => !v.embedUrl && v.videoUrl)

  return {
    slug: row.slug,
    label: row.label,
    date: isoDateToDisplay(row.date),
    title: row.title ?? undefined,
    note: row.note ?? undefined,
    captains: row.captains.length ? row.captains : undefined,
    videoUrl: linkOnly?.videoUrl ?? undefined,
    videos: embedded.length
      ? embedded.map((v) => ({
          title: v.title,
          platform: v.platform,
          embedUrl: v.embedUrl as string,
        }))
      : undefined,
    reservedSlots: row.reservedSlots,
    photos: row.photos.map((p) => ({
      src: p.displayUrl,
      alt: p.alt,
      caption: p.caption ?? undefined,
      wide: p.wide,
      width: p.width ?? undefined,
      height: p.height ?? undefined,
    })),
  }
}

function toPublicAlbum(row: ArchiveDbAlbum): ArchiveAlbum {
  return {
    slug: row.slug,
    title: row.title,
    en: row.en ?? '',
    summary: row.summary ?? '',
    place: row.place ?? undefined,
    cover: row.coverDisplayUrl ?? undefined,
    sessions: row.sessions.filter((s) => s.isPublished).map(toPublicSession),
  }
}

type Sortable<T> = { item: T; sort: number; fromStatic: boolean }

function bySort<T>(a: Sortable<T>, b: Sortable<T>) {
  if (a.sort !== b.sort) return a.sort - b.sort
  // On ties keep the legacy entry first so existing order stays stable.
  return Number(b.fromStatic) - Number(a.fromStatic)
}

function mergeArchive(
  db: ArchiveDbCategory[],
  ledger: Map<string, LegacyLedgerRow>,
): PublicArchive {
  const categoryById = new Map(db.map((c) => [c.id, c]))
  const categoryBySlug = new Map(db.map((c) => [c.slug, c]))
  const albumById = new Map<string, { album: ArchiveDbAlbum; category: ArchiveDbCategory }>()
  for (const category of db) {
    for (const album of category.albums) albumById.set(album.id, { album, category })
  }

  const redirects = new Map<string, string>()
  const fallbackAlbums: FallbackAlbum[] = []

  // Published database categories, each with its published albums.
  const output = new Map<
    string,
    { meta: Sortable<ArchiveCategory>; albums: Sortable<ArchiveAlbum>[] }
  >()
  for (const category of db) {
    if (!category.isPublished) continue
    output.set(category.id, {
      meta: {
        item: {
          slug: category.slug,
          index: category.index ?? '',
          title: category.title,
          en: category.en ?? '',
          summary: category.summary ?? '',
          cover: category.coverDisplayUrl ?? undefined,
          albums: [],
        },
        sort: category.sortOrder,
        fromStatic: false,
      },
      albums: category.albums
        .filter((a) => a.isPublished)
        .map((a) => ({ item: toPublicAlbum(a), sort: a.sortOrder, fromStatic: false })),
    })
  }

  const staticOnlyCategories: { meta: Sortable<ArchiveCategory>; albums: Sortable<ArchiveAlbum>[] }[] = []

  if (STATIC_FALLBACK_ENABLED) {
    ARCHIVE.forEach((staticCategory, categoryPosition) => {
      const categoryEntry = ledger.get(legacyKey.category(staticCategory.slug))
      const counterpart =
        (categoryEntry && categoryById.get(categoryEntry.entity_id)) ||
        categoryBySlug.get(staticCategory.slug)

      let target: { meta: Sortable<ArchiveCategory>; albums: Sortable<ArchiveAlbum>[] }
      let targetDbCategory: ArchiveDbCategory | null = null

      if (counterpart?.isPublished) {
        target = output.get(counterpart.id)!
        targetDbCategory = counterpart
        if (counterpart.slug !== staticCategory.slug) {
          redirects.set(staticCategory.slug, `/archive/${counterpart.slug}`)
        }
      } else if (categoryEntry?.origin === 'created' && categoryEntry.status === 'done') {
        // Imported, then unpublished or deleted by an admin: respect that.
        return
      } else {
        target = {
          meta: {
            item: { ...staticCategory, albums: [] },
            sort: categoryPosition,
            fromStatic: true,
          },
          albums: [],
        }
        staticOnlyCategories.push(target)
      }

      const takenSlugs = new Set(target.albums.map((a) => a.item.slug))

      staticCategory.albums.forEach((staticAlbum, albumPosition) => {
        const albumEntry = ledger.get(legacyKey.album(staticCategory.slug, staticAlbum.slug))
        const imported = albumEntry ? albumById.get(albumEntry.entity_id) : undefined

        if (imported && imported.album.isPublished && imported.category.isPublished) {
          const newPath = `/archive/${imported.category.slug}/${imported.album.slug}`
          if (newPath !== `/archive/${staticCategory.slug}/${staticAlbum.slug}`) {
            redirects.set(`${staticCategory.slug}/${staticAlbum.slug}`, newPath)
          }
          return
        }
        if (albumEntry?.origin === 'created' && albumEntry.status === 'done') return
        if (targetDbCategory && takenSlugs.has(staticAlbum.slug)) return

        target.albums.push({ item: staticAlbum, sort: albumPosition, fromStatic: true })
        takenSlugs.add(staticAlbum.slug)
        if (target.meta.item.slug !== staticCategory.slug) {
          redirects.set(
            `${staticCategory.slug}/${staticAlbum.slug}`,
            `/archive/${target.meta.item.slug}/${staticAlbum.slug}`,
          )
        }
        fallbackAlbums.push({
          categorySlug: staticCategory.slug,
          albumSlug: staticAlbum.slug,
          title: staticAlbum.title,
          reason: !albumEntry
            ? 'not-imported'
            : albumEntry.origin === 'adopted'
              ? 'adopted-draft'
              : 'import-pending',
        })
      })
    })
  }

  const all = [...output.values(), ...staticOnlyCategories]
    .map(({ meta, albums }) => ({
      ...meta,
      item: { ...meta.item, albums: [...albums].sort(bySort).map((a) => a.item) },
    }))
    .sort(bySort)
    .map((c) => c.item)

  return {
    categories: all,
    source: fallbackAlbums.length > 0 ? (output.size > 0 ? 'database+static' : 'static') : 'database',
    fallbackAlbums,
    redirects,
    error: null,
  }
}

/** Deduplicated per request; pages are additionally ISR-cached and revalidated by admin writes. */
export const getPublicArchive = cache(async (): Promise<PublicArchive> => {
  try {
    const [db, ledger] = await Promise.all([getArchiveFromDb({ includeUnpublished: true }), loadLedger()])
    return mergeArchive(db, ledger)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error('[archive] Falling back to static archive:', message)
    return staticOnly(message)
  }
})

export async function getPublicCategory(
  slug: string,
): Promise<{ category: ArchiveCategory } | { redirect: string } | null> {
  const archive = await getPublicArchive()
  const category = archive.categories.find((c) => c.slug === slug)
  if (category) return { category }
  const redirect = archive.redirects.get(slug)
  return redirect ? { redirect } : null
}

export async function getPublicAlbum(
  categorySlug: string,
  albumSlug: string,
): Promise<{ category: ArchiveCategory; album: ArchiveAlbum } | { redirect: string } | null> {
  const archive = await getPublicArchive()
  const category = archive.categories.find((c) => c.slug === categorySlug)
  const album = category?.albums.find((a) => a.slug === albumSlug)
  if (category && album) return { category, album }
  const redirect = archive.redirects.get(`${categorySlug}/${albumSlug}`)
  return redirect ? { redirect } : null
}

export type ArchiveMenuCategory = {
  slug: string
  title: string
  albums: { slug: string; title: string }[]
}

export async function getArchiveMenu(): Promise<ArchiveMenuCategory[]> {
  const { categories } = await getPublicArchive()
  return categories.map((c) => ({
    slug: c.slug,
    title: c.title,
    albums: c.albums.map((a) => ({ slug: a.slug, title: a.title })),
  }))
}
