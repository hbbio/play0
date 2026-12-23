import type { PageConnection } from "./page";

type RequestData = {
  url: string;
  method: string;
  headers: Record<string, string>;
  postData?: string;
  postDataEntries?: { bytes?: string }[];
};

export class BrowserRequest {
  #headers: Record<string, string> | undefined;
  private readonly data: RequestData;
  private readonly navigation: boolean;
  constructor(data: RequestData, navigation: boolean) {
    this.data = data;
    this.navigation = navigation;
  }
  url() {
    return this.data.url;
  }
  method() {
    return this.data.method;
  }
  headers() {
    this.#headers ??= normalizeHeaders(this.data.headers);
    return this.#headers;
  }
  isNavigationRequest() {
    return this.navigation;
  }
  postData() {
    return this.data.postData ?? this.postDataBuffer()?.toString() ?? null;
  }
  postDataJSON() {
    const data = this.postData();
    return data === null ? null : JSON.parse(data);
  }
  postDataBuffer() {
    if (this.data.postDataEntries)
      return Buffer.concat(
        this.data.postDataEntries.flatMap(({ bytes }) =>
          bytes ? [Buffer.from(bytes, "base64")] : [],
        ),
      );
    return this.data.postData === undefined ? null : Buffer.from(this.data.postData);
  }
}

function normalizeHeaders(headers: Record<string, string>) {
  return Object.fromEntries(
    Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]),
  );
}

type Header = { name: string; value: string };
export type PausedRequest = {
  requestId: string;
  request: RequestData;
  resourceType: string;
  responseStatusCode?: number;
  responseHeaders?: Header[];
  responseErrorReason?: string;
};
export type AbortReason =
  "blockedbyclient" | "failed" | "aborted" | "connectionrefused" | "timedout";

const pausedResponseData = new WeakMap<
  PausedResponse,
  { id: string; headers: readonly Header[] }
>();
const handledRoutes = new WeakMap<Route, () => boolean>();

export function isRouteHandled(route: Route) {
  return handledRoutes.get(route)?.() ?? false;
}

export class PausedResponse {
  #body: Promise<Buffer> | undefined;
  #normalizedHeaders: Record<string, string> | undefined;
  readonly #cdp: PageConnection;
  readonly #id: string;
  readonly #code: number;
  readonly #headers: readonly Header[];
  constructor(cdp: PageConnection, id: string, code: number, headers: Header[]) {
    this.#cdp = cdp;
    this.#id = id;
    this.#code = code;
    this.#headers = headers;
    pausedResponseData.set(this, { id, headers });
  }
  status() {
    return this.#code;
  }
  headers() {
    this.#normalizedHeaders ??= Object.fromEntries(
      this.#headers.map(({ name, value }) => [name.toLowerCase(), value]),
    );
    return this.#normalizedHeaders;
  }
  async text() {
    this.#body ??= this.#cdp<{ body: string; base64Encoded: boolean }>("Fetch.getResponseBody", {
      requestId: this.#id,
    }).then(({ body, base64Encoded }) => Buffer.from(body, base64Encoded ? "base64" : "utf8"));
    return (await this.#body).toString();
  }
  async json() {
    return JSON.parse(await this.text());
  }
}
type Fulfillment = {
  status?: number;
  headers?: Record<string, string>;
  contentType?: string;
  body?: string | Uint8Array;
  json?: unknown;
  path?: string;
  response?: PausedResponse;
};

export class Route {
  #complete = false;
  #fetchStarted = false;
  #request: BrowserRequest | undefined;
  #response: PausedResponse | undefined;
  private readonly cdp: PageConnection;
  private readonly event: PausedRequest;
  private readonly waitForResponse: () => Promise<PausedRequest>;
  private readonly nextHandler: () => Promise<void>;
  constructor(
    cdp: PageConnection,
    event: PausedRequest,
    waitForResponse: () => Promise<PausedRequest>,
    nextHandler: () => Promise<void>,
  ) {
    this.cdp = cdp;
    this.event = event;
    this.waitForResponse = waitForResponse;
    this.nextHandler = nextHandler;
    handledRoutes.set(this, () => this.#complete);
  }
  request() {
    this.#request ??= new BrowserRequest(
      this.event.request,
      this.event.resourceType === "Document",
    );
    return this.#request;
  }
  fallback() {
    if (this.#complete || this.#fetchStarted) throw Error("Browser request was already sent");
    return this.nextHandler();
  }
  #finish(method: string, params: Record<string, unknown>) {
    if (this.#complete) throw Error("Browser request was already handled");
    this.#complete = true;
    const paused = this.#response ? pausedResponseData.get(this.#response) : undefined;
    return this.cdp(method, {
      requestId: paused?.id ?? this.event.requestId,
      ...params,
    }).catch((error: unknown) => {
      if (error instanceof Error && error.message === "Invalid InterceptionId.") return;
      throw error;
    });
  }
  /**
   * Send the request once through Chromium and pause its response.
   * Finish with continue(), fulfill() or abort(). Aborting cannot undo a server write.
   */
  async fetch() {
    if (this.#complete || this.#fetchStarted) throw Error("Browser request was already sent");
    this.#fetchStarted = true;
    const [pause] = await Promise.all([
      this.waitForResponse(),
      this.cdp("Fetch.continueRequest", {
        requestId: this.event.requestId,
        interceptResponse: true,
      }),
    ]);
    if (pause.responseStatusCode === undefined)
      throw Error(`Browser response failed: ${pause.responseErrorReason}`);
    this.#response = new PausedResponse(
      this.cdp,
      pause.requestId,
      pause.responseStatusCode,
      pause.responseHeaders ?? [],
    );
    return this.#response;
  }
  async fulfill(options: Fulfillment = {}) {
    const { response, ...overrides } = options;
    if (response && response !== this.#response) throw Error("Response belongs to another request");
    if (response && Object.keys(overrides).length === 0) {
      await this.#finish("Fetch.continueResponse", {});
      return;
    }
    const headers = new Headers(options.headers);
    const contentType =
      options.contentType ??
      (options.path
        ? Bun.file(options.path).type
        : options.json === undefined
          ? undefined
          : "application/json");
    if (contentType) headers.set("content-type", contentType);
    const body = options.path
      ? await Bun.file(options.path).bytes()
      : options.json === undefined
        ? options.body
        : JSON.stringify(options.json);
    const responseHeaders = response ? (pausedResponseData.get(response)?.headers ?? []) : [];
    const original = responseHeaders.filter(
      ({ name }) =>
        !headers.has(name) &&
        (body === undefined || !/^(content-(length|encoding)|transfer-encoding)$/i.test(name)),
    );
    await this.#finish("Fetch.fulfillRequest", {
      responseCode: options.status ?? response?.status() ?? 200,
      responseHeaders: [...original, ...Array.from(headers, ([name, value]) => ({ name, value }))],
      body: body === undefined ? undefined : Buffer.from(body).toString("base64"),
    });
  }
  async continue(options?: {
    url?: string;
    method?: string;
    headers?: Record<string, string>;
    postData?: string | Buffer;
  }) {
    if (this.#response) {
      if (options) throw Error("Browser request already reached the server");
      await this.#finish("Fetch.continueResponse", {});
      return;
    }
    await this.#finish("Fetch.continueRequest", {
      ...options,
      headers:
        options?.headers &&
        Object.entries(options.headers).map(([name, value]) => ({ name, value })),
      postData: options?.postData && Buffer.from(options.postData).toString("base64"),
    });
  }
  async abort(reason?: AbortReason) {
    const errors: Record<AbortReason, string> = {
      blockedbyclient: "BlockedByClient",
      failed: "Failed",
      aborted: "Aborted",
      connectionrefused: "ConnectionRefused",
      timedout: "TimedOut",
    };
    await this.#finish("Fetch.failRequest", {
      errorReason: errors[reason ?? "failed"] ?? "Failed",
    });
  }
}

