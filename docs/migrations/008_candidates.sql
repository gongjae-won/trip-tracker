-- 일정 후보(위시리스트) 풀.
-- 아직 며칠차에 넣을지 정하지 않은 "가고 싶은 곳"을 모아두는 테이블.
-- day_index가 없어(별도 테이블) 기존 itinerary_items의 정렬/날씨/동기화 로직과 완전히 분리된다.
-- "N일차로 보내기"는 애플리케이션에서 itinerary_items로 옮기고 이 테이블에서 삭제한다(promote).
create table if not exists trip_candidates (
  id uuid primary key default gen_random_uuid(),
  trip_id uuid not null references trips(id) on delete cascade,
  category text not null default 'tour'
    check (category in ('tour','food','cafe','shop','transit','lodging')),
  place_name text not null,
  address text,
  lat double precision,
  lng double precision,
  notes text,
  created_at timestamptz not null default now()
);
create index if not exists idx_trip_candidates_trip on trip_candidates(trip_id);
