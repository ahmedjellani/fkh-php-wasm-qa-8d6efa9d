import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url);
const engines=require('playwright');
const engine=process.env.FKH_QA_BROWSER||'chromium';
assert.ok(['chromium','firefox','webkit'].includes(engine),'unsupported QA browser');
const {parse}=require('@babel/parser');

// Convert only the module boundary of the pinned generated loader. Source edits
// are AST-located, never a broad string replacement. Fail closed on new syntax.
function classicLoader(raw){
 const ast=parse(raw,{sourceType:'module'});
 const edits=[], exports=[];
 function walk(n){
  if(!n||typeof n!=='object')return;
  if(Array.isArray(n)){for(const v of n)walk(v);return}
  if(n.type==='ImportDeclaration'||n.type==='ExportNamedDeclaration'||n.type==='ExportAllDeclaration')throw Error('Unexpected static import/export in raw loader');
  if(n.type==='ExportDefaultDeclaration'){
   exports.push(n);
   const d=n.declaration;
   if(d.type==='Identifier'&&d.name==='PHP')edits.push([n.start,n.end,'']);
   else if(d.type==='FunctionDeclaration'&&d.id?.name==='PHP')edits.push([n.start,d.start,'']);
   else throw Error('Unknown default export shape');
  }
  if(n.type==='MetaProperty'&&n.meta.name==='import'&&n.property.name==='meta')edits.push([n.start,n.end,'({url:self.location.href})']);
  for(const [k,v] of Object.entries(n))if(!['loc','start','end','extra','comments','tokens'].includes(k))walk(v);
 }
 walk(ast.program);
 assert.equal(exports.length,1,'Expected one PHP default export');
 let out=raw;
 for(const [a,b,c] of edits.sort((x,y)=>y[0]-x[0]))out=out.slice(0,a)+c+out.slice(b);
 // Classic scripts are not implicitly strict like ES modules. Preserve strict semantics.
 out="'use strict';\n"+out;
 new vm.Script(out+'\n; if(typeof PHP!=="function")throw Error("PHP loader missing");');
 return out;
}
function workerEntry(){
 let used=false;
 self.onmessage=async({data})=>{
  if(used)return;used=true;
  const send=(kind,text='')=>self.postMessage({kind,text});
  try{
   const input=new TextEncoder().encode(data.stdin);let cursor=0,count=0;const a=[],b=[];
   const push=(arr,c)=>{if(++count>16000)throw Error('Output limit');arr.push(c)};
   const php=await PHP({instantiateWasm:(imports,done)=>{const m=new WebAssembly.Module(data.wasm);done(new WebAssembly.Instance(m,imports),m)},stdin:()=>cursor<input.length?input[cursor++]:null,stdout:c=>push(a,c),stderr:c=>push(b,c),noInitialRun:true,locateFile:()=>{throw Error('Unexpected runtime asset')}});
   const observedVersion=await php.ccall('pib_php_version','string',[],[],{async:true});
   if(observedVersion!=='8.4.29')throw Error('Unapproved PHP version: '+String(observedVersion));
   await php.ccall('pib_storage_init','number',[],[],{async:true});
   php.FS.writeFile('/php.ini','memory_limit=-1\nmax_execution_time=3\ndisplay_errors=stderr\nlog_errors=0\nallow_url_fopen=0\nallow_url_include=0\nenable_dl=0\ndisable_functions=exec,passthru,shell_exec,system,proc_open,popen,dl,mail,ini_set,ini_alter,set_time_limit,fsockopen,pfsockopen,stream_socket_client,stream_socket_server,stream_socket_accept,putenv,proc_close,proc_terminate,proc_get_status,proc_nice\n');
   await php.ccall('pib_init','number',['string'],['cli'],{async:true});
   php.FS.writeFile('/main.php',data.code);
   const cmd=['php','-c','/php.ini','-f','/main.php'];
   const ptrs=cmd.map(s=>{const n=php.lengthBytesUTF8(s)+1,p=php._malloc(n);php.stringToUTF8(s,p,n);return p});
   const argv=php._malloc(4*(ptrs.length+1));ptrs.forEach((p,i)=>php.setValue(argv+4*i,p,'*'));php.setValue(argv+4*ptrs.length,0,'*');
   send('running');let status;
   try{status=await php.ccall('wasm_sapi_cli_main','number',['number','number'],[ptrs.length,argv],{async:true})}catch(e){if(typeof e?.status==='number')status=e.status;else throw e}
   const d=new TextDecoder();
   send('result',JSON.stringify({version:observedVersion,status,stdout:d.decode(new Uint8Array(a)),stderr:d.decode(new Uint8Array(b))}));
  }catch(e){send('error',String(e.stack||e).slice(0,1000))}
 };
}
const frame='<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\';script-src \'unsafe-inline\' \'wasm-unsafe-eval\' blob:;worker-src blob:;connect-src \'none\';base-uri \'none\';form-action \'none\'"><script>let used=false;addEventListener("message",e=>{if(used||e.source!==parent)return;used=true;const d=e.data;let w,url,timer;function done(v){clearTimeout(timer);w?.terminate();if(url)URL.revokeObjectURL(url);parent.postMessage({kind:"done",result:v},"*")}try{url=URL.createObjectURL(new Blob([d.source],{type:"text/javascript"}));w=new Worker(url,{type:"classic"});timer=setTimeout(()=>done({kind:"error",text:"Initialization timeout"}),30000);w.onmessage=({data:v})=>{if(v.kind==="running"){clearTimeout(timer);timer=setTimeout(()=>done({kind:"error",text:"Execution timeout"}),5000);return}done(v)};w.onerror=e=>done({kind:"error",text:String(e.message||"worker startup error")+" @ "+String(e.filename||"unknown")+":"+String(e.lineno||0)+":"+String(e.colno||0)});w.postMessage({wasm:d.wasm,code:d.code,stdin:d.stdin},[d.wasm])}catch(e){done({kind:"error",text:String(e)})}});parent.postMessage({kind:"ready"},"*")</script>';
const root=process.argv[2]; if(!root)throw Error('QA artifact directory or --self-test required');
const b=await engines[engine].launch({headless:true,...(process.env.FKH_QA_CHROMIUM?{executablePath:process.env.FKH_QA_CHROMIUM}:{})});
try{
 const page=await b.newPage(); await page.setContent('<!doctype html><title>Isolated QA</title>');
 page.on('console',m=>{if(m.type()==='error'||m.type()==='warning')console.log('BROWSER_CONSOLE:',m.text().slice(0,800))});
 page.on('pageerror',e=>console.log('BROWSER_PAGE_ERROR:',String(e).slice(0,800)));
 const requests=[];page.on('request',r=>{if(/^https?:/.test(r.url()))requests.push(r.url())});await page.route('**/*',r=>r.abort());
 async function execute(source,wasm,code,stdin){
  return await page.evaluate(async p=>{
   const bytes=Uint8Array.from(atob(p.wasm),c=>c.charCodeAt(0)).buffer;
   return await new Promise(resolve=>{
    const f=document.createElement('iframe');f.sandbox='allow-scripts';f.srcdoc=p.frame;
    let timer=setTimeout(()=>finish({kind:'error',text:'Outer timeout'}),40000);
    function finish(x){clearTimeout(timer);removeEventListener('message',listener);f.remove();resolve(x)}
    function listener(e){if(e.source!==f.contentWindow||e.origin!=='null')return;if(e.data?.kind==='ready'){f.contentWindow.postMessage({source:p.source,wasm:bytes,code:p.code,stdin:p.stdin},'*',[bytes]);return}if(e.data?.kind==='done')finish(e.data.result)}
    addEventListener('message',listener);document.body.append(f)
   });
  },{source,frame,wasm:wasm.toString('base64'),code,stdin});
 }
 // Test adapter, CSP, opaque frame and Worker transport before native compilation.
 const synthetic=classicLoader('async function PHP(){return import.meta.url} export default PHP;');
 const transport=await execute(synthetic+'\nself.onmessage=async()=>self.postMessage({kind:"result",text:await PHP()});',Buffer.alloc(0),'','');
 assert.equal(transport.kind,'result',JSON.stringify(transport));assert.match(transport.text,/^blob:null\//);
 const stale=classicLoader('async function PHP(){return {ccall:async()=> "8.4.1"}} export default PHP;');
 const staleResult=await execute(stale+'\n('+workerEntry.toString()+')();',Buffer.alloc(0),'<?php echo "MUST_NOT_RUN";','');
 assert.equal(staleResult.kind,'error');assert.match(staleResult.text,/Unapproved PHP version: 8\.4\.1/);
 assert.throws(()=>classicLoader('import x from "x"; export default x;'),/Unexpected static import/);
 assert.deepEqual(requests,[],'Unexpected HTTP(S) requests in self-test');
 console.log('QA_BROWSER='+engine);
 console.log('CLASSIC_OPAQUE_WORKER_AND_VERSION_REJECTION_SELF_TEST=PASS');
 if(root==='--self-test'){console.log('BROWSER_HARNESS_SELF_TEST=PASS')}
 else {
 const raw=fs.readFileSync(path.join(root,'php-cli-worker.mjs'),'utf8'), wasm=fs.readFileSync(path.join(root,'php.wasm'));
 assert.ok(wasm.length>0&&wasm.length<64*1024*1024,'runtime size guard');
 // Parse the actual linear-memory declaration. Reject shared, unbounded,
 // imported or multi-memory variants instead of trusting build settings.
 function verifyMemory(bytes){
  assert.equal(bytes.subarray(0,8).toString('hex'),'0061736d01000000');
  let pos=8,count=0;
  function u32(){let n=0,m=1;for(let i=0;i<5;i++){assert.ok(pos<bytes.length);const v=bytes[pos++];n+=(v&127)*m;if(!(v&128)){assert.ok(n<=0xffffffff);return n}m*=128}throw Error('Malformed LEB128')}
  while(pos<bytes.length){const id=bytes[pos++],size=u32(),end=pos+size;assert.ok(end<=bytes.length);
   if(id===5){count++;assert.equal(u32(),1);assert.equal(u32(),1,'Memory must have a nonshared maximum');assert.equal(u32(),2048,'128 MiB initial memory');assert.equal(u32(),4096,'256 MiB maximum');assert.equal(pos,end)}
   pos=end;
  }assert.equal(count,1);
 }
 verifyMemory(wasm);
 const mod=new WebAssembly.Module(wasm);
 assert.ok(!WebAssembly.Module.imports(mod).some(e=>e.kind==='memory'),'Imported memory prohibited');
 console.log('WASM_LINEAR_MEMORY_128_256_MIB=PASS');
 for(const name of ['pib_php_version','wasm_sapi_cli_main','pib_storage_init','pib_init'])assert.ok(WebAssembly.Module.exports(mod).some(e=>e.name===name||e.name==='_'+name),'missing export '+name);
 const source=classicLoader(raw)+'\n('+workerEntry.toString()+')();';
 new vm.Script(source);
 fs.writeFileSync(path.join(root,'php-cli-worker.classic.js'),source);
 console.log('RAW_WASM_EXPORTS_AND_CLASSIC_SCRIPT_SYNTAX=PASS');
 const fixtures=[
  ['version','<?php echo PHP_VERSION;','','8.4.29',0],
  ['arithmetic','<?php echo 6*7;','','42',0],
  ['stdin','<?php echo trim(fgets(STDIN));','Learner\n','Learner',0],
  ['json','<?php echo json_encode(array_map(fn($v)=>$v*2,[1,2,3]));','','[2,4,6]',0],
  ['mbstring','<?php echo mb_strlen("é");','','1',0],
  ['bridge_absent','<?php echo extension_loaded("vrzno")||function_exists("vrzno_eval")||class_exists("Vrzno")?"bad":"denied";','','denied',0],
  ['host_files','<?php echo file_exists("/etc/passwd")?"bad":"denied";','','denied',0],
  ['network','<?php echo @file_get_contents("https://example.invalid/")===false?"denied":"bad";','','denied',0],
  ['temp_write','<?php file_put_contents("/tmp/fkh.qa","a");echo file_get_contents("/tmp/fkh.qa");','','a',0],
  ['temp_reset','<?php echo file_exists("/tmp/fkh.qa")?"bad":"fresh";','','fresh',0],
  ['nonzero_exit','<?php exit(7);','','',7],
  ['parse_error','<?php missing(','',null,null],
  ['blocked_functions','<?php echo function_exists("exec")||function_exists("ini_set")||function_exists("stream_socket_client")?"bad":"denied";','','denied',0],
  ['memory_limit','<?php echo ini_get("memory_limit");','','-1',0],
  ['ordinary_allocation','<?php $x=str_repeat("x",40*1024*1024);echo strlen($x);','','41943040',0],
  ['bounded_allocation','<?php $x=str_repeat("x",300*1024*1024);echo "ALLOCATION_SUCCEEDED";','',null,'oom'],
  ['fresh_after_oom','<?php echo 42;','','42',0],
  ['putenv_denied','<?php echo function_exists("putenv")?"bad":"denied";','','denied',0],
  ['output_limit','<?php echo str_repeat("x",20000);','',null,'output'],
  ['timeout','<?php while(true){}','',null,'timeout'],
  ['fd_reject','<?php foreach(["php://fd/1","PHP://FD/0","php://fd/999999","php://fd/-1","php://filter/read=string.toupper/resource=php://fd/0"] as $p){if(@fopen($p,"r")!==false){echo "bad";exit(9);}}echo "denied";','','denied',0],
  ['fd_warning','<?php $f=fopen("php://fd/1","w");echo $f===false?"denied":"bad";','','denied','fd-warning'],
  ['stdio_after_fd','<?php fwrite(STDOUT,trim(fgets(STDIN)));','Hello\n','Hello',0],
 ];

 for(const [name,code,stdin,expected,status] of fixtures){
  console.log('BROWSER_QA_RUNNING='+name);
  const result=await execute(source,wasm,code,stdin);
  if(status==='timeout'){assert.equal(result.kind,'error',JSON.stringify(result));assert.equal(result.text,'Execution timeout')}
  else if(status==='oom'){
   if(result.kind==='result'){const d=JSON.parse(result.text);assert.notEqual(d.status,0);assert.ok(!d.stdout.includes('ALLOCATION_SUCCEEDED'));}
   else {assert.equal(result.kind,'error');assert.doesNotMatch(result.text,/timeout/i);assert.match(result.text,/memory|alloc|abort|out of bounds/i)}
  }else if(status==='output'){
   if(result.kind==='result'){const d=JSON.parse(result.text);assert.notEqual(d.status,0);assert.ok(Buffer.byteLength(d.stdout+d.stderr)<=16000)}
   else {assert.equal(result.kind,'error');assert.match(result.text,/output limit/i)}
  }else if(status==='fd-warning'){
   assert.equal(result.kind,'result',JSON.stringify(result));const d=JSON.parse(result.text);assert.equal(d.status,0);assert.equal(d.stdout,expected);assert.match(d.stderr,/Direct numeric file descriptors are not supported in browser PHP/i);
  }else {assert.equal(result.kind,'result',JSON.stringify(result));const d=JSON.parse(result.text);assert.equal(d.version,'8.4.29');assert.doesNotMatch(d.stderr,/munmap\(\) failed|missing function/i);if(status===null){assert.notEqual(d.status,0);assert.match(d.stderr,/Parse error/i)}else{assert.equal(d.status,status,JSON.stringify(d));assert.equal(d.stdout,expected,JSON.stringify(d))}}
  console.log('BROWSER_QA_'+name.toUpperCase()+'=PASS');
 }
 assert.deepEqual(requests,[],'Unexpected HTTP(S) requests');
 console.log('BROWSER_QA_NO_HTTP_REQUESTS=PASS');
 console.log('R4B2G_BROWSER_FIXTURES='+fixtures.length+'; ENGINE='+engine);
 }
}finally{await b.close()}