interface Resource {
  requestId: string;
  redirect?: boolean;
  response: { url: string; status: number; headers: Record<string, string> };
}
export class BrowserResponse {
  #headers: Record<string, string> | undefined;
  private readonly cdp: PageConnection;
  private readonly resource: Resource;
  private readonly source: BrowserRequest;
  private readonly completion: Promise<Error | null>;
  constructor(
    cdp: PageConnection,
    resource: Resource,
    source: BrowserRequest,
    completion: Promise<Error | null>,
  ) {
    this.cdp = cdp;
    this.resource = resource;
    this.source = source;
    this.completion = completion;
  }
  url() {
    return this.resource.response.url;
  }
  status() {
    return this.resource.response.status;
  }
  ok() {
    return this.status() >= 200 && this.status() < 300;
  }
  headers() {
    this.#headers ??= normalizeHeaders(this.resource.response.headers);
    return this.#headers;
  }
  request() {
    return this.source;
  }
  finished() {
    return this.completion;
  }
  async body() {
    // Chromium reuses the request ID for the next hop of a redirect.
    if (this.resource.redirect) throw Error("Response body is unavailable for a redirect");
    const error = await this.finished();
    if (error) throw error;
    const data = await this.cdp<{ body: string; base64Encoded: boolean }>(
      "Network.getResponseBody",
      { requestId: this.resource.requestId },
    );
    return Buffer.from(data.body, data.base64Encoded ? "base64" : "utf8");
  }
  async text() {
    return (await this.body()).toString();
  }
  async json() {
    return JSON.parse(await this.text());
  }
}

/** Match a whole URL. In string patterns, * stops at a slash and ** can span slashes. */
export type UrlPattern = string | RegExp | ((url: URL) => boolean);

export function urlMatcher(pattern: UrlPattern): (url: string) => boolean {
  if (pattern instanceof RegExp) {
    const regex = new RegExp(pattern);
    return (url) => {
      regex.lastIndex = 0;
      return regex.test(url);
    };
  }
  if (typeof pattern === "function") return (url) => pattern(new URL(url));
  if (!pattern.includes("*")) return (url) => pattern === url;
  const parts = pattern
    .split(/(\*+)/)
    .map((part) =>
      part === "*"
        ? "[^/]*"
        : part.startsWith("*")
          ? ".*"
          : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    );
  const glob = new RegExp(`^${parts.join("")}$`);
  return (url) => glob.test(url);
}

export type RoutingRule = {
  match: UrlPattern;
  matches: (url: string) => boolean;
  handle: (route: Route) => unknown;
  times?: number;
};
export function routingRule(
  match: UrlPattern,
  handle: RoutingRule["handle"],
  times?: number,
): RoutingRule {
  return times === undefined
    ? { match, matches: urlMatcher(match), handle }
    : { match, matches: urlMatcher(match), handle, times };
}
export function matchingRoute(rules: RoutingRule[], url: string, visited: Set<RoutingRule>) {
  const index = rules.findLastIndex((item) => !visited.has(item) && item.matches(url));
  const rule = rules[index];
  if (rule?.times !== undefined && --rule.times <= 0) rules.splice(index, 1);
  return rule;
}
export function removeRoute(
  rules: RoutingRule[],
  match: UrlPattern,
  handle?: RoutingRule["handle"],
) {
  for (let i = rules.length - 1; i >= 0; i--) {
    const rule = rules[i];
    if (rule?.match === match && (!handle || rule.handle === handle)) rules.splice(i, 1);
  }
}
