import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {compile,VM} from '../language.mjs';
import {transpileCpp} from '../cpp-backend.mjs';
import {transpileGo} from '../go-backend.mjs';

const cpp=process.platform==='win32'?'cl':'c++';
const hasCpp=!spawnSync(cpp,[cpp==='cl'?'/h':'--version'],{stdio:'ignore',windowsHide:true}).error;
const hasGo=!spawnSync('go',['version'],{stdio:'ignore',windowsHide:true}).error;
const direct=compile('main = read; put');
const routed=compile(`main =
    print (catch {read})
    print (catch {read})
    print (catch {read})
    print (catch {read})
    print (catch {handle {read} {read: {-> k; resume read k}}})
    print (catch {handle {read} {read: {-> k; resume "mock" k}}})
    print (handle {read} {exn: {-> message k; message}})
`);
const input='first\r\n\n世界';
const expected='(Ok "first")\n(Ok "")\n(Ok "世界")\n(Err "EOF")\n(Err "EOF")\n(Ok "mock")\nEOF\n';

function native(source,language,check){
 const dir=mkdtempSync(join(tmpdir(),'nyanco-eof-'));
 try{
  const file=join(dir,language==='go'?'main.go':'main.cpp');
  const exe=join(dir,process.platform==='win32'?'main.exe':'main');
  writeFileSync(file,source);
  const args=language==='go'?['build','-o',exe,file]:cpp==='cl'
   ?['/nologo','/std:c++20','/EHsc','/utf-8',file,'/Fe:'+exe]
   :['-std=c++20','-pthread',file,'-o',exe];
  const build=spawnSync(language==='go'?'go':cpp,args,{cwd:dir,encoding:'utf8',windowsHide:true,timeout:120000});
  assert.equal(build.status,0,build.stdout+build.stderr);
  check(data=>spawnSync(exe,[],{input:data,encoding:'utf8',windowsHide:true,timeout:15000}));
 }finally{
  assert.equal(dirname(dir),tmpdir());
  assert.ok(dir.startsWith(join(tmpdir(),'nyanco-eof-')));
  rmSync(dir,{recursive:true,force:true});
 }
}

function checkDirect(run){
 for(const [data,line] of [['\n',''],['\r\n',''],['tail','tail'],['世界\r\n','世界']]){
  const result=run(data);
  assert.equal(result.status,0,result.stderr);
  assert.equal(result.stdout.replaceAll('\r\n','\n'),line+'\n');
 }
 const result=run('');
 assert.equal(result.status,1);
 assert.equal(result.stdout,'');
 assert.match(result.stderr,/Exception: EOF/);
}

test('read infers exn and raises EOF through the caller effect handlers',async()=>{
 assert.match(direct.types.get('main'),/\{exn, io\}/);
 assert.throws(()=>compile('main : -> string / {io}\nmain = read'),/Effect exn/);
 const lines=['first','','世界'];
 const output=[];
 new VM({...routed,input:()=>lines.shift(),output:line=>output.push(line)}).evaluate('main');
 assert.equal(output.join('\n')+'\n',expected);
 const vm=new VM({input:async()=>null});
 assert.deepEqual(await vm.evaluateAsync('catch {read}'),[{kind:'adt',typeName:'result',constructor:'Err',fields:['EOF']}]);
 assert.deepEqual(await vm.evaluateAsync('catch {read}'),[{kind:'adt',typeName:'result',constructor:'Err',fields:['EOF']}]);
 assert.throws(()=>new VM({input:()=>null}).evaluate('read'),/Exception: EOF/);
 assert.deepEqual(new VM({input:()=>''}).evaluate('read'),['']);
});

test('CLI distinguishes empty lines and final unterminated lines from EOF',()=>{
 for(const [data,line] of [['\n',''],['\r\n',''],['tail','tail'],['世界\r\n','世界']]){
  const result=spawnSync(process.execPath,['cli.mjs','--eval','read'],{input:data,encoding:'utf8',windowsHide:true,timeout:10000});
  assert.equal(result.status,0,result.stderr);
  assert.equal(result.stdout.trim(),JSON.stringify([line]));
 }
 const eof=spawnSync(process.execPath,['cli.mjs','--eval','read'],{input:'',encoding:'utf8',windowsHide:true,timeout:10000});
 assert.equal(eof.status,1);
 assert.match(eof.stderr,/Exception: EOF/);
 const result=spawnSync(process.execPath,['cli.mjs','--eval','read; catch {read}; catch {read}'],{input:'tail',encoding:'utf8',windowsHide:true,timeout:10000});
 assert.equal(result.status,0,result.stderr);
 assert.equal(result.stdout.trim(),'["tail", (Err "EOF"), (Err "EOF")]');
 const repl=spawnSync(process.execPath,['cli.mjs'],{input:'catch {read}\n',encoding:'utf8',windowsHide:true,timeout:10000});
 assert.equal(repl.status,0,repl.stderr);
 assert.doesNotMatch(repl.stdout,/Error:/);
 assert.match(repl.stdout,/Err "EOF"/);
});

test('C++ direct and routed reads preserve EOF across coroutine and thread handlers',{skip:!hasCpp},()=>{
 const directCode=transpileCpp(direct);
 assert.match(directCode,/readInput\(m,/);
 assert.doesNotMatch(directCode,/class (?:EffectWorker|CoroutineWorker)/);
 native(directCode,'cpp',checkDirect);
 for(const options of [{},{effectCoroutines:false},{batchIO:true,referenceCounting:'local'}]){
  native(transpileCpp(routed,options),'cpp',run=>{
   const result=run(input);
   assert.equal(result.status,0,result.stderr);
   assert.equal(result.stdout.replaceAll('\r\n','\n'),expected);
  });
 }
});

test('Go direct and routed reads preserve EOF and catch it at the issuing call',{skip:!hasGo},()=>{
 native(transpileGo(direct),'go',checkDirect);
 native(transpileGo(routed),'go',run=>{
  const result=run(input);
  assert.equal(result.status,0,result.stderr);
  assert.equal(result.stdout.replaceAll('\r\n','\n'),expected);
 });
});
