const WEEKDAYS = ["일", "월", "화", "수", "목", "금", "토"];
const WEEKDAY_COLORS = ["#D08A80", "#A8A292", "#A8A292", "#A8A292", "#A8A292", "#A8A292", "#7D9BD6"];

const state = {
  mode: "create",
  calOpen: false,
  viewYear: new Date().getFullYear(),
  viewMonth: new Date().getMonth(),
  start: null,
  end: null,
  stayMode: "single",
  stayAiNights: new Set(),
  // 공항/숙소를 Places 자동완성으로 고르면 위경도가 여기 채워진다. 직접 타이핑만 하면 이름만 저장되고
  // 위경도는 비어서(지도 핀 없이) 텍스트만 일정에 반영된다.
  flightOutAirport: { name: "", address: "", lat: null, lng: null },
  flightInAirport: { name: "", address: "", lat: null, lng: null },
  staySingleGeo: { address: "", lat: null, lng: null },
  nightlyGeo: {} // { [night]: {address, lat, lng} }
};

// 생성 화면은 제출 시점이 아니라 폼을 채우는 동안 자동완성이 바로 동작해야 하므로 미리 로드해둔다.
loadGoogleMaps()
  .then(() => {
    attachPlaceAutocomplete(el("fFlightOutAirport"), (geo) => { state.flightOutAirport = geo; });
    attachPlaceAutocomplete(el("fFlightInAirport"), (geo) => { state.flightInAirport = geo; });
    attachPlaceAutocomplete(el("fStaySingle"), (geo) => { state.staySingleGeo = geo; });
    if (state.stayMode === "nightly") renderNightlyRows();
  })
  .catch((err) => console.warn("[Google Maps 로드 실패]", err.message));

const el = (id) => document.getElementById(id);

// ---- 모드 탭 (생성 / 참여) ----
el("tabCreate").addEventListener("click", () => setMode("create"));
el("tabJoin").addEventListener("click", () => setMode("join"));
function setMode(mode) {
  state.mode = mode;
  el("tabCreate").classList.toggle("active", mode === "create");
  el("tabJoin").classList.toggle("active", mode === "join");
  el("createPane").style.display = mode === "create" ? "" : "none";
  el("joinPane").style.display = mode === "join" ? "" : "none";
  el("summaryPane").style.display = mode === "create" ? "" : "none";
  el("formError").style.display = "none";
}

// ---- 캘린더 ----
el("btnStart").addEventListener("click", () => toggleCal());
el("btnEnd").addEventListener("click", () => toggleCal());
el("calPrev").addEventListener("click", () => { moveMonth(-1); });
el("calNext").addEventListener("click", () => { moveMonth(1); });
el("calClose").addEventListener("click", () => { state.calOpen = false; render(); });

