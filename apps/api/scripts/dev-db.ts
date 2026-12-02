// Dev-only Postgres (PGlite = Postgres in WASM, with pgvector). Production uses real Postgres + pgvector.
// Usage: npm run dev-db -w @snapfind/api     -> postgres://postgres:postgres@127.0.0.1:5433/postgres
import { PGlite } from '@electric-sql/pglite'
import { vector } from '@electric-sql/pglite-pgvector'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'

const db = await PGlite.create({ dataDir: process.env.PGLITE_DIR ?? 'E:/snapfind-pgdata', extensions: { vector } })
const server = new PGLiteSocketServer({ db, port: Number(process.env.PGLITE_PORT ?? 5433), host: '127.0.0.1', maxConnections: 10 })
await server.start()
console.log('dev-db listening on 127.0.0.1:' + (process.env.PGLITE_PORT ?? 5433))
for (const s of ['SIGINT', 'SIGTERM'] as const)
  process.on(s, async () => { await server.stop(); await db.close(); process.exit(0) })

