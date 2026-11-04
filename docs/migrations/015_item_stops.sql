-- 투어처럼 한 일정 안에서 여러 곳을 들르는 경우의 코스 지점. [{name, address, lat, lng}]
-- 예전엔 "세비야 시내투어"가 집합 장소 한 점으로만 보여 어디를 도는지 지도에서 알 수 없었다.
alter table itinerary_items add column if not exists stops jsonb;
