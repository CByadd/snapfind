import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
process.env.NODE_ENV = 'test'
process.env.LOGIN_RATE_PER_MIN = '1000'; process.env.SEARCH_RATE_PER_MIN = '1000' // rate-limit test lowers these
// Self-contained throwaway Postgres (PGlite + pgvector, in memory): tests never touch the dev DB
import { PGlite } from '@electric-sql/pglite'
import { vector } from '@electric-sql/pglite-pgvector'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
const pg = await PGlite.create({ extensions: { vector } })
const pgServer = new PGLiteSocketServer({ db: pg, port: 54329, host: '127.0.0.1', maxConnections: 10 })
await pgServer.start()
process.env.DATABASE_URL = 'postgres://postgres:postgres@127.0.0.1:54329/postgres'
import * as require_fs from 'node:fs'
import { mkdtempSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
process.env.MEDIA_DIR = mkdtempSync(path.join(tmpdir(), 'snapfind-test-'))
const { migrate } = await import('../src/migrate.js')
const { buildApp } = await import('../src/app.js')
const { pool } = await import('../src/db.js')

const app = await buildApp()
const call = (method: any, url: string, payload?: any, token?: string) =>
  app.inject({ method, url, payload, headers: token ? { authorization: `Bearer ${token}` } : {} })
const login = async (email: string) =>
  (await call('POST', '/api/auth/login', { email, password: 'password1' })).json().token

before(async () => {
  await migrate()
  await pool.query('TRUNCATE users CASCADE')
})
after(async () => { await app.close(); await pgServer.stop(); await pg.close() })

test('phase 1 flow: auth, event CRUD, isolation, public endpoint', async () => {
  const reg = (email: string, token?: string) =>
    call('POST', '/api/auth/register', { email, password: 'password1', name: email }, token)

  // first register = SUPER_ADMIN; later ones need an admin token
  let r = await reg('a@x.com')
  assert.equal(r.statusCode, 201); assert.equal(r.json().role, 'SUPER_ADMIN')
  assert.equal((await reg('b@x.com')).statusCode, 401)
  assert.equal((await call('POST', '/api/auth/login', { email: 'a@x.com', password: 'wrongpass1' })).statusCode, 401)
  const admin = await login('a@x.com')

  assert.equal((await reg('p1@x.com', admin)).json().role, 'PHOTOGRAPHER')
  assert.equal((await reg('p2@x.com', admin)).statusCode, 201)
  assert.equal((await reg('p1@x.com', admin)).statusCode, 409)
  const p1 = await login('p1@x.com'), p2 = await login('p2@x.com')
  assert.equal((await reg('c@x.com', p1)).statusCode, 403)

  // event CRUD
  assert.equal((await call('GET', '/api/events')).statusCode, 401)
  r = await call('POST', '/api/events', { name: 'HCT Cultural Fest 2026' }, p1)
  assert.equal(r.statusCode, 201)
  const ev = r.json()
  assert.equal(ev.slug, 'hct-cultural-fest-2026'); assert.ok(ev.expiresAt)
  assert.equal((await call('POST', '/api/events', { name: 'x', slug: ev.slug }, p2)).statusCode, 409)
  assert.equal((await call('POST', '/api/events', { name: 'x', retentionDays: 5 }, p1)).statusCode, 400)

  // isolation: p2 can't see/modify/delete p1's event; admin can see it
  assert.equal((await call('GET', `/api/events/${ev.id}`, undefined, p2)).statusCode, 404)
  assert.equal((await call('PATCH', `/api/events/${ev.id}`, { name: 'hax' }, p2)).statusCode, 404)
  assert.equal((await call('DELETE', `/api/events/${ev.id}`, undefined, p2)).statusCode, 404)
  assert.equal((await call('GET', '/api/events', undefined, p2)).json().length, 0)
  assert.equal((await call('GET', `/api/events/${ev.id}`, undefined, admin)).statusCode, 200)

  // public endpoint hidden until READY; retention "never" clears expiry
  assert.equal((await call('GET', `/api/public/events/${ev.slug}`)).statusCode, 404)
  r = await call('PATCH', `/api/events/${ev.id}`, { status: 'READY', searchEnabled: true, retentionDays: null }, p1)
  assert.equal(r.json().expiresAt, null)
  r = await call('GET', `/api/public/events/${ev.slug}`)
  assert.deepEqual(Object.keys(r.json()).sort(), ['description', 'expiresAt', 'name', 'searchEnabled', 'slug'])

  // expired events disappear from the public endpoint
  await pool.query(`UPDATE events SET expires_at = now() - interval '1 day' WHERE id=$1`, [ev.id])
  assert.equal((await call('GET', `/api/public/events/${ev.slug}`)).statusCode, 404)

  assert.equal((await call('DELETE', `/api/events/${ev.id}`, undefined, p1)).statusCode, 204)
})

// ---- phase 2: media upload / serving
function multipart(parts: { name: string; value: string | Buffer; filename?: string }[]) {
  const boundary = '----t' + randomBytes(8).toString('hex')
  const chunks: Buffer[] = []
  for (const p of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${p.name}"` +
      (p.filename ? `; filename="${p.filename}"\r\nContent-Type: application/octet-stream` : '') + '\r\n\r\n'))
    chunks.push(Buffer.from(p.value), Buffer.from('\r\n'))
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`))
  return { payload: Buffer.concat(chunks), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } }
}
const jpeg = () => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(64)])
const mp4 = () => Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), randomBytes(64)])
const hashOf = (b: Buffer) => createHash('sha256').update(b).digest('hex')

test('phase 2 flow: upload tokens, idempotent upload, validation, serving, cleanup', async () => {
  const p1 = await login('p1@x.com'), p2 = await login('p2@x.com')
  const ev = (await call('POST', '/api/events', { name: 'Media Event' }, p1)).json()
  const other = (await call('POST', '/api/events', { name: 'Other Event' }, p1)).json()
  const url = `/api/events/${ev.id}/media`

  // tokens: only the owner can mint one
  assert.equal((await call('POST', `/api/events/${ev.id}/upload-token`, undefined, p2)).statusCode, 404)
  const token = (await call('POST', `/api/events/${ev.id}/upload-token`, undefined, p1)).json().token
  const otherToken = (await call('POST', `/api/events/${other.id}/upload-token`, undefined, p1)).json().token

  const upload = (eventUrl: string, tok: string | undefined, parts: Parameters<typeof multipart>[0]) => {
    const m = multipart(parts)
    return app.inject({ method: 'POST', url: eventUrl, payload: m.payload,
      headers: { ...m.headers, ...(tok ? { 'x-upload-token': tok } : {}) } })
  }
  const photo = (file = jpeg(), thumb: Buffer | null = jpeg(), kind = 'photo') => [
    { name: 'meta', value: JSON.stringify({ kind, hash: hashOf(file), width: 100, height: 50, faceCount: 2 }) },
    { name: 'file', value: file, filename: 'a.jpg' },
    ...(thumb ? [{ name: 'thumb', value: thumb, filename: 't.jpg' }] : []),
  ]

  // auth: missing / wrong / other-event token / JWT are all rejected
  assert.equal((await upload(url, undefined, photo())).statusCode, 401)
  assert.equal((await upload(url, 'nope', photo())).statusCode, 401)
  assert.equal((await upload(url, otherToken, photo())).statusCode, 401)
  assert.equal((await upload(url, p1, photo())).statusCode, 401)

  // validation
  const f = jpeg()
  assert.equal((await upload(url, token, [photo(f)[1], photo(f)[0]])).statusCode, 400)      // file before meta
  assert.equal((await upload(url, token, photo(f, null))).statusCode, 400)                   // photo without thumb
  assert.equal((await upload(url, token, photo(Buffer.from('not a jpeg at all')))).statusCode, 415)
  assert.equal((await upload(url, token, [{ name: 'meta', value: '{"kind":"photo","hash":"zz"}' },
    { name: 'file', value: f, filename: 'a.jpg' }])).statusCode, 400)                        // bad hash

  // idempotent: same 3 photos twice -> 3 rows, second pass reports existed
  const files = [jpeg(), jpeg(), jpeg()]
  for (const x of files) assert.equal((await upload(url, token, photo(x))).statusCode, 201)
  for (const x of files) {
    const r = await upload(url, token, photo(x))
    assert.equal(r.statusCode, 200); assert.equal(r.json().existed, true)
  }
  assert.equal((await upload(url, token, photo(mp4(), null, 'video'))).statusCode, 201)

  // admin list: owner only, no leaked internals
  const list = await call('GET', url, undefined, p1)
  assert.equal(list.json().total, 4)
  assert.equal((await call('GET', url, undefined, p2)).statusCode, 404)
  const first = list.json().items.find((i: any) => i.kind === 'photo')
  assert.equal(first.thumb.startsWith(`/media/${ev.id}/thumb_`), true)

  // served files: cacheable, no traversal
  const got = await app.inject({ method: 'GET', url: first.thumb })
  assert.equal(got.statusCode, 200); assert.match(String(got.headers['cache-control']), /immutable/)
  assert.notEqual((await app.inject({ method: 'GET', url: '/media/..%2f..%2f.env' })).statusCode, 200)

  // revoked token stops working
  assert.equal((await call('DELETE', `/api/events/${ev.id}/upload-token`, undefined, p1)).statusCode, 204)
  assert.equal((await upload(url, token, photo())).statusCode, 401)

  // deleting the event removes its files
  const dir = path.join(process.env.MEDIA_DIR!, ev.id)
  assert.equal(existsSync(dir), true)
  assert.equal((await call('DELETE', `/api/events/${ev.id}`, undefined, p1)).statusCode, 204)
  assert.equal(existsSync(dir), false)
  assert.equal((await app.inject({ method: 'GET', url: first.url })).statusCode, 404)
})

// ---- phase 4: pgvector search
const unit = (v: number[]) => { const n = Math.hypot(...v); return v.map((x) => x / n) }
const rnd = () => unit(Array.from({ length: 512 }, () => Math.random() - 0.5))
// same "person": a small perturbation of a base vector (cosine ≈ 0.98)
const near = (v: number[], noise = 0.05) => unit(v.map((x) => x + (Math.random() - 0.5) * noise * 0.2))
const face = (embedding: number[], extra: object = {}) => ({ x: 1, y: 2, w: 50, h: 60, score: 0.9, embedding, ...extra })

test('phase 4 flow: embeddings stored, per-event search, ranking, dedupe, thresholds', async () => {
  const { searchEvent } = await import('../src/search.js')
  const p1 = await login('p1@x.com')
  const mk = async (name: string) => {
    const ev = (await call('POST', '/api/events', { name }, p1)).json()
    const token = (await call('POST', `/api/events/${ev.id}/upload-token`, undefined, p1)).json().token
    const put = (faces: object[], kind = 'photo') => {
      const file = kind === 'photo' ? jpeg() : mp4()
      const m = multipart([
        { name: 'meta', value: JSON.stringify({ kind, hash: hashOf(file), width: 10, height: 10, faces }) },
        { name: 'file', value: file, filename: 'f' },
        ...(kind === 'photo' ? [{ name: 'thumb', value: jpeg(), filename: 't' }] : []),
      ])
      return app.inject({ method: 'POST', url: `/api/events/${ev.id}/media`, payload: m.payload,
        headers: { ...m.headers, 'x-upload-token': token } })
    }
    return { ev, put }
  }
  const A = rnd(), B = rnd(), C = rnd()
  const evA = await mk('Search A'), evB = await mk('Search B')

  // validation: wrong dimension / not unit length / bad score are rejected, and nothing is stored
  assert.equal((await evA.put([face([1, 0, 0])])).statusCode, 400)
  assert.equal((await evA.put([face(A.map((x) => x * 2))])).statusCode, 400)
  assert.equal((await evA.put([face(A, { score: 7 })])).statusCode, 400)
  assert.equal((await pool.query('SELECT count(*)::int n FROM faces WHERE event_id=$1', [evA.ev.id])).rows[0].n, 0)

  // photo1 has A and B together; photo2 has A again (sharper); photo3 only C; video has A twice
  const r1 = await evA.put([face(A), face(B)])
  assert.equal(r1.statusCode, 201)
  const photo1 = r1.json().id
  const photo2 = (await evA.put([face(near(A, 0.5))])).json().id
  const photo3 = (await evA.put([face(C)])).json().id
  const vid = (await evA.put([face(near(A), { startMs: 12000, endMs: 15000 }), face(near(A), { startMs: 95000, endMs: 99000 })], 'video')).json().id
  // the same A also exists in ANOTHER event; it must never show up in event A's results
  await evB.put([face(A)])

  const res = await searchEvent(evA.ev.id, A, 0.5)
  const ids = res.map((m) => m.mediaId)
  assert.deepEqual([...ids].sort(), [photo1, photo2, vid].sort(), 'A found in photo1, photo2, video; not photo3')
  assert.ok(!ids.includes(photo3))
  assert.equal(new Set(ids).size, ids.length, 'one row per media item')
  assert.ok(res.every((m, i) => i === 0 || res[i - 1].similarity >= m.similarity), 'ranked by similarity desc')
  assert.equal(res[0].mediaId, photo1, 'exact match ranks first')
  assert.ok(res[0].similarity > 0.999)
  assert.deepEqual(res.find((m) => m.mediaId === vid)!.moments.map((x) => x.startMs), [12000, 95000])

  // photo1 holds two people but is returned once; searching B finds only photo1
  assert.deepEqual((await searchEvent(evA.ev.id, B, 0.5)).map((m) => m.mediaId), [photo1])
  // unknown person -> nothing; impossible threshold -> nothing; event isolation both ways
  assert.equal((await searchEvent(evA.ev.id, rnd(), 0.5)).length, 0)
  assert.equal((await searchEvent(evA.ev.id, A, 1.01)).length, 0)
  assert.equal((await searchEvent(evB.ev.id, A, 0.5)).length, 1)
  assert.equal((await searchEvent(evB.ev.id, C, 0.0)).filter((m) => m.mediaId === photo3).length, 0)

  // idempotent re-upload doesn't duplicate faces; deleting the event removes them
  const before = (await pool.query('SELECT count(*)::int n FROM faces WHERE event_id=$1', [evA.ev.id])).rows[0].n
  assert.equal(before, 6)
  assert.equal((await call('DELETE', `/api/events/${evA.ev.id}`, undefined, p1)).statusCode, 204)
  assert.equal((await pool.query('SELECT count(*)::int n FROM faces WHERE event_id=$1', [evA.ev.id])).rows[0].n, 0)
  assert.equal((await pool.query('SELECT count(*)::int n FROM faces WHERE event_id=$1', [evB.ev.id])).rows[0].n, 1)

  // admin list never exposes embeddings
  const list = await call('GET', `/api/events/${evB.ev.id}/media`, undefined, p1)
  assert.equal(JSON.stringify(list.json()).includes('embedding'), false)
})


// ---- phase 5 (server side): finalize verification
test('finalize: counts must match before the event becomes READY', async () => {
  const p1 = await login('p1@x.com')
  const ev = (await call('POST', '/api/events', { name: 'Finalize Me' }, p1)).json()
  const token = (await call('POST', `/api/events/${ev.id}/upload-token`, undefined, p1)).json().token
  const fin = (body: object, tok: string | null = token) =>
    app.inject({ method: 'POST', url: `/api/events/${ev.id}/finalize`, payload: body,
      headers: tok ? { 'x-upload-token': tok } : {} })
  const status = async () => (await call('GET', `/api/events/${ev.id}`, undefined, p1)).json()

  assert.equal((await fin({ photos: 0, videos: 0, faces: 0 }, null)).statusCode, 401)
  assert.equal((await status()).status, 'DRAFT')

  const file = jpeg()
  const m = multipart([
    { name: 'meta', value: JSON.stringify({ kind: 'photo', hash: hashOf(file), width: 10, height: 10, faces: [face(rnd()), face(rnd())] }) },
    { name: 'file', value: file, filename: 'f' }, { name: 'thumb', value: jpeg(), filename: 't' }])
  assert.equal((await app.inject({ method: 'POST', url: `/api/events/${ev.id}/media`, payload: m.payload,
    headers: { ...m.headers, 'x-upload-token': token } })).statusCode, 201)
  assert.equal((await status()).status, 'PROCESSING', 'first upload moves DRAFT -> PROCESSING')

  const bad = await fin({ photos: 1, videos: 0, faces: 3 })       // processor thinks 3 faces, server has 2
  assert.equal(bad.statusCode, 409); assert.equal(bad.json().server.faces, 2)
  assert.equal((await status()).status, 'PROCESSING')
  assert.equal((await fin({ photos: 1, videos: 0, faces: 2 })).statusCode, 200)
  const done = await status()
  assert.equal(done.status, 'READY'); assert.equal(done.searchEnabled, true)
  assert.equal((await call('GET', `/api/public/events/${ev.slug}`)).statusCode, 200)

  // dashboard numbers + backup indicator
  assert.deepEqual((await call('GET', `/api/events/${ev.id}/status`, undefined, p1)).json(),
    { status: 'READY', searches: 0, photos: 1, videos: 0, faces: 2 })
  assert.equal((await call('GET', `/api/events/${ev.id}/status`, undefined, await login('p2@x.com'))).statusCode, 404)
  assert.equal((await call('GET', '/api/backup-status', undefined, p1)).json().configured, false)
  const stamp = path.join(process.env.MEDIA_DIR!, '..', `stamp-${Date.now()}`)
  require_fs.writeFileSync(stamp, 'ok'); process.env.BACKUP_STAMP_FILE = stamp
  const bs = (await call('GET', '/api/backup-status', undefined, p1)).json()
  assert.equal(bs.configured, true); assert.ok(Date.now() - Date.parse(bs.lastBackup) < 60_000)
  delete process.env.BACKUP_STAMP_FILE
})


// ---- phase 6: public selfie search (face-svc faked by a tiny HTTP server)
import http from 'node:http'
test('public search: gating, validation, face selection, results shape, privacy', async () => {
  let svc: { status: number; faces: object[] } = { status: 200, faces: [] }
  let svcCalls = 0
  const fake = http.createServer((req, res) => {
    svcCalls++
    req.resume().on('end', () => { res.writeHead(svc.status, { 'content-type': 'application/json' }); res.end(JSON.stringify({ faces: svc.faces })) })
  })
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r))
  process.env.FACE_SVC_URL = `http://127.0.0.1:${(fake.address() as any).port}`
  try {
    const p1 = await login('p1@x.com')
    const ev = (await call('POST', '/api/events', { name: 'Public Search' }, p1)).json()
    const token = (await call('POST', `/api/events/${ev.id}/upload-token`, undefined, p1)).json().token
    const put = (faces: object[], kind = 'photo') => {
      const file = kind === 'photo' ? jpeg() : mp4()
      const m = multipart([
        { name: 'meta', value: JSON.stringify({ kind, hash: hashOf(file), width: 10, height: 10, faces }) },
        { name: 'file', value: file, filename: 'f' },
        ...(kind === 'photo' ? [{ name: 'thumb', value: jpeg(), filename: 't' }] : [])])
      return app.inject({ method: 'POST', url: `/api/events/${ev.id}/media`, payload: m.payload, headers: { ...m.headers, 'x-upload-token': token } })
    }
    const me = rnd(), other = rnd()
    const best = (await put([face(me), face(other)])).json().id
    const second = (await put([face(near(me, 0.5))])).json().id
    await put([face(other)])
    const vid = (await put([face(near(me), { startMs: 7000, endMs: 9000 })], 'video')).json().id

    const search = (body: Buffer = jpeg(), slug = ev.slug, mime = 'image/jpeg') => {
      const m = multipart([{ name: 'selfie', value: body, filename: 's.jpg' }])
      return app.inject({ method: 'POST', url: `/api/public/events/${slug}/search`, payload: m.payload, headers: m.headers })
    }
    const one = (emb: number[], w = 100, h = 100) => ({ x: 0, y: 0, w, h, score: 0.99, embedding: emb })

    // gating: event not READY / search disabled / unknown slug -> 404, and face-svc is never called
    svc = { status: 200, faces: [one(me)] }
    assert.equal((await search()).statusCode, 404)
    await call('PATCH', `/api/events/${ev.id}`, { status: 'READY' }, p1)
    await call('PATCH', `/api/events/${ev.id}`, { searchEnabled: false }, p1)
    assert.equal((await search()).statusCode, 404)
    assert.equal((await search(jpeg(), 'no-such-event')).statusCode, 404)
    assert.equal(svcCalls, 0)
    await call('PATCH', `/api/events/${ev.id}`, { searchEnabled: true }, p1)

    // input validation happens before face-svc is called
    assert.equal((await search(Buffer.from('GIF89a not allowed'))).statusCode, 415)
    assert.equal((await search(Buffer.concat([jpeg(), Buffer.alloc(6 << 20)]))).statusCode, 413)
    assert.equal(svcCalls, 0)

    // face selection rules
    svc = { status: 200, faces: [] }
    let r = await search(); assert.equal(r.statusCode, 422); assert.equal(r.json().code, 'NO_FACE')
    svc = { status: 200, faces: [one(me, 100, 100), one(other, 90, 90)] }
    r = await search(); assert.equal(r.statusCode, 422); assert.equal(r.json().code, 'MULTIPLE_FACES')
    svc = { status: 503, faces: [] }
    r = await search(); assert.equal(r.statusCode, 503); assert.equal(r.json().code, 'BUSY')
    svc = { status: 400, faces: [] }
    assert.equal((await search()).statusCode, 422)

    // success: dominant face wins over a small background face
    svc = { status: 200, faces: [one(me, 200, 200), one(other, 40, 40)] }
    r = await search()
    assert.equal(r.statusCode, 200)
    const body = r.json()
    assert.deepEqual(body.photos.map((p: any) => p.id), [best, second], 'photos ranked by similarity, deduped')
    assert.ok(body.photos[0].score > body.photos[1].score)
    assert.match(body.photos[0].url, /^\/media\/.+\.jpg$/); assert.match(body.photos[0].thumb, /thumb_/)
    assert.deepEqual(body.videos.map((v: any) => [v.id, v.moments]), [[vid, [{ startMs: 7000, thumb: null }]]])
    assert.equal(JSON.stringify(body).includes('embedding'), false)

    // a stranger gets an empty (not an error) result; counter counts completed searches
    svc = { status: 200, faces: [one(rnd())] }
    r = await search(); assert.equal(r.statusCode, 200); assert.deepEqual(r.json(), { photos: [], videos: [] })
    assert.equal((await call('GET', `/api/events/${ev.id}`, undefined, p1)).json().searchCount, 2)

    // nothing from the selfie is written to the media dir
    const { readdirSync } = await import('node:fs')
    assert.equal(readdirSync(path.join(process.env.MEDIA_DIR!, ev.id)).some((f) => f.startsWith('.tmp-')), false)
    assert.equal(readdirSync(path.join(process.env.MEDIA_DIR!, ev.id)).length, 7) // 3 photos x2 + 1 video
  } finally {
    fake.close()
  }
})



