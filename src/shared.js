// index.html / trip.html 공통 유틸. near good food처럼 빌드 없는 정적 JS라 <script> 순서로 의존한다.

// PWA 서비스 워커 등록(홈 화면 설치 + 오프라인 열람). 실패해도 앱 동작엔 영향 없음.
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => navigator.serviceWorker.register("sw.js").catch(() => {}));
}

const DAY_PALETTE = [
  { base: "#6C9BE8", tint: "#E4EDFB" },
  { base: "#F0857A", tint: "#FDE9E6" },
  { base: "#54B98A", tint: "#DFF3E9" },
  { base: "#A98BDB", tint: "#F0EAFA" },
  { base: "#DFA83F", tint: "#F9EFD8" },
  { base: "#4FA8C0", tint: "#DDF0F5" },
  { base: "#D97BA8", tint: "#FBE6EF" }
];

function dayColor(dayIndex) {
  return DAY_PALETTE[(dayIndex - 1) % DAY_PALETTE.length];
}

// 순서 = 일정추가 카테고리 선택지에 노출되는 순서(맛집을 최상단으로).
const CATEGORIES = {
  food: { emoji: "🍜", label: "맛집" },
  tour: { emoji: "🏛", label: "관광" },
  cafe: { emoji: "☕", label: "카페" },
  shop: { emoji: "🛍", label: "쇼핑" },
  transit: { emoji: "🚕", label: "교통" },
  lodging: { emoji: "🏨", label: "숙소" },
  stay: { emoji: "🏨", label: "숙소" },
  move: { emoji: "✈️", label: "이동" }
};

// 경비 화면 전용 지출 카테고리 (일정 카테고리와 별개)
const EXPENSE_CATEGORIES = {
  food: { emoji: "🍜", label: "식비" },
  transport: { emoji: "🚕", label: "교통" },
  lodging: { emoji: "🏨", label: "숙박" },
  activity: { emoji: "🎟", label: "관광/입장" },
  shopping: { emoji: "🛍", label: "쇼핑" },
  etc: { emoji: "💳", label: "기타" }
};

const CURRENCIES = ["KRW", "JPY", "USD", "EUR", "THB", "VND", "TWD", "CNY", "GBP"];

// 원·엔·동은 소수점이 없고, 유로·달러 등은 센트까지(€12.50) 보여준다. 정수 금액은 소수점 없이(€12).
const ZERO_DECIMAL_CURRENCIES = ["KRW", "JPY", "VND", "TWD"];
function fmtMoney(amount, currency) {
  const n = Number(amount) || 0;
  const cur = currency || "KRW";
  const frac = ZERO_DECIMAL_CURRENCIES.includes(cur) || Number.isInteger(n) ? 0 : 2;
  try {
    return new Intl.NumberFormat("ko-KR", { style: "currency", currency: cur, minimumFractionDigits: frac, maximumFractionDigits: frac }).format(n);
  } catch (_) {
    return n.toLocaleString("ko-KR") + " " + (currency || "");
  }
}

function getClientId() {
  let id = localStorage.getItem("tf_client_id");
  if (!id) {
    id = "c_" + Math.random().toString(36).slice(2) + Date.now().toString(36);
    localStorage.setItem("tf_client_id", id);
  }
  return id;
}

function getSavedName() {
  return localStorage.getItem("tf_name") || "";
}
function saveName(name) {
  localStorage.setItem("tf_name", name);
}

async function apiFetch(path, options = {}) {
  const res = await fetch(`${window.API_BASE_URL}${path}`, {
    ...options,
    headers: { "Content-Type": "application/json", ...(options.headers || {}) }
  });
  if (!res.ok) {
    let message = `요청 실패 (${res.status})`;
    try {
      const data = await res.json();
      if (data.error) message = data.error;
    } catch (_) {}
    throw new Error(message);
  }
  if (res.status === 204) return null;
  return res.json();
}

function fmtDate(dateStr) {
  const d = new Date(dateStr + "T00:00:00");
  const weekdays = ["일", "월", "화", "수", "목", "금", "토"];
  return `${d.getMonth() + 1}.${d.getDate()} (${weekdays[d.getDay()]})`;
}

