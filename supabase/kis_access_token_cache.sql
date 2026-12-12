create table if not exists public.prism_kis_access_token_cache (
    id text primary key check (id = 'minute-ingest'),
    ciphertext text not null,
    salt text not null,
    nonce text not null,
    auth_tag text not null,
    expires_at timestamp with time zone not null,
    updated_at timestamp with time zone not null default now()
);

alter table public.prism_kis_access_token_cache enable row level security;
revoke all on public.prism_kis_access_token_cache from public, anon, authenticated, service_role;
grant select, insert, update on public.prism_kis_access_token_cache to service_role;
