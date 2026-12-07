import {pathToFileURL,fileURLToPath} from 'node:url';
import {existsSync,realpathSync} from 'node:fs';
import {dirname,resolve} from 'node:path';
import {compileModule,moduleTypeSymbol,standardTokens} from '../frontend/modules.mjs';
import {standardModule,standardModuleNames} from '../frontend/std-modules.mjs';
import {compile, lex, builtinNames, parseExpression, declarationGroups} from '../frontend/language.mjs';
import {checkDefinitions,inferExpression,occurrenceTypes} from '../types/types.mjs';
import {patternNames} from '../types/type-syntax.mjs';
import {formatSource,syntaxFingerprint} from './formatter.mjs';
import {typeHoverTokens,typeHoverDetails} from './type-hover.mjs';

// VS Code and the module loader can spell the same file URI differently
// (drive-letter case, percent encoding, or a symlink resolved by the loader).
const sourceIDs=new Map();
function sourceID(file){
 if(!file)return null;if(sourceIDs.has(file))return sourceIDs.get(file);
 let id=file;
 try{const path=file.startsWith('file:')?fileURLToPath(file):file.startsWith('<')?null:resolve(file);if(path){try{id=realpathSync.native(path);}catch{id=path;}if(process.platform==='win32')id=id.toLowerCase();}}catch{}
 sourceIDs.set(file,id);return id;
}
const sameSource=(a,b)=>!!a&&!!b&&(a===b||sourceID(a)===sourceID(b));
const filePath=uri=>{try{return uri.startsWith('file:')?fileURLToPath(uri):null;}catch{return null;}};
const sourceDirectory=uri=>{const path=filePath(uri);return path&&dirname(path);};
const directoryIDs=path=>[sourceID(path),process.platform==='win32'?resolve(path).toLowerCase():resolve(path)];

const keywords=['import','as','pub','open','type','case','otherwise','data','deriving','class','instance','where','effect','mut','borrow','with','below','do','handle','mask'];
const position=(line=1,col=1)=>({line:Math.max(0,line-1),character:Math.max(0,col-1)});
const range=t=>({start:position(t.line,t.col),end:position(t.endLine??t.line,t.endCol??((t.col||1)+Math.max(1,String(t.value??'').length)))});
const offset=(text,p)=>{
  let i=0;for(let line=0;line<p.line;line++){const n=text.indexOf('\n',i);if(n<0)return text.length;i=n+1;}
  const end=text.indexOf('\n',i),limit=end<0?text.length:end;
  return Math.min(i+p.character,limit);
};
export function applyChanges(text,changes){
  for(const change of changes)text=change.range?text.slice(0,offset(text,change.range.start))+change.text+text.slice(offset(text,change.range.end)):change.text;
  return text;
}
const contains=(r,p)=>offsetCompare(r.start,p)<=0&&offsetCompare(p,r.end)<0;
const offsetCompare=(a,b)=>a.line-b.line||a.character-b.character;
const typeLabel=(token,type,display)=>`${token.sourceName||token.value} : ${display(type)}`;
const signatureLens=(token,type,display)=>({
  range:range(token),
  command:{title:typeLabel(token,type,display),command:''}
});

