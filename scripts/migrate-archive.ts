/**
 * Import the legacy static archive (lib/archive.ts) into the archive_* tables.
 *
 *   pnpm migrate:archive                         # dry run: inspect DB, print the plan, write nothing
 *   pnpm migrate:archive --only=community        # limit to one category (or category/album)
 *   pnpm migrate:archive --apply --confirm=<project-ref>
 *
 * Guarantees (backed by public.archive_legacy_imports, see supabase/migrations):
 *   - Idempotent: every created row is recorded under a stable legacy key; re-runs skip it,
 *     even if an admin has since edited, renamed, unpublished or deleted it.
 *   - Never overwrites: a category/album/session that already exists with the same slug and
 *     was NOT created by this script is left untouched (categories are adopted as parents,
 *     albums/sessions are skipped and reported).
 *   - Resumable: ids are generated and written to the ledger BEFORE the row is inserted, so a
 *     crash mid-run is completed on the next run instead of duplicated.
 *   - No half-visible albums: each album is inserted as a draft and only published after all
 *     of its sessions, photos and videos are in. Until then the site keeps serving it from
 *     the static fallback.
 *   - Photo paths are kept verbatim (/images/archive/...), nothing is re-uploaded.
 */
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { ARCHIVE, type ArchiveSession } from '../lib/archive'
import {
  inferVideoPlatform,
  legacyDateToIso,
  legacyKey,
  type LegacyLedgerRow,
} from '../lib/archive-legacy'

const args = new Map(
  process.argv.slice(2).map((arg) => {
    const [k, ...v] = arg.replace(/^--/, '').split('=')
    return [k, v.join('=') || 'true'] as const
  }),
)
const APPLY = args.get('apply') === 'true'
const ONLY = args.get('only') ?? null

const url = process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY
if (!url || !serviceKey) {
  console.error('Missing SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY.')
  process.exit(1)
}
const projectRef = new URL(url).host.split('.')[0]

if (APPLY && args.get('confirm') !== projectRef) {
  console.error(
    `Refusing to write: pass --confirm=${projectRef} to confirm the target project (${new URL(url).host}).`,
  )
  process.exit(1)
}

const db: SupabaseClient = createClient(url, serviceKey, { auth: { persistSession: false } })

type Counter = Record<string, number>
const counts: Counter = {}
const bump = (k: string, n = 1) => (counts[k] = (counts[k] ?? 0) + n)
const warnings: string[] = []
const ledger = new Map<string, LegacyLedgerRow>()

async function must<T>(promise: PromiseLike<{ data: T; error: { message: string } | null }>, what: string) {
  const { data, error } = await promise
  if (error) throw new Error(`${what}: ${error.message}`)
  return data
}

async function selectAll<T>(table: string, columns: string): Promise<T[]> {
  const rows: T[] = []
  for (let from = 0; ; from += 1000) {
    const page = await must(db.from(table).select(columns).range(from, from + 999), `read ${table}`)
    rows.push(...((page ?? []) as T[]))
    if (!page || page.length < 1000) return rows
  }
}

async function ledgerWrite(rows: Omit<LegacyLedgerRow, 'status'>[], status: LegacyLedgerRow['status']) {
  if (!rows.length) return
  const payload = rows.map((r) => ({ ...r, status, updated_at: new Date().toISOString() }))
  if (APPLY) {
    for (let i = 0; i < payload.length; i += 500) {
      await must(db.from('archive_legacy_imports').upsert(payload.slice(i, i + 500)), 'write ledger')
    }
  }
  for (const r of payload) ledger.set(r.legacy_key, r)
}

async function insertRows(table: string, rows: Record<string, unknown>[]) {
  if (!rows.length || !APPLY) return
  for (let i = 0; i < rows.length; i += 500) {
    await must(db.from(table).insert(rows.slice(i, i + 500)), `insert ${table}`)
  }
}

async function existingIds(table: string, ids: string[]) {
  if (!ids.length || !APPLY) return new Set<string>()
  const rows = await must(db.from(table).select('id').in('id', ids), `check ${table}`)
  return new Set(((rows ?? []) as { id: string }[]).map((r) => r.id))
}

