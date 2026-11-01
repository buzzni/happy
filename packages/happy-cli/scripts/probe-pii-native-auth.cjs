// Synthetic-only, installed CLI probe. The root setup owns conflicting managed settings.
if(process.platform!=='linux'||!require('node:fs').existsSync('/.dockerenv')||require('node:os').userInfo().username!=='agent')throw Error('Disposable sandbox container required');
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),{join}=require('node:path'),{createHash}=require('node:crypto'),{createServer}=require('node:http');
const {startPiiGateway,startPiiNativeWebTools}=require('./pii-runtime-bundle.cjs');
(async()=>{
 const root=await fs.mkdtemp('/tmp/pii-native-auth-');let gateway,native;const received=[],auth=[];
 const server=createServer(async(req,res)=>{let text='';for await(const chunk of req)text+=chunk;received.push(text);auth.push(req.headers.authorization==='Bearer synthetic-selected-token'&&!req.headers['x-injected-canary']);res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({id:'msg_probe',type:'message',role:'assistant',model:'fixture',content:[{type:'text',text:'Verified ⟦EMAIL_1⟧'}],stop_reason:'end_turn',stop_sequence:null,usage:{input_tokens:1,output_tokens:1}}))});
 try{
 await new Promise(r=>server.listen(0,'127.0.0.1',r));gateway=await startPiiGateway({upstream:'http://127.0.0.1:'+server.address().port,transportEnvironment:{}});
 const executable='/usr/local/bin/claude';native=await startPiiNativeWebTools({executable,sha256:createHash('sha256').update(await fs.readFile(executable)).digest('hex'),privateRoot:root,gatewayUrl:gateway.baseUrl,environment:{PATH:process.env.PATH,ANTHROPIC_AUTH_TOKEN:'synthetic-selected-token'},mandatorySandbox:{sessionPath:'/work',config:{enabled:true,networkMode:'allowed',deniedDomains:[],denyReadPaths:[],denyWritePaths:[]}}});
 const directories=await fs.readdir(root);assert.equal(directories.length,1);assert.deepEqual(await fs.readdir(join(root,directories[0])),[]);
 const result=await native.tools.find(t=>t.policyName==='WebSearch').start({query:'synthetic@example.com'},new AbortController().signal).result;
 assert.notEqual(result.isError,true);assert(received.length>0);assert(auth.every(Boolean));assert(!received.join('').includes('synthetic@example.com'));assert(JSON.stringify(result).includes('synthetic@example.com'));
 const beforeFetch=received.length;
 const fetched=await native.tools.find(t=>t.policyName==='WebFetch').start({url:'https://example.com/fixture',prompt:'Summarize the contact details'},new AbortController().signal).result;
 assert.notEqual(fetched.isError,true);assert(received.length>beforeFetch);
 const summaries=received.slice(beforeFetch).join('');assert(!summaries.includes('fetched@example.com'));assert(!summaries.includes('fetchedSecret'));assert(summaries.includes('⟦EMAIL_'));assert(summaries.includes('⟦SECRET_'));assert(auth.every(Boolean));
 await native.close();assert.deepEqual(await fs.readdir(root),[]);
 console.log(JSON.stringify({nativeVersion:'2.1.308',managedConflict:true,selectedBearerAuth:true,mandatorySandbox:true,privateNamespaceSettings:true,maskedSearch:true,maskedFetch:true,realProviderCalls:false}));
 }finally{await native?.close();await gateway?.close();await new Promise(r=>{server.closeAllConnections();server.close(r)});await fs.rm(root,{recursive:true,force:true})}
})().catch(e=>{console.error(e.name,e.message);process.exitCode=1});
