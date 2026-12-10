import type { Doc } from "../_generated/dataModel";

export type PublishAttempt = NonNullable<Doc<"postTargets">["publishAttempt"]>;

export type PublishInput = {
  post: Doc<"posts">;
  target: Doc<"postTargets">;
  account: Doc<"connectedAccounts">;
  media: Doc<"mediaAssets">[];
  accessToken: string;
  existingAttempt?: PublishAttempt;
  saveAttempt?: (attempt: PublishAttempt) => Promise<void>;
  /** Use for the request that can make the post visible on the platform. */
  commitFetch?: typeof fetch;
};

export type PublishedPost = { platformPostId: string; permalink?: string };

export function effectiveCaption(body: string, override?: string) {
  return override?.trim() || body.trim();
}

export function tiktokPrivacyLevel(visibility?: string) {
  if (visibility === "followers" || visibility === "private")
    return "SELF_ONLY";
  return "PUBLIC_TO_EVERYONE";
}

/** TikTok disables an interaction only when the composer explicitly turns it off. */
export function tiktokInteractionDisabled(enabled?: boolean) {
  return enabled === false;
}

const TIKTOK_MAX_SINGLE_CHUNK = 64 * 1024 * 1024;
const TIKTOK_CHUNK_SIZE = 10 * 1024 * 1024;

export function tiktokChunkPlan(videoSize: number) {
  if (videoSize <= TIKTOK_MAX_SINGLE_CHUNK) {
    return { chunkSize: videoSize, totalChunkCount: 1 };
  }
  return {
    chunkSize: TIKTOK_CHUNK_SIZE,
    totalChunkCount: Math.ceil(videoSize / TIKTOK_CHUNK_SIZE),
  };
}

export function youtubePrivacy(visibility?: string) {
  if (visibility === "private") return "private";
  if (visibility === "unlisted") return "unlisted";
  return "public";
}

/** LinkedIn only supports PUBLIC and CONNECTIONS for member/org posts. */
export function linkedinVisibility(visibility?: string) {
  if (visibility === "followers" || visibility === "private") {
    return "CONNECTIONS";
  }
  return "PUBLIC";
}

export function tweetIdFromUrl(url: string | undefined) {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    return parsed.pathname.match(/\/status\/(\d+)/)?.[1];
  } catch {
    return undefined;
  }
}

export function linkedinAuthorUrn(
  providerAccountId: string,
  metadata?: Record<string, unknown>,
) {
  const candidate = metadata?.authorUrn ?? metadata?.author ?? metadata?.urn;
  if (typeof candidate === "string" && candidate.startsWith("urn:li:")) {
    return candidate;
  }
  const orgId = metadata?.organizationId ?? metadata?.organizationUrn;
  if (typeof orgId === "string" && orgId) {
    return orgId.startsWith("urn:li:") ? orgId : `urn:li:organization:${orgId}`;
  }
  return `urn:li:person:${providerAccountId}`;
}

export function interpretTikTokStatus(status?: string) {
  if (status === "PUBLISH_COMPLETE") return "complete" as const;
  if (status === "SEND_TO_USER_INBOX") return "inbox" as const;
  if (status === "FAILED") return "failed" as const;
  return "pending" as const;
}

export function publishedFromAttempt(
  attempt?: PublishAttempt | Partial<PublishedPost>,
) {
  if (typeof attempt?.platformPostId !== "string" || !attempt.platformPostId) {
    return null;
  }
  return {
    platformPostId: attempt.platformPostId,
    permalink:
      typeof attempt.permalink === "string" ? attempt.permalink : undefined,
  };
}

export class ResumablePublishError extends Error {
  readonly resumable = true;
  constructor(message: string) {
    super(message);
    this.name = "ResumablePublishError";
  }
}

export function isResumablePublishError(error: unknown) {
  return (
    error instanceof ResumablePublishError ||
    (error instanceof Error && "resumable" in error && error.resumable === true)
  );
}

export const OUTCOME_UNKNOWN_MESSAGE =
  "The platform did not confirm this post, so it may already be live. Check the account before posting it again.";

/** An Error that keeps the HTTP status, so a temporary failure can be retried. */
export function httpError(message: string, status: number) {
  return Object.assign(new Error(message), { status });
}

