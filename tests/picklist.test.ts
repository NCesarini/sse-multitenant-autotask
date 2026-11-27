/**
 * PicklistService: per-tenant isolation, caching and dedupe of concurrent loads.
 */

import { PicklistService, type FieldInfoProvider } from '../src/utils/picklist.service';
import type { FieldInfo } from '../src/adapters/autotask-adapter.interface';
import type { TenantContext } from '../src/types/mcp';

const tenant = (user: string): TenantContext => ({
  tenantId: user,
  credentials: { username: user, secret: 's', integrationCode: `ic-${user}` },
  mode: 'read'
});

function statusField(values: Array<[string, string]>): FieldInfo {
  return {
    name: 'status',
    dataType: 'integer',
    length: 0,
    isRequired: true,
    isReadOnly: false,
    isQueryable: true,
    isReference: false,
    referenceEntityType: '',
    isPickList: true,
    picklistValues: values.map(([value, label], i) => ({ value, label, isDefaultValue: false, sortOrder: i, isActive: true }))
  };
}

class FakeProvider implements FieldInfoProvider {
  calls: Array<{ entity: string; tenant?: string }> = [];
  async getEntityFieldInfo(entity: string, ctx?: TenantContext): Promise<FieldInfo[]> {
    this.calls.push({ entity, ...(ctx ? { tenant: ctx.tenantId } : {}) });
    await new Promise((r) => setTimeout(r, 5));
    const label = ctx?.tenantId === 'acme' ? 'Acme In Progress' : 'Globex Working';
    return [
      statusField([['1', 'New'], ['8', label], ['5', 'Complete']]),
      { ...statusField([]), name: 'title', isPickList: false, picklistValues: null }
    ];
  }
}

describe('PicklistService', () => {
  it('isolates labels per tenant', async () => {
    const svc = new PicklistService(new FakeProvider());
    expect(await svc.getLabel('Tickets', 'status', 8, tenant('acme'))).toBe('Acme In Progress');
    expect(await svc.getLabel('Tickets', 'status', 8, tenant('globex'))).toBe('Globex Working');
    expect(svc.getStats().tenantCount).toBe(2);
  });

  it('caches per tenant+entity and dedupes concurrent loads', async () => {
    const provider = new FakeProvider();
    const svc = new PicklistService(provider);
    await Promise.all([
      svc.getLabels('Tickets', 'status', tenant('acme')),
      svc.getLabels('Tickets', 'priority', tenant('acme')),
      svc.getLabels('Tickets', 'status', tenant('acme'))
    ]);
    await svc.getLabels('Tickets', 'status', tenant('acme'));
    expect(provider.calls).toHaveLength(1);
    await svc.getLabels('Tasks', 'status', tenant('acme'));
    expect(provider.calls).toHaveLength(2);
  });

  it('returns empty maps for non-picklist / unknown fields and undefined for null values', async () => {
    const svc = new PicklistService(new FakeProvider());
    expect((await svc.getLabels('Tickets', 'title', tenant('acme'))).size).toBe(0);
    expect((await svc.getLabels('Tickets', 'nope', tenant('acme'))).size).toBe(0);
    expect(await svc.getLabel('Tickets', 'status', null, tenant('acme'))).toBeUndefined();
  });

  it('expires by TTL and evicts least-recently-used tenants', async () => {
    const provider = new FakeProvider();
    const svc = new PicklistService(provider, undefined, { ttlMs: 0, maxTenants: 1 });
    await svc.getLabels('Tickets', 'status', tenant('acme'));
    await svc.getLabels('Tickets', 'status', tenant('acme'));
    expect(provider.calls).toHaveLength(2); // ttl 0 → always refetch
    await svc.getLabels('Tickets', 'status', tenant('globex'));
    expect(svc.getStats().tenantCount).toBe(1);
  });

  it('does not cache failures', async () => {
    let fail = true;
    const provider: FieldInfoProvider = {
      getEntityFieldInfo: async () => {
        if (fail) throw new Error('boom');
        return [statusField([['1', 'New']])];
      }
    };
    const svc = new PicklistService(provider);
    await expect(svc.getLabels('Tickets', 'status', tenant('acme'))).rejects.toThrow('boom');
    fail = false;
    expect(await svc.getLabel('Tickets', 'status', 1, tenant('acme'))).toBe('New');
  });
});
