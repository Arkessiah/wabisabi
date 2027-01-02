/**
 * Whether the token belongs to an account. /v1/models is no use for this: it also
 * answers without a token. A session (a JWT) is asked at /me, an API key at a route
 * that needs one.
 */
export async function checkAccountToken(url: string, token: string): Promise<"ok" | "rejected" | "unreachable"> {
  const isJwt = token.split(".").length === 3;
  try {
    const res = await fetch(`${url}${isJwt ? "/me" : "/v1/me/preferences"}`, {
      headers: isJwt ? { Authorization: `Bearer ${token}` } : { "X-API-Key": token },
      signal: AbortSignal.timeout(5000),
    });
    if (res.ok) return "ok";
    // /me answers 404 when the account behind a valid session no longer exists.
    return [401, 403].includes(res.status) || (isJwt && res.status === 404) ? "rejected" : "unreachable";
  } catch {
    return "unreachable";
  }
}
