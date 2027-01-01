import "server-only";

/**
 * Auth provider selection (docs/security.md §3.2). v0.x ships PAT sign-in
 * behind ALLOW_PAT_SIGNIN. When a GitHub OAuth App exists
 * (GITHUB_CLIENT_ID/GITHUB_CLIENT_SECRET), /signin switches to the code
 * flow — the sessions table shape is unchanged (the token column stores the
 * OAuth access token). This adapter is the documented migration path and is
 * NOT simulated this session.
 */
export type AuthProviderKind = "pat" | "oauth";

export interface AuthProviderInfo {
  kind: AuthProviderKind;
  available: boolean;
}

export function resolveAuthProvider(): AuthProviderInfo {
  const hasOAuth = Boolean(
    process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET,
  );
  if (hasOAuth) {
    // OAuth code flow is the follow-up; wiring it requires the real app.
    return { kind: "oauth", available: false };
  }
  return {
    kind: "pat",
    available: process.env.ALLOW_PAT_SIGNIN !== undefined,
  };
}
