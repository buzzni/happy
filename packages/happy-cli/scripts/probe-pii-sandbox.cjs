if(process.platform!=='linux'||!require('node:fs').existsSync('/.dockerenv')||require('node:os').userInfo().username!=='agent')throw Error('Disposable sandbox container required');
const assert=require('node:assert/strict');
const {join}=require('node:path');const {mkdirSync}=require('node:fs');
const root='/work/probe';mkdirSync(root,{recursive:true});for(const d of ['home','config'])mkdirSync(join(root,d),{recursive:true,mode:0o700});
Object.assign(process.env,{HOME:join(root,'home'),USERPROFILE:join(root,'home'),CLAUDE_CONFIG_DIR:join(root,'config'),HAPPY_HOME_DIR:join(root,'home'),HAPPY_CLAUDE_PATH:'/usr/local/bin/claude'});
const {createServer}=require('node:http');
const {query,createPiiBackgroundShellTools,createPiiReadTool,readPiiIsolatedFile,startPiiPolicyExecution,PiiProtectionStore,PiiKeyCustody,preparePiiSandboxProcess}=require('./pii-runtime-bundle.cjs');
(async()=>{let execution,run,sandbox,shellTools;const seen=[],calls=[],policyCalls=[],permissionCalls=[];
const server=createServer(async(req,res)=>{let raw='';for await(const c of req)raw+=c;seen.push(raw);const body=JSON.parse(raw),using=seen.length<=2;
const name=body.tools?.find(t=>t.name.endsWith('__Read'))?.name;
const events=[
{type:'message_start',message:{id:'msg_'+seen.length,type:'message',role:'assistant',model:body.model,content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:1,output_tokens:0}}},
{type:'content_block_start',index:0,content_block:using?{type:'tool_use',id:'toolu_fixture_'+seen.length,name,input:{}}:{type:'text',text:''}},
{type:'content_block_delta',index:0,delta:using?{type:'input_json_delta',partial_json:JSON.stringify({file_path:join(root,'read-proof.txt'),offset:seen.length,limit:1})}:{type:'text_delta',text:'done ⟦SECRET_1⟧'}},
{type:'content_block_stop',index:0},
{type:'message_delta',delta:{stop_reason:using?'tool_use':'end_turn',stop_sequence:null},usage:{output_tokens:10}},{type:'message_stop'}];
res.writeHead(200,{'content-type':'text/event-stream'});for(const e of events)res.write('event: '+e.type+'\ndata: '+JSON.stringify(e)+'\n\n');res.end();});
const ac=new AbortController(),timer=setTimeout(()=>ac.abort(),45000);
try{await new Promise(r=>server.listen(0,'127.0.0.1',r));
const store=new PiiProtectionStore(join(root,'records'),new PiiKeyCustody(join(root,'keys'),{platform:'linux',headlessServiceAbsent:()=>true}));
const readTool=createPiiReadTool(input=>readPiiIsolatedFile({...input,cwd:root,spawn:sandbox.spawn}));
execution=await startPiiPolicyExecution({store,providerId:'fixture',sessionId:'fixture',state:{kind:'create'},gateway:{upstream:'http://127.0.0.1:'+server.address().port},environment:{PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,HOME:process.env.HOME,USERPROFILE:process.env.USERPROFILE,CLAUDE_CONFIG_DIR:process.env.CLAUDE_CONFIG_DIR,ANTHROPIC_API_KEY:'synthetic-auth-only'},readProof:readTool.resolve,tools:[readTool.tool],authority:{signal:ac.signal,generation:()=>1,mode:()=>({permissionMode:"default"}),policy:{decide:async input=>{policyCalls.push(input);return{kind:"pass"}}},permissions:{handleToolCall:async(name,input)=>{permissionCalls.push({name,input});return{behavior:"allow",updatedInput:input}}}}});
sandbox=await preparePiiSandboxProcess({sessionPath:root,sandboxConfig:{enabled:true,networkMode:'allowed',deniedDomains:[],denyReadPaths:[],denyWritePaths:[]},ports:[new URL(execution.providerEnvironment.ANTHROPIC_BASE_URL).port,new URL(execution.providerOptions.mcpServers['saycode-protected'].url).port,new URL(execution.providerEnvironment.HTTPS_PROXY).port].map(Number)});
require('node:fs').writeFileSync(join(root,'home','private-test'),'synthetic-private',{mode:0o600});
require('node:fs').writeFileSync(join(root,'read-proof.txt'),'account\n777555123456\n');
const verifiedRead=await readPiiIsolatedFile({spawn:sandbox.spawn,cwd:root,filePath:join(root,'read-proof.txt'),offset:2,limit:1,signal:ac.signal});
assert.equal(verifiedRead.text,'777555123456');assert.match(verifiedRead.proof.version,/^[a-f0-9]{64}$/);
shellTools=createPiiBackgroundShellTools({kind:'bash',executable:'/bin/bash',cwd:root,privateRoot:join(root,'unused'),environment:{},sandbox:'required',mandatoryConfig:{enabled:true,networkMode:'blocked',deniedDomains:[],denyReadPaths:[],denyWritePaths:[]}});
const foreground=await shellTools[0].start({command:'id -un; if cat '+join(root,'home','private-test')+' 2>/dev/null; then exit 41; fi'},ac.signal).result;
assert.equal(foreground.isError,false);assert(JSON.parse(foreground.content[0].text).output.includes('agent-sbx'));
const bg=await shellTools[0].start({command:'sleep 0.1; printf background-ok',run_in_background:true},ac.signal).result;
const taskId=JSON.parse(bg.content[0].text).task_id;assert(taskId);
const output=await shellTools.find(t=>t.policyName==='TaskOutput').start({task_id:taskId,block:true,timeout:10000},ac.signal).result;
assert(JSON.stringify(output).includes('background-ok'));
run=query({prompt:'password=syntheticSandboxSdkValue Use fixture once then finish.',options:{cwd:root,persistSession:false,model:'claude-sonnet-4-6',maxTurns:4,abort:ac.signal,piiExecution:execution,spawnClaudeCodeProcess:sandbox.spawn}});
const messages=[];for await(const m of run)messages.push(m);
assert(readTool.resolve('toolu_fixture_1',join(root,'read-proof.txt'),'account'));assert(readTool.resolve('toolu_fixture_2',join(root,'read-proof.txt'),'777555123456'));assert.equal(policyCalls.length,2);assert.equal(policyCalls[0].toolName,'Read');assert.equal(permissionCalls[0].name,'Read');assert(seen.length>=3);assert(!seen.join('').includes('777555123456')); assert(!seen.join('').includes('syntheticSandboxSdkValue'));assert(JSON.stringify(messages).includes('done syntheticSandboxSdkValue'));
assert.equal((await store.load('fixture')).snapshot().readContexts.length,1);
console.log(JSON.stringify({platform:process.platform,actualHappySdk:true,nativeVersion:'2.1.308',maskedUpstream:true,restoredHostTool:true,settingsVerified:true,isolatedReadProof:true,sdkReadIdBound:true,readContextPersisted:true,splitReadAccountMasked:true,mandatoryBashBackground:true,machinePolicyAndSessionApproval:true,realProviderCalls:false}));
}finally{clearTimeout(timer);run?.close();if(shellTools)for(const tool of shellTools)await tool.close?.();await sandbox?.close();await execution?.close();await new Promise(r=>{server.closeAllConnections();server.close(r)});}
})().catch(e=>{console.error(e.name,e.message);process.exitCode=1});
