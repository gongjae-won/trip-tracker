// 가이드 투어 세부 일정(지점별 예상 시각·소요·설명) 입력. 출처: 마이리얼트립 상품 3427012·3430650 코스 안내(2026-11-04 조회)
// 실행: node scripts/016-tour-details.cjs
const fs = require("fs"), path = require("path");
fs.readFileSync(path.join(__dirname, "../server/.env"), "utf8").split("\n").forEach((l) => {
  const m = l.match(/^([A-Z_]+)=(.*)$/); if (m) process.env[m[1]] = m[2].replace(/^"|"$/g, "");
});
const { Client } = require("pg");
const SEVILLA = "cb5fe965-bc08-4ac8-b073-0db5a0a167cc";
const ALHAMBRA = "54d636d5"; // 앞 8자리로 찾는다
const NASRID = "2291cb60";
const CAMINITO = "1c87d05f";
const updates = [
  { id: SEVILLA, stops: [
    { name: "세비야 대학교 (옛 왕립 담배공장)", address: "C. San Fernando, 4, 41004 Sevilla", lat: 37.3812271, lng: -5.9906226, time: "09:30", minutes: 20, note: "스페인 광장 설명(08:30~ 약 1시간) 후 이동 · 대학의 옛 모습과 숨은 상징 이야기" },
    { name: "푸에르타 데 헤레스", address: "Prta de Jerez, 41004 Sevilla", lat: 37.3825169, lng: -5.9932557, time: "09:55", minutes: 20, note: "구시가지 관문 · 황금의 탑 쪽 이야기와 알폰소 13세 호텔" },
    { name: "승리의 광장 (Plaza del Triunfo)", address: "Pl. del Triunfo, 41004 Sevilla", lat: 37.3857238, lng: -5.992264, time: "10:20", minutes: 20, note: "알카사르·인디아스 고문서관 외부 설명 (알카사르 내부는 들어가지 않아요)" },
    { name: "산타 크루스 지구", address: "Barrio de Santa Cruz, 41004 Sevilla", lat: 37.3842288, lng: -5.9903422, time: "10:45", minutes: 50, note: "옛 유대인 지구 골목 · 오페라·건축 이야기" },
    { name: "세비야 대성당·히랄다 (투어 종료)", address: "Av. de la Constitución, s/n, 41004 Sevilla", lat: 37.3858247, lng: -5.9931068, time: "11:40", minutes: 100, note: "가이드와 함께 내부 입장 · 히랄다탑 자유 관람 포함 · 어깨 드러나는 옷은 입장 제한 · 13:20~13:30쯤 종료" }
  ] },
  { id: ALHAMBRA, place: { place_name: null, address: "C. Real de la Alhambra, 18, 18009 Granada (정의의 문)", lat: 37.176145, lng: -3.5902648 }, stops: [
    { name: "카를로스 5세 궁전", address: "C. Real de la Alhambra, s/n, 18009 Granada", lat: 37.176821, lng: -3.5899536, time: "08:40", minutes: 15, note: "정의의 문(10분)에서 출발 · 09:00 나스리 입장 전에 들르는 예상 순서 · 실제 순서는 가이드가 나스리 입장 시각에 맞춰 정해요(상품 안내: 정의의 문 → 알카사바 → 카를로스 5세 → 나스리 → 헤네랄리페)" }
  ] },
  { id: NASRID, stops: [
    { name: "알카사바 (무기의 탑·벨라의 탑)", address: "Alcazaba, Alhambra, 18009 Granada", lat: 37.1770392, lng: -3.5915999, time: "10:10", minutes: 45, note: "나스리 궁전(약 60분) 관람 후 · 벨라의 탑에서 알바이신 배경 사진" },
    { name: "헤네랄리페 (투어 종료)", address: "Generalife, Alhambra, 18009 Granada", lat: 37.1780017, lng: -3.5854777, time: "11:40", minutes: 30, note: "물의 정원 · 투어는 12:30쯤 종료 (상품 안내 08:30~12:30)" }
  ] },
  { id: CAMINITO, stops: [
    { name: "카미니토 현수교 (Puente colgante)", address: "El Caminito del Rey, 29550 Ardales", lat: 36.9161054, lng: -4.7728377, time: "15:30", minutes: 15, note: "가이타네스 협곡 위 현수교 · 산책로 끝부분 · 건너면 엘 초로 출구까지 약 2km" }
  ] }
];
(async () => {
  const c = new Client({ host: "aws-1-ap-northeast-2.pooler.supabase.com", port: 5432, user: "postgres.gqojobirxllaeonylqgm", database: "postgres", password: process.env.SUPABASE_DB_PASSWORD, ssl: { rejectUnauthorized: false } });
  await c.connect();
  const trip = (await c.query("select id from trips where join_code='PBB28J'")).rows[0];
  const before = (await c.query("select * from itinerary_items where trip_id=$1 and day_index in (3,8,10)", [trip.id])).rows;
  fs.writeFileSync(path.join(__dirname, "../backups/PBB28J-20261104-before-tour-details.json"), JSON.stringify(before, null, 2));
  for (const u of updates) {
    const row = before.find((r) => r.id.startsWith(u.id));
    if (!row) throw new Error("일정 없음: " + u.id);
    await c.query("update itinerary_items set stops=$1::jsonb where id=$2", [JSON.stringify(u.stops), row.id]);
    if (u.place) await c.query("update itinerary_items set address=$1, lat=$2, lng=$3 where id=$4", [u.place.address, u.place.lat, u.place.lng, row.id]);
    console.log("완료:", row.place_name, "· 코스", u.stops.length, "곳");
  }
  await c.end();
})().catch((e) => { console.error("실패:", e.message); process.exit(1); });