function toggleCal() {
  state.calOpen = !state.calOpen;
  if (state.calOpen && state.start) {
    const d = new Date(state.start + "T00:00:00");
    state.viewYear = d.getFullYear();
    state.viewMonth = d.getMonth();
  }
  render();
}
function moveMonth(delta) {
  state.viewMonth += delta;
  if (state.viewMonth < 0) { state.viewMonth = 11; state.viewYear--; }
  if (state.viewMonth > 11) { state.viewMonth = 0; state.viewYear++; }
  renderCalendar();
}
function iso(y, m, d) {
  return `${y}-${String(m + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}
function pickDate(dateStr) {
  if (!state.start || state.end) {
    state.start = dateStr;
    state.end = null;
  } else if (dateStr < state.start) {
    state.end = state.start;
    state.start = dateStr;
  } else {
    state.end = dateStr;
  }
  render();
}

function renderCalendar() {
  el("calTitle").textContent = `${state.viewYear}년 ${state.viewMonth + 1}월`;
  const wdWrap = el("calWeekdays");
  wdWrap.innerHTML = "";
  WEEKDAYS.forEach((w, i) => {
    const d = document.createElement("div");
    d.className = "cal-wd";
    d.style.color = WEEKDAY_COLORS[i];
    d.textContent = w;
    wdWrap.appendChild(d);
  });

  const cellsWrap = el("calCells");
  cellsWrap.innerHTML = "";
  const firstDow = new Date(state.viewYear, state.viewMonth, 1).getDay();
  const daysInMonth = new Date(state.viewYear, state.viewMonth + 1, 0).getDate();
  const totalCells = Math.ceil((firstDow + daysInMonth) / 7) * 7;

  for (let i = 0; i < totalCells; i++) {
    const dayNum = i - firstDow + 1;
    const cell = document.createElement("div");
    cell.className = "cal-cell";
    if (dayNum < 1 || dayNum > daysInMonth) {
      cellsWrap.appendChild(cell);
      continue;
    }
    const dateStr = iso(state.viewYear, state.viewMonth, dayNum);
    const isStart = dateStr === state.start;
    const isEnd = dateStr === state.end;
    const inRange = state.start && state.end && dateStr > state.start && dateStr < state.end;
    if (inRange) cell.style.background = "var(--day-1-tint)";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "cal-day";
    btn.dataset.date = dateStr;
    btn.textContent = dayNum;
    if (isStart || isEnd) {
      btn.style.background = "var(--day-1)";
      btn.style.color = "#fff";
      btn.style.fontWeight = "800";
    } else if (inRange) {
      btn.style.color = "#4A6FB8";
      btn.style.fontWeight = "700";
    }
    const dow = (firstDow + dayNum - 1) % 7;
    if (dow === 0 && !isStart && !isEnd) btn.style.color = btn.style.color || "#D08A80";
    btn.addEventListener("click", () => pickDate(dateStr));
    cell.appendChild(btn);
    cellsWrap.appendChild(cell);
  }
}

function updateDateButtons() {
  el("calPanel").style.display = state.calOpen ? "" : "none";
  el("startLabel").textContent = state.start ? fmtShort(state.start) : "선택하기";
  el("endLabel").textContent = state.end ? fmtShort(state.end) : "선택하기";
  el("btnStart").classList.toggle("active", !state.start);
  el("btnEnd").classList.toggle("active", !!state.start && !state.end);

  const pill = el("nightsPill");
  if (state.start && state.end) {
    const nights = Math.round((new Date(state.end) - new Date(state.start)) / 86400000);
    pill.textContent = `${nights}박 ${nights + 1}일`;
  } else {
    pill.textContent = "기간 미정";
  }
  if (state.calOpen) renderCalendar();
}
function fmtShort(dateStr) {
  const d = new Date(dateStr + "T00:00:00");
  return `${d.getMonth() + 1}.${d.getDate()}`;
}

// ---- 숙소 ----
document.querySelectorAll("#stayTabs .seg-tab").forEach((btn) => {
  btn.addEventListener("click", () => {
    state.stayMode = btn.dataset.mode;
    document.querySelectorAll("#stayTabs .seg-tab").forEach((b) => b.classList.toggle("active", b === btn));
    el("staySingle").style.display = state.stayMode === "single" ? "" : "none";
    el("stayNightly").style.display = state.stayMode === "nightly" ? "flex" : "none";
    el("stayAiBtnNightly").style.display = state.stayMode === "nightly" ? "" : "none";
    el("stayNone").style.display = state.stayMode === "none" ? "flex" : "none";
    if (state.stayMode === "nightly") renderNightlyRows();
    updateSummary();
  });
});

function renderNightlyRows(suggestions = {}) {
  const wrap = el("stayNightly");
  const existing = {};
  wrap.querySelectorAll("input").forEach((inp) => { existing[inp.dataset.night] = inp.value; });
  wrap.innerHTML = "";
  if (!state.start || !state.end) {
    wrap.innerHTML = '<div style="font-size:11.5px;color:var(--text-muted)">먼저 날짜를 선택해주세요.</div>';
    return;
  }
  const nights = Math.round((new Date(state.end) - new Date(state.start)) / 86400000);
  for (let n = 1; n <= nights; n++) {
    const d = new Date(state.start + "T00:00:00");
    d.setDate(d.getDate() + (n - 1));
    const dateLabel = `${d.getMonth() + 1}.${d.getDate()}`;
    const color = ["#6C9BE8", "#F0857A", "#54B98A", "#A98BDB", "#DFA83F", "#4FA8C0", "#D97BA8"][(n - 1) % 7];
    const isAi = state.stayAiNights.has(n);
    const row = document.createElement("div");
    row.className = "night-row";
    row.innerHTML = `
      <span class="nlabel"><span class="dot" style="background:${color}"></span><b style="font-size:11.5px;color:var(--text-secondary)">${n}박</b><span style="font-size:10.5px;color:#A8A292">${dateLabel}</span></span>
      <input data-night="${n}" placeholder="숙소 이름 또는 지역">
      ${isAi ? '<span class="badge badge-ai">AI 추천</span>' : ""}
    `;
    const input = row.querySelector("input");
    const existingVal = existing[n];
    input.value = existingVal !== undefined && existingVal !== "" ? existingVal : (suggestions[n] || "");
    input.addEventListener("input", () => {
      state.stayAiNights.delete(n);
      delete state.nightlyGeo[n];
      row.querySelector(".badge-ai")?.remove();
      updateSummary();
    });
    attachPlaceAutocomplete(input, (geo) => {
      state.nightlyGeo[n] = geo;
      state.stayAiNights.delete(n);
      row.querySelector(".badge-ai")?.remove();
      updateSummary();
    });
    wrap.appendChild(row);
  }
}

async function suggestAccommodation(btn) {
  const city = el("fCity").value.trim();
  if (!city || !state.start || !state.end) {
    showError("숙소 추천을 받으려면 도시와 날짜를 먼저 입력해주세요.");
    return;
  }
  const originalLabel = btn.textContent;
  btn.disabled = true;
  btn.textContent = "추천을 찾는 중...";
  try {
    const style = { rest: +el("sRest").value, food: +el("sFood").value, sight: +el("sSight").value, shop: +el("sShop").value };
    const { nightly } = await apiFetch("/api/accommodation/suggest", {
      method: "POST",
      body: JSON.stringify({ city, country: el("fCountry").value.trim(), start_date: state.start, end_date: state.end, style })
    });

    state.stayMode = "nightly";
    document.querySelectorAll("#stayTabs .seg-tab").forEach((b) => b.classList.toggle("active", b.dataset.mode === "nightly"));
    el("staySingle").style.display = "none";
    el("stayNightly").style.display = "flex";
    el("stayAiBtnNightly").style.display = "";
    el("stayNone").style.display = "none";
    Object.keys(nightly).forEach((n) => state.stayAiNights.add(Number(n)));
    renderNightlyRows(nightly);
    updateSummary();
  } catch (err) {
    showError(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = originalLabel;
  }
}
el("stayAiBtnNightly").addEventListener("click", () => suggestAccommodation(el("stayAiBtnNightly")));
el("stayAiBtnNone").addEventListener("click", () => suggestAccommodation(el("stayAiBtnNone")));

// ---- 스타일 슬라이더 ----
[["sRest", "sRestVal"], ["sFood", "sFoodVal"], ["sSight", "sSightVal"], ["sShop", "sShopVal"]].forEach(([sliderId, valId]) => {
  el(sliderId).addEventListener("input", () => { el(valId).textContent = el(sliderId).value; updateSummary(); });
});

["fName", "fCity", "fCountry", "fStaySingle", "fMyName"].forEach((id) => el(id).addEventListener("input", updateSummary));

function updateSummary() {
  el("sumCity").textContent = el("fCity").value.trim() || "-";
  if (state.start && state.end) {
    const nights = Math.round((new Date(state.end) - new Date(state.start)) / 86400000);
    el("sumRange").textContent = `${fmtShort(state.start)} – ${fmtShort(state.end)} · ${nights}박 ${nights + 1}일`;
  } else {
    el("sumRange").textContent = "-";
  }
  let stayText = "미정";
  if (state.stayMode === "single") stayText = el("fStaySingle").value.trim() || "미정";
  else if (state.stayMode === "nightly") {
    const filled = Array.from(el("stayNightly").querySelectorAll("input")).filter((i) => i.value.trim()).length;
    const total = el("stayNightly").querySelectorAll("input").length;
    stayText = total ? `일자별 ${filled}/${total}곳` : "미정";
  }
  el("sumStay").textContent = stayText;

  const myName = el("fMyName").value.trim();
  el("sumMembers").innerHTML = myName
    ? `<span class="avatar" style="width:24px;height:24px;font-size:10.5px;background:#6C9BE8;border:2px solid #fff">${myName[0]}</span>`
    : "";

  const sliders = { 휴양: +el("sRest").value, 미식: +el("sFood").value, 관광: +el("sSight").value, 쇼핑: +el("sShop").value };
  const tagStyle = {
    휴양: ["#F9EFD8", "#A87F2A", "여유로운 페이스"],
    미식: ["#E4EDFB", "#4A6FB8", "미식 위주"],
    관광: ["#DFF3E9", "#3E8A66", "자연 · 관광"],
    쇼핑: ["#F0EAFA", "#8A63C4", "쇼핑도 즐기기"]
  };
  const tags = Object.entries(sliders).filter(([, v]) => v >= 55).sort((a, b) => b[1] - a[1]).slice(0, 3);
  el("sumTags").innerHTML = tags
    .map(([k]) => {
      const [bg, fg, label] = tagStyle[k];
      return `<span class="style-tag" style="background:${bg};color:${fg}">${label}</span>`;
    })
    .join("");
}

function render() {
  updateDateButtons();
  updateSummary();
}
render();

// ---- 여행 생성 ----
function showError(msg) {
  const box = el("formError");
  box.textContent = msg;
  box.style.display = "";
}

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

function setGenPhrase(text) { el("genPhrase").textContent = text; }
function showGenOverlay() { el("genOverlay").style.display = "flex"; }
function hideGenOverlay() { el("genOverlay").style.display = "none"; }

async function generateAndSaveItinerary(trip, { city, country, style, requestText, accommodation }) {
  const { days } = await apiFetch("/api/itinerary/generate", {
    method: "POST",
    body: JSON.stringify({ city, country, start_date: state.start, end_date: state.end, style, request_text: requestText, accommodation })
  });

  setGenPhrase("장소 위치를 확인하는 중...");
  await loadGoogleMaps();
  const flatItems = [];
  for (const dayBlock of days || []) {
    for (const it of dayBlock.items || []) flatItems.push({ day: dayBlock.day, ...it });
  }
  if (flatItems.length === 0) return;

  const cityCenter = await geocodeCity(`${city} ${country}`);
  const resolved = await Promise.all(flatItems.map(async (it) => {
    const loc = await textSearchPlace(`${it.name} ${city}`, cityCenter);
    const d = new Date(state.start + "T00:00:00");
    d.setDate(d.getDate() + (it.day - 1));
    const dayDate = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    return {
      day_index: it.day, day_date: dayDate, category: it.category,
      place_name: it.name, address: loc?.address || "",
      lat: loc?.lat ?? null, lng: loc?.lng ?? null,
      start_time: it.start_time || null, duration_minutes: it.duration_minutes || null,
      notes: it.notes || ""
    };
  }));

  setGenPhrase("일정을 마무리하는 중...");
  await apiFetch(`/api/trips/${trip.join_code}/items/batch`, { method: "POST", body: JSON.stringify({ items: resolved }) });
}

el("createBtn").addEventListener("click", async () => {
  const name = el("fName").value.trim();
  const city = el("fCity").value.trim();
  const country = el("fCountry").value.trim();
  const myName = el("fMyName").value.trim();

  if (!name || !city || !state.start || !state.end || !myName) {
    return showError("여행 이름, 도시, 날짜, 내 이름은 필수예요.");
  }
  if (state.end < state.start) return showError("오는 날은 가는 날보다 늦어야 해요.");

  let accommodation = { mode: state.stayMode };
  if (state.stayMode === "single") {
    accommodation.single = el("fStaySingle").value.trim();
    accommodation.single_address = state.staySingleGeo.address || "";
    accommodation.single_lat = state.staySingleGeo.lat;
    accommodation.single_lng = state.staySingleGeo.lng;
  } else if (state.stayMode === "nightly") {
    accommodation.nightly = {};
    accommodation.nightly_geo = {};
    el("stayNightly").querySelectorAll("input").forEach((inp) => {
      const n = inp.dataset.night;
      accommodation.nightly[n] = inp.value.trim();
      if (state.nightlyGeo[n]) accommodation.nightly_geo[n] = state.nightlyGeo[n];
    });
  }

  const style = { rest: +el("sRest").value, food: +el("sFood").value, sight: +el("sSight").value, shop: +el("sShop").value };
  const flightOut = {
    date: el("fFlightOutDate").value, time: el("fFlightOutTime").value, note: el("fFlightOutNote").value.trim(),
    airport_name: state.flightOutAirport.name || el("fFlightOutAirport").value.trim(),
    airport_address: state.flightOutAirport.address || "",
    lat: state.flightOutAirport.lat, lng: state.flightOutAirport.lng
  };
  const flightIn = {
    date: el("fFlightInDate").value, time: el("fFlightInTime").value, note: el("fFlightInNote").value.trim(),
    airport_name: state.flightInAirport.name || el("fFlightInAirport").value.trim(),
    airport_address: state.flightInAirport.address || "",
    lat: state.flightInAirport.lat, lng: state.flightInAirport.lng
  };
  const requestText = el("fRequestText").value.trim();

  el("createBtn").disabled = true;
  showGenOverlay();
  setGenPhrase("여행 정보를 준비하는 중...");
  try {
    saveName(myName);
    const { trip } = await apiFetch("/api/trips", {
      method: "POST",
      body: JSON.stringify({
        name, city, country,
        start_date: state.start, end_date: state.end,
        flight_out: flightOut, flight_in: flightIn,
        accommodation, style,
        creator_client_id: getClientId(),
        creator_name: myName
      })
    });

    try {
      setGenPhrase("일정을 구상하는 중...");
      await generateAndSaveItinerary(trip, { city, country, style, requestText, accommodation });
    } catch (genErr) {
      // AI 일정 생성이 실패해도 여행 자체는 이미 만들어졌으니 빈 일정으로 넘어간다.
      console.error("[AI 일정 생성 실패, 빈 일정으로 진행]", genErr.message);
    }

    window.location.href = `trip.html?code=${trip.join_code}`;
  } catch (err) {
    hideGenOverlay();
    showError(err.message);
    el("createBtn").disabled = false;
  }
});

// ---- 코드로 참여 ----
el("fMyName").value = getSavedName();
el("jName").value = getSavedName();

el("joinBtn").addEventListener("click", async () => {
  const code = el("jCode").value.trim().toUpperCase();
  const name = el("jName").value.trim();
  if (!code || !name) return showError("참여 코드와 이름을 입력해주세요.");

  el("joinBtn").disabled = true;
  el("joinBtn").textContent = "참여하는 중...";
  try {
    saveName(name);
    await apiFetch(`/api/trips/${code}/join`, {
      method: "POST",
      body: JSON.stringify({ client_id: getClientId(), name })
    });
    window.location.href = `trip.html?code=${code}`;
  } catch (err) {
    showError(err.message);
    el("joinBtn").disabled = false;
    el("joinBtn").textContent = "참여하기";
  }
});
