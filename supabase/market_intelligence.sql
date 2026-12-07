create table public.prism_market_intelligence_watchlist (
    ticker text primary key check (ticker in ('010060', '010120')),
    enabled boolean not null
);

insert into public.prism_market_intelligence_watchlist (ticker, enabled)
    values ('010060', true), ('010120', false);

create table public.prism_market_intelligence_reports (
    ticker text not null references public.prism_market_intelligence_watchlist (ticker),
    report_date date not null,
    collected_at timestamptz not null,
    provider text not null check (provider in ('Perplexity', 'Web research')),
    phase text not null check (phase in ('preopen', 'late')),
    sections jsonb not null check (jsonb_typeof(sections) = 'array' and jsonb_array_length(sections) = 4),
    cost_usd numeric check (cost_usd >= 0),
    primary key (ticker, report_date),
    check ((collected_at at time zone 'Asia/Seoul')::date = report_date),
    check ((phase = 'preopen') = ((collected_at at time zone 'Asia/Seoul')::time < time '09:00'))
);

alter table public.prism_market_intelligence_watchlist enable row level security;
alter table public.prism_market_intelligence_reports enable row level security;
revoke all on public.prism_market_intelligence_watchlist, public.prism_market_intelligence_reports
    from public, anon, authenticated, service_role;
grant select, update (enabled) on public.prism_market_intelligence_watchlist to service_role;
grant select, insert on public.prism_market_intelligence_reports to service_role;
