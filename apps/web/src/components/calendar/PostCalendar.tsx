"use client";

import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { canRetryTarget } from "@convex/postConfig";
import type {
  DateSelectArg,
  DatesSetArg,
  EventClickArg,
  EventDropArg,
  EventInput,
} from "@fullcalendar/core";
import dayGridPlugin from "@fullcalendar/daygrid";
import interactionPlugin from "@fullcalendar/interaction";
import FullCalendar from "@fullcalendar/react";
import timeGridPlugin from "@fullcalendar/timegrid";
import {
  Add,
  Calendar,
  ChevronLeft,
  ChevronRight,
  Close,
  Integration,
  type HoneyIcon,
} from "@honeyicons/react";
import { useMutation } from "convex/react";
import { useQuery } from "convex-helpers/react/cache/hooks";
import { format } from "date-fns";
import { useRouter, useSearchParams } from "next/navigation";
import { type CSSProperties, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { CalendarGridSkeleton } from "@/components/layout/CalendarGridSkeleton";
import { DashboardPageTitle } from "@/components/layout/DashboardPageTitle";
import { Badge } from "@multifeed/ui/components/badge";
import { Button } from "@multifeed/ui/components/button";
import { ButtonGroup } from "@multifeed/ui/components/button-group";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@multifeed/ui/components/card";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@multifeed/ui/components/select";
import { Skeleton } from "@multifeed/ui/components/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@multifeed/ui/components/tabs";
import { defaultCalendarRangeMs } from "@/lib/date-ranges";
import {
  PLATFORM_META,
  platformBrand,
  platformForeground,
  platformLabel,
} from "@/lib/platform-meta";
import { cn } from "@multifeed/ui/lib/utils";

type CalendarView = "dayGridMonth" | "timeGridWeek";

const VIEWS: { id: CalendarView; label: string; icon: HoneyIcon }[] = [
  { id: "dayGridMonth", label: "Month", icon: Calendar },
  { id: "timeGridWeek", label: "Week", icon: Calendar },
];

const STATUS_STYLE: Record<string, string> = {
  scheduled: "bg-primary/15 text-primary",
  publishing: "bg-amber-500/15 text-amber-500",
  published: "bg-emerald-500/15 text-emerald-600",
  failed: "bg-red-500/15 text-red-600",
  draft: "bg-muted text-muted-foreground",
};

export function PostCalendar() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const highlight = searchParams.get("highlight");
  const calendarRef = useRef<FullCalendar>(null);

  const [view, setView] = useState<CalendarView>("dayGridMonth");
  const [platformFilter, setPlatformFilter] = useState("all");
  const [range, setRange] = useState(defaultCalendarRangeMs);
  const [selectedPostId, setSelectedPostId] = useState<Id<"posts"> | null>(
    (highlight as Id<"posts">) || null,
  );
  const [panelPostId, setPanelPostId] = useState<Id<"posts"> | null>(
    selectedPostId,
  );
  const [panelOpen, setPanelOpen] = useState(selectedPostId !== null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [title, setTitle] = useState("");

  const postsResult = useQuery(api.posts.listInRange, {
    startMs: range.startMs,
    endMs: range.endMs,
  });
  const posts = postsResult?.posts;
  const selectedPost = useQuery(
    api.posts.get,
    panelPostId ? { postId: panelPostId } : "skip",
  );
  const reschedule = useMutation(api.posts.reschedule);
  const removePost = useMutation(api.posts.remove);
  // Synchronous in-flight guard against double-clicking delete.
  const deletingRef = useRef(false);

  const platformOptions = [
    ...new Set(
      (posts ?? []).flatMap((post) =>
        post.targets.map((target) => target.platform),
      ),
    ),
  ].sort();

  const events: EventInput[] = (posts ?? [])
    .filter(
      (post) =>
        platformFilter === "all" ||
        post.targets.some((target) => target.platform === platformFilter),
    )
    .map((post) => {
      const platform = post.targets[0]?.platform ?? "x";
      return {
        id: post._id,
        title:
          post.title?.trim() ||
          post.body.trim().slice(0, 48) ||
          "Untitled post",
        start: post.scheduledFor,
        backgroundColor: post.calendarColor ?? platformBrand(platform),
        borderColor: "transparent",
        textColor: post.calendarColor ? "#fff" : platformForeground(platform),
        editable: post.status === "scheduled" || post.status === "failed",
        extendedProps: {
          status: post.status,
          platforms: [
            ...new Set(post.targets.map((target) => target.platform)),
          ].join(", "),
          body: post.body,
        },
      };
    });

  const onDatesSet = (arg: DatesSetArg) => {
    const startMs = arg.start.getTime();
    const endMs = arg.end.getTime();
    setTitle(arg.view.title);
    setView(arg.view.type as CalendarView);
    setRange((current) => {
      if (current.startMs === startMs && current.endMs === endMs) {
        return current;
      }
      return { startMs, endMs };
    });
  };

  const changeView = (next: CalendarView) => {
    const api = calendarRef.current?.getApi();
    api?.changeView(next);
    setView(next);
  };

  const goToday = () => calendarRef.current?.getApi().today();
  const goPrev = () => calendarRef.current?.getApi().prev();
  const goNext = () => calendarRef.current?.getApi().next();

  useEffect(() => {
    if (!panelPostId) return;
    const frame = requestAnimationFrame(() =>
      requestAnimationFrame(() => setPanelOpen(true)),
    );
    return () => cancelAnimationFrame(frame);
  }, [panelPostId]);

  useEffect(
    () => () => {
      if (closeTimer.current) clearTimeout(closeTimer.current);
    },
    [],
  );

  const openPanel = (postId: Id<"posts">) => {
    if (closeTimer.current) {
      clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
    setSelectedPostId(postId);
    setPanelPostId(postId);
    if (panelPostId) setPanelOpen(true);
  };

  const closePanel = () => {
    setSelectedPostId(null);
    setPanelOpen(false);
    closeTimer.current = setTimeout(() => setPanelPostId(null), 300);
  };

  const onEventClick = (info: EventClickArg) => {
    openPanel(info.event.id as Id<"posts">);
  };

  const onSelect = (info: DateSelectArg) => {
    const ms = info.start.getTime();
    router.push(`/posts/new?at=${ms}`);
  };

  const onEventDrop = async (info: EventDropArg) => {
    const start = info.event.start;
    if (!start) {
      info.revert();
      return;
    }
    try {
      await reschedule({
        postId: info.event.id as Id<"posts">,
        scheduledFor: start.getTime(),
      });
      toast.success("Post rescheduled.");
    } catch (error) {
      info.revert();
      toast.error(
        error instanceof Error ? error.message : "Could not reschedule post",
      );
    }
  };

  const onDelete = async () => {
    if (!selectedPostId || deletingRef.current) return;
    deletingRef.current = true;
    try {
      closePanel();
      await removePost({ postId: selectedPostId });
      toast.success("Post deleted.");
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Could not delete post",
      );
    } finally {
      deletingRef.current = false;
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <DashboardPageTitle
        title="Calendar"
        description="Month and week — drag to reschedule."
        actions={
          <Button onClick={() => router.push("/posts/new")}>
            <Add size={16} />
            New post
          </Button>
        }
      />

      <div
        className={cn(
          "grid transition-all duration-300 ease-in-out motion-reduce:transition-none",
          panelOpen
            ? "gap-5 xl:grid-cols-[minmax(0,1fr)_320px]"
            : "gap-0 xl:grid-cols-[minmax(0,1fr)_0px]",
        )}
      >
        <div className="flex min-w-0 flex-col gap-5 overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 flex-wrap items-center gap-3">
              <div className="w-fit rounded-xl bg-secondary">
                <ButtonGroup aria-label="Calendar period">
                  <Button
                    aria-label="Previous period"
                    size="icon"
                    variant="outline"
                    onClick={goPrev}
                  >
                    <ChevronLeft size={16} />
                  </Button>
                  <Button variant="outline" onClick={goToday}>
                    Today
                  </Button>
                  <Button
                    aria-label="Next period"
                    size="icon"
                    variant="outline"
                    onClick={goNext}
                  >
                    <ChevronRight size={16} />
                  </Button>
                </ButtonGroup>
              </div>
              <h2 className="text-base font-semibold tracking-tight">
                {title || "…"}
              </h2>
              {postsResult?.truncated && (
                <Badge
                  variant="secondary"
                  title="This range has more posts than can be shown at once"
                >
                  Showing first 500 posts
                </Badge>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Select
                items={[
                  { value: "all", label: "All platforms" },
                  ...platformOptions.map((platform) => ({
                    value: platform,
                    label: platformLabel(platform),
                  })),
                ]}
                value={platformFilter}
                onValueChange={(value) =>
                  setPlatformFilter(String(value ?? "all"))
                }
              >
                <SelectTrigger
                  aria-label="Filter calendar by platform"
                  className="w-40"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <SelectItem value="all">All platforms</SelectItem>
                    {platformOptions.map((platform) => (
                      <SelectItem key={platform} value={platform}>
                        {platformLabel(platform)}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
              <Tabs
                value={view}
                onValueChange={(key) => changeView(key as CalendarView)}
              >
                <TabsList aria-label="Calendar view">
                  {VIEWS.map((item) => (
                    <TabsTrigger key={item.id} value={item.id}>
                      <item.icon size={14} />
                      {item.label}
                    </TabsTrigger>
                  ))}
                </TabsList>
              </Tabs>
            </div>
          </div>

          <div className="multifeed-calendar relative min-h-160 overflow-hidden rounded-2xl border-4 border-card bg-background">
            {posts === undefined && (
              <div className="absolute inset-0 z-10 bg-background">
                <CalendarGridSkeleton />
              </div>
            )}
            <FullCalendar
              ref={calendarRef}
              plugins={[dayGridPlugin, timeGridPlugin, interactionPlugin]}
              initialView="dayGridMonth"
              headerToolbar={false}
              height={640}
              events={events}
              eventDisplay="block"
              editable
              selectable
              selectMirror
              expandRows
              nowIndicator
              weekends
              fixedWeekCount={false}
              dayHeaderFormat={{ weekday: "short" }}
              datesSet={onDatesSet}
              eventClick={onEventClick}
              select={onSelect}
              eventDrop={(info) => void onEventDrop(info)}
              eventClassNames={(arg) =>
                cn(
                  "multifeed-cal-event",
                  arg.event.id === selectedPostId &&
                    "multifeed-cal-event-selected",
                )
              }
              views={{
                dayGridMonth: {
                  dayMaxEventRows: true,
                  displayEventTime: false,
                },
                timeGridWeek: {
                  slotMinTime: "06:00:00",
                  slotMaxTime: "24:00:00",
                },
              }}
            />
          </div>
        </div>

        {panelPostId && (
          <div
            aria-hidden={!panelOpen}
            className={cn(
              "grid min-w-0 transition-all duration-300 ease-in-out motion-reduce:transition-none xl:sticky xl:top-4 xl:self-start",
              panelOpen
                ? "visible translate-x-0 translate-y-0 opacity-100 [grid-template-rows:1fr]"
                : "invisible translate-y-2 opacity-0 [grid-template-rows:0fr] xl:translate-x-6 xl:translate-y-0 xl:[grid-template-rows:1fr]",
            )}
          >
            <div className="min-h-0 min-w-0 overflow-hidden">
              <div className="xl:w-[320px]">
                <PostDetailsCard
                  selectedPost={selectedPost}
                  onClose={closePanel}
                  onDelete={onDelete}
                  router={router}
                />
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function PostDetailsCard({
  selectedPost,
  onClose,
  onDelete,
  router,
}: {
  selectedPost: ReturnType<typeof useQuery<typeof api.posts.get>>;
  onClose: () => void;
  onDelete: () => Promise<void>;
  router: ReturnType<typeof useRouter>;
}) {
  const retryFailed = useMutation(api.posts.retryFailed);
  const [retrying, setRetrying] = useState(false);

  const onRetry = async () => {
    if (!selectedPost || retrying) return;
    setRetrying(true);
    try {
      const { retried } = await retryFailed({ postId: selectedPost._id });
      toast.success(
        `Retrying ${retried} failed ${retried === 1 ? "delivery" : "deliveries"}.`,
      );
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Could not retry post",
      );
    } finally {
      setRetrying(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>Post details</CardTitle>
        <CardDescription>Review or jump into editing</CardDescription>
        <Button
          data-slot="card-action"
          variant="ghost"
          size="icon-sm"
          aria-label="Close post details"
          onClick={onClose}
          className="col-start-2 row-span-2 row-start-1 -mt-1 -mr-1 self-start justify-self-end"
        >
          <Close size={14} />
        </Button>
      </CardHeader>
      <CardContent className="mt-2">
        {selectedPost === undefined && (
          <div className="flex flex-col gap-4 py-2">
            <Skeleton className="h-5 w-24" />
            <Skeleton className="h-4 w-3/5" />
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-10 w-full" />
          </div>
        )}

        {selectedPost === null && (
          <p className="text-sm text-muted-foreground">Post not found.</p>
        )}

        {selectedPost && (
          <div className="flex flex-col gap-4">
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={`rounded-full px-2.5 py-0.5 text-xs font-medium capitalize ${STATUS_STYLE[selectedPost.status] ?? STATUS_STYLE.draft}`}
              >
                {selectedPost.status}
              </span>
              {selectedPost.scheduledFor && (
                <span className="text-xs text-muted-foreground">
                  {format(
                    new Date(selectedPost.scheduledFor),
                    "EEE, MMM d · h:mm a",
                  )}
                </span>
              )}
            </div>

            {selectedPost.title && (
              <h3 className="text-sm font-semibold">{selectedPost.title}</h3>
            )}
            <p className="whitespace-pre-wrap text-sm leading-relaxed">
              {selectedPost.body || (
                <span className="text-muted-foreground">No caption</span>
              )}
            </p>

            <div className="flex flex-col gap-2">
              <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                Accounts
              </p>
              {selectedPost.targets.length === 0 ? (
                <p className="text-xs text-muted-foreground">No targets</p>
              ) : (
                selectedPost.targets.map((t) => {
                  const TargetIcon =
                    PLATFORM_META[t.platform]?.icon ?? Integration;
                  return (
                    <div
                      key={t.targetId}
                      className="flex items-center gap-2 rounded-xl bg-muted px-2.5 py-2"
                    >
                      <span
                        className="flex size-7 items-center justify-center rounded-full bg-(--brand) text-(--brand-fg)"
                        style={
                          {
                            "--brand": platformBrand(t.platform),
                            "--brand-fg": platformForeground(t.platform),
                          } as CSSProperties
                        }
                      >
                        <TargetIcon size={16} />
                      </span>
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-xs font-medium">
                          @{t.username ?? "account"}
                        </p>
                        <p className="truncate text-xs text-muted-foreground">
                          {platformLabel(t.platform)}
                        </p>
                        {t.failureMessage && (
                          <p
                            className="mt-1 break-words text-xs text-destructive"
                            role="status"
                          >
                            {t.failureMessage}
                          </p>
                        )}
                        {t.platformPermalink && (
                          <a
                            href={t.platformPermalink}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="mt-1 inline-block text-xs text-primary underline"
                          >
                            View published post
                          </a>
                        )}
                      </div>
                      <Badge variant="secondary">
                        <span className="capitalize">{t.status}</span>
                      </Badge>
                    </div>
                  );
                })
              )}
            </div>

            <div className="flex flex-wrap gap-2 pt-1">
              {selectedPost.status !== "publishing" &&
                selectedPost.status !== "archived" &&
                selectedPost.targets.some(canRetryTarget) && (
                  <Button disabled={retrying} onClick={() => void onRetry()}>
                    {retrying ? "Retrying…" : "Retry failed"}
                  </Button>
                )}
              {!["publishing", "published", "archived"].includes(
                selectedPost.status,
              ) && (
                <Button
                  variant="outline"
                  onClick={() =>
                    router.push(`/posts/new?edit=${selectedPost._id}`)
                  }
                >
                  Edit
                </Button>
              )}
              <Button
                variant="outline"
                onClick={() =>
                  router.push(`/posts/new?from=${selectedPost._id}`)
                }
              >
                Duplicate
              </Button>
              {selectedPost.status !== "publishing" && (
                <Button variant="destructive" onClick={() => void onDelete()}>
                  Delete
                </Button>
              )}
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
