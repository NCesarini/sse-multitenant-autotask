/**
 * WorkloadService (get_my_work) aggregation tests with a mocked data source.
 */

import {
  WorkloadService,
  IN_FILTER_CHUNK_SIZE,
  aggregateTimeEntries,
  buildRow,
  chunk,
  findCompleteStatusIds,
  type WorkloadDataSource,
  type ResolvedResource
} from '../src/services/workload.service';
import type { PicklistLookup } from '../src/utils/picklist.service';
import type { PaginatedFetchResult } from '../src/core/paginated-query';
import type { TenantContext } from '../src/types/mcp';

const ME = 100;
const NOW = new Date('2026-11-27T12:00:00Z');

const tenantA: TenantContext = {
  tenantId: 'a',
  credentials: { username: 'a@x', secret: 's', integrationCode: 'ica' },
  mode: 'read'
};
const tenantB: TenantContext = {
  tenantId: 'b',
  credentials: { username: 'b@x', secret: 's', integrationCode: 'icb' },
  mode: 'read'
};

type Filter = { op: string; field: string; value: any };

/** In-memory Autotask: evaluates eq / in / notIn filters against fixture rows. */
class FakeAutotask implements WorkloadDataSource {
  calls: Array<{ entity: string; body: Record<string, any>; tenant?: TenantContext; maxItems?: number }> = [];
  incomplete = new Set<string>();
  /** Simulated per-query pagination budget (rows) per entity, like AT_MAX_ITEMS_PER_QUERY */
  budget: Record<string, number> = {};
  discarded: string[] = [];
  private cursorSeq = 0;

  discardCursor(cursor: string): void {
    this.discarded.push(cursor);
  }

  constructor(private readonly tables: Record<string, any[]>) {}

  async fetchPaginatedEntity<T>(
    entity: string,
    body: Record<string, unknown>,
    tenant?: TenantContext,
    _tracker?: unknown,
    maxItems?: number
  ): Promise<PaginatedFetchResult<T>> {
    this.calls.push({ entity, body: body as any, ...(tenant ? { tenant } : {}), ...(maxItems ? { maxItems } : {}) });
    const filters = ((body.filter as Filter[]) ?? []).filter(Boolean);
    const rows = (this.tables[entity] ?? []).filter((row) =>
      filters.every((f) => {
        const v = row[f.field];
        switch (f.op) {
          case 'eq':
            // Autotask string comparisons are case-insensitive
            return typeof v === 'string' && typeof f.value === 'string'
              ? v.toLowerCase() === f.value.toLowerCase()
              : v === f.value;
          case 'ne':
            return v !== f.value;
          case 'in':
            return (f.value as any[]).includes(v);
          case 'notIn':
            return !(f.value as any[]).includes(v);
          default:
            throw new Error(`unsupported op ${f.op}`);
        }
      })
    );
    const limit = this.budget[entity];
    if (limit !== undefined && rows.length > limit) {
      return {
        items: rows.slice(0, limit) as T[],
        status: 'INCOMPLETE',
        totalEstimate: rows.length,
        pagesFetched: 1,
        cursor: `cursor-${++this.cursorSeq}`,
        truncationReason: 'budget-items'
      };
    }
    if (this.incomplete.has(entity)) {
      return { items: rows as T[], status: 'INCOMPLETE', totalEstimate: rows.length + 10, pagesFetched: 1, cursor: `cursor-${++this.cursorSeq}`, truncationReason: 'budget-items' };
    }
    return { items: rows as T[], status: 'COMPLETE', totalEstimate: rows.length, pagesFetched: 1 };
  }

  callsFor(entity: string) {
    return this.calls.filter((c) => c.entity === entity);
  }
}

const picklists: PicklistLookup = {
  async getLabels(entity, field) {
    const m: Record<string, Record<string, string>> = {
      'Tasks.status': { '1': 'New', '7': 'Waiting on Vendor', '5': 'Complete' },
      'Tasks.priorityLabel': { '1': 'High', '2': 'Medium' },
      // Tenant with a custom "Closed" status id
      'Tickets.status': { '1': 'New', '8': 'In Progress', '5': 'Complete', '12': 'Closed' },
      'Tickets.priority': { '1': 'Critical', '3': 'Medium' }
    };
    return new Map(Object.entries(m[`${entity}.${field}`] ?? {}));
  }
};

const companyNames = {
  getCompanyNames: jest.fn(async (ids: number[]) => ids.map((id) => `Company ${id}`))
};

