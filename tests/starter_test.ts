// Runs the whole path on a local Supabase: people sign in, ask for pictures, and get files that only they can open.
// Start it with: cp tests/.env supabase/functions/.env && supabase start && deno task test
import { assert, assertEquals } from 'jsr:@std/assert@^1'
import { createClient, type SupabaseClient } from 'npm:@supabase/supabase-js@^2'
import { PICTURE, startImagera } from './imagera.ts'

const { stdout } = await new Deno.Command('supabase', { args: ['status', '-o', 'json'], stderr: 'null' }).output()
const { API_URL, PUBLISHABLE_KEY, SECRET_KEY } = JSON.parse(new TextDecoder().decode(stdout))
const settings = Object.fromEntries(
  (await Deno.readTextFile(new URL('.env', import.meta.url))).matchAll(/^(\w+)=(.+)$/gm).map((
    [, name, value],
  ) => [name, value]),
)
const imagera = startImagera({
  port: 8787,
  address: settings.IMAGERA_API_URL,
  apiKey: settings.IMAGERA_API_KEY,
  secret: settings.IMAGERA_WEBHOOK_SECRET,
})
const admin = createClient(API_URL, SECRET_KEY, { auth: { persistSession: false } })

/** Somebody new, signed in. */
async function person() {
  const account = { email: `${crypto.randomUUID()}@example.com`, password: crypto.randomUUID() }
  await admin.auth.admin.createUser({ ...account, email_confirm: true })
  const app = createClient(API_URL, PUBLISHABLE_KEY, { auth: { persistSession: false } })
  const { data, error } = await app.auth.signInWithPassword(account)
  if (error) throw error
  return { app, id: data.user.id }
}

async function generate(app: SupabaseClient, model: string, prompt: string) {
  const { data, error } = await app.functions.invoke('imagera-generate', { body: { model, input: { prompt } } })
  if (!error) return { status: 202, id: data.id as string }
  const answer = await error.context.json()
  return { status: error.context.status as number, id: answer.id as string, error: answer.error as string }
}

/** The row of a run, once it has ended. */
async function ended(app: SupabaseClient, id: string) {
  for (let second = 0; second < 40; second++) {
    const { data } = await app.from('generations').select().eq('id', id).single().throwOnError()
    if (data.status !== 'running') return data
    await new Promise((resolve) => setTimeout(resolve, 1_000))
  }
  throw new Error(`${id} never ended`)
}

