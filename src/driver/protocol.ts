import type { Readable, Writable } from "node:stream";

const maxFrameBytes = 96 * 1024 * 1024;
const maxPending = 128;
const maxTimeout = 2 ** 31 - 1;
type RecordValue = Record<string, unknown>;

export function startTimer(callback: () => void, ms: number) {
  if (ms === Number.POSITIVE_INFINITY) return undefined;
  const delay = Number.isFinite(ms) ? Math.min(maxTimeout, Math.max(0, ms)) : 0;
  return setTimeout(callback, delay);
}

export class BrowserTimeout extends Error {
  override name = "BrowserTimeout";
}

class DevToolsFailure extends Error {}

function isDocumentTransition(error: unknown) {
  return (
    error instanceof DevToolsFailure &&
    /execution context (?:was destroyed|with given id)|inspected target navigated|not attached to an active page/i.test(
      error.message,
    )
  );
}

export class DevTools {
  #next = 0;
  #closed: Error | undefined;
  #chunks: Buffer[] = [];
  #bytes = 0;
  #pending = new Map<
    number,
    {
      session: string | undefined;
      finish: (error: Error | null, result?: unknown) => void;
    }
  >();
  #listeners = new Map<string, Set<(value: RecordValue, session?: string) => void>>();
  #sessionListeners = new Map<
    string,
    Map<string, Set<(value: RecordValue, session?: string) => void>>
  >();

  private readonly input: Writable;

