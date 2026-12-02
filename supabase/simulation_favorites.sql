alter table public.prism_simulation_runs
    add column if not exists favorite_at timestamptz;

create index if not exists prism_simulation_runs_owner_favorites_idx
    on public.prism_simulation_runs (owner_id, created_at desc, id desc)
    where favorite_at is not null;

grant update (favorite_at) on public.prism_simulation_runs to service_role;
