/*
 * Basic checks of request headers for a server meant to be reached from the
 * same machine only:
 *
 * - Host must name this server, so a foreign domain resolved to 127.0.0.1
 *   (DNS rebinding) is refused.
 * - Origin, which browsers send with cross-site and POST requests, must be a
 *   local page.
 * - The chat route takes JSON only: a page elsewhere cannot send that type
 *   without a CORS preflight, which is never granted.
 *
 * None of this authenticates anybody; other local programs can send any header.
 */
import type { IncomingHttpHeaders } from "node:http";

const LOOPBACK: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);

const hostname = (authority: string): string => authority.toLowerCase().replace(/:\d+$/, "");

export type HeaderViolation = "host" | "origin";

/** `allowedHosts` are accepted as Host besides the loopback names, for example a container's service name. */
export function createHeaderCheck(allowedHosts: readonly string[] = []) {
  const hosts = new Set([...LOOPBACK, ...allowedHosts.map((host) => host.toLowerCase())]);
  return ({ host, origin }: IncomingHttpHeaders): HeaderViolation | null => {
    if (host === undefined || !hosts.has(hostname(host))) return "host";
    if (origin === undefined) return null;
    const authority = /^https?:\/\/([^/]+)$/i.exec(origin)?.[1];
    return authority !== undefined && LOOPBACK.has(hostname(authority)) ? null : "origin";
  };
}

export const isJsonContent = (contentType: string | undefined): boolean =>
  contentType?.split(";")[0]!.trim().toLowerCase() === "application/json";
