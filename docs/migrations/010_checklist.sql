-- 여행 준비물/준비사항 체크리스트.
-- section은 "언제까지 챙길지" 묶음이다: docs(서류·예약, 미리), money(돈·통신, 1~2주 전),
-- pack(짐 싸기), day(출발 당일), return(귀국 전). 화면은 출발일 기준 D-day를 section별로 계산한다.
-- done_by는 누가 체크했는지(동행자 아바타 표시용). 참여자가 삭제돼도 체크 상태는 남긴다.
create table if not exists trip_checklist (
  id uuid primary key default gen_random_uuid(),
  trip_id uuid not null references trips(id) on delete cascade,
  section text not null default 'pack'
    check (section in ('docs','money','pack','day','return')),
  title text not null,
  note text,
  done boolean not null default false,
  done_by uuid references participants(id) on delete set null,
  done_at timestamptz,
  sort_order integer not null default 0,
  created_at timestamptz not null default now()
);
create index if not exists idx_trip_checklist_trip on trip_checklist(trip_id, section, sort_order);
alter table trip_checklist enable row level security;
