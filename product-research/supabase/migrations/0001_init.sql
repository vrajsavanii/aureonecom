-- AUREON Product Radar — Initial Schema (0001_init.sql)
-- Matches CLAUDE.md section 12 verbatim in table names, column names, and types,
-- with pgvector, HNSW cosine indexes, safe IF NOT EXISTS guards, additive
-- updated_at/supporting indexes, CHECK invariants, and RLS enabled on all 13
-- tables with NO anonymous policies (default-deny for anon/authenticated).

create extension if not exists vector;

create table if not exists channels (
    id uuid primary key default gen_random_uuid(),
    tg_chat_id bigint unique not null,
    name text,
    active boolean default true,
    consent_note text,
    last_message_id bigint default 0 check (last_message_id >= 0),
    updated_at timestamptz not null default now()
);

create table if not exists messages (
    id uuid primary key default gen_random_uuid(),
    channel_id uuid not null references channels,
    message_id bigint not null,
    grouped_id bigint,
    posted_at timestamptz not null,
    edited_at timestamptz,
    text text,
    status text not null default 'new' check (char_length(trim(status)) > 0),
    updated_at timestamptz not null default now(),
    unique (channel_id, message_id)
);

create table if not exists media (
    id uuid primary key default gen_random_uuid(),
    message_ref uuid not null references messages on delete cascade,
    sha256 text not null check (char_length(sha256) = 64),
    phash bit(64),
    path text not null check (char_length(trim(path)) > 0),
    ocr_text text,
    embedding vector(768),
    unique (message_ref, sha256)
);

create table if not exists products (
    id uuid primary key default gen_random_uuid(),
    title text not null check (char_length(trim(title)) > 0),
    attributes jsonb default '{}',
    text_embedding vector(384),
    status text not null default 'new' check (char_length(trim(status)) > 0),
    next_review_at timestamptz,
    created_at timestamptz default now(),
    updated_at timestamptz not null default now()
);

create table if not exists offers (
    id uuid primary key default gen_random_uuid(),
    product_id uuid references products,
    message_ref uuid not null references messages,
    price numeric(12,2) check (price is null or price >= 0),
    unit text,
    moq int check (moq is null or moq >= 0),
    extraction jsonb not null,
    observed_at timestamptz not null
);

create table if not exists research_runs (
    id uuid primary key default gen_random_uuid(),
    product_id uuid not null references products,
    trigger text not null check (char_length(trim(trigger)) > 0),
    status text not null check (char_length(trim(status)) > 0),
    scoring_version text not null check (char_length(trim(scoring_version)) > 0),
    created_at timestamptz default now()
);

create table if not exists scrape_runs (
    id uuid primary key default gen_random_uuid(),
    provider text not null check (char_length(trim(provider)) > 0),
    kind text not null check (char_length(trim(kind)) > 0),
    cache_key text not null check (char_length(trim(cache_key)) > 0),
    external_run_id text,
    status text not null check (char_length(trim(status)) > 0),
    cost_usd numeric(10,6) check (cost_usd is null or cost_usd >= 0),
    result jsonb,
    created_at timestamptz default now()
);

create table if not exists matches (
    id uuid primary key default gen_random_uuid(),
    run_id uuid not null references research_runs,
    asin text not null check (char_length(trim(asin)) > 0),
    listing jsonb not null,
    detail jsonb,
    image_sim numeric(5,4) check (image_sim is null or (image_sim >= -1 and image_sim <= 1)),
    text_sim numeric(5,4) check (text_sim is null or (text_sim >= -1 and text_sim <= 1)),
    verdict text not null check (verdict in ('exact', 'similar', 'unsure', 'different')),
    unique (run_id, asin)
);

create table if not exists estimates (
    id uuid primary key default gen_random_uuid(),
    run_id uuid not null references research_runs,
    inputs jsonb not null,
    outputs jsonb not null,
    score numeric(5,2) check (score is null or (score >= 0 and score <= 100)),
    flags text[] default '{}'
);

