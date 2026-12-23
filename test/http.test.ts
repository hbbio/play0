import assert from "node:assert/strict";
import test from "node:test";
import {
  BrowserRequest,
  matchingRoute,
  removeRoute,
  routingRule,
  urlMatcher,
} from "../src/driver/http";

test("request bodies join binary entries before decoding text or JSON", () => {
  const data = { url: "http://localhost/submit", headers: {}, method: "POST" };
  const bytes = Buffer.from('{"city":"Montréal"}');
  const split = bytes.indexOf("é") + 1;
  const request = new BrowserRequest(
    {
      ...data,
      postDataEntries: [
        { bytes: bytes.subarray(0, split).toString("base64") },
        { bytes: bytes.subarray(split).toString("base64") },
      ],
    },
    false,
  );
  assert.deepEqual(request.postDataBuffer(), bytes);
  assert.deepEqual(request.postDataJSON(), { city: "Montréal" });
  assert.equal(new BrowserRequest(data, false).postDataJSON(), null);
  assert.deepEqual(
    new BrowserRequest({ ...data, postData: "" }, false).postDataBuffer(),
    Buffer.alloc(0),
  );
  const withHeaders = new BrowserRequest({ ...data, headers: { "X-Test": "1" } }, false);
  assert.equal(withHeaders.headers(), withHeaders.headers());
  assert.deepEqual(withHeaders.headers(), { "x-test": "1" });
});

test("URL matchers distinguish exact strings, path segments, globs and literal query syntax", () => {
  const url = "http://localhost/items/a+b.json?v=1";
  assert.equal(urlMatcher(url)(url), true);
  assert.equal(urlMatcher(url)(`${url}2`), false);
  assert.equal(urlMatcher("http://*/*.json?v=*")(url), false);
  assert.equal(urlMatcher("**/a+b.json?v=*")(url), true);
  assert.equal(urlMatcher("***/a+b.json?v=*")(url), true);
  assert.equal(urlMatcher("**/a+b.json?v=*")(url.replace("+", "")), false);
  assert.equal(urlMatcher("**/a+b.json?v=*")(url.replace("?", "!")), false);
  assert.equal(urlMatcher((url) => url.searchParams.get("v") === "1")(url), true);
});

test("stateful URL patterns are independent of previous requests and caller state", () => {
  for (const pattern of [/http/g, /http/y]) {
    pattern.lastIndex = 1;
    const matches = urlMatcher(pattern);
    assert.equal(matches("http://localhost/"), true);
    assert.equal(matches("http://localhost/"), true);
    assert.equal(pattern.lastIndex, 1);
  }
});

test("routing respects precedence, fallback, usage limits and original matcher identity", () => {
  const url = "http://localhost/fixture";
  const match = /fixture/g;
  const first = routingRule(match, () => {});
  const second = routingRule(match, () => {}, 2);
  const rules = [first, second];
  assert.equal(matchingRoute(rules, url, new Set()), second);
  assert.equal(matchingRoute(rules, url, new Set([second])), first);
  assert.equal(matchingRoute(rules, url, new Set()), second);
  assert.deepEqual(rules, [first]);
  removeRoute(rules, match, second.handle);
  assert.deepEqual(rules, [first]);
  removeRoute(rules, match, first.handle);
  assert.deepEqual(rules, []);
});
