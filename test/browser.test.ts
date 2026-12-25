import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { browserDirectory, browserEnv } from "../src/driver/browser";
import { browserInternal } from "../src/driver/internal";
import { BrowserTimeout, chromium, expect } from "../src/index";
import { browserTest } from "./fixtures";

test("an invalid Chromium path or command is reported before starting a browser", async () => {
  await assert.rejects(
    chromium.launch({ executablePath: import.meta.path }),
    /executable.*browser\.test\.ts/,
  );
  await assert.rejects(
    chromium.launch({ executablePath: "play0-nonexistent-chromium" }),
    /executable.*play0-nonexistent-chromium/,
  );
});

test("browserEnv isolates secrets and forwards display settings only when headed", () => {
  const source = {
    LANG: "fr_FR.UTF-8",
    HOME: "/home/tester",
    DISPLAY: ":99",
    WAYLAND_DISPLAY: "wayland-0",
    XDG_RUNTIME_DIR: "/run/user/1000",
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
    SECRET_TOKEN: "do-not-leak",
  };
  assert.deepEqual(browserEnv("/tmp/play0-1", true, source), {
    PATH: "/usr/bin:/bin",
    LANG: "fr_FR.UTF-8",
    TMPDIR: "/tmp/play0-1",
    HOME: "/tmp/play0-1",
  });
  assert.deepEqual(browserEnv("/tmp/play0-1", false, source), {
    PATH: "/usr/bin:/bin",
    LANG: "fr_FR.UTF-8",
    TMPDIR: "/tmp/play0-1",
    HOME: "/tmp/play0-1",
    DISPLAY: ":99",
    WAYLAND_DISPLAY: "wayland-0",
    XDG_RUNTIME_DIR: "/run/user/1000",
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
    XAUTHORITY: "/home/tester/.Xauthority",
  });
  assert.equal(
    browserEnv("/tmp/play0-1", false, { ...source, XAUTHORITY: "/custom/auth" }).XAUTHORITY,
    "/custom/auth",
  );
});

browserTest("headless Chromium creates its first tab on demand", async (browser) => {
  const { cdp } = browserInternal.get(browser);
  async function pageCount() {
    const { targetInfos } = await cdp.send<{ targetInfos: { type: string }[] }>(
      "Target.getTargets",
    );
    return targetInfos.filter((target) => target.type === "page").length;
  }

  assert.equal(await pageCount(), 0);
  const page = await browser.newPage();
  assert.equal(await pageCount(), 1);
  assert.equal(page.url(), "about:blank");
});

browserTest("implicit contexts close on failure or with the last tab", async (browser) => {
  await assert.rejects(browser.newPage({ timezoneId: "Invalid/Timezone" }), /timezone/i);
  assert.equal(browser.contexts().length, 0);

  const first = await browser.newPage();
  const context = first.context();
  const opening = context.newPage();
  const pending = assert.rejects(first.waitForURL("**/later"), /page closed/);
  await first.close();
  await pending;
  const second = await opening;
  assert.equal(context.pages().length, 1);
  assert.equal(context.pages()[0], second);
  assert.equal(await second.evaluate(() => 42), 42);
  await assert.rejects(first.waitForEvent("dialog"), /page closed/);
  await assert.rejects(
    first.evaluate(() => 42),
    /page closed/,
  );
  await second.close();
  assert.equal(context.pages().length, 0);
  assert.equal(browser.contexts().length, 0);
  await assert.rejects(context.waitForEvent("page"), /context closed/);
  await assert.rejects(context.newPage(), /context closed/);

  const explicit = await browser.newContext();
  const tab = await explicit.newPage();
  await tab.close();
  assert.equal(explicit.pages().length, 0);
  assert.equal(browser.contexts()[0], explicit);
  const replacement = await explicit.newPage();
  await Promise.all([explicit.close(), explicit.close()]);
  assert.equal(replacement.isClosed(), true);
  await Promise.all([browser.close(), browser.close()]);
  await assert.rejects(browser.newPage(), /Chromium was closed/);
});

