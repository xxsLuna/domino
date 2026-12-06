# 0.7.2 업데이트 중앙 모달 — QA 증거 (PR A)

- 브랜치: `feat/072-update-modal` (base `433e012`)
- 설계: `design-079-update-modal.md` (시즈쿠 2차 검수 조건 반영) — 조건 1~7 전부 대응, Android 자체 설치는 0.8.0 이관(본 PR은 브라우저 폴백 유지)

## 모달 상태 표

| 상태 | 트리거 | 표시 | 조작 | 검증 |
|---|---|---|---|---|
| `available` | 시작 시 1회 확인 / 설정>업데이트 확인 | 현재→신규 버전, 자산 파일명(정확), 크기, 출처 호스트, 실행 경고, 요약 ≤4줄 | 지금 설치(주) / 나중에(ghost, 회색 채움 없음) / X·스크림·Esc=나중에, 초기 포커스=다이얼로그 | e2e `available` |
| `downloading(%)` | 지금 설치 | ProgressBar + % | **[취소]** 2단계 확인(“부분 파일 폐기·처음부터”), 닫기=나중에(취소 겸함) | e2e `downloading` |
| `installing` | 본문 완료·digest 검증 후 | “이미 시작됨, 곧 재시작” | 취소 버튼 없음, 나중에 비활성, Esc/스크림 차단 | e2e `installing` |
| `failed` | 다운로드/검증/설치/권한 오류 | 사유(호스트만 포함) `role=alert` | 다시 시도(주, 0바이트부터) / GitHub 릴리스 열기(보조, “무결성 확인 없음” 표기), 자동 이동 없음 | e2e `failed` |
| `hidden` | 나중에(X/스크림/Esc 포함) | `update.skip.<version>`(sessionStorage, 시각 기록) = 세션 동안 그 버전 스킵. 설정>정보/업데이트에서 재호출 가능(재진입 유일한 경로) | | e2e `re-entry` |
| `incomplete` | 이전 설치 마커와 현재 버전 불일치 | "업데이트가 완료되지 않았습니다 — GitHub에서 다시 받기" (role=alert) | [GitHub에서 다시 받기]=openReleases, 나중에=마커 소거·스킵. 1회만 표시 | 단위 5케이스 + e2e `incomplete` |
| `handedOff` | Android | 브라우저에 APK 인계 안내 | 닫기 | 현행 폴백 유지(0.8.0에서 교체) |

## 게이트

- `npm ci` → `tsc`(node+web) → `vitest` **1340 passed / 1 skipped** → `eslint` **0 errors**(경고 22는 base와 동일 개수)
- e2e(해당): `update-dialog.spec.ts` **10/10**(4상태+focus/trap/Esc·실패 토스트·마커 모달·스톨 안내·360px·재진입), `dialog-a11y` `i18n` `home` 재실행 통과. 전체 e2e는 CI.
- 스크린샷(모달 4상태): `available.png` `downloading.png` `installing.png` `failed.png` (본 디렉터리)

## 시즈쿠 음성 테스트 (2b·5·7) — `updater.test.ts` verbose 실제 출력

**2b 리다이렉트 홉 검증** (`redirect:'manual'` + 홉마다 허용 호스트 재검증, 홉 초과·비허용=실패):

```text
✓ redirect validation (per hop) > follows the real GitHub hop to objects.githubusercontent.com
✓ redirect validation (per hop) > refuses a hop to a host off the allowlist — and names only the host
✓ redirect validation (per hop) > refuses a chain longer than a CDN hop
✓ redirect validation (per hop) > refuses an http or javascript hop mid-chain
✓ redirect validation (per hop) > resolves a relative location against the current hop, and keeps trust
✓ redirect validation (per hop) > refuses a non-https start
```

비허용 호스트 메시지는 호스트만 담는다(`…from evil.example`): 쿼리(`token=s3cret`)·경로 미노출 — 조건 6(로그는 호스트까지만) 함께 고정.

**5 임시 파일/심링크**:

