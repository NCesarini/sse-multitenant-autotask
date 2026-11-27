/**
 * Workload ("my work") aggregation for one Autotask resource.
 *
 * Answers: which project tasks and service tickets are assigned to a resource
 * (primary and secondary), their tenant-specific status labels, and
 * planned / worked / remaining hours — computed server-side so a dashboard
 * (e.g. a Darcy data_report) can re-run the call deterministically instead of
 * having an LLM page through TimeEntries and sum them.
 *
 * Every query goes through PaginatedQueryEngine (via fetchPaginatedEntity), so
 * tenant isolation, rate limiting and budgets are the same as search_* tools.
 */

import type { TenantContext } from '../types/mcp.js';
import type { ApiCallTracker } from '../utils/api-call-tracker.js';
import type { Logger } from '../utils/logger.js';
import type { PaginatedFetchResult } from '../core/paginated-query.js';
import type { PicklistLookup } from '../utils/picklist.service.js';
import { tenantKeyFromContext } from '../utils/tenant-key.js';

// ============================================
// Dependencies (structural, so tests can mock them)
// ============================================

export interface WorkloadDataSource {
  fetchPaginatedEntity<T>(
    entity: string,
    queryBody: Record<string, unknown>,
    tenantContext?: TenantContext,
    tracker?: ApiCallTracker,
    maxItems?: number
  ): Promise<PaginatedFetchResult<T>>;
  /**
   * Drop a continuation cursor created by a truncated query. get_my_work never hands
   * cursors to the caller, so leaving them would only evict the caller's real
   * search_* cursors from the per-tenant cursor limit.
   */
  discardCursor?(cursor: string): void;
}

export interface CompanyNameResolver {
  getCompanyNames(
    companyIds: number[],
    tenantContext?: TenantContext,
    tracker?: ApiCallTracker
  ): Promise<(string | null)[]>;
}

// ============================================
// Public types
// ============================================

export type StatusScope = 'open' | 'all';

export interface WorkloadOptions {
  resourceId: number;
  includeTasks?: boolean;
  includeTickets?: boolean;
  includeSecondary?: boolean;
  statusScope?: StatusScope;
  /** YYYY-MM-DD; bounds the *InPeriod hour columns (time entry dateWorked) */
  startDate?: string;
  /** YYYY-MM-DD inclusive */
  endDate?: string;
  /** Optional cap on rows per underlying entity query */
  maxItems?: number;
  /** Injected for deterministic tests */
  now?: Date;
}

export type WorkItemType = 'task' | 'ticket';

export interface WorkItemRow {
  type: WorkItemType;
  id: number;
  number: string | null;
  title: string | null;
  assignment: 'primary' | 'secondary';
  projectId: number | null;
  projectName: string | null;
  companyId: number | null;
  companyName: string | null;
  statusId: number | null;
  statusLabel: string | null;
  isComplete: boolean;
  priorityId: number | null;
  priorityLabel: string | null;
  startDate: string | null;
  dueDate: string | null;
  isOverdue: boolean;
  plannedHours: number;
  workedHours: number;
  workedHoursMine: number;
  workedHoursInPeriod?: number;
  workedHoursMineInPeriod?: number;
  remainingHours: number;
  /** 'autotask' when the task's own remainingHours was used, otherwise planned - worked */
  remainingSource: 'autotask' | 'computed';
  percentComplete: number | null;
  isOverBudget: boolean;
}

export interface WorkloadTotals {
  count: number;
  plannedHours: number;
  workedHours: number;
  workedHoursMine: number;
  remainingHours: number;
  workedHoursInPeriod?: number;
  workedHoursMineInPeriod?: number;
}

export interface WorkloadSummary {
  totals: WorkloadTotals;
  byType: Record<string, WorkloadTotals>;
  byStatus: Record<string, WorkloadTotals>;
  overdueCount: number;
  overBudgetCount: number;
  unestimatedCount: number;
}

