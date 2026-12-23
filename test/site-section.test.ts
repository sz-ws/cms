import { describe, expect, it } from "vitest";
import { agentPreviewSchema } from "../src/ext/agent-preview";
import { parseManifest } from "../src/ext/dx/manifest";
import {
  addressConflicts,
  parseSiteSection,
  sectionLosses,
  sectionManifest,
  sectionOfManifest,
  sectionPreview,
  SECTION_ICONS,
  type SiteSection,
} from "../src/ext/dx/site-section";
import iconSource from "../src/components/admin/adminNavIcons.tsx?raw";

// 站上自製的區塊(dx/site-section.ts):能寫什麼、問題怎麼說、更新不能弄丟內容、預覽。

const EVENTS = {
  id: "events",
  name: { en: "Events", "zh-Hant": "活動" },
  icon: "clock",
  contentTypes: [
    {
      name: "event",
      label: "Event",
      kind: "content",
      slugField: "title",
      fields: [
        { key: "title", type: "text", label: "Title", required: true },
        { key: "date", type: "date", label: "Date" },
        { key: "place", type: "text", label: "Place" },
        { key: "kind", type: "select", label: "Kind", options: ["Talk", "Workshop"] },
        { key: "speakers", type: "repeater", label: "Speakers", max: 5, fields: [{ key: "name", type: "text", label: "Name" }] },
      ],
    },
    {
      name: "sign-up",
      label: "Sign-ups",
      kind: "submission",
      fields: [{ key: "email", type: "text", label: "Email", required: true }],
    },
  ],
  publicRoutes: [
    { pattern: "/events", view: "list", contentType: "event", layout: "grid" },
    { pattern: "/events/:slug", view: "detail", contentType: "event" },
    { pattern: "/events/sign-up", view: "form", contentType: "sign-up", success: { message: "See you there" } },
  ],
  dashboardCards: [{ kind: "stat", contentType: "sign-up" }],
};

type Json = Record<string, unknown>;
const copy = () => structuredClone(EVENTS) as unknown as Json & {
  contentTypes: (Json & { fields: (Json & { fields?: Json[]; options?: string[] })[] })[];
  publicRoutes: Json[];
  dashboardCards: Json[];
};
function ok(input: unknown): SiteSection {
  const parsed = parseSiteSection(input);
  if (!parsed.ok) throw new Error(parsed.problems.join("\n"));
  return parsed.section;
}
function problems(input: unknown): string[] {
  const parsed = parseSiteSection(input);
  return parsed.ok ? [] : parsed.problems;
}
const edited = (change: (section: ReturnType<typeof copy>) => void) => {
  const section = copy();
  change(section);
  return section;
};

describe("what a section can hold", () => {
  it("becomes a valid manifest and reads back the same", () => {
    const section = ok(EVENTS);
    const manifest = sectionManifest(section, "1.0.0");
    expect(parseManifest(manifest).ok).toBe(true);
    expect(sectionOfManifest(parseManifest(JSON.parse(JSON.stringify(manifest))).manifest!)).toEqual(section);
  });

  it("gives every content type an admin page", () => {
    expect(ok(EVENTS).adminPages).toEqual([
      { slug: "", title: "Event", contentType: "event" },
      { slug: "sign-up", title: "Sign-ups", contentType: "sign-up" },
    ]);
  });

  it("lets visitors write only where there is a public form", () => {
    const publicTypes = (input: unknown) =>
      sectionManifest(ok(input), "1.0.0").contentTypes!.filter((type) => type.public).map((type) => type.name);
    expect(publicTypes(EVENTS)).toEqual(["sign-up"]);
    expect(publicTypes(edited((s) => s.publicRoutes.splice(2, 1)))).toEqual([]);
  });

  it("only names icons the admin menu can draw", () => {
    for (const icon of SECTION_ICONS) expect(iconSource).toContain(`"${icon}"`);
  });
});

