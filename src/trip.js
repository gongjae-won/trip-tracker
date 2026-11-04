const qs = new URLSearchParams(window.location.search);
const TRIP_CODE = (qs.get("code") || "").toUpperCase();
// 읽기전용 진입은 두 가지: 새 방식은 참여코드를 노출하지 않는 read_token(?rt=...), 옛 방식은
// ?code=...&ro=1(하위호환, 코드가 노출됨). rt가 있으면 참여코드가 없으므로 항상 읽기전용이다.
const READ_TOKEN = qs.get("rt") || "";
const READ_ONLY = !!READ_TOKEN || qs.get("ro") === "1";
// 상태 조회 경로: 읽기전용 토큰이면 join_code를 안 쓰는 ro 엔드포인트, 아니면 코드 기반.
// cid: 이 기기가 어느 참여자인지 서버가 me_id로 알려준다(다른 참여자의 기기 id는 내려오지 않는다).
const STATE_PATH = READ_TOKEN ? `/api/trips/ro/${READ_TOKEN}` : `/api/trips/${TRIP_CODE}?cid=${encodeURIComponent(getClientId())}`;

const A = {
  screen: "edit",
  activeDay: 1,
  mapFilter: 0,
  mapPct: 46,
  tripState: null, // { trip, participants, items }
  map: null,
  mapMarkers: [],
  candidateMarkers: [], // 후보 시트 열림 동안 지도에 오버레이되는 후보 마커
  mapRenderers: [],
  selectedItemId: null,
  focusItemId: null, // 일정 화면에서 번호를 눌러 지도에 강조 중인 항목
  mapMarkerById: new Map(), // 항목 id → { marker, item, orderNum, baseIcon, hidden }
  focusLines: [], // 강조 중인 항목의 들어오는·나가는 구간
  routeLegs: new Map(), // "좌표|좌표" → 그 구간의 경로 좌표들
  expandedItems: new Set(), // 상세를 펼친 일정 카드
  listFilter: "all", // 일정 목록 필터: all | ours | ai | need
  weatherByDate: null, // { 'YYYY-MM-DD': {code,tmax,tmin} }
  weatherExpanded: false, // 일별 날씨 박스 클릭 시 시간별 펼침 여부
  hourlyCache: {}, // { 'date_lat_lng': [{time,temp,code,pop}] }
  sunByDate: {}, // { 'YYYY-MM-DD': 'HH:MM' } 그날 저녁에 머무는 곳 기준 일몰(현지 시각)
  mapGen: 0 // 지도 렌더 세대. 늦게 도착한 Directions 응답을 버리는 데 쓴다(아래 drawRoute 참고)
};

const el = (id) => document.getElementById(id);

