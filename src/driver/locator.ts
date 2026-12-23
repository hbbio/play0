import { handleInternal, locatorInternal, pageInternal } from "./internal";
import { type Files, Handle, type Page } from "./page";
import { until } from "./protocol";
import { type Query, type RoleOptions, selectCall, type Text, textMatch } from "./query";

type Geometry = { x: number; y: number; width: number; height: number };
type Timing = { timeout?: number };
type Click = Timing & { force?: boolean; position?: { x: number; y: number }; clickCount?: number };
type Option = string | { value?: string; label?: string; index?: number };
// Browser fixtures use native controls, canvas and contenteditable elements.
type NodeElement = HTMLElement & HTMLInputElement & HTMLCanvasElement;

/** A query resolved against the current main document each time it is used. */
export class Locator {
  readonly page: Page;
  readonly #steps: Query[];
  readonly #findExpr: string;
  constructor(page: Page, steps: Query[]) {
    this.page = page;
    this.#steps = steps;
    this.#findExpr = selectCall(JSON.stringify(steps));
    locatorInternal.set(this, {
      steps,
      describe: () => this.#describe(),
      readSingle: (fn, arg) => this.#readSingle(fn, arg),
    });
  }
  #with(query: Query) {
    return new Locator(this.page, [...this.#steps, query]);
  }
  #find() {
    return this.#findExpr;
  }
  locator(css: string, options?: { has?: Locator; hasText?: Text }) {
    const locator = this.#with({ type: "css", css });
    return options ? locator.filter(options) : locator;
  }
  getByTestId(id: string) {
    return this.locator(`[data-testid=${JSON.stringify(id)}]`);
  }
  getByRole(role: string, { name, ...options }: RoleOptions = {}) {
    return this.#with(
      name === undefined
        ? { type: "role", role, options }
        : { type: "role", role, options, name: textMatch(name, options.exact) },
    );
  }
  #get(
    attribute: "text" | "label" | "alt" | "title" | "placeholder",
    value: Text,
    options?: { exact?: boolean },
  ) {
    return this.#with({ type: "match", attribute, match: textMatch(value, options?.exact) });
  }
  getByText(text: Text, options?: { exact?: boolean }) {
    return this.#get("text", text, options);
  }
  getByLabel(label: Text, options?: { exact?: boolean }) {
    return this.#get("label", label, options);
  }
  getByAltText(alt: Text, options?: { exact?: boolean }) {
    return this.#get("alt", alt, options);
  }
  getByPlaceholder(text: Text, options?: { exact?: boolean }) {
    return this.#get("placeholder", text, options);
  }
  getByTitle(text: Text, options?: { exact?: boolean }) {
    return this.#get("title", text, options);
  }
  nth(index: number) {
    return this.#with({ type: "index", index });
  }
  first() {
    return this.nth(0);
  }
  last() {
    return this.nth(-1);
  }
  or(other: Locator) {
    return this.#with({ type: "or", query: locatorInternal.get(other).steps });
  }
  and(other: Locator) {
    return this.#with({ type: "and", query: locatorInternal.get(other).steps });
  }
  filter(options: { has?: Locator; hasNot?: Locator; hasText?: Text; hasNotText?: Text }) {
    const step: Extract<Query, { type: "filter" }> = { type: "filter" };
    if (options.has) step.has = locatorInternal.get(options.has).steps;
    if (options.hasNot) step.hasNot = locatorInternal.get(options.hasNot).steps;
    if (options.hasText !== undefined) step.text = textMatch(options.hasText);
    if (options.hasNotText !== undefined) step.notText = textMatch(options.hasNotText);
    return this.#with(step);
  }
  #describe() {
    return this.#steps
      .map((step) => {
        switch (step.type) {
          case "role":
            return step.role + (step.name ? ` named ${step.name.text}` : "");
          case "css":
            return step.css;
          case "match":
            return `${step.attribute} ${step.match.text}`;
          case "index":
            return `element ${step.index}`;
          default:
            return step.type;
        }
      })
      .join(" > ");
  }
  evaluateAll<R, A = undefined>(fn: (elements: NodeElement[], arg: A) => R, arg?: A) {
    return pageInternal
      .get(this.page)
      .evaluateQuery<Awaited<R>>(`(${fn.toString()})(${this.#find()},${JSON.stringify(arg)})`);
  }
  #readSingle<R, A = undefined>(fn: (node: NodeElement, arg: A) => R, arg?: A) {
    return pageInternal
      .get(this.page)
      .evaluateQuery<{ count: number; value?: Awaited<R> }>(
        `((nodes, arg) => nodes.length === 1 ? { count: 1, value: (${fn.toString()})(nodes[0], arg) } : { count: nodes.length })(${this.#find()}, ${JSON.stringify(arg)})`,
      );
  }
  async evaluate<R, A = undefined, ElementType extends Element = NodeElement>(
    fn: (element: ElementType, arg: A) => R,
    arg?: A | Handle<A>,
    options?: Timing,
  ): Promise<Awaited<R>> {
    if (arg instanceof Handle) {
      const element = await this.elementHandle<ElementType>(options);
      try {
        return await element.evaluate(fn, arg);
      } finally {
        await element.dispose();
      }
    }
    const expr = `(async (nodes, arg) => {
      if (nodes.length === 0) return { found: false };
      if (nodes.length !== 1) throw Error("Expected one element, got " + nodes.length);
      return { found: true, value: await (${fn.toString()})(nodes[0], arg) };
    })(${this.#find()}, ${JSON.stringify(arg)})`;
    const result = await until(
      () => pageInternal.get(this.page).evaluateQuery<{ found: boolean; value?: Awaited<R> }>(expr),
      (state) => state.found,
      options?.timeout ?? this.page.timeout,
      `Expected ${this.#describe()} to be attached`,
    );
    return result.value as Awaited<R>;
  }
  count() {
    return this.evaluateAll((elements) => elements.length);
  }
  async all() {
    return Array.from({ length: await this.count() }, (_, index) => this.nth(index));
  }
  allTextContents() {
    return this.evaluateAll((elements) => elements.map((node) => node.textContent ?? ""));
  }
  textContent() {
    return this.evaluate((node) => node.textContent);
  }
  innerText() {
    // biome-ignore lint/performance/useDomNodeTextContent: innerText explicitly requests rendered text.
    return this.evaluate((node) => node.innerText);
  }
  innerHTML() {
    return this.evaluate((node) => node.innerHTML);
  }
  inputValue() {
    return this.evaluate((node) => node.value);
  }
  getAttribute(name: string, options?: Timing) {
    return this.evaluate((node, name) => node.getAttribute(name), name, options);
  }
  isVisible() {
    return this.evaluateAll((nodes) => {
      if (nodes.length > 1) throw Error(`Expected one element, got ${nodes.length}`);
      const [node] = nodes;
      if (!node) return false;
      const rect = node.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && getComputedStyle(node).visibility === "visible";
    });
  }
  async isHidden() {
    return !(await this.isVisible());
  }
  isDisabled(options?: Timing) {
    return this.evaluate(
      (node) =>
        node.matches(":disabled") || Boolean(node.closest('[aria-disabled="true"],[inert]')),
      undefined,
      options,
    );
  }
  async isEnabled(options?: Timing) {
    return !(await this.isDisabled(options));
  }
  isEditable() {
    return this.evaluate(
      (node) =>
        !node.matches("[readonly],:disabled") &&
        (node.matches("input,textarea") || node.isContentEditable),
    );
  }
  isChecked(options?: Timing) {
    return this.evaluate(
      (node) => node.checked || node.getAttribute("aria-checked") === "true",
      undefined,
      options,
    );
  }
  waitFor({
    state = "visible",
    timeout = this.page.timeout,
  }: Timing & {
    state?: "visible" | "hidden" | "attached" | "detached";
  } = {}) {
    return until(
      () =>
        state === "attached" || state === "detached"
          ? this.count().then(Boolean)
          : this.isVisible(),
      (present) => present === (state === "visible" || state === "attached"),
      timeout,
      `Expected ${this.#describe()} to be ${state}`,
    );
  }
  boundingBox(): Promise<Geometry | null> {
    return this.evaluateAll((nodes) => {
      const [node] = nodes;
      if (!node) return null;
      const rect = node.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0 || getComputedStyle(node).visibility !== "visible")
        return null;
      if (nodes.length !== 1) throw Error(`Expected one element, got ${nodes.length}`);
      return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    });
  }
  async #clickTarget(options: Click) {
    let previous: { x: number; y: number } | null = null;
    return until(
      async () => {
        // Resolve and measure on each attempt, so a replaced row cannot receive input.
        return this.evaluateAll(
          (nodes, { position, force }) => {
            const [node] = nodes;
            if (!node || nodes.length !== 1) return null;
            if (
              !force &&
              (node.matches(":disabled") || node.closest('[aria-disabled="true"],[inert]'))
            )
              return null;
            if (!node.getClientRects().length || getComputedStyle(node).visibility !== "visible")
              return null;
            const initial = node.getBoundingClientRect();
            function point(rect: DOMRect) {
              return {
                x: rect.left + (position?.x ?? rect.width / 2),
                y: rect.top + (position?.y ?? rect.height / 2),
              };
            }
            const before = point(initial);
            const initialHit = document.elementFromPoint(before.x, before.y);
            if (!initialHit || !node.contains(initialHit))
              node.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
            const { x, y } = point(node.getBoundingClientRect());
            const hit = document.elementFromPoint(x, y);
            return force || (hit && node.contains(hit)) ? { x, y } : null;
          },
          { position: options.position, force: options.force },
        );
      },
      (point): point is { x: number; y: number } => {
        const stable =
          point !== null &&
          previous !== null &&
          Math.abs(point.x - previous.x) + Math.abs(point.y - previous.y) <= 0.5;
        previous = point;
        return stable;
      },
      options.timeout ?? this.page.timeout,
      `Cannot click ${this.#describe()}`,
    );
  }
  async click(options: Click = {}) {
    const { x, y } = await this.#clickTarget(options);
    await this.page.mouse.click(
      x,
      y,
      options.clickCount === undefined ? {} : { clickCount: options.clickCount },
    );
  }
  async dblclick(options?: Click) {
    const { x, y } = await this.#clickTarget(options ?? {});
    await this.page.mouse.click(x, y);
    await this.page.mouse.click(x, y, { clickCount: 2 });
  }
  async hover(options: Click = {}) {
    const { x, y } = await this.#clickTarget({ ...options, force: true });
    await this.page.mouse.move(x, y);
  }
  async scrollIntoViewIfNeeded() {
    await this.evaluate((node) => node.scrollIntoView({ block: "nearest", inline: "nearest" }));
  }
  async focus() {
    await this.evaluate((node) => node.focus());
  }
  async blur() {
    await this.evaluate((node) => node.blur());
  }
  async fill(value: string, options: Timing = {}) {
    const mode = await until(
      () =>
        this.evaluateAll((nodes, value) => {
          if (nodes.length === 0) return null;
          if (nodes.length !== 1) throw Error(`Expected one element, got ${nodes.length}`);
          const [node] = nodes;
          if (
            !node ||
            node.matches("[readonly],:disabled") ||
            node.closest("[inert],[aria-disabled=true]") ||
            !node.getClientRects().length
          )
            return null;
          node.focus();
          if (node.isContentEditable) {
            const selection = getSelection(),
              range = document.createRange();
            range.selectNodeContents(node);
            selection?.removeAllRanges();
            selection?.addRange(range);
            return "editable" as const;
          }
          const prototype = node.matches("textarea")
            ? HTMLTextAreaElement.prototype
            : HTMLInputElement.prototype;
          Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(node, value);
          node.dispatchEvent(
            new InputEvent("input", { bubbles: true, composed: true, data: value }),
          );
          node.dispatchEvent(new Event("change", { bubbles: true }));
          return "done" as const;
        }, value),
      (result): result is "editable" | "done" => result !== null,
      options.timeout ?? this.page.timeout,
      `Cannot edit ${this.#describe()}`,
    );
    if (mode === "editable") {
      if (value) await this.page.keyboard.insertText(value);
      else await this.page.keyboard.press("Backspace");
    }
  }
  async press(shortcut: string) {
    await this.focus();
    await this.page.keyboard.press(shortcut);
  }
  async pressSequentially(text: string, options: { delay?: number } = {}) {
    await this.focus();
    await this.page.keyboard.type(text, options);
  }
  type(text: string) {
    return this.pressSequentially(text);
  }
  async selectOption(options: Option | Option[]) {
    const selections = Array.isArray(options) ? options : [options];
    return until(
      () =>
        this.evaluateAll((nodes, wanted) => {
          const [select] = nodes;
          if (nodes.length > 1) throw Error(`Expected one element, got ${nodes.length}`);
          if (!(select instanceof HTMLSelectElement) || select.matches(":disabled")) return null;
          const choices = [...select.options].filter((option) => !option.matches(":disabled"));
          const matches = (option: HTMLOptionElement, request: Option) =>
            typeof request === "string"
              ? option.value === request || option.label === request
              : (request.value === undefined || option.value === request.value) &&
                (request.label === undefined || option.label === request.label) &&
                (request.index === undefined || option.index === request.index);
          if (!wanted.every((request) => choices.some((option) => matches(option, request))))
            return null;
          select.selectedIndex = -1;
          for (const option of choices) {
            if (!wanted.some((request) => matches(option, request))) continue;
            option.selected = true;
            if (!select.multiple) break;
          }
          const values = [...select.selectedOptions].map((option) => option.value);
          select.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
          select.dispatchEvent(new Event("change", { bubbles: true }));
          return values;
        }, selections),
      (values) => values !== null,
      this.page.timeout,
      `Options unavailable in ${this.#describe()}`,
    );
  }
  async #changeCheck(checked: boolean, options?: Click) {
    const deadline = performance.now() + (options?.timeout ?? this.page.timeout);
    const remaining = () => Math.max(0, deadline - performance.now());
    if ((await this.isChecked({ timeout: remaining() })) === checked) return;
    await this.click({ ...options, timeout: remaining() });
    if ((await this.isChecked({ timeout: remaining() })) !== checked)
      throw Error(`Check state did not change for ${this.#describe()}`);
  }
  check(options?: Click) {
    return this.#changeCheck(true, options);
  }
  uncheck(options?: Click) {
    return this.#changeCheck(false, options);
  }
  setChecked(checked: boolean, options?: Click) {
    return this.#changeCheck(checked, options);
  }
  async dispatchEvent(type: string, init: Record<string, unknown> = {}) {
    const element = await this.elementHandle();
    try {
      await handleInternal.get(element).dispatch(type, init);
    } finally {
      await element.dispose();
    }
  }
  async elementHandle<ElementType extends Element = NodeElement>(options?: Timing) {
    await this.waitFor({ state: "attached", ...options });
    return pageInternal.get(this.page).evaluateQueryHandle<ElementType>(`${this.#find()}[0]`);
  }
  async setInputFiles(files: Files) {
    const object = await this.elementHandle();
    try {
      await pageInternal
        .get(this.page)
        .setInputFiles({ objectId: handleInternal.get(object).id }, files);
    } finally {
      await object.dispose();
    }
  }
  async screenshot(options: Parameters<Page["screenshot"]>[0] = {}) {
    const clip = await this.evaluate((node) => {
      node.scrollIntoView({ block: "nearest", inline: "nearest" });
      const { x, y, width, height } = node.getBoundingClientRect();
      return { x: x + scrollX, y: y + scrollY, width, height };
    });
    return this.page.screenshot({ ...options, clip });
  }
}