browserTest("navigation follows main-frame commits and history", async (browser, t) => {
  let nextRequests = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === "/start") return Response.redirect(new URL("/main", request.url));
      if (pathname === "/data") return Response.json({ ok: true });
      if (pathname === "/next") nextRequests++;
      return new Response(
        pathname === "/main"
          ? '<title>Main</title><iframe src="/frame"></iframe>'
          : "<title>Child</title>",
        { headers: { "content-type": "text/html" } },
      );
    },
  });
  t.after(() => server.stop(true));
  const page = await browser.newPage({ baseURL: server.url.href });
  const redirected = page.waitForResponse("**/start");
  const child = page.waitForResponse("**/frame");
  const main = await page.goto("/start");
  assert.equal(main?.url(), new URL("/main", server.url).href);
  assert.match(await main.text(), /<title>Main<\/title>/);
  const redirect = await redirected;
  assert.equal(redirect.status(), 302);
  assert.equal(redirect.headers().location, main.url());
  assert.equal(await redirect.finished(), null);
  await assert.rejects(redirect.body(), /unavailable for a redirect/);
  await assert.rejects(redirect.text(), /unavailable for a redirect/);
  await assert.rejects(redirect.json(), /unavailable for a redirect/);
  assert.equal((await child).url(), new URL("/frame", server.url).href);
  assert.deepEqual(await (await page.context().request.get("/data")).json(), { ok: true });
  const next = new URL("/next", server.url).href;
  const committed = await page.goto("/next", { waitUntil: "commit" });
  assert.equal(committed?.url(), next);
  assert.equal(page.url(), next);
  // Chromium can start a second document request if the fragment changes during load.
  await page.waitForLoadState();
  const fragment = page.waitForURL("**/next#details");
  assert.equal(await page.goto("/next#details"), null);
  assert.equal(await fragment, `${next}#details`);
  assert.equal(nextRequests, 1);
  await page.goBack();
  assert.equal(page.url(), next);
  await page.goForward();
  assert.equal(page.url(), `${next}#details`);
});

browserTest("dialogs and file choosers follow active listeners", async (browser) => {
  const page = await browser.newPage();
  const off = page.on("dialog", () => {});
  off();
  off();
  page.once("dialog", (dialog) => dialog.accept());
  assert.equal(await page.evaluate(() => confirm("Continue?")), true);
  assert.equal(await page.evaluate(() => confirm("Continue?")), false);
  const promptOpened = page.waitForEvent("dialog");
  const answer = page.evaluate(() => prompt("Name?", "Guest"));
  const dialog = await promptOpened;
  await dialog.dismiss();
  assert.equal(await answer, null);
  assert.equal(dialog.type(), "prompt");
  assert.equal(dialog.message(), "Name?");
  assert.equal(dialog.defaultValue(), "Guest");

  await page.setContent("<input type=file>");
  page.once("filechooser", (chooser) =>
    chooser.setFiles({ name: "fixture.txt", buffer: Buffer.from("content") }),
  );
  await page.locator("input").click();
  const name = await page.waitForFunction(() => document.querySelector("input")?.files?.[0]?.name);
  assert.equal(name, "fixture.txt");
});

browserTest("popup handles expose their values only in the owning tab", async (browser) => {
  const page = await browser.newPage();
  const [popup, created] = await Promise.all([
    page.waitForEvent("popup"),
    page.context().waitForEvent("page"),
    page.evaluate(() => {
      window.open("about:blank");
    }),
  ]);
  assert.equal(popup, created);
  assert.equal(popup.context(), page.context());
  await popup.setContent("<main><label><input type=checkbox>Notify</label></main>");
  const checkbox = popup.getByRole("checkbox", { name: "Notify" });
  await checkbox.check();
  await expect(checkbox).toBeChecked();
  await expect(popup.getByRole("main").filter({ has: checkbox })).toBeVisible();

  const state = await popup.evaluateHandle(() => ({ checked: true }));
  try {
    assert.equal(await popup.evaluate((value) => value.checked, state), true);
    const matches: Promise<boolean> = checkbox.evaluate(
      async (input, value) => input.checked === value.checked,
      state,
    );
    assert.equal(await matches, true);
    await assert.rejects(
      page.evaluate((value) => value.checked, state),
      /another page/,
    );
    await checkbox.uncheck();
    await expect(checkbox).not.toBeChecked();
  } finally {
    await state.dispose();
  }
});

