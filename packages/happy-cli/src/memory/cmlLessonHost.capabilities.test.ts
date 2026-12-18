import { describe, expect, it } from 'vitest';
import { openLessonHost } from './cmlLessonHost';

// The candidate schema in CML is strict: update proposals may only be sent to
// an installed store that advertises them.
describe('openLessonHost lesson update capability', () => {
    const open = (capabilities: unknown) => openLessonHost({
        workspaceDir: '/repo',
        verifyBinding: () => { throw new Error('unused'); },
        load: (async () => ({
            ok: true,
            modules: {
                openLessonHostService: async () => ({ projectHash: 'h', service: {}, close: async () => {} }),
                hashLessonCandidatePayload: () => 'x',
                ...(capabilities === undefined ? {} : { LESSON_HOST_CAPABILITIES: capabilities }),
            },
        })) as never,
    });

    it('raises the byte limit only for v1 with explicit delivery support', async () => {
        for (const caps of [undefined, { version: 1, lessonLookupFormat: true }, { version: 1, lessonDeliveryV2: true, lessonLookupFormat: true }, { version: 2, lessonDeliveryV2: true }, { version: 1, lessonDeliveryV2: false },
            { version: 1, lessonDeliveryV2: 'true' }, { version: 1, lessonDeliveryV2: true }]) {
            const opened = await open(caps);
            if (!opened.ok) throw Error(opened.reason);
            expect(opened.handle.supportsLookupFormat).toBe(caps?.version === 1 && caps.lessonDeliveryV2 === true && caps.lessonLookupFormat === true);
            expect(opened.handle.lessonBlockMaxBytes).toBe(caps?.version === 1 && caps.lessonDeliveryV2 === true ? 3072 : undefined);
        }
    });

    it('reports update support only for the exact advertised capability', async () => {
        const cases: Array<[unknown, boolean]> = [
            [{ version: 1, nativeLessonOwnerMarker: true, lessonUpdates: true }, true],
            [{ version: 1, nativeLessonOwnerMarker: true }, false],
            [{ version: 1, lessonUpdates: 'true' }, false],
            [{ version: 2, lessonUpdates: true }, false],
            [undefined, false],
        ];
        for (const [capabilities, expected] of cases) {
            const opened = await open(capabilities);
            expect(opened.ok && opened.handle.supportsLessonUpdates).toBe(expected);
        }
    });
});
