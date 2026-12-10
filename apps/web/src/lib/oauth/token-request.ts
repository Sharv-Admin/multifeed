import { META_GRAPH } from "./api-versions.ts";

/** Token requests the backend may ask the website to make with its app keys. */
export const TOKEN_OPERATIONS = [
  "x_refresh",
  "linkedin_refresh",
  "youtube_refresh",
  "tiktok_refresh",
  "meta_exchange",
  "meta_inspect",
] as const;

export type TokenOperation = (typeof TOKEN_OPERATIONS)[number];

export function isTokenOperation(value: unknown): value is TokenOperation {
  return TOKEN_OPERATIONS.includes(value as TokenOperation);
}

function appKey(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`The website is missing ${name}`);
  return value;
}

function form(fields: Record<string, string>, headers = {}): RequestInit {
  return {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      ...headers,
    },
    body: new URLSearchParams(fields),
  };
}

/** The app keys are added here, and each request goes only to its platform's own endpoint. */
export function tokenRequest(
  op: TokenOperation,
  token: string,
): { url: string; init: RequestInit } {
  switch (op) {
    case "x_refresh": {
      const id = appKey("X_CLIENT_ID");
      const secret = process.env.X_CLIENT_SECRET;
      const fields = { refresh_token: token, grant_type: "refresh_token" };
      return {
        url: "https://api.x.com/2/oauth2/token",
        init: secret
          ? form(fields, { Authorization: `Basic ${btoa(`${id}:${secret}`)}` })
          : form({ ...fields, client_id: id }),
      };
    }
    case "linkedin_refresh":
      return {
        url: "https://www.linkedin.com/oauth/v2/accessToken",
        init: form({
          grant_type: "refresh_token",
          refresh_token: token,
          client_id: appKey("LINKEDIN_CLIENT_ID"),
          client_secret: appKey("LINKEDIN_CLIENT_SECRET"),
        }),
      };
    case "youtube_refresh":
      return {
        url: "https://oauth2.googleapis.com/token",
        init: form({
          client_id: appKey("GOOGLE_CLIENT_ID"),
          client_secret: appKey("GOOGLE_CLIENT_SECRET"),
          refresh_token: token,
          grant_type: "refresh_token",
        }),
      };
    case "tiktok_refresh":
      return {
        url: "https://open.tiktokapis.com/v2/oauth/token/",
        init: form({
          client_key: appKey("TIKTOK_CLIENT_KEY"),
          client_secret: appKey("TIKTOK_CLIENT_SECRET"),
          grant_type: "refresh_token",
          refresh_token: token,
        }),
      };
    case "meta_exchange": {
      const params = new URLSearchParams({
        grant_type: "fb_exchange_token",
        client_id: appKey("META_APP_ID"),
        client_secret: appKey("META_APP_SECRET"),
        fb_exchange_token: token,
      });
      return { url: `${META_GRAPH}/oauth/access_token?${params}`, init: {} };
    }
    case "meta_inspect":
      return {
        url: `${META_GRAPH}/debug_token?${new URLSearchParams({ input_token: token })}`,
        init: {
          headers: {
            Authorization: `Bearer ${appKey("META_APP_ID")}|${appKey("META_APP_SECRET")}`,
          },
        },
      };
  }
}
