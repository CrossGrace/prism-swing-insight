-- Reconstruct OCI sessions using the same session dates as the minute replay.
-- Select the chosen historical window and run after importing timestamped market evidence.
with minute_dataset as (
    select dataset
    from public.prism_minute_datasets
    where ticker = '010060' and dataset->'sessions'->0->>0 <= '2026-09-11'
        and dataset->'sessions'->-1->>0 >= '2026-12-07'
    order by created_at desc
    limit 1
), session_dates as (
    select distinct (session->>0)::date as report_date
    from minute_dataset cross join lateral jsonb_array_elements(dataset->'sessions') as session
    where session->>0 between '2026-09-11' and '2026-12-07'
), cutoffs as (
    select report_date, ((report_date + time '09:00') at time zone 'Asia/Seoul') as cutoff_at
    from session_dates
), windows as (
    select report_date, cutoff_at,
        lag(cutoff_at, 1, cutoff_at - interval '1 day') over (order by report_date) as previous_open
    from cutoffs
)
insert into public.prism_market_intelligence_archive (ticker, report_date, cutoff_at, observations)
select '010060', w.report_date, w.cutoff_at, coalesce(evidence.observations, '[]'::jsonb)
from windows w
cross join lateral (
    select jsonb_agg(payload order by series, observed_at desc, id) as observations
    from (
        (
            select distinct on (series) id, series, observed_at, payload
            from public.prism_v3_market_history
            where (ticker = '010060' or ticker is null)
                and series in ('KOSPI_DAILY', 'KOSDAQ_DAILY', 'NASDAQ', 'SECTOR_DAILY', 'CHIPS_DAILY', 'SOLAR_DAILY')
                and available_at < w.cutoff_at and observed_at >= w.cutoff_at - interval '7 days'
            order by series, observed_at desc, available_at asc, id
        )
        union all
        (
            select id, series, observed_at, payload
            from public.prism_v3_market_history
            where (ticker = '010060' or ticker is null)
                and available_at >= w.previous_open and available_at < w.cutoff_at
                and (
                    series = 'RATE_DECISION'
                    or (series in ('DART', 'ECONOMIC_EVENT') and payload->>'provider' = 'VERIFIED_PUBLICATION')
                    or (series = 'NEWS' and payload->>'provider' = 'TIME_MACHINE'
                        and observed_at >= w.previous_open - interval '3 days')
                )
            order by observed_at desc, id
            limit 16
        )
    ) samples
) evidence
on conflict (ticker, report_date) do nothing;
