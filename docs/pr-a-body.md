# 0.5.5 PR A — 390px 기능 접근 + 히스토리 드로어 접근성

**무엇을/왜**: 390px에서 히스토리·내보내기·구조 보기로 닿을 수 있게 상단 바에 오버플로(⋯) 메뉴를, 히스토리 드로어에는 모달 대화상자 semantics(역할/포커스/Escape/백드롭)를 넣었습니다. 코디네이터 추가 건으로 ① 미드세션 에러 표시가 콘텐츠를 덮는 겹침(저높이에서 제목 유실)과 ② 가로 설정 다이얼로그의 터치 스크롤 불가를 함께 고쳤습니다(변경 3·4).

## 리뷰 관측과 실제 코드 상태

검수는 "390px 상단 바에 ⚙설정만 남는다"고 했지만, 실측 baseline은 그보다 상태가 나빴습니다 — **폰(≤639px)에서 `.app-bar` 전체가 `display:none`** 이었고(아래 before 스크린샷), 세 기능의 진입로는 우측 가장자리 핸들 메뉴뿐이었습니다(구조 보기는 그 하위 '개발자 메뉴'에 잠김). 따라서 (a) 폰에서도 상단 바를 되살리되 압축하고, (b) 숨겨지는 동작과 **1:1**인 ⋯ 오버플로를 바에 붙였습니다. 데스크톱/태블릿 레이아웃은 그대로입니다(오버플로 버튼은 `phone-only`, 1280px DOM에서 개수 0 확인).

## 변경 1 — 상단 바 오버플로(⋯) 메뉴

- 메뉴 항목은 1:1 계약: **히스토리 · 내보내기 · 구조 보기**(`BAR_OVERFLOW_ITEMS`) — 새 기능 없음. 항목 집합과 5개 언어 라벨은 유닛 테스트로 고정(`runtimeOverflow.test.ts`).
  - '구조 보기'는 wide 바 버튼 `rt.inspectOn`("구조 보기 (컴포넌트 카드)")와 같은 토글. 페이지 관계도·진단기는 기존 핸들 메뉴의 '개발자 메뉴'에 그대로 남습니다.
- 키보드: ⋯ 포커스 → Enter/Space 열기 → 화살표 이동 → Escape 닫기 + 트리거로 포커스 복귀(react-aria Dropdown). 항목 실행 시 히스토리는 트리거(⋯)를 포커스 복귀지로 등록하고 엽니다.
- 핸들 메뉴·드래그·월 플립은 그대로. 스트리밍 상태 표시/BYOK 칩은 폰에서 접음(전화용 `turn-status` 알약이 동일한 정보를 이미 제공).

## 변경 2 — 히스토리 드로어 a11y

- 연 상태에서만 `role="dialog"` + `aria-modal="true"` + `aria-labelledby`(드로어 제목) — 닫힌 상태의 숨은 landmark가 `[role="dialog"]` 조회를 오염시키지 않습니다.
- 열 때 첫 포커스 가능 요소(닫기 버튼)로 이동, Tab/Shift+Tab은 드로어 안에서 순환(포커스 트랩), Escape로 닫기.
- 닫히면 연 곳(⋯ / 핸들 / 히스토리 바 버튼)으로 포커스 복귀. React 19가 디스크리트 이벤트 커밋 후 이벤트 전 요소로 포커스를 되돌리고, 드로어의 0.22s `visibility` 전환이 포커스를 body로 떨구는 조합 때문에 복원은 다음 프레임에서 재확인합니다.
- 백드롭(기존 scrim 유지): 모든 뷰포트에서 디밍 + 클릭 시 닫기 + **본문 스크롤 잠금**. Android/브라우저 BACK은 기존과 같이 드로어를 먼저 닫습니다.
- 시각 디자인 유지 — 백드롭 외에 드로어 스타일 변화 없음.

## 증거 (docs/evidence/055-pr-a/)

### 390px 전/후

