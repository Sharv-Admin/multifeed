import { type Infer, v } from "convex/values";
import {
  canRetryTarget,
  MAX_MEDIA_ASSETS_PER_POST,
  MAX_X_IMAGES,
  MAX_TARGETS_PER_POST,
  POST_KIND_PLATFORMS,
} from "./postConfig";
import type { Doc, Id } from "./_generated/dataModel";
import {
  mutation,
  query,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";
import { internal } from "./_generated/api";
import { requireUser } from "./hexclave/auth";
import { fail } from "./errors";
import { listAccountsForTeam } from "./oauth/accounts";
import {
  platform as platformValidator,
  platformSettings,
  postKind,
  postStatus,
} from "./schema";
import { publicAccountValidator } from "./oauth/accounts";
import { publicMediaAssetValidator, toPublicMediaAsset } from "./media/r2";
import { missingPublishScopes } from "./publishing/helpers";

const targetInput = v.object({
  connectedAccountId: v.id("connectedAccounts"),
  bodyOverride: v.optional(v.string()),
  firstComment: v.optional(v.string()),
  referenceUrl: v.optional(v.string()),
  platformSettings: v.optional(platformSettings),
});

const targetStatusValidator = v.union(
  v.literal("draft"),
  v.literal("scheduled"),
  v.literal("publishing"),
  v.literal("published"),
  v.literal("failed"),
  v.literal("skipped"),
);

const targetOutputValidator = v.object({
  targetId: v.id("postTargets"),
  connectedAccountId: v.id("connectedAccounts"),
  platform: platformValidator,
  status: targetStatusValidator,
  bodyOverride: v.optional(v.string()),
  firstComment: v.optional(v.string()),
  referenceUrl: v.optional(v.string()),
  platformSettings: v.optional(platformSettings),
  scheduledFor: v.optional(v.number()),
  platformPostId: v.optional(v.string()),
  platformPermalink: v.optional(v.string()),
  failureMessage: v.optional(v.string()),
  username: v.optional(v.string()),
  displayName: v.optional(v.string()),
  avatarUrl: v.optional(v.string()),
});

const listTargetValidator = v.object({
  targetId: v.id("postTargets"),
  platform: platformValidator,
  status: targetStatusValidator,
  username: v.optional(v.string()),
  displayName: v.optional(v.string()),
  hasCustomCaption: v.boolean(),
  failureCode: v.optional(v.string()),
  failureMessage: v.optional(v.string()),
  platformPermalink: v.optional(v.string()),
});

const listPostValidator = v.object({
  _id: v.id("posts"),
  title: v.optional(v.string()),
  body: v.string(),
  kind: postKind,
  status: postStatus,
  scheduledFor: v.optional(v.number()),
  calendarColor: v.optional(v.string()),
  createdAt: v.number(),
  updatedAt: v.number(),
  targets: v.array(listTargetValidator),
});

const enrichedPostValidator = v.object({
  _id: v.id("posts"),
  _creationTime: v.number(),
  teamId: v.string(),
  createdByUserId: v.string(),
  updatedByUserId: v.optional(v.string()),
  title: v.optional(v.string()),
  body: v.string(),
  kind: postKind,
  status: postStatus,
  scheduledFor: v.optional(v.number()),
  timezone: v.string(),
  mediaAssetIds: v.array(v.id("mediaAssets")),
  notes: v.optional(v.string()),
  calendarColor: v.optional(v.string()),
  publishJobId: v.optional(v.id("_scheduled_functions")),
  createdAt: v.number(),
  updatedAt: v.number(),
  targets: v.array(targetOutputValidator),
  mediaAssets: v.array(publicMediaAssetValidator),
});

const editablePostStatus = v.union(
  v.literal("draft"),
  v.literal("scheduled"),
  v.literal("publishing"),
);

const CALENDAR_COLORS = [
  "#1877F2",
  "#C13584",
  "#0077B5",
  "#B91C1C",
  "#27272A",
  "#18181B",
  "#7C3AED",
  "#D97706",
];
const OVERVIEW_TARGET_STATUSES = ["published", "failed"] as const;

function colorForIndex(i: number) {
  return CALENDAR_COLORS[i % CALENDAR_COLORS.length]!;
}

/** Replace a post's pending publish job so stale jobs don't stack up. */
async function schedulePublishJob(
  ctx: MutationCtx,
  post: Doc<"posts">,
  when: number,
) {
  if (post.publishJobId) {
    try {
      await ctx.scheduler.cancel(post.publishJobId);
    } catch {
      // The job already ran or was cancelled — nothing to clean up.
    }
  }
  const publishJobId = await ctx.scheduler.runAt(
    when,
    internal.publishing.publishPost,
    { postId: post._id },
  );
  await ctx.db.patch("posts", post._id, { publishJobId });
}

async function cancelPublishJob(ctx: MutationCtx, post: Doc<"posts">) {
  if (!post.publishJobId) return;
  try {
    await ctx.scheduler.cancel(post.publishJobId);
  } catch {
    // The job already ran or was cancelled — nothing to clean up.
  }
}

async function loadTargets(ctx: QueryCtx | MutationCtx, postId: Id<"posts">) {
  const targets = await ctx.db
    .query("postTargets")
    .withIndex("by_post", (q) => q.eq("postId", postId))
    .take(MAX_TARGETS_PER_POST + 1);

  if (targets.length > MAX_TARGETS_PER_POST) {
    fail(
      "INVALID_INPUT",
      `Post exceeds the ${MAX_TARGETS_PER_POST} target limit`,
    );
  }
  return targets;
}

async function loadMediaAssetIds(
  ctx: QueryCtx | MutationCtx,
  postId: Id<"posts">,
) {
  const links = await ctx.db
    .query("postMediaAssets")
    .withIndex("by_post_position", (q) => q.eq("postId", postId))
    .take(MAX_MEDIA_ASSETS_PER_POST + 1);

  if (links.length > MAX_MEDIA_ASSETS_PER_POST) {
    fail(
      "INVALID_INPUT",
      `Post exceeds the ${MAX_MEDIA_ASSETS_PER_POST} media asset limit`,
    );
  }
  return links.map((link) => link.mediaAssetId);
}

async function assertMediaOwnedByTeam(
  ctx: MutationCtx,
  teamId: string,
  mediaAssetIds: Id<"mediaAssets">[] | undefined,
) {
  if (!mediaAssetIds?.length) return [];
  if (mediaAssetIds.length > MAX_MEDIA_ASSETS_PER_POST) {
    fail(
      "INVALID_INPUT",
      `Posts support up to ${MAX_MEDIA_ASSETS_PER_POST} media assets`,
    );
  }
  if (new Set(mediaAssetIds).size !== mediaAssetIds.length) {
    fail("INVALID_INPUT", "A media file can only be attached once per post");
  }
  const assets = await Promise.all(
    mediaAssetIds.map((id) => ctx.db.get("mediaAssets", id)),
  );
  return assets.map((asset) => {
    if (!asset || asset.teamId !== teamId) {
      fail("NOT_FOUND", "Invalid media asset");
    }
    if (asset.status !== "ready") {
      fail("CONFLICT", "Media asset is not ready");
    }
    return asset;
  });
}

async function replaceMediaAssets(
  ctx: MutationCtx,
  postId: Id<"posts">,
  mediaAssetIds: Id<"mediaAssets">[],
) {
  const existing = await ctx.db
    .query("postMediaAssets")
    .withIndex("by_post_position", (q) => q.eq("postId", postId))
    .take(MAX_MEDIA_ASSETS_PER_POST + 1);

  if (existing.length > MAX_MEDIA_ASSETS_PER_POST) {
    fail(
      "INVALID_INPUT",
      `Post exceeds the ${MAX_MEDIA_ASSETS_PER_POST} media asset limit`,
    );
  }

  await Promise.all([
    ...existing.map((link) => ctx.db.delete("postMediaAssets", link._id)),
    ...mediaAssetIds.map((mediaAssetId, position) =>
      ctx.db.insert("postMediaAssets", { postId, mediaAssetId, position }),
    ),
  ]);
}

function validateMediaForKind(
  kind: Doc<"posts">["kind"],
  assets: Doc<"mediaAssets">[],
) {
  if (kind === "text") {
    if (assets.length > 0)
      fail("INVALID_INPUT", "Text posts cannot include media");
    return;
  }
  if (assets.length === 0)
    fail("INVALID_INPUT", `Add media for this ${kind} post`);

  if (kind === "image") {
    if (assets.length > 10 || assets.some((asset) => asset.kind !== "image")) {
      fail("INVALID_INPUT", "Image posts support up to 10 images");
    }
    return;
  }

  if (assets.length !== 1) {
    fail(
      "INVALID_INPUT",
      `${kind === "story" ? "Stories" : "Videos"} need one media file`,
    );
  }
  if (kind === "video" && assets[0]?.kind !== "video") {
    fail("INVALID_INPUT", "Video posts need a video file");
  }
  if (kind === "story" && !["image", "video"].includes(assets[0]!.kind)) {
    fail("INVALID_INPUT", "Stories need an image or video");
  }
}

function accountSupportsKind(
  account: Doc<"connectedAccounts">,
  kind: Doc<"posts">["kind"],
  assets: Doc<"mediaAssets">[],
) {
  if (
    !POST_KIND_PLATFORMS[kind].some((platform) => platform === account.platform)
  ) {
    return false;
  }

  if (kind === "story") {
    const assetKind = assets[0]?.kind;
    const mediaKind =
      assetKind === "image" || assetKind === "video" ? assetKind : undefined;
    return mediaKind != null && account.capabilities.includes(mediaKind);
  }
  if (kind === "image" && assets.length > 1) {
    if (account.platform === "x" && assets.length > MAX_X_IMAGES) return false;
    return account.capabilities.includes("carousel");
  }
  return account.capabilities.includes(kind);
}

type TargetInput = Infer<typeof targetInput>;

async function replaceTargets(
  ctx: MutationCtx,
  input: {
    teamId: string;
    postId: Id<"posts">;
    status: Doc<"postTargets">["status"];
    kind: Doc<"posts">["kind"];
    scheduledFor?: number;
    targets: TargetInput[];
    mediaAssets: Doc<"mediaAssets">[];
  },
) {
  if (input.targets.length > MAX_TARGETS_PER_POST) {
    fail(
      "INVALID_INPUT",
      `Posts support up to ${MAX_TARGETS_PER_POST} targets`,
    );
  }
  if (
    new Set(input.targets.map((target) => target.connectedAccountId)).size !==
    input.targets.length
  ) {
    fail(
      "INVALID_INPUT",
      "A connected account can only be targeted once per post",
    );
  }

  const [existing, accounts] = await Promise.all([
    loadTargets(ctx, input.postId),
    Promise.all(
      input.targets.map((target) =>
        ctx.db.get("connectedAccounts", target.connectedAccountId),
      ),
    ),
  ]);
  const targetsWithAccounts = input.targets.map((target, index) => {
    const account = accounts[index];

    if (!account || account.teamId !== input.teamId) {
      fail("NOT_FOUND", "Invalid connected account");
    }
    const missingScopes = missingPublishScopes(
      account.platform,
      account.scopes,
    );
    if (missingScopes.length > 0) {
      fail(
        "CONFLICT",
        `Reconnect @${account.username} to grant updated ${account.platform} permissions`,
      );
    }
    if (account.status !== "active") {
      fail(
        "CONFLICT",
        `Account @${account.username} is ${account.status}. Reconnect it first.`,
      );
    }
    if (!accountSupportsKind(account, input.kind, input.mediaAssets)) {
      fail(
        "CONFLICT",
        `${account.username} does not support this ${input.kind} post`,
      );
    }
    return { account, target };
  });

  const now = Date.now();
  await Promise.all([
    ...existing.map((row) => ctx.db.delete("postTargets", row._id)),
    ...targetsWithAccounts.map(({ account, target }) =>
      ctx.db.insert("postTargets", {
        teamId: input.teamId,
        postId: input.postId,
        connectedAccountId: target.connectedAccountId,
        platform: account.platform,
        status: input.status,
        bodyOverride: target.bodyOverride,
        firstComment: target.firstComment,
        referenceUrl: target.referenceUrl,
        platformSettings: target.platformSettings,
        scheduledFor: input.scheduledFor,
        attempts: 0,
        metricSyncStatus: "idle",
        updatedAt: now,
      }),
    ),
  ]);
}

function targetStatusFromPost(
  status: Doc<"posts">["status"],
): Doc<"postTargets">["status"] {
  if (status === "archived") return "skipped";
  // Only the publishing worker can claim a target as actively publishing.
  if (status === "publishing") return "scheduled";
  return status;
}

async function loadAccountMap(
  ctx: QueryCtx,
  targetsByPost: Doc<"postTargets">[][],
) {
  const accountIds = [
    ...new Set(
      targetsByPost.flatMap((targets) =>
        targets.map((target) => target.connectedAccountId),
      ),
    ),
  ];
  const accounts = await Promise.all(
    accountIds.map((id) => ctx.db.get("connectedAccounts", id)),
  );
  return new Map(
    accounts.flatMap((account) => (account ? [[account._id, account]] : [])),
  );
}

async function enrichListPosts(ctx: QueryCtx, posts: Doc<"posts">[]) {
  const loaded = await Promise.all(
    posts.map(async (post) => ({
      post,
      targets: await loadTargets(ctx, post._id),
    })),
  );
  const accountsById = await loadAccountMap(
    ctx,
    loaded.map((entry) => entry.targets),
  );

  return loaded.map(({ post, targets }) => ({
    _id: post._id,
    title: post.title,
    body: post.body,
    kind: post.kind,
    status: post.status,
    scheduledFor: post.scheduledFor,
    calendarColor: post.calendarColor,
    createdAt: post.createdAt,
    updatedAt: post.updatedAt,
    targets: targets.map((target) => {
      const account = accountsById.get(target.connectedAccountId);
      return {
        targetId: target._id,
        platform: target.platform,
        status: target.status,
        username: account?.username,
        displayName: account?.displayName,
        hasCustomCaption: Boolean(target.bodyOverride),
        failureCode: target.failureCode,
        failureMessage: target.failureMessage,
        platformPermalink: target.platformPermalink,
      };
    }),
  }));
}

async function enrichPosts(ctx: QueryCtx, posts: Doc<"posts">[]) {
  const loaded = await Promise.all(
    posts.map(async (post) => ({
      post,
      targets: await loadTargets(ctx, post._id),
      mediaIds: await loadMediaAssetIds(ctx, post._id),
    })),
  );
  const mediaIds = [...new Set(loaded.flatMap((entry) => entry.mediaIds))];
  const [accountsById, mediaAssets] = await Promise.all([
    loadAccountMap(
      ctx,
      loaded.map((entry) => entry.targets),
    ),
    Promise.all(mediaIds.map((id) => ctx.db.get("mediaAssets", id))),
  ]);
  const mediaById = new Map(
    mediaAssets.flatMap((asset) => (asset ? [[asset._id, asset]] : [])),
  );

  return loaded.map(({ post, targets, mediaIds: ids }) => ({
    ...post,
    mediaAssetIds: ids,
    targets: targets.map((target) => {
      const account = accountsById.get(target.connectedAccountId);
      return {
        targetId: target._id,
        connectedAccountId: target.connectedAccountId,
        platform: target.platform,
        status: target.status,
        bodyOverride: target.bodyOverride,
        firstComment: target.firstComment,
        referenceUrl: target.referenceUrl,
        platformSettings: target.platformSettings,
        scheduledFor: target.scheduledFor,
        platformPostId: target.platformPostId,
        platformPermalink: target.platformPermalink,
        failureMessage: target.failureMessage,
        username: account?.username,
        displayName: account?.displayName,
        avatarUrl: account?.avatarUrl,
      };
    }),
    mediaAssets: ids.flatMap((id) => {
      const asset = mediaById.get(id);
      return asset ? [toPublicMediaAsset(asset)] : [];
    }),
  }));
}

async function enrichPost(ctx: QueryCtx, post: Doc<"posts">) {
  return (await enrichPosts(ctx, [post]))[0]!;
}

/**
 * Create draft, scheduled, or "post now" (publishes immediately via scheduler).
 */
export const create = mutation({
  args: {
    title: v.optional(v.string()),
    body: v.string(),
    kind: postKind,
    notes: v.optional(v.string()),
    timezone: v.string(),
    scheduledFor: v.optional(v.number()),
    status: v.union(
      v.literal("draft"),
      v.literal("scheduled"),
      v.literal("publishing"),
    ),
    mediaAssetIds: v.optional(v.array(v.id("mediaAssets"))),
    targets: v.array(targetInput),
    calendarColor: v.optional(v.string()),
  },
  returns: v.object({ postId: v.id("posts") }),
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    const now = Date.now();

    if (args.kind === "text" && !args.body.trim()) {
      fail("INVALID_INPUT", "Add text before saving");
    }

    const mediaAssets = await assertMediaOwnedByTeam(
      ctx,
      user.selectedTeamId,
      args.mediaAssetIds,
    );
    validateMediaForKind(args.kind, mediaAssets);

    // "Post now" publishes immediately; scheduled posts publish when due.
    const status = args.status;
    let scheduledFor = args.scheduledFor;

    if (args.status === "publishing") {
      scheduledFor = now;
    } else if (args.status === "scheduled") {
      if (!scheduledFor) {
        fail("INVALID_INPUT", "Pick a date and time to schedule");
      }
      if (scheduledFor < now - 60_000) {
        fail("INVALID_INPUT", "Scheduled time must be in the future");
      }
    }

    if (status !== "draft" && args.targets.length === 0) {
      fail("INVALID_INPUT", "Select at least one account");
    }

    if (status !== "draft" && scheduledFor == null) {
      scheduledFor = now;
    }

    const mediaAssetIds = args.mediaAssetIds ?? [];
    const postId = await ctx.db.insert("posts", {
      teamId: user.selectedTeamId,
      createdByUserId: user.id,
      title: args.title?.trim() || undefined,
      body: args.body,
      kind: args.kind,
      notes: args.notes?.trim() || undefined,
      status,
      scheduledFor: status === "draft" ? args.scheduledFor : scheduledFor,
      timezone: args.timezone,
      calendarColor: args.calendarColor ?? colorForIndex(now % 8),
      createdAt: now,
      updatedAt: now,
    });

    await replaceMediaAssets(ctx, postId, mediaAssetIds);

    if (args.targets.length > 0) {
      await replaceTargets(ctx, {
        teamId: user.selectedTeamId,
        postId,
        status: targetStatusFromPost(status),
        scheduledFor: status === "draft" ? args.scheduledFor : scheduledFor,
        targets: args.targets,
        kind: args.kind,
        mediaAssets,
      });
    }

    if (status === "publishing" || status === "scheduled") {
      const publishJobId = await ctx.scheduler.runAt(
        scheduledFor!,
        internal.publishing.publishPost,
        {
          postId,
        },
      );
      await ctx.db.patch("posts", postId, { publishJobId });
    }

    return { postId };
  },
});