// new Date(...).toISOString()는 UTC로 변환하므로 UTC+ 시간대에서는 날짜가 하루 당겨진다.
// 로컬 연/월/일 getter로 직접 조립해 이 문제를 피한다.
function toLocalIso(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function dayDate(dayIndex) {
  const d = new Date(A.tripState.trip.start_date + "T00:00:00");
  d.setDate(d.getDate() + (dayIndex - 1));
  return toLocalIso(d);
}
function daysCount() {
  const t = A.tripState.trip;
  return Math.round((new Date(t.end_date) - new Date(t.start_date)) / 86400000) + 1;
}
function itemsForDay(dayIndex) {
  return A.tripState.items.filter((i) => i.day_index === dayIndex).sort((a, b) => a.sort_order - b.sort_order);
}
function myParticipant() {
  return A.tripState.participants.find((p) => p.id === A.tripState.me_id);
}
function fmtTime(t) {
  if (!t) return "";
  return t.slice(0, 5);
}
function fmtDuration(min) {
  if (!min) return "";
  if (min < 60) return `${min}분`;
  const h = Math.floor(min / 60), m = min % 60;
  return m ? `${h}시간 ${m}분` : `${h}시간`;
}
function todayIso() {
  return toLocalIso(new Date());
}
function currentDayIndex() {
  const t = A.tripState.trip;
  const today = todayIso();
  if (today < t.start_date) return 1;
  if (today > t.end_date) return daysCount();
  return Math.round((new Date(today) - new Date(t.start_date)) / 86400000) + 1;
}

// ---------------- 부트 ----------------
async function boot() {
  if (!TRIP_CODE && !READ_TOKEN) {
    el("loadingState").textContent = "참여 코드가 없어요. 링크를 다시 확인해주세요.";
    return;
  }
  // Google Maps 스크립트(~1.3MB)는 트립 데이터와 무관하다. 예전엔 상태 조회를 끝낸 뒤(enterApp)에야
  // 내려받기 시작해 '상태→지도'가 직렬이었는데, 여기서 미리 발사해 상태 조회와 병렬로 받는다.
  // loadGoogleMaps는 멱등(캐시된 프로미스)이라 enterApp에서 다시 호출해도 같은 로드를 공유한다.
  loadGoogleMaps().catch(() => {});
  try {
    A.tripState = await loadInitialState();
  } catch (err) {
    // 여행이 지워졌거나 코드가 틀린 경우 '직전 여행'으로 자동 이동하지 않게 지운다(오프라인 실패는 유지).
    if (!(err instanceof TypeError)) { try { localStorage.removeItem(LAST_TRIP_KEY); } catch (_) {} }
    el("loadingState").style.display = "none";
    el("errorState").style.display = "";
    el("errorState").textContent = err.message;
    return;
  }
  A.activeDay = currentDayIndex();
  if (!myParticipant() && !READ_ONLY) {
    showJoinGate();
    return;
  }
  enterApp();
}

// 신호가 약해 첫 조회가 늦으면 마지막으로 받은 일정부터 보여 준다. 최신 데이터는 폴링이 이어서 반영한다.
const STATE_WAIT_MS = 4000;
function loadInitialState() {
  const live = apiFetch(STATE_PATH);
  live.catch(() => {});
  const saved = new Promise((resolve) => {
    setTimeout(() => {
      savedState().then((state) => {
        if (!state) return;
        showToast("신호가 약해 저장된 일정을 먼저 보여 드려요.");
        resolve(state);
      });
    }, STATE_WAIT_MS);
  });
  return Promise.race([live, saved]);
}
async function savedState() {
  try {
    const hit = await caches.match(window.API_BASE_URL + STATE_PATH, { ignoreVary: true });
    return hit ? await hit.json() : null;
  } catch (_) {
    return null;
  }
}

function showJoinGate() {
  el("loadingState").style.display = "none";
  const savedName = getSavedName();
  openSheet(`
    <div class="sheet-grab"></div>
    <div class="sheet-title">${escapeHtml(A.tripState.trip.name)} 참여하기</div>
    <div class="sheet-desc">이름과 PIN(4자리 이상)을 정해주세요. 다른 기기에서도 같은 이름 + PIN이면 같은 사람으로 이어져요. 만든 사람은 마스터 비밀번호를 입력하세요.</div>
    <div style="margin-top:14px;display:flex;flex-direction:column;gap:10px">
      <input class="field-input" id="gateName" placeholder="이름" value="${escapeHtml(savedName)}">
      <input type="password" class="field-input" id="gatePin" inputmode="numeric" placeholder="PIN (4자리 이상)">
      <button class="btn btn-primary" id="gateJoinBtn">참여하기</button>
      <div id="gateError" class="error-banner" style="display:none;margin:0"></div>
    </div>
  `, { dismissable: false });
  el("gateJoinBtn").addEventListener("click", async () => {
    const name = el("gateName").value.trim();
    const pin = el("gatePin").value.trim();
    if (!name) return;
    if (pin.length < 4) {
      el("gateError").style.display = ""; el("gateError").textContent = "PIN(4자리 이상)을 입력해주세요.";
      return;
    }
    el("gateJoinBtn").disabled = true;
    try {
      saveName(name);
      await apiFetch(`/api/trips/${TRIP_CODE}/join`, {
        method: "POST",
        body: JSON.stringify({ client_id: getClientId(), name, pin })
      });
      await refreshState(); // me_id를 다시 받아야 이 기기가 누구인지 안다
      closeSheet();
      enterApp();
    } catch (err) {
      el("gateError").style.display = "";
      el("gateError").textContent = err.message;
      el("gateJoinBtn").disabled = false;
    }
  });
}

// 홈 화면 앱은 항상 index.html로 시작한다. 마지막으로 연 여행을 기억해 두면 index가 바로 이 화면으로 보낸다.
const LAST_TRIP_KEY = "tf_last_trip";
function enterApp() {
  if (!READ_ONLY) { try { localStorage.setItem(LAST_TRIP_KEY, TRIP_CODE); } catch (_) {} }
  el("loadingState").style.display = "none";
  el("appBody").style.display = "flex";
  if (READ_ONLY) {
    el("appShell").classList.add("ro");
    if (!el("roBanner")) {
      const b = document.createElement("div");
      b.id = "roBanner";
      b.className = "ro-banner";
      b.textContent = "👀 읽기 전용 보기 — 편집하려면 초대 링크로 참여하세요";
      el("appBody").insertBefore(b, el("appBody").firstChild);
    }
  }
  renderHeader();
  bindTabBar();
  bindEditScreen();
  bindResizeHandle();
  el("inviteBtn").addEventListener("click", openInviteSheet);
  el("settingsBtn").addEventListener("click", openSettingsSheet);
  document.addEventListener("click", onTicketButtonClick);
  saveTicketsForOffline();
  showScreen("edit");
  computeSunsets();
  if (!READ_ONLY) {
    window.addEventListener("online", syncQueueNow);
    syncQueueNow();
  }
  loadGoogleMaps().then(() => { renderCurrentScreen(); loadWeather(); }).catch((err) => {
    console.error(err);
    renderCurrentScreen();
  });
  startPolling();
}

// 일자별 날씨를 불러온다. 정확도를 위해 '그 날 일정의 실제 좌표'(공항/숙소/장소)를 우선 사용하고,
// 좌표가 없는 날은 트립의 첫 좌표 → 도시명 지오코딩 순으로 대체한다. (도시명만 지오코딩하면 '제주도'
// 같은 넓은 지명이 엉뚱한 지점으로 잡혀 예보가 크게 틀리는 문제가 있었다.)
async function loadWeather() {
  try {
    const t = A.tripState.trip;
    const days = daysCount();

    // 트립 대표 좌표(대체용): 좌표 있는 첫 항목 → 없으면 도시 지오코딩.
    let fallback = null;
    const firstWithCoord = A.tripState.items.find((i) => i.lat != null && i.lng != null);
    if (firstWithCoord) fallback = { lat: firstWithCoord.lat, lng: firstWithCoord.lng };
    else if (t.city) fallback = await geocodeCity(`${t.city} ${t.country || ""}`);
    if (!fallback) return;

    // 날짜별 대표 좌표 결정 후, 같은 좌표끼리 묶어 호출 수를 최소화.
    const groups = {}; // "lat,lng" -> { lat, lng, dates:[] }
    for (let d = 1; d <= days; d++) {
      const date = dayDate(d);
      // 출국일의 출발 공항(인천)처럼 그날 동선과 멀리 떨어진 항공편은 빼야 도착지 날씨가 나온다.
      const dayItem = withoutFarFlights(itemsForDay(d)).find((i) => i.lat != null && i.lng != null);
      const coord = dayItem ? { lat: dayItem.lat, lng: dayItem.lng } : fallback;
      const key = `${coord.lat.toFixed(2)},${coord.lng.toFixed(2)}`;
      (groups[key] = groups[key] || { lat: coord.lat, lng: coord.lng, dates: [] }).dates.push(date);
    }

    // 캐시(2시간) 즉시 표시 — 재접속/재렌더 시 바로 보이게 하고, 아래에서 최신값으로 갱신.
    // 읽기전용(rt) 모드에선 TRIP_CODE가 비어 있으니 토큰을 식별자로 써서 트립별 캐시를 분리한다.
    const cacheKey = `tf_wx_${TRIP_CODE || READ_TOKEN}_${dayDate(1)}_${dayDate(days)}`;
    try {
      const cached = JSON.parse(localStorage.getItem(cacheKey) || "null");
      if (cached && cached.data && Date.now() - cached.t < 2 * 3600 * 1000) {
        A.weatherByDate = cached.data;
        renderCurrentScreen();
      }
    } catch (_) {}

    // 그룹 병렬 조회(속도 개선). 국내(위33~39,경124~132)면 기상청, 못 채운 날짜/해외는 Open-Meteo.
    const partials = await Promise.all(Object.values(groups).map(async (g) => {
      const dates = g.dates.sort();
      const out = {};
      const domestic = g.lat >= 33 && g.lat <= 39 && g.lng >= 124 && g.lng <= 132;
      if (domestic) {
        try {
          const { daily } = await apiFetch(`/api/weather/kma?lat=${g.lat}&lng=${g.lng}&start=${dates[0]}&end=${dates[dates.length - 1]}`);
          dates.forEach((date) => { if (daily && daily[date]) out[date] = { ...daily[date], src: "kma" }; });
        } catch (_) { /* 기상청 실패 시 Open-Meteo로 */ }
      }
      const missing = dates.filter((date) => !out[date]);
      if (missing.length) {
        const w = await fetchWeatherRange(g.lat, g.lng, missing[0], missing[missing.length - 1]);
        missing.forEach((date) => { if (w[date]) out[date] = { ...w[date], src: "om" }; });
      }
      // 예보 범위(16일) 밖 날짜는 평년값(최근 4년 같은 날 평균)으로 채운다. 출발이 가까워지면 예보로 바뀐다.
      const farFuture = dates.filter((date) => !out[date] && date > todayIso());
      if (farFuture.length) {
        const c = await fetchClimateNormals(g.lat, g.lng, farFuture);
        farFuture.forEach((date) => { if (c[date]) out[date] = c[date]; });
      }
      return out;
    }));
    // 날씨 서비스가 일시적으로 실패한 날짜는 이전에 받아 둔 값을 그대로 둔다(빈 값으로 덮어 화면·캐시가 지워지지 않게).
    const result = Object.assign({}, A.weatherByDate || {}, ...partials);
    A.weatherByDate = result;
    try { localStorage.setItem(cacheKey, JSON.stringify({ t: Date.now(), data: result })); } catch (_) {}
    renderCurrentScreen();
  } catch (_) { /* 날씨는 부가 기능이라 실패해도 무시 */ }
}

// 일별 날씨 박스 토글 → 시간별 패널 펼침/접힘
function toggleHourly() {
  A.weatherExpanded = !A.weatherExpanded;
  const caret = document.querySelector("#wxToggle .wx-caret");
  if (caret) caret.textContent = A.weatherExpanded ? "▲" : "▼";
  renderHourlyPanel();
}

// 시간별 날씨. 국내 가까운 날(기상청 단기예보 0~+3일)은 기상청, 그 외/해외는 Open-Meteo.
// 특정 날짜·좌표를 lazy 로드+캐시. 반환: { src:"kma"|"om", hours:[{hour,temp,code,pop}] }
async function fetchHourly(lat, lng, date) {
  const key = `${date}_${lat.toFixed(2)}_${lng.toFixed(2)}`;
  if (A.hourlyCache[key]) return A.hourlyCache[key];

  const domestic = lat >= 33 && lat <= 39 && lng >= 124 && lng <= 132;
  let hours = [];
  let src = "om";
  if (domestic) {
    try {
      const { hourly } = await apiFetch(`/api/weather/kma-hourly?lat=${lat}&lng=${lng}&date=${date}`);
      if (hourly && hourly.length) { hours = hourly; src = "kma"; }
    } catch (_) { /* 기상청 실패 시 Open-Meteo로 */ }
  }
  if (!hours.length) {
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lng}` +
      `&hourly=temperature_2m,weather_code,precipitation_probability&timezone=auto&start_date=${date}&end_date=${date}`;
    const res = await fetch(url);
    const h = (await res.json()).hourly;
    hours = (h && h.time ? h.time : []).map((t, i) => ({
      hour: parseInt(t.slice(11, 13), 10),
      temp: h.temperature_2m[i],
      code: h.weather_code[i],
      pop: h.precipitation_probability ? h.precipitation_probability[i] : null
    }));
    src = "om";
  }
  const result = { src, hours };
  A.hourlyCache[key] = result;
  return result;
}

// 지도 박스 안쪽 하단에 시간별 날씨 스트립을 그린다(박스를 벗어나지 않음).
async function renderHourlyPanel() {
  const box = el("editMapBox");
  if (!box) return;
  const existing = el("wxHourly");
  if (existing) existing.remove();
  if (!A.weatherExpanded) return;

  const date = dayDate(A.activeDay);
  const di = A.tripState.items.find((i) => i.day_index === A.activeDay && i.lat != null && i.lng != null)
    || A.tripState.items.find((i) => i.lat != null && i.lng != null);
  if (!di) return;

  const panel = document.createElement("div");
  panel.id = "wxHourly";
  panel.className = "wx-hourly pop-in";
  // 닫기(✕) 버튼은 본문(innerHTML) 교체와 무관하게 유지되도록 별도 요소로 둔다.
  const closeBtn = document.createElement("button");
  closeBtn.className = "wx-hourly-close";
  closeBtn.type = "button";
  closeBtn.setAttribute("aria-label", "시간별 예보 닫기");
  closeBtn.textContent = "✕";
  closeBtn.addEventListener("click", (e) => { e.stopPropagation(); toggleHourly(); });
  const body = document.createElement("div");
  body.className = "wx-hourly-body";
  body.innerHTML = '<div class="wx-hourly-msg">시간별 예보 불러오는 중…</div>';
  panel.appendChild(closeBtn);
  panel.appendChild(body);
  box.appendChild(panel);

  const wDay = A.weatherByDate && A.weatherByDate[date];
  if (wDay && wDay.src === "clim") {
    body.innerHTML = '<div class="wx-hourly-msg">지금은 평년값(최근 4년 평균)이에요. 시간별 예보는 16일 전부터 볼 수 있어요</div>';
    return;
  }
  let data = { src: "om", hours: [] };
  try { data = await fetchHourly(di.lat, di.lng, date); } catch (_) {}
  if (!A.weatherExpanded) { panel.remove(); return; } // 로딩 중 닫혔으면 취소
  if (!el("wxHourly")) return; // 화면 전환 등으로 사라졌으면 중단

  if (!data.hours.length) {
    body.innerHTML = '<div class="wx-hourly-msg">시간별 예보가 없어요</div>';
    return;
  }
  const srcLabel = data.src === "kma" ? "기상청" : "Open-Meteo";
  body.innerHTML = `
    <div class="wx-hourly-row">${data.hours.map((h) => `
      <div class="wx-hour">
        <div class="wx-h-time">${h.hour}시</div>
        <div class="wx-h-emoji">${weatherEmoji(h.code)}</div>
        <div class="wx-h-temp">${Math.round(h.temp)}°</div>
        <div class="wx-h-pop">${h.pop != null ? h.pop + "%" : ""}</div>
      </div>`).join("")}</div>
    <div class="wx-hourly-src">${srcLabel} 시간별</div>`;
}

async function refreshState() {
  A.tripState = await apiFetch(STATE_PATH);
  applyQueue(A.tripState);
  _lastSig = stateSignature(A.tripState);
  saveTicketsForOffline();
  resetPollBackoff(); // 방금 내가 편집했으니 한동안 자주 확인해 동행자 반응을 빨리 반영
}

// ---------------- 실시간 동기화(스마트 폴링) ----------------
// 동행자가 편집하면 새로고침 없이 반영되도록 화면이 떠 있을 때 주기적으로 최신 상태를 받아온다.
// 편집 중(시트 열림/드래그)이거나 변경이 없으면 화면을 건드리지 않는다.
//
// idle 백오프: 타이머는 항상 5초마다 고정으로 '틱'하되(타이머를 재조정하지 않아 동시성 버그가 없다),
// 변경이 계속 없으면 건너뛰는 틱 수(_pollSkip)를 늘려 실제 조회 간격을 5s→최대 30s로 벌린다.
// 변경 감지·탭 복귀·로컬 편집이 있으면 즉시 매 틱(5s)으로 복귀한다. 이렇게 하면 아무도 안 만지는
// 화면이 계속 열려 있을 때의 백그라운드 네트워크/배터리 부담이 크게 준다(체감 반응성은 유지).
const POLL_TICK_MS = 5000;
const POLL_MAX_BACKOFF = 5; // 최대 5틱 건너뜀 → 최대 (1+5)*5s = 30s 간격
let _pollTimer = null;
let _lastSig = "";
let _pollSkip = 0;     // 이번 틱을 포함해 앞으로 건너뛸 틱 수
let _pollBackoff = 0;  // 연속 '무변경' 횟수(다음 스킵 길이)
function stateSignature(s) {
  if (!s) return "";
  try {
    return JSON.stringify({
      t: s.trip,
      p: (s.participants || []).map((x) => [x.id, x.name, x.color]),
      i: (s.items || []).map((x) => [x.id, x.day_index, x.sort_order, x.place_name, x.category, x.start_time, x.duration_minutes, x.notes, x.status, x.rating,
        x.address, x.lat, x.lng, x.is_ai, x.to_place_name, x.to_lat, x.to_lng, x.arrive_time, JSON.stringify(x.stops || null), x.guide || null, (x.checkins || []).length, x.booking_status, x.booking_info, x.hours ? x.hours.at : null, (x.tickets || []).map((t) => t.id).join()]),
      e: (s.expenses || []).map((x) => [x.id, x.title, x.amount, x.category, x.spent_on]),
      c: (s.candidates || []).map((x) => [x.id, x.place_name, x.category, x.notes, x.lat, x.lng]),
      k: (s.checklist || []).map((x) => [x.id, x.section, x.title, x.note, x.done, x.done_by])
    });
  } catch (_) { return ""; }
}
function resetPollBackoff() {
  _pollSkip = 0; _pollBackoff = 0; // 다음 틱부터 다시 매번 조회
}
function startPolling() {
  stopPolling();
  _lastSig = stateSignature(A.tripState);
  resetPollBackoff();
  _pollTimer = setInterval(pollTick, POLL_TICK_MS);
  document.addEventListener("visibilitychange", onVisibility);
}
function stopPolling() {
  if (_pollTimer) { clearInterval(_pollTimer); _pollTimer = null; }
}
function onVisibility() {
  if (!document.hidden) { resetPollBackoff(); pollOnce(); } // 돌아오면 즉시 동기화 + 자주 확인 복귀
}
function pollTick() {
  if (_pollSkip > 0) { _pollSkip--; return; } // 백오프 중인 틱은 조회 없이 건너뜀
  pollOnce();
}
async function pollOnce() {
  if (document.hidden) return;
  if (el("sheetRoot").innerHTML.trim() !== "") return;      // 시트(폼)가 열려 있으면 건드리지 않음
  if (document.querySelector(".item-card.dragging")) return; // 드래그 중이면 건드리지 않음
  try {
    if (loadQueue().length) await flushQueue();
    const fresh = await apiFetch(STATE_PATH);
    applyQueue(fresh);
    const sig = stateSignature(fresh);
    if (sig !== _lastSig) {
      _lastSig = sig;
      A.tripState = fresh; // activeDay 등 내 화면 상태는 유지, 데이터만 교체
      resetPollBackoff();  // 변경이 있었으니 한동안 다시 자주 확인
      renderHeader();
      renderCurrentScreen();
    } else {
      _pollBackoff = Math.min(_pollBackoff + 1, POLL_MAX_BACKOFF);
      _pollSkip = _pollBackoff; // 다음 조회까지 이만큼의 틱을 건너뜀
    }
    saveTicketsForOffline(); // 다른 사람이 올린 티켓, 전에 받다 실패한 티켓도 여기서 받아 둔다
  } catch (_) { /* 일시적 네트워크 오류는 무시하고 다음 주기에 재시도 */ }
}

// ---------------- 헤더 ----------------
function renderHeader() {
  const t = A.tripState.trip;
  const range = fmtRange(t.start_date, t.end_date);
  el("tripTitle").textContent = t.name;
  const pending = READ_ONLY ? 0 : loadQueue().length;
  el("tripSub").textContent = `${range.label} · ${pending ? `⏳ 전송 대기 ${pending}건` : "함께 편집 중"}`;
  const stack = el("memberStack");
  stack.innerHTML = A.tripState.participants
    .map((p) => `<span class="avatar" style="background:${p.color}">${initials(p.name)}</span>`)
    .join("");
}

// ---------------- 화면 전환 ----------------
function bindTabBar() {
  document.querySelectorAll(".tab-bar button").forEach((btn) => {
    btn.addEventListener("click", () => showScreen(btn.dataset.screen));
  });
}
function showScreen(screen) {
  if (A.screen === "map" && screen !== "map") closeMiniCard(); // 지도를 떠날 땐 열어둔 장소 카드도 닫는다
  // 후보 시트는 일정 화면의 지도에 후보 핀을 겹쳐 보여주는 것이라, 다른 화면으로 가면 시트와 핀을
  // 함께 정리한다(안 그러면 후보 핀이 다른 화면 지도에 그대로 남는다).
  if (A.screen === "edit" && screen !== "edit" && A.candidateMarkers.length) closeSheet();
  A.screen = screen;
  el("screenEdit").style.display = screen === "edit" ? "flex" : "none";
  el("screenMap").style.display = screen === "map" ? "flex" : "none";
  el("screenToday").style.display = screen === "today" ? "flex" : "none";
  el("screenPrep").style.display = screen === "prep" ? "flex" : "none";
  el("screenBudget").style.display = screen === "budget" ? "flex" : "none";
  el("screenRetro").style.display = screen === "retro" ? "flex" : "none";
  document.querySelectorAll(".tab-bar button").forEach((btn) => {
    const active = btn.dataset.screen === screen;
    btn.classList.toggle("active", active);
    btn.querySelector(".dot").style.background = active ? dayColor(A.activeDay).base : "transparent";
  });
  renderCurrentScreen();
}
function renderCurrentScreen() {
  if (!A.tripState) return;
  if (A.screen === "edit") renderEditScreen();
  else if (A.screen === "map") renderMapScreen();
  else if (A.screen === "today") renderTodayScreen();
  else if (A.screen === "prep") renderPrepScreen();
  else if (A.screen === "budget") renderBudgetScreen();
  else if (A.screen === "retro") renderRetroScreen();
}

// ---------------- 지도 공용 ----------------
function ensureMapCanvas() {
  if (A.map) return A.map;
  const div = document.createElement("div");
  div.id = "gmapCanvas";
  div.style.position = "absolute";
  div.style.inset = "0";
  div.style.width = "100%";
  div.style.height = "100%";
  A.map = new google.maps.Map(div, {
    center: { lat: 33.4, lng: 126.5 },
    zoom: 10,
    disableDefaultUI: true,
    zoomControl: true
  });
  A.mapDiv = div;
  return A.map;
}
function attachMapTo(container) {
  if (!mapsReady()) return;
  ensureMapCanvas();
  container.appendChild(A.mapDiv);
  google.maps.event.trigger(A.map, "resize");
}
// 지도 위 오버레이(핀/경로)를 전부 걷어낸다. 세대 번호를 올려서, 아직 응답을 기다리는 중이던
// Directions 요청이 나중에 돌아와도 이미 지워진 화면에 덧그리지 않게 한다.
function clearMapOverlays() {
  A.mapGen++;
  A.mapMarkers.forEach((m) => m.setMap(null));
  A.mapMarkers = [];
  A.mapMarkerById.clear();
  clearFocusLines();
  A.routeLegs.clear();
  A.mapRenderers.forEach((r) => r.setMap(null));
  A.mapRenderers = [];
}
// 비행기 인포그래픽(벡터 path). ✈ 유니코드 글자는 iOS 등에서 컬러 이모지로 표시돼
// 톤이 튀므로, 숙소 ⌂처럼 단색 벡터 도형으로 직접 그린다. 중심(13,13) 기준 약 18px로 배치.
const PLANE_PATH = 'M22 16v-2l-8-5V3.5c0-.83-.67-1.5-1.5-1.5S11 2.67 11 3.5V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L14 19v-5.5l8 2.5z';
function pinIconUrl({ color, text, shape, icon, iconColor }) {
  let shapeSvg;
  let fg = "#fff";
  if (shape === "stay") {
    shapeSvg = `<rect x="2" y="2" width="22" height="22" rx="8" fill="#fff" stroke="${color}" stroke-width="2.5"/>`;
    fg = "#4B4637";
  } else if (shape === "added") {
    shapeSvg = `<rect x="5" y="5" width="16" height="16" rx="4" fill="${color}" stroke="#fff" stroke-width="2" transform="rotate(45 13 13)"/>`;
  } else if (shape === "arrival") {
    shapeSvg = `<rect x="1.5" y="1.5" width="23" height="23" rx="5" fill="${color}" stroke="#fff" stroke-width="2"/>`;
  } else if (shape === "planned") {
    shapeSvg = `<circle cx="13" cy="13" r="10.5" fill="#fff" stroke="${color}" stroke-width="2.5"/>`;
    fg = color;
  } else {
    shapeSvg = `<circle cx="13" cy="13" r="13" fill="${color}"/>`;
  }
  const inner = icon === "plane"
    ? `<path transform="translate(3.64 3.64) scale(0.78)" fill="${iconColor || fg}" d="${PLANE_PATH}"/>`
    : `<text x="13" y="17" text-anchor="middle" font-family="Arial,sans-serif" font-size="10.5" font-weight="800" fill="${fg}">${text}</text>`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="30" height="30" viewBox="0 0 26 26">${shapeSvg}${inner}</svg>`;
  return "data:image/svg+xml;charset=UTF-8," + encodeURIComponent(svg);
}
// 숙소는 일차 색과 상관없이 어두운 단색 + 흰 집 도형으로 그려 번호 핀 사이에서 바로 찾게 한다.
const STAY_PIN_COLOR = "#4B4637";
const HOME_PATH = "M10 20v-6h4v6h5v-8h3L12 3 2 12h3v8z";
const STAY_PIN_SIZE = 30;
function stayPinUrl() {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40" viewBox="0 0 40 40"><rect x="2" y="2" width="36" height="36" rx="11" fill="${STAY_PIN_COLOR}" stroke="#fff" stroke-width="3"/><path transform="translate(8 7.5) scale(1)" fill="#fff" d="${HOME_PATH}"/></svg>`;
  return "data:image/svg+xml;charset=UTF-8," + encodeURIComponent(svg);
}
function iconForItem(item, orderNum) {
  const color = dayColor(item.day_index).base;
  if (item.category === "stay") return stayPinUrl();
  if (item._arrivalOf) return pinIconUrl({ color: item.status === "skipped" ? "#CFCBC2" : color, text: String(orderNum), shape: "arrival" });
  if (item._stopOf) return stopPinIcon(item, orderNum).url;
  if (item.category === "move") return pinIconUrl({ color: "#B7B1A2", shape: "stay", icon: "plane", iconColor: "#4B4637" });
  if (item.is_added) return pinIconUrl({ color, text: "✦", shape: "added" });
  if (item.status === "visited") return pinIconUrl({ color, text: "✓", shape: "visited" });
  if (item.status === "skipped") return pinIconUrl({ color: "#CFCBC2", text: String(orderNum), shape: "visited" });
  return pinIconUrl({ color, text: String(orderNum), shape: "planned" });
}
// 이동 일정에 도착지(to_lat/to_lng)가 있으면 지도에선 출발·도착 두 지점으로 펼친다. 도착 지점은
// 원래 일정을 복사한 가짜 항목(id에 ':to', _arrivalOf=원래 id)이라 핀·경로·포커스가 그대로 다룰 수 있다.
const ARRIVAL_SUFFIX = ":to";
function hasArrival(item) {
  return item.to_lat != null && item.to_lng != null;
}
function arrivalPoint(item) {
  return {
    ...item, id: item.id + ARRIVAL_SUFFIX, _arrivalOf: item.id, _rail: isRailItem(item), _bus: isBusItem(item),
    place_name: item.to_place_name, address: item.to_address, lat: item.to_lat, lng: item.to_lng,
    start_time: item.arrive_time, duration_minutes: null
  };
}
// 투어처럼 한 일정 안에서 여러 곳을 들르는 경우(stops: [{name, address, lat, lng}]) 코스 지점을
// 가짜 항목(id에 ':s1', _stopOf=원래 id, _stopNo=1..)으로 펼쳐 작은 "2-1" 핀과 도보 경로로 그린다.
const STOP_SUFFIX = ":s";
function itemStops(item) {
  return Array.isArray(item.stops) ? item.stops.filter((st) => st && st.name) : [];
}
function stopPoints(item) {
  return itemStops(item).map((st, k) => ({
    ...item, id: item.id + STOP_SUFFIX + (k + 1), _stopOf: item.id, _stopNo: k + 1,
    place_name: st.name, address: st.address || null, lat: st.lat ?? null, lng: st.lng ?? null,
    start_time: null, duration_minutes: null, stops: null,
    to_place_name: null, to_address: null, to_lat: null, to_lng: null, arrive_time: null
  }));
}
function expandArrivals(items) {
  return items.flatMap((i) => [i, ...stopPoints(i), ...(hasArrival(i) ? [arrivalPoint(i)] : [])]);
}
function parentIdOf(item) {
  return item._arrivalOf || item._stopOf || item.id;
}
function pinLabel(item, orderNum) {
  return item._stopOf ? `${orderNum}-${item._stopNo}` : String(orderNum);
}
// 코스 지점 핀: 본 일정 핀보다 작은 알약 모양, 흰 바탕에 그날 색 글자.
function stopPinIcon(item, orderNum, focused) {
  const color = item.status === "skipped" ? "#CFCBC2" : dayColor(item.day_index).base;
  const text = pinLabel(item, orderNum);
  const w = 12 + text.length * 6.2, h = 20;
  const svg = focused
    ? `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect x="1" y="1" width="${w - 2}" height="${h - 2}" rx="9" fill="${color}" stroke="#fff" stroke-width="2"/><text x="${w / 2}" y="13.8" text-anchor="middle" font-family="Arial,sans-serif" font-size="9.5" font-weight="800" fill="#fff">${text}</text></svg>`
    : `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect x="1" y="1" width="${w - 2}" height="${h - 2}" rx="9" fill="#fff" stroke="${color}" stroke-width="2"/><text x="${w / 2}" y="13.8" text-anchor="middle" font-family="Arial,sans-serif" font-size="9.5" font-weight="800" fill="${color}">${text}</text></svg>`;
  const k = focused ? 1.6 : 1;
  return { url: "data:image/svg+xml;charset=UTF-8," + encodeURIComponent(svg), w: w * k, h: h * k };
}
function baseItemOf(item) {
  const pid = item._arrivalOf || item._stopOf;
  return pid ? A.tripState.items.find((i) => i.id === pid) || item : item;
}
function withoutFarFlights(items) {
  const far = farFlightIds(items);
  return far.size ? items.filter((i) => !far.has(i.id)) : items;
}
// 비행기로 멀리 떠나는 날(출국일 인천→마드리드 등)엔 출발 공항이 그날 동선과 수백 km 떨어져 있어
// 지도가 대륙 단위로 줌아웃되고 공항→공항 직선이 그어져 도착 후 동선이 안 보였다. 그날 다른 장소들과
// 300km 넘게 떨어진 항공편(move) 항목은 지도(핀·경로·화면 범위)에서만 뺀다. 일정 카드는 그대로 둔다.
const FAR_FLIGHT_KM = 300;
function farFlightIds(items) {
  const pts = items.filter((i) => i.lat != null && i.lng != null);
  const far = new Set();
  for (const f of pts) {
    if (f.category !== "move") continue;
    const others = pts.filter((o) => o !== f && o.category !== "move");
    if (others.length && others.every((o) => haversineKm(f, o) > FAR_FLIGHT_KM)) far.add(f.id);
  }
  return far;
}

function placeMarkers(items, opts = {}) {
  const bounds = new google.maps.LatLngBounds();
  let any = false;
  const hide = farFlightIds(items);
  const nums = new Map(items.map((it, idx) => [it.id, idx + 1]));
  expandArrivals(items).forEach((item) => {
    const orderNum = nums.get(parentIdOf(item));
    if (item.lat == null || item.lng == null || hide.has(item.id)) return;
    any = true;
    const pos = { lat: item.lat, lng: item.lng };
    bounds.extend(pos);
    const isStay = item.category === "stay";
    const size = isStay ? STAY_PIN_SIZE : 30;
    const stopIcon = item._stopOf ? stopPinIcon(item, orderNum) : null;
    const baseZ = isStay ? google.maps.Marker.MAX_ZINDEX : undefined; // 다른 핀에 가려지지 않게 위로 올린다
    const marker = new google.maps.Marker({
      position: pos,
      map: A.map,
      title: item._arrivalOf ? `${orderNum}번 도착 · ${item.place_name}` : item._stopOf ? `${pinLabel(item, orderNum)} 코스 · ${item.place_name}` : item.place_name,
      icon: stopIcon
        ? { url: stopIcon.url, scaledSize: new google.maps.Size(stopIcon.w, stopIcon.h), anchor: new google.maps.Point(stopIcon.w / 2, stopIcon.h / 2) }
        : { url: iconForItem(item, orderNum), scaledSize: new google.maps.Size(size, size), anchor: new google.maps.Point(size / 2, size / 2) },
      opacity: opts.opacity || 1,
      zIndex: baseZ
    });
    if (opts.onClick) marker.addListener("click", () => opts.onClick(item));
    A.mapMarkers.push(marker);
    A.mapMarkerById.set(item.id, { marker, item, orderNum, baseIcon: marker.getIcon(), baseZ, hidden: false });
  });
  if (opts.groupSamePlace) groupSamePlaceMarkers();
  return { bounds, any };
}

// 숙소처럼 같은 위치의 일정은 핀이 완전히 겹쳐 아래 번호가 보이지 않는다. 핀 하나에 "1·10"처럼 묶어 보여 준다.
function groupSamePlaceMarkers() {
  const groups = new Map();
  A.mapMarkerById.forEach((entry) => {
    const key = entry.item.lat.toFixed(4) + "," + entry.item.lng.toFixed(4);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  });
  groups.forEach((entries) => {
    if (entries.length < 2) return;
    const nums = entries.map((e) => pinLabel(e.item, e.orderNum));
    const text = nums.slice(0, 2).join("·") + (nums.length > 2 ? "+" : "");
    // 숙소가 묶이면 번호만 남아 숙소 표시가 사라지므로, 집 도형을 함께 그린 어두운 핀으로 만든다.
    const hasStay = entries.some((e) => e.item.category === "stay");
    const width = hasStay ? 28 + text.length * 7 : 16 + text.length * 7;
    const height = 26;
    const color = dayColor(entries[0].item.day_index).base;
    const svg = hasStay
      ? `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect x="1.25" y="1.25" width="${width - 2.5}" height="${height - 2.5}" rx="8" fill="${STAY_PIN_COLOR}" stroke="#fff" stroke-width="2.5"/><path transform="translate(6 5) scale(0.67)" fill="#fff" d="${HOME_PATH}"/><text x="24" y="17" font-family="Arial,sans-serif" font-size="10.5" font-weight="800" fill="#fff">${text}</text></svg>`
      : `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="26" viewBox="0 0 ${width} 26"><rect x="1.25" y="1.25" width="${width - 2.5}" height="23.5" rx="11.75" fill="#fff" stroke="${color}" stroke-width="2.5"/><text x="${width / 2}" y="17" text-anchor="middle" font-family="Arial,sans-serif" font-size="10.5" font-weight="800" fill="${color}">${text}</text></svg>`;
    const icon = {
      url: "data:image/svg+xml;charset=UTF-8," + encodeURIComponent(svg),
      scaledSize: new google.maps.Size(width, height),
      anchor: new google.maps.Point(width / 2, height / 2)
    };
    const baseZ = hasStay ? google.maps.Marker.MAX_ZINDEX : undefined;
    entries.forEach((entry, i) => {
      if (i === 0) { entry.baseIcon = icon; entry.baseZ = baseZ; entry.marker.setIcon(icon); entry.marker.setZIndex(baseZ); }
      else { entry.hidden = true; entry.groupHead = entries[0]; entry.marker.setVisible(false); }
    });
  });
}

// ---- 일정 목록 번호 ↔ 지도 핀 연결 ----
// 동선이 많은 날은 번호만으로 위치를 찾기 어렵고 같은 지점에 핀이 겹치기도 해서, 고른 핀을 크게 키워 맨 위로 올린다.
const FOCUS_ZOOM = 15;
function setMarkerLook(entry, focused) {
  const { marker, item, orderNum } = entry;
  if (focused && item._stopOf) {
    const ic = stopPinIcon(item, orderNum, true);
    marker.setIcon({ url: ic.url, scaledSize: new google.maps.Size(ic.w, ic.h), anchor: new google.maps.Point(ic.w / 2, ic.h / 2) });
    marker.setVisible(true);
    marker.setZIndex(google.maps.Marker.MAX_ZINDEX + 1);
    entry.groupHead?.marker.setVisible(false);
  } else if (focused) {
    const auto = item.category === "stay" || item.category === "move";
    const url = auto || item._arrivalOf ? iconForItem(item, orderNum) : pinIconUrl({ color: dayColor(item.day_index).base, text: String(orderNum), shape: "visited" });
    marker.setIcon({ url, scaledSize: new google.maps.Size(44, 44), anchor: new google.maps.Point(22, 22) });
    marker.setVisible(true);
    marker.setZIndex(google.maps.Marker.MAX_ZINDEX + 1);
    entry.groupHead?.marker.setVisible(false); // 묶음 핀이 고른 핀 뒤로 삐져나와 겹쳐 보이지 않게 잠시 숨긴다
  } else {
    marker.setIcon(entry.baseIcon);
    marker.setVisible(!entry.hidden);
    marker.setZIndex(entry.baseZ);
    entry.groupHead?.marker.setVisible(true);
  }
}
// 카드·핀 강조만 맞춘다. 지도 시점은 호출하는 쪽에서 정한다.
function applyItemFocus(id) {
  const prev = A.mapMarkerById.get(A.focusItemId);
  if (prev) setMarkerLook(prev, false);
  document.querySelectorAll(".item-card.item-focused").forEach((c) => c.classList.remove("item-focused"));
  A.focusItemId = id;
  const next = A.mapMarkerById.get(id);
  if (next) setMarkerLook(next, true);
  if (id) document.getElementById("card-" + (next ? parentIdOf(next.item) : id))?.classList.add("item-focused");
  const fitBtn = document.getElementById("mapFitBtn");
  if (fitBtn) fitBtn.hidden = !id;
  updateMapStepper();
  drawFocusLegs();
}
// 고른 지점으로 들어오는 구간(진한 회색)과 다음으로 나가는 구간(그날 색, 화살표)을 굵게 그린다.
function clearFocusLines() {
  A.focusLines.forEach((l) => l.setMap(null));
  A.focusLines = [];
}
function legKey(a, b) {
  return `${a.lat.toFixed(5)},${a.lng.toFixed(5)}|${b.lat.toFixed(5)},${b.lng.toFixed(5)}`;
}
function drawFocusLegs() {
  clearFocusLines();
  const entries = [...A.mapMarkerById.values()];
  const i = entries.findIndex((e) => e.item.id === A.focusItemId);
  if (i < 0) return;
  const pathBetween = (a, b) => A.routeLegs.get(legKey(a, b)) || [{ lat: a.lat, lng: a.lng }, { lat: b.lat, lng: b.lng }];
  const color = dayColor(entries[i].item.day_index).base;
  const addLine = (from, to, options) => {
    if (haversineKm(from, to) < 0.01) return;
    A.focusLines.push(new google.maps.Polyline({ path: pathBetween(from, to), map: A.map, zIndex: 50, ...options }));
  };
  if (i > 0) addLine(entries[i - 1].item, entries[i].item, { strokeColor: "#2B2B33", strokeOpacity: 0.65, strokeWeight: 6 });
  if (i < entries.length - 1) {
    addLine(entries[i].item, entries[i + 1].item, {
      strokeColor: color, strokeOpacity: 1, strokeWeight: 8,
      icons: [{ icon: { path: google.maps.SymbolPath.FORWARD_CLOSED_ARROW, scale: 2.4, fillColor: "#fff", fillOpacity: 1, strokeColor: "#fff" }, offset: "12%", repeat: "90px" }]
    });
  }
}
function updateMapStepper() {
  const box = document.getElementById("mapStepper");
  if (!box) return;
  const entries = [...A.mapMarkerById.values()];
  const i = entries.findIndex((e) => e.item.id === A.focusItemId);
  box.hidden = i < 0;
  if (i < 0) return;
  el("mapStepLabel").textContent = `${pinLabel(entries[i].item, entries[i].orderNum)}번${entries[i].item._arrivalOf ? " 도착" : entries[i].item._stopOf ? " 코스" : ""} · ${i + 1}/${entries.length}`;
  el("mapPrevBtn").disabled = i === 0;
  el("mapNextBtn").disabled = i === entries.length - 1;
}
function stepMapFocus(delta) {
  const entries = [...A.mapMarkerById.values()];
  const next = entries[entries.findIndex((e) => e.item.id === A.focusItemId) + delta];
  if (!next) return;
  focusAndPan(next.item);
  document.getElementById("card-" + parentIdOf(next.item))?.scrollIntoView({ block: "nearest", behavior: "smooth" });
}
function focusAndPan(item) {
  applyItemFocus(item.id);
  A.map.panTo({ lat: item.lat, lng: item.lng });
  if ((A.map.getZoom() || 0) < FOCUS_ZOOM) A.map.setZoom(FOCUS_ZOOM);
}
function fitToDayMarkers() {
  const bounds = new google.maps.LatLngBounds();
  A.mapMarkerById.forEach(({ item }) => bounds.extend({ lat: item.lat, lng: item.lng }));
  if (A.mapMarkerById.size) A.map.fitBounds(bounds, 40);
}
function clearItemFocus() {
  applyItemFocus(null);
  fitToDayMarkers();
}
function onItemNumberTap(item) {
  if (!mapsReady()) return;
  if (A.focusItemId === item.id) { clearItemFocus(); return; }
  if (item.lat == null || item.lng == null) { showToast("이 일정은 위치 정보가 없어요. ⋯ → 수정하기에서 장소를 골라주세요."); return; }
  if (!A.mapMarkerById.has(item.id)) { showToast("출발 공항은 동선과 멀리 떨어져 있어 지도에 표시하지 않아요."); return; }
  focusAndPan(item);
}
// Directions API는 한 요청이 담을 수 있는 지점 수에 한도가 있다(경유지 23 + 출발/도착 = 25지점).
// 일정이 많은 날은 이 한도를 넘겨 요청이 통째로 실패하고 하루 경로 전체가 직선으로 떨어졌다.
// 그래서 지점을 겹치게 잘라 여러 번 요청한 뒤 이어붙인다(겹치는 1지점이 구간을 매끄럽게 잇는다).
const ROUTE_MAX_POINTS = 25;
function chunkRoutePoints(pts) {
  if (pts.length <= ROUTE_MAX_POINTS) return [pts];
  const chunks = [];
  for (let i = 0; i < pts.length - 1; i += ROUTE_MAX_POINTS - 1) {
    chunks.push(pts.slice(i, i + ROUTE_MAX_POINTS));
  }
  return chunks;
}

// Directions 결과 캐시. 예전엔 일차를 전환하거나 지도 필터를 바꿀 때마다(이미 본 날이어도) 같은 경로를
// 매번 Directions API로 다시 받아, 경로선이 네트워크 왕복 뒤에야 그려지고 API 비용도 들었다. 좌표
// 시퀀스를 키로 결과를 캐시해 재방문은 즉시 그린다. 일정이 편집/재정렬되면 좌표가 바뀌어 키가 달라지므로
// 자동으로 캐시 미스가 나 stale 걱정이 없다(구간별 이동수단도 좌표로 정해지므로 키에 따로 넣지 않는다).
const _routeCache = new Map();
const ROUTE_CACHE_MAX = 60;
function routeCacheKey(pts) {
  return pts.map((p) => p.lat.toFixed(5) + "," + p.lng.toFixed(5) + (isRailItem(p) ? "r" : "") + (p._arrivalOf ? "a" : "") + (p._stopOf ? "s" : "") + (isBusItem(p) ? "b" : "")).join(";");
}

// 직선거리 1.5km(도보 약 20분) 미만 구간은 도보로 그린다. 예전엔 전부 DRIVING이라 그라나다 구시가지처럼
// 걸어 다니는 동선이 일방통행·순환도로를 따라 크게 돌아가게 그려졌다.
const WALK_MAX_KM = 1.5;
const RAIL_MIN_KM = 20;
// 버스·셔틀: 정해진 노선이라 구글 자동차 길찾기로 그리면 실제와 다른 길(골목 우회 등)이 나온다.
function isBusItem(item) {
  if (item._arrivalOf) return item._bus;
  return item.category === "transit" && /버스|셔틀|\bbus\b|alsa/i.test(item.place_name || "") && !/택시\/버스|또는 버스/.test(item.place_name || "");
}
function isRailItem(item) {
  if (item._arrivalOf) return item._rail;
  return item.category === "transit" && /renfe|\bave\b|avant|alvia|열차/i.test(item.place_name || "");
}
function legMode(a, b) {
  const km = haversineKm(a, b);
  // 출발 → 그 일정의 도착 지점: 열차면 점선 직선, 아니면(버스·차) 도로.
  if (b._arrivalOf && b._arrivalOf === a.id) {
    if (isRailItem(a) && km >= RAIL_MIN_KM) return "RAIL";
    if (isBusItem(a)) return "BUS"; // 버스는 승차 → 하차 정류장을 직선으로
    return km < WALK_MAX_KM ? "WALKING" : "DRIVING";
  }
  // 도착지가 따로 있는 일정 앞뒤 구간은 실제 지상 이동이라 열차로 추정하지 않는다.
  if (a._arrivalOf || hasArrival(b)) return km < WALK_MAX_KM ? "WALKING" : "DRIVING";
  // 열차는 도로로 그리면 실제와 다르므로 Directions 없이 긴 점선 직선으로 그린다.
  if (km >= RAIL_MIN_KM && (isRailItem(a) || isRailItem(b))) return "RAIL";
  return km < WALK_MAX_KM ? "WALKING" : "DRIVING";
}
// 연속 구간을 같은 이동수단끼리 묶는다: [{ mode, pts:[...] }]. 묶음 경계 지점은 양쪽에 다 들어가 선이 이어진다.
function splitRouteRuns(pts) {
  const runs = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const mode = legMode(pts[i], pts[i + 1]);
    const last = runs[runs.length - 1];
    if (last && last.mode === mode) last.pts.push(pts[i + 1]);
    else runs.push({ mode, pts: [pts[i], pts[i + 1]] });
  }
  return runs;
}

