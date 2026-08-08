-- 004: 마스터(만든 사람) client_id 저장 + 참여자 삭제 권한
-- 같은 사람이 다른 기기/브라우저로 링크를 열면 새 참여자로 중복 등록되므로, 마스터가 정리할 수 있게 한다.

alter table trips add column if not exists master_client_id text;

-- 기존 트립은 가장 먼저 참여한 사람(= 만든 사람)을 마스터로 백필한다.
update trips t set master_client_id = (
  select p.client_id from participants p where p.trip_id = t.id order by p.created_at asc limit 1
) where master_client_id is null;
