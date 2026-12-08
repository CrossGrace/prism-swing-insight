create table public.prism_market_intelligence_archive (
    ticker text not null references public.prism_market_intelligence_watchlist (ticker),
    report_date date not null,
    cutoff_at timestamptz not null,
    reconstructed_at timestamptz not null default now(),
    observations jsonb not null check (jsonb_typeof(observations) = 'array'),
    primary key (ticker, report_date),
    check (cutoff_at = ((report_date + time '09:00') at time zone 'Asia/Seoul'))
);

alter table public.prism_market_intelligence_archive enable row level security;
revoke all on public.prism_market_intelligence_archive from public, anon, authenticated, service_role;
grant select on public.prism_market_intelligence_archive to service_role;
