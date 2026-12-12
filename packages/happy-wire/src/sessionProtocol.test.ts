import { describe, expect, it } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import {
  createEnvelope,
  SESSION_TURN_FAILURE_REASONS,
  sessionEnvelopeSchema,
  sessionEventSchema,
  type SessionEvent,
} from './sessionProtocol';

describe('session protocol schemas', () => {
  it('accepts all supported event types', () => {
    const events: SessionEvent[] = [
      { t: 'text', text: 'hello' },
      { t: 'text', text: 'thinking', thinking: true },
      { t: 'service', text: '**Service:** restarting MCP bridge' },
      {
        t: 'tool-call-start',
        call: 'call-1',
        name: 'CodexBash',
        title: 'Run `ls`',
        description: 'Run `ls -la` in the repo root',
        args: { command: 'ls -la' },
      },
      { t: 'tool-call-end', call: 'call-1' },
      // specs/20260815-chat-tool-result-image-render — a tool_result (e.g.
      // Read on a .png) carries base64 image blocks; they ride inline on the
      // same tool-call-end event that already reports the call finished.
      {
        t: 'tool-call-end',
        call: 'call-2',
        images: [{ mediaType: 'image/png', data: 'AAA' }],
      },
      // chat-tool-output-streaming Phase 3 — daemon streams stdout/stderr
      // chunks while a long-running Bash MCP call is in flight.
      { t: 'tool-call-progress', call: 'call-1', stream: 'stdout', lines: ['build started', '...'] },
      { t: 'tool-call-progress', call: 'call-1', stream: 'stderr', lines: ['warning: deprecated API'] },
      { t: 'file', ref: 'upload-1', name: 'report.txt', size: 1024, mimeType: 'text/plain' },
      {
        t: 'file',
        ref: 'upload-2',
        name: 'image.png',
        size: 2048,
        mimeType: 'image/png',
        image: { thumbhash: 'abc', width: 100, height: 80 },
      },
      { t: 'turn-start' },
      { t: 'start', title: 'Research agent' },
            { t: 'turn-end', status: 'completed' },
            { t: 'stop' },
            {
                t: 'difficulty-routing',
                result: {
                    version: 1,
                    clientRequestId: 'client-1',
                    mode: 'auto',
                    policyVersion: 'org-shared-difficulty-routing.v1',
                    policyRevision: 3,
                    model: 'claude-opus-5',
                    effort: 'high',
                    difficulty: 'hard',
                    classifierSource: 'p2-org-shared',
                    remoteStatus: 'ok',
                    classifierRevision: 'hf-commit',
                },
            },
    ];

    for (const event of events) {
      expect(sessionEventSchema.safeParse(event).success).toBe(true);
    }
  });

  // Saycode specs/channel-turn-failure-reasons — R2·R8: a failed turn may name why, as a closed code.
  it('carries a closed failure reason and a usage-limit reset time on turn-end', () => {
    expect(sessionEventSchema.parse({ t: 'turn-end', status: 'failed', failureReason: 'usage_limit', resetsAt: 1765000000 }))
      .toEqual({ t: 'turn-end', status: 'failed', failureReason: 'usage_limit', resetsAt: 1765000000 });
    for (const reason of SESSION_TURN_FAILURE_REASONS) {
      expect(sessionEventSchema.parse({ t: 'turn-end', status: 'failed', failureReason: reason })).toMatchObject({ failureReason: reason });
    }
  });

  it('keeps a turn-end whose failure fields it does not understand, without them', () => {
    // A newer runtime may add a reason. Dropping the whole terminal would leave the turn open forever.
    expect(sessionEventSchema.parse({ t: 'turn-end', status: 'failed', failureReason: 'some_future_reason', resetsAt: 'soon' }))
      .toEqual({ t: 'turn-end', status: 'failed' });
    expect(sessionEventSchema.parse({ t: 'turn-end', status: 'failed', failureReason: 'usage_limit', resetsAt: 1.5 }))
      .toEqual({ t: 'turn-end', status: 'failed', failureReason: 'usage_limit' });
  });

  it('rejects malformed events', () => {
    expect(sessionEventSchema.safeParse({ t: 'tool-call-start', call: '1' }).success).toBe(false);
    expect(sessionEventSchema.safeParse({ t: 'file', ref: 'x', name: 'x' }).success).toBe(false);
    expect(sessionEventSchema.safeParse({ t: 'file', ref: 'x', name: 'x', size: 1, image: { width: 10, height: 10 } }).success).toBe(false);
    expect(sessionEventSchema.safeParse({ t: 'turn-end' }).success).toBe(false);
    expect(sessionEventSchema.safeParse({ t: 'turn-end', status: 'canceled' }).success).toBe(false);
    expect(sessionEventSchema.safeParse({ t: 'start', title: 1 }).success).toBe(false);
    expect(sessionEventSchema.safeParse({ t: 'service' }).success).toBe(false);
    expect(sessionEventSchema.safeParse({ t: 'not-real' }).success).toBe(false);
    // tool-call-progress: stream restricted to stdout/stderr; lines required
    expect(sessionEventSchema.safeParse({ t: 'tool-call-progress', call: 'c1', stream: 'mixed', lines: ['x'] }).success).toBe(false);
    expect(sessionEventSchema.safeParse({ t: 'tool-call-progress', call: 'c1', stream: 'stdout' }).success).toBe(false);
    expect(sessionEventSchema.safeParse({ t: 'tool-call-progress', stream: 'stdout', lines: ['x'] }).success).toBe(false);
  });

  it('validates envelopes that include turn/subagent', () => {
    const subagent = createId();
    const envelope = {
      id: 'msg-1',
      time: 1234,
      role: 'agent' as const,
      turn: 'turn-1',
      subagent,
      ev: { t: 'text', text: 'hello' } as const,
    };

    const parsed = sessionEnvelopeSchema.safeParse(envelope);
    expect(parsed.success).toBe(true);
  });

  it('rejects session role envelopes for text events', () => {
    const parsed = sessionEnvelopeSchema.safeParse({
      id: 'msg-session-1',
      role: 'session',
      ev: { t: 'text', text: 'shadow copy of user message' },
    });

    expect(parsed.success).toBe(false);
  });

  it('rejects service from non-agent role', () => {
    const parsed = sessionEnvelopeSchema.safeParse({
      id: 'msg-2',
      role: 'user',
      ev: { t: 'service', text: 'internal event' },
    });

    expect(parsed.success).toBe(false);
  });

  it('accepts difficulty-routing as a session-owned event', () => {
    const parsed = sessionEnvelopeSchema.safeParse({
      id: 'difficulty-routing-1',
      time: 1234,
      role: 'session',
      ev: {
        t: 'difficulty-routing',
        result: {
          version: 1,
          clientRequestId: 'client-1',
          mode: 'auto',
          policyVersion: 'org-shared-difficulty-routing.v1',
          policyRevision: null,
          model: 'gpt-5.6-terra',
          effort: 'high',
          difficulty: 'routine',
          classifierSource: 'fallback-p1',
          remoteStatus: 'not-ready',
        },
      },
    });

    expect(parsed.success).toBe(true);
  });

  it('accepts the additive v2 routing fields alongside every v1 field', () => {
    const parsed = sessionEnvelopeSchema.safeParse({
      id: 'difficulty-routing-2',
      time: 1234,
      role: 'session',
      ev: {
        t: 'difficulty-routing',
        result: {
          version: 1,
          clientRequestId: 'client-1',
          mode: 'auto',
          policyVersion: 'org-shared-difficulty-routing.v1',
          policyRevision: 7,
          model: 'claude-opus-5',
          effort: 'high',
          difficulty: 'hard',
          classifierSource: 'p1-local',
          stage: 'applied',
          revision: 12,
          evidence: 'engine-applied',
          executionId: 'exec-1',
          clientRequestIds: ['client-1', 'client-2'],
          candidateDifficulty: 'trivial',
          baseRoute: { difficulty: 'hard', model: 'claude-opus-5', effort: 'high' },
          temporaryEscalation: false,
          decisionReasons: ['sticky-floor-maintained'],
          providerConfirmedModel: 'claude-opus-5',
        },
      },
    });

    expect(parsed.success).toBe(true);
  });

  it('still accepts a v1 event that carries none of the v2 fields', () => {
    const parsed = sessionEnvelopeSchema.safeParse({
      id: 'difficulty-routing-3',
      time: 1234,
      role: 'session',
      ev: {
        t: 'difficulty-routing',
        result: {
          version: 1,
          clientRequestId: 'client-1',
          mode: 'auto',
          policyVersion: 'org-shared-difficulty-routing.v1',
          policyRevision: null,
          model: 'claude-opus-5',
          effort: 'high',
          difficulty: 'hard',
          classifierSource: 'p1-local',
        },
      },
    });

    expect(parsed.success).toBe(true);
    // A v1 event says only that a selection happened. A reader must not read an
    // absent `stage` as `applied`.
    expect((parsed as { data: { ev: { result: Record<string, unknown> } } }).data.ev.result.stage).toBeUndefined();
  });

  it('rejects a stage outside the known lifecycle rather than passing it through', () => {
    const parsed = sessionEnvelopeSchema.safeParse({
      id: 'difficulty-routing-4',
      time: 1234,
      role: 'session',
      ev: {
        t: 'difficulty-routing',
        result: {
          version: 1,
          clientRequestId: 'client-1',
          mode: 'auto',
          policyVersion: 'org-shared-difficulty-routing.v1',
          policyRevision: null,
          model: 'claude-opus-5',
          effort: 'high',
          difficulty: 'hard',
          classifierSource: 'p1-local',
          stage: 'provider-confirmed-cache-hit',
        },
      },
    });

    expect(parsed.success).toBe(false);
  });

  it('rejects difficulty-routing from user or agent roles', () => {
    const event = {
      t: 'difficulty-routing',
      result: {
        version: 1,
        clientRequestId: 'client-1',
        mode: 'auto',
        policyVersion: 'org-shared-difficulty-routing.v1',
        policyRevision: 1,
        model: 'claude-opus-5',
        effort: 'high',
        difficulty: 'hard',
        classifierSource: 'p1-local',
      },
    };

    expect(sessionEnvelopeSchema.safeParse({ id: 'a', time: 1, role: 'agent', ev: event }).success).toBe(false);
    expect(sessionEnvelopeSchema.safeParse({ id: 'u', time: 1, role: 'user', ev: event }).success).toBe(false);
  });

  it('accepts lesson-candidate only as a session-owned event', () => {
    const event = {
      t: 'lesson-candidate',
      candidateId: 'cand-1',
      revision: 2,
      payloadHash: 'hash-1',
      lesson: {
        name: 'rebuild before e2e',
        trigger: 'e2e fails with missing out/',
        steps: ['run the build', 'rerun the suite'],
        scope: 'this repo',
        validation: ['npm run test:e2e'],
        reconsiderWhen: 'the build output moves',
        failureModes: [],
      },
    };

    expect(sessionEnvelopeSchema.safeParse({ id: 's', time: 1, role: 'session', ev: event }).success).toBe(true);
    expect(sessionEnvelopeSchema.safeParse({ id: 'a', time: 1, role: 'agent', ev: event }).success).toBe(false);
    expect(sessionEnvelopeSchema.safeParse({ id: 'u', time: 1, role: 'user', ev: event }).success).toBe(false);
  });

  it('accepts any lesson body the 16KB proposal limit allows', () => {
    // happy-cli refuses a proposal over 16,384 bytes as a whole; a single long
    // field inside that must still announce, or the stored candidate has no card.
    const lesson = {
      name: 'n', trigger: 't'.repeat(10_000), steps: Array.from({ length: 120 }, (_, i) => `step ${i}`), scope: 'x',
      validation: ['v'], reconsiderWhen: 'r', failureModes: [],
    };
    const ev = { t: 'lesson-candidate', candidateId: 'c', revision: 1, payloadHash: 'h', lesson };
    expect(sessionEnvelopeSchema.safeParse({ id: 's', time: 1, role: 'session', ev }).success).toBe(true);
  });

  it('carries the lesson an update candidate revises, and rejects a malformed target', () => {
    const lesson = { name: 'n', trigger: 't', steps: ['s'], scope: 'x', validation: ['v'], reconsiderWhen: 'r', failureModes: [] };
    const ev = (updatesLesson: unknown) => ({ id: 's', time: 1, role: 'session', ev: { t: 'lesson-candidate', candidateId: 'c', revision: 1, payloadHash: 'h', lesson, updatesLesson } });
    const parsed = sessionEnvelopeSchema.safeParse(ev({ lessonId: 'lesson-1', revision: 2 }));
    expect(parsed.success && parsed.data.ev.t === 'lesson-candidate' && parsed.data.ev.updatesLesson).toEqual({ lessonId: 'lesson-1', revision: 2 });
    expect(sessionEnvelopeSchema.safeParse(ev({ lessonId: '', revision: 2 })).success).toBe(false);
    expect(sessionEnvelopeSchema.safeParse(ev({ lessonId: 'lesson-1', revision: 0 })).success).toBe(false);
  });

  it('rejects a lesson-candidate without the identifiers approval needs', () => {
    const lesson = {
      name: 'n', trigger: 't', steps: ['s'], scope: 'x', validation: ['v'], reconsiderWhen: 'r', failureModes: [],
    };
    const parse = (ev: Record<string, unknown>) =>
      sessionEnvelopeSchema.safeParse({ id: 's', time: 1, role: 'session', ev: { t: 'lesson-candidate', ...ev } }).success;

    expect(parse({ revision: 1, payloadHash: 'h', lesson })).toBe(false);
    expect(parse({ candidateId: 'c', payloadHash: 'h', lesson })).toBe(false);
    expect(parse({ candidateId: 'c', revision: 1, lesson })).toBe(false);
    expect(parse({ candidateId: 'c', revision: 1, payloadHash: 'h', lesson: { ...lesson, steps: [] } })).toBe(false);
  });

  it('accepts a next-steps card with app actions and reply buttons from the agent', () => {
    const ev = {
      t: 'next-steps',
      summary: 'The login fix is in place and its tests pass. Nothing is committed yet.',
      question: 'Commit it now?',
      actions: [{ kind: 'commit' }, { kind: 'verify', label: 'Check in the app' }, { label: 'Not yet', message: 'Hold off; I will review first.' }],
    };
    const parsed = sessionEnvelopeSchema.safeParse({ id: 'a', time: 1, role: 'agent', ev });
    expect(parsed.success && parsed.data.ev).toEqual(ev);
    expect(sessionEnvelopeSchema.safeParse({ id: 'a', time: 1, role: 'agent', ev: { t: 'next-steps', summary: 'Done.', actions: [] } }).success).toBe(true);
    expect(sessionEnvelopeSchema.safeParse({ id: 's', time: 1, role: 'session', ev }).success).toBe(false);
  });

  it('rejects a next-steps action outside the app action list, an empty reply and more than four buttons', () => {
    const parse = (actions: unknown[]) => sessionEventSchema.safeParse({ t: 'next-steps', summary: 'Done.', actions }).success;
    expect(parse([{ kind: 'deploy' }])).toBe(false);
    expect(parse([{ label: 'Go', message: '' }])).toBe(false);
    expect(parse([{ label: '', message: 'go' }])).toBe(false);
    expect(parse(Array.from({ length: 5 }, (_, i) => ({ label: `L${i}`, message: 'm' })))).toBe(false);
    expect(sessionEventSchema.safeParse({ t: 'next-steps', summary: '', actions: [] }).success).toBe(false);
  });

  it('accepts an archive request only from the agent', () => {
    const ev = { t: 'archive-request' };
    const parsed = sessionEnvelopeSchema.safeParse({ id: 'a', time: 1, role: 'agent', ev });
    expect(parsed.success && parsed.data.ev).toEqual(ev);
    expect(sessionEnvelopeSchema.safeParse({ id: 'u', time: 1, role: 'user', ev }).success).toBe(false);
    expect(sessionEnvelopeSchema.safeParse({ id: 's', time: 1, role: 'session', ev }).success).toBe(false);
  });

  it('accepts a plan update with step statuses', () => {
    const ev = { t: 'plan', steps: [{ text: 'Write the failing test', status: 'completed' }, { text: 'Fix the parser', status: 'in_progress' }] };
    const parsed = sessionEnvelopeSchema.safeParse({ id: 'a', time: 1, role: 'agent', ev });
    expect(parsed.success && parsed.data.ev).toEqual(ev);
    expect(sessionEventSchema.safeParse({ ...ev, steps: [] }).success).toBe(true);
    expect(sessionEventSchema.safeParse({ ...ev, steps: [{ text: 'x', status: 'blocked' }] }).success).toBe(false);
  });

  it('caps a reply button message at what the card can preview', () => {
    const parse = (message: string) => sessionEventSchema.safeParse({ t: 'next-steps', summary: 'Done.', actions: [{ label: 'Go', message }] }).success;
    expect(parse('m'.repeat(500))).toBe(true);
    expect(parse('m'.repeat(501))).toBe(false);
  });

  it('rejects start from non-agent role', () => {
    const subagent = createId();
    const parsed = sessionEnvelopeSchema.safeParse({
      id: 'msg-3',
      role: 'user',
      subagent,
      ev: { t: 'start', title: 'Research agent' },
    });

    expect(parsed.success).toBe(false);
  });

  it('rejects non-cuid subagent values', () => {
    const parsed = sessionEnvelopeSchema.safeParse({
      id: 'msg-4',
      role: 'agent',
      turn: 'turn-1',
      subagent: 'provider-tool-id',
      ev: { t: 'text', text: 'hello' },
    });

    expect(parsed.success).toBe(false);
  });
});