// ---- phase 7: rate limits, secrets, retention
test('rate limits are per IP and per route', async () => {
  process.env.LOGIN_RATE_PER_MIN = '3'; process.env.SEARCH_RATE_PER_MIN = '3'
  try {
    const login = (ip: string) => app.inject({ method: 'POST', url: '/api/auth/login', remoteAddress: ip,
      payload: { email: 'nobody@x.com', password: 'whatever12' } })
    const codes = []
    for (let i = 0; i < 5; i++) codes.push((await login('10.1.1.1')).statusCode)
    assert.deepEqual(codes, [401, 401, 401, 429, 429])
    assert.equal((await login('10.1.1.2')).statusCode, 401, 'another IP is unaffected')

    const m = multipart([{ name: 'selfie', value: jpeg(), filename: 's.jpg' }])
    const search = (ip: string) => app.inject({ method: 'POST', url: '/api/public/events/nope/search', remoteAddress: ip, payload: m.payload, headers: m.headers })
    const s = []
    for (let i = 0; i < 4; i++) s.push((await search('10.2.2.2')).statusCode)
    assert.deepEqual(s, [404, 404, 404, 429])
  } finally {
    process.env.LOGIN_RATE_PER_MIN = '1000'; process.env.SEARCH_RATE_PER_MIN = '1000'
  }
})