function fixture() {
  return new FakeAutotask({
    Tasks: [
      { id: 1, taskNumber: 'T1', title: 'Migrate mail', projectID: 50, status: 1, priorityLabel: 1, assignedResourceID: ME, estimatedHours: 10, remainingHours: 4, endDateTime: '2026-11-20T00:00:00Z' },
      { id: 2, taskNumber: 'T2', title: 'Firewall', projectID: 50, status: 7, priorityLabel: 2, assignedResourceID: 999, estimatedHours: 5, endDateTime: '2026-12-20T00:00:00Z' },
      { id: 3, taskNumber: 'T3', title: 'Done thing', projectID: 50, status: 5, assignedResourceID: ME, estimatedHours: 2 },
      { id: 4, taskNumber: 'T4', title: 'Not mine', projectID: 51, status: 1, assignedResourceID: 999, estimatedHours: 1 }
    ],
    TaskSecondaryResources: [
      { id: 900, taskID: 2, resourceID: ME },
      { id: 901, taskID: 1, resourceID: ME } // also primary → must not duplicate
    ],
    Tickets: [
      { id: 10, ticketNumber: 'T20261101.0001', title: 'Printer', companyID: 7, status: 8, priority: 1, assignedResourceID: ME, estimatedHours: 2, dueDateTime: '2026-11-28T00:00:00Z' },
      { id: 11, ticketNumber: 'T20261101.0002', title: 'Closed custom', companyID: 7, status: 12, assignedResourceID: ME, estimatedHours: 1 },
      { id: 12, ticketNumber: 'T20261101.0003', title: 'No estimate', companyID: 8, status: 1, assignedResourceID: ME }
    ],
    TicketSecondaryResources: [],
    TimeEntries: [
      { id: 1000, taskID: 1, resourceID: ME, hoursWorked: 3, dateWorked: '2026-11-02T00:00:00' },
      { id: 1001, taskID: 1, resourceID: 999, hoursWorked: 2.5, dateWorked: '2026-11-25T00:00:00' },
      { id: 1002, taskID: 2, resourceID: ME, hoursWorked: 6, dateWorked: '2026-11-26T00:00:00' },
      { id: 1003, ticketID: 10, resourceID: ME, hoursWorked: 0.5, dateWorked: '2026-11-26T00:00:00' },
      { id: 1004, ticketID: 12, resourceID: 999, hoursWorked: 1, dateWorked: '2026-10-01T00:00:00' },
      { id: 1005, taskID: 4, resourceID: ME, hoursWorked: 99, dateWorked: '2026-11-26T00:00:00' }
    ],
    Projects: [
      { id: 50, projectName: 'Office 365 Rollout', companyID: 7 },
      { id: 51, projectName: 'Other', companyID: 8 }
    ]
  });
}

const me: ResolvedResource = { id: ME, name: 'Jane Tech', email: null, resolvedBy: 'argument' };