// 캐시됐거나 방금 받은 경로 묶음들을 지도에 그린다. 도보는 점선, 차는 실선. Directions가 실패한 묶음
// (한국은 구글 길찾기 미지원이라 항상 실패)은 result 없이 path만 있어 그 구간만 직선으로 그린다.
function renderRouteResults(segments, color, opts) {
  const opacity = opts.opacity || 0.95;
  const dotted = (weight) => ({
    strokeOpacity: 0,
    icons: [{ icon: { path: google.maps.SymbolPath.CIRCLE, scale: weight, fillColor: color, fillOpacity: opacity, strokeOpacity: 0 }, offset: "0", repeat: "9px" }]
  });
  segments.forEach((seg) => {
    const walking = seg.mode === "WALKING";
    rememberRouteLegs(seg);
    if (!seg.result) {
      const dashed = { strokeOpacity: 0, icons: [{ icon: { path: "M 0,-1 0,1", strokeOpacity: opacity, strokeColor: color, strokeWeight: 3.5, scale: 3 }, offset: "0", repeat: "16px" }] };
      const line = new google.maps.Polyline({
        path: seg.path, strokeColor: color, strokeWeight: 3, strokeOpacity: opacity * 0.9, map: A.map,
        ...(walking ? dotted(2) : seg.mode === "RAIL" ? dashed : seg.mode === "BUS" ? { strokeWeight: 6, strokeOpacity: opacity * 0.45 } : {})
      });
      A.mapRenderers.push(line);
      return;
    }
    const dr = new google.maps.DirectionsRenderer({
      map: A.map,
      suppressMarkers: true,
      preserveViewport: true,
      polylineOptions: walking
        ? { strokeColor: color, strokeWeight: 3.5, ...dotted(2.2) }
        : { strokeColor: color, strokeWeight: 3.5, strokeOpacity: opacity }
    });
    dr.setDirections(seg.result);
    A.mapRenderers.push(dr);
    if (opts.withLabels) {
      seg.result.routes[0].legs.forEach((leg) => {
        const mid = leg.steps[Math.floor(leg.steps.length / 2)]?.start_location || leg.start_location;
        const label = new google.maps.Marker({
          position: mid,
          map: A.map,
          icon: { url: "data:image/svg+xml;charset=UTF-8," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"></svg>"'), scaledSize: new google.maps.Size(1, 1) },
          label: { text: `${walking ? "도보" : "차"} ${leg.duration.text.replace(" ", "")}`, color: "#6E6754", fontSize: "10px", fontWeight: "700", className: "seg-label" }
        });
        A.mapMarkers.push(label);
      });
    }
  });
  drawFocusLegs();
}
function rememberRouteLegs(seg) {
  for (let i = 0; i < seg.path.length - 1; i++) {
    const a = seg.path[i], b = seg.path[i + 1];
    const leg = seg.result?.routes?.[0]?.legs?.[i];
    A.routeLegs.set(legKey(a, b), leg ? leg.steps.flatMap((st) => st.path) : [a, b]);
  }
}

async function drawRoute(items, color, opts = {}) {
  const pts = expandArrivals(items).filter((i) => i.lat != null && i.lng != null);
  if (pts.length < 2) return null;

  // 캐시 히트: 네트워크 없이 즉시 그린다(동기 실행이라 세대 경쟁 없음).
  const key = routeCacheKey(pts);
  const cached = _routeCache.get(key);
  if (cached) { renderRouteResults(cached, color, opts); return cached; }

  // 이 렌더의 세대를 기억해둔다. Directions 응답은 수백 ms 뒤에 오는데, 그 사이 사용자가 일차를
  // 바꾸면 clearMapOverlays가 세대를 올린다. 그때 그리면 이전 일차 경로가 새 화면에 남는다.
  const gen = A.mapGen;
  const ds = new google.maps.DirectionsService();
  const jobs = splitRouteRuns(pts).flatMap((run) => chunkRoutePoints(run.pts).map((chunk) => ({ mode: run.mode, chunk })));
  // 묶음마다 따로 요청하고, 실패한 묶음만 직선으로 대체한다(예전엔 하나만 실패해도 하루 전체가 직선).
  let anyFailed = false;
  const segments = await Promise.all(jobs.map(async ({ mode, chunk }) => {
    const path = chunk.map((p) => ({ lat: p.lat, lng: p.lng }));
    if (mode === "RAIL" || mode === "BUS") return { mode, result: null, path };
    try {
      const result = await ds.route({
        origin: path[0],
        destination: path[path.length - 1],
        waypoints: path.slice(1, -1).map((location) => ({ location, stopover: true })),
        travelMode: google.maps.TravelMode[mode]
      });
      return { mode, result, path };
    } catch (err) {
      anyFailed = true;
      return { mode, result: null, path };
    }
  }));
  if (anyFailed) console.warn("[drawRoute] 일부 구간 Directions 실패 → 그 구간은 직선으로 대체");
  // 결과는 화면과 무관하게 캐시해둔다(세대가 바뀌었어도 다음 방문에 재사용 가능). 단, 실패가 섞인 결과는
  // 일시적 오류일 수 있어 캐시하지 않는다(한국처럼 항상 실패하는 곳은 매번 다시 요청하지만 직선은 바로 그려진다).
  if (!anyFailed) {
    _routeCache.set(key, segments);
    if (_routeCache.size > ROUTE_CACHE_MAX) _routeCache.delete(_routeCache.keys().next().value);
  }
  if (gen !== A.mapGen) return null; // 기다리는 사이 화면이 바뀌었다 → 그리지 않고 버림
  renderRouteResults(segments, color, opts);
  return segments;
}

// ---------------- 일정 편집 화면 ----------------
setInterval(() => {
  if (A.screen === "today" && A.tripState && !el("sheetRoot").children.length) renderTodayScreen();
}, 60 * 1000);

function bindEditScreen() {
  el("goMapFullBtn").addEventListener("click", () => showScreen("map"));
  el("mapFitBtn").addEventListener("click", () => clearItemFocus());
  el("mapPrevBtn").addEventListener("click", () => stepMapFocus(-1));
  el("mapNextBtn").addEventListener("click", () => stepMapFocus(1));
  el("overviewBtn").addEventListener("click", openDayOverview);
  el("addItemBtn").addEventListener("click", () => openPlaceFormSheet({ mode: "add", dayIndex: A.activeDay }));
  el("aiEditBtn").addEventListener("click", openAiEditSheet);
  el("sortTimeBtn").addEventListener("click", sortDayByTime);
  el("candBtn").addEventListener("click", openCandidateSheet);
}

// 해당 일의 '일반' 일정만 시작 시간 순으로 정렬한다. 공항(move)·자동 숙소(stay: 밤 숙소/출발 숙소)는
// sort_order 고정값(-1000/-900/500/1000)을 그대로 두어 맨 앞/맨 뒤에 남는다. 정렬 대상엔 0..n-1을 부여.
async function sortDayByTime() {
  const normal = itemsForDay(A.activeDay).filter((i) => i.category !== "move" && i.category !== "stay");
  if (normal.length < 2) { showToast("정렬할 일정이 2개 이상 필요해요"); return; }
  const sorted = [...normal].sort((a, b) => {
    const ta = a.start_time || "99:99:99";
    const tb = b.start_time || "99:99:99";
    if (ta !== tb) return ta.localeCompare(tb);
    return a.sort_order - b.sort_order; // 같은 시간이면 기존 순서 유지
  });
  const ids = sorted.map((i) => i.id);
  const btn = el("sortTimeBtn");
  btn.disabled = true;
  try {
    await apiFetch(`/api/trips/${TRIP_CODE}/items/reorder`, { method: "PUT", body: JSON.stringify({ order: ids }) });
    await refreshState();
    renderEditScreen();
    showToast("시간순으로 정렬했어요");
  } catch (err) {
    showToast(err.message);
  } finally {
    const b = el("sortTimeBtn"); if (b) b.disabled = false;
  }
}
// #appBody 체인이 min-height(정해지지 않은 높이)로 늘어나는 flex 레이아웃이라, 자손에 height:%를
// 그대로 주면 브라우저가 0으로 계산해버린다(CSS 퍼센트 하이트 스펙 특성). 그래서 px로 직접 계산한다.
function applyMapBoxHeight() {
  const vh = window.innerHeight || 800;
  const h = Math.round((vh * A.mapPct) / 100);
  el("editMapBox").style.height = h + "px";
  // 스크롤해도 지도가 위에 고정되므로, 손잡이 위치와 카드 스크롤 기준을 지도 높이에 맞춘다(style.css).
  document.documentElement.style.setProperty("--edit-map-h", h + "px");
}

function bindResizeHandle() {
  const handle = el("resizeHandle");
  let startY = 0, startPct = A.mapPct, dragging = false;
  handle.addEventListener("pointerdown", (e) => {
    dragging = true; startY = e.clientY; startPct = A.mapPct;
    handle.setPointerCapture(e.pointerId);
  });
  handle.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    const dy = e.clientY - startY;
    const vh = window.innerHeight || 800;
    let pct = startPct + (dy / vh) * 100;
    pct = Math.max(24, Math.min(62, pct));
    A.mapPct = pct;
    applyMapBoxHeight();
    if (A.map) google.maps.event.trigger(A.map, "resize");
  });
  // pointerup만 듣던 시절엔 전화·알림 등으로 포인터가 취소되면(pointercancel) dragging이 true로 남아,
  // 이후 손가락이 핸들 위를 지나기만 해도 지도 높이가 멋대로 따라오는 상태가 됐다.
  const endDrag = () => { dragging = false; };
  handle.addEventListener("pointerup", endDrag);
  handle.addEventListener("pointercancel", endDrag);
}

// 목록을 내린 채 다른 날을 고르면 새 날의 목록이 첫 항목부터 보이게 한다. 지도와 Day 탭은 위에 고정돼 있다.
function showDayListFromTop() {
  const tabs = el("editDayTabs");
  const stuckBottom = tabs.getBoundingClientRect().bottom;
  const target = window.scrollY + tabs.nextElementSibling.getBoundingClientRect().top - stuckBottom;
  if (window.scrollY > target) window.scrollTo(0, target);
}

// ---- 티켓·바우처 ----
// 해외에서 데이터가 끊겨도 열 수 있게 받아 둔 파일을 Cache Storage에 보관한다(서비스 워커 캐시와 별개).
const TICKET_CACHE = "tf-tickets-v1";
function ticketPath(id) {
  return `/api/trips/${TRIP_CODE}/tickets/${id}/file`;
}
function ticketsHtml(item) {
  const list = item.tickets || [];
  if (!list.length || READ_ONLY) return "";
  return `<div class="item-tickets">${list.map((t) => `<button type="button" class="ticket-btn" data-ticket="${t.id}">📎 ${escapeHtml(t.file_name)}</button>`).join("")}</div>`;
}
function findTicket(id) {
  for (const item of A.tripState.items) {
    const t = (item.tickets || []).find((x) => x.id === id);
    if (t) return t;
  }
  return null;
}
async function fetchTicketResponse(id) {
  const url = window.API_BASE_URL + ticketPath(id);
  const cache = "caches" in window ? await caches.open(TICKET_CACHE) : null;
  const hit = cache && await cache.match(url);
  if (hit) return hit;
  const res = await fetch(url);
  if (!res.ok) throw new Error("파일을 불러오지 못했어요.");
  if (cache) await cache.put(url, res.clone());
  return res;
}
let _ticketSaveRunning = false;
async function saveTicketsForOffline() {
  if (READ_ONLY || _ticketSaveRunning || !A.tripState || !navigator.onLine) return;
  _ticketSaveRunning = true;
  try {
    for (const item of A.tripState.items) {
      for (const t of item.tickets || []) await fetchTicketResponse(t.id).catch(() => {});
    }
  } finally {
    _ticketSaveRunning = false;
  }
}
function onTicketButtonClick(e) {
  const btn = e.target.closest(".ticket-btn");
  if (!btn) return;
  e.stopPropagation();
  openTicket(btn.dataset.ticket);
}
async function openTicket(id) {
  const ticket = findTicket(id);
  if (!ticket) return;
  try {
    const blob = await (await fetchTicketResponse(id)).blob();
    const url = URL.createObjectURL(blob);
    const isPdf = ticket.mime === "application/pdf";
    const sheet = openSheet(`
      <div class="sheet-grab"></div>
      <div class="sheet-title">${escapeHtml(ticket.file_name)}</div>
      <div class="ticket-view"><div class="ticket-pages">${isPdf ? `<div class="ticket-status">불러오는 중…</div>` : `<img src="${url}" alt="${escapeHtml(ticket.file_name)}">`}</div></div>
      <div class="ticket-zoom">
        <button type="button" class="ticket-zoom-btn" data-zoom="out" aria-label="축소">−</button>
        <button type="button" class="ticket-zoom-btn" data-zoom="fit">화면에 맞춤</button>
        <button type="button" class="ticket-zoom-btn" data-zoom="in" aria-label="확대">+</button>
      </div>
      <a class="btn btn-outline ticket-open" href="${url}" target="_blank" rel="noopener" download="${escapeHtml(ticket.file_name)}">전체 화면으로 열기 · 저장</a>
    `, { className: "sheet-ticket" });
    bindTicketZoom(sheet);
    if (isPdf) renderPdfPages(blob, sheet.querySelector(".ticket-pages"), ticket.file_name);
  } catch (_) {
    showToast("파일을 불러오지 못했어요. 인터넷 연결을 확인해 주세요.");
  }
}

// 브라우저 기본 PDF 표시는 기기마다 크기·확대 동작이 달라, PDF.js로 직접 그려 이미지와 같은 방식으로 다룬다.
const PDFJS_DIR = new URL("vendor/pdfjs/", location.href).href;
let _pdfjsLoad = null;
function loadPdfjs() {
  if (!_pdfjsLoad) {
    _pdfjsLoad = import(`${PDFJS_DIR}pdf.min.mjs`).then((lib) => {
      lib.GlobalWorkerOptions.workerSrc = `${PDFJS_DIR}pdf.worker.min.mjs`;
      return lib;
    }).catch((err) => {
      _pdfjsLoad = null;
      throw err;
    });
  }
  return _pdfjsLoad;
}
const PDF_RENDER_MAX_WIDTH = 1800;
const PDF_RENDER_MANY_PAGES_WIDTH = 1200; // 쪽이 많으면 메모리 한도(특히 iOS)에 걸리지 않게 해상도를 낮춘다
async function renderPdfPages(blob, pages, fileName) {
  let pdf = null;
  try {
    const lib = await loadPdfjs();
    pdf = await lib.getDocument({
      data: await blob.arrayBuffer(),
      cMapUrl: `${PDFJS_DIR}cmaps/`,
      cMapPacked: true,
      standardFontDataUrl: `${PDFJS_DIR}standard_fonts/`,
      isEvalSupported: false
    }).promise;
    const limit = pdf.numPages > 8 ? PDF_RENDER_MANY_PAGES_WIDTH : PDF_RENDER_MAX_WIDTH;
    const targetWidth = Math.min(limit, pages.clientWidth * (window.devicePixelRatio || 1) * 2);
    pages.innerHTML = "";
    for (let n = 1; n <= pdf.numPages && pages.isConnected; n++) {
      const page = await pdf.getPage(n);
      const viewport = page.getViewport({ scale: targetWidth / page.getViewport({ scale: 1 }).width });
      const canvas = document.createElement("canvas");
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      canvas.setAttribute("role", "img");
      canvas.setAttribute("aria-label", `${fileName} ${n}쪽`);
      pages.appendChild(canvas);
      await page.render({ canvasContext: canvas.getContext("2d"), viewport }).promise;
      page.cleanup();
    }
  } catch (err) {
    console.warn("[ticket] PDF 표시 실패:", err);
    if (pages.isConnected) pages.innerHTML = `<div class="ticket-status">여기서 표시하지 못했어요. 아래 '전체 화면으로 열기'를 눌러 주세요.</div>`;
  } finally {
    if (pdf) pdf.destroy();
  }
}

const TICKET_ZOOM_MAX = 5;
const TICKET_ZOOM_STEP = 1.5;
const TICKET_DOUBLE_TAP_ZOOM = 2.5;
const DOUBLE_TAP_MS = 300;
function bindTicketZoom(sheet) {
  const view = sheet.querySelector(".ticket-view");
  const pages = sheet.querySelector(".ticket-pages");
  let zoom = 1;
  // (x, y) 지점이 손가락 아래에 그대로 남도록 스크롤을 함께 옮긴다.
  const zoomTo = (next, x = view.clientWidth / 2, y = view.clientHeight / 2) => {
    const fx = (view.scrollLeft + x) / pages.offsetWidth;
    const fy = (view.scrollTop + y) / pages.offsetHeight;
    zoom = Math.min(TICKET_ZOOM_MAX, Math.max(1, next));
    pages.style.width = zoom === 1 ? "" : `${view.clientWidth * zoom}px`;
    view.scrollLeft = fx * pages.offsetWidth - x;
    view.scrollTop = fy * pages.offsetHeight - y;
  };
  const pointIn = (clientX, clientY) => {
    const r = view.getBoundingClientRect();
    return { x: clientX - r.left, y: clientY - r.top };
  };

  let pinch = null;
  let lastTap = 0;
  let moved = false;
  const pinchOf = (touches) => {
    const [a, b] = touches;
    return {
      dist: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) || 1,
      ...pointIn((a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2)
    };
  };
  view.addEventListener("touchstart", (e) => {
    moved = e.touches.length > 1;
    if (e.touches.length === 2) pinch = { start: pinchOf(e.touches).dist, zoom };
  }, { passive: true });
  view.addEventListener("touchmove", (e) => {
    moved = true;
    if (e.touches.length !== 2 || !pinch) return;
    e.preventDefault();
    const now = pinchOf(e.touches);
    zoomTo(pinch.zoom * now.dist / pinch.start, now.x, now.y);
  }, { passive: false });
  view.addEventListener("touchend", (e) => {
    if (e.touches.length < 2) pinch = null;
    if (moved || e.touches.length) return;
    const time = e.timeStamp;
    if (time - lastTap < DOUBLE_TAP_MS) {
      e.preventDefault(); // 이어지는 클릭과 브라우저의 두 번 탭 동작을 막는다
      const t = e.changedTouches[0];
      const p = pointIn(t.clientX, t.clientY);
      zoomTo(zoom > 1 ? 1 : TICKET_DOUBLE_TAP_ZOOM, p.x, p.y);
      lastTap = 0;
    } else {
      lastTap = time;
    }
  }, { passive: false });
  view.addEventListener("dblclick", (e) => {
    const p = pointIn(e.clientX, e.clientY);
    zoomTo(zoom > 1 ? 1 : TICKET_DOUBLE_TAP_ZOOM, p.x, p.y);
  });
  sheet.querySelectorAll(".ticket-zoom-btn").forEach((b) => b.addEventListener("click", () => {
    const kind = b.dataset.zoom;
    zoomTo(kind === "fit" ? 1 : kind === "in" ? zoom * TICKET_ZOOM_STEP : zoom / TICKET_ZOOM_STEP);
  }));
}
function readFileBase64(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",")[1] || "");
    r.onerror = reject;
    r.readAsDataURL(file);
  });
}
async function uploadTicket(item, file, input) {
  if (!file) return;
  if (file.size > 10 * 1024 * 1024) { showToast("파일은 10MB까지 올릴 수 있어요."); input.value = ""; return; }
  const label = input.closest("label");
  if (label) label.firstChild.textContent = "올리는 중…";
  try {
    const data = await readFileBase64(file);
    await apiFetch(`/api/trips/${TRIP_CODE}/items/${item.id}/tickets`, { method: "POST", body: JSON.stringify({ file_name: file.name, mime: file.type, data }) });
    await refreshState();
    closeSheet();
    renderCurrentScreen();
    showToast("티켓을 올렸어요. 카드를 펼치면 열 수 있어요.");
  } catch (err) {
    showToast(err.message);
    if (label) label.firstChild.textContent = "📎 티켓·바우처 올리기 (PDF, 이미지)";
    input.value = "";
  }
}
async function deleteTicket(item, id) {
  if (!confirm("이 티켓 파일을 삭제할까요?")) return;
  try {
    await apiFetch(`/api/trips/${TRIP_CODE}/tickets/${id}`, { method: "DELETE" });
    if ("caches" in window) (await caches.open(TICKET_CACHE)).delete(window.API_BASE_URL + ticketPath(id));
    await refreshState();
    closeSheet();
    renderCurrentScreen();
    showToast("티켓을 삭제했어요.");
  } catch (err) {
    showToast(err.message);
  }
}

// ---- 목록 필터 ----
const LIST_FILTERS = [["all", "전체"], ["ours", "우리 일정"], ["ai", "AI 추천"], ["need", "예약 필요"]];
function matchesListFilter(item) {
  const auto = item.category === "stay" || item.category === "move";
  if (A.listFilter === "ours") return auto || !item.is_ai;
  if (A.listFilter === "ai") return !auto && !!item.is_ai;
  if (A.listFilter === "need") return item.booking_status === "needed";
  return true;
}
function renderListFilters() {
  const box = el("listFilters");
  box.innerHTML = "";
  LIST_FILTERS.forEach(([id, label]) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "list-filter" + (A.listFilter === id ? " active" : "");
    b.textContent = label;
    b.setAttribute("aria-pressed", String(A.listFilter === id));
    b.addEventListener("click", () => { A.listFilter = id; renderEditScreen(); });
    box.appendChild(b);
  });
}

// ---- 일정 충돌 ----
// 앞 일정이 끝나기 전에 다음 일정이 시작하면 겹친 분을 돌려준다. 투어 안의 입장처럼 앞 일정 안에 완전히
// 들어가는 항목은 의도한 일정이라 제외하고, 5분 미만은 여유 범위로 본다.
function hhmmToMin(t) {
  const [h, m] = String(t).split(":").map(Number);
  return h * 60 + m;
}
function findTimeConflicts(items) {
  const timed = items.filter((i) => i.start_time && i.category !== "stay");
  const out = new Map();
  for (let i = 1; i < timed.length; i++) {
    const prev = timed[i - 1], cur = timed[i];
    if (!prev.duration_minutes) continue;
    const prevEnd = hhmmToMin(prev.start_time) + prev.duration_minutes;
    const curStart = hhmmToMin(cur.start_time);
    const curEnd = curStart + (cur.duration_minutes || 0);
    const overlap = prevEnd - curStart;
    if (overlap >= 5 && !(cur.duration_minutes && curEnd <= prevEnd)) out.set(cur.id, overlap);
  }
  return out;
}

