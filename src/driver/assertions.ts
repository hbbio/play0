import { expect as bunExpect } from "bun:test";
import { isDeepStrictEqual } from "node:util";
import { locatorInternal } from "./internal";
import { Locator } from "./locator";
import { Page } from "./page";
import { BrowserTimeout, until } from "./protocol";

type Timing = { timeout?: number };
type ExpectedText = string | RegExp;
const clean = (text: string) => text.replace(/\s+/g, " ").trim();
function compileMatcher(wanted: ExpectedText, contains = false): (actual: unknown) => boolean {
  if (wanted instanceof RegExp) {
    const pattern = wanted.global || wanted.sticky ? new RegExp(wanted) : wanted;
    if (pattern.global || pattern.sticky) {
      return (actual) => {
        if (typeof actual !== "string") return false;
        pattern.lastIndex = 0;
        return pattern.test(actual);
      };
    }
    return (actual) => typeof actual === "string" && pattern.test(actual);
  }
  const expected = clean(wanted);
  return contains
    ? (actual) => typeof actual === "string" && clean(actual).includes(expected)
    : (actual) => typeof actual === "string" && clean(actual) === expected;
}

class LocatorAssertion {
  private readonly locator: Locator;
  private readonly message: string;
  private readonly inverted: boolean;
  constructor(locator: Locator, message = "", inverted = false) {
    this.locator = locator;
    this.message = message;
    this.inverted = inverted;
  }
  get not() {
    return new LocatorAssertion(this.locator, this.message, !this.inverted);
  }
  async #assert<T>(
    label: string,
    read: () => Promise<T>,
    // An ambiguous result must keep polling even for a negated assertion.
    check: (value: T) => boolean | undefined,
    options?: Timing,
  ) {
    let last: unknown;
    const description =
      this.message ||
      `Expected ${locatorInternal.get(this.locator).describe()}${this.inverted ? " not " : " "}${label}`;
    try {
      await until(
        async () => {
          const value = await read();
          last = value;
          return value;
        },
        (value) => check(value) === !this.inverted,
        options?.timeout ?? this.locator.page.timeout,
        description,
      );
    } catch (error) {
      if (error instanceof BrowserTimeout) error.message += `\nReceived: ${JSON.stringify(last)}`;
      throw error;
    }
  }
  async #assertSingle<T, A = undefined>(
    label: string,
    read: (node: HTMLElement & HTMLInputElement, arg: A) => T,
    check: (value: T) => boolean,
    arg?: A,
    options?: Timing,
  ) {
    let last: unknown;
    const description =
      this.message ||
      `Expected ${locatorInternal.get(this.locator).describe()}${this.inverted ? " not " : " "}${label}`;
    try {
      await until(
        async () => {
          const state = await locatorInternal.get(this.locator).readSingle(read, arg);
          last = state.count === 1 ? state.value : `${state.count} matching elements`;
          return state;
        },
        (state) => state.count === 1 && check(state.value as T) !== this.inverted,
        options?.timeout ?? this.locator.page.timeout,
        description,
      );
    } catch (error) {
      if (error instanceof BrowserTimeout) error.message += `\nReceived: ${JSON.stringify(last)}`;
      throw error;
    }
  }
  toBeAttached(options?: Timing) {
    return this.#assert(
      "to be attached",
      () => this.locator.count(),
      (count) => (count > 1 ? undefined : count === 1),
      options,
    );
  }
  toHaveCSS(property: string, value: ExpectedText, options?: Timing) {
    const check = compileMatcher(value);
    return this.#assertSingle(
      `to have CSS ${property}`,
      (node, key) => getComputedStyle(node).getPropertyValue(key),
      check,
      property,
      options,
    );
  }
  toBeVisible(options?: Timing) {
    return this.#assert("to be visible", () => this.locator.isVisible(), Boolean, options);
  }
  toBeHidden(options?: Timing) {
    return this.#assert(
      "to be hidden",
      () => this.locator.isVisible(),
      (value) => !value,
      options,
    );
  }
  toHaveCount(count: number, options?: Timing) {
    return this.#assert(
      `to have ${count} elements`,
      () => this.locator.count(),
      (value) => value === count,
      options,
    );
  }
  toHaveText(text: ExpectedText | ExpectedText[], options?: Timing) {
    const check = Array.isArray(text)
      ? (() => {
          const matchers = text.map((part) => compileMatcher(part));
          return (value: string[]) =>
            value.length === matchers.length &&
            matchers.every((match, index) => match(value[index]));
        })()
      : (() => {
          const match = compileMatcher(text);
          return (value: string[]) => (value.length === 1 ? match(value[0]) : undefined);
        })();
    return this.#assert(
      `to have text ${String(text)}`,
      () => this.locator.allTextContents(),
      check,
      options,
    );
  }
  toContainText(text: ExpectedText | ExpectedText[], options?: Timing) {
    const check = Array.isArray(text)
      ? (() => {
          const matchers = text.map((part) => compileMatcher(part, true));
          return (value: string[]) => {
            let index = 0;
            for (const item of value) {
              const next = matchers[index];
              if (next?.(item)) index++;
            }
            return index === matchers.length;
          };
        })()
      : (() => {
          const match = compileMatcher(text, true);
          return (value: string[]) => (value.length === 1 ? match(value[0]) : undefined);
        })();
    return this.#assert(
      `to contain text ${String(text)}`,
      () => this.locator.allTextContents(),
      check,
      options,
    );
  }
  toHaveAttribute(name: string, value?: ExpectedText, options?: Timing) {
    const check =
      value === undefined
        ? (actual: string | null) => typeof actual === "string"
        : compileMatcher(value);
    return this.#assertSingle(
      `to have attribute ${name}=${String(value)}`,
      (node, attr) => node.getAttribute(attr),
      check,
      name,
      options,
    );
  }
  toHaveValue(value: ExpectedText, options?: Timing) {
    const check = compileMatcher(value);
    return this.#assertSingle(
      `to have value ${String(value)}`,
      (node) => node.value,
      check,
      undefined,
      options,
    );
  }
  toHaveClass(value: ExpectedText, options?: Timing) {
    return this.toHaveAttribute("class", value, options);
  }
  toHaveJSProperty(name: string, value: unknown, options?: Timing) {
    return this.#assertSingle(
      `to have property ${name}`,
      (node, field) => (node as unknown as Record<string, unknown>)[field],
      (actual) => isDeepStrictEqual(actual, value),
      name,
      options,
    );
  }
  #flag(label: string, flag: (node: HTMLElement & HTMLInputElement) => boolean, options?: Timing) {
    return this.#assertSingle(label, flag, Boolean, undefined, options);
  }
  toBeDisabled(options?: Timing) {
    return this.#flag(
      "to be disabled",
      (node) =>
        node.matches(":disabled") || Boolean(node.closest('[aria-disabled="true"],[inert]')),
      options,
    );
  }
  toBeEnabled(options?: Timing) {
    return this.#flag(
      "to be enabled",
      (node) => !node.matches(":disabled") && !node.closest('[aria-disabled="true"],[inert]'),
      options,
    );
  }
  toBeChecked(options?: Timing) {
    return this.#flag(
      "to be checked",
      (node) => node.checked || node.getAttribute("aria-checked") === "true",
      options,
    );
  }
  toBeFocused(options?: Timing) {
    return this.#flag("to be focused", (node) => document.activeElement === node, options);
  }
  toBeEmpty(options?: Timing) {
    return this.#flag(
      "to be empty",
      (node) => !((node.value ?? node.textContent) || "").trim(),
      options,
    );
  }
  toBeEditable(options?: Timing) {
    return this.#flag(
      "to be editable",
      (node) =>
        (node.isContentEditable || node.matches("input,textarea")) &&
        !node.matches("[readonly],:disabled"),
      options,
    );
  }
  toBeInViewport(options?: Timing) {
    return this.#flag(
      "to overlap the viewport",
      (node) => {
        const rect = node.getBoundingClientRect();
        return (
          rect.width > 0 &&
          rect.height > 0 &&
          rect.right > 0 &&
          rect.bottom > 0 &&
          rect.left < innerWidth &&
          rect.top < innerHeight
        );
      },
      options,
    );
  }
}