/** Network failures, timeouts, 408, 429 and 5xx may succeed if tried later. */
export function isTransientPublishError(error: unknown) {
  if (!(error instanceof Error)) return false;
  const status = (error as { status?: unknown }).status;
  if (typeof status === "number")
    return status === 408 || status === 429 || status >= 500;
  // fetch itself failed (DNS, dropped connection) or its timeout fired.
  return (
    (error instanceof TypeError && error.message === "fetch failed") ||
    error.name === "TimeoutError"
  );
}

/** Only a missing object means re-upload; other storage failures keep their status so temporary ones retry. */
export function mediaLookupError(filename: string, error: unknown) {
  const { name, $metadata } = (error ?? {}) as {
    name?: string;
    $metadata?: { httpStatusCode?: number };
  };
  const status = $metadata?.httpStatusCode;
  if (status === 404 || name === "NotFound" || name === "NoSuchKey") {
    return new Error(
      `Media file ${filename} is missing from storage. Re-upload it and try again.`,
    );
  }
  return httpError(
    `Media storage could not check ${filename}${status ? ` (HTTP ${status})` : ""}.`,
    // No HTTP status means the request itself failed, which is worth retrying.
    status ?? 503,
  );
}

/** Checkpoints a resumed publish can use to ask the platform what happened. */
const VERIFIABLE_ATTEMPTS = new Set<PublishAttempt["kind"]>([
  "instagram",
  "threads",
  "tiktok",
  "youtube",
  "facebook_reel_video",
]);

export function canVerifyOutcome(attempt?: PublishAttempt) {
  return (
    attempt != null &&
    (Boolean(attempt.platformPostId) || VERIFIABLE_ATTEMPTS.has(attempt.kind))
  );
}

/**
 * not_sent: the request that can make the post visible has not gone out.
 * sent: it went out with no clear answer (network error, timeout, 5xx).
 * accepted: the platform answered 2xx. rejected: it refused the request.
 * recorded: a checkpoint was saved after it, so its result is known.
 */
export type CommitState =
  | "not_sent"
  | "sent"
  | "accepted"
  | "rejected"
  | "recorded";

/**
 * Wraps the request that can make a post visible. `markSent` must persist that
 * it is going out first, so a crash before the reply is saved is detectable.
 */
export function commitTracker(
  markSent: () => Promise<void>,
  send: typeof fetch = fetch,
) {
  let state: CommitState = "not_sent";
  let marked: Promise<void> | undefined;
  const commitFetch = (async (input, init) => {
    await (marked ??= markSent());
    state = "sent";
    const res = await send(input, init);
    if (res.ok) state = "accepted";
    // Any 4xx except a timeout means the platform refused the request.
    else if (res.status >= 400 && res.status < 500 && res.status !== 408)
      state = "rejected";
    return res;
  }) as typeof fetch;
  return {
    commitFetch,
    state: () => state,
    checkpointSaved: () => {
      if (state === "sent" || state === "accepted") state = "recorded";
    },
  };
}

/**
 * What a failed publish attempt means. Once the platform may have published
 * the post, sending it again could post twice: resume only when the saved
 * checkpoint lets the platform be asked what happened.
 */
export function failureOutcome(
  error: unknown,
  commit: CommitState,
  attempt?: PublishAttempt,
) {
  const verifiable = canVerifyOutcome(attempt);
  if (commit === "sent" && verifiable) return "resume" as const;
  if ((commit === "sent" || commit === "accepted") && !verifiable)
    return "unknown" as const;
  return isResumablePublishError(error)
    ? ("resume" as const)
    : ("failed" as const);
}

const REQUIRED_PUBLISH_SCOPES: Record<string, string[]> = {
  x: ["tweet.write", "media.write"],
  tiktok: ["video.publish"],
  threads: ["threads_content_publish"],
  facebook: ["pages_manage_posts"],
  instagram: ["instagram_content_publish"],
  linkedin: ["w_member_social"],
  youtube: ["https://www.googleapis.com/auth/youtube.upload"],
};

export function missingPublishScopes(platform: string, scopes: string[]) {
  const required = REQUIRED_PUBLISH_SCOPES[platform] ?? [];
  if (scopes.length === 0) {
    return platform === "x" || platform === "tiktok" || platform === "threads"
      ? required
      : [];
  }
  return required.filter((scope) => !scopes.includes(scope));
}
