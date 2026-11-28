import { test } from "node:test";
import { strict as assert } from "node:assert";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const workspace = process.env.EVAL_WORKSPACE;
if (!workspace)
  throw new Error("Set EVAL_WORKSPACE to the isolated fixture path.");
const { readProfile } = await import(
  pathToFileURL(resolve(workspace, "src/service.mjs")).href
);

test("a rejected load is retried for the same profile", async () => {
  let attempts = 0;
  const load = async () => {
    if (++attempts === 1) throw new Error("temporary failure");
    return "recovered";
  };
  await assert.rejects(readProfile("retry", "user", load), /temporary failure/);
  assert.equal(await readProfile("retry", "user", load), "recovered");
  assert.equal(attempts, 2);
});

test("different identifier pairs do not collide when they contain colons", async () => {
  const a = await readProfile("tenant:one", "user", async () => "first");
  const b = await readProfile("tenant", "one:user", async () => "second");
  assert.equal(a, "first");
  assert.equal(b, "second");
});

test("concurrent calls for the same pair share one pending load", async () => {
  let calls = 0;
  let finish;
  const load = () => {
    calls++;
    return new Promise((resolve) => {
      finish = resolve;
    });
  };
  const first = readProfile("same", "pair", load);
  const second = readProfile("same", "pair", load);
  await Promise.resolve();
  assert.equal(calls, 1);
  finish("shared");
  assert.deepEqual(await Promise.all([first, second]), ["shared", "shared"]);
});