describe('WorkloadService.getWorkload', () => {
  it('merges primary + secondary tasks and tickets, excluding tenant-specific complete statuses', async () => {
    const fake = fixture();
    const svc = new WorkloadService(fake, picklists, companyNames);
    const result = await svc.getWorkload(me, { now: NOW }, tenantA);

    const ids = result.rows.map((r) => `${r.type}:${r.id}`).sort();
    expect(ids).toEqual(['task:1', 'task:2', 'ticket:10', 'ticket:12']);

    // Task 1 is primary even though it is also listed as secondary
    expect(result.rows.find((r) => r.id === 1)?.assignment).toBe('primary');
    expect(result.rows.find((r) => r.id === 2)?.assignment).toBe('secondary');

    // Open scope excludes both "Complete" (5) and the custom "Closed" (12) ticket status
    const ticketQuery = fake.callsFor('Tickets')[0];
    expect(ticketQuery.body.filter).toContainEqual({ op: 'notIn', field: 'status', value: [5, 12] });
    expect(result.dataComplete).toBe(true);
    expect(result.warnings).toEqual([]);
  });

  it('computes planned / worked / mine / remaining with Autotask remaining when present', async () => {
    const svc = new WorkloadService(fixture(), picklists, companyNames);
    const { rows } = await svc.getWorkload(me, { now: NOW }, tenantA);

    const t1 = rows.find((r) => r.type === 'task' && r.id === 1)!;
    expect(t1).toMatchObject({
      plannedHours: 10,
      workedHours: 5.5,
      workedHoursMine: 3,
      remainingHours: 4, // from Autotask Tasks.remainingHours
      remainingSource: 'autotask',
      statusLabel: 'New',
      priorityLabel: 'High',
      projectName: 'Office 365 Rollout',
      companyName: 'Company 7',
      isOverdue: true
    });

    const t2 = rows.find((r) => r.type === 'task' && r.id === 2)!;
    expect(t2).toMatchObject({
      plannedHours: 5,
      workedHours: 6,
      remainingHours: 0, // max(5 - 6, 0)
      remainingSource: 'computed',
      isOverBudget: true,
      statusLabel: 'Waiting on Vendor',
      percentComplete: 100
    });

    const tk12 = rows.find((r) => r.type === 'ticket' && r.id === 12)!;
    expect(tk12).toMatchObject({ plannedHours: 0, workedHours: 1, workedHoursMine: 0, remainingHours: 0, percentComplete: null });
  });

  it('never counts time entries of items that are not in the result', async () => {
    const svc = new WorkloadService(fixture(), picklists, companyNames);
    const { summary } = await svc.getWorkload(me, { now: NOW }, tenantA);
    // 3 + 2.5 + 6 (tasks) + 0.5 + 1 (tickets); the 99h on task 4 must not leak in
    expect(summary.totals.workedHours).toBe(13);
    expect(summary.totals.workedHoursMine).toBe(9.5);
    expect(summary.totals.count).toBe(4);
    expect(summary.byType.task.count).toBe(2);
    expect(summary.byType.ticket.count).toBe(2);
    expect(summary.byStatus['New'].count).toBe(2);
    expect(summary.overdueCount).toBe(1);
    expect(summary.overBudgetCount).toBe(1);
    expect(summary.unestimatedCount).toBe(1);
  });

  it('adds *InPeriod columns only when a date window is given', async () => {
    const svc = new WorkloadService(fixture(), picklists, companyNames);
    const without = await svc.getWorkload(me, { now: NOW }, tenantA);
    expect(without.rows[0].workedHoursInPeriod).toBeUndefined();
    expect(without.summary.totals.workedHoursInPeriod).toBeUndefined();

    const withWindow = await svc.getWorkload(me, { now: NOW, startDate: '2026-11-20', endDate: '2026-11-26' }, tenantA);
    const t1 = withWindow.rows.find((r) => r.type === 'task' && r.id === 1)!;
    expect(t1.workedHours).toBe(5.5); // lifetime unchanged
    expect(t1.workedHoursInPeriod).toBe(2.5);
    expect(t1.workedHoursMineInPeriod).toBe(0);
    expect(withWindow.summary.totals.workedHoursInPeriod).toBe(9); // 2.5 + 6 + 0.5
    expect(withWindow.filters).toMatchObject({ startDate: '2026-11-20', endDate: '2026-11-26' });
  });

  it('statusScope=all includes completed items and reports them as 0 remaining', async () => {
    const svc = new WorkloadService(fixture(), picklists, companyNames);
    const { rows } = await svc.getWorkload(me, { now: NOW, statusScope: 'all', includeTickets: false }, tenantA);
    const done = rows.find((r) => r.id === 3)!;
    expect(done).toMatchObject({ isComplete: true, remainingHours: 0, percentComplete: 100, isOverdue: false });
  });

  it('respects includeTasks / includeTickets / includeSecondary', async () => {
    const fake = fixture();
    const svc = new WorkloadService(fake, picklists, companyNames);
    const { rows } = await svc.getWorkload(me, { now: NOW, includeTickets: false, includeSecondary: false }, tenantA);
    expect(rows.map((r) => r.id)).toEqual([1]);
    expect(fake.callsFor('Tickets')).toHaveLength(0);
    expect(fake.callsFor('TaskSecondaryResources')).toHaveLength(0);
  });

  it('batches `in` filters in chunks of IN_FILTER_CHUNK_SIZE', async () => {
    const many = Array.from({ length: IN_FILTER_CHUNK_SIZE * 2 + 5 }, (_, i) => ({
      id: i + 1,
      status: 1,
      assignedResourceID: ME,
      estimatedHours: 1
    }));
    const fake = new FakeAutotask({ Tasks: many, TaskSecondaryResources: [], TimeEntries: [] });
    const svc = new WorkloadService(fake, picklists, companyNames);
    await svc.getWorkload(me, { now: NOW, includeTickets: false }, tenantA);

    const teCalls = fake.callsFor('TimeEntries');
    expect(teCalls).toHaveLength(3);
    const sizes = teCalls.map((c) => (c.body.filter as Filter[])[0].value.length);
    expect(sizes).toEqual([IN_FILTER_CHUNK_SIZE, IN_FILTER_CHUNK_SIZE, 5]);
    expect((teCalls[0].body.filter as Filter[])[0]).toMatchObject({ op: 'in', field: 'taskID' });
    // time entries must not be capped by user maxItems (would skew hours)
    expect(teCalls.every((c) => c.maxItems === undefined)).toBe(true);
  });

  it('flags partial data and discards the internal cursor when a non-splittable query is truncated', async () => {
    const fake = fixture();
    fake.incomplete.add('Tasks');
    const svc = new WorkloadService(fake, picklists, companyNames);
    const result = await svc.getWorkload(me, { now: NOW, includeTickets: false, includeSecondary: false }, tenantA);
    expect(result.dataComplete).toBe(false);
    expect(result.warnings.some((w) => w.startsWith('Tasks (primary)'))).toBe(true);
    expect(fake.discarded).toEqual(['cursor-1']);
  });

  it('splits a truncated time-entry chunk until every half completes, keeping hours exact', async () => {
    // 8 tasks x 3 entries each = 24 entries; budget of 7 rows per query forces splitting down to pairs (6 rows)
    const tasks = Array.from({ length: 8 }, (_, i) => ({ id: i + 1, status: 1, assignedResourceID: ME, estimatedHours: 10 }));
    const entries = tasks.flatMap((t) =>
      [1, 2, 3].map((n) => ({ id: t.id * 10 + n, taskID: t.id, resourceID: ME, hoursWorked: 1, dateWorked: '2026-11-01T00:00:00' }))
    );
    const fake = new FakeAutotask({ Tasks: tasks, TaskSecondaryResources: [], TimeEntries: entries });
    fake.budget.TimeEntries = 7;
    const svc = new WorkloadService(fake, picklists, companyNames);

    const result = await svc.getWorkload(me, { now: NOW, includeTickets: false }, tenantA);

    expect(result.dataComplete).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(result.summary.totals.workedHours).toBe(24);
    expect(result.rows.every((r) => r.workedHours === 3)).toBe(true);
    // 8 ids → truncated; 4+4 → both truncated; 2+2+2+2 → complete  => 1 + 2 + 4 calls
    const sizes = fake.callsFor('TimeEntries').map((c) => (c.body.filter as Filter[])[0].value.length);
    expect(sizes).toEqual([8, 4, 2, 2, 4, 2, 2]);
    // every truncated attempt's cursor was released
    expect(fake.discarded).toHaveLength(3);
  });

  it('reports partial only for a single item that alone exceeds the budget', async () => {
    const tasks = [
      { id: 1, status: 1, assignedResourceID: ME, estimatedHours: 1 },
      { id: 2, status: 1, assignedResourceID: ME, estimatedHours: 1 }
    ];
    const entries = [
      ...Array.from({ length: 5 }, (_, i) => ({ id: 100 + i, taskID: 1, resourceID: ME, hoursWorked: 1 })),
      { id: 200, taskID: 2, resourceID: ME, hoursWorked: 2 }
    ];
    const fake = new FakeAutotask({ Tasks: tasks, TaskSecondaryResources: [], TimeEntries: entries });
    fake.budget.TimeEntries = 3;
    const svc = new WorkloadService(fake, picklists, companyNames);

    const result = await svc.getWorkload(me, { now: NOW, includeTickets: false }, tenantA);

    expect(result.dataComplete).toBe(false);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain('taskID=1');
    expect(result.rows.find((r) => r.id === 2)?.workedHours).toBe(2); // sibling still exact
    expect(result.rows.find((r) => r.id === 1)?.workedHours).toBe(3); // partial (3 of 5)
  });

  it('falls back to status 5 and warns when picklists are unavailable', async () => {
    const fake = fixture();
    const broken: PicklistLookup = { getLabels: async () => { throw new Error('403'); } };
    const svc = new WorkloadService(fake, broken, companyNames);
    const result = await svc.getWorkload(me, { now: NOW, includeTickets: false }, tenantA);
    expect(fake.callsFor('Tasks')[0].body.filter).toContainEqual({ op: 'notIn', field: 'status', value: [5] });
    expect(result.rows.every((r) => r.statusLabel === null)).toBe(true);
    expect(result.warnings.length).toBeGreaterThan(0);
  });

  it('rejects malformed or inverted date windows', async () => {
    const svc = new WorkloadService(fixture(), picklists, companyNames);
    await expect(svc.getWorkload(me, { startDate: 'last week' }, tenantA)).rejects.toThrow('YYYY-MM-DD');
    await expect(svc.getWorkload(me, { startDate: '2026-12-01', endDate: '2026-11-01' }, tenantA)).rejects.toThrow(
      'startDate must be on or before endDate'
    );
  });

  it('passes the caller tenant context to every query', async () => {
    const fake = fixture();
    const svc = new WorkloadService(fake, picklists, companyNames);
    await svc.getWorkload(me, { now: NOW }, tenantB);
    expect(fake.calls.length).toBeGreaterThan(0);
    expect(fake.calls.every((c) => c.tenant === tenantB)).toBe(true);
  });
});

