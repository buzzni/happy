# 조직 작업PC 턴 허가를 한 번의 요청으로 — CLI·daemon

> 계약 원본: aplus-dev-studio `specs/setup-token-turn-admission/spec.md` (`POST /api/claude-setup-token/capacity/turn`).
> 이 문서는 happy-cli 쪽 결정만 적는다.

## 문제

capacity actor 가 붙은 메시지마다 Claude 시작 전 daemon → Studio 순차 왕복이 네 번(reserve(off) → `daemon/start` 또는
`daemon/shared/start` → observe → delivery(attempting)) 일어나 고객사 PC 에서 메시지당 2–4초(최악 10초)가 걸렸다.

## 동작

- CLI(`setupTokenUserCapacity.ts` `admitByTurn`)는 actor 가 있으면 reserve 전에 `turn` 을 daemon 에 보낸다. 본문은
  `legacyRequestId`·`seq`·`attempt` 만 보내고, daemon(`setupTokenAccountSwitch.ts` `capacityTurn`)이 actor·runtime·
  `startSource`·`bindingNonce`·계정·세대·사용 중지 목록을 오늘 reserve·start·observe 가 보내던 값으로 채운다.
- 보내기 전마다 journal 을 `claiming` + 새 `seq` 로 fsync 한다. 그래서 응답 전 crash 는 오늘의 claim crash 와 같이
  복구된다(`lost` → `recover` → `CAPACITY_DELIVERY_UNKNOWN`). `attempting` 을 받으면 `current` 를 잡고 `attempting` 으로
  저장한 뒤 provider 를 시작한다.
- `required`·`inapplicable`·미지원이면 journal 을 `waiting` 으로 되돌리고 같은 runtime·attempt 로 기존 흐름을 탄다.
  `seq` 는 되돌리지 않는다(서버는 `seq` 가 커지기만 확인한다).
- `start_wait` 는 `waitForSetupTokenStart` 와 같은 규칙(추천 계정 이동, 사유 알림, 30초 상한, 60회)으로 기다린 뒤 같은
  본문을 다시 보낸다. `START_ACCOUNT_EXHAUSTED` 는 소진 계정에서 옮긴다(`switchForExhaustedStart`).
- 응답 없음(`CAPACITY_STUDIO_*`, stage 없는 5xx, stage 있는 `CAPACITY_UNAVAILABLE`)과 돌아오는 길에 만료된 허가는 같은
  본문을 reserve 와 같은 예산(3초 간격, 3회)으로 다시 보낸다. 끝내 답이 없으면 `lost` 를 보내고 그 턴은 실패한다.
- 응답을 못 받은 요청이 있었다면 그 뒤의 거절은 "아무것도 기록되지 않음"을 증명하지 못하므로 `lost` 를 보낸다.
  `CAPACITY_OBSERVATION_CONFLICT`·읽을 수 없는 `turn` 답도 같다.
- 거절 코드는 오늘 그 단계가 읽히던 대로 옮긴다: start 단계 `CAPACITY_*` → `CAPACITY_ACTOR_REQUIRED`,
  `START_EXPIRED` → `SETUP_TOKEN_START_EXPIRED`, 그 밖 → `SETUP_TOKEN_START_UNAVAILABLE`; 다른 단계는 `CAPACITY_*` 를
  그대로, 그 밖은 `CAPACITY_HTTP_<status>`(daemon 이 reserve 거절을 부르던 이름).

## daemon 이 `turn` 을 보내지 않는 세션 (`inapplicable`)

machine-v2 바인딩(계약 범위 밖), capacity fence 가 걸린 공용 PC 계정(정책 흐름이 모든 실패를 `CAPACITY_ACTOR_REQUIRED`
로 다룬다), daemon 기록보다 뒤처진 공용 PC 세션, 이 PC 가 계정을 더는 갖고 있지 않은 공용 PC 세션, 사용 중지 계정이
50개를 넘는 경우(계약 상한). 다음 메시지에서 다시 판단한다.

## 미지원 기억

- daemon: stage 없는 401/404/405, `version: 1`·`capacity` 가 없는 200 → 10분 동안 Studio 에 `turn` 을 묻지 않는다.
  성공 답 하나가 기억을 지운다.
- CLI: daemon 이 `unsupported` 를 답하거나 `turn` 을 모르는 daemon(HTTP 400)이면 그 실행기에서 10분 동안 묻지 않는다.

## 시간 기록

세션 로그 `step=turn result=<attempting|start_wait retryAfterMs=N|required|unsupported|inapplicable|error code=X>`,
daemon 로그 `step=roster`(턴마다 한 번) + `step=http-turn result=<status>`.

## 검증

`src/claude/setupTokenUserCapacity.turn.test.ts`, `src/daemon/setupTokenAccountSwitch.turn.test.ts`,
`src/daemon/studioMachineRoutes.test.ts`, `src/claude/claudeRemoteLauncher.setupTokenSwitch.test.ts`.
