\set ON_ERROR_STOP on
\pset format unaligned
\pset tuples_only on
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
\o prism_market_intelligence_watchlist.json
SELECT coalesce(json_agg(t), '[]'::json) FROM public.prism_market_intelligence_watchlist AS t;
\o prism_market_intelligence_reports.json
SELECT coalesce(json_agg(t), '[]'::json) FROM public.prism_market_intelligence_reports AS t;
\o prism_market_intelligence_macro.json
SELECT coalesce(json_agg(t), '[]'::json) FROM public.prism_market_intelligence_macro AS t;
\o prism_market_intelligence_archive.json
SELECT coalesce(json_agg(t), '[]'::json) FROM public.prism_market_intelligence_archive AS t;
\o prism_v3_market_history.json
SELECT coalesce(json_agg(t), '[]'::json) FROM public.prism_v3_market_history AS t;
\o prism_minute_datasets.json
SELECT coalesce(json_agg(t), '[]'::json) FROM public.prism_minute_datasets AS t;
\o prism_simulation_runs.json
SELECT coalesce(json_agg(t), '[]'::json) FROM public.prism_simulation_runs AS t WHERE owner_id = :'source_owner';
\o
COMMIT;
