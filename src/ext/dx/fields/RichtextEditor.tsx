"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useEditor, EditorContent } from "@tiptap/react";
import type { JSONContent } from "@tiptap/core";
import { richtextExtensions } from "./richtext-extensions";
import { toDoc } from "./richtext-schema";
import { RichtextToolbar } from "./RichtextToolbar";
import { MediaPickerDialog } from "./MediaPickerDialog";
import { IDLE_STATUS, imagePasteExtension, type ImagePasteStatus } from "./richtext-image-paste";
import { ImagePasteNotice } from "./ImagePasteNotice";
import { useExtT } from "../ext-locale";

// C.5b §1: the actual Tiptap editor. Loaded via next/dynamic (ssr:false) from
// RichtextField so this chunk — Tiptap + ProseMirror — never ships to public
// pages or non-richtext admin forms. Emits value = Tiptap JSON doc (getJSON()),
// debounced. Accepts an initial value that may be undefined, a legacy string,
// or a JSON doc (normalised via toDoc). Image insert opens the shared media
// picker and inserts <img src="/api/files/<key>">. Pasted and dropped images are
// uploaded first (richtext-image-paste.ts) and end up the same way.

const DEBOUNCE_MS = 300;

export interface RichtextEditorProps {
  value: unknown;
  onChange: (doc: JSONContent) => void;
  disabled?: boolean;
  invalid?: boolean;
  fieldKey: string;
}

export default function RichtextEditor({
  value,
  onChange,
  disabled,
  invalid,
  fieldKey,
}: RichtextEditorProps) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const [images, setImages] = useState<ImagePasteStatus>(IDLE_STATUS);
  const t = useExtT();
  const [extensions] = useState(() => [
    ...richtextExtensions(),
    imagePasteExtension({ onStatus: setImages, label: () => t("dxField.richtext.imageUploading") }),
  ]);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** 還在等 debounce 的那一份。 */
  const pendingDoc = useRef<JSONContent | null>(null);
  // Keep the latest onChange without re-creating the editor (updated in effect,
  // never during render).
  const onChangeRef = useRef(onChange);
  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);

  /** 等著送出的馬上送。打完字立刻按儲存時,按下去的那一刻編輯器先失焦,最後一句就趕得上。 */
  const flush = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    const doc = pendingDoc.current;
    pendingDoc.current = null;
    if (doc) onChangeRef.current(doc);
  }, []);

  const emit = useCallback(
    (doc: JSONContent) => {
      if (timer.current) clearTimeout(timer.current);
      pendingDoc.current = doc;
      timer.current = setTimeout(flush, DEBOUNCE_MS);
    },
    [flush],
  );

  const editor = useEditor({
    // Next.js SSR guard (Tiptap requirement): render only on the client.
    immediatelyRender: false,
    editable: !disabled,
    extensions,
    content: toDoc(value),
    editorProps: {
      attributes: {
        id: `field-${fieldKey}`,
        class:
          "tiptap prose-editor min-h-40 max-w-none px-4 py-3 text-[14px] leading-relaxed text-black/85 admin:text-ink/85 outline-none",
        "aria-invalid": invalid ? "true" : "false",
      },
    },
    onUpdate: ({ editor: ed }) => emit(ed.getJSON()),
    onBlur: flush,
  });

  useEffect(() => {
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);

  // Reflect the disabled prop onto the live editor instance.
  useEffect(() => {
    // false:不要當成內容更新。預設會送一次 update,剛打開、一個字都沒改的文章就被算成有未存的變更。
    editor?.setEditable(!disabled, false);
  }, [editor, disabled]);

  const insertImage = useCallback(
    (key: string) => {
      if (!editor || key.trim() === "") return;
      editor
        .chain()
        .focus()
        .setImage({ src: `/api/files/${key.trim()}` })
        .run();
    },
    [editor],
  );

  if (!editor) {
    return (
      <div className="min-h-52 rounded-[10px] admin:rounded-[calc(10px*var(--admin-radius-scale,1))] bg-white admin:bg-surface shadow-[0_0_0_1px_rgba(0,0,0,0.08)] admin:shadow-[var(--admin-shadow-card,0_0_0_1px_rgba(0,0,0,0.08))]" />
    );
  }

  return (
    <div
      className="overflow-hidden rounded-[10px] admin:rounded-[calc(10px*var(--admin-radius-scale,1))] bg-white admin:bg-surface shadow-[0_0_0_1px_rgba(0,0,0,0.08),0_1px_2px_-1px_rgba(0,0,0,0.06)] admin:shadow-[var(--admin-shadow-card,0_0_0_1px_rgba(0,0,0,0.08),0_1px_2px_-1px_rgba(0,0,0,0.06))] focus-within:shadow-[0_0_0_1px_rgba(0,0,0,0.14),0_0_0_3px_color-mix(in_srgb,var(--admin-accent)_15%,transparent)]"
      data-invalid={invalid ? "true" : undefined}
    >
      <RichtextToolbar
        editor={editor}
        disabled={disabled}
        onPickImage={() => setPickerOpen(true)}
      />
      <ImagePasteNotice status={images} onDismiss={() => setImages(IDLE_STATUS)} />
      <EditorContent editor={editor} />
      <MediaPickerDialog
        open={pickerOpen}
        onOpenChange={setPickerOpen}
        onSelect={insertImage}
      />
    </div>
  );
}
