import { expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { SandboxConfigSchema } from '../persistence';
vi.mock('../sandbox/claudeProcessSandbox', () => ({ prepareClaudeProcessSandbox: vi.fn(async () => ({ spawn: (input: any) => spawn(process.execPath,input.args,{cwd:input.cwd,env:{PATH:process.env.PATH},stdio:['pipe','pipe','pipe']}),close:async()=>{} })) }));
import { createPiiMandatoryShell } from './mandatoryShell';
it('runs the existing Bash worker through the prepared launcher with stdio results', async () => {
 const tool=createPiiMandatoryShell({cwd:'/tmp',executable:'/bin/bash',config:SandboxConfigSchema.parse({enabled:true,networkMode:'blocked'})});
 const result=await tool.start({command:'printf synthetic-shell-value'},new AbortController().signal).result;
 expect(JSON.parse((result.content[0] as {text:string}).text).output).toBe('synthetic-shell-value');
});
it('does not launch PowerShell or invalid commands through the Linux adapter', async () => {
 const tool=createPiiMandatoryShell({cwd:'/tmp',executable:'/bin/bash',config:SandboxConfigSchema.parse({enabled:true,networkMode:'blocked'})});
 expect((await tool.start({command:''},new AbortController().signal).result).isError).toBe(true);
});
it('propagates unproven sandbox cleanup instead of returning a normal tool error', async () => {
 const {prepareClaudeProcessSandbox}=await import('../sandbox/claudeProcessSandbox');
 vi.mocked(prepareClaudeProcessSandbox).mockResolvedValueOnce({claudeConfigDir:'/tmp',spawn:input=>spawn(process.execPath,input.args,{cwd:input.cwd,env:{PATH:process.env.PATH},stdio:['pipe','pipe','pipe']}),close:async()=>{throw Error('unproven');}});
 const tool=createPiiMandatoryShell({cwd:'/tmp',executable:'/bin/bash',config:SandboxConfigSchema.parse({enabled:true,networkMode:'blocked'})});
 const run=tool.start({command:'printf test'},new AbortController().signal);
 await expect(run.result).rejects.toThrow('pii-shell-stop-unproven');
 await expect(run.stop()).rejects.toThrow('pii-shell-stop-unproven');
});
it('does not expand the next launcher write scope after cd outside the original root', async () => {
 const tool=createPiiMandatoryShell({cwd:'/tmp',executable:'/bin/bash',config:SandboxConfigSchema.parse({enabled:true,networkMode:'blocked'})});
 expect((await tool.start({command:'cd /'},new AbortController().signal).result).isError).toBe(true);
 expect(tool.currentDirectory()).toBe('/tmp');
});
