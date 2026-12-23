import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import { BrowserTimeout, DevTools, until } from "../src/driver/protocol";

test("the pipe handles split UTF-8 characters, multiple frames and out-of-order replies", async () => {
  const output = new PassThrough();
  const cdp = new DevTools(new PassThrough(), output);
  const events: unknown[] = [];
  cdp.on("example", (event, session) => events.push([event, session]));
  const first = cdp.send("first");
  const second = cdp.send("second");
  const frame = Buffer.from('{"id":2,"result":{"text":"café"}}');
  const split = frame.indexOf("é") + 1;
  output.write(frame.subarray(0, split));
  output.write(frame.subarray(split));
  output.write('\0{"method":"example","params":{"ok":true},"sessionId":"tab"}\0{"id":');
  output.write('1,"result":1}\0');
  assert.deepEqual(await Promise.all([first, second]), [1, { text: "café" }]);
  assert.deepEqual(events, [[{ ok: true }, "tab"]]);
});

test("a malformed pipe frame rejects outstanding commands and prevents new ones", async () => {
  const output = new PassThrough();
  const cdp = new DevTools(new PassThrough(), output);
  const pending = assert.rejects(cdp.send("pending"), SyntaxError);
  output.write("malformed\0");
  await pending;
  await assert.rejects(cdp.send("later"), SyntaxError);
});

test("a late reply cannot settle the next command after a timeout", async () => {
  const output = new PassThrough();
  const cdp = new DevTools(new PassThrough(), output);
  await assert.rejects(
    cdp.send("slow", {}, "tab", 25),
    (error) => error instanceof BrowserTimeout && error.message.includes("slow"),
  );
  const next = cdp.send("next", {}, "tab");
  output.write('{"id":1,"result":"late"}\0{"id":2,"result":"current"}\0');
  assert.equal(await next, "current");
  const pending = assert.rejects(cdp.send("last"), /closed its debugging pipe/);
  output.end();
  await pending;
});

test("polling retries a lost document only for errors from Chromium", async () => {
  const output = new PassThrough();
  const cdp = new DevTools(new PassThrough(), output);
  const message = "Execution context was destroyed";
  let reads = 0;
  const read = () => {
    const result = cdp.send<number>("Runtime.evaluate");
    const id = ++reads;
    const reply = id === 1 ? { id, error: { message } } : { id, result: 42 };
    output.write(`${JSON.stringify(reply)}\0`);
    return result;
  };
  assert.equal(await until(read, Boolean, 1000, "waiting for document"), 42);
  assert.equal(reads, 2);
  const userError = Error(message);
  await assert.rejects(
    until(() => Promise.reject(userError), Boolean, 1000, "reading fixture"),
    (error) => error === userError,
  );
});

test("detaching one session and repeating an unsubscribe leave other listeners intact", async () => {
  const output = new PassThrough();
  const cdp = new DevTools(new PassThrough(), output);
  const off = cdp.on("event", () => {});
  off();
  const sessions: (string | undefined)[] = [];
  cdp.on("event", (_, session) => sessions.push(session));
  off();
  const first = assert.rejects(cdp.send("read", {}, "first"), /page was closed/);
  const second = cdp.send("read", {}, "second");
  const scoped: string[] = [];
  cdp.on("event", () => scoped.push("first"), "first");
  cdp.on("event", () => scoped.push("second"), "second");
  cdp.detach("first");
  output.write(
    '{"method":"event","sessionId":"first"}\0{"method":"event","sessionId":"second"}\0{"id":2,"result":42}\0',
  );
  await first;
  assert.equal(await second, 42);
  assert.deepEqual(sessions, ["first", "second"]);
  assert.deepEqual(scoped, ["second"]);
});

test("poll deadlines apply while reads and animation frames are pending", async () => {
  const stalled = () => new Promise<never>(() => {});
  await assert.rejects(until(stalled, Boolean, 15, "waiting for a value"), BrowserTimeout);
  await assert.rejects(
    until(() => false, Boolean, 15, "waiting for a frame", stalled),
    BrowserTimeout,
  );
  const error = Error("read failed");
  await assert.rejects(
    until(() => Promise.reject(error), Boolean, 15, "reading"),
    error,
  );
});

test("closing the pipe during a listener stops processing remaining frames in the chunk", async () => {
  const output = new PassThrough();
  const cdp = new DevTools(new PassThrough(), output);
  const seen: string[] = [];
  cdp.on("first", () => {
    seen.push("first");
    cdp.close(Error("closed by listener"));
  });
  cdp.on("second", () => seen.push("second"));
  output.write('{"method":"first"}\0{"method":"second"}\0malformed');
  assert.deepEqual(seen, ["first"]);
  await assert.rejects(cdp.send("after"), /closed by listener/);
});

test("infinite and oversized timeouts do not expire immediately", async () => {
  let reads = 0;
  const value = await until(
    () => (++reads === 2 ? "ready" : false),
    Boolean,
    Number.POSITIVE_INFINITY,
    "infinite wait",
    5,
  );
  assert.equal(value, "ready");
  assert.equal(reads, 2);
});
