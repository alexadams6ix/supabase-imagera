/** The local project that `supabase start` runs. */
const { stdout } = await new Deno.Command('supabase', { args: ['status', '-o', 'json'], stderr: 'null' }).output()
export const { API_URL, PUBLISHABLE_KEY, SECRET_KEY } = JSON.parse(new TextDecoder().decode(stdout))

/** What its functions got from tests/.env. */
const env = await Deno.readTextFile(new URL('.env', import.meta.url))
export const SETTINGS = Object.fromEntries([...env.matchAll(/^(\w+)=(.+)$/gm)].map(([, name, value]) => [name, value]))
