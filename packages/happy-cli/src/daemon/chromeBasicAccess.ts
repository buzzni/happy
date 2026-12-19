import { z } from 'zod'

export const chromeAccessGeneration = z.string().regex(/^[A-Za-z0-9_-]{32}$/)
export const chromePolicyRevision = z.string().regex(/^[a-f0-9]{64}$/)
// A reserved wire revision for preapproved settings actions. The on-disk
// policy keeps this consent separate from revision-bound approvals.
export const GENERAL_CHROME_APPROVAL = 'f'.repeat(64)
export const SETTINGS_CHROME_APPROVAL = '0'.repeat(64)
export const chromeBasicGrantSchema = z.object({
    generation: chromeAccessGeneration,
    policyRevision: chromePolicyRevision,
}).strict()
export type ChromeBasicGrant = z.infer<typeof chromeBasicGrantSchema>
export type ChromeBasicAccess = Omit<ChromeBasicGrant, 'policyRevision'> & Partial<Pick<ChromeBasicGrant, 'policyRevision'>>

const tabId = z.number().int().nonnegative()
const webUrl = z.string().max(8192).refine(value => {
    try {
        const url = new URL(value)
        return /^https?:\/\//i.test(value) && !url.username && !url.password && !/[\x00-\x20\x7f]/.test(value)
    } catch { return false }
})
const scrollDelta = z.number().finite().min(-10_000).max(10_000).optional()
const operations = new Map<string, z.ZodType>([
    ['tabs_list', z.object({}).strict()],
    ['snapshot', z.object({ tabId }).strict()],
    ['tabs_open', z.object({ url: webUrl }).strict()],
    ['navigate', z.object({ tabId, url: webUrl }).strict()],
    ['scroll', z.object({ tabId, deltaX: scrollDelta, deltaY: scrollDelta, ref: z.string().min(1).max(120).optional() }).strict()
        .refine(({ deltaX, deltaY }) => Boolean(deltaX || deltaY))],
])

const target = { tabId, ref: z.string().min(1).max(120), trusted: z.boolean().optional() }
const generalOperations = new Map<string, z.ZodType>([
    ['click', z.object(target).strict()],
    ['fill', z.object({ ...target, value: z.string().max(15000) }).strict()],
    ['screenshot', z.object({ tabId, fullPage: z.boolean().optional() }).strict()],
    ['tabs_close', z.object({ tabId }).strict()],
])

/** Shared by the session approval gate and the daemon at bridge dispatch. */
export function isChromeBasicOperation(method: string, params: unknown, revision?: string): boolean {
    return operations.get(method)?.safeParse(params).success === true ||
        (revision === GENERAL_CHROME_APPROVAL && generalOperations.get(method)?.safeParse(params).success === true)
}
