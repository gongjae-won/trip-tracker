-- 001: itinerary_items.category 에 'transit'(교통) 추가
-- schema.sql은 drop/create라 재실행하면 데이터가 날아가므로, 프로덕션에는 이 증분 마이그레이션만 적용한다.
-- 적용: Supabase 대시보드 > SQL Editor 에 붙여넣고 실행.
--
-- 주의: category 에 걸린 기존 CHECK 제약의 이름이 환경마다 다를 수 있어(auto-naming),
-- 이름을 특정하지 않고 category 를 참조하는 CHECK 제약을 전부 찾아 제거한 뒤 새로 만든다(멱등).

do $$
declare c record;
begin
  for c in
    select con.conname
    from pg_constraint con
    join pg_class rel on rel.oid = con.conrelid
    where rel.relname = 'itinerary_items'
      and con.contype = 'c'
      and pg_get_constraintdef(con.oid) ilike '%category%'
  loop
    execute format('alter table itinerary_items drop constraint %I', c.conname);
  end loop;
end $$;

alter table itinerary_items add constraint itinerary_items_category_check
  check (category in ('tour','food','cafe','shop','transit','stay','move'));
