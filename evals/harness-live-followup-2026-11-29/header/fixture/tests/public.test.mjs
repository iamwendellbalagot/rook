import { test } from "node:test";
import { strict as assert } from "node:assert";
import { parseRetryAfter } from "../src/retry-after.mjs";

test("converts positive delay seconds to milliseconds", () => {
  assert.equal(parseRetryAfter("2", 0), 2000);
});