function fmtRange(start, end) {
  const s = new Date(start + "T00:00:00");
  const e = new Date(end + "T00:00:00");
  const nights = Math.round((e - s) / 86400000);
  return { label: `${s.getMonth() + 1}.${s.getDate()} – ${e.getMonth() + 1}.${e.getDate()}`, nights, days: nights + 1 };
}

function initials(name) {
  return (name || "?").trim().slice(0, 1);
}

// 장소 입력창에 Places 자동완성을 붙인다. 목록에서 실제로 골라야 위경도가 확정되고, 그냥 타이핑만
// 하면 텍스트만 저장돼 지도 핀 없이 표시된다(index.js/trip.js 공용).
function attachPlaceAutocomplete(input, onPick) {
  if (!input || !mapsReady()) return;
  const ac = new google.maps.places.Autocomplete(input, { fields: ["name", "formatted_address", "geometry"] });
  ac.addListener("place_changed", () => {
    const place = ac.getPlace();
    if (!place.geometry) return;
    const geo = {
      name: place.name || input.value,
      address: place.formatted_address || "",
      lat: place.geometry.location.lat(),
      lng: place.geometry.location.lng()
    };
    input.value = geo.name;
    onPick(geo);
  });
}

// ---- Places 좌표 resolve (index.js AI 생성 + trip.js AI 수정 공용) ----
let placesService = null;
function getPlacesService() {
  if (!placesService) {
    const div = document.createElement("div");
    document.body.appendChild(div);
    placesService = new google.maps.places.PlacesService(div);
  }
  return placesService;
}
function geocodeCity(query) {
  return new Promise((resolve) => {
    new google.maps.Geocoder().geocode({ address: query }, (results, status) => {
      if (status === "OK" && results && results[0]) {
        resolve({ lat: results[0].geometry.location.lat(), lng: results[0].geometry.location.lng() });
      } else {
        resolve(null);
      }
    });
  });
}
function haversineKm(a, b) {
  const R = 6371, toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat), dLng = toRad(b.lng - a.lng);
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
}
// cityCenter로 location bias를 줘도 구글 텍스트 검색은 "약한 힌트"일 뿐이라, 흔한 이름(카페 등)은
// 엉뚱한 지역의 동명 장소로 잡힐 수 있다. 그래서 결과가 도시 중심에서 너무 멀면(120km) 버린다.
// 장소가 많으면 구글이 OVER_QUERY_LIMIT로 거절하므로 잠깐 쉬었다가 몇 번 다시 시도한다.
function textSearchPlace(query, cityCenter, attempt = 0, maxKm = 120) {
  return new Promise((resolve) => {
    const request = { query };
    if (cityCenter) {
      request.location = new google.maps.LatLng(cityCenter.lat, cityCenter.lng);
      request.radius = 60000;
    }
    getPlacesService().textSearch(request, (results, status) => {
      if (status === google.maps.places.PlacesServiceStatus.OVER_QUERY_LIMIT && attempt < 4) {
        setTimeout(() => textSearchPlace(query, cityCenter, attempt + 1, maxKm).then(resolve), 600 * (attempt + 1));
        return;
      }
      if (status === google.maps.places.PlacesServiceStatus.OK && results && results[0]) {
        const r = results[0];
        const loc = { lat: r.geometry.location.lat(), lng: r.geometry.location.lng() };
        if (cityCenter && haversineKm(cityCenter, loc) > maxKm) return resolve(null);
        resolve({ ...loc, address: r.formatted_address || "" });
      } else {
        resolve(null);
      }
    });
  });
}

