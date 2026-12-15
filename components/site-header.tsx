import { SiteHeaderClient } from '@/components/site-header-client'
import { getArchiveMenu } from '@/lib/archive-public'

export async function SiteHeader() {
  const archiveMenu = await getArchiveMenu()
  return <SiteHeaderClient archiveMenu={archiveMenu} />
}
