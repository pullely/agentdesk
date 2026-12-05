"use client";

import * as React from "react";
import Link from "next/link";
import { useParams, usePathname, useRouter } from "next/navigation";
import { Search, Sun, Moon, LogOut, User2, Building2, ChevronRight, Command as CommandIcon } from "lucide-react";
import { useTheme } from "next-themes";
import { ScopeSwitcher } from "./scope-switcher";
import { MobileNav } from "./mobile-nav";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { useSession } from "@/lib/session";
import { usePalette } from "./command-palette";
import { SidebarOrgSwitcher } from "./sidebar-org-switcher";
import { buildBreadcrumbs, type Crumb } from "./breadcrumbs";
import { wrap } from "@/lib/api";
import { useApiQuery, qk } from "@/lib/query";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuLabel,
} from "@/components/ui/dropdown-menu";

export function Topbar() {
  const { token, target, isLocked, setToken } = useSession();
  const palette = usePalette();
  const router = useRouter();
  const { theme, setTheme } = useTheme();
  const toggleTheme = () => setTheme(theme === "dark" ? "light" : "dark");
  // next-themes only knows the theme after mount; until then render the
  // dark default's label so the server and first client render agree.
  const [mounted, setMounted] = React.useState(false);
  React.useEffect(() => setMounted(true), []);
  const isDark = !mounted || theme === "dark";

  return (
    <header className="sticky top-0 z-30 border-b bg-card pt-safe">
      <div className="flex h-12 items-center gap-2 px-3 sm:gap-3 sm:px-4">
        <MobileNav />
        {/* CR-3: breadcrumbs lead the desktop top bar; phones keep the scope switcher. */}
        <div className="md:hidden">
          <ScopeSwitcher />
        </div>
        <TopbarCrumbs />

        <div className="ml-auto flex items-center gap-1 sm:gap-2">
          <button
            type="button"
            onClick={() => palette.open()}
            className="hidden h-8 w-60 items-center gap-2 rounded-md border bg-muted px-2.5 text-[13px] text-muted-foreground transition-colors hover:bg-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-ring md:flex"
          >
            <Search className="h-4 w-4" />
            <span className="flex-1 truncate whitespace-nowrap text-left">Find agents, runs…</span>
            <kbd className="rounded border bg-card px-1.5 py-0.5 font-mono text-[10px]">⌘K</kbd>
          </button>
          {/* Search lives in the sidebar "Find…" on desktop; the topbar keeps a
              search affordance only on small screens (no sidebar there). */}
          <Button
            variant="outline"
            size="sm"
            onClick={() => palette.open()}
            aria-label="Search"
            className="h-10 w-10 justify-center px-0 sm:h-8 sm:w-auto sm:justify-start sm:gap-2 sm:px-3 md:hidden"
          >
            <Search className="h-4 w-4 sm:h-3.5 sm:w-3.5" />
            <span className="hidden text-xs text-muted-foreground sm:inline">Search…</span>
            <kbd className="hidden items-center gap-1 rounded border bg-muted px-1.5 py-0.5 font-mono text-[10px] sm:inline-flex">
              <CommandIcon className="h-3 w-3" /> K
            </kbd>
          </Button>

          <Badge variant={isLocked ? "secondary" : "outline"} className="hidden xl:inline-flex">
            {isLocked ? `locked · ${target.name}` : `target · ${target.name}`}
          </Badge>

          {/* CR-2: Light/Dark sits in the top bar; the account menus keep theirs. */}
          <Button
            variant="ghost"
            size="sm"
            onClick={toggleTheme}
            aria-label={isDark ? "Switch to light" : "Switch to dark"}
            className="hidden gap-1.5 sm:inline-flex"
          >
            {isDark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            {isDark ? "Light" : "Dark"}
          </Button>

          <div className="hidden md:block">
            <SidebarOrgSwitcher variant="topbar" />
          </div>

          {/* Account lives in the sidebar chip on desktop; the topbar account
              menu is mobile-only (the sidebar is a drawer there). */}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                aria-label="Account menu"
                className="h-10 w-10 sm:h-9 sm:w-9 md:hidden"
              >
                <User2 className="h-4 w-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-[220px]">
              <DropdownMenuLabel>Account</DropdownMenuLabel>
              <DropdownMenuItem onSelect={() => router.push("/account")}>
                <User2 className="h-4 w-4 opacity-70" /> Profile
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => router.push("/orgs")}>
                <Building2 className="h-4 w-4 opacity-70" /> Organizations
              </DropdownMenuItem>
              {/* Theme toggle — this account menu is the mobile theme control. */}
              <DropdownMenuItem
                onSelect={(e) => {
                  e.preventDefault();
                  toggleTheme();
                }}
              >
                {theme === "dark" ? (
                  <Sun className="h-4 w-4 opacity-70" />
                ) : (
                  <Moon className="h-4 w-4 opacity-70" />
                )}
                {theme === "dark" ? "Light mode" : "Dark mode"}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                onSelect={() => {
                  setToken(null);
                  router.push("/login");
                }}
              >
                <LogOut className="h-4 w-4 opacity-70" /> Logout
              </DropdownMenuItem>
              {!token && (
                <DropdownMenuItem onSelect={() => router.push("/login")}>Sign in</DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
    </header>
  );
}

/** Non-org pages the top bar names when there is no org scope. */
const PLAIN_TITLES: [string, string][] = [
  ["/orgs/new", "New organization"],
  ["/orgs", "Organizations"],
  ["/account/security", "Security activity"],
  ["/account", "Account"],
];

/**
 * The desktop breadcrumb trail (CR-3). Org pages derive it from the URL with
 * `buildBreadcrumbs`, reading the org's name from the shared `orgs` query the
 * shell already holds; other pages show their title.
 */
function TopbarCrumbs() {
  const params = useParams<{ orgSlug?: string; agentId?: string }>();
  const pathname = usePathname();
  const { client, token } = useSession();
  const orgSlug = params?.orgSlug ?? null;
  const agentId = params?.agentId ?? null;
  const orgs = useApiQuery(
    qk.orgs(),
    () => wrap(async () => (await client.organizations.list()).organizations),
    { enabled: !!token && !!orgSlug },
  ).data;
  const org = orgs?.find((o) => o.slug === orgSlug);
  // The builder loads this query; the top bar only reads it, to name the agent.
  const bot = useApiQuery(
    ["agents", "bot", org?.id ?? "", agentId ?? ""],
    () => wrap(() => client.agents.getBot(org!.id, agentId!)),
    { enabled: false },
  ).data;

  let crumbs: Crumb[];
  if (orgSlug) {
    const orgName = org?.name ?? orgSlug;
    const names: Record<string, string> = agentId && bot?.profile ? { [agentId]: bot.profile.displayName } : {};
    crumbs = buildBreadcrumbs({ orgSlug, orgName, pathname, names });
  } else {
    const title = PLAIN_TITLES.find(([p]) => pathname === p || pathname?.startsWith(`${p}/`))?.[1];
    crumbs = title ? [{ label: title }] : [];
  }

  return (
    <nav aria-label="Breadcrumb" className="hidden min-w-0 md:block">
      <ol className="flex min-w-0 items-center gap-1.5 text-sm">
        {crumbs.map((crumb, i) => {
          const last = i === crumbs.length - 1;
          return (
            <li key={`${crumb.label}-${i}`} className="flex min-w-0 items-center gap-1.5">
              {i > 0 && <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />}
              {crumb.href && !last ? (
                <Link href={crumb.href} className="truncate text-muted-foreground transition-colors hover:text-foreground">
                  {crumb.label}
                </Link>
              ) : (
                <span aria-current={last ? "page" : undefined} className="truncate font-semibold">
                  {crumb.label}
                </span>
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