export interface WorkloadResult {
  resource: { id: number; name: string | null; email: string | null; resolvedBy: string };
  filters: {
    includeTasks: boolean;
    includeTickets: boolean;
    includeSecondary: boolean;
    statusScope: StatusScope;
    startDate: string | null;
    endDate: string | null;
  };
  rows: WorkItemRow[];
  summary: WorkloadSummary;
  /** false when any underlying query hit a pagination budget: totals are then partial */
  dataComplete: boolean;
  warnings: string[];
  generatedAt: string;
}

export interface ResolvedResource {
  id: number;
  name: string | null;
  email: string | null;
  resolvedBy: 'argument' | 'tenant.currentResourceId' | 'tenant.impersonationResourceId' | 'email';
}

// ============================================
// Raw entity shapes (only fields we read)
// ============================================

interface RawTask {
  id: number;
  taskNumber?: string;
  title?: string;
  projectID?: number;
  status?: number;
  priorityLabel?: number | string;
  estimatedHours?: number;
  remainingHours?: number;
  startDateTime?: string;
  endDateTime?: string;
  [key: string]: unknown;
}

interface RawTicket {
  id: number;
  ticketNumber?: string;
  title?: string;
  companyID?: number;
  projectID?: number;
  status?: number;
  priority?: number;
  estimatedHours?: number;
  dueDateTime?: string;
  createDate?: string;
  [key: string]: unknown;
}

interface RawTimeEntry {
  id?: number;
  taskID?: number | null;
  ticketID?: number | null;
  resourceID?: number;
  hoursWorked?: number;
  dateWorked?: string;
}

interface RawResource {
  id: number;
  firstName?: string;
  lastName?: string;
  email?: string;
  isActive?: boolean;
}

// ============================================
// Constants
// ============================================

/** Max ids per `in` clause. Autotask caps filter size; 200 stays well under it. */
export const IN_FILTER_CHUNK_SIZE = 200;

/** System "Complete" status id for Tasks and Tickets; fallback when picklists are unavailable. */
const FALLBACK_COMPLETE_STATUS = 5;

const TIME_ENTRY_FIELDS = ['id', 'taskID', 'ticketID', 'resourceID', 'hoursWorked', 'dateWorked'];

// ============================================
// Helpers (exported for tests)
// ============================================

export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function toNumber(v: unknown): number {
  const n = typeof v === 'string' ? Number(v) : (v as number);
  return typeof n === 'number' && Number.isFinite(n) ? n : 0;
}

function toIntOrNull(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** 'YYYY-MM-DD' or ISO datetime → 'YYYY-MM-DD'; throws on garbage. */
export function normalizeDate(value: unknown, argName: string): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(value)) {
    throw new Error(`${argName} must be a date in YYYY-MM-DD format`);
  }
  return value.substring(0, 10);
}

/** Labels that mean "done" for the purposes of the open/all scope. */
export function findCompleteStatusIds(labels: Map<string, string>): number[] {
  const ids: number[] = [];
  for (const [value, label] of labels) {
    if (/^(complete|completed|closed|done)$/i.test(label.trim())) {
      const n = Number(value);
      if (Number.isFinite(n)) ids.push(n);
    }
  }
  return ids;
}

function emptyTotals(withPeriod: boolean): WorkloadTotals {
  return {
    count: 0,
    plannedHours: 0,
    workedHours: 0,
    workedHoursMine: 0,
    remainingHours: 0,
    ...(withPeriod ? { workedHoursInPeriod: 0, workedHoursMineInPeriod: 0 } : {})
  };
}

function addToTotals(t: WorkloadTotals, row: WorkItemRow): void {
  t.count += 1;
  t.plannedHours = round2(t.plannedHours + row.plannedHours);
  t.workedHours = round2(t.workedHours + row.workedHours);
  t.workedHoursMine = round2(t.workedHoursMine + row.workedHoursMine);
  t.remainingHours = round2(t.remainingHours + row.remainingHours);
  if (t.workedHoursInPeriod !== undefined) {
    t.workedHoursInPeriod = round2(t.workedHoursInPeriod + (row.workedHoursInPeriod ?? 0));
  }
  if (t.workedHoursMineInPeriod !== undefined) {
    t.workedHoursMineInPeriod = round2(t.workedHoursMineInPeriod + (row.workedHoursMineInPeriod ?? 0));
  }
}

