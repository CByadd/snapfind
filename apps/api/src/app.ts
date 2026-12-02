import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import jwt from '@fastify/jwt'
import bcrypt from 'bcryptjs'
import { pool } from './db.js'
import rateLimit from '@fastify/rate-limit'
import { stat } from 'node:fs/promises'
import { registerMedia } from './media.js'
import { removeEventFiles } from './retention.js'
import { registerSearch } from './search.js'

type Role = 'SUPER_ADMIN' | 'PHOTOGRAPHER'
declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: { sub: string; role: Role }
    user: { sub: string; role: Role }
  }
}

const EVENT_COLS = `id, name, slug, description, owner_id AS "ownerId", status,
  search_enabled AS "searchEnabled", search_count AS "searchCount", retention_days AS "retentionDays",
  created_at AS "createdAt", expires_at AS "expiresAt"`

const slugify = (s: string) =>
  s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60)

const DAYS = [7, 30, 90, null] // retention options; null = never
const uuid = { type: 'string', format: 'uuid' } as const
const idParams = { type: 'object', properties: { id: uuid }, required: ['id'] } as const
const expiry = (p: string) => `CASE WHEN ${p}::int IS NULL THEN NULL ELSE now() + ${p}::int * interval '1 day' END`

export async function buildApp() {
  // TRUST_PROXY=1 only when Caddy (same host) fronts the API, so req.ip is the real client for rate limits
  const app = Fastify({ logger: process.env.NODE_ENV !== 'test', trustProxy: process.env.TRUST_PROXY === '1' ? '127.0.0.1' : false })
  const secret = process.env.JWT_SECRET
  if (!secret) throw new Error('JWT_SECRET is required')
  if (process.env.NODE_ENV === 'production' && secret.length < 32) throw new Error('JWT_SECRET must be at least 32 characters')
  app.register(jwt, { secret, sign: { expiresIn: '12h' } })
  await app.register(rateLimit, { global: false }) // must load before the routes that set config.rateLimit; in-memory, fine for one API process

  const auth = async (req: FastifyRequest, reply: FastifyReply) => {
    try { await req.jwtVerify() } catch { return reply.code(401).send({ error: 'unauthorized' }) }
  }
  // Photographers only ever see their own events; SUPER_ADMIN sees all.
  const scope = (u: { sub: string; role: Role }) => (u.role === 'SUPER_ADMIN' ? null : u.sub)

  // ---- auth
  const creds = {
    email: { type: 'string', format: 'email', maxLength: 254 },
    password: { type: 'string', minLength: 8, maxLength: 72 }, // bcrypt truncates at 72 bytes
  } as const

  // First user becomes SUPER_ADMIN; afterwards only a SUPER_ADMIN can add photographers.
  app.post('/api/auth/register', {
    schema: { body: { type: 'object', required: ['email', 'password', 'name'], additionalProperties: false,
      properties: { ...creds, name: { type: 'string', minLength: 1, maxLength: 100 } } } },
  }, async (req: any, reply) => {
    const { email, password, name } = req.body
    const hash = await bcrypt.hash(password, 10)
    const c = await pool.connect()
    try {
      await c.query('BEGIN')
      await c.query('LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE') // two concurrent "first users" can't both win
      const { rows: [{ n }] } = await c.query('SELECT count(*)::int AS n FROM users')
      let role: Role = 'SUPER_ADMIN'
      if (n > 0) {
        try { await req.jwtVerify() } catch { await c.query('ROLLBACK'); return reply.code(401).send({ error: 'unauthorized' }) }
        if (req.user.role !== 'SUPER_ADMIN') { await c.query('ROLLBACK'); return reply.code(403).send({ error: 'forbidden' }) }
        role = 'PHOTOGRAPHER'
      }
      const { rows: [u] } = await c.query(
        'INSERT INTO users (email, password_hash, name, role) VALUES (lower($1),$2,$3,$4) RETURNING id, email, name, role',
        [email, hash, name, role])
      await c.query('COMMIT')
      return reply.code(201).send(u)
    } catch (e: any) {
      await c.query('ROLLBACK')
      if (e.code === '23505') return reply.code(409).send({ error: 'email already registered' })
      throw e
    } finally {
      c.release()
    }
  })

  app.post('/api/auth/login', {
    config: { rateLimit: { max: () => Number(process.env.LOGIN_RATE_PER_MIN ?? 10), timeWindow: '1 minute' } },
    schema: { body: { type: 'object', required: ['email', 'password'], properties: creds } },
  }, async (req: any, reply) => {
    const { rows: [u] } = await pool.query('SELECT * FROM users WHERE email = lower($1)', [req.body.email])
    if (!u || !(await bcrypt.compare(req.body.password, u.password_hash)))
      return reply.code(401).send({ error: 'invalid credentials' })
    return { token: app.jwt.sign({ sub: u.id, role: u.role }),
      user: { id: u.id, email: u.email, name: u.name, role: u.role } }
  })

  // ---- events
  const eventBody = {
    name: { type: 'string', minLength: 1, maxLength: 120 },
    description: { type: 'string', maxLength: 2000 },
    retentionDays: { enum: DAYS },
  } as const

  app.post('/api/events', {
    preHandler: auth,
    schema: { body: { type: 'object', required: ['name'], additionalProperties: false,
      properties: { ...eventBody, slug: { type: 'string', pattern: '^[a-z0-9]+(-[a-z0-9]+)*$', maxLength: 60 } } } },
  }, async (req: any, reply) => {
    const { name, description = '', retentionDays = 30 } = req.body
    const slug = req.body.slug ?? slugify(name)
    if (!slug) return reply.code(400).send({ error: 'cannot derive slug from name' })
    try {
      const { rows: [e] } = await pool.query(
        `INSERT INTO events (name, slug, description, owner_id, retention_days, expires_at)
         VALUES ($1,$2,$3,$4,$5, ${expiry('$5')}) RETURNING ${EVENT_COLS}`,
        [name, slug, description, req.user.sub, retentionDays])
      return reply.code(201).send(e)
    } catch (e: any) {
      if (e.code === '23505') return reply.code(409).send({ error: 'slug already in use' })
      throw e
    }
  })

  app.get('/api/events', { preHandler: auth }, async (req: any) => {
    const { rows } = await pool.query(
      `SELECT ${EVENT_COLS} FROM events WHERE ($1::uuid IS NULL OR owner_id = $1) ORDER BY created_at DESC`,
      [scope(req.user)])
    return rows
  })

  app.get('/api/events/:id', { preHandler: auth, schema: { params: idParams } }, async (req: any, reply) => {
    const { rows: [e] } = await pool.query(
      `SELECT ${EVENT_COLS} FROM events WHERE id=$1 AND ($2::uuid IS NULL OR owner_id=$2)`,
      [req.params.id, scope(req.user)])
    return e ?? reply.code(404).send({ error: 'not found' })
  })

  app.get('/api/events/:id/status', { preHandler: auth, schema: { params: idParams } }, async (req: any, reply) => {
    const { rows: [s] } = await pool.query(
      `SELECT e.status, e.search_count AS searches,
              (SELECT count(*) FROM media WHERE event_id=e.id AND kind='photo')::int AS photos,
              (SELECT count(*) FROM media WHERE event_id=e.id AND kind='video')::int AS videos,
              (SELECT count(*) FROM faces WHERE event_id=e.id)::int AS faces
       FROM events e WHERE e.id=$1 AND ($2::uuid IS NULL OR e.owner_id=$2)`, [req.params.id, scope(req.user)])
    return s ?? reply.code(404).send({ error: 'not found' })
  })

  // Backup health for the admin UI: the backup job touches BACKUP_STAMP_FILE after every successful run
  app.get('/api/backup-status', { preHandler: auth }, async () => {
    const file = process.env.BACKUP_STAMP_FILE
    if (!file) return { configured: false, lastBackup: null }
    try { return { configured: true, lastBackup: (await stat(file)).mtime.toISOString() } }
    catch { return { configured: true, lastBackup: null } }
  })

  app.patch('/api/events/:id', {
    preHandler: auth,
    schema: { params: idParams, body: { type: 'object', additionalProperties: false, minProperties: 1,
      properties: { ...eventBody, searchEnabled: { type: 'boolean' },
        status: { enum: ['DRAFT', 'PROCESSING', 'READY', 'ARCHIVED'] } } } },
  }, async (req: any, reply) => {
    const b = req.body
    const { rows: [e] } = await pool.query(
      `UPDATE events SET
         name = COALESCE($3, name), description = COALESCE($4, description),
         status = COALESCE($5, status), search_enabled = COALESCE($6, search_enabled),
         retention_days = CASE WHEN $7 THEN $8::int ELSE retention_days END,
         expires_at = CASE WHEN $7 THEN ${expiry('$8')} ELSE expires_at END,
         updated_at = now()
       WHERE id=$1 AND ($2::uuid IS NULL OR owner_id=$2)
       RETURNING ${EVENT_COLS}`,
      [req.params.id, scope(req.user), b.name ?? null, b.description ?? null, b.status ?? null,
        b.searchEnabled ?? null, 'retentionDays' in b, b.retentionDays ?? null])
    return e ?? reply.code(404).send({ error: 'not found' })
  })

  app.delete('/api/events/:id', { preHandler: auth, schema: { params: idParams } }, async (req: any, reply) => {
    const { rows: [own] } = await pool.query('SELECT 1 FROM events WHERE id=$1 AND ($2::uuid IS NULL OR owner_id=$2)',
      [req.params.id, scope(req.user)])
    if (!own) return reply.code(404).send({ error: 'not found' })
    await removeEventFiles(req.params.id) // files (and Drive copy) first: if that fails the event stays and can be retried
    await pool.query('DELETE FROM events WHERE id=$1', [req.params.id])
    return reply.code(204).send()
  })

  registerMedia(app, auth, scope, idParams)
  registerSearch(app)

  // ---- public (student-facing): minimal fields only
  app.get('/api/public/events/:slug', async (req: any, reply) => {
    const { rows: [e] } = await pool.query(
      `SELECT name, slug, description, search_enabled AS "searchEnabled", expires_at AS "expiresAt" FROM events
       WHERE slug=$1 AND status='READY' AND (expires_at IS NULL OR expires_at > now())`, [req.params.slug])
    return e ?? reply.code(404).send({ error: 'not found' })
  })

  app.addHook('onClose', async () => { await pool.end() })
  return app
}


