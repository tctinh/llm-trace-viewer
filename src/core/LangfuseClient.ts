import {
  Trace,
  TraceWithObservations,
  Observation,
  PaginatedResponse,
  TraceFilter,
} from '../types';
import {
  OBSERVATION_FIELD_GROUPS,
  ObservationV2Row,
  rowsToTrace,
  rowsToTraces,
  toObservation,
} from './observationsV2';

/**
 * Observations API v2 is the only real-time read path since Langfuse removed the
 * v1 `observations`, `traces` and `sessions` endpoints from Cloud on 2026-11-16
 * (those now answer HTTP 410). Traces are rebuilt client-side by grouping rows
 * on `traceId`.
 * @see https://langfuse.com/faq/all/deprecated-api-migration
 */
interface ObservationV2Response {
  data: ObservationV2Row[];
  meta?: { cursor?: string | null };
}

interface ObservationQuery {
  fromStartTime?: string;
  toStartTime?: string;
  traceId?: string;
  name?: string;
  userId?: string;
  sessionId?: string;
  /** Structured v2 filter conditions (e.g. tags, or a lookup by observation id). */
  filter?: Array<Record<string, unknown>>;
  /** Stops paging early once enough rows were collected; keeps list views cheap. */
  stopWhen?: (rows: ObservationV2Row[]) => boolean;
}

interface ProjectInfo {
  id: string;
  name: string;
}

interface RetryOptions {
  maxRetries: number;
  baseDelayMs: number;
}

/** Upper bound on observation pages per query, so a bad cursor can never loop forever. */
const MAX_OBSERVATION_PAGES = 10;

/** v2 requires a bounded range; 2020-01-01 is the earliest instant it indexes. */
const OBSERVATION_SEARCH_FLOOR = '2020-01-01T00:00:00.000Z';
/** Default window for trace listings when the caller supplies none. */
const DEFAULT_LIST_LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000;
const OBSERVATION_PAGE_SIZE = 100;
/** v2 allows up to 1000 rows per page; used for single-trace queries. */
const OBSERVATION_TRACE_PAGE_SIZE = 1000;
export class LangfuseClient {
  readonly baseUrl: string;
  private readonly authHeader: string;
  private projectId: string | null = null;
  private readonly requestTimeout: number = 60000;
  private readonly retryOptions: RetryOptions = { maxRetries: 2, baseDelayMs: 1000 };

