import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import multipart from '@fastify/multipart'
import fastifyStatic from '@fastify/static'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createWriteStream, mkdirSync } from 'node:fs'
import { mkdir, open, rename, rm, stat } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import path from 'node:path'
import { pool } from './db.js'

export const mediaDir = () => path.resolve(process.env.MEDIA_DIR ?? './data/media')

const MAX_BYTES = { photo: 25 << 20, video: 1 << 30 } // thumbs are held to the photo cap
// Public URLs for a media item (served from /media; relative so they work behind any host)
export const mediaUrls = (eventId: string, kind: string, hash: string) => ({
  url: `/media/${eventId}/${hash}${kind === 'photo' ? '.jpg' : '.mp4'}`,
  thumb: kind === 'photo' ? `/media/${eventId}/thumb_${hash}.jpg` : null,
})
export const faceThumbUrl = (eventId: string, faceId: string) => `/media/${eventId}/f/${faceId}.jpg`
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')
const fail = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode })

async function head(file: string) {
  const f = await open(file, 'r')
  try {
    const b = Buffer.alloc(12)
    await f.read(b, 0, 12, 0)
    return b
  } finally { await f.close() }
}
const isJpeg = (b: Buffer) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff
const isMp4 = (b: Buffer) => b.toString('latin1', 4, 8) === 'ftyp'

function int(v: unknown, max: number): number | null {
  if (v == null) return null
  if (!Number.isInteger(v) || (v as number) < 0 || (v as number) > max) throw fail(400, 'bad meta')
  return v as number
}
const reqInt = (v: unknown, max: number) => int(v, max) ?? (() => { throw fail(400, 'bad face') })()

type FaceIn = { x: number; y: number; w: number; h: number; score: number; embedding: number[]; startMs: number | null; endMs: number | null }

function parseFace(raw: unknown): FaceIn {
  const f = raw as Record<string, any>
  if (!f || typeof f !== 'object') throw fail(400, 'bad face')
  const e = f.embedding
  if (!Array.isArray(e) || e.length !== 512 || !e.every((v) => typeof v === 'number' && Number.isFinite(v)))
    throw fail(400, 'embedding must be 512 finite numbers')
  const norm = Math.hypot(...e)
  if (Math.abs(norm - 1) > 0.01) throw fail(400, 'embedding must be L2-normalised') // cosine search assumes unit vectors
  if (typeof f.score !== 'number' || !(f.score >= 0 && f.score <= 1)) throw fail(400, 'bad face.score')
  return { x: reqInt(f.x, 100000), y: reqInt(f.y, 100000), w: reqInt(f.w, 100000), h: reqInt(f.h, 100000), score: f.score,
    embedding: e, startMs: int(f.startMs, 86_400_000), endMs: int(f.endMs, 86_400_000) }
}

function parseMeta(raw: unknown) {
  const m = raw as Record<string, unknown>
  if (!m || typeof m !== 'object') throw fail(400, 'bad meta')
  if (m.kind !== 'photo' && m.kind !== 'video') throw fail(400, 'bad meta.kind')
  if (typeof m.hash !== 'string' || !/^[a-f0-9]{64}$/.test(m.hash)) throw fail(400, 'bad meta.hash')
  const faces = m.faces ?? []
  if (!Array.isArray(faces) || faces.length > 500) throw fail(400, 'bad meta.faces')
  return {
    kind: m.kind as 'photo' | 'video', hash: m.hash,
    width: int(m.width, 100000), height: int(m.height, 100000),
    durationMs: int(m.durationMs, 86_400_000), faces: faces.map(parseFace),
  }
}