export const update = mutation({
  args: {
    postId: v.id("posts"),
    title: v.optional(v.string()),
    body: v.optional(v.string()),
    kind: v.optional(postKind),
    notes: v.optional(v.string()),
    timezone: v.optional(v.string()),
    scheduledFor: v.optional(v.number()),
    clearSchedule: v.optional(v.boolean()),
    status: v.optional(editablePostStatus),
    mediaAssetIds: v.optional(v.array(v.id("mediaAssets"))),
    targets: v.optional(v.array(targetInput)),
    calendarColor: v.optional(v.string()),
  },
  returns: v.object({ ok: v.literal(true) }),
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    const post = await ctx.db.get("posts", args.postId);
    if (!post || post.teamId !== user.selectedTeamId) {
      fail("NOT_FOUND", "Post not found");
    }
    if (
      post.status === "publishing" ||
      post.status === "published" ||
      post.status === "archived"
    ) {
      fail("CONFLICT", "This post can no longer be edited");
    }

    const kind = args.kind ?? post.kind;
    const mediaAssetIds =
      args.mediaAssetIds ?? (await loadMediaAssetIds(ctx, args.postId));
    const mediaAssets = await assertMediaOwnedByTeam(
      ctx,
      user.selectedTeamId,
      mediaAssetIds,
    );
    validateMediaForKind(kind, mediaAssets);
    const body = args.body ?? post.body;
    if (kind === "text" && !body.trim()) {
      fail("INVALID_INPUT", "Add text before saving");
    }

    const now = Date.now();
    const status = args.status ?? post.status;
    let scheduledFor = post.scheduledFor;
    if (status === "publishing") scheduledFor = now;
    else if (args.clearSchedule) scheduledFor = undefined;
    else if (args.scheduledFor !== undefined) scheduledFor = args.scheduledFor;

    if (status === "scheduled" && !scheduledFor) {
      fail("INVALID_INPUT", "Scheduled posts need a date and time");
    }

    if (
      status === "scheduled" &&
      scheduledFor != null &&
      scheduledFor < now - 60_000
    ) {
      fail("INVALID_INPUT", "Scheduled time must be in the future");
    }

    const storedTargets =
      args.targets === undefined
        ? await loadTargets(ctx, args.postId)
        : undefined;
    if (
      status !== "draft" &&
      (args.targets ?? storedTargets ?? []).length === 0
    ) {
      fail("INVALID_INPUT", "Select at least one account");
    }

    await ctx.db.patch("posts", args.postId, {
      title:
        args.title !== undefined ? args.title.trim() || undefined : post.title,
      body: args.body ?? post.body,
      kind,
      notes:
        args.notes !== undefined ? args.notes.trim() || undefined : post.notes,
      timezone: args.timezone ?? post.timezone,
      scheduledFor,
      status,
      calendarColor: args.calendarColor ?? post.calendarColor,
      updatedByUserId: user.id,
      updatedAt: now,
    });

    if (args.mediaAssetIds !== undefined) {
      await replaceMediaAssets(ctx, args.postId, mediaAssetIds);
    }

    const shouldReplaceTargets =
      args.targets !== undefined ||
      args.kind !== undefined ||
      args.mediaAssetIds !== undefined;

    if (shouldReplaceTargets) {
      const targets =
        args.targets ??
        storedTargets!.map((target) => ({
          connectedAccountId: target.connectedAccountId,
          bodyOverride: target.bodyOverride,
          firstComment: target.firstComment,
          referenceUrl: target.referenceUrl,
          platformSettings: target.platformSettings,
        }));

      await replaceTargets(ctx, {
        teamId: user.selectedTeamId,
        postId: args.postId,
        status: targetStatusFromPost(status),
        scheduledFor,
        targets,
        kind,
        mediaAssets,
      });
    } else if (
      args.scheduledFor !== undefined ||
      args.clearSchedule ||
      args.status
    ) {
      const targets = storedTargets!;
      await Promise.all(
        targets.map((target) =>
          ctx.db.patch("postTargets", target._id, {
            status: targetStatusFromPost(status),
            scheduledFor,
            updatedAt: now,
          }),
        ),
      );
    }

    if (status === "publishing" || status === "scheduled") {
      await schedulePublishJob(ctx, post, scheduledFor!);
    } else if (post.publishJobId) {
      await cancelPublishJob(ctx, post);
      await ctx.db.patch("posts", args.postId, { publishJobId: undefined });
    }

    return { ok: true as const };
  },
});

