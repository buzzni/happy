# 브라우저 스크린샷은 지정한 탭만 찍는다

## 문제 (2026-12-04 제보)

`browser_screenshot`에 `tabId`를 지정했는데, 그 탭이 창의 맨 앞에 있지 않으면 같은 창의
맨 앞 탭이 찍혔다. 사용자가 승인하지 않은 사내 페이지(발급 직후 토큰 노출)와 노션 페이지가
캡처됐다.

원인: `protocol.js`의 viewport 스크린샷이 `chrome.tabs.captureVisibleTab(windowId)`를
쓴다. 이 API는 `tab.id`가 아니라 창의 맨 앞 탭을 찍는다. `resolveTab`이 확인한 탭과 허용
목록(allowlist)은 대상 탭 기준이라, 실제로 찍힌 탭은 승인 범위와 허용 목록을 모두 벗어났다.

## 요구사항

- R1. 대상 탭이 창의 맨 앞 탭이 아니면 찍지 않고 `TAB_NOT_ACTIVE`로 실패한다. 다른 탭
  이미지를 돌려주지 않는다.
- R2. 찍는 동안 맨 앞 탭이 바뀌었으면 찍은 이미지를 버리고 `TAB_NOT_ACTIVE`로 실패한다.
- R3. 탭을 몰래 앞으로 가져오지 않는다(사용자 화면을 바꾸는 부수효과).
- `fullPage`와 CDP 폴백은 `tab.id`에 붙어 찍으므로 바꾸지 않는다.
- R4. 디버거 tier가 켜져 있으면 뒤에 있는 탭도 CDP로 `tab.id`를 찍는다. 헤드리스 Chrome에서는
  `captureVisibleTab`이 늘 실패하고 탭을 앞으로 가져올 사람도 없어, CDP가 유일한 방법이다.

## 상태

- [x] R1·R2 회귀 테스트(`protocol.test.js` screenshot) 작성 → 실패 확인 → 수정 → 통과.
  각 검사를 빼면 해당 테스트가 실패하는 것도 확인했다.
- [ ] 실제 Chrome에서 뒤에 있는 탭을 지정해 `TAB_NOT_ACTIVE`가 나는지 확인
- [ ] 확장 배포(동봉 확장은 happy-cli 릴리스, Web Store는 별도 제출)

남는 한계: 확인과 촬영 사이에 탭이 바뀌었다가 다시 돌아오는 아주 짧은 경우는 잡지 못한다.
