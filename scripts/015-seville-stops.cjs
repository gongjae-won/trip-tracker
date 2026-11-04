// 1) 마이그레이션 015(stops 칸) 적용  2) 12/21 세비야 시내투어에 코스 6곳 입력
// 실행: node scripts/015-seville-stops.cjs  (server/.env의 SUPABASE_DB_PASSWORD 사용)
const fs = require("fs"), path = require("path");
fs.readFileSync(path.join(__dirname, "../server/.env"), "utf8").split("\n").forEach((l) => {
  const m = l.match(/^([A-Z_]+)=(.*)$/); if (m) process.env[m[1]] = m[2].replace(/^"|"$/g, "");
});
const { Client } = require(path.join(__dirname, "../server/node_modules/pg"));
const TOUR_ID = "cb5fe965-bc08-4ac8-b073-0db5a0a167cc";
const stops = [
  { name: "세비야 대학교 (옛 왕립 담배공장)", address: "C. San Fernando, 4, 41004 Sevilla", lat: 37.3812271, lng: -5.9906226 },
  { name: "푸에르타 데 헤레스", address: "Prta de Jerez, 41004 Sevilla", lat: 37.3825169, lng: -5.9932557 },
  { name: "승리의 광장 (Plaza del Triunfo)", address: "Pl. del Triunfo, 41004 Sevilla", lat: 37.3857238, lng: -5.992264 },
  { name: "산타 크루스 지구", address: "Barrio de Santa Cruz, 41004 Sevilla", lat: 37.3842288, lng: -5.9903422 },
  { name: "세비야 대성당·히랄다 (투어 종료)", address: "Av. de la Constitución, s/n, 41004 Sevilla", lat: 37.3858247, lng: -5.9931068 }
];
(async () => {
  const c = new Client({ host: "aws-1-ap-northeast-2.pooler.supabase.com", port: 5432, user: "postgres.gqojobirxllaeonylqgm", database: "postgres", password: process.env.SUPABASE_DB_PASSWORD, ssl: { rejectUnauthorized: false } });
  await c.connect();
  await c.query(fs.readFileSync(path.join(__dirname, "../docs/migrations/015_item_stops.sql"), "utf8"));
  const before = await c.query("select id, place_name, stops from itinerary_items where id=$1", [TOUR_ID]);
  fs.writeFileSync(path.join(__dirname, "../backups/PBB28J-20261104-before-stops.json"), JSON.stringify(before.rows, null, 2));
  const r = await c.query("update itinerary_items set stops=$1::jsonb where id=$2 returning place_name, jsonb_array_length(stops) n", [JSON.stringify(stops), TOUR_ID]);
  console.log("완료:", r.rows);
  await c.end();
})().catch((e) => { console.error("실패:", e.message); process.exit(1); });
