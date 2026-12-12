import { z } from "zod";

const sessionSchema = z.object({
  session: z.object({ userId: z.string().min(1), expiresAt: z.iso.datetime({ offset: true }) }),
  user: z.object({ id: z.string().min(1) }),
});

export function authServiceUrl(value: string): URL {
  const url = new URL(value);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) {
    throw new Error("Shared authentication requires HTTPS");
  }
  return url;
}

export function sharedAuthLinks(base: string, returnTo: string): { login: string; signup: string } {
  const origin = authServiceUrl(base).origin;
  const link = (path: string) => {
    const url = new URL(path, origin);
    url.searchParams.set("callbackURL", returnTo);
    return url.href;
  };
  return { login: link("/login"), signup: link("/signup") };
}

/** Same shared-session contract as EK. Only the auth service can assert a Bevsoft user ID. */
export async function sharedUserId(base: string, cookie: string, prefix: string, fetcher: typeof fetch = fetch): Promise<string | null> {
  const cookies = cookie.split(";").map(p => p.trim()).filter(p => {
    const name = p.split("=")[0];
    return [prefix + ".", "__Secure-" + prefix + ".", "__Host-" + prefix + "."].some(start => name.startsWith(start));
  }).join("; ");
  if (!cookies) return null;
  const service = authServiceUrl(base);
  const path = service.pathname.replace(/\/$/, "");
  const url = new URL(`${path && path !== "/" ? path : "/api/auth"}/get-session`, service.origin);
  url.searchParams.set("disableCookieCache", "true");
  const response = await fetcher(url, {
    headers: { cookie: cookies, accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error("Bevsoft authentication is unavailable");
  const input: unknown = await response.json();
  if (input === null) return null;
  const body = sessionSchema.parse(input);
  if (body.session.userId !== body.user.id) throw new Error("Invalid Bevsoft session");
  return Date.parse(body.session.expiresAt) > Date.now() ? body.user.id : null;
}
