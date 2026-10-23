-- Trip Tracker DB 스키마 (Supabase Postgres)
-- Supabase 대시보드 > SQL Editor에 붙여넣고 실행하세요.
-- 기존 테이블이 있다면 먼저 지우고 새로 만듭니다 (개발 초기 단계라 데이터 보존 불필요).

drop table if exists checkins;
drop table if exists itinerary_items;
drop table if exists participants;
drop table if exists trips;

create extension if not exists pgcrypto;

create table trips (
  id uuid primary key default gen_random_uuid(),
  join_code text not null unique,
  master_client_id text, -- 현재 마스터의 client_id. 참여자 삭제 권한 판별에 사용.
  master_name text,      -- 마스터 이름(로그인 시 표시/매칭용)
  master_password_hash text, -- "scrypt$salt$hash". 다른 기기에서 마스터 로그인에 사용.
  name text not null,
  city text,
  country text,
  start_date date not null,
  end_date date not null,
  flight_out jsonb not null default '{}', -- {date, time, note}
  flight_in jsonb not null default '{}',
  accommodation jsonb not null default '{"mode":"none"}',
  style jsonb not null default '{}',
  budget numeric,
  currency text not null default 'KRW',
  retro_note text,
  created_at timestamptz not null default now()
);

create table participants (
  id uuid primary key default gen_random_uuid(),
  trip_id uuid not null references trips(id) on delete cascade,
  client_id text not null,
  name text not null,
  color text not null,
  created_at timestamptz not null default now(),
  unique (trip_id, client_id)
);

create table itinerary_items (
  id uuid primary key default gen_random_uuid(),
  trip_id uuid not null references trips(id) on delete cascade,
  day_index integer not null,
  day_date date not null,
  category text not null default 'tour'
    check (category in ('tour','food','cafe','shop','transit','lodging','stay','move')),
  place_name text not null,
  address text,
  lat double precision,
  lng double precision,
  start_time time,
  duration_minutes integer,
  notes text,
  rating smallint check (rating is null or rating between 1 and 5),
  status text not null default 'planned'
    check (status in ('planned','visited','skipped')),
  is_added boolean not null default false,
  is_ai boolean not null default false, -- AI 일정 생성/수정으로 추가된 항목
  sort_order integer not null default 0,
  created_at timestamptz not null default now()
);

create table checkins (
  id uuid primary key default gen_random_uuid(),
  item_id uuid not null references itinerary_items(id) on delete cascade,
  participant_id uuid not null references participants(id) on delete cascade,
  checked_in_at timestamptz not null default now(),
  unique (item_id, participant_id)
);

create table expenses (
  id uuid primary key default gen_random_uuid(),
  trip_id uuid not null references trips(id) on delete cascade,
  title text not null,
  amount numeric not null default 0,
  category text not null default 'etc',
  spent_on date,
  created_at timestamptz not null default now()
);

create index on itinerary_items (trip_id, day_index, sort_order);
create index on checkins (item_id);
create index on expenses (trip_id, spent_on);

-- 백엔드는 service_role 키로만 접속(RLS를 우회)하므로, 정책 없이 RLS를 켜서
-- 혹시라도 anon/authenticated 키가 노출되어도 아무 것도 못 읽게 막아둔다.
alter table trips enable row level security;
alter table participants enable row level security;
alter table itinerary_items enable row level security;
alter table checkins enable row level security;
alter table expenses enable row level security;
