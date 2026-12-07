import test from 'node:test';
import assert from 'node:assert/strict';
import {compile,VM} from '../language.mjs';
test('case uses question marks for patterns guards and nested branches',()=>{
 const p=compile(`abs = case
  -> n | n < 0 ? 0 - n
        | n == 0 ? 10
  -> n ? n
nested = case
  -> Some x ? x; case
    -> 0 ? "zero"
    -> n ? "other"
  end
  -> None ? "none"
describe = case
  -> "?" ? "question"
  -> s | s == "then" ? "word"
  -> s ? s
main = describe "?"; describe "then"; abs -3; abs 0; abs 4; nested (Some 0); nested None; [1].?[0]`);
 assert.deepEqual(new VM(p).evaluate('main'),['question','word',3,10,4,'zero','none',{kind:'adt',typeName:'option',constructor:'Some',fields:[1]}]);
});
test('case rejects the old delimiter and missing bodies',()=>{
 assert.throws(()=>compile('f = case -> x then x'),/requires \?/);
 assert.throws(()=>compile('f = case -> x ?'),/requires \?/);
 assert.deepEqual(new VM(compile('then = 7\nf = case -> x ? then')).evaluate('f 0'),[7]);
});
test('a command dedented after a case runs after the selected branch',()=>{
 const source=`fizzbuzz n =
    1..=n; each do -> i
        i % 3, i % 5; case
            -> 0, 0 ? "FizzBuzz"
            -> 0, _ ? "Fizz"
            -> _, 0 ? "Buzz"
            -> _, _ ? "{i}"
        print`;
 for(const program of [source,source.replace('"{i}"','"{i}";')]){
  const p=compile(program),output=[];
  assert.equal(p.types.get('fizzbuzz'),'int -> / {io}');
  assert.deepEqual(new VM({...p,output:line=>output.push(line)}).evaluate('fizzbuzz 15'),[]);
  assert.deepEqual(output,['1','2','Fizz','4','Buzz','Fizz','7','8','Fizz','Buzz','11','Fizz','13','14','FizzBuzz']);
 }
});
