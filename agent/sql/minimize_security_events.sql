-- Apply in the Supabase SQL Editor after the Agent writes only user_hash and layer.
-- Prune old audit events, remove legacy identifiers and snippets, and schedule retention.
begin;

create extension if not exists pg_cron;

alter table public.ai_security_events
    enable row level security,
    drop column if exists thread_id,
    drop column if exists snippet;

revoke all privileges on table public.ai_security_events from public, anon, authenticated;
revoke all privileges (id, created_at, user_hash, layer) on table public.ai_security_events
    from public, anon, authenticated;

delete from public.ai_security_events
where created_at < now() - interval '30 days';

update public.ai_security_events
set user_hash = null
where user_hash is not null
  and user_hash !~ '^hmac-sha256:[0-9a-f]{64}$';

select cron.schedule(
    'suburblens-ai-security-events-retention',
    '15 3 * * *',
    $retention$
    delete from public.ai_security_events
    where created_at < now() - interval '30 days';
    $retention$
);

commit;
