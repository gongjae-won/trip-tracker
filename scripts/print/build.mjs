// 여행 데이터(trip.json) → 인쇄용 HTML → A4 PDF
import fs from "fs";
import { createRequire } from "module";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const [, , dataPath, outPdf, mode] = process.argv;
const WITH_TIPS = mode !== "compact";
const mapDir = new URL("./maps/", import.meta.url).pathname;
const mapMeta = fs.existsSync(mapDir + "maps.json") ? JSON.parse(fs.readFileSync(mapDir + "maps.json", "utf8")) : {};
const mapImgs = (k) => (mapMeta[k] || []).map((f) => "maps/" + f.replace(/\.png$/, ".jpg"));
const d = JSON.parse(fs.readFileSync(dataPath, "utf8"));
const t = d.trip;
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const hm = (x) => (x ? String(x).slice(0, 5) : "");
const WD = ["일", "월", "화", "수", "목", "금", "토"];
const dateLabel = (iso) => { const dt = new Date(iso + "T00:00:00"); return `${dt.getMonth() + 1}/${dt.getDate()} (${WD[dt.getDay()]})`; };
const dur = (m) => (!m ? "" : m < 60 ? `${m}분` : `${Math.floor(m / 60)}시간${m % 60 ? ` ${m % 60}분` : ""}`);
const CAT = { food: ["🍽", "맛집"], tour: ["🏛", "관광"], cafe: ["☕", "카페"], shop: ["🛍", "쇼핑"], transit: ["🚕", "교통"], stay: ["🏨", "숙소"], lodging: ["🏨", "숙소"], move: ["✈️", "항공"] };
const isRail = (i) => i.category === "transit" && /renfe|\bave\b|avant|alvia|열차/i.test(i.place_name || "");
const isBus = (i) => i.category === "transit" && /버스|셔틀|\bbus\b|alsa/i.test(i.place_name || "") && !/택시\/버스|또는 버스/.test(i.place_name || "");
const isGuided = (i) => i.category === "tour" && i.booking_status === "booked" && /투어|가이드|\btour\b/i.test(i.place_name || "");
function emoji(i) {
  if (isGuided(i)) return "🚩";
  if (isRail(i)) return "🚆";
  if (isBus(i)) return "🚌";
  if (i.category === "transit" && /드라이브|렌터카/.test(i.place_name)) return "🚗";
  if (i.category === "transit" && /도보/.test(i.place_name)) return "🚶";
  return (CAT[i.category] || CAT.tour)[0];
}
const lines = (s) => String(s || "").split("\n").map((l) => l.trim()).filter(Boolean);

