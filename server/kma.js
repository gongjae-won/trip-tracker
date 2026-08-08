// 기상청 API 허브(apihub.kma.go.kr) 연동. 국내 좌표의 일자별 날씨를 {date:{tmax,tmin,code}}로 돌려준다.
// - 단기예보(getVilageFcst): 0~+2/3일, 위경도→격자(nx,ny), 상세.
// - 중기예보(getMidTa/getMidLandFcst): +3~+10일, 지역코드(regId), 오전/오후.
// KMA가 커버 못하는 날짜는 결과에서 빼고, 프론트가 Open-Meteo로 채운다.
const AUTH_KEY = process.env.KMA_SERVICE_KEY;   // 기상청 API 허브 authKey (우선)
const HUB = "https://apihub.kma.go.kr/api/typ02/openApi";
const GOV_KEY = process.env.KMA_GOV_KEY;        // data.go.kr serviceKey(Encoding) — apihub 실패 시 폴백(동일 데이터)
const GOV = "https://apis.data.go.kr/1360000";

// 위경도 → 기상청 격자(nx,ny) : 기상청 제공 DFS/LCC 변환
function toGrid(lat, lon) {
  const RE = 6371.00877, GRID = 5.0, SLAT1 = 30.0, SLAT2 = 60.0, OLON = 126.0, OLAT = 38.0, XO = 43, YO = 136;
  const D = Math.PI / 180;
  const re = RE / GRID, slat1 = SLAT1 * D, slat2 = SLAT2 * D, olon = OLON * D, olat = OLAT * D;
  let sn = Math.tan(Math.PI * 0.25 + slat2 * 0.5) / Math.tan(Math.PI * 0.25 + slat1 * 0.5);
  sn = Math.log(Math.cos(slat1) / Math.cos(slat2)) / Math.log(sn);
  let sf = Math.tan(Math.PI * 0.25 + slat1 * 0.5);
  sf = (Math.pow(sf, sn) * Math.cos(slat1)) / sn;
  let ro = Math.tan(Math.PI * 0.25 + olat * 0.5);
  ro = (re * sf) / Math.pow(ro, sn);
  let ra = Math.tan(Math.PI * 0.25 + lat * D * 0.5);
  ra = (re * sf) / Math.pow(ra, sn);
  let theta = lon * D - olon;
  if (theta > Math.PI) theta -= 2 * Math.PI;
  if (theta < -Math.PI) theta += 2 * Math.PI;
  theta *= sn;
  return { nx: Math.floor(ra * Math.sin(theta) + XO + 0.5), ny: Math.floor(ro - ra * Math.cos(theta) + YO + 0.5) };
}

// 중기예보 지역: 광역(육상 regId) + 대표도시(기온 regId). 위경도에서 가장 가까운 중심점으로 고른다.
const MID_REGIONS = [
  { name: "서울경기", lat: 37.55, lon: 127.0, land: "11B00000", temp: "11B10101" },
  { name: "강원영서", lat: 37.55, lon: 127.9, land: "11D10000", temp: "11D10301" },
  { name: "강원영동", lat: 37.75, lon: 128.9, land: "11D20000", temp: "11D20501" },
  { name: "충북", lat: 36.8, lon: 127.7, land: "11C10000", temp: "11C10301" },
  { name: "대전충남", lat: 36.5, lon: 126.9, land: "11C20000", temp: "11C20401" },
  { name: "전북", lat: 35.8, lon: 127.1, land: "11F10000", temp: "11F10201" },
  { name: "광주전남", lat: 34.9, lon: 126.9, land: "11F20000", temp: "11F20501" },
  { name: "대구경북", lat: 36.0, lon: 128.6, land: "11H10000", temp: "11H10701" },
  { name: "부산경남", lat: 35.3, lon: 128.7, land: "11H20000", temp: "11H20201" },
  { name: "제주", lat: 33.4, lon: 126.5, land: "11G00000", temp: "11G00201" }
];
function midRegion(lat, lon) {
  let best = MID_REGIONS[0], bd = Infinity;
  for (const r of MID_REGIONS) {
    const d = (r.lat - lat) ** 2 + (r.lon - lon) ** 2;
    if (d < bd) { bd = d; best = r; }
  }
  return best;
}