test('production refuses a weak JWT secret', async () => {
  const [env, secret] = [process.env.NODE_ENV, process.env.JWT_SECRET]
  try {
    process.env.NODE_ENV = 'production'; process.env.JWT_SECRET = 'short'
    await assert.rejects(() => buildApp(), /at least 32/)
  } finally { process.env.NODE_ENV = env; process.env.JWT_SECRET = secret }
})

test('retention: expired events are purged (rows, files, Drive copy); failures retry', async () => {
  const { purgeExpired, setDrivePurger } = await import('../src/retention.js')
  const p1 = await login('p1@x.com')
  const mk = async (name: string) => {
    const ev = (await call('POST', '/api/events', { name }, p1)).json()
    const token = (await call('POST', `/api/events/${ev.id}/upload-token`, undefined, p1)).json().token
    const file = jpeg()
    const m = multipart([
      { name: 'meta', value: JSON.stringify({ kind: 'photo', hash: hashOf(file), width: 1, height: 1, faces: [face(rnd())] }) },
      { name: 'file', value: file, filename: 'f' }, { name: 'thumb', value: jpeg(), filename: 't' }])
    await app.inject({ method: 'POST', url: `/api/events/${ev.id}/media`, payload: m.payload, headers: { ...m.headers, 'x-upload-token': token } })
    return ev
  }
  const old = await mk('Old Event'), fresh = await mk('Fresh Event')
  await pool.query(`UPDATE events SET expires_at = now() - interval '1 hour' WHERE id=$1`, [old.id])
  const dirOf = (id: string) => path.join(process.env.MEDIA_DIR!, id)
  const count = async (id: string) => (await pool.query(
    'SELECT (SELECT count(*) FROM events WHERE id=$1)::int e, (SELECT count(*) FROM media WHERE event_id=$1)::int m, (SELECT count(*) FROM faces WHERE event_id=$1)::int f', [id])).rows[0]

  // Drive purge fails -> nothing is deleted for that event (so the Drive copy is never orphaned)
  const purged: string[] = []
  setDrivePurger(async () => { throw new Error('drive down') })
  assert.equal(await purgeExpired(() => {}), 0)
  assert.deepEqual(await count(old.id), { e: 1, m: 1, f: 1 })
  assert.equal(existsSync(dirOf(old.id)), true)

  // Drive back -> purged everywhere; the unexpired event is untouched
  setDrivePurger(async (id) => { purged.push(id) })
  assert.equal(await purgeExpired(() => {}), 1)
  assert.deepEqual(purged, [old.id])
  assert.deepEqual(await count(old.id), { e: 0, m: 0, f: 0 })
  assert.equal(existsSync(dirOf(old.id)), false)
  assert.deepEqual(await count(fresh.id), { e: 1, m: 1, f: 1 })
  assert.equal(existsSync(dirOf(fresh.id)), true)

  // manual delete uses the same path: Drive failure -> 500 and the event is still there
  setDrivePurger(async () => { throw new Error('drive down') })
  assert.equal((await call('DELETE', `/api/events/${fresh.id}`, undefined, p1)).statusCode, 500)
  assert.equal((await count(fresh.id)).e, 1)
  setDrivePurger(async () => {})
  assert.equal((await call('DELETE', `/api/events/${fresh.id}`, undefined, p1)).statusCode, 204)
  assert.deepEqual(await count(fresh.id), { e: 0, m: 0, f: 0 })
})