// ---- 전체 일정 한눈에 보기 ----
function openDayOverview() {
  const lastDay = daysCount();
  const rows = [];
  for (let d = 1; d <= lastDay; d++) {
    const dc = dayColor(d);
    const items = itemsForDay(d);
    const normal = items.filter((i) => i.category !== "stay" && i.category !== "move");
    const stay = items.find((i) => i.category === "stay" && i.sort_order > 0);
    const booked = normal.filter((i) => i.booking_status === "booked");
    const need = normal.filter((i) => i.booking_status === "needed").length;
    const conflicts = findTimeConflicts(items).size;
    const shortName = (n) => n.replace(/\s*\(.*$/, "");
    rows.push(`
      <button type="button" class="overview-day" data-day="${d}" style="--day-color:${dc.base}">
        <span class="overview-head"><b>Day ${d}</b> ${fmtDate(dayDate(d))}${dayLabel(d) ? ` · ${escapeHtml(dayLabel(d))}` : ""}</span>
        <span class="overview-line">🏨 ${stay ? escapeHtml(stay.place_name.split(" · ")[0]) : d === lastDay ? "귀국" : '<em>숙소 미정</em>'}</span>
        ${booked.length ? `<span class="overview-line">✅ ${booked.map((b) => escapeHtml(shortName(b.place_name))).join(" / ")}</span>` : ""}
        <span class="overview-meta">일정 ${normal.length}개${need ? ` · <em>예약 필요 ${need}</em>` : ""}${conflicts ? ` · <em>시간 겹침 ${conflicts}</em>` : ""}</span>
      </button>`);
  }
  const sheet = openSheet(`
    <div class="sheet-grab"></div>
    <div class="sheet-title">전체 일정</div>
    <div class="sheet-desc">날짜를 누르면 그날 일정으로 이동해요.</div>
    <div class="overview-list">${rows.join("")}</div>
  `);
  sheet.querySelectorAll(".overview-day").forEach((b) => b.addEventListener("click", () => {
    closeSheet();
    A.activeDay = Number(b.dataset.day);
    showScreen("edit");
    window.scrollTo(0, 0);
  }));
}

function renderEditScreen() {
  applyMapBoxHeight();
  attachMapTo(el("editMapBox"));

  const dc = dayColor(A.activeDay);
  const wEdit = A.weatherByDate && A.weatherByDate[dayDate(A.activeDay)];
  const sunEdit = A.sunByDate[dayDate(A.activeDay)];
  const lblEdit = dayLabel(A.activeDay);
  el("editMapLabel").innerHTML = `Day ${A.activeDay} · ${fmtDate(dayDate(A.activeDay))}` +
    (lblEdit ? ` · ${escapeHtml(lblEdit)}` : "") +
    (sunEdit ? ` · 🌇 ${sunEdit}` : "") +
    (wEdit ? ` · <span class="wx-toggle" id="wxToggle" role="button" tabindex="0">${weatherLabel(wEdit)}<span class="wx-caret">${A.weatherExpanded ? "▲" : "▼"}</span></span>` : "");
  el("editMapLabel").style.color = dc.base;
  if (wEdit) {
    el("wxToggle").addEventListener("click", (e) => { e.stopPropagation(); toggleHourly(); });
  }
  renderHourlyPanel();

  renderDayTabs(el("editDayTabs"), A.activeDay, (d) => { A.activeDay = d; renderEditScreen(); showDayListFromTop(); });

  const items = itemsForDay(A.activeDay);
  const list = el("itemList");
  list.innerHTML = "";
  renderListFilters();
  // 필터 중에는 일부 카드만 보이므로 순서 변경을 막는다(보이는 카드만 저장되면 순서가 꼬인다).
  list.classList.toggle("filtered", A.listFilter !== "all");
  if (items.length === 0) {
    list.innerHTML = '<div class="empty-state">아직 등록된 장소가 없어요.<br>아래 버튼으로 장소를 추가해보세요.</div>';
  } else {
    const conflicts = findTimeConflicts(items);
    const shown = items.map((item, idx) => ({ item, num: idx + 1 })).filter(({ item }) => matchesListFilter(item));
    shown.forEach(({ item, num }) => list.appendChild(renderItemCard(item, num, conflicts.get(item.id))));
    if (!shown.length) list.innerHTML = '<div class="empty-state">이 날에는 해당하는 일정이 없어요.</div>';
    ensureHoursForDay(A.activeDay);
  }

  clearMapOverlays();
  if (mapsReady()) {
    const { bounds, any } = placeMarkers(items, { groupSamePlace: true, onClick: (it) => {
      applyItemFocus(it.id);
      document.getElementById("card-" + parentIdOf(it))?.scrollIntoView({ block: "start", behavior: "smooth" });
    } });
    drawRoute(withoutFarFlights(items), dc.base, {});
    // 폴링 등으로 다시 그려져도 보던 지점을 유지하고, 다른 날로 넘어갔으면 강조를 푼다.
    const keepFocus = A.mapMarkerById.has(A.focusItemId) ? A.focusItemId : null;
    A.focusItemId = null;
    applyItemFocus(keepFocus);
    // 후보 시트가 열려 있으면 지도 뷰는 후보 핀 기준(showCandidateMarkers)이 잡는다.
    // 여기서 일정 기준으로 다시 맞추면 후보 핀이 시트 뒤로 밀려 안 보인다.
    if (any && !keepFocus && !A.candidateMarkers.length) A.map.fitBounds(bounds, 40);
  }
}

function renderDayTabs(container, activeDay, onPick) {
  // 탭을 새로 그려도 가로 스크롤 위치를 유지하고, 선택한 날이 잘려 보이면 탭 줄만 움직여 보여 준다.
  const prevLeft = container.scrollLeft;
  container.innerHTML = "";
  for (let d = 1; d <= daysCount(); d++) {
    const dc = dayColor(d);
    const btn = document.createElement("button");
    btn.className = "chip day-tab" + (d === activeDay ? " active" : "");
    btn.style.background = d === activeDay ? dc.base : "#fff";
    const label = dayLabel(d);
    const md = dayDate(d).slice(5).split("-").map(Number).join("/");
    // 13일 여행이면 탭이 길어 한 화면에 2개만 보였다. 선택한 날만 날짜까지 보이고 나머지는 짧게 줄인다.
    btn.innerHTML = d === activeDay
      ? `<span class="dot" style="background:#fff"></span>Day ${d} · ${md}${label ? ` <b class="day-tab-label">${escapeHtml(label)}</b>` : ""}`
      : `<span class="dot" style="background:${dc.base}"></span>Day ${d}${label ? ` <b class="day-tab-label short">${escapeHtml(label)}</b>` : ""}`;
    if (d === activeDay && !READ_ONLY) btn.title = "한 번 더 누르면 이 날의 이름(도시 등)을 정할 수 있어요";
    btn.addEventListener("click", () => (d === activeDay && !READ_ONLY ? openDayLabelSheet(d) : onPick(d)));
    container.appendChild(btn);
  }
  container.scrollLeft = prevLeft;
  const active = container.querySelector(".day-tab.active");
  if (active) {
    const box = container.getBoundingClientRect();
    const tab = active.getBoundingClientRect();
    if (tab.left < box.left + 14) container.scrollLeft += tab.left - box.left - 14;
    else if (tab.right > box.right - 14) container.scrollLeft += tab.right - box.right + 14;
  }
}

// 일정 카드의 출처 배지. 항공편/숙소(move/stay)는 설정에서 자동으로 채워지는 항목이라 배지가 없다.
function itemBadge(item) {
  if (item.is_added) return '<span class="badge badge-added">즉흥</span>';
  if (item.category === "stay" || item.category === "move") return "";
  if (item.is_ai) return '<span class="badge badge-ai">AI 추천</span>';
  // AI가 만든 게 아니면 사용자(우리)가 정하거나 직접 넣은 일정. 구분이 한눈에 보이도록 '우리 일정'으로 표시한다.
  return '<span class="badge badge-ours">우리 일정</span>';
}

// 교통 일정은 수단이 보이도록 아이콘을 구분한다.
// 상품으로 예약한 가이드 투어(시내투어·알함브라 투어 등)는 깃발 아이콘으로 일반 관광지와 구분한다.
function isGuidedTour(item) {
  return item.category === "tour" && item.booking_status === "booked" && /투어|가이드|\btour\b/i.test(item.place_name || "");
}
function itemEmoji(item) {
  const cat = CATEGORIES[item.category] || CATEGORIES.tour;
  if (isGuidedTour(item)) return "🚩";
  if (item.category !== "transit") return cat.emoji;
  const name = item.place_name || "";
  if (isRailItem(item)) return "🚆";
  if (isBusItem(item)) return "🚌";
  if (/드라이브|렌터카/.test(name)) return "🚗";
  if (/도보/.test(name)) return "🚶";
  return cat.emoji;
}

// 이동 일정의 시간: 도착 시간이 있으면 "19:00 → 21:39"로 보인다.
function timeRangeText(item) {
  const a = fmtTime(item.start_time), b = fmtTime(item.arrive_time);
  return a && b ? `${a} → ${b}` : a || (b ? `→ ${b}` : "");
}
function arrivalLineHtml(item) {
  if (!item.to_place_name) return "";
  const pin = hasArrival(item) ? "" : ' <span class="arr-nopin">위치 없음</span>';
  return `<div class="item-arrival">🏁 도착 · ${escapeHtml(item.to_place_name)}${item.arrive_time ? ` <b>${fmtTime(item.arrive_time)}</b>` : ""}${pin}</div>`;
}

// 투어 코스: "🗺 코스 · 2-1 세비야 대학교 → 2-2 …". 지점 이름을 누르면 지도에서 그 핀을 강조한다.
function stopsLineHtml(item, orderNum) {
  const stops = itemStops(item);
  if (!stops.length) return "";
  const parts = stops.map((st, k) => {
    const no = `${orderNum}-${k + 1}`;
    return st.lat != null
      ? `<button type="button" class="stop-chip" data-stop="${k + 1}"><b>${no}</b> ${escapeHtml(st.name)}</button>`
      : `<span class="stop-chip nopin"><b>${no}</b> ${escapeHtml(st.name)}</span>`;
  });
  return `<div class="item-stops">🗺 코스 · ${parts.join('<span class="stop-arrow">→</span>')}</div>`;
}
// 펼친 카드의 세부 일정: 지점별 예상 시각·소요 시간·설명.
function stopsDetailHtml(item, orderNum) {
  const stops = itemStops(item);
  if (!stops.length || !stops.some((st) => st.time || st.minutes || st.note || st.guide)) return "";
  const rows = stops.map((st, k) => {
    const meta = [st.time ? fmtTime(st.time) : "", st.minutes ? fmtDuration(st.minutes) : ""].filter(Boolean).join(" · ");
    return `<li><b class="stop-no">${orderNum}-${k + 1}</b><div><div class="stop-name">${escapeHtml(st.name)}${meta ? ` <span class="stop-meta">${meta}</span>` : ""}</div>${st.note ? `<div class="stop-note">${escapeHtml(st.note)}</div>` : ""}${guideListHtml(st.guide, "stop-guide")}</div></li>`;
  });
  return `<div class="item-stop-detail"><div class="stop-title">🗺 세부 일정</div><ol>${rows.join("")}</ol></div>`;
}
// 꿀Tip: 장소의 역사·문화적 가치·현장에서 찾아볼 것. guide 텍스트의 줄마다 한 항목.
function guideLines(text) {
  return String(text || "").split("\n").map((l) => l.replace(/^[-•·]\s*/, "").trim()).filter(Boolean);
}
function guideListHtml(text, cls) {
  const lines = guideLines(text);
  if (!lines.length) return "";
  return `<div class="${cls}"><span class="guide-tag">🍯 꿀Tip</span><ul>${lines.map((l) => `<li>${escapeHtml(l)}</li>`).join("")}</ul></div>`;
}
function hasAnyGuide(item) {
  return guideLines(item.guide).length > 0 || itemStops(item).some((st) => guideLines(st.guide).length);
}
function onStopTap(item, k) {
  if (!mapsReady()) return;
  const entry = A.mapMarkerById.get(item.id + STOP_SUFFIX + k);
  if (!entry) return;
  if (A.focusItemId === entry.item.id) { clearItemFocus(); return; }
  focusAndPan(entry.item);
}

function renderItemCard(item, orderNum, conflictMin) {
  const dc = dayColor(item.day_index);
  const cat = CATEGORIES[item.category] || CATEGORIES.tour;
  // 숙소(stay)·항공편(move)은 여행 설정이 sort_order를 고정값(-1000/-900/500/1000)으로 관리하는
  // '자동' 항목이라 사용자가 드래그로 순서를 바꾸면 안 된다(바꾸면 고정값이 일반값으로 덮여쓰여
  // 일반 항목과 sort_order가 겹치고, 서버 정렬이 불안정해져 순서가 깜빡인다).
  const autoManaged = item.category === "stay" || item.category === "move";
  const card = document.createElement("div");
  card.className = "item-card" + (autoManaged ? " no-drag" : "") + (item.id === A.focusItemId ? " item-focused" : "");
  card.style.setProperty("--day-color", dc.base);
  card.id = "card-" + item.id;
  card.dataset.id = item.id;
  const metaParts = [timeRangeText(item), fmtDuration(item.duration_minutes), isGuidedTour(item) ? "가이드 투어" : cat.label].filter(Boolean);
  const skipped = item.status === "skipped";
  const memoHtml = item.notes && item.notes.trim() ? `<div class="item-memo">📝 ${escapeHtml(item.notes.trim())}</div>` : "";
  const detailsHtml = guideListHtml(item.guide, "item-guide") + stopsDetailHtml(item, orderNum) + bookingInfoHtml(item) + ticketsHtml(item) + memoHtml;
  if (detailsHtml) card.classList.add("has-details");
  if (A.expandedItems.has(item.id)) card.classList.add("expanded");
  card.innerHTML = `
    <div class="handle">⠿</div>
    <div class="icon-tile" style="background:${dc.tint}">${itemEmoji(item)}</div>
    <div class="body">
      <div class="name-row">
        <span class="pname" style="${skipped ? "text-decoration:line-through;color:var(--text-placeholder)" : ""}">${escapeHtml(item.place_name)}</span>
        ${itemBadge(item)}
        ${item.status === "visited" ? '<span class="badge" style="background:' + dc.tint + ';color:' + dc.base + '">방문 완료 ✓</span>' : ""}
        ${item.lat == null && !autoManaged ? '<span class="badge badge-nopin" title="⋯ → 수정하기에서 검색 목록으로 골라주세요">📍 위치 없음</span>' : ""}
        ${bookingBadgeHtml(item)}
        ${hoursBadgeHtml(item)}
        ${conflictMin ? `<span class="badge badge-conflict">⏱ 앞 일정과 ${conflictMin}분 겹침</span>` : ""}
      </div>
      <div class="meta">${metaParts.join(" · ") || "시간 미정"}${hasAnyGuide(item) ? ' · <span class="guide-hint">🍯 꿀Tip</span>' : ""}${detailsHtml ? '<span class="more-caret" aria-hidden="true"></span>' : ""}</div>
      ${arrivalLineHtml(item)}
      ${stopsLineHtml(item, orderNum)}
      ${detailsHtml ? `<div class="item-details">${detailsHtml}</div>` : ""}
    </div>
    <button type="button" class="num" style="border-color:${dc.base};color:${dc.base}" aria-label="${orderNum}번 ${escapeHtml(item.place_name)} 지도에서 보기">${orderNum}</button>
    <button type="button" class="item-more-btn" aria-label="일정 더보기">⋯</button>
  `;
  card.querySelector(".item-more-btn").addEventListener("click", (e) => {
    e.stopPropagation();
    openItemActionSheet(item);
  });
  card.querySelector(".num").addEventListener("click", (e) => {
    e.stopPropagation();
    onItemNumberTap(item);
  });
  card.querySelectorAll(".stop-chip[data-stop]").forEach((b) => b.addEventListener("click", (e) => {
    e.stopPropagation();
    onStopTap(item, +b.dataset.stop);
  }));
  if (detailsHtml) {
    const body = card.querySelector(".body");
    body.setAttribute("role", "button");
    body.setAttribute("tabindex", "0");
    body.setAttribute("aria-expanded", String(card.classList.contains("expanded")));
    const toggle = (e) => {
      if (e.target.closest("a, button")) return;
      const open = card.classList.toggle("expanded");
      body.setAttribute("aria-expanded", String(open));
      if (open) A.expandedItems.add(item.id); else A.expandedItems.delete(item.id);
    };
    body.addEventListener("click", toggle);
    body.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggle(e); } });
  }
  if (!autoManaged) bindCardDrag(card);
  return card;
}

// 카드 순서 드래그. 예전엔 HTML5 draggable/dragover를 썼는데, 이건 모바일 사파리 등 터치 기기에서
// dragstart 자체가 안 일어나서(터치로는 네이티브 HTML5 DnD가 시작되지 않음) 아예 동작하지 않았다.
// 그래서 마우스/터치를 함께 다루는 Pointer Events로 직접 구현한다: 손잡이(⠿)를 잡으면 카드를 화면
// 좌표(position:fixed)로 띄워서 손가락/커서를 그대로 따라가게 하고, 원래 자리엔 자리표시자를 남겨
// 지나칠 때마다 순서를 바꾼다. 손을 떼면 최종 순서를 서버에 저장한다.
function bindCardDrag(card) {
  const handle = card.querySelector(".handle");
  const list = el("itemList");
  let placeholder = null;
  let grabOffsetY = 0;

  function onPointerMove(e) {
    if (!placeholder) return;
    card.style.top = `${e.clientY - grabOffsetY}px`;

    const siblings = Array.from(list.querySelectorAll(".item-card")).filter((c) => c !== card);
    let inserted = false;
    for (const sib of siblings) {
      const rect = sib.getBoundingClientRect();
      if (e.clientY < rect.top + rect.height / 2) {
        if (placeholder.nextSibling !== sib) list.insertBefore(placeholder, sib);
        inserted = true;
        break;
      }
    }
    if (!inserted && list.lastElementChild !== placeholder) list.appendChild(placeholder);
  }

  async function onPointerUp(e) {
    if (!placeholder) return;
    handle.releasePointerCapture(e.pointerId);
    handle.removeEventListener("pointermove", onPointerMove);
    handle.removeEventListener("pointerup", onPointerUp);
    handle.removeEventListener("pointercancel", onPointerUp);

    placeholder.replaceWith(card);
    placeholder = null;
    card.classList.remove("dragging");
    card.style.position = "";
    card.style.left = "";
    card.style.top = "";
    card.style.width = "";
    card.style.zIndex = "";

    // 숙소/항공편(자동 항목)은 고정 sort_order를 유지해야 하므로 재정렬 대상에서 제외한다.
    // (일반 항목만 0..n-1로 renumber → 자동 항목의 -1000/-900/500/1000 값이 보존된다.)
    const normalIds = new Set(
      A.tripState.items
        .filter((i) => i.day_index === A.activeDay && i.category !== "move" && i.category !== "stay")
        .map((i) => String(i.id))
    );
    const ids = Array.from(list.querySelectorAll(".item-card"))
      .map((c) => c.dataset.id)
      .filter((id) => normalIds.has(String(id)));
    try {
      await apiFetch(`/api/trips/${TRIP_CODE}/items/reorder`, { method: "PUT", body: JSON.stringify({ order: ids }) });
      await refreshState();
      renderEditScreen();
    } catch (err) { console.error(err); }
  }

  handle.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    const rect = card.getBoundingClientRect();
    grabOffsetY = e.clientY - rect.top;

    placeholder = document.createElement("div");
    placeholder.className = "item-card-placeholder";
    placeholder.style.height = `${rect.height}px`;
    card.parentNode.insertBefore(placeholder, card);

    card.classList.add("dragging");
    card.style.position = "fixed";
    card.style.left = `${rect.left}px`;
    card.style.top = `${rect.top}px`;
    card.style.width = `${rect.width}px`;
    card.style.zIndex = "50";

    handle.setPointerCapture(e.pointerId);
    handle.addEventListener("pointermove", onPointerMove);
    handle.addEventListener("pointerup", onPointerUp);
    handle.addEventListener("pointercancel", onPointerUp);
  });
}

// ---------------- 지도 전체화면 ----------------
function renderMapScreen() {
  attachMapTo(el("mapFullBox"));
  clearMapOverlays();
  closeMiniCard(); // 필터를 바꾸거나 화면에 다시 들어왔을 때 이전 장소 카드가 남지 않게

  const chips = el("mapFilterChips");
  chips.innerHTML = "";
  const allChip = document.createElement("button");
  allChip.className = "chip filter-chip" + (A.mapFilter === 0 ? " active" : "");
  allChip.textContent = "전체";
  allChip.addEventListener("click", () => { A.mapFilter = 0; renderMapScreen(); });
  chips.appendChild(allChip);
  for (let d = 1; d <= daysCount(); d++) {
    const dc = dayColor(d);
    const chip = document.createElement("button");
    chip.className = "chip filter-chip" + (A.mapFilter === d ? " active" : "");
    chip.innerHTML = `<span class="dot" style="background:${dc.base}"></span>Day ${d}`;
    chip.addEventListener("click", () => { A.mapFilter = d; renderMapScreen(); });
    chips.appendChild(chip);
  }

  if (!mapsReady()) return;
  const bounds = new google.maps.LatLngBounds();
  let any = false;

  const onClick = (item) => showMiniCard(baseItemOf(item));

  if (A.mapFilter === 0) {
    for (let d = 1; d <= daysCount(); d++) {
      const items = itemsForDay(d);
      const r = placeMarkers(items, { opacity: 0.85, onClick });
      if (r.any) { any = true; bounds.union ? bounds.union(r.bounds) : expandArrivals(withoutFarFlights(items)).forEach((i) => i.lat != null && bounds.extend({ lat: i.lat, lng: i.lng })); }
      drawRoute(withoutFarFlights(items), dayColor(d).base, { opacity: 0.8 });
    }
  } else {
    const items = itemsForDay(A.mapFilter);
    const r = placeMarkers(items, { onClick });
    any = r.any;
    expandArrivals(withoutFarFlights(items)).forEach((i) => i.lat != null && bounds.extend({ lat: i.lat, lng: i.lng }));
    drawRoute(withoutFarFlights(items), dayColor(A.mapFilter).base, { withLabels: true });
  }
  if (any) A.map.fitBounds(bounds, 50);
}

function closeMiniCard() {
  document.querySelector(".mini-card")?.remove();
  A.selectedItemId = null;
}

function showMiniCard(item) {
  closeMiniCard();
  A.selectedItemId = item.id;
  const dc = dayColor(item.day_index);
  const cat = CATEGORIES[item.category] || CATEGORIES.tour;
  const stMap = {
    planned: ["예정", "var(--surface-soft-2)", "var(--text-secondary)"],
    visited: ["방문 완료 ✓", dc.tint, dc.base],
    skipped: ["건너뜀", "var(--surface-soft-2)", "var(--text-placeholder)"]
  };
  const [stLabel, stBg, stFg] = stMap[item.status] || stMap.planned;
  const byText = item.checkins.length ? item.checkins.map((c) => c.name).join(", ") + " 체크인" : "";
  const card = document.createElement("div");
  card.className = "mini-card pop-in";
  card.innerHTML = `
    <div class="photo">photo</div>
    <div style="flex:1;min-width:0">
      <div style="display:flex;align-items:center;gap:6px"><span style="font-weight:800;font-size:14px">${escapeHtml(item.place_name)}</span><span style="font-size:14px">${cat.emoji}</span></div>
      <div style="font-size:11.5px;color:var(--text-muted);margin-top:2px">Day ${item.day_index} · ${timeRangeText(item) || "시간 미정"}${item.duration_minutes ? " · " + fmtDuration(item.duration_minutes) : ""}</div>
      ${arrivalLineHtml(item)}
      ${item.notes && item.notes.trim() ? `<div class="item-memo" style="margin-top:4px">📝 ${escapeHtml(item.notes.trim())}</div>` : ""}
      <div style="display:flex;align-items:center;gap:6px;margin-top:6px">
        <span class="status-pill" style="background:${stBg};color:${stFg}">${stLabel}</span>
        ${byText ? `<span style="font-size:10.5px;color:var(--text-muted)">${escapeHtml(byText)}</span>` : ""}
        ${navLinkHtml(item, "nav-chip")}
      </div>
    </div>
    <button class="close">✕</button>
  `;
  card.querySelector(".close").addEventListener("click", closeMiniCard);
  el("mapFullBox").appendChild(card);
}

// ---------------- 오늘 모드 ----------------
function tripPhase() {
  const t = A.tripState.trip;
  const today = todayIso();
  return today < t.start_date ? "before" : today > t.end_date ? "after" : "during";
}
function nowMinutes() {
  const now = new Date();
  return now.getHours() * 60 + now.getMinutes();
}
// 여행 중 지금 할 일: 아직 끝나지 않은 첫 일정. 시간을 넘겼어도 체크인 전이면 맨 앞에 남는다.
function nextPlannedItem(items) {
  const planned = items.filter((i) => i.status === "planned" && i.category !== "stay");
  const nowMin = nowMinutes();
  return planned.find((i) => !i.start_time || hhmmToMin(i.start_time) + (i.duration_minutes || 0) >= nowMin) || planned[planned.length - 1] || null;
}
function nowLabel(item) {
  if (!item.start_time) return "시간 미정";
  const diff = hhmmToMin(item.start_time) - nowMinutes();
  const at = fmtTime(item.start_time);
  if (diff > 90) return `${at} · ${Math.floor(diff / 60)}시간 ${diff % 60}분 뒤`;
  if (diff > 0) return `${at} · ${diff}분 뒤`;
  if (hhmmToMin(item.start_time) + (item.duration_minutes || 0) >= nowMinutes()) return `${at} · 지금 진행 중`;
  return `${at} · 시간이 지났어요`;
}
function renderTodayHero(item, dc) {
  const box = el("todayNow");
  if (!item) {
    box.innerHTML = '<div class="now-card now-done">오늘 일정을 모두 마쳤어요. 수고하셨어요!</div>';
    return;
  }
  box.innerHTML = `
    <div class="now-card" style="--day-color:${dc.base}">
      <div class="now-label">${escapeHtml(nowLabel(item))}</div>
      <div class="now-name">${itemEmoji(item)} ${escapeHtml(item.place_name)}</div>
      ${bookingInfoHtml(item)}
      ${ticketsHtml(item)}
      <div class="now-actions">
        ${navLinkHtml(item, "now-nav")}
        ${READ_ONLY ? "" : '<button type="button" class="now-checkin">체크인 ✓</button>'}
      </div>
    </div>`;
  box.querySelector(".now-checkin")?.addEventListener("click", () => setStatus(item.id, "visited"));
}

function renderTodayScreen() {
  const phase = tripPhase();
  const dayIndex = currentDayIndex();
  const dc = dayColor(dayIndex);
  const items = itemsForDay(dayIndex).sort((a, b) => (a.start_time || "99:99").localeCompare(b.start_time || "99:99") || a.sort_order - b.sort_order);
  const total = items.length;
  const done = items.filter((i) => i.status === "visited").length;
  const date = dayDate(dayIndex);
  const wToday = A.weatherByDate && A.weatherByDate[date];
  const extras = `${wToday ? " · " + weatherLabel(wToday) : ""}${A.sunByDate[date] ? " · 🌇 " + A.sunByDate[date] : ""}`;

  if (phase === "before") {
    const left = Math.round((new Date(A.tripState.trip.start_date) - new Date(todayIso())) / 86400000);
    el("todayTitle").textContent = `출발까지 D-${left}`;
    el("todaySub").textContent = `첫날 미리보기 · ${fmtDate(date)}${extras}`;
  } else if (phase === "after") {
    el("todayTitle").textContent = "여행이 끝났어요";
    el("todaySub").textContent = `마지막 날 · ${fmtDate(date)} · 회고 탭에서 기록을 남겨 보세요`;
  } else {
    const now = new Date();
    el("todayTitle").textContent = `오늘 · Day ${dayIndex}`;
    el("todaySub").textContent = `${fmtDate(date)} · 지금 ${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}${extras}`;
  }
  document.querySelector(".today-progress").style.display = phase === "during" ? "" : "none";
  el("todayFill").style.width = total ? `${Math.round((done / total) * 100)}%` : "0%";
  el("todayFill").style.background = dc.base;
  el("todayCount").textContent = `${done}/${total} 방문`;

  const nextItem = phase === "during" ? nextPlannedItem(items) : null;
  if (phase === "during") renderTodayHero(nextItem, dc);
  else el("todayNow").innerHTML = "";

  const wrap = el("timelineInner");
  wrap.innerHTML = '<div class="timeline-line"></div>';
  if (items.length === 0) {
    wrap.innerHTML += '<div class="empty-state">오늘 일정이 없어요.</div>';
  }
  items.forEach((item) => wrap.appendChild(renderTimelineCard(item, dc, !!nextItem && item.id === nextItem.id, phase === "before")));

  el("addNowBtn").parentElement.style.display = phase === "during" ? "" : "none";
  el("addNowBtn").onclick = () => openPlaceFormSheet({ mode: "add", dayIndex, added: true });
}


// 같은 날 이 일정 바로 앞의(좌표 있는) 일정. 길찾기 이동수단(도보/대중교통)을 거리로 고를 때 쓴다.
function prevPlaceOf(item) {
  const list = itemsForDay(item.day_index);
  const idx = list.findIndex((i) => i.id === item.id);
  for (let k = idx - 1; k >= 0; k--) {
    if (hasArrival(list[k])) return arrivalPoint(list[k]); // 열차를 타고 왔으면 도착역에서 출발한다
    if (list[k].lat != null && list[k].lng != null) return list[k];
  }
  return null;
}
function navLinkHtml(item, className, text = "🧭 길찾기") {
  if (item.lat == null && !item.place_name) return "";
  return `<a class="${className}" href="${googleNavUrl(item, prevPlaceOf(item))}" target="_blank" rel="noopener">${text}</a>`;
}