// AI가 만든 장소 목록의 좌표를 찾는다. 예전엔 트립 도시 하나를 중심으로 검색해서, '스페인 남부'처럼 넓은
// 지역(중심이 마드리드 근처로 잡힘)이나 세비야·그라나다를 오가는 다도시 여행이면 120km 필터에 걸려 좌표가
// 전부 버려졌다. 이제 장소마다 AI가 준 city를 중심으로 검색하고(도시별 지오코딩은 한 번만), 현지 공식
// 명칭(search_query)으로 먼저 찾은 뒤 실패하면 한국어 이름으로 다시 찾는다.
// places: [{ name, city?, search_query? }] → 같은 순서의 [{lat,lng,address} | null]
async function resolvePlaces(places, { city, country }) {
  const centers = new Map(); // 도시명 -> Promise<center|null>
  const centerOf = (c) => {
    const key = (c || city || "").trim();
    if (!centers.has(key)) centers.set(key, geocodeCity(`${key} ${country || ""}`.trim()).catch(() => null));
    return centers.get(key);
  };
  const resolveOne = async (p) => {
    const placeCity = (p.city || city || "").trim();
    const center = await centerOf(placeCity);
    // 장소별 도시를 알면 40km로 좁힌다. AI가 지어낸 식당명이 옆 도시의 비슷한 가게로 잘못 찍히는 것보다
    // 핀이 없는 편이 낫다(실측: 그라나다 타파스바가 네르하로, 론다 식당이 말라가로 찍혔었다).
    const maxKm = p.city ? 40 : 120;
    let loc = null;
    if (p.search_query) loc = await textSearchPlace(p.search_query, center, 0, maxKm);
    if (!loc) loc = await textSearchPlace(`${p.name} ${placeCity}`, center, 0, maxKm);
    return loc;
  };
  // 13일 일정이면 장소가 60개 가까이 된다. 한꺼번에 쏘면 속도 제한에 걸리니 4개씩 동시에 처리한다.
  const out = new Array(places.length).fill(null);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, places.length) }, async () => {
    while (next < places.length) {
      const i = next++;
      out[i] = await resolveOne(places[i]);
    }
  }));
  return out;
}

// AI가 준 이동 일정의 도착지(to_name/to_city/to_search_query)를 좌표로 바꾼다. 도착지가 없는 항목은 null.
async function resolveArrivals(list, ctx) {
  const idx = [], places = [];
  list.forEach((p, i) => {
    if (p.category === "transit" && p.to_name) { idx.push(i); places.push({ name: p.to_name, city: p.to_city, search_query: p.to_search_query }); }
  });
  const out = new Array(list.length).fill(null);
  if (!places.length) return out;
  const locs = await resolvePlaces(places, ctx);
  idx.forEach((i, k) => { out[i] = { name: list[i].to_name, ...(locs[k] || {}) }; });
  return out;
}
function arrivalBody(arr, arriveTime) {
  if (!arr) return {};
  return { to_place_name: arr.name, to_address: arr.address || "", to_lat: arr.lat ?? null, to_lng: arr.lng ?? null, arrive_time: arriveTime || null };
}

// 구글 영업시간. 장소명+좌표로 place_id를 찾고 opening_hours를 받는다. date(YYYY-MM-DD)/time(HH:MM)을
// 주면 그 시각(장소 현지 시간 기준)에 영업 중인지도 판정한다. 공휴일 특별 영업은 날짜가 가까워야 반영된다.
// 반환: null(못 찾음) | { weekdayText:[...], openAt:true|false|null, status }
function fetchOpeningHours(name, lat, lng, date, time) {
  return new Promise((resolve) => {
    const svc = getPlacesService();
    const req = { query: name, fields: ["place_id"] };
    if (lat != null && lng != null) req.locationBias = { center: { lat, lng }, radius: 500 };
    svc.findPlaceFromQuery(req, (res, st) => {
      if (st !== google.maps.places.PlacesServiceStatus.OK || !res || !res[0]) return resolve(null);
      svc.getDetails({ placeId: res[0].place_id, fields: ["opening_hours", "utc_offset_minutes", "business_status"] }, (p, st2) => {
        if (st2 !== google.maps.places.PlacesServiceStatus.OK || !p) return resolve(null);
        const oh = p.opening_hours;
        let openAt = null;
        if (oh && date && time && p.utc_offset_minutes != null) {
          const [y, m, d] = date.split("-").map(Number);
          const [hh, mm] = time.split(":").map(Number);
          // 장소 현지 시각 → 절대 시각(UTC)으로 바꿔 isOpen에 넘긴다(폰이 한국 시간대여도 맞게).
          const when = new Date(Date.UTC(y, m - 1, d, hh, mm) - p.utc_offset_minutes * 60000);
          try { openAt = oh.isOpen(when); } catch (_) { openAt = null; }
          if (openAt === undefined) openAt = null;
        }
        resolve({ weekdayText: (oh && oh.weekday_text) || [], openAt, status: p.business_status || "" });
      });
    });
  });
}