export function summarize(rows: WorkItemRow[], withPeriod: boolean): WorkloadSummary {
  const summary: WorkloadSummary = {
    totals: emptyTotals(withPeriod),
    byType: {},
    byStatus: {},
    overdueCount: 0,
    overBudgetCount: 0,
    unestimatedCount: 0
  };
  for (const row of rows) {
    addToTotals(summary.totals, row);
    const typeKey = row.type;
    summary.byType[typeKey] = summary.byType[typeKey] ?? emptyTotals(withPeriod);
    addToTotals(summary.byType[typeKey], row);
    const statusKey = row.statusLabel ?? (row.statusId !== null ? `status ${row.statusId}` : 'unknown');
    summary.byStatus[statusKey] = summary.byStatus[statusKey] ?? emptyTotals(withPeriod);
    addToTotals(summary.byStatus[statusKey], row);
    if (row.isOverdue) summary.overdueCount += 1;
    if (row.isOverBudget) summary.overBudgetCount += 1;
    if (row.plannedHours <= 0) summary.unestimatedCount += 1;
  }
  return summary;
}

interface HoursBucket {
  worked: number;
  mine: number;
  periodWorked: number;
  periodMine: number;
}

/** Sum time entries per task/ticket id. Window is inclusive on dateWorked's date part. */
export function aggregateTimeEntries(
  entries: RawTimeEntry[],
  key: 'taskID' | 'ticketID',
  resourceId: number,
  startDate?: string,
  endDate?: string
): Map<number, HoursBucket> {
  const byId = new Map<number, HoursBucket>();
  const seen = new Set<number>();
  for (const e of entries) {
    const parentId = toIntOrNull(e[key]);
    if (parentId === null) continue;
    // Chunked queries can't overlap, but dedupe by entry id defensively.
    if (typeof e.id === 'number') {
      if (seen.has(e.id)) continue;
      seen.add(e.id);
    }
    const hours = toNumber(e.hoursWorked);
    const isMine = e.resourceID === resourceId;
    const day = typeof e.dateWorked === 'string' ? e.dateWorked.substring(0, 10) : undefined;
    const inPeriod =
      day !== undefined && (!startDate || day >= startDate) && (!endDate || day <= endDate);

    const b = byId.get(parentId) ?? { worked: 0, mine: 0, periodWorked: 0, periodMine: 0 };
    b.worked += hours;
    if (isMine) b.mine += hours;
    if (inPeriod) {
      b.periodWorked += hours;
      if (isMine) b.periodMine += hours;
    }
    byId.set(parentId, b);
  }
  return byId;
}

export interface BuildRowInput {
  type: WorkItemType;
  id: number;
  number: string | null;
  title: string | null;
  assignment: 'primary' | 'secondary';
  projectId: number | null;
  companyId: number | null;
  statusId: number | null;
  statusLabel: string | null;
  isComplete: boolean;
  priorityId: number | null;
  priorityLabel: string | null;
  startDate: string | null;
  dueDate: string | null;
  plannedHours: number;
  /** Autotask's own remaining (Tasks only); undefined/null → computed */
  autotaskRemaining: number | null;
  hours: HoursBucket | undefined;
  withPeriod: boolean;
  now: Date;
}