```text
✓ temp file hygiene > refuses to write through a symbolic link
✓ temp file hygiene > writes 0600 and starts over on a stale partial instead of appending
✓ temp file hygiene > a failed download leaves no file behind
```

- `mkdtemp`(0700) + 매 호출 새 이름, 파일은 `wx`+`0o600`, 기존 분량은 삭제 후 재작성(재사용 금지), `lstat` 심링크 거부(연결 대상 무손상).

**7 취소/재시도·잔여물 0**:

```text
✓ download cancel > deletes the partial file, reports cancelled, and never installs
✓ download cancel > cannot be cancelled while idle
```

- 취소 후 임시 디렉터리에는 기존 AppImage만 남고(`readdir` = `['domino.AppImage']`) `.download` 잔여물 0, `phase:'cancelled'`만 전달되고 설치는 시작되지 않음. 재설치는 새 파일·0바이트부터.

**설치 직전 flush 3경로 고정**:

- linux/AppImage, linux/deb: `setBeforeExit`(렌더러+스토어 전체 flush)가 `app.exit`보다 먼저 실행됨을 순서 배열로 단정 (`['spawn:pkexec','flush']`, `['flush','after']` + exitCalls).
- win/mac: `app.quit()` 경유 — `mainFlow.test.ts > self-update wiring > before-quit holds the exit, asks the renderer to flush, then quits`이 고정(`setBeforeExit`도 동일 flush 등록).

## 스펙 확정분 반영 (072-update-modal.md 6·7 + 사쿠라 A절)

- **6. 설치 결과 마커**: 설치 인도 인계 직전 `update-attempt.json`(버전·시각·자산명) 기록(`updater.ts recordAttempt`) → 다음 실행에서 `incompleteUpdate()`가 현재 버전과 비교·**1회만** 보고(읽으면 마커 소거). 불일치 시 모달 "업데이트가 완료되지 않았습니다 — GitHub에서 다시 받기" + `[GitHub에서 다시 받기]`(openReleases) — macOS 롤백·SmartScreen 조용한 실패 금지. 취소/실패 다운로드는 마커를 남기지 않음(시도 자체가 없었으므로). 테스트: 마커 5케이스(기록/미기록/성공 소거/1회 보고/깨진 마커).
- **7. AppImage 임시 이름**: `dirname(APPIMAGE)`에 `.<asset>.<16hex>.download` **항상 무작위**(정적 이름 충돌·선점 방지), `cleanStaleDownloads()`가 **시작 시** 잔여물(`.domino-ui-*.download`, tmp `domino-update-*`) 정리. 최종 rename은 같은 디렉터리(=同一 filesystem)에서 `chmod 755` 후 수행. 테스트: 잔여물 정리 2케이스 + 무작위 이름 정규식 단정.
- **출처 = 릴리스 저장소**: 사실 블록 출처를 `github.com/xxsLuna/domino`(저장소)로 표시 — 자산 리다이렉트 호스트가 아닌 "어디서 받는가". 해시 미노출.
- **installing 문구**: "설치 프로그램을 실행하고 앱을 닫습니다"(사실 블록) / "…닫았습니다. 곧 다시 시작됩니다."(설치 중) — 취소 버튼 숨김 유지.
- **스톨 안내**: 다운로드·설치 중 60초 무통신 시 "계속 진행 중…"(`__UPDATE_STALL_MS__`로 주입 가능, e2e 400ms) — 창을 앞세우지 않음(권한 프롬프트 가림 없음).
- **360px**: 자산명 `break-all` + `min-w-0` — 가로 스크롤 0, 모달 max-height 뷰포트 제한(기존 오버레이 규칙), 푸터는 뷰포트 안 유지(e2e `360px`케이스).
- **재진입**: "나중에" = `update.skip.<version>`(sessionStorage, 스킵 **시각** 저장 — 세션 스킵. `localStorage` 영구 스킵은 보안 업데이트 함정이라 금지) → 재진입 경로는 **설정>정보>업데이트 확인**뿐(설치 아이콘 점은 디렉터 지시로 제거). 스킵 값 단정 e2e 갱신(타임스탬프).
- **확인 실패(B1)**: 실패는 `update|latest|failed` 3분류 → 실패=토스트+콘솔, 성공 시에만 모달.