// 일정 카드의 휴무 경고용 영업시간. fetchOpeningHours와 같은 Places 호출이지만 판정에 필요한 요일별
// periods만 작게 줄여 서버에 캐시한다: { p: [[openDay,"HHMM",closeDay|null,"HHMM"|null], ...], st }.
// 반환 null = 장소를 못 찾음(다시 부르지 않게 호출 측에서 빈 값으로 저장).
function fetchPlaceHours(name, lat, lng) {
  return new Promise((resolve) => {
    const svc = getPlacesService();
    const req = { query: name, fields: ["place_id"] };
    if (lat != null && lng != null) req.locationBias = { center: { lat, lng }, radius: 500 };
    svc.findPlaceFromQuery(req, (res, st) => {
      if (st !== google.maps.places.PlacesServiceStatus.OK || !res || !res[0]) return resolve(null);
      svc.getDetails({ placeId: res[0].place_id, fields: ["opening_hours", "business_status"] }, (p, st2) => {
        if (st2 !== google.maps.places.PlacesServiceStatus.OK || !p) return resolve(null);
        const periods = (p.opening_hours && p.opening_hours.periods) || [];
        resolve({
          p: periods.map((x) => [x.open.day, x.open.time, x.close ? x.close.day : null, x.close ? x.close.time : null]),
          st: p.business_status || ""
        });
      });
    });
  });
}

// 저장된 영업시간으로 그 날짜(YYYY-MM-DD, 장소 현지)·시각(HH:MM)에 열려 있는지 판정.
// "perm"(폐업) | "temp"(임시휴업) | "day"(그 요일 휴무) | "time"(그 시각엔 영업 안 함) | null(문제없음/모름)
function hoursVerdict(hours, date, time) {
  if (!hours) return null;
  if (hours.st === "CLOSED_PERMANENTLY") return "perm";
  if (hours.st === "CLOSED_TEMPORARILY") return "temp";
  const ps = hours.p || [];
  if (!ps.length) return null; // 영업시간 미등록 → 판단하지 않는다
  if (ps.length === 1 && ps[0][2] == null) return null; // 24시간 영업
  const wd = new Date(date + "T00:00:00").getDay(); // 0=일 (구글 periods와 같은 기준)
  const prev = (wd + 6) % 7;
  // 그 요일에 열리는 구간 + 전날 밤에 열려 자정을 넘겨 이어지는 구간
  const today = ps.filter((x) => x[0] === wd);
  const spill = ps.filter((x) => x[0] === prev && x[2] === wd);
  if (!today.length && !spill.length) return "day";
  if (!time) return null;
  const t = time.slice(0, 5).replace(":", "");
  const inToday = today.some((x) => x[1] <= t && (x[2] !== wd || t < x[3]));
  const inSpill = spill.some((x) => t < x[3]);
  return inToday || inSpill ? null : "time";
}

// 일몰 시각(NOAA 근사식, ±2분). 위경도와 날짜로 UTC 분을 구하고 현지 UTC 오프셋(분)을 더해 "HH:MM".
// 극지방처럼 해가 지지 않는 날은 null.
function sunsetTime(date, lat, lng, offsetMin) {
  const d = new Date(date + "T12:00:00Z");
  const start = Date.UTC(d.getUTCFullYear(), 0, 1);
  const n = Math.floor((d - start) / 86400000) + 1;
  const g = (2 * Math.PI / 365) * (n - 1);
  const eqt = 229.18 * (0.000075 + 0.001868 * Math.cos(g) - 0.032077 * Math.sin(g) - 0.014615 * Math.cos(2 * g) - 0.040849 * Math.sin(2 * g));
  const decl = 0.006918 - 0.399912 * Math.cos(g) + 0.070257 * Math.sin(g) - 0.006758 * Math.cos(2 * g)
    + 0.000907 * Math.sin(2 * g) - 0.002697 * Math.cos(3 * g) + 0.00148 * Math.sin(3 * g);
  const rad = Math.PI / 180, la = lat * rad;
  const cosH = Math.cos(90.833 * rad) / (Math.cos(la) * Math.cos(decl)) - Math.tan(la) * Math.tan(decl);
  if (cosH < -1 || cosH > 1) return null;
  const ha = Math.acos(cosH) / rad;
  const m = Math.round(720 - 4 * (lng - ha) - eqt + offsetMin);
  const mm = ((m % 1440) + 1440) % 1440;
  return `${String(Math.floor(mm / 60)).padStart(2, "0")}:${String(mm % 60).padStart(2, "0")}`;
}

