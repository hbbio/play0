import assert from "node:assert/strict";
import { join } from "node:path";
import { browserDirectory } from "../src/driver/browser";
import { expect, type Route } from "../src/index";
import { browserTest } from "./fixtures";

browserTest("waiting for commit does not wait for a blocking script", async (browser) => {
  const page = await browser.newPage();
  const gate = Promise.withResolvers<void>();
  await page.route("http://localhost/**", async (route) => {
    if (route.request().url().endsWith("/wait.js")) {
      await gate.promise;
      return route.fulfill({ contentType: "text/javascript", body: 'document.title = "Loaded"' });
    }
    return route.fulfill({ contentType: "text/html", body: '<script src="/wait.js"></script>' });
  });
  try {
    await page.goto("http://localhost/", { waitUntil: "commit" });
    await page.waitForLoadState("commit", { timeout: 400 });
    assert.equal(await page.evaluate(() => document.readyState), "loading");
  } finally {
    gate.resolve();
  }
  await page.waitForLoadState();
  await expect(page).toHaveTitle("Loaded");
  await page.close();
  await assert.rejects(page.waitForLoadState("commit"), /page closed/);
});

browserTest(
  "full-page screenshots include overflow with and without a doctype",
  async (browser) => {
    const page = await browser.newPage({ viewport: { width: 320, height: 200 } });
    for (const doctype of ["<!doctype html>", ""]) {
      await page.setContent(
        `${doctype}<div style="position:absolute;left:400px;top:500px;width:50px;height:60px"></div>`,
      );
      await page.evaluate(() => scrollTo(100, 300));
      const full = await page.screenshot({ fullPage: true });
      assert.equal(full.readUInt32BE(16), 450);
      assert.equal(full.readUInt32BE(20), 560);
    }
  },
);

browserTest(
  "pages inherit context preferences and can override media and timeouts",
  async (browser) => {
    const context = await browser.newContext({
      baseURL: "http://localhost/",
      colorScheme: "dark",
      reducedMotion: "reduce",
      locale: "fr-FR",
      timezoneId: "Europe/Paris",
      deviceScaleFactor: 2,
      hasTouch: true,
    });
    context.setDefaultTimeout(3000);
    const page = await context.newPage();
    assert.equal(page.timeout, 3000);
    context.setDefaultTimeout(4000);
    assert.equal(page.timeout, 4000);
    page.setDefaultTimeout(5000);
    assert.equal(page.timeout, 5000);
    await context.route("http://localhost/**", (route) =>
      route.fulfill({ contentType: "text/html", body: "<title>Preferences</title>" }),
    );
    await context.grantPermissions(["geolocation"], { origin: "http://localhost" });
    await page.goto("/settings", { waitUntil: "networkidle" });
    await expect(page).toHaveURL("http://localhost/settings");
    await expect(page).not.toHaveURL(/login/);
    assert.equal(await page.waitForURL("**/settings"), page.url());
    const media = () =>
      page.evaluate(() => ({
        dark: matchMedia("(prefers-color-scheme: dark)").matches,
        reduce: matchMedia("(prefers-reduced-motion: reduce)").matches,
      }));
    assert.deepEqual(await media(), { dark: true, reduce: true });
    await page.emulateMedia({ colorScheme: "light", reducedMotion: "no-preference" });
    assert.deepEqual(await media(), { dark: false, reduce: false });
    assert.deepEqual(
      await page.evaluate(async () => ({
        decimal: (1.5).toLocaleString(),
        zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        scale: devicePixelRatio,
        touch: navigator.maxTouchPoints > 0,
        permission: (await navigator.permissions.query({ name: "geolocation" })).state,
      })),
      { decimal: "1,5", zone: "Europe/Paris", scale: 2, touch: true, permission: "granted" },
    );
  },
);