browserTest("fallback shares a context route limit across tabs", async (browser) => {
  const context = await browser.newContext({ baseURL: "http://localhost/" });
  await context.addInitScript((name) => {
    window.name = name;
  }, "fixture");
  await context.route("**", (route) =>
    route.fulfill({ contentType: "text/html", body: "default" }),
  );
  await context.route(
    "**/item",
    (route) =>
      route.fulfill({
        headers: { "X-Fixture": "mock" },
        json: { saved: true },
      }),
    { times: 1 },
  );
  const [first, second] = await Promise.all([context.newPage(), context.newPage()]);
  assert.notEqual(first, second);
  await Promise.all([first.goto("/"), second.goto("/")]);
  assert.equal(await first.evaluate(() => window.name), "fixture");
  const methods: string[] = [];
  await first.route("**/item", (route) => {
    methods.push(route.request().method());
    return route.fallback();
  });
  const [request, response] = await Promise.all([
    first.waitForRequest("**/item"),
    first.waitForResponse((response) => response.request().method() === "POST"),
    first.evaluate(async () => {
      await fetch("/item", {
        method: "POST",
        headers: { "X-Action": "save" },
        body: JSON.stringify({ id: 42 }),
      });
    }),
  ]);
  assert.deepEqual(methods, ["POST"]);
  assert.equal(request.headers()["x-action"], "save");
  assert.deepEqual(request.postDataBuffer(), Buffer.from('{"id":42}'));
  assert.deepEqual(request.postDataJSON(), { id: 42 });
  assert.equal(response.request(), request);
  assert.equal(response.ok(), true);
  assert.equal(response.headers()["x-fixture"], "mock");
  assert.equal(await response.finished(), null);
  assert.deepEqual(await response.json(), { saved: true });
  assert.equal(await (await second.request.get("/item")).text(), "default");
});

browserTest("downloads save and cancel before context cleanup", async (browser, t) => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (new URL(request.url).pathname !== "/pending")
        return new Response(
          '<a download="note.txt" href="data:text/plain,fixture">Save</a><a href="/pending">Stream</a>',
          { headers: { "content-type": "text/html" } },
        );
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(16384));
        },
      });
      return new Response(stream, {
        headers: { "content-disposition": 'attachment; filename="pending.txt"' },
      });
    },
  });
  t.after(() => server.stop(true));
  const page = await browser.newPage();
  await page.goto(server.url.href);
  const [saved] = await Promise.all([
    page.waitForEvent("download"),
    page.getByText("Save").click(),
  ]);
  assert.equal(saved.suggestedFilename(), "note.txt");
  const path = await saved.path();
  assert.ok(path.startsWith(browserDirectory(browser)));
  const copy = join(browserDirectory(browser), saved.suggestedFilename());
  await saved.saveAs(copy);
  assert.equal(await Bun.file(copy).text(), "fixture");
  const stream = () =>
    Promise.all([page.waitForEvent("download"), page.getByText("Stream").click()]);
  const [cancelled] = await stream();
  const rejected = assert.rejects(cancelled.path(), /cancelled/);
  await cancelled.cancel();
  await rejected;
  await cancelled.cancel();
  const [pending] = await stream();
  const closed = assert.rejects(pending.path(), /context closed/);
  await page.context().close();
  await closed;
  await browser.close();
  await assert.rejects(access(path), { code: "ENOENT" });
});

browserTest("contexts isolate storage and release their pages", async (browser, t) => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () =>
      new Response(
        "<!doctype html><script>window.fixtureCopy = 'Only in fixture source';</script><button id=action>Open</button>",
        {
          headers: { "content-type": "text/html" },
        },
      ),
  });
  t.after(() => server.stop(true));
  const first = await browser.newContext();
  const second = await browser.newContext();
  const left = await first.newPage();
  const right = await second.newPage();
  await Promise.all([left.goto(server.url.href), right.goto(server.url.href)]);
  assert.equal(await left.getByText("Only in fixture source").count(), 0);
  await left.evaluate(() => {
    localStorage.setItem("account", "alex");
    // biome-ignore lint/suspicious/noDocumentCookie: exercise cookie isolation via the document API.
    document.cookie = "account=alex";
  });
  assert.deepEqual(await right.evaluate(() => [localStorage.getItem("account"), document.cookie]), [
    null,
    "",
  ]);
  await left.reload();
  assert.deepEqual(await left.evaluate(() => [localStorage.getItem("account"), document.cookie]), [
    "alex",
    "account=alex",
  ]);
  const pending = left.waitForEvent("dialog");
  const closed = assert.rejects(pending, /page closed/);
  await first.close();
  await closed;
  const third = await browser.newPage();
  await third.goto(server.url.href);
  assert.equal(await third.evaluate(() => localStorage.getItem("account")), null);
  await browser.close();
  await assert.rejects(access(browserDirectory(browser)), { code: "ENOENT" });
});

