// Only a disposable installed Linux launcher fixture under a mandatory machine policy, never a real provider.
if(process.platform!=='linux'||!require('node:fs').existsSync('/.dockerenv')||require('node:os').userInfo().username!=='agent')throw Error('Disposable sandbox container required');
const fs=require('node:fs'),assert=require('node:assert/strict'),{join}=require('node:path'),{execFileSync}=require('node:child_process');
const root='/work/one-shot',directory=join(root,'project');
for(const path of [root,directory]){fs.mkdirSync(path,{recursive:true});fs.chmodSync(path,0o2770)}
fs.mkdirSync(join(root,'home'),{recursive:true,mode:0o700});
Object.assign(process.env,{HAPPY_HOME_DIR:join(root,'home')});
const {createDaemonPiiOneShotRuntime,createPiiProviderIsolation,runPiiHostOneShot,PiiLaunchFence,createNodeAiCredentialRuntime}=require('./pii-runtime-bundle.cjs');
const observed='/tmp/pii-one-shot-observed.json';
const table=()=>{try{return execFileSync('/usr/bin/ps',['-u','agent-sbx','-o','pid=,stat=,etimes=,comm='],{encoding:'utf8'}).split('\n').map(line=>line.trim()).filter(Boolean).map(line=>{const [pid,stat,age,...comm]=line.split(/\s+/);return {pid,stat,age:Number(age),comm:comm.join(' ')}})}catch(error){if(error.status===1)return [];throw error}};
(async()=>{
 assert.equal(JSON.parse(fs.readFileSync('/etc/aplus/sandbox-policy.json','utf8')).mode,'mandatory');
 // Earlier probes in the same container may still be tearing down; only this call's processes are judged.
 const before=new Set(table().map(row=>row.pid)),relaysBefore=new Set(fs.readdirSync('/run/abp-mcp'));
 const fence=new PiiLaunchFence(join(root,'fence'));
 await fence.record({projectId:'protected',directory,changeId:'1',piiMode:'host-masking',sessionIds:['owned']});fence.setSynchronizer(async()=>{});
 const authority={personalSelected:false,oneShotPolicyCompatible:true,launch:{version:1,mode:'host-masking',projectId:'protected',sessionId:'owned',providerId:'claude:owned',agent:'claude',directory,stateRoot:join(root,'pii'),state:'resume'}};
 let resolves=0,isolatedRuns=0;
 const isolation=createPiiProviderIsolation({sandboxConfig:async()=>({enabled:true,networkMode:'allowed',deniedDomains:[],denyReadPaths:[],denyWritePaths:[]})});
 const runtime=createDaemonPiiOneShotRuntime({platform:'linux',environment:{PATH:process.env.PATH},ready:()=>true,fence,
  resolve:async()=>{resolves++;return authority},
  credentials:{sessionEnvironment:async()=>({ANTHROPIC_API_KEY:'synthetic-one-shot-key'}),launchSession:async(_environment,work)=>work()},
  // The only fixture override: the packaged CLI path. Policy, isolation, gateway and upstream are the production composition.
  execute:input=>{if(input.isolation)isolatedRuns++;return runPiiHostOneShot({...input,executablePath:'/usr/local/bin/claude'})},
  mandatoryIsolation:isolation});
 const scope={projectId:'protected',cwd:directory,sessionId:'owned',confirmedReceipt:{opaque:'fixture-proof'}};
 assert.deepEqual(await runtime.capabilities(scope),{piiOneShotV1:true});
 const result=await runtime.generate({...scope,runId:'run1',prompt:'Write one line for one-shot-pii@example.com',model:'claude-haiku-4-5'});
 assert.deepEqual(result,{ok:true,text:'Draft for one-shot-pii@example.com'});
 const requests=JSON.parse(fs.readFileSync(observed,'utf8')).filter(request=>!request.held);
 assert(requests.length>=1);assert.equal(isolatedRuns,1);
 for(const request of requests){
  assert(request.body.includes('⟦EMAIL_1⟧'));assert(!request.body.includes('one-shot-pii@example.com'));
  // The provider issuing this request runs as the sandbox UID; the gateway upstream used the installation proxy.
  assert(request.processes.some(line=>/^agent-sbx\s/.test(line)&&line.includes('/usr/local/bin/claude')));
  assert.equal(request.viaInstallationProxy,true);
 }
 assert(resolves>=3+requests.length);
 // Success means the whole launcher tree of this call already exited: nothing of it may still run at return.
 // Run with --init so exited orphans are reaped; a zombie holds no descriptors and runs no code.
 const ours=()=>table().filter(row=>!before.has(row.pid));
 const liveAtReturn=ours().filter(row=>!row.stat.startsWith('Z'));
 assert.deepEqual(liveAtReturn,[],'live at success return '+JSON.stringify({before:[...before],liveAtReturn}));
 assert.deepEqual(fs.readdirSync('/run/abp-mcp').filter(name=>!relaysBefore.has(name)),[],'relay socket after success');
 // Cancellation mid-request: the answer may come first, but the daemon closes only once the tree has exited.
 const held=runtime.generate({...scope,runId:'run2',prompt:'HOLD one line for one-shot-hold@example.com',model:'claude-haiku-4-5'});
 for(let i=0;i<300&&!JSON.parse(fs.readFileSync(observed,'utf8')).some(request=>request.held);i++)await new Promise(r=>setTimeout(r,100));
 assert(JSON.parse(fs.readFileSync(observed,'utf8')).some(request=>request.held&&!request.body.includes('one-shot-hold@example.com')));
 assert.deepEqual(await runtime.cancel({projectId:'protected',runId:'run2'}),{accepted:true});
 assert.deepEqual(await held,{ok:false,code:'cancelled'});
 assert.equal(await runtime.close(),true);
 const liveAfterCancel=ours().filter(row=>!row.stat.startsWith('Z'));
 assert.deepEqual(liveAfterCancel,[],'live after cancel close '+JSON.stringify(liveAfterCancel));
 assert.deepEqual(fs.readdirSync('/run/abp-mcp').filter(name=>!relaysBefore.has(name)),[],'relay socket after cancel close');
 // A proven personal login of the daemon user: the token stays in the host gateway; the sandbox gets a placeholder.
 const agentHome='/home/agent',token='sk-ant-oat01-synthetic-container-personal';
 fs.mkdirSync(join(agentHome,'.claude'),{recursive:true,mode:0o700});
 fs.writeFileSync(join(agentHome,'.claude','.credentials.json'),JSON.stringify({claudeAiOauth:{accessToken:token,refreshToken:'never-read',expiresAt:Date.now()+3_600_000,scopes:['user:inference','user:profile']}}),{mode:0o600});
 fs.writeFileSync(join(agentHome,'.claude.json'),JSON.stringify({oauthAccount:{emailAddress:'person@example.com',organizationUuid:'personal-org'}}),{mode:0o600});
 const credentials=createNodeAiCredentialRuntime({enable:async()=>{},stop:async()=>{},status:()=>({state:'stopped',lastErrorKind:null})},{HOME:agentHome,PATH:process.env.PATH},agentHome);
 const personalAuthority={...authority,personalSelected:true,authSelection:'machine-personal'},personalSeen=JSON.parse(fs.readFileSync(observed,'utf8')).length;
 const personal=createDaemonPiiOneShotRuntime({platform:'linux',environment:{PATH:process.env.PATH},ready:()=>true,fence,resolve:async()=>personalAuthority,
  credentials:{sessionEnvironment:(agent,selection)=>credentials.sessionEnvironment(agent,selection),launchSession:credentials.launchSession,
   personalCredential:environment=>credentials.personalCredential(environment),recheckPersonal:environment=>credentials.recheckPersonal(environment)},
  execute:input=>runPiiHostOneShot({...input,executablePath:'/usr/local/bin/claude'}),mandatoryIsolation:isolation});
 assert.deepEqual(await personal.capabilities(scope),{piiOneShotV1:true});
 assert.deepEqual(await personal.generate({...scope,runId:'run3',prompt:'Write one line for one-shot-pii@example.com',model:'claude-haiku-4-5'}),{ok:true,text:'Draft for one-shot-pii@example.com'});
 const personalRequests=JSON.parse(fs.readFileSync(observed,'utf8')).slice(personalSeen);
 assert(personalRequests.length>=1);
 for(const request of personalRequests){
  assert.equal(request.authorization,'Bearer '+token);
  const summary=request.sandboxEnviron.map(environ=>({length:environ.length,realToken:environ.includes(token),
   auth:environ.split('\0').filter(entry=>/^(?:ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|CLAUDE_CODE_OAUTH_TOKEN)=/.test(entry)).map(entry=>entry.replace(/=(.*)$/,(_m,value)=>'='+(!value?'':value.startsWith('pii-local-')?'pii-local-…':'other')))}));
  // No sandboxed process holds the real token or any other credential; the provider holds only the local placeholder.
  assert(summary.length>=1&&summary.every(row=>!row.realToken&&!row.auth.some(entry=>entry.endsWith('=other')))
   &&summary.some(row=>row.auth.includes('CLAUDE_CODE_OAUTH_TOKEN=pii-local-…')),'sandbox environment '+JSON.stringify(summary));
  assert(!request.body.includes('one-shot-pii@example.com')&&!request.body.includes('person@example.com'));
 }
 assert.equal(await personal.close(),true);
 assert.deepEqual(ours().filter(row=>!row.stat.startsWith('Z')),[]);
 console.log(JSON.stringify({platform:process.platform,machinePolicy:'mandatory',capability:true,personalMandatory:true,personalBearerOnlyUpstream:true,sandboxHeldPlaceholderOnly:true,installedLauncher:true,providerUid:'agent-sbx',maskedUpstream:true,restored:true,
  installationProxyUpstream:true,modelRequests:requests.length,authorityChecks:resolves,liveProcessesOfCallAtReturn:0,cancelledMidRequest:true,liveProcessesAfterCancelClose:0,newRelaySocketsAfter:0,priorProbeProcesses:before.size,realProviderCalls:false}));
})().catch(e=>{console.error(e.name,e.message);process.exitCode=1});
