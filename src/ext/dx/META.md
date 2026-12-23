# dx META

- Declarative extension interpreter (core-v2 §3).
- Bridge: DB-stored manifest → runtime `Extension`.
- Subdirs:
  - `manifest.ts`: zod schema + `parseManifest()`.
  - `runtime.ts`: dynamic-imported `getExtRuntime()` accessors (breaks registry↔loader TDZ).
  - `loader.ts`: assembles `ExtRuntime`.
  - `interpret.tsx`: row → `Extension` translator. A stored manifest that no longer parses comes back `invalid` with the reason; the loader lists it in `unavailableById` as `manifest-invalid`, and the admin's extensions page shows it.
  - `surfaces.ts`: progressive override surface-id scheme.
  - `content-contract.ts`: what an update (or going back a version) does to entries that already exist, counted in D1; the install route answers 409 with the list until its hash is sent back.
  - `content-provider.ts`: default ContentProvider over shared `contents`.
  - `crud.ts`: auto-CRUD API route builders.
  - `edit-conflict.ts` (+ `-server.ts`): optional version check on PUT (`x-entry-version` → 409 `edit_conflict`), shared by server and editors.
  - `webhook.ts`: `on:` action webhook dispatcher.
  - `route-matcher.ts`: pure compile/match for public routes (no ReDoS); safe URL-segment decode + encoded detail links.
  - `slug.ts`: the one slug normaliser (Unicode letters/numbers kept), shared by server + SlugField.
  - `public-create.ts`: public anonymous create payload sanitizer.
  - `install-commit.ts`: the one D1 batch that stores a declarative extension (install, update, rollback,
    site-made section). No checks: the caller has already decided it may.
  - `site-section.ts`: what a site-made section can hold (strict allowlist), its compile to a manifest, the
    checks that an update loses no content, address conflicts and the approval preview. Pure.
  - `views/`: generic declarative UI surfaces (platform-level — see its own META).
  - `fields/`: per-type field components + value shapers.
- Generic layers only. Extension-specific UI/surfaces do NOT belong here.
