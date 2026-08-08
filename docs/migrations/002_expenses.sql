-- 002: 예산/경비 관리 (정산 없음)
-- trips 에 예산 총액/통화 추가 + expenses 테이블 신설. 증분 ALTER 이므로 기존 데이터 보존.

alter table trips add column if not exists budget numeric;
alter table trips add column if not exists currency text not null default 'KRW';

create table if not exists expenses (
  id uuid primary key default gen_random_uuid(),
  trip_id uuid not null references trips(id) on delete cascade,
  title text not null,
  amount numeric not null default 0,
  category text not null default 'etc',
  spent_on date,
  created_at timestamptz not null default now()
);
create index if not exists expenses_trip_idx on expenses (trip_id, spent_on);

-- 백엔드는 service_role 로만 접근하므로 정책 없이 RLS 만 켜둔다(기존 테이블과 동일 패턴).
alter table expenses enable row level security;