export function buildRow(input: BuildRowInput): WorkItemRow {
  const worked = round2(input.hours?.worked ?? 0);
  const planned = round2(Math.max(input.plannedHours, 0));
  const useAutotaskRemaining = input.autotaskRemaining !== null && Number.isFinite(input.autotaskRemaining);
  const remaining = input.isComplete
    ? 0
    : useAutotaskRemaining
      ? round2(Math.max(input.autotaskRemaining as number, 0))
      : round2(Math.max(planned - worked, 0));

  let percentComplete: number | null = null;
  if (input.isComplete) {
    percentComplete = 100;
  } else if (useAutotaskRemaining && worked + remaining > 0) {
    percentComplete = Math.round((worked / (worked + remaining)) * 100);
  } else if (planned > 0) {
    percentComplete = Math.min(100, Math.round((worked / planned) * 100));
  }

  const isOverdue =
    !input.isComplete && input.dueDate !== null && new Date(input.dueDate).getTime() < input.now.getTime();

  return {
    type: input.type,
    id: input.id,
    number: input.number,
    title: input.title,
    assignment: input.assignment,
    projectId: input.projectId,
    projectName: null,
    companyId: input.companyId,
    companyName: null,
    statusId: input.statusId,
    statusLabel: input.statusLabel,
    isComplete: input.isComplete,
    priorityId: input.priorityId,
    priorityLabel: input.priorityLabel,
    startDate: input.startDate,
    dueDate: input.dueDate,
    isOverdue,
    plannedHours: planned,
    workedHours: worked,
    workedHoursMine: round2(input.hours?.mine ?? 0),
    ...(input.withPeriod
      ? {
          workedHoursInPeriod: round2(input.hours?.periodWorked ?? 0),
          workedHoursMineInPeriod: round2(input.hours?.periodMine ?? 0)
        }
      : {}),
    remainingHours: remaining,
    remainingSource: useAutotaskRemaining && !input.isComplete ? 'autotask' : 'computed',
    percentComplete,
    isOverBudget: planned > 0 && worked > planned
  };
}

// ============================================
// Service
// ============================================

interface EmailCacheEntry {
  resource: RawResource;
  fetchedAt: number;
}

export class WorkloadService {
  /** tenantKey → (lowercased email → resource). Tenant-scoped to avoid cross-tenant leakage. */
  private readonly emailCache = new Map<string, Map<string, EmailCacheEntry>>();
  private readonly emailCacheTtlMs = 30 * 60 * 1000;
  private readonly maxEmailCacheTenants = 50;

  constructor(
    private readonly data: WorkloadDataSource,
    private readonly picklists: PicklistLookup,
    private readonly companyNames: CompanyNameResolver,
    private readonly logger?: Logger
  ) {}

  /**
   * Who is "me"? Precedence:
   *   1. explicit resourceId argument
   *   2. tenant.currentResourceId (accepted in read mode)
   *   3. tenant.impersonationResourceId (write mode only, kept for compatibility)
   *   4. email argument, then tenant.currentUserEmail → Resources lookup (cached per tenant)
   */
  async resolveResource(
    args: { resourceId?: unknown; email?: unknown },
    tenantContext?: TenantContext,
    tracker?: ApiCallTracker
  ): Promise<ResolvedResource> {
    const explicit = toIntOrNull(args.resourceId);
    if (explicit !== null && explicit > 0) {
      return { id: explicit, name: null, email: null, resolvedBy: 'argument' };
    }
    if (tenantContext?.currentResourceId) {
      return { id: tenantContext.currentResourceId, name: null, email: null, resolvedBy: 'tenant.currentResourceId' };
    }
    if (tenantContext?.impersonationResourceId) {
      return {
        id: tenantContext.impersonationResourceId,
        name: null,
        email: null,
        resolvedBy: 'tenant.impersonationResourceId'
      };
    }

    const email =
      typeof args.email === 'string' && args.email.trim().length > 0
        ? args.email.trim()
        : tenantContext?.currentUserEmail;
    if (!email) {
      throw new Error(
        'Could not determine the Autotask resource. Pass `resourceId` or `email`, or send tenant.currentResourceId / tenant.currentUserEmail.'
      );
    }

    const resource = await this.findResourceByEmail(email, tenantContext, tracker);
    if (!resource) {
      throw new Error(`No Autotask resource found with email "${email}".`);
    }
    return {
      id: resource.id,
      name: `${resource.firstName ?? ''} ${resource.lastName ?? ''}`.trim() || null,
      email: resource.email ?? email,
      resolvedBy: 'email'
    };
  }