Deno.test({ name: 'the starter', sanitizeOps: false, sanitizeResources: false }, async (t) => {
  const { app, id: owner } = await person()
  const { app: stranger } = await person()
  let picture = ''

  await t.step('a signed-in person gets a picture, and the app hears of it at once', async () => {
    const heard = new Promise<Record<string, unknown>>((resolve) => {
      app.channel('generations').on(
        'postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'generations' },
        ({ new: row }) => row.status === 'completed' && resolve(row),
      ).subscribe()
    })
    await new Promise((resolve) => setTimeout(resolve, 5_000))

    const { status, id } = await generate(app, 'z-image', 'A ceramic cup')
    assertEquals(status, 202)
    const row = await heard
    assertEquals(row.id, id)
    assertEquals(row.request_id, `req_${id}`)
    assertEquals(row.files, [{ path: `${owner}/${id}/1.png`, type: 'image/png' }])
    picture = `${owner}/${id}/1.png`

    const { data, error } = await app.storage.from('generations').download(picture)
    assertEquals(error, null)
    assertEquals(data!.type, 'image/png')
    assertEquals(new Uint8Array(await data!.arrayBuffer()), PICTURE)

    const run = imagera.runs.get(id)!
    assertEquals(run.model, 'z-image')
    assertEquals(run.input, { prompt: 'A ceramic cup' })
    assertEquals(run.answers, [200])
  })

  await t.step('nobody else can see the row or open the file', async () => {
    const { data } = await stranger.from('generations').select()
    assertEquals(data, [])
    assert((await stranger.storage.from('generations').download(picture)).error)
    assert((await stranger.storage.from('generations').createSignedUrl(picture, 60)).error)
  })

  await t.step('people cannot write rows or files, or start a run past the function', async () => {
    assert((await app.from('generations').insert({ user_id: owner, model: 'z-image', input: {} })).error)
    assert((await app.from('generations').update({ status: 'failed' }).eq('user_id', owner)).error)
    assert((await app.storage.from('generations').upload(`${owner}/mine.png`, PICTURE)).error)
    const mine = { owner, model: 'z-image', input: {}, runs_a_day: 99 }
    assert((await app.rpc('start_generation', mine)).error)
  })

  await t.step('without signing in there is no run', async () => {
    const visitor = createClient(API_URL, PUBLISHABLE_KEY, { auth: { persistSession: false } })
    const calls = imagera.calls.length
    const { error } = await visitor.functions.invoke('imagera-generate', {
      body: { model: 'z-image', input: { prompt: 'A cup' } },
    })
    assertEquals(error.context.status, 401)
    assertEquals(imagera.calls.length, calls)
  })

  await t.step('a model that is not on the list, or no prompt, is refused before anything is sent', async () => {
    const calls = imagera.calls.length
    assertEquals((await generate(app, 'topaz-image-upscale', 'A cup')).status, 400)
    assertEquals((await generate(app, 'z-image', undefined as unknown as string)).status, 400)
    assertEquals(imagera.calls.length, calls)
  })

  await t.step('a clip comes with its last frame', async () => {
    const { id } = await generate(app, 'happywan', 'Waves at dusk')
    const { status, files } = await ended(app, id)
    assertEquals(status, 'completed')
    assertEquals(files, [
      { path: `${owner}/${id}/1.mp4`, type: 'video/mp4' },
      { path: `${owner}/${id}/2.png`, type: 'image/png' },
    ])
  })

  await t.step('a run that fails says why', async () => {
    const { id } = await generate(app, 'z-image', 'fail')
    const { status, error, files } = await ended(app, id)
    assertEquals([status, error, files], ['failed', 'The prompt was refused by the content filter.', []])
  })

  await t.step('a setting Imagera does not know is told to the app', async () => {
    const { status, id, error } = await generate(app, 'z-image', 'refuse')
    assertEquals([status, error], [422, 'aspect_ratio: "16x9" is not a shape.'])
    assertEquals((await ended(app, id)).status, 'failed')
  })

  await t.step('when Imagera is busy the same run is sent again, not a second one', async () => {
    const { status, id } = await generate(app, 'z-image', 'busy')
    assertEquals(status, 202)
    assertEquals(imagera.calls.filter((key) => key === id).length, 3)
    assertEquals((await ended(app, id)).status, 'completed')
  })

  await t.step('a file that cannot be fetched is fetched by the next delivery', async () => {
    const { id } = await generate(app, 'z-image', 'late')
    assertEquals((await ended(app, id)).status, 'completed')
    assertEquals(imagera.runs.get(id)!.answers, [500, 200])
  })

  await t.step('a file that takes long is still saved', async () => {
    const { id } = await generate(app, 'z-image', 'long')
    assertEquals((await ended(app, id)).status, 'completed')
    assertEquals(imagera.runs.get(id)!.answers[0], 503)
  })

  await t.step('a delivery that is forged, old or repeated changes nothing', async () => {
    const id = picture.split('/')[1]
    const { webhook } = imagera.runs.get(id)!
    const event = {
      event_id: 'evt_again',
      event_type: 'generation.failed',
      request_id: `req_${id}`,
      data: {},
      error: { message: 'No' },
    }
    const forged = await fetch(webhook, { method: 'POST', body: JSON.stringify(event) })
    await forged.body?.cancel()
    assertEquals(forged.status, 401)
    assertEquals((await imagera.send(webhook, event, new Date(Date.now() - 6 * 60_000))).status, 401)
    assertEquals((await imagera.send(webhook, event)).status, 200)
    assertEquals((await ended(app, id)).status, 'completed')
  })

  await t.step('25 clicks at once give 20 runs', async () => {
    const { app: eager } = await person()
    const answers = await Promise.all(Array.from({ length: 25 }, () => generate(eager, 'z-image', 'A cup')))
    const count = (status: number) => answers.filter((answer) => answer.status === status).length
    assertEquals([count(202), count(429)], [20, 5])
    const made = await Promise.all(answers.filter(({ status }) => status === 202).map(({ id }) => ended(eager, id)))
    assert(made.every(({ status }) => status === 'completed'))
  })

  await Promise.all([app, stranger].map((client) => client.removeAllChannels()))
  await imagera.stop()
})
