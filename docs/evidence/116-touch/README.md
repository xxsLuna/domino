# #116 — Settings select·슬라이더 터치 타깃 (360×800)

측정 환경: `npm run build:web` + `vite preview`, Playwright chromium 156,
viewport 360×800, dark. 터치 컨텍스트(`hasTouch`)와 비터치(fine) 컨텍스트를
나눠 측정했다. `pointer: coarse`일 때 앱 생성 화면의 필드는 기존
`@media (pointer: coarse)` 규칙으로 이미 44px였으나, 설정 다이얼로그는 그
규칙 밖에서 HeroUI 기본(세로 40px)으로 그려졌고, 온도 슬라이더는
`input.h-2`(8px)가 히트 영역 그 자체였다.

## before (base 8f2799c)

| 대상 | coarse(터치) | fine(하이브리드/미에뮬레이션 없음) |
| --- | --- | --- |
| 설정 select 트리거 (Provider·추론 깊이·언어) | 44×280 | **40×280** |
| Temperature 슬라이더 `input[type=range]` | **8×280** | **8×280** |

- `before-touch.png` — 터치 컨텍스트의 설정 다이얼로그
- `before-pointer.png` — fine 포인터 컨텍스트의 설정 다이얼로그

## after (이 브랜치)

| 대상 | coarse | fine |
| --- | --- | --- |
| 설정 select 트리거 3개 | 44×280 | 44×280 |
| Temperature 슬라이더 | 44×280 | 44×280 |

- 히트 영역 = 실제 박스: `elementFromPoint` 중심±21px 8방향 전부 트리거/슬라이더
  자신으로 해석 (`e2e/settings-touch.spec.ts`의 `hitsAt44`)
- 슬라이더: 트랙은 `::-webkit-slider-runnable-track` height 8px로 얇게 유지,
  thumb 20px, 채움은 `--range-fill` 인라인 변수로 기존 악센트 채움 유지.
  `touch-action: pan-y`로 다이얼로그 세로 스크롤 보존.
- 값 조작 동작: 슬라이더 10% 지점 탭 → 값 0.7→≤0.4, 90% 지점 탭 → ≥1.6,
  라벨의 `(x.x)` 읽기값 갱신. Provider select 변경 → 저장 → 재진입 후 유지.
- `after-touch.png` / `after-pointer.png`

범위 밖(참고): 히스토리 페이지네이션 select(29×18), 스테퍼 ± 버튼(44×20
시각 크기 — `.hit-44`로 히트는 이미 44), #113 다이얼로그 클리핑.
