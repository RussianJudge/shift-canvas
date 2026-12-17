import { createHash, randomBytes } from "node:crypto";

const lifetime = 14 * 24 * 60 * 60 * 1000;

function hashToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export function createMobileSession(now = Date.now()) {
  const token = randomBytes(32).toString("base64url");
  return { token, tokenHash: hashToken(token), expiresAt: new Date(now + lifetime).toISOString() };
}

export function mobileTokenHash(request: Request) {
  const token = /^Bearer ([a-zA-Z0-9_-]{43})$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  return token ? hashToken(token) : null;
}

// The JWT is the direct result of a successful server-side Supabase login.
// Never decode a token supplied by the phone to establish identity.
export function authSessionId(accessToken: string) {
  const payload = JSON.parse(Buffer.from(accessToken.split(".")[1], "base64url").toString("utf8"));
  if (typeof payload.session_id !== "string") throw new Error("No auth session");
  return payload.session_id;
}
