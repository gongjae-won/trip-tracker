require("dotenv").config();

const path = require("path");
const crypto = require("crypto");
const express = require("express");
const compression = require("compression");
const { createClient } = require("@supabase/supabase-js");
const { getKmaDaily, getKmaHourly } = require("./kma");

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
// 일정 생성(출력이 길다)·숙소 추천은 빠르고 저렴한 Haiku, 짧지만 판단이 중요한 AI 수정은 Sonnet.
const CLAUDE_MODEL = process.env.CLAUDE_MODEL || "claude-haiku-5-5";
const CLAUDE_MODEL_SMART = process.env.CLAUDE_MODEL_SMART || "claude-sonnet-5-5";

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.warn(
    "[경고] SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY가 설정되어 있지 않습니다. " +
      "로컬이면 server/.env.example을 server/.env로 복사해 채우고, 버셀이면 프로젝트 Environment Variables에 넣어주세요."
  );
}
if (!ANTHROPIC_API_KEY) {
  console.warn("[경고] ANTHROPIC_API_KEY가 설정되어 있지 않습니다 — 숙소 AI 추천 기능이 동작하지 않습니다.");
}

// 빈 문자열이면 createClient가 즉시 예외를 던져 서버 자체가 못 뜨므로, 키가 없을 때도
// (경고만 하고) 서버는 켜지도록 더미 값을 넣어둔다 — 실제 DB 호출 시점에야 에러가 난다.
const supabase = createClient(
  SUPABASE_URL || "https://placeholder.supabase.co",
  SUPABASE_SERVICE_ROLE_KEY || "placeholder",
  { auth: { persistSession: false } }
);

// design_handoff_tripflow/README.md의 Day 색 팔레트(파스텔). 멤버 아바타 색으로도 순환 사용한다.
const PALETTE = ["#6C9BE8", "#F0857A", "#54B98A", "#A98BDB", "#DFA83F", "#4FA8C0", "#D97BA8"];
const JOIN_CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 0/O, 1/I 제외

function makeJoinCode(len = 6) {
  let out = "";
  for (let i = 0; i < len; i++) {
    out += JOIN_CODE_CHARS[Math.floor(Math.random() * JOIN_CODE_CHARS.length)];
  }
  return out;
}

// 읽기전용 링크용 토큰. join_code와 달리 추측 불가하도록 길고 무작위로 만든다(URL-safe).
function makeReadToken() {
  return crypto.randomBytes(16).toString("hex");
}

