import * as React from 'react';
import { Redirect, useLocalSearchParams } from 'expo-router';
import { useSession } from '@/sync/storage';
import { canUseSessionOnMobile } from '@/sync/piiProtection';

/** Guard before mounting detail hooks that perform file, permission or machine work. */
export function SessionDetailGuard({ children }: { children: React.ReactNode }) {
    const { id } = useLocalSearchParams<{ id: string }>();
    const session = useSession(id);
    if (!canUseSessionOnMobile(session)) return <Redirect href={`/session/${id}`} />;
    return <>{children}</>;
}
