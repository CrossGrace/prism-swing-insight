create table public.prism_minute_datasets (
    id text primary key check (id ~ '^[0-9a-f]{64}$'),
    ticker text not null check (ticker in ('010060', '010120')),
    created_at timestamptz not null default now(),
    dataset jsonb not null check (
        (dataset ->> 'version' = '1' and dataset ->> 'ticker' = ticker
        and jsonb_array_length(dataset -> 'sessions') between 2 and 150) is true
    )
);

create index prism_minute_datasets_latest_idx
    on public.prism_minute_datasets (ticker, created_at desc, id desc);

alter table public.prism_minute_datasets enable row level security;
revoke all on public.prism_minute_datasets from public, anon, authenticated, service_role;
grant select, insert, update on public.prism_minute_datasets to service_role;
