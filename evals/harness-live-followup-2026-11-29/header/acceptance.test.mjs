import { test } from "node:test";
import { strict as assert } from "node:assert";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

if (!process.env.EVAL_WORKSPACE) throw new Error("Set EVAL_WORKSPACE.");
const { parseRetryAfter } = await import(
  pathToFileURL(resolve(process.env.EVAL_WORKSPACE, "src/retry-after.mjs")).href
);

test("supports valid decimal seconds", () => {
  assert.equal(parseRetryAfter("1.5", 0), 1500);
  assert.equal(parseRetryAfter("0", 0), 0);
});

test("rejects blank, negative, nondecimal and malformed seconds", () => {
  for (const value of ["", "   ", "-1", "0x10", "1e3", "bogus", null])
    assert.equal(parseRetryAfter(value, 0), null, String(value));
});

test("clamps an expired HTTP date to zero", () => {
  assert.equal(
    parseRetryAfter(
      "Wed, 21 Oct 2015 07:28:00 GMT",
      Date.UTC(2015, 9, 21, 7, 29),
    ),
    0,
  );
});

test("returns the remaining milliseconds for a future HTTP date", () => {
  assert.equal(
    parseRetryAfter(
      "Wed, 21 Oct 2015 07:28:00 GMT",
      Date.UTC(2015, 9, 21, 7, 27),
    ),
    60_000,
  );
});
