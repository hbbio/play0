# Play0

Play0 is a TypeScript driver for testing local web apps in Chrome or Chromium
from Bun on macOS and Linux. It starts an installed browser with a disposable
profile and talks to it over a private DevTools pipe. It provides a lightweight,
Playwright-inspired subset of browser automation APIs with no runtime package
dependencies. Windows is not supported.

## Run your first test

Install Bun 1.4.5 or newer and Chrome or Chromium on macOS or Linux. Play0 looks
for `chromium`, `google-chrome` or `chromium-browser` on `PATH`. On macOS it
checks the standard application paths first. Set `PLAY0_CHROMIUM` to a browser
executable path or command name on `PATH` to use a different installation.

Install Play0 from npm as a development dependency in your Bun project.

```sh
bun add --dev play0
```

Save this as `save.test.ts` and run `bun test ./save.test.ts`.
The test supplies its own HTML, so you can run it without a web server.

```ts
import { test } from "bun:test";
import { chromium, expect } from "play0";

test("saving updates the button", async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.setContent(`<button onclick="this.textContent = 'Saved'">Save</button>`);

    const button = page.getByRole("button");
    await expect(button).toHaveText("Save");
    await button.click();
    await expect(button).toHaveText("Saved");
  } finally {
    await browser.close();
  }
}, 15_000);
```

The browser runs headless by default. Use `chromium.launch({ headless: false })`
to watch the test. The `executablePath` launch option takes precedence over
`PLAY0_CHROMIUM`.

## Using Play0

Play0 is distributed as TypeScript source. To try a local version from a
sibling checkout named `play0`, run `bun add --dev ../play0`.

If you type-check your project, install Bun's types with `bun add --dev @types/bun`.
In `tsconfig.json`, include `"DOM"` and `"DOM.Iterable"` in `compilerOptions.lib`
and `"bun"` in `compilerOptions.types`.

The [entry point](src/index.ts) exports `LaunchOptions`, `BrowserContextOptions`, `Page`,
`Locator`, `LoadState`, `Request`, `Response`, `Route` and `RouteResponse`.

### Share a browser, isolate each test

`browser.newPage()` creates a fresh context that closes with its last tab.
For a suite, launch one browser and create a context per test with
`browser.newContext()`. Pages in a context share cookies, origin storage and
context routes. Close explicit contexts in `finally` and close the browser
when the suite finishes.

To test an app without service workers, pass `{ serviceWorkers: "block" }`
when creating the context. Play0 bypasses workers for page requests and makes
`navigator.serviceWorker.register()` reject with `NotAllowedError` in the page.

This example uses an already launched `browser`. It serves a local fixture
directly from a route.

```ts
const context = await browser.newContext({ baseURL: "http://localhost/" });
try {
  await context.route("**/api/status", (route) => route.fulfill({ json: { ready: true } }));
  const page = await context.newPage();
  const response = await page.goto("/api/status");
  expect(await response?.json()).toEqual({ ready: true });
} finally {
  await context.close();
}
```

### Local requests and routes

Play0 configures a proxy to reject external browser requests. Run your app on
`localhost`, `127.0.0.1` or `[::1]`, or fulfill its requests with routes. For
cross-origin fixtures, send the CORS headers your app expects.

- String patterns match the full URL. A single `*` stays within a path segment
  and `**` can cross slashes. Query punctuation is literal. Routes also accept
  a regular expression or a predicate that receives a `URL`.
- Page routes take priority over context routes. The most recent matching
  handler runs first. Use `route.fallback()` to try the next handler and
  `{ times: 1 }` as the third argument to `route()` for a one-shot rule.
- Finish each request with `route.fulfill()`, `route.continue()` or
  `route.abort()`. Calling `await route.fetch()` sends the request through
  Chromium once and pauses the response. You can inspect it, pass it through,
  replace it with `route.fulfill({ response, json: replacement })`, or
  drop it with `route.abort()`. The server may already have processed a write.
- `page.request.get()` fetches from the current page's origin.
  `context.request.get()` needs an open page on the requested origin.

### Locators and assertions

Use `getByRole`, `getByLabel`, `getByText`, `getByTestId` or `locator(css)`.
Locators resolve again on each action, so a button can be replaced during a
render. A normal `click()` waits for a single visible, enabled, stable target
that can receive the click. For forms, use `fill()`, `press()`, `check()` and
`selectOption()`.

Text queries normalize whitespace and match substrings without regard to case.
Pass `{ exact: true }` for a case-sensitive full match. Role lookup implements
a subset of HTML and ARIA semantics. Locators search the main document and
do not enter iframes or shadow roots.

Await locator and page assertions, such as `await expect(page).toHaveTitle(/Inbox/)`.
Use `expect.poll(fn)` for other values or `retry(async () => { ... })` to
repeat a group of assertions. Keep actions that change state outside retries.
Most page and locator waits default to five seconds and throw `BrowserTimeout`
on expiry. Override a wait with `{ timeout: ms }` or call `setDefaultTimeout(ms)`
on a page or context.

### Navigation and events

`goto()` returns the main response, or `null` for a same-document change.
For a redirect, you can inspect the intermediate status and headers with
`waitForResponse()`. Calling `body()`, `text()` or `json()` on that intermediate
response throws because Chromium reuses the request ID for the next hop.

Choose a `waitUntil` value based on what the next step needs.

| Value | When navigation resolves |
| --- | --- |
| `"commit"` | Chromium has committed the new main-frame URL. |
| `"domcontentloaded"` | Deferred scripts have run and DOMContentLoaded has finished. |
| `"load"` (default) | The document's ready state is complete. |
| `"networkidle"` | The document is complete and no tracked requests remain. |

Chromium can request the document again if you change the URL fragment while
the page is still loading. If you used `waitUntil: "commit"`, call
`await page.waitForLoadState()` before navigating to a fragment in that document.

Start `waitForRequest()`, `waitForResponse()` or `waitForEvent()` before the
triggering action. `page.on()` returns an unsubscribe function. A dialog
listener must accept or dismiss the dialog.

### Browser state and files

- `page.evaluate(fn, arg)` runs in Chromium. The function cannot access
  variables in Bun's scope. Pass a JSON-serializable value or a handle from
  the same page. Call `await handle.dispose()` when finished.
- Call `await page.clock.install()` and `await page.clock.pause()` to freeze app
  timers. `runFor(ms)` executes due timers in order. `fastForward(ms)` fires
  each due timer at most once. Rendering and driver deadlines use real time.
- `page.screenshot()` returns a buffer and accepts a `path`. Use
  `await download.saveAs(path)` before closing the browser, which deletes
  the temporary profile and downloads.

## Development

With Bun and Chrome or Chromium installed, run `bun test` directly from a fresh
checkout. No package installation or build step is required. Browser tests bind
ephemeral loopback ports. Run `bun run test:unit` for the browser-free tests.

For type checking, install the pinned Bun type definitions. They are the only
direct development dependency.

```sh
bun install --frozen-lockfile --ignore-scripts
bun run check
```

`bun run check` runs Bun's built-in type checker and the tests. Use
`bun run typecheck` for the type checker alone. Biome is optional locally.
With `biome` on your `PATH`, use `bun run lint` to check the code or
`bun run format` to apply formatting and automatic fixes. CI enforces linting.

See `CONTRIBUTING.md` for source snapshots and release checks, and
[`SECURITY.md`](SECURITY.md) for reporting security issues.

## License

Copyright 2026 Henri Binsztok. Licensed under the
[Apache License, Version 2.0](LICENSE). See [NOTICE](NOTICE).
