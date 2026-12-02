import type { FastifyInstance } from 'fastify'
import { pool } from './db.js'
import { faceThumbUrl, mediaUrls } from './media.js'

export const matchThreshold = () => Number(process.env.MATCH_THRESHOLD ?? 0.4)

export type Match = { mediaId: string; similarity: number; moments: { startMs: number; faceId: string; thumb: boolean }[] }

/**
 * Best-matching media for one embedding, scoped to ONE event. One row per photo/video (best face wins);
 * videos list every matching appearance start (ms). Embeddings never leave this function.
 * ponytail: exact scan over the event's faces, no ANN index; add HNSW only if benchmarks demand it.
 */
export async function searchEvent(eventId: string, embedding: ArrayLike<number>, threshold = matchThreshold(), limit = 200): Promise<Match[]> {
  const { rows } = await pool.query(
    `SELECT media_id AS "mediaId", max(1 - (embedding <=> $1::vector)) AS similarity,
            COALESCE(json_agg(json_build_object('startMs', start_ms, 'faceId', id, 'thumb', thumb) ORDER BY start_ms)
                     FILTER (WHERE start_ms IS NOT NULL), '[]'::json) AS moments
     FROM faces
     WHERE event_id = $2 AND 1 - (embedding <=> $1::vector) >= $3
     GROUP BY media_id ORDER BY similarity DESC LIMIT $4`,
    [`[${Array.from(embedding).join(',')}]`, eventId, threshold, limit])
  return rows
}

const MAX_SELFIE = 5 << 20
const fail = (statusCode: number, error: string, code?: string) => Object.assign(new Error(error), { statusCode, code })

function sniff(b: Buffer): boolean {
  const jpeg = b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff
  const png = b.toString('latin1', 1, 4) === 'PNG' && b[0] === 0x89
  const webp = b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP'
  return jpeg || png || webp
}

type SvcFace = { w: number; h: number; embedding: number[] }

/** Ask the face service (same code as the laptop processor) for faces in the selfie. The bytes stay in memory. */
async function embedSelfie(img: Buffer): Promise<SvcFace[]> {
  const form = new FormData()
  form.append('image', new Blob([new Uint8Array(img)]), 'selfie')
  let res: Response
  try {
    res = await fetch(`${process.env.FACE_SVC_URL ?? 'http://127.0.0.1:8001'}/embed?det_size=640`,
      { method: 'POST', body: form, signal: AbortSignal.timeout(20_000) })
  } catch {
    throw fail(503, 'Search is temporarily unavailable, please try again', 'UNAVAILABLE')
  }
  if (res.status === 503) throw fail(503, 'Lots of people are searching right now, please try again in a few seconds', 'BUSY')
  if (res.status === 400) throw fail(422, "We couldn't read that photo, please try another", 'UNREADABLE')
  if (!res.ok) throw fail(503, 'Search is temporarily unavailable, please try again', 'UNAVAILABLE')
  return (await res.json()).faces
}

export function registerSearch(app: FastifyInstance) {
  app.post('/api/public/events/:slug/search', {
    config: { rateLimit: { max: () => Number(process.env.SEARCH_RATE_PER_MIN ?? 10), timeWindow: '1 minute' } },
  }, async (req: any, reply) => {
    const { rows: [ev] } = await pool.query(
      `SELECT id FROM events WHERE slug=$1 AND status='READY' AND search_enabled
       AND (expires_at IS NULL OR expires_at > now())`, [req.params.slug])
    if (!ev) return reply.code(404).send({ error: 'not found' })

    const file = await req.file({ limits: { fileSize: MAX_SELFIE, files: 1, fields: 0 } })
    if (!file) throw fail(400, 'selfie is required')
    const img: Buffer = await file.toBuffer()
    if (file.file.truncated) throw fail(413, 'Photo is too large (5 MB max)')
    if (!sniff(img)) throw fail(415, 'Please upload a JPEG, PNG or WebP photo')

    const faces = await embedSelfie(img)
    if (!faces.length) throw fail(422, "We couldn't find a face. Use good light and include your head and shoulders.", 'NO_FACE')
    const area = (f: SvcFace) => f.w * f.h
    const [best, second] = [...faces].sort((a, b) => area(b) - area(a))
    // Several faces: only trust the largest if it clearly dominates, otherwise we might search someone else
    if (second && area(best) < 2 * area(second)) throw fail(422, 'Please take a photo with only your face in it', 'MULTIPLE_FACES')

    const matches = await searchEvent(ev.id, best.embedding)
    await pool.query('UPDATE events SET search_count = search_count + 1 WHERE id=$1', [ev.id])
    if (!matches.length) return { photos: [], videos: [] }

    const { rows } = await pool.query(
      'SELECT id, kind, content_hash AS hash FROM media WHERE event_id=$1 AND id = ANY($2::uuid[])',
      [ev.id, matches.map((m) => m.mediaId)])
    const byId = new Map(rows.map((r) => [r.id, r]))
    const photos: object[] = [], videos: object[] = []
    for (const m of matches) { // already ranked by similarity
      const r = byId.get(m.mediaId)
      if (!r) continue
      const urls = mediaUrls(ev.id, r.kind, r.hash)
      if (r.kind === 'photo') photos.push({ id: r.id, ...urls, score: m.similarity })
      else videos.push({ id: r.id, url: urls.url, score: m.similarity, moments: m.moments.map((x) => ({ startMs: x.startMs, thumb: x.thumb ? faceThumbUrl(ev.id, x.faceId) : null })) })
    }
    return { photos, videos }
  })
}


