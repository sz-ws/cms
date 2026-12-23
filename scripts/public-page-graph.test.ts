// 公開頁不下載後台的編輯器與表格。
//
// Next 把一個伺服器進入點靜態 import 得到的每一個 "use client" 模組(連同它自己靜態 import 的東西)都排進
// 那個進入點的 JS。這裡照同一條規則走原始碼:從公開頁與根 layout 出發,走到的 client 模組不能帶到後台的畫面。
// 紅了:在走到它的那個 server component 改從 src/ext/dx/views/lazy.tsx import。
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "..");
const rel = (file: string) => path.relative(root, file);

function resolve(from: string, spec: string): string | null {
  const base = spec.startsWith("@/") ? path.join(root, "src", spec.slice(2)) : spec.startsWith(".") ? path.resolve(path.dirname(from), spec) : null;
  if (!base) return null;
  for (const end of ["", ".ts", ".tsx", "/index.ts", "/index.tsx"]) {
    const file = base + end;
    if (/\.tsx?$/.test(file) && existsSync(file) && statSync(file).isFile()) return file;
  }
  return null;
}

/** 執行期真的會載入的靜態 import(型別 import 編譯後不存在)。伺服器端的 `import()` 照樣算:Next 不會因此拆開。 */
function parse(file: string): { client: boolean; statics: string[]; dynamics: string[]; packages: string[] } {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const first = source.statements[0];
  const client = !!first && ts.isExpressionStatement(first) && ts.isStringLiteral(first.expression) && first.expression.text === "use client";
  const statics: string[] = [];
  const dynamics: string[] = [];
  const packages: string[] = [];
  const add = (list: string[], node: ts.Expression) => {
    if (!ts.isStringLiteral(node)) return;
    const found = resolve(file, node.text);
    if (found) list.push(found);
    else if (list === statics && !/^[.@]\//.test(node.text)) packages.push(node.text);
  };
  for (const s of source.statements) {
    if (ts.isImportDeclaration(s)) {
      const named = s.importClause?.namedBindings;
      const typesOnly =
        s.importClause?.isTypeOnly ||
        (!!named && ts.isNamedImports(named) && !s.importClause?.name && named.elements.length > 0 && named.elements.every((e) => e.isTypeOnly));
      if (!typesOnly) add(statics, s.moduleSpecifier);
    } else if (ts.isExportDeclaration(s) && s.moduleSpecifier && !s.isTypeOnly) add(statics, s.moduleSpecifier);
  }
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0]) add(dynamics, node.arguments[0]);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { client, statics, dynamics, packages };
}

/** 從這些伺服器檔出發,瀏覽器會拿到的檔案與套件 → 帶它進來的那個 client 模組。 */
function browserCode(entries: string[]): Map<string, string> {
  const out = new Map<string, string>();
  const seen = new Set<string>();
  const client = (file: string, via: string) => {
    if (out.has(rel(file))) return;
    out.set(rel(file), via);
    const { statics, packages } = parse(file);
    for (const p of packages) if (!out.has(p)) out.set(p, via);
    for (const next of statics) client(next, via);
  };
  const server = (file: string) => {
    // 站台自己裝的插件(每個站不同)不在這裡管,規則寫在 src/ext/META.md。
    if (seen.has(file) || rel(file) === "extensions/registry.ts") return;
    seen.add(file);
    const mod = parse(file);
    if (mod.client) return client(file, rel(file));
    for (const next of [...mod.statics, ...mod.dynamics]) server(next);
  };
  for (const entry of entries) server(path.join(root, entry));
  return out;
}

const sent = browserCode(["src/app/layout.tsx", "src/app/(public)/layout.tsx", "src/app/(public)/not-found.tsx", "src/app/(public)/[[...slug]]/page.tsx"]);

describe("what a public page sends to the browser", () => {
  it("is found at all (the walk works)", () => {
    expect([...sent.keys()]).toContain("src/components/DateTimeProvider.tsx");
    expect([...sent.keys()]).toContain("src/ext/dx/views/lazy.tsx");
  });

  it.each([
    /^src\/ext\/dx\/views\/(?!lazy\.tsx|field-utils\.ts)/,
    /^src\/ext\/dx\/fields\//,
    /^src\/components\/admin\/(?!AdminLink\.tsx)/,
    /^src\/lib\/i18n\/(en|zh-hant)\.ts$/,
    /^(zod|motion|motion\/react|react-day-picker|date-fns|@tiptap\/.*|@codemirror\/.*|torph\/react)$/,
  ])("does not include %s", (banned) => {
    expect([...sent].filter(([file]) => banned.test(file)).map(([file, via]) => `${file} (via ${via})`)).toEqual([]);
  });
});

describe("what a public form sends to the browser", () => {
  const form = browserCode(["src/ext/dx/views/FormView.tsx"]);
  it("draws text fields and leaves the calendar and the admin's fields to their own chunks", () => {
    expect([...form.keys()]).toContain("src/ext/dx/fields/TextField.tsx");
    const heavy = /^(src\/ext\/dx\/fields\/(admin-fields|Media|Gallery|Json|Relation|Group|Repeater|Blocks)|src\/components\/ui\/(calendar|combobox)|react-day-picker$)/;
    expect([...form].filter(([file]) => heavy.test(file)).map(([file]) => file)).toEqual([]);
  });
});
