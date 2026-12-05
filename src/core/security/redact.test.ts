import { describe, expect, it } from 'vitest'
import { REDACTED, redactSecrets } from './redact'

/**
 * The redactor decides by SHAPE, never by exact match: whatever the sentence
 * around it, a credential-shaped piece of text must collapse to `[key]` — and
 * the diagnostics a log line earns its keep with (status words, model names,
 * short ids) must survive.
 */
describe('shape-based secret redaction', () => {
  it('redacts an Authorization header value, keeping the scheme visible', () => {
    expect(redactSecrets('Authorization: Bearer sk-abcd1234efgh5678')).toBe('Authorization: [key]')
    expect(redactSecrets('{"authorization":"bearer abcd.ef01_2345-6789ab"}')).toBe(
      '{"authorization":"[key]"}'
    )
  })

  it('redacts api-key header spellings', () => {
    expect(redactSecrets('x-api-key: sk-ant-api03-Zz9x_3kLmNq8rTvW1yB4dFgH')).toBe(
      'x-api-key: [key]'
    )
    expect(redactSecrets('api_key=1234abcd5678efgh9012ijkl')).toBe('api_key=[key]')
    expect(redactSecrets('{"apiKey": "pk-proj-a1b2c3d4e5f6g7h8"}')).toBe('{"apiKey": "[key]"}')
  })

  it('redacts a bare Bearer/Basic credential anywhere in the text', () => {
    expect(redactSecrets('rejected: Bearer eyJhbGciOiJIUzI1Ni59 payload follows')).toBe(
      'rejected: Bearer [key] payload follows'
    )
    expect(redactSecrets('proxy wants Basic dXNlcjpwYXNzd29yZA== now')).toBe(
      'proxy wants Basic [key] now'
    )
  })

  it('redacts provider keys echoed with no header around them', () => {
    expect(redactSecrets('API key sk-proj-U8xY2abcDEF3ghiJKL4mnoPQR5stu has no access')).toBe(
      'API key [key] has no access'
    )
    expect(redactSecrets('bad credential gsk_9aB8cD7eF6gH5iJ4kL3m')).toBe('bad credential [key]')
  })

  it('redacts an echoed key it has never seen before (shape, not exact match)', () => {
    // The exact-match redactor only knows the stored key; this provider line
    // quotes a DIFFERENT key — the shape net must still catch it.
    const other = 'AIzaSyA1b2C3d4E5f6G7h8I9j0KlMnOpQrStUv'
    expect(redactSecrets(`key ${other} expired`)).toBe('key [key] expired')
    expect(redactSecrets(other)).toBe(REDACTED)
  })

  it('redacts long opaque runs (JWT segments, signed ids) but keeps hex request ids', () => {
    expect(redactSecrets('token header.eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.sig body')).toBe(
      'token header.[key].sig body'
    )
    // A lowercase-hex request id is a diagnostic, not a credential shape.
    expect(redactSecrets('id 9f8e7d6c5b4a3f2e1d0c9b8a7f6e5d accepted')).toBe(
      'id 9f8e7d6c5b4a3f2e1d0c9b8a7f6e5d accepted'
    )
    // The same shape with mixed case reads as a secret and goes.
    expect(redactSecrets('id 9F8e7D6c5b4a3f2e1d0c9b8a7f6e5d rejected')).toBe('id [key] rejected')
  })

  it('keeps the diagnostics a log line needs', () => {
    const line = 'LLM request failed: 403 Forbidden — invalid api key: check billing'
    expect(redactSecrets(line)).toBe(line)
    const model = 'model gpt-4o-mini is not enabled for this project'
    expect(redactSecrets(model)).toBe(model)
    const status = '[domino-stream] host=api.openai.com status=429 chunks=0 firstChunkMs=-'
    expect(redactSecrets(status)).toBe(status)
  })

  it('is idempotent — redacted text passes through unchanged', () => {
    const once = redactSecrets(
      'API key sk-secret-value from header Authorization: Bearer sk-secret-value failed'
    )
    expect(redactSecrets(once)).toBe(once)
    expect(once.match(/\[key\]/g)).toHaveLength(2)
  })
})
