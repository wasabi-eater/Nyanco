import test from 'node:test';
import assert from 'node:assert/strict';
import {compile,VM} from '../language.mjs';
import {transpileCpp} from '../cpp-backend.mjs';
import {verifyTypedIR} from '../typed-ir.mjs';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';

const compiler=process.platform==='win32'?'cl':'c++';
const available=!spawnSync(compiler,[compiler==='cl'?'/h':'--version'],{stdio:'ignore',windowsHide:true}).error;
function native(code,fn){
  const dir=mkdtempSync(join(tmpdir(),'nyanco-cpp-cow-'));
  try{
    const file=join(dir,'main.cpp'),exe=join(dir,process.platform==='win32'?'main.exe':'main');
    writeFileSync(file,code);
    const args=compiler==='cl'?['/nologo','/std:c++20','/EHsc','/utf-8',file,'/Fe:'+exe]:['-std=c++20','-pthread',file,'-o',exe];
    const build=spawnSync(compiler,args,{cwd:dir,encoding:'utf8',windowsHide:true,timeout:120000});
    assert.equal(build.status,0,build.stdout+build.stderr);
    const run=spawnSync(exe,[],{encoding:'utf8',windowsHide:true,timeout:15000});
    assert.equal(run.status,0,run.stdout+run.stderr);
    return fn(run);
  }finally{
    assert.equal(dirname(dir),tmpdir());assert.ok(dir.startsWith(join(tmpdir(),'nyanco-cpp-cow-')));
    rmSync(dir,{recursive:true,force:true});
  }
}

test('C++ ownership uses runtime RC checks and transfers last local generations',()=>{
  let ir;
  const code=transpileCpp(compile('main = [] -> mut v; v ! vpush 1; v ! vpush 2; print v'),{onIR:value=>ir=value});
  assert.ok(verifyTypedIR(ir));
  assert.match(code,/base\.use_count\(\) == 1/);
  assert.match(code,/scalarPush<Int>\(std::move\(v\d+\), v\d+, true\)/);
  assert.match(code,/takeLocal\(v\d+\)/);
  assert.match(code,/Ptr<NativeCell<Ptr<VectorBase>>>/);
  assert.match(code,/Ptr<VectorBase> v\d+ = scalarPush<Int>/);
  assert.match(code,/v\d+->value = std::move\(v\d+\)/);
  assert.ok(ir.regions.flatMap(r=>r.instructions).some(i=>i.ownership?.mode==='cow'));
  assert.ok(ir.regions.flatMap(r=>r.instructions).some(i=>i.memory?.binding==='take-if-unshared'));
});

test('native COW, mutable aliases, closures, guards, loops and views agree with copying and VM',{skip:!available},()=>{
  const source=`data holder = Holder [int]
grow xs = vpush xs 9
choose False = [99]
choose True = [88]
guarded | length; > 10 = [99]
        | otherwise = vpush 7
main =
    [] -> mut v
    v ! vpush 1; v ! vpush 2; print v
    v -> old
    v ! vpush 3; v ! vpush 4; print old; print v
    [v] -> nested
    v ! vpush 5; print nested; print v
    (Holder v) -> wrapped
    v ! vpush 6; print wrapped; print v
    {v} -> current
    v ! vpush 7; print (call current)
    old -> snapshot
    {snapshot} -> saved
    v ! vpush 8; print (call saved); print v
    print (grow [1, 2])
    [1, 2]; when True {vpush 3}; print
    []; while {length $ < 3} {vpush 1}; print
    [1, 2]; _ ++ _; print
    [1, 2]; _, vpush _ 3; print; print
    [1, 2]; {__} -> outerCapture; print (call outerCapture)
    [] -> mut accumulated
    each [1, 2, 3] {-> i; accumulated ! vpush i}
    print accumulated
    v.[1:3] -> view
    v ! vpush 10; print view; print v
    view; vpush 11; print; print view
    {x: [1, 2], y: 3} -> mut record
    record -> priorRecord
    record.x ! vpush 4
    print priorRecord; print record
    #(1, [2, 3]) -> mut pair
    pair.1 ! vpush 4
    print pair
    [[1, 2], [3, 4]] -> mut matrix
    matrix -> priorMatrix
    matrix.[0] ! vpush 9
    print priorMatrix; print matrix
    [4, 5] -> mut x
    [6, 7] -> mut y
    x, y ! _1, _
    print x; print y
    print (choose False); print (choose True)
    print (guarded [1, 2])
    [1] -> mut short
    print (length short)
    False && (short <<- [2]; True); drop
    print short
    [1, 2] -> outer
    print (outer; vpush 3)
    (outer <- [4, 5]; print outer)
    print outer
    heap [] -> mut h
    h ! hpush 4; h -> before
    h ! hpush 9; print (toVector before); print (toVector h)
    deque [] -> mut q
    q ! qpush 1; q -> first
    q ! qpushFront 2; print (toVector first); print (toVector q)
    [] -> mut transactional
    print (catch {transactional ! vpush 1, exn "failed"; 0})
    print transactional
`;
  const program=compile(source),output=[];
  new VM({...program,output:line=>output.push(line),warning:()=>{}}).evaluate('main');
  for(const optimizeVectors of [true,false])native(transpileCpp(program,{optimizeVectors}),run=>{
    assert.equal(run.stdout.replaceAll('\r\n','\n').trimEnd(),output.join('\n'));
  });
});

