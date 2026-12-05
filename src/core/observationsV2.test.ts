import assert from 'node:assert/strict';
import test from 'node:test';
import { ObservationV2Row, parseIoAsJson, rowsToTrace, rowsToTraces } from './observationsV2';

function row(overrides: Partial<ObservationV2Row>): ObservationV2Row {
  return {
    id: 'obs-1',
    traceId: 'trace-1',
    startTime: '2026-01-01T00:00:00.000Z',
    endTime: '2026-01-01T00:00:02.000Z',
    type: 'SPAN',
    ...overrides,
  };
}

test('parseIoAsJson parses JSON strings and leaves plain text alone', () => {
  assert.deepEqual(parseIoAsJson('{"q":1}'), { q: 1 });
  assert.equal(parseIoAsJson('not json'), 'not json');
  assert.equal(parseIoAsJson(undefined), null);
});

test('rowsToTraces groups rows per traceId, newest first', () => {
  const traces = rowsToTraces([
    row({ id: 'a', traceId: 'trace-1', isRootObservation: true, traceName: 'chat', tags: ['t'] }),
    row({ id: 'b', traceId: 'trace-1', startTime: '2026-01-01T00:00:01.000Z' }),
    row({ id: 'c', traceId: 'trace-2', startTime: '2026-01-01T01:00:00.000Z', traceName: 'later' }),
  ]);

  assert.equal(traces.length, 2);
  assert.equal(traces[0].id, 'trace-2');
  const first = traces.find(trace => trace.id === 'trace-1');
  assert.equal(first?.name, 'chat');
  assert.deepEqual(first?.tags, ['t']);
  assert.equal(first?.timestamp, '2026-01-01T00:00:00.000Z');
});

test('rowsToTrace maps usage, cost and IO', () => {
  const trace = rowsToTrace('trace-1', [
    row({ id: 'root', isRootObservation: true, input: '{"q":1}', output: 'done' }),
    row({
      id: 'gen',
      parentObservationId: 'root',
      type: 'GENERATION',
      model: 'gpt-4o',
      usageDetails: { input: 10, output: 5 },
      costDetails: { total: 0.25 },
    }),
  ]);

  assert.equal(trace.observations.length, 2);
  assert.deepEqual(trace.observations[0].input, { q: 1 });
  assert.deepEqual(trace.observations[1].usage, { input: 10, output: 5, total: 15 });
  assert.deepEqual(trace.observations[1].costDetails, { total: 0.25 });
  assert.equal(trace.observations[1].model, 'gpt-4o');
});

test('rowsToTraces skips rows without a traceId', () => {
  assert.deepEqual(rowsToTraces([row({ traceId: null })]), []);
});

test('costDetails keeps API values instead of adding a second total', () => {
  const trace = rowsToTrace('trace-1', [
    row({ id: 'gen', costDetails: { input: 1, output: 2 }, totalCost: 3 }),
  ]);
  assert.deepEqual(trace.observations[0].costDetails, { input: 1, output: 2 });
});

test('a synthesized total is added only when costDetails is empty', () => {
  const trace = rowsToTrace('trace-1', [row({ id: 'gen', totalCost: 3 })]);
  assert.deepEqual(trace.observations[0].costDetails, { total: 3 });
});

test('rowsToTrace throws when there are no rows', () => {
  assert.throws(() => rowsToTrace('missing', []), /No observations/);
});

test('the trace public flag comes from the row', () => {
  const traces = rowsToTraces([row({ public: true })]);
  assert.equal(traces[0].public, true);
});