const pad = (n) => String(n).padStart(2, "0");
function kstNow() { return new Date(Date.now() + 9 * 3600 * 1000); }
function ymd(d) { return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`; }
function dateStrToKey(ymdStr) { return `${ymdStr.slice(0, 4)}-${ymdStr.slice(4, 6)}-${ymdStr.slice(6, 8)}`; }

// 단기예보 최신 발표(base_date/base_time). 발표시각 후 10분 여유를 두고 직전 것을 고른다.
function shortBase() {
  const n = kstNow();
  const times = [2, 5, 8, 11, 14, 17, 20, 23];
  const mins = n.getUTCHours() * 60 + n.getUTCMinutes();
  let base = null;
  for (const h of times) if (mins >= h * 60 + 10) base = h;
  if (base === null) { // 새벽 02:10 이전 → 전날 2300
    const y = new Date(n.getTime() - 24 * 3600 * 1000);
    return { base_date: ymd(y), base_time: "2300" };
  }
  return { base_date: ymd(n), base_time: pad(base) + "00" };
}
// 중기예보 최신 발표(tmFc): 06/18시. 그 전이면 직전 것.
function midTmFc() {
  const n = kstNow();
  const mins = n.getUTCHours() * 60 + n.getUTCMinutes();
  if (mins >= 18 * 60 + 10) return { fc: ymd(n) + "1800", date: ymd(n) };
  if (mins >= 6 * 60 + 10) return { fc: ymd(n) + "0600", date: ymd(n) };
  const y = new Date(n.getTime() - 24 * 3600 * 1000);
  return { fc: ymd(y) + "1800", date: ymd(y) };
}

const SKY_CODE = { "1": 0, "3": 2, "4": 3 };            // 맑음/구름많음/흐림
const PTY_CODE = { "1": 61, "2": 63, "3": 71, "4": 80 }; // 비/비눈/눈/소나기
function midTextToCode(t) {
  if (!t) return null;
  if (t.includes("눈")) return 71;
  if (t.includes("소나기")) return 80;
  if (t.includes("비")) return 61;
  if (t.includes("흐림")) return 3;
  if (t.includes("구름많")) return 2;
  if (t.includes("맑")) return 0;
  return 3;
}

async function fetchJson(url) {
  const r = await fetch(url);
  const txt = await r.text();
  try { return JSON.parse(txt); } catch (_) { return null; }
}

// 동일한 기상청 예보를 apihub(authKey) 우선 호출, resultCode가 정상(00) 아니면 data.go.kr(serviceKey)로 폴백.
async function callKma(service, op, params) {
  const qs = Object.entries(params).map(([k, v]) => `${k}=${v}`).join("&");
  const urls = [];
  if (AUTH_KEY) urls.push(`${HUB}/${service}/${op}?authKey=${AUTH_KEY}&${qs}`);
  if (GOV_KEY) urls.push(`${GOV}/${service}/${op}?serviceKey=${GOV_KEY}&${qs}`);
  let last = null;
  for (const url of urls) {
    const j = await fetchJson(url);
    last = j;
    if (j?.response?.header?.resultCode === "00") return j;
  }
  return last;
}

// 단기예보 파싱 → {date:{tmax,tmin,code}}
async function fetchShort(grid, startKey, endKey) {
  const out = {};
  const { base_date, base_time } = shortBase();
  const j = await callKma("VilageFcstInfoService_2.0", "getVilageFcst", { numOfRows: 1000, pageNo: 1, dataType: "JSON", base_date, base_time, nx: grid.nx, ny: grid.ny });
  const items = j?.response?.body?.items?.item || [];
  const byDate = {};
  for (const it of items) {
    const d = it.fcstDate;
    (byDate[d] = byDate[d] || { sky: {}, pty: {} });
    if (it.category === "TMX") byDate[d].tmax = parseFloat(it.fcstValue);
    else if (it.category === "TMN") byDate[d].tmin = parseFloat(it.fcstValue);
    else if (it.category === "SKY") byDate[d].sky[it.fcstTime] = it.fcstValue;
    else if (it.category === "PTY") byDate[d].pty[it.fcstTime] = it.fcstValue;
  }
  for (const [d, v] of Object.entries(byDate)) {
    const key = dateStrToKey(d);
    if (key < startKey || key > endKey) continue;
    if (v.tmax == null && v.tmin == null) continue; // 오늘 지난 시간대는 TMX/TMN이 없을 수 있음
    const daytimePty = ["0900", "1200", "1500", "1800"].map((t) => v.pty[t]).filter((x) => x && x !== "0");
    const sky = v.sky["1500"] || v.sky["1200"] || v.sky["0900"] || "1";
    const code = daytimePty.length ? (PTY_CODE[daytimePty[0]] ?? 61) : (SKY_CODE[sky] ?? 3);
    out[key] = { tmax: v.tmax ?? null, tmin: v.tmin ?? null, code };
  }
  return out;
}

// 중기예보(기온+육상) 파싱 → {date:{tmax,tmin,code}} (+3~+10일)
async function fetchMid(region, startKey, endKey) {
  const out = {};
  const { fc, date: fcDate } = midTmFc();
  const fcBase = new Date(`${fcDate.slice(0, 4)}-${fcDate.slice(4, 6)}-${fcDate.slice(6, 8)}T00:00:00Z`);
  const [ta, land] = await Promise.all([
    callKma("MidFcstInfoService", "getMidTa", { numOfRows: 10, pageNo: 1, dataType: "JSON", regId: region.temp, tmFc: fc }),
    callKma("MidFcstInfoService", "getMidLandFcst", { numOfRows: 10, pageNo: 1, dataType: "JSON", regId: region.land, tmFc: fc })
  ]);
  const taItem = ta?.response?.body?.items?.item?.[0];
  const landItem = land?.response?.body?.items?.item?.[0];
  for (let t = new Date(startKey + "T00:00:00Z"); ymdKey(t) <= endKey; t.setUTCDate(t.getUTCDate() + 1)) {
    const key = ymdKey(t);
    const N = Math.round((t - fcBase) / 86400000); // 발표일로부터 며칠 후
    if (N < 3 || N > 10) continue;
    const tmax = taItem?.[`taMax${N}`];
    const tmin = taItem?.[`taMin${N}`];
    if (tmax == null && tmin == null) continue;
    let wf = null;
    if (landItem) wf = N <= 7 ? (landItem[`wf${N}Pm`] || landItem[`wf${N}Am`]) : landItem[`wf${N}`];
    out[key] = { tmax: tmax != null ? Number(tmax) : null, tmin: tmin != null ? Number(tmin) : null, code: midTextToCode(wf) ?? 3 };
  }
  return out;
}

async function getKmaDaily(lat, lng, startKey, endKey) {
  if (!AUTH_KEY && !GOV_KEY) return {};
  const grid = toGrid(lat, lng);
  const region = midRegion(lat, lng);
  // 단기·중기를 병렬로 호출(속도 개선). 겹치는 날짜는 격자 정밀한 단기예보가 우선.
  const [shortRes, midRes] = await Promise.all([
    fetchShort(grid, startKey, endKey).catch(() => ({})),
    fetchMid(region, startKey, endKey).catch(() => ({}))
  ]);
  return { ...midRes, ...shortRes };
}
function ymdKey(d) { return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`; }

