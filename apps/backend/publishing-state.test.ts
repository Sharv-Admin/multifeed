import assert from "node:assert/strict";
import test from "node:test";
import { loadModule } from "./test-utils/load-module.ts";
import { testDatabase } from "./test-utils/database.ts";

const publishing = await loadModule("../convex/publishing.ts");
const posts = await loadModule("../convex/posts.ts");
const post = {
  _id: "post-1",
  teamId: "team-1",
  status: "scheduled",
  scheduledFor: 1,
  createdAt: 1,
  updatedAt: 1,
};
const target = {
  _id: "target-1",
  postId: "post-1",
  teamId: "team-1",
  platform: "x",
  connectedAccountId: "account-1",
  status: "skipped",
  attempts: 1,
  createdAt: 1,
  updatedAt: 1,
  failureCode: "account_disconnected",
};

test("all-skipped post fails without scheduling provider jobs or changing targets", async () => {
  const fixture = testDatabase({ posts: [post], postTargets: [target] });
  await publishing.publishPost._handler(fixture.ctx, { postId: "post-1" });
  assert.equal(fixture.tables.posts![0]!.status, "failed");
  assert.deepEqual(fixture.jobs, []);
  assert.deepEqual(fixture.tables.postTargets, [target]);
});

for (const [statuses, expected] of [
  [[], "failed"],
  [["failed"], "failed"],
  [["published", "skipped"], "published"],
  [["published", "failed"], "published"],
  [["published", "scheduled"], "publishing"],
  [["publishing", "skipped"], "publishing"],
  [["draft", "failed"], "publishing"],
] as const) {
  test(`reconciliation of ${statuses.join("+") || "zero targets"} returns ${expected}`, async () => {
    const fixture = testDatabase({
      posts: [{ ...post, status: "publishing" }],
      postTargets: statuses.map((status, i) => ({
        ...target,
        _id: `target-${i}`,
        status,
      })),
    });
    await publishing.reconcilePostStatus._handler(fixture.ctx, {
      postId: "post-1",
    });
    assert.equal(fixture.tables.posts![0]!.status, expected);
    assert.deepEqual(fixture.jobs, []);
  });
}

test("duplicate claim stays busy and does not increment attempts twice", async () => {
  const fixture = testDatabase({
    posts: [{ ...post, status: "publishing" }],
    postTargets: [{ ...target, status: "scheduled", attempts: 0 }],
  });
  assert.equal(
    await publishing.claimTargetForPublish._handler(fixture.ctx, {
      targetId: "target-1",
    }),
    "claimed",
  );
  assert.equal(
    await publishing.claimTargetForPublish._handler(fixture.ctx, {
      targetId: "target-1",
    }),
    "busy",
  );
  assert.equal(fixture.tables.postTargets![0]!.attempts, 1);
});

test("known provider checkpoint resumes while unknown stale outcome fails safely", async () => {
  const checkpoint = { platformPostId: "provider-post-1" };
  const known = testDatabase({
    posts: [{ ...post, status: "publishing" }],
    postTargets: [
      { ...target, status: "publishing", publishAttempt: checkpoint },
    ],
  });
  assert.equal(
    await publishing.claimTargetForPublish._handler(known.ctx, {
      targetId: "target-1",
    }),
    "resume",
  );
  assert.deepEqual(known.tables.postTargets![0]!.publishAttempt, checkpoint);
  const unknown = testDatabase({
    posts: [{ ...post, status: "publishing" }],
    postTargets: [{ ...target, status: "publishing" }],
  });
  assert.equal(
    await publishing.claimTargetForPublish._handler(unknown.ctx, {
      targetId: "target-1",
    }),
    "done",
  );
  assert.equal(unknown.tables.postTargets![0]!.status, "failed");
  assert.equal(unknown.tables.postTargets![0]!.failureCode, "stale_publish");
  assert.deepEqual(unknown.jobs, []);
});

