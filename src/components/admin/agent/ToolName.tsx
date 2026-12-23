import { cn } from "@/lib/utils";
import { toolLeaf, toolNamespace } from "./tools";

/** 工具的正名,mono 兩段色。只放在細節裡:平常看的是做了什麼,不是工具叫什麼。 */
export function ToolName({ name, className }: { name: string; className?: string }) {
  return (
    <span className={cn("font-mono text-[11px] lowercase", className)}>
      <span className="text-ink/35">{toolNamespace(name)}.</span>
      <span className="text-ink/75">{toolLeaf(name)}</span>
    </span>
  );
}