function renderTimelineCard(item, dc, isNext, preview = false) {
  const cat = CATEGORIES[item.category] || CATEGORIES.tour;
  const wrap = document.createElement("div");
  wrap.style.position = "relative";

  let dotStyle = "";
  if (item.is_added) dotStyle = `border-radius:4px;background:${dc.base};border:2.5px solid #fff;transform:rotate(45deg)`;
  else if (item.status === "visited") dotStyle = `border-radius:50%;background:${dc.base};border:2.5px solid ${dc.base}`;
  else if (item.status === "skipped") dotStyle = `border-radius:50%;background:var(--skipped-grey);border:2.5px solid var(--skipped-grey)`;
  else dotStyle = `border-radius:50%;background:#fff;border:2.5px solid ${dc.base}`;

  let cardBg = "#fff", cardBorder = "1px solid var(--border)", opacity = "1";
  if (item.status === "visited") { cardBg = dc.tint; cardBorder = "1px solid transparent"; }
  if (item.status === "skipped") opacity = ".75";
  if (isNext && item.status === "planned") cardBorder = `2px solid ${dc.base}`;

  const skipped = item.status === "skipped";
  let stChipHtml = "";
  if (item.status === "visited") stChipHtml = `<span class="status-pill" style="background:#fff;color:${dc.base}">방문 완료 ✓</span>`;
  else if (item.status === "skipped") stChipHtml = `<span class="status-pill" style="background:var(--surface-soft-2);color:var(--text-placeholder)">건너뜀</span>`;

  const byAvatars = item.checkins.map((c) => `<span class="avatar" style="width:16px;height:16px;font-size:8.5px;background:${c.color};border:1.5px solid #fff">${initials(c.name)}</span>`).join("");

  wrap.innerHTML = `
    <div class="timeline-dot" style="${dotStyle}"></div>
    <div class="timeline-card" style="background:${cardBg};border:${cardBorder};opacity:${opacity};box-shadow:var(--shadow-card)">
      ${isNext && item.status === "planned" ? `<div class="next-pill" style="background:${dc.base}">▶ 다음 목적지</div>` : ""}
      <div style="display:flex;align-items:center;gap:10px">
        <div class="icon-tile" style="background:${dc.tint}">${itemEmoji(item)}</div>
        <div class="body" style="flex:1;min-width:0">
          <div class="name-row">
            <span class="pname" style="${skipped ? "text-decoration:line-through;color:var(--text-placeholder)" : ""}">${escapeHtml(item.place_name)}</span>
            ${item.is_added ? '<span class="badge badge-added">즉흥</span>' : ""}
          </div>
          <div class="meta">${[timeRangeText(item), fmtDuration(item.duration_minutes), cat.label].filter(Boolean).join(" · ") || "시간 미정"}</div>
          ${arrivalLineHtml(item)}
          ${bookingInfoHtml(item)}
          ${ticketsHtml(item)}
          ${item.notes && item.notes.trim() ? `<div class="item-memo">📝 ${escapeHtml(item.notes.trim())}</div>` : ""}
        </div>
        <div style="display:flex;flex-direction:column;align-items:flex-end;gap:4px">${stChipHtml}<span style="display:flex">${byAvatars}</span></div>
      </div>
      ${item.status === "planned" && !preview ? `
        <div class="timeline-actions">
          <button class="checkin-btn" style="background:${dc.base};color:#fff">체크인 ✓</button>
          ${navLinkHtml(item, "nav-btn")}
          <button class="skip-btn">건너뛰기</button>
        </div>` : ""}
      ${item.status === "skipped" ? `<div style="margin-top:8px"><button class="undo-btn" style="border:none;background:none;color:${dc.base};font-size:11.5px;font-weight:700;cursor:pointer;padding:0">되돌리기</button></div>` : ""}
    </div>
  `;
  const checkinBtn = wrap.querySelector(".checkin-btn");
  if (checkinBtn) checkinBtn.addEventListener("click", () => setStatus(item.id, "visited"));
  const skipBtn = wrap.querySelector(".skip-btn");
  if (skipBtn) skipBtn.addEventListener("click", () => setStatus(item.id, "skipped"));
  const undoBtn = wrap.querySelector(".undo-btn");
  if (undoBtn) undoBtn.addEventListener("click", () => setStatus(item.id, "planned"));
  return wrap;
}

async function setStatus(itemId, status) {
  // 같은 항목에 대기 중인 오프라인 기록이 있으면 이번 조작이 최신이므로 지운다.
  saveQueue(loadQueue().filter((o) => o.itemId !== itemId));
  try {
    await apiFetch(`/api/trips/${TRIP_CODE}/items/${itemId}/status`, {
      method: "PATCH",
      body: JSON.stringify({ client_id: getClientId(), status })
    });
    await refreshState();
  } catch (err) {
    // fetch 자체가 실패(TypeError) = 네트워크 없음. 서버가 거절한 오류(4xx/5xx)는 그대로 알린다.
    if (!(err instanceof TypeError)) { showToast(err.message); return; }
    saveQueue([...loadQueue(), { itemId, status, at: new Date().toISOString() }]);
    applyQueue(A.tripState);
    showToast("📴 오프라인이라 폰에 저장해뒀어요. 연결되면 자동으로 보낼게요");
  }
  renderHeader();
  renderCurrentScreen();
}

// ---------------- 오프라인 체크인 큐 ----------------
// 알함브라·협곡·동굴처럼 신호가 약한 곳에서 체크인/건너뛰기를 누르면 localStorage에 쌓아 두고,
// 온라인 복귀·폴링 때 순서대로 보낸다. 보내기 전까지는 서버 상태 위에 다시 얹어(applyQueue) 화면에 유지.
const QUEUE_KEY = `tf_queue_${TRIP_CODE}`;
function loadQueue() {
  try { return JSON.parse(localStorage.getItem(QUEUE_KEY) || "[]"); } catch (_) { return []; }
}
function saveQueue(q) {
  try { localStorage.setItem(QUEUE_KEY, JSON.stringify(q)); } catch (_) {}
}
function applyQueue(state) {
  const q = READ_ONLY ? [] : loadQueue();
  if (!q.length || !state) return;
  const me = state.participants.find((p) => p.id === state.me_id);
  for (const op of q) {
    const item = state.items.find((i) => i.id === op.itemId);
    if (!item) continue;
    item.status = op.status;
    if (op.status !== "visited") item.checkins = [];
    else if (me && !item.checkins.some((c) => c.participantId === me.id)) {
      item.checkins = [...item.checkins, { participantId: me.id, name: me.name, color: me.color, checkedInAt: op.at }];
    }
  }
}
let _flushing = false;
// 큐를 앞에서부터 보낸다. 네트워크 실패면 멈추고(다음 기회에 재시도), 서버 거절(삭제된 항목 등)은 버린다.
async function flushQueue() {
  if (_flushing || READ_ONLY) return false;
  _flushing = true;
  let sent = false;
  try {
    let q = loadQueue();
    while (q.length) {
      const op = q[0];
      try {
        await apiFetch(`/api/trips/${TRIP_CODE}/items/${op.itemId}/status`, {
          method: "PATCH",
          body: JSON.stringify({ client_id: getClientId(), status: op.status, checked_in_at: op.at })
        });
        sent = true;
      } catch (err) {
        if (err instanceof TypeError) break;
      }
      q = loadQueue().filter((o) => o !== op && !(o.itemId === op.itemId && o.at === op.at));
      saveQueue(q);
    }
  } finally {
    _flushing = false;
  }
  return sent;
}
async function syncQueueNow() {
  if (!loadQueue().length) return;
  const sent = await flushQueue();
  if (!sent) return;
  try { await refreshState(); } catch (_) {}
  showToast("✅ 오프라인 체크인을 보냈어요");
  renderHeader();
  renderCurrentScreen();
}

// ---------------- 예약 정보 ----------------
function bookingBadgeHtml(item) {
  if (item.booking_status === "booked") return '<span class="badge badge-booked">✅ 예약됨</span>';
  if (item.booking_status === "needed") return '<span class="badge badge-needbook">⏳ 예약 필요</span>';
  return "";
}
// 예약번호·입장시간 같은 메모. 확인 메일/티켓 링크는 눌러서 열 수 있게 한다.
function bookingInfoHtml(item) {
  const info = (item.booking_info || "").trim();
  if (!info) return "";
  const html = escapeHtml(info).replace(/https?:\/\/[^\s<]+/g, (u) => `<a href="${u}" target="_blank" rel="noopener">링크 열기</a>`);
  return `<div class="item-book">🎫 ${html}</div>`;
}

// ---------------- 영업시간 경고 ----------------
const HOURS_TTL_MS = 14 * 86400000;
const HOURS_LABELS = { perm: "⚠️ 폐업", temp: "⚠️ 임시휴업", day: "⚠️ 이 날 휴무", time: "⚠️ 영업시간 외" };
function hoursBadgeHtml(item) {
  if (item.category === "move" || item.category === "stay" || item.category === "transit") return "";
  const v = hoursVerdict(item.hours, item.day_date || dayDate(item.day_index), fmtTime(item.start_time));
  return v ? `<span class="badge badge-nopin" title="구글 영업시간 기준 · ⋯ → 영업시간 확인에서 자세히">${HOURS_LABELS[v]}</span>` : "";
}
const _hoursPending = new Set();
// 보고 있는 날의 장소들 영업시간을 아직 없거나 오래된 것만 하나씩 불러와 서버에 캐시한다.
async function ensureHoursForDay(day) {
  if (READ_ONLY || !mapsReady()) return;
  const todo = itemsForDay(day).filter((i) =>
    !["move", "stay", "transit"].includes(i.category) && i.lat != null && !_hoursPending.has(i.id) &&
    (!i.hours || !(Date.now() - Date.parse(i.hours.at) < HOURS_TTL_MS)));
  for (const it of todo) {
    _hoursPending.add(it.id);
    let h = null;
    try { h = await fetchPlaceHours(it.place_name + (it.address ? " " + it.address : ""), it.lat, it.lng); } catch (_) {}
    h = h || { p: [], st: "" }; // 못 찾은 곳도 저장해서 매번 다시 부르지 않는다
    try {
      await apiFetch(`/api/trips/${TRIP_CODE}/items/${it.id}/hours`, { method: "PUT", body: JSON.stringify({ hours: h }) });
    } catch (_) { continue; }
    const live = A.tripState.items.find((x) => x.id === it.id);
    if (live) live.hours = { ...h, at: new Date().toISOString() };
    _lastSig = stateSignature(A.tripState);
    const card = document.getElementById("card-" + it.id);
    if (live && card && A.screen === "edit" && A.activeDay === day) {
      card.replaceWith(renderItemCard(live, +card.querySelector(".num").textContent || 1, findTimeConflicts(itemsForDay(live.day_index)).get(live.id)));
    }
  }
}

// ---------------- 일몰 ----------------
// 그날 저녁에 있을 곳(좌표 있는 마지막 항목 — 보통 숙소나 저녁 장소) 기준. 출국일 아침 공항(인천)이
// 아니라 도착지 기준이 되도록 '마지막' 항목을 쓴다. 계산은 로컬 근사식, 현지 시간대만 한 번 조회.
async function computeSunsets() {
  const out = {};
  for (let d = 1; d <= daysCount(); d++) {
    const withCoord = itemsForDay(d).filter((i) => i.lat != null && i.lng != null);
    const last = withCoord[withCoord.length - 1];
    if (!last) continue;
    const off = await fetchUtcOffsetMin(last.lat, last.lng);
    if (off == null) continue;
    const t = sunsetTime(dayDate(d), last.lat, last.lng, off);
    if (t) out[dayDate(d)] = t;
  }
  A.sunByDate = out;
  if (A.screen === "edit" || A.screen === "today") renderCurrentScreen();
}

// ---------------- 일차 이름 ----------------
function dayLabel(d) {
  const labels = (A.tripState && A.tripState.trip.day_labels) || {};
  return labels[String(d)] || "";
}
function openDayLabelSheet(d) {
  const sheet = openSheet(`
    <div class="sheet-grab"></div>
    <div class="sheet-title">Day ${d} 이름</div>
    <div class="sheet-desc">${fmtDate(dayDate(d))} · Day 탭에 날짜와 함께 보여요 (예: 세비야, 네르하·프리힐리아나)</div>
    <div style="display:flex;flex-direction:column;gap:12px;margin-top:14px">
      <input class="field-input" id="dayLabelInput" maxlength="20" placeholder="도시나 테마" value="${escapeHtml(dayLabel(d))}">
      <div class="error-banner" id="dayLabelError" style="display:none"></div>
      <button class="btn btn-primary" id="dayLabelSave">저장하기</button>
    </div>
  `);
  setTimeout(() => el("dayLabelInput")?.focus(), 50);
  sheet.querySelector("#dayLabelSave").addEventListener("click", async () => {
    const labels = { ...(A.tripState.trip.day_labels || {}) };
    const v = el("dayLabelInput").value.trim();
    if (v) labels[d] = v; else delete labels[d];
    try {
      await apiFetch(`/api/trips/${TRIP_CODE}/day-labels`, { method: "PUT", body: JSON.stringify({ day_labels: labels }) });
      await refreshState();
      closeSheet();
      renderCurrentScreen();
    } catch (err) {
      const e = el("dayLabelError"); e.style.display = ""; e.textContent = err.message;
    }
  });
}

// ---------------- 시트 (초대 / 장소 추가) ----------------
function openSheet(html, { dismissable = true, noOverlay = false, className = "" } = {}) {
  const root = el("sheetRoot");
  root.innerHTML = "";
  if (dismissable && !noOverlay) {
    const overlay = document.createElement("div");
    overlay.className = "sheet-overlay";
    overlay.addEventListener("click", closeSheet);
    root.appendChild(overlay);
  }
  const sheet = document.createElement("div");
  sheet.className = "sheet pop-in" + (className ? " " + className : "");
  sheet.innerHTML = html;
  if (dismissable) {
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "sheet-close";
    closeBtn.setAttribute("aria-label", "닫기");
    closeBtn.textContent = "✕";
    closeBtn.addEventListener("click", closeSheet);
    sheet.appendChild(closeBtn);
  }
  root.appendChild(sheet);
  return sheet;
}
function closeSheet() { el("sheetRoot").innerHTML = ""; clearCandidateMarkers(); }

// ---------------- 일정 후보(위시리스트) ----------------
// 아직 며칠차에 넣을지 안 정한 "가고 싶은 곳"을 모아두는 풀. 시트를 열면 화면 하단에 목록이,
// 상단 지도엔 후보 위치가 오버레이된다. 원하는 곳을 골라 N일차 일정으로 보낼 수 있다.
const CAND_CATS = ["food", "tour", "cafe", "shop", "transit", "lodging"];

function candidatePinUrl() {
  // 후보 전용 마커: 요일 색(따뜻한 톤)과 구분되도록 보라 액센트 + 점선 테두리 + ★.
  const color = "#7C6FD6";
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="30" height="30" viewBox="0 0 26 26">`
    + `<circle cx="13" cy="13" r="10.5" fill="#fff" stroke="${color}" stroke-width="2.5" stroke-dasharray="3 2.4"/>`
    + `<text x="13" y="17.5" text-anchor="middle" font-family="Arial,sans-serif" font-size="12" fill="${color}">★</text></svg>`;
  return "data:image/svg+xml;charset=UTF-8," + encodeURIComponent(svg);
}

function clearCandidateMarkers() {
  (A.candidateMarkers || []).forEach((m) => m.setMap(null));
  A.candidateMarkers = [];
}

function showCandidateMarkers() {
  clearCandidateMarkers();
  if (!A.map || !mapsReady()) return;
  const cands = (A.tripState.candidates || []).filter((c) => c.lat != null && c.lng != null);
  if (!cands.length) return;
  const bounds = new google.maps.LatLngBounds();
  cands.forEach((c) => {
    const pos = { lat: c.lat, lng: c.lng };
    bounds.extend(pos);
    const m = new google.maps.Marker({
      position: pos, map: A.map, title: "⭐ " + c.place_name, zIndex: 60,
      icon: { url: candidatePinUrl(), scaledSize: new google.maps.Size(30, 30), anchor: new google.maps.Point(15, 15) }
    });
    A.candidateMarkers.push(m);
  });
  // 후보 시트가 화면 하단을 덮으므로 아래쪽 여백을 크게 줘 상단(보이는 영역)에 핀이 오게 한다.
  A.map.fitBounds(bounds, { top: 40, right: 40, bottom: 220, left: 40 });
}

function openCandidateSheet() {
  const cands = A.tripState.candidates || [];
  const dayN = daysCount();
  const dayOpts = Array.from({ length: dayN }, (_, i) => `<option value="${i + 1}">${i + 1}일차</option>`).join("");
  const editable = !READ_ONLY;

  const rows = cands.length ? cands.map((c) => {
    const cat = CATEGORIES[c.category] || CATEGORIES.tour;
    const memo = c.notes && c.notes.trim() ? `<div class="cand-memo">📝 ${escapeHtml(c.notes.trim())}</div>` : "";
    const noGeo = (c.lat == null || c.lng == null) ? '<span class="cand-nogeo">위치 미지정</span>' : "";
    const actions = editable ? `
      <div class="cand-actions">
        <select class="cand-day" data-id="${c.id}">${dayOpts}</select>
        <button type="button" class="mini-btn cand-send" data-id="${c.id}">보내기</button>
        <button type="button" class="cand-del" data-id="${c.id}" aria-label="삭제">🗑</button>
      </div>` : "";
    return `
      <div class="cand-row">
        <div class="cand-emoji">${cat.emoji}</div>
        <div class="cand-body">
          <div class="cand-name">${escapeHtml(c.place_name)} ${noGeo}</div>
          ${c.address ? `<div class="cand-addr">${escapeHtml(c.address)}</div>` : ""}
          ${memo}
        </div>
        ${actions}
      </div>`;
  }).join("") : '<div class="cand-empty">아직 후보가 없어요.' + (editable ? '<br>가고 싶은 곳을 검색해 추가해보세요.' : '') + '</div>';

  const addForm = editable ? `
    <div class="cand-add">
      <input class="field-input cand-new-input" id="candNewInput" placeholder="가고 싶은 곳 검색 (예: 성산일출봉)" autocomplete="off">
      <div class="cand-add-row">
        <select class="cand-new-cat" id="candNewCat">
          ${CAND_CATS.map((k) => `<option value="${k}">${CATEGORIES[k].emoji} ${CATEGORIES[k].label}</option>`).join("")}
        </select>
        <input class="field-input cand-new-note" id="candNewNote" placeholder="메모(선택)">
        <button type="button" class="mini-btn cand-add-btn" id="candAddBtn">＋ 추가</button>
      </div>
    </div>` : "";

  const html = `
    <div class="sheet-grab"></div>
    <div class="sheet-title">⭐ 가고 싶은 후보</div>
    <div class="sheet-desc">며칠차에 넣을지 안 정한 곳을 모아두고, 위 지도에서 위치를 보며 원하는 날로 보낼 수 있어요.</div>
    ${addForm}
    <div class="cand-list">${rows}</div>`;

  const sheet = openSheet(html, { noOverlay: true, className: "sheet-candidate" });

  // 지도에 후보 마커 오버레이(시트는 하단, 지도는 상단에 보임).
  showCandidateMarkers();

  if (!editable) return;

  // 추가 폼: 장소 검색 자동완성으로 좌표 캡처(목록에서 골라야 좌표 확정).
  let newGeo = null;
  const newInput = el("candNewInput");
  attachPlaceAutocomplete(newInput, (geo) => { newGeo = geo; });
  newInput.addEventListener("input", () => {
    if (newGeo && newInput.value.trim() !== newGeo.name) newGeo = null; // 이름 손타이핑 시 옛 좌표 버림
  });

  el("candAddBtn").addEventListener("click", async () => {
    const name = newInput.value.trim();
    if (!name) { showToast("장소 이름을 입력해주세요"); return; }
    const body = {
      place_name: newGeo ? newGeo.name : name,
      category: el("candNewCat").value,
      notes: el("candNewNote").value.trim(),
      address: newGeo ? newGeo.address : "",
      lat: newGeo ? newGeo.lat : null,
      lng: newGeo ? newGeo.lng : null
    };
    try {
      await apiFetch(`/api/trips/${TRIP_CODE}/candidates`, { method: "POST", body: JSON.stringify(body) });
      await refreshState();
      renderEditScreen();
      openCandidateSheet();
    } catch (err) { showToast(err.message); }
  });

  sheet.querySelectorAll(".cand-del").forEach((btn) => {
    btn.addEventListener("click", async () => {
      try {
        await apiFetch(`/api/trips/${TRIP_CODE}/candidates/${btn.dataset.id}`, { method: "DELETE" });
        await refreshState();
        renderEditScreen();
        openCandidateSheet();
      } catch (err) { showToast(err.message); }
    });
  });

  sheet.querySelectorAll(".cand-send").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.dataset.id;
      const sel = sheet.querySelector(`.cand-day[data-id="${id}"]`);
      const dayIndex = Number(sel ? sel.value : 1);
      try {
        await apiFetch(`/api/trips/${TRIP_CODE}/candidates/${id}/promote`, { method: "POST", body: JSON.stringify({ day_index: dayIndex }) });
        await refreshState();
        renderEditScreen();
        openCandidateSheet();
        showToast(`${dayIndex}일차 일정으로 보냈어요`);
      } catch (err) { showToast(err.message); }
    });
  });
}

function openInviteSheet() {
  const link = `${window.location.origin}${window.location.pathname}?code=${TRIP_CODE}`;
  const masterId = A.tripState.trip.master_participant_id;
  const meId = A.tripState.me_id;
  const isMaster = !!masterId && masterId === meId;
  const me = myParticipant();
  const rows = A.tripState.participants
    .map((p) => {
      const pIsMaster = p.id === masterId;
      const role = `<span class="mrole">${pIsMaster ? "만든 사람" : "참여 중"}${p.id === meId ? " · 나" : ""}${p.has_pin || pIsMaster ? "" : " · PIN 없음"}</span>`;
      const tools = isMaster && !pIsMaster
        ? `<button type="button" class="member-merge" data-id="${p.id}">합치기</button><button type="button" class="member-del" data-id="${p.id}" aria-label="참여자 삭제">✕</button>`
        : "";
      return `
      <div class="member-row">
        <span class="avatar" style="background:${p.color}">${initials(p.name)}</span>
        <span class="mname">${escapeHtml(p.name)}</span>
        ${role}${tools}
      </div>`;
    })
    .join("");
  openSheet(`
    <div class="sheet-grab"></div>
    <div class="sheet-title">동행자 초대</div>
    <div class="sheet-desc">링크를 받은 사람은 이름과 PIN을 정하면 함께 볼 수 있어요. 링크 대신 참여 코드를 직접 알려줘도 돼요("코드로 참여하기"에 입력).</div>
    <div class="field-label" style="margin-top:14px">참여 코드</div>
    <div class="invite-link-box">
      <span style="font-weight:800;font-size:16px;letter-spacing:3px">${escapeHtml(TRIP_CODE)}</span>
      <button class="btn btn-dark" id="copyCodeBtn">복사</button>
    </div>
    <div class="field-label" style="margin-top:12px">초대 링크</div>
    <div class="invite-link-box">
      <span>${escapeHtml(link)}</span>
      <button class="btn btn-dark" id="copyLinkBtn">복사</button>
    </div>
    <div style="display:flex;gap:8px;margin-top:12px">
      <button class="btn btn-outline" id="copyRoLinkBtn" style="flex:1">👀 읽기 전용 링크</button>
      <button class="btn btn-outline" id="exportIcsBtn" style="flex:1">📅 캘린더(.ics)</button>
    </div>
    ${isMaster ? '<div style="font-size:11.5px;color:var(--text-muted);margin-top:16px;margin-bottom:-4px">같은 사람이 중복으로 보이면 "합치기"로 하나로 만들 수 있어요(체크인 기록도 함께 옮겨져요).</div>' : ""}
    <div style="display:flex;flex-direction:column;gap:10px;margin-top:16px">${rows}</div>
    ${me ? `<button class="btn btn-outline" id="myPinBtn" style="margin-top:16px;width:100%">${me.has_pin || isMaster ? "🔒 내 PIN 변경" : "⚠️ 내 PIN 설정 — 다른 기기에서 이어서 쓰려면 필요해요"}</button>` : ""}
    ${!isMaster && A.tripState.trip.has_master_password ? '<button class="btn btn-outline" id="masterLoginBtn" style="margin-top:16px">🔑 마스터로 로그인</button>' : ""}
  `);

  const mlBtn = el("masterLoginBtn");
  if (mlBtn) {
    mlBtn.addEventListener("click", () => openMasterLoginSheet());
  }

  const pinBtn = el("myPinBtn");
  if (pinBtn) pinBtn.addEventListener("click", openMyPinSheet);
  el("sheetRoot").querySelectorAll(".member-merge").forEach((btn) => {
    btn.addEventListener("click", () => {
      const p = A.tripState.participants.find((x) => x.id === btn.dataset.id);
      if (p) openMergeSheet(p);
    });
  });
  el("sheetRoot").querySelectorAll(".member-del").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const p = A.tripState.participants.find((x) => x.id === btn.dataset.id);
      if (!p) return;
      if (!confirm(`'${p.name}' 참여자를 삭제할까요? 이 사람의 체크인 기록도 함께 지워져요.`)) return;
      btn.disabled = true;
      try {
        await apiFetch(`/api/trips/${TRIP_CODE}/participants/${p.id}`, {
          method: "DELETE",
          body: JSON.stringify({ requester_client_id: getClientId() })
        });
        await refreshState();
        renderHeader();
        renderCurrentScreen();
        closeSheet();
        openInviteSheet();
        showToast("참여자를 삭제했어요");
      } catch (err) {
        btn.disabled = false;
        showToast(err.message);
      }
    });
  });
  el("copyCodeBtn").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(TRIP_CODE);
      el("copyCodeBtn").textContent = "복사됨 ✓";
      setTimeout(() => { const b = el("copyCodeBtn"); if (b) b.textContent = "복사"; }, 1800);
    } catch (_) {
      alert(TRIP_CODE);
    }
  });
  el("copyLinkBtn").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(link);
      el("copyLinkBtn").textContent = "복사됨 ✓";
      setTimeout(() => { const b = el("copyLinkBtn"); if (b) b.textContent = "복사"; }, 1800);
    } catch (_) {
      alert(link);
    }
  });

  // 읽기전용 링크는 참여코드가 아니라 read_token만 담는다(코드 노출 없이 서버가 쓰기를 막는다).
  // 토큰이 없는 옛 트립은 하위호환으로 기존 ?code&ro=1 방식으로 떨어진다.
  const roToken = A.tripState.trip.read_token;
  const roLink = roToken
    ? `${window.location.origin}${window.location.pathname}?rt=${roToken}`
    : `${link}&ro=1`;
  el("copyRoLinkBtn").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(roLink);
      el("copyRoLinkBtn").textContent = "복사됨 ✓";
      setTimeout(() => { const b = el("copyRoLinkBtn"); if (b) b.textContent = "👀 읽기 전용 링크"; }, 1800);
    } catch (_) { alert(roLink); }
  });
  el("exportIcsBtn").addEventListener("click", downloadICS);
}

// 일정 항목들을 .ics(캘린더) 파일로 만들어 다운로드한다.
function buildICS() {
  const t = A.tripState.trip;
  const pad = (n) => String(n).padStart(2, "0");
  const now = new Date();
  const stamp = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}T${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}Z`;
  const esc = (s) => String(s == null ? "" : s).replace(/([,;\\])/g, "\\$1").replace(/\n/g, "\\n");
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//TripFlow//KR//", "CALSCALE:GREGORIAN", `X-WR-CALNAME:${esc(t.name)}`];
  A.tripState.items
    .filter((it) => it.day_date)
    .sort((a, b) => (a.day_date + (a.start_time || "")).localeCompare(b.day_date + (b.start_time || "")))
    .forEach((it) => {
      const date = it.day_date.replace(/-/g, "");
      const cat = CATEGORIES[it.category];
      const summary = `${cat ? cat.emoji + " " : ""}${it.place_name}`;
      lines.push("BEGIN:VEVENT");
      lines.push(`UID:${it.id}@tripflow`);
      lines.push(`DTSTAMP:${stamp}`);
      if (it.start_time) {
        const [h, m] = it.start_time.slice(0, 5).split(":").map(Number);
        lines.push(`DTSTART:${date}T${pad(h)}${pad(m)}00`);
        const endMin = h * 60 + m + (it.duration_minutes || 60);
        lines.push(`DTEND:${date}T${pad(Math.floor(endMin / 60) % 24)}${pad(endMin % 60)}00`);
      } else {
        lines.push(`DTSTART;VALUE=DATE:${date}`);
      }
      lines.push(`SUMMARY:${esc(summary)}`);
      if (it.address) lines.push(`LOCATION:${esc(it.address)}`);
      if (it.notes) lines.push(`DESCRIPTION:${esc(it.notes)}`);
      lines.push("END:VEVENT");
    });
  lines.push("END:VCALENDAR");
  return lines.join("\r\n");
}
function downloadICS() {
  const blob = new Blob([buildICS()], { type: "text/calendar;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${(A.tripState.trip.name || "trip").replace(/[^\w가-힣]+/g, "_")}.ics`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToast("캘린더 파일을 내보냈어요");
}

// 마스터로 로그인: 이름 + 비밀번호가 맞으면 현재 기기가 마스터가 된다(기기 이동 대응).
function openMasterLoginSheet() {
  const masterName = A.tripState.trip.master_name || "";
  const sheet = openSheet(`
    <div class="sheet-grab"></div>
    <div class="sheet-title">🔑 마스터로 로그인</div>
    <div class="sheet-desc">만든 사람 이름과 비밀번호를 입력하면 이 기기가 마스터가 돼요.</div>
    <div style="display:flex;flex-direction:column;gap:12px;margin-top:14px">
      <div>
        <div class="field-label">마스터 이름</div>
        <input class="field-input" id="mlName" value="${escapeHtml(masterName)}" placeholder="만든 사람 이름">
      </div>
      <div>
        <div class="field-label">마스터 비밀번호</div>
        <input type="password" class="field-input" id="mlPw" inputmode="numeric" placeholder="비밀번호">
      </div>
      <div class="error-banner" id="mlError" style="display:none"></div>
      <button class="btn btn-primary" id="mlSubmit">로그인</button>
    </div>
  `);
  sheet.querySelector("#mlSubmit").addEventListener("click", async () => {
    const name = el("mlName").value.trim();
    const password = el("mlPw").value.trim();
    const errBox = el("mlError");
    if (!password) { errBox.style.display = ""; errBox.textContent = "비밀번호를 입력해주세요."; return; }
    const btn = el("mlSubmit"); btn.disabled = true; btn.textContent = "로그인 중...";
    try {
      await apiFetch(`/api/trips/${TRIP_CODE}/master-login`, {
        method: "POST",
        body: JSON.stringify({ client_id: getClientId(), name, password })
      });
      if (name) saveName(name);
      await refreshState();
      renderHeader();
      renderCurrentScreen();
      closeSheet();
      openInviteSheet();
      showToast("마스터로 로그인했어요");
    } catch (err) {
      btn.disabled = false; btn.textContent = "로그인";
      errBox.style.display = ""; errBox.textContent = err.message;
    }
  });
}

// 중복 참여자(source)를 고른 사람에게 합친다. 체크인·준비물 체크·기기가 옮겨지고 source는 사라진다.
function openMergeSheet(source) {
  const targets = A.tripState.participants.filter((p) => p.id !== source.id);
  const sheet = openSheet(`
    <div class="sheet-grab"></div>
    <div class="sheet-title">'${escapeHtml(source.name)}' 합치기</div>
    <div class="sheet-desc">같은 사람인 참여자를 고르세요. '${escapeHtml(source.name)}'의 체크인과 기기가 그 사람에게 옮겨지고, '${escapeHtml(source.name)}'은 목록에서 사라져요.</div>
    <div style="display:flex;flex-direction:column;gap:8px;margin-top:14px">
      ${targets.map((p) => `<button class="btn btn-outline merge-target" data-id="${p.id}" style="display:flex;align-items:center;gap:10px;justify-content:flex-start">
        <span class="avatar" style="background:${p.color};width:26px;height:26px;font-size:11px">${initials(p.name)}</span>${escapeHtml(p.name)}${p.id === A.tripState.trip.master_participant_id ? " (만든 사람)" : ""}</button>`).join("")}
      <div class="error-banner" id="mergeError" style="display:none"></div>
    </div>
  `);
  sheet.querySelectorAll(".merge-target").forEach((btn) => {
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      try {
        await apiFetch(`/api/trips/${TRIP_CODE}/participants/${source.id}/merge`, {
          method: "POST",
          body: JSON.stringify({ requester_client_id: getClientId(), into_id: btn.dataset.id })
        });
        await refreshState();
        renderHeader();
        renderCurrentScreen();
        closeSheet();
        openInviteSheet();
        showToast("참여자를 합쳤어요");
      } catch (err) {
        btn.disabled = false;
        const e = el("mergeError"); e.style.display = ""; e.textContent = err.message;
      }
    });
  });
}

