import test from 'node:test';
import assert from 'node:assert/strict';
import {compile,VM,format} from '../language.mjs';
import {transpileGo} from '../go-backend.mjs';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const run=source=>{const p=compile(source),output=[],vm=new VM({...p,output:s=>output.push(s),warning:()=>{}});return {p,output,stack:vm.evaluate('main')};};
const custom=`class zero 'a where
  zero : -> 'a
instance zero int where
  zero = 0
data key = Key int deriving eq
instance ord key where
  (<) (Key a) (Key b) = a > b
  (<=) (Key a) (Key b) = a >= b
  (>) (Key a) (Key b) = a < b
  (>=) (Key a) (Key b) = a <= b
data bag = Bag [int]
instance streem bag where
  item : int
  each (Bag xs) f = each xs f
`;
const source=custom+`main =
  print (fold (map (1 ..= 5) {* 2}) 0 {+});
  print (fold (Bag [1,2,3]) 0 {+});
  print (count (Bag [1,2,3]));
  print (count (fromYield {yield 1; yield 2; cancel; yield 3}));
  print (fold (fromYield {yield 1; yield 2; yield 3}) 10 {when ($ == 3) {cancel}; +});
  print (reverse (map (1 ..= 4) {* 2}));
  print (sort (Bag [3,1,2,1]));
  print (sortBy [{score: 2, id: "a"}, {score: 1, id: "b"}, {score: 2, id: "c"}] {.score});
  print (sortBy [3,1,2] {print $; 0 -});
  print (sortBy [3,1,2] {when ($ == 2) {cancel}; nop});
  print (reverse (fromYield {yield 1; yield 2; cancel; yield 3}));
  print (sort []);
  print (sort [Key 1, Key 3, Key 2]);
  print (sortBy [1,2,3] {Key});
  print (fold (1 ..= 3) zero {+});
  print (sortBy [3,2,1] {cancel});
  print ([1,2].?[0]);
  print ([1,2].?[3]);
  print (orderedCounts (Bag [3,1,3,3,2,1]));
  print (orderedCounts [Key 1, Key 3, Key 3, Key 2, Key 3, Key 1]);
  print (orderedCounts [])`;
