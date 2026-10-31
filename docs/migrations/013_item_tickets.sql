-- 일정에 붙이는 티켓·바우처 파일(열차 PDF, QR 이미지 등). 파일은 Supabase Storage 비공개 버킷
-- trip-tickets에 두고, 참여 코드로만 서버를 통해 받는다. 읽기 전용 링크에는 내려가지 않는다.
create table if not exists item_tickets (
  id uuid primary key default gen_random_uuid(),
  trip_id uuid not null references trips(id) on delete cascade,
  item_id uuid not null references itinerary_items(id) on delete cascade,
  file_name text not null,
  mime text not null,
  size_bytes integer not null,
  storage_path text not null,
  created_at timestamptz not null default now()
);
create index if not exists item_tickets_trip_idx on item_tickets(trip_id);