export function registerMedia(
  app: FastifyInstance,
  auth: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>,
  scope: (u: FastifyRequest['user']) => string | null,
  idParams: object,
) {
  // meta carries the faces' embeddings (~5 KB each as JSON), so allow a larger text field than the 1 MB default
  app.register(multipart, { limits: { fileSize: MAX_BYTES.video, fieldSize: 4 << 20, files: 520, fields: 4, parts: 530 } })
  // ponytail: Fastify serves /media in dev; in production Caddy serves the same dir directly
  mkdirSync(mediaDir(), { recursive: true })
  app.register(fastifyStatic, {
    root: mediaDir(), prefix: '/media/', index: false, dotfiles: 'deny',
    cacheControl: false, setHeaders: (res) => res.setHeader('Cache-Control', 'public, max-age=31536000, immutable'),
  })

  // ---- upload tokens (photographer manages; processor uses)
  app.post('/api/events/:id/upload-token', { preHandler: auth, schema: { params: idParams } }, async (req: any, reply) => {
    const token = randomBytes(32).toString('hex')
    const r = await pool.query('UPDATE events SET upload_token_hash=$3 WHERE id=$1 AND ($2::uuid IS NULL OR owner_id=$2)',
      [req.params.id, scope(req.user), sha256(token)])
    return r.rowCount ? { token } : reply.code(404).send({ error: 'not found' }) // shown once; only the hash is stored
  })
  app.delete('/api/events/:id/upload-token', { preHandler: auth, schema: { params: idParams } }, async (req: any, reply) => {
    const r = await pool.query('UPDATE events SET upload_token_hash=NULL WHERE id=$1 AND ($2::uuid IS NULL OR owner_id=$2)',
      [req.params.id, scope(req.user)])
    return r.rowCount ? reply.code(204).send() : reply.code(404).send({ error: 'not found' })
  })

  const uploadAuth = async (req: any, reply: FastifyReply) => {
    const t = req.headers['x-upload-token']
    const ok = typeof t === 'string' &&
      (await pool.query('SELECT 1 FROM events WHERE id=$1 AND upload_token_hash=$2', [req.params.id, sha256(t)])).rowCount
    if (!ok) return reply.code(401).send({ error: 'unauthorized' })
  }

  // ---- idempotent upload: multipart `meta` (JSON, must come first), `file`, `thumb`
  app.post('/api/events/:id/media', { preHandler: uploadAuth, schema: { params: idParams } }, async (req: any, reply) => {
    const eventId: string = req.params.id
    const dir = path.join(mediaDir(), eventId)
    await mkdir(dir, { recursive: true })
    const tmp: Record<string, string> = {}
    let meta: ReturnType<typeof parseMeta> | undefined
    try {
      for await (const part of req.parts()) {
        if (part.type === 'field') {
          if (part.fieldname === 'meta' && !meta) {
            try { meta = parseMeta(JSON.parse(part.value)) } catch (e: any) { throw e.statusCode ? e : fail(400, 'bad meta') }
          }
          continue
        }
        if (!meta) throw fail(400, 'meta must precede files')
        // `ft_<n>`: best-frame thumbnail for appearance n of a video
        const isFt = meta.kind === 'video' && /^ft_\d{1,3}$/.test(part.fieldname)
        if (!(part.fieldname === 'file' || part.fieldname === 'thumb' || isFt) || tmp[part.fieldname]) {
          part.file.resume(); continue
        }
        const t = path.join(dir, `.tmp-${randomUUID()}`)
        tmp[part.fieldname] = t
        await pipeline(part.file, createWriteStream(t))
        const cap = part.fieldname === 'file' ? MAX_BYTES[meta.kind] : isFt ? 1 << 20 : MAX_BYTES.photo
        if (part.file.truncated || part.file.bytesRead > cap) throw fail(413, 'file too large')
      }
      if (!meta || !tmp.file) throw fail(400, 'meta and file are required')
      if (meta.kind === 'photo' && !tmp.thumb) throw fail(400, 'thumb is required for photos')
      const fileHead = await head(tmp.file)
      if (!(meta.kind === 'photo' ? isJpeg(fileHead) : isMp4(fileHead))) throw fail(415, 'unsupported file type')
      if (tmp.thumb && !isJpeg(await head(tmp.thumb))) throw fail(415, 'thumb must be a JPEG')
      for (const [k, t] of Object.entries(tmp)) {
        if (!k.startsWith('ft_')) continue
        if (Number(k.slice(3)) >= meta.faces.length) throw fail(400, `${k} has no matching face`)
        if (!isJpeg(await head(t))) throw fail(415, `${k} must be a JPEG`)
      }

      const base = path.join(dir, meta.hash)
      await rename(tmp.file, base + (meta.kind === 'photo' ? '.jpg' : '.mp4'))
      if (tmp.thumb) await rename(tmp.thumb, path.join(dir, `thumb_${meta.hash}.jpg`))
      const bytes = (await stat(base + (meta.kind === 'photo' ? '.jpg' : '.mp4'))).size
      // media row + its faces commit together; a retry of an existing hash changes nothing
      const c = await pool.connect()
      try {
        await c.query('BEGIN')
        const ins = await c.query(
          `INSERT INTO media (event_id, kind, content_hash, width, height, bytes, duration_ms, face_count)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (event_id, content_hash) DO NOTHING RETURNING id`,
          [eventId, meta.kind, meta.hash, meta.width, meta.height, bytes, meta.durationMs, meta.faces.length])
        if (!ins.rowCount) {
          const { rows: [row] } = await c.query('SELECT id FROM media WHERE event_id=$1 AND content_hash=$2', [eventId, meta.hash])
          await c.query('COMMIT')
          return { id: row.id, existed: true }
        }
        for (const [i, f] of meta.faces.entries()) {
          const ft = tmp[`ft_${i}`]
          const { rows: [fr] } = await c.query(
            `INSERT INTO faces (event_id, media_id, embedding, x, y, w, h, score, start_ms, end_ms, thumb)
             VALUES ($1,$2,$3::vector,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
            [eventId, ins.rows[0].id, `[${f.embedding.join(',')}]`, f.x, f.y, f.w, f.h, f.score, f.startMs, f.endMs, !!ft])
          if (ft) { // before COMMIT, so a thumb flagged in the DB always exists on disk
            await mkdir(path.join(dir, 'f'), { recursive: true })
            await rename(ft, path.join(dir, 'f', `${fr.id}.jpg`))
          }
        }
        await c.query(`UPDATE events SET status='PROCESSING', updated_at=now() WHERE id=$1 AND status='DRAFT'`, [eventId])
        await c.query('COMMIT')
        return reply.code(201).send({ id: ins.rows[0].id, existed: false })
      } catch (e) {
        await c.query('ROLLBACK')
        throw e
      } finally {
        c.release()
      }
    } finally {
      await Promise.all(Object.values(tmp).map((t) => rm(t, { force: true })))
    }
  })

  // ---- finalize: server compares its counts with what the processor believes it uploaded
  app.post('/api/events/:id/finalize', {
    preHandler: uploadAuth,
    schema: { params: idParams, body: { type: 'object', required: ['photos', 'videos', 'faces'], additionalProperties: false,
      properties: { photos: { type: 'integer', minimum: 0 }, videos: { type: 'integer', minimum: 0 }, faces: { type: 'integer', minimum: 0 } } } },
  }, async (req: any, reply) => {
    const { rows: [s] } = await pool.query(
      `SELECT count(*) FILTER (WHERE kind='photo')::int AS photos, count(*) FILTER (WHERE kind='video')::int AS videos,
              COALESCE(sum(face_count),0)::int AS faces FROM media WHERE event_id=$1`, [req.params.id])
    const local = req.body
    if (s.photos !== local.photos || s.videos !== local.videos || s.faces !== local.faces)
      return reply.code(409).send({ ok: false, server: s, local })
    await pool.query(`UPDATE events SET status='READY', search_enabled=true, updated_at=now() WHERE id=$1`, [req.params.id])
    return { ok: true, counts: s }
  })
  // ---- admin gallery
  app.get('/api/events/:id/media', {
    preHandler: auth,
    schema: { params: idParams, querystring: { type: 'object', properties: {
      limit: { type: 'integer', minimum: 1, maximum: 100, default: 60 },
      offset: { type: 'integer', minimum: 0, default: 0 } } } },
  }, async (req: any, reply) => {
    const own = await pool.query('SELECT 1 FROM events WHERE id=$1 AND ($2::uuid IS NULL OR owner_id=$2)',
      [req.params.id, scope(req.user)])
    if (!own.rowCount) return reply.code(404).send({ error: 'not found' })
    const [{ rows }, { rows: [{ total }] }] = await Promise.all([
      pool.query(`SELECT id, kind, content_hash AS hash, width, height, bytes, duration_ms AS "durationMs", face_count AS "faceCount"
                  FROM media WHERE event_id=$1 ORDER BY created_at, id LIMIT $2 OFFSET $3`,
        [req.params.id, req.query.limit, req.query.offset]),
      pool.query('SELECT count(*)::int AS total FROM media WHERE event_id=$1', [req.params.id]),
    ])
    return { total, items: rows.map(({ hash, ...m }) => ({
      ...m,
      ...mediaUrls(req.params.id, m.kind, hash),
    })) }
  })
}



