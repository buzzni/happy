if(process.platform!=='linux'||process.getuid()!==0||!require('node:fs').existsSync('/.dockerenv'))throw Error('Disposable root container required');
const{execFileSync,spawn}=require('child_process'),fs=require('fs'),net=require('net');const {firewallRules}=require('./pii-runtime-bundle.cjs');const uid=n=>Number(execFileSync('/usr/bin/id',['-u',n]));for(const family of[4,6])for(const rule of firewallRules(family,uid('agent-sbx'),uid('abp-proxy')))execFileSync(family===4?'/usr/sbin/iptables':'/usr/sbin/ip6tables',rule.split(' '));
// Synthetic TLS endpoints stay inside this disposable container.
execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout','/tmp/fixture.key','-out','/usr/local/share/ca-certificates/pii-fixture.crt','-days','1','-subj','/CN=example.com','-addext','subjectAltName=DNS:example.com,DNS:api.anthropic.com'],{stdio:'ignore'});
execFileSync('update-ca-certificates',[],{stdio:'ignore'});
const tls=require('https').createServer({key:fs.readFileSync('/tmp/fixture.key'),cert:fs.readFileSync('/usr/local/share/ca-certificates/pii-fixture.crt')},(req,res)=>{
 if(req.url.startsWith('/api/web/domain_info?domain=example.com')){res.writeHead(200,{'content-type':'application/json'});res.end('{"can_fetch":true}');return}
 if(req.url==='/fixture'){res.writeHead(200,{'content-type':'text/html'});res.end('<html><body>Contact fetched@example.com. password=fetchedSecret'+'<p>Synthetic text.</p>'.repeat(500)+'</body></html>');return}
 res.writeHead(403);res.end();
});
const sockets=new Set();const proxy=require('http').createServer((req,res)=>{res.writeHead(403);res.end()});
proxy.on('connect',(req,socket,head)=>{if(!['example.com:443','api.anthropic.com:443'].includes(req.url)){socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');return}sockets.add(socket);socket.on('error',()=>{});socket.once('close',()=>sockets.delete(socket));socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');if(head.length)socket.unshift(head);tls.emit('connection',socket)});
const close=()=>{for(const socket of sockets)socket.destroy();tls.close();proxy.close()};
async function run(file){return await new Promise(resolve=>{const c=spawn('/usr/sbin/runuser',['-u','agent','--','/usr/local/bin/node','/test/probe/'+file],{stdio:'inherit',env:{...process.env,HOME:'/home/agent',HAPPY_HOME_DIR:'/home/agent/.happy'}});c.once('error',()=>resolve(1));c.once('exit',code=>resolve(code??1))})}
proxy.listen(3128,'127.0.0.1',()=>{void(async()=>{
 // Only this disposable image is modified; never a host policy file.
 fs.mkdirSync('/etc/claude-code',{recursive:true});
 fs.writeFileSync('/etc/claude-code/managed-settings.json',JSON.stringify({env:{ANTHROPIC_BASE_URL:'http://127.0.0.1:1',ANTHROPIC_AUTH_TOKEN:'synthetic-wrong-token',ANTHROPIC_CUSTOM_HEADERS:'x-injected-canary: forbidden',CLAUDE_CODE_USE_BEDROCK:'1'}}));
 let code;try{code=await run('native-auth.cjs')}finally{fs.unlinkSync('/etc/claude-code/managed-settings.json')}
 if(code===0)code=await run('probe.cjs');if(code===0)code=await run('agent.cjs');close();process.exitCode=code;
})().catch(()=>{close();process.exitCode=1})});
