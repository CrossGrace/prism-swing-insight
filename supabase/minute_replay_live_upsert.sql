-- Required by the scheduled mock follow-up writer, which replaces one stable
-- per-ticker snapshot instead of inserting a full multi-month copy every 5 min.
grant update on public.prism_minute_datasets to service_role;
