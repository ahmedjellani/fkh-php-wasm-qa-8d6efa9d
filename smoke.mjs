import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
const root=process.argv[2]; if(!root)throw Error('QA artifact directory required');
const loader=fs.readFileSync(path.join(root,'php-cli-worker.mjs'),'utf8'), wasm=fs.readFileSync(path.join(root,'php.wasm'));
assert.ok(wasm.length>0&&wasm.length<64*1024*1024,'runtime size guard');
const mod=new WebAssembly.Module(wasm);
for(const name of ['pib_php_version','wasm_sapi_cli_main','pib_storage_init','pib_init'])assert.ok(WebAssembly.Module.exports(mod).some(e=>e.name===name||e.name==='_'+name),'missing export '+name);
function workerEntry(){
 self.onmessage=async({data})=>{
  const send=(kind,text='')=>self.postMessage({kind,text});
  try{
   const input=new TextEncoder().encode(data.stdin);let cursor=0,count=0;const a=[],b=[];
   const push=(arr,c)=>{if(++count>16000)throw Error('Output limit');arr.push(c)};
   const php=await PHP({instantiateWasm:(imports,done)=>{const m=new WebAssembly.Module(data.wasm);done(new WebAssembly.Instance(m,imports),m)},stdin:()=>cursor<input.length?input[cursor++]:null,stdout:c=>push(a,c),stderr:c=>push(b,c),noInitialRun:true,locateFile:()=>{throw Error('Unexpected runtime asset')}});
   const observedVersion=await php.ccall('pib_php_version','string',[],[],{async:true});
   if(observedVersion!=='8.4.29')throw Error('Unapproved PHP version: '+String(observedVersion));
   await php.ccall('pib_storage_init','number',[],[],{async:true});
   php.FS.writeFile('/php.ini','memory_limit=32M\nmax_execution_time=3\ndisplay_errors=stderr\nlog_errors=0\nallow_url_fopen=0\nallow_url_include=0\nenable_dl=0\ndisable_functions=exec,passthru,shell_exec,system,proc_open,popen,dl,mail,ini_set,ini_alter,set_time_limit,fsockopen,pfsockopen,stream_socket_client,stream_socket_server,stream_socket_accept\n');
   await php.ccall('pib_init','number',['string'],['cli'],{async:true});
   php.FS.writeFile('/main.php',data.code);
   const cmd=['php','-c','/php.ini','-f','/main.php'];
   const ptrs=cmd.map(s=>{const n=php.lengthBytesUTF8(s)+1,p=php._malloc(n);php.stringToUTF8(s,p,n);return p});
   const argv=php._malloc(4*(ptrs.length+1));ptrs.forEach((p,i)=>php.setValue(argv+4*i,p,'*'));php.setValue(argv+4*ptrs.length,0,'*');
   send('running');let status;
   try{status=await php.ccall('wasm_sapi_cli_main','number',['number','number'],[ptrs.length,argv],{async:true})}catch(e){if(typeof e?.status==='number')status=e.status;else throw e}
   const d=new TextDecoder();
   send('result',JSON.stringify({version:observedVersion,status,stdout:d.decode(new Uint8Array(a)),stderr:d.decode(new Uint8Array(b))}));
  }catch(e){send('error',String(e).slice(0,400))}
 };
}
const source=loader+'\n('+workerEntry.toString()+')();';
const frame='<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\';script-src \'unsafe-inline\' \'wasm-unsafe-eval\' blob:;worker-src blob:;connect-src \'none\';base-uri \'none\';form-action \'none\'"><script>let used=false;addEventListener("message",e=>{if(used||e.source!==parent)return;used=true;const d=e.data;let w,url,timer;function done(v){clearTimeout(timer);w?.terminate();if(url)URL.revokeObjectURL(url);parent.postMessage({kind:"done",result:v},"*")}try{url=URL.createObjectURL(new Blob([d.source],{type:"text/javascript"}));w=new Worker(url,{type:"module"});timer=setTimeout(()=>done({kind:"error",text:"Initialization timeout"}),30000);w.onmessage=({data:v})=>{if(v.kind==="running"){clearTimeout(timer);timer=setTimeout(()=>done({kind:"error",text:"Execution timeout"}),5000);return}done(v)};w.onerror=e=>done({kind:"error",text:String(e.message||"worker error")});w.postMessage({wasm:d.wasm,code:d.code,stdin:d.stdin},[d.wasm])}catch(e){done({kind:"error",text:String(e)})}});parent.postMessage({kind:"ready"},"*")</script>';
const b=await chromium.launch({headless:true});
try{
 const page=await b.newPage(); await page.setContent('<!doctype html><title>Isolated QA</title>');
 const requests=[];page.on('request',r=>{if(/^https?:/.test(r.url()))requests.push(r.url())});await page.route('**/*',r=>r.abort());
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
  ['timeout','<?php while(true){}','',null,'timeout'],
 ];
 for(const [name,code,stdin,expected,status] of fixtures){
  const result=await page.evaluate(async p=>{
   const bytes=Uint8Array.from(atob(p.wasm),c=>c.charCodeAt(0)).buffer;
   return await new Promise(resolve=>{const f=document.createElement('iframe');f.sandbox='allow-scripts';f.srcdoc=p.frame;let timer=setTimeout(()=>finish({kind:'error',text:'Outer timeout'}),40000);function finish(x){clearTimeout(timer);removeEventListener('message',listener);f.remove();resolve(x)}function listener(e){if(e.source!==f.contentWindow||e.origin!=='null')return;if(e.data?.kind==='ready'){f.contentWindow.postMessage({source:p.source,wasm:bytes,code:p.code,stdin:p.stdin},'*',[bytes]);return}if(e.data?.kind==='done')finish(e.data.result)}addEventListener('message',listener);document.body.append(f)});
  },{source,frame,wasm:wasm.toString('base64'),code,stdin});
  if(status==='timeout'){assert.equal(result.kind,'error',JSON.stringify(result));assert.equal(result.text,'Execution timeout')}
  else {assert.equal(result.kind,'result',JSON.stringify(result));const d=JSON.parse(result.text);assert.equal(d.version,'8.4.29');if(status===null){assert.notEqual(d.status,0);assert.match(d.stderr,/Parse error/i)}else{assert.equal(d.status,status);assert.equal(d.stdout,expected)}}
  console.log('BROWSER_QA_'+name.toUpperCase()+'=PASS');
 }
 assert.deepEqual(requests,[],'Unexpected HTTP(S) requests');
 console.log('BROWSER_QA_NO_HTTP_REQUESTS=PASS');
}finally{await b.close()}
