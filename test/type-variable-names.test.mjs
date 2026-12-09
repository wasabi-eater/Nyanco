import test from 'node:test';
import assert from 'node:assert/strict';
import {VM,compile} from '../language.mjs';
import {formatType,formatTypeKey,typeIR} from '../types.mjs';

test('inferred value variables use letters and retain shared identities',()=>{
  const vm=new VM();
  assert.equal(vm.infer('swap'),"'b, 'a -> 'a, 'b");
  assert.match(vm.infer('from'),/^into 'a 'b => 'a -> 'b/);
  assert.equal(vm.infer('dup'),"'a -> 'a, 'a");
  assert.equal(compile('f = swap').types.get('f'),vm.infer('swap'));
});

test('alphabetic names continue past z and reset for each signature',()=>{
  const items=Array.from({length:28},()=>typeIR.variable());
  const tuple={tag:'tuple',items,tail:{tag:'tuple-end'}};
  const expected='#('+Array.from({length:26},(_,i)=>"'"+String.fromCharCode(97+i)).concat(["'aa","'ab"]).join(', ')+')';
  assert.equal(formatType(tuple),expected);
  assert.equal(formatType(tuple),expected);
  assert.equal(formatType(items[27]),"'a");
});

test('displayed tuple types can be used in annotations, including open rows',()=>{
  const types=compile(`pair : #(int, #(string, bool)), [int] -> #(int, #(string, bool))
pair x _ = x
second : #('a, 'b | 't) -> 'b
second = .1
`).types;
  assert.equal(types.get('pair'),'#(int, #(string, bool)), [int] -> #(int, #(string, bool))');
  assert.equal(types.get('second'),"#('a, 'b | 't) -> 'b");
  assert.equal(compile('pair : #(int string)\npair = #(1, "x")').types.get('pair'),'-> #(int, string)');
  assert.throws(()=>compile('pair : #(int,, string)\npair = #(1, "x")'),/Expected a tuple element type/);
});

test('value names do not collide with unchanged effect, record or tuple row names',()=>{
  const items=Array.from({length:21},()=>typeIR.variable());
  const tuple={tag:'tuple',items,tail:typeIR.variable('tuple-row')};
  const record={tag:'record',row:typeIR.variable('record-row')};
  const s=typeIR.row();
  const q=typeIR.quote(typeIR.stack(s,tuple,record),s,typeIR.variable('effect-row'));
  const text=formatType(q);
  assert.match(text,/\| 'e/);assert.match(text,/\| 'r/);assert.match(text,/\| 't/);
  for(const name of ["'e","'r","'t"])assert.equal(text.split(name).length-1,1,text);
  assert.match(text,/'d, 'f/);assert.match(text,/'q, 's, 'u/);
  assert.match(text,/-> \/ \{ \| 'e\}$/);
  assert.doesNotMatch(text,/\.\.s/);
});

test('display hides independent stack prefixes and retains relationships and closed stacks',()=>{
  const s=typeIR.row(),t=typeIR.row(),int={tag:'atom',name:'int'};
  const emptyEffects={tag:'effects',entries:[],dependencies:[]};
  const q=(input,output)=>typeIR.quote(input,output,emptyEffects);
  const callback=q(typeIR.stack(t,int),typeIR.stack(t,int));
  const independent=q(typeIR.stack(s,callback),s);
  assert.equal(formatType(independent),'{ int -> int } ->');
  assert.match(formatTypeKey(independent),/\.\.s/);
  const shared=q(typeIR.stack(s,q(s,s)),s);
  assert.equal(formatType(shared),'..s, { ..s -> ..s } -> ..s');
  assert.equal(formatType(q(s,t)),'..s -> ..s1');
  assert.equal(formatType(q(typeIR.EMPTY,typeIR.EMPTY)),'∅ -> ∅');
});
