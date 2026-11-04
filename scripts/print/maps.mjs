// 실사이트(읽기 전용 링크)의 일차별 지도를 지역별로 캡처해 maps/dayN-M.png + maps.json 으로 저장
import fs from "fs";
import { createRequire } from "module";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const SITE = "https://trip-tracker-mauve-eight.vercel.app/trip.html?rt=9399d900fd504eff9734bb665b7ee621";
const out = new URL("./maps/", import.meta.url).pathname;
fs.mkdirSync(out, { recursive: true });

const b = await chromium.launch({ channel: "chrome" });
const p = await b.newPage({ viewport: { width: 1000, height: 1600 }, deviceScaleFactor: 2 });
p.on("pageerror", (e) => console.log("PAGEERR", e.message));
await p.goto(SITE);
await p.waitForTimeout(5000);
// 지도 위 버튼·라벨·구글 컨트롤 숨기기
await p.addStyleTag({ content: `#editMapLabel,#goMapFullBtn,#mapFitBtn,#mapStepper,.gmnoprint,.gm-control-active,.gm-fullscreen-control{display:none!important} .app-shell{max-width:none!important} #editMapBox{border-radius:0!important;height:620px!important;flex:none!important}` });
const meta = {};
for (let d = 1; d <= 13; d++) {
  await p.evaluate((d) => { const t = [...document.querySelectorAll("button")].find((x) => x.textContent.includes(`Day ${d} `) && x.offsetParent); t && t.click(); }, d);
  await p.waitForTimeout(3500);
  // 25km 넘게 떨어진 지점끼리는 다른 지역으로 묶는다(톨레도↔마드리드, 론다↔말라가 등)
  const clusters = await p.evaluate(() => {
    const pts = [...A.mapMarkerById.values()].map((e) => ({ lat: e.item.lat, lng: e.item.lng, stay: e.item.category === "stay", name: e.item.place_name }));
    const km = (a, b) => { const R = 6371, r = Math.PI / 180, x = (b.lng - a.lng) * r * Math.cos((a.lat + b.lat) / 2 * r), y = (b.lat - a.lat) * r; return Math.hypot(x, y) * R; };
    const groups = [];
    pts.forEach((pt) => { const g = groups.find((g) => g.some((q) => km(q, pt) < 8)); g ? g.push(pt) : groups.push([pt]); });
    // 숙소·역만 있는 작은 묶음은 뺀다(관광 동선이 있는 곳만)
    const keep = groups.filter((g) => g.filter((x) => !x.stay).length >= 3);
    return (keep.length ? keep : [groups.sort((a, b) => b.length - a.length)[0]]).map((g) => g.map(({ lat, lng }) => ({ lat, lng })));
  });
  meta[d] = [];
  for (let c = 0; c < clusters.length; c++) {
    await p.evaluate((pts) => {
      const bounds = new google.maps.LatLngBounds();
      pts.forEach((x) => bounds.extend(x));
      google.maps.event.trigger(A.map, "resize"); A.map.fitBounds(bounds, 30);
    }, clusters[c]);
    await p.waitForTimeout(2200);
    const file = `day${d}-${c + 1}.png`;
    await p.locator("#editMapBox").screenshot({ path: out + file });
    meta[d].push(file);
  }
  console.log("Day", d, meta[d].join(", "));
}
fs.writeFileSync(out + "maps.json", JSON.stringify(meta));
await b.close();