/** Reschedule from calendar drag/drop. */
export const reschedule = mutation({
  args: {
    postId: v.id("posts"),
    scheduledFor: v.number(),
  },
  returns: v.object({ ok: v.literal(true) }),
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    const post = await ctx.db.get("posts", args.postId);
    if (!post || post.teamId !== user.selectedTeamId) {
      fail("NOT_FOUND", "Post not found");
    }

    if (
      post.status === "publishing" ||
      post.status === "published" ||
      post.status === "archived"
    ) {
      fail("CONFLICT", "This post can no longer be rescheduled");
    }

    const now = Date.now();
    if (args.scheduledFor < now - 60_000) {
      fail("INVALID_INPUT", "Scheduled time must be in the future");
    }

    const status = "scheduled" as const;

    await ctx.db.patch("posts", args.postId, {
      scheduledFor: args.scheduledFor,
      status,
      updatedByUserId: user.id,
      updatedAt: now,
    });

    const targets = await loadTargets(ctx, args.postId);
    if (targets.length === 0) {
      fail("INVALID_INPUT", "Select at least one account before scheduling");
    }
    const targetUpdates = [];
    for (const target of targets) {
      if (target.status === "published") continue;
      // Moving the post must not re-send a delivery that may already be live.
      if (target.status === "failed" && !canRetryTarget(target)) continue;
      targetUpdates.push(
        ctx.db.patch("postTargets", target._id, {
          scheduledFor: args.scheduledFor,
          status: "scheduled",
          autoRetries: undefined,
          updatedAt: now,
        }),
      );
    }
    await Promise.all(targetUpdates);

    await schedulePublishJob(ctx, post, args.scheduledFor);

    return { ok: true as const };
  },
});

