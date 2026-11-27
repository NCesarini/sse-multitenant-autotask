/**
 * Tenant cache key derivation shared by per-tenant caches.
 *
 * Same scheme as MappingService / CursorStore / client pool: a short hash of
 * `username:integrationCode`, so data cached for one Autotask tenant can never
 * be served to another. Single-tenant mode (no credentials) maps to 'default'.
 */

import type { TenantContext } from '../types/mcp.js';

export function tenantKeyFromContext(tenantContext?: TenantContext): string {
  if (!tenantContext?.credentials) {
    return 'default';
  }
  const keyData = `${tenantContext.credentials.username}:${tenantContext.credentials.integrationCode}`;
  return Buffer.from(keyData).toString('base64').substring(0, 16);
}
