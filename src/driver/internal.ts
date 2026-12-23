import type { Browser, BrowserContext, BrowserContextOptions } from "./browser";
import type { BrowserResponse, RoutingRule } from "./http";
import type { Locator } from "./locator";
import type { Files, Handle, Page, PageConnection, PageEvents } from "./page";
import type { DevTools } from "./protocol";
import type { Query } from "./query";

export interface BrowserInternal {
  readonly cdp: DevTools;
  readonly directory: string;
  release(id: string): Promise<void>;
}

export interface ContextInternal {
  readonly browser: Browser;
  readonly id: string;
  readonly options: BrowserContextOptions;
  readonly routes: RoutingRule[];
  readonly initScripts: string[];
  hasResponseListeners(): boolean;
  observeResponse(response: BrowserResponse): void;
  attached(targetId: string, sessionId: string, openerId?: string): void;
  remove(targetId: string): void;
  detached(): void;
}

export interface PageInternal {
  readonly connection: PageConnection;
  readonly targetId: string;
  readonly sessionId: string;
  frameId(): string;
  emit<K extends keyof PageEvents>(type: K, value: PageEvents[K]): void;
  initialize(): Promise<void>;
  enableRoutes(): Promise<void>;
  syncRoutes(): Promise<void>;
  evaluateExpression<R>(expression: string): Promise<R>;
  evaluateQuery<R>(expression: string): Promise<R>;
  evaluateQueryHandle<R>(expression: string): Promise<Handle<Awaited<R>>>;
  setInputFiles(
    target: { objectId: string } | { backendNodeId: number },
    files: Files,
  ): Promise<void>;
  detached(): void;
}

export interface LocatorInternal {
  readonly steps: Query[];
  describe(): string;
  readSingle<R, A = undefined>(
    fn: (node: HTMLElement & HTMLInputElement & HTMLCanvasElement, arg: A) => R,
    arg?: A,
  ): Promise<{ count: number; value?: Awaited<R> }>;
}

export interface HandleInternal {
  readonly id: string;
  assertOwner(cdp: PageConnection): void;
  dispatch(type: string, init: Record<string, unknown>): Promise<void>;
}

function store<K extends object, V>() {
  const map = new WeakMap<K, V>();
  return {
    set(key: K, value: V) {
      map.set(key, value);
    },
    get(key: K): V {
      const value = map.get(key);
      if (!value) throw Error("Internal Play0 state not found");
      return value;
    },
  };
}

export const browserInternal = store<Browser, BrowserInternal>();
export const contextInternal = store<BrowserContext, ContextInternal>();
export const pageInternal = store<Page, PageInternal>();
export const locatorInternal = store<Locator, LocatorInternal>();
export const handleInternal = store<Handle, HandleInternal>();