describe('createEnvelope', () => {
  it('creates id by default', () => {
    const envelope = createEnvelope('agent', { t: 'turn-start' });
    expect(typeof envelope.id).toBe('string');
    expect(typeof envelope.time).toBe('number');
    expect(envelope.id.length).toBeGreaterThan(0);
    expect(envelope.role).toBe('agent');
    expect(envelope.ev.t).toBe('turn-start');
  });

  it('respects explicit options', () => {
    const subagent = createId();
    const envelope = createEnvelope(
      'agent',
      { t: 'tool-call-end', call: 'call-1' },
      {
        id: 'fixed-id',
        time: 12345,
        turn: 'turn-1',
        subagent,
        codexItemId: 'item-1',
      }
    );

    expect(envelope).toEqual({
      id: 'fixed-id',
      time: 12345,
      role: 'agent',
      turn: 'turn-1',
      subagent,
      codexItemId: 'item-1',
      ev: { t: 'tool-call-end', call: 'call-1' },
    });
  });

  // specs/agent-activity-indicator Phase 22 — the launch receipt's task id is
  // the only link between a background launch and the later stop / cleanup
  // notice that names it. createEnvelope parses through the schema, so a field
  // the schema does not declare is silently dropped in transit.
  it('keeps the background task id on a tool-call-end envelope', () => {
    const envelope = createEnvelope(
      'agent',
      { t: 'tool-call-end', call: 'call-1', backgroundTaskId: 'b59ok9s5w' },
      { id: 'fixed-id', time: 12345 },
    );

    expect(envelope.ev).toEqual({
      t: 'tool-call-end',
      call: 'call-1',
      backgroundTaskId: 'b59ok9s5w',
    });
  });

  // Saycode specs/chat-tool-result-output R16 — the tool's returned text rides
  // on the same tool-call-end. Optional: frames from older CLIs still parse,
  // and createEnvelope must not drop the field in transit.
  it('keeps an optional tool result on a tool-call-end envelope', () => {
    const result = { text: 'Exit code 1\nhead…tail', isError: true, omitted: 42 };
    const envelope = createEnvelope('agent', { t: 'tool-call-end', call: 'call-1', result }, { id: 'fixed-id', time: 12345 });
    expect(envelope.ev).toEqual({ t: 'tool-call-end', call: 'call-1', result });
    expect(sessionEnvelopeSchema.parse(JSON.parse(JSON.stringify(envelope))).ev).toEqual({ t: 'tool-call-end', call: 'call-1', result });
    expect(sessionEventSchema.parse({ t: 'tool-call-end', call: 'call-1', result: { text: '' } })).toEqual({ t: 'tool-call-end', call: 'call-1', result: { text: '' } });
    expect(sessionEventSchema.parse({ t: 'tool-call-end', call: 'call-1' })).toEqual({ t: 'tool-call-end', call: 'call-1' });
    expect(sessionEventSchema.safeParse({ t: 'tool-call-end', call: 'call-1', result: { isError: true } }).success).toBe(false);
  });

  it('validates role/event compatibility', () => {
    expect(() => createEnvelope('user', { t: 'service', text: 'internal event' })).toThrow();
  });
});


