import { describe, expect, it } from 'vitest';
import {
  INPUT_CONTROL_CATEGORIES,
  describeInputControlMatches,
  findInputControlMatches,
  inputControlV1CasesFixture as fixture,
  maskInputControlValue,
  mergeInputControlPolicies,
  parseInputControlPolicy,
  type InputControlCategory,
  type InputControlPolicy,
} from './inputControl';

const policyFor = (entry: { categories?: string[]; keywords?: string[] }): InputControlPolicy => ({
  version: 1,
  categories: (entry.categories ?? INPUT_CONTROL_CATEGORIES) as InputControlCategory[],
  keywords: entry.keywords ?? [],
});

describe('input control policy', () => {
  for (const entry of fixture.parse.cases) {
    it(`parse: ${entry.name}`, () => {
      const parsed = parseInputControlPolicy(entry.input);
      if ('invalid' in entry.expect) expect(parsed).toBeUndefined();
      else expect(parsed).toEqual(entry.expect.policy);
    });
  }

  for (const entry of fixture.merge.cases) {
    it(`merge: ${entry.name}`, () => {
      expect(mergeInputControlPolicies(entry.policies.map((policy) => parseInputControlPolicy(policy)!))).toEqual(entry.expect);
    });
  }
});

describe('input control detection', () => {
  it('detects a synthetic Stripe test key', () => {
    const example = 'sk_test_' + '0'.repeat(16);
    const matches = findInputControlMatches(example, policyFor({ categories: ['secret'] }), fixture.today);
    expect(matches.map(({ kind, start, end }) => ({ kind, value: example.slice(start, end) })))
      .toEqual([{ kind: 'secret', value: example }]);
  });

  for (const entry of fixture.detect.cases) {
    it(entry.name, () => {
      const matches = findInputControlMatches(entry.text, policyFor(entry), fixture.today);
      expect(matches.map((match) => ({
        kind: match.kind,
        value: entry.text.slice(match.start, match.end),
        ...(match.keyword === undefined ? {} : { keyword: match.keyword }),
      }))).toEqual(entry.expect);
    });
  }

  it('returns nothing for an empty policy without scanning', () => {
    expect(findInputControlMatches('900101-1234567', { version: 1, categories: [], keywords: [] })).toEqual([]);
  });

  it('checks 10KB of text within the latency budget (spec R18)', () => {
    const line = '고객 홍길동 010-1234-5678, 주문 20261218000123, 메모: 배송 전 연락 부탁드립니다. ';
    const text = line.repeat(Math.ceil(10_240 / line.length));
    const policy = policyFor({ keywords: Array.from({ length: 200 }, (_, i) => `키워드${i}`) });
    // Best of several runs: other test files share the CPU, so a mean measures the machine's load.
    let best = Infinity;
    for (let i = 0; i < 15; i++) {
      const started = performance.now();
      findInputControlMatches(text, policy, fixture.today);
      best = Math.min(best, performance.now() - started);
    }
    expect(best).toBeLessThan(5);
  });
});

describe('input control display', () => {
  for (const entry of fixture.mask.cases) {
    it(`mask: ${entry.kind} ${entry.expect}`, () => {
      expect(maskInputControlValue(entry.kind as InputControlCategory, entry.value)).toBe(entry.expect);
    });
  }

  it('never puts Markdown emphasis characters in a preview, so a rendered notice keeps it intact', () => {
    for (const entry of fixture.mask.cases) expect(maskInputControlValue(entry.kind as InputControlCategory, entry.value)).not.toMatch(/[*_`~]/);
  });

  for (const entry of fixture.describe.cases) {
    it(`describe: ${entry.name}`, () => {
      const policy = policyFor(entry);
      expect(describeInputControlMatches(entry.text, findInputControlMatches(entry.text, policy, fixture.today))).toBe(entry.expect);
    });
  }
});
