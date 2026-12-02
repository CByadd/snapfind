import { useEffect, useRef, useState } from 'react'
import { useParams } from 'react-router-dom'

type PubEvent = { name: string; description: string; searchEnabled: boolean; expiresAt: string | null }
type Photo = { id: string; url: string; thumb: string; score: number }
type Video = { id: string; url: string; score: number; moments: { startMs: number; thumb: string | null }[] }
type Results = { photos: Photo[]; videos: Video[] }

// Shrink the selfie in the browser first (~150 KB instead of a multi-MB phone photo) - matters on slow mobile data.
async function shrink(file: File, maxEdge = 1024): Promise<Blob> {
  const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' })
  const s = Math.min(1, maxEdge / Math.max(bmp.width, bmp.height))
  const c = document.createElement('canvas')
  c.width = Math.round(bmp.width * s); c.height = Math.round(bmp.height * s)
  c.getContext('2d')!.drawImage(bmp, 0, 0, c.width, c.height)
  return new Promise((ok, no) => c.toBlob((b) => (b ? ok(b) : no(new Error('encode failed'))), 'image/jpeg', 0.85))
}

const clock = (ms: number) => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function search(slug: string, blob: Blob): Promise<Results> {
  for (let attempt = 0; ; attempt++) {
    const form = new FormData()
    form.append('selfie', blob, 'selfie.jpg')
    const r = await fetch(`/api/public/events/${slug}/search`, { method: 'POST', body: form })
    if (r.status === 503 && attempt < 2) { await wait(3000); continue } // busy: retry quietly
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? 'Something went wrong, please try again')
    return r.json()
  }
}

function VideoCard({ v }: { v: Video }) {
  const el = useRef<HTMLVideoElement>(null)
  return (
    <div className="rounded border bg-white p-2">
      <video ref={el} src={v.url} controls preload="none" playsInline className="w-full rounded bg-black" />
      <div className="mt-2 flex flex-wrap gap-2 text-sm">
        {v.moments.length ? v.moments.map((m) => (
          <button key={m.startMs} className="flex items-center gap-1 rounded bg-indigo-100 py-1 pl-1 pr-2 text-indigo-800"
            onClick={() => { el.current!.currentTime = m.startMs / 1000; el.current!.play() }}>
            {m.thumb && <img src={m.thumb} loading="lazy" className="h-8 w-8 rounded object-cover" />}{clock(m.startMs)}</button>
        )) : <span className="text-slate-500">You appear in this video</span>}
        <a href={v.url} download className="ml-auto underline">Download</a>
      </div>
    </div>
  )
}

export function Public() {
  const { slug } = useParams()
  const [ev, setEv] = useState<PubEvent | null | undefined>()
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [res, setRes] = useState<Results>()
  const [tab, setTab] = useState<'photos' | 'videos'>('photos')
  const [open, setOpen] = useState<Photo>()
  useEffect(() => {
    fetch(`/api/public/events/${slug}`).then((r) => (r.ok ? r.json() : null)).then(setEv).catch(() => setEv(null))
  }, [slug])

  async function pick(file?: File) {
    if (!file) return
    setBusy(true); setErr(''); setRes(undefined)
    try {
      const r = await search(slug!, await shrink(file))
      setRes(r); setTab(r.photos.length || !r.videos.length ? 'photos' : 'videos')
    } catch (x: any) { setErr(x.message) } finally { setBusy(false) }
  }

  if (ev === undefined) return <p className="p-6">Loading…</p>
  if (!ev || !ev.searchEnabled)
    return <div className="mx-auto mt-10 max-w-md p-6 text-center"><h1 className="text-xl font-semibold">{ev ? ev.name : 'Event not found'}</h1><p className="mt-2 text-slate-600">{ev ? 'Photo search is not open yet.' : 'This link is invalid or the event has ended.'}</p></div>

  const input = 'hidden'
  return (
    <div className="mx-auto max-w-3xl p-4">
      <h1 className="mt-4 text-center text-2xl font-semibold">{ev.name}</h1>
      <p className="mt-1 text-center text-slate-600">Find your photos</p>
      <div className="mt-6 flex flex-col items-center gap-3">
        <label className="w-full max-w-xs cursor-pointer rounded bg-indigo-600 px-4 py-3 text-center text-white">
          Take a selfie
          <input type="file" accept="image/*" capture="user" className={input} disabled={busy} onChange={(e) => { pick(e.target.files?.[0]); e.target.value = '' }} />
        </label>
        <label className="w-full max-w-xs cursor-pointer rounded border border-slate-300 bg-white px-4 py-3 text-center">
          Upload a photo
          <input type="file" accept="image/*" className={input} disabled={busy} onChange={(e) => { pick(e.target.files?.[0]); e.target.value = '' }} />
        </label>
        <p className="max-w-xs text-center text-xs text-slate-500">
          Use good light and include your head and shoulders. Your selfie is only used to find your photos and is never stored.
          {ev.expiresAt && ` Event photos are deleted on ${new Date(ev.expiresAt).toLocaleDateString()}.`}
        </p>
      </div>
      {busy && <p className="mt-6 text-center">Searching…</p>}
      {err && <p className="mt-6 text-center text-red-600">{err}</p>}
      {res && !res.photos.length && !res.videos.length && <p className="mt-6 text-center">No photos found yet. Try a clearer selfie, or check back later.</p>}
      {res && (res.photos.length > 0 || res.videos.length > 0) && (
        <>
          <div className="mt-6 flex gap-4 border-b">
            {(['photos', 'videos'] as const).map((t) => (
              <button key={t} onClick={() => setTab(t)} className={`pb-2 capitalize ${tab === t ? 'border-b-2 border-indigo-600 font-semibold' : 'text-slate-500'}`}>{t} ({res[t].length})</button>
            ))}
          </div>
          {tab === 'photos' ? (
            <div className="mt-3 grid grid-cols-2 gap-1 sm:grid-cols-3">
              {res.photos.map((p) => (
                <button key={p.id} onClick={() => setOpen(p)} className="aspect-square overflow-hidden bg-slate-200">
                  <img src={p.thumb} loading="lazy" className="h-full w-full object-cover" />
                </button>
              ))}
            </div>
          ) : (
            <div className="mt-3 grid gap-3 sm:grid-cols-2">{res.videos.map((v) => <VideoCard key={v.id} v={v} />)}</div>
          )}
        </>
      )}
      {open && (
        <div className="fixed inset-0 z-10 flex flex-col items-center justify-center bg-black/90 p-3" onClick={() => setOpen(undefined)}>
          <img src={open.url} className="max-h-[85vh] max-w-full object-contain" />
          <a href={open.url} download onClick={(e) => e.stopPropagation()} className="mt-3 rounded bg-white px-4 py-2">Download</a>
        </div>
      )}
    </div>
  )
}
