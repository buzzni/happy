import { describe, expect, it } from 'vitest';
import { createCorpus } from './corpus';
import { evaluateCorpus } from './evaluation';

describe('R17 item-level evaluation', () => {
    it('counts exact spans and kinds, reporting allowed false positives separately', () => {
        const metrics = evaluateCorpus([
            { text: '01012345678', category: 'support', labels: [{ kind: 'PHONE', start: 0, end: 11 }] },
            { text: '900101-1234567', category: 'contract', labels: [{ kind: 'RRN', start: 0, end: 14, allowedFalsePositive: true }] },
            { text: 'M12345678', category: 'support', labels: [{ kind: 'PASSPORT', start: 0, end: 9 }] },
        ]);
        expect(metrics.kinds.PHONE).toMatchObject({ truePositive: 1, falsePositive: 0, falseNegative: 0, recall: 1, precision: 1 });
        expect(metrics.kinds.RRN).toMatchObject({ allowedFalsePositive: 1, precisionIncludingAllowed: 0 });
        expect(metrics.kinds.PASSPORT.falseNegative).toBe(1);
        expect(metrics.corpusThresholdsMet).toBe(false);
    });
    it('has at least 200 positives per kind and one MiB of code/log negatives', () => {
        const corpus = createCorpus();
        const metrics = evaluateCorpus(corpus);
        for (const kind of Object.values(metrics.kinds)) expect(kind.truePositive + kind.falseNegative).toBeGreaterThanOrEqual(200);
        expect(metrics.negativeBytes).toBeGreaterThanOrEqual(1024 * 1024);
        // R17 domestic-only cards remain a required holdout alongside legacy card cases.
        expect(metrics.kinds.CARD.recall).toBeGreaterThanOrEqual(0.99);
    });
    it('exercises timestamp and barcode exclusions rather than inherently invalid resident shapes', () => {
        const corpus = createCorpus();
        const negative = corpus.find(sample => sample.category === 'code')!;
        expect(evaluateCorpus([{ ...negative, text: negative.text.replace(/barcode/g, 'item').replace(/timestamp/g, 'value') }]).negativeFalsePositives).toBeGreaterThan(0);
        const metrics = evaluateCorpus(corpus);
        expect(metrics.kinds.LICENSE.falsePositive).toBeGreaterThan(0);
        expect(metrics.kinds.PASSPORT.falseNegative).toBeGreaterThan(0);
        // Aggregate synthetic thresholds cannot certify the independent holdout.
        expect(evaluateCorpus(corpus.filter(sample => sample.category === 'log')).corpusThresholdsMet).toBe(false);
    });

});