function stackInlayHints(doc){
  const closes=new Map(),open=[],ends=new WeakMap(),lines=doc.text.split(/\r?\n/);
  const errors=doc.diagnostics.filter(d=>d.severity===1).map(d=>d.range);
  const key=t=>`${t.line}:${t.col}`;
  for(const token of doc.tokens){
    if(['(','[','{'].includes(token.kind))open.push(token);
    else if([')',']','}'].includes(token.kind)){
      const start=open.pop();if(start)closes.set(key(start),range(token).end);
    }
  }
  const tokens=new Map(doc.tokens.map((t,i)=>[key(t),i]));
  const endOf=node=>{
    if(ends.has(node))return ends.get(node);
    let end=range(node).end;
    const consider=child=>{const candidate=endOf(child);if(offsetCompare(end,candidate)<0)end=candidate;};
    for(const child of [...node.body||[],...node.guard||[],...node.left||[],...node.right||[],...(node.operands||[]).flat()])consider(child);
    for(const field of node.fields||[])for(const child of field.body||[])consider(child);
    for(const branch of node.branches||[])for(const child of [...branch.guard||[],...branch.body])consider(child);
    let index=tokens.get(key(node)),closing=closes.get(key(node));
    // Labelled quotations and tuple literals start just before their opener.
    if(!closing&&['quote','tuple'].includes(node.kind))closing=closes.get(key(doc.tokens[(index??-2)+1]||{}));
    if(!closing&&['borrow','mask'].includes(node.kind)&&index!==undefined){
      const opener=doc.tokens.slice(index+1).find(t=>t.kind==='{');if(opener)closing=closes.get(key(opener));
    }
    if(closing&&offsetCompare(end,closing)<0)end=closing;
    ends.set(node,end);return end;
  };
  const afterLines=new Map(),sequenceEnds=new Map();
  for(const item of doc.occurrences.stacks||[]){
    const {node,sequence}=item;
    let end=endOf(node);const previous=sequenceEnds.get(sequence);
    // A left-hand declaration's bind node points before its RHS in source,
    // although it executes after that RHS (which can span several lines).
    if(previous&&offsetCompare(end,previous)<0)end=previous;
    sequenceEnds.set(sequence,end);afterLines.set(end.line,item);
  }
  const display=doc.program?.modules?.display||String;
  return [...afterLines].filter(([line])=>line<lines.length&&
    !errors.some(error=>error.start.line<=line&&line<=error.end.line)).sort(([a],[b])=>a-b).flatMap(([line,item])=>{
    const type=item.type;if(!type)return [];
    const label=display(type);
    return [{
      position:{line,character:lines[line].length},label:': '+label,kind:1,paddingLeft:true,
      tooltip:{kind:'markdown',value:'この行の実行後のstack（左が底、右がトップ）\n\n```nyanco\n'+label+'\n```'}
    }];
  });
}

function buildDocument(uri,text,overlays,dependencyDirectories){
  overlays.set(uri,text);
  const directory=sourceDirectory(uri);
  if(directory){
    dependencyDirectories?.add(directory);
    if(existsSync(directory))return compileModule(uri,{
      overlays:new Map([...overlays].filter(([source])=>filePath(source))),uriFiles:true,checkTypes:false,dependencyDirectories
    });
  }
  const previous=new Map();previous.moduleTokens=standardTokens;
  return compile(text,uri,previous,{checkTypes:false});
}

function addDiagnostic(doc,error){
  const token=error.token||{line:1,col:1,value:''};
  const display=doc.program?.modules?.display||String;
  const diagnostic={range:range(token),severity:1,source:'nyanco',message:display(error.message)};
  const related=(error.related||[]).filter(item=>item.token?.file&&!item.token.file.startsWith('<')).map(item=>{
    const file=item.token.file;
    const uri=sameSource(file,doc.uri)?doc.uri:/^[a-z][\w+.-]+:/i.test(file)&&!/^[a-z]:/i.test(file)
      ?file:pathToFileURL(resolve(file)).href;
    return {location:{uri,range:range(item.token)},message:display(item.message)};
  });
  if(related.length)diagnostic.relatedInformation=related;
  if(!token.file||sameSource(token.file,doc.uri)||token.file.startsWith('<')){
    doc.diagnostics.push(diagnostic);
    return;
  }
  const target=token.file.startsWith('file:')?token.file:pathToFileURL(resolve(token.file)).href;
  if(!doc.externalDiagnostics.has(target))doc.externalDiagnostics.set(target,[]);
  doc.externalDiagnostics.get(target).push(diagnostic);
}

