-- 참여자 = 사람, 기기는 여러 개. 예전엔 participants.client_id(브라우저 하나)가 곧 사람이라
-- Safari/홈 화면 앱/새 폰으로 들어올 때마다 같은 사람이 새 참여자로 중복 생성됐다.
-- 이제 이름 + 개인 PIN으로 다른 기기에서도 같은 참여자로 이어진다(participant_devices에 기기 추가).
alter table participants add column if not exists pin_hash text; -- "scrypt$salt$hash"
create table if not exists participant_devices (
  trip_id uuid not null references trips(id) on delete cascade,
  client_id text not null,
  participant_id uuid not null references participants(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (trip_id, client_id)
);
create index if not exists idx_participant_devices_participant on participant_devices(participant_id);
alter table participant_devices enable row level security;
insert into participant_devices (trip_id, client_id, participant_id)
  select trip_id, client_id, id from participants
  on conflict (trip_id, client_id) do nothing;

-- 마스터도 기기가 아니라 사람으로 판단한다(마스터가 폰·PC 어디서 들어와도 마스터).
alter table trips add column if not exists master_participant_id uuid references participants(id) on delete set null;
update trips t set master_participant_id = p.id
  from participants p
  where p.trip_id = t.id and p.client_id = t.master_client_id and t.master_participant_id is null;
