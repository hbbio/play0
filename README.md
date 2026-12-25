# Play0

Test local web apps with `bun test` and the Chrome or Chromium you already have.
Play0 gives you Playwright-style locators, retrying assertions and HTTP mocks
with **zero runtime dependencies**.

## Play0 vs. Playwright

| Linux ARM64 | Play0 | Playwright 1.66.1 |
| --- | ---: | ---: |
| First test, including browser launch | 136–139 ms | 160–163 ms |
| Second test, reusing the browser | 71–74 ms | 99–100 ms |
| Driver install in `node_modules` | 1 package · 212 KiB | 2 packages · 19 MiB |
| Direct `devDependencies` in the repository | 1 | 109 |
| Repository install including dev dependencies | 4 packages · 11.8 MiB | 606 packages · 409 MiB |

Both drivers ran the same test in Bun 1.4.5 and Chromium 156. Each test opened
a fresh context, clicked **Save**, verified **Saved** and closed the context.
The ranges show the fastest and slowest medians across three runs of 21 rounds.

<details>
<summary>How to reproduce the measurements</summary>

Run [`bun bench/compare.mjs`](bench/compare.mjs) as a regular Linux user with
`chromium` on `PATH`. We used Apple's `container` on an M3 Max with Debian 13
ARM64, 4 CPUs, 4 GiB RAM and sandboxed headless Chromium 156.0.8078.159.
The script alternates driver order and discards two warm-up rounds.
Timings exclude imports and browser shutdown.

- **Driver install** measures a fresh `bun add --dev` of the local
  `bun pm pack` archive or `playwright@1.66.1`. The GitHub install below also
  includes tests and docs. The separate `@playwright/test` runner installs
  three packages. All disk sizes use `du -sk node_modules` and exclude browsers.
- **Repository install** includes each project's development tools. We ran
  `bun install --frozen-lockfile --ignore-scripts` for [Play0](package.json)
  and `npm ci --include=dev --ignore-scripts` for [Playwright's monorepo][pw].
  Counts include transitive packages and exclude 16 local workspace links.

</details>

[pw]: https://github.com/microsoft/playwright/blob/4222ebe7f99e30789ee65f29b14ac9f29f7ff9bd/package.json

## Run your first test

You need **Bun 1.4.5+** and **Chrome or Chromium** on macOS or Linux.

```sh
bun add --dev github:hbbio/play0
```

Save this as `save.test.ts`. It runs without a web server.

```ts
import { test } from "bun:test";
import { chromium, expect } from "play0";

test("saving changes the button label", async () => {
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

```sh
bun test ./save.test.ts
```

To watch the test, use `chromium.launch({ headless: false })`. Set
`PLAY0_CHROMIUM` to choose a [different browser](docs/usage.md#configure-the-browser).

## Mock an API in your local app

Play0 blocks external browser requests through a proxy. Serve your app on
`localhost`, `127.0.0.1` or `[::1]` and mock external APIs with routes.

For a suite, **launch once and create a fresh context per test**. With
`browser` running, this example checks that the profile page renders the
name returned by `/api/user`.

```ts
const context = await browser.newContext({ baseURL: "http://localhost:3000" });
try {
  await context.route("**/api/user", (route) => route.fulfill({ json: { name: "Ada" } }));
  const page = await context.newPage();
  await page.goto("/profile");
  await expect(page.getByRole("heading", { name: "Ada" })).toBeVisible();
} finally {
  await context.close();
}
```

## Usage guide

- [Find elements and wait for changes](docs/usage.md#find-elements-and-wait-for-changes)
- [Intercept requests and replace responses](docs/usage.md#control-requests)
- [Navigate and capture events](docs/usage.md#navigate-and-capture-events)
- [Control timers, take screenshots and save downloads](docs/usage.md#work-with-page-state-and-files)
- [Configure TypeScript](docs/usage.md#typescript) and browse the [public API](src/index.ts)

## Development

Run `bun test` from a fresh checkout or `bun run test:unit` without a browser.
See the [contributing guide](CONTRIBUTING.md) for type checks, linting and
release instructions. Report security issues [privately](SECURITY.md).

## License

Copyright 2026 Henri Binsztok. [Apache 2.0](LICENSE) · [NOTICE](NOTICE).
