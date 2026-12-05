import { describe, expect, it } from 'vitest'
import {
  assertBackendTarget,
  assertPublicTarget,
  classifyHost,
  externalTargetError,
  isCgnatHost,
  isInternalHost,
  isLinkLocalHost,
  isLocalNameHost,
  isLoopbackHost,
  isPrivateHost,
  isRfc1918Host,
  logSafeHost,
  remoteTargetError
} from './external'

describe('isLoopbackHost', () => {
  it('covers the loopback spellings', () => {
    expect(isLoopbackHost('localhost')).toBe(true)
    expect(isLoopbackHost('LOCALHOST')).toBe(true)
    expect(isLoopbackHost('dev.localhost')).toBe(true)
    expect(isLoopbackHost('127.0.0.1')).toBe(true)
    expect(isLoopbackHost('127.32.1.5')).toBe(true)
    expect(isLoopbackHost('::1')).toBe(true)
    expect(isLoopbackHost('[::1]')).toBe(true)
  })
  it('rejects look-alikes', () => {
    expect(isLoopbackHost('localhost.evil.example')).toBe(false)
    expect(isLoopbackHost('notlocalhost')).toBe(false)
    expect(isLoopbackHost('8.8.8.8')).toBe(false)
  })
})

describe('isPrivateHost', () => {
  it('blocks RFC1918, link-local, carrier and loopback ranges', () => {
    for (const h of [
      '0.0.0.0',
      '10.1.2.3',
      '127.5.5.5',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.9',
      '192.168.0.7',
      '::1',
      'fc00::1',
      'fd12:3456::7',
      'fe80::2',
      'router.local',
      'box.localhost'
    ]) {
      expect(isPrivateHost(h)).toBe(true)
    }
  })
  it('blocks IPv4 written inside IPv6 and CGNAT', () => {
    // `::ffff:a.b.c.d` routes to the embedded v4 address — the URL parser
    // keeps the dotted tail, so the old hextet-only check waved it through.
    expect(isPrivateHost('::ffff:127.0.0.1')).toBe(true)
    expect(isPrivateHost('[::ffff:169.254.169.254]')).toBe(true)
    expect(isPrivateHost('::192.168.1.9')).toBe(true)
    expect(isPrivateHost('0:0:0:0:0:ffff:10.0.0.1')).toBe(true)
    // The URL parser serializes mapped addresses in HEX: that is the form
    // that actually reaches this check from `new URL(…).hostname`.
    expect(isPrivateHost('::ffff:7f00:1')).toBe(true)
    expect(isPrivateHost('::ffff:a9fe:a9fe')).toBe(true) // ::ffff:169.254.169.254
    expect(isPrivateHost('::ffff:808:808')).toBe(false) // ::ffff:8.8.8.8
    // CGNAT (100.64.0.0/10) is carrier-internal, never a public website.
    expect(isPrivateHost('100.64.0.1')).toBe(true)
    expect(isPrivateHost('100.127.255.9')).toBe(true)
  })
  it('leaves public space open', () => {
    for (const h of [
      '8.8.8.8',
      'example.com',
      'www.yna.co.kr',
      '172.15.0.1',
      '172.32.0.1',
      '100.63.0.1',
      '100.128.0.1',
      '::ffff:8.8.8.8'
    ]) {
      expect(isPrivateHost(h)).toBe(false)
    }
  })
})

describe('externalTargetError', () => {
  it('allows public https targets', () => {
    expect(externalTargetError('https://www.yna.co.kr/rss/news.xml')).toBeNull()
    expect(externalTargetError('  https://api.open-meteo.com/v1/forecast?lat=1&lon=2  ')).toBeNull()
  })
  it('allows plain http on this machine only', () => {
    expect(externalTargetError('http://127.0.0.1:8790/feed')).toBeNull()
    expect(externalTargetError('http://localhost:5173/x')).toBeNull()
    expect(externalTargetError('http://104.16.0.1/x')).toContain('use https')
  })
  it('blocks the SSRF ladder', () => {
    expect(externalTargetError('http://169.254.169.254/latest/meta-data/')).toContain('localhost')
    expect(externalTargetError('https://169.254.169.254/')).toContain('private')
    expect(externalTargetError('https://10.0.0.5/admin')).toContain('private')
    expect(externalTargetError('https://metadata.google.internal/')).toContain('private')
    expect(externalTargetError('https://[fd12::5]/')).toContain('private')
  })
  it('rejects non-http schemes, junk and embedded credentials', () => {
    expect(externalTargetError('file:///etc/passwd')).toContain('http(s)')
    expect(externalTargetError('not a url')).toContain('not a valid')
    expect(externalTargetError('https://user:pass@api.example.com/x')).toContain('credentials')
  })
})

