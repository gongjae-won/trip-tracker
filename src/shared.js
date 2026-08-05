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
  stay: { emoji: "🏨", label: "숙소" },
  move: { emoji: "✈️", label: "이동" }
};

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
