# apps/gate: Android gate app (owner: Nikhil)

Expo (React Native) app with **expo-router** (entry: `expo-router/entry`, URL scheme
`parkosgate`). Screens under `app/` implement the flows in `docs/team/member-02-nikhil.md`
(GATE-01..12): entry token, exit/payment, pass lookup, zone counts, shift open/close, paper
paper backfill, overrides, device login/enrollment, printer settings, status.

## Dev-mode honesty (read before judging the app)

The app runs a labeled **DEV_FAKE** runtime until the sync client lands:

- `src/ui/port.tsx` (`PortProvider`) is the single wiring point: `FakeSync` (in-memory IC-02
  double), a local `SessionRegistry` (SYNC-03 open-sessions stand-in), the DEV seed config
  (`src/data/appConfig.ts`, labeled "DEV SEED" wherever shown), and the device id from
  `expo-secure-store` (`gate.deviceId`, load-or-create-once; writes fail closed until it
  resolves).
- Nothing fakes a sync: `lastSyncAt` stays `null`, so the never-synced login gate and the
  "never" row on the status screen are the true state (GATE-09/12).
- The login bypass and simulated-wrong-PIN controls render only when the build-time `__DEV__`
  flag is true **and** `EXPO_PUBLIC_GATE_DEV_CONTROLS` is exactly `"true"`; either flag missing
  or false hides them. Leave the opt-in unset in production/pilot builds. A typed PIN is
  verified **on the phone** against the synced IC-06 record (`src/auth/pinAuth.ts`, PBKDF2-
  HMAC-SHA256, OQ-74); the DEV seed carries no hashes, so it answers "no PIN set" and the dev
  bypass is the only way in. Only a real mismatch counts toward the 5-try lockout. Login
  actions remain blocked until the persisted lockout record is read and validated; SecureStore
  read, corruption, and write failures fail closed, with an explicit retry for recoverable
  store errors.
- Paper backfill (GATE-11) writes through `writeEvent`/`writeExit` with `source = PAPER_BACKFILL`,
  the paper time as `device_time` and the keying time as `recorded_at` (OQ-42, resolved). A paper
  exit is priced by the fare engine unless an amount is typed (a typed amount needs a reason),
  and it needs its entry on this phone. In this DEV runtime the events go to the in-memory
  `FakeSync`; nothing has been run on a phone or synced to a database.
- Zone counts and shift close are persisted through `writeEvent` (IC-01 now has the
  `ZONE_COUNT` and `SHIFT_CLOSE` payloads). In this DEV runtime they go to the in-memory
  `FakeSync`, not to a database.
- Test prints, behavior toggles, and the synthetic demo token are available only in development
  builds. A failed test print falls back to the token screen and never claims a real print
  (OQ-31).

## Layer map

| Layer                                | Where                                                                          |
| ------------------------------------ | ------------------------------------------------------------------------------ |
| Pure machines/rules (vitest-covered) | `src/domain/*`, `src/auth/*`                                                   |
| Data/IC boundary                     | `src/data/{appConfig,fakeSync,ic02,localSessions,writeEvent}.ts`               |
| Download-sync adapters (not wired)   | `src/data/{sqliteConfigStore,supabasePullTransport,configSync,syncedStaff}.ts` |
| Print bytes                          | `src/print/{escpos,printMachine,printer,qr}.ts`                                |
| Notifications                        | `src/notifications/*` (zone reminders, cleared at shift close)                 |
| Screen runtime                       | `src/ui/{port,ui,useSyncState,Scanner,TokenFullScreen,deriveBanners}.tsx`      |
| i18n (en/hi, parity-checked)         | `src/i18n/*` — default language Hindi                                          |
| Diagnostics/log (scrubbed)           | `src/lib/{buildMode,diag,log}.ts`                                              |

## Enrollment (GATE-09, IC-05)