// 마스터 비밀번호 해시(scrypt). 형식: "scrypt$<saltHex>$<hashHex>".
function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(String(pw), salt, 32).toString("hex");
  return `scrypt$${salt}$${hash}`;
}
function verifyPassword(pw, stored) {
  if (!stored || typeof stored !== "string") return false;
  const parts = stored.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const [, salt, hash] = parts;
  const check = crypto.scryptSync(String(pw), salt, 32).toString("hex");
  const a = Buffer.from(hash, "hex");
  const b = Buffer.from(check, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
// 클라이언트로 트립을 내보내기 전에 비밀번호 해시를 제거한다(민감정보 노출 방지).
// 마스터 판별은 master_participant_id(사람)로 한다. master_client_id(예전 방식, 기기 id)는 내보내지 않는다.
// forRead=true(읽기전용 조회)면 join_code까지 제거한다 — 읽기전용 링크로 들어온 사람이 참여코드를
// 알아내 편집 API를 호출하지 못하게 하는 게 이 기능의 핵심이다.
function sanitizeTrip(trip, { forRead = false } = {}) {
  if (!trip) return trip;
  const { master_password_hash, ...safe } = trip;
  safe.has_master_password = !!master_password_hash;
  delete safe.master_client_id;
  if (forRead) {
    delete safe.join_code;
    delete safe.read_token;
    delete safe.master_participant_id;
  }
  return safe;
}

// ---- 간단한 인메모리 레이트 리미터 (슬라이딩 윈도우) ----
// 마스터 비밀번호가 4자리 숫자 같은 짧은 값이면 온라인 브루트포스에 노출된다. scrypt가 회당 ~0.85초로
// 느리긴 하지만, 그것만으로는 부족해서 실패 시도 횟수 자체를 막는다. 서버가 상시구동(Railway)이라
// 프로세스 메모리에 카운터를 둔다 — 재시작하면 초기화되지만 이 용도엔 충분하다. 성공하면 리셋한다.
const rateBuckets = new Map(); // key -> number[] (실패 시각 타임스탬프들)
function rateLimit(key, { max, windowMs }) {
  const now = Date.now();
  const hits = (rateBuckets.get(key) || []).filter((t) => now - t < windowMs);
  if (hits.length >= max) {
    const retryAfter = Math.ceil((windowMs - (now - hits[0])) / 1000);
    return { limited: true, retryAfter };
  }
  return { limited: false };
}
function rateAddFailure(key, windowMs) {
  const now = Date.now();
  const hits = (rateBuckets.get(key) || []).filter((t) => now - t < windowMs);
  hits.push(now);
  rateBuckets.set(key, hits);
}
function rateReset(key) {
  rateBuckets.delete(key);
}
// 버킷이 무한정 쌓이지 않게 주기적으로 오래된 것 청소(가장 긴 윈도우=15분 기준).
setInterval(() => {
  const now = Date.now();
  for (const [key, hits] of rateBuckets) {
    const live = hits.filter((t) => now - t < 15 * 60 * 1000);
    if (live.length) rateBuckets.set(key, live);
    else rateBuckets.delete(key);
  }
}, 5 * 60 * 1000).unref();

// Claude를 호출하는 엔드포인트는 인증이 없어서, 호출 횟수를 IP별로 제한해 API 비용을 보호한다.
// 정상 사용은 걸리지 않는 수준이다. 윈도우는 위 청소 주기(15분) 안에 맞춘다.
const AI_WINDOW_MS = 15 * 60 * 1000;
function aiRateLimited(req, res, name, max) {
  const key = `ai:${name}:${clientIp(req)}`;
  const rl = rateLimit(key, { max, windowMs: AI_WINDOW_MS });
  if (rl.limited) {
    res.setHeader("Retry-After", String(rl.retryAfter));
    res.status(429).json({ error: `AI 요청이 너무 많아요. ${Math.ceil(rl.retryAfter / 60)}분 뒤에 다시 시도해주세요.` });
    return true;
  }
  rateAddFailure(key, AI_WINDOW_MS);
  return false;
}

function clientIp(req) {
  // Railway 등 프록시 뒤에서는 x-forwarded-for의 첫 IP가 실제 클라이언트. 없으면 소켓 주소.
  const xff = req.headers["x-forwarded-for"];
  if (xff) return String(xff).split(",")[0].trim();
  return req.socket?.remoteAddress || "unknown";
}

async function findTripByCode(code) {
  const { data, error } = await supabase
    .from("trips")
    .select("*")
    .eq("join_code", code.toUpperCase())
    .maybeSingle();
  if (error) throw error;
  return data;
}

async function loadTripState(trip, { forRead = false, cid = "" } = {}) {
  // 이 기기의 참여자 조회도 다른 쿼리와 같이 출발시킨다(예전엔 전부 끝난 뒤 한 번 더 왕복했다).
  const mePromise = cid && !forRead ? getParticipant(trip.id, cid).catch(() => null) : Promise.resolve(null);
  // 예전엔 items를 먼저 받고 그 id들로 checkins를 2차 조회했다(순차 왕복 2단계). Railway(싱가포르)↔
  // Supabase(서울) 왕복이 매 단계 지연이라, checkins를 items 쿼리에 중첩(embed)해 한 번에 받아온다.
  // 이제 participants/items(+checkins)/expenses 세 쿼리가 전부 병렬 1단계로 끝난다.
  const [{ data: participants, error: pErr }, { data: items, error: iErr }, { data: expenses, error: eErr }, { data: candidates, error: cErr }, { data: checklist, error: clErr }, { data: tickets, error: tErr }] = await Promise.all([
    supabase.from("participants").select("*").eq("trip_id", trip.id).order("created_at"),
    supabase
      .from("itinerary_items")
      .select("*, checkins(checked_in_at, participants(id, name, color))")
      .eq("trip_id", trip.id)
      .order("day_index")
      .order("sort_order"),
    supabase
      .from("expenses")
      .select("*")
      .eq("trip_id", trip.id)
      .order("spent_on", { ascending: true, nullsFirst: true })
      .order("created_at"),
    supabase
      .from("trip_candidates")
      .select("*")
      .eq("trip_id", trip.id)
      .order("created_at"),
    supabase
      .from("trip_checklist")
      .select("*")
      .eq("trip_id", trip.id)
      .order("sort_order")
      .order("created_at"),
    // 티켓은 읽기 전용 링크에 내려주지 않는다.
    forRead
      ? Promise.resolve({ data: [], error: null })
      : supabase
          .from("item_tickets")
          .select("id, item_id, file_name, mime, size_bytes")
          .eq("trip_id", trip.id)
          .order("created_at")
  ]);
  if (tErr) throw tErr;
  if (pErr) throw pErr;
  if (iErr) throw iErr;
  if (eErr) throw eErr;
  if (cErr) throw cErr;
  if (clErr) throw clErr;

  // 중첩돼 온 checkins를 프론트가 기대하는 평평한 형태로 변환한다.
  const mapItem = ({ checkins, ...it }) => ({
    ...it,
    // 읽기 전용 링크는 일정만 보여 준다. 예약번호 같은 예약 정보는 빼고 예약 상태만 남긴다.
    ...(forRead ? { booking_info: null } : {}),
    tickets: (tickets || []).filter((t) => t.item_id === it.id),
    checkins: (checkins || []).map((c) => ({
      participantId: c.participants.id,
      name: c.participants.name,
      color: c.participants.color,
      checkedInAt: c.checked_in_at
    }))
  });

  return {
    trip: sanitizeTrip(trip, { forRead }),
    participants: (participants || []).map(publicParticipant),
    items: items.map(mapItem),
    expenses: expenses || [],
    candidates: candidates || [],
    // 준비물 메모에도 예약번호가 들어갈 수 있어 읽기 전용에는 항목 이름과 체크 상태만 준다.
    checklist: forRead ? (checklist || []).map((c) => ({ ...c, note: "" })) : checklist || [],
    // 이 기기가 누구인지. 기기 id(client_id)는 다른 참여자에게 노출하지 않고 본인 것만 서버가 풀어준다.
    me_id: (await mePromise)?.id || null
  };
}

// ---- 참여자 = 사람, 기기는 여러 개(participant_devices) ----
// 기기(client_id)로 그 사람을 찾는다. 같은 사람이 폰·PC·홈 화면 앱에서 들어와도 같은 참여자.
async function getParticipant(tripId, clientId) {
  if (!clientId) return null;
  const { data, error } = await supabase
    .from("participant_devices")
    .select("participants(*)")
    .eq("trip_id", tripId)
    .eq("client_id", clientId)
    .maybeSingle();
  if (error) throw error;
  return data ? data.participants : null;
}
async function bindDevice(tripId, participantId, clientId) {
  const { error } = await supabase
    .from("participant_devices")
    .upsert({ trip_id: tripId, client_id: clientId, participant_id: participantId }, { onConflict: "trip_id,client_id" });
  if (error) throw error;
}
async function createParticipant(trip, clientId, name, pin) {
  const { count } = await supabase
    .from("participants")
    .select("id", { count: "exact", head: true })
    .eq("trip_id", trip.id);
  const row = {
    trip_id: trip.id, client_id: clientId, name,
    color: PALETTE[(count || 0) % PALETTE.length],
    pin_hash: validPin(pin) ? hashPassword(String(pin).trim()) : null
  };
  let { data, error } = await supabase.from("participants").insert(row).select().single();
  // participants.client_id는 '처음 쓴 기기' 기록일 뿐이라, 기기를 다른 참여자로 옮긴 뒤 겹치면 접미사를 붙인다.
  if (error && error.code === "23505") {
    ({ data, error } = await supabase.from("participants").insert({ ...row, client_id: `${clientId}#${Date.now()}` }).select().single());
  }
  if (error) throw error;
  await bindDevice(trip.id, data.id, clientId);
  return data;
}
function publicParticipant(p) {
  const { client_id, pin_hash, ...rest } = p;
  return { ...rest, has_pin: !!pin_hash };
}
function validPin(pin) {
  return String(pin || "").trim().length >= 4;
}
// 마스터의 PIN은 여행을 만들 때 정한 마스터 비밀번호다(따로 PIN을 정했으면 그것도 통과).
// 반환: true/false, 아직 PIN이 없는 참여자(예전에 들어온 사람)면 null.
function checkPin(trip, participant, pin) {
  if (participant.pin_hash) return verifyPassword(pin, participant.pin_hash);
  if (participant.id === trip.master_participant_id && trip.master_password_hash) return verifyPassword(pin, trip.master_password_hash);
  return null;
}
async function isMasterClient(trip, clientId) {
  const p = await getParticipant(trip.id, clientId);
  return !!p && !!trip.master_participant_id && p.id === trip.master_participant_id;
}
const sameName = (a, b) => String(a || "").trim().toLowerCase() === String(b || "").trim().toLowerCase();

// 구조화된 JSON 응답은 structured outputs(output_config.format)로 받는다. 예전엔 강제 tool_choice로
// 받았는데 Sonnet 5.5는 그걸 거부(400)하고, auto로 바꾸면 Haiku 5.5가 가끔 도구 없이 글로 답했다(실측 ~20%).
// structured outputs는 스키마에 맞는 JSON을 보장한다. 호출부는 그대로 tool.input_schema를 넘기면 된다.
// thinking이 기본으로 켜진 모델이라 thinking 토큰도 max_tokens에 들어가므로 여유분을 더한다.
const THINKING_HEADROOM = 4000;
// 응답이 끝없이 늦어져도 요청이 영원히 매달리지 않게 끊는다. 긴 여행 생성이 1분 안팎이라 여유를 둔다.
const CLAUDE_TIMEOUT_MS = 180 * 1000;
// structured outputs 스키마 제약: 모든 object에 additionalProperties:false, 숫자/길이 제약 미지원.
function toStrictSchema(node) {
  if (Array.isArray(node)) return node.map(toStrictSchema);
  if (!node || typeof node !== "object") return node;
  const out = {};
  for (const [k, v] of Object.entries(node)) {
    if (["minimum", "maximum", "minLength", "maxLength", "minItems", "maxItems", "multipleOf"].includes(k)) continue;
    if (k === "properties") out.properties = Object.fromEntries(Object.entries(v).map(([pk, pv]) => [pk, toStrictSchema(pv)]));
    else out[k] = toStrictSchema(v);
  }
  if (out.type === "object") out.additionalProperties = false;
  return out;
}
async function callClaude({ system, messages, tool, maxTokens = 1024, model = CLAUDE_MODEL }) {
  const budget = maxTokens + THINKING_HEADROOM;
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    signal: AbortSignal.timeout(CLAUDE_TIMEOUT_MS),
    headers: {
      "content-type": "application/json",
      "x-api-key": ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01"
    },
    body: JSON.stringify({
      model,
      max_tokens: budget,
      system: `${system}\n\n응답 형식: ${tool.description}`,
      messages,
      output_config: { format: { type: "json_schema", schema: toStrictSchema(tool.input_schema) } }
    })
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Claude API 호출 실패 (${res.status}): ${text}`);
  }
  const data = await res.json();
  if (data.stop_reason === "max_tokens") {
    throw new Error(`Claude 응답이 max_tokens(${budget})에서 잘렸습니다.`);
  }
  if (data.stop_reason === "refusal") {
    throw new Error("Claude가 이 요청에 답하지 않았어요. 요청 문구를 바꿔 다시 시도해주세요.");
  }
  const text = data.content.filter((b) => b.type === "text").map((b) => b.text).join("");
  try {
    return JSON.parse(text);
  } catch (_) {
    throw new Error("Claude 응답을 JSON으로 읽지 못했습니다.");
  }
}

function nightsBetween(start, end) {
  return Math.round((new Date(end) - new Date(start)) / 86400000);
}

// AI 프롬프트용 일자별 날짜 목록: [{ day: 1, date: "2026-12-19", weekday: "토" }, ...].
// 날짜를 알려줘야 크리스마스·연말 같은 휴무일과 요일별 정기휴무, 계절(일몰 시각)을 반영할 수 있다.
function dayDates(start, days) {
  const weekdays = ["일", "월", "화", "수", "목", "금", "토"];
  const out = [];
  for (let i = 0; i < days; i++) {
    const d = new Date(start + "T00:00:00Z");
    d.setUTCDate(d.getUTCDate() + i);
    out.push({ day: i + 1, date: d.toISOString().slice(0, 10), weekday: weekdays[d.getUTCDay()] });
  }
  return out;
}

// 일정 생성·수정 프롬프트가 공유하는 해외/다도시 규칙.
const PLACE_RULES =
  "각 장소에는 city(그 장소가 실제로 있는 도시명, 한국어)와 search_query(구글 지도에서 정확히 찾히도록 현지 공식 명칭 + 도시명, " +
  "예: 'Alhambra Granada', 'Mercado de Triana Sevilla')를 반드시 채워. 여행지가 '스페인 남부'처럼 넓은 지역이거나 요청에 여러 도시가 " +
  "나오면 도시별로 묶어 지리적으로 자연스러운 순서로 돌고, 도시를 옮기는 날에는 category=transit 항목을 넣어 " +
  "(name 예: '세비야 → 그라나다 (ALSA 버스)', city=출발 도시, search_query=출발 역/터미널의 현지 명칭, duration_minutes=실제 소요시간, " +
  "to_name=도착 역/정류장 이름(한국어), to_city=도착 도시, to_search_query=도착 역/정류장의 현지 명칭 + 도시명, arrive_time=도착 시각). " +
  "도시 안에서 버스·트램을 타는 이동도 transit으로 넣고 같은 방식으로 출발·도착 정류장을 채워. 택시·도보는 도착지를 비워. " +
  "dates의 날짜·요일을 확인해서 공휴일(예: 12/25, 1/1)과 그 전날 오후·저녁, 요일별 정기휴무(예: 월요일 휴관 박물관)에 닫는 곳은 피하고, " +
  "계절의 일몰 시각을 고려해 야외 관광은 해 있을 때 배치해. 사전 예약이 필수인 곳(예: 알함브라)은 notes에 '사전 예약 필수'라고 적어.";

// trips.flight_out/flight_in/accommodation(jsonb)로부터 itinerary_items의 move/stay 항목을
// 다시 만든다. 이 두 카테고리는 항상 "여행 설정"이 원본(source of truth)이므로, 설정이 바뀔 때마다
// 기존 move/stay 항목을 지우고 최신 값으로 새로 채우는 방식(멱등)으로 동기화한다.
// - 가는 편은 도착지 쪽(그 도시에 도착하는) 공항을 1일차 근처에, 오는 편은 출발 공항을 마지막 날에 배치한다.
// - 숙소는 밤(night) n을 그 밤을 보내는 day_index(n)에 배치한다(n번째 밤 = n일차 끝 무렵). 마지막 날은
//   체크아웃하고 떠나는 날이라 숙소가 없다(nights = days - 1).
// - sort_order는 일반 항목(0, 1, 2...)과 절대 안 겹치도록 아주 작거나(가는 편) 아주 큰(숙소, 오는 편)
//   고정값을 쓴다. 그래서 다른 항목을 추가/생성할 때는 move/stay를 기준값 계산에서 빼야 한다.
async function syncFlightAndStayItems(trip) {
  const { error: delErr } = await supabase
    .from("itinerary_items")
    .delete()
    .eq("trip_id", trip.id)
    .in("category", ["move", "stay"]);
  if (delErr) throw delErr;

  const dayCount = nightsBetween(trip.start_date, trip.end_date) + 1;
  const nights = dayCount - 1;
  const dayDateOf = (dayIndex) => {
    const d = new Date(trip.start_date + "T00:00:00");
    d.setDate(d.getDate() + (dayIndex - 1));
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };
  const dateToDayIndex = (dateStr) => {
    if (!dateStr) return null;
    if (dateStr < trip.start_date) return 1;
    if (dateStr > trip.end_date) return dayCount;
    return Math.round((new Date(dateStr) - new Date(trip.start_date)) / 86400000) + 1;
  };

  const rows = [];

  const fo = trip.flight_out || {};
  if (fo.date && (fo.airport_name || fo.note)) {
    const day = dateToDayIndex(fo.date);
    rows.push({
      trip_id: trip.id, day_index: day, day_date: dayDateOf(day), category: "move",
      place_name: fo.airport_name || fo.note, address: fo.airport_address || null,
      lat: fo.lat ?? null, lng: fo.lng ?? null, start_time: fo.time || null,
      duration_minutes: null, notes: fo.note || "", is_added: false, sort_order: -1000
    });
  }
  const fi = trip.flight_in || {};
  if (fi.date && (fi.airport_name || fi.note)) {
    const day = dateToDayIndex(fi.date);
    rows.push({
      trip_id: trip.id, day_index: day, day_date: dayDateOf(day), category: "move",
      place_name: fi.airport_name || fi.note, address: fi.airport_address || null,
      lat: fi.lat ?? null, lng: fi.lng ?? null, start_time: fi.time || null,
      duration_minutes: null, notes: fi.note || "", is_added: false, sort_order: 1000
    });
  }

  // 숙소를 밤(night)별로 정규화한다. single 모드는 모든 밤이 같은 숙소, nightly 모드는 밤별로 다르다.
  const acc = trip.accommodation || {};
  const accByNight = {}; // night n -> { name, address, lat, lng }
  if (acc.mode === "single" && acc.single && acc.single.trim()) {
    for (let n = 1; n <= nights; n++) {
      accByNight[n] = {
        name: acc.single.trim(), address: acc.single_address || null,
        lat: acc.single_lat ?? null, lng: acc.single_lng ?? null
      };
    }
  } else if (acc.mode === "nightly" && acc.nightly) {
    const geoByNight = acc.nightly_geo || {};
    for (const [nStr, name] of Object.entries(acc.nightly)) {
      const n = Number(nStr);
      if (!name || !name.trim() || !(n >= 1 && n <= nights)) continue;
      const g = geoByNight[nStr] || {};
      accByNight[n] = { name: name.trim(), address: g.address || null, lat: g.lat ?? null, lng: g.lng ?? null };
    }
  }

  // 밤별 숙소로 두 종류의 stay 항목을 만든다:
  // (1) n번째 밤을 보내는 숙소를 n일차 끝(sort_order 500)에 → "오늘 밤 여기서 잔다".
  // (2) 그 숙소에서 다음날(n+1일차) 아침 출발지로 맨 앞(sort_order -900)에 → "전날 숙소에서 하루 시작".
  //     첫날(Day 1)은 전날이 없으니 제외되고, 마지막 날은 체크아웃 당일 아침 출발로 포함된다.
  for (const [nStr, a] of Object.entries(accByNight)) {
    const n = Number(nStr);
    rows.push({
      trip_id: trip.id, day_index: n, day_date: dayDateOf(n), category: "stay",
      place_name: a.name, address: a.address, lat: a.lat, lng: a.lng,
      start_time: null, duration_minutes: null, notes: "", is_added: false, sort_order: 500
    });
    const nextDay = n + 1;
    if (nextDay >= 2 && nextDay <= dayCount) {
      rows.push({
        trip_id: trip.id, day_index: nextDay, day_date: dayDateOf(nextDay), category: "stay",
        place_name: a.name, address: a.address, lat: a.lat, lng: a.lng,
        start_time: null, duration_minutes: null, notes: "숙소에서 출발", is_added: false, sort_order: -900
      });
    }
  }

  if (rows.length) {
    const { error } = await supabase.from("itinerary_items").insert(rows);
    if (error) throw error;
  }
}

const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || "*";

const app = express();
// 상태 조회(GET /api/trips/...)가 트립이 클수록 10~20KB대 JSON이라, gzip으로 압축해 전송량을 줄인다.
// 폴링(5s~30s 간격)마다 반복되는 요청이라 누적 효과가 있다. compression은 Content-Type/크기 기준으로
// 알아서 압축 대상을 고르므로(이미 압축된 이미지 등은 건너뜀) 안전하게 전역에 걸 수 있다.
app.use(compression());
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", ALLOWED_ORIGIN);
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});
// 티켓 업로드만 큰 본문을 받는다. 전역 파서보다 먼저 등록해야 기본 한도(100kb)에 걸리지 않는다.
app.use("/api/trips/:code/items/:itemId/tickets", express.json({ limit: "15mb" }));
app.use(express.json());
app.use(express.static(path.join(__dirname, "../src")));

// 숙소 AI 추천 (일자별). 트립 생성 전/후 어디서나 city/dates/style만 있으면 호출 가능한 stateless 엔드포인트.
app.post("/api/accommodation/suggest", async (req, res) => {
  try {
    if (aiRateLimited(req, res, "suggest", 20)) return;
    const { city, country, start_date, end_date, style } = req.body;
    if (!city || !start_date || !end_date) {
      return res.status(400).json({ error: "city, start_date, end_date는 필수입니다." });
    }
    const nights = nightsBetween(start_date, end_date);
    if (nights < 1) return res.status(400).json({ error: "오는 날은 가는 날보다 늦어야 합니다." });

    const input = await callClaude({
      system:
        "너는 여행 숙소 추천 도우미야. 주어진 여행지/일정/여행 스타일(휴양·미식·관광·쇼핑, 0~100)을 참고해서 " +
        "박(밤)마다 묵기 좋은 지역이나 숙소 유형을 한국어로 추천해. 실존하는 특정 호텔명을 단정적으로 말하기보다 " +
        "'중문 리조트 밀집 지역', '구시가지 게스트하우스' 처럼 지역+숙소 성격 위주로, 각 박 15자 내외 한 줄로.",
      messages: [
        {
          role: "user",
          content: JSON.stringify({ city, country, nights, style: style || {} })
        }
      ],
      maxTokens: Math.min(2048, 120 * nights + 300),
      tool: {
        name: "set_nightly_suggestions",
        description: "각 박에 대한 숙소 추천을 반환한다.",
        input_schema: {
          type: "object",
          properties: {
            nights: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  night: { type: "integer" },
                  suggestion: { type: "string" }
                },
                required: ["night", "suggestion"]
              }
            }
          },
          required: ["nights"]
        }
      }
    });

    const nightly = {};
    for (const n of input.nights || []) nightly[n.night] = n.suggestion;
    res.json({ nightly });
  } catch (err) {
    console.error("[POST /api/accommodation/suggest] 오류:", err.message);
    res.status(502).json({ error: err.message });
  }
});

// AI 일정 자동 생성 (일자별 장소 리스트). stateless — 좌표는 붙이지 않고 이름/카테고리/시간만
// 생성한다. 실제 위경도는 프론트에서 Google Places Text Search로 찾아 붙인 뒤 배치 저장한다.
app.post("/api/itinerary/generate", async (req, res) => {
  try {
    if (aiRateLimited(req, res, "generate", 10)) return;
    const { city, country, start_date, end_date, style, request_text, accommodation } = req.body;
    if (!city || !start_date || !end_date) {
      return res.status(400).json({ error: "city, start_date, end_date는 필수입니다." });
    }
    const days = nightsBetween(start_date, end_date) + 1;
    if (days < 1) return res.status(400).json({ error: "오는 날은 가는 날보다 늦어야 합니다." });
    if (days > 60) return res.status(400).json({ error: "AI 일정 생성은 60일까지 가능합니다." });

    const input = await callClaude({
      system:
        "너는 여행 일정 플래너야. 주어진 여행지·기간·여행 스타일(휴양·미식·관광·쇼핑, 0~100)·사용자의 구체적 요청·숙소 정보를 " +
        "참고해서 일자별로 방문할 장소 리스트를 만들어. 규칙: " +
        "1) 하루에 4~5곳, 시간 순서대로(start_time, 24시간 HH:MM). 2) 이동 동선이 자연스럽도록 지리적으로 가까운 곳끼리 묶어. " +
        "3) 카테고리는 tour(관광)/food(맛집)/cafe(카페)/shop(쇼핑)/transit(도시 간 이동) 중 하나. 항공편/숙소 항목은 만들지 마. " +
        "4) 사용자가 특정 지역·음식·활동을 언급했으면 최대한 반영해. " +
        "5) 장소 이름(name)은 한글로만(한자·중국어 금지), 실제 존재하는 구체적인 고유명사로 적어('맛있는 식당' 같은 일반 명사 금지). " +
        "식당·카페는 지어내지 말고 오래 영업한 유명한 곳(시장, 노포, 대표 타파스 바 등)처럼 실존이 확실한 곳만 골라. " +
        "6) notes는 한 줄(20자 내외)로 왜 추천하는지/뭘 하면 좋은지. " +
        "7) " + PLACE_RULES,
      messages: [
        {
          role: "user",
          content: JSON.stringify({
            city, country, days,
            dates: dayDates(start_date, days),
            style: style || {},
            request: request_text || "(특별한 요청 없음)",
            accommodation: accommodation || {}
          })
        }
      ],
      // 장소당 city/search_query가 붙어 토큰이 늘었다. 예전 상한(4096)은 13일 일정이면 하루 3곳 정도로 빈약해졌다.
      maxTokens: Math.min(24000, 800 + 1500 * days),
      tool: {
        name: "set_itinerary",
        description: "일자별 방문 장소 리스트를 반환한다.",
        input_schema: {
          type: "object",
          properties: {
            days: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  day: { type: "integer" },
                  items: {
                    type: "array",
                    items: {
                      type: "object",
                      properties: {
                        name: { type: "string" },
                        city: { type: "string", description: "이 장소가 있는 도시명(한국어)" },
                        search_query: { type: "string", description: "지도 검색용 현지 공식 명칭 + 도시명" },
                        category: { type: "string", enum: ["tour", "food", "cafe", "shop", "transit"] },
                        start_time: { type: "string", description: "HH:MM, 24시간제" },
                        duration_minutes: { type: "integer" },
                        notes: { type: "string" },
                        reservation_needed: { type: "boolean", description: "입장권·공연·인기 식당처럼 사전 예약/예매가 필요하면 true" },
                        to_name: { type: "string", description: "transit일 때 도착 역/정류장 이름(한국어)" },
                        to_city: { type: "string", description: "transit일 때 도착 도시(한국어)" },
                        to_search_query: { type: "string", description: "transit일 때 도착 역/정류장의 현지 명칭 + 도시명" },
                        arrive_time: { type: "string", description: "transit일 때 도착 시각 HH:MM" }
                      },
                      required: ["name", "city", "search_query", "category", "start_time"]
                    }
                  }
                },
                required: ["day", "items"]
              }
            }
          },
          required: ["days"]
        }
      }
    });

    res.json({ days: input.days || [] });
  } catch (err) {
    console.error("[POST /api/itinerary/generate] 오류:", err.message);
    res.status(502).json({ error: err.message });
  }
});

// AI 자연어 일정 수정. 현재 일정(id 포함)과 사용자의 자연어 요청을 받아, 반영에 필요한 최소한의
// 편집 op(add/update/delete) 목록을 반환한다. 좌표 resolve와 실제 저장은 프론트가 diff 확인 후 수행한다.
app.post("/api/itinerary/edit", async (req, res) => {
  try {
    if (aiRateLimited(req, res, "edit", 20)) return;
    const { city, country, days, start_date, request_text, itinerary } = req.body;
    if (!request_text || !request_text.trim()) {
      return res.status(400).json({ error: "수정 요청 내용(request_text)은 필수입니다." });
    }
    if (!Array.isArray(itinerary)) {
      return res.status(400).json({ error: "itinerary 배열은 필수입니다." });
    }

    const input = await callClaude({
      system:
        "너는 여행 일정 편집기야. 사용자의 자연어 요청과 현재 일정(itinerary: 각 항목에 id/day/name/category/start_time/notes)을 보고, " +
        "요청을 반영하기 위한 '최소한의' 편집 목록(operations)을 만들어. 규칙: " +
        "1) 요청과 관련된 항목만 건드려. 언급되지 않은 항목은 그대로 두고 op를 만들지 마. " +
        "2) update/delete는 반드시 제공된 itinerary에 있는 실제 id를 target_id로 지정해(없는 id 지어내지 마). " +
        "3) add는 day(1부터), name, category, start_time을 채워. 장소명은 '장소명 + 도시명'으로 지도에서 실제 찾아질 구체적 고유명사로. " +
        "4) category는 tour(관광)/food(맛집)/cafe(카페)/shop(쇼핑)/transit(교통) 중 하나. 숙소·항공편은 절대 만들지 마. " +
        "5) 하루 안에서 시간 순서가 자연스럽도록 start_time(HH:MM, 24시간제)을 정해. " +
        "6) reason은 한국어 한 줄로 이 변경을 왜 했는지 사용자에게 보여줄 설명. " +
        "7) 요청이 일정과 무관하거나 바꿀 게 없으면 operations를 빈 배열로 반환해. " +
        "8) add/update에는 " + PLACE_RULES,
      messages: [
        {
          role: "user",
          content: JSON.stringify({
            city, country, days,
            ...(start_date ? { dates: dayDates(start_date, days) } : {}),
            request: request_text,
            itinerary
          })
        }
      ],
      maxTokens: 6000,
      model: CLAUDE_MODEL_SMART,
      tool: {
        name: "edit_itinerary",
        description: "자연어 요청에 따라 기존 일정에 대한 최소한의 편집(추가/수정/삭제) 목록을 반환한다.",
        input_schema: {
          type: "object",
          properties: {
            operations: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  action: { type: "string", enum: ["add", "update", "delete"] },
                  target_id: { type: "string", description: "update/delete 대상 기존 항목의 id (제공된 itinerary의 id)" },
                  day: { type: "integer", description: "add/update 시 일차(1부터)" },
                  name: { type: "string", description: "add/update 시 장소명" },
                  city: { type: "string", description: "add/update 시 이 장소가 있는 도시명(한국어)" },
                  search_query: { type: "string", description: "add/update 시 지도 검색용 현지 공식 명칭 + 도시명" },
                  category: { type: "string", enum: ["tour", "food", "cafe", "shop", "transit"] },
                  start_time: { type: "string", description: "HH:MM, 24시간제" },
                  duration_minutes: { type: "integer" },
                  notes: { type: "string" },
                  to_name: { type: "string", description: "transit일 때 도착 역/정류장 이름(한국어). 택시·도보는 비움" },
                  to_city: { type: "string", description: "transit일 때 도착 도시(한국어)" },
                  to_search_query: { type: "string", description: "transit일 때 도착 역/정류장의 현지 명칭 + 도시명" },
                  arrive_time: { type: "string", description: "transit일 때 도착 시각 HH:MM" },
                  reason: { type: "string", description: "이 변경을 한 이유(한국어 한 줄)" }
                },
                required: ["action", "reason"]
              }
            }
          },
          required: ["operations"]
        }
      }
    });

    res.json({ operations: input.operations || [] });
  } catch (err) {
    console.error("[POST /api/itinerary/edit] 오류:", err.message);
    res.status(502).json({ error: err.message });
  }
});

// 일정 항목 일괄 생성 (AI 생성 결과를 좌표까지 붙여 한 번에 저장할 때 사용)
app.post("/api/trips/:code/items/batch", async (req, res) => {
  try {
    const trip = await findTripByCode(req.params.code);
    if (!trip) return res.status(404).json({ error: "해당 코드의 여행을 찾을 수 없습니다." });

    const { items } = req.body;
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: "items 배열은 필수입니다." });
    }

    const dayIndexes = [...new Set(items.map((i) => i.day_index))];
    const { data: existing, error: existErr } = await supabase
      .from("itinerary_items")
      .select("day_index, sort_order, category")
      .eq("trip_id", trip.id)
      .in("day_index", dayIndexes);
    if (existErr) throw existErr;

    // move/stay(항공편/숙소)는 sort_order를 항상 맨 앞/맨 뒤 고정값으로 쓰므로, 일반 항목의
    // "다음 순번" 계산에서는 빼야 항공편/숙소보다 뒤로 밀리지 않는다.
    const maxByDay = {};
    (existing || [])
      .filter((r) => r.category !== "move" && r.category !== "stay")
      .forEach((r) => {
        maxByDay[r.day_index] = Math.max(maxByDay[r.day_index] ?? -1, r.sort_order);
      });

    const rows = items.map((it) => {
      maxByDay[it.day_index] = (maxByDay[it.day_index] ?? -1) + 1;
      return {
        trip_id: trip.id,
        day_index: it.day_index,
        day_date: it.day_date,
        category: it.category || "tour",
        place_name: it.place_name,
        address: it.address || null,
        lat: it.lat ?? null,
        lng: it.lng ?? null,
        start_time: it.start_time || null,
        duration_minutes: it.duration_minutes || null,
        notes: it.notes || "",
        booking_status: normBookingStatus(it.booking_status),
        booking_info: (it.booking_info || "").trim() || null,
        ...arrivalFields(it),
        ...stopsField(it),
        ...guideField(it),
        is_added: false,
        is_ai: it.is_ai !== false, // 기본은 AI 생성. 사용자가 준 일정을 일괄 입력할 땐 false로 보낸다
        sort_order: maxByDay[it.day_index]
      };
    });

    const { data, error } = await supabase.from("itinerary_items").insert(rows).select();
    if (error) throw error;

    res.status(201).json({ items: data.map((it) => ({ ...it, checkins: [] })) });
  } catch (err) {
    console.error("[POST /api/trips/:code/items/batch] 오류:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// 여행 생성 + 생성자를 첫 참여자로 등록
app.post("/api/trips", async (req, res) => {
  try {
    const {
      name, city, country, start_date, end_date,
      flight_out, flight_in, accommodation, style,
      creator_client_id, creator_name, master_password
    } = req.body;

    if (!name || !start_date || !end_date || !creator_client_id || !creator_name) {
      return res.status(400).json({ error: "name, start_date, end_date, creator_client_id, creator_name은 필수입니다." });
    }

    let trip = null;
    for (let attempt = 0; attempt < 5 && !trip; attempt++) {
      const join_code = makeJoinCode();
      const { data, error } = await supabase
        .from("trips")
        .insert({
          name, city, country, start_date, end_date,
          flight_out, flight_in,
          accommodation: accommodation || { mode: "none" },
          style: style || {},
          join_code,
          read_token: makeReadToken(),
          master_client_id: creator_client_id,
          master_name: creator_name,
          master_password_hash: master_password && String(master_password).trim() ? hashPassword(String(master_password).trim()) : null
        })
        .select()
        .single();
      if (error && error.code !== "23505") throw error; // 23505 = unique_violation, join_code 충돌 시 재시도
      if (data) trip = data;
    }
    if (!trip) throw new Error("참여 코드 생성에 계속 실패했습니다. 다시 시도해주세요.");

    await syncFlightAndStayItems(trip);

    const participant = await createParticipant(trip, creator_client_id, creator_name, master_password);
    const { data: withMaster, error: mErr } = await supabase
      .from("trips")
      .update({ master_participant_id: participant.id })
      .eq("id", trip.id)
      .select()
      .single();
    if (mErr) throw mErr;

    res.status(201).json({ trip: sanitizeTrip(withMaster), participant: publicParticipant(participant) });
  } catch (err) {
    console.error("[POST /api/trips] 오류:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// 읽기전용 토큰으로 트립 상태 조회. join_code를 노출하지 않아(sanitizeTrip forRead) 이 링크를 받은
// 사람은 편집 API를 호출할 수 없다. 쓰기 라우트는 전부 join_code(코드) 기반이라 자연히 막힌다.
// 주의: 경로 세그먼트 수가 달라 "/api/trips/:code"와 겹치지 않는다(먼저/나중 등록 무관).
app.get("/api/trips/ro/:token", async (req, res) => {
  try {
    const { data: trip, error } = await supabase
      .from("trips")
      .select("*")
      .eq("read_token", req.params.token)
      .maybeSingle();
    if (error) throw error;
    if (!trip) return res.status(404).json({ error: "유효하지 않은 읽기 전용 링크입니다." });
    const state = await loadTripState(trip, { forRead: true });
    res.json(state);
  } catch (err) {
    console.error("[GET /api/trips/ro/:token] 오류:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// 코드로 트립 전체 상태 조회
app.get("/api/trips/:code", async (req, res) => {
  try {
    const trip = await findTripByCode(req.params.code);
    if (!trip) return res.status(404).json({ error: "해당 코드의 여행을 찾을 수 없습니다." });
    const state = await loadTripState(trip, { cid: String(req.query.cid || "") });
    res.json(state);
  } catch (err) {
    console.error("[GET /api/trips/:code] 오류:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// 여행 설정 수정 (이름/도시/날짜/항공편/숙소/스타일). 날짜 범위가 바뀌면 기존 일정 항목의
// day_date를 새 시작일 기준으로 다시 계산하고, 범위 밖으로 밀려난 항목은 마지막 날로 당겨서
// (삭제하지 않고) 보존한다.
app.put("/api/trips/:code", async (req, res) => {
  try {
    const trip = await findTripByCode(req.params.code);
    if (!trip) return res.status(404).json({ error: "해당 코드의 여행을 찾을 수 없습니다." });

    const { name, city, country, start_date, end_date, flight_out, flight_in, accommodation, style, budget, currency, retro_note } = req.body;
    if (!name || !start_date || !end_date) {
      return res.status(400).json({ error: "name, start_date, end_date는 필수입니다." });
    }
    if (end_date < start_date) {
      return res.status(400).json({ error: "오는 날은 가는 날보다 늦어야 합니다." });
    }

    const patch = { name, city, country, start_date, end_date };
    if (flight_out !== undefined) patch.flight_out = flight_out;
    if (flight_in !== undefined) patch.flight_in = flight_in;
    if (accommodation !== undefined) patch.accommodation = accommodation;
    if (style !== undefined) patch.style = style;
    if (budget !== undefined) patch.budget = budget === null || budget === "" ? null : Number(budget);
    if (currency !== undefined) patch.currency = currency;
    if (retro_note !== undefined) patch.retro_note = retro_note;

    const { data: updatedTrip, error: updErr } = await supabase
      .from("trips")
      .update(patch)
      .eq("id", trip.id)
      .select()
      .single();
    if (updErr) throw updErr;

    // move/stay는 이 아래에서 flight_out/flight_in/accommodation을 기준으로 통째로 다시 만들기 때문에
    // (syncFlightAndStayItems), 날짜 범위 축소로 밀려난 항목을 당겨오는 이 relocation은 그 외 항목만 다룬다.
    const newDayCount = nightsBetween(start_date, end_date) + 1;
    const { data: items, error: itemsErr } = await supabase
      .from("itinerary_items")
      .select("id, day_index, category")
      .eq("trip_id", trip.id);
    if (itemsErr) throw itemsErr;

    let movedItemCount = 0;
    await Promise.all(
      items
        .filter((item) => item.category !== "move" && item.category !== "stay")
        .map((item) => {
          const newDayIndex = Math.min(item.day_index, newDayCount);
          if (newDayIndex !== item.day_index) movedItemCount++;
          const d = new Date(start_date + "T00:00:00");
          d.setDate(d.getDate() + (newDayIndex - 1));
          const newDayDate = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
          return supabase
            .from("itinerary_items")
            .update({ day_index: newDayIndex, day_date: newDayDate })
            .eq("id", item.id);
        })
    );

    await syncFlightAndStayItems(updatedTrip);

    res.json({ trip: sanitizeTrip(updatedTrip), movedItemCount });
  } catch (err) {
    console.error("[PUT /api/trips/:code] 오류:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// 참여 코드로 입장 (없으면 새 참여자 등록, 있으면 이름만 갱신)
app.post("/api/trips/:code/join", async (req, res) => {
  try {
    const { client_id, name, pin } = req.body;
    if (!client_id || !name || !name.trim()) return res.status(400).json({ error: "client_id, name은 필수입니다." });

    const trip = await findTripByCode(req.params.code);
    if (!trip) return res.status(404).json({ error: "해당 코드의 여행을 찾을 수 없습니다." });
    const nm = name.trim();

    const mine = await getParticipant(trip.id, client_id);
    if (mine && sameName(mine.name, nm)) return res.json({ trip: sanitizeTrip(trip), participant: publicParticipant(mine) });

    const { data: people, error: pErr } = await supabase.from("participants").select("*").eq("trip_id", trip.id);
    if (pErr) throw pErr;
    const same = people.find((p) => sameName(p.name, nm));

    if (same) {
      // 같은 이름 = 같은 사람이 다른 기기로 돌아온 것. PIN으로 본인 확인 후 이 기기를 그 사람에게 붙인다.
      const rlKey = `pin:${clientIp(req)}:${trip.id}`;
      const rlWindow = 15 * 60 * 1000;
      const rl = rateLimit(rlKey, { max: 10, windowMs: rlWindow });
      if (rl.limited) {
        res.setHeader("Retry-After", String(rl.retryAfter));
        return res.status(429).json({ error: `시도가 너무 많습니다. ${Math.ceil(rl.retryAfter / 60)}분 후에 다시 시도해주세요.` });
      }
      const ok = checkPin(trip, same, pin);
      if (ok === null) {
        // 예전에 PIN 없이 들어온 참여자: 이번에 정한 PIN이 그 사람의 PIN이 된다.
        if (!validPin(pin)) return res.status(400).json({ error: "PIN(4자리 이상)을 정해주세요. 다른 기기에서 이어서 들어올 때 필요해요." });
        const { error } = await supabase.from("participants").update({ pin_hash: hashPassword(String(pin).trim()) }).eq("id", same.id);
        if (error) throw error;
      } else if (!ok) {
        rateAddFailure(rlKey, rlWindow);
        return res.status(401).json({ error: `'${same.name}' 이름은 이미 있어요. PIN이 맞지 않아요 (다른 사람이라면 다른 이름을 써주세요).` });
      }
      rateReset(rlKey);
      await bindDevice(trip.id, same.id, client_id);
      return res.json({ trip: sanitizeTrip(trip), participant: publicParticipant(same) });
    }

    if (mine) {
      // 이 기기가 이미 참여 중인데 새 이름을 쓴 경우: 사람을 새로 만들지 않고 이름만 바꾼다.
      const { data, error } = await supabase.from("participants").update({ name: nm }).eq("id", mine.id).select().single();
      if (error) throw error;
      return res.json({ trip: sanitizeTrip(trip), participant: publicParticipant(data) });
    }

    if (!validPin(pin)) return res.status(400).json({ error: "PIN(4자리 이상)을 정해주세요. 다른 기기에서 이어서 들어올 때 필요해요." });
    const participant = await createParticipant(trip, client_id, nm, pin);
    res.status(201).json({ trip: sanitizeTrip(trip), participant: publicParticipant(participant) });
  } catch (err) {
    console.error("[POST /api/trips/:code/join] 오류:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// 내 PIN 설정/변경. 이미 이 사람으로 인증된 기기에서만 가능하다(기기가 곧 증명).
// 마스터는 PIN = 마스터 비밀번호라 둘을 함께 바꾼다.
app.put("/api/trips/:code/my-pin", async (req, res) => {
  try {
    const trip = await findTripByCode(req.params.code);
    if (!trip) return res.status(404).json({ error: "해당 코드의 여행을 찾을 수 없습니다." });
    const { client_id, pin } = req.body;
    const me = await getParticipant(trip.id, client_id);
    if (!me) return res.status(403).json({ error: "이 여행에 먼저 참여해주세요." });
    if (!validPin(pin)) return res.status(400).json({ error: "PIN은 4자리 이상으로 정해주세요." });
    const hash = hashPassword(String(pin).trim());
    const { error } = await supabase.from("participants").update({ pin_hash: hash }).eq("id", me.id);
    if (error) throw error;
    if (me.id === trip.master_participant_id) {
      const { error: tErr } = await supabase.from("trips").update({ master_password_hash: hash }).eq("id", trip.id);
      if (tErr) throw tErr;
    }
    res.status(204).send();
  } catch (err) {
    console.error("[PUT /api/trips/:code/my-pin] 오류:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// 이동 일정의 도착지(열차 도착역 등). 이름이 비면 도착지 전체를 지운다.
const ARRIVAL_KEYS = ["to_place_name", "to_address", "to_lat", "to_lng", "arrive_time"];
function arrivalFields(src) {
  const name = (src.to_place_name || "").trim();
  if (!name) return { to_place_name: null, to_address: null, to_lat: null, to_lng: null, arrive_time: null };
  const num = (v) => (v === null || v === undefined || v === "" || !Number.isFinite(+v) ? null : +v);
  return {
    to_place_name: name,
    to_address: (src.to_address || "").trim() || null,
    to_lat: num(src.to_lat),
    to_lng: num(src.to_lng),
    arrive_time: src.arrive_time || null
  };
}

// 투어 코스 지점(한 일정 안에서 들르는 곳들). [{name, address, lat, lng, time, minutes, note}] 최대 20개, 비면 null.
function normStops(v) {
  if (!Array.isArray(v)) return null;
  const num = (x) => (x === null || x === undefined || x === "" || !Number.isFinite(+x) ? null : +x);
  const out = v.slice(0, 20)
    .map((st) => ({
      name: String(st?.name || "").trim().slice(0, 120), address: String(st?.address || "").trim().slice(0, 200) || null, lat: num(st?.lat), lng: num(st?.lng),
      time: /^\d{1,2}:\d{2}/.test(st?.time || "") ? String(st.time).slice(0, 5) : null,
      minutes: num(st?.minutes) && num(st?.minutes) > 0 ? Math.round(num(st.minutes)) : null,
      note: String(st?.note || "").trim().slice(0, 300) || null,
      guide: String(st?.guide || "").trim().slice(0, 2000) || null
    }))
    .filter((st) => st.name);
  return out.length ? out : null;
}
// stops 칸은 보낸 경우에만 넣는다(마이그레이션 015 전 서버가 먼저 배포돼도 일반 추가가 깨지지 않게).
function stopsField(src) {
  return src && src.stops !== undefined ? { stops: normStops(src.stops) } : {};
}
// 꿀Tip(장소의 역사·문화 이야기, 줄마다 한 항목). 마이그레이션 018 전에도 안전하도록 보낸 경우에만 넣는다.
function guideField(src) {
  return src && src.guide !== undefined ? { guide: String(src.guide || "").trim().slice(0, 4000) || null } : {};
}

// 일정 항목 추가
app.post("/api/trips/:code/items", async (req, res) => {
  try {
    const trip = await findTripByCode(req.params.code);
    if (!trip) return res.status(404).json({ error: "해당 코드의 여행을 찾을 수 없습니다." });

    const {
      day_index, day_date, category, place_name, address,
      lat, lng, start_time, duration_minutes, notes, is_added, is_ai, booking_status, booking_info
    } = req.body;
    if (day_index == null || !day_date || !place_name) {
      return res.status(400).json({ error: "day_index, day_date, place_name은 필수입니다." });
    }

    // move/stay(항공편/숙소)의 sort_order는 항상 맨 앞/맨 뒤 고정값이라 "다음 순번" 계산에서 제외한다.
    const { data: maxRow } = await supabase
      .from("itinerary_items")
      .select("sort_order")
      .eq("trip_id", trip.id)
      .eq("day_index", day_index)
      .not("category", "in", "(move,stay)")
      .order("sort_order", { ascending: false })
      .limit(1)
      .maybeSingle();
    const nextOrder = maxRow ? maxRow.sort_order + 1 : 0;

    const { data: item, error } = await supabase
      .from("itinerary_items")
      .insert({
        trip_id: trip.id, day_index, day_date,
        category: category || "tour", place_name, address,
        lat, lng, start_time, duration_minutes, notes,
        booking_status: normBookingStatus(booking_status), booking_info: (booking_info || "").trim() || null,
        ...arrivalFields(req.body),
        ...stopsField(req.body),
        ...guideField(req.body),
        is_added: !!is_added, is_ai: !!is_ai, sort_order: nextOrder
      })
      .select()
      .single();
    if (error) throw error;

    res.status(201).json({ item: { ...item, checkins: [] } });
  } catch (err) {
    console.error("[POST /api/trips/:code/items] 오류:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// 일차 내 순서 일괄 변경 (드래그 재정렬)
// 주의: Express는 라우트를 등록 순서대로 매칭한다. "/items/reorder"는 "/items/:itemId"와도
// 매칭되므로(itemId="reorder"), 아래 :itemId 라우트보다 반드시 먼저 등록해야 한다.
app.put("/api/trips/:code/items/reorder", async (req, res) => {
  try {
    const trip = await findTripByCode(req.params.code);
    if (!trip) return res.status(404).json({ error: "해당 코드의 여행을 찾을 수 없습니다." });

    const { order } = req.body; // 순서대로 나열된 itemId 배열
    if (!Array.isArray(order) || order.length === 0) {
      return res.status(400).json({ error: "order(itemId 배열)는 필수입니다." });
    }

    await Promise.all(
      order.map((itemId, idx) =>
        supabase
          .from("itinerary_items")
          .update({ sort_order: idx })
          .eq("id", itemId)
          .eq("trip_id", trip.id)
      )
    );

    res.json({ ok: true });
  } catch (err) {
    console.error("[PUT /api/trips/:code/items/reorder] 오류:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// ---------------- 일정 후보(위시리스트) ----------------
// 아직 며칠차에 넣을지 안 정한 "가고 싶은 곳" 풀. day_index가 없어 기존 일정 정렬/날씨/동기화와
// 완전히 분리된다. "N일차로 보내기"(promote)는 itinerary_items로 옮기고 후보에서 삭제한다.
app.post("/api/trips/:code/candidates", async (req, res) => {
  try {
    const trip = await findTripByCode(req.params.code);
    if (!trip) return res.status(404).json({ error: "해당 코드의 여행을 찾을 수 없습니다." });
    const { category, place_name, address, lat, lng, notes } = req.body;
    if (!place_name || !place_name.trim()) return res.status(400).json({ error: "place_name은 필수입니다." });
    const { data, error } = await supabase
      .from("trip_candidates")
      .insert({
        trip_id: trip.id, category: category || "tour", place_name: place_name.trim(),
        address: address || null, lat: lat ?? null, lng: lng ?? null, notes: notes || ""
      })
      .select().single();
    if (error) throw error;
    res.json(data);
  } catch (err) {
    console.error("[POST /api/trips/:code/candidates] 오류:", err.message);
    res.status(500).json({ error: err.message });
  }
});

app.put("/api/trips/:code/candidates/:id", async (req, res) => {
  try {
    const trip = await findTripByCode(req.params.code);
    if (!trip) return res.status(404).json({ error: "해당 코드의 여행을 찾을 수 없습니다." });
    const { category, place_name, address, lat, lng, notes } = req.body;
    const patch = {};
    if (category !== undefined) patch.category = category;
    if (place_name !== undefined) patch.place_name = place_name;
    if (address !== undefined) patch.address = address;
    if (lat !== undefined) patch.lat = lat;
    if (lng !== undefined) patch.lng = lng;
    if (notes !== undefined) patch.notes = notes;
    const { data, error } = await supabase
      .from("trip_candidates").update(patch)
      .eq("id", req.params.id).eq("trip_id", trip.id)
      .select().single();
    if (error) throw error;
    res.json(data);
  } catch (err) {
    console.error("[PUT /api/trips/:code/candidates/:id] 오류:", err.message);
    res.status(500).json({ error: err.message });
  }
});

app.delete("/api/trips/:code/candidates/:id", async (req, res) => {
  try {
    const trip = await findTripByCode(req.params.code);
    if (!trip) return res.status(404).json({ error: "해당 코드의 여행을 찾을 수 없습니다." });
    const { error } = await supabase
      .from("trip_candidates").delete()
      .eq("id", req.params.id).eq("trip_id", trip.id);
    if (error) throw error;
    res.json({ ok: true });
  } catch (err) {
    console.error("[DELETE /api/trips/:code/candidates/:id] 오류:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// 후보를 N일차 일정으로 이동: itinerary_items에 추가하고 후보에서 삭제한다.
app.post("/api/trips/:code/candidates/:id/promote", async (req, res) => {
  try {
    const trip = await findTripByCode(req.params.code);
    if (!trip) return res.status(404).json({ error: "해당 코드의 여행을 찾을 수 없습니다." });
    // 여행 기간을 벗어난 day_index를 그대로 받으면 어느 화면에도 안 보이는 '유령 일정'이 만들어져
    // 상태 응답만 오염시킨다(일차 탭은 1..dayCount만 그리기 때문). 상한까지 검증한다.
    const dayCount = nightsBetween(trip.start_date, trip.end_date) + 1;
    const dayIndex = Number(req.body.day_index);
    if (!Number.isInteger(dayIndex) || dayIndex < 1 || dayIndex > dayCount) {
      return res.status(400).json({ error: `day_index는 1~${dayCount} 사이여야 합니다.` });
    }

    const { data: cand, error: cErr } = await supabase
      .from("trip_candidates").select("*")
      .eq("id", req.params.id).eq("trip_id", trip.id).maybeSingle();
    if (cErr) throw cErr;
    if (!cand) return res.status(404).json({ error: "후보를 찾을 수 없습니다." });

    // day_date는 trip 시작일 기준으로 서버가 계산(클라이언트 시간대 오차 방지).
    const d = new Date(trip.start_date + "T00:00:00");
    d.setDate(d.getDate() + (dayIndex - 1));
    const dayDate = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

    // 해당 일 일반 항목의 다음 순번(고정 sort_order를 쓰는 move/stay는 제외).
    const { data: maxRow } = await supabase
      .from("itinerary_items").select("sort_order")
      .eq("trip_id", trip.id).eq("day_index", dayIndex)
      .not("category", "in", "(move,stay)")
      .order("sort_order", { ascending: false }).limit(1).maybeSingle();
    const nextOrder = maxRow ? maxRow.sort_order + 1 : 0;

    const { data: item, error: insErr } = await supabase
      .from("itinerary_items").insert({
        trip_id: trip.id, day_index: dayIndex, day_date: dayDate,
        category: cand.category || "tour", place_name: cand.place_name,
        address: cand.address, lat: cand.lat, lng: cand.lng,
        start_time: null, duration_minutes: null, notes: cand.notes || "",
        is_added: false, sort_order: nextOrder
      })
      .select().single();
    if (insErr) throw insErr;

    const { error: delErr } = await supabase
      .from("trip_candidates").delete().eq("id", cand.id).eq("trip_id", trip.id);
    if (delErr) throw delErr;

    res.json({ ok: true, item });
  } catch (err) {
    console.error("[POST /api/trips/:code/candidates/:id/promote] 오류:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// 일정 항목 수정 (내용/시간/일차 이동 등)
app.put("/api/trips/:code/items/:itemId", async (req, res) => {
  try {
    const trip = await findTripByCode(req.params.code);
    if (!trip) return res.status(404).json({ error: "해당 코드의 여행을 찾을 수 없습니다." });

    const fields = [
      "day_index", "day_date", "category", "place_name", "address",
      "lat", "lng", "start_time", "duration_minutes", "notes", "rating"
    ];
    const patch = {};
    for (const f of fields) if (req.body[f] !== undefined) patch[f] = req.body[f];
    if (req.body.booking_status !== undefined) patch.booking_status = normBookingStatus(req.body.booking_status);
    if (req.body.booking_info !== undefined) patch.booking_info = (req.body.booking_info || "").trim() || null;
    if (typeof req.body.is_ai === "boolean") patch.is_ai = req.body.is_ai;
    if (ARRIVAL_KEYS.some((k) => req.body[k] !== undefined)) Object.assign(patch, arrivalFields(req.body));
    Object.assign(patch, stopsField(req.body), guideField(req.body));
    // 장소(이름/좌표)가 바뀌면 저장해둔 영업시간은 다른 장소 것이 되므로 비운다(화면이 다시 불러온다).
    if (patch.place_name !== undefined || patch.lat !== undefined || patch.lng !== undefined) patch.hours = null;

    const { data, error } = await supabase
      .from("itinerary_items")
      .update(patch)
      .eq("id", req.params.itemId)
      .eq("trip_id", trip.id)
      .select()
      .maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: "해당 일정 항목을 찾을 수 없습니다." });

    res.json({ item: data });
  } catch (err) {
    console.error("[PUT /api/trips/:code/items/:itemId] 오류:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// 방문 상태 변경 (체크인 / 건너뛰기 / 되돌리기)
app.patch("/api/trips/:code/items/:itemId/status", async (req, res) => {
  try {
    const trip = await findTripByCode(req.params.code);
    if (!trip) return res.status(404).json({ error: "해당 코드의 여행을 찾을 수 없습니다." });

    const { client_id, status, checked_in_at } = req.body;
    if (!client_id || !["planned", "visited", "skipped"].includes(status)) {
      return res.status(400).json({ error: "client_id와 status(planned/visited/skipped)는 필수입니다." });
    }

    const participant = await getParticipant(trip.id, client_id);
    if (!participant) return res.status(403).json({ error: "이 여행에 먼저 참여해주세요." });

    const { data: item, error } = await supabase
      .from("itinerary_items")
      .update({ status })
      .eq("id", req.params.itemId)
      .eq("trip_id", trip.id)
      .select()
      .maybeSingle();
    if (error) throw error;
    if (!item) return res.status(404).json({ error: "해당 일정 항목을 찾을 수 없습니다." });

    if (status === "visited") {
      const { error: checkinErr } = await supabase
        .from("checkins")
        .upsert(
          { item_id: item.id, participant_id: participant.id, ...(validPastTime(checked_in_at) ? { checked_in_at } : {}) },
          { onConflict: "item_id,participant_id", ignoreDuplicates: true }
        );
      if (checkinErr) throw checkinErr;
    } else {
      await supabase.from("checkins").delete().eq("item_id", item.id);
    }

    const { data: checkinRows, error: cErr } = await supabase
      .from("checkins")
      .select("checked_in_at, participants(id, name, color)")
      .eq("item_id", item.id);
    if (cErr) throw cErr;

    res.json({
      item: {
        ...item,
        checkins: checkinRows.map((c) => ({
          participantId: c.participants.id,
          name: c.participants.name,
          color: c.participants.color,
          checkedInAt: c.checked_in_at
        }))
      }
    });
  } catch (err) {
    console.error("[PATCH /api/trips/:code/items/:itemId/status] 오류:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// 일정 항목 삭제
// ---------------- 티켓·바우처 파일 ----------------
// 파일은 비공개 버킷에 두고 항상 서버를 거쳐 받는다. 참여 코드를 아는 사람만 접근하고, 읽기 토큰으로는 받을 수 없다.
const TICKET_BUCKET = "trip-tickets";
const TICKET_MAX_BYTES = 10 * 1024 * 1024;
const TICKET_MAX_PER_ITEM = 5;
const TICKET_TYPES = { "application/pdf": "pdf", "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };

// 브라우저가 알려 준 형식을 믿지 않고 파일 앞부분으로 실제 형식을 확인한다.
function ticketBytesMatch(buf, mime) {
  if (mime === "application/pdf") return buf.subarray(0, 5).toString("latin1") === "%PDF-";
  if (mime === "image/png") return buf.subarray(0, 4).toString("hex") === "89504e47";
  if (mime === "image/jpeg") return buf.subarray(0, 3).toString("hex") === "ffd8ff";
  if (mime === "image/webp") return buf.subarray(8, 12).toString("latin1") === "WEBP";
  return false;
}

app.post("/api/trips/:code/items/:itemId/tickets", async (req, res) => {
  try {
    const trip = await findTripByCode(req.params.code);
    if (!trip) return res.status(404).json({ error: "해당 코드의 여행을 찾을 수 없습니다." });

    const rlKey = `ticket:${clientIp(req)}`;
    const rl = rateLimit(rlKey, { max: 30, windowMs: AI_WINDOW_MS });
    if (rl.limited) return res.status(429).json({ error: "파일을 너무 많이 올렸어요. 잠시 뒤에 다시 시도해주세요." });
    rateAddFailure(rlKey, AI_WINDOW_MS);

    const { file_name, mime, data } = req.body;
    if (!TICKET_TYPES[mime]) return res.status(400).json({ error: "PDF, PNG, JPG, WEBP 파일만 올릴 수 있어요." });
    if (typeof data !== "string" || !data) return res.status(400).json({ error: "파일이 비어 있어요." });
    const buf = Buffer.from(data, "base64");
    if (buf.length === 0) return res.status(400).json({ error: "파일이 비어 있어요." });
    if (buf.length > TICKET_MAX_BYTES) return res.status(413).json({ error: "파일은 10MB까지 올릴 수 있어요." });
    if (!ticketBytesMatch(buf, mime)) return res.status(400).json({ error: "파일 형식이 올바르지 않아요." });

    const { data: item, error: itemErr } = await supabase
      .from("itinerary_items")
      .select("id, category")
      .eq("id", req.params.itemId)
      .eq("trip_id", trip.id)
      .maybeSingle();
    if (itemErr) throw itemErr;
    if (!item) return res.status(404).json({ error: "해당 일정 항목을 찾을 수 없습니다." });
    // 숙소·항공편 항목은 여행 설정을 저장할 때 다시 만들어져 티켓이 함께 사라진다.
    if (item.category === "stay" || item.category === "move") {
      return res.status(400).json({ error: "숙소·항공편 항목에는 티켓을 붙일 수 없어요." });
    }

    const { count, error: countErr } = await supabase
      .from("item_tickets")
      .select("id", { count: "exact", head: true })
      .eq("item_id", item.id);
    if (countErr) throw countErr;
    if (count >= TICKET_MAX_PER_ITEM) return res.status(400).json({ error: `일정 하나에 ${TICKET_MAX_PER_ITEM}개까지 올릴 수 있어요.` });

    const name = String(file_name || "ticket").replace(/[\\/\u0000-\u001f]/g, "_").slice(0, 120) || "ticket";
    const storagePath = `${trip.id}/${item.id}/${crypto.randomUUID()}.${TICKET_TYPES[mime]}`;
    const { error: upErr } = await supabase.storage.from(TICKET_BUCKET).upload(storagePath, buf, { contentType: mime });
    if (upErr) throw upErr;

    const { data: ticket, error } = await supabase
      .from("item_tickets")
      .insert({ trip_id: trip.id, item_id: item.id, file_name: name, mime, size_bytes: buf.length, storage_path: storagePath })
      .select("id, item_id, file_name, mime, size_bytes")
      .single();
    if (error) {
      await supabase.storage.from(TICKET_BUCKET).remove([storagePath]);
      throw error;
    }
    res.status(201).json({ ticket });
  } catch (err) {
    console.error("[POST tickets] 오류:", err.message);
    res.status(500).json({ error: "파일을 올리지 못했어요." });
  }
});

app.get("/api/trips/:code/tickets/:id/file", async (req, res) => {
  try {
    const trip = await findTripByCode(req.params.code);
    if (!trip) return res.status(404).json({ error: "해당 코드의 여행을 찾을 수 없습니다." });
    const { data: ticket, error } = await supabase
      .from("item_tickets")
      .select("file_name, mime, storage_path")
      .eq("id", req.params.id)
      .eq("trip_id", trip.id)
      .maybeSingle();
    if (error) throw error;
    if (!ticket) return res.status(404).json({ error: "티켓을 찾을 수 없습니다." });
    const { data: blob, error: dlErr } = await supabase.storage.from(TICKET_BUCKET).download(ticket.storage_path);
    if (dlErr) throw dlErr;
    res.setHeader("Content-Type", ticket.mime);
    res.setHeader("Content-Disposition", `inline; filename*=UTF-8''${encodeURIComponent(ticket.file_name)}`);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "private, no-store");
    res.send(Buffer.from(await blob.arrayBuffer()));
  } catch (err) {
    console.error("[GET ticket file] 오류:", err.message);
    res.status(500).json({ error: "파일을 불러오지 못했어요." });
  }
});

app.delete("/api/trips/:code/tickets/:id", async (req, res) => {
  try {
    const trip = await findTripByCode(req.params.code);
    if (!trip) return res.status(404).json({ error: "해당 코드의 여행을 찾을 수 없습니다." });
    const { data: ticket, error } = await supabase
      .from("item_tickets")
      .select("id, storage_path")
      .eq("id", req.params.id)
      .eq("trip_id", trip.id)
      .maybeSingle();
    if (error) throw error;
    if (!ticket) return res.status(404).json({ error: "티켓을 찾을 수 없습니다." });
    await supabase.storage.from(TICKET_BUCKET).remove([ticket.storage_path]);
    const { error: delErr } = await supabase.from("item_tickets").delete().eq("id", ticket.id);
    if (delErr) throw delErr;
    res.status(204).send();
  } catch (err) {
    console.error("[DELETE ticket] 오류:", err.message);
    res.status(500).json({ error: "파일을 지우지 못했어요." });
  }
});

app.delete("/api/trips/:code/items/:itemId", async (req, res) => {
  try {
    const trip = await findTripByCode(req.params.code);
    if (!trip) return res.status(404).json({ error: "해당 코드의 여행을 찾을 수 없습니다." });

    // 일정이 지워지면 티켓 행은 함께 지워지므로(cascade) 저장소 파일을 먼저 정리한다.
    const { data: tickets } = await supabase
      .from("item_tickets")
      .select("storage_path")
      .eq("item_id", req.params.itemId)
      .eq("trip_id", trip.id);
    if (tickets && tickets.length) {
      await supabase.storage.from(TICKET_BUCKET).remove(tickets.map((t) => t.storage_path));
    }

    const { error } = await supabase
      .from("itinerary_items")
      .delete()
      .eq("id", req.params.itemId)
      .eq("trip_id", trip.id);
    if (error) throw error;

    res.status(204).send();
  } catch (err) {
    console.error("[DELETE /api/trips/:code/items/:itemId] 오류:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// 일정 항목을 후보(위시리스트)로 되돌린다(promote의 반대). trip_candidates에 옮기고 일정에서 삭제한다.
app.post("/api/trips/:code/items/:itemId/to-candidate", async (req, res) => {
  try {
    const trip = await findTripByCode(req.params.code);
    if (!trip) return res.status(404).json({ error: "해당 코드의 여행을 찾을 수 없습니다." });

    const { data: item, error: gErr } = await supabase
      .from("itinerary_items").select("*")
      .eq("id", req.params.itemId).eq("trip_id", trip.id).maybeSingle();
    if (gErr) throw gErr;
    if (!item) return res.status(404).json({ error: "일정을 찾을 수 없습니다." });
    // 항공편/숙소(move/stay)는 여행 설정에서 자동 관리되는 항목이라 후보로 보낼 수 없다.
    if (item.category === "move" || item.category === "stay") {
      return res.status(400).json({ error: "항공편/숙소는 후보로 보낼 수 없어요." });
    }

    const { data: candidate, error: insErr } = await supabase
      .from("trip_candidates").insert({
        trip_id: trip.id, category: item.category, place_name: item.place_name,
        address: item.address, lat: item.lat, lng: item.lng, notes: item.notes || ""
      })
      .select().single();
    if (insErr) throw insErr;

    const { error: delErr } = await supabase
      .from("itinerary_items").delete().eq("id", item.id).eq("trip_id", trip.id);
    if (delErr) throw delErr;

    res.json({ ok: true, candidate });
  } catch (err) {
    console.error("[POST /api/trips/:code/items/:itemId/to-candidate] 오류:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// ---------------- 경비/지출 ----------------
// 지출 목록은 GET /api/trips/:code 상태에 expenses로 함께 실려 오므로 별도 조회 라우트는 두지 않는다.

// 지출 추가
app.post("/api/trips/:code/expenses", async (req, res) => {
  try {
    const trip = await findTripByCode(req.params.code);
    if (!trip) return res.status(404).json({ error: "해당 코드의 여행을 찾을 수 없습니다." });

    const { title, amount, category, spent_on } = req.body;
    if (!title || !title.trim()) return res.status(400).json({ error: "지출 내용(title)은 필수입니다." });
    const amt = Number(amount);
    if (!Number.isFinite(amt) || amt < 0) return res.status(400).json({ error: "금액(amount)이 올바르지 않습니다." });

    const { data, error } = await supabase
      .from("expenses")
      .insert({
        trip_id: trip.id,
        title: title.trim(),
        amount: amt,
        category: category || "etc",
        spent_on: spent_on || null
      })
      .select()
      .single();
    if (error) throw error;

    res.status(201).json({ expense: data });
  } catch (err) {
    console.error("[POST /api/trips/:code/expenses] 오류:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// 지출 수정
app.put("/api/trips/:code/expenses/:id", async (req, res) => {
  try {
    const trip = await findTripByCode(req.params.code);
    if (!trip) return res.status(404).json({ error: "해당 코드의 여행을 찾을 수 없습니다." });

    const { title, amount, category, spent_on } = req.body;
    const patch = {};
    if (title !== undefined) {
      if (!title.trim()) return res.status(400).json({ error: "지출 내용(title)은 비울 수 없습니다." });
      patch.title = title.trim();
    }
    if (amount !== undefined) {
      const amt = Number(amount);
      if (!Number.isFinite(amt) || amt < 0) return res.status(400).json({ error: "금액(amount)이 올바르지 않습니다." });
      patch.amount = amt;
    }
    if (category !== undefined) patch.category = category || "etc";
    if (spent_on !== undefined) patch.spent_on = spent_on || null;

    const { data, error } = await supabase
      .from("expenses")
      .update(patch)
      .eq("id", req.params.id)
      .eq("trip_id", trip.id)
      .select()
      .single();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: "해당 지출을 찾을 수 없습니다." });

    res.json({ expense: data });
  } catch (err) {
    console.error("[PUT /api/trips/:code/expenses/:id] 오류:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// 지출 삭제
app.delete("/api/trips/:code/expenses/:id", async (req, res) => {
  try {
    const trip = await findTripByCode(req.params.code);
    if (!trip) return res.status(404).json({ error: "해당 코드의 여행을 찾을 수 없습니다." });

    const { error } = await supabase
      .from("expenses")
      .delete()
      .eq("id", req.params.id)
      .eq("trip_id", trip.id);
    if (error) throw error;

    res.status(204).send();
  } catch (err) {
    console.error("[DELETE /api/trips/:code/expenses/:id] 오류:", err.message);
    res.status(500).json({ error: err.message });
  }
});

function normBookingStatus(v) {
  return v === "needed" || v === "booked" ? v : null;
}
// 오프라인 체크인 큐가 보낸 시각: 지금보다 미래가 아니고 7일 이내일 때만 믿는다.
function validPastTime(v) {
  if (!v) return false;
  const t = Date.parse(v);
  return Number.isFinite(t) && t <= Date.now() + 60000 && Date.now() - t < 7 * 86400000;
}

// 구글 영업시간 캐시 저장(프론트가 Places에서 받아 보냄). 장소별로 한 번만 부르도록 서버에 둔다.
app.put("/api/trips/:code/items/:itemId/hours", async (req, res) => {
  try {
    const trip = await findTripByCode(req.params.code);
    if (!trip) return res.status(404).json({ error: "해당 코드의 여행을 찾을 수 없습니다." });
    const h = req.body.hours;
    if (!h || typeof h !== "object" || JSON.stringify(h).length > 4000) {
      return res.status(400).json({ error: "hours 형식이 올바르지 않습니다." });
    }
    const { error } = await supabase
      .from("itinerary_items")
      .update({ hours: { ...h, at: new Date().toISOString() } })
      .eq("id", req.params.itemId)
      .eq("trip_id", trip.id);
    if (error) throw error;
    res.status(204).send();
  } catch (err) {
    console.error("[PUT /api/trips/:code/items/:itemId/hours] 오류:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// 일차별 이름. 여행 설정 PUT은 항공편/숙소 항목을 통째로 다시 만들어 무거우니 따로 둔다.
app.put("/api/trips/:code/day-labels", async (req, res) => {
  try {
    const trip = await findTripByCode(req.params.code);
    if (!trip) return res.status(404).json({ error: "해당 코드의 여행을 찾을 수 없습니다." });
    const labels = {};
    for (const [k, v] of Object.entries(req.body.day_labels || {})) {
      const name = String(v || "").trim().slice(0, 20);
      if (/^\d{1,3}$/.test(k) && name) labels[k] = name;
    }
    const { error } = await supabase.from("trips").update({ day_labels: labels }).eq("id", trip.id);
    if (error) throw error;
    res.json({ day_labels: labels });
  } catch (err) {
    console.error("[PUT /api/trips/:code/day-labels] 오류:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// ---------------- 준비물 체크리스트 ----------------
// 목록은 GET /api/trips/:code 상태에 checklist로 함께 실려 온다.
const CHECKLIST_SECTIONS = ["docs", "money", "pack", "day", "return"];
const DOMESTIC_COUNTRIES = ["", "한국", "대한민국", "korea", "south korea"];
const EUROPE_COUNTRIES = [
  "스페인", "프랑스", "이탈리아", "독일", "포르투갈", "스위스", "오스트리아", "네덜란드", "벨기에", "체코",
  "그리스", "헝가리", "폴란드", "크로아티아", "덴마크", "스웨덴", "노르웨이", "핀란드", "아이슬란드",
  "spain", "france", "italy", "germany", "portugal", "switzerland", "austria", "netherlands", "belgium",
  "czechia", "czech republic", "greece", "hungary", "poland", "croatia", "denmark", "sweden", "norway", "finland", "iceland"
];

// 출발 시각 기준 "N시까지 공항 도착" 안내(국제선 3시간, 국내선 1시간 전).
function airportArrivalNote(flight, hoursBefore) {
  if (!flight || !flight.time) return "";
  const [h, m] = flight.time.split(":").map(Number);
  const t = (h * 60 + m - hoursBefore * 60 + 1440) % 1440;
  const hhmm = `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`;
  const where = flight.airport_name ? `${flight.airport_name}에 ` : "공항에 ";
  return `${flight.time.slice(0, 5)} 출발 → ${where}${hhmm}까지 도착`;
}

// 트립 정보(해외/국내, 유럽 여부, 항공편)에 맞춘 기본 준비물 목록.
function defaultChecklist(trip) {
  const country = String(trip.country || "").trim().toLowerCase();
  const overseas = !DOMESTIC_COUNTRIES.includes(country);
  const europe = EUROPE_COUNTRIES.includes(country);
  const list = [];
  const add = (section, title, note = "") => list.push({ section, title, note });

  if (overseas) {
    add("docs", "여권 유효기간 확인", "출국일 기준 6개월 이상 남아 있어야 안전해요");
    if (europe) add("docs", "ETIAS(유럽 전자여행허가) 시행 여부 확인", "시행됐다면 출발 전 온라인 신청 필요 · 공식 사이트(travel-europe.europa.eu)에서만 신청");
    add("docs", "국제운전면허증 발급", "렌터카 운전 시 필수 · 면허시험장·경찰서 당일 발급(여권, 사진, 면허증) · 한국 면허증도 함께 지참");
    add("docs", "여행자보험 가입", "의료비·휴대품 도난 보장 확인");
  }
  add("docs", "숙소 예약 & 확인서 저장");
  add("docs", "주요 명소·공연·식당 예약", "인기 장소는 수주 전 매진돼요");
  add("docs", "교통편 예매 (열차·렌터카 등)");

  if (overseas) {
    add("money", "해외결제 가능 신용카드 확인", "해외 결제 차단 해제, 렌터카는 운전자 본인 명의 신용카드 필요");
    add("money", "트래블카드 발급 & 충전", "트래블월렛·토스 등 수수료 없는 체크카드");
    add("money", "현지 현금 소액 환전");
    add("money", "eSIM/유심 또는 로밍 준비");
    add("money", "예약 확인서·e티켓 캡처", "현지에서 데이터가 안 될 때 대비");
  } else {
    add("money", "예약 확인서 캡처");
  }

  add("pack", "계절에 맞는 옷 & 겉옷", "출발 전 앱 날씨 탭에서 일자별 기온 확인");
  add("pack", "편한 신발");
  add("pack", "상비약", "감기약·소화제·진통제·밴드·개인 복용약");
  add("pack", "세면도구 & 화장품", overseas ? "액체류는 100ml 이하 용기에 담아 1L 지퍼백 1개(기내)" : "");
  add("pack", "충전기 & 멀티탭");
  if (overseas) {
    add("pack", "전원 어댑터 확인", europe ? "유럽 대부분은 한국과 같은 C/F형 230V라 어댑터 없이 사용 가능" : "여행지 콘센트 규격 확인");
    add("pack", "소매치기 대비 크로스백·스프링줄");
  }

  const outNote = airportArrivalNote(trip.flight_out, overseas ? 3 : 1);
  if (overseas) add("day", "여권", "가장 먼저 챙기기!");
  add("day", "휴대폰·지갑·신용카드");
  if (overseas) add("day", "국제운전면허증 + 한국 운전면허증");
  add("day", "보조배터리", "위탁 수하물 불가 · 기내 반입만 가능");
  add("day", "공항 도착 시간 확인", outNote || (overseas ? "국제선은 출발 3시간 전 도착 권장" : "출발 1시간 전 도착 권장"));

  if (overseas) add("return", "면세 환급(Tax Free) 서류 챙기기", "공항 환급 키오스크·세관 도장");
  add("return", "숙소 두고 온 물건 확인");
  const inNote = airportArrivalNote(trip.flight_in, overseas ? 3 : 1);
  add("return", "귀국편 공항 도착 시간 확인", inNote);
  return list;
}

// 기본 목록 불러오기. 이미 항목이 있으면 중복을 막기 위해 409(두 사람이 동시에 눌러도 한 번만).
app.post("/api/trips/:code/checklist/seed", async (req, res) => {
  try {
    const trip = await findTripByCode(req.params.code);
    if (!trip) return res.status(404).json({ error: "해당 코드의 여행을 찾을 수 없습니다." });

    const { count, error: cntErr } = await supabase
      .from("trip_checklist")
      .select("id", { count: "exact", head: true })
      .eq("trip_id", trip.id);
    if (cntErr) throw cntErr;
    if (count > 0) return res.status(409).json({ error: "이미 준비물 목록이 있어요." });

    const rows = defaultChecklist(trip).map((it, i) => ({ trip_id: trip.id, ...it, sort_order: i }));
    const { data, error } = await supabase.from("trip_checklist").insert(rows).select();
    if (error) throw error;
    res.status(201).json({ checklist: data });
  } catch (err) {
    console.error("[POST /api/trips/:code/checklist/seed] 오류:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// 준비물 추가 (section 맨 뒤에 붙인다)
app.post("/api/trips/:code/checklist", async (req, res) => {
  try {
    const trip = await findTripByCode(req.params.code);
    if (!trip) return res.status(404).json({ error: "해당 코드의 여행을 찾을 수 없습니다." });

    const { section, title, note } = req.body;
    if (!title || !title.trim()) return res.status(400).json({ error: "항목 이름(title)은 필수입니다." });
    const sec = CHECKLIST_SECTIONS.includes(section) ? section : "pack";

    const { data: last, error: lastErr } = await supabase
      .from("trip_checklist")
      .select("sort_order")
      .eq("trip_id", trip.id)
      .order("sort_order", { ascending: false })
      .limit(1);
    if (lastErr) throw lastErr;

    const { data, error } = await supabase
      .from("trip_checklist")
      .insert({
        trip_id: trip.id, section: sec, title: title.trim(), note: (note || "").trim(),
        sort_order: (last?.[0]?.sort_order ?? -1) + 1
      })
      .select()
      .single();
    if (error) throw error;
    res.status(201).json({ item: data });
  } catch (err) {
    console.error("[POST /api/trips/:code/checklist] 오류:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// 준비물 수정 / 체크 토글. done을 보내면 client_id로 누가 체크했는지 기록한다.
app.put("/api/trips/:code/checklist/:id", async (req, res) => {
  try {
    const trip = await findTripByCode(req.params.code);
    if (!trip) return res.status(404).json({ error: "해당 코드의 여행을 찾을 수 없습니다." });

    const { section, title, note, done, client_id } = req.body;
    const patch = {};
    if (title !== undefined) {
      if (!title.trim()) return res.status(400).json({ error: "항목 이름(title)은 비울 수 없습니다." });
      patch.title = title.trim();
    }
    if (note !== undefined) patch.note = (note || "").trim();
    if (section !== undefined) {
      if (!CHECKLIST_SECTIONS.includes(section)) return res.status(400).json({ error: "section이 올바르지 않습니다." });
      patch.section = section;
    }
    if (done !== undefined) {
      patch.done = !!done;
      patch.done_at = done ? new Date().toISOString() : null;
      const participant = done && client_id ? await getParticipant(trip.id, client_id) : null;
      patch.done_by = participant ? participant.id : null;
    }

    const { data, error } = await supabase
      .from("trip_checklist")
      .update(patch)
      .eq("id", req.params.id)
      .eq("trip_id", trip.id)
      .select()
      .maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: "해당 항목을 찾을 수 없습니다." });
    res.json({ item: data });
  } catch (err) {
    console.error("[PUT /api/trips/:code/checklist/:id] 오류:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// 준비물 삭제
app.delete("/api/trips/:code/checklist/:id", async (req, res) => {
  try {
    const trip = await findTripByCode(req.params.code);
    if (!trip) return res.status(404).json({ error: "해당 코드의 여행을 찾을 수 없습니다." });

    const { error } = await supabase
      .from("trip_checklist")
      .delete()
      .eq("id", req.params.id)
      .eq("trip_id", trip.id);
    if (error) throw error;
    res.status(204).send();
  } catch (err) {
    console.error("[DELETE /api/trips/:code/checklist/:id] 오류:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// 마스터 로그인: 이름+비밀번호로 인증되면 현재 기기(client_id)를 마스터로 지정한다.
// 기기가 바뀌어도(브라우저/폰 이동) 비밀번호만 맞으면 다시 마스터가 될 수 있게 한다.
app.post("/api/trips/:code/master-login", async (req, res) => {
  try {
    const trip = await findTripByCode(req.params.code);
    if (!trip) return res.status(404).json({ error: "해당 코드의 여행을 찾을 수 없습니다." });

    const { client_id, name, password } = req.body;
    if (!client_id) return res.status(400).json({ error: "client_id는 필수입니다." });
    if (!trip.master_password_hash) {
      return res.status(400).json({ error: "이 여행에는 마스터 비밀번호가 설정되어 있지 않습니다." });
    }

    // 브루트포스 방어: (IP+트립)당 15분에 10회 실패까지. 넘으면 비번 검사 전에 429로 막는다.
    const rlKey = `mlogin:${clientIp(req)}:${trip.id}`;
    const rlWindow = 15 * 60 * 1000;
    const rl = rateLimit(rlKey, { max: 10, windowMs: rlWindow });
    if (rl.limited) {
      res.setHeader("Retry-After", String(rl.retryAfter));
      return res.status(429).json({ error: `로그인 시도가 너무 많습니다. ${Math.ceil(rl.retryAfter / 60)}분 후에 다시 시도해주세요.` });
    }

    if (!verifyPassword(password, trip.master_password_hash)) {
      rateAddFailure(rlKey, rlWindow);
      return res.status(401).json({ error: "마스터 비밀번호가 올바르지 않습니다." });
    }
    rateReset(rlKey); // 성공하면 실패 카운터 리셋

    // 이 기기를 마스터 참여자(사람)에게 붙인다. 마스터 참여자가 없던 예전 여행이면 새로 만든다.
    let participant = null;
    if (trip.master_participant_id) {
      const { data } = await supabase.from("participants").select("*").eq("id", trip.master_participant_id).maybeSingle();
      participant = data;
    }
    if (!participant) {
      const useName = (name && name.trim()) || trip.master_name || "마스터";
      participant = (await getParticipant(trip.id, client_id)) || (await createParticipant(trip, client_id, useName, null));
    }
    await bindDevice(trip.id, participant.id, client_id);

    const { data: updatedTrip, error: updErr } = await supabase
      .from("trips")
      .update({ master_participant_id: participant.id })
      .eq("id", trip.id)
      .select()
      .single();
    if (updErr) throw updErr;

    participant = publicParticipant(participant);
    res.json({ trip: sanitizeTrip(updatedTrip), participant });
  } catch (err) {
    console.error("[POST /api/trips/:code/master-login] 오류:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// 참여자 삭제 (마스터=만든 사람만 가능, 마스터 본인은 삭제 불가).
// 같은 사람이 다른 기기로 들어와 이름을 다시 입력하면 참여자가 중복 생성되므로 마스터가 정리할 수 있게 한다.
app.delete("/api/trips/:code/participants/:id", async (req, res) => {
  try {
    const trip = await findTripByCode(req.params.code);
    if (!trip) return res.status(404).json({ error: "해당 코드의 여행을 찾을 수 없습니다." });

    const requester = req.body.requester_client_id || req.query.requester_client_id;
    if (!(await isMasterClient(trip, requester))) {
      return res.status(403).json({ error: "참여자 삭제는 만든 사람만 할 수 있습니다." });
    }

    const { data: target, error: tErr } = await supabase
      .from("participants")
      .select("id, client_id")
      .eq("id", req.params.id)
      .eq("trip_id", trip.id)
      .maybeSingle();
    if (tErr) throw tErr;
    if (!target) return res.status(404).json({ error: "해당 참여자를 찾을 수 없습니다." });
    if (target.id === trip.master_participant_id) {
      return res.status(400).json({ error: "만든 사람은 삭제할 수 없습니다." });
    }

    const { error } = await supabase
      .from("participants")
      .delete()
      .eq("id", req.params.id)
      .eq("trip_id", trip.id);
    if (error) throw error;

    res.status(204).send();
  } catch (err) {
    console.error("[DELETE /api/trips/:code/participants/:id] 오류:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// 참여자 합치기: 같은 사람이 중복으로 들어와 생긴 참여자(source)를 진짜 참여자(into)로 합친다.
// 체크인·준비물 체크·기기를 모두 옮기고 source를 지운다. 마스터만 가능.
app.post("/api/trips/:code/participants/:id/merge", async (req, res) => {
  try {
    const trip = await findTripByCode(req.params.code);
    if (!trip) return res.status(404).json({ error: "해당 코드의 여행을 찾을 수 없습니다." });
    const { requester_client_id, into_id } = req.body;
    if (!(await isMasterClient(trip, requester_client_id))) {
      return res.status(403).json({ error: "참여자 합치기는 만든 사람만 할 수 있습니다." });
    }
    const sourceId = req.params.id;
    if (!into_id || into_id === sourceId) return res.status(400).json({ error: "합칠 대상을 골라주세요." });
    if (sourceId === trip.master_participant_id) return res.status(400).json({ error: "만든 사람을 다른 참여자로 합칠 수는 없어요. 반대로 합쳐주세요." });
    const { data: both, error: bErr } = await supabase.from("participants").select("id").eq("trip_id", trip.id).in("id", [sourceId, into_id]);
    if (bErr) throw bErr;
    if ((both || []).length !== 2) return res.status(404).json({ error: "해당 참여자를 찾을 수 없습니다." });

    const { data: cks, error: cErr } = await supabase.from("checkins").select("item_id, checked_in_at").eq("participant_id", sourceId);
    if (cErr) throw cErr;
    if (cks.length) {
      const { error } = await supabase.from("checkins")
        .upsert(cks.map((c) => ({ ...c, participant_id: into_id })), { onConflict: "item_id,participant_id", ignoreDuplicates: true });
      if (error) throw error;
    }
    for (const [table, col] of [["trip_checklist", "done_by"], ["participant_devices", "participant_id"]]) {
      const { error } = await supabase.from(table).update({ [col]: into_id }).eq(col, sourceId);
      if (error) throw error;
    }
    const { error: dErr } = await supabase.from("participants").delete().eq("id", sourceId).eq("trip_id", trip.id);
    if (dErr) throw dErr;
    res.status(204).send();
  } catch (err) {
    console.error("[POST /api/trips/:code/participants/:id/merge] 오류:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// 기상청(KMA) 국내 날씨. lat/lng/start/end(YYYY-MM-DD)로 일자별 {tmax,tmin,code} 반환.
// 브라우저가 기상청 API 허브를 직접 못 부르므로(CORS/키 보호) 서버가 프록시한다.
// 예보는 자주 안 바뀌므로 좌표·기간별로 30분 메모리 캐시(속도/할당량 개선).
const kmaCache = new Map(); // key -> { t, daily }
const KMA_TTL = 30 * 60 * 1000;
app.get("/api/weather/kma", async (req, res) => {
  try {
    const lat = parseFloat(req.query.lat);
    const lng = parseFloat(req.query.lng);
    const start = req.query.start;
    const end = req.query.end;
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || !start || !end) {
      return res.status(400).json({ error: "lat, lng, start, end는 필수입니다." });
    }
    const key = `${lat.toFixed(3)},${lng.toFixed(3)},${start},${end}`;
    const hit = kmaCache.get(key);
    if (hit && Date.now() - hit.t < KMA_TTL) {
      return res.json({ daily: hit.daily, cached: true });
    }
    const daily = await getKmaDaily(lat, lng, start, end);
    kmaCache.set(key, { t: Date.now(), daily });
    if (kmaCache.size > 500) kmaCache.delete(kmaCache.keys().next().value); // 간단한 상한
    res.json({ daily });
  } catch (err) {
    console.error("[GET /api/weather/kma] 오류:", err.message);
    res.status(502).json({ error: err.message });
  }
});

// 기상청 '시간별' 날씨(단기예보, 특정 날짜). 단기 범위 밖이면 빈 배열(프론트가 Open-Meteo로 폴백).
const kmaHourlyCache = new Map();
app.get("/api/weather/kma-hourly", async (req, res) => {
  try {
    const lat = parseFloat(req.query.lat);
    const lng = parseFloat(req.query.lng);
    const date = req.query.date;
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || !date) {
      return res.status(400).json({ error: "lat, lng, date는 필수입니다." });
    }
    const key = `${lat.toFixed(3)},${lng.toFixed(3)},${date}`;
    const hit = kmaHourlyCache.get(key);
    if (hit && Date.now() - hit.t < KMA_TTL) return res.json({ hourly: hit.hourly, cached: true });
    const hourly = await getKmaHourly(lat, lng, date);
    kmaHourlyCache.set(key, { t: Date.now(), hourly });
    if (kmaHourlyCache.size > 500) kmaHourlyCache.delete(kmaHourlyCache.keys().next().value);
    res.json({ hourly });
  } catch (err) {
    console.error("[GET /api/weather/kma-hourly] 오류:", err.message);
    res.status(502).json({ error: err.message });
  }
});

module.exports = app;
