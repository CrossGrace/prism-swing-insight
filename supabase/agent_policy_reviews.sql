create table public.prism_agent_policy_reviews (
    ticker text not null references public.prism_market_intelligence_watchlist (ticker),
    review_date date not null,
    version text not null,
    as_of timestamptz not null,
    completed_at timestamptz not null,
    model text not null,
    effort text not null,
    policy jsonb not null check (jsonb_typeof(policy) = 'object'),
    opinion jsonb not null check (jsonb_typeof(opinion) = 'object'),
    recommendation jsonb not null check (jsonb_typeof(recommendation) = 'object'),
    evidence jsonb not null check (jsonb_typeof(evidence) = 'array'),
    usage jsonb,
    primary key (ticker, version, review_date),
    check ((as_of at time zone 'Asia/Seoul')::date = review_date),
    check (completed_at >= as_of)
);

alter table public.prism_agent_policy_reviews enable row level security;
revoke all on public.prism_agent_policy_reviews from public, anon, authenticated, service_role;
grant select, insert on public.prism_agent_policy_reviews to service_role;