// ---- phase 10: video appearances with per-appearance thumbnails
test('video: appearances carry thumbnails; bad thumbnails rejected', async () => {
  const { searchEvent } = await import('../src/search.js')
  const p1 = await login('p1@x.com')
  const ev = (await call('POST', '/api/events', { name: 'Video Event' }, p1)).json()
  const token = (await call('POST', `/api/events/${ev.id}/upload-token`, undefined, p1)).json().token
  const me = rnd()
  const faces = [face(me, { startMs: 1000, endMs: 4000 }), face(near(me), { startMs: 60000, endMs: 63000 })]
  const send = (parts: { name: string; value: string | Buffer; filename?: string }[]) => {
    const m = multipart(parts)
    return app.inject({ method: 'POST', url: `/api/events/${ev.id}/media`, payload: m.payload, headers: { ...m.headers, 'x-upload-token': token } })
  }
  const video = mp4()
  const meta = { name: 'meta', value: JSON.stringify({ kind: 'video', hash: hashOf(video), width: 1920, height: 1080, durationMs: 90000, faces }) }
  const file = { name: 'file', value: video, filename: 'v.mp4' }

  // thumb for a face that doesn't exist / not a JPEG -> rejected, nothing stored
  assert.equal((await send([meta, file, { name: 'ft_5', value: jpeg(), filename: 'x' }])).statusCode, 400)
  assert.equal((await send([meta, file, { name: 'ft_0', value: Buffer.from('nope'), filename: 'x' }])).statusCode, 415)
  assert.equal((await pool.query('SELECT count(*)::int n FROM media WHERE event_id=$1', [ev.id])).rows[0].n, 0)

  // only appearance 0 has a thumbnail
  const r = await send([meta, file, { name: 'ft_0', value: jpeg(), filename: 'x' }])
  assert.equal(r.statusCode, 201)
  const res = await searchEvent(ev.id, me, 0.5)
  assert.equal(res.length, 1)
  assert.deepEqual(res[0].moments.map((m) => [m.startMs, m.thumb]), [[1000, true], [60000, false]])
  const t = await app.inject({ method: 'GET', url: `/media/${ev.id}/f/${res[0].moments[0].faceId}.jpg` })
  assert.equal(t.statusCode, 200)

  // idempotent re-upload doesn't duplicate or leave temp files
  assert.equal((await send([meta, file, { name: 'ft_0', value: jpeg(), filename: 'x' }])).json().existed, true)
  const { readdirSync } = await import('node:fs')
  const dir = path.join(process.env.MEDIA_DIR!, ev.id)
  assert.equal(readdirSync(dir).some((f) => f.startsWith('.tmp-')), false)
  assert.equal(readdirSync(path.join(dir, 'f')).length, 1)
})
