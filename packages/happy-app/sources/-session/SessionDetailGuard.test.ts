import React from 'react';
import { expect, it, vi } from 'vitest';
const { renderToStaticMarkup } = require('react-dom/server') as { renderToStaticMarkup(element: React.ReactElement): string };
const fixture = vi.hoisted(() => ({ session: undefined as { piiProtection?: boolean } | undefined }));
vi.mock('expo-router', () => ({ useLocalSearchParams: () => ({ id: 'synthetic' }), Redirect: () => React.createElement('span', null, 'redirect-history') }));
vi.mock('@/sync/storage', () => ({ useSession: () => fixture.session }));
import { SessionDetailGuard } from './SessionDetailGuard';
it('never mounts execution details for a protected or unknown session', () => {
    const mount = vi.fn(() => React.createElement('span', null, 'execution-details'));
    for (const session of [undefined, { piiProtection: true }]) {
        fixture.session = session;
        const html = renderToStaticMarkup(React.createElement(SessionDetailGuard, { children: React.createElement(mount) }));
        expect(html).toContain('redirect-history');
    }
    expect(mount).not.toHaveBeenCalled();
});
it('preserves known ordinary session details', () => {
    fixture.session = {};
    expect(renderToStaticMarkup(React.createElement(SessionDetailGuard, { children: React.createElement('span', null, 'ordinary') }))).toContain('ordinary');
});