/**
 * Leaf rows (photos, videos) under a session this script owns. Inserts anything whose legacy
 * key is unknown, finishes anything left pending, and never touches rows marked done.
 */
async function importLeaves(
  type: 'photo' | 'video',
  table: string,
  items: { key: string; row: (id: string) => Record<string, unknown> }[],
) {
  const fresh = items.filter((i) => !ledger.has(i.key))
  const pending = items.filter((i) => ledger.get(i.key)?.status === 'pending')
  bump(`${type}.skip-existing`, items.length - fresh.length - pending.length)
  if (!fresh.length && !pending.length) return

  const freshEntries = fresh.map((i) => ({
    legacy_key: i.key,
    entity_type: type,
    entity_id: randomUUID(),
    origin: 'created' as const,
  }))
  await ledgerWrite(freshEntries, 'pending')

  const present = await existingIds(table, pending.map((i) => ledger.get(i.key)!.entity_id))
  const toInsert = [
    ...fresh.map((i, n) => i.row(freshEntries[n].entity_id)),
    ...pending
      .filter((i) => !present.has(ledger.get(i.key)!.entity_id))
      .map((i) => i.row(ledger.get(i.key)!.entity_id)),
  ]
  await insertRows(table, toInsert)
  bump(`${type}.create`, toInsert.length)

  await ledgerWrite(
    [...fresh, ...pending].map((i) => {
      const { status: _status, ...rest } = ledger.get(i.key)!
      return rest
    }),
    'done',
  )
}

function sessionVideos(session: ArchiveSession) {
  const out: { title: string; platform: 'youtube' | 'bilibili'; video_url: string | null; embed_url: string | null }[] = []
  for (const v of session.videos ?? []) {
    out.push({ title: v.title, platform: v.platform, video_url: null, embed_url: v.embedUrl })
  }
  if (session.videoUrl || session.videoEmbedUrl) {
    const platform = inferVideoPlatform(session.videoEmbedUrl ?? session.videoUrl ?? '')
    if (platform) {
      out.push({
        title: '活动视频',
        platform,
        video_url: session.videoUrl ?? null,
        embed_url: session.videoEmbedUrl ?? null,
      })
    } else {
      warnings.push(`video platform unknown, skipped: ${session.videoUrl ?? session.videoEmbedUrl}`)
    }
  }
  return out
}

function checkLocalFile(src: string | undefined, where: string) {
  if (!src || !src.startsWith('/')) return
  if (!existsSync(path.join(process.cwd(), 'public', src))) {
    warnings.push(`missing local file ${src} (${where})`)
  }
}

