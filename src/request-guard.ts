// Keeps web pages open in the user's browser away from this service.
//
// The server has no login, so two checks stand in for one:
//   - Host: a page can point its own domain name at 127.0.0.1 (DNS rebinding)
//     and then read responses as same-origin. Such a request still carries the
//     page's domain in Host, so only names known to belong here are accepted.
//   - Origin: a browser can send a simple cross-site POST without asking first.
//     It always labels that request, so a labelled foreign write is rejected.
// Clients without an Origin (curl, the Claude hook, other local tools) are not
// browsers and pass.

import { isIP } from "node:net";

function hostName(host: string): string | null {
  try {
    return new URL(`http://${host}`).hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  } catch {
    return null;
  }
}

export function parseAllowedHosts(raw: string | undefined): string[] {
  return (raw ?? "").split(",").map((value) => value.trim()).filter(Boolean);
}

/** Returns why the request is refused, or null when it may continue. */
export function rejectRequest(req: Request, allowedHosts: readonly string[]): string | null {
  const host = req.headers.get("host");
  if (host) {
    const name = hostName(host);
    // An IP address cannot be rebound, whichever interface it belongs to.
    const known = name !== null && (name === "localhost" || name.endsWith(".localhost") || isIP(name) !== 0
      || allowedHosts.some((allowed) => hostName(allowed) === name));
    if (!known) return "unknown Host. Add the name to QUOTA_ALLOWED_HOSTS to allow it";
  }
  if (req.method === "GET" || req.method === "HEAD") return null;
  if (req.headers.get("sec-fetch-site") === "cross-site") return "cross-site requests cannot change data";
  const origin = req.headers.get("origin");
  if (origin !== null) {
    let originHost: string | null = null;
    try { originHost = new URL(origin).host; } catch { /* "null" and malformed origins stay foreign */ }
    if (!originHost || originHost !== host?.toLowerCase()) return "cross-origin requests cannot change data";
  }
  return null;
}
