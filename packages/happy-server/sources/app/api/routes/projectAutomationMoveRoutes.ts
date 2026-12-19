import { z } from 'zod';
import { inTx } from '@/storage/inTx';
import { moveAutomations, moveSchema } from '@/app/automation/projectAutomationMove';
import { emitProjectAutomationUpdate } from '@/app/automation/automationUpdate';
import { isServerBackedAutomationEnabled } from '@/app/automation/automationRollout';
import { verifyInternalToken } from './internalFeedRoutes';
import type { Fastify } from '../types';

export function projectAutomationMoveRoutes(app: Fastify) {
    app.post('/v1/projects/:projectId/automation-move', {
        preHandler: app.authenticate, schema: { params: z.object({ projectId: z.string().min(1) }), body: moveSchema },
    }, async (request, reply) => {
        const token = request.headers['x-internal-token'];
        if (typeof token !== 'string' || !verifyInternalToken(token, process.env.INTERNAL_FEED_TOKEN)) {
            return reply.code(403).send({ error: 'forbidden' });
        }
        if (!isServerBackedAutomationEnabled()) {
            if (request.body.action === 'inspect') return reply.send({ disabled: true, absent: true, moveId: null });
            return reply.code(403).send({ error: 'forbidden' });
        }
        const { projectId } = request.params;
        try {
            const result = await inTx(tx => moveAutomations(tx, request.userId, projectId, request.body));
            if (request.body.action === 'commit' && !result.absent) {
                await emitProjectAutomationUpdate(projectId, { projectId, reason: 'upsert' }, request.userId);
            }
            return reply.send(result);
        } catch (error) {
            if (error instanceof Error && error.message === 'automation-move-conflict') return reply.code(409).send({ error: error.message });
            throw error;
        }
    });
}