// The server never instantiates a VM: even top-level initializers are only checked.
export class LanguageService {
  constructor(){this.documents=new Map();this.standard=compile('','<lsp-builtins>');this.builtinTypes=new Map();}
  update(uri,text,version,refresh=true){
    sourceIDs.clear();
    const snapshots=new Map();
    const doc=this.analyzeDocument(uri,text,version,snapshots);
    if(refresh)this.refreshDirectories([sourceDirectory(uri)],uri,snapshots);
    return doc;
  }
  close(uri){
    sourceIDs.clear();
    if(this.documents.delete(uri))this.refreshDirectories([sourceDirectory(uri)]);
  }
  filesChanged(changes=[]){
    sourceIDs.clear();
    const paths=changes.map(change=>filePath(change.uri)).filter(Boolean);
    this.refreshDirectories(paths.flatMap(path=>[path,dirname(path)]));
  }
  refreshDirectories(directories,except,snapshots=new Map()){
    const ids=[...new Set(directories.filter(Boolean).flatMap(directoryIDs))];
    if(!ids.length)return;
    for(const other of this.documents.values())
      if(other.uri!==except&&ids.some(id=>other.dependencies.has(id)))this.analyzeDocument(other.uri,other.text,other.version,snapshots);
  }
  analyzeDocument(uri,text,version,snapshots){
    let inlayHints;
    const doc={uri,text,version,tokens:[],diagnostics:[],externalDiagnostics:new Map(),symbols:[],program:null,codeLenses:[],
      get inlayHints(){return inlayHints??=stackInlayHints(doc);}};
    try{doc.tokens=lex(text,uri);}catch{} // Incomplete syntax must not kill the editor session.
    const directory=sourceDirectory(uri),moduleID=directory&&existsSync(directory)?sourceID(directory):null;
    let snapshot=moduleID&&snapshots.get(moduleID);
    if(!snapshot){
      const overlays=new Map([...this.documents].map(([u,d])=>[u,d.text])),directories=new Set();
      snapshot={};
      try{snapshot.program=buildDocument(uri,text,overlays,directories);}
      catch(error){snapshot.error=error;}
      snapshot.dependencies=new Set([...directories].flatMap(directoryIDs));
      if(moduleID)snapshots.set(moduleID,snapshot);
    }
    doc.program=snapshot.program||null;
    doc.dependencies=snapshot.dependencies;
    const errors=snapshot.error?[snapshot.error]:[];
    doc.occurrences=new Map();
    if(doc.program){
      const source=[...doc.program.modules?.sources.keys()||[]].find(file=>sameSource(file,uri))||uri;
      const editor={deferPresentation:true,analysis:snapshot.analysis};
      try{
        doc.occurrences=occurrenceTypes(doc.program.definitions,source,editor);
      }catch{
        // If type recovery itself fails, retain any diagnostics it found or
        // fall back to the regular checker.
        if(!editor.types&&!editor.errors?.length)try{editor.types=checkDefinitions(doc.program.definitions);}
        catch(error){errors.push(error);}
      }
      snapshot.analysis=editor.analysis;
      errors.push(...editor.errors||[]);
      if(editor.types&&!snapshot.types){
        const display=doc.program.modules?.display||String;
        snapshot.types=new Map([...editor.types].map(([name,type])=>[name,display(type)]));
        doc.program.types=snapshot.types;
      }
      doc.diagnostics=(doc.program.warnings||[]).filter(w=>sameSource(w.file,uri)).map(w=>({range:range(w),severity:2,code:w.code,source:'nyanco',message:w.message}));
    }
    for(const error of errors)addDiagnostic(doc,error);
    doc.diagnostics.sort((a,b)=>offsetCompare(a.range.start,b.range.start)||a.severity-b.severity);
    const display=doc.program?.modules?.display||String;
    for(const {token,type} of doc.occurrences.localSignatures||[]){
      doc.codeLenses.push(signatureLens(token,type,display));
    }
    const definitions=doc.program?.definitions;
    if(definitions)for(const [name,clauses] of definitions){
      const own=clauses.filter(c=>sameSource(c.token?.file,uri)&&!c.token.internal);
      if(!own.length||name.startsWith('__tc_'))continue;
      const first=own[0].token,last=own.at(-1),nodes=[...(last.guard||[]),...last.body];
      let end=range(last.token).end;
      const visit=n=>{if(!n||typeof n!=='object')return;if(sameSource(n.file,uri)&&n.endLine&&offsetCompare(end,range(n).end)<0)end=range(n).end;
        for(const v of Object.values(n))if(Array.isArray(v))v.forEach(visit);};nodes.forEach(visit);
      const detail=doc.program.types.get(name);
      doc.symbols.push({name,kind:12,range:{start:range(first).start,end},selectionRange:range(first),detail});
      if(name==='main' && !doc.externalDiagnostics.size && !doc.diagnostics.some(d=>d.severity===1)) {
        doc.codeLenses.push({range:range(first),command:{title:'Run',command:'nyanco.runFile',arguments:[uri]}});
      }
      if(detail&&!clauses.signature)doc.codeLenses.push(signatureLens(first,detail,display));
    }
    doc.codeLenses.sort((a,b)=>offsetCompare(a.range.start,b.range.start));
    this.documents.set(uri,doc);return doc;
  }
  token(doc,p){const ref=doc.program?.modules?.references.find(t=>sameSource(t.file,doc.uri)&&t.sourceName&&contains(range(t),p));if(ref)return ref;return doc.tokens.find(t=>t.kind==='word'&&contains(range(t),p));}
  // Abstain on local names rather than jumping to an unrelated top-level function.
  local(doc,token){
    const symbol=doc.symbols.find(s=>contains(s.range,range(token).start));
    if(!symbol)return false;
    const names=new Set();
    const visit=n=>{if(!n||typeof n!=='object')return;
      if(n.patterns)patternNames(n.patterns).forEach(x=>names.add(x));
      if(n.kind==='bind')for(const name of n.names||[])names.add(name);
      if(n.kind==='local-function')names.add(n.name);
      if(n.kind==='borrow')names.add(n.reference);
      for(const v of Object.values(n))if(Array.isArray(v))v.forEach(visit);
    };
    for(const c of doc.program.definitions.get(symbol.name)||[])visit(c);
    return names.has(token.value)&&!doc.symbols.some(s=>s.selectionRange.start.line===token.line-1&&s.selectionRange.start.character===token.col-1);
  }
  type(doc,name){
    if(doc.program?.types.has(name))return doc.program.types.get(name);
    if(!this.builtinTypes.has(name)){
      try{this.builtinTypes.set(name,inferExpression(parseExpression(name,'<lsp>',this.standard.definitions.constructors),this.standard.definitions));}catch{this.builtinTypes.set(name,null);}
    }
    return this.builtinTypes.get(name);
  }
  typeHover(doc,p){
    const program=doc.program||this.standard,modules=program.modules;
    if(!doc.typeHoverTokens){
      doc.typeHoverTokens=[];
      try{
        const unit=modules?.root.files.find(u=>sameSource(u.file,doc.uri));
        const imports=new Map([...unit?.imports.values()||[]].map(imp=>[`${imp.token.line}:${imp.token.col}`,imp.module]));
        const rewritten=modules?modules.references.filter(t=>sameSource(t.file,doc.uri)):
          doc.program&&doc.tokens.some(t=>t.value==='std')?standardTokens(doc.text,doc.uri):[];
        doc.typeHoverTokens=typeHoverTokens(declarationGroups(doc.tokens),rewritten,imports,program.definitions);
      }catch{} // Grouping can fail while a declaration is being edited.
    }
    const token=doc.typeHoverTokens.find(t=>contains(range(t),p));if(!token)return null;
    const value=typeHoverDetails(program,token,({start,end})=>{
      const text=sameSource(start.file,doc.uri)?doc.text:modules?.sources.get(start.file);
      if(!text)return null;
      const prefix=start.visibility?start.visibility+' ':'';
      return prefix+text.slice(offset(text,range(start).start),offset(text,range(end).end));
    });
    return value?{contents:{kind:'markdown',value},range:range(token)}:null;
  }
  format(doc,options){
    if(!doc?.program)return [];
    const fingerprint=syntaxFingerprint(doc.program,doc.tokens);
    const overlays=new Map([...this.documents].map(([uri,open])=>[uri,open.text]));
    for(const reindent of [true,false]){
      const newText=formatSource(doc.text,doc.tokens,options,reindent);
      if(newText===doc.text)return [];
      try{
        const tokens=lex(newText,doc.uri);
        if(syntaxFingerprint(buildDocument(doc.uri,newText,overlays),tokens)!==fingerprint)continue;
      }catch{continue;} // Preserve layout-sensitive code if the edit changes its parse.
      const lines=doc.text.split(/\r?\n/);
      return [{range:{start:position(),end:position(lines.length,lines.at(-1).length+1)},newText}];
    }
    return [];
  }
  request(method,params){
    if(method==='textDocument/formatting')return this.format(this.documents.get(params?.textDocument?.uri),params?.options);
    const doc=this.documents.get(params?.textDocument?.uri);if(!doc)return ['textDocument/completion','textDocument/inlayHint','textDocument/codeLens'].includes(method)?[]:null;
    if(method==='textDocument/inlayHint')return doc.inlayHints.filter(h=>offsetCompare(params.range.start,h.position)<=0&&offsetCompare(h.position,params.range.end)<=0);
    if(method==='textDocument/codeLens')return doc.codeLenses;
    if(method==='textDocument/documentSymbol')return doc.symbols;
    if(method==='textDocument/completion'){
      const defs=doc.program?.definitions||this.standard.definitions;
      const imported=[];for(const unit of doc.program?.modules?.root.files||[])if(sameSource(unit.file,doc.uri))for(const [alias,imp] of unit.imports){if(moduleTypeSymbol(imp))imported.push(alias);for(const name of imp.module.exports.keys())imported.push(alias+'.'+name);}
      const standard=standardModuleNames().flatMap(module=>[module,...[...standardModule(module).exports.keys()].map(name=>module+'.'+name)]);
      const names=new Set([...imported,...standard,...builtinNames(),...defs.keys(),...defs.constructors.keys(),...defs.methods.keys(),...defs.effects.keys(),...keywords]);
      return [...names].filter(n=>!defs.effects.get(n)?.qualifiedName&&!n.startsWith('__tc_')&&!n.startsWith('@')&&!/^nyancoModule/i.test(n)).sort().map(label=>({label,kind:keywords.includes(label)?14:3,...(doc.program?.types.has(label)?{detail:doc.program.types.get(label)}:{})}));
    }
    if(method==='textDocument/hover'){
      for(const item of doc.occurrences.variables?.values()||[]){
        const {token}=item;
        const span=range(token);
        if(!contains(span,params.position))continue;
        const label=typeLabel(token,item.type,doc.program?.modules?.display||String);
        return {contents:{kind:'markdown',value:'```nyanco\n'+label+'\n```'},range:span};
      }
      const type=this.typeHover(doc,params.position);if(type)return type;
    }
    const token=this.token(doc,params.position);if(!token)return null;
    if(method==='textDocument/definition'){
      if(this.local(doc,token))return null;
      const defs=doc.program?.definitions,t=defs?.get(token.value)?.[0]?.token||defs?.constructors.get(token.value)?.token||defs?.methods.get(token.value)?.token||defs?.dataTypes.get(token.value)?.token;
      return t?{uri:t.file,range:range(t)}:null;
    }
    if(method==='textDocument/hover'){
      const key=`${token.line}:${token.col}`;
      doc.occurrences.resolve?.(key);
      const localType=doc.occurrences.localTypes?.get(key);
      if(!localType&&!doc.occurrences.has(key)&&this.local(doc,token))return null;
      const type=localType||this.type(doc,token.value);
      const declaration=doc.symbols.some(s=>s.name===token.value&&s.selectionRange.start.line===token.line-1&&s.selectionRange.start.character===token.col-1);
      const actual=doc.occurrences.get(key)||(declaration?type:null);
      const substitutions=doc.occurrences.substitutions?.get(key)||[];
      const mapping=substitutions.length?'\n\n型変数の対応\n\n```nyanco\n'+substitutions.map(s=>s.variable+' = '+(doc.program?.modules?.display(s.type)||s.type)).join('\n')+'\n```':'';
      const display=doc.program?.modules?.display||String;
      const block=t=>'```nyanco\n'+(token.sourceName||token.value)+' : '+display(t)+'\n```';
      return type?{contents:{kind:'markdown',value:'定義時の型\n\n'+block(type)+(actual?'\n\nこの項の型\n\n'+block(actual):'')+mapping},range:range(token)}:null;
    }
    return null;
  }
}

