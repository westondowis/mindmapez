import { Link, useRouterState } from "@tanstack/react-router";
import {
  CalendarRange,
  Compass,
  Inbox,
  LayoutDashboard,
  MessageSquareText,
  Network,
  Plus,
  Search,
  Settings,
  Sunrise,
} from "lucide-react";
import { useLayoutEffect, useRef } from "react";
import { BOTTOM_NAV_CSS_VAR, CONTENT_BOTTOM_PADDING, bottomNavCssValue, readBottomNavBox } from "@/lib/bottom-chrome";
import { ImportDropHost } from "@/components/import-drop-host";
import { useCurrentUserState } from "@/lib/auth/use-current-user";
import { cn } from "@/lib/utils";
import { useQuery } from "@tanstack/react-query";
import { listReviews } from "@/lib/server/reviews";

/** Count of voice notes waiting for approval, shown on the Review tab (desktop and mobile). */
function ReviewBadge() {
  const q = useQuery({ queryKey: ["reviews"], queryFn: () => listReviews(), refetchInterval: 30_000 });
  const n = q.data?.length ?? 0;
  if (!n) return null;
  return (
    <span className="absolute -right-2 -top-1.5 grid min-w-4 place-items-center rounded-full bg-highlight px-1 text-[9px] font-semibold leading-4 text-background">
      {n > 9 ? "9+" : n}
    </span>
  );
}

const NAV = [
  { to: "/", label: "Mesh", icon: Network, exact: true },
  { to: "/capture", label: "Capture", icon: Plus },
  { to: "/dashboard", label: "Dashboard", icon: LayoutDashboard },
  { to: "/timeline", label: "Timeline", icon: CalendarRange },
  { to: "/search", label: "Search", icon: Search },
  { to: "/assistant", label: "Assistant", icon: MessageSquareText },
  { to: "/reflect", label: "Reflect", icon: Sunrise },
  { to: "/review", label: "Review", icon: Inbox },
] as const;

