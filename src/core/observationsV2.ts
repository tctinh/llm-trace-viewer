import {
  Observation,
  ObservationLevel,
  ObservationType,
  ObservationUsage,
  Trace,
  TraceWithObservations,
} from '../types';

/**
 * Row shape returned by `GET /api/public/v2/observations` when the field groups
 * `core,basic,time,io,metadata,model,usage,prompt,trace_context` are requested.
 * Fields of unrequested groups are absent, so everything but the core fields is
 * optional here.
 */
export interface ObservationV2Row {
  id: string;
  traceId?: string | null;
  startTime: string;
  endTime?: string | null;
  projectId?: string;
  parentObservationId?: string | null;
  type?: string;
  isRootObservation?: boolean | null;
  name?: string | null;
  level?: string | null;
  statusMessage?: string | null;
  version?: string | null;
  environment?: string | null;
  userId?: string | null;
  sessionId?: string | null;
  completionStartTime?: string | null;
  input?: unknown;
  output?: unknown;
  metadata?: Record<string, unknown> | null;
  model?: string | null;
  usageDetails?: Record<string, number> | null;
  costDetails?: Record<string, number> | null;
  totalCost?: number | string | null;
  promptId?: string | null;
  promptName?: string | null;
  promptVersion?: number | null;
  tags?: string[] | null;
  release?: string | null;
  public?: boolean | null;
  traceName?: string | null;
}

/**
 * Field groups needed to rebuild the trace tree and the IO/detail views.
 *
 * shortcut: `metadata` values come back truncated at 200 chars (the API needs
 * `expandMetadata=<keys>` for full values), accept until someone reports cut
 * metadata.
 */
export const OBSERVATION_FIELD_GROUPS =
  'core,basic,time,io,metadata,model,usage,prompt,trace_context';

/** v2 returns input/output as raw strings; the v1 endpoints parsed them for us. */
export function parseIoAsJson(value: unknown): unknown {
  if (typeof value !== 'string') {
    return value ?? null;
  }
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function toNumber(value: unknown): number | null {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function toUsage(details: Record<string, number> | null | undefined): ObservationUsage | null {
  if (!details) {
    return null;
  }
  const input = toNumber(details.input);
  const output = toNumber(details.output);
  const total = toNumber(details.total)
    ?? (input !== null || output !== null ? (input ?? 0) + (output ?? 0) : null);
  if (input === null && output === null && total === null) {
    return null;
  }
  return { input, output, total };
}

function toCostDetails(row: ObservationV2Row): Record<string, number> | null {
  const details: Record<string, number> = {};
  for (const [key, value] of Object.entries(row.costDetails ?? {})) {
    const parsed = toNumber(value);
    if (parsed !== null) {
      details[key] = parsed;
    }
  }
  // Consumers sum every value, so a synthesized total is only safe when it is
  // the single entry; otherwise it would double-count.
  const totalCost = toNumber(row.totalCost);
  if (totalCost !== null && Object.keys(details).length === 0) {
    details.total = totalCost;
  }
  return Object.keys(details).length > 0 ? details : null;
}

export function toObservation(row: ObservationV2Row): Observation {
  return {
    id: row.id,
    traceId: row.traceId ?? '',
    type: (row.type ?? 'SPAN') as ObservationType,
    name: row.name ?? null,
    startTime: row.startTime,
    endTime: row.endTime ?? null,
    parentObservationId: row.parentObservationId ?? null,
    input: parseIoAsJson(row.input),
    output: parseIoAsJson(row.output),
    metadata: row.metadata ?? {},
    level: (row.level ?? 'DEFAULT') as ObservationLevel,
    model: row.model ?? null,
    usage: toUsage(row.usageDetails),
    costDetails: toCostDetails(row),
    statusMessage: row.statusMessage ?? null,
    completionStartTime: row.completionStartTime ?? null,
    promptId: row.promptId ?? null,
    promptName: row.promptName ?? null,
    promptVersion: row.promptVersion ?? null,
  };
}

/**
 * v2 exposes no trace-level input/output, so the trace header shows the root
 * observation's IO instead of whatever `trace.update(...)` stored.
 *
 * Picks the observation that represents the trace itself: the SDK-marked root,
 * otherwise an observation without a resolvable parent, otherwise the earliest.
 */
function pickRootRow(rows: ObservationV2Row[]): ObservationV2Row | undefined {
  const byId = new Set(rows.map((row) => row.id));
  return (
    rows.find((row) => row.isRootObservation === true)
    ?? rows.find((row) => !row.parentObservationId || !byId.has(row.parentObservationId))
    ?? [...rows].sort((a, b) => Date.parse(a.startTime) - Date.parse(b.startTime))[0]
  );
}

/** Groups observation rows by traceId and rebuilds the trace objects the UI renders. */
export function rowsToTraces(rows: ObservationV2Row[]): Trace[] {
  const groups = new Map<string, ObservationV2Row[]>();
  for (const row of rows) {
    if (!row.traceId) {
      continue;
    }
    const group = groups.get(row.traceId);
    if (group) {
      group.push(row);
    } else {
      groups.set(row.traceId, [row]);
    }
  }

  const traces: Trace[] = [];
  for (const [traceId, group] of groups) {
    const root = pickRootRow(group);
    const first = group[0];
    const startTimes = group
      .map((row) => Date.parse(row.startTime))
      .filter((time) => Number.isFinite(time));
    traces.push({
      id: traceId,
      name: root?.traceName ?? first.traceName ?? root?.name ?? null,
      timestamp: startTimes.length > 0
        ? new Date(Math.min(...startTimes)).toISOString()
        : first.startTime,
      input: parseIoAsJson(root?.input),
      output: parseIoAsJson(root?.output),
      metadata: root?.metadata ?? {},
      tags: first.tags ?? [],
      userId: first.userId ?? null,
      sessionId: first.sessionId ?? null,
      release: first.release ?? null,
      version: root?.version ?? null,
      environment: first.environment ?? null,
      public: first.public === true,
      projectId: first.projectId,
    });
  }

  return traces.sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
}

/**
 * Rebuilds one trace and all of its observations. Grouping happens on the caller
 * side because a trace's observations can span several API pages.
 */
export function rowsToTrace(traceId: string, rows: ObservationV2Row[]): TraceWithObservations {
  const trace = rowsToTraces(rows)[0];
  if (!trace) {
    throw new Error(`No observations for trace ${traceId}`);
  }
  return { ...trace, observations: rows.map(toObservation) };
}