### 음성 테스트 8 고정 위치 (`updater.test.ts`)

| # | 항목 | 테스트 |
|---|---|---|
| 1 | digest 없음 = 파일 생성 전 throw | `digest-or-refuse > refuses an asset with digest …` (fetch 0회·디렉터리 비음) |
| 2 | 자산 불일치 | `asset selection > never falls back to another architecture's .exe` 등 3건 |
| 3 | 피드 고정(본문 악성 URL 무시) | `spec voice tests > voice 3` ( 자산 URL 정확·evil.example 미접근) |
| 4 | symlink 거부 | `temp file hygiene > refuses to write through a symbolic link` (대상 무변경) |
| 5 | 부분 파일 재사용 금지·시작 시 정리 | `writes 0600 and starts over…` + `stale-download sweep` 2건(무작위 이름 정규식 포함) |
| 6 | 취소=abort·잔여물 0·처음부터 | `download cancel` 2건 |
| 7 | 로그는 호스트만 | `voice 7` (실패 메시지 4종 http/쿼리/경로 0) |
| 8 | 우회 플래그 0·차단 시 openReleases만 | `voice 8` 2건(소스 스캔 + check 없이 설치 불가) + e2e failed 상태의 열기 버튼 |

## 검수 1차 반영

- **B1 확인 실패 가시화**: `check()` 결과를 3분류(`update|latest|failed`)로 분리 — 실패(rejection)는 HeroUI Toast "업데이트 확인 실패" + `console.error('[update] check failed', …)`로 알리고 **다이얼로그는 성공 시에만** 열린다(재시도 버튼 없음 — 그 버튼은 설치 실패 전용). 실패를 "최신 버전을 사용 중"으로 위장하지 않음. 모바일 소스도 `!res.ok`를 throw로 구분. e2e `failed check` 케이스가 토스트·콘솔·노트 비위장 고정(7/7).
- **문구·키**: `up.cancelNote`→`up.cancelConfirm`("취소하면 부분 파일을 버리고 처음부터 다시 받습니다"), `up.retry`→`up.retryInstall`, 취소 버튼 라벨 **"다운로드 취소"**(5개 로케일).
- **설정 > 정보 섹션**: '정보' 제목 아래 **버전 행**(`app.getVersion()` — `update:version` IPC로 앱 프로세스가 보고하는 값, 브라우저는 빌드 상수 폴백)과 **업데이트 행**(확인 버튼 + 최신 노트)으로 분리. `mainFlow.test.ts`에 `update:version` 핸들러 등록 고정.

## 기타 결정 반영

- 자산 선택: `endsWith`+`.exe` 폴백 제거, CI 산출물명과 **정확 일치** (`updater.test.ts` assets 선택 3건).
- 노트: `## 요약` 불릿 ≤4, 평문 렌더(엔진 없음), 이미지 문법·`<img>` strip(CSP `img-src https:` 추적을 원천 차단 — e2e에서 `document.images.length === 0`), 링크는 http(s)만 라벨로 보이고 클릭 시 `openReleases()` 한 곳. `## 요약` 없으면 “GitHub 릴리스 열기(무결성 확인 없음)”만.
- 전체 보기: 본문 전문은 바디 안 `42vh` 스크롤 영역(focus 가능, `tabindex=0`), 버튼은 스크롤 밖 모달 푸터( Sticky — e2e로 `.modal__footer` 소속 + 스크롤러 밖 소속 단정).
- 설정 > 정보/업데이트: `현재 v{v} · [업데이트 확인]`, 스킵된 버전도 재호출. 상단 배너와 `.update-banner` CSS 제거.
- 버전은 0.7.2 릴리스 때 별도로 범프(설계 규칙: 승인 전 범프/릴리스 금지).