export function AppShell({
  children,
  bleed = false,
  locked = false,
}: {
  children: React.ReactNode;
  bleed?: boolean;
  locked?: boolean;
}) {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const { user, isPending } = useCurrentUserState();
  const meshTap = useRef(0);
  const navRef = useRef<HTMLElement>(null);

  // Safari can shrink only the visual viewport while an input is focused.
  // Keep fixed editors inside that rectangle without interfering with pinch zoom.
  useLayoutEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const root = document.documentElement;
    const sync = () => {
      const keyboard = viewport.scale === 1 && window.innerHeight - viewport.height > 100;
      if (keyboard) {
        root.style.setProperty("--visible-height", `${viewport.height}px`);
        root.style.setProperty("--visible-top", `${viewport.offsetTop}px`);
      } else {
        root.style.removeProperty("--visible-height");
        root.style.removeProperty("--visible-top");
      }
      root.toggleAttribute("data-keyboard", keyboard);
    };
    sync();
    viewport.addEventListener("resize", sync);
    viewport.addEventListener("scroll", sync);
    return () => {
      viewport.removeEventListener("resize", sync);
      viewport.removeEventListener("scroll", sync);
      root.style.removeProperty("--visible-height");
      root.style.removeProperty("--visible-top");
      root.removeAttribute("data-keyboard");
    };
  }, []);

  useLayoutEffect(() => {
    const root = document.documentElement;
    const apply = () => {
      const value = locked ? "0px" : bottomNavCssValue(readBottomNavBox(navRef.current));
      // Leave the breakpoint fallback in control while the rail is showing.
      // A stale inline 0px would cover the first frame after a phone rotation.
      if (!locked && value === "0px") root.style.removeProperty(BOTTOM_NAV_CSS_VAR);
      else root.style.setProperty(BOTTOM_NAV_CSS_VAR, value);
    };
    apply();
    const nav = navRef.current;
    const ro = nav ? new ResizeObserver(apply) : null;
    if (nav && ro) ro.observe(nav);
    const mq = window.matchMedia("(min-width: 768px)");
    mq.addEventListener("change", apply);
    return () => {
      ro?.disconnect();
      mq.removeEventListener("change", apply);
      root.style.removeProperty(BOTTOM_NAV_CSS_VAR);
    };
  }, [locked]);

  function onMeshPress(event: React.MouseEvent | React.TouchEvent) {
    const now = Date.now();
    if (pathname === "/" && now - meshTap.current < 450) {
      event.preventDefault();
      window.dispatchEvent(new Event("mindmesh-home"));
    }
    meshTap.current = now;
  }

  return (
    <div className="mesh-field relative min-h-dvh">
      <div className="dot-grid pointer-events-none absolute inset-0 opacity-70" />
      {!locked ? (
        <aside className="app-rail fixed inset-y-0 left-0 z-30 hidden w-16 overflow-y-auto [&>*]:shrink-0 flex-col items-center border-r border-border bg-background/80 py-4 backdrop-blur-md md:flex">
          <Link to="/" className="mb-6 flex size-10 items-center justify-center" aria-label="MindMesh">
            <span className="relative flex size-8 items-center justify-center">
              <span className="absolute inset-0 rounded-full bg-highlight/30 animate-pulse-ring" />
              <span className="relative size-3.5 rounded-full bg-highlight shadow-[0_0_16px_var(--color-highlight)]" />
            </span>
          </Link>
          <nav className="flex flex-1 flex-col items-center gap-1">
            {NAV.map((item) => {
              const active = pathname === item.to || ("exact" in item && item.exact ? false : pathname.startsWith(item.to) && item.to !== "/");
              const Icon = item.icon;
              return (
                <Link
                  key={item.to}
                  to={item.to}
                  title={item.label}
                  onClick={item.to === "/" ? onMeshPress : undefined}
                  onDoubleClick={
                    item.to === "/"
                      ? (event) => {
                          event.preventDefault();
                          window.dispatchEvent(new Event("mindmesh-home"));
                        }
                      : undefined
                  }
                  className={cn(
                    "flex size-11 items-center justify-center rounded-md transition-colors",
                    active
                      ? "bg-primary/15 text-primary"
                      : "text-muted-foreground hover:bg-primary/10 hover:text-foreground",
                  )}
                >
                  <span className="relative">
                    <Icon className="size-5" />
                    {item.to === "/review" ? <ReviewBadge /> : null}
                  </span>
                </Link>
              );
            })}
          </nav>
          <div className="mt-auto flex flex-col items-center gap-2">
            <Link
              to="/settings"
              title="Settings"
              className={cn(
                "flex size-11 items-center justify-center rounded-md",
                pathname.startsWith("/settings")
                  ? "bg-primary/15 text-primary"
                  : "text-muted-foreground hover:bg-primary/10 hover:text-foreground",
              )}
            >
              <Settings className="size-5" />
            </Link>
            <div className="flex size-11 items-center justify-center">
              {isPending ? (
                <div className="size-8 animate-pulse rounded-full bg-secondary" />
              ) : user ? (
                <Link
                  to="/settings"
                  className="grid size-8 place-items-center rounded-full bg-secondary text-xs font-medium text-primary"
                  title="Account"
                >
                  {(user.displayName ?? user.primaryEmail ?? "ME").charAt(0).toUpperCase()}
                </Link>
              ) : null}
            </div>
          </div>
        </aside>
      ) : null}

      <main
        className={cn(
          "relative z-10 min-h-dvh",
          locked ? "md:pl-0" : "md:pl-16",
          !bleed && "app-page px-4 py-5 sm:px-6 lg:px-8",
        )}
        style={bleed || locked ? undefined : { paddingBottom: CONTENT_BOTTOM_PADDING }}
      >
        {children}
      </main>

      {!locked ? (
        <nav
          ref={navRef}
          data-testid="bottom-nav"
          className="mobile-tabs fixed inset-x-0 bottom-0 z-30 grid items-stretch border-t border-border bg-background/90 backdrop-blur-md touch-manipulation md:hidden"
        >
          {(
            [
              NAV[0],
              NAV[2],
              NAV[1],
              NAV[4],
              NAV[5],
              NAV[7],
              { to: "/settings", label: "More", icon: Compass },
            ] as const
          ).map((item) => {
            const active =
              "exact" in item && item.exact
                ? pathname === "/"
                : pathname.startsWith(item.to) || (item.label === "More" && /^\/(tags|connectors)/.test(pathname));
            const Icon = item.icon;
            return (
              <Link
                key={item.to}
                to={item.to}
                onClick={item.to === "/" ? onMeshPress : undefined}
                onDoubleClick={
                  item.to === "/"
                    ? (event) => {
                        event.preventDefault();
                        window.dispatchEvent(new Event("mindmesh-home"));
                      }
                    : undefined
                }
                className={cn(
                  "flex min-h-12 flex-col items-center justify-center gap-0.5 rounded-md whitespace-nowrap",
                  active ? "text-primary" : "text-muted-foreground",
                )}
              >
                <span className="relative">
                  <Icon className="size-5" />
                  {item.to === "/review" ? <ReviewBadge /> : null}
                </span>
                <span data-tab-label>{item.label}</span>
              </Link>
            );
          })}
        </nav>
      ) : null}

      {!locked ? <ImportDropHost /> : null}
    </div>
  );
}