// 좌표의 현지 UTC 오프셋(분). Open-Meteo timezone=auto 응답의 utc_offset_seconds를 30일 캐시.
// 한국 안은 요청 없이 +540. 실패하면 null(일몰 표시 생략).
async function fetchUtcOffsetMin(lat, lng) {
  if (lat >= 33 && lat <= 39 && lng >= 124 && lng <= 132) return 540;
  const key = `tf_tz_${lat.toFixed(1)}_${lng.toFixed(1)}`;
  try {
    const c = JSON.parse(localStorage.getItem(key) || "null");
    if (c && Date.now() - c.t < 30 * 86400000) return c.v;
  } catch (_) {}
  try {
    const r = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lng}&daily=sunset&timezone=auto&forecast_days=1`);
    const j = await r.json();
    if (typeof j.utc_offset_seconds !== "number") return null;
    const v = Math.round(j.utc_offset_seconds / 60);
    try { localStorage.setItem(key, JSON.stringify({ t: Date.now(), v })); } catch (_) {}
    return v;
  } catch (_) {
    return null;
  }
}

// 구글 지도 앱(폰에 있으면 앱, 없으면 웹)에서 이 장소까지 길찾기를 연다. 앱 안 경로는 보여주기용이라
// 해외에서 실제로 걸어가거나 버스를 탈 땐 구글 지도 내비가 필요하다. 출발 지점은 비워 둬 '현재 위치'가 된다.
// from(직전 일정)이 있으면 거리로 이동수단을 고른다: 1.5km 미만 도보, 그 이상 대중교통.
function googleNavUrl(item, from) {
  const dest = item.lat != null && item.lng != null
    ? `${item.lat},${item.lng}`
    : encodeURIComponent([item.place_name, item.address].filter(Boolean).join(" "));
  let mode = "";
  if (item.category === "transit") mode = "transit";
  else if (from && from.lat != null && item.lat != null) mode = haversineKm(from, item) < 1.5 ? "walking" : "transit";
  return `https://www.google.com/maps/dir/?api=1&destination=${dest}${mode ? "&travelmode=" + mode : ""}`;
}

// 환율(1 from = rate to). open.er-api.com(무료, 키 불필요, CORS 허용)을 12시간 캐시한다. 실패하면 null.
async function fetchFxRate(from, to = "KRW") {
  if (!from || from === to) return null;
  const key = `tf_fx_${from}_${to}`;
  try {
    const c = JSON.parse(localStorage.getItem(key) || "null");
    if (c && Date.now() - c.t < 12 * 3600 * 1000) return c.rate;
  } catch (_) {}
  try {
    const res = await fetch(`https://open.er-api.com/v6/latest/${from}`);
    const data = await res.json();
    const rate = data && data.rates && data.rates[to];
    if (!rate) return null;
    try { localStorage.setItem(key, JSON.stringify({ t: Date.now(), rate })); } catch (_) {}
    return rate;
  } catch (_) {
    return null;
  }
}