export const retryFailed = mutation({
  args: { postId: v.id("posts") },
  returns: v.object({ retried: v.number() }),
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    const post = await ctx.db.get("posts", args.postId);
    if (!post || post.teamId !== user.selectedTeamId) {
      fail("NOT_FOUND", "Post not found");
    }
    if (post.status === "publishing" || post.status === "archived") {
      fail("CONFLICT", "This post cannot be retried right now");
    }

    const now = Date.now();
    const targets = await loadTargets(ctx, args.postId);
    const failed = targets.filter(canRetryTarget);
    if (failed.length === 0) {
      fail("CONFLICT", "There are no failed deliveries that can be retried");
    }

    await Promise.all(
      failed.map((target) =>
        ctx.db.patch("postTargets", target._id, {
          status: "scheduled",
          failureCode: undefined,
          failureMessage: undefined,
          // Keep a checkpoint that already reached the provider so the retry
          // dedupes instead of publishing a duplicate.
          publishAttempt: target.publishAttempt?.platformPostId
            ? target.publishAttempt
            : undefined,
          resumeAt: undefined,
          autoRetries: undefined,
          scheduledFor: now,
          updatedAt: now,
        }),
      ),
    );
    await ctx.db.patch("posts", args.postId, {
      status: "scheduled",
      scheduledFor: now,
      updatedByUserId: user.id,
      updatedAt: now,
    });
    await schedulePublishJob(ctx, post, now);
    return { retried: failed.length };
  },
});