export function startServer(input=process.stdin,output=process.stdout,{exit=code=>process.exit(code)}={}){
  const service=new LanguageService();let buffer=Buffer.alloc(0),initialized=false,shutdown=false;
  const send=message=>{const body=Buffer.from(JSON.stringify(message));output.write(`Content-Length: ${body.length}\r\n\r\n`);output.write(body);};
  const reply=(id,result)=>send({jsonrpc:'2.0',id,result});
  const fail=(id,code,message)=>send({jsonrpc:'2.0',id,error:{code,message}});
  const published=new Map();
  const publishAll=()=>{
    const targets=new Map(),opened=new Map();
    for(const doc of service.documents.values()){
      const id=sourceID(doc.uri);
      if(!opened.has(id))opened.set(id,doc);
    }
    const add=(uri,diagnostics)=>{
      const id=sourceID(uri),doc=opened.get(id),target=doc?.uri||uri;
      if(!targets.has(id))targets.set(id,{uri:target,...(doc?{version:doc.version}:{}),diagnostics:[]});
      const list=targets.get(id).diagnostics;
      for(const diagnostic of diagnostics)if(!list.some(d=>d.message===diagnostic.message&&JSON.stringify(d.range)===JSON.stringify(diagnostic.range)))list.push(diagnostic);
    };
    for(const doc of service.documents.values()){add(doc.uri,doc.diagnostics);for(const [uri,diagnostics] of doc.externalDiagnostics)add(uri,diagnostics);}
    const next=new Set([...targets.values()].map(t=>t.uri));
    for(const uri of published.keys())if(!next.has(uri)){
      send({jsonrpc:'2.0',method:'textDocument/publishDiagnostics',params:{uri,diagnostics:[]}});
      published.delete(uri);
    }
    for(const params of targets.values()){
      const payload=JSON.stringify(params);
      if(published.get(params.uri)===payload)continue;
      published.set(params.uri,payload);
      send({jsonrpc:'2.0',method:'textDocument/publishDiagnostics',params});
    }
  };
  function dispatch(message){
    const {id,method,params={}}=message,request=id!==undefined;
    if(method==='exit'){exit(shutdown?0:1);return;}
    if(method==='initialize'&&!initialized){initialized=true;reply(id,{capabilities:{positionEncoding:'utf-16',textDocumentSync:{openClose:true,change:2},hoverProvider:true,completionProvider:{},definitionProvider:true,documentSymbolProvider:true,documentFormattingProvider:true,inlayHintProvider:true,codeLensProvider:{resolveProvider:false}},serverInfo:{name:'Nyanco Language Server',version:'0.85.0'}});return;}
    if(!initialized){if(request)fail(id,-32002,'Server not initialized');return;}
    if(shutdown){if(request)fail(id,-32600,'Server has shut down');return;}
    if(method==='shutdown'){shutdown=true;reply(id,null);return;}
    if(method==='initialized'||method==='$/cancelRequest'||method==='$/setTrace')return;
    try{
      if(method==='workspace/didChangeWatchedFiles'){service.filesChanged(params.changes);publishAll();return;}
      if(method==='textDocument/didOpen'){const d=params.textDocument;service.update(d.uri,d.text,d.version);publishAll();return;}
      if(method==='textDocument/didChange'){
        const d=params.textDocument,old=service.documents.get(d.uri);if(!old||d.version<=old.version)return;
        service.update(d.uri,applyChanges(old.text,params.contentChanges),d.version);publishAll();return;
      }
      if(method==='textDocument/didClose'){service.close(params.textDocument.uri);publishAll();return;}
      if(['textDocument/hover','textDocument/completion','textDocument/definition','textDocument/documentSymbol','textDocument/inlayHint','textDocument/codeLens','textDocument/formatting'].includes(method)){reply(id,service.request(method,params));return;}
      if(request)fail(id,-32601,`Method not found: ${method}`);
    }catch(error){if(request)fail(id,-32603,error.message);else send({jsonrpc:'2.0',method:'window/logMessage',params:{type:1,message:error.message}});}
  }
  input.on('data',chunk=>{
    buffer=Buffer.concat([buffer,chunk]);
    while(true){
      const end=buffer.indexOf('\r\n\r\n');if(end<0){if(buffer.length>8192){input.pause();exit(1);}return;}
      const length=/^Content-Length:\s*(\d+)\s*$/im.exec(buffer.subarray(0,end).toString('ascii'));
      if(!length||Number(length[1])>32*1024*1024){input.pause();exit(1);return;}
      const count=Number(length[1]);if(buffer.length<end+4+count)return;
      const body=buffer.subarray(end+4,end+4+count);buffer=buffer.subarray(end+4+count);
      let message;try{message=JSON.parse(body.toString('utf8'));}catch{fail(null,-32700,'Parse error');continue;}
      if(!message||Array.isArray(message)||message.jsonrpc!=='2.0'||typeof message.method!=='string'){fail(message?.id??null,-32600,'Invalid Request');continue;}
      dispatch(message);
    }
  });
  input.on('end',()=>exit(shutdown?0:1));
  return service;
}