// 기상청 단기예보의 '시간별' 날씨(특정 날짜). 단기 범위(0~+3일) 밖이면 빈 배열 → 프론트가 Open-Meteo로 폴백.
async function getKmaHourly(lat, lng, dateKey) {
  if (!AUTH_KEY && !GOV_KEY) return [];
  const grid = toGrid(lat, lng);
  const { base_date, base_time } = shortBase();
  const j = await callKma("VilageFcstInfoService_2.0", "getVilageFcst", { numOfRows: 1200, pageNo: 1, dataType: "JSON", base_date, base_time, nx: grid.nx, ny: grid.ny });
  const items = j?.response?.body?.items?.item || [];
  const target = dateKey.replace(/-/g, ""); // YYYYMMDD
  const byTime = {};
  for (const it of items) {
    if (it.fcstDate !== target) continue;
    const t = it.fcstTime; // HHMM
    (byTime[t] = byTime[t] || {});
    if (it.category === "TMP") byTime[t].temp = parseFloat(it.fcstValue);
    else if (it.category === "SKY") byTime[t].sky = it.fcstValue;
    else if (it.category === "PTY") byTime[t].pty = it.fcstValue;
    else if (it.category === "POP") byTime[t].pop = parseInt(it.fcstValue, 10);
  }
  return Object.keys(byTime).sort().map((t) => {
    const v = byTime[t];
    const code = (v.pty && v.pty !== "0") ? (PTY_CODE[v.pty] ?? 61) : (SKY_CODE[v.sky] ?? 3);
    return { hour: parseInt(t.slice(0, 2), 10), temp: v.temp ?? null, code, pop: v.pop ?? null };
  }).filter((x) => x.temp != null);
}

module.exports = { getKmaDaily, getKmaHourly, toGrid };
