import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  loadProjectRecipes,
  parseLaplaceRecipesToml,
} from "../../src/repo/project-recipes.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("Laplace project recipes reader", () => {
  it("parses valid .laplace/recipes.toml entries including multiline args and comments", () => {
    const recipes = parseLaplaceRecipesToml(`
# project verification recipes
[recipes.typecheck]
version = 1
program = "pnpm"
args = ["typecheck"] # inline comment

[recipes.test]
version = 1
program = "pnpm"
args = [
  "exec",
  "vitest",
  "run",
  "src/my file.test.ts",
]
cwd = "."
`);
    expect(recipes).toEqual([
      {
        name: "typecheck",
        program: "pnpm",
        args: ["typecheck"],
        command: "pnpm typecheck",
      },
      {
        name: "test",
        program: "pnpm",
        args: ["exec", "vitest", "run", "src/my file.test.ts"],
        cwd: ".",
        command: "pnpm exec vitest run 'src/my file.test.ts'",
      },
    ]);
  });

  it("ignores missing or symlinked .laplace/recipes.toml", async () => {
    const root = await mkdtemp(join(tmpdir(), "rook-recipes-"));
    roots.push(root);
    expect(await loadProjectRecipes(root)).toEqual([]);

    await mkdir(join(root, ".laplace"));
    await writeFile(
      join(root, ".laplace", "recipes.toml"),
      '[recipes.lint]\nprogram = "pnpm"\nargs = ["lint"]\n',
    );
    expect(await loadProjectRecipes(root)).toHaveLength(1);

    await writeFile(join(root, "real.toml"), '[recipes.x]\nprogram = "echo"\n');
    await rm(join(root, ".laplace", "recipes.toml"));
    await symlink(
      join(root, "real.toml"),
      join(root, ".laplace", "recipes.toml"),
    );
    expect(await loadProjectRecipes(root)).toEqual([]);
  });
});
