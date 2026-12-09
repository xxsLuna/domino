# ADR: Capgo for Domino's Android live updates

- Status: Proposed
- Date: 2026-12-05
- Scope: update strategy for the Android shell; Electron and web keep their existing paths
- Related code: `src/shell-electron/updater.ts`, `src/renderer/src/screens/UpdateBanner.tsx`,
  `.github/workflows/build.yml`, `capacitor.config.json`

## 1. Context

Domino ships as three shells around one renderer bundle:

- **Electron desktop** — self-update from GitHub Releases
  (`src/shell-electron/updater.ts`): check on launch, download the platform
  installer, verify the sha256 GitHub publishes for the asset, swap in
  (macOS zip → `.app` swap; Windows → silent NSIS; Linux → AppImage replace
  or `pkexec dpkg`). Deliberately not electron-updater: its macOS path goes
  through Squirrel.Mac, which refuses these unsigned builds.
- **Web** — static hosting of `dist-web`. A redeploy _is_ the update.
- **Android (Capacitor 8.5.x, appId `ui.domino.runtime`, minSdk 24,
  targetSdk 36)** — today: no in-app update mechanism. `UpdateBanner.tsx`'s
  mobile source polls GitHub's latest release, and "install" hands the
  `-android.apk` download URL to the browser sheet; the user installs the
  APK by hand. `build.yml` signs the APK with the release key, verifies it
  with `apksigner`, and uploads `domino-ui-<version>-android.apk`.

Measured facts that frame the decision:

- Releases come fast: v0.4.0 (2026-10-20) through v0.5.2 (2026-12-04) is
  six releases in about six weeks, most of them renderer-level changes.
  On a phone each one currently means a full APK re-download and a manual
  install prompt — the measured v0.5.2 Android asset is 5,310,285 bytes,
  the desktop siblings 137–178 MB. (This ADR's brief cites a full-size
  30.3 MB asset in the channel; the exact figure changes nothing — the unit
  of Android delivery today is the whole APK, and 0.5.3's
  update-configured flavor only grows what the APK carries.)
- The shipped web layer is small enough to delta: `dist-web` is 78 files,
  6.7 MB on disk, ~1.9 MB zipped. A bundle update is an order of magnitude
  cheaper than the APK it accompanies — and invisible beside the desktop
  installers.
- The phone shell is not thin: `DominoStream`, `DominoDocumentPlugin`,
  `MainActivity` intent filters, the FileProvider, and Keystore-backed
  storage all live in the APK, and native changes must still ship as APKs.
  Recent history splits cleanly: 48f3704 (phone labels) and 1861389
  (keystroke updates) were 100 % web-layer; PR #20 (export step split)
  needs both a web layer and a shell change — exactly the split an OTA
  layer and an APK layer, run together, are built for.
- Distribution is direct: GitHub Releases, sideloaded installs, no Play
  listing. No store review to dodge — and no store doing background
  updates for us either.

## 2. Decision

Adopt **Capgo** (`@capgo/capacitor-updater`, MPL-2.0, plus the open-source
`@capgo/cli`) as the Android web-layer OTA mechanism, and only for the web
layer:

- The plugin's 8.x line (matching this repo's Capacitor 8.5.3; current
  release 8.54.2) ships with the app, so the APK gains an update channel
  with no native changes beyond plugin registration.