describe('classifyHost', () => {
  it('separates the LAN ranges from the metadata and carrier ones', () => {
    // One boolean would let a policy that wants LAN ranges also take the
    // cloud-metadata relay hop, which is the whole SSRF ladder.
    expect(classifyHost('10.1.2.3')).toBe('rfc1918')
    expect(classifyHost('172.20.0.4')).toBe('rfc1918')
    expect(classifyHost('192.168.0.7')).toBe('rfc1918')
    expect(classifyHost('[fd12:3456::7]')).toBe('rfc1918')
    expect(classifyHost('169.254.169.254')).toBe('link-local')
    expect(classifyHost('[fe80::2ab]')).toBe('link-local')
    expect(classifyHost('100.64.0.1')).toBe('cgnat')
    expect(classifyHost('0.0.0.0')).toBe('unspecified')
    expect(classifyHost('metadata.google.internal')).toBe('internal')
    expect(classifyHost('printer.local')).toBe('local')
    expect(classifyHost('dev.localhost')).toBe('loopback')
    expect(classifyHost('::ffff:a9fe:a9fe')).toBe('link-local')
    expect(classifyHost('::ffff:7f00:1')).toBe('loopback')
    expect(classifyHost('api.example.com')).toBe('public')
    expect(classifyHost('8.8.8.8')).toBe('public')
  })
  it('keeps the split predicates and the old union in step', () => {
    expect(isRfc1918Host('192.168.1.20')).toBe(true)
    expect(isRfc1918Host('169.254.169.254')).toBe(false)
    expect(isLinkLocalHost('169.254.169.254')).toBe(true)
    expect(isLinkLocalHost('192.168.1.20')).toBe(false)
    expect(isCgnatHost('100.64.0.1')).toBe(true)
    expect(isCgnatHost('100.63.0.1')).toBe(false)
    expect(isInternalHost('svc.internal')).toBe(true)
    expect(isInternalHost('svc.example.com')).toBe(false)
    expect(isLocalNameHost('nas.local')).toBe(true)
    expect(isLocalNameHost('nas.example.com')).toBe(false)
    // Every non-public class is private — the fence the relay's Host gate and
    // the feed guard still lean on.
    for (const h of ['10.0.0.1', '169.254.1.1', '100.64.0.1', '0.0.0.0', 'a.internal', 'a.local']) {
      expect(isPrivateHost(h), h).toBe(true)
    }
    expect(isPrivateHost('8.8.8.8')).toBe(false)
  })
})

describe('assertPublicTarget (remote definitions, [api] external)', () => {
  const url = (raw: string): URL => new URL(raw)
  it('takes a public https host', () => {
    expect(assertPublicTarget(url('https://api.example.com/v1'))).toBeNull()
    expect(assertPublicTarget(url('https://8.8.8.8/x'))).toBeNull()
  })
  it('refuses the SSRF ladder and every local address', () => {
    for (const raw of [
      'https://169.254.169.254/latest/meta-data/',
      'https://[fe80::1]/x',
      'https://metadata.google.internal/',
      'https://10.0.0.5/admin',
      'https://[fd12::5]/',
      'https://nas.local/x',
      'https://localhost:8790/x',
      'https://127.0.0.1:8790/x',
      'https://0.0.0.0/x',
      'https://100.64.0.1/x'
    ]) {
      expect(assertPublicTarget(url(raw)), raw).toContain('private')
    }
  })
  it('refuses plain http, other schemes and credentials', () => {
    expect(assertPublicTarget(url('http://api.example.com/x'))).toContain('use https')
    expect(assertPublicTarget(url('file:///etc/passwd'))).toContain('http(s)')
    expect(assertPublicTarget(url('https://u:p@api.example.com/x'))).toContain('credentials')
  })
})

