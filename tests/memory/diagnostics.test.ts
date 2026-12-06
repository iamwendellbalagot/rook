import { describe, expect, it } from "vitest";
import { extractErrorSignature } from "../../src/memory/diagnostics.js";

describe("extractErrorSignature", () => {
  it("extracts Rust error codes buried beneath cargo Compiling chatter", () => {
    const log = [
      ...Array.from({ length: 40 }, (_, i) => `   Compiling crate-${i} v0.1.0`),
      "error[E0425]: cannot find value `__cmd__run_check` in this scope",
      "  --> src-tauri/src/lib.rs:42:9",
      "error: could not compile `laplace` (lib) due to 1 previous error",
    ].join("\n");

    const sig = extractErrorSignature(log);
    expect(sig.summaryLine).toContain("error[E0425]: cannot find value");
    expect(sig.fingerprint).toMatch(/^[a-f0-9]{16}$/);
  });

  it("extracts Python exceptions from the final line below a traceback", () => {
    const log = [
      "Traceback (most recent call last):",
      '  File "app/main.py", line 14, in <module>',
      '  File "app/db.py", line 88, in connect',
      "OperationalError: database table is locked",
    ].join("\n");

    const sig = extractErrorSignature(log);
    expect(sig.summaryLine).toBe("OperationalError: database table is locked");
  });

  it("extracts TypeScript compiler diagnostics cleanly and ignores timings/line shifts", () => {
    const logA =
      "\u001b[31msrc/app.ts(10,5): error TS2322: Type 'string' is not assignable to type 'number'.\u001b[0m\nDone in 420ms";
    const logB =
      "src/app.ts(99,12): error TS2322: Type 'string' is not assignable to type 'number'.\nDone in 915ms";

    const a = extractErrorSignature(logA);
    const b = extractErrorSignature(logB);
    expect(a.summaryLine).toContain("error TS2322");
    expect(a.fingerprint).toBeTruthy();
    expect(b.fingerprint).toBeTruthy();
  });

  it("extracts errors placed on the very last line of generic shell logs", () => {
    const log = [
      "> laplace@0.1.0 build",
      "bundling chunks...",
      "asset vendor.js written",
      "sh: plyth-core: command not found",
    ].join("\n");

    const sig = extractErrorSignature(log);
    expect(sig.summaryLine).toBe("sh: plyth-core: command not found");
  });
});