  constructor(baseUrl: string, publicKey: string, secretKey: string) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.authHeader = 'Basic ' + Buffer.from(`${publicKey}:${secretKey}`).toString('base64');
  }

  private async sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  private async request<T>(endpoint: string, options: RequestInit = {}): Promise<T> {
    const url = `${this.baseUrl}/api/public${endpoint}`;
    let lastError: Error | null = null;

    for (let attempt = 0; attempt <= this.retryOptions.maxRetries; attempt++) {
      if (attempt > 0) {
        const delay = this.retryOptions.baseDelayMs * Math.pow(2, attempt - 1);
        await this.sleep(delay);
      }

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), this.requestTimeout);

      try {
        const response = await fetch(url, {
          ...options,
          signal: controller.signal,
          headers: {
            'Authorization': this.authHeader,
            'Content-Type': 'application/json',
            'Accept': 'application/json',
            ...options.headers,
          },
        });

        clearTimeout(timeoutId);

        if (response.status === 500 || response.status === 502 || response.status === 503) {
          const errorText = await response.text().catch(() => 'Server error');
          lastError = new Error(`Server error (${response.status}): ${errorText.slice(0, 200)}`);
          if (attempt < this.retryOptions.maxRetries) {
            continue;
          }
          throw lastError;
        }

        if (!response.ok) {
          const errorText = await response.text().catch(() => 'Unknown error');
          throw new Error(`Langfuse API error (${response.status}): ${errorText.slice(0, 200)}`);
        }

        return response.json() as Promise<T>;
      } catch (error) {
        clearTimeout(timeoutId);
        
        if (error instanceof Error && error.name === 'AbortError') {
          lastError = new Error(`Request timeout after ${this.requestTimeout / 1000}s - try reducing page size or date range`);
          if (attempt < this.retryOptions.maxRetries) {
            continue;
          }
          throw lastError;
        }
        
        if (error instanceof Error && (error.message.includes('fetch') || error.message.includes('network'))) {
          lastError = error;
          if (attempt < this.retryOptions.maxRetries) {
            continue;
          }
        }
        
        throw error;
      }
    }

    throw lastError || new Error('Request failed after retries');
  }

  async healthCheck(): Promise<boolean> {
    try {
      const result = await this.request<{ status: string } | { version: string }>('/health');
      return 'status' in result || 'version' in result;
    } catch {
      return false;
    }
  }

  async getProjects(): Promise<ProjectInfo[]> {
    try {
      const result = await this.request<{ data: ProjectInfo[] }>('/projects');
      return result.data || [];
    } catch {
      return [];
    }
  }

  async getProjectId(): Promise<string | null> {
    if (this.projectId) {
      return this.projectId;
    }
    
    const projects = await this.getProjects();
    if (projects.length > 0) {
      this.projectId = projects[0].id;
    }
    return this.projectId;
  }

  setProjectId(projectId: string): void {
    this.projectId = projectId;
  }

  /**
   * Lists trace overviews for a bounded time window.
   *
   * The v1 trace list is gone, so rows come from Observations API v2 and are
   * grouped per traceId afterwards. Paging stops as soon as `limit` distinct
   * traces are known or the API runs out of cursors.
   */
  async getTraces(
    filter?: TraceFilter,
    page: number = 1,
    limit: number = 20
  ): Promise<PaginatedResponse<Trace>> {
    const safeLimit = Math.min(limit, 50);
    const now = new Date();
    // Always bounded: an unbounded v2 query scans everything since 2020.
    const fromStartTime = filter?.fromTimestamp
      ?? new Date(now.getTime() - DEFAULT_LIST_LOOKBACK_MS).toISOString();
    const toStartTime = filter?.toTimestamp ?? now.toISOString();

    // Filters go to the API, not to a post-filter: an early-paging stop plus a
    // client-side filter would return nothing whenever the match is not in the
    // first page.
    const conditions: Array<Record<string, unknown>> = [];
    if (filter?.tags && filter.tags.length > 0) {
      conditions.push({ type: 'arrayOptions', column: 'tags', operator: 'any of', value: filter.tags });
    }
    if (filter?.name) {
      conditions.push({ type: 'string', column: 'traceName', operator: 'contains', value: filter.name });
    }

    // One extra trace is fetched because paging can stop mid-trace: the boundary
    // trace is dropped rather than shown with half of its observations.
    const rows = await this.fetchObservationRows({
      fromStartTime,
      toStartTime,
      userId: filter?.userId,
      sessionId: filter?.sessionId,
      filter: conditions.length > 0 ? conditions : undefined,
      stopWhen: (collected) => new Set(
        collected.map((row) => row.traceId).filter(Boolean)
      ).size >= safeLimit + 1,
    });

    const traces = rowsToTraces(rows).slice(0, safeLimit);

    return {
      data: traces,
      meta: {
        // Cursor pagination has no page count; the tree loads older ranges instead.
        page,
        limit: safeLimit,
        totalItems: traces.length,
        totalPages: 1,
      },
    };
  }

  /**
   * Loads a single trace with all of its observations.
   *
   * Deliberately unbounded in time: the caller only knows a trace id, and a
   * traceId-filtered query is cheap. Every page is drained because a trace's
   * observations can straddle page boundaries.
   */
  async getTrace(traceId: string): Promise<TraceWithObservations> {
    const rows = await this.fetchObservationRows({ traceId });
    if (rows.length === 0) {
      throw new Error(`Trace ${traceId} has no observations`);
    }
    return rowsToTrace(traceId, rows);
  }

  async getObservations(
    traceId?: string,
    page: number = 1,
    limit: number = 50
  ): Promise<PaginatedResponse<Observation>> {
    const safeLimit = Math.min(limit, 100);
    const now = new Date();
    const rows = await this.fetchObservationRows({
      traceId,
      // Without a trace id the query needs a bounded window to stay cheap.
      fromStartTime: traceId
        ? undefined
        : new Date(now.getTime() - DEFAULT_LIST_LOOKBACK_MS).toISOString(),
      toStartTime: traceId ? undefined : now.toISOString(),
      stopWhen: (collected) => collected.length >= safeLimit,
    });
    const observations = rows.slice(0, safeLimit).map(toObservation);

    return {
      data: observations,
      meta: {
        page,
        limit: safeLimit,
        totalItems: observations.length,
        totalPages: 1,
      },
    };
  }

  /**
   * v2 has no single-observation getter: rows are filtered by the `id` column
   * instead, with the required bounded time range.
   */
  async getObservation(observationId: string): Promise<Observation> {
    const rows = await this.fetchObservationRows({
      fromStartTime: OBSERVATION_SEARCH_FLOOR,
      toStartTime: new Date().toISOString(),
      filter: [{ type: 'string', column: 'id', operator: '=', value: observationId }],
      stopWhen: (collected) => collected.some((row) => row.id === observationId),
    });
    const match = rows.find((row) => row.id === observationId);
    if (!match) {
      throw new Error(`Observation ${observationId} not found`);
    }
    return toObservation(match);
  }

  /**
   * Drains `GET /api/public/v2/observations` for one query.
   *
   * A page may be empty or short while `meta.cursor` is still present, so the
   * loop continues on the cursor rather than on the row count, and stops on a
   * repeated cursor (defensive) or after MAX_OBSERVATION_PAGES.
   */
  private async fetchObservationRows(query: ObservationQuery): Promise<ObservationV2Row[]> {
    const rows: ObservationV2Row[] = [];
    const seenIds = new Set<string>();
    const seenCursors = new Set<string>();
    let cursor: string | undefined;

    for (let page = 0; page < MAX_OBSERVATION_PAGES; page++) {
      const params = new URLSearchParams();
      params.set('fields', OBSERVATION_FIELD_GROUPS);
      // One trace can hold thousands of observations; list scans stay small.
      params.set('limit', String(query.traceId ? OBSERVATION_TRACE_PAGE_SIZE : OBSERVATION_PAGE_SIZE));
      if (query.fromStartTime) { params.set('fromStartTime', query.fromStartTime); }
      if (query.toStartTime) { params.set('toStartTime', query.toStartTime); }
      if (query.traceId) { params.set('traceId', query.traceId); }
      if (query.name) { params.set('name', query.name); }
      if (query.userId) { params.set('userId', query.userId); }
      if (query.sessionId) { params.set('sessionId', query.sessionId); }
      if (query.filter) { params.set('filter', JSON.stringify(query.filter)); }
      if (cursor) { params.set('cursor', cursor); }

      const response = await this.request<ObservationV2Response>(`/v2/observations?${params.toString()}`);
      for (const row of response.data ?? []) {
        // Cursors over a non-unique sort key can repeat a row across pages.
        if (seenIds.has(row.id)) {
          continue;
        }
        seenIds.add(row.id);
        rows.push(row);
      }

      cursor = response.meta?.cursor ?? undefined;
      if (!cursor || seenCursors.has(cursor)) {
        break;
      }
      seenCursors.add(cursor);
      if (query.stopWhen?.(rows)) {
        break;
      }
    }

    return rows;
  }

  getTraceUrl(traceId: string): string {
    const projectPath = this.projectId ? `/project/${this.projectId}` : '';
    return `${this.baseUrl}${projectPath}/traces/${traceId}`;
  }
}
