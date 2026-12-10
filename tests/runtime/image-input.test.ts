import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { estimateTokens } from "../../src/runtime/gateway-helpers.js";
import { MAX_IMAGE_BYTES } from "../../src/runtime/image-limits.js";
import { createBuiltinFsTools } from "../../src/runtime/tools/fs-tools.js";
import { parsePromptImages } from "../../src/protocol/stdio-helpers.js";

const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

async function workspace(): Promise<string> {
  return mkdtemp(join(tmpdir(), "rook-image-input-"));
}

function readTool(cwd: string) {
  const tool = createBuiltinFsTools(cwd).find((t) => t.name === "read");
  if (!tool) throw new Error("read tool missing");
  return tool;
}

describe("read tool images", () => {
  it("returns the image as an image part the model can receive", async () => {
    const cwd = await workspace();
    await writeFile(join(cwd, "shot.png"), Buffer.from(PNG_BASE64, "base64"));

    const result = await readTool(cwd).execute("call-1", { path: "shot.png" });

    expect(result.isError).toBeFalsy();
    expect(result.content).toEqual([
      { type: "text", text: "Read image file [image/png]" },
      { type: "image", data: PNG_BASE64, mimeType: "image/png" },
    ]);
  });

  it("refuses images over the byte limit with an actionable error", async () => {
    const cwd = await workspace();
    await writeFile(join(cwd, "huge.png"), Buffer.alloc(MAX_IMAGE_BYTES + 1));

    const result = await readTool(cwd).execute("call-2", { path: "huge.png" });

    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({
      type: "text",
      text: expect.stringContaining("limit is"),
    });
    expect(result.content.some((part) => part.type === "image")).toBe(false);
  });
});

describe("estimateTokens with images", () => {
  it("counts an image as a fixed estimate instead of its base64 length", () => {
    const large = "A".repeat(4_000_000);
    const tokens = estimateTokens([
      {
        content: [
          { type: "text", text: "look" },
          { type: "image", data: large, mimeType: "image/png" },
        ],
      },
    ]);
    expect(tokens).toBeLessThan(2_000);
  });
});

describe("parsePromptImages", () => {
  it("accepts supported images and rejects anything else", () => {
    expect(
      parsePromptImages([{ data: PNG_BASE64, mimeType: "image/png" }]),
    ).toEqual([{ data: PNG_BASE64, mimeType: "image/png" }]);
    expect(parsePromptImages(undefined)).toEqual([]);

    expect(() =>
      parsePromptImages([{ data: PNG_BASE64, mimeType: "image/svg+xml" }]),
    ).toThrow(/mimeType/);
    expect(() =>
      parsePromptImages([{ data: "not base64!", mimeType: "image/png" }]),
    ).toThrow(/base64/);
    expect(() =>
      parsePromptImages(
        Array.from({ length: 5 }, () => ({
          data: PNG_BASE64,
          mimeType: "image/png",
        })),
      ),
    ).toThrow(/at most 4/);
  });
});
