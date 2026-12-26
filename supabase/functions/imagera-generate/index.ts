import { withSupabase } from 'npm:@supabase/server@^1'

// The people who use your app spend your Imagera balance. Decide here what they may run, and how often.
const MODELS = ['z-image', 'seedream-5-5', 'happywan']
const RUNS_A_DAY = 20

const API = Deno.env.get('IMAGERA_API_URL') ?? 'https://api.imagera.ai'
const WEBHOOK = Deno.env.get('IMAGERA_WEBHOOK_URL') ?? `${Deno.env.get('SUPABASE_URL')}/functions/v1/imagera-webhook`

export default {
  fetch: withSupabase({ auth: 'user' }, async (req, { supabaseAdmin, userClaims }) => {
    const { model, input } = await req.json().catch(() => ({}))
    if (!MODELS.includes(model) || typeof input?.prompt !== 'string') {
      return Response.json(
        { error: `Send a model (${MODELS.join(', ')}) and an input with a prompt.` },
        { status: 400 },
      )
    }

    // The row comes first. Its id makes the call to Imagera safe to repeat and tells the webhook what to update.
    const { data: id, error } = await supabaseAdmin.rpc('start_generation', {
      owner: userClaims!.id,
      model,
      input,
      runs_a_day: RUNS_A_DAY,
    })
    if (error) throw error
    if (!id) {
      return Response.json({ error: `The limit is ${RUNS_A_DAY} a day. Try again tomorrow.` }, { status: 429 })
    }

    const { ok, answer } = await submit(model, input, id)
    const change = ok
      ? { request_id: answer.request_id }
      : { status: 'failed', error: answer.detail, finished_at: new Date().toISOString() }
    await supabaseAdmin.from('generations').update(change).eq('id', id).throwOnError()

    if (ok) return Response.json({ id }, { status: 202 })
    console.error('Imagera did not take the run:', answer.code, answer.detail)
    return answer.status === 422
      ? Response.json({ id, error: answer.detail }, { status: 422 })
      : Response.json({ id, error: 'This could not be started. Try again in a minute.' }, { status: 502 })
  }),
}

/** Sends the run to Imagera, up to three times. The same Idempotency-Key never runs or costs twice. */
async function submit(model: string, input: unknown, id: string) {
  const webhook = new URLSearchParams({ imagera_webhook_url: `${WEBHOOK}?generation=${id}` })
  for (let attempt = 1;; attempt++) {
    const { ok, answer } = await fetch(`${API}/v1/queue/${model}?${webhook}`, {
      method: 'POST',
      headers: {
        Authorization: `Key ${Deno.env.get('IMAGERA_API_KEY')}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': id,
      },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(20_000),
    }).then(
      async (response) => ({ ok: response.ok, answer: await response.json() }),
    ).catch(
      (reason) => ({ ok: false, answer: { code: 'no_answer', detail: String(reason), retryable: true } }),
    )
    if (ok || !answer.retryable || attempt === 3) return { ok, answer }
    await new Promise((resolve) => setTimeout(resolve, attempt * 1_000))
  }
}