browserTest("interception can drop or replace a response after a POST", async (browser, t) => {
  const writes: { value: unknown; cookie: string | null }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.method === "POST") {
        writes.push({ value: await request.json(), cookie: request.headers.get("cookie") });
        return Response.json({ recorded: writes.length });
      }
      return new Response("<!doctype html><title>Response interception</title>", {
        headers: {
          "content-type": "text/html",
          "set-cookie": "identity=local; HttpOnly; Path=/",
        },
      });
    },
  });
  t.after(() => server.stop(true));
  const page = await browser.newPage();
  await page.goto(server.url.href);
  const command = new URL("/command", server.url).href;
  const errors: Error[] = [];
  page.on("pageerror", (error) => errors.push(error));
  const send = () =>
    page.evaluate(async () => {
      try {
        const response = await fetch("/command", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "save" }),
        });
        return await response.json();
      } catch {
        return "response lost";
      }
    });
  await page.route(
    command,
    async (route) => {
      const response = await route.fetch();
      assert.equal(response.status(), 200);
      assert.deepEqual(await response.json(), { recorded: 1 });
      await route.abort("failed");
    },
    { times: 1 },
  );
  assert.equal(await send(), "response lost");
  assert.deepEqual(writes, [{ value: { action: "save" }, cookie: "identity=local" }]);
  await page.route(
    command,
    async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { replay: true } });
    },
    { times: 1 },
  );
  assert.deepEqual(await send(), { replay: true });
  assert.deepEqual(await send(), { recorded: 3 });
  await page.route(
    command,
    async (route) => {
      const response = await route.fetch();
      await assert.rejects(route.fetch(), /already sent/);
      assert.throws(() => route.fallback(), /already sent/);
      await assert.rejects(route.continue({ method: "GET" }), /already reached the server/);
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  assert.deepEqual(await send(), { recorded: 4 });
  assert.equal(writes.length, 4);
  assert.deepEqual(errors, []);
});

browserTest("locators preserve inline names after deferred scripts", async (browser) => {
  const page = await browser.newPage();
  await page.route("http://localhost/**", async (route) => {
    if (route.request().url().endsWith("app.js")) {
      await Bun.sleep(120);
      return route.fulfill({
        contentType: "text/javascript",
        body: "document.querySelector('button').onclick = () => document.body.dataset.clicked = 'yes';document.body.dataset.ready = 'yes';",
      });
    }
    return route.fulfill({
      contentType: "text/html",
      body: '<script defer src="/app.js"></script><button data-testid="inbox">Inbox <span>(12)</span></button>',
    });
  });
  await page.goto("http://localhost/", { waitUntil: "domcontentloaded" });
  assert.equal(await page.evaluate(() => document.body.dataset.ready), "yes");
  await expect(page.getByTestId("inbox")).toHaveText("Inbox (12)");
  await page.getByRole("button", { name: "Inbox (12)", exact: true }).click();
  await expect(page.locator("body")).toHaveAttribute("data-clicked", "yes");
});

browserTest("text locators keep the deepest matches in document order", async (browser) => {
  const page = await browser.newPage();
  await page.setContent(
    "<main><p>Item <b>one</b></p><p><i>Item two</i><i>Item three</i></p>" +
      "<p>Item <span><b>Item four</b></span></p></main>",
  );
  const items = page.getByText(/item/gi);
  await expect(items).toHaveText(["Item one", "Item two", "Item three", "Item four"]);
  await expect(items.and(page.locator("i"))).toHaveCount(2);
  await expect(items.or(page.locator("i"))).toHaveCount(4);
  await expect(page.locator("i").or(page.locator("b"))).toHaveText([
    "one",
    "Item two",
    "Item three",
    "Item four",
  ]);
  await expect(page.locator("main").getByText(" item   TWO ")).toHaveCount(1);
  const pattern = /Item/g;
  await expect(items).toHaveText([pattern, pattern, pattern, pattern]);
  assert.equal(pattern.lastIndex, 0);
  await page.setContent("<div><span>Repeat</span></div>".repeat(4000));
  assert.equal(await page.getByText("repeat").count(), 4000);
});

