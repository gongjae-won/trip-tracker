# TripFlow · 여행 일정 계획 + 방문 체크인

claude.ai/design에서 설계한 "TripFlow 여행 일정 관리" 목업(`design_handoff_tripflow/`, 원본은 Claude Design 프로젝트에 보관)을
기반으로 만든 웹앱입니다. 5화면 프로토타입 중 **핵심 4화면**만 이번 단계에서 구현했습니다.

## 현재 스코프 (v1)

구현함:
- 여행 생성(수동 입력: 도시/날짜/항공편/숙소/여행 스타일) → 참여 코드 발급
- 참여 코드/링크로 여러 명이 계정 없이 합류 (이름 + 브라우저 localStorage의 client_id로 식별)
- 일차별 일정 편집: 장소 추가(구글 Places 자동완성), 드래그 재정렬, 지도에 일차 동선 표시
- 지도 전체화면: 일차 필터, 구간 이동시간 라벨(Google Directions), 핀 클릭 시 미니카드
- 오늘 모드: 방문 체크인 / 건너뛰기, 다음 목적지 강조, 즉흥 방문 즉시 체크인
- 동행자 초대 시트 (링크 복사 + 참여자 목록)

다음 단계로 미룸(핸드오프 문서 기준):
- AI 일정 자동 생성 / 자연어 수정(diff 적용·되돌리기)
- 실시간 협업 하이라이트(동행자 수정 시 flash + 토스트)
- 오프라인 체크인 큐(연결 끊겼을 때 로컬 저장 후 재동기화)
- 여행 회고 화면(방문률·별점·계획 vs 실적 동선 비교)

## 구조

- `src/`: 프론트엔드. 빌드 없는 정적 파일.
  - `index.html`/`index.js`: 여행 생성 또는 참여 코드로 합류하는 랜딩 페이지
  - `trip.html`/`trip.js`: 메인 앱 — 일정 편집 / 지도 / 오늘 모드 3화면을 탭으로 전환
  - `shared.js`: Day 색 팔레트, 카테고리, API 호출, Google Maps 로더 등 공통 유틸
  - `style.css`: 핸드오프 문서의 디자인 토큰(색상/타이포/라운드/섀도) 반영
  - `config.js`: `API_BASE_URL`, `GOOGLE_MAPS_API_KEY` (배포 전 반드시 채울 것)
- `server/`: Node/Express 백엔드. Supabase(Postgres)에 여행/일정/체크인을 저장하고, DB 키가 브라우저에
  노출되지 않도록 서버에서만 접근한다. `app.js`에 실제 로직, `server.js`(로컬), `api/index.js`(버셀 서버리스).
- `docs/schema.sql`: Supabase에 적용할 테이블 스키마.

지도는 Google Maps JavaScript API(+Places 자동완성, +Directions)를 **클라이언트에서 직접** 호출한다.
근처 맛집 앱과 달리 여기서는 사용량이 적고 키를 HTTP 리퍼러로 제한하면 되므로 백엔드 프록시가 불필요하다.

## 실행 방법

### 1. Supabase 프로젝트 준비
1. [supabase.com](https://supabase.com)에서 새 프로젝트 생성 (무료 플랜으로 충분)
2. 대시보드 좌측 **SQL Editor** 에서 `docs/schema.sql` 내용을 붙여넣고 실행 (테이블 4개 생성)
3. **Project Settings → Data API**에서 Project URL 확인, **Project Settings → API Keys**에서 `service_role` 키 확인
   (이 키는 절대 프론트/공개 저장소에 노출하지 말 것 — 서버 `.env`에만 넣는다)

### 2. Google Cloud API 키 준비
1. Google Cloud 콘솔에서 **Maps JavaScript API**, **Places API**, **Directions API** 활성화 (결제 계정 연결 필요)
2. API 키 발급 후 **HTTP 리퍼러 제한**을 로컬(`http://localhost:3000/*`)과 배포 도메인으로 설정
   (이 키는 브라우저에 그대로 노출되는 게 정상이며, 리퍼러 제한이 유일한 보호 장치다)

### 3. 환경 변수 설정
```
cd "trip-tracker/server"
cp .env.example .env
# SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY 채우기
```
`src/config.js`의 `window.GOOGLE_MAPS_API_KEY`에 발급받은 키를 채운다.

### 4. 서버 실행
```
npm install
node server.js
```
브라우저에서 `http://localhost:3000` 접속 → 여행 생성 → 참여 코드로 다른 브라우저(시크릿 창)에서 합류해보며 확인.

## 배포 (버셀 두 프로젝트 구성)

같은 GitHub 저장소에서 Root Directory만 다르게 잡아 **버셀 프로젝트 2개**로 배포한다.

| | Root Directory | 비고 |
|---|---|---|
| 프론트엔드 | `src` | 정적 파일, 빌드 없음 |
| 백엔드 | `server` | `api/index.js`가 Express 앱을 서버리스 함수로 노출. `vercel.json`이 모든 경로를 그 함수로 라우팅 |

백엔드 프로젝트 Environment Variables에 `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, (선택)`ALLOWED_ORIGIN`을 넣는다.
백엔드 배포 URL이 나오면 프론트의 `src/config.js`에서 `window.API_BASE_URL`을 그 주소로 채우고 다시 push.

## 다음 단계 후보

- AI 일정 생성(Claude API, 핸드오프 문서의 950ms 스텝 로딩 UI 참고) / 자연어 수정 + diff
- Supabase Realtime으로 동행자 편집 실시간 반영 (하이라이트 + 토스트)
- 체크인 오프라인 큐 (localStorage에 쌓아두고 재연결 시 flush)
- 여행 회고 화면 (방문률, 별점/한줄평, 계획 vs 실적 동선 오버레이)
- 사진 업로드 (Supabase Storage)
