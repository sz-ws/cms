// public/fonts/chiron-hei-hk/ 長期快取(public/_headers),所以換字型檔時每個網址的版本都要跟著換。
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "..");
const read = (file: string) => readFileSync(path.join(root, file), "utf8");
const css = read("public/fonts/chiron-hei-hk/chiron-hei-hk.css");
const version = /^ \* Version: (\S+)$/m.exec(css)?.[1];

describe("the Chinese web font", () => {
  it("has its version in every URL", () => {
    expect(version).toBeTruthy();
    const urls = [...css.matchAll(/url\('([^']+)'\)/g)].map((m) => m[1]);
    expect(urls.length).toBeGreaterThan(100);
    expect(urls.filter((url) => !url.endsWith(`.woff2?v=${version}`))).toEqual([]);
    expect(urls.filter((url) => !existsSync(path.join(root, "public", url.split("?")[0])))).toEqual([]);
    expect(read("src/app/layout.tsx")).toContain(`"/fonts/chiron-hei-hk/chiron-hei-hk.css?v=${version}"`);
  });

  it("is cached for a year and does not block the first paint", () => {
    expect(read("public/_headers")).toMatch(/^\/fonts\/chiron-hei-hk\/\*\n {2}Cache-Control: public,max-age=31536000,immutable$/m);
    expect(read("src/app/layout.tsx")).not.toMatch(/^import .*chiron-hei-hk\.css/m);
  });
});
