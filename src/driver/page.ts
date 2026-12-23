import { copyFile } from "node:fs/promises";
import { basename } from "node:path";
import type { BrowserContext } from "./browser";
import { installClock } from "./clock";
import { Events } from "./events";
import {
  BrowserRequest,
  BrowserResponse,
  isRouteHandled,
  matchingRoute,
  type PausedRequest,
  Route,
  type RoutingRule,
  removeRoute,
  routingRule,
  type UrlPattern,
  urlMatcher,
} from "./http";
import { Keyboard, Mouse } from "./input";
import { contextInternal, handleInternal, pageInternal } from "./internal";
import { Locator } from "./locator";
import { type DevTools, until } from "./protocol";
import {
  missingSelectError,
  type Query,
  type RoleOptions,
  selectInstallScript,
  type Text,
} from "./query";

export type PageConnection = <Result = Record<string, unknown>>(
  method: string,
  params?: Record<string, unknown>,
  timeout?: number,
) => Promise<Result>;
export type LoadState = "commit" | "domcontentloaded" | "load" | "networkidle";
export type Viewport = { width: number; height: number };
export type FilePayload = { name: string; mimeType?: string; buffer: Uint8Array };
export type Files = string | string[] | FilePayload | FilePayload[];
export type APIResponse = {
  status: () => number;
  ok: () => boolean;
  headers: () => Record<string, string>;
  body: () => Promise<Buffer>;
  text: () => Promise<string>;
  json: () => Promise<unknown>;
};
type Point = { x: number; y: number };
type Rectangle = Point & Viewport;
export type ScreenshotOptions = {
  path?: string;
  fullPage?: boolean;
  animations?: "disabled" | "allow";
  type?: "png" | "jpeg";
  omitBackground?: boolean;
  clip?: Rectangle;
  timeout?: number;
};
interface Frame {
  id: string;
  parentId?: string;
  url: string;
  urlFragment?: string;
}
interface Remote<T> {
  result: { value?: T; objectId?: string; description?: string };
  exceptionDetails?: { text: string; exception?: { description: string } };
}
function accepted<T>(reply: Remote<T>) {
  if (reply.exceptionDetails)
    throw Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text);
  return reply.result;
}

function blockServiceWorkerRegistration() {
  if (typeof ServiceWorkerContainer === "undefined") return;
  ServiceWorkerContainer.prototype.register = async () => {
    throw new DOMException("Play0 blocked service worker registration", "NotAllowedError");
  };
}

function resourceMatcher<T extends BrowserRequest | BrowserResponse>(
  match: string | RegExp | ((value: T) => boolean),
): (value: T) => boolean {
  if (typeof match === "function") return match;
  const matches = urlMatcher(match);
  return (value) => matches(value.url());
}

export class Handle<Value = unknown> {
  readonly #cdp: PageConnection;
  readonly #id: string;
  constructor(cdp: PageConnection, id: string) {
    this.#cdp = cdp;
    this.#id = id;
    handleInternal.set(this, {
      id,
      assertOwner: (owner) => {
        if (this.#cdp !== owner) throw Error("Handle belongs to another page");
      },
      dispatch: (type, init) => this.#dispatch(type, init),
    });
  }
  async evaluate<T, A = undefined>(
    fn: (value: Value, arg: A) => T,
    arg?: A | Handle<A>,
  ): Promise<Awaited<T>> {
    if (arg instanceof Handle) handleInternal.get(arg).assertOwner(this.#cdp);
    const output = await this.#cdp<Remote<Awaited<T>>>("Runtime.callFunctionOn", {
      objectId: this.#id,
      functionDeclaration: `function(arg) {return (${fn.toString()})(this, arg)}`,
      arguments: [
        arg instanceof Handle ? { objectId: handleInternal.get(arg).id } : { value: arg },
      ],
      awaitPromise: true,
      returnByValue: true,
    });
    return accepted(output).value as Awaited<T>;
  }
  async dispose() {
    await this.#cdp("Runtime.releaseObject", { objectId: this.#id });
  }
  async #dispatch(type: string, init: Record<string, unknown>) {
    const options: Record<string, unknown> = {};
    const handles: [string, Handle][] = [];
    for (const [key, value] of Object.entries(init)) {
      if (value instanceof Handle) {
        handleInternal.get(value).assertOwner(this.#cdp);
        handles.push([key, value]);
      } else options[key] = value;
    }
    await this.#cdp("Runtime.callFunctionOn", {
      objectId: this.#id,
      functionDeclaration: function (
        this: EventTarget,
        kind: string,
        options: Record<string, unknown>,
        keys: string[],
        ...values: unknown[]
      ) {
        keys.forEach((key, index) => {
          options[key] = values[index];
        });
        const Ctor = kind.startsWith("pointer")
          ? PointerEvent
          : /^(mouse|click)/.test(kind)
            ? MouseEvent
            : kind.startsWith("key")
              ? KeyboardEvent
              : kind.startsWith("drag") || kind === "drop"
                ? DragEvent
                : Event;
        this.dispatchEvent(
          new Ctor(kind, { bubbles: true, cancelable: true, composed: true, ...options }),
        );
      }.toString(),
      arguments: [
        { value: type },
        { value: options },
        { value: handles.map(([key]) => key) },
        ...handles.map(([, handle]) => ({ objectId: handleInternal.get(handle).id })),
      ],
    }).then((result) => accepted(result as unknown as Remote<undefined>));
  }
}

