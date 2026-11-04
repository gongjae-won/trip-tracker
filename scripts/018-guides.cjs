// 1) 마이그레이션 018(guide 칸) 2) 관광지 꿀Tip 입력 3) 코스 지점 꿀Tip 입력(stops[].guide)
// 017-toledo-cordoba-stops.cjs를 먼저 실행해야 톨레도·코르도바 코스에도 들어가요.
// 실행: node scripts/018-guides.cjs
const fs = require("fs"), path = require("path");
fs.readFileSync(path.join(__dirname, "../server/.env"), "utf8").split("\n").forEach((l) => {
  const m = l.match(/^([A-Z_]+)=(.*)$/); if (m) process.env[m[1]] = m[2].replace(/^"|"$/g, "");
});
const { Client } = require("pg");
const data = require("./guides-data.cjs");
const WALK_NAME = "톨레도역 → 구시가 도보 (약 25분)";
(async () => {
  const c = new Client({ host: "aws-1-ap-northeast-2.pooler.supabase.com", port: 5432, user: "postgres.gqojobirxllaeonylqgm", database: "postgres", password: process.env.SUPABASE_DB_PASSWORD, ssl: { rejectUnauthorized: false } });
  await c.connect();
  await c.query(fs.readFileSync(path.join(__dirname, "../docs/migrations/018_item_guide.sql"), "utf8"));
  const trip = (await c.query("select id from trips where join_code='PBB28J'")).rows[0];
  const rows = (await c.query("select * from itinerary_items where trip_id=$1", [trip.id])).rows;
  fs.writeFileSync(path.join(__dirname, "../backups/PBB28J-20261104-before-guides.json"), JSON.stringify(rows, null, 2));
  const find = (key) => key === "walk" ? rows.find((r) => r.place_name === WALK_NAME) : rows.find((r) => r.id.startsWith(key));
  const warn = [];
  await c.query("begin");
  let n = 0, m = 0;
  for (const [key, text] of Object.entries(data.items)) {
    const row = find(key);
    if (!row) { warn.push("일정 없음: " + key); continue; }
    await c.query("update itinerary_items set guide=$1 where id=$2", [text.trim(), row.id]); n++;
  }
  for (const [key, byName] of Object.entries(data.stops)) {
    const row = find(key);
    if (!row || !Array.isArray(row.stops)) { warn.push("코스 없음(017 먼저 실행?): " + key); continue; }
    const stops = row.stops.map((st) => {
      const hit = Object.entries(byName).find(([name]) => st.name.startsWith(name) || st.name.includes(name));
      if (hit) m++;
      return hit ? { ...st, guide: hit[1].trim() } : st;
    });
    const missed = Object.keys(byName).filter((name) => !row.stops.some((st) => st.name.startsWith(name) || st.name.includes(name)));
    missed.forEach((name) => warn.push(`코스 지점 못 찾음: ${row.place_name} / ${name}`));
    await c.query("update itinerary_items set stops=$1::jsonb where id=$2", [JSON.stringify(stops), row.id]);
  }
  await c.query("commit");
  console.log(`완료: 관광지 ${n}곳, 코스 지점 ${m}곳에 꿀Tip 입력`);
  if (warn.length) console.log("확인 필요:\n- " + warn.join("\n- "));
  await c.end();
})().catch((e) => { console.error("실패:", e.message); process.exit(1); });
