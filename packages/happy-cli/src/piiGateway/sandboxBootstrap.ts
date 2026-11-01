/** Runs after the fixed UID launcher, inside its private network/PID namespace.
 * One bounded JSON line precedes the untouched SDK stdin stream.
 */
export const PII_SANDBOX_BOOTSTRAP = String.raw`
const net = require('node:net'), {spawn} = require('node:child_process');
let input=Buffer.alloc(0), child, started=false, settingsRoot;
const sockets=new Set(), servers=[];
const stop=()=>{for(const s of sockets)s.destroy();for(const s of servers)s.close();child?.kill('SIGTERM');setTimeout(()=>process.exit(125),1000).unref();if(!child)process.exit(125)};
process.on('SIGTERM',stop);process.on('SIGINT',stop);
const timer=setTimeout(stop,10000);
const receive=chunk=>{
 input=Buffer.concat([input,chunk]);const end=input.indexOf(10);
 if((end<0?input.length:end)>4*1024*1024)return stop();if(end<0)return;
 process.stdin.pause();process.stdin.removeListener('data',receive);
 let m;try{m=JSON.parse(input.subarray(0,end));if(!/^[a-f0-9]{64}$/.test(m.token)||!m.path.startsWith('/run/abp-mcp/')||!Array.isArray(m.ports)||!m.ports.length||m.ports.length>3)throw Error();}catch{return stop()}
 const rest=input.subarray(end+1);input=Buffer.alloc(0);
 const track=s=>{sockets.add(s);s.on('error',()=>s.destroy());s.once('close',()=>sockets.delete(s));return s};
 Promise.all(m.ports.map((port,index)=>new Promise((resolve,reject)=>{
  const server=net.createServer(socket=>{
   if(sockets.size>=256){socket.destroy();return}track(socket);socket.pause();
   const remote=track(net.createConnection(m.path));remote.setTimeout(5000,()=>remote.destroy());
   socket.once('close',()=>remote.destroy());remote.once('close',()=>socket.destroy());
   remote.once('connect',()=>{remote.setTimeout(120000);socket.setTimeout(120000,()=>socket.destroy());remote.write(Buffer.concat([Buffer.from(m.token,'hex'),Buffer.from([index])]));socket.pipe(remote).pipe(socket);socket.resume()});
  });servers.push(server);server.on('error',error=>{reject(error);stop()});server.listen(port,'127.0.0.1',resolve);
 }))).then(()=>{
  clearTimeout(timer);started=true;
  let args=m.args;
  if(m.settings){const fs=require('node:fs');settingsRoot=fs.mkdtempSync('/tmp/pii-settings-');fs.chmodSync(settingsRoot,0o700);const file=settingsRoot+'/provider.json';fs.writeFileSync(file,JSON.stringify(m.settings),{mode:0o600,flag:'wx'});args=['--settings',file,...args];}
  child=spawn(m.command,args,{cwd:process.cwd(),env:{...process.env,ANTHROPIC_API_KEY:'',ANTHROPIC_AUTH_TOKEN:'',CLAUDE_CODE_OAUTH_TOKEN:'',...m.env},stdio:['pipe','inherit','inherit']});
  child.on('error',stop);child.stdin.on('error',()=>{});
  child.once('exit',code=>{if(settingsRoot)require('node:fs').rmSync(settingsRoot,{recursive:true,force:true});for(const s of sockets)s.destroy();for(const s of servers)s.close();process.exit(code??125)});
  if(rest.length)child.stdin.write(rest);process.stdin.pipe(child.stdin);process.stdin.resume();
 }).catch(stop);
};
process.stdin.on('data',receive);process.stdin.on('end',()=>{if(!started)stop()});
`;