test('native vector copy counts drop to zero on unique update chains and resume after sharing',{skip:!available},()=>{
  const source=`grow xs = vpush xs 5
main =
    [] -> mut v
    v ! vpush 1; v ! vpush 2; v ! vpush 3
    print (grow v)
`;
  const copyConstructor='VectorStorage(const VectorStorage& other) : values(other.scalars().begin(),other.scalars().end()) {}';
  function copies(source,optimizeVectors){
    let code=transpileCpp(compile(source),{optimizeVectors});
    assert.ok(code.includes(copyConstructor));
    code=code.replace('struct VectorBase {','inline unsigned long vectorCopies = 0;\nstruct VectorBase {')
      .replace(copyConstructor,copyConstructor.replace('{}','{ ++vectorCopies; }'))
      .replace('        return 0;','        std::cerr << vectorCopies << "\\n";\n        return 0;');
    return native(code,run=>Number(run.stderr.trim()));
  }
  assert.equal(copies(source,true),0);
  assert.equal(copies(source,false),4);
  const sharing='main = [] -> mut v; v -> old; v ! vpush 1; v ! vpush 2; print old; print v';
  assert.equal(copies(sharing,true),1);
  const dead='main = [] -> mut v; v -> old; print old; v ! vpush 1; print v';
  assert.equal(copies(dead,true),0);
  const paths='main = {x: [1, 2]} -> mut r; r.x ! vpush 3; r.x ! vpush 4; print r';
  assert.equal(copies(paths,true),0);
  assert.equal(copies('main = [1, 2]; vpush _ 3; print',true),0);
});

function withVectorCopyCounter(code){
 const constructor='VectorStorage(const VectorStorage& other) : values(other.scalars().begin(),other.scalars().end()) {}';
 const entry='return nyanco::runTask(coroutineMain());';
 assert.ok(code.includes(constructor));
 assert.ok(code.includes(entry));
 return code.replace('struct VectorBase {','inline unsigned copies=0;\nstruct VectorBase {')
  .replace(constructor,constructor.replace('{}','{ ++copies; }'))
  .replace(entry,'int status=nyanco::runTask(coroutineMain()); std::cerr << nyanco::copies << "\\n"; return status;');
}

