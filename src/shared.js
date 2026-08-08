// index.html / trip.html 공통 유틸. near good food처럼 빌드 없는 정적 JS라 <script> 순서로 의존한다.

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

const CATEGORIES = {
  tour: { emoji: "🏛", label: "관광" },
  food: { emoji: "🍜", label: "맛집" },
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

function loadGoogleMaps() {
  if (window.__gmapsPromise) return window.__gmapsPromise;
  window.__gmapsPromise = new Promise((resolve, reject) => {
    if (window.google && window.google.maps) return resolve(window.google.maps);
    const key = window.GOOGLE_MAPS_API_KEY;
    if (!key) return reject(new Error("GOOGLE_MAPS_API_KEY가 설정되지 않았습니다 (config.js 확인)"));
    window.__gmapsCallback = () => resolve(window.google.maps);
    const script = document.createElement("script");
    script.src = `https://maps.googleapis.com/maps/api/js?key=${key}&libraries=places&language=ko&region=KR&callback=__gmapsCallback`;
    script.onerror = () => reject(new Error("Google Maps 스크립트 로드 실패"));
    document.head.appendChild(script);
  });
  return window.__gmapsPromise;
}
