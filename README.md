# Pictures, video and sound for a Supabase app

People in your app type a prompt and get a picture, a clip or a sound back. The finished files land in your own private Storage bucket, and a row in your database tells you how each run is going.

It is one migration and two Edge Functions. The models run on the [Imagera API](https://platform.imagera.ai): about 400 of them behind one key, paid per run.

```mermaid
sequenceDiagram
  participant App as Your app
  participant Generate as imagera-generate
  participant Imagera
  participant Webhook as imagera-webhook
  participant Project as Your database and Storage
  App->>Generate: model and prompt
  Generate->>Project: new row, "running"
  Generate->>Imagera: start the run
  Imagera-->>Webhook: signed result
  Webhook->>Project: copy the files, "completed"
  Project-->>App: the row changed (Realtime)
```

## What you get

- **`imagera-generate`** starts a run for the person who is signed in. It accepts only the models on your list, and 20 runs a day for each person.
- **`imagera-webhook`** takes the result. It checks the signature, copies the files into Storage and completes the row.
- **`generations`**, a table with Row Level Security: people read their own rows and nobody writes past the functions.
- **A private bucket** with a folder for each person. Files stay yours after the links from Imagera have ended.

## Add it to your project

The same steps are in our [Supabase guide](https://platform.imagera.ai/docs/integrations#supabase).

You need the [Supabase CLI](https://supabase.com/docs/guides/local-development/cli/getting-started) and a linked project.

1. Copy the functions and the migration:

   ```bash
   git clone --depth 1 https://github.com/alexadams6ix/supabase-imagera.git
   cp -r supabase-imagera/supabase/functions/imagera-* supabase/functions/
   cp supabase-imagera/supabase/migrations/*_generations.sql "supabase/migrations/$(date -u +%Y%m%d%H%M%S)_generations.sql"
   ```

2. Imagera signs its deliveries instead of signing in, so switch off the sign-in check for that one function in `supabase/config.toml`:

   ```toml
   [functions.imagera-webhook]
   verify_jwt = false
   ```

3. Make a key at [platform.imagera.ai/keys](https://platform.imagera.ai/keys). Choose `Test` to try everything first: a test key answers with sample files and costs nothing.

4. Add the address of your webhook at [platform.imagera.ai/webhooks](https://platform.imagera.ai/webhooks) and copy the signing secret:

   ```
   https://<project-ref>.supabase.co/functions/v1/imagera-webhook
   ```

5. Hand both to your project and deploy:

   ```bash
   supabase secrets set IMAGERA_API_KEY=ima_sk_... IMAGERA_WEBHOOK_SECRET=whsec_...
   supabase db push
   supabase functions deploy imagera-generate imagera-webhook
   ```

## Use it in your app

Start a run:

```ts
const { data } = await supabase.functions.invoke('imagera-generate', {
  body: { model: 'seedream-5-5', input: { prompt: 'A ceramic cup on a linen table, morning light' } },
})
```

Show it when it is ready:

```ts
supabase
  .channel('generations')
  .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'generations' }, async ({ new: run }) => {
    if (run.status === 'failed') return showMessage(run.error)
    if (run.status !== 'completed') return
    const { data } = await supabase.storage.from('generations').createSignedUrl(run.files[0].path, 3600)
    showPicture(data.signedUrl)
  })
  .subscribe()
```

Each entry of `files` has a `path` in the bucket and a `type` such as `image/png` or `video/mp4`.

Realtime tells your app only what happens while it is connected. A run can end before that, or while a phone is asleep, so read the table again each time the connection stands:

```ts
.on('system', {}, ({ status }) => status === 'ok' && showAll())
```

[`example/index.html`](example/index.html) is a whole page that does this: a prompt box and a wall of pictures that fills up by itself. Put in your project's address and publishable key, allow [anonymous sign-ins](https://supabase.com/docs/guides/auth/auth-anonymous), and open it.

![The example page: a prompt box, a list of models and eight finished pictures with their prompts](example/page.jpg)

<sub>The pictures were made by Seedream 5.5 from the prompts below them.</sub>

Before you put such a page online, give it a real sign-in. An anonymous visitor who clears the browser is a new person with 20 new runs.

## Choose the models and the limit

Your users spend your balance, so both stand at the top of `imagera-generate/index.ts`:

```ts
const MODELS = ['z-image', 'seedream-5-5', 'happywan']
const RUNS_A_DAY = 20
```

[platform.imagera.ai/models](https://platform.imagera.ai/models) has every model with its price and settings. Whatever you put into `input` goes to the model as it is, so `{ prompt, aspect_ratio: '16:9' }` works where the model knows `aspect_ratio`. As a second fence, give the key itself a spending cap and a list of models when you make it.

## Good to know

- A run that fails, or that the content filter stops, costs nothing and does not count towards the daily limit.
- The same row never starts two paid runs. If Imagera is busy or the line drops, the function sends the run again under the same `Idempotency-Key`.
- If a copy into Storage fails, Imagera delivers again a minute later, for up to two hours. A clip that takes longer than eight seconds to copy is finished in the background.
- Storage on the Free plan takes files of [up to 50 MB](https://supabase.com/docs/guides/storage/uploads/file-limits).
- An older project that still signs its users in with the legacy JWT secret answers 401. [Move it to signing keys](https://supabase.com/docs/guides/functions/auth-legacy-jwt) first.
- Deleting an account deletes its rows. Its files stay in the bucket until you remove them.
- On your own machine Imagera cannot reach `127.0.0.1`. Open a tunnel, add its address as a webhook, and set `IMAGERA_WEBHOOK_URL` to it.

## Tests

```bash
cp tests/.env supabase/functions/.env
supabase start
deno task test
```

This runs the whole path on a local Supabase: two people, Realtime, Storage, forged and repeated deliveries, slow and missing files, and 25 clicks at once. In place of the Imagera API there is a small server, `tests/imagera.ts`, that answers as [the API's OpenAPI document](https://api.imagera.ai/openapi.json) says.

## Who makes this

[Imagera](https://imagera.ai), the AI studio behind the API. Our own product runs on Supabase. This is not an official Supabase project.

[MIT](LICENSE)
