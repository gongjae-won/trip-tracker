-- 005: 마스터 이름 + 비밀번호(해시) — 기기가 바뀌어도 이름+비밀번호로 마스터 로그인 가능하게.
-- master_password_hash 형식: "scrypt$<saltHex>$<hashHex>" (서버 hashPassword가 생성).

alter table trips add column if not exists master_name text;
alter table trips add column if not exists master_password_hash text;

-- 기존 트립은 최초 참여자 이름을 마스터 이름으로 백필(비밀번호는 없음 → 로그인 시 설정 필요).
update trips t set master_name = (
  select p.name from participants p where p.trip_id = t.id order by p.created_at asc limit 1
) where master_name is null;
