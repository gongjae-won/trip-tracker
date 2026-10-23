-- 일정 항목이 AI로 만들어졌는지(AI 일정 생성 / AI 일정 수정의 추가) 구분한다.
-- 예전엔 구분할 필드가 없어 AI가 만든 항목에도 "직접 추가" 배지가 붙었다.
-- 이 컬럼이 생기기 전에 만들어진 항목은 출처를 알 수 없어 false(직접 추가)로 남는다.
alter table itinerary_items add column if not exists is_ai boolean not null default false;
