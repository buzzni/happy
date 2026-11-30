import * as React from 'react';
import { ActivityIndicator, FlatList, Pressable, Text, View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { useSessionMessages } from '@/sync/storage';
import { sync } from '@/sync/sync';
import type { Message } from '@/sync/typesMessage';
import { t } from '@/text';

// Deliberately excludes tool renderers: they may mount approval, file-write or model actions.
function transcript(message: Message): string {
    if (message.kind === 'user-text') return message.displayText ?? message.text;
    if (message.kind === 'agent-text') return message.text;
    if (message.kind === 'agent-event') return JSON.stringify(message.event);
    return [message.tool.name, JSON.stringify(message.tool.input, null, 2),
        message.tool.result === undefined ? '' : JSON.stringify(message.tool.result, null, 2),
        ...message.children.map(transcript)].filter(Boolean).join('\n');
}

/** Protected history never mounts composer, voice, git RPC, resume or permission components. */
export function ProtectedSessionView({ sessionId }: { sessionId: string }) {
    const { theme } = useUnistyles();
    const [loadFailed, setLoadFailed] = React.useState(false);
    const { messages, isLoaded, hasMoreOlder, isLoadingOlder } = useSessionMessages(sessionId);
    React.useEffect(() => { sync.onSessionVisible(sessionId); }, [sessionId]);
    return <View style={{ flex: 1, backgroundColor: theme.colors.surface }}>
        <Text accessibilityRole="text" style={{ color: theme.colors.textSecondary, padding: 16 }}>{t('session.piiReadOnly')}</Text>
        {loadFailed && <Text accessibilityRole="alert" style={{ color: theme.colors.textSecondary, paddingHorizontal: 16 }}>{t('errors.operationFailed')}</Text>}
        {!isLoaded ? <ActivityIndicator color={theme.colors.textSecondary} /> : <FlatList
            data={messages}
            inverted
            keyExtractor={item => item.id}
            renderItem={({ item }) => <View style={{ padding: 16, borderBottomWidth: 1, borderBottomColor: theme.colors.divider }}>
                <Text selectable style={{ color: theme.colors.text, fontSize: 15, lineHeight: 22 }}>{transcript(item)}</Text>
            </View>}
            ListFooterComponent={hasMoreOlder ? <Pressable accessibilityRole="button" disabled={isLoadingOlder} onPress={() => { setLoadFailed(false); void sync.loadOlderMessages(sessionId).catch(() => setLoadFailed(true)); }}>
                <Text style={{ color: theme.colors.textSecondary, padding: 16 }}>{t('session.piiLoadOlder')}</Text>
            </Pressable> : null}
        />}
    </View>;
}
