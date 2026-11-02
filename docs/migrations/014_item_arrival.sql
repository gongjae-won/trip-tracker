-- 이동(열차·버스 등) 일정의 도착지. 출발지는 기존 place_name/lat/lng, 도착지는 아래 칸에 둔다.
-- 예전엔 위치가 하나뿐이라 "아토차 → 세비야" 열차 다음에 바로 호텔이 이어져 도착역이 지도에 안 보였다.
alter table itinerary_items add column if not exists to_place_name text;
alter table itinerary_items add column if not exists to_address text;
alter table itinerary_items add column if not exists to_lat double precision;
alter table itinerary_items add column if not exists to_lng double precision;
alter table itinerary_items add column if not exists arrive_time time;
