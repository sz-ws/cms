# dx/fields META

- Per-type field renderer registry (FIELD_COMPONENTS map in `index.ts`).
- Each file is one `FieldComponent<T>` implementation.
- `field-values.ts`: shared toFieldValue/buildFieldValue — used by both top-level and nested fields (group/repeater/blocks). `buildUpdateValues` sends `null` for a field emptied since it was loaded (the update API merges).
- `richtext-blank.ts`: is a richtext value visually empty (dependency-free).
- `types.ts`: FieldComponentProps contract. `fieldAria()` gives a control its required / invalid / error
  description attributes; whoever draws the message uses `fieldErrorId()` as its id. `inputKind` (phone
  keyboard, autofill) is only passed by the public form.
- `richtext-schema.ts`: Tiptap doc validator + plain-text extractor.
- `richtext-markdown.ts`: rich text ↔ Markdown, for the agent tools. Every node and mark the editor allows
  must survive a round trip (test/richtext-markdown.test.ts); a new node or mark needs a rule there.
- `richtext-image-paste.ts` + `upload-image.ts`: pasted and dropped pictures. Uploads are shown as decorations,
  never as nodes, so no saved document can hold a data:, blob: or outside address; `ImagePasteNotice.tsx`
  shows progress and failures and holds back a save until the uploads are done.
- `ExtraFieldsPanel.tsx`: the admin's additional fields (`data.extra`, lib/extra-fields.ts)
  drawn with the leaf components above; shared by FormView and custom layouts (blog).
- Adding a new field type:
  1. add `leafFieldSchema` to `manifest.ts` FIELD_TYPES;
  2. add component file here;
  3. register in `index.ts` (admin-only types through `admin-fields.ts`, so public forms do not download them);
  4. add validation branch in `content-provider.ts validateField`.
- Public-mode allowlist (extra narrow) is enforced in `FormView.publicRenderableFields`, not here.
