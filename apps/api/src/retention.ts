import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { pool } from './db.js'
import { mediaDir } from './media.js'

const run = promisify(execFile)

/** Delete an event's copy on Google Drive. No-op unless DRIVE_REMOTE is set (e.g. `gdrive:SnapFind/media`). */
let drivePurger = async (eventId: string) => {
  const remote = process.env.DRIVE_REMOTE
  if (!remote) return
  try {
    await run(process.env.RCLONE_BIN ?? 'rclone', ['purge', `${remote.replace(/\/$/, '')}/${eventId}`], { timeout: 120_000 })
  } catch (e: any) {
    if (e.code === 3) return // rclone exit 3 = directory not found: nothing to purge
    throw e
  }
}
export const setDrivePurger = (fn: typeof drivePurger) => { drivePurger = fn } // tests

/** Delete everything stored for an event outside the DB. Drive first: if it fails we stop and the event stays retryable. */
export async function removeEventFiles(eventId: string) {
  await drivePurger(eventId)
  await rm(path.join(mediaDir(), eventId), { recursive: true, force: true })
}

/** Retention: delete events past expires_at (rows cascade). One failing event doesn't block the rest. */
export async function purgeExpired(log: (m: string) => void = console.log) {
  const { rows } = await pool.query('SELECT id, slug FROM events WHERE expires_at IS NOT NULL AND expires_at <= now()')
  let purged = 0
  for (const e of rows) {
    try {
      await removeEventFiles(e.id)
      await pool.query('DELETE FROM events WHERE id=$1', [e.id])
      purged++
      log(`retention: purged event ${e.slug}`)
    } catch (err) {
      log(`retention: FAILED to purge ${e.slug}, will retry: ${err}`)
    }
  }
  return purged
}