test('exceptional updates move dead locals and preserve bindings observable across handlers',{skip:!available},()=>{
 const source=`change xs stop =
    vpush xs 3
    when stop {exn "stop"}
outer stop = catch {
    mut x <- [1, 2]
    x ! change stop
    x
}
inner stop =
    mut x <- [1, 2]
    print (catch {x ! change stop; x})
    x
escaped =
    mut inspect <- {[0]}
    print (catch {
        mut x <- [1, 2]
        inspect <<- {x}
        x ! change True
        x
    })
    call inspect
captured = catch {
    mut x <- [1, 2]
    modify = vpush 3; print x; exn "capture";;
    x ! modify
    x
}
main =
    print (outer False); print (outer True)
    print (inner True)
    print escaped
    print captured
`;
 const program=compile(source),output=[];
 new VM({...program,output:line=>output.push(line)}).evaluate('main');
 assert.deepEqual(output,['(Ok [1, 2, 3])','(Err "stop")','(Err "stop")','[1, 2]','(Err "stop")','[1, 2]','[1, 2]','(Err "capture")']);
 native(withVectorCopyCounter(transpileCpp(program,{referenceCounting:'local'})),run=>{
  assert.equal(run.stdout.replaceAll('\r\n','\n').trimEnd(),output.join('\n'));
  assert.equal(run.stderr.trim(),'3');
 });
});

test('cancel, break and user-defined aborts move locals and preserve outer bindings',{skip:!available},()=>{
 const source=`effect flow where
    leave : -> !
    pause : ->
effect abortAll where
    exitLeft : -> !
    exitRight : -> !
stopWithCancel xs = vpush xs 3; cancel
stopWithBreak xs = drop; vpush xs 3; break
stopWithLeave xs = vpush xs 3; leave
mixed : [int] -> ! / {flow}
mixed xs = vpush xs 3; leave
declaredAbort : [int] -> ! / {abortAll}
declaredAbort xs = vpush xs 3; exitLeft
main =
    each [0] {drop; mut x <- [1,2]; x ! stopWithCancel}
    each [0] @out {drop; mut x <- [1,2]; x ! vpush 3, cancel@out}
    [0]; each [0] {drop; mut x <- [1,2]; x ! stopWithBreak}; print
    handle {mut x <- [1,2]; x ! stopWithLeave; x} {leave: {-> k; [4]}}; print
    handle {mut x <- [1,2]; x ! mixed; x} {leave: {-> k; [5]}, pause: {-> k; resume k}}; print
    handle {mut x <- [1,2]; x ! declaredAbort; x} {exitLeft: {-> k; [6]}, exitRight: {-> k; [7]}}; print
    mut keep <- [1,2]
    each [0] {drop; keep ! stopWithCancel}
    print keep
`;
 const program=compile(source),output=[];
 new VM({...program,output:line=>output.push(line)}).evaluate('main');
 assert.deepEqual(output,['[1, 2, 3]','[4]','[5]','[6]','[1, 2]']);
 native(withVectorCopyCounter(transpileCpp(program,{referenceCounting:'local'})),run=>{
  assert.equal(run.stdout.replaceAll('\r\n','\n').trimEnd(),output.join('\n'));
  assert.equal(run.stderr.trim(),'1');
 });
});

test('resumable effects can move scoped update targets unless the old value is observable',{skip:!available},()=>{
 const source=`effect pause : ->
effect inspect : { -> [int]} ->
grow xs = vpush xs 3; pause
main =
    handle {mut x <- [1,2]; x ! grow; x} {pause: {-> k; resume k}}; print
    handle {mut x <- [1,2]; x ! grow; x} {pause: {-> k; [9]}}; print
    handle {mut x <- [1,2]; {x} -> readX; x ! vpush 3, inspect readX; x} {inspect: {-> get k; print (call get); resume k}}; print
    mut keep <- [1,2]
    handle {keep ! grow; keep} {pause: {-> k; [8]}}; print
    print keep
`;
 const program=compile(source),output=[];
 new VM({...program,output:line=>output.push(line)}).evaluate('main');
 assert.deepEqual(output,['[1, 2, 3]','[9]','[1, 2]','[1, 2, 3]','[8]','[1, 2]']);
 native(withVectorCopyCounter(transpileCpp(program)),run=>{
  assert.equal(run.stdout.replaceAll('\r\n','\n').trimEnd(),output.join('\n'));
  assert.equal(run.stderr.trim(),'2');
 });
});