| before(바 전체 숨김) | after(압축 바 + ⋯) |
|---|---|
| ![before](https://raw.githubusercontent.com/xxsLuna/domino/ui/0.5.5-pr-a/docs/evidence/055-pr-a/before/390-01-topbar.png) | ![after](https://raw.githubusercontent.com/xxsLuna/domino/ui/0.5.5-pr-a/docs/evidence/055-pr-a/390-01-topbar.png) |

⋯ 메뉴 닫힘→열림, 항목별 동작:

![오버플로 열림](https://raw.githubusercontent.com/xxsLuna/domino/ui/0.5.5-pr-a/docs/evidence/055-pr-a/390-02-overflow-open.png)
![히스토리 드로어 열림](https://raw.githubusercontent.com/xxsLuna/domino/ui/0.5.5-pr-a/docs/evidence/055-pr-a/390-04-drawer-open.png)
![내보내기 시트](https://raw.githubusercontent.com/xxsLuna/domino/ui/0.5.5-pr-a/docs/evidence/055-pr-a/390-03-export-sheet.png)
![구조 보기(컴포넌트 카드)](https://raw.githubusercontent.com/xxsLuna/domino/ui/0.5.5-pr-a/docs/evidence/055-pr-a/390-05-inspect-open.png)

데스크톱(1280px) 노출 방식 불변(⋯ 없음):

![1280 topbar](https://raw.githubusercontent.com/xxsLuna/domino/ui/0.5.5-pr-a/docs/evidence/055-pr-a/1280-01-topbar.png)
![1280 드로어](https://raw.githubusercontent.com/xxsLuna/domino/ui/0.5.5-pr-a/docs/evidence/055-pr-a/1280-02-drawer-open.png)

### 키보드 시나리오 로그 (390px, probe-log.txt 원본 동봉)

```
menu open via Enter, focused item: "화면 히스토리"      ← Enter로 열림, 첫 항목 포커스
focus after Escape: "더보기 메뉴"                        ← Escape → 메뉴 닫힘, 트리거 복귀
drawer focusFirst: "BUTTON:히스토리 닫기" inDrawer        ← 열 때 드로어로 포커스 이동
Tab cycle: 닫기→항목→닫기→항목→닫기→항목 (inDrawer ×6)   ← 트랩 순환,밖으로 안 나감
after Escape: {"open":false,"focus":"BUTTON:더보기 메뉴"} ← Escape 닫힘 → 트리거 복귀
```

### 접근성 DOM 덤프 (실제 렌더)

```
after  390px: role=dialog aria-modal=true aria-labelledby→"화면 히스토리" scrim=true bodyOverflow=hidden focusInside=true
after 1280px: 동일
before 390px: role=null modal=null labelledby=null (aside + aria-label만)
```

## 변경 3 — 미드세션 에러 표시: 겹침 제거 + 저높이 가시성 (coordinator 정정 기준)

정정 반영: 0.5.4의 "모달 0×0"은 폴드 아래 요소의 a11y 표기였고, 실제 결함은 **에러 표시가 콘텐츠를 밀지 않고 위에 겹치는 것**이었습니다.

**원인**: 중앙정렬 페이지(로그인·온보딩)에서 런타임 배너 열과 에이전트 Alert 셀을 `position:absolute`로 본문 위에 띄우고, 중앙 박스는 `min-height:100% + align-content:center`로 잡았습니다. 그래서 ① 배너가 페이지 제목·입력들 위에 그려 겹쳐 painting 되고(실측: 세로에서 언어오퍼 배너가 폼 제목과 28px, 코디네이터 실측은 에러 제목과 87px), ② 가로(360dp)처럼 콘텐츠가 화면보다 높아지면 center 오버플로가 위아래로 퍼져 **제목이 스크롤 시점 위로 잘려 도달 불가**였고( 덤프: 제목 y -6), ③ 배너 열이 흐름 밖이라 본문 스크롤에도 구제되지 않았습니다.

**수단 — (a) 흐름 안 배너**: 중앙 페이지 본문을 컬럼 flex로 바꿔 배너 열·카드 그리드가 모두 흐름에 참여합니다. 배너가 뜨면 카드가 **밀려나고 아래 남은 공간에서 재중앙정렬** — 겹침은 흐름 자체가 0을 보장(스크롤 상태·뷰포트 높이 무관). 콘텐츠가 화면을 넘으면 위 유실 없이 맨 위에서부터 스크롤됩니다. 에이전트 Alert 셀도 일반 그리드 셀이 됩니다(하드코딩 `top:72px` 휴리스틱 삭제). 닫으면 유령 레이어 없이 즉시 입력 복구(배너는 그냥 사라짐).

**회귀 테스트**: `e2e/login-centering.spec.ts` — ① (기존, 기준 변경) 에이전트 Alert: `position=static` + 폼 제목과 rect 교집합 0 + 중앙정렬 불변(또는 오버플로 시 본문 가득). ② 신규 800×360: 라이브 실패로 에러 배너 표시 → 전 배너 대 페이지 제목 교집합 0, 스크롤로 제목 도달, 배너 '닫기' 후 이메일 필드가 일반 클릭으로 포커스(백그라운드 입력 즉시 복구).

**증거**: `error-overlap.txt`(수정 전/후 rect 비교) + 세로·가로 스크린샷 전(`before/error-*.png`)후(`error-*.png`).

## 변경 4 — 가로 설정 다이얼로그 터치 스크롤 불가 (coordinator P1, 별개 실버그)

**원인**: HeroUI 오버레이는 `--visual-viewport-height`(100dvh — 키보드/시스템바에 shrinking)로 크기를 잡습니다. 앱은 컨테이너 padding에 시스템바 inset을 더해뒀는데(`2.5rem + inset` ×2) 저높이에서 세로 박스를 대부분 먹어, ① 키보드까지 올라오면 패딩 박스가 붕괴하고 ② 살아도 다이얼로그(214px)에서 헤더/푸터+padding이 대부분을 차지해 **내부 스크롤 영역이 실측 18px** — 지문으로 잡을 스트립 자체가 없어 adb swipe가 죽어 있었습니다(`scrollTop` 직접 설정만 되는 증상과 일치).

**수단**:
1. 세로 패딩을 라이브 뷰포트의 **15%** 로 상한 클램프(inset 자체는 절대 침식 금지) — 360dp+inset48에서도 252px 패딩 박스가 남습니다.
2. scroll-inside/AlertDialog 다이얼로그에 **min-height 바닥**(`min(140px, 가용높이)`) — 어떤 기하에서도 탭 가능한 카드로 화면 안에 표시.
3. 높이 ≤480px에서는 **다이얼로그 padding/header/footer를 압축**해 스크롤 스트립을 확보(실측 18px→87px), + 본문 하단 **페이드 마스크**와 얇은 스크롤바로 '아래에 더 있음'을 시각적으로 노출.
4. 닫으면 backdrop이 사라지며 입력 즉시 복구(백드롭 기본 dismiss + 기존 포커스 복원). alert-dialog 컨테이너에도 같은 inset/클램프를 적용(재구성 확인 대화상자가 시스템바 아래로 안 가도록). 일반 뷰포트에서는 어떤 항도 발동하지 않아 기존 렌더가 픽셀 단위로 동일(`modal-safearea.spec.ts` 통과로 확인).

**회귀 테스트**: `e2e/landscape-modal.spec.ts` — ① 800×360 + inset(48/48, Android UA): 설정 다이얼로그 박스 0×0 아님(h≥140, 화면 내), 본문 스트립 ≥48px, **CDP 터치 제스처**(adb swipe와 동일 경로) 1회로 scrollTop 이동, 스와이프 지속 중 rAF 샘플러가 `API 키 (BYOK)` 필드의 노출(≥24px)을 관측, 저장 버튼 도달, 닫기→재탭 재진입. ② 800×180(키보드 크램핑 기하): h≥60 카드 유지, backdrop이 배경 입력 차단, 재진입. 프로그램 `scrollTop` 대입은 테스트 어디에도 없습니다.

**증거**: 가로 844×390+inset에서 설정 모달 스와이프 전/후(키 필드 노출) 스크린샷과 박스 덤프 — `landscape-settings-before.png` / `landscape-settings-after.png` / `landscape-bounds.txt`(0.5.4는 `before/landscape-settings-054.png`: 본문 18px).

| 0.5.4(본문 18px, 도달 불가) | 0.5.5 스와이프 전 | 스와이프 후(API 키 필드 노출) |
|---|---|---|
| ![054](https://raw.githubusercontent.com/xxsLuna/domino/ui/0.5.5-pr-a/docs/evidence/055-pr-a/before/landscape-settings-054.png) | ![before](https://raw.githubusercontent.com/xxsLuna/domino/ui/0.5.5-pr-a/docs/evidence/055-pr-a/landscape-settings-before.png) | ![after](https://raw.githubusercontent.com/xxsLuna/domino/ui/0.5.5-pr-a/docs/evidence/055-pr-a/landscape-settings-after.png) |

## 테스트

- 신규 유닛 2: 오버플로 항목 집합 1:1 고정 + 5개 언어 라벨 완전성.
- 신규 e2e 3(`e2e/phoneoverflow.spec.ts`, 390×844): 메뉴 1:1·키보드 시나리오(열기/화살표/Escape/포커스 복귀), 드로어 dialog attributes·포커스 진입/순환/복귀·스크롤 잠금·scrim 클릭 닫기, ⋯→내보내기.
- 신규 e2e 2(`e2e/landscape-modal.spec.ts`, 800×360/800×180 + Android UA): 변경 4의 다이얼로그 박스·터치 스크롤·입력 복구 회귀 고정.
- `e2e/login-centering.spec.ts` 개정(변경 3의 새 계약): 흐름 Alert·겹침 0·중앙정렬 불변 + 신규 800×360 에러 배너 시나리오(겹침 0·가시·닫힘 후 입력 복구).

## 게이트

- `npm run typecheck` ✅
- `npx vitest run` ✅ 82 files / 1258 tests
- `npx eslint src e2e samples` ✅ 0 errors(경고는 기존 것과 동일 종류)
- `npm run e2e` ✅ 49/49 통과(retries=1, 4.3분 — 신규 e2e 6 포함, 플레키 없음)

## 남은 위험

- 폰 상단 바가 '없던 것'에서 '압축 바 + ⋯'로 보이는 변화입니다(태스크 전제 = 바에 오버플로를 붙이는 방향). 디자인이 "폰 노바 유지"를 원하면 같은 ⋯를 핸들 메뉴 항목으로 옮기는 대안이 있습니다.
- 드로어 포커스 복귀는 다음 프레임 보정입니다. React 19의 디스크리트 이벤트 포커스 복원 + HeroUI와 함께 e2e로 고정했습니다.
- 히스토리 항목복원/팔레트로 열 경우엔 트리거가 명시되지 않아 복귀 포커스는 이동하지 않습니다(팔레트는 자기 포커스를 관리).
- 가로 회귀는 실제 기기가 아닌 800×360/180 + inset 주입 + Android UA로 근사했습니다(소프트 키보드는 dvh 축소로 등가 처리). 실기기 최종 확인은 릴리스 검증 때.