export const remove = mutation({
  args: { postId: v.id("posts") },
  returns: v.object({ ok: v.literal(true) }),
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    const post = await ctx.db.get("posts", args.postId);
    if (!post || post.teamId !== user.selectedTeamId) {
      fail("NOT_FOUND", "Post not found");
    }
    if (post.status === "publishing") {
      fail("CONFLICT", "A post being published cannot be deleted");
    }
    const targets = await loadTargets(ctx, args.postId);
    const metricSnapshots = await Promise.all(
      targets.map((target) =>
        ctx.db
          .query("postMetrics")
          .withIndex("by_target_time", (q) => q.eq("postTargetId", target._id))
          .first(),
      ),
    );
    if (metricSnapshots.some(Boolean)) {
      fail("CONFLICT", "Posts with analytics history cannot be deleted");
    }
    await Promise.all(
      targets.map((target) => ctx.db.delete("postTargets", target._id)),
    );
    const mediaLinks = await ctx.db
      .query("postMediaAssets")
      .withIndex("by_post_position", (q) => q.eq("postId", args.postId))
      .take(MAX_MEDIA_ASSETS_PER_POST + 1);
    await Promise.all(
      mediaLinks.map((link) => ctx.db.delete("postMediaAssets", link._id)),
    );
    await cancelPublishJob(ctx, post);
    await ctx.db.delete("posts", args.postId);
    return { ok: true as const };
  },
});

