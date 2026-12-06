import { describe, expect, it } from 'vitest'
import { MAX_SUMMARY, parseReleaseNotes } from './releaseNotes'

const body = `## 요약
- 첫 번째 요약
- 두 번째 요약
- ![로고](https://img.example/beacon.png) 이미지를 씌운 줄
- ![only](https://img.example/x.png)
- 다섯 번째 요약 — 4줄 제한
- 마지막 요약

## 변경
- 상세 변경 이력

바탕 글자와 <b>원시 HTML</b>은 문자 그대로,
[홈페이지](https://github.com/xxsLuna/domino) 링크는 라벨만 남습니다.
[javascript 지뢰](javascript:alert(1))와 [상대](/x/y)는 평문입니다.
<img src="https://img.example/raw.png">
`

describe('release notes (no markdown engine)', () => {
  it('takes the curated 요약 block only', () => {
    const notes = parseReleaseNotes(body)
    expect(notes.summary.length).toBe(4) // MAX_SUMMARY cap
    expect(notes.summary.length).toBe(MAX_SUMMARY)
    expect(notes.summary[0].segments[0].text).toBe('첫 번째 요약')
    expect(notes.summary.every((l) => l.kind === 'bullet')).toBe(true)
  })

  it('strips image syntax instead of rendering a tracking beacon', () => {
    const notes = parseReleaseNotes(body)
    const rendered = JSON.stringify(notes)
    expect(rendered).not.toContain('beacon.png')
    // The image was inline in a text bullet: the text survives, the image is gone.
    expect(notes.summary[2].segments.map((s) => s.text).join('')).toContain('이미지를 씌운 줄')
    // A bullet that was only an image contributes nothing.
    expect(rendered).not.toContain('only')
    // <img> tags are image syntax too.
    expect(rendered).not.toContain('raw.png')
  })

  it('keeps http(s) links as labels only; other schemes stay plain', () => {
    const notes = parseReleaseNotes(body)
    const linkLine = notes.full.find((l) =>
      l.segments.some((s) => s.text === '홈페이지')
    )
    expect(linkLine).toBeDefined()
    expect(linkLine?.segments.some((s) => s.text === '홈페이지' && s.link)).toBe(true)
    const jsLine = notes.full.find((l) =>
      l.segments.some((s) => s.text === 'javascript 지뢰')
    )
    expect(jsLine?.segments.every((s) => !s.link)).toBe(true)
    const relLine = notes.full.find((l) => l.segments.some((s) => s.text === '상대'))
    expect(relLine?.segments.every((s) => !s.link)).toBe(true)
  })

  it('renders raw HTML as the literal text it is', () => {
    const notes = parseReleaseNotes('<script>alert(1)</script> 경고')
    expect(notes.full[0].segments[0].text).toBe('<script>alert(1)</script> 경고')
  })

  it('no 요약 block means no summary — the dialog falls back to the page link', () => {
    const notes = parseReleaseNotes('## 변경\n- 것\n')
    expect(notes.summary).toEqual([])
    expect(notes.full.length).toBeGreaterThan(0)
  })

  it('the full view keeps headings, bullets and paragraphs in order', () => {
    const notes = parseReleaseNotes(body)
    const kinds = notes.full.map((l) => l.kind)
    expect(kinds[0]).toBe('heading') // 요약 itself is part of the body
    expect(kinds).toContain('heading') // 변경 too
    expect(kinds).toContain('bullet')
    expect(kinds).toContain('text')
  })

  it('an empty body parses to nothing', () => {
    expect(parseReleaseNotes('')).toEqual({ summary: [], full: [] })
  })

  it('only bullets belong to the summary; prose under 요약 does not', () => {
    const notes = parseReleaseNotes('## 요약\n설명 문장\n- 불릿만 요약에\n')
    expect(notes.summary.length).toBe(1)
    expect(notes.summary[0].kind).toBe('bullet')
  })
})
