import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { KeyboardEvent } from "react";
import {
  conflictRows,
  excerptPair,
  plainValue,
  readConflict,
  type ConflictField,
  type FormSnapshot,
} from "../src/ext/dx/edit-conflict";
import { stopEnterSubmit } from "../src/ext/dx/views/enter-submit";
import { confirmLeave, guardLeave, leavesPage } from "../src/ext/dx/views/leave-guard";
import {
  clearAllLocalDrafts,
  localDraftKey,
  readDrafts,
  removeDrafts,
  resumeDrafts,
  writeDraft,
  type LocalDraft,
} from "../src/ext/dx/views/local-draft";

// 兩個編輯器共用的「編輯一筆內容」(ext/dx/views/use-entry-editing.tsx)裡的純邏輯:
// 衝突時列出什麼、本機副本、哪些點擊算離開、Enter 不送出。

const snap = (values: Record<string, unknown>, rest: Partial<FormSnapshot> = {}): FormSnapshot => ({
  values,
  status: "draft",
  publishAt: null,
  extra: {},
  ...rest,
});

const field = (key: string): ConflictField => ({ key, label: key, type: "text" });
const FIELDS = {
  values: [field("title"), field("summary")],
  extra: [field("sub")],
  status: { key: "status", label: "Status", type: "status" as const },
  schedule: { key: "publishAt", label: "Schedule", type: "schedule" as const },
};
const rows = (copies: Parameters<typeof conflictRows>[1]) => conflictRows(FIELDS, copies).map((r) => r.key);

describe("what a save would overwrite", () => {
  const base = snap({ title: "A", summary: "s" });

  it("lists what the other person changed and I have differently", () => {
    const mine = snap({ title: "Mine", summary: "s" });
    const theirs = snap({ title: "Theirs", summary: "also changed" }, { status: "published" });
    expect(rows({ base, mine, theirs })).toEqual(["title", "summary", "status"]);
  });

  it("is empty when they changed nothing, or changed it to what I have", () => {
    const mine = snap({ title: "B", summary: "s" });
    expect(rows({ base, mine, theirs: base })).toEqual([]);
    expect(rows({ base, mine, theirs: mine })).toEqual([]);
  });

  it("does not report my own save whose reply never arrived", () => {
    const attempt = snap({ title: "B", summary: "s" });
    const mine = snap({ title: "C", summary: "s" });
    expect(rows({ base, mine, theirs: attempt })).toEqual(["title"]);
    expect(rows({ base, mine, theirs: attempt, attempt })).toEqual([]);
  });

  it("lists every difference when the starting point is unknown", () => {
    expect(rows({ base: null, mine: snap({ title: "B", summary: "s" }), theirs: base })).toEqual(["title"]);
  });

  it("compares extra fields and the schedule, which a published entry does not have", () => {
    const theirs = snap(base.values, { publishAt: 5, extra: { sub: "x" } });
    expect(rows({ base, mine: base, theirs })).toEqual(["sub", "publishAt"]);
    const published = snap(base.values, { status: "published", publishAt: 5 });
    expect(rows({ base, mine: base, theirs: published })).toEqual(["status"]);
  });

  it("shows the part of a long text that differs", () => {
    const long = "x".repeat(500);
    const [a, b] = excerptPair(`${long}AAA`, `${long}BBB`);
    expect(a).toContain("AAA");
    expect(b).toContain("BBB");
    expect(a.length).toBeLessThan(200);
  });

  it("flattens structured values and reads only a well-formed conflict", () => {
    expect(plainValue([{ q: "Q", a: "" }, { q: "R" }])).toBe("Q, R");
    expect(readConflict({ error: "validation" })).toBeNull();
    expect(readConflict({ error: "edit_conflict", entry: { data: { a: 1 }, status: "published", updatedAt: 3 } })).toEqual({
      data: { a: 1 },
      status: "published",
      publishAt: null,
      updatedAt: 3,
      changedBy: null,
    });
  });
});

