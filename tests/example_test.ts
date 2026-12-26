// Opens example/index.html in Chrome, types a prompt and waits for the picture. Realtime sleeps until the run has ended,
// as on a phone with a slow line, so the page has to find out by itself what it missed.
/// <reference lib="dom" />
import { launch } from 'jsr:@astral/astral@^0.5'
import { createClient } from 'npm:@supabase/supabase-js@^2'
import { startImagera } from './imagera.ts'
import { API_URL, PUBLISHABLE_KEY, SECRET_KEY } from './local.ts'

const realtime = (order: 'pause' | 'unpause') =>
  new Deno.Command('docker', { args: [order, 'supabase_realtime_supabase-imagera'] }).output()

/** Asks every quarter of a second, for up to 40 seconds. */
async function until(what: string, happened: () => Promise<unknown>) {
  for (const end = Date.now() + 40_000; Date.now() < end;) {
    if (await happened()) return
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  throw new Error(`${what} did not happen`)
}

Deno.test({ name: 'the example page', sanitizeOps: false, sanitizeResources: false }, async () => {
  const html = await Deno.readTextFile(new URL('../example/index.html', import.meta.url))
  const page = html.replace('https://<project-ref>.supabase.co', API_URL).replace('sb_publishable_...', PUBLISHABLE_KEY)
  const site = Deno.serve(
    { port: 8788, onListen: () => {} },
    () => new Response(page, { headers: { 'Content-Type': 'text/html' } }),
  )
  const imagera = startImagera()
  const browser = await launch()
  await realtime('pause')

  const prompt = `A ceramic cup ${crypto.randomUUID()}`
  const tab = await browser.newPage('http://localhost:8788')
  await tab.locator('input').fill(prompt)
  await tab.locator('button').click()

  const admin = createClient(API_URL, SECRET_KEY, { auth: { persistSession: false } })
  await until('the end of the run', async () => {
    const { data } = await admin.from('generations').select('status').eq('input->>prompt', prompt).throwOnError()
    return data[0]?.status === 'completed'
  })
  await realtime('unpause')
  await until('the picture', () => tab.evaluate(() => document.querySelector('img')?.naturalWidth))

  await browser.close()
  await imagera.stop()
  await site.shutdown()
})
