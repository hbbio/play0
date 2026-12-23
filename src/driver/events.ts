import { BrowserTimeout, startTimer } from "./protocol";

export class Events<Schema extends object> {
  #listeners = new Map<keyof Schema, Set<(value: never) => unknown>>();
  #cancel = new Set<(error: Error) => void>();
  #closed?: Error;
  readonly #onChange: ((key: keyof Schema, active: boolean) => void) | undefined;

  constructor(onChange?: (key: keyof Schema, active: boolean) => void) {
    this.#onChange = onChange;
  }

  has(key: keyof Schema) {
    return this.#listeners.has(key);
  }

  on<Key extends keyof Schema>(key: Key, listener: (value: Schema[Key]) => unknown) {
    if (this.#closed) return () => false;
    let listeners = this.#listeners.get(key);
    if (!listeners) {
      listeners = new Set();
      this.#listeners.set(key, listeners);
      this.#onChange?.(key, true);
    }
    listeners.add(listener);
    return () => {
      if (!listeners.delete(listener)) return false;
      if (!listeners.size && this.#listeners.delete(key)) this.#onChange?.(key, false);
      return true;
    };
  }

  once<Key extends keyof Schema>(key: Key, listener: (value: Schema[Key]) => unknown) {
    const off = this.on(key, (value) => {
      off();
      return listener(value);
    });
    return off;
  }

  emit<Key extends keyof Schema>(key: Key, value: Schema[Key], onError?: (error: Error) => void) {
    for (const listener of this.#listeners.get(key) ?? []) {
      try {
        void Promise.resolve(listener(value as never)).catch((error) => onError?.(error));
      } catch (error) {
        onError?.(error instanceof Error ? error : Error(String(error)));
      }
    }
  }

  wait<Key extends keyof Schema>(
    key: Key,
    match: (value: Schema[Key]) => boolean,
    timeout: number,
    description = `No browser event: ${String(key)}`,
  ): Promise<Schema[Key]> {
    if (this.#closed) return Promise.reject(this.#closed);
    return new Promise((resolve, reject) => {
      const clear = () => {
        clearTimeout(timer);
        off();
        this.#cancel.delete(failed);
      };
      const failed = (error: Error) => {
        clear();
        reject(error);
      };
      const timer = startTimer(() => failed(new BrowserTimeout(description)), timeout);
      const off = this.on(key, (value) => {
        try {
          if (!match(value)) return;
          clear();
          resolve(value);
        } catch (error) {
          failed(error instanceof Error ? error : Error(String(error)));
        }
      });
      this.#cancel.add(failed);
    });
  }

  close(error: Error) {
    if (this.#closed) return;
    this.#closed = error;
    for (const cancel of this.#cancel) cancel(error);
    this.#listeners.clear();
  }
}