test('collectors accept streem instances, preserve stable order and stop on cancel',()=>{
 assert.deepEqual(run(source).output,['30','6','3','2','13','[8, 6, 4, 2]','[1, 1, 2, 3]','[{id: "b", score: 1}, {id: "a", score: 2}, {id: "c", score: 2}]','3','1','2','[3, 2, 1]','[1, 3]','[2, 1]','[]','[(Key 3), (Key 2), (Key 1)]','[3, 2, 1]','6','[]','(Some 1)','None','[#(1, 2), #(2, 1), #(3, 3)]','[#((Key 3), 3), #((Key 2), 1), #((Key 1), 2)]','[]']);
 assert.deepEqual(run('main = 100; fold (1 ..= 3) 0 {+}').stack,[100,6]);
 assert.deepEqual(run('main = [3,1,2] -> xs; sort xs; xs').stack,[[1,2,3],[3,1,2]]);
});
test('collector types include key effects and latent producer effects',()=>{
 const p=compile('f xs = sortBy xs {print $; nop}');assert.match(p.types.get('f'),/ord/);assert.match(p.types.get('f'),/io/);
 assert.match(compile('f = fold (fromYield {print "hi"; yield 1}) 0 {+}').types.get('f'),/io/);
 const vm=new VM();
 assert.equal(vm.infer('count []'),'-> int');
 assert.equal(vm.infer('count (fromYield {yield read})'),'-> int / {exn, io}');
 assert.deepEqual(run('main = 100; count [{1}, {2}]; count []').stack,[100,2,0]);
 assert.deepEqual(run('main = count (fromYield {yield 1; 99; break})').stack,[99]);
 assert.deepEqual(run('main = sort [{x: 2}, {x: 1}]').stack[0].map(r=>r.fields.x),[1,2]);
 assert.throws(()=>compile('main = sort [{x: {1}}]'),/instance/i);
 assert.throws(()=>compile('main = sortBy [1] {dup}'),/unify|stack/i);
 assert.doesNotMatch(run('main = fold (1 ..= 3) 0 {when ($ == 2) {cancel}; +}').p.types.get('main'),/cancel/);
});
test('value rendering uses comma vectors and prefix constructors recursively',()=>{
 assert.equal(format(run('data tree = Leaf int | Node tree tree\nmain = Node (Leaf 1) (Leaf 2)').stack[0]),'(Node (Leaf 1) (Leaf 2))');
 assert.equal(format(run('main = Some [[1,2], []]').stack[0]),'(Some [[1, 2], []])');
});
test('streem annotations connect inferred and explicit traversal rows to calls',()=>{
 const p=compile(`sum2 = fold 0 {+}
inferred : streem 'c int => 'c -> int
inferred = sum2
collect : streem 'c int {| 'e} => 'c -> int / {| 'e}
collect = sum2
pure : streem 'c int {} => 'c -> int / {}
pure = sum2
wrapped = pure
logging : streem 'c int {io} => 'c -> int / {io}
logging = sum2
mixed : streem 'c int {io | 'e} => 'c -> int / {io | 'e}
mixed = sum2
quiet : streem 'c int {io | 'e} => 'c -> int / {| 'e}
quiet xs = handle {sum2 xs} {read: {-> k; resume "" k}, put: {-> text k; resume k}}
two : streem 'a int {| 'e}, streem 'b int {| 'e} => 'a, 'b -> int, int / {| 'e}
two a b = sum2 a; sum2 b`);
 const output=[],vm=new VM({...p,output:s=>output.push(s)});
 const logged='(fromYield {print "hi"; yield 1; yield 2})',fallible='(fromYield {yield (parseInt "1")})';
 for(const name of ['sum2','inferred','collect']){
  assert.equal(p.types.get(name),"streem 'a int {| 'e} => 'a -> int / { | 'e}");
  assert.equal(vm.infer(name+' [1,2]'),'-> int');
  assert.equal(vm.infer(name+' '+logged),'-> int / {io}');
 }
 assert.equal(p.types.get('pure'),"streem 'a int {} => 'a -> int");
 for(const name of ['pure','wrapped']){
  assert.deepEqual(vm.evaluate(name+' [1,2]'),[3]);
  assert.throws(()=>vm.evaluate(name+' '+logged),/Effect io is not allowed/);
 }
 assert.equal(vm.infer('logging '+logged),'-> int / {io}');
 assert.throws(()=>vm.infer('logging '+fallible),/Effect exn is not allowed/);
 assert.equal(vm.infer('mixed '+logged),'-> int / {io}');
 assert.equal(vm.infer('mixed '+fallible),'-> int / {exn, io}');
 assert.equal(vm.infer('quiet '+logged),'-> int');
 assert.equal(vm.infer('quiet '+fallible),'-> int / {exn}');
 assert.equal(vm.infer('two [1] '+logged),'-> int, int / {io}');
 assert.equal(vm.infer('two '+logged+' [1]'),'-> int, int / {io}');
 assert.equal(vm.infer('two '+logged+' '+fallible),'-> int, int / {exn, io}');
 assert.deepEqual(vm.evaluate('quiet '+logged),[3]);
 assert.deepEqual(vm.evaluate('collect '+logged),[3]);
 assert.deepEqual(output,['hi']);
 assert.throws(()=>compile("bad : streem 'c int {| 'e} => 'c -> int / {}\nbad = fold 0 {+}"),/effect row.*not allowed/i);
});

test('streem instance prerequisites can constrain traversal effects',()=>{
 const p=compile(`data box 'c = Box 'c
instance streem 'c int {| 'e} => streem (box 'c) where
  item : int
  each (Box xs) q = each xs q
class measure 'a where
  measure : 'a -> int
instance streem 'c int {} => measure (box 'c) where
  measure (Box xs) = fold xs 0 {+}
pure : streem 'c int {} => 'c -> int / {}
pure = fold 0 {+}`);
 const vm=new VM(p);
 const logged='(Box (fromYield {print "hi"; yield 1}))';
 assert.equal(vm.infer('count '+logged),'-> int / {io}');
 assert.throws(()=>vm.infer('pure '+logged),/Effect io is not allowed/);
 assert.deepEqual(vm.evaluate('measure (Box [1,2])'),[3]);
 assert.throws(()=>vm.infer('measure '+logged),/Effect io is not allowed/);
});
test('native collectors match VM including class instances, key effects and cancel',()=>{
 const {p,output}=run(source),dir=mkdtempSync(join(tmpdir(),'nyanco-collect-'));
 try {const file=join(dir,'main.go'),exe=join(dir,'main.exe');writeFileSync(file,transpileGo(p));const build=spawnSync('go',['build','-o',exe,file],{encoding:'utf8',windowsHide:true,timeout:120000});assert.equal(build.status,0,build.stderr);const result=spawnSync(exe,[],{encoding:'utf8',windowsHide:true,timeout:15000});assert.equal(result.status,0,result.stderr);assert.equal(result.stdout,output.join('\n')+'\n');}finally{rmSync(dir,{recursive:true,force:true});}
});


