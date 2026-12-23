import assert from "node:assert/strict";
import { join } from "node:path";
import { browserDirectory } from "../src/driver/browser";
import { BrowserTimeout, expect } from "../src/index";
import { browserTest } from "./fixtures";

browserTest("negation cannot turn ambiguous locator matches into success", async (browser) => {
  const page = await browser.newPage();
  await page.setContent("<p hidden>Error</p><p>Error</p>");
  const errors = page.locator("p");
  await assert.rejects(expect(errors).not.toHaveText("Error", { timeout: 80 }), BrowserTimeout);
  await assert.rejects(expect(errors).not.toContainText("Err", { timeout: 80 }), BrowserTimeout);
  await assert.rejects(expect(errors).toBeHidden(), /Expected one element, got 2/);
  await assert.rejects(expect(errors).not.toBeVisible(), /Expected one element, got 2/);
  await expect(errors).toHaveText(["Error", "Error"]);
  await expect(errors.first()).toBeHidden();
  await expect(errors.last()).toBeVisible();
  const missing = page.locator("section");
  await expect(missing).toBeHidden();
  await assert.rejects(expect(missing).not.toHaveText("Error", { timeout: 80 }), BrowserTimeout);
});

browserTest(
  "scoped locators filter rows and resolve their positions after a render",
  async (browser) => {
    const page = await browser.newPage();
    await page.setContent(`<main><ul>
    <li id="one"><b>Tea</b> <span hidden>sold out</span></li>
    <li id="two"><b>Coffee</b> <button>Order</button></li>
    <li id="three"><b>Mint tea</b> <button>Order</button></li>
  </ul></main>`);
    const list = page.getByRole("list");
    const rows = list.getByRole("listitem");
    const order = page.getByRole("button", { name: "Order" });
    const teas = list.locator("li", { has: order, hasText: /tea/i });
    await expect(teas).toHaveAttribute("id", "three");
    await expect(rows.filter({ hasNot: order })).toHaveCount(1);
    await expect(rows.filter({ hasNotText: "tea" })).toHaveAttribute("id", "two");
    await expect(rows).toContainText(["Tea", /Mint\s+tea/]);
    await expect(rows).not.toContainText(["Coffee", "Tea sold out"]);
    await expect(rows.first()).toContainText("Tea    sold");
    assert.equal(await rows.first().innerText(), "Tea");
    assert.equal(await rows.first().textContent(), "Tea sold out");
    assert.equal(await rows.last().locator("b").innerHTML(), "Mint tea");
    const items = await rows.all();
    assert.deepEqual(await Promise.all(items.map((row) => row.getAttribute("id"))), [
      "one",
      "two",
      "three",
    ]);
    await assert.rejects(rows.textContent(), /Expected one element, got 3/);
    await rows.first().evaluate((node) => node.remove());
    await expect(rows.first()).toHaveAttribute("id", "two");
    await expect(rows.nth(2)).not.toBeAttached();
    await assert.rejects(expect(rows).not.toBeAttached({ timeout: 80 }), BrowserTimeout);
    await assert.rejects(
      expect(page.locator("button")).not.toBeEnabled({ timeout: 80 }),
      /2 matching elements/,
    );
    await assert.rejects(
      expect(page.locator("dialog")).not.toBeDisabled({ timeout: 80 }),
      /0 matching elements/,
    );
  },
);

browserTest(
  "role and label queries respect accessible names, states and visibility",
  async (browser) => {
    const page = await browser.newPage();
    await page.setContent(`<h2 id="area">Delivery</h2><span id="field">city</span>
    <input aria-labelledby="area field" placeholder="Enter city">
    <img alt="Depot map">
    <button aria-expanded="true">Choices<span aria-hidden="true"> +</span></button>
    <div role="tab" aria-selected="true">Pickup</div>
    <div role="tab" aria-selected="false">Post</div>
    <details><summary>Extras</summary><button>Gift wrap</button></details>`);
    await expect(page.getByRole("heading", { level: 2 })).toHaveText("Delivery");
    const city = page.getByPlaceholder("Enter city", { exact: true });
    await city.fill("Lyon");
    await expect(page.getByLabel("Delivery city", { exact: true })).toHaveValue("Lyon");
    await expect(page.getByAltText(/depot/i)).toHaveAttribute("alt");
    await expect(
      page.getByRole("button", { expanded: true, name: "Choices", exact: true }),
    ).toBeVisible();
    await expect(page.getByRole("tab", { selected: true })).toHaveText("Pickup");
    const hidden = page.getByRole("button", { name: "Gift wrap" });
    await expect(hidden).toHaveCount(0);
    await expect(
      page.getByRole("button", { includeHidden: true, name: "Gift wrap" }),
    ).toBeAttached();
    await page.locator("summary").click();
    await expect(hidden).toBeVisible();
  },
);

