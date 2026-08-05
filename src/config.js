// 프론트(버셀)와 백엔드(Railway, 별도 관리)가 다른 도메인이라 이 값으로 백엔드를 가리킨다.
// localhost에서 node server.js로 로컬 실행할 땐 자동으로 로컬 서버를 쓴다.
const isLocal = location.hostname === "localhost" || location.hostname === "127.0.0.1";
window.API_BASE_URL = isLocal ? "http://localhost:3000" : "https://trip-tracker-server-production-0bbe.up.railway.app";

// Google Cloud 콘솔에서 발급 (Maps JavaScript API + Places API 활성화, HTTP 리퍼러 제한 필수).
// near good food와 같은 프로젝트의 키를 재사용해도 되지만, 이 키는 브라우저에 그대로 노출되므로
// Google Cloud 콘솔 > 사용자 인증 정보에서 "HTTP 리퍼러"를 이 앱의 배포 도메인으로 반드시 제한할 것.
window.GOOGLE_MAPS_API_KEY = "AIzaSyCuN6tTsqUqQsRwc8zbP0WSq9O3LMjzEwQ"; // near good food와 동일 키 재사용
