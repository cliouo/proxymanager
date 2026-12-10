import { canonicalIpLiteral } from '@/lib/net/ipLiteral';

/**
 * Comparison key for a Tailscale service route: the canonical IP spelling plus
 * the port. Kept in a zero-dependency module so client UI bundles do not pull
 * in server Zod schemas.
 */
export function tailscaleServiceRouteKey(route: { ip: string; port: number }): string {
  const canonical = canonicalIpLiteral(route.ip) || route.ip.trim().toLowerCase();
  return `${canonical}#${route.port}`;
}