it('accepts bounded channel-ready identity and refuses extra authority fields', () => {
  const event = { t: 'channel-ready', requestId: 'r1', runtimeId: 'runtime-1', nonce: '00000000-0000-4000-8000-000000000001' };
  expect(sessionEventSchema.safeParse(event).success).toBe(true);
  expect(sessionEventSchema.safeParse({ ...event, permissionMode: 'yolo' }).success).toBe(false);
  expect(sessionEventSchema.safeParse({ ...event, nonce: 'r1' }).success).toBe(false);
});

describe('difficultyRouting previousApplied contract', () => {
  function resultWith(extra: Record<string, unknown>) {
    return {
      version: 1,
      clientRequestId: 'client-1',
      mode: 'auto',
      policyVersion: 'org-shared-difficulty-routing.v1',
      policyRevision: null,
      model: 'claude-opus-5',
      effort: 'high',
      difficulty: 'hard',
      classifierSource: 'p1-local',
      ...extra,
    };
  }
  const parse = (extra: Record<string, unknown>) => sessionEnvelopeSchema.safeParse({
    id: 'e', time: 1, role: 'session',
    ev: { t: 'difficulty-routing', result: resultWith(extra) },
  });

  it('accepts a previous applied route for every producing kind', () => {
    for (const kind of ['auto', 'local-auto-bootstrap', 'manual']) {
      const parsed = parse({
        previousApplied: { model: 'claude-fable-5-2', effort: 'high', difficulty: 'escalated', kind },
      });
      expect(parsed.success, kind).toBe(true);
    }
  });

  it('accepts a null effort, which is a real value for some models', () => {
    expect(parse({
      previousApplied: { model: 'claude-haiku-4-5', effort: null, difficulty: 'trivial', kind: 'auto' },
    }).success).toBe(true);
  });

  it('treats the field as optional so a producer that never recorded one still validates', () => {
    const parsed = parse({});
    expect(parsed.success).toBe(true);
    // Absent must stay absent — a reader must not receive a fabricated default.
    expect((parsed as { data: { ev: { result: Record<string, unknown> } } }).data.ev.result.previousApplied)
      .toBeUndefined();
  });

  it('rejects a partial previous applied route rather than passing it through', () => {
    // A half-populated snapshot would be read as authoritative.
    expect(parse({ previousApplied: { model: 'claude-opus-5' } }).success).toBe(false);
    expect(parse({ previousApplied: { model: 'claude-opus-5', effort: 'high', difficulty: 'hard' } }).success)
      .toBe(false);
  });

  it('rejects a kind or difficulty outside the known sets', () => {
    expect(parse({
      previousApplied: { model: 'm', effort: 'high', difficulty: 'hard', kind: 'provider-confirmed' },
    }).success).toBe(false);
    expect(parse({
      previousApplied: { model: 'm', effort: 'high', difficulty: 'catastrophic', kind: 'auto' },
    }).success).toBe(false);
  });

  it('rejects an empty model, which would read as a known-but-nameless route', () => {
    expect(parse({
      previousApplied: { model: '', effort: 'high', difficulty: 'hard', kind: 'auto' },
    }).success).toBe(false);
  });
});

