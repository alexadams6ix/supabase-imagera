import { withSupabase } from 'npm:@supabase/server@^1'
import { Webhook } from 'npm:standardwebhooks@^1'

declare const EdgeRuntime: { waitUntil(work: Promise<unknown>): void }

type MediaFile = { url: string; file_name: string; content_type: string }

type Delivery = {
  event_type: 'generation.completed' | 'generation.failed' | 'generation.cancelled'
  request_id: string
  data: {
    images?: MediaFile[]
    videos?: MediaFile[]
    audio?: MediaFile[]
    files?: MediaFile[]
    extras?: Record<string, MediaFile>
  }
  error: { message: string } | null
}

const imagera = new Webhook(Deno.env.get('IMAGERA_WEBHOOK_SECRET')!)

export default {
  fetch: withSupabase({ auth: 'none' }, async (req, { supabaseAdmin }) => {
    let delivery: Delivery
    try {
      delivery = imagera.verify(await req.text(), Object.fromEntries(req.headers)) as Delivery
    } catch {
      return new Response('Not signed by Imagera', { status: 401 })
    }

    // A delivery can come twice, and a person can delete their account while a clip is being made.
    const id = new URL(req.url).searchParams.get('generation')
    const { data: generation } = id
      ? await supabaseAdmin.from('generations').select('user_id, status').eq('id', id).maybeSingle().throwOnError()
      : { data: null }
    if (!generation || generation.status === 'completed') return new Response('Nothing to do')

    const { images = [], videos = [], audio = [], files = [], extras = {} } = delivery.data
    const made = [...images, ...videos, ...audio, ...files, ...Object.values(extras)]

    /** Copies one file from Imagera into the person's folder. */
    async function keep({ url, file_name, content_type }: MediaFile, index: number) {
      const path = `${generation!.user_id}/${id}/${index + 1}${file_name.match(/\.\w+$/)?.[0] ?? ''}`
      const download = await fetch(url)
      if (!download.ok) throw new Error(`${file_name} answered ${download.status}`)
      const { error } = await supabaseAdmin.storage.from('generations')
        .upload(path, download.body!, { contentType: content_type, upsert: true, duplex: 'half' })
      if (error) throw error
      return { path, type: content_type }
    }

    async function finish() {
      const change = {
        status: delivery.event_type === 'generation.completed' ? 'completed' : 'failed',
        files: await Promise.all(made.map(keep)),
        error: delivery.error?.message ?? null,
        request_id: delivery.request_id,
        finished_at: new Date().toISOString(),
      }
      await supabaseAdmin.from('generations').update(change).eq('id', id!).throwOnError()
    }

    // Imagera waits ten seconds for an answer. If there is none, or a bad one, it delivers again a minute later, for up
    // to two hours. So a long clip that is still being copied gets "not yet" while the copy goes on, and a copy that
    // failed is tried again by the next delivery.
    const work = finish().then(() => 200, (reason) => {
      console.error(reason)
      return 500
    })
    EdgeRuntime.waitUntil(work)
    const notYet = new Promise<number>((answer) => setTimeout(answer, 8_000, 503))
    return new Response(null, { status: await Promise.race([work, notYet]) })
  }),
}