class PageAssertion {
  private readonly page: Page;
  private readonly message: string;
  private readonly inverted: boolean;
  constructor(page: Page, message = "", inverted = false) {
    this.page = page;
    this.message = message;
    this.inverted = inverted;
  }
  get not() {
    return new PageAssertion(this.page, this.message, !this.inverted);
  }
  toHaveTitle(title: ExpectedText, options?: Timing) {
    const match = compileMatcher(title);
    return until(
      () => this.page.evaluate(() => document.title),
      (actual) => match(actual) !== this.inverted,
      options?.timeout ?? this.page.timeout,
      this.message || `Expected page title${this.inverted ? " not" : ""} to match ${title}`,
    );
  }
  toHaveURL(url: ExpectedText, options?: Timing) {
    const match = compileMatcher(url);
    return until(
      () => this.page.url(),
      (value) => match(value) !== this.inverted,
      options?.timeout ?? this.page.timeout,
      this.message || `Expected page URL${this.inverted ? " not" : ""} to match ${url}`,
    );
  }
}

function assertValue(value: Locator, message?: string): LocatorAssertion;
function assertValue(value: Page, message?: string): PageAssertion;
function assertValue<T>(value: T, message?: string): ReturnType<typeof bunExpect<T>>;
function assertValue(value: unknown, message?: string) {
  if (value instanceof Locator) return new LocatorAssertion(value, message);
  if (value instanceof Page) return new PageAssertion(value, message);
  return bunExpect(value, message);
}

