import assert from "node:assert/strict";
import test from "node:test";
import { loadModule } from "./test-utils/load-module.ts";
import {
  commitTracker,
  effectiveCaption,
  failureOutcome,
  httpError,
  isTransientPublishError,
  mediaLookupError,
  interpretTikTokStatus,
  isResumablePublishError,
  missingPublishScopes,
  publishedFromAttempt,
  ResumablePublishError,
  linkedinAuthorUrn,
  linkedinVisibility,
  tiktokChunkPlan,
  tiktokInteractionDisabled,
  tiktokPrivacyLevel,
  tweetIdFromUrl,
  youtubePrivacy,
} from "./convex/publishing/helpers.ts";

const x = await loadModule("../convex/publishing/x.ts");

test("effectiveCaption prefers the override", () => {
  assert.equal(effectiveCaption("  hello  ", "  override  "), "override");
  assert.equal(effectiveCaption("hello", "   "), "hello");
});

test("tiktok privacy and chunking match Content Posting API rules", () => {
  assert.equal(tiktokPrivacyLevel("public"), "PUBLIC_TO_EVERYONE");
  assert.equal(tiktokPrivacyLevel("followers"), "SELF_ONLY");
  assert.deepEqual(tiktokChunkPlan(10 * 1024 * 1024), {
    chunkSize: 10 * 1024 * 1024,
    totalChunkCount: 1,
  });
  assert.deepEqual(tiktokChunkPlan(80 * 1024 * 1024), {
    chunkSize: 10 * 1024 * 1024,
    totalChunkCount: 8,
  });
  assert.equal(tiktokInteractionDisabled(undefined), false);
  assert.equal(tiktokInteractionDisabled(true), false);
  assert.equal(tiktokInteractionDisabled(false), true);
});

test("tiktok chunking rounds up for non-10MB multiples", () => {
  const MB = 1024 * 1024;
  // Single chunk at and below the 64MB threshold.
  assert.deepEqual(tiktokChunkPlan(64 * MB), {
    chunkSize: 64 * MB,
    totalChunkCount: 1,
  });
  // Just above the threshold: chunked, and the remainder gets its own chunk.
  assert.deepEqual(tiktokChunkPlan(64 * MB + 1), {
    chunkSize: 10 * MB,
    totalChunkCount: 7,
  });
  assert.deepEqual(tiktokChunkPlan(81 * MB), {
    chunkSize: 10 * MB,
    totalChunkCount: 9,
  });
  // Exact multiples keep their count.
  assert.deepEqual(tiktokChunkPlan(70 * MB), {
    chunkSize: 10 * MB,
    totalChunkCount: 7,
  });
  assert.deepEqual(tiktokChunkPlan(70 * MB + 1), {
    chunkSize: 10 * MB,
    totalChunkCount: 8,
  });
});

test("linkedin visibility maps composer visibility", () => {
  assert.equal(linkedinVisibility("public"), "PUBLIC");
  assert.equal(linkedinVisibility("unlisted"), "PUBLIC");
  assert.equal(linkedinVisibility("followers"), "CONNECTIONS");
  assert.equal(linkedinVisibility("private"), "CONNECTIONS");
  assert.equal(linkedinVisibility(undefined), "PUBLIC");
});

test("youtube privacy maps composer visibility", () => {
  assert.equal(youtubePrivacy("private"), "private");
  assert.equal(youtubePrivacy("unlisted"), "unlisted");
  assert.equal(youtubePrivacy("public"), "public");
});

test("tweet ids parse from x and twitter urls", () => {
  assert.equal(
    tweetIdFromUrl("https://x.com/multifeed/status/1234567890"),
    "1234567890",
  );
  assert.equal(
    tweetIdFromUrl("https://mobile.twitter.com/multifeed/status/99?s=20"),
    "99",
  );
  assert.equal(tweetIdFromUrl("not-a-url"), undefined);
});

test("linkedin author urns stay personal unless org metadata exists", () => {
  assert.equal(linkedinAuthorUrn("abc"), "urn:li:person:abc");
  assert.equal(
    linkedinAuthorUrn("abc", { organizationId: "123" }),
    "urn:li:organization:123",
  );
  assert.equal(
    linkedinAuthorUrn("abc", { authorUrn: "urn:li:person:xyz" }),
    "urn:li:person:xyz",
  );
});

test("tiktok status interpretation never treats inbox as published", () => {
  assert.equal(interpretTikTokStatus("PUBLISH_COMPLETE"), "complete");
  assert.equal(interpretTikTokStatus("SEND_TO_USER_INBOX"), "inbox");
  assert.equal(interpretTikTokStatus("PROCESSING_UPLOAD"), "pending");
});

test("publishedFromAttempt only resumes a real network create", () => {
  assert.equal(publishedFromAttempt(undefined), null);
  assert.equal(publishedFromAttempt({ kind: "x", mediaIds: ["1"] }), null);
  assert.deepEqual(
    publishedFromAttempt({
      platformPostId: "123",
      permalink: "https://x.com/i/web/status/123",
    }),
    {
      platformPostId: "123",
      permalink: "https://x.com/i/web/status/123",
    },
  );
});

test("resumable publish errors stay in progress instead of failed", () => {
  assert.equal(
    isResumablePublishError(new ResumablePublishError("still processing")),
    true,
  );
  assert.equal(isResumablePublishError(new Error("publish failed")), false);
});

