import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { storedRoutes } from "./stored-routes.mjs";

const dir = mkdtempSync(path.join(os.tmpdir(), "stored-routes-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const put = (file: string, text: string) => {
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), text);
};

describe("storedRoutes", () => {
  it("lists every route by URL and marks the pages that are stored whole", () => {
    put("(public)/[[...slug]]/page.tsx", 'export const dynamic = "error";\nexport default function P() {}');
    put("(site)/member/page.tsx", 'export const dynamic = "force-dynamic";');
    put("(site)/plain/page.tsx", '// 不是 dynamic = "error"\nexport default function P() {}');
    put("api/x/[id]/route.ts", 'export const dynamic = "error";');
    put("_private/page.tsx", "");
    put("(public)/layout.tsx", "");
    expect(storedRoutes(dir)).toEqual([
      { path: "/[[...slug]]", stored: true },
      { path: "/api/x/[id]", stored: false },
      { path: "/member", stored: false },
      { path: "/plain", stored: false },
    ]);
  });
});
