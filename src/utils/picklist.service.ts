/**
 * Per-tenant picklist resolution (e.g. Tasks.status, Tickets.priority).
 *
 * Autotask status/priority IDs are tenant-configurable, so hardcoding
 * "1=New, 5=Complete" is wrong for most tenants. This service reads
 * `/{Entity}/entityInformation/fields` once per tenant+entity and caches the
 * value→label maps.
 *
 * Isolation: caches are keyed by the tenant credential hash (same scheme as
 * MappingService / CursorStore), so one tenant's labels are never served to
 * another. Memory is bounded (LRU over tenants) and entries expire by TTL.
 * No background timers — pruning happens on access, which keeps tests clean.
 */

import type { TenantContext } from '../types/mcp.js';
import type { FieldInfo } from '../adapters/autotask-adapter.interface.js';
import type { ApiCallTracker } from './api-call-tracker.js';
import type { Logger } from './logger.js';
import { tenantKeyFromContext } from './tenant-key.js';

export interface FieldInfoProvider {
  getEntityFieldInfo(
    entity: string,
    tenantContext?: TenantContext,
    tracker?: ApiCallTracker
  ): Promise<FieldInfo[]>;
}

/** Minimal read interface consumed by other services (easy to mock in tests). */
export interface PicklistLookup {
  getLabels(
    entity: string,
    field: string,
    tenantContext?: TenantContext,
    tracker?: ApiCallTracker
  ): Promise<Map<string, string>>;
}

/** field name → (picklist value → label) */
type EntityPicklists = Map<string, Map<string, string>>;

interface EntityCacheEntry {
  picklists: EntityPicklists;
  fetchedAt: number;
}

interface TenantPicklistCache {
  entities: Map<string, EntityCacheEntry>;
  lastUsed: number;
}

export interface PicklistServiceOptions {
  ttlMs?: number;
  maxTenants?: number;
}

export class PicklistService implements PicklistLookup {
  private readonly tenants = new Map<string, TenantPicklistCache>();
  private readonly inflight = new Map<string, Promise<EntityPicklists>>();
  private readonly ttlMs: number;
  private readonly maxTenants: number;

  constructor(
    private readonly provider: FieldInfoProvider,
    private readonly logger?: Logger,
    options: PicklistServiceOptions = {}
  ) {
    this.ttlMs = options.ttlMs ?? 30 * 60 * 1000;
    this.maxTenants = options.maxTenants ?? 50;
  }

  /** value→label map for one picklist field. Empty map when the field is not a picklist. */
  async getLabels(
    entity: string,
    field: string,
    tenantContext?: TenantContext,
    tracker?: ApiCallTracker
  ): Promise<Map<string, string>> {
    const picklists = await this.getEntityPicklists(entity, tenantContext, tracker);
    return picklists.get(field) ?? new Map();
  }

  /** Label for a single value, or undefined when unknown. */
  async getLabel(
    entity: string,
    field: string,
    value: number | string | null | undefined,
    tenantContext?: TenantContext,
    tracker?: ApiCallTracker
  ): Promise<string | undefined> {
    if (value === null || value === undefined) {
      return undefined;
    }
    const labels = await this.getLabels(entity, field, tenantContext, tracker);
    return labels.get(String(value));
  }

  /** Drop cached picklists for one tenant (e.g. after an admin changes statuses). */
  clearTenant(tenantContext?: TenantContext): void {
    this.tenants.delete(tenantKeyFromContext(tenantContext));
  }

  getStats(): { tenantCount: number; maxTenants: number } {
    return { tenantCount: this.tenants.size, maxTenants: this.maxTenants };
  }

  private async getEntityPicklists(
    entity: string,
    tenantContext?: TenantContext,
    tracker?: ApiCallTracker
  ): Promise<EntityPicklists> {
    const tenantKey = tenantKeyFromContext(tenantContext);
    const now = Date.now();
    const tenant = this.tenants.get(tenantKey);

    const cached = tenant?.entities.get(entity);
    if (tenant && cached && now - cached.fetchedAt < this.ttlMs) {
      tenant.lastUsed = now;
      tracker?.recordCacheHit(entity, 'picklists');
      return cached.picklists;
    }

    const inflightKey = `${tenantKey}::${entity}`;
    const pending = this.inflight.get(inflightKey);
    if (pending) {
      return pending;
    }

    const promise = this.fetchPicklists(entity, tenantContext, tracker)
      .then((picklists) => {
        this.store(tenantKey, entity, picklists);
        return picklists;
      })
      .finally(() => {
        this.inflight.delete(inflightKey);
      });
    this.inflight.set(inflightKey, promise);
    return promise;
  }

  private async fetchPicklists(
    entity: string,
    tenantContext?: TenantContext,
    tracker?: ApiCallTracker
  ): Promise<EntityPicklists> {
    const fields = await this.provider.getEntityFieldInfo(entity, tenantContext, tracker);
    const picklists: EntityPicklists = new Map();
    for (const field of fields ?? []) {
      if (!field?.isPickList || !Array.isArray(field.picklistValues)) {
        continue;
      }
      const labels = new Map<string, string>();
      // Inactive values are kept on purpose: old records can still carry them.
      for (const pv of field.picklistValues) {
        if (pv && pv.value !== undefined && pv.value !== null && typeof pv.label === 'string') {
          labels.set(String(pv.value), pv.label);
        }
      }
      picklists.set(field.name, labels);
    }
    this.logger?.debug(`PicklistService: loaded ${picklists.size} picklists for ${entity}`);
    return picklists;
  }

  private store(tenantKey: string, entity: string, picklists: EntityPicklists): void {
    const now = Date.now();
    let tenant = this.tenants.get(tenantKey);
    if (!tenant) {
      if (this.tenants.size >= this.maxTenants) {
        this.evictLeastRecentlyUsed();
      }
      tenant = { entities: new Map(), lastUsed: now };
      this.tenants.set(tenantKey, tenant);
    }
    tenant.entities.set(entity, { picklists, fetchedAt: now });
    tenant.lastUsed = now;
  }

  private evictLeastRecentlyUsed(): void {
    let oldestKey: string | null = null;
    let oldest = Number.POSITIVE_INFINITY;
    for (const [key, tenant] of this.tenants) {
      if (tenant.lastUsed < oldest) {
        oldest = tenant.lastUsed;
        oldestKey = key;
      }
    }
    if (oldestKey !== null) {
      this.tenants.delete(oldestKey);
    }
  }
}
