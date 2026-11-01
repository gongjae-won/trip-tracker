// TripFlow 서비스 워커. 전략: 네트워크 우선 → 실패(오프라인)하거나 앱 셸 응답이 늦으면 캐시.
// 온라인이면 항상 최신 코드/데이터를 받고, 오프라인이면 마지막으로 본 화면·일정을 캐시로 보여준다.
const CACHE = "tripflow-v1";
const SHELL_WAIT_MS = 3000;
const SLOW_NETWORK_MS = 30000; // 한 번 늦으면 이 시간 동안은 나머지 파일도 기다리지 않고 캐시부터 쓴다
let slowUntil = 0;
const SHELL = [
  "index.html", "trip.html",
  "style.css", "shared.js", "index.js", "trip.js", "config.js",
  "manifest.webmanifest", "icon-192.png", "icon-512.png", "apple-touch-icon.png",
  "vendor/pdfjs/pdf.min.mjs", "vendor/pdfjs/pdf.worker.min.mjs"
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

  // API(Railway)는 네트워크 우선, 끊겼을 때만 캐시로 폴백한다. 쓰기 직후의 조회가 옛 데이터를 받으면 안 되기 때문이다
  // (느린 첫 조회는 trip.js가 직접 처리한다). 앱 셸은 응답이 늦으면 캐시부터 보여 주고 뒤에서 캐시를 갱신한다.
  const network = fetch(req).then((res) => {
    if (res.ok) {
      const copy = res.clone();
      caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
    }
    return res;
  });
  e.waitUntil(network.catch(() => {}));
  const offline = () => cachedResponse(req, url);
  if (url.origin !== self.location.origin) {
    e.respondWith(network.catch(offline));
    return;
  }
  e.respondWith(new Promise((resolve, reject) => {
    setTimeout(() => offline().then((hit) => {
      if (!hit) return;
      slowUntil = Date.now() + SLOW_NETWORK_MS;
      resolve(hit);
    }), Date.now() < slowUntil ? 0 : SHELL_WAIT_MS);
    network.then(resolve, () => offline().then(resolve, reject));
  }));
});

function cachedResponse(req, url) {
  return caches.match(req).then((hit) => {
    if (hit || req.mode !== "navigate") return hit;
    return caches.match(url.pathname.includes("trip") ? "trip.html" : "index.html");
  });
}
