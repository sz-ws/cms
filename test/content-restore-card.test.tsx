import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { en } from "../src/lib/i18n/en";

vi.mock("@/lib/i18n/I18nProvider", () => ({
  useT: () => (key: string, params: Record<string, unknown> = {}) =>
    ((en as Record<string, string>)[key] ?? `MISSING ${key}`).replace(/\{(\w+)\}/g, (_m, name: string) => String(params[name])),
}));

import { CheckedReport, ContentRestoreCard } from "../src/components/admin/ContentRestoreCard";

// 還原卡:檢查完要說清楚會發生什麼、哪幾行有問題,以及檔案沒有什麼。

const info = { ok: true as const, entries: 9, exportedAt: 1, unreadable: [4, 7], next: null };
const tally = { seen: 9, new: 3, same: 2, differs: 1, skipped: 3, due: 1, created: 0, replaced: 0, kept: 1, problems: [{ line: 6, type: "blog.post", name: "hello", reason: "in_trash" as const }] };

describe("ContentRestoreCard", () => {
  it("starts with a file picker and says what a file does not hold", () => {
    const html = renderToStaticMarkup(<ContentRestoreCard />);
    expect(html).toContain('type="file"');
    expect(html).toContain("orders, the trash and version history are not in it");
    expect(html).not.toContain("MISSING");
  });

  it("lists the counts, the unreadable lines and each problem with its line", () => {
    const html = renderToStaticMarkup(<CheckedReport name="site.ndjson" info={info} tally={tally} />);
    for (const text of ["Nothing has changed yet", "3 not on this site", "2 already here", "1 here but different", "1 have a publish time", "2 lines can&#x27;t be read: 4, 7", "3 can&#x27;t be restored", "Line 6 · blog.post · hello", "In the trash"]) {
      expect(html).toContain(text);
    }
    expect(html).not.toContain("MISSING");
    expect(html).not.toContain("Download the next part");
  });

  it("offers the next part of a file that holds only part of the site", () => {
    const html = renderToStaticMarkup(<CheckedReport name="a" info={{ ...info, next: { after: "x" } }} tally={tally} />);
    expect(html).toContain("Download the next part");
  });
});