test("a sent publish with no saved result is not sent again", async () => {
  const sent = {
    ...target,
    status: "publishing",
    publishCommitStartedAt: 1,
  };
  const unverifiable = testDatabase({
    posts: [{ ...post, status: "publishing" }],
    postTargets: [
      { ...sent, publishAttempt: { kind: "x", mediaIds: ["media-1"] } },
    ],
  });
  assert.equal(
    await publishing.claimTargetForPublish._handler(unverifiable.ctx, {
      targetId: "target-1",
    }),
    "done",
  );
  assert.equal(unverifiable.tables.postTargets![0]!.status, "failed");
  assert.equal(
    unverifiable.tables.postTargets![0]!.failureCode,
    "outcome_unknown",
  );
  // A container id lets the resume ask Instagram whether it went live.
  const verifiable = testDatabase({
    posts: [{ ...post, status: "publishing" }],
    postTargets: [
      {
        ...sent,
        platform: "instagram",
        publishAttempt: { kind: "instagram", creationId: "container-1" },
      },
    ],
  });
  assert.equal(
    await publishing.claimTargetForPublish._handler(verifiable.ctx, {
      targetId: "target-1",
    }),
    "resume",
  );
});

test("a sent publish that keeps stalling ends unconfirmed", async () => {
  const fixture = testDatabase({
    posts: [{ ...post, status: "publishing" }],
    postTargets: [
      {
        ...target,
        platform: "facebook",
        status: "publishing",
        attempts: 40,
        publishCommitStartedAt: 1,
        publishAttempt: {
          kind: "facebook_reel_video",
          videoId: "video-1",
          uploadUrl: "https://upload.test",
          finishRequested: true,
        },
      },
    ],
  });
  assert.equal(
    await publishing.markTargetResumable._handler(fixture.ctx, {
      targetId: "target-1",
      resumeAt: 2,
    }),
    false,
  );
  assert.equal(fixture.tables.postTargets![0]!.failureCode, "outcome_unknown");
});

test("a temporary failure is retried a few times, never early", async () => {
  const fixture = testDatabase({
    posts: [{ ...post, status: "publishing" }],
    postTargets: [{ ...target, status: "publishing", attempts: 1 }],
  });
  const targetRow = () => fixture.tables.postTargets![0]!;
  const retry = () =>
    publishing.scheduleTargetRetry._handler(fixture.ctx, {
      targetId: "target-1",
      failureMessage: "X post failed: 503",
    });
  for (const delay of [60_000, 300_000, 900_000]) {
    assert.equal(await retry(), true);
    assert.equal(targetRow().status, "scheduled");
    assert.ok(targetRow().resumeAt > Date.now());
    assert.equal(fixture.jobs.at(-1)!.delay, delay);
    // Neither the sweep nor a stray job may start it before its time.
    const jobs = fixture.jobs.length;
    await publishing.publishPost._handler(fixture.ctx, { postId: "post-1" });
    assert.equal(fixture.jobs.length, jobs);
    assert.equal(
      await publishing.claimTargetForPublish._handler(fixture.ctx, {
        targetId: "target-1",
      }),
      "busy",
    );
    targetRow().resumeAt = Date.now() - 1;
    assert.equal(
      await publishing.claimTargetForPublish._handler(fixture.ctx, {
        targetId: "target-1",
      }),
      "claimed",
    );
  }
  assert.equal(await retry(), false);
  assert.equal(targetRow().status, "publishing");
});

test("old draft jobs and future schedules never fan out", async () => {
  for (const candidate of [
    { ...post, status: "draft" },
    { ...post, scheduledFor: Date.now() + 3600000 },
  ]) {
    const fixture = testDatabase({
      posts: [candidate],
      postTargets: [{ ...target, status: "scheduled" }],
    });
    await publishing.publishPost._handler(fixture.ctx, { postId: "post-1" });
    assert.equal(fixture.tables.posts![0]!.status, candidate.status);
    assert.deepEqual(fixture.jobs, []);
  }
});