function openMyPinSheet() {
  const isMaster = A.tripState.trip.master_participant_id === A.tripState.me_id;
  const sheet = openSheet(`
    <div class="sheet-grab"></div>
    <div class="sheet-title">내 PIN</div>
    <div class="sheet-desc">다른 폰·PC·홈 화면 앱에서 이름 + 이 PIN으로 들어오면 같은 사람으로 이어져요.${isMaster ? " 만든 사람은 마스터 비밀번호도 같이 바뀌어요." : ""}</div>
    <div style="display:flex;flex-direction:column;gap:12px;margin-top:14px">
      <input type="password" class="field-input" id="myPinInput" inputmode="numeric" placeholder="새 PIN (4자리 이상)">
      <div class="error-banner" id="myPinError" style="display:none"></div>
      <button class="btn btn-primary" id="myPinSave">저장하기</button>
    </div>
  `);
  sheet.querySelector("#myPinSave").addEventListener("click", async () => {
    const pin = el("myPinInput").value.trim();
    const errBox = el("myPinError");
    if (pin.length < 4) { errBox.style.display = ""; errBox.textContent = "PIN은 4자리 이상으로 정해주세요."; return; }
    try {
      await apiFetch(`/api/trips/${TRIP_CODE}/my-pin`, { method: "PUT", body: JSON.stringify({ client_id: getClientId(), pin }) });
      await refreshState();
      closeSheet();
      showToast("PIN을 저장했어요");
    } catch (err) {
      errBox.style.display = ""; errBox.textContent = err.message;
    }
  });
}

function showToast(msg) {
  const wrap = document.createElement("div");
  wrap.className = "toast pop-in";
  wrap.style.position = "fixed";
  wrap.style.top = "12px";
  wrap.style.left = "50%";
  wrap.style.transform = "translateX(-50%)";
  wrap.style.zIndex = "30";
  wrap.innerHTML = `<div class="pill">${escapeHtml(msg)}</div>`;
  document.body.appendChild(wrap);
  setTimeout(() => wrap.remove(), 3800);
}

function openSettingsSheet() {
  const t = A.tripState.trip;
  const styleTags = { rest: ["휴양", "#6C9BE8"], food: ["미식", "#F0857A"], sight: ["관광", "#54B98A"], shop: ["쇼핑", "#A98BDB"] };
  const sliderRows = Object.entries(styleTags)
    .map(([key, [label, color]]) => `
      <div class="style-row">
        <span>${label}</span>
        <input type="range" min="0" max="100" id="stS_${key}" style="accent-color:${color}">
        <span class="style-val" id="stSVal_${key}" style="color:${color}"></span>
      </div>`)
    .join("");

  openSheet(`
    <div class="sheet-grab"></div>
    <div class="sheet-title">여행 설정</div>
    <div class="sheet-desc">날짜를 바꾸면 범위 밖으로 밀려나는 일정은 마지막 날로 자동 이동해요</div>
    <div style="display:flex;flex-direction:column;gap:14px;margin-top:14px">
      <div>
        <div class="field-label">여행 이름</div>
        <input class="field-input" id="stName">
      </div>
      <div style="display:flex;gap:10px">
        <div style="flex:1"><div class="field-label">도시</div><input class="field-input" id="stCity"></div>
        <div style="flex:1"><div class="field-label">국가</div><input class="field-input" id="stCountry"></div>
      </div>
      <div style="display:flex;gap:10px">
        <div style="flex:1"><div class="field-label">가는 날</div><input type="date" class="field-input" id="stStart"></div>
        <div style="flex:1"><div class="field-label">오는 날</div><input type="date" class="field-input" id="stEnd"></div>
      </div>
      <div>
        <div class="field-label">항공편 <span style="color:var(--text-disabled);font-weight:500">(선택 · 왕복)</span></div>
        <div style="display:flex;flex-direction:column;gap:8px">
          <div class="flight-block">
            <div class="flabel"><span>↗</span>가는 편</div>
            <div class="frow"><input type="date" id="stFlightOutDate"><input type="time" id="stFlightOutTime"></div>
            <input class="note-input" id="stFlightOutAirport" placeholder="도착 공항 검색 (예: 제주국제공항)">
            <input class="note-input" id="stFlightOutNote" placeholder="항공사/편명 · 구간">
          </div>
          <div class="flight-block">
            <div class="flabel"><span>↘</span>오는 편</div>
            <div class="frow"><input type="date" id="stFlightInDate"><input type="time" id="stFlightInTime"></div>
            <input class="note-input" id="stFlightInAirport" placeholder="출발 공항 검색 (예: 제주국제공항)">
            <input class="note-input" id="stFlightInNote" placeholder="항공사/편명 · 구간">
          </div>
        </div>
      </div>
      <div>
        <div class="field-label">숙소</div>
        <div class="seg-tabs" id="stStayTabs">
          <button type="button" class="seg-tab" data-mode="single">한 곳에서 계속</button>
          <button type="button" class="seg-tab" data-mode="nightly">일자별 다른 숙소</button>
          <button type="button" class="seg-tab" data-mode="none">아직 미정</button>
        </div>
        <div id="stStaySingle"><input class="field-input" id="stStaySingleInput" placeholder="숙소 이름 또는 지역"></div>
        <div id="stStayNightly" style="display:none;flex-direction:column;gap:7px"></div>
        <button type="button" class="ai-suggest-btn" id="stStayAiBtnNightly" style="display:none;margin-top:7px">✨ AI로 숙소 추천받기</button>
        <div id="stStayNone" style="display:none;align-items:center;gap:14px;background:#fff;border:1px solid var(--border);border-radius:16px;padding:16px">
          <div style="flex:1">
            <div style="font-size:12.5px;font-weight:700">숙소를 아직 안 정했어요</div>
            <div style="font-size:11.5px;color:var(--text-muted);margin-top:3px">AI 추천을 받거나 나중에 정해도 괜찮아요.</div>
          </div>
          <button type="button" class="ai-suggest-cta" id="stStayAiBtnNone">✨ AI로 숙소 추천받기</button>
        </div>
      </div>
      <div>
        <div class="field-label">여행 스타일</div>
        <div class="style-box">${sliderRows}</div>
      </div>
      <div id="settingsError" class="error-banner" style="display:none;margin:0"></div>
      <button class="btn btn-primary" id="settingsSaveBtn">저장</button>
    </div>
  `);

  // ---- 초기값 채우기 ----
  el("stName").value = t.name;
  el("stCity").value = t.city || "";
  el("stCountry").value = t.country || "";
  el("stStart").value = t.start_date;
  el("stEnd").value = t.end_date;
  const fOut = t.flight_out || {}, fIn = t.flight_in || {};
  el("stFlightOutDate").value = fOut.date || "";
  el("stFlightOutTime").value = fOut.time || "";
  el("stFlightOutAirport").value = fOut.airport_name || "";
  el("stFlightOutNote").value = fOut.note || "";
  el("stFlightInDate").value = fIn.date || "";
  el("stFlightInTime").value = fIn.time || "";
  el("stFlightInAirport").value = fIn.airport_name || "";
  el("stFlightInNote").value = fIn.note || "";

  let flightOutAirportGeo = { name: fOut.airport_name || "", address: fOut.airport_address || "", lat: fOut.lat ?? null, lng: fOut.lng ?? null };
  let flightInAirportGeo = { name: fIn.airport_name || "", address: fIn.airport_address || "", lat: fIn.lat ?? null, lng: fIn.lng ?? null };
  attachPlaceAutocomplete(el("stFlightOutAirport"), (geo) => { flightOutAirportGeo = geo; });
  attachPlaceAutocomplete(el("stFlightInAirport"), (geo) => { flightInAirportGeo = geo; });

  const styleVal = { rest: 40, food: 75, sight: 60, shop: 30, ...(t.style || {}) };
  Object.keys(styleTags).forEach((key) => {
    el(`stS_${key}`).value = styleVal[key];
    el(`stSVal_${key}`).textContent = styleVal[key];
    el(`stS_${key}`).addEventListener("input", () => { el(`stSVal_${key}`).textContent = el(`stS_${key}`).value; });
  });

  let stayMode = (t.accommodation && t.accommodation.mode) || "single";
  const stayAiNights = new Set();
  const acc = t.accommodation || {};
  el("stStaySingleInput").value = acc.single || "";
  let staySingleGeo = { address: acc.single_address || "", lat: acc.single_lat ?? null, lng: acc.single_lng ?? null };
  const nightlyGeo = { ...(acc.nightly_geo || {}) };
  attachPlaceAutocomplete(el("stStaySingleInput"), (geo) => { staySingleGeo = geo; });

  function setStayModeUI(mode) {
    stayMode = mode;
    document.querySelectorAll("#stStayTabs .seg-tab").forEach((b) => b.classList.toggle("active", b.dataset.mode === mode));
    el("stStaySingle").style.display = mode === "single" ? "" : "none";
    el("stStayNightly").style.display = mode === "nightly" ? "flex" : "none";
    el("stStayAiBtnNightly").style.display = mode === "nightly" ? "" : "none";
    el("stStayNone").style.display = mode === "none" ? "flex" : "none";
    if (mode === "nightly") renderStNightlyRows();
  }
  document.querySelectorAll("#stStayTabs .seg-tab").forEach((b) => {
    b.classList.toggle("active", b.dataset.mode === stayMode);
    b.addEventListener("click", () => setStayModeUI(b.dataset.mode));
  });

  function renderStNightlyRows(suggestions = {}) {
    const wrap = el("stStayNightly");
    const existing = {};
    wrap.querySelectorAll("input").forEach((inp) => { existing[inp.dataset.night] = inp.value; });
    wrap.innerHTML = "";
    const start = el("stStart").value, end = el("stEnd").value;
    if (!start || !end || end < start) {
      wrap.innerHTML = '<div style="font-size:11.5px;color:var(--text-muted)">날짜를 먼저 확인해주세요.</div>';
      return;
    }
    const nights = Math.round((new Date(end) - new Date(start)) / 86400000);
    const savedNightly = (t.accommodation && t.accommodation.nightly) || {};
    for (let n = 1; n <= nights; n++) {
      const d = new Date(start + "T00:00:00");
      d.setDate(d.getDate() + (n - 1));
      const dateLabel = `${d.getMonth() + 1}.${d.getDate()}`;
      const dc = dayColor(n);
      const isAi = stayAiNights.has(n);
      const row = document.createElement("div");
      row.className = "night-row";
      row.innerHTML = `
        <span class="nlabel"><span class="dot" style="background:${dc.base}"></span><b style="font-size:11.5px;color:var(--text-secondary)">${n}박</b><span style="font-size:10.5px;color:#A8A292">${dateLabel}</span></span>
        <input data-night="${n}" placeholder="숙소 이름 또는 지역">
        ${isAi ? '<span class="badge badge-ai">AI 추천</span>' : ""}
      `;
      const input = row.querySelector("input");
      const existingVal = existing[n];
      input.value = existingVal !== undefined && existingVal !== "" ? existingVal : (suggestions[n] || savedNightly[n] || "");
      input.addEventListener("input", () => {
        stayAiNights.delete(n);
        delete nightlyGeo[n];
        row.querySelector(".badge-ai")?.remove();
      });
      attachPlaceAutocomplete(input, (geo) => {
        nightlyGeo[n] = geo;
        stayAiNights.delete(n);
        row.querySelector(".badge-ai")?.remove();
      });
      wrap.appendChild(row);
    }
  }

  setStayModeUI(stayMode);

  async function suggestSt(btn) {
    const city = el("stCity").value.trim();
    const start = el("stStart").value, end = el("stEnd").value;
    if (!city || !start || !end) {
      el("settingsError").style.display = "";
      el("settingsError").textContent = "숙소 추천을 받으려면 도시와 날짜를 먼저 입력해주세요.";
      return;
    }
    const originalLabel = btn.textContent;
    btn.disabled = true;
    btn.textContent = "추천을 찾는 중...";
    try {
      const style = { rest: +el("stS_rest").value, food: +el("stS_food").value, sight: +el("stS_sight").value, shop: +el("stS_shop").value };
      const { nightly } = await apiFetch("/api/accommodation/suggest", {
        method: "POST",
        body: JSON.stringify({ city, country: el("stCountry").value.trim(), start_date: start, end_date: end, style })
      });
      Object.keys(nightly).forEach((n) => stayAiNights.add(Number(n)));
      setStayModeUI("nightly");
      renderStNightlyRows(nightly);
    } catch (err) {
      el("settingsError").style.display = "";
      el("settingsError").textContent = err.message;
    } finally {
      btn.disabled = false;
      btn.textContent = originalLabel;
    }
  }
  el("stStayAiBtnNightly").addEventListener("click", () => suggestSt(el("stStayAiBtnNightly")));
  el("stStayAiBtnNone").addEventListener("click", () => suggestSt(el("stStayAiBtnNone")));

  el("settingsSaveBtn").addEventListener("click", async () => {
    const name = el("stName").value.trim();
    const start = el("stStart").value, end = el("stEnd").value;
    const errBox = el("settingsError");
    if (!name || !start || !end) {
      errBox.style.display = ""; errBox.textContent = "여행 이름과 날짜는 필수예요.";
      return;
    }
    if (end < start) {
      errBox.style.display = ""; errBox.textContent = "오는 날은 가는 날보다 늦어야 해요.";
      return;
    }

    let accommodation = { mode: stayMode };
    if (stayMode === "single") {
      accommodation.single = el("stStaySingleInput").value.trim();
      accommodation.single_address = staySingleGeo.address || "";
      accommodation.single_lat = staySingleGeo.lat;
      accommodation.single_lng = staySingleGeo.lng;
    } else if (stayMode === "nightly") {
      accommodation.nightly = {};
      accommodation.nightly_geo = {};
      el("stStayNightly").querySelectorAll("input").forEach((i) => {
        const n = i.dataset.night;
        accommodation.nightly[n] = i.value.trim();
        if (nightlyGeo[n]) accommodation.nightly_geo[n] = nightlyGeo[n];
      });
    }
    const flight_out = {
      date: el("stFlightOutDate").value, time: el("stFlightOutTime").value, note: el("stFlightOutNote").value.trim(),
      airport_name: flightOutAirportGeo.name || el("stFlightOutAirport").value.trim(),
      airport_address: flightOutAirportGeo.address || "",
      lat: flightOutAirportGeo.lat, lng: flightOutAirportGeo.lng
    };
    const flight_in = {
      date: el("stFlightInDate").value, time: el("stFlightInTime").value, note: el("stFlightInNote").value.trim(),
      airport_name: flightInAirportGeo.name || el("stFlightInAirport").value.trim(),
      airport_address: flightInAirportGeo.address || "",
      lat: flightInAirportGeo.lat, lng: flightInAirportGeo.lng
    };
    const style = { rest: +el("stS_rest").value, food: +el("stS_food").value, sight: +el("stS_sight").value, shop: +el("stS_shop").value };

    el("settingsSaveBtn").disabled = true;
    try {
      const { movedItemCount } = await apiFetch(`/api/trips/${TRIP_CODE}`, {
        method: "PUT",
        body: JSON.stringify({
          name, city: el("stCity").value.trim(), country: el("stCountry").value.trim(),
          start_date: start, end_date: end, flight_out, flight_in, accommodation, style
        })
      });
      await refreshState();
      A.activeDay = Math.min(A.activeDay, daysCount());
      if (A.mapFilter > daysCount()) A.mapFilter = 0;
      closeSheet();
      renderHeader();
      renderCurrentScreen();
      if (movedItemCount > 0) showToast(`기간이 줄어들어 ${movedItemCount}개 일정이 마지막 날로 이동했어요`);
    } catch (err) {
      errBox.style.display = ""; errBox.textContent = err.message;
      el("settingsSaveBtn").disabled = false;
    }
  });
}

// 일정 카드의 "⋯" 버튼 → 수정/삭제를 고르는 작은 액션시트
// 항공편/숙소(move/stay)는 여행 설정에서 자동으로 채워 넣는 항목이라(설정 저장할 때마다 다시
// 만들어짐) 여기서 개별 수정/삭제를 허용하면 다음 설정 저장 때 되살아나 혼란스럽다. 대신 설정으로 보낸다.
function openItemActionSheet(item) {
  if (item.category === "move" || item.category === "stay") {
    const sheet = openSheet(`
      <div class="sheet-grab"></div>
      <div class="sheet-title">${escapeHtml(item.place_name)}</div>
      <div class="sheet-desc">항공편/숙소는 여행 설정에서 관리돼요. 설정을 바꾸면 이 항목도 자동으로 업데이트돼요.</div>
      <div style="display:flex;flex-direction:column;gap:10px;margin-top:14px">
        <button type="button" class="btn btn-outline" id="itemActionOpenSettings" style="padding:14px;font-size:13px">⚙ 여행 설정 열기</button>
      </div>
    `);
    sheet.querySelector("#itemActionOpenSettings").addEventListener("click", () => { closeSheet(); openSettingsSheet(); });
    return;
  }
  const sheet = openSheet(`
    <div class="sheet-grab"></div>
    <div class="sheet-title">${escapeHtml(item.place_name)}</div>
    <div class="sheet-desc">이 일정을 수정하거나 삭제할 수 있어요.</div>
    <div style="display:flex;flex-direction:column;gap:10px;margin-top:14px">
      ${navLinkHtml(item, "btn btn-outline nav-sheet-btn", "🧭 구글 지도로 길찾기")}
      <label class="btn btn-outline ticket-add" style="padding:14px;font-size:13px;text-align:center;cursor:pointer">📎 티켓·바우처 올리기 (PDF, 이미지)<input type="file" id="itemTicketInput" accept="application/pdf,image/png,image/jpeg,image/webp" hidden></label>
      ${(item.tickets || []).map((t) => `<div class="ticket-row"><button type="button" class="ticket-btn" data-ticket="${t.id}">📎 ${escapeHtml(t.file_name)}</button><button type="button" class="ticket-del" data-del="${t.id}" aria-label="${escapeHtml(t.file_name)} 삭제">🗑</button></div>`).join("")}
      ${item.category !== "transit" ? '<button type="button" class="btn btn-outline" id="itemActionHours" style="padding:14px;font-size:13px">🕒 영업시간 확인</button><div id="itemHoursBox" style="display:none"></div>' : ""}
      <button type="button" class="btn btn-outline" id="itemActionEdit" style="padding:14px;font-size:13px">✎ 수정하기</button>
      <button type="button" class="btn btn-outline" id="itemActionToCandidate" style="padding:14px;font-size:13px;color:#6a5cc9;border-color:#7C6FD6">⭐ 후보로 보내기</button>
      <button type="button" class="btn btn-outline" id="itemActionDelete" style="padding:14px;font-size:13px;color:var(--diff-del-badge-fg);border-color:var(--diff-del-border)">🗑 삭제하기</button>
    </div>
  `);
  const hoursBtn = sheet.querySelector("#itemActionHours");
  if (hoursBtn) hoursBtn.addEventListener("click", () => showItemHours(item, hoursBtn, sheet.querySelector("#itemHoursBox")));
  sheet.querySelector("#itemTicketInput").addEventListener("change", (e) => uploadTicket(item, e.target.files[0], e.target));
  sheet.querySelectorAll(".ticket-del").forEach((b) => b.addEventListener("click", () => deleteTicket(item, b.dataset.del)));
  sheet.querySelector("#itemActionEdit").addEventListener("click", () => openPlaceFormSheet({ mode: "edit", item }));
  sheet.querySelector("#itemActionToCandidate").addEventListener("click", () => sendItemToCandidate(item));
  sheet.querySelector("#itemActionDelete").addEventListener("click", () => confirmDeleteItem(item));
}

