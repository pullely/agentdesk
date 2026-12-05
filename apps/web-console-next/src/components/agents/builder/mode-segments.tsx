"use client";

import { cn } from "@/lib/cn";
import { TOOL_MODE_LABELS, type ToolMode } from "./model";

/** Allow / Ask first / Off as a segmented control: tool grants (CR-5) and MCP capabilities (CR-6). */
export function ModeSegments({ value, onChange, label, modes = ["allow", "approve", "off"] }: { value: ToolMode; onChange: (m: ToolMode) => void; label: string; modes?: readonly ToolMode[] }) {
  return (
    <div role="radiogroup" aria-label={`${label} mode`} className="inline-flex shrink-0 rounded-md border border-input bg-background p-0.5">
      {modes.map((m) => (
        <button
          key={m}
          type="button"
          role="radio"
          aria-checked={value === m}
          onClick={() => onChange(m)}
          className={cn(
            "rounded-[4px] px-2.5 py-1 text-xs font-medium transition-colors",
            value === m
              ? m === "allow"
                ? "bg-success/15 text-success"
                : m === "approve"
                  ? "bg-ask/15 text-ask"
                  : "bg-accent text-foreground"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          {TOOL_MODE_LABELS[m]}
        </button>
      ))}
    </div>
  );
}
