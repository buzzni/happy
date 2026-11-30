import { describe, expect, it } from 'vitest';
import { PiiReadContexts } from './readContext';

const request = (id: string, path: string, text: string, name = 'Read', is_error = false) => ({ messages: [
    { role: 'assistant', content: [{ type: 'tool_use', id, name, input: { file_path: path } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text, is_error }] },
] });
describe('verified Read file context', () => {
    it('inherits only across the same verified identity and version', () => {
        const contexts = new PiiReadContexts();
        const proof = (_id: string, path: string) => ({ path, identity: path, version: 'v1' });
        contexts.collect(request('a', '/a.csv', '계좌번호,여권'), proof);
        expect(contexts.collect(request('b', '/a.csv', '777555123456,M12345678'), proof).get('b')).toContain('account passport');
        expect(contexts.collect(request('c', '/b.csv', '777555123456,M12345678'), proof).get('c')).not.toContain('account passport');
        expect(contexts.collect(request('d', '/a.csv', '777555123456,M12345678'), (_id, path) => ({ path, identity: path, version: 'v2' })).get('d')).not.toContain('account passport');
    });
    it('never trusts a body-supplied version, a missing proof, an error, or a non-Read tool', () => {
        const contexts = new PiiReadContexts();
        const proof = (_id: string, path: string) => ({ path, identity: path, version: 'v1' });
        contexts.collect(request('a', '/a.csv', '계좌번호', 'Bash'), proof);
        expect(contexts.collect(request('b', '/a.csv', '777555123456'), proof).get('b')).not.toContain('account');
        contexts.collect(request('c', '/a.csv', '계좌번호', 'Read', true), proof);
        expect(contexts.collect(request('d', '/a.csv', '777555123456'), proof).get('d')).not.toContain('account');
        contexts.collect(request('e', '/a.csv', '계좌번호'), proof);
        expect(contexts.collect(request('f', '/a.csv', '777555123456'), () => undefined).has('f')).toBe(false);
        expect(contexts.collect(request('g', '/a.csv', '777555123456'), (_id, path) => ({ path: path + '.other', identity: path, version: 'v1' })).has('g')).toBe(false);
    });
});
it('learns native MCP file context only from file content, not JSON metadata or its path', () => {
 const path='/account/file.txt', contexts=new PiiReadContexts();
 const proof=()=>({path,identity:'1:2',version:'v1'});
 const text=JSON.stringify({type:'text',file:{filePath:path,content:'ordinary content',startLine:1}});
 contexts.collect(request('native',path,text,'mcp__saycode-protected__Read'),proof);
 expect(contexts.snapshot()[0].account).toBe(false);
 const header=JSON.stringify({type:'text',file:{filePath:path,content:'account',startLine:1}});
 contexts.collect(request('header',path,header,'mcp__saycode-protected__Read'),proof);
 expect(contexts.snapshot()[0].account).toBe(true);
});
