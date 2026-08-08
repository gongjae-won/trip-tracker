-- 006: 수동 추가용 '숙소'(lodging) 카테고리 추가.
-- 자동 관리 'stay'(밤 숙소/출발 숙소)는 설정 저장 시 재생성되며 지워지므로, 사용자가 "일정 중 숙소 복귀"
-- 같은 걸 직접 넣을 땐 별개 카테고리 'lodging'을 쓴다(정렬·편집 대상, sync가 안 건드림).

do $$
declare c record;
begin
  for c in
    select con.conname from pg_constraint con
    join pg_class rel on rel.oid = con.conrelid
    where rel.relname = 'itinerary_items' and con.contype = 'c'
      and pg_get_constraintdef(con.oid) ilike '%category%'
  loop
    execute format('alter table itinerary_items drop constraint %I', c.conname);
  end loop;
end $$;

alter table itinerary_items add constraint itinerary_items_category_check
  check (category in ('tour','food','cafe','shop','transit','lodging','stay','move'));
