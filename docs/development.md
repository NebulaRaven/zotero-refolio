# Development

## Build

Requires Node.js 24 or later, pnpm, and a Git checkout of the repository. The XPI takes only files tracked by Git from `addon/`, so add new ones with `git add` before building.

```sh
pnpm install --frozen-lockfile
pnpm run build
```

The XPI, update manifest, checksums, and runtime bundle are written to `dist/`.

## Test

```sh
pnpm run typecheck
pnpm test
pnpm run check
```

These commands check types, run tests, and validate the bundled source without installing a plugin.

On Windows, `scripts/test-in-zotero.cmd` starts native tests in a separate Zotero profile and empty library. New test profiles disable automatic Word and LibreOffice plugin installation before Zotero starts. The launcher also assigns a private temporary directory to each process. Results are saved in the test directory recorded by `native-test-location.json`. To update an open test instance, run:

```sh
node scripts/native-smoke.mts --update
```

To test Zotero 10 and 11 side by side, pass a different empty directory to each run. Each directory keeps its own profile, library, runner location, screenshots, and native-report.json. Use the same directory for subsequent updates. Replace the executable paths with the installed locations.

```sh
node scripts/native-smoke.mts --test-dir work/native10 --zotero "C:/Zotero10/zotero.exe"
node scripts/native-smoke.mts --test-dir work/native11 --zotero "C:/Zotero11/zotero.exe"
node scripts/native-smoke.mts --test-dir work/native11 --update
```

## Translations

Interface strings use Zotero's Fluent system. Edit `addon/locale/<locale>/stylepersonal-addon.ftl` and call `getString()` from `src/upstream/utils/locale.ts`. Use variables for dynamic values and keep message keys and variables in sync across all locales.

Refolio follows Zotero's interface language and falls back to `en-US`.

Run the tests after changing translations; they check Fluent syntax, message coverage, interpolation variables, and fallback behavior.

For release preparation and community catalog registration, see [Releasing](releasing.md).
