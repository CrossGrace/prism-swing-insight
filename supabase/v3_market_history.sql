create table public.prism_v3_market_history (
    id text primary key,
    ticker text check (ticker in ('010060', '010120')),
    series text not null,
    observed_at timestamptz not null,
    available_at timestamptz not null check (available_at >= observed_at),
    source text not null check (length(source) between 1 and 200),
    payload jsonb not null check (jsonb_typeof(payload) = 'object')
);

create index prism_v3_market_history_asof_idx
    on public.prism_v3_market_history (series, ticker, available_at desc);

alter table public.prism_v3_market_history enable row level security;
revoke all on public.prism_v3_market_history from public, anon, authenticated, service_role;
grant select, insert on public.prism_v3_market_history to service_role;
