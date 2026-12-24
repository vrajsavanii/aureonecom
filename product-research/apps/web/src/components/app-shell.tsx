"use client";

import * as React from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  Activity,
  Inbox,
  LayoutDashboard,
  LogOut,
  Moon,
  Radio,
  Radar,
  Settings,
  Sun,
  TrendingUp,
} from "lucide-react";
import { apiFetch, LOGIN_PATH } from "@/lib/api";
import { cn } from "@/lib/utils";
import { useTheme } from "@/components/theme-provider";

const NAV_ITEMS = [
  { href: "/", label: "Overview", shortLabel: "Home", icon: LayoutDashboard },
  { href: "/opportunities", label: "Opportunities", shortLabel: "Opps", icon: TrendingUp },
  { href: "/held", label: "Held Queue", shortLabel: "Held", icon: Inbox },
  { href: "/channels", label: "Channels", shortLabel: "Channels", icon: Radio },
  { href: "/settings", label: "Settings", shortLabel: "Settings", icon: Settings },
  { href: "/system", label: "System", shortLabel: "System", icon: Activity },
] as const;

function isRouteActive(pathname: string, href: string): boolean {
  const clean = pathname.replace(/\/+$/, "") || "/";
  if (href === "/") {
    return clean === "/" || clean === "/product-research";
  }
  const normalized = clean.startsWith("/product-research")
    ? clean.slice("/product-research".length) || "/"
    : clean;
  if (href === "/opportunities" && normalized.startsWith("/products/")) {
    return true;
  }
  return normalized === href || normalized.startsWith(`${href}/`);
}

export function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname() ?? "/";
  const { theme, toggleTheme } = useTheme();
  const [loggingOut, setLoggingOut] = React.useState(false);

  const isLoginRoute =
    pathname === "/login" || pathname === "/product-research/login";

  async function handleLogout() {
    setLoggingOut(true);
    try {
      await apiFetch("/auth/logout", {
        method: "POST",
        skipAuthRedirect: true,
      });
    } finally {
      window.location.assign(LOGIN_PATH);
    }
  }

  if (isLoginRoute) {
    return (
      <div className="min-h-screen w-full overflow-x-hidden bg-surface-muted text-foreground">
        {children}
      </div>
    );
  }

  return (
    <div className="min-h-screen w-full overflow-x-hidden bg-surface-muted text-foreground">
      {/* Desktop Sidebar */}
      <aside className="hidden md:fixed md:inset-y-0 md:left-0 md:z-30 md:flex md:w-60 md:flex-col border-r border-border bg-surface">
        <div className="flex h-16 items-center gap-2.5 px-5 border-b border-border">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-brand text-white shadow-soft">
            <Radar className="h-5 w-5" aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <p className="truncate text-sm font-bold tracking-tight text-foreground">
              AUREON Radar
            </p>
            <p className="truncate text-[11px] text-muted-foreground">
              Product Research
            </p>
          </div>
        </div>

        <nav className="flex-1 space-y-1 p-3" aria-label="Primary navigation">
          {NAV_ITEMS.map(({ href, label, icon: Icon }) => {
            const active = isRouteActive(pathname, href);
            return (
              <Link
                key={href}
                href={href}
                className={cn(
                  "flex items-center gap-2.5 rounded-xl px-3 py-2.5 text-sm font-medium transition-colors",
                  active
                    ? "bg-brand-soft text-brand-active dark:bg-brand-dark dark:text-indigo-200"
                    : "text-muted-foreground hover:bg-surface-subtle hover:text-foreground",
                )}
                aria-current={active ? "page" : undefined}
              >
                <Icon
                  className={cn("h-4 w-4 shrink-0", active && "text-brand")}
                  aria-hidden="true"
                />
                <span className="truncate">{label}</span>
              </Link>
            );
          })}
        </nav>

        <div className="border-t border-border p-3 space-y-1.5">
          <button
            type="button"
            onClick={toggleTheme}
            className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-xs font-medium text-muted-foreground hover:bg-surface-subtle hover:text-foreground transition-colors"
            aria-label={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
          >
            {theme === "dark" ? (
              <Sun className="h-4 w-4 shrink-0" aria-hidden="true" />
            ) : (
              <Moon className="h-4 w-4 shrink-0" aria-hidden="true" />
            )}
            <span>{theme === "dark" ? "Light mode" : "Dark mode"}</span>
          </button>
          <button
            type="button"
            onClick={handleLogout}
            disabled={loggingOut}
            className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-xs font-medium text-muted-foreground hover:bg-rose-50 hover:text-rose-700 dark:hover:bg-rose-950/40 dark:hover:text-rose-300 transition-colors disabled:opacity-60"
          >
            <LogOut className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{loggingOut ? "Signing out…" : "Sign out"}</span>
          </button>
        </div>
      </aside>

      {/* Mobile Header */}
      <header className="sticky top-0 z-30 flex h-14 items-center justify-between border-b border-border bg-surface/95 px-3 backdrop-blur md:hidden">
        <Link href="/" className="flex min-w-0 items-center gap-2">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-brand text-white">
            <Radar className="h-4 w-4" aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <p className="truncate text-sm font-bold leading-tight">AUREON Radar</p>
            <p className="truncate text-[10px] text-muted-foreground leading-tight">
              Amazon.in Research
            </p>
          </div>
        </Link>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={toggleTheme}
            className="flex h-8 w-8 items-center justify-center rounded-lg text-muted-foreground hover:bg-surface-subtle hover:text-foreground"
            aria-label={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
          >
            {theme === "dark" ? (
              <Sun className="h-4 w-4" aria-hidden="true" />
            ) : (
              <Moon className="h-4 w-4" aria-hidden="true" />
            )}
          </button>
          <button
            type="button"
            onClick={handleLogout}
            disabled={loggingOut}
            className="flex h-8 w-8 items-center justify-center rounded-lg text-muted-foreground hover:bg-rose-50 hover:text-rose-700 dark:hover:bg-rose-950/40 dark:hover:text-rose-300"
            aria-label="Sign out"
          >
            <LogOut className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      </header>

      {/* Main Content */}
      <main className="min-w-0 md:pl-60 pb-20 md:pb-8">
        <div className="mx-auto w-full max-w-6xl px-3 py-4 sm:px-6 sm:py-6">
          {children}
        </div>
      </main>

      {/* Mobile Bottom Tab Bar (6 compact tabs cleanly fitting 380px width) */}
      <nav
        aria-label="Mobile navigation"
        className="fixed inset-x-0 bottom-0 z-30 grid grid-cols-6 border-t border-border bg-surface/95 backdrop-blur md:hidden"
      >
        {NAV_ITEMS.map(({ href, shortLabel, icon: Icon }) => {
          const active = isRouteActive(pathname, href);
          return (
            <Link
              key={href}
              href={href}
              className={cn(
                "flex min-h-[54px] min-w-0 flex-col items-center justify-center gap-0.5 px-1 py-1.5 text-[10px] font-medium transition-colors",
                active
                  ? "text-brand"
                  : "text-muted-foreground hover:text-foreground",
              )}
              aria-current={active ? "page" : undefined}
            >
              <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span className="max-w-full truncate leading-tight">{shortLabel}</span>
            </Link>
          );
        })}
      </nav>
    </div>
  );
}