test("X never receives more images than it can post", async () => {
  // X takes four images; a fifth would be dropped without telling anyone.
  const prior = process.env.NEXT_PUBLIC_HEXCLAVE_PROJECT_ID;
  process.env.NEXT_PUBLIC_HEXCLAVE_PROJECT_ID = "qa-project";
  try {
    const images = Array.from({ length: 5 }, (_, i) => ({
      _id: `image-${i}`,
      teamId: "team-1",
      kind: "image",
      mimeType: "image/png",
      status: "ready",
      publicUrl: `https://media.test/${i}.png`,
    }));
    const fixture = testDatabase({
      connectedAccounts: [
        {
          _id: "account-1",
          teamId: "team-1",
          platform: "x",
          username: "acme",
          status: "active",
          scopes: ["tweet.write", "media.write"],
          capabilities: ["text", "image", "carousel", "video"],
        },
      ],
      mediaAssets: images,
    });
    const ctx = {
      ...fixture.ctx,
      auth: {
        getUserIdentity: async () => ({
          subject: "user-1",
          tokenIdentifier: "qa-token",
          role: "authenticated",
          project_id: "qa-project",
          selected_team_id: "team-1",
          is_anonymous: false,
          is_restricted: false,
        }),
      },
    };
    const draft = (count: number) =>
      posts.create._handler(ctx, {
        body: "hello",
        kind: "image",
        timezone: "UTC",
        status: "draft",
        mediaAssetIds: images.slice(0, count).map((image) => image._id),
        targets: [{ connectedAccountId: "account-1" }],
      });
    await assert.rejects(draft(5), /does not support/);
    await draft(4);

    // Posts saved before this check must fail clearly, not post four images.
    const x = await loadModule("../convex/publishing/x.ts");
    const realFetch = globalThis.fetch;
    let requests = 0;
    globalThis.fetch = (async () => {
      requests += 1;
      throw new Error("must not upload");
    }) as typeof fetch;
    try {
      await assert.rejects(
        x.publishToX({
          post: { body: "hello" },
          target: {},
          account: { username: "acme" },
          media: images,
          accessToken: "token",
        }),
        /up to 4 images/,
      );
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.equal(requests, 0);
  } finally {
    if (prior === undefined) delete process.env.NEXT_PUBLIC_HEXCLAVE_PROJECT_ID;
    else process.env.NEXT_PUBLIC_HEXCLAVE_PROJECT_ID = prior;
  }
});

test("retry and reschedule leave a delivery that may be live alone", async () => {
  const prior = process.env.NEXT_PUBLIC_HEXCLAVE_PROJECT_ID;
  process.env.NEXT_PUBLIC_HEXCLAVE_PROJECT_ID = "qa-project";
  try {
    const checkpoint = { platformPostId: "provider-post-1" };
    const fixture = testDatabase({
      posts: [{ ...post, status: "failed" }],
      postTargets: [
        { ...target, status: "failed", publishAttempt: checkpoint },
        { ...target, _id: "already-published", status: "published" },
        { ...target, _id: "skipped-target", status: "skipped" },
        {
          ...target,
          _id: "maybe-live",
          status: "failed",
          failureCode: "outcome_unknown",
        },
      ],
    });
    const ctx = {
      ...fixture.ctx,
      auth: {
        getUserIdentity: async () => ({
          subject: "user-1",
          tokenIdentifier: "qa-token",
          role: "authenticated",
          project_id: "qa-project",
          selected_team_id: "team-1",
          is_anonymous: false,
          is_restricted: false,
        }),
      },
    };
    assert.deepEqual(
      await posts.retryFailed._handler(ctx, { postId: "post-1" }),
      { retried: 1 },
    );
    assert.deepEqual(
      fixture.tables.postTargets!.map((row) => row.status),
      ["scheduled", "published", "skipped", "failed"],
    );
    assert.deepEqual(
      fixture.tables.postTargets![0]!.publishAttempt,
      checkpoint,
    );
    assert.equal(fixture.tables.posts![0]!.status, "scheduled");
    assert.equal(fixture.jobs.length, 1);
    await posts.reschedule._handler(ctx, {
      postId: "post-1",
      scheduledFor: Date.now() + 3600000,
    });
    assert.equal(fixture.tables.postTargets![3]!.status, "failed");
  } finally {
    if (prior === undefined) delete process.env.NEXT_PUBLIC_HEXCLAVE_PROJECT_ID;
    else process.env.NEXT_PUBLIC_HEXCLAVE_PROJECT_ID = prior;
  }
});

test(
  "a failed TikTok status check resumes instead of failing the post",
  {
    timeout: 5000,
  },
  async () => {
    // The video is already with TikTok; a failed check says nothing about it.
    const tiktok = await loadModule("../convex/publishing/tiktok.ts");
    const realFetch = globalThis.fetch;
    try {
      for (const respond of [
        async () => new Response("{}", { status: 503 }),
        async () => new Response("{}", { status: 401 }),
        async () => {
          throw new TypeError("fetch failed");
        },
      ]) {
        globalThis.fetch = respond as typeof fetch;
        await assert.rejects(
          tiktok.publishToTiktok({
            post: { body: "hello" },
            target: {},
            account: { username: "acme" },
            media: [],
            accessToken: "token",
            existingAttempt: { kind: "tiktok", publishId: "publish-1" },
          }),
          (error: Error & { resumable?: boolean }) => error.resumable === true,
        );
      }
    } finally {
      globalThis.fetch = realFetch;
    }
  },
);
