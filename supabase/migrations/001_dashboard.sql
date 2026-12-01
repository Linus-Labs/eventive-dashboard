-- Live dashboard: a minimal copy of the two Trello boards, read by the page.
-- Trello stays the source; every row here can be wiped and rebuilt from Trello.
-- The browser may only read, and only after both login steps (password + app code).

create table if not exists public.dash_cards (
  id          text primary key,            -- Trello card id
  board       text not null,               -- Trello board id
  kind        text not null check (kind in ('sales', 'ops')),
  closed      boolean not null default false,
  data        jsonb not null,              -- the page's view of the card
  updated_at  timestamptz not null default now()
);
create index if not exists dash_cards_board_idx on public.dash_cards (board);

create table if not exists public.dash_people (
  board     text not null,
  id        text not null,                 -- Trello member id
  name      text not null,
  username  text,
  primary key (board, id)
);

create table if not exists public.dash_meta (
  key         text primary key,
  value       jsonb,
  updated_at  timestamptz not null default now()
);

alter table public.dash_cards  enable row level security;
alter table public.dash_people enable row level security;
alter table public.dash_meta   enable row level security;

-- Read only, signed in, second step passed. No insert/update/delete policy at all:
-- only the server (service role) writes.
drop policy if exists dash_cards_read  on public.dash_cards;
drop policy if exists dash_people_read on public.dash_people;
drop policy if exists dash_meta_read   on public.dash_meta;
create policy dash_cards_read  on public.dash_cards  for select to authenticated using ((select auth.jwt() ->> 'aal') = 'aal2');
create policy dash_people_read on public.dash_people for select to authenticated using ((select auth.jwt() ->> 'aal') = 'aal2');
create policy dash_meta_read   on public.dash_meta   for select to authenticated using ((select auth.jwt() ->> 'aal') = 'aal2');

revoke all on public.dash_cards, public.dash_people, public.dash_meta from anon;
grant select on public.dash_cards, public.dash_people, public.dash_meta to authenticated;

-- Money from the Project Details add-on (public.cards) wins over Amazing Fields
-- once the add-on holds a value. A save in the add-on updates the dashboard row,
-- which Realtime then pushes to open pages.
create or replace function public.dash_merge_addon() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  update public.dash_cards d set
    data = d.data || jsonb_strip_nulls(jsonb_build_object(
      'revenue', new.projected_revenue, 'cogs', new.cogs, 'margin', new.margin,
      'prob', new.probability, 'deposit', case when new.deposit then 'yes' else null end,
      'close', new.expected_close, 'priority', new.priority, 'eventDate', new.event_date,
      'budget', new.initial_budget, 'source', new.lead_source, 'addon', true)),
    updated_at = now()
  where d.id = new.card_id;
  return new;
end $$;
drop trigger if exists dash_merge_addon on public.cards;
create trigger dash_merge_addon after insert or update on public.cards
  for each row execute function public.dash_merge_addon();

do $$ begin
  begin alter publication supabase_realtime add table public.dash_cards;  exception when duplicate_object then null; end;
  begin alter publication supabase_realtime add table public.dash_people; exception when duplicate_object then null; end;
  begin alter publication supabase_realtime add table public.dash_meta;   exception when duplicate_object then null; end;
end $$;
