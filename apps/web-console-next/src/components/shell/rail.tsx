"use client";

import * as React from "react";
import Link from "next/link";
import { useParams, usePathname } from "next/navigation";
import { Settings } from "lucide-react";
import { cn } from "@/lib/cn";
import { appConfig } from "@/lib/app-config";
import { orgHomePath } from "@/lib/solo-mode";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { buildRailLinks, isLinkActive } from "./nav-items";
import { ICONS, SettingsNavContent } from "./sidebar";
import { SidebarAccount } from "./sidebar-account";

/**
 * Desktop navigation (CR-3, design §2 of agentdesk-console-redesign): a 60px
 * icon rail with the brand tile, one icon per product link (label as a
 * tooltip) and the account avatar at the foot. Inside `/settings` a 220px
 * panel with the settings nav opens beside it. Hidden below md, where the
 * drawer and the bottom tabs take over.
 */
export function Rail() {
  const params = useParams<{ orgSlug?: string; projectSlug?: string }>();
  const pathname = usePathname();
  const orgSlug = params?.orgSlug ?? null;
  const links = buildRailLinks({ orgSlug, projectSlug: params?.projectSlug ?? null });
  const inSettings = !!orgSlug && !!pathname && pathname.startsWith(`/orgs/${orgSlug}/settings`);
  const brand = (appConfig().productName.trim()[0] ?? "a").toLowerCase();

  return (
    <div className="sticky top-0 hidden h-dvh shrink-0 self-start md:flex">
      <nav
        aria-label="Primary"
        className="flex w-[60px] flex-col items-center gap-1 border-r bg-card py-2.5"
      >
        <Link
          href={orgSlug ? orgHomePath(orgSlug) : "/orgs"}
          aria-label={`${appConfig().productName} home`}
          className="mb-2.5 grid h-9 w-9 place-items-center rounded-lg bg-brand text-base font-semibold text-brand-foreground"
        >
          {brand}
        </Link>
        {links.map((link) => {
          const Icon = ICONS[link.icon] ?? Settings;
          return (
            <RailLink
              key={link.href}
              href={link.href}
              label={link.label}
              icon={Icon}
              active={isLinkActive(link.href, pathname)}
            />
          );
        })}
        <div className="flex-1" />
        <SidebarAccount compact />
      </nav>
      {inSettings && (
        <aside
          aria-label="Settings"
          className="h-dvh w-[220px] overflow-y-auto border-r bg-card animate-sidebar-in-right scrollbar-thin"
        >
          <SettingsNavContent orgSlug={orgSlug} pathname={pathname} />
        </aside>
      )}
    </div>
  );
}

function RailLink({
  href,
  label,
  icon: Icon,
  active,
}: {
  href: string;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  active: boolean;
}) {
  return (
    <Tooltip delayDuration={150}>
      <TooltipTrigger asChild>
        <Link
          href={href}
          aria-label={label}
          aria-current={active ? "page" : undefined}
          className={cn(
            "relative grid h-11 w-11 place-items-center rounded-lg transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            active
              ? "bg-primary/10 text-primary before:absolute before:-left-2 before:top-2.5 before:bottom-2.5 before:w-[3px] before:rounded-full before:bg-brand"
              : "text-muted-foreground hover:bg-accent hover:text-foreground",
          )}
        >
          <Icon className="h-[18px] w-[18px]" />
        </Link>
      </TooltipTrigger>
      <TooltipContent side="right" className="font-medium">
        {label}
      </TooltipContent>
    </Tooltip>
  );
}
