-- Shared copy of the planner. One row per thing (a task, a habit, a day of water...).
-- Browsers read rows directly and write through planner_push. Jarvis goes through the
-- "planner" edge function, which can never read or write the journal.

create schema if not exists private;
revoke all on schema private from public, anon, authenticated;

-- Only accounts listed here can use the planner. A stranger who signs up gets nothing.
create table public.planner_owners (
  user_id uuid primary key references auth.users (id) on delete cascade,
  tz text not null default 'UTC'
);
alter table public.planner_owners enable row level security;
revoke all on public.planner_owners from public, anon, authenticated;

create sequence private.planner_rev;

create table public.planner_records (
  user_id uuid not null references auth.users (id) on delete cascade,
  kind text not null check (kind in ('profile', 'item', 'habit', 'goal', 'water', 'session', 'journal')),
  id text not null check (length(id) between 1 and 300),
  data jsonb,
  deleted boolean not null default false,
  rev bigint not null,
  updated_at timestamptz not null default now(),
  primary key (user_id, kind, id),
  check (deleted = (data is null)),
  check (data is null or (jsonb_typeof(data) = 'object' and octet_length(data::text) <= 400000))
);
create index planner_records_rev on public.planner_records (user_id, rev);
alter table public.planner_records enable row level security;
revoke all on public.planner_records from public, anon, authenticated;
grant select on public.planner_records to authenticated;

-- Keys for Jarvis. Only a fingerprint (SHA-256) is stored, never the key.
create table public.planner_keys (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  name text not null check (length(name) between 1 and 60),
  hash text not null unique check (hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now(),
  last_used_at timestamptz
);
create index planner_keys_user on public.planner_keys (user_id);
alter table public.planner_keys enable row level security;
revoke all on public.planner_keys from public, anon, authenticated;
grant select (id, name, created_at, last_used_at), insert (name, hash), delete on public.planner_keys to authenticated;
-- delete ... where id = x and the row policies need to read these
grant select (user_id) on public.planner_keys to authenticated;

create function public.is_planner_owner() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.planner_owners o where o.user_id = auth.uid());
$$;
revoke all on function public.is_planner_owner() from public, anon;
grant execute on function public.is_planner_owner() to authenticated;

create policy "owner reads own records" on public.planner_records for select to authenticated
  using (user_id = (select auth.uid()) and (select public.is_planner_owner()));
create policy "owner reads own keys" on public.planner_keys for select to authenticated
  using (user_id = (select auth.uid()) and (select public.is_planner_owner()));
create policy "owner adds own keys" on public.planner_keys for insert to authenticated
  with check (user_id = (select auth.uid()) and (select public.is_planner_owner()));
create policy "owner removes own keys" on public.planner_keys for delete to authenticated
  using (user_id = (select auth.uid()) and (select public.is_planner_owner()));

-- changes: [{ kind, id, data | null, base }]. base is the rev the writer last saw (0 = new).
-- A row somebody else changed since is not touched: it comes back under "conflicts" to be merged.
create function private.planner_apply(uid uuid, changes jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  c jsonb; cur public.planner_records; r bigint; d jsonb;
  saved jsonb := '[]'; conflicts jsonb := '[]';
begin
  if jsonb_typeof(changes) is distinct from 'array' or jsonb_array_length(changes) > 500 then
    raise exception 'changes must be a list of at most 500';
  end if;
  -- one writer at a time per person, so revs always become visible in order and no reader skips one
  perform pg_advisory_xact_lock(hashtextextended('planner:' || uid::text, 0));
  for c in select value from jsonb_array_elements(changes) loop
    select * into cur from public.planner_records p
      where p.user_id = uid and p.kind = c ->> 'kind' and p.id = c ->> 'id';
    if coalesce(cur.rev, 0) <> coalesce((c ->> 'base')::bigint, 0) then
      conflicts := conflicts || jsonb_build_object('kind', c ->> 'kind', 'id', c ->> 'id',
        'data', cur.data, 'deleted', coalesce(cur.deleted, true), 'rev', coalesce(cur.rev, 0));
      continue;
    end if;
    d := nullif(c -> 'data', 'null'::jsonb);
    r := nextval('private.planner_rev');
    insert into public.planner_records as p (user_id, kind, id, data, deleted, rev)
      values (uid, c ->> 'kind', c ->> 'id', d, d is null, r)
      on conflict (user_id, kind, id) do update
        set data = excluded.data, deleted = excluded.deleted, rev = excluded.rev, updated_at = now();
    saved := saved || jsonb_build_object('kind', c ->> 'kind', 'id', c ->> 'id', 'rev', r);
  end loop;
  return jsonb_build_object('saved', saved, 'conflicts', conflicts);
end $$;
revoke all on function private.planner_apply(uuid, jsonb) from public, anon, authenticated;

create function public.planner_push(changes jsonb, tz text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_planner_owner() then raise exception 'not allowed' using errcode = '42501'; end if;
  if tz is not null and length(tz) <= 64 then
    update public.planner_owners o set tz = planner_push.tz
      where o.user_id = auth.uid() and o.tz <> planner_push.tz
        and exists (select 1 from pg_catalog.pg_timezone_names n where n.name = planner_push.tz);
  end if;
  return private.planner_apply(auth.uid(), changes);
end $$;
revoke all on function public.planner_push(jsonb, text) from public, anon;
grant execute on function public.planner_push(jsonb, text) to authenticated;

-- ---- for the edge function only ----
create function public.planner_key_owner(key_hash text) returns table (user_id uuid, tz text)
language sql security definer set search_path = '' as $$
  update public.planner_keys k set last_used_at = now()
    from public.planner_owners o
    where k.hash = key_hash and o.user_id = k.user_id
    returning o.user_id, o.tz;
$$;
create function public.planner_load_for(uid uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('kind', kind, 'id', id, 'data', data, 'rev', rev)
      order by id collate "C"), '[]')
    from public.planner_records where user_id = uid and not deleted and kind <> 'journal';
$$;
-- all or nothing: if any row changed meanwhile, none is saved
create function public.planner_push_for(uid uuid, changes jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare r jsonb;
begin
  if exists (select 1 from jsonb_array_elements(changes) c where c ->> 'kind' not in ('item', 'habit', 'goal', 'water', 'session')) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  begin
    r := private.planner_apply(uid, changes);
    if jsonb_array_length(r -> 'conflicts') > 0 then raise exception 'conflict' using errcode = 'PL001'; end if;
  exception when sqlstate 'PL001' then
    r := jsonb_set(r, '{saved}', '[]');
  end;
  return r;
end $$;
revoke all on function public.planner_key_owner(text), public.planner_load_for(uuid), public.planner_push_for(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.planner_key_owner(text), public.planner_load_for(uuid), public.planner_push_for(uuid, jsonb) to service_role;
