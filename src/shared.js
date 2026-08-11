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

function fmtMoney(amount, currency) {
  const n = Number(amount) || 0;
  try {
    return new Intl.NumberFormat("ko-KR", { style: "currency", currency: currency || "KRW", maximumFractionDigits: 0 }).format(n);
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
  if (!input || !(window.google && google.maps && google.maps.places)) return;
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
function textSearchPlace(query, cityCenter) {
  return new Promise((resolve) => {
    const request = { query };
    if (cityCenter) {
      request.location = new google.maps.LatLng(cityCenter.lat, cityCenter.lng);
      request.radius = 60000;
    }
    getPlacesService().textSearch(request, (results, status) => {
      if (status === google.maps.places.PlacesServiceStatus.OK && results && results[0]) {
        const r = results[0];
        const loc = { lat: r.geometry.location.lat(), lng: r.geometry.location.lng() };
        if (cityCenter && haversineKm(cityCenter, loc) > 120) return resolve(null);
        resolve({ ...loc, address: r.formatted_address || "" });
      } else {
        resolve(null);
      }
    });
  });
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
async function fetchWeatherRange(lat, lng, start, end) {
  if (lat == null || lng == null) return {};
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
function weatherLabel(w) {
  if (!w) return "";
  const emoji = w.code != null ? weatherEmoji(w.code) : "";
  const hi = w.tmax != null ? `${Math.round(w.tmax)}°` : "";
  const lo = w.tmin != null ? `${Math.round(w.tmin)}°` : "";
  const temp = hi && lo ? `${hi}/${lo}` : (hi || lo);
  return [emoji, temp].filter(Boolean).join(" ");
}

function loadGoogleMaps() {
  if (window.__gmapsPromise) return window.__gmapsPromise;
  window.__gmapsPromise = new Promise((resolve, reject) => {
    if (window.google && window.google.maps) return resolve(window.google.maps);
    const key = window.GOOGLE_MAPS_API_KEY;
    if (!key) return reject(new Error("GOOGLE_MAPS_API_KEY가 설정되지 않았습니다 (config.js 확인)"));
    window.__gmapsCallback = () => resolve(window.google.maps);
    const script = document.createElement("script");
    // loading=async: 구글 권장 파라미터. 지도 라이브러리 부트스트랩이 메인스레드를 덜 막게 한다.
    script.src = `https://maps.googleapis.com/maps/api/js?key=${key}&libraries=places&language=ko&region=KR&loading=async&callback=__gmapsCallback`;
    script.onerror = () => reject(new Error("Google Maps 스크립트 로드 실패"));
    document.head.appendChild(script);
  });
  return window.__gmapsPromise;
}
