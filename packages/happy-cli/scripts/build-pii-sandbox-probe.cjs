/** Creates an isolated Docker build context; never changes an installed daemon. */
const {createRequire}=require('node:module');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const root=path.resolve(__dirname,'..');
const binary=process.env.HAPPY_PII_CLAUDE_BINARY;
if(!binary||!path.isAbsolute(binary)||!fs.statSync(binary).isFile())throw Error('Set HAPPY_PII_CLAUDE_BINARY to the verified Linux x64 CLI 2.1.308 artifact');
const directory=fs.mkdtempSync(path.join(os.tmpdir(),'pii-full-launch-'));
try{
 const entry=[['createPiiBackgroundShellTools','piiGateway/backgroundShellTools'],['createPiiReadTool','piiGateway/readTool'],['readPiiIsolatedFile','piiGateway/isolatedRead'],['startPiiPolicyExecution','piiGateway/policyExecution'],['PiiProtectionStore','pii/protectionStore'],['PiiKeyCustody','pii/keyCustody'],['query','claude/sdk/query'],['preparePiiSandboxProcess','piiGateway/sandboxProcess'],['firewallRules','sandbox/sandboxPreflight'],['startPiiGateway','piiGateway/gateway'],['startPiiNativeWebTools','piiGateway/nativeWebTools'],['createPiiProviderIsolation','piiGateway/sandboxProcess'],['runPiiHostOneShot','piiGateway/oneShot'],['createDaemonPiiOneShotRuntime','daemon/piiOneShotRuntime'],['PiiLaunchFence','daemon/piiLaunchFence'],['createNodeAiCredentialRuntime','daemon/aiCredentialRuntime']].map(([name,file])=>`export { ${name} } from ${JSON.stringify(path.join(root,'src',file))};`).join('\n');
 fs.writeFileSync(path.join(directory,'entry.ts'),entry);
 const v=createRequire(require.resolve('vitest/package.json')),r=createRequire(v.resolve('vite'));
 r('esbuild').buildSync({entryPoints:[path.join(directory,'entry.ts')],bundle:true,platform:'node',format:'cjs',external:['@napi-rs/keyring'],define:{'import.meta.url':'__bundleUrl'},banner:{js:'const __bundleUrl=require("node:url").pathToFileURL(__filename).href;'},outfile:path.join(directory,'pii-runtime-bundle.cjs')});
 for(const [source,target]of [['probe-pii-agent.cjs','agent.cjs'],['probe-pii-native-auth.cjs','native-auth.cjs'],['probe-pii-sandbox.cjs','probe.cjs'],['probe-pii-sandbox-setup.cjs','setup.cjs'],['probe-pii-one-shot-sandbox.cjs','one-shot.cjs'],['probe-pii-sandbox.Dockerfile','Dockerfile'],['agent-browser/claude-sbx-launch','claude-sbx-launch'],['agent-browser/abp-firewall-read.c','abp-firewall-read.c']])fs.copyFileSync(path.join(__dirname,source),path.join(directory,target));
 fs.copyFileSync(binary,path.join(directory,'claude'));
 console.log(directory);
}catch(error){fs.rmSync(directory,{recursive:true,force:true});throw error;}
