// 로컬 개발 전용 진입점. 실제 라우트/로직은 app.js에 있고, 버셀 배포는 api/index.js가 같은
// app.js를 서버리스 함수로 감싸서 쓴다. (node server.js로 로컬 실행할 때만 이 파일이 쓰인다)
const app = require("./app");

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log(`Trip Tracker server listening on http://localhost:${PORT}`);
});