describe("what a section cannot hold", () => {
  // manifest 收、區塊不收的每一個頂層功能。
  it.each([
    "scripts", "stylesheet", "theme", "appearances", "files", "migrations", "on", "schedule", "customApiRoutes", "loginProvider",
    "capabilities", "requires", "requiresExtensions", "installPrompts", "settings", "agentSkills", "agentGuide", "identity", "menu",
    "deployment", "iconUrl", "banner", "kind", "version", "coreApi", "somethingNew",
  ])("top level: %s", (key) => {
    const [problem, ...rest] = problems({ ...copy(), [key]: {} });
    expect(rest).toEqual([]);
    expect(problem).toContain(`section: "${key}" is not available`);
    expect(problem).toContain("Allowed here: id, name");
  });

  it.each(["public", "notifyOnCreate", "visitorFacing", "layout", "anything"])("content type: %s", (key) => {
    expect(problems(edited((s) => { s.contentTypes[0][key] = true; }))[0]).toMatch(
      new RegExp(`^contentTypes\\[0\\]: "${key}" is not available in a content type`),
    );
  });

  it("unknown keys in every nested place", () => {
    const at = (change: (s: ReturnType<typeof copy>) => void) => problems(edited(change))[0];
    expect(at((s) => { s.contentTypes[0].fields[1].script = "x"; })).toMatch(/^contentTypes\[0\]\.fields\[1\]: "script" is not available in a field/);
    expect(at((s) => { s.contentTypes[0].fields[4].fields![0].html = "x"; })).toMatch(/^contentTypes\[0\]\.fields\[4\]\.fields\[0\]: "html"/);
    expect(at((s) => { s.publicRoutes[0].script = "x"; })).toMatch(/^publicRoutes\[0\]: "script"/);
    expect(at((s) => { s.publicRoutes[2].success = { message: "x", redirect: "https://a.example" }; })).toMatch(/^publicRoutes\[2\]\.success: "redirect"/);
    expect(at((s) => { s.dashboardCards[0].href = "x"; })).toMatch(/^dashboardCards\[0\]: "href"/);
    expect(at((s) => { s.adminPages = [{ slug: "", title: "x", contentType: "event", view: "custom" }]; })).toMatch(/^adminPages\[0\]: "view"/);
  });

  it.each(["json", "blocks", "slug", "html"])("field type: %s", (type) => {
    expect(problems(edited((s) => { s.contentTypes[0].fields[1].type = type; }))[0]).toMatch(/^contentTypes\[0\]\.fields\[1\]\.type: /);
  });

  it("no nesting deeper than one level", () => {
    const deep = edited((s) => { s.contentTypes[0].fields[4].fields![0] = { key: "x", type: "group", label: "X", fields: [] }; });
    expect(problems(deep).length).toBeGreaterThan(0);
  });

  it("an icon is a name, never an svg", () => {
    expect(problems({ ...copy(), icon: "<svg xmlns='http://www.w3.org/2000/svg'/>" })[0]).toMatch(/^icon: /);
  });

  it("text shown for approval is plain and complete", () => {
    expect(problems({ ...copy(), name: "Events\nmore" })[0]).toMatch(/^name: /);
    expect(problems({ ...copy(), name: "Eve\u202Ents" })[0]).toMatch(/^name: /);
    expect(problems({ ...copy(), name: "  " })[0]).toMatch(/^name: /);
  });
});

