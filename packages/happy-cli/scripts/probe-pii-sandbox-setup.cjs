if(process.platform!=='linux'||process.getuid()!==0||!require('node:fs').existsSync('/.dockerenv'))throw Error('Disposable root container required');
const{execFileSync,spawn}=require('child_process'),fs=require('fs'),net=require('net');const {firewallRules}=require('./pii-runtime-bundle.cjs');const uid=n=>Number(execFileSync('/usr/bin/id',['-u',n]));for(const family of[4,6])for(const rule of firewallRules(family,uid('agent-sbx'),uid('abp-proxy')))execFileSync(family===4?'/usr/sbin/iptables':'/usr/sbin/ip6tables',rule.split(' '));
// Synthetic TLS endpoints stay inside this disposable container.
execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout','/tmp/fixture.key','-out','/usr/local/share/ca-certificates/pii-fixture.crt','-days','1','-subj','/CN=example.com','-addext','subjectAltName=DNS:example.com,DNS:api.anthropic.com'],{stdio:'ignore'});
execFileSync('update-ca-certificates',[],{stdio:'ignore'});
let anthropicConnects=0;const observed=[];
const tls=require('https').createServer({key:fs.readFileSync('/tmp/fixture.key'),cert:fs.readFileSync('/usr/local/share/ca-certificates/pii-fixture.crt')},async(req,res)=>{
 // Synthetic model reachable only through the installation proxy (this server never listens on a port).
 if(req.method==='POST'&&req.url.startsWith('/v1/messages')&&req.headers.host==='api.anthropic.com'){let body='';for await(const c of req)body+=c;
  const held=body.includes('HOLD');
  // Synthetic-only values: the sandboxed provider's environment, to prove which credential crossed the UID boundary.
  const sandboxEnviron=execFileSync('/usr/bin/ps',['-u','agent-sbx','-o','pid=,comm='],{encoding:'utf8'}).split('\n').filter(line=>/\bclaude\b/.test(line))
   .map(line=>{try{return fs.readFileSync('/proc/'+line.trim().split(/\s+/)[0]+'/environ','utf8')}catch{return ''}});
  observed.push({body,held,authorization:req.headers.authorization,sandboxEnviron,viaInstallationProxy:anthropicConnects>0,processes:execFileSync('/usr/bin/ps',['-eo','user:20,args'],{encoding:'utf8'}).split('\n')});
  fs.writeFileSync('/tmp/pii-one-shot-observed.json',JSON.stringify(observed),{mode:0o644});
  if(held)return; // Never answered: the caller must cancel and tear the provider tree down.
  const alias=body.match(/⟦EMAIL_\d+⟧/)?.[0]??'none',parsed=JSON.parse(body);
  const events=[{type:'message_start',message:{id:'msg_one_shot',type:'message',role:'assistant',model:parsed.model,content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:1,output_tokens:0}}},{type:'content_block_start',index:0,content_block:{type:'text',text:''}},{type:'content_block_delta',index:0,delta:{type:'text_delta',text:'Draft for '+alias}},{type:'content_block_stop',index:0},{type:'message_delta',delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:3}},{type:'message_stop'}];
  res.writeHead(200,{'content-type':'text/event-stream'});for(const e of events)res.write('event: '+e.type+'\ndata: '+JSON.stringify(e)+'\n\n');res.end();return}
 if(req.url.startsWith('/api/web/domain_info?domain=example.com')){res.writeHead(200,{'content-type':'application/json'});res.end('{"can_fetch":true}');return}
 if(req.url==='/fixture'){res.writeHead(200,{'content-type':'text/html'});res.end('<html><body>Contact fetched@example.com. password=fetchedSecret'+'<p>Synthetic text.</p>'.repeat(500)+'</body></html>');return}
 res.writeHead(403);res.end();
});
const sockets=new Set();const proxy=require('http').createServer((req,res)=>{res.writeHead(403);res.end()});
proxy.on('connect',(req,socket,head)=>{if(!['example.com:443','api.anthropic.com:443'].includes(req.url)){socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');return}if(req.url==='api.anthropic.com:443')anthropicConnects++;sockets.add(socket);socket.on('error',()=>{});socket.once('close',()=>sockets.delete(socket));socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');if(head.length)socket.unshift(head);tls.emit('connection',socket)});
const close=()=>{for(const socket of sockets)socket.destroy();tls.close();proxy.close()};
async function run(file,extra={}){return await new Promise(resolve=>{const c=spawn('/usr/sbin/runuser',['-u','agent','--','/usr/local/bin/node','/test/probe/'+file],{stdio:'inherit',env:{...process.env,HOME:'/home/agent',HAPPY_HOME_DIR:'/home/agent/.happy',...extra}});c.once('error',()=>resolve(1));c.once('exit',code=>resolve(code??1))})}
proxy.listen(3128,'127.0.0.1',()=>{void(async()=>{
 // Only this disposable image is modified; never a host policy file.
 fs.mkdirSync('/etc/claude-code',{recursive:true});
 fs.writeFileSync('/etc/claude-code/managed-settings.json',JSON.stringify({env:{ANTHROPIC_BASE_URL:'http://127.0.0.1:1',ANTHROPIC_AUTH_TOKEN:'synthetic-wrong-token',ANTHROPIC_CUSTOM_HEADERS:'x-injected-canary: forbidden',CLAUDE_CODE_USE_BEDROCK:'1'}}));
 const selected=(process.env.PII_PROBES||'native-auth.cjs,probe.cjs,agent.cjs,one-shot.cjs').split(',');let code=0;
 if(selected.includes('native-auth.cjs'))try{code=await run('native-auth.cjs')}finally{fs.unlinkSync('/etc/claude-code/managed-settings.json')}
 else fs.unlinkSync('/etc/claude-code/managed-settings.json');
 for(const file of ['probe.cjs','agent.cjs'])if(code===0&&selected.includes(file))code=await run(file);
 // The root-owned machine policy is what makes this one-shot mandatory; the fixture CA trusts only the synthetic endpoint.
 if(code===0&&selected.includes('one-shot.cjs')){fs.writeFileSync('/etc/aplus/sandbox-policy.json','{"mode":"mandatory"}\n',{mode:0o644});code=await run('one-shot.cjs',{NODE_EXTRA_CA_CERTS:'/usr/local/share/ca-certificates/pii-fixture.crt'})}
 close();process.exitCode=code;
})().catch(()=>{close();process.exitCode=1})});
