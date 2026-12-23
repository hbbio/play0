# Working on Play0

Run `bun test` from a fresh checkout with Bun 1.4.5 or newer and Chrome or
Chromium installed. Run `bun run test:unit` without a browser, or select a
single file with `bun test test/http.test.ts`.

Run `bun install --frozen-lockfile --ignore-scripts` to install Bun's type
definitions. Then run `bun run typecheck` for Bun's built-in type checker or
`bun run check` for type checking and tests together.

Biome is optional locally. To match CI, put Biome 2.6.11 on your `PATH`.
Run `bun run lint` to check the code or `bun run format` to apply fixes.

## Testing on Linux

On Debian 13, install `chromium`, `chromium-sandbox` and `fonts-liberation`.
Run the checks as a regular user so Chromium can use its sandbox.

With Apple container on macOS, add `--init` to `container run` so the init
process reaps exited Chromium helpers. Extract a `git archive HEAD` snapshot
in the guest to keep the host's `node_modules` out of the test. Once Bun
and the browser are installed, the suite needs only the loopback
interface and can run with `--network none`.

## Changing the driver

- Keep public exports in `src/index.ts` and cross-module driver internals in
  `src/driver/internal.ts` so internal plumbing does not leak into exported
  class types. Consumers can use the TypeScript sources directly in Bun.
- Browser process and context ownership live in `src/driver/browser.ts`.
  The DevTools pipe and command deadlines live in `protocol.ts`. Page sessions
  connect protocol events to navigation, input and routing in `page.ts`.
- The selector function in `query.ts`, the clock in `clock.ts` and callbacks
  passed to page evaluation run inside Chromium. Keep those functions
  self-contained. Bun's coverage report cannot see lines executed there.
- Use local, deterministic fixtures. For HTTP tests, bind a server to
  `127.0.0.1` on port `0` and stop it in teardown. Register event waits before
  triggering an action. Prefer assertions on observable state over sleeps.
- Run `bun run check` and `git diff --check` before committing. Add a regression
  test when fixing behavior. GitHub Actions runs Biome, type checking and tests
  on Linux and macOS for pull requests.

## Updating a vendored copy

If an app keeps a source snapshot, commit the driver changes first. From
the app root, with a clean Play0 checkout next to it, copy the source and
notices from the same revision.

```sh
revision=$(git -C ../play0 rev-parse HEAD)
mkdir -p vendor/play0
git -C ../play0 archive "${revision}:src" | tar -xf - -C vendor/play0
git -C ../play0 archive "$revision" LICENSE NOTICE | tar -xf - -C vendor/play0
printf '%s\n' "$revision" > vendor/play0/REVISION
diff -ru ../play0/src/driver vendor/play0/driver
cmp ../play0/src/index.ts vendor/play0/index.ts
```

Review any removed or renamed files. Extracting an archive over an existing
directory leaves stale files in place. Run the app's tests with the new copy.

## Checking a release

1. Install from the frozen lockfile in a clean checkout. Run `bun run check`
   and the first test in the README with an installed browser. For the checkout
   test, import from `"./src/index"` instead of `"play0"`.
2. Run `npm pack --dry-run --ignore-scripts`. Check that the archive contains
   the TypeScript sources, package metadata, README, SECURITY.md, LICENSE and NOTICE.
3. To exercise the archive locally, run `npm pack --ignore-scripts` and
   install the resulting tarball as a development dependency in a fresh Bun
   project. Run the README test with the package import.
4. Run `npm publish --dry-run --ignore-scripts` to verify the version and public
   access setting without publishing.