browserTest(
  "service worker registration is blocked before app scripts only in opted-in contexts",
  async (browser, t) => {
    let workerRequests = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        if (new URL(request.url).pathname === "/sw.js") {
          workerRequests++;
          return new Response("", { headers: { "content-type": "text/javascript" } });
        }
        return new Response(
          `<script>navigator.serviceWorker.register("/sw.js").then(
          () => document.title = "Registered", error => document.title = error.name
        )</script>`,
          { headers: { "content-type": "text/html" } },
        );
      },
    });
    t.after(() => server.stop(true));
    const blocked = await browser.newPage({ serviceWorkers: "block" });
    await blocked.goto(server.url.href);
    await expect(blocked).toHaveTitle("NotAllowedError");
    await blocked.reload();
    await expect(blocked).toHaveTitle("NotAllowedError");
    assert.equal(
      await blocked.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length),
      0,
    );
    assert.equal(workerRequests, 0);
    const allowed = await browser.newPage();
    await allowed.goto(server.url.href);
    await expect(allowed).toHaveTitle("Registered");
    assert.equal(workerRequests, 1);
  },
);

browserTest("disabling app scripts exposes the fallback only in that context", async (browser) => {
  const fallback = await browser.newPage({ javaScriptEnabled: false });
  const interactive = await browser.newPage();
  const html = `<title>Static</title><script>document.title = "Interactive"</script>
    <noscript><p id="notice">Enable JavaScript</p></noscript>`;
  for (const page of [fallback, interactive]) {
    await page.setContent(html, { waitUntil: "commit" });
    await page.awaitReady();
  }
  await expect(fallback).toHaveTitle("Static");
  await expect(fallback.locator("#notice")).toHaveText("Enable JavaScript");
  await fallback.route("http://localhost/**", (route) =>
    route.fulfill({ contentType: "text/html", body: html }),
  );
  await fallback.goto("http://localhost/");
  await expect(fallback.locator("#notice")).toHaveText("Enable JavaScript");
  await expect(interactive).toHaveTitle("Interactive");
  await expect(interactive.locator("#notice")).not.toBeAttached();
});

browserTest(
  "init scripts precede app scripts and injected scripts report console and page errors",
  async (browser) => {
    const page = await browser.newPage({ baseURL: "http://localhost/" });
    await page.addInitScript({ content: 'window.name = "from init"' });
    await page.route("http://localhost/**", (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/")
        return route.fulfill({
          contentType: "text/html",
          body: "<script>document.title = window.name</script><main></main>",
        });
      if (path === "/app.js")
        return route.fulfill({
          contentType: "application/javascript",
          body: 'document.querySelector("main").innerHTML = "<button>Save</button>"',
        });
      return route.fulfill({ status: 404, body: "missing" });
    });
    await page.goto("/");
    await expect(page).toHaveTitle("from init");
    await page.addScriptTag({ url: "/app.js" });
    await page.waitForSelector("main button");
    assert.match(await page.content(), /<main><button>Save<\/button><\/main>/);
    const path = join(browserDirectory(browser), "log.js");
    await Bun.write(path, 'console.warn("items", 3)');
    const [message] = await Promise.all([
      page.waitForEvent("console"),
      page.addScriptTag({ path }),
    ]);
    assert.equal(message.type(), "warning");
    assert.equal(message.text(), "items 3");
    const error = page.waitForEvent("pageerror");
    await page.addScriptTag({ content: 'throw new Error("fixture exception")' });
    assert.match((await error).message, /fixture exception/);
    await assert.rejects(page.addScriptTag({ url: "/missing.js" }), /Could not load script tag/);
    await assert.rejects(
      page.evaluateHandle(() => 42),
      /returned no object/,
    );
  },
);

