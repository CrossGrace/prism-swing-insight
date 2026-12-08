create table if not exists public.prism_market_intelligence_macro (
    report_date date not null,
    phase text not null check (phase in ('preopen', 'late', 'reconstructed')),
    captured_at timestamptz not null,
    available_at timestamptz not null default statement_timestamp() check (available_at >= captured_at),
    indicators jsonb not null check (jsonb_typeof(indicators) = 'array'),
    executive_summary jsonb check (jsonb_typeof(executive_summary) = 'object'),
    stage smallint generated always as (case when executive_summary is null then 0 else 1 end) stored,
    primary key (report_date, phase, captured_at, stage),
    check (phase = 'reconstructed' or (captured_at at time zone 'Asia/Seoul')::date = report_date),
    check (phase <> 'preopen' or available_at < ((report_date + time '09:00') at time zone 'Asia/Seoul')),
    check (phase <> 'late' or available_at >= ((report_date + time '09:00') at time zone 'Asia/Seoul'))
);

create unique index if not exists prism_mi_macro_reconstructed_day_idx
    on public.prism_market_intelligence_macro (report_date) where phase = 'reconstructed';

alter table public.prism_market_intelligence_macro enable row level security;
revoke all on public.prism_market_intelligence_macro from public, anon, authenticated, service_role;
grant select, insert on public.prism_market_intelligence_macro to service_role;
