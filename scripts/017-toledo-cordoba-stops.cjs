// 12/20 톨레도·12/22 코르도바 세부 코스 입력 + 톨레도역 → 구시가 도보 일정 추가.
// 시각은 앞뒤 일정에 맞춘 예상치. 실행: node scripts/017-toledo-cordoba-stops.cjs
const fs = require("fs"), path = require("path");
fs.readFileSync(path.join(__dirname, "../server/.env"), "utf8").split("\n").forEach((l) => {
  const m = l.match(/^([A-Z_]+)=(.*)$/); if (m) process.env[m[1]] = m[2].replace(/^"|"$/g, "");
});
const { Client } = require("pg");
const WALK = {
  place_name: "톨레도역 → 구시가 도보 (약 25분)", category: "transit", start_time: "09:55", duration_minutes: 25,
  address: "Paseo de la Rosa, 2, 45006 Toledo (톨레도역)", lat: 39.86236, lng: -4.01119,
  notes: "역 앞 길을 따라 알칸타라 다리로 타호강을 건너 오르막을 오르면 소코도베르 광장 · 오르막이 힘들면 역 앞 시내버스로 소코도베르까지(노선은 정류장에서 확인)",
  stops: [{ name: "알칸타라 다리", address: "Puente de Alcántara, 45006 Toledo", lat: 39.860428, lng: -4.0174076, time: "10:05", minutes: 5, note: "로마 시대에 처음 놓인 다리 · 건너며 구시가와 알카사르를 올려다보는 사진 포인트" }]
};
const updates = [
  { id: "4ef81e1a", stops: [ // 소코도베르 광장 → 산토 토메 가는 길
    { name: "알카사르 (외관)", address: "C. de la Unión, s/n, 45001 Toledo", lat: 39.8577545, lng: -4.0204962, time: "10:25", minutes: 5, note: "광장 바로 위 언덕의 요새 · 지금은 군사 박물관이라 외관만" },
    { name: "코메르시오 거리", address: "C. del Comercio, 45001 Toledo", lat: 39.8589919, lng: -4.0226835, time: "10:30", minutes: 5, note: "구시가 중심 상점가 · 마사판(아몬드 과자) 가게가 많아요" },
    { name: "시청 광장 (대성당 정면)", address: "Pl. del Ayuntamiento, 45002 Toledo", lat: 39.8568843, lng: -4.0248816, time: "10:38", minutes: 5, note: "대성당 정면 외관 · 내부는 14:30에 다시 와요" }
  ] },
  { id: "a10eae92", stops: [ // 시나고가 → 산 마르틴 다리 가는 길
    { name: "산 후안 데 로스 레예스 수도원", address: "C. de los Reyes Católicos, 17, 45002 Toledo", lat: 39.8578667, lng: -4.031743, time: "12:10", minutes: 15, note: "가톨릭 공동왕이 세운 고딕 수도원 · 회랑이 아름다워요 · 외벽의 쇠사슬도 볼거리 · 입장은 선택(유료)" }
  ] },
  { id: "3ef859df", stops: [ // 대성당 내부 (같은 건물이라 지도 핀 없음)
    { name: "주 제단 (레타블로)", minutes: 10, note: "금박 목조 제단 장식 · 성서 이야기를 층층이 새김" },
    { name: "트란스파렌테", minutes: 10, note: "천장을 뚫어 빛이 들어오게 한 바로크 제단 · 주 제단 뒤편" },
    { name: "성가대석 (코로)", minutes: 10, note: "호두나무 조각 의자 · 그라나다 정복 장면" },
    { name: "성구실 · 엘 그레코 「엘 엑스폴리오」", minutes: 15, note: "엘 그레코·고야 등 회화가 모인 방" },
    { name: "보물실 (성체 현시대)", minutes: 10, note: "성체 축일 행렬에 쓰는 금은 현시대 · 15:40 역 출발을 위해 시간 체크" }
  ] },
  { id: "9392fd0b", stops: [ // 메스키타 내부 (같은 건물이라 지도 핀 없음)
    { name: "오렌지 정원 (입구)", minutes: 10, note: "매표·입장 전 안뜰 · 종탑(별도 입장권)이 보여요" },
    { name: "말굽 아치 숲 (기도실)", minutes: 25, note: "빨강·흰 줄무늬 이중 아치가 끝없이 이어지는 메스키타의 대표 장면" },
    { name: "대성당 본당 (크루세로)", minutes: 15, note: "모스크 한가운데 지은 르네상스 성당 · 성가대석 조각" },
    { name: "미흐랍 · 마크수라", minutes: 15, note: "금빛 비잔틴 모자이크로 꾸민 기도 벽감 · 가장 화려한 곳" }
  ] },
  { id: "0548837c", stops: [ // 시나고가 → 점심 가는 길
    { name: "알모도바르 문", address: "Prta de Almodóvar, 14004 Córdoba", lat: 37.8818937, lng: -4.7847636, time: "12:55", minutes: 5, note: "유대인 지구 서쪽 성문 · 세네카 동상 · 여기서 점심 식당까지 도보 약 15분(빠듯하면 생략)" }
  ] },
  { id: "50ea9f1d", stops: [
    { name: "칼라오라 탑", address: "Puente Romano, s/n, 14009 Córdoba", lat: 37.8756839, lng: -4.7766381, time: "14:35", minutes: 10, note: "로마교 건너편 끝의 탑 · 다리 너머로 메스키타 전경 사진 · 다리 북쪽 입구는 푸엔테 문" }
  ] }
];
(async () => {
  const c = new Client({ host: "aws-1-ap-northeast-2.pooler.supabase.com", port: 5432, user: "postgres.gqojobirxllaeonylqgm", database: "postgres", password: process.env.SUPABASE_DB_PASSWORD, ssl: { rejectUnauthorized: false } });
  await c.connect();
  const trip = (await c.query("select id from trips where join_code='PBB28J'")).rows[0];
  const before = (await c.query("select * from itinerary_items where trip_id=$1 and day_index in (2,4)", [trip.id])).rows;
  fs.writeFileSync(path.join(__dirname, "../backups/PBB28J-20261104-before-toledo-cordoba.json"), JSON.stringify(before, null, 2));
  await c.query("begin");
  for (const u of updates) {
    const row = before.find((r) => r.id.startsWith(u.id));
    if (!row) throw new Error("일정 없음: " + u.id);
    await c.query("update itinerary_items set stops=$1::jsonb where id=$2", [JSON.stringify(u.stops), row.id]);
    console.log("코스:", row.place_name, "·", u.stops.length, "곳");
  }
  if (!before.some((r) => r.place_name === WALK.place_name)) {
    const zoco = before.find((r) => r.id.startsWith("4ef81e1a"));
    await c.query("update itinerary_items set sort_order=sort_order+1 where trip_id=$1 and day_index=2 and sort_order>=$2 and sort_order<500", [trip.id, zoco.sort_order]);
    await c.query(`insert into itinerary_items (trip_id, day_index, day_date, category, place_name, address, lat, lng, start_time, duration_minutes, notes, sort_order, is_ai, stops)
      values ($1, 2, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, true, $12::jsonb)`,
      [trip.id, zoco.day_date, WALK.category, WALK.place_name, WALK.address, WALK.lat, WALK.lng, WALK.start_time, WALK.duration_minutes, WALK.notes, zoco.sort_order, JSON.stringify(WALK.stops)]);
    console.log("추가:", WALK.place_name);
  }
  await c.query("commit");
  await c.end();
})().catch((e) => { console.error("실패:", e.message); process.exit(1); });
