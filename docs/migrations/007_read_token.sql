-- 읽기 전용 공유를 서버에서 강제하기 위한 별도 토큰.
-- 기존 읽기전용 링크(?code=<join_code>&ro=1)는 참여코드를 그대로 노출해, 받은 사람이 ro=1만 떼거나
-- API를 직접 호출하면 편집이 가능했다. read_token은 join_code와 분리된 값이라, 읽기전용 링크에는
-- 이 토큰만 담고(참여코드는 감춤) 서버가 이 토큰으로는 조회(GET)만 허용한다.
alter table trips add column if not exists read_token text;

-- 기존 트립 백필: 하이픈 뗀 UUID(32자 hex)를 토큰으로.
update trips set read_token = replace(gen_random_uuid()::text, '-', '') where read_token is null;

alter table trips alter column read_token set not null;
create unique index if not exists trips_read_token_idx on trips (read_token);