  private async findResourceByEmail(
    email: string,
    tenantContext?: TenantContext,
    tracker?: ApiCallTracker
  ): Promise<RawResource | null> {
    const tenantKey = tenantKeyFromContext(tenantContext);
    const normalized = email.toLowerCase();
    const cached = this.emailCache.get(tenantKey)?.get(normalized);
    if (cached && Date.now() - cached.fetchedAt < this.emailCacheTtlMs) {
      tracker?.recordCacheHit('Resources', 'findByEmail');
      return cached.resource;
    }

    const result = await this.data.fetchPaginatedEntity<RawResource>(
      'Resources',
      {
        filter: [{ op: 'eq', field: 'email', value: email }],
        includeFields: ['id', 'firstName', 'lastName', 'email', 'isActive'],
        pageSize: 50,
        MaxRecords: 50
      },
      tenantContext,
      tracker,
      50
    );
    if (result.status === 'INCOMPLETE' && result.cursor) {
      this.data.discardCursor?.(result.cursor);
    }
    const matches = result.items.filter(
      (r) => typeof r?.id === 'number' && (r.email ?? '').toLowerCase() === normalized
    );
    const candidates = matches.length > 0 ? matches : result.items;
    const resource = candidates.find((r) => r.isActive !== false) ?? candidates[0] ?? null;

    if (resource) {
      let tenantCache = this.emailCache.get(tenantKey);
      if (!tenantCache) {
        if (this.emailCache.size >= this.maxEmailCacheTenants) {
          const firstKey = this.emailCache.keys().next().value;
          if (firstKey !== undefined) this.emailCache.delete(firstKey);
        }
        tenantCache = new Map();
        this.emailCache.set(tenantKey, tenantCache);
      }
      tenantCache.set(normalized, { resource, fetchedAt: Date.now() });
    }
    return resource;
  }

