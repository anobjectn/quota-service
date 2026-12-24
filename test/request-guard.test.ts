import { expect, test } from "bun:test";
import { parseAllowedHosts, rejectRequest } from "../src/request-guard";

const request = (method: string, headers: Record<string, string>) =>
  new Request("http://127.0.0.1:8787/manual", { method, headers });

test("reads accept local names, IP addresses and configured names only", () => {
  const allowed = ["0.0.0.0", ...parseAllowedHosts("mac.tailnet.ts.net, , other:9000")];
  for (const host of ["127.0.0.1:8787", "localhost:8787", "LOCALHOST", "[::1]:8787", "100.64.1.2:8787", "mac.tailnet.ts.net:8787", "other"]) {
    expect(rejectRequest(request("GET", { host }), allowed)).toBeNull();
  }
  for (const host of ["evil.example:8787", "127.0.0.1.evil.example", "localhost.evil.example"]) {
    expect(rejectRequest(request("GET", { host }), allowed)).toContain("QUOTA_ALLOWED_HOSTS");
  }
});

test("writes accept the dashboard and local tools, not other pages", () => {
  const host = "127.0.0.1:8787";
  expect(rejectRequest(request("POST", { host }), [])).toBeNull();
  expect(rejectRequest(request("POST", { host, origin: "http://127.0.0.1:8787", "sec-fetch-site": "same-origin" }), [])).toBeNull();
  for (const origin of ["https://evil.example", "http://127.0.0.1:3000", "null"]) {
    expect(rejectRequest(request("POST", { host, origin }), [])).toContain("cross-origin");
  }
  expect(rejectRequest(request("POST", { host, "sec-fetch-site": "cross-site" }), [])).toContain("cross-site");
});