describe("problems the model can fix", () => {
  const first = (change: (s: ReturnType<typeof copy>) => void) => problems(edited(change))[0];

  it("lists every problem at once", () => {
    const found = problems(edited((s) => {
      s.contentTypes[0].slugField = "nope";
      s.publicRoutes[0].contentType = "ghost";
      s.publicRoutes[1].pattern = "/admin/:slug";
    }));
    expect(found).toHaveLength(3);
    expect(found[0]).toContain('contentTypes[0].slugField: "nope"');
    expect(found[1]).toContain('publicRoutes[0].contentType: there is no content type "ghost"');
    expect(found[2]).toContain('publicRoutes[1].pattern: "/admin" belongs to the site itself');
  });

  it("addresses", () => {
    expect(first((s) => { s.publicRoutes[0].pattern = "/Events"; })).toContain('such as "/events"');
    expect(first((s) => { s.publicRoutes[0].pattern = "/:any"; })).toContain("publicRoutes[0].pattern");
    expect(first((s) => { s.publicRoutes[1].pattern = "/events/:id"; })).toContain('"/events/:slug"');
    expect(first((s) => { s.publicRoutes[1].pattern = "/:slug"; })).toContain('"/events/:slug"');
    for (const taken of ["/admin", "/api/x", "/login", "/setup"])
      expect(first((s) => { s.publicRoutes[0].pattern = taken; })).toContain("belongs to the site itself");
    expect(first((s) => { s.publicRoutes[0].pattern = "/events/sign-up"; })).toContain('"/events/sign-up" is used twice');
  });

  it("private messages never get a public page", () => {
    expect(first((s) => { s.publicRoutes[0].contentType = "sign-up"; })).toContain("private messages from visitors");
    expect(first((s) => {
      s.contentTypes[0].fields.push({ key: "who", type: "relation", label: "Who", to: "events.sign-up" });
    })).toContain("private inbox");
  });

  it("forms", () => {
    expect(first((s) => { s.publicRoutes[2].contentType = "event"; })).toContain('kind "submission"');
    expect(first((s) => { s.contentTypes[1].fields.push({ key: "cv", type: "media", label: "CV" }); })).toContain("a form can only ask for");
  });

  it("fields", () => {
    expect(first((s) => { s.contentTypes[0].fields[1].key = "status"; })).toContain("the site uses itself");
    expect(first((s) => { delete s.contentTypes[0].fields[3].options; })).toContain("a select field needs it");
    expect(first((s) => { s.contentTypes[0].fields[1].options = ["a"]; })).toContain("only for select");
    expect(first((s) => { s.contentTypes[0].fields[1].key = "title"; })).toContain('"title" is used twice');
    expect(first((s) => { s.contentTypes[0].fields.push({ key: "x", type: "relation", label: "X", to: "shop.order" }); })).toContain("of this section");
    expect(first((s) => { delete s.contentTypes[0].slugField; })).toContain("needs slugField");
  });
});

describe("a change never loses content", () => {
  const losses = (change: (s: ReturnType<typeof copy>) => void) => sectionLosses(ok(EVENTS), ok(edited(change)));

  it("adding is fine", () => {
    expect(losses((s) => {
      s.contentTypes[0].fields.push({ key: "price", type: "number", label: "Price" });
      s.contentTypes[0].fields[3].options!.push("Party");
      s.contentTypes[1].fields.push({ key: "phone", type: "text", label: "Phone", required: true });
      s.contentTypes.push({ name: "venue", label: "Venue", kind: "content", fields: [{ key: "name", type: "text", label: "Name", required: true }] });
      s.contentTypes[0].fields[1].label = "Day";
    })).toEqual([]);
  });

  it("removing, renaming and retyping are refused", () => {
    const removedType = edited((s) => { s.contentTypes.pop(); s.publicRoutes.pop(); s.dashboardCards.pop(); });
    expect(sectionLosses(ok(EVENTS), ok(removedType))[0]).toContain('content type "sign-up" must stay');
    expect(losses((s) => { s.contentTypes[0].fields.splice(2, 1); })[0]).toContain('field "place" must stay');
    expect(losses((s) => { s.contentTypes[0].fields[2].key = "venue"; })[0]).toContain('field "place" must stay');
    expect(losses((s) => { s.contentTypes[0].fields[2].type = "richtext"; })[0]).toContain("must stay a text field");
    expect(losses((s) => { s.contentTypes[0].fields[3].options = ["Talk"]; })[0]).toContain('"Workshop"');
    expect(losses((s) => { s.contentTypes[0].fields[4].max = 2; })[0]).toContain("fewer items");
    expect(losses((s) => { s.contentTypes[0].fields[4].fields![0].key = "who"; })[0]).toContain('field "name" must stay');
    expect(losses((s) => { s.contentTypes[0].fields[2].required = true; })[0]).toContain("must stay optional");
    expect(losses((s) => { s.contentTypes[0].fields.push({ key: "x", type: "text", label: "X", required: true }); })[0]).toContain("must be optional");
    expect(losses((s) => { s.contentTypes[0].slugField = "place"; })[0]).toContain("slugField must stay");
  });

  it("an inbox cannot be turned into public content", () => {
    expect(losses((s) => { s.contentTypes[1].kind = "content"; s.publicRoutes.pop(); })[0]).toContain('kind must stay "submission"');
  });
});

