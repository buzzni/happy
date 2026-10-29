import type { PiiKind } from './detect';

export interface CorpusLabel { kind: PiiKind; start: number; end: number; allowedFalsePositive?: boolean }
export interface CorpusSample { text: string; labels: CorpusLabel[]; category: 'csv' | 'contract' | 'support' | 'code' | 'log' }

// Synthetic evaluation data only; never sourced from customer files or payment accounts.
function card(prefix: string, serial: number, length = 16): string {
    const body = (prefix + serial.toString().padStart(length - 1 - prefix.length, '0')).slice(0, length - 1);
    let sum = 0;
    [...body].reverse().forEach((char, i) => { const n = Number(char) * (i % 2 === 0 ? 2 : 1); sum += n > 9 ? n - 9 : n; });
    return body + (10 - sum % 10) % 10;
}
function ean(body: string): string {
    const sum = [...body].reduce((total, digit, i) => total + Number(digit) * (i % 2 ? 3 : 1), 0);
    return body + (10 - sum % 10) % 10;
}
function sample(kind: PiiKind, value: string, prefix: string, suffix: string, category: CorpusSample['category']): CorpusSample {
    return { text: prefix + value + suffix, labels: [{ kind, start: prefix.length, end: prefix.length + value.length }], category };
}

export function createCorpus(): CorpusSample[] {
    const samples: CorpusSample[] = [];
    for (let i = 0; i < 240; i++) {
        const tail = String(i).padStart(4, '0');
        const credentials = [
            [`synthetic${tail}Only`, 'password="', '"'],
            [`sk-ant-syntheticOnly_${tail}AbCdEf0123456789`, '', ''],
            ['ghp_' + 'A'.repeat(32) + tail, '', ''],
            ['glpat-' + 'B'.repeat(24) + tail, '', ''],
            ['xoxb-' + '1'.repeat(12) + '-' + 'c'.repeat(24) + tail, '', ''],
            ['eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzeW50aGV0aWMifQ.c3ludGhldGlj' + tail, '', ''],
            ['-----BEGIN PRIVATE KEY-----\nQUJD' + tail + '\n-----END PRIVATE KEY-----', '', ''],
            [`synthetic${tail}/Only+=`, 'Bearer ', ''],
        ][i % 8];
        samples.push(sample('SECRET', credentials[0], credentials[1], credentials[2], 'support'));
        samples.push(sample('EMAIL', `person${i}+test@example.invalid`, '상담 이메일: ', '\n문의 종료', 'support'));
        // R17 requires domestic-only BIN coverage; 9-prefix cards are deliberately
        // included even if the legacy Desktop prefix allowlist misses them.
        // Prefix source: https://docs.tosspayments.com/resources/glossary/bin
        samples.push(sample('CARD', card(['9410', '4111', '3528', '6212', '6440', '5555', '36'][i % 7], i, i % 7 === 6 ? 14 : 16), '계약 카드: ', '\n확인', 'contract'));
        samples.push(sample('RRN', `${String(80 + i % 20)}${String(1 + i % 12).padStart(2, '0')}${String(1 + i % 28).padStart(2, '0')}${[1, 2, 5, 6][i % 4]}00${tail}`, '등록번호\n', '\n', 'csv'));
        samples.push(sample('LICENSE', `11-23-00${tail}-01`, '운전면허: ', '\n확인', 'contract'));
        const phone = [`010-55${tail.slice(0, 2)}-${tail}`, `+82-10-5500-${tail}`, `02-550-${tail}`, `0507-5500-${tail}`][i % 4];
        samples.push(sample('PHONE', phone, '전화 상담 ', '\n연락 요청', 'support'));
        samples.push(sample('PASSPORT', i % 2 ? `M123A${tail}` : `M1234${tail}`, 'Passport\n', '\n', 'csv'));
        samples.push(sample('ACCOUNT', `777-55-${tail}01`, '입금 계좌번호\n', '\n', 'csv'));
    }
    // A single CSV block exercises column context over thousands of rows.
    let csv = '주민등록번호\n';
    const labels: CorpusLabel[] = [];
    for (let i = 0; i < 2000; i++) {
        const value = `9001011${String(i).padStart(6, '0')}`;
        labels.push({ kind: 'RRN', start: csv.length, end: csv.length + value.length });
        csv += value + '\n';
    }
    samples.push({ text: csv, labels, category: 'csv' });
    let negative = '';
    // All negative rows below are ASCII, so UTF-16 length equals byte length.
    for (let i = 0; negative.length < 1024 * 1024; i++) {
        negative += `const order_${i} = "8${String(i).padStart(19, '0')}"; // barcode ${ean('8801011' + String(i % 100000).padStart(5, '0'))}\n`;
        negative += `{"timestamp":1710123456789,"elapsed_ms":1234,"port":5599,"sha":"916d644f2a1b","message":"ready"}\n`;
    }
    samples.push({ text: negative, labels: [], category: 'code' });
    // Independent adversarial cases: keep known ambiguities visible in the metrics.
    for (const text of ['max_tokens=128 token_count=10 public_key=example password_policy=strict cache_key=abcdef', 'Z'.repeat(200), 'backup_202410291530.sql', 'AWS account ID: 123456789012',
        'milliseconds: 1610123456789', 'event value 1710123456789']) {
        samples.push({ text, labels: [], category: 'log' });
    }
    samples.push(sample('PASSPORT', 'M87654321', '2001→test,', '', 'csv'));
    samples.push(sample('ACCOUNT', '777555123456', '2002→test,', '', 'csv'));
    // Allowed false positives are measured separately, not silently removed.
    const corporation = sample('RRN', '900101-1234567', '법인등록번호: ', '', 'contract');
    corporation.labels[0].allowedFalsePositive = true;
    samples.push(corporation);
    return samples;
}
