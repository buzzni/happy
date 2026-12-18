export { default as inputControlV1CasesFixture } from './fixtures/inputControl.v1.cases.json';

/**
 * Organization input control (aplus-dev-studio-desktop specs/org-input-control R11~R13).
 *
 * Studio puts the account's effective rule on `/api/me/mcp-config` (`inputControl`) and serves it on
 * `/api/me/input-control-policy`. The daemon checks every user message before it reaches the model;
 * Desktop and web check before sending. All of them must give the same answer, so this file has no
 * dependencies: Studio copies it with `stage-vendor`, Desktop keeps a hand copy, and both pin
 * `fixtures/inputControl.v1.cases.json`.
 */

export const INPUT_CONTROL_CATEGORIES = ['rrn', 'passport', 'driverLicense', 'card', 'account', 'phone', 'email', 'secret'] as const;
export type InputControlCategory = typeof INPUT_CONTROL_CATEGORIES[number];
/** Turned on when an administrator first enables input control (spec R2). */
export const INPUT_CONTROL_DEFAULT_CATEGORIES: InputControlCategory[] = ['rrn', 'passport', 'driverLicense', 'card', 'account', 'secret'];
export const INPUT_CONTROL_MAX_KEYWORDS = 200;
export const INPUT_CONTROL_MAX_KEYWORD_LENGTH = 50;
/** Studio refuses a server-side AI request (Lite chat) with this code (spec R10). */
export const INPUT_CONTROL_BLOCKED_CODE = 'ORGANIZATION_INPUT_BLOCKED';

export const INPUT_CONTROL_LABELS: Record<InputControlCategory | 'keyword', string> = {
  rrn: '주민·외국인등록번호',
  passport: '여권번호',
  driverLicense: '운전면허번호',
  card: '카드번호',
  account: '계좌번호',
  phone: '전화번호',
  email: '이메일',
  secret: '비밀값',
  keyword: '키워드',
};

export interface InputControlPolicy { version: 1; categories: InputControlCategory[]; keywords: string[] }
export interface InputControlMatch { kind: InputControlCategory | 'keyword'; start: number; end: number; keyword?: string }

interface Folded { text: string; starts: number[]; ends: number[] }

/** NFKC, with dashes folded to '-', keeping where each output character came from in the original. */
function fold(original: string, compact: boolean): Folded {
  const pieces: string[] = [];
  const starts: number[] = [];
  const ends: number[] = [];
  for (let i = 0; i < original.length;) {
    const point = original.codePointAt(i)!;
    const width = point > 0xffff ? 2 : 1;
    let piece = original.slice(i, i + width);
    // ASCII and Hangul syllables are already NFKC; only the rest pays for normalize().
    if (point >= 0x80 && !(point >= 0xac00 && point <= 0xd7a3)) piece = piece.normalize('NFKC').replace(/[‐-―−]/g, '-');
    if (compact) piece = /\s/.test(piece) ? '' : piece.toLowerCase();
    for (let k = 0; k < piece.length; k++) { starts.push(i); ends.push(i + width); }
    pieces.push(piece);
    i += width;
  }
  return { text: pieces.join(''), starts, ends };
}

const foldKeyword = (keyword: string) => fold(keyword, true).text;

/** A broken document returns undefined so a runtime keeps its last known good rule (spec R13). */
export function parseInputControlPolicy(value: unknown): InputControlPolicy | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const document = value as Record<string, unknown>;
  if (document.version !== 1 || !Array.isArray(document.categories) || !Array.isArray(document.keywords)) return undefined;
  const categories = INPUT_CONTROL_CATEGORIES.filter((category) => (document.categories as unknown[]).includes(category));
  const keywords: string[] = [];
  const seen = new Set<string>();
  for (const entry of document.keywords) {
    if (typeof entry !== 'string') continue;
    const keyword = entry.trim();
    const key = foldKeyword(keyword);
    if (!key || keyword.length > INPUT_CONTROL_MAX_KEYWORD_LENGTH || seen.has(key)) continue;
    if (keywords.length >= INPUT_CONTROL_MAX_KEYWORDS) break;
    seen.add(key);
    keywords.push(keyword);
  }
  return { version: 1, categories, keywords };
}