describe("addresses other plugins use", () => {
  it("finds the same address, a catch-all and a code plugin's page", () => {
    const section = ok(EVENTS);
    expect(addressConflicts(section, [{ owner: "Calendar", pattern: "/events", match: () => false }])).toEqual([
      { pattern: "/events", owner: "Calendar" },
    ]);
    expect(addressConflicts(section, [{ owner: "Pages", pattern: "/:slug", match: () => false }])).toEqual([{ pattern: "/events", owner: "Pages" }]);
    expect(addressConflicts(section, [{ owner: "Shop", match: (s) => s.join("/") === "events/sign-up" }])).toEqual([
      { pattern: "/events/sign-up", owner: "Shop" },
    ]);
    expect(addressConflicts(section, [{ owner: "Blog", pattern: "/blog", match: () => false }])).toEqual([]);
  });
});

describe("the approval preview", () => {
  const text = (preview: ReturnType<typeof sectionPreview>) =>
    preview!.lines.map((l) => (l.change === "gap" ? `…${l.count}` : `${l.change === "added" ? "+" : l.change === "removed" ? "-" : " "}${l.heading ? "# " : ""}${l.text}`));

  it("a new section: everything it adds, in plain words", () => {
    const preview = sectionPreview(null, ok(EVENTS), [{ pattern: "/events", owner: "Calendar" }], "en");
    expect(agentPreviewSchema.safeParse(preview).success).toBe(true);
    const lines = text(preview);
    expect(lines).toContain(' /events is already used by "Calendar", so visitors may keep seeing that page instead');
    expect(lines).toContain("+Events / 活動");
    expect(lines).toContain("+# Content: Event");
    expect(lines).toContain("+Title — text, required");
    expect(lines).toContain("+↳ Name — text");
    expect(lines).toContain("+# Private inbox: Sign-ups");
    expect(lines).toContain("+Event — /admin/ext/events (Event)");
    expect(lines).toContain("+/events/… — Event: a public page for each published entry");
    expect(lines).toContain("+/events/sign-up — Sign-ups: a public form; anyone can send it without signing in");
    expect(lines).toContain("+↳ After sending: See you there");
    expect(text(sectionPreview(null, ok(EVENTS), [], "zh-Hant"))).toContain("+# 私人收件匣: Sign-ups");
  });

  it("a change: only what is different, with what goes away", () => {
    const after = ok(edited((s) => {
      s.contentTypes[0].fields.push({ key: "price", type: "number", label: "Price" });
      s.contentTypes[0].fields[1].label = "Day";
      s.publicRoutes.splice(1, 1);
    }));
    expect(text(sectionPreview(ok(EVENTS), after, [], "en"))).toEqual([
      " # Content: Event", "…1", "-Date — date", "+Day — date", "…4", "+Price — number", "…1",
      " # Public addresses", "…3", "-/events/… — Event: a public page for each published entry",
    ]);
  });

  it("refuses to show half of a section that does not fit", () => {
    const big = edited((s) => {
      for (const t of [0, 1]) for (let i = 0; i < 18; i++) s.contentTypes[t].fields.push({ key: `f${i}`, type: "text", label: `F${i}` });
      s.contentTypes.push({ name: "more", label: "More", kind: "content", fields: Array.from({ length: 20 }, (_, i) => ({ key: `f${i}`, type: "text", label: `F${i}` })) });
    });
    expect(sectionPreview(null, ok(big), [], "en")).toBeNull();
  });
});
