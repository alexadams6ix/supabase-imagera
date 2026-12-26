// Opens example/index.html in Chrome, types a prompt and waits for the picture.
/// <reference lib="dom" />
import { launch } from 'jsr:@astral/astral@^0.5'
import { startImagera } from './imagera.ts'
import { API_URL, PUBLISHABLE_KEY } from './local.ts'

Deno.test({ name: 'the example page', sanitizeOps: false, sanitizeResources: false }, async () => {
  const html = await Deno.readTextFile(new URL('../example/index.html', import.meta.url))
  const page = html.replace('https://<project-ref>.supabase.co', API_URL).replace('sb_publishable_...', PUBLISHABLE_KEY)
  const site = Deno.serve(
    { port: 8788, onListen: () => {} },
    () => new Response(page, { headers: { 'Content-Type': 'text/html' } }),
  )
  const imagera = startImagera()
  const browser = await launch()

  const tab = await browser.newPage('http://localhost:8788')
  await tab.locator('input').fill('A ceramic cup')
  await tab.locator('button').click()
  await tab.waitForFunction(() => document.querySelector('img')?.naturalWidth! > 0)

  await browser.close()
  await imagera.stop()
  await site.shutdown()
})