/** Several organizations with input control on: the union is the effective rule. */
export function mergeInputControlPolicies(policies: InputControlPolicy[]): InputControlPolicy {
  return parseInputControlPolicy({
    version: 1,
    categories: policies.flatMap((policy) => policy.categories),
    keywords: policies.flatMap((policy) => policy.keywords),
  })!;
}

function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = digits.length - 1, n = 0; i >= 0; i--, n++) {
    let digit = Number(digits[i]);
    if (n % 2) { digit *= 2; if (digit > 9) digit -= 9; }
    sum += digit;
  }
  return sum % 10 === 0;
}

function residentDate(value: string, today: string): boolean {
  const digits = value.replace(/\D/g, '');
  const gender = Number(digits[6]);
  const year = ([1, 2, 5, 6].includes(gender) ? 1900 : 2000) + Number(digits.slice(0, 2));
  const month = Number(digits.slice(2, 4));
  const day = Number(digits.slice(4, 6));
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    && date.toISOString().slice(0, 10) <= today;
}

const CARD_PREFIX = /^(?:3[47]|35(?:2[89]|[3-8])|4|5[1-5]|2[2-7]|6011|62|64[4-9]|65|9)/;
const DINERS_PREFIX = /^(?:30[0-5]|3[689])/;
const PHONE = new RegExp([
  '(?:\\+82[ -]?|\\(\\+82\\)[ -]?|0082[ -]?)(?:\\(0\\)[ -]?)?(?:1[016789]|70|50\\d|2|3[1-3]|4[1-4]|5[1-5]|6[1-4])[ -]?\\d{3,4}[ -]?\\d{4}',
  '(?:\\(02\\)|02\\)|01[016789]|070|050\\d|02|0(?:3[1-3]|4[1-4]|5[1-5]|6[1-4]))[ .-]?\\d{3,4}[ .-]?\\d{4}',
].join('|'), 'g');
const TOKENS = /(?<![A-Za-z0-9_-])(?:sk-(?:ant-|proj-|svcacct-|admin-)?[A-Za-z0-9_-]{16,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[abposr]-[A-Za-z0-9-]{10,}|https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/]+|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{35}|hf_[A-Za-z0-9]{30,}|npm_[A-Za-z0-9]{36}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/g;
const CREDENTIAL_URL = /(?<![A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s/:@]+:[^\s]*@[A-Za-z0-9.-]+(?::\d+)?/g;
const SECRET_FIELD = /(?<![A-Za-z0-9_-])(?:[A-Za-z][A-Za-z0-9]*[_-])*(?:api[_-]?key|access[_-]?(?:key|token)|refresh[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|pwd|secret|token|private[_-]?key)["']?[ \t]*[:=][ \t]*/gi;
const KOREAN_SECRET_LABEL = /(?:비밀번호|패스워드|비번|암호|토큰|인증\s?키|API\s?키|시크릿)[ \t]*[:=][ \t]*/gi;
/** Values that read as code or placeholders, not a credential (`os.environ[...]`, `string`, `${X}`). */
const NOT_A_VALUE = /^(?:[$%{<[(*`]|(?:process|os|env|self|this|config|settings|getenv|import)\b|(?:none|null|nil|undefined|true|false|str|string|number|required|optional)$)|\(/i;

const contextWords = {
  rrn: /주민|외국인\s*등록|등록\s*번호|resident|\brrn\b/i,
  passport: /여권|passport/i,
  // English 'account' alone also names cloud and user accounts ("AWS account ID"), so only bank wording counts.
  account: /계좌|입금|예금주|은행|bank\s*account|account\s*(?:number|no\b)|\bacct\b/i,
};

/**
 * Finds what the policy blocks in `original`. Spans address the original text (spec R11).
 * Built-in kinds are scanned in a fixed order and a later kind never reuses an earlier span.
 */
export function findInputControlMatches(original: string, policy: InputControlPolicy, today = new Date().toISOString().slice(0, 10)): InputControlMatch[] {
  if (!policy.categories.length && !policy.keywords.length) return [];
  const enabled = new Set(policy.categories);
  const { text, starts, ends } = fold(original, false);
  const taken = new Uint8Array(text.length);
  const matches: InputControlMatch[] = [];
  const free = (start: number, end: number) => end > start && !taken.subarray(start, end).some(Boolean);
  const add = (kind: InputControlCategory, start: number, end: number) => {
    if (!free(start, end)) return false;
    taken.fill(1, start, end);
    matches.push({ kind, start: starts[start], end: ends[end - 1] });
    return true;
  };
  const digitAt = (index: number) => /\d/.test(text[index] ?? '');

  /** Digit runs: try the whole candidate, then shorter prefixes, so a trailing field is not swallowed. */
  const scanDigits = (kind: InputControlCategory, pattern: RegExp, accept: (digits: string, value: string, start: number) => boolean) => {
    for (const match of text.matchAll(pattern)) {
      const start = match.index!;
      if (digitAt(start - 1) || (text[start - 1] === '-' && digitAt(start - 2))) continue;
      for (let length = match[0].length; length > 0; length--) {
        const value = match[0].slice(0, length);
        const end = start + length;
        if (!/\d$/.test(value) || digitAt(end) || (text[end] === '-' && digitAt(end + 1))) continue;
        if (accept(value.replace(/\D/g, ''), value, start) && add(kind, start, end)) break;
      }
    }
  };

  if (enabled.has('secret')) scanSecrets(text, add);
  if (enabled.has('email')) {
    for (const match of text.matchAll(/(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*\.[A-Za-z]{2,}(?![A-Za-z0-9-])/g)) {
      add('email', match.index!, match.index! + match[0].length);
    }
  }
  if (enabled.has('card')) {
    scanDigits('card', /\d(?:[ -]?\d){13,18}/g, (digits) => (
      digits.length === 14 ? DINERS_PREFIX.test(digits) : digits.length >= 15 && CARD_PREFIX.test(digits)
    ) && luhn(digits));
  }
  if (enabled.has('rrn')) {
    scanDigits('rrn', /\d{6}[ -]?[1-8]\d{6}/g, (digits, value) => digits.length === 13 && residentDate(value, today)
      && (/\D/.test(value) || contextWords.rrn.test(text)));
  }
  if (enabled.has('driverLicense')) scanDigits('driverLicense', /\d{2}-\d{2}-\d{6}-\d{2}/g, (digits) => digits.length === 12);
  if (enabled.has('phone')) {
    for (const match of text.matchAll(PHONE)) {
      const start = match.index!;
      const end = start + match[0].length;
      if (!digitAt(start - 1) && !digitAt(end) && text[start - 1] !== '+') add('phone', start, end);
    }
  }
  if (enabled.has('passport') && contextWords.passport.test(text)) {
    for (const match of text.matchAll(/(?<![A-Za-z0-9])[A-Za-z](?:\d{8}|\d{3}[A-Za-z]\d{4})(?![A-Za-z0-9])/g)) {
      add('passport', match.index!, match.index! + match[0].length);
    }
  }
  if (enabled.has('account') && contextWords.account.test(text)) {
    scanDigits('account', /\d(?:[ -]?\d){9,13}/g, (digits) => digits.length >= 10 && digits.length <= 14);
  }
  matches.push(...findKeywords(original, policy.keywords));
  return matches.sort((a, b) => a.start - b.start || a.end - b.end);
}

function scanSecrets(text: string, add: (kind: InputControlCategory, start: number, end: number) => boolean) {
  for (const match of text.matchAll(/-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY)-----/g)) {
    const marker = `-----END ${match[1]}-----`;
    const end = text.indexOf(marker, match.index! + match[0].length);
    add('secret', match.index!, end < 0 ? text.length : end + marker.length);
  }
  for (const pattern of [CREDENTIAL_URL, TOKENS]) {
    for (const match of text.matchAll(pattern)) add('secret', match.index!, match.index! + match[0].length);
  }
  for (const match of text.matchAll(/\bBearer[ \t]+([A-Za-z0-9._~+/=-]{8,})/gi)) {
    add('secret', match.index! + match[0].length - match[1].length, match.index! + match[0].length);
  }
  for (const [pattern, korean] of [[SECRET_FIELD, false], [KOREAN_SECRET_LABEL, true]] as const) {
    for (const match of text.matchAll(pattern)) {
      let start = match.index! + match[0].length;
      let end: number;
      const quote = text[start];
      if (quote === '"' || quote === "'") {
        start++;
        end = start;
        while (end < text.length && text[end] !== quote && text[end] !== '\n') end += text[end] === '\\' ? 2 : 1;
      } else {
        end = start;
        while (end < text.length && !/[\s,;&}\]"'<>]/.test(text[end])) end++;
      }
      const value = text.slice(start, Math.min(end, text.length));
      if (value.length < 4 || NOT_A_VALUE.test(value) || /^(.)\1*$/.test(value)) continue;
      if (korean && /^[\p{Script=Hangul}\s]+$/u.test(value)) continue;
      add('secret', start, Math.min(end, text.length));
    }
  }
}

function findKeywords(original: string, keywords: string[]): InputControlMatch[] {
  if (!keywords.length) return [];
  const { text, starts, ends } = fold(original, true);
  const matches: InputControlMatch[] = [];
  for (const keyword of keywords) {
    const needle = foldKeyword(keyword);
    if (!needle) continue;
    for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + needle.length)) {
      matches.push({ kind: 'keyword', start: starts[at], end: ends[at + needle.length - 1], keyword });
    }
  }
  return matches;
}

/** Hides characters in a preview. Not '*': the daemon's notice is rendered as Markdown, where '***' becomes emphasis. */
const HIDDEN = '•';

/** A preview that never repeats the whole value (spec R12). */
export function maskInputControlValue(kind: InputControlCategory, value: string): string {
  // The value's own Markdown characters (`kim_minsu`, `**pass`) are hidden too, so no preview can turn into emphasis.
  const plain = (char: string) => /[*_`~\\]/.test(char) ? HIDDEN : char;
  if (kind === 'secret') return `${[...value.slice(0, 4)].map(plain).join('')}${HIDDEN.repeat(4)}`;
  let keep = kind === 'rrn' ? 7 : 3;
  let preview = '';
  for (const char of value) {
    if (/[\p{L}\p{N}]/u.test(char)) preview += keep-- > 0 ? char : HIDDEN;
    else preview += plain(char);
  }
  return preview.length > 32 ? `${preview.slice(0, 32)}…` : preview;
}

/** "주민·외국인등록번호 2건(900101-1******), 키워드 '프로젝트X' 1건" — first preview per kind. */
export function describeInputControlMatches(text: string, matches: InputControlMatch[]): string {
  const groups = new Map<string, { label: string; count: number; preview?: string }>();
  for (const match of matches) {
    const key = match.kind === 'keyword' ? `keyword:${match.keyword}` : match.kind;
    const group = groups.get(key);
    if (group) { group.count++; continue; }
    groups.set(key, match.kind === 'keyword'
      ? { label: `${INPUT_CONTROL_LABELS.keyword} '${match.keyword}'`, count: 1 }
      : { label: INPUT_CONTROL_LABELS[match.kind], count: 1, preview: maskInputControlValue(match.kind, text.slice(match.start, match.end)) });
  }
  const order = (key: string) => {
    const index = INPUT_CONTROL_CATEGORIES.indexOf(key as InputControlCategory);
    return index < 0 ? INPUT_CONTROL_CATEGORIES.length : index;
  };
  return [...groups.entries()]
    .sort(([a], [b]) => order(a) - order(b))
    .map(([, group]) => `${group.label} ${group.count}건${group.preview ? `(${group.preview})` : ''}`)
    .join(', ');
}