export const get = query({
  args: { postId: v.id("posts") },
  returns: v.union(enrichedPostValidator, v.null()),
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    const post = await ctx.db.get("posts", args.postId);
    if (!post || post.teamId !== user.selectedTeamId) return null;
    return enrichPost(ctx, post);
  },
});

export const list = query({
  args: {
    status: v.optional(postStatus),
    limit: v.optional(v.number()),
  },
  returns: v.array(listPostValidator),
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    const limit = Math.max(1, Math.min(args.limit ?? 50, 100));

    let posts: Doc<"posts">[];
    if (args.status) {
      posts = await ctx.db
        .query("posts")
        .withIndex("by_team_status", (q) =>
          q.eq("teamId", user.selectedTeamId).eq("status", args.status!),
        )
        .order("desc")
        .take(limit);
    } else {
      posts = await ctx.db
        .query("posts")
        .withIndex("by_team_updated", (q) =>
          q.eq("teamId", user.selectedTeamId),
        )
        .order("desc")
        .take(limit);
    }

    return await enrichListPosts(ctx, posts);
  },
});

/** Small, bounded payload for the composer's optional caption-history tool. */
export const recentCaptions = query({
  args: { limit: v.optional(v.number()) },
  returns: v.array(v.string()),
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    const limit = Math.max(1, Math.min(args.limit ?? 50, 100));
    const posts = await ctx.db
      .query("posts")
      .withIndex("by_team_updated", (q) => q.eq("teamId", user.selectedTeamId))
      .order("desc")
      .take(limit);

    return posts.flatMap((post) => {
      const body = post.body.trim();
      return body ? [body] : [];
    });
  },
});

