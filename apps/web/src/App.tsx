import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Link, Navigate, Route, Routes, useNavigate, useParams } from 'react-router-dom'
import { QRCodeCanvas } from 'qrcode.react'
import { Public } from './Public'

type Ev = {
  id: string; name: string; slug: string; description: string; status: string
  searchEnabled: boolean; retentionDays: number | null; expiresAt: string | null
}

const tok = () => localStorage.getItem('token')
const logout = () => { localStorage.removeItem('token'); location.href = '/admin/login' }

async function api<T = any>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const r = await fetch('/api' + path, {
    method,
    // Fastify rejects an empty body that claims to be JSON, so only send the header when there is a body
    headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(tok() ? { authorization: `Bearer ${tok()}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (r.status === 401 && tok()) logout()
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? `HTTP ${r.status}`)
  return r.status === 204 ? (undefined as T) : r.json()
}

const btn = 'rounded bg-indigo-600 px-3 py-2 text-white hover:bg-indigo-500 disabled:opacity-50'
const input = 'w-full rounded border border-slate-300 px-3 py-2'
const Card = ({ children }: { children: ReactNode }) => (
  <div className="mx-auto mt-10 max-w-xl rounded-lg bg-white p-6 shadow">{children}</div>
)
const publicUrl = (slug: string) => `${import.meta.env.VITE_PUBLIC_URL ?? location.origin}/e/${slug}`

function Login() {
  const nav = useNavigate()
  const [err, setErr] = useState('')
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const f = new FormData(e.currentTarget)
    try {
      const { token } = await api('/auth/login', 'POST', { email: f.get('email'), password: f.get('password') })
      localStorage.setItem('token', token)
      nav('/admin')
    } catch (x: any) { setErr(x.message) }
  }
  return (
    <Card>
      <h1 className="mb-4 text-2xl font-semibold">SnapFind admin</h1>
      <form onSubmit={submit} className="space-y-3">
        <input name="email" type="email" placeholder="Email" required className={input} />
        <input name="password" type="password" placeholder="Password" required className={input} />
        {err && <p className="text-red-600">{err}</p>}
        <button className={btn}>Log in</button>
      </form>
    </Card>
  )
}

function Events() {
  const [events, setEvents] = useState<Ev[]>([])
  const [err, setErr] = useState('')
  const [backup, setBackup] = useState<{ configured: boolean; lastBackup: string | null }>()
  const load = () => api<Ev[]>('/events').then(setEvents).catch((x) => setErr(x.message))
  useEffect(() => { load(); api('/backup-status').then(setBackup).catch(() => {}) }, [])
  async function create(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const form = e.currentTarget
    const f = new FormData(form)
    const r = f.get('retention') as string
    try {
      await api('/events', 'POST', { name: f.get('name'), retentionDays: r === 'never' ? null : Number(r) })
      form.reset(); setErr(''); load()
    } catch (x: any) { setErr(x.message) }
  }
  return (
    <Card>
      <div className="mb-4 flex justify-between">
        <h1 className="text-2xl font-semibold">Events</h1>
        <button className="text-sm underline" onClick={logout}>Log out</button>
      </div>
      <form onSubmit={create} className="mb-6 flex gap-2">
        <input name="name" placeholder="New event name" required className={input} />
        <select name="retention" defaultValue="30" title="Delete after" className="rounded border border-slate-300 px-2">
          <option value="7">7d</option><option value="30">30d</option><option value="90">90d</option><option value="never">never</option>
        </select>
        <button className={btn}>Create</button>
      </form>
      {err && <p className="mb-2 text-red-600">{err}</p>}
      {backup?.configured && (
        <p className={`mb-2 text-xs ${backup.lastBackup && Date.now() - Date.parse(backup.lastBackup) < 3 * 3600_000 ? 'text-slate-500' : 'font-semibold text-red-600'}`}>
          Last backup: {backup.lastBackup ? new Date(backup.lastBackup).toLocaleString() : 'never'}
        </p>
      )}
      <ul className="divide-y">
        {events.map((e) => (
          <li key={e.id} className="flex justify-between py-2">
            <Link to={`/admin/events/${e.id}`} className="text-indigo-700 hover:underline">{e.name}</Link>
            <span className="text-sm text-slate-500">{e.status}</span>
          </li>
        ))}
        {!events.length && <li className="py-2 text-slate-500">No events yet.</li>}
      </ul>
    </Card>
  )
}

// The token is shown once (only its hash is stored); the local processor uses it to upload.
function UploadToken({ id }: { id: string }) {
  const [token, setToken] = useState('')
  const [msg, setMsg] = useState('')
  return (
    <div className="mt-4 rounded border p-3 text-sm">
      <p className="mb-2 font-semibold">Processor upload token</p>
      <button className={btn} onClick={() => api(`/events/${id}/upload-token`, 'POST').then((r) => { setToken(r.token); setMsg('') }).catch((x) => setMsg(x.message))}>
        {token ? 'Regenerate' : 'Generate'}
      </button>{' '}
      <button className="underline" onClick={() => api(`/events/${id}/upload-token`, 'DELETE').then(() => { setToken(''); setMsg('Revoked') }).catch((x) => setMsg(x.message))}>Revoke</button>
      {token && <p className="mt-2 break-all rounded bg-slate-100 p-2 font-mono text-xs">{token}<br /><span className="font-sans text-slate-500">Copy it now — it won't be shown again.</span></p>}
      {msg && <p className="mt-2 text-slate-600">{msg}</p>}
    </div>
  )
}

type Item = { id: string; kind: 'photo' | 'video'; url: string; thumb: string | null }
function Gallery({ id }: { id: string }) {
  const [items, setItems] = useState<Item[]>([])
  const [total, setTotal] = useState(0)
  const [err, setErr] = useState('')
  const more = (offset: number) =>
    api<{ total: number; items: Item[] }>(`/events/${id}/media?limit=60&offset=${offset}`)
      .then((r) => { setTotal(r.total); setItems((cur) => (offset ? [...cur, ...r.items] : r.items)) })
      .catch((x) => setErr(x.message))
  useEffect(() => { more(0) }, [id])
  return (
    <div className="mt-4">
      <p className="mb-2 text-sm font-semibold">Gallery ({total})</p>
      {err && <p className="text-red-600">{err}</p>}
      <div className="grid grid-cols-3 gap-1">
        {items.map((i) => (
          <a key={i.id} href={i.url} target="_blank" rel="noreferrer" className="block aspect-square overflow-hidden bg-slate-200">
            {i.thumb ? <img src={i.thumb} loading="lazy" className="h-full w-full object-cover" /> : <span className="flex h-full items-center justify-center text-2xl">▶</span>}
          </a>
        ))}
      </div>
      {items.length < total && <button className="mt-2 text-sm underline" onClick={() => more(items.length)}>Load more</button>}
    </div>
  )
}

function EventPage() {
  const { id } = useParams()
  const nav = useNavigate()
  const qr = useRef<HTMLDivElement>(null)
  const [ev, setEv] = useState<Ev>()
  const [stats, setStats] = useState<{ photos: number; videos: number; faces: number; searches: number }>()
  useEffect(() => { api(`/events/${id}/status`).then(setStats).catch(() => {}) }, [id, ev?.status])
  const [err, setErr] = useState('')
  useEffect(() => { api<Ev>(`/events/${id}`).then(setEv).catch((x) => setErr(x.message)) }, [id])
  const patch = (b: object) => api<Ev>(`/events/${id}`, 'PATCH', b).then(setEv).catch((x) => setErr(x.message))
  if (!ev) return <Card>{err || 'Loading…'}</Card>
  const downloadQr = () => {
    const a = document.createElement('a')
    a.href = qr.current!.querySelector('canvas')!.toDataURL('image/png')
    a.download = `${ev.slug}-qr.png`
    a.click()
  }
  return (
    <Card>
      <Link to="/admin" className="text-sm underline">← Events</Link>
      <h1 className="mt-2 text-2xl font-semibold">{ev.name}</h1>
      <p className="text-slate-600">{ev.description}</p>
      <dl className="my-4 grid grid-cols-2 gap-2 text-sm">
        <dt>Status</dt><dd>{ev.status}</dd>
        <dt>Photos / videos</dt><dd>{stats ? `${stats.photos} / ${stats.videos}` : '…'}</dd>
        <dt>Faces found</dt><dd>{stats?.faces ?? '…'}</dd>
        <dt>Searches</dt><dd>{stats?.searches ?? '…'}</dd>
        <dt>Search</dt>
        <dd><label><input type="checkbox" checked={ev.searchEnabled} onChange={(e) => patch({ searchEnabled: e.target.checked })} /> enabled</label></dd>
        <dt>Deleted on</dt><dd>{ev.expiresAt ? new Date(ev.expiresAt).toLocaleDateString() : 'never'}</dd>
      </dl>
      <div ref={qr} className="flex flex-col items-center gap-2 rounded border p-4">
        <QRCodeCanvas value={publicUrl(ev.slug)} size={240} marginSize={2} />
        <p className="text-xs text-slate-500">{publicUrl(ev.slug)}</p>
        <p className="font-semibold">SCAN TO FIND YOUR PHOTOS</p>
        <button className={btn} onClick={downloadQr}>Download QR</button>
      </div>
      <UploadToken id={ev.id} />
      <Gallery id={ev.id} />
      {err && <p className="mt-2 text-red-600">{err}</p>}
      <button className="mt-4 text-sm text-red-600 underline" onClick={async () => {
        if (confirm(`Delete "${ev.name}" permanently?`)) { await api(`/events/${id}`, 'DELETE'); nav('/admin') }
      }}>Delete event</button>
    </Card>
  )
}

const Guard = ({ children }: { children: ReactNode }) => (tok() ? <>{children}</> : <Navigate to="/admin/login" />)

export default function App() {
  return (
    <Routes>
      <Route path="/admin/login" element={<Login />} />
      <Route path="/admin" element={<Guard><Events /></Guard>} />
      <Route path="/admin/events/:id" element={<Guard><EventPage /></Guard>} />
      <Route path="/e/:slug" element={<Public />} />
      <Route path="*" element={<Navigate to="/admin" />} />
    </Routes>
  )
}