  async getWorkload(
    resolved: ResolvedResource,
    options: Omit<WorkloadOptions, 'resourceId'>,
    tenantContext?: TenantContext,
    tracker?: ApiCallTracker
  ): Promise<WorkloadResult> {
    const resourceId = resolved.id;
    const includeTasks = options.includeTasks !== false;
    const includeTickets = options.includeTickets !== false;
    const includeSecondary = options.includeSecondary !== false;
    const statusScope: StatusScope = options.statusScope === 'all' ? 'all' : 'open';
    const startDate = normalizeDate(options.startDate, 'startDate');
    const endDate = normalizeDate(options.endDate, 'endDate');
    if (startDate && endDate && startDate > endDate) {
      throw new Error('startDate must be on or before endDate');
    }
    const withPeriod = startDate !== undefined || endDate !== undefined;
    const now = options.now ?? new Date();
    const warnings: string[] = [];
    let dataComplete = true;

    const markTruncated = (label: string, res: PaginatedFetchResult<unknown>, hint: string): void => {
      dataComplete = false;
      warnings.push(
        `${label}: result truncated (${res.truncationReason ?? 'budget'}, ${res.items.length} of ~${res.totalEstimate}). Totals are partial; ${hint}`
      );
    };

    /** One paginated query. Cursors from truncated runs are discarded (never returned to the caller). */
    const fetchOnce = async <T>(
      entity: string,
      body: Record<string, unknown>,
      maxItems?: number
    ): Promise<PaginatedFetchResult<T>> => {
      const res = await this.data.fetchPaginatedEntity<T>(entity, body, tenantContext, tracker, maxItems);
      if (res.status === 'INCOMPLETE' && res.cursor) {
        this.data.discardCursor?.(res.cursor);
      }
      return res;
    };

    // maxItems only caps the primary work-item queries; capping time entries would silently skew hours.
    const fetchAll = async <T>(
      label: string,
      entity: string,
      body: Record<string, unknown>,
      maxItems?: number
    ): Promise<T[]> => {
      const res = await fetchOnce<T>(entity, body, maxItems);
      if (res.status === 'INCOMPLETE') {
        markTruncated(label, res, "narrow with statusScope='open' or includeSecondary=false.");
      }
      return res.items;
    };

    /**
     * Query `field in ids`, chunked. If a chunk exceeds the pagination budget
     * (e.g. thousands of time entries on long-running tasks), its partial result is
     * dropped and the chunk is re-queried as two halves, each with a fresh budget,
     * until every chunk completes. Only a single id that alone exceeds the budget
     * is reported as partial.
     */
    const fetchByIds = async <T>(
      label: string,
      entity: string,
      field: string,
      ids: number[],
      extraFilter: unknown[] = [],
      includeFields?: string[]
    ): Promise<T[]> => {
      const run = async (part: number[]): Promise<T[]> => {
        const body: Record<string, unknown> = {
          filter: [{ op: 'in', field, value: part }, ...extraFilter],
          pageSize: 500,
          MaxRecords: 500
        };
        if (includeFields) body.includeFields = includeFields;
        const res = await fetchOnce<T>(entity, body);
        if (res.status === 'COMPLETE') {
          return res.items;
        }
        if (part.length > 1) {
          const mid = Math.ceil(part.length / 2);
          this.logger?.info(`WorkloadService: ${label} chunk of ${part.length} ids truncated; splitting`, {
            reason: res.truncationReason
          });
          return [...(await run(part.slice(0, mid))), ...(await run(part.slice(mid)))];
        }
        markTruncated(`${label} (${field}=${part[0]})`, res, 'this single item exceeds the per-query budget (AT_MAX_* env).');
        return res.items;
      };

      const out: T[] = [];
      for (const part of chunk(ids, IN_FILTER_CHUNK_SIZE)) {
        out.push(...(await run(part)));
      }
      return out;
    };

    // ---------- picklists (tenant-specific; degrade gracefully) ----------
    const loadLabels = async (entity: string, field: string): Promise<Map<string, string>> => {
      try {
        return await this.picklists.getLabels(entity, field, tenantContext, tracker);
      } catch (error) {
        warnings.push(
          `Could not load ${entity}.${field} labels (${error instanceof Error ? error.message : 'unknown error'}); showing ids only.`
        );
        return new Map();
      }
    };

    // `notIn` is a documented Autotask REST operator (eq, noteq, ..., in, notIn).
    const completeFilterFor = (completeIds: number[]): unknown[] =>
      statusScope === 'all' ? [] : [{ op: 'notIn', field: 'status', value: completeIds }];

    const rows: WorkItemRow[] = [];

    // ---------- tasks ----------
    if (includeTasks) {
      const [statusLabels, priorityLabels] = await Promise.all([
        loadLabels('Tasks', 'status'),
        loadLabels('Tasks', 'priorityLabel')
      ]);
      const completeIdsFound = findCompleteStatusIds(statusLabels);
      const completeIds = completeIdsFound.length > 0 ? completeIdsFound : [FALLBACK_COMPLETE_STATUS];
      const statusFilter = completeFilterFor(completeIds);

      const primary = await fetchAll<RawTask>(
        'Tasks (primary)',
        'Tasks',
        {
          filter: [{ op: 'eq', field: 'assignedResourceID', value: resourceId }, ...statusFilter],
          pageSize: 500,
          MaxRecords: 500
        },
        options.maxItems
      );
      const assignment = new Map<number, 'primary' | 'secondary'>();
      for (const t of primary) assignment.set(t.id, 'primary');

      let secondary: RawTask[] = [];
      if (includeSecondary) {
        const links = await fetchAll<{ taskID?: number }>('TaskSecondaryResources', 'TaskSecondaryResources', {
          filter: [{ op: 'eq', field: 'resourceID', value: resourceId }],
          includeFields: ['id', 'taskID', 'resourceID'],
          pageSize: 500,
          MaxRecords: 500
        });
        const secondaryIds = [
          ...new Set(links.map((l) => toIntOrNull(l.taskID)).filter((id): id is number => id !== null))
        ].filter((id) => !assignment.has(id));
        secondary = await fetchByIds<RawTask>('Tasks (secondary)', 'Tasks', 'id', secondaryIds, statusFilter);
        for (const t of secondary) if (!assignment.has(t.id)) assignment.set(t.id, 'secondary');
      }

      const tasks = dedupeById([...primary, ...secondary]);
      const entries = await fetchByIds<RawTimeEntry>(
        'TimeEntries (tasks)',
        'TimeEntries',
        'taskID',
        tasks.map((t) => t.id),
        [],
        TIME_ENTRY_FIELDS
      );
      const hours = aggregateTimeEntries(entries, 'taskID', resourceId, startDate, endDate);

      for (const t of tasks) {
        const statusId = toIntOrNull(t.status);
        const priorityId = toIntOrNull(t.priorityLabel);
        rows.push(
          buildRow({
            type: 'task',
            id: t.id,
            number: (t.taskNumber as string | undefined) ?? null,
            title: t.title ?? null,
            assignment: assignment.get(t.id) ?? 'primary',
            projectId: toIntOrNull(t.projectID),
            companyId: null,
            statusId,
            statusLabel: statusId !== null ? statusLabels.get(String(statusId)) ?? null : null,
            isComplete: statusId !== null && completeIds.includes(statusId),
            priorityId,
            priorityLabel:
              priorityId !== null
                ? priorityLabels.get(String(priorityId)) ?? null
                : typeof t.priorityLabel === 'string'
                  ? t.priorityLabel
                  : null,
            startDate: t.startDateTime ?? null,
            dueDate: t.endDateTime ?? null,
            plannedHours: toNumber(t.estimatedHours),
            autotaskRemaining: t.remainingHours === undefined || t.remainingHours === null ? null : toNumber(t.remainingHours),
            hours: hours.get(t.id),
            withPeriod,
            now
          })
        );
      }
    }

    // ---------- tickets ----------
    if (includeTickets) {
      const [statusLabels, priorityLabels] = await Promise.all([
        loadLabels('Tickets', 'status'),
        loadLabels('Tickets', 'priority')
      ]);
      const completeIdsFound = findCompleteStatusIds(statusLabels);
      const completeIds = completeIdsFound.length > 0 ? completeIdsFound : [FALLBACK_COMPLETE_STATUS];
      const statusFilter = completeFilterFor(completeIds);

      const primary = await fetchAll<RawTicket>(
        'Tickets (primary)',
        'Tickets',
        {
          filter: [{ op: 'eq', field: 'assignedResourceID', value: resourceId }, ...statusFilter],
          pageSize: 500,
          MaxRecords: 500
        },
        options.maxItems
      );
      const assignment = new Map<number, 'primary' | 'secondary'>();
      for (const t of primary) assignment.set(t.id, 'primary');

      let secondary: RawTicket[] = [];
      if (includeSecondary) {
        const links = await fetchAll<{ ticketID?: number }>(
          'TicketSecondaryResources',
          'TicketSecondaryResources',
          {
            filter: [{ op: 'eq', field: 'resourceID', value: resourceId }],
            includeFields: ['id', 'ticketID', 'resourceID'],
            pageSize: 500,
            MaxRecords: 500
          }
        );
        const secondaryIds = [
          ...new Set(links.map((l) => toIntOrNull(l.ticketID)).filter((id): id is number => id !== null))
        ].filter((id) => !assignment.has(id));
        secondary = await fetchByIds<RawTicket>('Tickets (secondary)', 'Tickets', 'id', secondaryIds, statusFilter);
        for (const t of secondary) if (!assignment.has(t.id)) assignment.set(t.id, 'secondary');
      }

      const tickets = dedupeById([...primary, ...secondary]);
      const entries = await fetchByIds<RawTimeEntry>(
        'TimeEntries (tickets)',
        'TimeEntries',
        'ticketID',
        tickets.map((t) => t.id),
        [],
        TIME_ENTRY_FIELDS
      );
      const hours = aggregateTimeEntries(entries, 'ticketID', resourceId, startDate, endDate);

      for (const t of tickets) {
        const statusId = toIntOrNull(t.status);
        const priorityId = toIntOrNull(t.priority);
        rows.push(
          buildRow({
            type: 'ticket',
            id: t.id,
            number: t.ticketNumber ?? null,
            title: t.title ?? null,
            assignment: assignment.get(t.id) ?? 'primary',
            projectId: toIntOrNull(t.projectID),
            companyId: toIntOrNull(t.companyID),
            statusId,
            statusLabel: statusId !== null ? statusLabels.get(String(statusId)) ?? null : null,
            isComplete: statusId !== null && completeIds.includes(statusId),
            priorityId,
            priorityLabel: priorityId !== null ? priorityLabels.get(String(priorityId)) ?? null : null,
            startDate: t.createDate ?? null,
            dueDate: t.dueDateTime ?? null,
            plannedHours: toNumber(t.estimatedHours),
            autotaskRemaining: null,
            hours: hours.get(t.id),
            withPeriod,
            now
          })
        );
      }
    }

    await this.attachNames(rows, tenantContext, tracker, warnings, (label, entity, field, ids, includeFields) =>
      fetchByIds(label, entity, field, ids, [], includeFields)
    );

    rows.sort(compareRows);

    return {
      resource: {
        id: resolved.id,
        name: resolved.name,
        email: resolved.email,
        resolvedBy: resolved.resolvedBy
      },
      filters: {
        includeTasks,
        includeTickets,
        includeSecondary,
        statusScope,
        startDate: startDate ?? null,
        endDate: endDate ?? null
      },
      rows,
      summary: summarize(rows, withPeriod),
      dataComplete,
      warnings,
      generatedAt: now.toISOString()
    };
  }

