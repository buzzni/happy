import { performance } from 'node:perf_hooks';
import { detectPii, type PiiKind } from './detect';
import type { CorpusSample } from './corpus';
import { PiiRequestMasker } from './request';

const KINDS: PiiKind[] = ['EMAIL', 'CARD', 'RRN', 'LICENSE', 'PHONE', 'PASSPORT', 'ACCOUNT', 'SECRET'];
interface Counts { truePositive: number; falsePositive: number; falseNegative: number; allowedFalsePositive: number }

export function evaluateCorpus(samples: CorpusSample[]) {
    const counts = Object.fromEntries(KINDS.map(kind => [kind, { truePositive: 0, falsePositive: 0, falseNegative: 0, allowedFalsePositive: 0 }])) as Record<PiiKind, Counts>;
    let negativeBytes = 0, negativeFalsePositives = 0;
    for (const sample of samples) {
        const hits = detectPii(sample.text, '2026-10-29');
        const key = (hit: { kind: PiiKind; start: number; end: number }) => `${hit.kind}:${hit.start}:${hit.end}`;
        const labels = new Map(sample.labels.map(label => [key(label), label]));
        const found = new Set(hits.map(key));
        for (const hit of hits) {
            const label = labels.get(key(hit));
            if (!label) counts[hit.kind].falsePositive++;
            else if (label.allowedFalsePositive) counts[hit.kind].allowedFalsePositive++;
            else counts[hit.kind].truePositive++;
        }
        for (const label of sample.labels) if (!label.allowedFalsePositive && !found.has(key(label))) counts[label.kind].falseNegative++;
        if ((sample.category === 'code' || sample.category === 'log') && sample.labels.length === 0) {
            negativeBytes += Buffer.byteLength(sample.text);
            negativeFalsePositives += hits.length;
        }
    }
    const kinds = Object.fromEntries(KINDS.map(kind => {
        const c = counts[kind];
        const predicted = c.truePositive + c.falsePositive;
        return [kind, { ...c, recall: c.truePositive / (c.truePositive + c.falseNegative || 1),
            precision: predicted ? c.truePositive / predicted : 1,
            precisionIncludingAllowed: predicted + c.allowedFalsePositive ? c.truePositive / (predicted + c.allowedFalsePositive) : 1 }];
    })) as Record<PiiKind, Counts & { recall: number; precision: number; precisionIncludingAllowed: number }>;
    return { kinds, negativeBytes, negativeFalsePositives,
        falsePositivesPerMiB: negativeBytes ? negativeFalsePositives / negativeBytes * 1024 * 1024 : 0,
        corpusThresholdsMet: negativeBytes >= 1024 * 1024 && Object.values(kinds).every(c => c.truePositive + c.falseNegative >= 200 && c.recall >= 0.99 && c.precision >= 0.99) };
}

/** Linux measurements are informational; only the specified M4 machine can accept R16. */
export function benchmarkRequest(iterations = 20) {
    const empty = { messages: [{ role: 'user', content: '' }] };
    const contentBytes = 1024 * 1024 - Buffer.byteLength(JSON.stringify(empty));
    const row = 'email person@example.invalid phone 010-1234-5678 ts 1793031279342; ';
    const body = { messages: [{ role: 'user', content: row.repeat(Math.ceil(contentBytes / row.length)).slice(0, contentBytes) }] };
    const warm = new PiiRequestMasker();
    for (let i = 0; i < 3; i++) warm.mask(body);
    const measure = (fresh: boolean) => {
        const values: number[] = [];
        for (let i = 0; i < iterations; i++) {
            const masker = fresh ? new PiiRequestMasker() : warm;
            const start = performance.now();
            masker.mask(body);
            values.push(performance.now() - start);
        }
        values.sort((a, b) => a - b);
        return { p50Ms: values[Math.floor(values.length * 0.5)], p95Ms: values[Math.ceil(values.length * 0.95) - 1] };
    };
    return { requestBytes: Buffer.byteLength(JSON.stringify(body)), iterations, platform: process.platform, node: process.version,
        cold: measure(true), warm: measure(false), acceptance: 'M4 measurement still required' };
}
