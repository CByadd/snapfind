import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { pool } from './db.js'

export async function migrate() {
  const dir = fileURLToPath(new URL('../migrations/', import.meta.url))
  await pool.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY)')
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    const c = await pool.connect()
    try {
      await c.query('BEGIN')
      await c.query('SELECT pg_advisory_xact_lock(42)') // concurrent starts don't race
      if (!(await c.query('SELECT 1 FROM schema_migrations WHERE name=$1', [f])).rowCount) {
        await c.query(readFileSync(dir + f, 'utf8'))
        await c.query('INSERT INTO schema_migrations VALUES ($1)', [f])
        console.log('applied', f)
      }
      await c.query('COMMIT')
    } catch (e) {
      await c.query('ROLLBACK')
      throw e
    } finally {
      c.release()
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await migrate()
  await pool.end()
}