test('indexed updates defer COW until success and keep scalar rows unboxed',{skip:!available},()=>{
 const source=`change x = if (x == 2) {exn "stop"} {x + 10}
main =
    mut rows <- [[1,2],[3,4]]
    inner <- -1
    rows ! updateAt -1 {updateAt inner {+ 3}}
    rows.[0].[0] ! change
    print (catch {rows.[0].[1] ! change; 0})
    print (catch {rows.[0].[1] ! exn "always"; 0})
    rows.[-1].?[-3] ! exn "missing"
    snapshot <- rows
    rows.[-1].?[-2] ! + 1
    print snapshot; print rows
`;
 const program=compile(source);
 let code=transpileCpp(program);
 assert.match(code,/updateVectorAt<Int>[^\n]*\{\{[^}]*false\}, \{[^}]*false, std::string_view/);
 code=code.replace('struct VectorBase {','inline unsigned clones=0, conversions=0;\nstruct VectorBase {')
  .replace('else if (typed) result = std::make_shared<VectorStorage<T>>(*typed);',
   'else if (typed) {++clones; result = std::make_shared<VectorStorage<T>>(*typed);}')
  .replace('std::vector<T> data; data.reserve(base->size());','++conversions; std::vector<T> data; data.reserve(base->size());')
  .replace('return nyanco::runTask(coroutineMain());',
   'int status=nyanco::runTask(coroutineMain()); std::cerr << nyanco::clones << "," << nyanco::conversions << "\\n"; return status;');
 assert.match(code,/\+\+clones/);
 assert.match(code,/\+\+conversions/);
 const output='(Err "stop")\n(Err "always")\n[[11, 2], [3, 7]]\n[[11, 2], [4, 7]]';
 native(code,run=>{
  assert.equal(run.stdout.replaceAll('\r\n','\n').trimEnd(),output);
  assert.equal(run.stderr.trim(),'2,0');
 });
 native(transpileCpp(program,{nativeLocals:false}),run=>{
  assert.equal(run.stdout.replaceAll('\r\n','\n').trimEnd(),output);
 });
});

test('parallel and borrowed vector updates reuse unique storage',{skip:!available},()=>{
 const program=compile(`appendBorrowed : &[int], int ->
appendBorrowed r item = r.* ! vpush item
main =
    mut v <- [1,2,3]
    push &v 4; pop &v; drop
    appendBorrowed &v 4; pop &v; drop
    setAt &v 1 9
    updateAt &v 0 {+ 10}
    v.[1], v.[2] ! swap
    v.[0] ! + 1
    v.[1] ! _ + v.[0]
    print v
    saved <- v
    v.[0], v.[2] ! swap
    print saved; print v
    print (catch {updateAt &v 0 {exn "stop"}; 0})
    print v
    mut heapValue <- heap [3,1]
    push &heapValue 2; pop &heapValue; print
    mut queue <- deque [4,5]
    push &queue 6; pop &queue; print
    mut text <- "é"
    print (catch {setAt &text 0 (byte 0); 0})
    print text
`);
 const expected=[];
 new VM({...program,output:line=>expected.push(line)}).evaluate('main');
 let ir;
 const code=transpileCpp(program,{onIR:value=>ir=value});
 assert.ok(verifyTypedIR(ir));
 assert.match(code,/borrowVectorPush<Int>/);
 assert.match(code,/borrowVectorPop<Int>/);
 assert.match(code,/borrowVectorSet<Int>/);
 assert.match(code,/borrowCollection<Collection>/);
 assert.match(code,/borrowCollection<Queue>/);
 native(withVectorCopyCounter(code),run=>{
  assert.equal(run.stdout.replaceAll('\r\n','\n').trimEnd(),expected.join('\n'));
  assert.equal(run.stderr.trim(),'1');
 });
});

