import test, { type TestContext } from "node:test";
import { type Browser, chromium } from "../src/index";

export function browserTest(
  name: string,
  run: (browser: Browser, t: TestContext) => Promise<void>,
) {
  test(name, { timeout: 15_000 }, async (t) => {
    const browser = await chromium.launch();
    t.after(() => browser.close());
    await run(browser, t);
  });
}