describe('WorkloadService.resolveResource', () => {
  const resources = () =>
    new FakeAutotask({
      Resources: [
        { id: 7, firstName: 'Old', lastName: 'Account', email: 'jane@msp.com', isActive: false },
        { id: 8, firstName: 'Jane', lastName: 'Tech', email: 'jane@msp.com', isActive: true }
      ]
    });

  it('precedence: argument > currentResourceId > impersonationResourceId > email', async () => {
    const svc = new WorkloadService(resources(), picklists, companyNames);
    const ctx: TenantContext = { ...tenantA, currentResourceId: 2, impersonationResourceId: 3, currentUserEmail: 'jane@msp.com' };

    expect((await svc.resolveResource({ resourceId: '1' }, ctx)).resolvedBy).toBe('argument');
    expect(await svc.resolveResource({}, ctx)).toMatchObject({ id: 2, resolvedBy: 'tenant.currentResourceId' });
    const { currentResourceId: _a, ...noCurrent } = ctx;
    expect(await svc.resolveResource({}, noCurrent)).toMatchObject({ id: 3, resolvedBy: 'tenant.impersonationResourceId' });
    const { impersonationResourceId: _b, ...emailOnly } = noCurrent;
    expect(await svc.resolveResource({}, emailOnly)).toMatchObject({ id: 8, name: 'Jane Tech', resolvedBy: 'email' });
  });

  it('prefers active resources and caches email lookups per tenant', async () => {
    const fake = resources();
    const svc = new WorkloadService(fake, picklists, companyNames);
    await svc.resolveResource({ email: 'Jane@MSP.com' }, tenantA);
    await svc.resolveResource({ email: 'jane@msp.com' }, tenantA);
    expect(fake.callsFor('Resources')).toHaveLength(1);
    // A different tenant must not reuse tenant A's lookup
    await svc.resolveResource({ email: 'jane@msp.com' }, tenantB);
    expect(fake.callsFor('Resources')).toHaveLength(2);
  });

  it('errors clearly when nothing identifies the user', async () => {
    const svc = new WorkloadService(resources(), picklists, companyNames);
    await expect(svc.resolveResource({}, tenantA)).rejects.toThrow('Could not determine the Autotask resource');
    await expect(svc.resolveResource({ email: 'nobody@x.com' }, tenantA)).rejects.toThrow('No Autotask resource');
  });
});