/** One subscription for the account picker and optional source post. */
export const composerData = query({
  args: { sourcePostId: v.optional(v.id("posts")) },
  returns: v.object({
    accounts: v.array(publicAccountValidator),
    sourcePost: v.union(enrichedPostValidator, v.null()),
  }),
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    const [accounts, sourcePost] = await Promise.all([
      listAccountsForTeam(ctx, user.selectedTeamId),
      args.sourcePostId
        ? ctx.db.get("posts", args.sourcePostId)
        : Promise.resolve(null),
    ]);

    return {
      accounts,
      sourcePost:
        sourcePost?.teamId === user.selectedTeamId
          ? await enrichPost(ctx, sourcePost)
          : null,
    };
  },
});

/** Calendar range: posts with scheduledFor in [startMs, endMs]. */
export const listInRange = query({
  args: {
    startMs: v.number(),
    endMs: v.number(),
  },
  returns: v.object({
    posts: v.array(listPostValidator),
    truncated: v.boolean(),
  }),
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    if (args.endMs < args.startMs) return { posts: [], truncated: false };

    const visibleStatuses: Doc<"posts">["status"][] = [
      "scheduled",
      "publishing",
      "published",
      "failed",
    ];
    const postsByStatus = await Promise.all(
      visibleStatuses.map((status) =>
        ctx.db
          .query("posts")
          .withIndex("by_team_schedule", (q) =>
            q
              .eq("teamId", user.selectedTeamId)
              .eq("status", status)
              .gte("scheduledFor", args.startMs)
              .lte("scheduledFor", args.endMs),
          )
          .take(501),
      ),
    );

    const truncated =
      postsByStatus.reduce((count, rows) => count + rows.length, 0) > 500;

    const posts = postsByStatus
      .flat()
      .sort((a, b) => (a.scheduledFor ?? 0) - (b.scheduledFor ?? 0))
      .slice(0, 500);

    return { posts: await enrichListPosts(ctx, posts), truncated };
  },
});

