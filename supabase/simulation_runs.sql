create table public.prism_simulation_runs (
    id uuid primary key,
    owner_id text not null,
    created_at timestamptz not null default now(),
    summary jsonb not null,
    result jsonb not null
);

create index prism_simulation_runs_owner_recent_idx
    on public.prism_simulation_runs (owner_id, created_at desc, id desc);

alter table public.prism_simulation_runs enable row level security;
revoke all on public.prism_simulation_runs from public, anon, authenticated, service_role;
grant select, insert on public.prism_simulation_runs to service_role;
