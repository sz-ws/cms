# dx META

- Declarative extension interpreter (core-v2 §3).
- Bridge: DB-stored manifest → runtime `Extension`.
- Subdirs:
  - `manifest.ts`: zod schema + `parseManifest()`.
  - `runtime.ts`: dynamic-imported `getExtRuntime()` accessors (breaks registry↔loader TDZ).
  - `loader.ts`: assembles `ExtRuntime`.
  - `interpret.tsx`: row → `Extension` translator.
  - `surfaces.ts`: progressive override surface-id scheme.
  - `content-provider.ts`: default ContentProvider over shared `contents`.
  - `crud.ts`: auto-CRUD API route builders.
  - `webhook.ts`: `on:` action webhook dispatcher.
  - `route-matcher.ts`: pure compile/match for public routes (no ReDoS); safe URL-segment decode + encoded detail links.
  - `slug.ts`: the one slug normaliser (Unicode letters/numbers kept), shared by server + SlugField.
  - `public-create.ts`: public anonymous create payload sanitizer.
  - `agent-tools.ts`: the `content.*` tools generated from each content type (list, get, create, update,
    edit_text, delete); `agent-field-schema.ts` turns manifest fields into their argument schemas.
    Shared by them and the cross-type tools: `agent-types.ts` (the content types a tool can see),
    `agent-entry.ts` (what a read and a write return, risk, previews), `agent-write.ts` (planning and
    checking a change; `core.content.update_many`), `content-find.ts` (filters, sort, cursor),
    `richtext-fields.ts` (Markdown in and out for every rich text field of an entry).
  - `content-checks.ts`: dead internal links, pictures without alt text, relations to deleted entries.
    What can't be determined is never reported. Used by write warnings and `core.site.worklist`.
  - `agent-tools-site.ts`: `core.site.worklist` and `core.translation.*`.
  - `translation.ts`: which text of an entry's other-language version is missing or outdated
    (`content_translations`, migration 0030). Writes drafts only.
  - `views/`: generic declarative UI surfaces (platform-level — see its own META).
  - `fields/`: per-type field components + value shapers.
- Generic layers only. Extension-specific UI/surfaces do NOT belong here.
