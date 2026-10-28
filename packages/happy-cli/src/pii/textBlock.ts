/** Offsets are UTF-16, as used by RegExp and String.slice. */
export interface TextSpan { start: number; end: number }

export interface NormalizedTextBlock {
    text: string;
    context: { passport: boolean; account: boolean; barcode: boolean };
    originalSpan(start: number, end: number): TextSpan;
}

/** Normalize for detection only. Never return normalized text to the caller's file. */
export function normalizeTextBlock(original: string): NormalizedTextBlock {
    const text = original.normalize('NFKC');
    // Most code/log input needs no offset table, including already-normalized Korean.
    let boundaries: Map<number, number> | undefined;
    if (text !== original) {
        const chunks: Array<{ text: string; end: number }> = [];
        for (const match of original.matchAll(/[^\p{M}]\p{M}*|\p{M}+/gu)) {
            const segment = match[0];
            const index = match.index!;
            const normalized = segment.normalize('NFKC');
            const previous = chunks[chunks.length - 1];
            // Base/mark runs avoid quadratic ICU grapheme iteration on long strings.
            // Compatibility Jamo and halfwidth voiced marks can join adjacent runs.
            const joined = previous ? (previous.text + normalized).normalize('NFC') : normalized;
            if (previous && joined !== previous.text + normalized) {
                previous.text = joined;
                previous.end = index + segment.length;
            } else {
                chunks.push({ text: normalized, end: index + segment.length });
            }
        }
        if (chunks.map(chunk => chunk.text).join('') !== text) throw new Error('pii-normalization-boundary');
        boundaries = new Map([[0, 0]]);
        let offset = 0;
        for (const chunk of chunks) {
            offset += chunk.text.length;
            boundaries.set(offset, chunk.end);
        }
    }
    return {
        text,
        context: {
            passport: /여권|passport/i.test(text),
            account: /계좌|입금|account/i.test(text),
            barcode: /barcode|EAN|GTIN|JAN|바코드|상품코드|송장|운송장/i.test(text),
        },
        originalSpan(start, end) {
            if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > text.length) {
                throw new Error('pii-invalid-span');
            }
            if (!boundaries) return { start, end };
            const sourceStart = boundaries.get(start);
            const sourceEnd = boundaries.get(end);
            // A partial ligature/combining cluster cannot be replaced losslessly.
            if (sourceStart === undefined || sourceEnd === undefined) throw new Error('pii-partial-source-span');
            return { start: sourceStart, end: sourceEnd };
        },
    };
}
