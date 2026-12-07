import test from 'node:test';
import assert from 'node:assert/strict';
import {compile,VM} from '../language.mjs';
import {compileModule} from '../modules.mjs';
import {transpileGo} from '../go-backend.mjs';
import {verifyTypedIR} from '../typed-ir.mjs';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
const run=source=>new VM({...compile(source),warning:()=>{}}).evaluate('main');
const bump='bump : &int, int ->\nbump r n = r.* ! + n\n';

test('explicit effect variables are universally checked; calls can still instantiate them',()=>{
 const apply="f : {-> / {| 'e}} -> / {| 'e}\nf q = call q\n";
 assert.deepEqual(run(apply+'main = f {nop}'),[]);
 const output=[],p=compile(apply+'main = f {print "ok"}');new VM({...p,output:s=>output.push(s)}).evaluate('main');assert.deepEqual(output,['ok']);
 for(const s of [
  'mut saved <- {nop}\nf : {-> / {| \'e}} -> / {| \'e}\nf q = saved <<- q',
  'mut saved <- {print "io"}\nf : {-> / {| \'e}} -> / {| \'e}\nf q = saved <<- q',
  'f : {-> / {| \'e}} -> / {| \'f}\nf q = call q',
  'f : -> / {| \'e}\nf = print "io"',
  'f : {-> / {| \'e}} -> / {| \'e}\nf q = call q; print "io"',
 ])assert.throws(()=>compile(s),/Universally quantified|not allowed/);
 assert.doesNotThrow(()=>compile("f : {-> / {| 'e}} -> / {| 'e}\nf q = drop q"));
 assert.doesNotThrow(()=>compile("f : {-> / {'e}} -> / {'e}\nf q = call q"));
 // Omitted effect annotations remain inference holes, not explicit forall rows.
 assert.match(compile('q : -> {->}\nq = {print "io"}').types.get('q'),/io/);
});

test('mutable borrows support callbacks, polymorphic helpers and nested reborrowing',()=>{
 const source=bump+`adjust : &int, int -> int / {}
adjust r n = when True {bump r n}; bump &r 2; r.*
fill : &'a, 'a ->
fill r value = value ->> r.*
readTwice : &int -> [int]
readTwice r = toVector (map [1,2] {drop; r.*})
main =
    mut x <- 10
    adjust &x 3; x
    adjust 20 5
    fill &x 1; readTwice &x
    fill "first" "second"
`;
 assert.deepEqual(run(source),[15,15,27,27,[1,1],'second']);
 assert.match(compile(source).types.get('adjust'),/&int, int -> .*int/);
});

test('exclusivity covers aliases, existing closures and functions with global mutable captures',()=>{
 assert.throws(()=>compile(bump+'main = mut x <- 0; bump &x x'),/borrowed/);
 assert.throws(()=>compile(bump+'mut x <- 0\nreadX : -> int / {}\nreadX = x\nmain = bump &x readX'),/borrowed/);
 const two='two : &int, &int ->\ntwo a b = nop\n';
 assert.throws(()=>compile(two+'main = mut x <- 0; two &x &x'),/borrowed/);
 assert.throws(()=>compile(two+'f : &int ->\nf r = two r r'),/same mutable reference/);
 assert.throws(()=>compile(two+'f : &int ->\nf r = two &r r'),/suspended/);
 assert.throws(()=>compile(bump+'main = x <- 0; bump &x 2'),/mutable variable/);
 assert.throws(()=>compile('main = mut x <- 0; &x'),/direct function argument/);
 assert.throws(()=>compile('main = mut x <- 0; borrow mut x as r {nop}'));
 assert.throws(()=>compile('f : &[int] ->\nf r = updateAt r 0 {drop; r.*.[0]}'),/same mutable reference/);
});

test('borrow capture information survives quotations, lazy streams, ADTs and aliases',()=>{
 for(const body of ['r','{r.*}','{drop r}','[r]','{ref: r}','#(r)','map [1] {drop; r.*}'])
  assert.throws(()=>compile("f : &int -> 'a\nf r = "+body),/escapes|unify/);
 assert.throws(()=>compile('f : &int -> {-> int}\nf r = {r.*}'),/escapes/);
 for(const prefix of [
  'data box = Box {->}\npack q = Box q\nunpack (Box q) = q\n',
  'open type box = {q: {->}}\npack : {-> / {| \'e}} -> box\npack q = {q: q}\nunpack b = b.q\n',
 ])assert.throws(()=>compile(prefix+'f : &int -> {->}\nf r = unpack (pack {drop r})'),/escapes/);
 assert.throws(()=>compile('mut saved <- {nop}\nf : &int ->\nf r = saved <<- {drop r}'),/escapes/);
});