// Saycode specs/claude-cli-benchmark-followups R2 — a `--output-schema` turn's machine-readable result.
describe('structured-output event', () => {
  it('carries a validated value when the turn produced one', () => {
    const parsed = sessionEventSchema.safeParse({ t: 'structured-output', v: 1, status: 'ok', value: { answer: 'ok', n: 2 } });
    expect(parsed.success).toBe(true);
  });

  it('says why a turn ended without one instead of omitting the event', () => {
    for (const reason of ['not_produced', 'schema_mismatch', 'retries_exhausted', 'turn_failed', 'turn_cancelled']) {
      expect(sessionEventSchema.safeParse({ t: 'structured-output', v: 1, status: 'missing', reason }).success).toBe(true);
    }
  });

  it('refuses a shape a reader could misread as success', () => {
    // ok without a value, missing without a reason, missing that still carries a value.
    expect(sessionEventSchema.safeParse({ t: 'structured-output', v: 1, status: 'ok' }).success).toBe(false);
    expect(sessionEventSchema.safeParse({ t: 'structured-output', v: 1, status: 'missing' }).success).toBe(false);
    expect(sessionEventSchema.safeParse({ t: 'structured-output', v: 1, status: 'missing', reason: 'not_produced', value: {} }).success).toBe(false);
    expect(sessionEventSchema.safeParse({ t: 'structured-output', v: 1, status: 'missing', reason: 'other' }).success).toBe(false);
    expect(sessionEventSchema.safeParse({ t: 'structured-output', v: 2, status: 'ok', value: {} }).success).toBe(false);
  });
});

