create table if not exists public.ncm_support_tickets (
  id uuid primary key default gen_random_uuid(),
  ticket_id text,
  ticket_type text not null check (ticket_type in ('General','Order Processing','Return','Pickup','COD Transfer')),
  message text,
  ticket_status text not null default 'submitted',
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);

create index if not exists ncm_support_tickets_created_at_idx
  on public.ncm_support_tickets (created_at desc);

alter table public.ncm_support_tickets enable row level security;
revoke all on table public.ncm_support_tickets from public, anon, authenticated;
grant all on table public.ncm_support_tickets to service_role;

comment on table public.ncm_support_tickets is
  'Admin-submitted Nepal Can Move vendor support tickets. COD bank account details are intentionally not stored.';
