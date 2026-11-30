// Synthetic-only, installed CLI probe. The root setup owns conflicting managed settings.
if(process.platform!=='linux'||!require('node:fs').existsSync('/.dockerenv')||require('node:os').userInfo().username!=='agent')throw Error('Disposable sandbox container required');
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),{join}=require('node:path'),{createHash}=require('node:crypto'),{createServer}=require('node:http');
const {startPiiGateway,startPiiNativeWebTools}=require('./pii-runtime-bundle.cjs');
(async()=>{
 const root=await fs.mkdtemp('/tmp/pii-native-auth-');let gateway,native;const received=[],auth=[];
 const server=createServer(async(req,res)=>{let text='';for await(const chunk of req)text+=chunk;received.push(text);auth.push(req.headers.authorization==='Bearer synthetic-selected-token'&&!req.headers['x-injected-canary']);res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({id:'msg_probe',type:'message',role:'assistant',model:'fixture',content:[{type:'text',text:'Verified ⟦EMAIL_1⟧'}],stop_reason:'end_turn',stop_sequence:null,usage:{input_tokens:1,output_tokens:1}}))});
 try{
 await new Promise(r=>server.listen(0,'127.0.0.1',r));gateway=await startPiiGateway({upstream:'http://127.0.0.1:'+server.address().port,transportEnvironment:{}});
 const executable='/usr/local/bin/claude';native=await startPiiNativeWebTools({executable,sha256:createHash('sha256').update(await fs.readFile(executable)).digest('hex'),privateRoot:root,gatewayUrl:gateway.baseUrl,environment:{PATH:process.env.PATH,ANTHROPIC_AUTH_TOKEN:'synthetic-selected-token'},nativeFiles:true,mandatorySandbox:{sessionPath:'/work',config:{enabled:true,networkMode:'allowed',deniedDomains:[],denyReadPaths:[],denyWritePaths:[]}}});
 const directories=await fs.readdir(root);assert.equal(directories.length,1);assert.deepEqual(await fs.readdir(join(root,directories[0])),[]);
 const result=await native.tools.find(t=>t.policyName==='WebSearch').start({query:'synthetic@example.com'},new AbortController().signal).result;
 assert.notEqual(result.isError,true);assert(received.length>0);assert(auth.every(Boolean));assert(!received.join('').includes('synthetic@example.com'));assert(JSON.stringify(result).includes('synthetic@example.com'));
 const beforeFetch=received.length;
 const fetched=await native.tools.find(t=>t.policyName==='WebFetch').start({url:'https://example.com/fixture',prompt:'Summarize the contact details'},new AbortController().signal).result;
 assert.notEqual(fetched.isError,true);assert(received.length>beforeFetch);
 const summaries=received.slice(beforeFetch).join('');assert(!summaries.includes('fetched@example.com'));assert(!summaries.includes('fetchedSecret'));assert(summaries.includes('⟦EMAIL_'));assert(summaries.includes('⟦SECRET_'));assert(auth.every(Boolean));
 const call=async(name,args,id)=>{const result=await native.tools.find(t=>t.policyName===name).start(args,new AbortController().signal,id?{toolUseId:id}:undefined).result;assert.notEqual(result.isError,true);return result};
 const path='/work/native-phone.txt';await fs.writeFile(path,'account\n777555123456\ncontact 010-1234-5678\n',{mode:0o660});
 const read=await call('Read',{file_path:path},'native_read_1');assert(native.readProof('native_read_1',path,read.content[0].text));
 await call('Edit',{file_path:path,old_string:'010-1234-5678',new_string:'010-9876-5432'});assert((await fs.readFile(path,'utf8')).includes('010-9876-5432'));
 await call('Write',{file_path:'/work/native-created.txt',content:'created through native sandbox'});assert.equal(await fs.readFile('/work/native-created.txt','utf8'),'created through native sandbox');
 const notebook='/work/native.ipynb';await fs.writeFile(notebook,JSON.stringify({cells:[{id:'cell-a',cell_type:'code',source:['print(1)'],metadata:{},execution_count:null,outputs:[]}],metadata:{},nbformat:4,nbformat_minor:5}),{mode:0o660});
 await call('Read',{file_path:notebook},'native_read_notebook');await call('NotebookEdit',{notebook_path:notebook,cell_id:'cell-a',new_source:'print(2)',edit_mode:'replace'});assert(JSON.stringify(JSON.parse(await fs.readFile(notebook,'utf8')).cells[0].source).includes('print(2)'));
 await native.close();assert.deepEqual(await fs.readdir(root),[]);
 console.log(JSON.stringify({nativeVersion:'2.1.308',managedConflict:true,selectedBearerAuth:true,mandatorySandbox:true,privateNamespaceSettings:true,maskedSearch:true,maskedFetch:true,nativeFiles:true,nativeReadProof:true,realProviderCalls:false}));
 }finally{await native?.close();await gateway?.close();await new Promise(r=>{server.closeAllConnections();server.close(r)});await fs.rm(root,{recursive:true,force:true})}
})().catch(e=>{console.error(e.name,e.message);process.exitCode=1});
