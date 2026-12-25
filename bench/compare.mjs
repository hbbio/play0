// Run with `bun bench/compare.mjs` on Linux as a regular user with Chromium installed.

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";

const executablePath = Bun.which("chromium");
assert(executablePath, "Install Chromium and put it on PATH");
const drivers = [
  { name: "play0", spec: "../play0.tgz" },
  { name: "playwright", spec: "playwright@1.66.1" },
];

async function save(browser) {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.setContent(`<button onclick="this.textContent = 'Saved'">Save</button>`);
    const button = page.getByRole("button");
    assert.equal(await button.textContent(), "Save");
    await button.click();
    assert.equal(await button.textContent(), "Saved");
  } finally {
    await context.close();
  }
}

const root = await mkdtemp(join(tmpdir(), "play0-bench-"));
try {
  console.log(process.platform, process.arch, "Bun", Bun.version);
  await $`${executablePath} --version`;
  await $`bun pm pack --ignore-scripts --quiet --filename ${join(root, "play0.tgz")}`.cwd(
    join(import.meta.dir, ".."),
  );
  for (const driver of drivers) {
    const dir = join(root, driver.name);
    await Bun.write(join(dir, "package.json"), "{}");
    await $`bun add --dev --ignore-scripts ${driver.spec}`.cwd(dir);
    await $`bun pm ls --all`.cwd(dir);
    await $`du -sk node_modules`.cwd(dir);
    const { chromium } = await import(Bun.resolveSync(driver.name, dir));
    const options = { executablePath };
    if (driver.name === "playwright") options.chromiumSandbox = true;
    driver.launch = () => chromium.launch(options);
    driver.first = [];
    driver.next = [];
  }

  // Alternate which driver goes first. Discard two warm-up rounds per driver.
  for (let round = -2; round < 21; round++) {
    for (const driver of drivers) {
      const start = performance.now();
      const browser = await driver.launch();
      try {
        await save(browser);
        const between = performance.now();
        await save(browser);
        const end = performance.now();
        if (round >= 0) {
          driver.first.push(between - start);
          driver.next.push(end - between);
        }
      } finally {
        await browser.close();
      }
    }
    drivers.reverse();
  }
  for (const driver of drivers) {
    for (const test of ["first", "next"]) {
      const times = driver[test].sort((a, b) => a - b);
      console.log(driver.name, test, "median (ms)", times[Math.floor(times.length / 2)].toFixed(1));
    }
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
