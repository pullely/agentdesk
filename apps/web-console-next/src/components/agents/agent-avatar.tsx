"use client";

import * as React from "react";
import { BOT_FIGURE, AVATAR_FOREGROUND, AVATAR_SIZE, avatarColor } from "@saas/contracts/avatar";
import { cn } from "@/lib/cn";

/**
 * An agent's avatar (AD-48): its uploaded or URL image, else the generated
 * bot on its colour — the same figure and colour bots-worker draws into the
 * PNG Slack shows. A broken image falls back to the generated one.
 */
export function AgentAvatar({ id, avatarUrl, className }: { id: string; avatarUrl?: string | null | undefined; className?: string }) {
  const usable = avatarUrl && /^https:\/\/\S+$/.test(avatarUrl) ? avatarUrl : null;
  const [broken, setBroken] = React.useState<string | null>(null);
  const base = cn("block shrink-0 overflow-hidden rounded-md", className);
  if (usable && broken !== usable) {
    return <img src={usable} alt="" aria-hidden className={cn(base, "bg-muted object-cover")} onError={() => setBroken(usable)} />;
  }
  return <GeneratedAvatar id={id} className={base} />;
}

/** The generated bot on the agent's colour, as SVG. */
export function GeneratedAvatar({ id, className }: { id: string; className?: string }) {
  const bg = avatarColor(id);
  return (
    <svg viewBox={`0 0 ${AVATAR_SIZE} ${AVATAR_SIZE}`} className={className} aria-hidden focusable="false">
      <rect width={AVATAR_SIZE} height={AVATAR_SIZE} fill={bg} />
      {BOT_FIGURE.map((s, i) => {
        const fill = s.fill === "fg" ? AVATAR_FOREGROUND : bg;
        return s.kind === "circle" ? (
          <circle key={i} cx={s.cx} cy={s.cy} r={s.r} fill={fill} fillOpacity={s.opacity ?? 1} />
        ) : (
          <rect key={i} x={s.x} y={s.y} width={s.w} height={s.h} rx={s.r} fill={fill} fillOpacity={s.opacity ?? 1} />
        );
      })}
    </svg>
  );
}
