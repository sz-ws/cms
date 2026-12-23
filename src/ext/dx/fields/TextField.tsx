"use client";

import { useRef } from "react";
import { useTypedEarly } from "@/hooks/use-typed-early";
import { Input } from "@/components/ui/input";
import { fieldAria, type FieldComponentProps } from "./types";

// text field:styled base atom(shadcn Input,concentric radii/shadow 已在
// Input 自身樣式中)。value/stored shape:plain string。

export function TextField({
  value,
  onChange,
  field,
  error,
  disabled,
  inputKind,
}: FieldComponentProps<string>) {
  const ref = useRef<HTMLInputElement>(null);
  useTypedEarly(ref, value ?? "", onChange);
  return (
    <Input
      ref={ref}
      id={`field-${field.key}`}
      value={value ?? ""}
      disabled={disabled}
      type={inputKind === undefined || inputKind === "name" ? "text" : inputKind}
      autoComplete={inputKind}
      {...fieldAria(field, error)}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}