type DialogData = { message: string; type: string; defaultPrompt: string };
export class Dialog {
  private readonly cdp: PageConnection;
  private readonly data: DialogData;
  constructor(cdp: PageConnection, data: DialogData) {
    this.cdp = cdp;
    this.data = data;
  }
  message() {
    return this.data.message;
  }
  type() {
    return this.data.type;
  }
  defaultValue() {
    return this.data.defaultPrompt;
  }
  async accept(promptText?: string) {
    await this.cdp("Page.handleJavaScriptDialog", { accept: true, promptText });
  }
  async dismiss() {
    await this.cdp("Page.handleJavaScriptDialog", { accept: false });
  }
}

export class Download {
  private readonly destination: string;
  private readonly name: string;
  private readonly complete: Promise<void>;
  private readonly cancelDownload: () => Promise<void>;
  constructor(
    destination: string,
    name: string,
    complete: Promise<void>,
    cancel: () => Promise<void>,
  ) {
    this.destination = destination;
    this.name = name;
    this.complete = complete;
    this.cancelDownload = cancel;
  }
  suggestedFilename() {
    return this.name;
  }
  async path() {
    await this.complete;
    return this.destination;
  }
  async saveAs(path: string) {
    await copyFile(await this.path(), path);
  }
  async cancel() {
    await this.cancelDownload();
    await this.complete.catch(() => {});
  }
}

export type PageEvents = {
  pageerror: Error;
  console: { type: () => string; text: () => string };
  request: BrowserRequest;
  response: BrowserResponse;
  dialog: Dialog;
  filechooser: { setFiles: (files: Files) => Promise<void> };
  download: Download;
  domcontentloaded: Page;
  load: Page;
  popup: Page;
  close: Page;
};

type InternalPageEvents = PageEvents & { commit: string };

