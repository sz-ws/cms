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
  - `edit-conflict.ts` (+ `-server.ts`): optional version check on PUT (`x-entry-version` → 409 `edit_conflict`), shared by server and editors.
  - `webhook.ts`: `on:` action webhook dispatcher.
  - `route-matcher.ts`: pure compile/match for public routes (no ReDoS); safe URL-segment decode + encoded detail links.
  - `slug.ts`: the one slug normaliser (Unicode letters/numbers kept), shared by server + SlugField.
  - `public-create.ts`: public anonymous create payload sanitizer.
  - `views/`: generic declarative UI surfaces (platform-level — see its own META).
  - `fields/`: per-type field components + value shapers.
- Generic layers only. Extension-specific UI/surfaces do NOT belong here.
