# 인쇄용 일정표 PDF

1. `cd scripts && npm i playwright@1.49.1` (처음 한 번, Chrome 사용)
2. 지도 캡처: `node print/maps.mjs` (실사이트 읽기 전용 링크, maps/에 저장 → JPEG 변환은 Pillow로 1500px·품질 82)
3. 데이터: `curl -s https://trip-tracker-server-production-0bbe.up.railway.app/api/trips/PBB28J > print/trip.json`
4. `node print/build.mjs print/trip.json print/full.pdf` / `... print/compact.pdf compact`

주의: 푸터에 이모지가 들어가면 Chrome PDF 출력이 실패하고, 이미지에 break-inside: avoid + border-radius도 실패 원인.
