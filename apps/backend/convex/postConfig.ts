import type { Doc } from "./_generated/dataModel";

export const MAX_TARGETS_PER_POST = 100;
export const MAX_MEDIA_ASSETS_PER_POST = 10;
/** X publishes at most four images in a post and drops the rest. */
export const MAX_X_IMAGES = 4;

/**
 * A failed target can be retried unless the platform may already have
 * published it ("outcome_unknown"): retrying that could post twice.
 */
export function canRetryTarget(target: {
  status: string;
  failureCode?: string;
}) {
  return target.status === "failed" && target.failureCode !== "outcome_unknown";
}

export const POST_KIND_PLATFORMS = {
  text: ["facebook", "linkedin", "threads", "x"],
  image: ["facebook", "instagram", "linkedin", "threads", "x", "tiktok"],
  video: [
    "facebook",
    "instagram",
    "threads",
    "tiktok",
    "youtube",
    "linkedin",
    "x",
  ],
  story: ["facebook", "instagram"],
} as const satisfies Record<
  Doc<"posts">["kind"],
  readonly Doc<"connectedAccounts">["platform"][]
>;
