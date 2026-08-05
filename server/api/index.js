// 버셀 서버리스 함수 진입점. Express 앱 인스턴스가 (req, res) 시그니처를 그대로 만족하므로
// 별도 어댑터 없이 export만 하면 버셀의 Node 런타임이 요청 핸들러로 사용한다.
module.exports = require("../app");