create table if not exists decisions (
    id uuid primary key default gen_random_uuid(),
    product_id uuid not null references products,
    decision text not null check (char_length(trim(decision)) > 0),
    created_at timestamptz default now()
);

create table if not exists jobs (
    id bigserial primary key,
    kind text not null check (char_length(trim(kind)) > 0),
    payload jsonb not null,
    dedupe_key text unique,
    priority int default 0,
    status text not null default 'queued'
        check (status in ('queued', 'running', 'done', 'failed', 'dead', 'cancelled')),
    attempts int default 0 check (attempts >= 0),
    run_after timestamptz default now(),
    locked_at timestamptz,
    last_error text,
    updated_at timestamptz not null default now()
);

create table if not exists reports (
    report_date date primary key,
    body jsonb not null,
    sent_at timestamptz
);

create table if not exists settings (
    key text primary key,
    value jsonb not null,
    updated_at timestamptz not null default now()
);

-- Keep updated_at current on mutable tables
create or replace function radar_set_updated_at()
returns trigger
language plpgsql
as $$
begin
    new.updated_at = now();
    return new;
end;
$$;

drop trigger if exists trg_channels_updated_at on channels;
create trigger trg_channels_updated_at
    before update on channels
    for each row execute function radar_set_updated_at();

drop trigger if exists trg_messages_updated_at on messages;
create trigger trg_messages_updated_at
    before update on messages
    for each row execute function radar_set_updated_at();

drop trigger if exists trg_products_updated_at on products;
create trigger trg_products_updated_at
    before update on products
    for each row execute function radar_set_updated_at();

drop trigger if exists trg_jobs_updated_at on jobs;
create trigger trg_jobs_updated_at
    before update on jobs
    for each row execute function radar_set_updated_at();

drop trigger if exists trg_settings_updated_at on settings;
create trigger trg_settings_updated_at
    before update on settings
    for each row execute function radar_set_updated_at();

-- Required section 12 indexes (including HNSW cosine indexes for pgvector)
create index if not exists idx_jobs_status_priority_run_after
    on jobs (status, priority desc, run_after);

create index if not exists idx_scrape_runs_cache_key_created_at
    on scrape_runs (cache_key, created_at desc);

create index if not exists idx_media_embedding_hnsw
    on media using hnsw (embedding vector_cosine_ops);

create index if not exists idx_products_text_embedding_hnsw
    on products using hnsw (text_embedding vector_cosine_ops);

-- Supporting operational indexes
create index if not exists idx_messages_channel_posted_at
    on messages (channel_id, posted_at desc);

create index if not exists idx_media_sha256
    on media (sha256);

create index if not exists idx_products_status_next_review
    on products (status, next_review_at);

create index if not exists idx_offers_product_observed_at
    on offers (product_id, observed_at desc);

create index if not exists idx_research_runs_product_created_at
    on research_runs (product_id, created_at desc);

create index if not exists idx_scrape_runs_provider_created_at
    on scrape_runs (provider, created_at desc);

create index if not exists idx_matches_asin
    on matches (asin);

create index if not exists idx_estimates_run_id
    on estimates (run_id);

create index if not exists idx_decisions_product_created_at
    on decisions (product_id, created_at desc);

-- Row Level Security: enabled on ALL 13 tables with NO anonymous policies.
-- Supabase anon/authenticated roles are denied by default; the worker uses
-- service_role or the direct Postgres owner connection.
alter table channels enable row level security;
alter table messages enable row level security;
alter table media enable row level security;
alter table products enable row level security;
alter table offers enable row level security;
alter table research_runs enable row level security;
alter table scrape_runs enable row level security;
alter table matches enable row level security;
alter table estimates enable row level security;
alter table decisions enable row level security;
alter table jobs enable row level security;
alter table reports enable row level security;
alter table settings enable row level security;