// 구글 영업시간을 불러와 이 일정의 날짜·시작시각에 열려 있는지 알려준다(요일별 정기휴무 확인용).
// 크리스마스 같은 공휴일 특별 영업은 구글에 날짜가 가까워져야 올라오므로 안내 문구를 함께 단다.
async function showItemHours(item, btn, box) {
  btn.disabled = true;
  btn.textContent = "🕒 영업시간 불러오는 중…";
  let info = null;
  try {
    await loadGoogleMaps();
    info = await fetchOpeningHours(item.place_name + (item.address ? " " + item.address : ""), item.lat, item.lng, item.day_date || dayDate(item.day_index), fmtTime(item.start_time));
  } catch (_) {}
  btn.style.display = "none";
  box.style.display = "";
  if (!info || (!info.weekdayText.length && !info.status)) {
    box.innerHTML = '<div class="hours-box"><div class="hours-msg">구글에 등록된 영업시간이 없어요.</div></div>';
    return;
  }
  const date = item.day_date || dayDate(item.day_index);
  const wd = new Date(date + "T00:00:00").getDay(); // 0=일
  const lineIdx = (wd + 6) % 7; // weekday_text는 월요일부터 시작
  let verdict = "";
  if (info.status === "CLOSED_PERMANENTLY") verdict = '<div class="hours-verdict bad">⚠️ 폐업한 곳으로 나와요. 다른 장소로 바꾸는 걸 추천해요</div>';
  else if (info.status === "CLOSED_TEMPORARILY") verdict = '<div class="hours-verdict bad">⚠️ 임시 휴업 중으로 나와요</div>';
  else if (info.openAt === false) verdict = `<div class="hours-verdict bad">⚠️ ${fmtDate(date)}${item.start_time ? " " + fmtTime(item.start_time) : ""}에는 영업하지 않아요</div>`;
  else if (info.openAt === true) verdict = `<div class="hours-verdict ok">✅ ${fmtDate(date)} ${fmtTime(item.start_time)}에 영업 중이에요</div>`;
  box.innerHTML = `<div class="hours-box">
    ${verdict}
    ${info.weekdayText.map((t, i) => `<div class="hours-line${i === lineIdx ? " today" : ""}">${escapeHtml(t)}</div>`).join("")}
    <div class="hours-note">공휴일(예: 12/25, 1/1) 특별 영업시간은 날짜가 가까워져야 반영될 수 있어요.</div>
  </div>`;
}

// 일정 항목을 후보(위시리스트)로 되돌린다(promote의 반대). 서버가 trip_candidates에 옮기고 일정에서 삭제한다.
async function sendItemToCandidate(item) {
  try {
    await apiFetch(`/api/trips/${TRIP_CODE}/items/${item.id}/to-candidate`, { method: "POST" });
    await refreshState();
    closeSheet();
    renderCurrentScreen();
    showToast("후보로 보냈어요");
  } catch (err) {
    alert(err.message);
  }
}

async function confirmDeleteItem(item) {
  if (!confirm(`"${item.place_name}" 일정을 삭제할까요?`)) return;
  try {
    await apiFetch(`/api/trips/${TRIP_CODE}/items/${item.id}`, { method: "DELETE" });
    await refreshState();
    closeSheet();
    renderCurrentScreen();
  } catch (err) {
    alert(err.message);
  }
}

// 장소 추가/수정 시트 (두 모드가 폼 구조를 그대로 공유한다)
function openPlaceFormSheet({ mode, dayIndex, item, added = false }) {
  const isEdit = mode === "edit";
  // stay/move(숙소/항공편)는 여행 설정에서 자동으로 관리되는 항목이라 여기서 수동으로 고를 수 없게 뺀다.
  const catOptions = Object.entries(CATEGORIES)
    .filter(([key]) => key !== "stay" && key !== "move")
    .map(([key, c]) => `<option value="${key}" ${isEdit && item.category === key ? "selected" : ""}>${c.emoji} ${c.label}</option>`)
    .join("");
  const selectedDay = isEdit ? item.day_index : dayIndex;
  const dayOptions = Array.from({ length: daysCount() }, (_, i) => i + 1)
    .map((d) => `<option value="${d}" ${d === selectedDay ? "selected" : ""}>Day ${d} · ${fmtDate(dayDate(d))}</option>`)
    .join("");
  const title = isEdit ? "일정 수정" : (added ? "지금 여기 추가" : "장소 추가");
  const desc = isEdit ? "장소 정보를 수정해요." : (added ? "즉흥 방문 기록으로 바로 체크인돼요" : "일정에 새 장소를 추가해요");
  const submitLabel = isEdit ? "저장하기" : (added ? "지금 체크인" : "추가하기");

  const sheet = openSheet(`
    <div class="sheet-grab"></div>
    <div class="sheet-title">${title}</div>
    <div class="sheet-desc">${desc}</div>
    <div style="display:flex;flex-direction:column;gap:12px;margin-top:14px">
      <div>
        <div class="field-label">장소</div>
        <input class="field-input" id="placePlaceInput" placeholder="장소명 검색" value="${isEdit ? escapeHtml(item.place_name) : ""}">
        <div class="field-hint" id="placePinHint"></div>
      </div>
      <div style="display:flex;gap:10px">
        <div style="flex:1">
          <div class="field-label">일차</div>
          <select class="field-input" id="placeDaySelect">${dayOptions}</select>
        </div>
        <div style="flex:1">
          <div class="field-label">카테고리</div>
          <select class="field-input" id="placeCatSelect">${catOptions}</select>
        </div>
      </div>
      <div style="display:flex;gap:10px">
        <div style="flex:1">
          <div class="field-label">시작 시간</div>
          <input type="time" class="field-input" id="placeTimeInput" value="${isEdit ? fmtTime(item.start_time) : ""}">
        </div>
        <div style="flex:1">
          <div class="field-label">체류 시간(분)</div>
          <input type="number" min="0" step="10" class="field-input" id="placeDurInput" placeholder="예: 90" value="${isEdit && item.duration_minutes ? item.duration_minutes : ""}">
        </div>
      </div>
      <div id="placeArrivalBox" class="arrival-box">
        <div class="field-label">🏁 도착지 <span style="color:var(--text-disabled);font-weight:500">(열차·버스 등 · 위 장소는 출발지)</span></div>
        <div style="display:flex;gap:10px">
          <div style="flex:2">
            <input class="field-input" id="placeToInput" placeholder="예: 세비야 산타 후스타역" value="${isEdit ? escapeHtml(item.to_place_name || "") : ""}">
            <div class="field-hint" id="placeToHint"></div>
          </div>
          <div style="flex:1">
            <input type="time" class="field-input" id="placeArriveInput" aria-label="도착 시간" value="${isEdit ? fmtTime(item.arrive_time) : ""}">
          </div>
        </div>
      </div>
      <div>
        <div class="field-label">메모 <span style="color:var(--text-disabled);font-weight:500">(선택)</span></div>
        <textarea class="field-input" id="placeNotesInput" rows="2" style="resize:vertical">${isEdit ? escapeHtml(item.notes || "") : ""}</textarea>
      </div>
      <div style="display:flex;gap:10px">
        <div style="flex:1">
          <div class="field-label">예약</div>
          <select class="field-input" id="placeBookSelect">
            <option value="">필요 없음</option>
            <option value="needed" ${isEdit && item.booking_status === "needed" ? "selected" : ""}>⏳ 예약 필요</option>
            <option value="booked" ${isEdit && item.booking_status === "booked" ? "selected" : ""}>✅ 예약 완료</option>
          </select>
        </div>
        <div style="flex:2">
          <div class="field-label">예약 정보 <span style="color:var(--text-disabled);font-weight:500">(선택)</span></div>
          <input class="field-input" id="placeBookInfo" placeholder="예약번호 · 입장 08:30 · 링크" value="${isEdit ? escapeHtml(item.booking_info || "") : ""}">
        </div>
      </div>
      <div id="placeSheetError" class="error-banner" style="display:none;margin:0"></div>
      <button class="btn btn-primary" id="placeSheetSubmit">${submitLabel}</button>
    </div>
  `);

  let picked = isEdit
    ? { name: item.place_name, address: item.address || "", lat: item.lat, lng: item.lng }
    : { name: "", address: "", lat: null, lng: null };
  const input = el("placePlaceInput");
  const hint = el("placePinHint");

  // 좌표가 붙은 장소명. 입력값이 여기서 벗어나면 좌표는 더 이상 그 이름의 것이 아니다.
  let pinnedName = picked.lat != null ? picked.name : "";

  function renderPinHint() {
    const hasPin = picked.lat != null;
    hint.textContent = hasPin ? "📍 지도 위치가 지정됐어요" : "검색 목록에서 골라야 지도에 표시돼요";
    hint.classList.toggle("ok", hasPin);
  }
  renderPinHint();

  // 수정 시트에서 이름만 손으로 고쳐도 좌표는 이전 장소 것이 그대로 남아, 저장하면 핀이 엉뚱한 곳에
  // 찍혔다. 그래서 입력값이 '좌표가 붙은 이름'과 달라지는 순간 좌표를 버린다(이름만 저장 = 핀 없음).
  input.addEventListener("input", () => {
    picked.name = input.value;
    if (picked.lat != null && input.value.trim() !== pinnedName.trim()) {
      picked.address = ""; picked.lat = null; picked.lng = null;
      pinnedName = "";
    }
    renderPinHint();
  });

  if (mapsReady()) {
    const ac = new google.maps.places.Autocomplete(input, { fields: ["name", "formatted_address", "geometry"] });
    ac.addListener("place_changed", () => {
      const place = ac.getPlace();
      if (!place.geometry) return;
      picked = {
        name: place.name || input.value,
        address: place.formatted_address || "",
        lat: place.geometry.location.lat(),
        lng: place.geometry.location.lng()
      };
      pinnedName = picked.name; // input.value 대입보다 먼저 — 뒤따르는 input 이벤트가 좌표를 버리지 않게
      input.value = picked.name;
      renderPinHint();
    });
  }

  // 도착지(교통 카테고리만). 장소 입력과 같은 규칙: 검색 목록에서 골라야 좌표가 붙는다.
  let toPicked = isEdit && item.to_place_name
    ? { name: item.to_place_name, address: item.to_address || "", lat: item.to_lat, lng: item.to_lng }
    : { name: "", address: "", lat: null, lng: null };
  let toPinnedName = toPicked.lat != null ? toPicked.name : "";
  const toInput = el("placeToInput");
  const toHint = el("placeToHint");
  function renderToHint() {
    const has = toPicked.lat != null;
    toHint.textContent = !toInput.value.trim() ? "" : has ? "📍 도착 위치가 지정됐어요" : "검색 목록에서 골라야 지도에 표시돼요";
    toHint.classList.toggle("ok", has);
  }
  function syncArrivalBox() {
    el("placeArrivalBox").hidden = el("placeCatSelect").value !== "transit";
  }
  renderToHint();
  syncArrivalBox();
  el("placeCatSelect").addEventListener("change", syncArrivalBox);
  toInput.addEventListener("input", () => {
    toPicked.name = toInput.value;
    if (toPicked.lat != null && toInput.value.trim() !== toPinnedName.trim()) {
      toPicked.address = ""; toPicked.lat = null; toPicked.lng = null;
      toPinnedName = "";
    }
    renderToHint();
  });
  if (mapsReady()) {
    const toAc = new google.maps.places.Autocomplete(toInput, { fields: ["name", "formatted_address", "geometry"] });
    toAc.addListener("place_changed", () => {
      const place = toAc.getPlace();
      if (!place.geometry) return;
      toPicked = { name: place.name || toInput.value, address: place.formatted_address || "", lat: place.geometry.location.lat(), lng: place.geometry.location.lng() };
      toPinnedName = toPicked.name;
      toInput.value = toPicked.name;
      renderToHint();
    });
  }

  sheet.querySelector("#placeSheetSubmit").addEventListener("click", async () => {
    const day = +el("placeDaySelect").value;
    const name = (picked.name || input.value).trim();
    if (!name) {
      const errBox = el("placeSheetError");
      errBox.style.display = ""; errBox.textContent = "장소명을 입력해주세요.";
      return;
    }
    const body = {
      day_index: day,
      day_date: dayDate(day),
      category: el("placeCatSelect").value,
      place_name: name,
      address: picked.address,
      lat: picked.lat,
      lng: picked.lng,
      start_time: el("placeTimeInput").value || null,
      duration_minutes: el("placeDurInput").value ? +el("placeDurInput").value : null,
      notes: el("placeNotesInput").value.trim(),
      booking_status: el("placeBookSelect").value || null,
      booking_info: el("placeBookInfo").value.trim()
    };
    const isTransit = body.category === "transit";
    const toName = isTransit ? (toPicked.name || toInput.value).trim() : "";
    Object.assign(body, {
      to_place_name: toName,
      to_address: toName ? toPicked.address : "",
      to_lat: toName ? toPicked.lat : null,
      to_lng: toName ? toPicked.lng : null,
      arrive_time: toName ? el("placeArriveInput").value || null : null
    });
    try {
      if (isEdit) {
        await apiFetch(`/api/trips/${TRIP_CODE}/items/${item.id}`, { method: "PUT", body: JSON.stringify(body) });
      } else {
        body.is_added = added;
        const { item: newItem } = await apiFetch(`/api/trips/${TRIP_CODE}/items`, { method: "POST", body: JSON.stringify(body) });
        if (added) {
          await apiFetch(`/api/trips/${TRIP_CODE}/items/${newItem.id}/status`, {
            method: "PATCH",
            body: JSON.stringify({ client_id: getClientId(), status: "visited" })
          });
        }
      }
      await refreshState();
      closeSheet();
      renderCurrentScreen();
    } catch (err) {
      const errBox = el("placeSheetError");
      errBox.style.display = ""; errBox.textContent = err.message;
    }
  });
}

// ---------------- 준비물 ----------------
// section별 마감은 출발일(귀국 전은 귀국일) 기준 상대 일수. 서버 trip_checklist.section과 같은 키.
const CHECK_SECTIONS = [
  { key: "docs", emoji: "📄", label: "서류·예약", offset: -30, dueLabel: "출발 한 달 전까지" },
  { key: "money", emoji: "💳", label: "돈·통신", offset: -7, dueLabel: "출발 1주 전까지" },
  { key: "pack", emoji: "🧳", label: "짐 싸기", offset: -2, dueLabel: "출발 2일 전까지" },
  { key: "day", emoji: "✈️", label: "출발 당일", offset: 0, dueLabel: "출발 당일" },
  { key: "return", emoji: "🏠", label: "귀국 전", offset: 0, fromEnd: true, dueLabel: "귀국 당일" }
];
function addDaysIso(iso, n) {
  const d = new Date(iso + "T00:00:00");
  d.setDate(d.getDate() + n);
  return toLocalIso(d);
}
function daysBetween(a, b) {
  return Math.round((new Date(b + "T00:00:00") - new Date(a + "T00:00:00")) / 86400000);
}

function renderPrepScreen() {
  const t = A.tripState.trip;
  const list = A.tripState.checklist || [];
  const today = todayIso();
  const toStart = daysBetween(today, t.start_date);
  const done = list.filter((c) => c.done).length;
  const pct = list.length ? Math.round((done / list.length) * 100) : 0;

  const ddayText = toStart > 0 ? `출발까지 D-${toStart}` : toStart === 0 ? "오늘 출발! ✈️" : today <= t.end_date ? "여행 중" : "여행 완료";
  const summary = `
    <div class="budget-card">
      <div class="prep-dday">${ddayText}</div>
      <div class="prep-dday-sub">${fmtDate(t.start_date)} 출발 · ${list.length ? `${list.length}개 중 ${done}개 준비 완료` : "준비할 것들을 체크해보세요"}</div>
      ${list.length ? `<div class="budget-bar"><div class="budget-bar-fill" style="width:${pct}%;background:var(--day-3)"></div></div>
      <div class="budget-bar-caption">${pct === 100 ? "모두 준비됐어요! 즐거운 여행 되세요 🎉" : `${pct}% 준비됨 · 동행자와 함께 체크돼요`}</div>` : ""}
    </div>`;

  // 일정 카드에 '예약 필요/예약 완료'를 표시한 장소들을 모아 보여준다(누르면 그날 일정으로 이동).
  const bookItems = A.tripState.items.filter((i) => i.booking_status).sort((a, b) => a.day_index - b.day_index || a.sort_order - b.sort_order);
  const needBook = bookItems.filter((i) => i.booking_status === "needed");
  const bookCard = bookItems.length ? `
    <div class="budget-section">
      <div class="check-sec-head">
        <span class="check-sec-title">🎫 예약 현황</span>
        <span class="check-sec-due">일정 카드에서 예약 상태를 바꿀 수 있어요${needBook.length ? "" : '<span class="check-tag ok">완료</span>'}</span>
        <span class="check-sec-count">${bookItems.length - needBook.length}/${bookItems.length}</span>
      </div>
      <div class="check-list">
        ${needBook.map((i) => `
          <div class="check-row book-row" data-day="${i.day_index}">
            <span class="badge badge-needbook" style="flex-shrink:0">⏳</span>
            <div class="check-body"><div class="check-title">${escapeHtml(i.place_name)}</div>
              <div class="check-note">Day ${i.day_index} · ${fmtDate(i.day_date || dayDate(i.day_index))}${i.start_time ? " " + fmtTime(i.start_time) : ""}</div></div>
          </div>`).join("") || '<div class="check-note" style="padding:4px 2px">모든 예약을 마쳤어요 🎉</div>'}
      </div>
    </div>` : "";

  if (!list.length) {
    el("prepInner").innerHTML = `${summary}${bookCard}
      <div class="budget-card" style="text-align:center">
        <div style="font-size:30px">🧳</div>
        <div style="font-weight:800;margin-top:6px">아직 준비물 목록이 없어요</div>
        <div class="sheet-desc" style="margin:4px 0 14px">여권·국제운전면허증·환전처럼 ${t.country ? escapeHtml(t.country) + " " : ""}여행에 필요한 기본 항목을 시기별로 채워드려요.</div>
        <button class="btn btn-primary" id="checkSeedBtn" style="width:100%">기본 준비물 불러오기</button>
      </div>
      <button class="add-item-btn check-add" data-section="pack">＋ 직접 추가</button>`;
  } else {
    const byId = Object.fromEntries((A.tripState.participants || []).map((p) => [p.id, p]));
    const sections = CHECK_SECTIONS.map((sec) => {
      const rows = list.filter((c) => c.section === sec.key);
      const left = rows.filter((c) => !c.done).length;
      const due = addDaysIso(sec.fromEnd ? t.end_date : t.start_date, sec.offset);
      const untilDue = daysBetween(today, due);
      let tag = "";
      if (rows.length && !left) tag = '<span class="check-tag ok">완료</span>';
      else if (left && untilDue < 0) tag = '<span class="check-tag late">마감 지남</span>';
      else if (left && untilDue <= 3) tag = `<span class="check-tag soon">${untilDue === 0 ? "오늘까지" : `D-${untilDue}`}</span>`;
      const rowsHtml = rows.map((c) => {
        const by = c.done && c.done_by ? byId[c.done_by] : null;
        return `
          <div class="check-row ${c.done ? "done" : ""}" data-id="${c.id}">
            <button type="button" class="check-box" aria-label="${c.done ? "체크 해제" : "체크"}">✓</button>
            <div class="check-body">
              <div class="check-title">${escapeHtml(c.title)}</div>
              ${c.note ? `<div class="check-note">${escapeHtml(c.note)}</div>` : ""}
            </div>
            ${by ? `<span class="avatar check-by" style="background:${by.color}" title="${escapeHtml(by.name)}">${initials(by.name)}</span>` : ""}
          </div>`;
      }).join("");
      return `
        <div class="budget-section">
          <div class="check-sec-head">
            <span class="check-sec-title">${sec.emoji} ${sec.label}</span>
            <span class="check-sec-due">${sec.dueLabel} · ${fmtDate(due)}${tag}</span>
            <span class="check-sec-count">${rows.length - left}/${rows.length}</span>
          </div>
          <div class="check-list">
            ${rowsHtml}
            <button class="check-add" data-section="${sec.key}">＋ 추가</button>
          </div>
        </div>`;
    }).join("");
    el("prepInner").innerHTML = summary + bookCard + sections;
  }
  el("prepInner").querySelectorAll(".book-row").forEach((row) => {
    row.addEventListener("click", () => { A.activeDay = +row.dataset.day; showScreen("edit"); });
  });

  const seedBtn = el("checkSeedBtn");
  if (seedBtn) seedBtn.addEventListener("click", async () => {
    seedBtn.disabled = true;
    try {
      await apiFetch(`/api/trips/${TRIP_CODE}/checklist/seed`, { method: "POST" });
    } catch (err) {
      showToast(err.message); // 409(동행자가 먼저 불러옴)여도 아래 새로고침으로 그 목록이 보인다
    }
    await refreshState();
    renderCurrentScreen();
  });
  el("prepInner").querySelectorAll(".check-add").forEach((btn) => {
    btn.addEventListener("click", () => openChecklistSheet({ mode: "add", section: btn.dataset.section }));
  });
  el("prepInner").querySelectorAll(".check-row:not(.book-row)").forEach((row) => {
    const item = list.find((c) => c.id === row.dataset.id);
    row.querySelector(".check-box").addEventListener("click", () => toggleChecklistItem(item));
    row.querySelector(".check-body").addEventListener("click", () => openChecklistSheet({ mode: "edit", item }));
  });
}

// 체크는 바로 화면에 반영하고(낙관적 업데이트) 서버 저장이 실패하면 되돌린다.
async function toggleChecklistItem(item) {
  const prev = { done: item.done, done_by: item.done_by };
  item.done = !item.done;
  item.done_by = item.done ? myParticipant()?.id || null : null;
  renderPrepScreen();
  try {
    await apiFetch(`/api/trips/${TRIP_CODE}/checklist/${item.id}`, {
      method: "PUT",
      body: JSON.stringify({ done: item.done, client_id: getClientId() })
    });
    await refreshState();
  } catch (err) {
    Object.assign(item, prev);
    showToast(`저장하지 못했어요: ${err.message}`);
  }
  if (A.screen === "prep") renderPrepScreen();
}

function openChecklistSheet({ mode, item, section }) {
  const isEdit = mode === "edit";
  const cur = isEdit ? item.section : section || "pack";
  const secOptions = CHECK_SECTIONS
    .map((sec) => `<option value="${sec.key}" ${cur === sec.key ? "selected" : ""}>${sec.emoji} ${sec.label}</option>`)
    .join("");
  const sheet = openSheet(`
    <div class="sheet-grab"></div>
    <div class="sheet-title">${isEdit ? "준비물 수정" : "준비물 추가"}</div>
    <div class="sheet-desc">동행자 모두에게 함께 보여요.</div>
    <div style="display:flex;flex-direction:column;gap:12px;margin-top:14px">
      <div>
        <div class="field-label">항목</div>
        <input class="field-input" id="chkTitleInput" placeholder="예: 우산, 카메라 배터리" value="${isEdit ? escapeHtml(item.title) : ""}">
      </div>
      <div>
        <div class="field-label">시기</div>
        <select class="field-input" id="chkSectionSelect">${secOptions}</select>
      </div>
      <div>
        <div class="field-label">메모 <span style="color:var(--text-disabled);font-weight:500">(선택)</span></div>
        <input class="field-input" id="chkNoteInput" placeholder="예: 면세점에서 사기" value="${isEdit ? escapeHtml(item.note || "") : ""}">
      </div>
      <div class="error-banner" id="chkSheetError" style="display:none"></div>
      <button class="btn btn-primary" id="chkSheetSubmit">${isEdit ? "저장하기" : "추가하기"}</button>
      ${isEdit ? '<button class="btn btn-outline" id="chkDeleteBtn" style="color:var(--danger,#E5484D)">삭제하기</button>' : ""}
    </div>
  `);
  if (!isEdit) setTimeout(() => el("chkTitleInput")?.focus(), 50);

  const fail = (msg) => { const e = el("chkSheetError"); e.style.display = ""; e.textContent = msg; };
  sheet.querySelector("#chkSheetSubmit").addEventListener("click", async () => {
    const title = el("chkTitleInput").value.trim();
    if (!title) return fail("항목 이름을 입력해주세요.");
    const body = { title, section: el("chkSectionSelect").value, note: el("chkNoteInput").value.trim() };
    try {
      if (isEdit) {
        await apiFetch(`/api/trips/${TRIP_CODE}/checklist/${item.id}`, { method: "PUT", body: JSON.stringify(body) });
      } else {
        await apiFetch(`/api/trips/${TRIP_CODE}/checklist`, { method: "POST", body: JSON.stringify(body) });
      }
      await refreshState();
      closeSheet();
      renderCurrentScreen();
    } catch (err) {
      fail(err.message);
    }
  });

  if (isEdit) {
    sheet.querySelector("#chkDeleteBtn").addEventListener("click", async () => {
      try {
        await apiFetch(`/api/trips/${TRIP_CODE}/checklist/${item.id}`, { method: "DELETE" });
        await refreshState();
        closeSheet();
        renderCurrentScreen();
        showToast("준비물을 삭제했어요");
      } catch (err) {
        fail(err.message);
      }
    });
  }
}

