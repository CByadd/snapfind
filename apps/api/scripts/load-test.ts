// End-to-end search load test against a RUNNING stack (db + api + face-svc).
//   npx tsx --env-file=.env apps/api/scripts/load-test.ts <slug> <selfie.jpg> [requests=100] [concurrency=8] [extraFaces=30000]
// Seeds `extraFaces` random faces into the event (one dummy photo) so the vector scan has realistic size, then removes them.
// Start the API with SEARCH_RATE_PER_MIN set high, or the rate limiter will (correctly) answer 429.
import { readFileSync } from 'node:fs'
import pg from 'pg'

const [slug, selfiePath, reqs = '100', conc = '8', extra = '30000'] = process.argv.slice(2)
if (!slug || !selfiePath) throw new Error('usage: load-test.ts <slug> <selfie.jpg> [requests] [concurrency] [extraFaces]')
const api = process.env.API_URL ?? 'http://localhost:3000'
const selfie = readFileSync(selfiePath)

const db = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 })
const { rows: [ev] } = await db.query('SELECT id FROM events WHERE slug=$1', [slug])
if (!ev) throw new Error('unknown event slug')
const { rows: [m] } = await db.query(
  `INSERT INTO media (event_id, kind, content_hash, bytes) VALUES ($1,'photo','loadtest-seed',1) RETURNING id`, [ev.id])
const vec = () => { const v = Array.from({ length: 512 }, () => Math.random() - 0.5); const n = Math.hypot(...v); return `[${v.map((x) => x / n).join(',')}]` }
try {
  for (let done = 0; done < Number(extra); done += 500) {
    const n = Math.min(500, Number(extra) - done)
    const vals: string[] = [], params: unknown[] = [ev.id, m.id]
    for (let i = 0; i < n; i++) { params.push(vec()); vals.push(`($1,$2,$${params.length}::vector,0,0,1,1,0.9)`) }
    await db.query(`INSERT INTO faces (event_id,media_id,embedding,x,y,w,h,score) VALUES ${vals.join(',')}`, params)
  }
  const { rows: [{ n }] } = await db.query('SELECT count(*)::int n FROM faces WHERE event_id=$1', [ev.id])
  console.log(`event has ${n} faces; ${reqs} searches, concurrency ${conc}`)

  const lat: number[] = [], status: Record<string, number> = {}
  let next = 0
  const one = async () => {
    const form = new FormData()
    form.append('selfie', new Blob([new Uint8Array(selfie)]), 's.jpg')
    const t = performance.now()
    const r = await fetch(`${api}/api/public/events/${slug}/search`, { method: 'POST', body: form })
    await r.arrayBuffer()
    status[r.status] = (status[r.status] ?? 0) + 1
    if (r.ok) lat.push(performance.now() - t)
  }
  const t0 = performance.now()
  await Promise.all(Array.from({ length: Number(conc) }, async () => { while (next++ < Number(reqs)) await one() }))
  const wall = (performance.now() - t0) / 1000
  lat.sort((a, b) => a - b)
  const q = (p: number) => lat[Math.min(lat.length - 1, Math.floor(lat.length * p))]?.toFixed(0)
  console.log(`status counts ${JSON.stringify(status)} | ${(Number(reqs) / wall).toFixed(2)} req/s overall`)
  console.log(`successful latency ms: p50 ${q(0.5)} p95 ${q(0.95)} max ${q(0.999)}`)
} finally {
  await db.query('DELETE FROM media WHERE id=$1', [m.id]) // faces cascade
  await db.end()
}
