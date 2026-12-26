-- One row for each picture, clip or sound that somebody asks for.
create table public.generations (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users on delete cascade,
  model text not null,
  input jsonb not null,
  status text not null default 'running' check (status in ('running', 'completed', 'failed')),
  files jsonb not null default '[]',
  error text,
  request_id text unique,
  created_at timestamptz not null default now(),
  finished_at timestamptz
);

create index on public.generations (user_id, created_at desc);

-- People read their own rows. Only the two functions write.
alter table public.generations enable row level security;
revoke all on public.generations from anon, authenticated;
grant select on public.generations to authenticated;
grant select, insert, update on public.generations to service_role;

create policy "Read your own generations" on public.generations
  for select to authenticated
  using (user_id = (select auth.uid()));

-- The finished files: a private bucket with a folder for each person.
insert into storage.buckets (id, name, public) values ('generations', 'generations', false);

create policy "Read your own generated files" on storage.objects
  for select to authenticated
  using (bucket_id = 'generations' and (storage.foldername(name))[1] = (select auth.uid())::text);

-- The app hears at once when a row changes.
alter publication supabase_realtime add table public.generations;

-- Adds a row, unless this person has used up their runs of the last 24 hours. Failed runs cost nothing and do not
-- count. The lock keeps ten quick clicks from slipping through together.
create function public.start_generation(owner uuid, model text, input jsonb, runs_a_day integer)
returns uuid
language sql
set search_path = ''
as $$
  select pg_advisory_xact_lock(hashtextextended(owner::text, 0));

  insert into public.generations (user_id, model, input)
  select owner, start_generation.model, start_generation.input
  where runs_a_day > (
    select count(*)
    from public.generations as earlier
    where earlier.user_id = owner
      and earlier.status <> 'failed'
      and earlier.created_at > now() - interval '24 hours'
  )
  returning id;
$$;

revoke execute on function public.start_generation from public, anon, authenticated;
grant execute on function public.start_generation to service_role;
