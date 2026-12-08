create table public.prism_agent_daily_decisions (
    ticker text not null references public.prism_market_intelligence_watchlist (ticker),
    target_date date not null,
    version text not null,
    mode text not null check (mode in ('observed', 'retrospective')),
    as_of timestamptz not null,
    completed_at timestamptz not null,
    model text not null,
    effort text not null,
    opinion jsonb not null check (jsonb_typeof(opinion) = 'object'),
    evidence jsonb not null check (jsonb_typeof(evidence) = 'array'),
    usage jsonb,
    primary key (ticker, version, mode, target_date),
    check (as_of >= ((target_date + time '00:00') at time zone 'Asia/Seoul')),
    check (as_of < ((target_date + time '09:00') at time zone 'Asia/Seoul')),
    check (completed_at >= as_of),
    check ((mode = 'observed') = (completed_at < ((target_date + time '09:00') at time zone 'Asia/Seoul')))
);

alter table public.prism_agent_daily_decisions enable row level security;
revoke all on public.prism_agent_daily_decisions from public, anon, authenticated, service_role;
grant select, insert on public.prism_agent_daily_decisions to service_role;
