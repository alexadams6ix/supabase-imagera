// Stands in for the Imagera API while the tests run. It answers as https://api.imagera.ai/openapi.json says, signs its
// deliveries with the official Standard Webhooks library, and delivers again when the answer is not a 2xx.
// The prompt decides what happens to a run.
import { Webhook } from 'npm:standardwebhooks@^1'

type Run = { model: string; input: Record<string, unknown>; key: string; webhook: string; answers: number[] }

export const PICTURE = Uint8Array.from(
  atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='),
  (letter) => letter.charCodeAt(0),
)

export function startImagera({ port, address, apiKey, secret }: {
  port: number
  /** How the Edge Functions reach this server from inside their container. */
  address: string
  apiKey: string
  secret: string
}) {
  const runs = new Map<string, Run>()
  const calls: string[] = []
  const downloads = new Map<string, number>()
  const signer = new Webhook(secret)

  const problem = (status: number, code: string, detail: string, retryable = false) =>
    Response.json({ type: 'about:blank', title: code, status, code, detail, retryable }, {
      status,
      headers: { 'Content-Type': 'application/problem+json' },
    })

  async function deliver(id: string, run: Run) {
    const failed = run.input.prompt === 'fail'
    const video = run.model === 'happywan'
    const file = {
      url: `${address}/files/${encodeURIComponent(String(run.input.prompt))}/${id}`,
      file_name: video ? `${id}.mp4` : `${id}.png`,
      content_type: video ? 'video/mp4' : 'image/png',
    }
    const event = {
      event_id: `evt_${id}`,
      event_type: failed ? 'generation.failed' : 'generation.completed',
      api_version: '2026-07-31',
      created_at: new Date().toISOString(),
      request_id: id,
      status: failed ? 'ERROR' : 'OK',
      data: {
        request_id: id,
        gateway_request_id: id,
        status: failed ? 'FAILED' : 'COMPLETED',
        model: run.model,
        output_count: failed ? 0 : 1,
        ...(!failed &&
          (video
            ? {
              videos: [file],
              extras: { last_frame: { ...file, file_name: `${id}_last.png`, content_type: 'image/png' } },
            }
            : { images: [file] })),
      },
      error: failed ? { code: 'content_policy', message: 'The prompt was refused by the content filter.' } : null,
    }
    for (let attempt = 1; attempt <= 6; attempt++) {
      const answer = await send(run.webhook, event)
      run.answers.push(answer.status)
      if (answer.ok) return
      await new Promise((resolve) => setTimeout(resolve, 1_000))
    }
  }

  /** Signs an event and sends it, as Imagera does. */
  async function send(webhook: string, event: { event_id: string }, at = new Date()) {
    const body = JSON.stringify(event)
    const answer = await fetch(webhook, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'webhook-id': event.event_id,
        'webhook-timestamp': String(Math.floor(at.getTime() / 1000)),
        'webhook-signature': signer.sign(event.event_id, at, body),
      },
      body,
    })
    await answer.body?.cancel()
    return answer
  }

  const server = Deno.serve({ port, hostname: '0.0.0.0', onListen: () => {} }, async (req) => {
    const url = new URL(req.url)
    const [, first, prompt] = url.pathname.split('/')

    if (first === 'files') {
      const id = url.pathname
      downloads.set(id, (downloads.get(id) ?? 0) + 1)
      if (decodeURIComponent(prompt) === 'late' && downloads.get(id) === 1) return new Response('Gone', { status: 404 })
      if (decodeURIComponent(prompt) === 'long') await new Promise((resolve) => setTimeout(resolve, 9_000))
      return new Response(PICTURE, { headers: { 'Content-Type': 'image/png' } })
    }

    const model = url.pathname.replace('/v1/queue/', '')
    const key = req.headers.get('Idempotency-Key') ?? ''
    calls.push(key)
    if (req.headers.get('Authorization') !== `Key ${apiKey}`) {
      return problem(401, 'unauthorized', 'A valid key is required.')
    }
    const input = await req.json()
    if (input.prompt === 'refuse') return problem(422, 'invalid_request', 'aspect_ratio: "16x9" is not a shape.')
    if (input.prompt === 'busy' && calls.filter((call) => call === key).length < 3) {
      return problem(429, 'concurrency_limit_reached', 'The waiting line is full.', true)
    }
    if (!runs.has(key)) {
      const run = { model, input, key, webhook: url.searchParams.get('imagera_webhook_url') ?? '', answers: [] }
      runs.set(key, run)
      setTimeout(() => deliver(`req_${key}`, run), 300)
    }
    return Response.json({ request_id: `req_${key}`, status: 'IN_QUEUE', model }, { status: 202 })
  })

  return { runs, calls, send, stop: () => server.shutdown() }
}
