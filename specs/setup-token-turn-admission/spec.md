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

## 턴마다 확인하는 계정 목록

daemon 은 `turn` 을 보내기 전에 이 PC 의 계정과 사용 중지 상태를 확인한다. macOS·Linux 에서는 10초가 지난 뒤의 메시지마다
`cswap list --json`(Python 프로세스)을 새로 띄웠다. 개발자 Mac 의 daemon 로그 307건에서 중앙값 0.70초, p90 1.56초였고, 허가
시간(중앙값 0.96초)의 대부분이었다. Windows 는 이미 cswap 의 슬롯 파일을 읽어 이 실행을 건너뛰고 있었다.

- 모든 OS 에서 슬롯 파일(`sequence.json`)을 읽어 CLI 가 마지막으로 답한 목록과 같은지 비교한다. 같으면 그 목록을 쓰고, 다르면
  캐시를 버리고 CLI 를 실행한다. 파일 내용만으로 목록을 만들지 않는다.
- 파일로 판단할 수 없으면(읽기 실패, 모르는 형식, 관리 계정이 없는 PC) CLI 의 답을 10초 동안 쓴다. 파일을 읽지 않던 때와 같은
  시간이라 이런 PC 가 전보다 느려지지 않는다. Windows 는 지금까지 이때마다 CLI 를 실행했다.
- 줄을 서서 기다린 뒤에 남아 있는 목록도 쓰기 전에 파일과 비교한다. 실행 준비가 먼저 읽은 목록을 그 뒤의 계정 동기화가 바꿀 수 있다.
- 파일 위치는 cswap 의 `get_backup_root` 와 같다: macOS·Windows `~/.claude-swap-backup`, Linux·WSL
  `$XDG_DATA_HOME/claude-swap`(기본 `~/.local/share/claude-swap`). `XDG_DATA_HOME` 이 절대 경로가 아니면 추측하지 않고 CLI 를 쓴다.
- CLI 답이 5분을 넘겼어도 파일이 그대로면 그 턴은 기다리지 않는다. CLI 확인은 뒤에서 하고, 실패하면 캐시를 버려 다음 턴이 CLI 를
  기다린 뒤 그 오류를 보고한다.
- 비교는 credential 작업 줄 밖에서 한다. 계정을 바꾸는 작업은 요청받는 즉시, 줄을 서기 전에 캐시를 비운다. 그보다 먼저 줄 선 실행
  준비가 읽은 목록은 캐시하지 않으므로, 남아 있는 캐시를 바꿀 대기 작업은 없다. 실행 준비·동기화·뒤에서 하는 확인이 줄을 잡고
  있어도 턴은 기다리지 않는다. 계정을 바꾸는 작업이 대기 중이면 캐시가 없으니 그 뒤에 줄을 서서 바뀐 목록을 받는다.
- 공용 PC 의 시작 증명(`sharedMachineStartProof`)도 1분이 지나면 같은 파일에서 계정·세대·사용 중지 상태를 확인하고, 그대로면 읽어 둔
  값을 쓴다. 5분이 지나면 뒤에서 새로 읽는다. 세대는 Studio 가 시작 때 다시 확인한다.
- 재검토 조건: cswap 이 계정 순서·사용 중지·세대를 `sequence.json` 밖에 두게 되면 이 비교를 없앤다.

허가를 다른 준비(커넥터 설정, 교훈 조회)와 동시에 진행하지는 않는다. 로컬 로그 188턴에서 그 준비는 합쳐 중앙값 0.2초였고, 커넥터
설정 요청은 허가 뒤에 정해지는 턴 정보를 쓴다.

## 시간 기록

세션 로그 `step=turn result=<attempting|start_wait retryAfterMs=N|required|unsupported|inapplicable|error code=X>`,
daemon 로그 `step=roster`(턴마다 한 번) + `step=http-turn result=<status>`. 슬롯 파일로 확인했으면
`setup-token roster matched <ms>`, CLI 를 실행했으면 그 명령의 시간이 남는다.

## 검증

`src/claude/setupTokenUserCapacity.turn.test.ts`, `src/daemon/setupTokenAccountSwitch.turn.test.ts`,
`src/daemon/studioMachineRoutes.test.ts`, `src/claude/claudeRemoteLauncher.setupTokenSwitch.test.ts`,
`src/daemon/aiCredentialRuntime.test.ts`, `src/daemon/aiCredentialSetupToken.test.ts`(계정 목록). 실제 cswap 으로는 macOS 의
격리한 홈(`가짜 홈`)에서 파일 확인(6–16ms)과 사용 중지 반영을, Linux 컨테이너(기본 폴더, `XDG_DATA_HOME=/data`)에서 파일 위치를
확인했다.
