# 113 — 설정 시트 헤더/스크롤 본문 경계 (seam)

측정일: 2026-12-23 · 브랜치 `fix/113-settings-clip` (base `origin/main`)

## 증상과 원인

S20 0.8.1 (360×800) 실기에서 설정 시트를 스크롤하면 헤더 바로 아래 행이
절반 잘린 채로 보였고, 그 잘린 행과 헤더 텍스트 사이에 아무 경계도 없어
(`mask-image: none`, 구분선 없음) 잘린 행이 헤더의 일부인 것처럼 겹쳐
보였다. 본문이 스크롤 컨테이너인 것(잘림 자체)은 정상이고, 빠진 것은
경계 표시였다. `bounds.txt` 의 before 측정: `bodyMaskImage: "none"`,
`headerBorderBottom: "0px"`, 잘린 행 rawTop 71 / visibleTop 136.

## 수정

`Settings.tsx` 에 `modal__dialog--settings`, `styles.css` 에 seam 블록:

- 헤더·푸터 `flex: none` — 본문이 아무리 길어도 고정 밴드 유지.
- 헤더 아래 `border-bottom: 1px solid var(--separator)` + 12px 여백.
- 본문 위 12px 페이드: `mask-image` + `-webkit-mask-image`
  (Chrome 120 미만 WebView는 접두사만 인지). 낮은 뷰포트에서는 위 12px +
  아래 24px 페이드를 단일 그라디언트로 결합 (기존 data-vp-short 미러 규칙과
  우선순위 충돌하지 않게 미러 셀렉터로 덮음).
- 필드(`input`, `textarea`, `.select__trigger`, `.switch__control`)에
  `scroll-margin-top: 12px` — 포커스/앵커 스크롤(IME 포함)이 필드를 경계
  선에 붙이지 않음. 헤더가 본문을 덮는 구조(별도 스크롤 컨테이너)가 아니므로
  필드가 잃는 것은 헤더 전체 높이가 아니라 이 12px뿐.

## 측정 (`node docs/evidence/113-seam/measure.mjs <label>`, bounds.txt 전문)

`scrollTop`은 키 필드 포커스까지 포함한 최종 본문 스크롤. 포커스 위치는 상태에
따라 ±수 px 흔들린다(동일 빌드 재측정에서도 헤더 bottom 1px 차이 관찰).

| 상태 | 행 rawTop | 보이는 top | 헤더 bottom | 구분선 | mask-image | scroll-margin | 포커스 후 헤더 아래 |
|---|---|---|---|---|---|---|---|
| before 360×800 | 71 (절반 잘림) | 136 | 128 | 없음 | none | 0px | O |
| after 360×800 | 84 (절반 잘림) | 150 | 142 | 1px+12px | 위 12px 페이드 | 12px | O |
| after 800×360 (가로) | 86 (절반 잘림) | 142 | 133 | 1px+6px | 위 12px+아래 24px 결합 | 12px | O |
| before 1024×768 | 81 (절반 잘림) | 138 | 129 | 없음 | none | 0px | O |
| after 1024×768 | 95 (절반 잘림) | 151 | 143 | 1px+12px | 위 12px 페이드 | 12px | O |

가로(800×360, 짧은 뷰포트)에서는 data-vp-short 미러가 이겨서 헤더 여백이
6px로 압축되고, 위 12px+아래 24px 단일 결합 그라디언트가 적용됨(bounds.txt
`bodyMaskImage` 참조) — 기존 낮은 뷰포트 하단 페이드 계약과 공존.

스크린샷(설정 시트 열기 → 본문을 행이 절반 잘리도록 스크롤한 상태):

- `before-touch-360x800.png` — 잘린 행이 헤더 설명 문구에 바로 붙음.
- `after-touch-360x800.png` — 잘림 선이 구분선+페이드로 헤더 아래에 위치.
- `after-landscape-800x360.png` — 짧은 뷰포트(결합 페이드) 동일 계약.
- `before-desktop-1024x768.png` / `after-desktop-1024x768.png` — 동일 계약.

## IME — 자동화하지 못한 것과 근거

headless Chromium(Linux)에는 소프트 키보드가 없다: IME는 WebView의 네이티브
윈도우 inset이고 웹 이벤트가 아니며, Playwright의 `keyboard.insertText`는
visualViewport를 줄이지 않고 오버레이도 그리지 않는다. 그래서 키보드 상승
상태의 실 화면은 e2e로 재현할 수 없고, 위 스크린샷도 키보드 없이 측정한
경계 기하다.

실기기 수동 절차(SM-G981N, 0.8.1 대비 이 브랜치 빌드):

1. 설정 열기 → 모델 입력창 탭 → 키보드 상승.
2. 포커스된 필드가 헤더 아래에 보이는지 — `scroll-margin-top`이 경계를
   예약하므로 브라우저의 포커스 스크롤이 필드를 경계/구분선에 붙이지
   않는다 (키보드가 레이아웃 뷰포트를 줄여도 본문 스크롤 컨테이너 안에서
   정렬되므로 필드는 항상 헤더 밴드 아래에 남음).
3. 키보드를 내리고 스크롤 — 잘린 행이 구분선 아래에서 페이드됨.

자동화로 대체한 것: 포커스 지오메트리(포커스 후 필드 top ≥ 헤더 bottom)와
`scroll-margin-top` 계산값은 `e2e/settings-seam.spec.ts` ③에서 검증.

## e2e

`e2e/settings-seam.spec.ts` — 360×800(터치)과 1024×768에서 ① 잘린 행의
보이는 top ≥ 헤더 bottom ② 구분선 + mask-image(양쪽 접두사) 적용
③ 키 필드 포커스 시 헤더 아래 + `scroll-margin-top` 계산값. `npx playwright test e2e/settings-seam.spec.ts`.

luna 실행법(시스템 라이브러리가 없는 계정이라 chromium 1248이 혼자 못 뜸):
`LD_LIBRARY_PATH=~/workspace/tools/pwlibs/root/usr/lib/x86_64-linux-gnu`를
내보내고 mock(:8790)·preview(:5173)를 먼저 띄운 뒤 `npx playwright test`로
재사용하게 하면 된다 — 설정 관련 5개 스펙(settings-seam/settings-touch/
modal-safearea/dialog-a11y/rotation-layout) 15/15 통과.
