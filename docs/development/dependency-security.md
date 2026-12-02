# Dependency security notes

`pnpm audit` runs in CI as the advisory `audit` job. Findings fixed by upgrading are not listed here.

## Accepted advisories (explicitly ignored in `package.json` > `pnpm.auditConfig.ignoreGhsas`)

| Advisory            | Package                                                                                                                                                      | Why accepted                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Review when                                                                                                                                                                       |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GHSA-mrhx-c7xc-m3w5 | `zod` 3.25.76 (via `@expo/cli`)                                                                                                                              | `@expo/cli` requires zod `^3.25.76`; forcing zod 4 would break it. Memory-exhaustion on oversized input in a dev tool. Our own code uses zod 4.6.7 (patched).                                                                                                                                                                                                                                                                                                                    | `@expo/cli` moves to zod 4                                                                                                                                                        |
| GHSA-gcqx-w48m-w2h4 | `deepmerge` >=4.2.0 <=4.3.1 (via `expo > @expo/config`)                                                                                                      | No patched version exists (`Patched versions: <0.0.0`). Prototype poisoning in `mergeObject()` of a dev-time config parser on the Expo CLI/build path; the app bundle and our own code never call `deepmerge` with untrusted input.                                                                                                                                                                                                                                              | A patched `deepmerge` (>= 4.3.2) or an Expo release without the vulnerable range                                                                                                  |
| GHSA-fc5q-39xc-vjpf | `picomatch` <=4.0.7 (via `typescript-eslint > @typescript-eslint/typescript-estree > tinyglobby`, and `apps/gate > expo > @expo/cli > @expo/metro-file-map`) | No patched version exists on npm as of 18 Nov 2026 (`Patched versions: <0.0.0`; latest published is 4.0.7, still vulnerable). The fix is merged upstream (micromatch/picomatch#194) but unreleased. ReDoS via a single-branch repeated extglob pattern in a linter/bundler dev dependency; neither path takes attacker-controlled glob patterns at runtime. Decided by Afzal, 18 Nov 2026 (CI infra fix, PR #63), per Akanksha's review request for an explicit, dated decision. | A patched `picomatch` (check npm for a version after 4.0.7) **or** 2 Dec 2026, whichever comes first — re-run plain `pnpm audit` (no ignore) to confirm before removing the entry |

Remove an entry from `ignoreGhsas` as soon as it can be fixed. Do not add new ignores without a row here.

## Overrides for patched versions (`package.json` > `pnpm.overrides`)

Added when new advisories (published 27 Oct 2026) made `pnpm audit` fail. Each override applies only to the vulnerable range.

| Override                              | Fixes                                                                                                                                                                                                          | Comes from             |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| `node-forge@<1.4.4` to 1.4.4          | GHSA-86w9-cpqp-85rv (previously ignored), the 27 Oct advisories, and GHSA-6889-vf6x-f3g5, GHSA-w4xr-hqv8-ch44, GHSA-6cv4-p8m7-4r25, GHSA-j8rw-jp99-435v (fixed in 1.4.3), GHSA-w73w-hhm4-q25p (fixed in 1.4.4) | `expo > @expo/cli`     |
| `minimatch@>=7.0.0 <11.0.8` to 11.0.8 | GHSA-g3hv-75wg-m249 (major-version bump), GHSA-cf2h-pxjq-68xw, GHSA-c859-jr93-m5j4                                                                                                                             | `typescript-eslint`    |
| `glob@>=9.0.0 <14.0.6` to 14.0.6      | GHSA-3g3m-2fjr-6pw4 (major-version bump), GHSA-qxr8-q827-836c                                                                                                                                                  | `expo` config packages |

Remove an override once the parent package depends on a patched version on its own.

Added 2 Dec 2026 when new advisories made the advisory `audit` job fail (2 Dec 2026):

| Override                              | Fixes               | Comes from                                        |
| ------------------------------------- | ------------------- | ------------------------------------------------- |
| `ws@>=8.0.0 <8.23.0` to 8.23.0        | GHSA-37g9-w4hg-h9qr | `puppeteer-core` (Console report route)           |
| `ws@>=7.0.0 <7.5.14` to 7.5.14        | GHSA-37g9-w4hg-h9qr | `expo > @expo/cli > @react-native/dev-middleware` |
| `cross-spawn@>=7.0.0 <7.1.0` to 7.1.0 | GHSA-ghv9-86vm-4v8m | `eslint`                                          |
| `terser@>=5.0.0 <5.51.3` to 5.51.3    | GHSA-6jpm-p5cq-9q44 | `vitest > vite`                                   |

The `picomatch` ignore above was not re-checked here. Its 2 Dec 2026 review date is due: re-run plain `pnpm audit` without the ignore to see whether a patched version exists.