describe("the recovery copy on this device", () => {
  const store = new Map<string, string>();
  beforeEach(() => {
    store.clear();
    vi.stubGlobal("window", {
      localStorage: {
        get length() {
          return store.size;
        },
        key: (i: number) => [...store.keys()][i] ?? null,
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, v),
        removeItem: (k: string) => void store.delete(k),
      },
    });
    resumeDrafts();
  });
  afterEach(() => vi.unstubAllGlobals());

  const draft = (id: string, title: string, savedAt = Date.now()): LocalDraft => ({
    id,
    savedAt,
    baseVersion: 1,
    snapshot: snap({ title }),
  });
  const key = localDraftKey("u1", "blog.post", "e1");

  it("is kept per person and entry", () => {
    writeDraft(key, draft("a", "mine"));
    expect(readDrafts(key)).toHaveLength(1);
    expect(readDrafts(localDraftKey("u2", "blog.post", "e1"))).toEqual([]);
    expect(readDrafts(localDraftKey("u1", "blog.post", "e2"))).toEqual([]);
    expect(readDrafts(localDraftKey("u1", "blog.post", undefined))).toEqual([]);
  });

  it("replaces its own copy and leaves another tab's alone", () => {
    writeDraft(key, draft("a", "one"));
    writeDraft(key, draft("b", "other tab"));
    writeDraft(key, draft("a", "two"));
    expect(readDrafts(key).map((d) => d.snapshot.values.title)).toEqual(["two", "other tab"]);
    removeDrafts(key, ["a"]);
    expect(readDrafts(key).map((d) => d.id)).toEqual(["b"]);
    removeDrafts(key, ["b"]);
    expect(store.size).toBe(0);
  });

  it("ignores old and damaged copies", () => {
    writeDraft(key, draft("old", "x", Date.now() - 40 * 24 * 60 * 60 * 1000));
    expect(readDrafts(key)).toEqual([]);
    store.set(key, "{not json");
    expect(readDrafts(key)).toEqual([]);
  });

  it("is gone after signing out, and an editor still open cannot write it back", () => {
    store.set("unrelated", "1");
    writeDraft(key, draft("a", "secret"));
    clearAllLocalDrafts();
    writeDraft(key, draft("a", "secret"));
    expect([...store.keys()]).toEqual(["unrelated"]);
    resumeDrafts();
    writeDraft(key, draft("a", "next sign-in"));
    expect(readDrafts(key)).toHaveLength(1);
  });

  it("does nothing when the browser refuses storage", () => {
    vi.stubGlobal("window", {
      get localStorage(): Storage {
        throw new Error("denied");
      },
    });
    expect(() => writeDraft(key, draft("a", "x"))).not.toThrow();
    expect(readDrafts(key)).toEqual([]);
  });
});

describe("which clicks leave the page", () => {
  const HERE = "https://cms.test/admin/ext/blog?id=1";
  const click = (href: string | null, attrs: Record<string, string> = {}, event: Partial<MouseEvent> = {}) => {
    const link = {
      getAttribute: (n: string) => (n === "href" ? href : (attrs[n] ?? null)),
      hasAttribute: (n: string) => n in attrs,
    };
    return leavesPage(
      { button: 0, target: { closest: () => (href === null ? null : link) }, ...event } as unknown as MouseEvent,
      HERE,
    );
  };

  it("asks for another page of the admin and for another entry", () => {
    expect(click("/admin/media")).toBe(true);
    expect(click("/admin/ext/blog?id=2")).toBe(true);
  });

  it("does not ask when this page stays", () => {
    expect(click(null)).toBe(false);
    expect(click("#history")).toBe(false);
    expect(click("/admin/media", { target: "_blank" })).toBe(false);
    expect(click("/api/files/x", { download: "" })).toBe(false);
    expect(click("/admin/media", {}, { metaKey: true })).toBe(false);
    // 別的網站:整頁換頁,由 beforeunload 問。
    expect(click("https://example.com/")).toBe(false);
  });
});

describe("Enter in the edit form", () => {
  const press = (tagName: string, type = "text", inside = true, key: Partial<KeyboardEvent> = { key: "Enter" }) => {
    const preventDefault = vi.fn();
    stopEnterSubmit({
      ...key,
      target: { tagName, type },
      currentTarget: { contains: () => inside },
      preventDefault,
    } as unknown as KeyboardEvent<HTMLFormElement>);
    return preventDefault.mock.calls.length > 0;
  };

  it("does not submit from a single-line input, nor while an input method is choosing a word", () => {
    expect(press("INPUT")).toBe(true);
    expect(press("INPUT", "text", true, { key: "Process", keyCode: 229 })).toBe(false);
    expect(press("INPUT", "text", true, { key: "Enter", keyCode: 229 })).toBe(true);
  });

  it("still works in buttons, text areas and dialogs outside the form", () => {
    expect(press("BUTTON", "submit")).toBe(false);
    expect(press("INPUT", "submit")).toBe(false);
    expect(press("TEXTAREA")).toBe(false);
    expect(press("INPUT", "text", false)).toBe(false);
    expect(press("INPUT", "text", true, { key: "a" })).toBe(false);
  });
});

describe("several unsaved places on one page", () => {
  it("asks once, and keeps asking until the last one is saved", () => {
    const listeners: string[] = [];
    const confirm = vi.fn(() => false);
    vi.stubGlobal("window", {
      confirm,
      addEventListener: (type: string) => listeners.push(type),
      removeEventListener: (type: string) => listeners.splice(listeners.indexOf(type), 1),
    });
    try {
      const settings = guardLeave("Leave?");
      const style = guardLeave("Leave?");
      expect(listeners).toEqual(["click", "beforeunload"]);
      style();
      expect(confirmLeave()).toBe(false);
      expect(confirm).toHaveBeenCalledTimes(1);
      settings();
      expect(confirmLeave()).toBe(true);
      expect(listeners).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
