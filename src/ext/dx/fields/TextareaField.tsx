"use client";

import { useRef } from "react";
import { useTypedEarly } from "@/hooks/use-typed-early";
import { Textarea } from "@/components/ui/textarea";
import { fieldAria, type FieldComponentProps } from "./types";

// textarea field:styled base atom(shadcn Textarea)。目前也是 richtext 的 v1
// fallback(見 RichtextField.tsx 的 TODO)。

export function TextareaField({
  value,
  onChange,
  field,
  error,
  disabled,
  rows = 6,
}: FieldComponentProps<string> & { rows?: number }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useTypedEarly(ref, value ?? "", onChange);
  return (
    <Textarea
      ref={ref}
      id={`field-${field.key}`}
      value={value ?? ""}
      rows={rows}
      disabled={disabled}
      {...fieldAria(field, error)}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}
