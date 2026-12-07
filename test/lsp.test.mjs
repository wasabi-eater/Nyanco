import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {LanguageService,applyChanges} from '../lsp.mjs';

const uri='file:///example.nyan';
const hints=(service,start=0,end=1000)=>service.request('textDocument/inlayHint',{textDocument:{uri},range:{start:{line:start,character:0},end:{line:end,character:1000}}});

test('hover distinguishes standard types and classes from functions and shows their definitions',()=>{
  const service=new LanguageService(),uri='untitled:types.nyan';
  const source=`data model 'a = Empty | Filled 'a deriving eq
type pair = #(int string)
class show 'a => displayable 'a where
    type item
    get : 'a -> item
f : ord 'a => [int], option 'a -> float
f = drop; drop; 0.5
main = int 2.5
instance displayable (model int) where
    item : int
    get _ = 0
`;
  assert.deepEqual(service.update(uri,source,1).diagnostics,[]);
  const hover=(line,word)=>service.request('textDocument/hover',{textDocument:{uri},position:{line,character:source.split('\n')[line].indexOf(word)}}).contents.value;
  assert.match(hover(0,'model'),/data model 'a = Empty \| Filled 'a deriving eq/);
  assert.match(hover(0,'eq'),/std\.classes\.eq[\s\S]*== : 'a, 'a -> bool/);
  assert.match(hover(1,'pair'),/type pair = #\(int string\)/);
  assert.match(hover(1,'string'),/std\.text\.string[\s\S]*UTF-8/);
  assert.match(hover(2,'displayable'),/class show 'a => displayable 'a where\n    type item\n    get : 'a -> item/);
  for(const line of [3,4,9])assert.match(hover(line,'item'),/displayable\.item[\s\S]*type item/);
  assert.match(hover(5,'ord'),/std\.classes\.ord[\s\S]*class eq 'a => ord 'a/);
  assert.match(hover(5,'['),/std\.vector\.vector/);
  assert.match(hover(5,'int'),/std\.numeric\.int/);
  assert.match(hover(5,'option'),/std\.option\.option[\s\S]*data option 'a = None \| Some 'a/);
  assert.match(hover(7,'int'),/この項の型[\s\S]*int : .*float -> .*int/);
});

test('formatting honors indentation, preserves layout and returns a UTF-16 edit',()=>{
  const service=new LanguageService();
  const source=['main  =','   xs <- [1,2]','   xs;each do -> x','        print(x*2) -- 😀  ','   print   "{3 * 4}"'].join('\r\n');
  const expected=['main =','  xs <- [1, 2]','  xs; each do -> x','    print (x * 2)  -- 😀  ','  print "{3 * 4}"'].join('\r\n')+'\r\n';
  const options={tabSize:2,insertSpaces:true,insertFinalNewline:true};
  const format=(text,settings=options)=>{
    service.update(uri,text,1);
    return service.request('textDocument/formatting',{textDocument:{uri},options:settings});
  };
  const [edit]=format(source);
  assert.deepEqual(edit.range,{start:{line:0,character:0},end:{line:4,character:'   print   "{3 * 4}"'.length}});
  assert.equal(applyChanges(source,[{range:edit.range,text:edit.newText}]),expected);
  assert.deepEqual(format(expected),[]);
  assert.equal(format('main=catch below\n   parseInt  "7"',{tabSize:4,insertSpaces:false})[0].newText,'main = catch below\n\tparseInt "7"');
  assert.equal(format('abs = case -> n | n<0 ? 0-n\n           -> n ? n',{tabSize:2})[0].newText,'abs = case -> n | n < 0 ? 0 - n\n           -> n ? n');
  assert.deepEqual(format('main = [1,2'),[]);
  const ranges='ranges n = 0 .. n, 0 ..= n\r\n';
  assert.equal(format('ranges n=0..n,0..=n')[0].newText,ranges.replaceAll('\r\n','\n'));
  assert.deepEqual(format(ranges),[]);
  assert.equal(format('f: .. s,int,string -> ..s,string,int\nf=swap')[0].newText,
    'f: ..s, int, string -> ..s, string, int\nf = swap\n');
  assert.equal(format('main={x:1}.x; [1,2].[0]')[0].newText,'main = {x: 1}.x; [1, 2].[0]\n');
  assert.equal(format('bump:&int->\nbump r=r.*!+1\nmain=mut x<-0; bump &x')[0].newText,
    'bump: &int ->\nbump r = r.* ! + 1\nmain = mut x <- 0; bump &x\n');
});

test('line-end hints show solved stacks in evaluation order and omit empty results',()=>{
  const service=new LanguageService(),source='main =\n    1\n    dup\n    +\n    print\n    2; print\n    -- comment\n';
  const doc=service.update(uri,source,1);assert.deepEqual(doc.diagnostics,[]);
  assert.deepEqual(hints(service).map(h=>[h.position,h.label]),[
    [{line:1,character:5},': int'],
    [{line:2,character:7},': int, int'],
    [{line:3,character:5},': int'],
  ]);
  for(const hint of hints(service)){assert.equal(hint.kind,1);assert.equal(hint.paddingLeft,true);assert.match(hint.tooltip.value,/左が底、右がトップ/);}
  assert.deepEqual(hints(service,2,2).map(h=>h.label),[': int, int']);
  // Prefix arguments are evaluated before the head; their temporary stacks
  // must not become the final line hint (nor leave one after print).
  service.update(uri,'main = print "Hello"',2);assert.deepEqual(hints(service),[]);
  service.update(uri,'main = length [1,2]',3);assert.deepEqual(hints(service).map(h=>h.label),[': int']);
});

test('multiline calls show quotation-local stacks and the completed outer stack',()=>{
  const service=new LanguageService();
  const doc=service.update(uri,'main =\n    x <- 1\n    x\n    when True {\n        + 2\n        print $\n    }\n    print',1);
  assert.deepEqual(doc.diagnostics,[]);
  assert.deepEqual(hints(service).map(h=>[h.position.line,h.label]),[
    [2,': int'],[4,': int'],[5,': int'],[6,': int'],
  ]);
  service.update(uri,'main =\n    call {\n        1\n    }\n    print',2);
  assert.deepEqual(hints(service).map(h=>[h.position.line,h.label]),[[2,': int'],[3,': int']]);
  service.update(uri,'main =\n    x <- (\n        1\n    )\n    print x',3);
  assert.deepEqual(hints(service).map(h=>[h.position.line,h.label]),[[2,': int']]);
});

test('stack hints retain polymorphic types and later constraints and survive edits',()=>{
  const service=new LanguageService();
  service.update(uri,"keep : 'a -> 'a\nkeep =\n    dup\n    drop\nmain = print (keep 1.5)",1);
  assert.deepEqual(hints(service).map(h=>h.label),[": 'a, 'a",": 'a"]);
  service.update(uri,'main =\n    1\n    + 2.5\n    print',2);
  assert.deepEqual(hints(service).map(h=>h.label),[': float',': float']);
  service.update(uri,'main = unknownName',3);assert.deepEqual(hints(service),[]);
  service.update(uri,'main = "unfinished',4);assert.deepEqual(hints(service),[]);
  service.update(uri,'',5);assert.deepEqual(hints(service),[]);
  assert.deepEqual(service.request('textDocument/inlayHint',{textDocument:{uri:'file:///missing.nyan'},range:{start:{line:0,character:0},end:{line:1,character:0}}}),[]);
});

test('stack hint positions use UTF-16 line ends including comments and CRLF',()=>{
  const service=new LanguageService(),source='main =\r\n    "猫😀" -- text\r\n    print';
  const doc=service.update(uri,source,1);assert.deepEqual(doc.diagnostics,[]);
  assert.deepEqual(hints(service).map(h=>[h.position,h.label]),[[{line:1,character:source.split('\r\n')[1].length},': string']]);
  assert.equal(service.documents.get(uri).text,source);
});
test('hover preserves annotated numeric parameters inside a function while specializing calls',()=>{
  const service=new LanguageService();
  const source="abs : num 'a, ord 'a => 'a -> 'a\nabs = when ($ < 0) {0 -}\nmain =\n    print -5.3 abs";
  const doc=service.update(uri,source,1);assert.deepEqual(doc.diagnostics,[]);
  const hover=(line,character)=>service.request('textDocument/hover',{textDocument:{uri},position:{line,character}}).contents.value;
  const body=hover(1,7).split('この項の型')[1];
  assert.match(body,/num 'a, ord 'a/);assert.match(body,/\.\.s, 'a, bool/);assert.doesNotMatch(body,/\bint\b/);
  assert.match(hover(3,16).split('この項の型')[1],/float -> .*float/);
  assert.doesNotMatch(hover(0,1),/\bint\b/);
  service.update(uri,'main = print 1',2);
  assert.match(hover(0,8).split('この項の型')[1],/int ->/);
});
test('hover shows int for the standard count and its use inside main',()=>{
  const service=new LanguageService();
  const main=`main = read; chars; filter {_ == 'o'}; count; if (% 2 == 0) {"even"} {"odd"}; print`;
  const doc=service.update(uri,main,1);
  assert.deepEqual(doc.diagnostics,[]);
  assert.equal(doc.program.types.get('main'),'-> / {exn, io}');
  const hover=word=>service.request('textDocument/hover',{textDocument:{uri},position:{line:0,character:main.indexOf(word)}}).contents.value;
  assert.match(hover('main'),/main : -> \/ \{exn, io\}/);
  assert.match(hover('count').split('この項の型')[0],/-> int/);
  assert.match(hover('count').split('この項の型')[1],/-> int/);
  assert.match(hover('%').split('この項の型')[1],/% : int, int -> int/);
});

test('hover shows polymorphic definitions and separately instantiated occurrences',()=>{
  const service=new LanguageService();
  const source="square x = x * x\ninteger : -> int\ninteger = square 4\ndecimal : -> float\ndecimal = square 1.5";
  const doc=service.update(uri,source,1);assert.deepEqual(doc.diagnostics,[]);
  const hover=line=>service.request('textDocument/hover',{textDocument:{uri},position:{line,character:12}}).contents.value;
  const integer=hover(2),decimal=hover(4);
  for(const text of [integer,decimal]){assert.match(text,/定義時の型/);assert.match(text,/mul 'a/);assert.match(text,/この項の型/);}
  assert.match(integer.split('この項の型')[1],/int -> .*int/);
  assert.match(integer,/型変数の対応/);
  assert.match(integer,/'a = int/);
  assert.match(decimal,/'a = float/);
  assert.doesNotMatch(integer.split('この項の型')[1],/mul|float/);
  assert.match(decimal.split('この項の型')[1],/float -> .*float/);
  assert.doesNotMatch(decimal.split('この項の型')[1],/mul|int/);
  assert.match(service.request('textDocument/hover',{textDocument:{uri},position:{line:0,character:1}}).contents.value,/mul 'a/);
  service.update(uri,source.replace('integer : -> int','integer : -> float'),2);
  assert.match(hover(2).split('この項の型')[1],/float/);
  const borrowed="bump : &int, int ->\nbump r n = r.* ! + n\nmain = bump 4 5";
  assert.deepEqual(service.update(uri,borrowed,3).diagnostics,[]);
  const call=service.request('textDocument/hover',{textDocument:{uri},position:{line:2,character:8}}).contents.value;
  assert.match(call.split('この項の型')[0],/&int, int ->/);
  assert.match(call.split('この項の型')[1],/int, int -> .*int/);
});
test('hover shows local function declarations and instantiations in their lexical scope',()=>{
  const service=new LanguageService();
  const lines=[
    'identity x = "global"',
    'main =',
    '    call {',
    '        identity x = x',
    '        identity 4; drop',
    '        identity "hi"; drop',
    '    }',
    '    identity 1',
    '    flag True = 1',
    '    flag False = 0',
    '    flag False'
  ];
  assert.deepEqual(service.update(uri,lines.join('\n'),1).diagnostics,[]);
  const hover=(line,name)=>{
    const start=lines[line].indexOf(name);
    const result=service.request('textDocument/hover',{textDocument:{uri},position:{line,character:start+1}});
    assert.deepEqual(result?.range,{start:{line,character:start},end:{line,character:start+name.length}});
    return result.contents.value;
  };
  assert.match(hover(3,'identity'),/定義時の型[\s\S]*identity : 'a -> 'a/);
  for(const [line,type] of [[4,'int'],[5,'string']]){
    const text=hover(line,'identity');
    assert.match(text,/identity : 'a -> 'a/);
    assert.ok(text.includes(`identity : ${type} -> ${type}`));
    assert.ok(text.includes(`'a = ${type}`));
  }
  assert.match(hover(7,'identity'),/identity : int -> string/);
  for(const line of [8,9,10])assert.match(hover(line,'flag'),/flag : bool -> int/);
});
test('hover substitutions retain parameter identity and show structured types',()=>{
  const service=new LanguageService();
  service.update(uri,"keep x y = x\nmain : -> int\nmain = keep 1 \"hi\"",1);
  let text=service.request('textDocument/hover',{textDocument:{uri},position:{line:2,character:8}}).contents.value;
  assert.match(text,/型変数の対応\n\n```nyanco\n'a = string\n'b = int\n```/);
  service.update(uri,"identity x = x\nmain : -> [int]\nmain = identity [1,2]",2);
  text=service.request('textDocument/hover',{textDocument:{uri},position:{line:2,character:8}}).contents.value;
  assert.match(text,/'a = \[int\]/);
});
test('LSP checks without executing, provides inferred types and source definitions',()=>{
  const service=new LanguageService();
  const doc=service.update(uri,'square x = x * x\nmain = print (square 4)',1);
  assert.deepEqual(doc.diagnostics,[]);
  const params={textDocument:{uri},position:{line:1,character:15}};
  assert.match(service.request('textDocument/hover',params).contents.value,/square.*mul/);
  assert.match(service.request('textDocument/hover',params).contents.value,/ -> /);
  assert.doesNotMatch(service.request('textDocument/hover',params).contents.value,/ -- /);
  assert.deepEqual(service.request('textDocument/definition',params).range.start,{line:0,character:0});
  assert.deepEqual(service.request('textDocument/documentSymbol',params).map(s=>s.name),['square','main']);
  assert.ok(service.request('textDocument/completion',params).some(c=>c.label==='print'));
  assert.ok(service.request('textDocument/completion',params).some(c=>c.label==='square'));
  // Compiling this initializer must neither block for input nor raise a runtime effect.
  assert.deepEqual(service.update(uri,'read -> answer',2).diagnostics,[]);
  const broken=service.update(uri,'main = unknownName',3);
  assert.equal(broken.diagnostics[0].severity,1);
  assert.deepEqual(broken.diagnostics[0].range.start,{line:0,character:7});
  assert.equal(service.update(uri,'main = 1',4).diagnostics.length,0);
  assert.equal(service.update(uri,'main = 1 2',5).diagnostics[0].code,'W001');
});
test('UTF-16 edits, syntax recovery, and shadowed names',()=>{
  assert.equal(applyChanges('a😀b\r\nc',[{range:{start:{line:0,character:3},end:{line:1,character:1}},text:'!'}]),'a😀!');
  assert.equal(applyChanges('old',[{text:'new'},{range:{start:{line:0,character:0},end:{line:0,character:1}},text:'N'}]),'New');
  const service=new LanguageService();
  assert.equal(service.update(uri,'main = "unfinished',1).diagnostics[0].severity,1);
  assert.deepEqual(service.update(uri,'main = "😀"; unknownName',2).diagnostics[0].range.start,{line:0,character:13});
  service.update(uri,'foo = 1\nf foo = foo',2);
  assert.equal(service.request('textDocument/definition',{textDocument:{uri},position:{line:1,character:9}}),null);
  assert.match(service.request('textDocument/hover',{textDocument:{uri},position:{line:1,character:9}}).contents.value,/foo : 'a/);
});

test('type errors preserve earlier occurrences and independent definitions',()=>{
  const service=new LanguageService();
  const lines=[
    'inc n = n + 1',
    'broken n =',
    '    value <- inc n',
    '    print value',
    '    print "😀"; value + "bad"',
    'dependent = broken 1',
    'alsoBroken : string -> int',
    'alsoBroken input = input + 1',
    'main = inc 2',
  ];
  const doc=service.update(uri,lines.join('\n'),1);
  const errors=doc.diagnostics.filter(d=>d.severity===1);
  assert.deepEqual(errors.map(d=>d.range),[4,7].map(line=>{
    const character=lines[line].indexOf('+');
    return {start:{line,character},end:{line,character:character+1}};
  }));
  const hover=(line,word)=>service.request('textDocument/hover',{textDocument:{uri},position:{line,character:lines[line].lastIndexOf(word)}})?.contents.value;
  assert.match(hover(2,'inc'),/この項の型[\s\S]*int -> .*int/);
  assert.match(hover(3,'value'),/value : int/);
  assert.match(hover(7,'input'),/input : string/);
  assert.match(hover(8,'inc'),/この項の型[\s\S]*int -> .*int/);
  assert.ok(doc.codeLenses.some(lens=>lens.command.title.startsWith('main :')));
  assert.ok(doc.inlayHints.some(hint=>hint.position.line===8&&hint.label.includes('int')));
  assert.ok(!doc.inlayHints.some(hint=>hint.position.line===4||hint.position.line===7));
  assert.ok(!doc.codeLenses.some(lens=>lens.command.title==='Run'));

  lines[4]='    value + 1';
  lines[7]='alsoBroken input = length input';
  const repaired=service.update(uri,lines.join('\n'),2);
  assert.deepEqual(repaired.diagnostics,[]);
  assert.ok(repaired.codeLenses.some(lens=>lens.command.title==='Run'));
  assert.match(hover(5,'broken'),/この項の型/);
});

test('type diagnostics underline the result term or effectful call that violates its annotation',()=>{
  const service=new LanguageService();
  const lines=['wrong : -> int','wrong = True','output : -> / {}','output = print "hello"','typo : -> / {unknownEffect}','typo = nop'];
  const doc=service.update(uri,lines.join('\n'),1);
  assert.deepEqual(doc.diagnostics.filter(d=>d.severity===1).map(({range})=>range),[
    {start:{line:1,character:8},end:{line:1,character:12}},
    {start:{line:3,character:9},end:{line:3,character:14}},
    {start:{line:4,character:13},end:{line:4,character:26}},
  ]);
});

test('stack diagnostics identify a missing block result and the binding that used its input',()=>{
  const service=new LanguageService();
  const source='main = [0, 1, 2]; map {-> x; }';
  const [missing]=service.update(uri,source,1).diagnostics;
  const span=(start,length)=>({start:{line:0,character:start},end:{line:0,character:start+length}});
  assert.deepEqual(missing.range,span(source.indexOf('}'),1));
  assert.match(missing.message,/`map` must leave 1 value.*leaves 0.*after the binding/);
  assert.deepEqual(missing.relatedInformation.map(info=>info.location),[
    {uri,range:span(source.indexOf('map'),3)},
    {uri,range:span(source.indexOf('->'),4)},
  ]);
  assert.match(missing.relatedInformation[1].message,/binding of x takes 1 value off/);

  const [predicate]=service.update(uri,source.replace('map','filter'),2).diagnostics;
  assert.match(predicate.message,/Expected stack \[bool\]/);
  const [extra]=service.update(uri,source.replace(' }',' x, x}'),3).diagnostics;
  assert.match(extra.message,/must leave 1 value.*leaves 2/);
  const [tooMuchInput]=service.update(uri,source.replace('-> x; ','drop; drop; 0'),4).diagnostics;
  assert.match(tooMuchInput.message,/needs at least 2 values on entry.*supplies 1/);
  assert.deepEqual(service.update(uri,source.replace(' }',' x + 1}'),5).diagnostics,[]);
  const [indented]=service.update(uri,'main =\n  [0,1,2]; map do -> x\n      nop',6).diagnostics;
  assert.deepEqual(indented.range,{start:{line:2,character:6},end:{line:2,character:9}});
});

test('stack diagnostics point from an underflow to the term that reduced the current stack',()=>{
  const service=new LanguageService();
  const [short]=service.update(uri,'main : -> int\nmain = 1; drop; dup',1).diagnostics;
  assert.match(short.message,/`dup` needs 1 value.*only 0/);
  assert.deepEqual(short.range,{start:{line:1,character:16},end:{line:1,character:19}});
  assert.deepEqual(short.relatedInformation[0].location,{uri,range:{start:{line:1,character:10},end:{line:1,character:14}}});

  const [missing]=service.update(uri,'main : -> int\nmain = nop',2).diagnostics;
  assert.match(missing.message,/annotation requires 1 value on return.*body leaves 0/);
  assert.deepEqual(missing.relatedInformation[0].location.range.start,{line:0,character:7});

  const [isolated]=service.update(uri,'main : -> [int]\nmain = 1; drop; [dup]',3).diagnostics;
  assert.match(isolated.message,/`dup` needs 1 value.*has 0/);
  assert.equal(isolated.relatedInformation,undefined);
});

test('variable hover follows bindings, including assignment targets and nested scopes',()=>{
  const service=new LanguageService();
  const doc=service.update(uri,[
    'message <- "hi"',
    'main =',
    '    mut x <- 1',
    '    2 ->> x',
    '    call { x <- message; print x }',
    '    print x',
  ].join('\n'),1);
  assert.deepEqual(doc.diagnostics,[]);
  const hover=(line,character)=>service.request('textDocument/hover',{textDocument:{uri},position:{line,character}}).contents.value;
  assert.match(hover(0,0),/message : string/);
  assert.match(hover(2,8),/x : int/);
  assert.match(hover(3,10),/x : int/);
  assert.match(hover(4,11),/x : string/);
  assert.match(hover(4,31),/x : string/);
  assert.match(hover(5,10),/x : int/);
});

test('stack reference hover shows the selected slot and preserves its spelling',()=>{
  const service=new LanguageService();
  const lines=[
    "keep : 'a -> 'a",
    'keep = _',
    'pick : string, int -> string',
    'pick = _1; swap; drop',
    'copySlots : string, int -> string, int, string, int',
    'copySlots = $1, $',
    'captured = "cat", True; {$$1, $$, $$1}; call',
    'moved = "dog", 1.5; {__1, __}; call',
  ];
  const doc=service.update(uri,lines.join('\n'),1);
  assert.deepEqual(doc.diagnostics,[]);
  const expectHover=(line,reference,type,start=lines[line].indexOf(reference))=>{
    const character=start+reference.length-1;
    const hover=service.request('textDocument/hover',{textDocument:{uri},position:{line,character}});
    assert.equal(hover?.contents.value,'```nyanco\n'+reference+' : '+type+'\n```');
    assert.deepEqual(hover.range,{start:{line,character:start},end:{line,character:character+1}});
  };
  expectHover(1,'_',"'a");
  expectHover(3,'_1','string');
  expectHover(5,'$1','string');
  expectHover(5,'$','int',lines[5].lastIndexOf('$'));
  expectHover(6,'$$1','string');
  expectHover(6,'$$','bool',lines[6].indexOf(', $$,')+2);
  expectHover(6,'$$1','string',lines[6].lastIndexOf('$$1'));
  expectHover(7,'__1','string');
  expectHover(7,'__','float',lines[7].lastIndexOf('__'));
});

test('signature lenses show one inferred type per unannotated function',()=>{
  const service=new LanguageService();
  const source="pick : 'a -> 'a\npick x = x\nflag True = False\nflag False = True\nmain =\n    local x = x\n    print (local \"hi\")";
  const doc=service.update(uri,source,1);assert.deepEqual(doc.diagnostics,[]);
  const lenses=()=>service.request('textDocument/codeLens',{textDocument:{uri}});
  assert.deepEqual(lenses().map(lens=>[lens.range.start.line,lens.command.title,lens.command.command]),[
    [2,'flag : bool -> bool',''],
    [4,'Run','nyanco.runFile'],
    [4,'main : -> / {io}',''],
    [5,"local : 'a -> 'a",''],
  ]);
  assert.deepEqual(lenses().find(lens=>lens.command.title==='Run').command.arguments,[uri]);
  service.update(uri,'main : -> int\nmain = 1',2);
  assert.deepEqual(lenses().map(lens=>lens.command.title),['Run']);
  service.update(uri,'main = missing',3);
  assert.deepEqual(lenses(),[]);
});

test('stdio lifecycle, fragmented Unicode frames, updates, and shutdown',{timeout:20000},async t=>{
  const child=spawn(process.execPath,['cli.mjs','--lsp'],{cwd:new URL('..',import.meta.url),stdio:['pipe','pipe','pipe']});
  t.after(()=>child.kill());
  let buffer=Buffer.alloc(0),errors='';const queued=[],waiting=[];
  child.stderr.on('data',c=>errors+=c);
  child.stdout.on('data',chunk=>{
    buffer=Buffer.concat([buffer,chunk]);
    while(true){const end=buffer.indexOf('\r\n\r\n');if(end<0)return;
      const n=Number(/Content-Length: (\d+)/i.exec(buffer.subarray(0,end).toString())[1]);
      if(buffer.length<end+4+n)return;
      const value=JSON.parse(buffer.subarray(end+4,end+4+n));buffer=buffer.subarray(end+4+n);
      if(waiting.length)waiting.shift()(value);else queued.push(value);
    }
  });
  const next=()=>queued.length?Promise.resolve(queued.shift()):new Promise(resolve=>waiting.push(resolve));
  const send=(method,params={},id)=>{
    const body=Buffer.from(JSON.stringify({jsonrpc:'2.0',method,params,...(id===undefined?{}:{id})}));
    const frame=Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`),body]);
    child.stdin.write(frame.subarray(0,17));child.stdin.write(frame.subarray(17));
  };
  child.stdin.write('Content-Length: 1\r\n\r\n{');assert.equal((await next()).error.code,-32700);
  send('textDocument/hover',{},0);assert.equal((await next()).error.code,-32002);
  send('initialize',{},1);const capabilities=(await next()).result.capabilities;assert.equal(capabilities.positionEncoding,'utf-16');assert.equal(capabilities.inlayHintProvider,true);
  assert.deepEqual(capabilities.codeLensProvider,{resolveProvider:false});
  assert.equal(capabilities.documentFormattingProvider,true);
  send('initialized');
  send('textDocument/didOpen',{textDocument:{uri,version:1,languageId:'nyanco',text:'main = "猫😀"'}});
  assert.deepEqual((await next()).params.diagnostics,[]);
  send('textDocument/inlayHint',{textDocument:{uri},range:{start:{line:0,character:0},end:{line:1,character:0}}},10);
  assert.deepEqual((await next()).result.map(h=>[h.position,h.label]),[[{line:0,character:'main = "猫😀"'.length},': string']]);
  send('textDocument/formatting',{textDocument:{uri},options:{tabSize:2,insertSpaces:true,insertFinalNewline:true}},12);
  assert.deepEqual((await next()).result,[{
    range:{start:{line:0,character:0},end:{line:0,character:'main = "猫😀"'.length}},
    newText:'main = "猫😀"\n'
  }]);
  send('textDocument/codeLens',{textDocument:{uri}},11);
  assert.deepEqual((await next()).result.map(lens=>lens.command.title),['Run','main : -> string']);
  send('textDocument/didChange',{textDocument:{uri,version:2},contentChanges:[{text:'main = unknownName'}]});
  assert.equal((await next()).params.diagnostics[0].severity,1);
  send('textDocument/didChange',{textDocument:{uri,version:3},contentChanges:[{range:{start:{line:0,character:7},end:{line:0,character:18}},text:'1'}]});
  assert.deepEqual((await next()).params.diagnostics,[]);
  send('textDocument/didChange',{textDocument:{uri,version:2},contentChanges:[{text:'invalid'}]});
  send('textDocument/hover',{textDocument:{uri},position:{line:0,character:1}},2);
  assert.match((await next()).result.contents.value,/main/);
  send('unknown',{},3);assert.equal((await next()).error.code,-32601);
  send('textDocument/didClose',{textDocument:{uri}});assert.deepEqual((await next()).params.diagnostics,[]);
  send('shutdown',{},4);assert.equal((await next()).result,null);
  const exited=new Promise(resolve=>child.on('exit',resolve));send('exit');assert.equal(await exited,0);
  assert.equal(errors,'');
});
