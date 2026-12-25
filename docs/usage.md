# Using Play0

[First test and setup](../README.md#run-your-first-test) · [Public exports](../src/index.ts)

## Configure the browser

Play0 starts headless with a temporary profile and a private DevTools pipe.
To see the browser, use `chromium.launch({ headless: false })`. Always
`await browser.close()` to stop Chromium and remove the profile.

Play0 checks standard macOS app paths, then `chromium`, `google-chrome` and
`chromium-browser` on `PATH`. Set `PLAY0_CHROMIUM` to a path or command name.
The `executablePath` launch option takes precedence.

`browser.newPage()` creates a context that closes with its last tab.
Use `browser.newContext()` to share cookies, storage and routes across tabs
in a test. Close explicit contexts in `finally`.

## TypeScript

Play0 ships TypeScript source. Install Bun's types with `bun add --dev @types/bun`.
In `tsconfig.json`, include `"bun"` in `compilerOptions.types` and `"DOM"` and
`"DOM.Iterable"` in `compilerOptions.lib`. For a sibling checkout, install
with `bun add --dev ../play0`.

## Find elements and wait for changes

- Use `getByRole`, `getByLabel`, `getByText`, `getByTestId` or `locator(css)`.
  Locators resolve on every action, even after a re-render. `click()` waits for
  one visible, enabled, stable target that can receive the click. For forms,
  use `fill()`, `press()`, `check()` and `selectOption()`.
- Text matches ignore case and normalize whitespace. Use `{ exact: true }` for
  a case-sensitive full match. Role lookup covers a subset of HTML and ARIA.
  Locators stay in the main document and skip iframes and shadow roots.
- Await page and locator assertions. Use `expect.poll(fn)` for other values or
  `retry(fn)` for a group of checks. Keep state changes outside retries.
- Most waits time out after five seconds with `BrowserTimeout`. Pass
  `{ timeout: ms }` or call `setDefaultTimeout(ms)` on a page or context.

## Control requests

- String routes match the whole URL. `*` stays within a path segment and `**`
  crosses slashes. Query punctuation is literal. Routes also accept regular
  expressions and `URL` predicates.
- Page routes run before context routes, newest first. Use `route.fallback()`
  to try the next match or pass `{ times: 1 }` to `route()` for a one-shot mock.
- Finish with `route.fulfill()`, `route.continue()` or `route.abort()`.
  `await route.fetch()` sends the request once and pauses the response for
  inspection. Replace it with `route.fulfill({ response, json: replacement })`.
  Aborting after `fetch()` cannot undo a server write.
- `page.request.get()` uses the page's origin. `context.request.get()` needs an
  open page on the requested origin. Send the appropriate CORS headers for
  cross-origin fixtures.
- Set `serviceWorkers: "block"` when creating the context to bypass workers
  and reject `navigator.serviceWorker.register()` with `NotAllowedError`.

## Navigate and capture events

`page.goto()` returns the main response or `null` for same-document navigation.
Choose when it resolves with `waitUntil`.

| Value | Resolves when |
| --- | --- |
| `"commit"` | Chromium commits the new main-frame URL. |
| `"domcontentloaded"` | Deferred scripts and DOMContentLoaded finish. |
| `"load"` (default) | The document is complete. |
| `"networkidle"` | The document is complete and no tracked requests remain. |

After `"commit"`, call `await page.waitForLoadState()` before navigating to
another fragment in the same document. A fragment change during load can
trigger a second request for the document.

Start `waitForRequest()`, `waitForResponse()` or `waitForEvent()` **before** the
action that triggers it. You can inspect the status and headers of an intermediate
redirect response, but reading its body throws. `page.on()` returns an
unsubscribe function. Dialog handlers must accept or dismiss the dialog.

## Work with page state and files

- `page.evaluate(fn, arg)` runs in Chromium. It cannot read variables from Bun's
  scope. Pass JSON-serializable data or a handle from the same page. Release
  handles with `await handle.dispose()`.
- Await `page.clock.install()` and `page.clock.pause()` to freeze app timers.
  `runFor(ms)` runs due timers in order. `fastForward(ms)` fires each at most once.
  Rendering and driver timeouts use real time.
- `page.screenshot()` returns a buffer and accepts a `path`. Call
  `await download.saveAs(path)` before closing the browser, which deletes its
  temporary profile and downloads.