- Start on **Capgo Cloud** for first-release simplicity (the
  `public/config.zip` auto-configuration flavor is exactly the "update is
  preconfigured" boot state 0.5.3 needs), keeping `updateUrl` / `statsUrl`
  / `channelUrl` as configuration, not constants, so moving to the
  **self-hosted open-source Capgo server (BYOE)** later is a config change,
  not a rewrite; downloads and uploads ride HTTPS either way.
- The existing full-APK banner stays: Capgo covers bundle deltas; anything
  that touches the shell ships as an APK through the banner users already
  know, and the plugin's breaking-update event is what raises that banner
  when a delta can no longer ride the user's APK.
- Electron keeps `updater.ts` unchanged. Web keeps redeploy-as-update.

## 3. Why Capgo

- **Right scope, already built.** Bundle download, atomic swap,
  `notifyAppReady` handshake with auto-rollback on timeout, channels,
  staged rollout (`setMultiDelay`, per-channel percentages), stats, and a
  built-in-bundle fallback are the whole OTA problem space, implemented,
  tested on real fleets, and released 240 times (current release November
  2026). A hand-rolled equivalent is this repo re-deriving all of that,
  badly, in a shell language.
- **No lock-in for a repo this size.** Plugin MPL-2.0, open-source CLI,
  self-hostable server: point the three URLs at your own server and the
  cloud disappears.
- **Distribution fit.** Direct-APK distribution means we own update policy
  entirely; Capgo's channels and staged rollouts give the fleet control a
  store would otherwise provide, with no Play account or review delays.
- **Fits the banner architecture.** `UpdateBanner.tsx` already models
  `desktop` vs `mobile` update sources; Capgo adds a third source (silent
  bundle swap) beside the existing "new APK available" one.

## 4. Alternatives considered

1. **Status quo (manual APK reinstall only)** — rejected. It taxes every
   user for every text fix: full re-download, install-from-unknown-sources
   prompt, app interruption. Six releases in six weeks says the fix rate is
   the wrong thing to make expensive — PR #20-class hotfixes should not
   need an APK reinstall on the user's side.
2. **Hand-rolled delta updater (fetch zip, swap `dist-web`, reload)** —
   rejected. It looks cheap next to "adopt a platform" but is not: version
   pairing, download/swap atomicity, crash-loop rollback, staged rollout,
   and telemetry all show up as soon as a second user installs it. We would
   be rebuilding the plugin's job description with none of its field time.
3. **@capawesome/capacitor-app-update (or Capacitor Community App Update)**
   — complementary, not an alternative: it drives Play's in-app update API
   or an APK install prompt for _full_ updates. It has no bundle-delta
   story, and its Play path is moot for sideloaded distribution. The
   plugin's flexible-update events are a future nicety for the full-APK leg.
4. **Play Store track** — deferred. Direct APK distribution is a product
   choice (BYOK desktop-parity app, sideload culture, no listing yet), and
   a listing adds account, review, and rollout-latency overhead. If one
   comes later, JS bundle updates remain allowed under Play policy.
5. **Ionic App Flow / Enterprise updater** — rejected. Commercial,
   subscription-gated, tighter Ionic-platform coupling for the same
   capability set Capgo provides openly — what a hobby-distributed,
   MIT-style repo should sit on is the community lineage, not the
   subscription.
6. **Move Electron onto Capgo's sibling Electron client too** — rejected
   today. `updater.ts` already delivers verified, per-platform self-update
   with relaunch on all three OSes; replacing working installer swap logic
   with a new backend buys nothing until macOS signing/notarization (and
   with it electron-updater) becomes a goal in its own right.
7. **Drop the APK shell for a browser-served WebView (TWA/PWA style)** —
   rejected. The shell exists for its native surface (Keystore,
   FileProvider-sharing export, native streaming, intent hand-off) and
   offline file opening; a network-served shell loses sideload-and-go
   offline, and a TWA cannot swap its own web layer either.

## 5. Rollout — phased plan

**Phase 0 — ship the configured flavor dormant (what 0.5.3 must contain).**
Nothing is uploaded yet: the APK boots on its builtin bundle and stays untouched.

- `npm i @capgo/capacitor-updater@^8.54` (8.x line, matching Capacitor 8).
- `capacitor.config.json`: add a `CapacitorUpdater` block with
  `updateUrl`/`statsUrl`/`channelUrl`, `autoUpdate: true`,
  `manualUpdate: false`, `appReadyTimeout` ≈ 20 s, and the default channel;
  URLs read from one place so the BYOE swap is one commit.
- Ship `public/config.zip` (the Capgo CLI's generated auto-configuration:
  app id + update-server coordinates) so the first boot after install is
  already enrolled — the update is preconfigured from that first release.
- Boot hook: call `notifyAppReady()` once the renderer finishes its first
  paint (same seam that reports `[domino-stream]` fallback lines today);
  every delta's health is decided by that handshake.
- Verification on the S23 (`R3CW40M1NM`): fresh install reports its builtin
  bundle version equal to `versionName`; airplane mode boots the app
  normally.

**Phase 1 — first delta and the rules.**

- CI: add a `capgo bundle upload` step to `build.yml`'s release flow for
  Android-only releases; the API key lives in repo secrets, never in the APK.
- Version pairing: bundle versions carry the APK they were cut against
  (`0.5.3` APK → bundles `0.5.300…`), and every upload declares a minimum
  APK; the breaking-update event raises the existing APK banner when the
  delta can no longer ride.
- Rollout policy: publish to channel `beta` (owner devices), then a staged
  percentage bump on `latest`; stats + `updateFail` listener are the only
  monitoring a fleet this size needs.
- Verification on the S23: the ~1.9 MB delta downloads with progress
  events, applies on reload, stats report success; a bundle that throws
  before `notifyAppReady` rolls back to the last good one on next start,
  and `reset()` returns to the APK's builtin bundle.

**Phase 2 — operate.**

- Make "text fix, no APK" an ordinary release type (bundle-only release
  notes; the release list keeps carrying APKs for fresh installs), with
  periodic stats review and stale-bundle cleanup via `list` / `delete`.

**Phase 3 — only if the fleet demands.** BYOE: stand up the open-source
Capgo server, point the three URLs at it, retire the cloud account —
nothing else changes. Optional: flexible-update events wired into the APK
banner; an in-app "check for updates" for the bundle channel.

## 6. Cost

- Plugin MPL-2.0, CLI open source, self-hosted server open source — no
  license fee either way; BYOE adds one service to run and TLS for it.
- Capgo Cloud: paid plans start around USD 14/month at fleet sizes like
  ours — a coffee subscription for staged rollouts, a dashboard, and zero
  ops. Recommendation: cloud first; BYOE when device count or a policy
  moment justifies it, via the config seam.
- Engineering: half a day for Phase 0 (dependency, config, `config.zip`,
  `notifyAppReady`, CI no-op); Phase 1 is a CI step plus the pairing rule;
  ongoing, one release-checklist line (and BYOE server upkeep, if used).
- Device-side: ~1.9 MB per delta, one HTTPS check per update interval, two
  bundles on disk, and the APK's builtin bundle as a permanent floor.

## 7. Risks and mitigations

- **Web/native drift** (a bundle assumes a plugin method this APK lacks):
  minimum-APK declaration at upload time plus the plugin's breaking-update
  event → the existing APK banner, never a silent white screen.
- **A bad bundle bricks boot**: nothing executes until the bundle loads, so
  the `notifyAppReady` handshake plus `appReadyTimeout` rollback is
  mandatory, and `reset()` to the builtin bundle is the documented last
  resort.
- **Code-push trust**: whoever can upload can run code on every phone.
  Uploads happen only from CI behind a repo secret over HTTPS; the
  self-hosted path requires the same, with its own auth on the upload API.
- **Update-server outage**: an update check that fails logs and moves on;
  the app always runs on its last bundle (or the builtin one). Offline
  behavior is a Phase 0 acceptance item.
- **Rollout stuck at partial**: channels are device-side (`setChannel`), so
  an owner device can always take a bundle before the fleet; a percentage
  rollback is a dashboard call and needs no new shipment.
- **Disk creep**: bundles are ~2 MB and the plugin keeps the current and
  the incoming one; `list`/`delete` cover hygiene.
- **Future Play policy**: JS bundle updates are the exact case store
  policies already allow; only _native_ content pushed OTA would break
  them, and this plan never does that.

## 8. Consequences

- The 0.5.3 Android release ships the update-configured flavor: the 8.x
  updater plugin, the `CapacitorUpdater` config block, `public/config.zip`,
  the `notifyAppReady` boot hook, and the (initially dormant) CI upload
  step — from then on, a web-layer fix is a bundle upload, not an APK walk.
- Release discipline sharpens in the good direction: `versionCode`
  (already `major*10000 + minor*100 + patch` in `android/app/build.gradle`)
  bumps only when the shell changes, and every release says which legs it
  has — APK, bundle, or both.
- The update surface becomes three coherent answers: web = redeploy,
  desktop = `updater.ts` installers, Android = Capgo deltas under the
  existing APK banner — and each keeps working when the others are down.
- Accepted cost: one more runtime dependency on the phone, one endpoint to
  trust, and a bundle↔APK pairing table releases must maintain. For a
  project that ships renderer fixes weekly and already loses phone users
  to reinstall friction, that is the cheap half of the trade.
