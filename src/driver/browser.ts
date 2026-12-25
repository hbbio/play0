import { type ChildProcess, spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { Events } from "./events";
import {
  type BrowserResponse,
  type RoutingRule,
  removeRoute,
  routingRule,
  type UrlPattern,
} from "./http";
import { browserInternal, contextInternal, pageInternal } from "./internal";
import {
  type APIResponse,
  Download,
  expression,
  Page,
  type PageEvents,
  type Viewport,
} from "./page";
import { DevTools } from "./protocol";

export interface LaunchOptions {
  headless?: boolean;
  executablePath?: string;
}

export interface BrowserContextOptions {
  /** Defaults to 1280 × 720. Pass null to use Chromium's native viewport. */
  viewport?: Viewport | null;
  /** Resolve relative page.goto() and context.request.get() URLs against this base. */
  baseURL?: string;
  deviceScaleFactor?: number;
  reducedMotion?: "reduce" | "no-preference";
  colorScheme?: "light" | "dark" | "no-preference";
  locale?: string;
  timezoneId?: string;
  isMobile?: boolean;
  hasTouch?: boolean;
  javaScriptEnabled?: boolean;
  serviceWorkers?: "allow" | "block";
  ignoreHTTPSErrors?: boolean;
  permissions?: string[];
  acceptDownloads?: boolean;
}

interface Target {
  targetId: string;
  browserContextId?: string;
  openerId?: string;
  type: string;
  url: string;
}

function executablePath(explicit?: string) {
  const configured = explicit || process.env.PLAY0_CHROMIUM;
  if (configured) {
    const candidate =
      configured.includes("/") || configured.includes("\\") ? resolve(configured) : configured;
    const path = Bun.which(candidate);
    if (!path) throw Error(`Chromium executable not found or not executable: ${candidate}`);
    return path;
  }
  const candidates = ["chromium", "google-chrome", "chromium-browser"];
  if (process.platform === "darwin")
    candidates.unshift(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    );
  for (const candidate of candidates) {
    const path = Bun.which(candidate);
    if (path) return path;
  }
  throw Error("Install Chrome or Chromium, or set PLAY0_CHROMIUM to its executable");
}

export function browserEnv(
  directory: string,
  headless: boolean,
  source: Record<string, string | undefined> = process.env,
) {
  const env: Record<string, string> = {
    PATH: "/usr/bin:/bin",
    LANG: source.LANG || "en_US.UTF-8",
    TMPDIR: directory,
    HOME: directory,
  };
  if (!headless) {
    for (const key of [
      "DISPLAY",
      "WAYLAND_DISPLAY",
      "XAUTHORITY",
      "XDG_RUNTIME_DIR",
      "DBUS_SESSION_BUS_ADDRESS",
    ]) {
      const value = source[key];
      if (value) env[key] = value;
    }
    if (env.DISPLAY && !env.XAUTHORITY && source.HOME)
      env.XAUTHORITY = join(source.HOME, ".Xauthority");
  }
  return env;
}

async function exitedBefore(exit: Promise<unknown>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      exit.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function browserDirectory(browser: Browser) {
  return browserInternal.get(browser).directory;
}

export class Browser {
  #productVersion = "";
  #contexts = new Map<string, BrowserContext>();
  #closing: Promise<void> | undefined;
  #downloads = new Map<
    string,
    { contextId: string; resolve: () => void; reject: (error: Error) => void }
  >();
  readonly #cdp: DevTools;
  readonly #directory: string;
  readonly #child: ChildProcess;
  readonly #exited: Promise<unknown>;
  readonly #discardOnExit: () => void;
  readonly #stopProxy: () => void;

  private constructor(
    cdp: DevTools,
    directory: string,
    child: ChildProcess,
    exited: Promise<unknown>,
    discardOnExit: () => void,
    stopProxy: () => void,
  ) {
    this.#cdp = cdp;
    this.#directory = directory;
    this.#child = child;
    this.#exited = exited;
    this.#discardOnExit = discardOnExit;
    this.#stopProxy = stopProxy;
    browserInternal.set(this, {
      cdp,
      directory,
      release: (id) => this.#release(id),
    });
    cdp.on<{ targetInfo: Target; sessionId: string; waitingForDebugger: boolean }>(
      "Target.attachedToTarget",
      ({ targetInfo: target, sessionId, waitingForDebugger }) => {
        const context = target.browserContextId && this.#contexts.get(target.browserContextId);
        if (context && target.type === "page") {
          contextInternal.get(context).attached(target.targetId, sessionId, target.openerId);
        } else if (waitingForDebugger) {
          void cdp.send("Runtime.runIfWaitingForDebugger", {}, sessionId).catch(() => {});
        }
      },
    );
    cdp.on<{ targetId: string }>("Target.targetDestroyed", ({ targetId }) => {
      for (const context of this.#contexts.values()) contextInternal.get(context).remove(targetId);
    });
    cdp.on<{ targetId: string }>("Target.targetCrashed", ({ targetId }) => {
      for (const context of this.#contexts.values()) contextInternal.get(context).remove(targetId);
    });
    cdp.on<{ frameId: string; guid: string; suggestedFilename: string }>(
      "Browser.downloadWillBegin",
      (event) => {
        const page = [...this.#contexts.values()]
          .flatMap((context) => context.pages())
          .find((candidate) => pageInternal.get(candidate).frameId() === event.frameId);
        if (!page) return;
        const contextId = contextInternal.get(page.context()).id;
        const completion = Promise.withResolvers<void>();
        void completion.promise.catch(() => {});
        this.#downloads.set(event.guid, { ...completion, contextId });
        pageInternal.get(page).emit(
          "download",
          new Download(
            join(directory, "downloads", event.guid),
            event.suggestedFilename,
            completion.promise,
            async () => {
              if (!this.#downloads.has(event.guid)) return;
              try {
                await cdp.send("Browser.cancelDownload", {
                  guid: event.guid,
                  browserContextId: contextId,
                });
              } catch (error) {
                if (this.#downloads.has(event.guid)) throw error;
              }
            },
          ),
        );
      },
    );
    cdp.on<{ guid: string; state: string }>("Browser.downloadProgress", ({ guid, state }) => {
      if (state === "inProgress") return;
      const completion = this.#downloads.get(guid);
      this.#downloads.delete(guid);
      if (state === "completed") completion?.resolve();
      else completion?.reject(Error("Chromium cancelled the download"));
    });
    void exited.then(() => {
      this.#stopProxy();
      this.#disposePages();
      cdp.close(Error("Chromium process exited"));
    });
  }
  /** Start a local Chromium process with a fresh profile. Always await browser.close(). */
  static async launch(options: LaunchOptions = {}) {
    const executable = executablePath(options.executablePath);
    const directory = await mkdtemp(join(tmpdir(), "play0-"));
    let child: ChildProcess | undefined;
    let processError: Error | undefined;
    let diagnostics = "";
    let disposeProxy: (() => void) | undefined;
    const stopProxy = () => {
      disposeProxy?.();
      disposeProxy = undefined;
    };
    const discardOnExit = () => {
      stopProxy();
      if (child?.pid && child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      rmSync(directory, { recursive: true, force: true });
    };
    process.once("exit", discardOnExit);
    try {
      const proxy = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: () => new Response("External browser requests are disabled", { status: 403 }),
      });
      disposeProxy = () => {
        void proxy.stop(true);
      };
      const chromiumProcess = spawn(
        executable,
        [
          "--remote-debugging-pipe",
          `--user-data-dir=${join(directory, "profile")}`,
          "--no-first-run",
          "--no-default-browser-check",
          "--disable-background-networking",
          "--disable-background-timer-throttling",
          "--disable-backgrounding-occluded-windows",
          "--disable-renderer-backgrounding",
          "--disable-component-update",
          "--disable-sync",
          "--disable-extensions",
          "--password-store=basic",
          "--use-mock-keychain",
          "--disable-crash-reporter",
          `--proxy-server=${proxy.url.origin}`,
          "--proxy-bypass-list=<-loopback>;127.0.0.1;localhost;[::1]",
          // Headless tests create their own pages, so skip the default profile's startup tab.
          ...(options.headless === false ? ["about:blank"] : ["--headless", "--no-startup-window"]),
        ],
        {
          env: browserEnv(directory, options.headless !== false),
          stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"],
        },
      );
      child = chromiumProcess;
      child.stderr?.on("data", (bytes) => {
        diagnostics = (diagnostics + bytes.toString()).slice(-4000);
      });
      const exited = new Promise((finish) => {
        chromiumProcess.once("close", finish);
        chromiumProcess.once("error", (error) => {
          processError = error;
          finish(error);
        });
      });
      if (!child.stdio[3] || !child.stdio[4])
        throw Error(`Chromium did not open its debugging pipe: ${executable}`);
      const cdp = new DevTools(child.stdio[3] as Writable, child.stdio[4] as Readable);
      const browser = new Browser(cdp, directory, child, exited, discardOnExit, stopProxy);
      try {
        const { product } = await cdp.send<{ product: string }>(
          "Browser.getVersion",
          {},
          undefined,
          8000,
        );
        browser.#productVersion = product.split("/").at(-1) ?? product;
        await cdp.send("Target.setDiscoverTargets", { discover: true });
        // Pause new pages before the first request so popups inherit context routes.
        await cdp.send("Target.setAutoAttach", {
          autoAttach: true,
          waitForDebuggerOnStart: true,
          flatten: true,
          filter: [{ type: "page" }, { exclude: true }],
        });
        return browser;
      } catch (cause) {
        await browser.close();
        throw Error(`Chromium startup failed. ${processError?.message ?? diagnostics}`, {
          cause,
        });
      }
    } catch (error) {
      discardOnExit();
      process.off("exit", discardOnExit);
      throw error;
    }
  }
  contexts() {
    return [...this.#contexts.values()];
  }
  version() {
    return this.#productVersion;
  }
  /** Create an isolated set of pages. Explicit contexts stay open until closed. */
  newContext(options: BrowserContextOptions = {}) {
    return this.#createContext(options, false);
  }
  async #createContext(options: BrowserContextOptions, autoClose: boolean) {
    if (this.#closing) throw Error("Chromium was closed");
    const { browserContextId } = await this.#cdp.send<{ browserContextId: string }>(
      "Target.createBrowserContext",
      { disposeOnDetach: true },
    );
    if (this.#closing) throw Error("Chromium was closed");
    const context = new BrowserContext(this, browserContextId, options, autoClose);
    this.#contexts.set(browserContextId, context);
    try {
      const allowDownloads = options.acceptDownloads !== false;
      await this.#cdp.send("Browser.setDownloadBehavior", {
        behavior: allowDownloads ? "allowAndName" : "deny",
        browserContextId,
        ...(allowDownloads ? { downloadPath: join(this.#directory, "downloads") } : {}),
        eventsEnabled: allowDownloads,
      });
      if (options.permissions) await context.grantPermissions(options.permissions);
      return context;
    } catch (error) {
      await context.close();
      throw error;
    }
  }
  /** Open a page in a fresh context that closes with its last tab. */
  async newPage(options: BrowserContextOptions = {}) {
    const context = await this.#createContext(options, true);
    return context.newPage();
  }
  async #release(id: string) {
    const context = this.#contexts.get(id);
    if (context) contextInternal.get(context).detached();
    for (const [guid, download] of this.#downloads) {
      if (download.contextId !== id) continue;
      this.#downloads.delete(guid);
      download.reject(Error("Chromium context closed"));
    }
    if (this.#contexts.delete(id))
      await this.#cdp.send("Target.disposeBrowserContext", { browserContextId: id });
  }
  #disposePages() {
    for (const context of this.#contexts.values()) contextInternal.get(context).detached();
    this.#contexts.clear();
    for (const download of this.#downloads.values()) download.reject(Error("Chromium was closed"));
    this.#downloads.clear();
  }
  /** Stop Chromium and remove the temporary profile, including downloaded files. */
  close() {
    this.#closing ??= Promise.resolve().then(() => this.#shutdown());
    return this.#closing;
  }
  async #shutdown() {
    this.#disposePages();
    try {
      void this.#cdp.send("Browser.close", {}, undefined, 1000).catch(() => {});
      if (!(await exitedBefore(this.#exited, 2000))) this.#child.kill("SIGTERM");
      if (!(await exitedBefore(this.#exited, 1500))) this.#child.kill("SIGKILL");
      await this.#exited;
    } finally {
      this.#stopProxy();
      this.#cdp.close(Error("Chromium was closed"));
      await rm(this.#directory, { recursive: true, force: true });
      process.off("exit", this.#discardOnExit);
    }
  }
}

export class BrowserContext {
  readonly #routes: RoutingRule[] = [];
  readonly #initScripts: string[] = [];
  #events = new Events<
    Pick<PageEvents, "console" | "pageerror"> & { page: Page; response: BrowserResponse }
  >();
  #pages = new Map<string, Page>();
  readonly #autoClose: boolean;
  #creating = 0;
  #closed = false;
  #closing?: Promise<void>;
  #timeout: number | undefined;
  #attaching = new Map<string, Page>();
  #created = new Map<string, Promise<Page>>();
  #targets = new Events<{ attached: { targetId: string; page: Promise<Page> } }>();
  readonly #browser: Browser;
  readonly #id: string;
  readonly #options: BrowserContextOptions;
  readonly request: { get: (value: string) => Promise<APIResponse> } = {
    get: (value: string) => {
      const url = new URL(value, this.#options.baseURL);
      const page = this.pages().find((page) => new URL(page.url()).origin === url.origin);
      if (!page) throw Error("Open a page on the requested origin before reading from it");
      return page.request.get(url.href);
    },
  };
  constructor(browser: Browser, id: string, options: BrowserContextOptions, autoClose = false) {
    this.#browser = browser;
    this.#id = id;
    this.#options = options;
    this.#autoClose = autoClose;
    contextInternal.set(this, {
      browser,
      id,
      options,
      routes: this.#routes,
      initScripts: this.#initScripts,
      hasResponseListeners: () => this.#events.has("response"),
      observeResponse: (response) => this.#events.emit("response", response),
      attached: (targetId, sessionId, openerId) => this.#attached(targetId, sessionId, openerId),
      remove: (targetId) => this.#remove(targetId),
      detached: () => this.#detached(),
    });
  }
  on = this.#events.on.bind(this.#events);
  waitForEvent(type: "page", options: { timeout?: number } = {}) {
    return this.#events.wait(type, () => true, options.timeout ?? this.#timeout ?? 5000);
  }
  pages() {
    return Array.from(this.#pages.values());
  }
  setDefaultTimeout(timeout: number) {
    this.#timeout = timeout;
    for (const page of this.pages()) page.setDefaultTimeout(timeout);
  }
  async newPage() {
    if (this.#closed) throw Error("Chromium context closed");
    this.#creating++;
    try {
      const { targetId } = await browserInternal
        .get(this.#browser)
        .cdp.send<{ targetId: string }>("Target.createTarget", {
          url: "about:blank",
          browserContextId: this.#id,
        });
      // Target.attachedToTarget can precede the Target.createTarget reply.
      const page =
        this.#created.get(targetId) ??
        (await this.#targets.wait("attached", (event) => event.targetId === targetId, 10_000)).page;
      this.#created.delete(targetId);
      return await page;
    } finally {
      this.#creating--;
      if (!this.#creating) this.#created.clear();
      await this.#closeIfEmpty();
    }
  }
  #closeIfEmpty() {
    // A tab can close while another target is still being created or attached.
    if (this.#autoClose && !this.#creating && !this.#attaching.size && !this.#pages.size)
      return this.close();
  }
  #attached(targetId: string, sessionId: string, openerId?: string) {
    const pending = this.#attach(targetId, sessionId);
    if (!openerId && this.#creating) {
      // Preserve initialization failures until newPage() receives the target ID.
      void pending.catch(() => {});
      this.#created.set(targetId, pending);
      this.#targets.emit("attached", { targetId, page: pending });
      return;
    }
    const opener = openerId && this.#pages.get(openerId);
    void pending.then(
      (page) => {
        if (opener) pageInternal.get(opener).emit("popup", page);
      },
      (error) => {
        if (opener) pageInternal.get(opener).emit("pageerror", error);
        else this.#events.emit("pageerror", error);
      },
    );
  }
  async #attach(targetId: string, sessionId: string) {
    if (this.#closed) throw Error("Chromium context closed");
    const cdp = browserInternal.get(this.#browser).cdp;
    const page = new Page(cdp, this, targetId, sessionId);
    this.#attaching.set(targetId, page);
    try {
      page.once("close", () => {
        this.#pages.delete(targetId);
        return this.#closeIfEmpty();
      });
      page.on("console", (message) => this.#events.emit("console", message));
      page.on("pageerror", (error) => this.#events.emit("pageerror", error));
      if (this.#timeout !== undefined) page.setDefaultTimeout(this.#timeout);
      const internal = pageInternal.get(page);
      await internal.initialize();
      await internal.connection("Runtime.runIfWaitingForDebugger");
      if (this.#closed || page.isClosed()) throw Error("Chromium page closed");
      this.#pages.set(targetId, page);
      this.#events.emit("page", page);
      return page;
    } catch (error) {
      await page.close().catch(() => {});
      throw error;
    } finally {
      this.#attaching.delete(targetId);
      await this.#closeIfEmpty();
    }
  }
  /** Intercept matching requests across this context. Its pages share the usage limit. */
  async route(match: UrlPattern, handle: RoutingRule["handle"], options: { times?: number } = {}) {
    this.#routes.push(routingRule(match, handle, options.times));
    await Promise.all(this.pages().map((page) => pageInternal.get(page).enableRoutes()));
  }
  unroute(match: UrlPattern, handle?: RoutingRule["handle"]) {
    removeRoute(this.#routes, match, handle);
    for (const page of this.pages()) void pageInternal.get(page).syncRoutes();
  }
  async addInitScript<A = undefined>(fn: string | ((arg: A) => unknown), arg?: A) {
    const source = expression(fn, arg);
    this.#initScripts.push(source);
    await Promise.all(this.pages().map((page) => page.addInitScript(source)));
  }
  async grantPermissions(permissions: string[], options: { origin?: string } = {}) {
    const names: Record<string, string> = {
      "clipboard-read": "clipboardReadWrite",
      "clipboard-write": "clipboardSanitizedWrite",
    };
    await browserInternal.get(this.#browser).cdp.send("Browser.grantPermissions", {
      ...options,
      permissions: permissions.map((name) => names[name] ?? name),
      browserContextId: this.#id,
    });
  }
  #remove(targetId: string) {
    const page = this.#pages.get(targetId) ?? this.#attaching.get(targetId);
    if (page) pageInternal.get(page).detached();
  }
  #detached() {
    if (this.#closed) return;
    this.#closed = true;
    this.#created.clear();
    this.#targets.close(Error("Chromium context closed"));
    for (const id of this.#attaching.keys()) this.#remove(id);
    for (const id of this.#pages.keys()) this.#remove(id);
    this.#events.close(Error("Chromium context closed"));
  }
  close() {
    if (!this.#closed) this.#closing = browserInternal.get(this.#browser).release(this.#id);
    return this.#closing ?? Promise.resolve();
  }
}

export const chromium = { launch: Browser.launch };