browserTest("paused time preserves timer order, microtasks and cancellation", async (browser) => {
  const page = await browser.newPage();
  await assert.rejects(page.clock.pause(), /page\.clock\.install\(\)/);
  await page.clock.install({ time: "2026-01-01T00:00:00Z" });
  await page.clock.pause();
  await page.evaluate(() => {
    const start = new Date();
    const record = (label: string) => {
      document.title = `${document.title} ${label}:${Date.now() - start.getTime()}`.trim();
    };
    const cancelled = window.setTimeout(record, 1, "cancelled");
    window.clearTimeout(cancelled);
    window.setTimeout(() => {
      record("first");
      queueMicrotask(() => record("microtask"));
      window.setTimeout(record, 1, "nested");
    }, 5);
    window.setTimeout(record, 5, "second");
  });
  await assert.rejects(page.clock.runFor(-1), /Invalid clock advance/);
  await page.clock.runFor(4);
  await expect(page).toHaveTitle("");
  await page.clock.runFor(2);
  await expect(page).toHaveTitle("first:5 microtask:5 second:5 nested:6");
});

browserTest("a running clock resumes nested timers after fast-forwarding", async (browser) => {
  const page = await browser.newPage();
  await page.clock.install();
  const start = await page.evaluate(() => {
    window.setTimeout(() => {
      document.title = "running";
    });
    window.setTimeout(() => {
      let ticks = 0;
      const id = window.setInterval(() => {
        if (++ticks === 2) {
          window.clearInterval(id);
          document.title = "resumed";
        }
      }, 5);
    }, 60_000);
    return performance.now();
  });
  await expect(page).toHaveTitle("running");
  await page.clock.fastForward(60_000);
  await expect(page).toHaveTitle("resumed");
  assert.ok((await page.evaluate(() => performance.now())) - start >= 60_000);
});

browserTest(
  "a failed listener or predicate leaves other response waits intact",
  async (browser) => {
    const page = await browser.newPage();
    const url = "http://localhost/data";
    await page.route("http://localhost/**", (route) => route.fulfill({ json: { ready: true } }));
    const listenerError = Error("listener failed");
    page.once("response", () => {
      throw listenerError;
    });
    const predicateError = Error("filter failed");
    const failed = page.waitForResponse(() => {
      throw predicateError;
    });
    const [error, response, main] = await Promise.all([
      page.waitForEvent("pageerror"),
      page.waitForResponse(url),
      page.goto(url),
      assert.rejects(failed, (reason) => reason === predicateError),
    ]);
    assert.equal(error, listenerError);
    assert.equal(response, main);
    assert.deepEqual(await response.json(), { ready: true });
  },
);

browserTest(
  "removing routes restores context fixtures and then the local server",
  async (browser, t) => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        new Response("<main>from server</main>", { headers: { "content-type": "text/html" } }),
    });
    t.after(() => server.stop(true));
    const context = await browser.newContext({ baseURL: server.url.href });
    assert.throws(() => context.request.get("/data"), /Open a page on the requested origin/);
    const page = await context.newPage();
    await page.goto("/");
    await assert.rejects(page.request.get("http://localhost/other"), /match the page origin/);

    const path = join(browserDirectory(browser), "data.json");
    await Bun.write(path, '{"source":"context"}');
    const match = "**/data";
    await context.route(match, (route) => route.fulfill({ path }));
    const override = (route: Route) =>
      route.fulfill({
        status: 409,
        headers: { "X-Source": "page" },
        body: "conflict",
      });
    await page.route(match, override);
    const conflict = await page.request.get("/data");
    assert.equal(conflict.status(), 409);
    assert.equal(conflict.ok(), false);
    assert.equal(conflict.headers()["x-source"], "page");
    assert.deepEqual(await conflict.body(), Buffer.from("conflict"));
    page.unroute(match, override);
    const fixture = await context.request.get("/data");
    assert.equal(fixture.ok(), true);
    assert.match(fixture.headers()["content-type"] ?? "", /application\/json/);
    assert.deepEqual(await fixture.json(), { source: "context" });
    context.unroute(match);
    await page.route(match, () => {
      throw Error("handler failed");
    });
    const error = page.waitForEvent("pageerror");
    await assert.rejects(page.request.get("/data"), /Failed to fetch/);
    assert.equal((await error).message, "handler failed");
    await page.clearRoutes();
    assert.equal(await (await page.request.get("/data")).text(), "<main>from server</main>");
  },
);