async function main() {
  console.log(`Target: ${new URL(url!).host}  mode: ${APPLY ? 'APPLY' : 'DRY RUN'}${ONLY ? `  only: ${ONLY}` : ''}`)

  // A HEAD request returns no body on 404, so probe with a real (tiny) select.
  const ledgerProbe = await db.from('archive_legacy_imports').select('legacy_key').limit(1)
  if (ledgerProbe.error) {
    if (APPLY) {
      console.error(
        'Table archive_legacy_imports is missing. Apply supabase/migrations/20261214000000_archive_legacy_imports.sql first.',
      )
      process.exit(1)
    }
    warnings.push('archive_legacy_imports missing: dry run assumes an empty ledger. Apply the migration before --apply.')
  } else {
    for (const row of await selectAll<LegacyLedgerRow>(
      'archive_legacy_imports',
      'legacy_key, entity_type, entity_id, origin, status',
    )) {
      ledger.set(row.legacy_key, row)
    }
  }

  const categories = await selectAll<{ id: string; slug: string; is_published: boolean }>(
    'archive_categories',
    'id, slug, is_published',
  )
  const albums = await selectAll<{ id: string; category_id: string; slug: string; is_published: boolean }>(
    'archive_albums',
    'id, category_id, slug, is_published',
  )
  const sessions = await selectAll<{ id: string; album_id: string; slug: string }>(
    'archive_sessions',
    'id, album_id, slug',
  )
  const doneAlbums = [...ledger.values()].filter((r) => r.entity_type === 'album' && r.status === 'done').length
  console.log(
    `Database now: ${categories.length} categories, ${albums.length} albums, ${sessions.length} sessions, ` +
      `${ledger.size} ledger rows (${doneAlbums} albums imported).`,
  )
  console.log(
    `Static source: ${ARCHIVE.length} categories, ${ARCHIVE.reduce((n, c) => n + c.albums.length, 0)} albums.\n`,
  )

  for (const [categoryPosition, sc] of ARCHIVE.entries()) {
    if (ONLY && ONLY.split('/')[0] !== sc.slug) continue
    checkLocalFile(sc.cover, `category ${sc.slug} cover`)

    // ---- category: create, resume, or adopt an existing same-slug category as parent
    const cKey = legacyKey.category(sc.slug)
    let categoryId: string
    const cEntry = ledger.get(cKey)
    const categoryRow = (id: string) => ({
      id,
      slug: sc.slug,
      index_label: sc.index,
      title: sc.title,
      en: sc.en,
      summary: sc.summary,
      cover_original_url: sc.cover ?? null,
      cover_display_url: sc.cover ?? null,
      cover_thumbnail_url: null,
      sort_order: categoryPosition,
      is_published: true,
    })
    if (cEntry) {
      categoryId = cEntry.entity_id
      const stillThere = categories.some((c) => c.id === categoryId)
      if (cEntry.status === 'pending') {
        if (!stillThere) {
          await insertRows('archive_categories', [categoryRow(categoryId)])
          bump('category.create')
        }
        await ledgerWrite(
          [{ legacy_key: cKey, entity_type: 'category', entity_id: categoryId, origin: cEntry.origin }],
          'done',
        )
        console.log(`~ category ${sc.slug}: finished pending import`)
      } else if (!stillThere) {
        console.log(`- category ${sc.slug}: deleted by admin after import, skipping its albums`)
        bump('category.skip-deleted')
        continue
      } else {
        bump('category.skip-existing')
      }
    } else {
      const existing = categories.find((c) => c.slug === sc.slug)
      if (existing) {
        categoryId = existing.id
        await ledgerWrite(
          [{ legacy_key: cKey, entity_type: 'category', entity_id: categoryId, origin: 'adopted' }],
          'done',
        )
        bump('category.adopt')
        console.log(`- category ${sc.slug}: already exists (admin-made), adopted as parent without changes`)
        if (!existing.is_published) {
          warnings.push(`category ${sc.slug} exists as a draft; its legacy albums stay on static fallback until it is published`)
        }
      } else {
        categoryId = randomUUID()
        await ledgerWrite(
          [{ legacy_key: cKey, entity_type: 'category', entity_id: categoryId, origin: 'created' }],
          'pending',
        )
        await insertRows('archive_categories', [categoryRow(categoryId)])
        await ledgerWrite(
          [{ legacy_key: cKey, entity_type: 'category', entity_id: categoryId, origin: 'created' }],
          'done',
        )
        bump('category.create')
        console.log(`+ category ${sc.slug}`)
      }
    }
    for (const [albumPosition, sa] of sc.albums.entries()) {
      if (ONLY?.includes('/') && ONLY !== `${sc.slug}/${sa.slug}`) continue
      checkLocalFile(sa.cover, `album ${sc.slug}/${sa.slug} cover`)

      const aKey = legacyKey.album(sc.slug, sa.slug)
      const aEntry = ledger.get(aKey)
      let albumId: string

      if (aEntry?.status === 'done') {
        bump('album.skip-existing')
        continue
      }
      if (aEntry) {
        albumId = aEntry.entity_id
        console.log(`~ album ${sc.slug}/${sa.slug}: resuming pending import`)
      } else {
        const clash = albums.find((a) => a.category_id === categoryId && a.slug === sa.slug)
        if (clash) {
          await ledgerWrite(
            [{ legacy_key: aKey, entity_type: 'album', entity_id: clash.id, origin: 'adopted' }],
            'done',
          )
          bump('album.skip-admin-made')
          warnings.push(
            `album ${sc.slug}/${sa.slug} already exists (admin-made); NOT importing into it. ` +
              `Site shows the DB album when published, static otherwise.`,
          )
          continue
        }
        albumId = randomUUID()
        await ledgerWrite(
          [{ legacy_key: aKey, entity_type: 'album', entity_id: albumId, origin: 'created' }],
          'pending',
        )
      }

      if (!(await existingIds('archive_albums', [albumId])).has(albumId)) {
        await insertRows('archive_albums', [
          {
            id: albumId,
            category_id: categoryId,
            slug: sa.slug,
            title: sa.title,
            en: sa.en,
            summary: sa.summary,
            place: sa.place ?? null,
            cover_original_url: sa.cover ?? null,
            cover_display_url: sa.cover ?? null,
            cover_thumbnail_url: null,
            sort_order: albumPosition,
            is_published: false,
          },
        ])
        bump('album.create')
      }

      for (const [sessionPosition, ss] of sa.sessions.entries()) {
        const sKey = legacyKey.session(sc.slug, sa.slug, ss.slug)
        const sEntry = ledger.get(sKey)
        let sessionId: string

        if (sEntry) {
          sessionId = sEntry.entity_id
        } else {
          const clash = sessions.find((s) => s.album_id === albumId && s.slug === ss.slug)
          if (clash) {
            bump('session.skip-admin-made')
            warnings.push(`session ${sKey} already exists (admin-made); skipped with its photos`)
            continue
          }
          sessionId = randomUUID()
          await ledgerWrite(
            [{ legacy_key: sKey, entity_type: 'session', entity_id: sessionId, origin: 'created' }],
            'pending',
          )
        }

        if (sEntry?.status !== 'done') {
          if (!(await existingIds('archive_sessions', [sessionId])).has(sessionId)) {
            await insertRows('archive_sessions', [
              {
                id: sessionId,
                album_id: albumId,
                slug: ss.slug,
                label: ss.label,
                event_date: legacyDateToIso(ss.date),
                title: ss.title ?? null,
                note: ss.note ?? null,
                captains: ss.captains ?? [],
                reserved_slots: ss.reservedSlots ?? 0,
                sort_order: sessionPosition,
                is_published: true,
              },
            ])
            bump('session.create')
            if (ss.date && !legacyDateToIso(ss.date)) warnings.push(`unparsed date "${ss.date}" in ${sKey}`)
          }
          await ledgerWrite(
            [{ legacy_key: sKey, entity_type: 'session', entity_id: sessionId, origin: 'created' }],
            'done',
          )
        } else {
          bump('session.skip-existing')
        }

        ss.photos.forEach((p) => checkLocalFile(p.src, sKey))
        await importLeaves(
          'photo',
          'archive_photos',
          ss.photos.map((p, i) => ({
            key: legacyKey.photo(sc.slug, sa.slug, ss.slug, p.src),
            row: (id) => ({
              id,
              session_id: sessionId,
              original_url: p.src,
              display_url: p.src,
              thumbnail_url: null,
              alt: p.alt ?? '',
              caption: p.caption ?? null,
              wide: p.wide ?? false,
              width: p.width ?? null,
              height: p.height ?? null,
              sort_order: i,
            }),
          })),
        )
        await importLeaves(
          'video',
          'archive_session_videos',
          sessionVideos(ss).map((v, i) => ({
            key: legacyKey.video(sc.slug, sa.slug, ss.slug, i),
            row: (id) => ({ id, session_id: sessionId, ...v, sort_order: i }),
          })),
        )
      }

      // Publish only an album this script created and that is still pending.
      if (APPLY) {
        await must(db.from('archive_albums').update({ is_published: true }).eq('id', albumId), 'publish album')
      }
      await ledgerWrite(
        [{ legacy_key: aKey, entity_type: 'album', entity_id: albumId, origin: 'created' }],
        'done',
      )
      bump('album.publish')
      console.log(`+ album ${sc.slug}/${sa.slug} (${sa.sessions.length} sessions)`)
    }
  }

  console.log('\nSummary:')
  for (const [k, v] of Object.entries(counts).sort()) console.log(`  ${k.padEnd(26)} ${v}`)
  if (warnings.length) {
    console.log(`\nWarnings (${warnings.length}):`)
    for (const w of warnings) console.log(`  ! ${w}`)
  }
  if (!APPLY) console.log(`\nDry run only. To write: pnpm migrate:archive --apply --confirm=${projectRef}`)
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
})