const days = [];
const start = new Date(t.start_date + "T00:00:00"), end = new Date(t.end_date + "T00:00:00");
const nDays = Math.round((end - start) / 864e5) + 1;
for (let k = 1; k <= nDays; k++) {
  const items = d.items.filter((i) => i.day_index === k).sort((a, b) => a.sort_order - b.sort_order);
  const dt = new Date(start.getFullYear(), start.getMonth(), start.getDate() + k - 1);
  const date = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
  days.push({ k, date, label: t.day_labels?.[k] || "", items });
}
const nightly = (() => { try { const a = typeof t.accommodation === "string" ? JSON.parse(t.accommodation.replace(/'/g, '"')) : t.accommodation; return a?.nightly || {}; } catch { return {}; } })();

function itemHtml(i, n) {
  const auto = i.category === "stay" || i.category === "move";
  const time = i.start_time && i.arrive_time ? `${hm(i.start_time)} → ${hm(i.arrive_time)}` : hm(i.start_time);
  const badges = [
    isGuided(i) ? '<span class="b guide">가이드 투어</span>' : "",
    i.booking_status === "booked" ? '<span class="b ok">예약됨</span>' : i.booking_status === "needed" ? '<span class="b need">예약 필요</span>' : "",
    !auto && i.is_ai ? '<span class="b ai">추천</span>' : ""
  ].join("");
  const meta = [dur(i.duration_minutes), (CAT[i.category] || CAT.tour)[1]].filter(Boolean).join(" · ");
  const arrival = i.to_place_name ? `<div class="sub">🏁 도착 · ${esc(i.to_place_name)}${i.arrive_time ? ` <b>${hm(i.arrive_time)}</b>` : ""}</div>` : "";
  const addr = i.address && !auto ? `<div class="addr">📍 ${esc(i.address)}</div>` : "";
  const booking = i.booking_info ? `<div class="sub">🎫 ${esc(i.booking_info)}</div>` : "";
  const notes = i.notes && i.notes.trim() && i.notes.trim() !== "숙소에서 출발" ? `<div class="sub">📝 ${esc(i.notes.trim())}</div>` : "";
  const stops = (i.stops || []).filter((s) => s && s.name);
  const stopsHtml = stops.length ? `<ol class="stops">${stops.map((s, j) => `<li><span class="sn">${n}-${j + 1}</span><div><b>${esc(s.name)}</b>${s.time || s.minutes ? ` <span class="sm">${[hm(s.time), dur(s.minutes)].filter(Boolean).join(" · ")}</span>` : ""}${s.note ? `<div class="snote">${esc(s.note)}</div>` : ""}${WITH_TIPS && lines(s.guide).length ? `<ul class="tip small">${lines(s.guide).map((l) => `<li>${esc(l)}</li>`).join("")}</ul>` : ""}</div></li>`).join("")}</ol>` : "";
  const tip = WITH_TIPS && lines(i.guide).length ? `<div class="tipbox"><div class="tiph">🍯 꿀Tip</div><ul class="tip">${lines(i.guide).map((l) => `<li>${esc(l)}</li>`).join("")}</ul></div>` : "";
  return `<div class="item${auto ? " auto" : ""}">
    <div class="time">${time || ""}</div>
    <div class="num">${n}</div>
    <div class="main">
      <div class="title">${emoji(i)} ${esc(i.place_name)} ${badges}</div>
      ${meta ? `<div class="meta">${meta}</div>` : ""}
      ${arrival}${addr}${booking}${notes}${stopsHtml}${tip}
    </div>
  </div>`;
}

const flightLine = (f, label) => f ? `<tr><th>${label}</th><td>${dateLabel(f.date)} ${esc(f.note || "")}</td></tr>` : "";
const stays = days.filter((x) => nightly[x.k]).map((x) => `<tr><th>${dateLabel(x.date)}</th><td>${esc(nightly[x.k])}</td></tr>`).join("");
const overview = days.map((x) => {
  const sights = x.items.filter((i) => i.category === "tour").map((i) => i.place_name.replace(/\s*\(.*?\)\s*/g, " ").replace(/\s—.*$/, "").trim());
  return `<tr><th>Day ${x.k}</th><td class="nowrap">${dateLabel(x.date)}</td><td><b>${esc(x.label)}</b>${sights.length ? `<div class="ov">${esc(sights.slice(0, 5).join(" · "))}${sights.length > 5 ? " 외" : ""}</div>` : ""}</td></tr>`;
}).join("");

const SECTION = { docs: "📄 서류·예약", money: "💳 돈·통신", pack: "🧳 짐 싸기", day: "✈️ 출발 당일", return: "🏠 귀국 전" };
const SEC_ORDER = ["docs", "money", "pack", "day", "return"];
const checklistBySec = {};
(d.checklist || []).forEach((c) => { (checklistBySec[c.section] ||= []).push(c); });
const checklist = SEC_ORDER.filter((k) => checklistBySec[k]).map((k) => [k, checklistBySec[k]]).map(([sec, arr]) => `<div class="cks"><h3>${esc(SECTION[sec] || sec)}</h3>${arr.map((c) => `<div class="ck"><span class="box">${c.done ? "✓" : ""}</span><div>${esc(c.title)}${c.note ? `<div class="cknote">${esc(c.note)}</div>` : ""}</div></div>`).join("")}</div>`).join("");

const html = `<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>${esc(t.name)} 일정표</title>
<style>
@page { size: A4; margin: 14mm 13mm 16mm; }
* { box-sizing: border-box; }
body { font-family: "Apple SD Gothic Neo", "Pretendard", "Noto Sans KR", sans-serif; color: #2B2A26; font-size: 10pt; line-height: 1.45; margin: 0; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
h1 { font-size: 24pt; margin: 0 0 4px; letter-spacing: -0.5px; }
h2 { font-size: 13pt; margin: 18px 0 6px; padding-bottom: 4px; border-bottom: 2px solid #2B2A26; }
h3 { font-size: 10.5pt; margin: 0 0 4px; }
.cover .sub1 { color: #6E6754; font-size: 11pt; margin-bottom: 14px; }
table.kv, table.ovt { width: 100%; border-collapse: collapse; font-size: 9.5pt; }
table.kv th, table.ovt th { text-align: left; white-space: nowrap; color: #6E6754; font-weight: 700; padding: 4px 10px 4px 0; vertical-align: top; width: 1%; }
table.kv td, table.ovt td { padding: 4px 0; border-bottom: 1px solid #EEEAE0; vertical-align: top; }
table.ovt td { padding-right: 8px; }
.nowrap { white-space: nowrap; }
.ov { color: #6E6754; font-size: 8.8pt; }
.legend { margin-top: 12px; font-size: 8.8pt; color: #6E6754; }
.day { margin-top: 22px; }
.day.first, .day.last { break-before: page; margin-top: 0; }
.dayhead { break-after: avoid; }
.mapwrap { margin: 4px 0; border: 1px solid #E2DDD0; break-inside: avoid; }
.mapwrap img { display: block; width: 100%; height: auto; aspect-ratio: 1960 / 1240; }
.maplegend { font-size: 7.8pt; color: #8A8473; margin-bottom: 8px; }
.dayhead { display: flex; align-items: baseline; gap: 10px; border-bottom: 3px solid #2F8F6B; padding-bottom: 6px; margin-bottom: 8px; }
.dayhead .dn { font-size: 20pt; font-weight: 800; color: #2F8F6B; }
.dayhead .dd { font-size: 13pt; font-weight: 700; }
.dayhead .dl { font-size: 12pt; color: #6E6754; }
.item { display: grid; grid-template-columns: 74px 20px 1fr; gap: 6px; padding: 7px 0; border-bottom: 1px solid #EEEAE0; }
.item .time, .item .num, .title, .meta { break-after: avoid; }
.item.auto { color: #6E6754; padding: 4px 0; }
.item .time { font-weight: 800; font-size: 9.5pt; font-variant-numeric: tabular-nums; }
.item .num { width: 18px; height: 18px; border-radius: 50%; border: 1.5px solid #2F8F6B; color: #2F8F6B; font-size: 8pt; font-weight: 800; display: flex; align-items: center; justify-content: center; margin-top: 1px; }
.item.auto .num { border-color: #B7B1A2; color: #B7B1A2; }
.title { font-weight: 800; font-size: 10.5pt; }
.item.auto .title { font-weight: 600; font-size: 9.5pt; }
.meta { color: #6E6754; font-size: 8.8pt; }
.sub, .addr { font-size: 8.8pt; margin-top: 2px; }
.addr { color: #8A8473; }
.b { display: inline-block; font-size: 7.5pt; font-weight: 700; padding: 1px 5px; border-radius: 4px; margin-left: 3px; vertical-align: 1px; }
.b.ok { background: #E3F4EA; color: #1F7A4D; } .b.need { background: #FDF0DC; color: #A0610B; }
.b.guide { background: #FBE3E1; color: #B23B30; } .b.ai { background: #E8EEFB; color: #3B5BA9; }
ol.stops { list-style: none; margin: 5px 0 0; padding: 6px 8px; background: #F6F4EE; border-radius: 6px; }
ol.stops > li { display: grid; grid-template-columns: 26px 1fr; gap: 4px; font-size: 8.8pt; padding: 3px 0; break-inside: avoid; }
ol.stops > li + li { border-top: 1px dashed #DDD7C8; }
.sn { color: #2F8F6B; font-weight: 800; }
.sm, .snote { color: #6E6754; }
.tipbox { margin-top: 5px; padding: 5px 8px; background: #FFF6DC; border-radius: 6px; }
ul.tip > li { break-inside: avoid; }
.tiph { break-after: avoid; font-weight: 800; color: #8A6400; font-size: 8.5pt; }
ul.tip { margin: 2px 0 0; padding-left: 14px; font-size: 8.5pt; color: #4B4637; }
ul.tip.small { margin-top: 3px; background: #FFF6DC; border-radius: 4px; padding: 3px 6px 3px 18px; font-size: 8.2pt; }
.checklist { columns: 2; column-gap: 18px; }
.cks { break-inside: avoid; margin-bottom: 10px; }
.ck { display: grid; grid-template-columns: 14px 1fr; gap: 6px; font-size: 9pt; padding: 2px 0; break-inside: avoid; }
.box { width: 11px; height: 11px; border: 1.2px solid #6E6754; border-radius: 2px; font-size: 8pt; line-height: 10px; text-align: center; margin-top: 2px; }
.cknote { color: #8A8473; font-size: 8pt; }
</style></head><body>
<section class="cover">
  <h1>${esc(t.name)}</h1>
  <div class="sub1">${dateLabel(t.start_date)} – ${dateLabel(t.end_date)} · ${nDays}일 · ${esc(t.country)}</div>
  <h2>✈️ 항공편</h2>
  <table class="kv">${flightLine(t.flight_out, "출국")}${flightLine(t.flight_in, "귀국")}</table>
  <h2>🏨 숙소</h2>
  <table class="kv">${stays}</table>
  <h2>🗓 한눈에 보는 일정</h2>
  <table class="ovt">${overview}</table>
  <div class="legend">🚩 가이드 투어 · 🚆 열차 · 🚌 버스 · 🚗 렌터카 · 🚶 도보 · <span class="b ok">예약됨</span> <span class="b need">예약 필요</span> <span class="b ai">추천</span>(우리가 정한 일정 외 추천) · 2-1처럼 붙은 번호는 투어·관광지 안의 세부 코스예요.</div>
</section>
${days.map((x, di) => `<section class="day${di === 0 ? " first" : ""}">
  <div class="dayhead"><span class="dn">Day ${x.k}</span><span class="dd">${dateLabel(x.date)}</span><span class="dl">${esc(x.label)}</span></div>
  ${mapImgs(x.k).map((src) => `<div class="mapwrap"><img src="${src}" width="1960" height="1240"></div>`).join("")}${mapImgs(x.k).length ? '<div class="maplegend">숫자 = 아래 일정 번호 · 2-1 = 세부 코스 · 🏠 숙소 · 실선 차 · 둥근 점선 도보 · 긴 점선 열차 · 연한 굵은 선 버스</div>' : ""}
  ${x.items.map((i, j) => itemHtml(i, j + 1)).join("")}
</section>`).join("")}
${WITH_TIPS ? "" : ""}${checklist ? `<section class="day last"><div class="dayhead"><span class="dn">준비물</span><span class="dl">체크리스트</span></div><div class="checklist">${checklist}</div></section>` : ""}
</body></html>`;

const htmlPath = new URL("./" + (WITH_TIPS ? "full" : "compact") + ".html", import.meta.url).pathname;
fs.writeFileSync(htmlPath, html);
const b = await chromium.launch({ channel: "chrome" }).catch(() => chromium.launch());
const p = await b.newPage();
await p.goto("file://" + htmlPath, { waitUntil: "load" });
await p.pdf({
  path: outPdf, format: "A4", printBackground: true, preferCSSPageSize: true,
  displayHeaderFooter: true, headerTemplate: "<span></span>",
  footerTemplate: `<div style="width:100%;font-size:8px;color:#999;text-align:center;font-family:'Apple SD Gothic Neo',sans-serif">${esc(t.name.replace(/[^\p{L}\p{N}\s·]/gu, "").trim())} 일정표 · <span class="pageNumber"></span> / <span class="totalPages"></span></div>`
});
await b.close();
console.log("ok", outPdf);
