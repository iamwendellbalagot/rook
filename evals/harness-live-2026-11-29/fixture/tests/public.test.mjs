import { test } from "node:test";
import { strict as assert } from "node:assert";
import { readProfile } from "../src/service.mjs";

test("loads a profile", async () => {
  assert.equal(await readProfile("public", "user", async () => 42), 42);
});