  /** Project names (batched `in` query) and company names (tenant-scoped MappingService). */
  private async attachNames(
    rows: WorkItemRow[],
    tenantContext: TenantContext | undefined,
    tracker: ApiCallTracker | undefined,
    warnings: string[],
    fetchByIds: (
      label: string,
      entity: string,
      field: string,
      ids: number[],
      includeFields?: string[]
    ) => Promise<any[]>
  ): Promise<void> {
    const projectIds = [...new Set(rows.map((r) => r.projectId).filter((id): id is number => id !== null))];
    if (projectIds.length > 0) {
      try {
        const projects = await fetchByIds('Projects', 'Projects', 'id', projectIds, [
          'id',
          'projectName',
          'companyID'
        ]);
        const byId = new Map<number, { projectName?: string; companyID?: number }>();
        for (const p of projects) byId.set(p.id, p);
        for (const row of rows) {
          if (row.projectId === null) continue;
          const p = byId.get(row.projectId);
          if (!p) continue;
          row.projectName = p.projectName ?? null;
          if (row.companyId === null && typeof p.companyID === 'number') row.companyId = p.companyID;
        }
      } catch (error) {
        warnings.push(`Could not load project names (${error instanceof Error ? error.message : 'unknown error'}).`);
      }
    }

    const companyIds = [...new Set(rows.map((r) => r.companyId).filter((id): id is number => id !== null))];
    if (companyIds.length > 0) {
      try {
        const names = await this.companyNames.getCompanyNames(companyIds, tenantContext, tracker);
        const byId = new Map<number, string | null>();
        companyIds.forEach((id, i) => byId.set(id, names[i] ?? null));
        for (const row of rows) {
          if (row.companyId !== null) row.companyName = byId.get(row.companyId) ?? null;
        }
      } catch (error) {
        this.logger?.warn('WorkloadService: company name lookup failed', { error });
        warnings.push('Could not load company names.');
      }
    }
  }
}

function dedupeById<T extends { id: number }>(items: T[]): T[] {
  const seen = new Set<number>();
  const out: T[] = [];
  for (const item of items) {
    if (typeof item?.id !== 'number' || seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

/** Overdue first, then by due date (nulls last), then type/id for stability. */
function compareRows(a: WorkItemRow, b: WorkItemRow): number {
  if (a.isOverdue !== b.isOverdue) return a.isOverdue ? -1 : 1;
  const ad = a.dueDate ? new Date(a.dueDate).getTime() : Number.POSITIVE_INFINITY;
  const bd = b.dueDate ? new Date(b.dueDate).getTime() : Number.POSITIVE_INFINITY;
  if (ad !== bd) return ad - bd;
  if (a.type !== b.type) return a.type < b.type ? -1 : 1;
  return a.id - b.id;
}
