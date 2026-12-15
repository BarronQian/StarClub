-- Archive back-office: ledger for the one-off legacy (static lib/archive.ts) import.
--
-- The import script (scripts/migrate-archive.ts) records every row it creates or
-- adopts here, keyed by a stable legacy path such as
--   category:community
--   album:community/hundred-crew
--   session:community/hundred-crew/voyager
--   photo:community/hundred-crew/voyager//images/hc-1.jpg
-- so re-runs never duplicate rows, never re-create rows an admin deleted, and never
-- overwrite fields an admin edited. The public site also reads it to decide when an
-- old static album has been fully replaced by its database copy.
--
-- Safe to run more than once.

begin;

create table if not exists public.archive_legacy_imports (
  legacy_key text primary key,
  entity_type text not null
    check (entity_type in ('category', 'album', 'session', 'photo', 'video')),
  entity_id uuid not null,
  -- created: row was inserted by the import script
  -- adopted: a row with the same slug already existed (admin-made); left untouched
  origin text not null default 'created'
    check (origin in ('created', 'adopted')),
  -- pending: album inserted as draft, children still importing
  -- done:    import of this entity finished
  status text not null default 'pending'
    check (status in ('pending', 'done')),
  imported_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists archive_legacy_imports_entity_idx
  on public.archive_legacy_imports (entity_type, entity_id);

alter table public.archive_legacy_imports enable row level security;

-- Only trusted server code (service role) touches the ledger.
revoke all on public.archive_legacy_imports from anon, authenticated;
grant select, insert, update, delete on public.archive_legacy_imports to service_role;

-- Archive content tables are read and written exclusively through the service role
-- (lib/archive-db.ts, lib/archive-public.ts, /api/admin/archive/*). RLS is already
-- enabled with no policies; also drop the broad default grants so anon/authenticated
-- cannot TRUNCATE (which RLS does not cover) or write even if a policy is added later.
revoke insert, update, delete, truncate, references, trigger
  on public.archive_categories,
     public.archive_albums,
     public.archive_sessions,
     public.archive_session_videos,
     public.archive_photos
  from anon, authenticated;

commit;