  constructor(input: Writable, output: Readable) {
    this.input = input;
    output.on("data", (buffer: Buffer) => this.#read(buffer));
    output.once("end", () => this.close(Error("Chromium closed its debugging pipe")));
    output.once("error", (error) => this.close(error));
    input.once("error", (error) => this.close(error));
  }

  send<Result = RecordValue>(
    method: string,
    params: RecordValue = {},
    sessionId?: string,
    timeout = 10_000,
  ): Promise<Result> {
    if (this.#closed) return Promise.reject(this.#closed);
    if (this.#pending.size >= maxPending) return Promise.reject(Error("Too many browser commands"));
    const id = ++this.#next;
    const frame = `${JSON.stringify({ id, method, params, sessionId })}\0`;
    const limit = maxFrameBytes - this.input.writableLength;
    if (frame.length * 3 > limit && Buffer.byteLength(frame) > limit)
      return Promise.reject(Error("Browser command exceeds the pipe limit"));
    return new Promise<Result>((resolve, reject) => {
      const finish = (error: Error | null, result?: unknown) => {
        clearTimeout(timer);
        this.#pending.delete(id);
        if (error) reject(error);
        else resolve(result as Result);
      };
      const timer = startTimer(
        () => finish(new BrowserTimeout(`Chromium did not answer ${method}`)),
        timeout,
      );
      this.#pending.set(id, { session: sessionId, finish });
      this.input.write(frame, (error) => {
        if (error) finish(error);
      });
    });
  }

  on<Event extends object>(
    method: string,
    listener: (event: Event, session?: string) => void,
    sessionId?: string,
  ) {
    const callback = (value: RecordValue, session?: string) => listener(value as Event, session);
    if (sessionId !== undefined) {
      let byMethod = this.#sessionListeners.get(sessionId);
      if (!byMethod) {
        byMethod = new Map();
        this.#sessionListeners.set(sessionId, byMethod);
      }
      let listeners = byMethod.get(method);
      if (!listeners) {
        listeners = new Set();
        byMethod.set(method, listeners);
      }
      listeners.add(callback);
      return () => {
        if (listeners.delete(callback) && !listeners.size) {
          byMethod.delete(method);
          if (!byMethod.size) this.#sessionListeners.delete(sessionId);
        }
      };
    }
    let listeners = this.#listeners.get(method);
    if (!listeners) {
      listeners = new Set();
      this.#listeners.set(method, listeners);
    }
    listeners.add(callback);
    return () => {
      if (listeners.delete(callback) && !listeners.size) this.#listeners.delete(method);
    };
  }

  detach(session: string) {
    this.#sessionListeners.delete(session);
    for (const request of this.#pending.values())
      if (request.session === session) request.finish(Error("Chromium page was closed"));
  }

  close(error: Error) {
    if (this.#closed) return;
    this.#closed = error;
    for (const request of this.#pending.values()) request.finish(error);
    this.#listeners.clear();
    this.#sessionListeners.clear();
    this.#chunks.length = 0;
    this.#bytes = 0;
  }

  #read(buffer: Buffer) {
    if (this.#closed) return;
    try {
      let start = 0;
      while (start < buffer.length && !this.#closed) {
        const end = buffer.indexOf(0, start);
        this.#bytes += (end < 0 ? buffer.length : end) - start;
        if (this.#bytes > maxFrameBytes) throw Error("Chromium reply exceeds the pipe limit");
        if (end === -1) {
          this.#chunks.push(start > 0 ? Buffer.from(buffer.subarray(start)) : buffer);
          return;
        }
        // Decode complete frames in place. A UTF-8 character can span chunks.
        let json: string;
        if (this.#chunks.length === 0) json = buffer.toString("utf8", start, end);
        else {
          if (end > start) this.#chunks.push(buffer.subarray(start, end));
          json = Buffer.concat(this.#chunks, this.#bytes).toString();
          this.#chunks.length = 0;
        }
        this.#bytes = 0;
        const message = JSON.parse(json) as {
          id?: number;
          result?: unknown;
          error?: { message: string };
          method?: string;
          params?: RecordValue;
          sessionId?: string;
        };
        if (message.id !== undefined) {
          this.#pending
            .get(message.id)
            ?.finish(
              message.error ? new DevToolsFailure(message.error.message) : null,
              message.result,
            );
        } else if (message.method) {
          const params = message.params ?? {};
          const global = this.#listeners.get(message.method);
          if (global) for (const listener of global) listener(params, message.sessionId);
          if (message.sessionId && !this.#closed) {
            const scoped = this.#sessionListeners.get(message.sessionId)?.get(message.method);
            if (scoped) for (const listener of scoped) listener(params, message.sessionId);
          }
        }
        start = end + 1;
      }
    } catch (error) {
      this.close(error instanceof Error ? error : Error(String(error)));
    }
  }
}

type Polling = number | (() => Promise<void>);

export function until<T, S extends T>(
  read: () => T | Promise<T>,
  accept: (value: T) => value is S,
  timeout: number,
  description: string,
  polling?: Polling,
): Promise<S>;
export function until<T>(
  read: () => T | Promise<T>,
  accept: (value: T) => boolean,
  timeout: number,
  description: string,
  polling?: Polling,
): Promise<T>;
export async function until<T>(
  read: () => T | Promise<T>,
  accept: (value: T) => boolean,
  timeout: number,
  description: string,
  polling: Polling = 20,
) {
  if (typeof polling === "number" && (!Number.isFinite(polling) || polling <= 0))
    throw RangeError("Polling interval must be a positive number");
  const deadline = performance.now() + timeout;
  const expired = Promise.withResolvers<never>();
  void expired.promise.catch(() => {});
  const timer = startTimer(() => expired.reject(new BrowserTimeout(description)), timeout);
  try {
    for (let first = true; ; first = false) {
      try {
        if (!first) {
          if (typeof polling === "number" && performance.now() + polling >= deadline)
            return await expired.promise;
          const delay = typeof polling === "number" ? Bun.sleep(polling) : polling();
          await Promise.race([delay, expired.promise]);
        }
        const value = await Promise.race([read(), expired.promise]);
        if (accept(value)) return value;
      } catch (error) {
        if (!isDocumentTransition(error)) throw error;
      }
    }
  } finally {
    clearTimeout(timer);
  }
}