test("old X and TikTok tokens are treated as missing publish scopes", () => {
  assert.deepEqual(missingPublishScopes("x", ["tweet.write"]), ["media.write"]);
  assert.deepEqual(missingPublishScopes("tiktok", ["video.upload"]), [
    "video.publish",
  ]);
  assert.deepEqual(missingPublishScopes("x", []), [
    "tweet.write",
    "media.write",
  ]);
  assert.deepEqual(missingPublishScopes("facebook", []), []);
});

test("a tweet whose reply is lost is reported unconfirmed, not sent again", async () => {
  // X creates the tweet, but the reply never arrives.
  const events: string[] = [];
  const commit = commitTracker(
    async () => void events.push("marked"),
    async () => {
      events.push("sent");
      throw new DOMException("The operation timed out", "TimeoutError");
    },
  );
  const error = await x
    .publishToX({
      post: { body: "hello" },
      target: {},
      account: { username: "acme" },
      media: [],
      accessToken: "token",
      commitFetch: commit.commitFetch,
    })
    .catch((caught: unknown) => caught);
  assert.deepEqual(events, ["marked", "sent"]);
  assert.equal(failureOutcome(error, commit.state()), "unknown");
});

test("commit tracker separates refusals from unanswered requests", async () => {
  for (const [status, expected] of [
    [201, "accepted"],
    [400, "rejected"],
    [429, "rejected"],
    [408, "sent"],
    [503, "sent"],
  ] as const) {
    const commit = commitTracker(
      async () => {},
      async () => new Response(null, { status }),
    );
    await commit.commitFetch("https://example.test");
    assert.equal(commit.state(), expected, `HTTP ${status}`);
  }
  const saved = commitTracker(
    async () => {},
    async () => new Response("{}"),
  );
  saved.checkpointSaved();
  assert.equal(saved.state(), "not_sent");
  await saved.commitFetch("https://example.test");
  saved.checkpointSaved();
  assert.equal(saved.state(), "recorded");
  const blocked = commitTracker(
    async () => {
      throw new Error("no longer publishing");
    },
    async () => {
      throw new Error("must not send");
    },
  );
  await assert.rejects(
    blocked.commitFetch("https://example.test"),
    /no longer publishing/,
  );
  assert.equal(blocked.state(), "not_sent");
});

test("failure outcome resumes only when the platform can be asked", () => {
  const error = new Error("boom");
  const instagram = { kind: "instagram", creationId: "container-1" } as const;
  const xMedia = { kind: "x" as const, mediaIds: ["media-1"] };
  assert.equal(failureOutcome(error, "sent", instagram), "resume");
  assert.equal(failureOutcome(error, "sent", xMedia), "unknown");
  assert.equal(failureOutcome(error, "accepted"), "unknown");
  // After accepting, a verifiable platform's own verdict stands.
  assert.equal(failureOutcome(error, "accepted", instagram), "failed");
  assert.equal(failureOutcome(error, "rejected", xMedia), "failed");
  assert.equal(failureOutcome(error, "not_sent"), "failed");
  assert.equal(
    failureOutcome(new ResumablePublishError("processing"), "not_sent"),
    "resume",
  );
});

test("only temporary failures are retried automatically", async () => {
  for (const status of [408, 429, 500, 503]) {
    assert.equal(isTransientPublishError(httpError("boom", status)), true);
  }
  for (const status of [200, 400, 401, 403, 404]) {
    assert.equal(isTransientPublishError(httpError("boom", status)), false);
  }
  assert.equal(isTransientPublishError(new TypeError("fetch failed")), true);
  assert.equal(
    isTransientPublishError(new DOMException("timed out", "TimeoutError")),
    true,
  );
  assert.equal(
    isTransientPublishError(new TypeError("Cannot read properties")),
    false,
  );
  assert.equal(isTransientPublishError(new Error("Video required")), false);

  // Meta reports rate limits with a 4xx and an error code.
  const meta = await loadModule("../convex/publishing/meta.ts");
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({ error: { code: 4, message: "Request limit reached" } }),
      { status: 400 },
    )) as typeof fetch;
  try {
    const error = await meta
      .publishToFacebook({
        post: { body: "hello", kind: "text" },
        target: {},
        account: { providerAccountId: "page-1" },
        media: [],
        accessToken: "token",
      })
      .catch((caught: unknown) => caught);
    assert.equal(isTransientPublishError(error), true);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("only a missing media object asks for a re-upload; other storage failures can retry", () => {
  const notFound = Object.assign(new Error("NotFound"), {
    name: "NotFound",
    $metadata: { httpStatusCode: 404 },
  });
  const missing = mediaLookupError("a.jpg", notFound);
  assert.match(missing.message, /missing from storage/);
  assert.equal(isTransientPublishError(missing), false);

  const unavailable = Object.assign(new Error("Service Unavailable"), {
    $metadata: { httpStatusCode: 503 },
  });
  assert.equal(
    isTransientPublishError(mediaLookupError("a.jpg", unavailable)),
    true,
  );
  assert.equal(
    isTransientPublishError(
      mediaLookupError("a.jpg", new Error("socket hang up")),
    ),
    true,
  );

  const forbidden = mediaLookupError(
    "a.jpg",
    Object.assign(new Error("Forbidden"), {
      $metadata: { httpStatusCode: 403 },
    }),
  );
  assert.doesNotMatch(forbidden.message, /missing/);
  assert.equal(isTransientPublishError(forbidden), false);
});
