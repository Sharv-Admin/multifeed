import assert from "node:assert/strict";
import test from "node:test";
import {
  isTokenOperation,
  TOKEN_OPERATIONS,
  tokenRequest,
} from "./src/lib/oauth/token-request.ts";

const KEYS = [
  "X_CLIENT_ID",
  "X_CLIENT_SECRET",
  "LINKEDIN_CLIENT_ID",
  "LINKEDIN_CLIENT_SECRET",
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
  "TIKTOK_CLIENT_KEY",
  "TIKTOK_CLIENT_SECRET",
  "META_APP_ID",
  "META_APP_SECRET",
];

function withKeys(t: test.TestContext) {
  const saved = KEYS.map((key) => [key, process.env[key]] as const);
  for (const key of KEYS) process.env[key] = `dummy-${key.toLowerCase()}`;
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

const formOf = (init: RequestInit) =>
  Object.fromEntries(new URLSearchParams(String(init.body)));

test("each operation goes only to its own platform's token endpoint", (t) => {
  withKeys(t);
  const hosts = Object.fromEntries(
    TOKEN_OPERATIONS.map((op) => [
      op,
      new URL(tokenRequest(op, "tok").url).host,
    ]),
  );
  assert.deepEqual(hosts, {
    x_refresh: "api.x.com",
    linkedin_refresh: "www.linkedin.com",
    youtube_refresh: "oauth2.googleapis.com",
    tiktok_refresh: "open.tiktokapis.com",
    meta_exchange: "graph.facebook.com",
    meta_inspect: "graph.facebook.com",
  });
});

test("app keys and the login token land where each platform expects them", (t) => {
  withKeys(t);
  const x = tokenRequest("x_refresh", "tok");
  assert.deepEqual(formOf(x.init), {
    refresh_token: "tok",
    grant_type: "refresh_token",
  });
  assert.equal(
    (x.init.headers as Record<string, string>).Authorization,
    `Basic ${btoa("dummy-x_client_id:dummy-x_client_secret")}`,
  );

  delete process.env.X_CLIENT_SECRET;
  assert.equal(
    formOf(tokenRequest("x_refresh", "tok").init).client_id,
    "dummy-x_client_id",
  );

  assert.deepEqual(formOf(tokenRequest("youtube_refresh", "tok").init), {
    client_id: "dummy-google_client_id",
    client_secret: "dummy-google_client_secret",
    refresh_token: "tok",
    grant_type: "refresh_token",
  });
  assert.equal(
    formOf(tokenRequest("tiktok_refresh", "tok").init).client_key,
    "dummy-tiktok_client_key",
  );
  assert.equal(
    formOf(tokenRequest("linkedin_refresh", "tok").init).client_secret,
    "dummy-linkedin_client_secret",
  );

  const exchange = new URL(tokenRequest("meta_exchange", "user tok").url);
  assert.equal(exchange.pathname.endsWith("/oauth/access_token"), true);
  assert.equal(exchange.searchParams.get("fb_exchange_token"), "user tok");
  assert.equal(
    exchange.searchParams.get("client_secret"),
    "dummy-meta_app_secret",
  );

  const inspect = tokenRequest("meta_inspect", "page tok");
  assert.equal(
    new URL(inspect.url).searchParams.get("input_token"),
    "page tok",
  );
  assert.equal(
    (inspect.init.headers as Record<string, string>).Authorization,
    "Bearer dummy-meta_app_id|dummy-meta_app_secret",
  );
});

test("unknown operations are refused and missing keys fail loudly", (t) => {
  withKeys(t);
  for (const op of ["threads_refresh", "", undefined, "x_refresh "]) {
    assert.equal(isTokenOperation(op), false);
  }
  delete process.env.GOOGLE_CLIENT_SECRET;
  assert.throws(
    () => tokenRequest("youtube_refresh", "tok"),
    /The website is missing GOOGLE_CLIENT_SECRET/,
  );
});