// ---- 날씨 (Open-Meteo, 무료/키 불필요) ----
function weatherEmoji(code) {
  if (code == null) return "";
  if (code === 0) return "☀️";
  if (code <= 2) return "🌤";
  if (code === 3) return "☁️";
  if (code === 45 || code === 48) return "🌫";
  if (code >= 51 && code <= 57) return "🌦";
  if (code >= 61 && code <= 67) return "🌧";
  if (code >= 71 && code <= 77) return "❄️";
  if (code >= 80 && code <= 82) return "🌧";
  if (code >= 85 && code <= 86) return "❄️";
  if (code >= 95) return "⛈";
  return "☁️";
}
// start~end(YYYY-MM-DD) 사이 일자별 날씨를 { date: {code, tmax, tmin} }로 반환. 실패/예보없음이면 {}.
// Open-Meteo 예보는 오늘-89일 ~ 오늘+15일(UTC 기준)만 받는다. 범위를 하나라도 벗어나면 요청 전체가 400이라
// (예: 출발 10일 전에 13일짜리 여행 조회) 범위 안 날짜까지 다 비었었다 → 범위로 잘라서 요청한다.
async function fetchWeatherRange(lat, lng, start, end) {
  if (lat == null || lng == null) return {};
  const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  // 허용 범위는 Open-Meteo 서버의 UTC 날짜 기준이라, 한국 새벽처럼 로컬 날짜가 하루 앞서면 +15일이 범위를
  // 넘는다(실측: KST 10/26 새벽에 11/10 요청 → 400). 하루씩 여유를 둔다(빠진 날은 평년값으로 채워짐).
  const lo = new Date(); lo.setDate(lo.getDate() - 88);
  const hi = new Date(); hi.setDate(hi.getDate() + 14);
  if (start < iso(lo)) start = iso(lo);
  if (end > iso(hi)) end = iso(hi);
  if (start > end) return {};
  try {
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lng}` +
      `&daily=weather_code,temperature_2m_max,temperature_2m_min&timezone=auto&start_date=${start}&end_date=${end}`;
    const res = await fetch(url);
    if (!res.ok) return {};
    const data = await res.json();
    const d = data.daily;
    if (!d || !d.time) return {};
    const out = {};
    d.time.forEach((date, i) => {
      out[date] = { code: d.weather_code[i], tmax: d.temperature_2m_max[i], tmin: d.temperature_2m_min[i] };
    });
    return out;
  } catch (_) {
    return {};
  }
}
// 예보 범위(16일) 밖 날짜용 평년값: 최근 4년 같은 날짜의 실측(Open-Meteo archive)을 평균낸다.
// dates: ['YYYY-MM-DD', ...] → { date: {code, tmax, tmin, src:"clim"} }. 30일 캐시. 실패하면 {}.
async function fetchClimateNormals(lat, lng, dates) {
  if (lat == null || lng == null || !dates.length) return {};
  const sorted = [...dates].sort();
  const start = sorted[0], end = sorted[sorted.length - 1];
  const key = `tf_clim_${lat.toFixed(2)}_${lng.toFixed(2)}_${start}_${end}`;
  try {
    const c = JSON.parse(localStorage.getItem(key) || "null");
    if (c && Date.now() - c.t < 30 * 86400000) return c.data;
  } catch (_) {}
  // 서비스가 과부하(503)·한도 초과(429)면 잠시 다시 부르지 않는다(화면을 열 때마다 요청이 몰리지 않게).
  const failKey = "tf_clim_fail";
  try { if (Date.now() - (+localStorage.getItem(failKey) || 0) < 30 * 60000) return {}; } catch (_) {}
  // 2/29처럼 다른 해에 없는 날짜는 2/28로 당긴다.
  const shift = (d, k) => {
    const y = +d.slice(0, 4) - k;
    const md = d.slice(5) === "02-29" ? "02-28" : d.slice(5);
    return `${y}-${md}`;
  };
  const thisYear = new Date().getFullYear();
  const back = Math.max(1, +start.slice(0, 4) - thisYear + 1); // 올해 날짜는 아직 실측이 없을 수 있어 작년부터
  // 예전엔 4개 연도를 따로 4번 불렀다(장소 5곳이면 20회). 4년 전 시작일~작년 종료일을 한 번에 받아 필요한 날짜만 고른다.
  const wanted = new Set(dates.map((d) => (d.slice(5) === "02-29" ? "02-28" : d.slice(5))));
  const byMd = {}; // 'MM-DD' -> [{tmax,tmin,rain}]
  try {
    const url = `https://archive-api.open-meteo.com/v1/archive?latitude=${lat}&longitude=${lng}` +
      `&start_date=${shift(start, back + 3)}&end_date=${shift(end, back)}` +
      `&daily=temperature_2m_max,temperature_2m_min,precipitation_sum&timezone=auto`;
    const res = await fetch(url);
    if (!res.ok) {
      if (res.status === 503 || res.status === 429) try { localStorage.setItem(failKey, String(Date.now())); } catch (_) {}
      return {};
    }
    const d = (await res.json()).daily;
    if (!d || !d.time) return {};
    d.time.forEach((t, j) => {
      const md = t.slice(5);
      if (!wanted.has(md) || d.temperature_2m_max[j] == null) return;
      (byMd[md] = byMd[md] || []).push({ tmax: d.temperature_2m_max[j], tmin: d.temperature_2m_min[j], rain: d.precipitation_sum[j] || 0 });
    });
  } catch (_) { return {}; }
  const out = {};
  for (const date of dates) {
    const md = date.slice(5) === "02-29" ? "02-28" : date.slice(5);
    const rows = byMd[md];
    if (!rows || !rows.length) continue;
    const avg = (f) => rows.reduce((s, r) => s + r[f], 0) / rows.length;
    const rainyShare = rows.filter((r) => r.rain >= 1).length / rows.length;
    // 비 온 해의 비율로 대표 아이콘을 고른다(평년값이라 '맑음/흐림'까지는 구분하지 않는다).
    const code = rainyShare >= 0.5 ? 61 : rainyShare >= 0.25 ? 51 : 1;
    out[date] = { code, tmax: avg("tmax"), tmin: avg("tmin"), src: "clim" };
  }
  if (Object.keys(out).length) {
    try { localStorage.setItem(key, JSON.stringify({ t: Date.now(), data: out })); } catch (_) {}
  }
  return out;
}