// T2rt: the transport parses envelopes before storing them; type-only additions are insufficient.
describe('input evidence transport', () => {
  const evidence = {
    v: 1, runtimeId: 'runtime', turnId: 'turn', batchId: 'batch', rootBatchId: 'batch',
    revision: 1, inputCount: 1, inputs: [{ kind: 'rest', serverMessageId: 'message', serverSeq: 7 }],
    coverage: 'complete', incompleteReasons: [],
    additional: { attempted: 0, accepted: 0, pending: 0, unknown: 0, items: [] },
    continuation: { kind: 'none', state: 'none', previousTurn: null, retryId: null, rootExclusive: null },
    terminal: false,
  };
  it.each(['turn-start', 'final-answer', 'turn-end', 'turn-input-evidence'])('retains %s evidence after JSON roundtrip', t => {
    const ev = { t, text: 'answer', status: 'completed', inputEvidence: evidence };
    const parsed = sessionEnvelopeSchema.parse(JSON.parse(JSON.stringify(createEnvelope('agent', sessionEventSchema.parse(ev), { turn: 'turn' })))).ev;
    expect(parsed).toHaveProperty('inputEvidence', evidence);
  });
  it('preserves server-bound admission and allows an explicit empty plan', () => {
    const admission = { t: 'hub-input-admission', v: 1, serverMessageId: 'm', targetSessionId: 's',
      expectedRuntimeId: 'old', observedRuntimeId: 'new', expectedModeEpoch: 1, observedModeEpoch: 2,
      state: 'rejected', reason: 'runtime-mismatch' };
    expect(sessionEventSchema.parse(admission)).toEqual(admission);
    expect(sessionEventSchema.parse({ t: 'plan', steps: [] })).toEqual({ t: 'plan', steps: [] });
  });
});