browserTest("forms preserve Unicode and skip disabled options", async (browser) => {
  const page = await browser.newPage();
  await page.setContent(`<title>Editor</title><h1>Editor</h1>
    <label for="name">Name</label><input id="name">
    <select title="Color" multiple>
      <option value="disabled" disabled>Red</option>
      <optgroup disabled><option value="grouped">Red</option></optgroup>
      <option value="r">Red</option><option value="b">Blue</option>
    </select>`);
  await expect(page.getByText("Editor")).toHaveCount(1);
  const name = page.getByLabel("Name");
  await expect(name).toBeEnabled();
  await expect(name).toBeEditable();
  await expect(name).toBeEmpty();
  await name.fill("Zoë ");
  await expect(name).toBeFocused();
  await expect(name).not.toBeEmpty();
  await name.pressSequentially("🌊+");
  await name.press("Shift+a");
  await expect(name).toHaveValue("Zoë 🌊+A");
  await assert.rejects(
    expect(page, "The title should change").not.toHaveTitle("Editor", { timeout: 50 }),
    /The title should change/,
  );
  const colors = page.getByTitle("Color");
  assert.deepEqual(await colors.selectOption(["Red", { index: 3 }]), ["r", "b"]);
  assert.deepEqual(await colors.selectOption({ label: "Red" }), ["r"]);
  assert.deepEqual(await colors.selectOption([]), []);
});

browserTest("polling and rendering run independently of the test clock", async (browser) => {
  const page = await browser.newPage({ viewport: null });
  assert.deepEqual(
    page.viewportSize(),
    await page.evaluate(() => ({ width: innerWidth, height: innerHeight })),
  );
  await page.setViewportSize({ width: 320, height: 240 });
  const png = await page.screenshot({ animations: "disabled", omitBackground: true });
  assert.equal(png.readUInt32BE(16), 320);
  assert.equal(png.readUInt32BE(20), 240);
  await page.clock.install({ time: 1000 });
  await page.clock.pause();
  await page.evaluate(() => {
    let ticks = 0;
    setInterval(() => {
      document.title = String(++ticks);
    }, 10);
  });
  await page.clock.runFor(30);
  await expect(page).toHaveTitle("3");
  await page.clock.fastForward(100);
  await expect(page).toHaveTitle("4");
  await assert.rejects(
    page.waitForFunction(() => false, undefined, { polling: 0 }),
    /Polling interval/,
  );
  await assert.rejects(
    page.waitForFunction(
      () => {
        if (document.body.dataset.seen) return true;
        document.body.dataset.seen = "yes";
        return false;
      },
      undefined,
      { timeout: 80, polling: 1000 },
    ),
    BrowserTimeout,
  );
  await page.evaluate(() => {
    const raf = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (callback) => {
      document.body.dataset.frame = "scheduled";
      return raf(callback);
    };
  });
  assert.equal(
    await page.waitForFunction(() => document.body.dataset.frame, undefined, {
      polling: "raf",
    }),
    "scheduled",
  );
});

browserTest("context routes cover the first request from a popup", async (browser, t) => {
  const hits: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path.startsWith("/popup/")) hits.push(path);
      return new Response("<title>Server</title>", { headers: { "content-type": "text/html" } });
    },
  });
  t.after(() => server.stop(true));
  const context = await browser.newContext({ baseURL: server.url.href });
  await context.route("**/popup/**", (route) =>
    route.fulfill({ contentType: "text/html", body: "<title>Mock</title>" }),
  );
  const page = await context.newPage();
  await page.goto("/");
  // Repeat because the first document can race with target attachment.
  for (let i = 0; i < 8; i++) {
    const path = `/popup/${i}`;
    const [popup] = await Promise.all([
      page.waitForEvent("popup"),
      page.evaluate((url) => {
        window.open(url);
      }, path),
    ]);
    await popup.waitForURL(`**${path}`);
    await expect(popup).toHaveTitle("Mock");
    await popup.close();
  }
  assert.deepEqual(hits, []);
});
