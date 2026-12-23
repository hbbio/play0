import type { PageConnection } from "./page";

const keyCodes: Record<string, number> = {
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Backspace: 8,
  Tab: 9,
  Enter: 13,
  Shift: 16,
  Control: 17,
  Alt: 18,
  Escape: 27,
  " ": 32,
  PageUp: 33,
  PageDown: 34,
  End: 35,
  Home: 36,
  Delete: 46,
  Meta: 91,
};
const modifiers: Record<string, number> = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
const aliases: Record<string, string> = {
  Space: " ",
  Esc: "Escape",
  Ctrl: "Control",
  Cmd: "Meta",
  ControlOrMeta: process.platform === "darwin" ? "Meta" : "Control",
};

export class Keyboard {
  #held = 0;
  private readonly cdp: PageConnection;
  constructor(cdp: PageConnection) {
    this.cdp = cdp;
  }
  #key(key: string, type: "down" | "up", flags: number) {
    key = aliases[key] ?? key;
    if (flags & 8 && /^[a-z]$/.test(key)) key = key.toUpperCase();
    const character = /^.$/su.test(key);
    const code =
      key === " "
        ? "Space"
        : /^[a-z]$/i.test(key)
          ? `Key${key.toUpperCase()}`
          : /^\d$/.test(key)
            ? `Digit${key}`
            : key;
    const text = flags & 7 ? undefined : character ? key : key === "Enter" ? "\r" : undefined;
    const keyCode = keyCodes[key] ?? (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0);
    const commands =
      process.platform === "darwin" && flags & 4
        ? (
            {
              a: ["selectAll"],
              z: [flags & 8 ? "redo" : "undo"],
              x: ["cut"],
              c: ["copy"],
              v: ["paste"],
            } as Record<string, string[]>
          )[key.toLowerCase()]
        : undefined;
    return this.cdp("Input.dispatchKeyEvent", {
      type: type === "up" ? "keyUp" : text === undefined ? "rawKeyDown" : "keyDown",
      key,
      code,
      modifiers: flags,
      windowsVirtualKeyCode: keyCode,
      text: type === "down" ? text : undefined,
      commands: type === "down" ? commands : undefined,
    });
  }
  async down(key: string) {
    this.#held |= modifiers[aliases[key] ?? key] ?? 0;
    await this.#key(key, "down", this.#held);
  }
  async up(key: string) {
    this.#held &= ~(modifiers[aliases[key] ?? key] ?? 0);
    await this.#key(key, "up", this.#held);
  }
  async press(shortcut: string) {
    if (!shortcut) throw Error("Expected a key or keyboard shortcut");
    const parts = shortcut.split("+");
    const key = parts.pop() || "+";
    const flags = parts.reduce(
      (mask, part) => mask | (modifiers[aliases[part] ?? part] ?? 0),
      this.#held,
    );
    await this.#key(key, "down", flags);
    await this.#key(key, "up", flags);
  }
  async type(text: string, { delay }: { delay?: number } = {}) {
    for (const letter of text) {
      await this.press(letter === "\n" ? "Enter" : letter);
      if (delay) await Bun.sleep(delay);
    }
  }
  insertText(text: string) {
    return this.cdp("Input.insertText", { text });
  }
}

export class Mouse {
  #x = 0;
  #y = 0;
  #pressed = false;
  private readonly cdp: PageConnection;
  constructor(cdp: PageConnection) {
    this.cdp = cdp;
  }
  #dispatch(type: string, params: Record<string, unknown> = {}) {
    return this.cdp("Input.dispatchMouseEvent", {
      type,
      x: this.#x,
      y: this.#y,
      button: type === "mouseWheel" || (type === "mouseMoved" && !this.#pressed) ? "none" : "left",
      buttons: this.#pressed ? 1 : 0,
      ...params,
    });
  }
  async move(x: number, y: number, options: { steps?: number } = {}) {
    const { steps = 1 } = options;
    const startX = this.#x,
      startY = this.#y;
    for (let step = 1; step <= steps; step++) {
      this.#x = startX + ((x - startX) * step) / steps;
      this.#y = startY + ((y - startY) * step) / steps;
      await this.#dispatch("mouseMoved");
    }
  }
  async down(options: { clickCount?: number } = {}) {
    this.#pressed = true;
    await this.#dispatch("mousePressed", { clickCount: options.clickCount ?? 1 });
  }
  async up(options: { clickCount?: number } = {}) {
    this.#pressed = false;
    await this.#dispatch("mouseReleased", { clickCount: options.clickCount ?? 1 });
  }
  async click(x: number, y: number, options: { clickCount?: number } = {}) {
    await this.move(x, y);
    await this.down(options);
    await this.up(options);
  }
  async wheel(deltaX: number, deltaY: number) {
    await this.#dispatch("mouseWheel", { deltaX, deltaY });
  }
}
