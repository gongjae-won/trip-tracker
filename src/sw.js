// TripFlow 서비스 워커. 전략: 네트워크 우선 → 실패(오프라인) 시 캐시.
// 온라인이면 항상 최신 코드/데이터를 받고, 오프라인이면 마지막으로 본 화면·일정을 캐시로 보여준다.
const CACHE = "tripflow-v1";
const SHELL = [
  "index.html", "trip.html",
  "style.css", "shared.js", "index.js", "trip.js", "config.js",
  "manifest.webmanifest", "icon-192.png", "icon-512.png", "apple-touch-icon.png"
];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE && !k.startsWith("tf-tickets-")).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  // 지도/날씨 등 외부 리소스는 서비스 워커가 관여하지 않는다(브라우저 기본 처리).
  if (url.hostname.includes("googleapis") || url.hostname.includes("gstatic") || url.hostname.includes("open-meteo")) return;
  // 티켓 파일은 trip.js가 자기 캐시(tf-tickets-*)로 직접 관리한다.
  if (/\/tickets\/[^/]+\/file$/.test(url.pathname)) return;

  // 앱 셸(동일 오리진) + API(Railway) 모두 네트워크 우선, 실패 시 캐시로 폴백.
  e.respondWith(
    fetch(req)
      .then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
        return res;
      })
      .catch(() => caches.match(req).then((hit) => hit || (req.mode === "navigate" ? caches.match("trip.html") : undefined)))
  );
});
