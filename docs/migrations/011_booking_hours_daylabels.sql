-- 예약 정보: 장소 카드에 '예약 필요/예약 완료' 상태와 예약번호·입장시간·링크 같은 메모를 붙인다.
alter table itinerary_items add column if not exists booking_status text
  check (booking_status is null or booking_status in ('needed','booked'));
alter table itinerary_items add column if not exists booking_info text;
-- 구글 영업시간 캐시(요일별 periods). 일정 날짜에 휴무/영업시간 외인지 판정하는 데 쓴다.
-- 기기마다 Places를 다시 부르지 않도록 서버에 저장하고, 장소가 바뀌면 비운다.
alter table itinerary_items add column if not exists hours jsonb;
-- 일차별 이름(예: {"6":"네르하"}). Day 탭에 날짜와 함께 보여준다.
alter table trips add column if not exists day_labels jsonb not null default '{}';