browserTest(
  "assertions inspect computed styles and report the last observed value",
  async (browser) => {
    const page = await browser.newPage();
    await page.setContent('<output class="status busy" style="font-size: 16px">Waiting</output>');
    const status = page.locator("output");
    await status.evaluate((node) => {
      Object.assign(node, { result: { count: 3, ids: [1, 2, 3] } });
    });
    await expect(status).toHaveClass(/\bbusy\b/);
    await expect(status).toHaveCSS("font-size", "16px");
    await expect(status).toHaveJSProperty("result", { ids: [1, 2, 3], count: 3 });
    await expect(status).not.toHaveAttribute("hidden");
    await assert.rejects(
      expect(status, "Job should finish").toHaveText("Done", { timeout: 150 }),
      (error) =>
        error instanceof BrowserTimeout &&
        error.message === 'Job should finish\nReceived: ["Waiting"]',
    );
    await status.evaluate((node) => {
      node.hidden = true;
    });
    await status.waitFor({ state: "hidden" });
    await expect(status).toBeHidden();
    await expect(status).toBeAttached();
    await expect(page.getByRole("status")).toHaveCount(0);
    assert.equal(await status.isHidden(), true);
    assert.equal(await status.boundingBox(), null);
    await status.evaluate((node) => node.remove());
    await status.waitFor({ state: "detached" });
    await expect(status).not.toBeAttached();
  },
);

browserTest(
  "native controls expose their roles and names inside a labelled region",
  async (browser) => {
    const page = await browser.newPage();
    await page.setContent(`<section aria-label="Orders">
    <fieldset><legend>Destination</legend>
      <input list="ports" aria-label="Port"><datalist id="ports"><option value="Nice"></datalist>
      <select multiple aria-label="Service"><option selected>Express</option><option>Standard</option></select>
      <input type="submit" value="Send order">
    </fieldset>
    <table><caption>Summary</caption>
      <tr hidden><td><a href="#old">Archived</a></td><td>20</td></tr>
      <tr><td><a>Draft</a><a href="#paid">Paid</a></td><td>12</td></tr>
    </table>
  </section>`);
    const orders = page.getByRole("region", { name: "Orders" });
    const destination = orders.getByRole("group", { name: "Destination" });
    await expect(destination.getByRole("combobox", { name: "Port" })).toHaveAttribute(
      "list",
      "ports",
    );
    const services = destination.getByRole("listbox", { name: "Service" });
    await expect(services.getByRole("option", { selected: true })).toHaveText("Express");
    await services.selectOption(["Express", "Standard"]);
    await expect(services.getByRole("option", { selected: true })).toHaveText([
      "Express",
      "Standard",
    ]);
    await page.evaluate(() => {
      const extra = document.createElement("select");
      extra.disabled = true;
      document.body.prepend(extra);
    });
    await assert.rejects(
      page.locator("select").selectOption("Express"),
      /Expected one element, got 2/,
    );
    await page.evaluate(() => document.querySelector("select")?.remove());
    const send = destination.getByRole("button", { name: "Send order" });
    await expect(send.and(orders.getByText("Send order"))).toHaveCount(1);
    const summary = orders.getByRole("table", { name: "Summary" });
    const link = summary.getByRole("link");
    await expect(link).toHaveText("Paid");
    await expect(summary.locator("tr:visible")).toHaveCount(1);
    await expect(link.locator("..").locator("xpath=../td[2]")).toHaveText("12");
  },
);

browserTest(
  "checkbox actions share their timeout across attachment and verification",
  async (browser) => {
    const page = await browser.newPage();
    page.setDefaultTimeout(1500);
    const box = page.locator("input");
    const start = performance.now();
    await assert.rejects(box.check({ timeout: 40 }), BrowserTimeout);
    await page.setContent('<input type="checkbox" checked onchange="this.remove()">');
    await assert.rejects(box.uncheck({ timeout: 150 }), BrowserTimeout);
    assert.equal(await box.count(), 0);
    assert.ok(performance.now() - start < 1000);
  },
);

browserTest("editing respects read-only controls, focus and held keys", async (browser) => {
  const page = await browser.newPage();
  await page.setContent(`<textarea readonly>draft</textarea>
    <fieldset disabled><input type="checkbox"></fieldset>
    <div contenteditable="true"><b>Old</b> text</div>`);
  const notes = page.getByRole("textbox");
  assert.equal(await notes.isEditable(), false);
  assert.equal(await notes.isEnabled(), true);
  await expect(notes).not.toBeEditable();
  await assert.rejects(notes.fill("ignored", { timeout: 80 }), /Cannot edit textbox/);
  assert.equal(await notes.inputValue(), "draft");
  await notes.evaluate((node) => node.removeAttribute("readonly"));
  await notes.fill("A");
  await page.keyboard.down("Shift");
  await notes.type("b");
  await page.keyboard.up("Shift");
  await notes.type("c 2\n");
  assert.equal(await notes.inputValue(), "ABc 2\n");
  await notes.press("ControlOrMeta+a");
  await page.keyboard.insertText("Replaced");
  assert.equal(await notes.inputValue(), "Replaced");
  await notes.blur();
  await expect(notes).not.toBeFocused();
  await assert.rejects(page.keyboard.press(""), /Expected a key/);
  const check = page.getByRole("checkbox");
  await expect(check).toBeDisabled();
  assert.equal(await check.isDisabled(), true);
  await assert.rejects(check.click({ timeout: 80 }), /Cannot click checkbox/);
  await page.locator("fieldset").evaluate((node) => node.removeAttribute("disabled"));
  await check.setChecked(true);
  await check.setChecked(true);
  await expect(page.getByRole("checkbox", { checked: true })).toHaveCount(1);
  await check.setChecked(false);
  await expect(check).not.toBeChecked();
  await check.evaluate((node) => {
    node.addEventListener("click", (event) => event.preventDefault(), { once: true });
  });
  await assert.rejects(check.check(), /Check state did not change/);
  const editor = page.locator("[contenteditable]");
  await editor.fill("New text");
  await expect(editor).toHaveText("New text");
  await editor.fill("");
  await expect(editor).toBeEmpty();
});

