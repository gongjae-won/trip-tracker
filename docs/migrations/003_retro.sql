-- 003: 여행 회고/기록 (텍스트)
-- 장소별 별점(itinerary_items.rating) + 여행 총평(trips.retro_note). 증분 ALTER, 데이터 보존.

alter table itinerary_items add column if not exists rating smallint;
alter table trips add column if not exists retro_note text;

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'itinerary_items_rating_check') then
    alter table itinerary_items add constraint itinerary_items_rating_check
      check (rating is null or rating between 1 and 5);
  end if;
end $$;