test('protected loans cannot be masked, handled, performed or passed to escaping effect handlers',()=>{
 assert.throws(()=>compile('f : &int ->\nf r = mask borrowMut {drop r}'),/cannot be masked/);
 assert.throws(()=>compile('f : &int -> int\nf r = handle {r.*} {borrowMut: {nop}}'),/cannot be handled/);
 assert.throws(()=>compile('main = borrowMut'),/cannot be performed/);
 assert.throws(()=>compile("effect send 'a : 'a ->\nf : &int ->\nf r = send r"),/payload/);
 assert.throws(()=>compile('effect send : &int ->'),/cannot take/);
 const ask='effect ask : -> int\nsetFromAsk : &int -> / {ask}\nsetFromAsk r = r.* <<- ask\n';
 assert.throws(()=>compile(ask+'mut x <- 0\nmain = handle {setFromAsk &x} {ask: {-> k; drop x; resume 1 k}}'),/handler accesses/);
 assert.throws(()=>compile(ask+'f : &int ->\nf r = handle {setFromAsk &r} {ask: {-> k; drop r.*; resume 1 k}}'),/parent reference during reborrow/);
 assert.deepEqual(run(ask+'mut x <- 0\nmain = handle {setFromAsk &x; x} {ask: {-> k; resume 7 k}}'),[7]);
});

test('failed borrowed writes remain transactional in the REPL',()=>{
 const vm=new VM({...compile(bump+'fail : &int -> !\nfail r = r.* <<- 9; exn "failed"'),warning:()=>{}});vm.evaluate('mut x <- 1');
 assert.throws(()=>vm.evaluate('fail &x'),/failed/);
 assert.deepEqual(vm.evaluate('x'),[1]);
 assert.deepEqual(vm.evaluate('bump &x 1; x'),[2]);
});

test('borrow modules, IR loan identities and native scoped cleanup match the VM',()=>{
 const source=`pub bump : &int ->
bump r = r.* ! + 1
effect ask : -> int
adjust : &int ->
adjust r = when True {bump r}; r.* <<- 20; bump &r
readTwice : &int -> [int]
readTwice r = toVector (map [1,2] {drop; r.*})
setFromAsk : &int ->
setFromAsk r = r.* <<- ask
stop : &int -> !
stop r = r.* <<- 99; cancel
main =
 mut x <- 10
 adjust &x
 print x
 print (readTwice &x)
 handle {setFromAsk &x} {ask: {-> k; resume 8 k}}
 print x
 0; each [1,2] {+; stop &x}; print
 print x
`;
 const dir=mkdtempSync(join(tmpdir(),'nyanco-borrow-'));
 try{
  const file=join(dir,'main.nyan');
  mkdirSync(join(dir,'aliases'));
  writeFileSync(join(dir,'aliases','main.nyan'),'pub import "std.effects" {borrowMut as secret}\nf : &int -> int\nf r = handle {r.*} {secret: {nop}}');
  writeFileSync(file,'import "./aliases"\nmain = nop');
  assert.throws(()=>compileModule(file),/cannot be handled/);
  writeFileSync(join(dir,'aliases','main.nyan'),'pub import "std.effects" {borrowMut as secret}');
  writeFileSync(file,source);const p=compileModule(file),output=[];new VM({...p,output:s=>output.push(s),warning:()=>{}}).evaluate('main');
  assert.deepEqual(output,['21','[21, 21]','8','0','99']);
  let ir;const go=join(dir,'main.go');writeFileSync(go,transpileGo(p,{onIR:x=>ir=x}));assert.ok(verifyTypedIR(ir));assert.ok(ir.regions.flatMap(r=>r.instructions).some(i=>i.loan?.mode==='mutable'));
  const native=spawnSync('go',['run',go],{encoding:'utf8',timeout:120000});assert.equal(native.status,0,native.stderr);assert.equal(native.stdout.trim(),output.join('\n'));
 }finally{rmSync(dir,{recursive:true,force:true});}
});
