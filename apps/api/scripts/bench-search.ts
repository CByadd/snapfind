// Search latency with 30k synthetic faces in one event. NOTE: runs on PGlite (WASM), which is slower
// than native Postgres - treat as a worst-case bound; re-run on the Oracle box against real Postgres.
import { PGlite } from '@electric-sql/pglite'
import { vector } from '@electric-sql/pglite-pgvector'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'

const pg = await PGlite.create({ extensions: { vector } })
const srv = new PGLiteSocketServer({ db: pg, port: 54330, host: '127.0.0.1', maxConnections: 10 })
await srv.start()
process.env.DATABASE_URL = 'postgres://postgres:postgres@127.0.0.1:54330/postgres'
const { migrate } = await import('../src/migrate.js')
const { pool } = await import('../src/db.js')
const { searchEvent } = await import('../src/search.js')
await migrate()

const N = Number(process.argv[2] ?? 30000)
const { rows: [u] } = await pool.query(`INSERT INTO users (email,password_hash,name,role) VALUES ('b@b','x','b','SUPER_ADMIN') RETURNING id`)
const { rows: [ev] } = await pool.query(`INSERT INTO events (name,slug,owner_id) VALUES ('b','b',$1) RETURNING id`, [u.id])
const { rows: [m] } = await pool.query(`INSERT INTO media (event_id,kind,content_hash,bytes) VALUES ($1,'photo','h',1) RETURNING id`, [ev.id])
let have = (await pool.query('SELECT count(*)::int n FROM faces')).rows[0].n
const vec = () => { const v = Array.from({ length: 512 }, () => Math.random() - 0.5); const n = Math.hypot(...v); return `[${v.map((x) => x / n).join(',')}]` }
while (have < N) {
  const batch = Math.min(500, N - have)
  const vals: string[] = [], params: any[] = [ev.id, m.id]
  for (let i = 0; i < batch; i++) { params.push(vec()); vals.push(`($1,$2,$${params.length}::vector,0,0,1,1,0.9)`) }
  await pool.query(`INSERT INTO faces (event_id,media_id,embedding,x,y,w,h,score) VALUES ${vals.join(',')}`, params)
  have += batch
}
const q = JSON.parse(vec())
const times: number[] = []
for (let i = 0; i < 20; i++) { const t = performance.now(); await searchEvent(ev.id, q, 0.4); times.push(performance.now() - t) }
times.sort((a, b) => a - b)
console.log(`${have} faces: search p50 ${times[10].toFixed(0)} ms, max ${times[19].toFixed(0)} ms`)
await pool.end(); await srv.stop(); await pg.close()