// ---------------- 경비 ----------------
function renderBudgetScreen() {
  const t = A.tripState.trip;
  const currency = t.currency || "KRW";
  const expenses = A.tripState.expenses || [];
  const total = expenses.reduce((s, e) => s + (Number(e.amount) || 0), 0);
  const budget = t.budget != null ? Number(t.budget) : null;
  const remaining = budget != null ? budget - total : null;
  const pct = budget && budget > 0 ? Math.min(100, Math.round((total / budget) * 100)) : 0;
  const over = budget != null && remaining < 0;

  // 외화 여행이면 원화 환산을 함께 보여준다. 환율은 비동기로 받아(12시간 캐시) 도착하면 다시 그린다.
  const rate = currency !== "KRW" && A.fx && A.fx.cur === currency ? A.fx.rate : null;
  if (currency !== "KRW" && !rate && !(A.fx && A.fx.cur === currency && A.fx.failed)) {
    fetchFxRate(currency).then((r) => {
      A.fx = r ? { cur: currency, rate: r } : { cur: currency, failed: true };
      if (r && A.screen === "budget") renderBudgetScreen();
    });
  }
  const krw = (n) => (rate ? `<div class="fx-sub">≈ ${fmtMoney(n * rate, "KRW")}</div>` : "");

  // 카테고리별 합계
  const byCat = {};
  for (const e of expenses) {
    const key = EXPENSE_CATEGORIES[e.category] ? e.category : "etc";
    byCat[key] = (byCat[key] || 0) + (Number(e.amount) || 0);
  }
  const catRows = Object.entries(byCat)
    .sort((a, b) => b[1] - a[1])
    .map(([key, sum]) => {
      const c = EXPENSE_CATEGORIES[key];
      const w = total > 0 ? Math.round((sum / total) * 100) : 0;
      return `
        <div class="cat-row">
          <div class="cat-head"><span>${c.emoji} ${c.label}</span><span class="cat-amt">${fmtMoney(sum, currency)} · ${w}%</span></div>
          <div class="cat-bar"><div class="cat-bar-fill" style="width:${w}%"></div></div>
        </div>`;
    })
    .join("");

  // 지출 목록 (최근 날짜/등록 순)
  const sorted = [...expenses].sort((a, b) => {
    const da = a.spent_on || "", db = b.spent_on || "";
    if (da !== db) return db.localeCompare(da);
    return (b.created_at || "").localeCompare(a.created_at || "");
  });
  const listHtml = sorted.length
    ? sorted.map((e) => {
        const c = EXPENSE_CATEGORIES[e.category] || EXPENSE_CATEGORIES.etc;
        const dateLabel = e.spent_on ? fmtDate(e.spent_on) : "날짜 미정";
        return `
          <div class="expense-row" data-id="${e.id}">
            <div class="icon-tile" style="background:var(--surface-soft-2)">${c.emoji}</div>
            <div style="flex:1;min-width:0">
              <div class="expense-title">${escapeHtml(e.title)}</div>
              <div class="expense-meta">${c.label} · ${dateLabel}</div>
            </div>
            <div class="expense-amt">${fmtMoney(e.amount, currency)}${krw(Number(e.amount) || 0)}</div>
          </div>`;
      }).join("")
    : '<div class="empty-state">아직 지출 기록이 없어요.<br>아래 버튼으로 지출을 추가해보세요.</div>';

  const summaryTop = budget != null
    ? `
      <div class="budget-figures">
        <div><div class="bf-label">예산</div><div class="bf-value">${fmtMoney(budget, currency)}</div>${krw(budget)}</div>
        <div><div class="bf-label">쓴 돈</div><div class="bf-value">${fmtMoney(total, currency)}</div>${krw(total)}</div>
        <div><div class="bf-label">${over ? "초과" : "남은 돈"}</div><div class="bf-value" style="color:${over ? "var(--diff-del-badge-fg)" : "var(--text-primary)"}">${fmtMoney(Math.abs(remaining), currency)}</div>${krw(Math.abs(remaining))}</div>
      </div>
      <div class="budget-bar"><div class="budget-bar-fill" style="width:${pct}%;background:${over ? "var(--diff-del-badge-fg)" : "var(--day-1)"}"></div></div>
      <div class="budget-bar-caption">${over ? `예산보다 ${fmtMoney(Math.abs(remaining), currency)} 더 썼어요` : `${pct}% 사용`}</div>`
    : `
      <div class="budget-figures">
        <div><div class="bf-label">쓴 돈</div><div class="bf-value">${fmtMoney(total, currency)}</div>${krw(total)}</div>
      </div>
      <div class="budget-bar-caption">예산을 설정하면 남은 돈을 추적할 수 있어요.</div>`;

  const fxCaption = rate ? `<div class="fx-caption">1 ${currency} ≈ ${fmtMoney(rate, "KRW")} · 실시간 환율 기준 참고값</div>` : "";

  el("budgetInner").innerHTML = `
    <div class="budget-card">
      <div class="budget-card-head">
        <div class="budget-card-title">여행 경비</div>
        <button type="button" class="btn btn-outline" id="editBudgetBtn" style="padding:6px 10px;font-size:12px">예산 설정</button>
      </div>
      ${summaryTop}
      ${fxCaption}
    </div>

    ${catRows ? `<div class="budget-section"><div class="budget-section-title">카테고리별</div>${catRows}</div>` : ""}

    <div class="budget-section">
      <div class="budget-section-title">지출 내역 <span style="color:var(--text-muted);font-weight:500">(${expenses.length})</span></div>
      <div class="expense-list">${listHtml}</div>
    </div>

    <button class="add-item-btn" id="addExpenseBtn">＋ 지출 추가</button>
  `;

  el("editBudgetBtn").addEventListener("click", openBudgetSheet);
  el("addExpenseBtn").addEventListener("click", () => openExpenseSheet({ mode: "add" }));
  el("budgetInner").querySelectorAll(".expense-row").forEach((row) => {
    row.addEventListener("click", () => {
      const exp = (A.tripState.expenses || []).find((e) => e.id === row.dataset.id);
      if (exp) openExpenseSheet({ mode: "edit", expense: exp });
    });
  });
}

function openBudgetSheet() {
  const t = A.tripState.trip;
  const curOptions = CURRENCIES
    .map((c) => `<option value="${c}" ${(t.currency || "KRW") === c ? "selected" : ""}>${c}</option>`)
    .join("");
  const sheet = openSheet(`
    <div class="sheet-grab"></div>
    <div class="sheet-title">예산 설정</div>
    <div class="sheet-desc">여행 전체 예산과 통화를 정해요.</div>
    <div style="display:flex;flex-direction:column;gap:12px;margin-top:14px">
      <div style="display:flex;gap:10px">
        <div style="flex:2">
          <div class="field-label">예산 총액</div>
          <input type="number" inputmode="numeric" min="0" class="field-input" id="budgetAmountInput" placeholder="예: 1000000" value="${t.budget != null ? Number(t.budget) : ""}">
        </div>
        <div style="flex:1">
          <div class="field-label">통화</div>
          <select class="field-input" id="budgetCurrencySelect">${curOptions}</select>
        </div>
      </div>
      <div class="error-banner" id="budgetSheetError" style="display:none"></div>
      <button class="btn btn-primary" id="budgetSheetSubmit">저장하기</button>
    </div>
  `);
  sheet.querySelector("#budgetSheetSubmit").addEventListener("click", async () => {
    const raw = el("budgetAmountInput").value.trim();
    const body = {
      name: t.name, city: t.city, country: t.country,
      start_date: t.start_date, end_date: t.end_date,
      budget: raw === "" ? null : Number(raw),
      currency: el("budgetCurrencySelect").value
    };
    try {
      await apiFetch(`/api/trips/${TRIP_CODE}`, { method: "PUT", body: JSON.stringify(body) });
      await refreshState();
      closeSheet();
      renderCurrentScreen();
      showToast("예산을 저장했어요");
    } catch (err) {
      const e = el("budgetSheetError"); e.style.display = ""; e.textContent = err.message;
    }
  });
}

function openExpenseSheet({ mode, expense }) {
  const isEdit = mode === "edit";
  const t = A.tripState.trip;
  const catOptions = Object.entries(EXPENSE_CATEGORIES)
    .map(([key, c]) => `<option value="${key}" ${isEdit && expense.category === key ? "selected" : ""}>${c.emoji} ${c.label}</option>`)
    .join("");
  const sheet = openSheet(`
    <div class="sheet-grab"></div>
    <div class="sheet-title">${isEdit ? "지출 수정" : "지출 추가"}</div>
    <div class="sheet-desc">${isEdit ? "지출 내용을 수정해요." : "새 지출을 기록해요."}</div>
    <div style="display:flex;flex-direction:column;gap:12px;margin-top:14px">
      <div>
        <div class="field-label">내용</div>
        <input class="field-input" id="expTitleInput" placeholder="예: 라멘, 지하철 카드" value="${isEdit ? escapeHtml(expense.title) : ""}">
      </div>
      <div style="display:flex;gap:10px">
        <div style="flex:2">
          <div class="field-label">금액 (${t.currency || "KRW"})</div>
          <input type="number" inputmode="decimal" step="any" min="0" class="field-input" id="expAmountInput" placeholder="0" value="${isEdit ? Number(expense.amount) : ""}">
        </div>
        <div style="flex:1.4">
          <div class="field-label">카테고리</div>
          <select class="field-input" id="expCatSelect">${catOptions}</select>
        </div>
      </div>
      <div>
        <div class="field-label">날짜 <span style="color:var(--text-disabled);font-weight:500">(선택)</span></div>
        <input type="date" class="field-input" id="expDateInput" min="${t.start_date}" max="${t.end_date}" value="${isEdit && expense.spent_on ? expense.spent_on : ""}">
      </div>
      <div class="error-banner" id="expSheetError" style="display:none"></div>
      <button class="btn btn-primary" id="expSheetSubmit">${isEdit ? "저장하기" : "추가하기"}</button>
      ${isEdit ? '<button class="btn btn-outline" id="expDeleteBtn" style="color:var(--danger,#E5484D)">삭제하기</button>' : ""}
    </div>
  `);

  sheet.querySelector("#expSheetSubmit").addEventListener("click", async () => {
    const title = el("expTitleInput").value.trim();
    const amount = el("expAmountInput").value.trim();
    const errBox = el("expSheetError");
    if (!title) { errBox.style.display = ""; errBox.textContent = "지출 내용을 입력해주세요."; return; }
    if (amount === "" || Number(amount) < 0 || !Number.isFinite(Number(amount))) {
      errBox.style.display = ""; errBox.textContent = "금액을 올바르게 입력해주세요."; return;
    }
    const body = {
      title,
      amount: Number(amount),
      category: el("expCatSelect").value,
      spent_on: el("expDateInput").value || null
    };
    try {
      if (isEdit) {
        await apiFetch(`/api/trips/${TRIP_CODE}/expenses/${expense.id}`, { method: "PUT", body: JSON.stringify(body) });
      } else {
        await apiFetch(`/api/trips/${TRIP_CODE}/expenses`, { method: "POST", body: JSON.stringify(body) });
      }
      await refreshState();
      closeSheet();
      renderCurrentScreen();
    } catch (err) {
      errBox.style.display = ""; errBox.textContent = err.message;
    }
  });

  if (isEdit) {
    sheet.querySelector("#expDeleteBtn").addEventListener("click", async () => {
      try {
        await apiFetch(`/api/trips/${TRIP_CODE}/expenses/${expense.id}`, { method: "DELETE" });
        await refreshState();
        closeSheet();
        renderCurrentScreen();
        showToast("지출을 삭제했어요");
      } catch (err) {
        const e = el("expSheetError"); e.style.display = ""; e.textContent = err.message;
      }
    });
  }
}

// ---------------- AI 자연어 일정 수정 ----------------
function openAiEditSheet() {
  const sheet = openSheet(`
    <div class="sheet-grab"></div>
    <div class="sheet-title">✨ AI로 일정 수정</div>
    <div class="sheet-desc">바꾸고 싶은 걸 자연어로 적어주세요. 변경안을 먼저 보여드릴게요.</div>
    <div id="aiEditForm" style="display:flex;flex-direction:column;gap:12px;margin-top:14px">
      <textarea class="field-input" id="aiEditInput" rows="3" style="resize:vertical" placeholder="예: 2일차 저녁에 갈 만한 이자카야 추가하고, 3일차 첫 일정은 빼줘"></textarea>
      <div class="ai-examples" id="aiExamples"></div>
      <div class="error-banner" id="aiEditError" style="display:none"></div>
      <button class="btn btn-primary" id="aiEditSubmit">변경안 받기</button>
    </div>
    <div id="aiEditLoading" style="display:none;text-align:center;padding:28px 0">
      <div class="ai-spinner"></div>
      <div id="aiEditPhrase" style="margin-top:14px;font-size:12.5px;color:var(--text-muted)">AI가 일정을 살펴보는 중...</div>
    </div>
  `);

  const examples = ["오늘 일정에 카페 하나 추가해줘", "2일차를 좀 더 여유롭게 만들어줘", "마지막 날에 쇼핑 일정 넣어줘"];
  el("aiExamples").innerHTML = examples.map((x) => `<button type="button" class="ex-chip">${x}</button>`).join("");
  el("aiExamples").querySelectorAll(".ex-chip").forEach((b) => b.addEventListener("click", () => { el("aiEditInput").value = b.textContent; }));

  el("aiEditSubmit").addEventListener("click", async () => {
    const reqText = el("aiEditInput").value.trim();
    const errBox = el("aiEditError");
    if (!reqText) { errBox.style.display = ""; errBox.textContent = "바꾸고 싶은 내용을 입력해주세요."; return; }
    errBox.style.display = "none";
    el("aiEditForm").style.display = "none";
    el("aiEditLoading").style.display = "";
    try {
      const t = A.tripState.trip;
      const itinerary = A.tripState.items
        .filter((i) => i.category !== "stay" && i.category !== "move")
        .map((i) => ({ id: i.id, day: i.day_index, name: i.place_name, category: i.category, start_time: fmtTime(i.start_time), notes: i.notes || "", ...(i.to_place_name ? { to_name: i.to_place_name, arrive_time: fmtTime(i.arrive_time) } : {}) }));
      const { operations } = await apiFetch("/api/itinerary/edit", {
        method: "POST",
        body: JSON.stringify({ city: t.city, country: t.country, days: daysCount(), start_date: t.start_date, request_text: reqText, itinerary })
      });
      if (!operations || operations.length === 0) {
        el("aiEditLoading").style.display = "none";
        el("aiEditForm").style.display = "";
        errBox.style.display = ""; errBox.textContent = "적용할 만한 변경을 찾지 못했어요. 다르게 요청해보세요.";
        return;
      }
      // 추가/수정 op의 장소 좌표를 resolve (AI 생성 흐름과 동일)
      el("aiEditPhrase").textContent = "장소 위치를 확인하는 중...";
      await loadGoogleMaps().catch(() => {});
      const placeOps = operations.filter((op) => (op.action === "add" || op.action === "update") && op.name);
      if (placeOps.length && mapsReady()) {
        const ctx = { city: t.city, country: t.country };
        const [locs, arrs] = await Promise.all([resolvePlaces(placeOps, ctx), resolveArrivals(placeOps, ctx)]);
        placeOps.forEach((op, i) => {
          const loc = locs[i];
          if (loc) { op._lat = loc.lat; op._lng = loc.lng; op._address = loc.address; }
          if (arrs[i]) op._arrival = arrs[i];
        });
      }
      closeSheet();
      openAiDiffSheet(operations, reqText);
    } catch (err) {
      el("aiEditLoading").style.display = "none";
      el("aiEditForm").style.display = "";
      errBox.style.display = ""; errBox.textContent = err.message;
    }
  });
}

function renderDiffCard(op, itemsById, idx) {
  const catLabel = (k) => (CATEGORIES[k] ? CATEGORIES[k].emoji + " " + CATEGORIES[k].label : (k || ""));
  const reason = op.reason ? `<div class="diff-reason">${escapeHtml(op.reason)}</div>` : "";
  const check = `<input type="checkbox" class="diff-check" data-idx="${idx}" checked>`;
  if (op.action === "add") {
    const meta = [op.day ? "Day " + op.day : "", op.start_time || "", catLabel(op.category)].filter(Boolean).join(" · ");
    return `<label class="diff-card diff-add">
      ${check}
      <span class="diff-badge diff-badge-add">＋ 추가</span>
      <div class="diff-body"><div class="diff-name">${escapeHtml(op.name || "")}</div><div class="diff-meta">${escapeHtml(meta)}</div>${reason}</div>
    </label>`;
  }
  if (op.action === "delete") {
    const it = itemsById[op.target_id];
    const name = it ? it.place_name : "(대상 항목을 찾지 못함)";
    const meta = it ? "Day " + it.day_index + (fmtTime(it.start_time) ? " · " + fmtTime(it.start_time) : "") : "";
    return `<label class="diff-card diff-del">
      ${check}
      <span class="diff-badge diff-badge-del">− 삭제</span>
      <div class="diff-body"><div class="diff-name" style="text-decoration:line-through">${escapeHtml(name)}</div><div class="diff-meta">${escapeHtml(meta)}</div>${reason}</div>
    </label>`;
  }
  // update
  const it = itemsById[op.target_id] || {};
  const afterName = op.name || it.place_name || "";
  const beforeMeta = ["Day " + (it.day_index || "?"), fmtTime(it.start_time)].filter(Boolean).join(" · ");
  const afterMeta = ["Day " + (op.day || it.day_index || "?"), op.start_time || fmtTime(it.start_time)].filter(Boolean).join(" · ");
  return `<label class="diff-card diff-upd">
    ${check}
    <span class="diff-badge diff-badge-upd">✎ 수정</span>
    <div class="diff-body">
      <div class="diff-name">${escapeHtml(afterName)}</div>
      <div class="diff-meta"><span style="text-decoration:line-through;color:var(--text-muted)">${escapeHtml(beforeMeta)}</span> → ${escapeHtml(afterMeta)}</div>
      ${reason}
    </div>
  </label>`;
}

function openAiDiffSheet(operations, reqText) {
  const itemsById = {};
  A.tripState.items.forEach((i) => (itemsById[i.id] = i));
  const cards = operations.map((op, i) => renderDiffCard(op, itemsById, i)).join("");
  const sheet = openSheet(`
    <div class="sheet-grab"></div>
    <div class="sheet-title">변경안 미리보기</div>
    <div class="sheet-desc">"${escapeHtml(reqText)}" · 적용할 항목만 체크하세요.</div>
    <div class="diff-list">${cards}</div>
    <div class="error-banner" id="aiDiffError" style="display:none;margin-top:10px"></div>
    <div style="display:flex;gap:8px;margin-top:14px">
      <button class="btn btn-outline" id="aiDiffCancel" style="flex:1;padding:14px">취소</button>
      <button class="btn btn-primary" id="aiDiffApply" style="flex:2">적용하기 (${operations.length})</button>
    </div>
  `);

  const selectedOps = () => [...sheet.querySelectorAll(".diff-check")]
    .filter((c) => c.checked)
    .map((c) => operations[Number(c.dataset.idx)]);
  const updateApplyBtn = () => {
    const n = selectedOps().length;
    const btn = el("aiDiffApply");
    btn.textContent = `적용하기 (${n})`;
    btn.disabled = n === 0;
  };
  sheet.querySelectorAll(".diff-check").forEach((c) => c.addEventListener("change", updateApplyBtn));

  el("aiDiffCancel").addEventListener("click", closeSheet);
  el("aiDiffApply").addEventListener("click", async () => {
    const ops = selectedOps();
    if (!ops.length) return;
    const btn = el("aiDiffApply");
    btn.disabled = true; btn.textContent = "적용 중...";
    try {
      await applyAiOps(ops);
      await refreshState();
      closeSheet();
      renderCurrentScreen();
      showToast(`${ops.length}개 변경을 적용했어요`);
    } catch (err) {
      btn.disabled = false; updateApplyBtn();
      const e = el("aiDiffError"); e.style.display = ""; e.textContent = err.message;
    }
  });
}

async function applyAiOps(operations) {
  const itemsById = {};
  A.tripState.items.forEach((i) => (itemsById[i.id] = i));
  for (const op of operations) {
    if (op.action === "delete") {
      if (!op.target_id) continue;
      await apiFetch(`/api/trips/${TRIP_CODE}/items/${op.target_id}`, { method: "DELETE" });
    } else if (op.action === "add") {
      const day = op.day || A.activeDay || 1;
      const body = {
        day_index: day, day_date: dayDate(day),
        category: op.category || "tour", place_name: op.name || "새 장소",
        address: op._address || "", lat: op._lat ?? null, lng: op._lng ?? null,
        start_time: op.start_time || null, duration_minutes: op.duration_minutes || null,
        notes: op.notes || "", is_ai: true,
        ...arrivalBody(op._arrival, op.arrive_time)
      };
      await apiFetch(`/api/trips/${TRIP_CODE}/items`, { method: "POST", body: JSON.stringify(body) });
    } else if (op.action === "update") {
      if (!op.target_id) continue;
      const body = {};
      if (op.name) { body.place_name = op.name; if (op._lat != null) { body.lat = op._lat; body.lng = op._lng; body.address = op._address || ""; } }
      if (op.day) { body.day_index = op.day; body.day_date = dayDate(op.day); }
      if (op.category) body.category = op.category;
      if (op.start_time) body.start_time = op.start_time;
      if (op.duration_minutes != null) body.duration_minutes = op.duration_minutes;
      if (op.notes != null) body.notes = op.notes;
      if (op._arrival) Object.assign(body, arrivalBody(op._arrival, op.arrive_time));
      await apiFetch(`/api/trips/${TRIP_CODE}/items/${op.target_id}`, { method: "PUT", body: JSON.stringify(body) });
    }
  }
}

// ---------------- 여행 회고/기록 ----------------
function renderRetroItem(it, dc) {
  const cat = CATEGORIES[it.category] || CATEGORIES.tour;
  const stars = [1, 2, 3, 4, 5].map((v) => `<span class="star ${it.rating >= v ? "on" : ""}" data-v="${v}">★</span>`).join("");
  const visitedBadge = it.status === "visited" ? `<span class="badge" style="background:${dc.tint};color:${dc.base}">방문 ✓</span>` : "";
  const memo = it.notes && it.notes.trim() ? `<div class="item-memo">📝 ${escapeHtml(it.notes.trim())}</div>` : "";
  return `<div class="retro-item">
    <div class="icon-tile" style="background:${dc.tint}">${cat.emoji}</div>
    <div style="flex:1;min-width:0">
      <div class="retro-name-row"><span class="retro-pname">${escapeHtml(it.place_name)}</span>${visitedBadge}</div>
      <div class="retro-stars" data-id="${it.id}">${stars}</div>
      ${memo}
    </div>
  </div>`;
}

function renderRetroScreen() {
  const t = A.tripState.trip;
  const range = fmtRange(t.start_date, t.end_date);
  if (tripPhase() === "before" && !A.tripState.items.some((i) => i.rating) && !t.retro_note) {
    el("retroInner").innerHTML = `
      <div class="retro-summary">
        <div class="retro-trip-name">${escapeHtml(t.name)}</div>
        <div class="sheet-desc" style="margin-top:8px">회고는 여행을 시작하면 열려요.<br>다녀온 곳에 별점을 남기고 지도로 돌아볼 수 있어요.</div>
      </div>`;
    return;
  }
  const items = A.tripState.items.filter((i) => i.category !== "stay" && i.category !== "move");
  const visited = items.filter((i) => i.status === "visited");
  const rated = items.filter((i) => i.rating);
  const avg = rated.length ? rated.reduce((s, i) => s + i.rating, 0) / rated.length : 0;

  const byDay = {};
  items.forEach((i) => { (byDay[i.day_index] = byDay[i.day_index] || []).push(i); });
  const dayBlocks = Object.keys(byDay).map(Number).sort((a, b) => a - b).map((d) => {
    const dc = dayColor(d);
    const rows = byDay[d].sort((a, b) => a.sort_order - b.sort_order).map((it) => renderRetroItem(it, dc)).join("");
    return `<div class="retro-day"><div class="retro-day-title" style="color:${dc.base}">Day ${d} · ${fmtDate(dayDate(d))}</div>${rows}</div>`;
  }).join("");

  el("retroInner").innerHTML = `
    <div class="retro-summary">
      <div class="retro-trip-name">${escapeHtml(t.name)}</div>
      <div class="retro-trip-sub">${range.label} · ${range.days}일</div>
      <div class="retro-stats">
        <div><div class="rs-num">${visited.length}<span>/${items.length}</span></div><div class="rs-label">방문</div></div>
        <div><div class="rs-num">${avg ? avg.toFixed(1) : "–"}</div><div class="rs-label">평균 별점</div></div>
        <div><div class="rs-num">${rated.length}</div><div class="rs-label">평가한 곳</div></div>
      </div>
    </div>

    <div class="retro-map-wrap" id="retroMapWrap" style="display:none">
      <div class="map-box" id="retroMapBox" style="height:200px;border-radius:var(--radius-card);overflow:hidden;position:relative"></div>
    </div>

    <div class="retro-section">
      <div class="budget-section-title">여행 총평</div>
      <textarea class="field-input" id="retroNoteInput" rows="3" style="resize:vertical" placeholder="이번 여행은 어땠나요? 한 마디 남겨보세요.">${escapeHtml(t.retro_note || "")}</textarea>
      <button class="btn btn-outline" id="retroNoteSave" style="margin-top:8px;align-self:flex-start">총평 저장</button>
    </div>

    <div class="retro-section">
      <div class="budget-section-title">장소별 회고 <span style="color:var(--text-muted);font-weight:500">(별을 눌러 평가)</span></div>
      ${items.length ? dayBlocks : '<div class="empty-state">아직 일정이 없어요.</div>'}
    </div>
  `;

  el("retroNoteSave").addEventListener("click", async () => {
    const btn = el("retroNoteSave");
    btn.disabled = true; btn.textContent = "저장 중...";
    try {
      await apiFetch(`/api/trips/${TRIP_CODE}`, {
        method: "PUT",
        body: JSON.stringify({ name: t.name, city: t.city, country: t.country, start_date: t.start_date, end_date: t.end_date, retro_note: el("retroNoteInput").value })
      });
      t.retro_note = el("retroNoteInput").value;
      showToast("총평을 저장했어요");
    } catch (err) { showToast(err.message); }
    btn.disabled = false; btn.textContent = "총평 저장";
  });

  el("retroInner").querySelectorAll(".retro-stars").forEach((wrap) => {
    wrap.querySelectorAll(".star").forEach((star) => {
      star.addEventListener("click", () => setItemRating(wrap.dataset.id, Number(star.dataset.v)));
    });
  });

  const mapItems = visited.filter((i) => i.lat != null && i.lng != null);
  if (mapsReady() && mapItems.length) {
    el("retroMapWrap").style.display = "";
    attachMapTo(el("retroMapBox"));
    clearMapOverlays();
    const { bounds, any } = placeMarkers(mapItems, {});
    if (any) A.map.fitBounds(bounds, 40);
  }
}

async function setItemRating(itemId, value) {
  const item = A.tripState.items.find((i) => i.id === itemId);
  if (!item) return;
  const prev = item.rating;
  const next = prev === value ? null : value; // 같은 별을 다시 누르면 평가 해제
  item.rating = next;
  renderRetroScreen();
  try {
    await apiFetch(`/api/trips/${TRIP_CODE}/items/${itemId}`, { method: "PUT", body: JSON.stringify({ rating: next }) });
  } catch (err) {
    item.rating = prev;
    renderRetroScreen();
    showToast(err.message);
  }
}

function escapeHtml(str) {
  const div = document.createElement("div");
  div.textContent = str == null ? "" : String(str);
  return div.innerHTML;
}

boot();