test('typed vector paths reuse both jagged layouts and preserve parallel update semantics',{skip:!available},()=>{
 const program=compile(`main =
    mut literal <- [[10,20],[30,40]]
    literal.[0].[0], literal.[1].[1] ! swap
    print literal.[0].[0]; print literal.[1].[1]
    literal.[0].[0], literal.[-2].[-2] ! drop, drop, 1, 2
    print literal.[0].[0]
    mut collected <- vmap (0 .. 3) {vector (0 .. (_ + 2))}
    collected.[2].[1] ! _ + collected.[1].[2]
    collected.[2] ! vpush 99
    print collected.[2].[1]; print collected.[2].[-1]
    print (catch {collected.[0].[0], collected.[1].[0] ! exn "stop"; 0})
    print collected.[0].[0]; print collected.[1].[0]
    print (catch {collected with {[0][9] = (exn "replacement")}})
    saved <- collected
    collected.[0].[0], collected.[2].[1] ! swap
    print saved.[0].[0]; print saved.[2].[1]
    print collected.[0].[0]; print collected.[2].[1]
    print (catch {collected.[0], collected.[0].[1] ! drop, drop, [1], 9; 0})
    print collected.[0].[1]
    print (catch {collected with {[9][0] = (exn "unreachable")}})
`);
 const expected=[];
 new VM({...program,output:line=>expected.push(line)}).evaluate('main');
 const code=transpileCpp(program);
 const conversion='std::vector<T> data; data.reserve(base->size());';
 assert.match(code,/writeVectorChild/);
 assert.ok(code.includes(conversion));
 const counted=withVectorCopyCounter(code).replace('inline unsigned copies=0;', 'inline unsigned copies=0, conversions=0;')
  .replace(conversion,'++conversions; '+conversion)
  .replace('<< nyanco::copies << "\\n"', '<< nyanco::copies << "," << nyanco::conversions << "\\n"');
 native(counted,run=>{
  assert.equal(run.stdout.replaceAll('\r\n','\n').trimEnd(),expected.join('\n'));
  // The snapshot shares the root and the two changed rows. The failed
  // overlapping update also copies the root to preserve it for the handler.
  assert.equal(run.stderr.trim(),'4,0');
 });
});

test('borrowed dictionary updates copy only when a snapshot is live',{skip:!available},()=>{
 const program=compile(`data key = Key int deriving eq
instance hash key where
    hash (Key n) = 0
main =
    mut d <- [0: 10, 1: 20]
    updateAt &d 0 {+ 1}
    tryUpdateAt &d 1 {* 2}
    tryUpdateAt &d 9 {exn "missing"}
    print (catch {updateAt &d 0 {exn "stop"}; 0})
    print d.[0]; print d.[1]
    saved <- d
    updateAt &d 0 {+ 2}
    print saved.[0]; print d.[0]
    mut tuples <- [#(0, 1): 10, #(1, 0): 20]
    setAt &tuples #(0, 1) 11
    updateAt &tuples #(1, 0) {+ 3}
    print tuples.[#(0, 1)]; print tuples.[#(1, 0)]
    mut collisions <- [(Key 1): 10, (Key 2): 20]
    setAt &collisions (Key 2) 21
    updateAt &collisions (Key 1) {+ 3}
    print collisions.[Key 1]; print collisions.[Key 2]
`);
 const expected=[];
 new VM({...program,output:line=>expected.push(line)}).evaluate('main');
 const code=transpileCpp(program);
 const clone='return std::make_shared<HashTrie>(*this);';
 const entry='return nyanco::runTask(coroutineMain());';
 assert.match(code,/updateBorrowedDictAt\(m,/);
 assert.ok(code.includes(clone));
 assert.ok(code.includes(entry));
 native(code.replace('namespace nyanco {','namespace nyanco {\ninline unsigned dictCopies=0;')
  .replace(clone,'++dictCopies; '+clone)
  .replace(entry,'int status=nyanco::runTask(coroutineMain()); std::cerr << nyanco::dictCopies << "\\n"; return status;'),run=>{
  assert.equal(run.stdout.replaceAll('\r\n','\n').trimEnd(),expected.join('\n'));
  assert.equal(run.stderr.trim(),'1');
 });
});
