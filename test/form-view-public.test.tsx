import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

// 公開表單送到瀏覽器的 HTML:手機鍵盤、自動填入、必填與標籤。互動(一次標出所有沒填的、焦點)在瀏覽器裡驗。

vi.mock("next/navigation", () => ({ useRouter: () => ({ push() {}, refresh() {} }) }));
// next/dynamic 在 workers pool 載不起來(同 blog-layout.test.tsx)。
vi.mock("next/dynamic", () => ({ default: () => () => null }));
vi.mock("@/ext/dx/fields/RichtextField", () => ({ RichtextField: () => null }));
vi.mock("@/ext/dx/fields/MediaField", () => ({ MediaField: () => null }));
vi.mock("@/ext/dx/fields/GalleryField", () => ({ GalleryField: () => null }));

import { FormView, inputKindOf } from "../src/ext/dx/views/FormView";
import { fieldErrorText } from "../src/ext/dx/views/field-errors";
import { getMessages } from "../src/lib/i18n";
import type { DeclarativeField } from "../src/ext/dx/manifest";

const fields: DeclarativeField[] = [
  { key: "name", type: "text", required: true },
  { key: "email", type: "text", required: true },
  { key: "contactPhone", type: "text" },
  { key: "count", type: "number", required: true },
  { key: "agree", type: "boolean", label: { en: "I agree", "zh-Hant": "我同意" } },
];
const input = (html: string, key: string) => new RegExp(`<input[^>]*id="field-${key}"[^>]*>`).exec(html)![0];

describe("public form markup", () => {
  const html = renderToStaticMarkup(<FormView mode="public" extId="contact" typeName="message" title="聯絡我們" fields={fields} locale="zh-Hant" />);

  it("tells the phone which keyboard to show and the browser what to fill in", () => {
    expect(input(html, "email")).toMatch(/type="email".*autoComplete="email"|autoComplete="email".*type="email"/i);
    expect(input(html, "contactPhone")).toContain('type="tel"');
    expect(input(html, "name")).toMatch(/autocomplete="name"/i);
  });

  it("says which fields are required, and labels a switch", () => {
    for (const key of ["name", "email", "count"]) expect(input(html, key), key).toContain('aria-required="true"');
    expect(input(html, "contactPhone")).not.toContain("aria-required");
    expect(html).toMatch(/<label[^>]*for="field-agree"[^>]*>我同意<\/label>/);
  });

  it("has a real submit button, so Enter and the phone's Go key send it", () => {
    expect(html).toContain('type="submit"');
  });

  it("the admin form asks for none of the visitor's own details", () => {
    const admin = renderToStaticMarkup(<FormView extId="contact" typeName="message" fields={fields} locale="zh-Hant" backHref="/admin" />);
    expect(input(admin, "email")).toContain('type="text"');
    expect(input(admin, "email")).not.toMatch(/autocomplete/i);
  });
});

describe("admin save bar", () => {
  const bar = (html: string) => /<div inert=""[^>]*class="([^"]*)"/.exec(html)?.[1];

  it("takes no clicks while it is hidden: it lies over the bottom of the page", () => {
    const html = renderToStaticMarkup(<FormView extId="news" typeName="item" fields={fields} locale="en" backHref="/admin" />);
    expect(bar(html)).toContain("opacity-0");
  });
});

describe("messages for fields the server rejected", () => {
  it("never shows the developer's code", () => {
    for (const locale of ["en", "zh-Hant"] as const) {
      const m = getMessages(locale);
      expect(fieldErrorText("required", m)).toBe(m["extForm.public.requiredField"]);
      expect(fieldErrorText("expected finite number", m)).toBe(m["extForm.error.invalidValue"]);
    }
  });
});

it("guesses only from the last word of a text field's key", () => {
  const kind = (key: string, over: Partial<DeclarativeField> = {}) => inputKindOf({ key, type: "text", ...over });
  expect([kind("work_email"), kind("companyWebsite"), kind("emailSubject"), kind("hotel")]).toEqual(["email", "url", undefined, undefined]);
  expect(kind("email", { multiline: true })).toBeUndefined();
  expect(kind("phone", { type: "number" })).toBeUndefined();
});
