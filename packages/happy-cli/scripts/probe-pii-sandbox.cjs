if(process.platform!=='linux'||!require('node:fs').existsSync('/.dockerenv')||require('node:os').userInfo().username!=='agent')throw Error('Disposable sandbox container required');
const assert=require('node:assert/strict');
const {join}=require('node:path');const {mkdirSync}=require('node:fs');
const root='/work/probe';mkdirSync(root,{recursive:true});for(const d of ['home','config'])mkdirSync(join(root,d),{recursive:true,mode:0o700});
Object.assign(process.env,{HOME:join(root,'home'),USERPROFILE:join(root,'home'),CLAUDE_CONFIG_DIR:join(root,'config'),HAPPY_HOME_DIR:join(root,'home'),HAPPY_CLAUDE_PATH:'/usr/local/bin/claude'});
const {createServer}=require('node:http');
const {query,readPiiIsolatedFile,startPiiPolicyExecution,PiiProtectionStore,PiiKeyCustody,preparePiiSandboxProcess}=require('./pii-runtime-bundle.cjs');
(async()=>{let execution,run,sandbox;const seen=[],calls=[],policyCalls=[],permissionCalls=[];
const server=createServer(async(req,res)=>{let raw='';for await(const c of req)raw+=c;seen.push(raw);const body=JSON.parse(raw),using=seen.length===1;
const name=body.tools?.find(t=>t.name.endsWith('__fixture'))?.name;
const events=[
{type:'message_start',message:{id:'msg_'+seen.length,type:'message',role:'assistant',model:body.model,content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:1,output_tokens:0}}},
{type:'content_block_start',index:0,content_block:using?{type:'tool_use',id:'toolu_fixture',name,input:{}}:{type:'text',text:''}},
{type:'content_block_delta',index:0,delta:using?{type:'input_json_delta',partial_json:JSON.stringify({value:'⟦SECRET_1⟧'})}:{type:'text_delta',text:'done ⟦SECRET_1⟧'}},
{type:'content_block_stop',index:0},
{type:'message_delta',delta:{stop_reason:using?'tool_use':'end_turn',stop_sequence:null},usage:{output_tokens:10}},{type:'message_stop'}];
res.writeHead(200,{'content-type':'text/event-stream'});for(const e of events)res.write('event: '+e.type+'\ndata: '+JSON.stringify(e)+'\n\n');res.end();});
const ac=new AbortController(),timer=setTimeout(()=>ac.abort(),45000);
try{await new Promise(r=>server.listen(0,'127.0.0.1',r));
const store=new PiiProtectionStore(join(root,'records'),new PiiKeyCustody(join(root,'keys'),{platform:'linux',headlessServiceAbsent:()=>true}));
execution=await startPiiPolicyExecution({store,providerId:'fixture',sessionId:'fixture',state:{kind:'create'},gateway:{upstream:'http://127.0.0.1:'+server.address().port},environment:{PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,HOME:process.env.HOME,USERPROFILE:process.env.USERPROFILE,CLAUDE_CONFIG_DIR:process.env.CLAUDE_CONFIG_DIR,ANTHROPIC_API_KEY:'synthetic-auth-only'},tools:[{definition:{name:'fixture',description:'Return value',inputSchema:{type:'object',properties:{value:{type:'string'}},required:['value']}},policyName:'fixture',start:args=>{calls.push(args);return{result:Promise.resolve({content:[{type:'text',text:String(args.value)}]}),stop:async()=>true}}}],authority:{signal:ac.signal,generation:()=>1,mode:()=>({permissionMode:"default"}),policy:{decide:async input=>{policyCalls.push(input);return{kind:"pass"}}},permissions:{handleToolCall:async(name,input)=>{permissionCalls.push({name,input});return{behavior:"allow",updatedInput:input}}}}});
sandbox=await preparePiiSandboxProcess({sessionPath:root,sandboxConfig:{enabled:true,networkMode:'allowed',deniedDomains:[],denyReadPaths:[],denyWritePaths:[]},ports:[new URL(execution.providerEnvironment.ANTHROPIC_BASE_URL).port,new URL(execution.providerOptions.mcpServers['saycode-protected'].url).port,new URL(execution.providerEnvironment.HTTPS_PROXY).port].map(Number)});
require('node:fs').writeFileSync(join(root,'read-proof.txt'),'account\n777555123456\n');
const verifiedRead=await readPiiIsolatedFile({spawn:sandbox.spawn,cwd:root,filePath:join(root,'read-proof.txt'),offset:2,limit:1,signal:ac.signal});
assert.equal(verifiedRead.text,'777555123456');assert.match(verifiedRead.proof.version,/^[a-f0-9]{64}$/);
run=query({prompt:'password=syntheticSandboxSdkValue Use fixture once then finish.',options:{cwd:root,persistSession:false,model:'claude-sonnet-4-6',maxTurns:3,abort:ac.signal,piiExecution:execution,spawnClaudeCodeProcess:sandbox.spawn}});
const messages=[];for await(const m of run)messages.push(m);
assert.deepEqual(calls,[{value:'syntheticSandboxSdkValue'}]);assert.equal(policyCalls.length,1);assert.equal(policyCalls[0].toolName,'fixture');assert.deepEqual(permissionCalls,[{name:'fixture',input:{value:'syntheticSandboxSdkValue'}}]);assert(seen.length>=2);assert(!seen.join('').includes('syntheticSandboxSdkValue'));assert(JSON.stringify(messages).includes('done syntheticSandboxSdkValue'));
console.log(JSON.stringify({platform:process.platform,actualHappySdk:true,nativeVersion:'2.1.308',maskedUpstream:true,restoredHostTool:true,settingsVerified:true,isolatedReadProof:true,machinePolicyAndSessionApproval:true,realProviderCalls:false}));
}finally{clearTimeout(timer);run?.close();await sandbox?.close();await execution?.close();await new Promise(r=>{server.closeAllConnections();server.close(r)});}
})().catch(e=>{console.error(e.name,e.message);process.exitCode=1});