/** Overview KPIs for scheduled publishing activity in a selected date range. */
export const overviewMetrics = query({
  args: {
    startMs: v.number(),
    endMs: v.number(),
  },
  returns: v.object({
    scheduledPosts: v.number(),
    previousScheduledPosts: v.number(),
    publishedPosts: v.number(),
    previousPublishedPosts: v.number(),
    publishingSuccessRate: v.number(),
    previousPublishingSuccessRate: v.number(),
    engagement: v.number(),
    previousEngagement: v.number(),
    activeChannels: v.number(),
    truncated: v.boolean(),
  }),
  handler: async (ctx, args) => {
    const user = await requireUser(ctx);
    if (args.endMs < args.startMs) {
      fail("INVALID_INPUT", "End date must be after start date");
    }

    const durationMs = args.endMs - args.startMs + 1;
    const previousEndMs = args.startMs - 1;
    const previousStartMs = previousEndMs - durationMs + 1;
    const teamId = user.selectedTeamId;

    const [posts, targetRows, metricSnapshots, activeAccounts] =
      await Promise.all([
        ctx.db
          .query("posts")
          .withIndex("by_team_scheduledFor", (q) =>
            q
              .eq("teamId", teamId)
              .gte("scheduledFor", previousStartMs)
              .lte("scheduledFor", args.endMs),
          )
          .take(2_001),
        Promise.all(
          OVERVIEW_TARGET_STATUSES.map((status) =>
            ctx.db
              .query("postTargets")
              .withIndex("by_team_status_scheduledFor", (q) =>
                q
                  .eq("teamId", teamId)
                  .eq("status", status)
                  .gte("scheduledFor", previousStartMs)
                  .lte("scheduledFor", args.endMs),
              )
              .take(5_001),
          ),
        ),
        ctx.db
          .query("postMetrics")
          .withIndex("by_team_time", (q) =>
            q
              .eq("teamId", teamId)
              .gte("capturedAt", previousStartMs)
              .lte("capturedAt", args.endMs),
          )
          .take(5_001),
        ctx.db
          .query("connectedAccounts")
          .withIndex("by_team_status", (q) =>
            q.eq("teamId", teamId).eq("status", "active"),
          )
          .take(251),
      ]);

    const targets = targetRows.flat();
    const inCurrentRange = (timestamp: number | undefined) =>
      timestamp != null && timestamp >= args.startMs && timestamp <= args.endMs;
    const inPreviousRange = (timestamp: number | undefined) =>
      timestamp != null &&
      timestamp >= previousStartMs &&
      timestamp <= previousEndMs;

    const summarizePosts = (isInRange: typeof inCurrentRange) => {
      let scheduled = 0;
      let published = 0;
      for (const post of posts) {
        if (!isInRange(post.scheduledFor)) continue;
        if (post.status === "scheduled" || post.status === "publishing") {
          scheduled += 1;
        }
        if (post.status === "published") published += 1;
      }
      return { scheduled, published };
    };

    const summarizeTargets = (isInRange: typeof inCurrentRange) => {
      let published = 0;
      let failed = 0;
      for (const target of targets) {
        if (!isInRange(target.scheduledFor)) continue;
        if (target.status === "published") published += 1;
        if (target.status === "failed") failed += 1;
      }
      const completed = published + failed;
      return {
        successRate: completed === 0 ? 0 : (published / completed) * 100,
      };
    };

    const summarizeEngagement = (isInRange: typeof inCurrentRange) => {
      const latestByTarget = new Map<
        Id<"postTargets">,
        (typeof metricSnapshots)[number]
      >();
      for (const snapshot of metricSnapshots) {
        if (!isInRange(snapshot.capturedAt)) continue;
        const previous = latestByTarget.get(snapshot.postTargetId);
        if (!previous || previous.capturedAt < snapshot.capturedAt) {
          latestByTarget.set(snapshot.postTargetId, snapshot);
        }
      }
      return [...latestByTarget.values()].reduce(
        (total, snapshot) =>
          total +
          (snapshot.likes ?? 0) +
          (snapshot.comments ?? 0) +
          (snapshot.shares ?? 0) +
          (snapshot.saves ?? 0),
        0,
      );
    };

    const truncated =
      posts.length > 2_000 ||
      targetRows.some((rows) => rows.length > 5_000) ||
      metricSnapshots.length > 5_000 ||
      activeAccounts.length > 250;

    const currentPosts = summarizePosts(inCurrentRange);
    const previousPosts = summarizePosts(inPreviousRange);
    const currentTargets = summarizeTargets(inCurrentRange);
    const previousTargets = summarizeTargets(inPreviousRange);

    return {
      scheduledPosts: currentPosts.scheduled,
      previousScheduledPosts: previousPosts.scheduled,
      publishedPosts: currentPosts.published,
      previousPublishedPosts: previousPosts.published,
      publishingSuccessRate: currentTargets.successRate,
      previousPublishingSuccessRate: previousTargets.successRate,
      engagement: summarizeEngagement(inCurrentRange),
      previousEngagement: summarizeEngagement(inPreviousRange),
      activeChannels: new Set(activeAccounts.map((account) => account.platform))
        .size,
      truncated,
    };
  },
});
