import React from 'react';
const { renderToStaticMarkup } = require('react-dom/server') as { renderToStaticMarkup(element: React.ReactElement): string };
import { expect, it, vi } from 'vitest';
const fixture = vi.hoisted(() => ({ messages: [] as any[] }));
vi.mock('react-native', () => ({
    View: ({ children }: any) => React.createElement('div', null, children),
    Text: ({ children }: any) => React.createElement('span', null, children),
    ActivityIndicator: () => React.createElement('span', null, 'loading'),
    Pressable: ({ children }: any) => React.createElement('button', null, children),
    FlatList: ({ data, renderItem, ListFooterComponent }: any) => React.createElement('div', null, data.map((item: any) => React.createElement('div', { key: item.id }, renderItem({ item }))), ListFooterComponent),
}));
vi.mock('react-native-unistyles', () => ({ useUnistyles: () => ({ theme: { colors: { text: 'black', textSecondary: 'gray', surface: 'white', divider: 'gray' } } }) }));
vi.mock('@/sync/storage', () => ({ useSessionMessages: () => ({ messages: fixture.messages, isLoaded: true, hasMoreOlder: false, isLoadingOlder: false }) }));
vi.mock('@/sync/sync', () => ({ sync: { onSessionVisible: vi.fn(), loadOlderMessages: vi.fn() } }));
vi.mock('@/text', () => ({ t: (key: string) => key }));
import { ProtectedSessionView } from './ProtectedSessionView';
it('renders protected text and tool history without interactive tool or execution controls', () => {
    fixture.messages = [
        { id: 'u', kind: 'user-text', text: 'private question' },
        { id: 'a', kind: 'agent-text', text: 'private answer' },
        { id: 't', kind: 'tool-call', tool: { name: 'Bash', input: { command: 'echo synthetic' }, result: 'synthetic result', permission: { status: 'pending', id: 'approve-me' } }, children: [{ id: 'child', kind: 'agent-text', text: 'child answer' }] },
    ];
    const html = renderToStaticMarkup(React.createElement(ProtectedSessionView, { sessionId: 'p' }));
    for (const value of ['private question', 'private answer', 'Bash', 'synthetic result', 'child answer', 'session.piiReadOnly']) expect(html).toContain(value);
    expect(html).not.toContain('<button');
    expect(html).not.toContain('approve-me');
    expect(html).not.toContain('<input');
});
