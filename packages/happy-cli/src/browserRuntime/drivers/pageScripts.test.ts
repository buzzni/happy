// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { COLLECT_FRAME } from './pageScripts'

// The real-Chrome suite (cdpDriver.poc.test.ts) covers type flips, autocomplete and CSS masking. The vault mark is set by
// another fixed script in the same isolated world, which that suite cannot reach, so it is checked here.
// happy-cli is type-checked without the DOM lib (see pageScripts.ts), so the jsdom document is reached untyped.
const document = (globalThis as unknown as { document: any }).document
const collectFrame = new Function(`return (${COLLECT_FRAME})`)() as (limits: { maxElements: number; maxTextChars: number }, scope: null) => { json: string }
const values = () => (JSON.parse(collectFrame({ maxElements: 50, maxTextChars: 1000 }, null).json).elements as Array<{ name: string; value?: string }>)
    .reduce<Record<string, string | undefined>>((out, element) => ({ ...out, [element.name]: element.value }), {})

afterEach(() => {
    document.body.innerHTML = ''
    delete (globalThis as Record<string, unknown>).sayBrowserVaultFilledFields
    delete (globalThis as Record<string, unknown>).sayBrowserPasswordFields
})

describe('COLLECT_FRAME secret fields', () => {
    it('does not read fields the Say Browser login vault filled', () => {
        document.body.innerHTML = '<input aria-label="User" value="vault-user"><input aria-label="Other" value="typed">'
        ;(globalThis as Record<string, unknown>).sayBrowserVaultFilledFields = new WeakSet([document.querySelector('input')])
        expect(values()).toEqual({ User: undefined, Other: 'typed' })
    })

    it('keeps hiding a field once it was read as a password in this document', () => {
        document.body.innerHTML = '<input aria-label="Secret" type="password" value="pw-1">'
        expect(values()).toEqual({ Secret: undefined })
        document.querySelector('input').type = 'text'
        expect(values()).toEqual({ Secret: undefined })
    })
})