`app/(auth)/enroll.tsx` scans (or takes a typed) one-time code, names the phone, and redeems the
code with the `enroll_device` Edge Function (`src/auth/enrollment.ts`, written against the contract
in PR #106). The email and password it returns once are saved in `expo-secure-store`
(`src/auth/deviceCredentials.ts`); they never reach the log or the screen. A phone that already
holds credentials, or whose stored record cannot be read, is not offered a second enrollment.
Needs `EXPO_PUBLIC_SUPABASE_URL` (https, or a local stack) and `EXPO_PUBLIC_SUPABASE_ANON_KEY`.
The server-assigned `device_id` is a UUID but not a v7, so it is kept as given and not run through
the local device-id check. **Not run against a real server**, and it only stores the identity: the
shell still runs on the demo data and starts no session or sync.

## Download sync (SYNC-03), not wired into the shell yet

`@pmp/sync-rules` defines the pull; the Gate side is `SqliteConfigStore` (the `ConfigStore` and
`ConfigReader`), `SupabasePullTransport` (PostgREST) and `syncGateConfig()`. The config counts as
**ready only after one `syncConfig()` call returned `SYNCED`**: that sets a persisted flag, and the
store answers "not yet synced" until it exists, so an interrupted first sync can never look ready
(OQ-78). A phone enrolled for another facility must call `bindToFacility()`, which clears the old
mirror. The hash and salt of a deactivated guard are not stored (OQ-80). Synced guards are all
`GUARD` until OQ-77 is decided. None of it has run against a real Supabase project.

## Commands (from the repo root, `pnpm --filter @pmp/gate <script>`)

| Script              | Purpose                                                                  |
| ------------------- | ------------------------------------------------------------------------ |
| `start` / `android` | Expo dev server (needs a device or emulator; not run in CI)              |
| `bundle:android`    | JS bundle export, verifies Metro can resolve everything (the router too) |
| `typecheck`, `test` | Run by root `pnpm check` (tests never import react-native/.tsx)          |

## Dependency choices (observable installs only)

- `expo-router` for navigation + deep links (`scheme: parkosgate`; enrollment QR opens
  `parkos-enroll:` payloads through the in-app scanner path, no OS link needed yet).
- `expo-notifications` for zone reminders (`SchedulableTriggerInputTypes.DATE` triggers;
  battery/storage of the reminder environment stays unclaimed — OQ-29 modules not approved).
- `expo-secure-store` for `gate.deviceId`, `gate.lockout` and `gate.language`; no MMKV.
- `@noble/hashes` (pure JS, audited) for the offline PIN check (OQ-74); `expo-haptics` as an
  addition to the visible confirm states, never a replacement (OQ-44, `src/ui/haptics.ts`);
  `expo-sqlite` for the outbox store (OQ-59; written, not yet wired into the shell);
  `expo-dev-client` so the app can be built as a development build (see below).
- `i18next` thin wrapper (`src/i18n/config.ts`) over the two JSON bundles (`src/i18n/*.json`)
  with the key-parity gate from `src/i18n/parity.ts`.
- `qrcode-generator` (pure JS, typed, no transitive deps) for the receipt QR matrix;
  `src/print/escpos.ts` emits the five `GS ( k` frames (model/module-size/EC/data/print).
- The real Bluetooth printer library waits for the printer-model decision (OQ-31); the screen
  and `fakePrinterTransport` keep the shape (`PrinterTransport.print(bytes)`), so the future
  driver is a drop-in.

## Not set up yet

- Real data layer: the SQLite outbox store and Supabase ingest transport exist but the shell
  still builds `FakeSync` (no `enroll_device` yet, so no phone can get a session; download sync
  is SYNC-03). A synced guard's role has no source in the database (OQ-77).
- A first EAS build: `eas.json` exists, but no Expo project is linked and no build has been run.
- Maestro trials (hardware wave), camera field trials, battery/storage modules (OQ-29),
  Bluetooth printing (OQ-31). Share code only via `packages/*`; do not fork vendor screens.

## Run on a real phone

The sheet asks for a development build, not Expo Go (native modules). Two ways; nobody on the
team has run either yet, so treat the exact steps as untested:

1. **Local, USB cable** (needs the Android SDK and USB debugging on the phone):
   `pnpm --filter @pmp/gate exec expo run:android --device`, then
   `EXPO_PUBLIC_GATE_DEV_CONTROLS=true pnpm --filter @pmp/gate start --dev-client` so the
   labelled dev bypass shows. Without that flag the login cannot be passed in this DEV runtime.
2. **EAS cloud build** (needs an Expo account; one-time `eas login` and `eas init` inside
   `apps/gate`, which writes the project id into `app.json`):
   `eas build --profile development --platform android`, install the APK, then
   `pnpm --filter @pmp/gate start --dev-client`.

Profiles in `eas.json`: `development` (dev client, dev controls on, internal APK), `preview`
(release APK for a phone check, **no** dev controls, so login needs real synced staff) and
`production` (app bundle). Time the PIN check on the phone before trusting it: the sheet's
target is under 300 ms for one verification (T-GATE-09-U2).