function weatherLabel(w) {
  if (!w) return "";
  const emoji = w.code != null ? weatherEmoji(w.code) : "";
  const hi = w.tmax != null ? `${Math.round(w.tmax)}°` : "";
  const lo = w.tmin != null ? `${Math.round(w.tmin)}°` : "";
  const temp = hi && lo ? `${hi}/${lo}` : (hi || lo);
  return [w.src === "clim" ? "평년" : "", emoji, temp].filter(Boolean).join(" ");
}

// 지도 클래스까지 다 붙었는지. loading=async 모드에선 스크립트가 google.maps 객체를 먼저 만들고 Map 등은
// 나중에 붙인다. 예전엔 'google.maps가 있으면 준비됨'으로 봐서, 트립 데이터가 지도보다 먼저 오면
// new google.maps.Map에서 에러가 나고 그 화면의 일정 카드 렌더링까지 중간에 멈췄다(느린 망에서 재현).
function mapsReady() {
  return !!window.__gmapsReady;
}

function loadGoogleMaps() {
  if (window.__gmapsPromise) return window.__gmapsPromise;
  window.__gmapsPromise = new Promise((resolve, reject) => {
    if (mapsReady()) return resolve(window.google.maps);
    const key = window.GOOGLE_MAPS_API_KEY;
    if (!key) return reject(new Error("GOOGLE_MAPS_API_KEY가 설정되지 않았습니다 (config.js 확인)"));
    // loading=async 모드에선 콜백 시점에 핵심 클래스(google.maps.Map 등)가 아직 안 붙어 있을 수 있다
    // (캐시가 빈 첫 접속에서 'google.maps.Map is not a constructor' 재현). 쓰는 라이브러리를 명시적으로 기다린다.
    window.__gmapsCallback = () => {
      const g = window.google.maps;
      const ready = () => { window.__gmapsReady = true; resolve(g); };
      if (typeof g.importLibrary !== "function") return ready();
      Promise.all(["maps", "marker", "places", "routes", "geocoding"].map((lib) => g.importLibrary(lib)))
        .then(ready, reject);
    };
    const script = document.createElement("script");
    // loading=async: 구글 권장 파라미터. 지도 라이브러리 부트스트랩이 메인스레드를 덜 막게 한다.
    // region은 지정하지 않는다. 예전엔 region=KR 고정이라 해외 여행에서도 자동완성·지오코딩이 한국 쪽으로
    // 쏠렸다. 지정하지 않으면 접속 위치를 기준으로 하고, 좌표 검색은 도시 중심 location bias를 따로 준다.
    script.src = `https://maps.googleapis.com/maps/api/js?key=${key}&libraries=places&language=ko&loading=async&callback=__gmapsCallback`;
    script.onerror = () => reject(new Error("Google Maps 스크립트 로드 실패"));
    document.head.appendChild(script);
  });
  return window.__gmapsPromise;
}