export class Page {
  readonly keyboard: Keyboard;
  readonly mouse: Mouse;
  readonly request: { get: (value: string) => Promise<APIResponse> } = {
    get: async (value: string) => {
      const url = new URL(value, this.#url);
      if (url.origin !== new URL(this.#url).origin)
        throw Error("Request URLs must match the page origin");
      const result = await this.evaluate(async (url) => {
        const response = await fetch(url);
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (bytes.length > 25 * 1024 * 1024) throw Error("Response body exceeds the 25 MiB limit");
        let contents = "";
        for (let offset = 0; offset < bytes.length; offset += 8192)
          contents += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
        return {
          status: response.status,
          headers: Object.fromEntries(response.headers),
          body: btoa(contents),
        };
      }, url.href);
      const bytes = Buffer.from(result.body, "base64");
      return {
        status: () => result.status,
        ok: () => result.status >= 200 && result.status < 300,
        headers: () => result.headers,
        body: async () => bytes,
        text: async () => bytes.toString(),
        json: async () => JSON.parse(bytes.toString()),
      };
    },
  };
  readonly clock = {
    install: async (options: { time?: number | string | Date } = {}) => {
      const initial = options.time === undefined ? null : new Date(options.time).getTime();
      const source = `(${installClock.toString()})(${JSON.stringify(initial)})`;
      await this.addInitScript(source);
      await this.evaluate(source);
    },
    fastForward: (ms: number) => this.#advanceClock(ms, true),
    runFor: (ms: number) => this.#advanceClock(ms, false),
    pause: () => this.#advanceClock(0, false, true),
  };
  #events = new Events<InternalPageEvents>((key, enabled) => {
    if (key === "filechooser" && !this.#closed)
      void this.#connection("Page.setInterceptFileChooserDialog", { enabled }).catch(() => {});
  });
  #unsubscribers: (() => void)[] = [];
  #requests = new Map<
    string,
    {
      data: ConstructorParameters<typeof BrowserRequest>[0];
      navigation: boolean;
      mainDocument: boolean;
      request?: BrowserRequest;
      completion?: Promise<Error | null>;
      finish?: (result: Error | null) => void;
    }
  >();
  #navigationResponse: BrowserResponse | null = null;
  #routes: RoutingRule[] = [];
  #pendingRoutes = new Set<Promise<void>>();
  #responses = new Events<{ paused: PausedRequest }>();
  #fetchEnabled = false;
  #fetchChain: Promise<unknown> = Promise.resolve();
  #url = "about:blank";
  #frame = "";
  #navigation = 0;
  #timeout = 5000;
  #closed = false;
  #viewport: Viewport;
  #navigating = false;
  readonly #cdp: DevTools;
  readonly #owner: BrowserContext;
  readonly #targetId: string;
  readonly #sessionId: string;
  readonly #connection: PageConnection;

  constructor(cdp: DevTools, owner: BrowserContext, targetId: string, sessionId: string) {
    this.#cdp = cdp;
    this.#owner = owner;
    this.#targetId = targetId;
    this.#sessionId = sessionId;
    this.#connection = (method, params, timeout) =>
      this.#closed
        ? Promise.reject(Error("Chromium page closed"))
        : cdp.send(method, params, sessionId, timeout);
    this.keyboard = new Keyboard(this.#connection);
    this.mouse = new Mouse(this.#connection);
    this.#viewport = contextInternal.get(owner).options.viewport ?? { width: 1280, height: 720 };
    pageInternal.set(this, {
      connection: this.#connection,
      targetId,
      sessionId,
      frameId: () => this.#frame,
      emit: (type, value) => this.#emit(type, value),
      initialize: () => this.#initialize(),
      enableRoutes: () => this.#enableRoutes(),
      syncRoutes: () => this.#syncRoutes(),
      evaluateExpression: (expr) => this.#evaluateExpression(expr),
      evaluateQuery: (expr) => this.#runWithSelect(() => this.#evaluateExpression(expr)),
      evaluateQueryHandle: (expr) => this.#runWithSelect(() => this.evaluateHandle(expr)),
      setInputFiles: (target, files) => this.#setInputFiles(target, files),
      detached: () => this.#detached(),
    });
  }
  get timeout() {
    return this.#timeout;
  }
  setDefaultTimeout(timeout: number) {
    this.#timeout = timeout;
  }
  url() {
    return this.#url;
  }
  isClosed() {
    return this.#closed;
  }
  context() {
    return this.#owner;
  }
  viewportSize() {
    return this.#viewport;
  }
  #emit<K extends keyof PageEvents>(type: K, value: PageEvents[K]) {
    this.#events.emit(type, value as InternalPageEvents[K], (error) => {
      if (type !== "pageerror") this.#events.emit("pageerror", error);
    });
  }
  #watch<Event extends object>(method: string, callback: (event: Event) => void) {
    this.#unsubscribers.push(this.#cdp.on<Event>(method, callback, this.#sessionId));
  }
  #commit(url: string) {
    this.#navigation++;
    this.#url = url;
    this.#events.emit("commit", url);
  }
  async #initialize() {
    this.#watch<{ frame: Frame }>("Page.frameNavigated", ({ frame }) => {
      if (frame.parentId) return;
      this.#frame = frame.id;
      this.#commit(frame.url + (frame.urlFragment ?? ""));
    });
    this.#watch<{ frameId: string; url: string }>(
      "Page.navigatedWithinDocument",
      ({ frameId, url }) => {
        if (frameId === this.#frame) this.#commit(url);
      },
    );
    this.#watch("Page.domContentEventFired", () => this.#emit("domcontentloaded", this));
    this.#watch("Page.loadEventFired", () => this.#emit("load", this));
    this.#watch<{ exceptionDetails: { text: string; exception?: { description?: string } } }>(
      "Runtime.exceptionThrown",
      ({ exceptionDetails }) =>
        this.#emit(
          "pageerror",
          Error(exceptionDetails.exception?.description ?? exceptionDetails.text),
        ),
    );
    this.#watch<{ type: string; args: Array<{ value?: unknown; description?: string }> }>(
      "Runtime.consoleAPICalled",
      ({ type, args }) =>
        this.#emit("console", {
          type: () => type,
          text: () => args.map((arg) => arg.description ?? String(arg.value)).join(" "),
        }),
    );
    this.#watch<{
      requestId: string;
      frameId?: string;
      request: ConstructorParameters<typeof BrowserRequest>[0];
      type: string;
      redirectResponse?: ConstructorParameters<typeof BrowserResponse>[1]["response"];
    }>("Network.requestWillBeSent", (event) => {
      if (event.redirectResponse)
        this.#observeResponse({
          requestId: event.requestId,
          response: event.redirectResponse,
          redirect: true,
        });
      this.#requests.get(event.requestId)?.finish?.(null);
      const navigation = event.type === "Document";
      const entry: {
        data: ConstructorParameters<typeof BrowserRequest>[0];
        navigation: boolean;
        mainDocument: boolean;
        request?: BrowserRequest;
        completion?: Promise<Error | null>;
        finish?: (result: Error | null) => void;
      } = {
        data: event.request,
        navigation,
        mainDocument: navigation && event.frameId === this.#frame,
      };
      this.#requests.set(event.requestId, entry);
      if (this.#events.has("request")) {
        entry.request = new BrowserRequest(event.request, navigation);
        this.#emit("request", entry.request);
      }
    });
    this.#watch<ConstructorParameters<typeof BrowserResponse>[1]>(
      "Network.responseReceived",
      (event) => this.#observeResponse(event),
    );
    for (const event of ["Network.loadingFinished", "Network.loadingFailed"])
      this.#watch<{ requestId: string; errorText?: string }>(event, ({ requestId, errorText }) => {
        this.#requests.get(requestId)?.finish?.(errorText ? Error(errorText) : null);
        this.#requests.delete(requestId);
      });
    this.#watch<PausedRequest>("Fetch.requestPaused", (event) => {
      if (event.responseStatusCode !== undefined || event.responseErrorReason !== undefined)
        this.#responses.emit("paused", event);
      else {
        const task = this.#route(event);
        this.#pendingRoutes.add(task);
        void task.finally(() => {
          this.#pendingRoutes.delete(task);
          void this.#syncRoutes();
        });
      }
    });
    this.#watch<ConstructorParameters<typeof Dialog>[1]>(
      "Page.javascriptDialogOpening",
      (event) => {
        const dialog = new Dialog(this.#connection, event);
        if (this.#events.has("dialog")) this.#emit("dialog", dialog);
        else if (event.type === "beforeunload" && this.#navigating)
          void dialog.accept().catch(() => {});
        else void dialog.dismiss().catch(() => {});
      },
    );
    this.#watch<{ backendNodeId?: number }>("Page.fileChooserOpened", ({ backendNodeId }) => {
      if (backendNodeId)
        this.#emit("filechooser", {
          setFiles: (files) => this.#setInputFiles({ backendNodeId }, files),
        });
    });
    const owner = contextInternal.get(this.#owner);
    const options = owner.options;
    const setup: Promise<unknown>[] = [
      this.#connection("Page.enable"),
      this.#connection("Runtime.enable"),
      this.#connection("Network.enable", { maxPostDataSize: 25 * 1024 * 1024 }),
      // Runtime.evaluate would wait for a paused popup to resume.
      this.#connection("Page.addScriptToEvaluateOnNewDocument", {
        source: selectInstallScript,
        runImmediately: true,
      }),
      options.viewport === null ? this.#readNativeViewport() : this.setViewportSize(this.#viewport),
    ];
    const frameTree = this.#connection<{ frameTree: { frame: Frame } }>("Page.getFrameTree");
    setup.push(frameTree);
    if (options.ignoreHTTPSErrors)
      setup.push(this.#connection("Security.setIgnoreCertificateErrors", { ignore: true }));
    if (options.javaScriptEnabled === false)
      setup.push(this.#connection("Emulation.setScriptExecutionDisabled", { value: true }));
    if (options.serviceWorkers === "block") {
      // Bypassing workers affects fetches only. Block registration before app scripts run.
      setup.push(
        this.#connection("Network.setBypassServiceWorker", { bypass: true }),
        this.#connection("Page.addScriptToEvaluateOnNewDocument", {
          source: expression(blockServiceWorkerRegistration),
          runImmediately: true,
        }),
      );
    }
    if (options.timezoneId)
      setup.push(
        this.#connection("Emulation.setTimezoneOverride", { timezoneId: options.timezoneId }),
      );
    if (options.locale) {
      setup.push(
        this.#connection("Emulation.setLocaleOverride", {
          locale: options.locale.replaceAll("-", "_"),
        }),
        this.#connection("Network.setExtraHTTPHeaders", {
          headers: { "Accept-Language": options.locale },
        }),
      );
    }
    if (options.colorScheme || options.reducedMotion) setup.push(this.emulateMedia(options));
    if (options.hasTouch)
      setup.push(this.#connection("Emulation.setTouchEmulationEnabled", { enabled: true }));
    for (const source of owner.initScripts) setup.push(this.addInitScript(source));
    if (owner.routes.length) setup.push(this.#enableRoutes());
    await Promise.all(setup);
    const { frame } = (await frameTree).frameTree;
    this.#frame = frame.id;
    this.#url = frame.url + (frame.urlFragment ?? "");
  }
  #hasRoutes() {
    return this.#routes.length > 0 || contextInternal.get(this.#owner).routes.length > 0;
  }
  async #enableRoutes() {
    if (this.#fetchEnabled) {
      await this.#fetchChain;
      return;
    }
    this.#fetchEnabled = true;
    const task = this.#fetchChain
      .catch(() => {})
      .then(() =>
        this.#connection("Fetch.enable", { patterns: [{ urlPattern: "*" }] }).catch((error) => {
          this.#fetchEnabled = false;
          throw error;
        }),
      );
    this.#fetchChain = task;
    await task;
  }
  async #syncRoutes() {
    if (this.#closed || !this.#fetchEnabled || this.#hasRoutes() || this.#pendingRoutes.size > 0)
      return;
    this.#fetchEnabled = false;
    const task = this.#fetchChain
      .catch(() => {})
      .then(async () => {
        if (this.#closed || this.#fetchEnabled || this.#hasRoutes() || this.#pendingRoutes.size > 0)
          return;
        await this.#connection("Fetch.disable").catch(() => {});
      });
    this.#fetchChain = task;
    await task;
  }
  #observeResponse(event: ConstructorParameters<typeof BrowserResponse>[1]) {
    const entry = this.#requests.get(event.requestId);
    if (!entry) return;
    const owner = contextInternal.get(this.#owner);
    const pageListens = this.#events.has("response");
    const contextListens = owner.hasResponseListeners();
    if (!entry.mainDocument && !pageListens && !contextListens) return;
    entry.request ??= new BrowserRequest(entry.data, entry.navigation);
    if (!entry.completion) {
      const { promise, resolve } = Promise.withResolvers<Error | null>();
      entry.completion = promise;
      entry.finish = resolve;
    }
    const response = new BrowserResponse(this.#connection, event, entry.request, entry.completion);
    if (entry.mainDocument) this.#navigationResponse = response;
    if (pageListens) this.#emit("response", response);
    if (contextListens) owner.observeResponse(response);
  }
  /** Page handlers run newest first, before context handlers. Use route.fallback() to defer. */
  async route(match: UrlPattern, handle: RoutingRule["handle"], options: { times?: number } = {}) {
    this.#routes.push(routingRule(match, handle, options.times));
    await this.#enableRoutes();
  }
  unroute(match: UrlPattern, handle?: RoutingRule["handle"]) {
    removeRoute(this.#routes, match, handle);
    void this.#syncRoutes();
  }
  async clearRoutes() {
    this.#routes.length = 0;
    await Promise.all(this.#pendingRoutes);
    await this.#syncRoutes();
  }
  async #route(event: PausedRequest) {
    const visited = new Set<RoutingRule>();
    const owner = contextInternal.get(this.#owner);
    const next = async () => {
      const rule =
        matchingRoute(this.#routes, event.request.url, visited) ??
        matchingRoute(owner.routes, event.request.url, visited);
      if (!rule) return route.continue();
      visited.add(rule);
      await rule.handle(route);
    };
    const route = new Route(
      this.#connection,
      event,
      () =>
        this.#responses.wait(
          "paused",
          ({ requestId }) => requestId === event.requestId,
          this.#timeout,
        ),
      next,
    );
    try {
      await next();
    } catch (error) {
      if (this.#closed) return;
      if (
        isRouteHandled(route) &&
        error instanceof Error &&
        error.message === "Invalid InterceptionId."
      )
        return;
      this.#emit("pageerror", error instanceof Error ? error : Error(String(error)));
      if (!isRouteHandled(route)) await route.abort().catch(() => {});
    }
  }
  on<K extends keyof PageEvents>(key: K, listener: (value: PageEvents[K]) => unknown) {
    return this.#events.on(key, listener);
  }
  once<K extends keyof PageEvents>(key: K, listener: (value: PageEvents[K]) => unknown) {
    return this.#events.once(key, listener);
  }
  /** Start waiting before triggering the event. Other pending events reject on page close. */
  waitForEvent<K extends keyof PageEvents>(key: K, options: { timeout?: number } = {}) {
    return this.#events.wait(key, () => true, options.timeout ?? this.#timeout);
  }
  waitForResponse(
    match: string | RegExp | ((response: BrowserResponse) => boolean),
    options: { timeout?: number } = {},
  ) {
    return this.#events.wait("response", resourceMatcher(match), options.timeout ?? this.#timeout);
  }
  waitForRequest(
    match: string | RegExp | ((request: BrowserRequest) => boolean),
    options: { timeout?: number } = {},
  ) {
    return this.#events.wait("request", resourceMatcher(match), options.timeout ?? this.#timeout);
  }
  async waitForURL(match: UrlPattern, options: { timeout?: number; waitUntil?: LoadState } = {}) {
    const matches = urlMatcher(match);
    const url = matches(this.#url)
      ? this.#url
      : await this.#events.wait(
          "commit",
          matches,
          options.timeout ?? this.#timeout,
          `Page URL did not match ${String(match)}`,
        );
    await this.waitForLoadState(options.waitUntil, options);
    return url;
  }
  /** Navigate the main frame and return its response, or null for a same-document change. */
  async goto(
    url: string,
    options: { waitUntil?: LoadState; timeout?: number } = {},
  ): Promise<BrowserResponse | null> {
    const target = new URL(url, contextInternal.get(this.#owner).options.baseURL).href;
    const previous = this.#navigation;
    this.#navigationResponse = null;
    this.#navigating = true;
    try {
      const result = await this.#connection<{ errorText?: string; loaderId?: string }>(
        "Page.navigate",
        { url: target },
        options.timeout ?? this.#timeout,
      );
      if (result.errorText) throw Error(`Browser navigation failed: ${result.errorText}`);
      // Page.navigate may reply before the main frame switches to the new document.
      if (previous === this.#navigation && (result.loaderId || target !== this.#url))
        await this.#events.wait(
          "commit",
          () => true,
          options.timeout ?? this.#timeout,
          `Navigation to ${target} did not commit`,
        );
      await this.waitForLoadState(options.waitUntil, options);
      return this.#navigationResponse;
    } finally {
      this.#navigating = false;
    }
  }
  async reload(options: { waitUntil?: LoadState; timeout?: number } = {}) {
    const previous = this.#navigation;
    this.#navigating = true;
    try {
      await this.#connection("Page.reload", {}, options.timeout ?? this.#timeout);
      if (previous === this.#navigation)
        await this.#events.wait(
          "commit",
          () => true,
          options.timeout ?? this.#timeout,
          "Page reload did not commit",
        );
      await this.waitForLoadState(options.waitUntil, options);
    } finally {
      this.#navigating = false;
    }
  }
  async #history(direction: number) {
    await this.waitForLoadState("domcontentloaded");
    const history = await this.#connection<{
      currentIndex: number;
      entries: Array<{ id: number; url: string }>;
    }>("Page.getNavigationHistory");
    const entry = history.entries[history.currentIndex + direction];
    if (!entry) return;
    await this.#connection("Page.navigateToHistoryEntry", { entryId: entry.id });
    await this.waitForURL(entry.url);
  }
  goBack() {
    return this.#history(-1);
  }
  goForward() {
    return this.#history(1);
  }
  async waitForLoadState(state: LoadState = "load", options: { timeout?: number } = {}) {
    // This method observes the current document. Navigation waits for its own commit.
    if (this.#closed) throw Error("Chromium page closed");
    if (state === "commit") return;
    await this.waitForFunction(
      (wanted) =>
        document.readyState === "complete" ||
        // "interactive" is set before deferred modules have run.
        (wanted === "domcontentloaded" &&
          (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming)
            ?.domContentLoadedEventEnd > 0),
      state,
      options,
    );
    if (state === "networkidle")
      await until(
        () => this.#requests.size,
        (count) => count === 0,
        options.timeout ?? this.#timeout,
        "Network remained active",
      );
  }
  async #readNativeViewport() {
    const { cssLayoutViewport } = await this.#connection<{
      cssLayoutViewport: { clientWidth: number; clientHeight: number };
    }>("Page.getLayoutMetrics");
    this.#viewport = {
      width: cssLayoutViewport.clientWidth,
      height: cssLayoutViewport.clientHeight,
    };
  }
  async setViewportSize(size: Viewport) {
    const options = contextInternal.get(this.#owner).options;
    await this.#connection("Emulation.setDeviceMetricsOverride", {
      ...size,
      mobile: options.isMobile ?? false,
      deviceScaleFactor: options.deviceScaleFactor ?? 1,
    });
    this.#viewport = size;
  }
  async emulateMedia(options: {
    colorScheme?: "light" | "dark" | "no-preference";
    reducedMotion?: "reduce" | "no-preference";
  }) {
    await this.#connection("Emulation.setEmulatedMedia", {
      features: [
        ...(options.colorScheme
          ? [{ name: "prefers-color-scheme", value: options.colorScheme }]
          : []),
        ...(options.reducedMotion
          ? [{ name: "prefers-reduced-motion", value: options.reducedMotion }]
          : []),
      ],
    });
  }
  async bringToFront() {
    await this.#connection("Page.bringToFront");
  }
  async awaitReady() {
    await this.waitForLoadState();
  }
  async setContent(html: string, options: { waitUntil?: LoadState; timeout?: number } = {}) {
    await this.#connection("Page.setDocumentContent", { frameId: this.#frame, html });
    await this.waitForLoadState(options.waitUntil, options);
  }
  content() {
    return this.evaluate(() => document.documentElement.outerHTML);
  }
  async addInitScript<A = undefined>(
    fn: string | ((arg: A) => unknown) | { content: string },
    arg?: A,
  ) {
    const source = typeof fn === "object" ? fn.content : expression(fn, arg);
    await this.#connection("Page.addScriptToEvaluateOnNewDocument", { source });
  }
  async addScriptTag(options: { content?: string; url?: string; path?: string; type?: string }) {
    const content = options.path ? await Bun.file(options.path).text() : options.content;
    await this.evaluate(
      async ({ content, url, type }) => {
        const script = document.createElement("script");
        if (type) script.type = type;
        const loaded = url
          ? new Promise<void>((resolve, reject) => {
              script.onload = () => resolve();
              script.onerror = () => reject(Error("Could not load script tag"));
            })
          : null;
        if (url) script.src = url;
        else script.textContent = content ?? "";
        document.head.append(script);
        await loaded;
      },
      { content, url: options.url, type: options.type },
    );
  }
  /** Execute in Chromium. Pass a serializable argument or a handle owned by this page. */
  async evaluate<R, A = undefined>(
    fn: string | ((arg: A) => R),
    arg?: A | Handle<A>,
  ): Promise<Awaited<R>> {
    if (typeof fn === "string") return this.#evaluateExpression<Awaited<R>>(fn);
    if (arg instanceof Handle) {
      handleInternal.get(arg).assertOwner(this.#connection);
      return arg.evaluate(fn);
    }
    return this.#evaluateExpression<Awaited<R>>(expression(fn, arg));
  }
  async #runWithSelect<R>(run: () => Promise<R>): Promise<R> {
    try {
      return await run();
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes(missingSelectError)) throw error;
      await this.#evaluateExpression(selectInstallScript);
      return run();
    }
  }
  async #evaluateExpression<R>(expression: string): Promise<R> {
    const result = await this.#connection<Remote<R>>("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    return accepted(result).value as R;
  }
  async evaluateHandle<R = unknown, A = undefined>(fn: string | ((arg: A) => R), arg?: A) {
    const result = await this.#connection<Remote<undefined>>("Runtime.evaluate", {
      expression: expression(fn, arg),
      awaitPromise: true,
      returnByValue: false,
    });
    const { objectId } = accepted(result);
    if (!objectId) throw Error("Browser expression returned no object");
    return new Handle<Awaited<R>>(this.#connection, objectId);
  }
  /** Poll for a truthy result every 20 ms by default. Use "raf" to wait for animation frames. */
  waitForFunction<R, A = undefined>(
    fn: (arg: A) => R,
    arg?: A | Handle<A>,
    options: { timeout?: number; polling?: number | "raf" } = {},
  ) {
    return until(
      () => this.evaluate(fn, arg),
      Boolean,
      options.timeout ?? this.#timeout,
      "Browser condition did not become true",
      options.polling === "raf"
        ? () =>
            this.evaluate(
              () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
            )
        : options.polling,
    );
  }
  waitForTimeout(ms: number) {
    return Bun.sleep(ms);
  }
  async #advanceClock(ms: number, skip: boolean, freeze = false) {
    if (!Number.isSafeInteger(ms) || ms < 0) throw Error("Invalid clock advance");
    await this.evaluate(
      ({ ms, skip, freeze }) => {
        const clock = (
          globalThis as typeof globalThis & {
            __play0Clock?: (duration: number, skip: boolean, freeze: boolean) => Promise<void>;
          }
        ).__play0Clock;
        if (!clock) throw Error("Install the test clock with page.clock.install() first");
        return clock(ms, skip, freeze);
      },
      { ms, skip, freeze },
    );
  }
  async #setInputFiles(target: { objectId: string } | { backendNodeId: number }, files: Files) {
    const selected = Array.isArray(files) ? files : [files];
    // Chromium can leave the selection intact for an empty path list. Assign an empty FileList below.
    if (selected.length && selected.every((file) => typeof file === "string")) {
      await this.#connection("DOM.setFileInputFiles", { ...target, files: selected });
      return;
    }
    const payload = selected.map((file) => {
      if (typeof file === "string")
        throw Error("Choose either file paths or in-memory file objects");
      const { name, mimeType, buffer } = file;
      if (basename(name) !== name || name === "." || name === ".." || !name)
        throw Error("Invalid upload filename");
      return { name, mimeType, bytes: Buffer.from(buffer).toString("base64") };
    });
    const resolved =
      "objectId" in target
        ? null
        : await this.#connection<{
            object: { objectId: string };
          }>("DOM.resolveNode", target);
    const id = resolved?.object.objectId ?? ("objectId" in target ? target.objectId : null);
    if (!id) throw Error("Could not resolve the file input");
    const input = new Handle<HTMLInputElement>(this.#connection, id);
    try {
      await input.evaluate((node, files) => {
        const transfer = new DataTransfer();
        for (const { name, mimeType, bytes } of files) {
          const decoded = atob(bytes);
          const data = new Uint8Array(decoded.length);
          for (let i = 0; i < data.length; i++) data[i] = decoded.charCodeAt(i);
          transfer.items.add(
            new File([data], name, mimeType === undefined ? undefined : { type: mimeType }),
          );
        }
        node.files = transfer.files;
        node.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
        node.dispatchEvent(new Event("change", { bubbles: true }));
      }, payload);
    } finally {
      if (resolved) await input.dispose();
    }
  }
  async screenshot(options: ScreenshotOptions = {}) {
    if (options.animations !== "disabled") return this.#capture(options);
    const paused = await this.evaluateHandle(() => {
      const animations = document.getAnimations().filter((a) => a.playState === "running");
      for (const animation of animations) animation.pause();
      return animations;
    });
    try {
      return await this.#capture(options);
    } finally {
      await paused
        .evaluate((animations) => {
          for (const animation of animations)
            if (animation.playState === "paused") animation.play();
        })
        .finally(() => paused.dispose());
    }
  }
  async #capture(options: ScreenshotOptions) {
    let clip = options.clip;
    if (!clip && options.fullPage) {
      // In quirks mode the root element can report only the viewport dimensions.
      const { cssContentSize } = await this.#connection<{ cssContentSize: Rectangle }>(
        "Page.getLayoutMetrics",
      );
      clip = cssContentSize;
    }
    if (options.omitBackground)
      await this.#connection("Emulation.setDefaultBackgroundColorOverride", {
        color: { r: 0, g: 0, b: 0, a: 0 },
      });
    try {
      const { data } = await this.#connection<{ data: string }>(
        "Page.captureScreenshot",
        {
          format: options.type ?? "png",
          captureBeyondViewport: Boolean(clip),
          clip: clip && { ...clip, scale: 1 },
        },
        options.timeout,
      );
      const bytes = Buffer.from(data, "base64");
      if (options.path) await Bun.write(options.path, bytes);
      return bytes;
    } finally {
      if (options.omitBackground)
        await this.#connection("Emulation.setDefaultBackgroundColorOverride");
    }
  }
  locator(selector: string, options?: Parameters<Locator["locator"]>[1]) {
    return this.#query().locator(selector, options);
  }
  #query(query: Query[] = []) {
    return new Locator(this, query);
  }
  getByTestId(id: string) {
    return this.#query().getByTestId(id);
  }
  getByPlaceholder(text: Text, options?: { exact?: boolean }) {
    return this.#query().getByPlaceholder(text, options);
  }
  getByRole(role: string, options?: RoleOptions) {
    return this.#query().getByRole(role, options);
  }
  getByText(text: Text, options?: { exact?: boolean }) {
    return this.#query().getByText(text, options);
  }
  getByLabel(text: Text, options?: { exact?: boolean }) {
    return this.#query().getByLabel(text, options);
  }
  getByAltText(text: Text, options?: { exact?: boolean }) {
    return this.#query().getByAltText(text, options);
  }
  getByTitle(text: Text, options?: { exact?: boolean }) {
    return this.#query().getByTitle(text, options);
  }
  async waitForSelector(selector: string, options?: Parameters<Locator["waitFor"]>[0]) {
    await this.locator(selector).waitFor(options);
  }
  async close() {
    if (this.#closed) return;
    const closing = this.#cdp.send("Target.closeTarget", { targetId: this.#targetId });
    this.#detached();
    await closing;
  }
  #detached() {
    if (this.#closed) return;
    this.#closed = true;
    this.#emit("close", this);
    for (const off of this.#unsubscribers) off();
    this.#events.close(Error("Chromium page closed"));
    this.#responses.close(Error("Chromium page closed"));
    for (const entry of this.#requests.values()) entry.finish?.(Error("Chromium page closed"));
    this.#requests.clear();
    this.#cdp.detach(this.#sessionId);
  }
}

export function expression<A>(fn: string | ((arg: A) => unknown), arg?: A) {
  return typeof fn === "string" ? fn : `(${fn.toString()})(${JSON.stringify(arg)})`;
}
