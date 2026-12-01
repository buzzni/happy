/**
 * aplus-dev-studio-desktop specs/org-ip-access-control — the web server pushes an organization sync
 * account's allowed addresses here whenever the organization saves its policy (and on its periodic
 * resync). `entries: null` removes control. Guarded by the same shared secret as the internal feed.
 */
import { Fastify } from '../types';
import { verifyInternalToken } from './internalFeedRoutes';
import { applyAccountIpAccessUpdate, AccountIpAccessUpdateSchema } from '@/app/ipAccess/accountIpAccess';
import { accountIpAccess, fetchAccountSockets, ipAccessEnforcing } from '@/app/ipAccess/accountIpAccessRuntime';

const HEADER_NAME = 'x-internal-token';

export function internalIpAccessRoutes(app: Fastify) {
    app.post('/v1/internal/account-ip-access', {
        schema: { body: AccountIpAccessUpdateSchema },
    }, async (request, reply) => {
        const headerRaw = request.headers[HEADER_NAME];
        const headerValue = Array.isArray(headerRaw) ? headerRaw[0] : headerRaw;
        if (!verifyInternalToken(headerValue, process.env.INTERNAL_FEED_TOKEN)) {
            return reply.code(401).send({ error: 'unauthorized' });
        }
        return reply.send(await applyAccountIpAccessUpdate(request.body, {
            access: accountIpAccess,
            fetchAccountSockets,
            enforcing: ipAccessEnforcing,
        }));
    });
}
