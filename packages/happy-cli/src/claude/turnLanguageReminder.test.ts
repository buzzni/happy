import { describe, expect, it } from 'vitest';
import { createTurnLanguageReminder, dominantScript } from './turnLanguageReminder';

const englishLog = 'The upload tool only reads files inside the project folder. Move the file and try again. '.repeat(6);
const koreanLog = '빌드가 끝났습니다. 화면 서버를 다시 띄웠습니다. '.repeat(12);

describe('dominantScript', () => {
    it('names the script a person wrote in, ignoring the English the daemon adds around it', () => {
        expect(dominantScript('팀장님께 진행 상황 메일 보내줘')).toBe('ko');
        expect(dominantScript('<title>Name this conversation</title>\n로그인 화면 고쳐줘')).toBe('ko');
        expect(dominantScript('進捗をメールで送ってください')).toBe('ja');
        expect(dominantScript('请把进度发邮件给我')).toBe('zh');
        expect(dominantScript('What did you change?')).toBeNull();
        expect(dominantScript('ls -la')).toBeNull();
    });

    // People writing Korean quote Japanese or Chinese text; people writing those rarely write Hangul (#1542 review).
    it('takes a Korean request that quotes Japanese or Chinese as Korean', () => {
        expect(dominantScript('이 문장 번역해 줘: 進捗をメールで送ってください。今週の作業内容をまとめてください')).toBe('ko');
        expect(dominantScript('이거 뜻이 뭐야? 请把进度发邮件给我，并总结本周的工作')).toBe('ko');
    });
});

// A long Claude turn switched to English after an English tool error and wrote its final report in English
// (aplus-dev-studio-desktop specs/prompt-delivery-restructure local-verification §12, C-2).
describe('turn language reminder', () => {
    it('adds one factual line after a long tool result in another script, for a person writing Korean', () => {
        const reminder = createTurnLanguageReminder();
        reminder.startTurn('사진 올리기도 확인해 줘');

        const context = reminder.afterTool({ stdout: englishLog, stderr: '' });

        expect(context).toContain('Korean');
        expect(context).not.toMatch(/\b(must|always|never)\b/i);
    });

    it('stays quiet for short results, results in the person\'s script, and people writing English', () => {
        const reminder = createTurnLanguageReminder();
        reminder.startTurn('사진 올리기도 확인해 줘');
        expect(reminder.afterTool('ok')).toBeUndefined();
        expect(reminder.afterTool(koreanLog)).toBeUndefined();

        reminder.startTurn('Check the photo upload too');
        expect(reminder.afterTool(englishLog)).toBeUndefined();
    });

    it('repeats only after several more tool results in the same turn, and starts over with a new turn', () => {
        const reminder = createTurnLanguageReminder({ every: 3 });
        reminder.startTurn('배포 준비해 줘');
        expect(reminder.afterTool(englishLog)).toBeDefined();
        expect(reminder.afterTool(englishLog)).toBeUndefined();
        expect(reminder.afterTool(englishLog)).toBeUndefined();
        expect(reminder.afterTool(englishLog)).toBeDefined();

        reminder.startTurn('다시 해 줘');
        expect(reminder.afterTool(englishLog)).toBeDefined();
    });

    // A real run read a 26 KB English man page with Read, whose result nests the text in `file.content`.
    it('reads text wherever a tool result nests it, such as a Read result\'s file content', () => {
        const reminder = createTurnLanguageReminder();
        reminder.startTurn('man ls 내용을 읽고 정리해 줘');
        expect(reminder.afterTool({ type: 'text', file: { filePath: '/tmp/한글 폴더/ls.txt', content: englishLog, numLines: 525 } })).toBeDefined();
    });

    it('reads text out of MCP content blocks and ignores what it cannot read', () => {
        const reminder = createTurnLanguageReminder();
        reminder.startTurn('페이지 열어 줘');
        expect(reminder.afterTool({ content: [{ type: 'text', text: englishLog }] })).toBeDefined();

        reminder.startTurn('페이지 열어 줘');
        expect(reminder.afterTool(undefined)).toBeUndefined();
        expect(reminder.afterTool({ content: [{ type: 'image', data: 'x'.repeat(2000) }] })).toBeUndefined();
    });

    it('says nothing before any turn starts', () => {
        expect(createTurnLanguageReminder().afterTool(englishLog)).toBeUndefined();
    });
});
