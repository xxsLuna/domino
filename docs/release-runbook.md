# Release Runbook

One publish path. Nothing else publishes.

## What the pipeline does

A push to `main` that carries a **new** `package.json` version runs the
`release` job in `.github/workflows/build.yml`: it collects the built
installers and runs `gh release create v<version> … --draft … --generate-notes`.
The result is a **draft** release with the installers attached. A version that
already has a release is left untouched — bump the version to ship a new one,
so a tag always matches the commit its files came from.

A draft release is invisible to the auto-updater and does not take "Latest"
until published: nothing reaches users until someone publishes it. GitHub does
not even create the git tag while the release is a draft — the tag appears the
moment the release is published (verified live: `git/refs/tags/<tag>` is 404
while a draft exists, and the draft's own URL carries an `untagged-…` slug).

## Publishing — the only publish path

Once the release-candidate checklist below is complete **and** the owner has
approved, publish as one deliberate step:

```sh
gh release edit v<version> --draft=false
```

(or "Publish release" in the GitHub UI.) **No other path**: no script, no
manual `gh release create` — the pipeline's draft is the release candidate.

게시는 `gh release edit --draft=false`를 명시한 **한 경로로만** 한다. 초안 본문 편집(`--notes-file`)은 게시가 아니다. 게시 직전·직후 `isDraft`를 확인하고 **실행자·시각**을 기록한다.

초안 본문은 **릴리스 생성 전에** 확정하는 편을 권장한다(게시 창 구간의 편집 최소화).

## Release-candidate checklist (on the draft's own artifacts)

- [ ] the signed release APK installs on a device
- [ ] the API key is re-entered after that install
- [ ] a real turn completes
- [ ] `adb logcat` is token-free — including the WebView console
- [ ] instrumented 워크플로 성공(또는 수동 AVD XML 근거): a manual run against the
      release tag (`gh workflow run android-instrumented.yml --ref v<version>`)
      is green, or a manual AVD run's test-results XML is kept as the evidence
      (the workflow has no push/tag trigger, so the run is started by hand)

Desktop (the store keeps API keys in the OS keyring, so this is checked on the
machine, not in CI):

- [ ] the key saved by the **previous** desktop build still decrypts after the
      update, and one real turn completes with it — the ciphertext format is
      unchanged, so a failure here means a migration bug, not a re-save
- [ ] re-saving the key rotates the stored bytes and survives a restart; no
      `secure-store.corrupt-*` file appears
- [ ] with `DOMINO_NO_KEYRING=1`, Settings warns the key is kept for this run
      only, and quitting loses it while nothing on disk is rewritten as plaintext
- [ ] with the OS keyring locked (`security lock-keychain` on macOS, or a locked
      session), a restart shows the locked line, stores nothing, and reads
      everything again after the unlock — no data is lost either way

## Operating rules

- A version-bump PR is not merged without the director's approval.
- Nothing is published before the release-candidate checklist is complete.
- **Do not bump Electron to 46 before electron/electron#55760 is fixed.**
  46 removes the synchronous `safeStorage` API, and on KDE the async provider
  still reads a different wallet entry than a sync-based build wrote: the one
  sync call in `main.ts` (marked in place) is what rescues those installs'
  stored keys. When the issue is fixed, delete that fallback block with the
  bump; the store keeps the pre-async backup file (`secure-store.pre-async.json`)
  until a run proves the replacement reads.
- The KDE migration path has unit-mock coverage only (no KDE/kwallet6 CI
  machine): the real-device check belongs on the release-candidate checklist
  below whenever a Linux desktop build ships.

## Why a draft can't reach users (evidence)

The updater is not electron-updater: `src/shell-electron/updater.ts` asks
GitHub exactly one question on launch —
`GET https://api.github.com/repos/xxsLuna/domino/releases/latest`
(`updater.ts:75`) — and downloads the asset from that one release object
(`pickAsset`, `updater.ts:45`). Per the GitHub REST docs for that endpoint,
"The latest release is the most recent non-prerelease, non-draft release,
sorted by the created_at attribute"
([docs](https://docs.github.com/en/rest/releases/releases#get-the-latest-release));
the create-release docs likewise state "Drafts and prereleases cannot be set as
latest." A draft therefore never appears as an update. Belt and braces:
`updater.ts:88` drops a `draft`/`prerelease` response outright
(`if (release.draft || release.prerelease) return null`).
