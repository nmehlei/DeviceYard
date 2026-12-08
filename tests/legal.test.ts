import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

// Pins the Community legal texts (CLA and trademark notice). A published version is
// immutable: legal/versions.json records its sha256 and may only grow against origin/main.

const root = resolve(__dirname, "..");
const readBytes = (file: string): Buffer => readFileSync(join(root, file));
const read = (file: string): string => readBytes(file).toString("utf8");
const sha256 = (buffer: Buffer): string => createHash("sha256").update(buffer).digest("hex");

const LICENSOR =
  "Nicolas Mehlei, trading as CodeBakery, Galgenberg 39A, 22880 Wedel, Germany. " +
  "VAT ID DE366809828. hello@codebakery.net";

const TEXTS: Record<string, string> = {
  "CLA.md": "# DeviceYard Contributor Licence Agreement",
  "TRADEMARKS.md": "# DeviceYard and CodeBakery Names",
};

describe.each(Object.entries(TEXTS))("%s", (file, title) => {
  test("exists", () => {
    expect(existsSync(join(root, file))).toBe(true);
  });

  test("starts with its title and version line and ends with its change log", () => {
    const text = read(file);
    const lines = text.split("\n");
    expect(lines[0]).toBe(title);
    expect(lines[1]).toBe("");
    expect(lines[2]).toMatch(/^Version 1\.0, effective \d{4}-\d{2}-\d{2}$/);
    const effective = lines[2].slice(-10);
    const changes = text.split("\n## Changes\n");
    expect(changes).toHaveLength(2);
    expect(changes[1]).not.toMatch(/^## /m);
    expect(changes[1]).toContain(`1.0 (${effective}): first version.`);
  });

  test("names the licensor exactly as the imprint does", () => {
    expect(read(file)).toContain(LICENSOR);
  });

  test("contains no placeholders, mark symbols or review claims", () => {
    const text = read(file);
    for (const word of ["TODO", "TBD", "XXX", "®"]) {
      expect(text).not.toContain(word);
    }
    expect(text).not.toMatch(/lawyer/i);
    // "registered" only ever appears as "not registered".
    expect(text.replace(/\bnot registered\b/gi, "")).not.toMatch(/registered/i);
    expect(text).not.toMatch(/\[[A-Z][A-Z0-9 _-]*\]/);
    expect(text).not.toMatch(/<(?!https?:\/\/)[a-z][^>]*>/i);
  });

  test("relative links point at files in the repository", () => {
    const links = [...read(file).matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)].map((m) => m[1]);
    for (const link of links.filter((l) => !/^[a-z]+:/i.test(l))) {
      expect(existsSync(join(root, link))).toBe(true);
    }
  });
});

describe("CLA.md", () => {
  const cla = () => read("CLA.md");

  test("grants a non-exclusive licence with sublicensing and a patent licence", () => {
    const text = cla();
    expect(text).toContain("non-exclusive");
    expect(text).toContain("sublicense");
    expect(text).toContain("patent");
  });

  test.each([
    "including proprietary licence terms",
    "(§ 31a UrhG)",
    "(§§ 32 and 32a UrhG) remain unaffected",
    "(§ 41 UrhG)",
    "Nothing in this Agreement limits the rights that AGPL-3.0-only grants anyone.",
  ])("contains the clause %s", (phrase) => {
    expect(cla().replace(/\s+/g, " ")).toContain(phrase);
  });

  test("has the entity addendum", () => {
    expect(cla()).toMatch(/^## Entity contributions$/m);
  });

  test("does not assign copyright", () => {
    expect(cla()).not.toMatch(/assign\w*\W+(?:\w+\W+){0,3}copyright/i);
  });
});

describe("TRADEMARKS.md", () => {
  test("says the names are not registered", () => {
    expect(read("TRADEMARKS.md")).toContain("not registered");
  });

  test.each([
    "(§ 5 (2) MarkenG)",
    "(§ 5 (3) MarkenG)",
    "This notice does not limit anything AGPL-3.0-only allows you to do with the code.",
  ])("contains the clause %s", (phrase) => {
    expect(read("TRADEMARKS.md").replace(/\s+/g, " ")).toContain(phrase);
  });
});

describe("links to the legal texts", () => {
  test("CONTRIBUTING.md links CLA.md", () => {
    expect(read("CONTRIBUTING.md")).toMatch(/\]\(CLA\.md\)/);
  });

  test("README.md links TRADEMARKS.md and CLA.md", () => {
    const readme = read("README.md");
    expect(readme).toMatch(/\]\(TRADEMARKS\.md\)/);
    expect(readme).toMatch(/\]\(CLA\.md\)/);
  });
});

describe("legal/versions.json", () => {
  const manifest = (): Record<string, Record<string, string>> => JSON.parse(read("legal/versions.json"));

  test.each(Object.keys(TEXTS))("pins the current version of %s by hash", (file) => {
    const version = /^Version (\S+), effective/m.exec(read(file))?.[1];
    expect(version).toBe("1.0");
    expect(manifest()[file]?.[version as string]).toBe(sha256(readBytes(file)));
  });

  const git = (...args: string[]): string =>
    execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

  // origin/main must resolve (CI checks out with fetchDepth: 0); a missing ref fails.
  // The test skips only while origin/main resolves but has no manifest yet.
  let originResolves = true;
  let published: string | undefined;
  try {
    git("rev-parse", "--verify", "--quiet", "origin/main^{commit}");
    try {
      published = git("show", "origin/main:legal/versions.json");
    } catch {
      published = undefined;
    }
  } catch {
    originResolves = false;
  }

  const appendOnly = originResolves && published === undefined ? test.skip : test;
  appendOnly("is append-only against origin/main", () => {
    if (!originResolves) {
      throw new Error("origin/main cannot be resolved; fetch it (git fetch origin main) before running this test");
    }
    const before: Record<string, Record<string, string>> = JSON.parse(published as string);
    const now = manifest();
    for (const [file, versions] of Object.entries(before)) {
      for (const [version, hash] of Object.entries(versions)) {
        expect({ file, version, hash: now[file]?.[version] }).toEqual({ file, version, hash });
      }
    }
  });
});