describe('assertBackendTarget ([api] base_url)', () => {
  const url = (raw: string): URL => new URL(raw)
  it('allows the backends this app actually runs against', () => {
    for (const raw of [
      'https://api.example.com',
      'http://127.0.0.1:8787',
      'http://localhost:3000',
      'http://[::1]:8080',
      'http://dev.localhost:1234',
      'http://192.168.1.20:8000',
      'http://10.1.2.3:11434',
      'http://172.16.0.9:3000',
      'http://[fd12::5]:8080',
      'http://nas.local:8080'
    ]) {
      expect(assertBackendTarget(url(raw)), raw).toBeNull()
    }
  })
  it('refuses what a backend never is', () => {
    expect(assertBackendTarget(url('http://169.254.169.254/'))).toContain('link-local')
    expect(assertBackendTarget(url('https://[fe80::1]/x'))).toContain('link-local')
    expect(assertBackendTarget(url('https://svc.internal/x'))).toContain('internal')
    expect(assertBackendTarget(url('https://metadata.google.internal/'))).toContain('internal')
    expect(assertBackendTarget(url('http://0.0.0.0:9/'))).toContain('0.0.0.0/8')
    expect(assertBackendTarget(url('http://100.64.0.1/'))).toContain('carrier')
    expect(assertBackendTarget(url('http://u:p@box.local/'))).toContain('credentials')
    expect(assertBackendTarget(url('ftp://host/x'))).toContain('http(s)')
  })
})

describe('remoteTargetError (public policy + the loopback-http carve-out)', () => {
  const url = (raw: string): URL => new URL(raw)
  it('lets a locally-served definition file through', () => {
    expect(remoteTargetError(url('http://127.0.0.1:8790/app.domino'))).toBeNull()
    expect(remoteTargetError(url('http://localhost:5173/x.domino'))).toBeNull()
    expect(remoteTargetError(url('https://feeds.example.com/rss'))).toBeNull()
  })
  it('still refuses strangers over http, and the metadata range over https', () => {
    expect(remoteTargetError(url('http://api.stranger.example/feed'))).toContain('use https')
    expect(remoteTargetError(url('https://169.254.169.254/'))).toContain('link-local')
    expect(remoteTargetError(url('http://169.254.169.254/'))).not.toBeNull()
    expect(remoteTargetError(url('https://u@host.example/x'))).toContain('credentials')
  })
})

describe('logSafeHost (device-log host masking)', () => {
  it('collapses every private range and local name to lan-host', () => {
    expect(logSafeHost('10.1.2.3:11434')).toBe('lan-host')
    expect(logSafeHost('172.16.0.9')).toBe('lan-host')
    expect(logSafeHost('172.31.255.255')).toBe('lan-host')
    expect(logSafeHost('192.168.1.5:8080')).toBe('lan-host')
    expect(logSafeHost('127.0.0.1:4317')).toBe('lan-host')
    expect(logSafeHost('[::1]:8080')).toBe('lan-host')
    expect(logSafeHost('ollama.local')).toBe('lan-host')
    expect(logSafeHost('nas.internal')).toBe('lan-host')
    expect(logSafeHost('169.254.169.254')).toBe('lan-host')
    expect(logSafeHost('100.64.0.1')).toBe('lan-host')
  })
  it('drops the port and keeps a public provider host whole', () => {
    expect(logSafeHost('api.openai.com:443')).toBe('api.openai.com')
    expect(logSafeHost('generativelanguage.googleapis.com')).toBe(
      'generativelanguage.googleapis.com'
    )
    expect(logSafeHost('172.15.0.1')).toBe('172.15.0.1') // outside the RFC1918 band
    expect(logSafeHost('172.32.0.1')).toBe('172.32.0.1')
  })
})