describe('workload helpers', () => {
  it('chunk', () => {
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(chunk([], 2)).toEqual([]);
  });

  it('findCompleteStatusIds matches tenant labels, not ids', () => {
    expect(findCompleteStatusIds(new Map([['5', 'Complete'], ['12', 'Closed'], ['3', 'Completion Review']]))).toEqual([5, 12]);
  });

  it('aggregateTimeEntries dedupes entries and applies inclusive window', () => {
    const agg = aggregateTimeEntries(
      [
        { id: 1, taskID: 1, resourceID: ME, hoursWorked: 1, dateWorked: '2026-11-01T00:00:00' },
        { id: 1, taskID: 1, resourceID: ME, hoursWorked: 1, dateWorked: '2026-11-01T00:00:00' },
        { id: 2, taskID: 1, resourceID: 5, hoursWorked: 2, dateWorked: '2026-11-30T00:00:00' }
      ],
      'taskID',
      ME,
      '2026-11-01',
      '2026-11-30'
    );
    expect(agg.get(1)).toEqual({ worked: 3, mine: 1, periodWorked: 3, periodMine: 1 });
  });

  it('buildRow computes percent from planned when Autotask remaining is absent', () => {
    const row = buildRow({
      type: 'ticket', id: 1, number: null, title: null, assignment: 'primary', projectId: null, companyId: null,
      statusId: 1, statusLabel: 'New', isComplete: false, priorityId: null, priorityLabel: null,
      startDate: null, dueDate: null, plannedHours: 4, autotaskRemaining: null,
      hours: { worked: 1, mine: 1, periodWorked: 0, periodMine: 0 }, withPeriod: false, now: NOW
    });
    expect(row).toMatchObject({ remainingHours: 3, percentComplete: 25, isOverdue: false, remainingSource: 'computed' });
  });
});