function poll<T>(read: () => T | Promise<T>, options: Timing = {}) {
  const wait = (predicate: (value: T) => boolean) =>
    until(
      read,
      predicate,
      options.timeout ?? 5000,
      "Browser poll did not reach the expected result",
    );
  return {
    toBe: (value: unknown) => wait((actual) => Object.is(actual, value)),
    toMatchObject: (value: object) =>
      wait((actual) => {
        try {
          bunExpect(actual).toMatchObject(value);
          return true;
        } catch {
          return false;
        }
      }),
    toEqual: (value: unknown) => wait((actual) => isDeepStrictEqual(actual, value)),
    toBeGreaterThan: (value: number) => wait((actual) => Number(actual) > value),
    toBeGreaterThanOrEqual: (value: number) => wait((actual) => Number(actual) >= value),
    toBeLessThanOrEqual: (value: number) => wait((actual) => Number(actual) <= value),
    toMatch: (pattern: RegExp) => wait(compileMatcher(pattern)),
    toBeLessThan: (value: number) => wait((actual) => Number(actual) < value),
    toContain: (value: unknown) =>
      wait((actual) =>
        typeof actual === "string"
          ? actual.includes(String(value))
          : Array.isArray(actual) && actual.includes(value),
      ),
  };
}

/** Retry a failing assertion every 100 ms, rethrowing its last error on timeout. */
export async function retry(assertion: () => Promise<void>, { timeout = 5000 }: Timing = {}) {
  const end = performance.now() + timeout;
  for (;;) {
    try {
      return await assertion();
    } catch (error) {
      const remaining = end - performance.now();
      if (remaining <= 0) throw error;
      await Bun.sleep(Math.min(100, remaining));
    }
  }
}

/** Await page and locator assertions. Other values use Bun's matchers. */
export const expect = Object.assign(assertValue, {
  poll,
  any: bunExpect.any,
  objectContaining: bunExpect.objectContaining,
});