browserTest(
  "pointer actions and screenshots use the scrolled element's bounds",
  async (browser) => {
    const page = await browser.newPage({ viewport: { width: 320, height: 200 } });
    await page.setContent(`<div style="position:absolute;top:500px;left:40px;width:80px;height:60px"
    onmouseenter="this.dataset.hovered = 'yes'"
    onwheel="event.preventDefault(); this.dataset.delta = event.deltaY"
    ondblclick="this.textContent = event.offsetX + ',' + event.offsetY"></div>`);
    const tile = page.locator("div");
    await expect(tile).not.toBeInViewport();
    assert.deepEqual(await tile.boundingBox(), { x: 40, y: 500, width: 80, height: 60 });
    await tile.hover();
    await expect(tile).toHaveAttribute("data-hovered", "yes");
    await expect(tile).toBeInViewport();
    await page.mouse.wheel(0, 120);
    await expect(tile).toHaveAttribute("data-delta", "120");
    await tile.dblclick({ position: { x: 7, y: 12 } });
    await expect(tile).toHaveText("7,12");
    const path = join(browserDirectory(browser), "tile.png");
    const png = await tile.screenshot({ path });
    assert.deepEqual(await Bun.file(path).bytes(), new Uint8Array(png));
    assert.equal(png.readUInt32BE(16), 80);
    assert.equal(png.readUInt32BE(20), 60);
  },
);

browserTest(
  "dispatched events preserve browser objects and bubble to the parent",
  async (browser) => {
    const page = await browser.newPage();
    await page.setContent(`<main ondrop="event.preventDefault(); this.dataset.drop = event.dataTransfer.getData('text/plain')"
    onkeydown="this.dataset.key = event.key"><div>Target</div></main>`);
    const target = page.getByText("Target");
    const payload = await page.evaluateHandle(() => {
      const data = new DataTransfer();
      data.setData("text/plain", "from the browser");
      return data;
    });
    try {
      await target.dispatchEvent("drop", { dataTransfer: payload });
      await target.dispatchEvent("keydown", { key: "ArrowDown" });
      await expect(page.locator("main")).toHaveAttribute("data-drop", "from the browser");
      await expect(page.locator("main")).toHaveAttribute("data-key", "ArrowDown");
      const other = await browser.newPage();
      await assert.rejects(
        other.locator("body").dispatchEvent("drop", { dataTransfer: payload }),
        /another page/,
      );
    } finally {
      await payload.dispose();
    }
  },
);

browserTest("file inputs accept binary data, local paths and clearing", async (browser) => {
  const page = await browser.newPage();
  await page.setContent(
    '<input type="file" multiple onchange="this.dataset.count = this.files.length">',
  );
  const input = page.locator("input");
  await input.setInputFiles([
    { name: "bytes.bin", mimeType: "application/octet-stream", buffer: Uint8Array.of(0, 255, 128) },
    { name: "note.txt", mimeType: "text/plain", buffer: Buffer.from("café") },
  ]);
  const readFiles = () =>
    input.evaluate((node) =>
      Promise.all(
        Array.from(node.files ?? [], async (file) => ({
          name: file.name,
          type: file.type,
          bytes: [...new Uint8Array(await file.arrayBuffer())],
        })),
      ),
    );
  assert.deepEqual(await readFiles(), [
    { name: "bytes.bin", type: "application/octet-stream", bytes: [0, 255, 128] },
    { name: "note.txt", type: "text/plain", bytes: [...Buffer.from("café")] },
  ]);
  await assert.rejects(
    input.setInputFiles({ name: "dir/file", buffer: Buffer.alloc(0) }),
    /Invalid upload filename/,
  );
  const path = join(browserDirectory(browser), "local.txt");
  await Bun.write(path, "disk");
  await input.setInputFiles(path);
  assert.deepEqual(await readFiles(), [
    { name: "local.txt", type: "text/plain", bytes: [...Buffer.from("disk")] },
  ]);
  await input.setInputFiles([]);
  assert.deepEqual(await readFiles(), []);
  await expect(input).toHaveAttribute("data-count", "0");
});
