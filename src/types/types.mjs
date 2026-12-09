import {ownerIdentity,loanRegion,referencedRegions,containsRegion} from './borrow-safety.mjs';
import {collectionItems} from '../runtime/collections.mjs';
import {dictEntries} from '../runtime/hash-map.mjs';
import {classParameters,instanceHeads,relationKey,superConstraints,lookupInstance,builtinConversion} from './class-relations.mjs';
import {resolveInheritance} from './class-inheritance.mjs';
import {withStandardFunctions} from '../runtime/builtin-functions.mjs';
import {combinationNames} from '../runtime/combinatorics.mjs';
import {transforms,streamTransforms,countTransform,predicateTransform,callbackTransform} from '../runtime/iteration.mjs';
import {withOption,isStandardOption} from '../runtime/builtin-option.mjs';
import {ioEffects,effectFamilies} from '../runtime/builtin-effects.mjs';
import {classConstraint,splitConstraints} from './class-syntax.mjs';
import {lowerName,instanceKey} from './type-names.mjs';
import {operatorFallback,operatorSpecs,builtinInstance,collectionQueryType,collectionOperationTarget,installOperatorClasses} from './operator-classes.mjs';
// Hindley–Milner-style value and stack-row inference. No program code is run.
import { typeSyntax, patternNames } from './type-syntax.mjs';
export class StaticTypeError extends Error {
  constructor(message, token) {
    token=token?.derivedFrom||token;
    super(`${token ? `${token.file}:${token.line}:${token.col}: ` : ''}Type error: ${message}`);
    this.name = 'StaticTypeError';
    this.token = token;
  }
}
class UnavailableType extends StaticTypeError {}
class StackShapeError extends StaticTypeError {
  constructor(message,token,{kind,related=[]}={}) {
    super(message,token);
    this.kind=kind;
    this.related=related;
  }
}

const quotationSources=new WeakMap();
const valueCount=count=>`${count} ${count===1?'value':'values'}`;
function stackText(type) {
  if(prune(type).tag==='empty')return 'empty';
  // Render on a copy without defaulting types in the inference graph.
  const copy=instantiate({type,vars:free(type)},false,null,false);
  try{return formatType(copy,{showConstraints:false,defaultNumbers:false,showDefaultIntegers:true});}
  catch(error){
    if(!(error instanceof StaticTypeError))throw error;
    return 'unresolved';
  }
}
const sourceName=token=>token?.sourceName||token?.derivedFrom?.value||token?.value;
const noKnownStackValues=t=>t.tag==='empty'||t.tag==='rigid'&&t.sort==='row';

function requireStackDepth(current,count,token,expected=null) {
  const tail=stackTail(current);
  if(tail.tag!=='empty'&&tail.tag!=='rigid')return;
  const available=stackItems(current).length;
  if(available>=count)return;
  const name=sourceName(token),operation=name?`\`${name}\` needs`:'This operation needs';
  const types=expected?` Required input [${stackText(expected)}].`:'';
  const supplied=tail.tag==='rigid'
    ?`only ${available} above the stack row that must be preserved`
    :`${available}`;
  throw new StackShapeError(`Stack underflow: ${operation} ${valueCount(count)}, but the stack has ${supplied} [${stackText(current)}].${types}`,token,{kind:'input'});
}

function resultToken(nodes,fallback) {
  const node=nodes.findLast(n=>n.kind!=='capture');
  if(!node)return fallback;
  if(node.kind==='scope')return resultToken(node.body,node);
  if(node.kind==='application')return resultToken(node.body.slice(0,1),node);
  return node;
}
let nextId = 0;
let activeClasses=new Map();
let activeDataTypes=new Map();
let activeModuleEffects=new Map();
const handlerOperation=(record,name)=>activeModuleEffects.get(record.moduleID)?.get(name)||name;
const revealingBorrowAliases=new WeakSet();
function aliasRepresentation(type,dataTypes=activeDataTypes){
 type=prune(type);const declaration=type.tag==='adt'&&dataTypes.get(type.name);
 if(!declaration?.aliasSyntax)return type;const representation=syntaxType(declaration.aliasSyntax,new Map(declaration.parameters.map((p,i)=>[p,type.args[i]])));if(type.borrowCaptures&&!revealingBorrowAliases.has(type)){revealingBorrowAliases.add(type);try{for(const captured of type.borrowCaptures)if(prune(captured).tag===representation.tag)unify(representation,captured);}finally{revealingBorrowAliases.delete(type);}}
 return type.borrowCaptures?{...representation,borrowCaptures:type.borrowCaptures}:representation;
}
function visibleAlias(type,token){
 type=prune(type);const declaration=type.tag==='adt'&&activeDataTypes.get(type.name);
 if(declaration?.aliasSyntax&&(declaration.transparent||token?.moduleID&&token.moduleID===declaration.moduleID||token?.file===declaration.token.file))return visibleAlias(aliasRepresentation(type),token);
 return type;
}

let activeEffects=new Map();
let activeFamilies=new Map();
let activeProtected=new Set();
let checkingUniversalHandler=false;
function requireConstraint(name,args,token) {
  const c=activeClasses.get(name);if(!c)throw new StaticTypeError(`Unknown class: ${name}`,token);
  if(classParameters(c).length>1){if(args.length===classParameters(c).length&&c.associated?.length)args=[...args,...c.associated.map(()=>variable())];return requireRelation(c,args,token);}
  if(name==='streem'){
    if(args.length<1 || args.length>3 || args.length===3&&sortOf(prune(args[2]))!=='effect-row')throw new StaticTypeError('Invalid streem constraint arity',token);
    const traversal=args[2];
    const latent=traversal?effects([],[{row:traversal}]):variable('effect-row');
    requireIterable(args[0],args[1]||variable(),token,latent,traversal?[traversal]:[]);
    return latent;
  }
  if(c.associated?.length){
    if(args.length===1)args=[...args,...c.associated.map(()=>variable())];
    if(args.length!==1+c.associated.length)throw new StaticTypeError(`Invalid class constraint arity: ${name}`,token);
    return requireAssociated(c,args[0],args.slice(1),token);
  }
  if(args.length!==1)throw new StaticTypeError(`Invalid class constraint arity: ${name}`,token);
  return requireClass(name,args[0],token);
}
function applyContext(context,parameters,token,traversals=null){
  for(const [name,...params] of context){
    const evidence=requireConstraint(name,params.map(p=>typeof p==='string'?(parameters.get(p)||atom(p)):syntaxType(p,parameters)),token);
    if(traversals&&name==='streem')traversals.push({row:evidence});
  }
}
function argumentVariables(args){const out=new Set(),seen=new Set();function visit(t){t=prune(t);if(seen.has(t))return;seen.add(t);if(t.tag==='var'||t.tag==='rigid')out.add(t);else children(t).forEach(visit);}args.forEach(visit);return [...out];}
function sameType(a,b){a=prune(a);b=prune(b);if(a===b)return true;if(['var','rigid'].includes(a.tag)||['var','rigid'].includes(b.tag)||a.tag!==b.tag||a.name!==b.name)return false;const aa=children(a),bb=children(b);return aa.length===bb.length&&aa.every((t,i)=>sameType(t,bb[i]));}
function inheritedConstraints(c,args,seen=new Set()){
 const identity=t=>{t=prune(t);return t.id??[t.tag,t.name,...children(t).map(identity)].join(':');};const key=c.name+':'+args.map(identity).join(',');if(seen.has(key))return [];seen.add(key);
 const bindings=new Map(classParameters(c).map((p,i)=>[p,args[i]]));for(const [i,a] of (c.associated||[]).entries())bindings.set(a.param,args[classParameters(c).length+i]);
 return [{name:c.name,args},...superConstraints(c).flatMap(sc=>{const pc=activeClasses.get(sc.name),values=sc.args.map(t=>t.tag==='param'&&bindings.has(t.name)?bindings.get(t.name):syntaxType(t,bindings));if(sc.name==='streem'&&c.associated?.some(a=>a.name==='item'))values.push(bindings.get(c.associated.find(a=>a.name==='item').param));else for(const a of pc.associated||[])values.push(bindings.get(a.param));return inheritedConstraints(pc,values,seen);})];
}
// Rigid anchors carry declared evidence; mutable anchors carry deferred obligations.
function constraintFacts(v,wanted){
 const facts=[...[...v.classes||[]].flatMap(n=>inheritedConstraints(activeClasses.get(n),[v])),...[...v.associated||[]].flatMap(([n,ts])=>inheritedConstraints(activeClasses.get(n),[v,...ts]))];
 for(const r of v.relations||[])if(v.tag==='rigid'||r.name!==wanted)facts.push(...inheritedConstraints(activeClasses.get(r.name),r.args));
 return facts;
}
function hasRelationEvidence(c,args){
 return argumentVariables(args).some(v=>constraintFacts(v,c.name).some(r=>r.name===c.name&&r.args.length===args.length&&r.args.every((t,i)=>sameType(t,args[i]))));
}
function requireSuperclasses(c,args,token,items=[]){
 const bindings=new Map(classParameters(c).map((p,i)=>[p,args[i]]));for(const [i,a] of (c.associated||[]).entries())bindings.set(a.param,items[i]);
 for(const sc of superConstraints(c)){
  const pc=activeClasses.get(sc.name),values=sc.args.map(t=>t.tag==='param'&&bindings.has(t.name)?bindings.get(t.name):syntaxType(t,bindings));
  if(sc.name==='streem'&&c.associated?.some(a=>a.name==='item'))values.push(items[c.associated.findIndex(a=>a.name==='item')]);
  else for(const a of pc.associated||[])values.push(items[c.associated.findIndex(x=>x.name===a.name)]);
  requireConstraint(sc.name,values,token);
 }
}
// A multi-parameter class is a relation, not an associated-type dependency.
function requireRelation(c,args,token){
 if(args.length!==classParameters(c).length+(c.associated?.length||0))throw new StaticTypeError('Invalid class constraint arity: '+c.name,token);
 args=args.map(t=>visibleAlias(t,token));if(hasRelationEvidence(c,args))return;
 const n=classParameters(c).length,heads=args.slice(0,n),instance=lookupInstance(c,heads);
 if(instance||heads.every(t=>!['var','rigid'].includes(t.tag))){
  if(!instance){if(c.intoClass&&builtinConversion(heads))return;throw new StaticTypeError('No instance: '+c.name+' '+args.map(formatType).join(' '),token);}
  const params=new Map();instanceHeads(instance).forEach((h,i)=>unify(args[i],syntaxType(h,params),token));for(const [i,a] of (c.associated||[]).entries())unify(args[n+i],syntaxType(instance.associated.get(a.name),params),token);applyContext(instance.context,params,token);requireSuperclasses(c,heads,token,args.slice(n));return;
 }
 const vars=argumentVariables(args).filter(v=>v.tag==='var');
 if(!vars.length)throw new StaticTypeError('Missing constraint: '+c.name+' '+args.map(formatType).join(' '),token);
 for(const v of vars){v.relations??=[];if(!v.relations.some(r=>r.name===c.name&&r.args.every((t,i)=>sameType(t,args[i]))))v.relations.push({name:c.name,args});}
}
function requireAssociated(c,container,items,token) {
  container=visibleAlias(container,token);if(container.numericLiterals){unify(container,INT,token);container=prune(container);}
  if(container.tag==='var'||container.tag==='rigid') {
    if(container.sort!=='value')throw new StaticTypeError('Class constraint requires a value type',token);
    for(const fact of constraintFacts(container,c.name))if(fact.name===c.name&&sameType(fact.args[0],container)){items.forEach((t,i)=>unify(t,fact.args[i+1],token));return;}
    const existing=container.associated?.get(c.name);
    if(existing){existing.forEach((t,i)=>unify(t,items[i],token));return;}
    if(container.tag==='rigid')throw new StaticTypeError(`Missing constraint: ${c.name} ${formatType(container)}`,token);
    container.associated??=new Map();container.associated.set(c.name,items);return;
  }
  if(c.indexClass&&container.tag==='adt'&&container.name==='dict'){requireClass('hash',container.args[0],token);unify(items[0],container.args[0],token);unify(items[1],container.args[1],token);return;}
  if(c.indexClass&&(container.tag==='list'||container.tag==='atom'&&container.name==='string')){
    unify(items[0],INT,token);unify(items[1],container.tag==='list'?container.item:BYTE,token);return;
  }
  const membership=c.collectionQuery&&collectionQueryType(container,c.name);
  if(membership){
    const item=membership==='string'?CHAR:membership==='range'?INT:membership==='vector'?container.item:container.args[0];
    unify(items[0],item,token);
    if(membership==='dict'||membership==='set')requireClass('hash',item,token);
    if(!['dict','string','range'].includes(membership))requireClass('eq',item,token);
    return;
  }
  if(c.collectionOperation&&collectionOperationTarget(container,c.name)){
    const item=container.tag==='list'?container.item:container.args[0];
    unify(items[0],item,token);
    if(container.name==='set'){requireClass('hash',item,token);requireClass('eq',item,token);}
    if(container.name==='heap'&&c.name!=='peek')requireClass('ord',item,token);
    return;
  }
  const instance=c.instances.get(instanceKey(container));
  if(!instance)throw new StaticTypeError(`No instance: ${c.name} ${formatType(container)}`,token);
  const parameters=new Map();unify(container,syntaxType(instance.head,parameters),token);
  c.associated.forEach((a,i)=>unify(items[i],syntaxType(instance.associated.get(a.name),parameters),token));
  applyContext(instance.context,parameters,token);
  requireSuperclasses(c,[container],token,items);
}
function requireClass(name,type,token) {
  if(name==='streem')return requireIterable(type,variable(),token);
  type=visibleAlias(type,token);
  const c=activeClasses.get(name);
  if(!c)throw new StaticTypeError(`Unknown class: ${name}`,token);
  if(c.associated?.length)return requireAssociated(c,type,c.associated.map(()=>variable()),token);
    if(type.tag==='var') {
    if(type.sort!=='value'&&!((c.hashClass||['eq','ord'].includes(c.name))&&['record-row','tuple-row'].includes(type.sort)))throw new StaticTypeError('Class constraint requires a value type',token);
    type.classes ??= new Set();if(hasRelationEvidence(c,[type]))return;for(const n of type.classes)if(inheritedConstraints(c,[type]).some(f=>f.name===n&&f.args.length===1&&sameType(f.args[0],type)))type.classes.delete(n);type.classes.add(name);return;
  }
  if(type.tag==='rigid') {
    if(!hasRelationEvidence(c,[type])){if(c.conversion){requireSuperclasses(c,[type],token);return;}throw new StaticTypeError(`Missing constraint: ${name} ${formatType(type)}`,token);}
    return;
  }
  requireSuperclasses(c,[type],token);
  const key=instanceKey(type),inst=c.instances.get(key);
  if(inst) { const parameters=new Map();unify(type,syntaxType(inst.head,parameters),token);applyContext(inst.context,parameters,token);return; }
  if(c.hashClass||['eq','ord'].includes(c.name)){
    if(type.tag==='list')requireClass(c.name,type.item,token);
    else if(['tuple','tuple-tail'].includes(type.tag)){for(const item of type.items)requireClass(c.name,item,token);requireClass(c.name,type.tail||TEND,token);}
    else if(['record','record-row'].includes(type.tag)){const {fields,tail}=flattenRecord(type.tag==='record'?type.row:type);for(const item of fields.values())requireClass(c.name,item,token);requireClass(c.name,tail,token);}
    else if(type.tag==='adt'&&['option','result','dict','set'].includes(type.name))for(const item of type.args)requireClass(c.name,item,token);
  }
  if(c.conversion)return;
  if(!builtinInstance(c,type))throw new StaticTypeError(`No instance: ${name} ${formatType(type)}`,token);
}

function requireIterable(container,item,token,latent=null,bounds=[]) {
  container=visibleAlias(container,token);if(container.numericLiterals){unify(container,INT,token);container=prune(container);}
 if(latent){
  if(container.tag==='var'||container.tag==='rigid'){
   if(container.tag==='rigid'&&bounds.length)checkTraversalEffects(container.eachEffects||{...variable('effect-row'),tag:'rigid'},latent,bounds,token);
   else{
    if(bounds.length)container.eachEffectBounds=[...new Set([...container.eachEffectBounds||[],...bounds])];
    if(container.eachEffects)mergeEffects(latent,container.eachEffects,token);else container.eachEffects=latent;
   }
  }
 }
 const finish=actual=>{if(latent)checkTraversalEffects(actual,latent,bounds,token);};
 if(container.tag==='stream'){unify(container.item,item,token);return finish(container.effects);}
  if(['var','rigid'].includes(container.tag))for(const fact of constraintFacts(container,'streem'))if(fact.name==='streem'&&sameType(fact.args[0],container)&&fact.args[1]){unify(item,fact.args[1],token);return;}
  if(container.tag==='var') {if(container.eachItem)unify(container.eachItem,item,token);else container.eachItem=item;return;}
  if(container.tag==='rigid') {if(!container.eachItem)throw new StaticTypeError('Missing streem constraint',token);unify(container.eachItem,item,token);return;}
 if(container.tag==='list'){unify(container.item,item,token);return finish(effects());}
 if(container.tag==='adt'&&['deque','heap','set'].includes(container.name)){unify(container.args[0],item,token);return finish(effects());}
 if(container.tag==='adt'&&container.name==='dict'){unify(item,tuple(container.args),token);return finish(effects());}
 if(container.tag==='atom' && container.name==='range'){unify(item,INT,token);return finish(effects());}
  const instance=activeClasses.get('streem')?.instances.get(instanceKey(container));
  if(!instance)throw new StaticTypeError(`No instance: streem ${formatType(container)}`,token);
  const parameters=new Map();unify(container,syntaxType(instance.head,parameters),token);
  unify(item,syntaxType(instance.item,parameters),token);
 const traversals=latent?[]:null;
 applyContext(instance.context,parameters,token,traversals);
 if(traversals)finish(effects([],traversals));
}
function checkTraversalEffects(actual,latent,bounds,token){
 if(!bounds.length)return mergeEffects(latent,actual,token);
 if(pendingTraversalRows?.length){
  const used=effectView(actual);
  if(pendingTraversalRows.some(({tail})=>used.tails.has(prune(tail)))){
   (deferredTraversals??=[]).push({actual,latent,bounds,token});
   return;
  }
 }
 for(const bound of bounds)checkEffectsAllowed(actual,bound,token,true);
 // The annotation supplies the outward row, while the actual traversal
 // supplies borrow and handler evidence for the operations it performs.
 const row=prune(latent),observed=prune(actual);
 if(row.tag==='effects'&&row!==observed&&(observed.tag!=='effects'||observed.entries.length||observed.dependencies.length||observed.accesses?.size))
   row.dependencies.push({row:actual,safetyOnly:true});
}
function requireHandlers(handlers,answer,token,residual=null) {
  handlers=prune(handlers);
  if(isBottom(answer) && prune(answer).flexible)prune(answer).link=row();
  if(residual)handlers.handlerResidual=residual;
  residual ??= handlers.handlerResidual;
  if(handlers.tag==='var'){if(handlers.handlerAnswer)unify(handlers.handlerAnswer,answer,token);else handlers.handlerAnswer=answer;return;}
  if(handlers.tag==='rigid'){if(!handlers.handlerAnswer)throw new StaticTypeError('Missing handles constraint',token);unify(handlers.handlerAnswer,answer,token);return;}
  if(handlers.tag==='record'&&[...flattenRecord(handlers.row).fields.keys()].some(name=>handlerOperation(handlers,name)==='borrowMut'))throw new StaticTypeError('Borrow effects cannot be handled',token);
  if(handlers.tag!=='record')throw new StaticTypeError('handle requires a handler record',token);
  const fields=flattenRecord(handlers.row);if(prune(fields.tail).tag!=='record-empty')throw new StaticTypeError('Handler record must have known fields',token);
  const expected=new Map(),groupParameters=new Map();
  const bodyEffects=residual?.dependencies?.[0]?.row;
  const bodyEntries=bodyEffects?effectView(bodyEffects).entries:[];
  for(const [field,type] of fields.fields){
    const name=handlerOperation(handlers,field);
    const op=activeEffects.get(name);if(!op)throw new StaticTypeError(`Unknown effect: ${name}`,token);
    let parameters=new Map((op.rowParameters||[]).map(p=>[p,row()]));
    if(op.grouped){
      if(!groupParameters.has(op.group)){
        const shared=new Map();for(const member of activeFamilies.get(op.group).operations)syntaxType(member.syntax,shared);
        groupParameters.set(op.group,shared);
      }
      parameters=groupParameters.get(op.group);
      for(const entry of bodyEntries.filter(e=>e.name===op.group && (e.target?e.target===residual?.dependencies?.[0]?.label:!e.skip)))op.parameters.forEach((p,i)=>unify(parameters.get(p),entry.args[i],token));
    }
    const signature=syntaxType(op.syntax,parameters),s=row();
    if(op.rowParameters?.length)for(const entry of bodyEntries.filter(e=>(e.operation||e.name)===(op.group||name)&&(e.target?e.target===residual?.dependencies?.[0]?.label:!e.skip)))op.parameters.forEach((p,i)=>unify(parameters.get(p),entry.args[i],token));
    const continuation={tag:'continuation',effects:residual||variable('effect-row'),input:op.syntax.never?BOTTOM:syntaxStack(op.syntax.output,parameters,s),output:concatRows(s,answer)};
    const handler=quote(push(syntaxStack(op.syntax.input,parameters,EMPTY),continuation),answer);
    if(op.parameters?.length && !op.grouped && !op.rowParameters?.length) {
      const skolems=new Map(op.parameters.map(name=>{const v=parameters.get(name);return [v,{tag:'rigid',sort:sortOf(prune(v)),id:nextId++,...(v.lacks?{lacks:new Set(v.lacks)}:{})}];}));
      const captured=(prune(type).captures||[]),protectedVars=new Set([...activeProtected,...free(answer),...captured.flatMap(t=>[...free(t)])]);
      const candidate=instantiate({type,vars:new Set([...free(type)].filter(v=>!protectedVars.has(v)))}),universal=clone(handler,skolems);
      checkNeverPromises(candidate,universal,token);const previousCheck=checkingUniversalHandler;checkingUniversalHandler=true;try{unify(candidate,universal,token);}finally{checkingUniversalHandler=previousCheck;}
      const rigidSet=new Set(skolems.values());
      const escapes=(t,seen=new Set())=>{t=prune(t);if(rigidSet.has(t))return true;if(seen.has(t))return false;seen.add(t);return children(t).some(x=>escapes(x,seen));};
      if(escapes(answer)||[...activeProtected,...captured].some(v=>escapes(v)))throw new StaticTypeError('Polymorphic effect parameter escapes its handler',token);
    }
    checkNeverPromises(type,handler,token);unify(type,handler,token);prune(type).handledArgs=(op.parameters||[]).map(n=>parameters.get(n));handler.handlerField=field;expected.set(name,handler);
  }
  return expected;
}
function eachEffect(instance) {
  // A callback may replace carried values without changing their types. Native
  // lowering must not mistake that shared type row for untouched values.
  const s=row();s.keepNativePrefix=true;
  const parameters=new Map(),container=instance?syntaxType(instance.head,parameters):variable(),item=instance?syntaxType(instance.item,parameters):variable();
  const latent=variable('effect-row');requireIterable(container,item,instance?.token,latent);
  const callback=quote(push(s,item),s),combined=effects([],[{row:callback.effects},{row:latent}]);
  const type=quote(stack(s,container,callback),s,instance?combined:effects([],[{row:combined,exclude:['cancel','break'],loop:true,breakOutput:s}]));
  if(instance){
    callback.effects.explicitEffect=true;
    for(const tail of effectView(latent).tails)tail.explicitEffect=true;
    type.effectBound=combined;
  }
  return generalize(type);
}

const variable = (sort = 'value') => ({ tag: 'var', sort, id: nextId++ });
const row = () => variable('row');
const atom = name => ({ tag: 'atom', name });
const INT = atom('int'), FLOAT=atom('float'), BYTE=atom('byte'), CHAR=atom('char'), BOOL = atom('bool'), STRING = atom('string');
const EMPTY = { tag: 'empty' };
const BOTTOM = Object.freeze({tag:'bottom'});
const isBottom=t=>prune(t).tag==='bottom';
const REMPTY={tag:'record-empty'};
function lacks(t,labels,token) {
  labels=[...labels];t=prune(t);
  if(t.tag==='record-row') {
    for(const k of labels)if(t.fields.has(k))throw new StaticTypeError(`Duplicate record row field: ${k}`,token);
    return lacks(t.tail,labels,token);
  }
  if(t.tag==='var'){t.lacks ??= new Set();for(const k of labels)t.lacks.add(k);}
  if(t.tag==='rigid')for(const k of labels)if(!t.lacks?.has(k))throw new StaticTypeError(`Record row may contain field: ${k}`,token);
}
function recordRow(fields,tail=REMPTY) {
  fields=new Map(fields);lacks(tail,fields.keys());return {tag:'record-row',fields,tail};
}
const record=(fields,tail=REMPTY)=>({tag:'record',row:recordRow(fields,tail)});
function flattenRecord(t) {
  const fields=new Map();t=prune(t);
  while(t.tag==='record-row') {
    for(const [k,v] of t.fields){if(fields.has(k))unify(fields.get(k),v);else fields.set(k,v);}
    t=prune(t.tail);
  }
  return {fields,tail:t};
}
function unifyRecords(a,b,token) {
  const x=flattenRecord(a),y=flattenRecord(b);
  for(const [k,v] of x.fields)if(y.fields.has(k))unify(v,y.fields.get(k),token);
  const left=new Map([...x.fields].filter(([k])=>!y.fields.has(k)));
  const right=new Map([...y.fields].filter(([k])=>!x.fields.has(k)));
  if(!left.size && !right.size)return unify(x.tail,y.tail,token);
  if(x.tail===y.tail || left.size && y.tail.tag==='record-empty' || right.size && x.tail.tag==='record-empty')
    throw new StaticTypeError(`Record fields do not match: ${[...left.keys(),...right.keys()].join(', ')}`,token);
  if(!left.size)return unify(x.tail,recordRow(right,y.tail),token);
  if(!right.size)return unify(y.tail,recordRow(left,x.tail),token);
  const tail=variable('record-row');
  unify(x.tail,recordRow(right,tail),token);unify(y.tail,recordRow(left,tail),token);
}
const TEND={tag:'tuple-end'};
const tuple=(items,tail=TEND)=>({tag:'tuple',items,tail});
const tupleTail=(items,tail=TEND)=>({tag:'tuple-tail',items,tail});
function unifyTuples(a,b,token) {
  const aa=a.items||[],bb=b.items||[],at=a.tail||TEND,bt=b.tail||TEND;
  for(let i=0;i<Math.min(aa.length,bb.length);i++)unify(aa[i],bb[i],token);
  if(aa.length===bb.length)return unify(at,bt,token);
  const longer=aa.length>bb.length,tail=longer?bt:at;
  if(prune(tail).tag==='tuple-end')throw new StaticTypeError('Tuple index out of bounds or arity mismatch',token);
  return unify(tail,tupleTail((longer?aa:bb).slice(Math.min(aa.length,bb.length)),longer?at:bt),token);
}
const list = item => ({ tag: 'list', item });
const adt = (name,args) => ({tag:'adt',name,args});
function stackTail(t){t=prune(t);while(t.tag==='push')t=prune(t.rest);return t;}
const quote = (input, output, effects=variable('effect-row')) => ({ tag: 'quote', input, output, effects,...(isBottom(output)&&!isBottom(input)?{bottomBase:stackTail(input)}:{}) });
const push = (rest, item) => ({ tag: 'push', rest, item });
const stack = (rest, ...items) => items.reduce(push, rest);
const concatRows=(base,suffix)=>({tag:'concat-row',base,suffix});
const prune = t => {
  if(['var','bottom'].includes(t.tag) && t.link)return t.link=prune(t.link);
  if(t.tag==='concat-row') {
    const base=prune(t.base),suffix=prune(t.suffix);
    if(suffix.tag==='bottom'||base.tag==='bottom')return BOTTOM;
    if(base.tag==='empty')return suffix;
    if(suffix.tag==='empty')return base;
    if(suffix.tag==='push')return push(concatRows(base,suffix.rest),suffix.item);
  }
  return t;
};
const children = t => t.tag==='concat-row' ? [t.base,t.suffix] : ['tuple','tuple-tail'].includes(t.tag) ? [...t.items,t.tail] : t.tag==='record' ? [t.row] : t.tag==='record-row' ? [...t.fields.values(),t.tail] : t.tag === 'adt' ? t.args : ['list','stream'].includes(t.tag) ? [t.item] : ['quote','continuation'].includes(t.tag) ? [t.input,t.output] : t.tag === 'push' ? [t.rest,t.item] : [];
const sortOf = t => t.tag === 'var' || t.tag === 'rigid' ? t.sort : ['tuple-tail','tuple-end'].includes(t.tag) ? 'tuple-row' : ['empty','push','bottom','concat-row'].includes(t.tag) ? 'row' : ['record-row','record-empty'].includes(t.tag) ? 'record-row' : t.tag==='effects'?'effect-row':'value';
const effects = (entries=[], dependencies=[]) => ({tag:'effects',entries,dependencies});
function effectView(t, excluded=[], seen=new Map(), result={entries:[],tails:new Set()}) {
  t=prune(t);
  result.accesses??=new Set();for(const owner of t.accesses||[])result.accesses.add(owner);
  const key=JSON.stringify(excluded);
  if(seen.get(t)?.has(key))return result;
  if(!seen.has(t))seen.set(t,new Set());seen.get(t).add(key);
  if(t.tag==='var'||t.tag==='rigid'){result.tails.add(t);return result;}
  for(const e of t.entries||[]) {
    const family=activeFamilies.get(e.name);let entry={...e},hidden=false;
    for(const handler of excluded){
      const matches=entry.operation?handler.names.includes(entry.operation):handler.names.includes(entry.name)||family?.grouped&&family.operations.every(op=>handler.names.includes(op.name));
      if(!matches)continue;
      if(entry.target){if(entry.target===handler.label){hidden=true;break;}}
      else if(entry.skip)entry.skip--;else {hidden=true;break;}
    }
    if(hidden)continue;
    if(family?.grouped){const prior=result.entries.find(x=>x.name===entry.name && x.target===entry.target && (x.skip||0)===(entry.skip||0));if(prior)entry.args.forEach((a,i)=>unify(a,prior.args[i]));}
    result.entries.push(entry);
  }
  for(const d of t.dependencies||[]) {
    if(d.borrowType){for(const region of referencedRegions(d.borrowType,prune).values())effectView(effects([{name:'borrowMut',args:[region]}]),excluded,seen,result);continue;}
    if(d.safetyOnly){const safety=effectView(d.row,[],new Map(seen));for(const owner of safety.accesses||[])result.accesses.add(owner);effectView(effects(safety.entries.filter(e=>e.name==='borrowMut'||e.loans?.length||e.suspendedLoans?.length)),excluded,seen,result);continue;}
    // Keep conversion effects dependent on the literal type until specialization.
    if(d.literalType){const type=prune(d.literalType);if(type.tag!=='var'&&!(type.tag==='atom'&&['int','float','byte'].includes(type.name))){effectView(effects([{name:'exn',args:[]}]),excluded,seen,result);}continue;}
    const h=d.handlers?prune(d.handlers):null,fields=h?.tag==='record'?new Map([...flattenRecord(h.row).fields].map(([name,q])=>[handlerOperation(h,name),q])):null;
    if(d.handlerEffects){
      if(fields)for(const [name,q] of fields){
        const handler=prune(q);if(!handler.effects)continue;
        const used=d.body?effectView(d.body):{entries:[],tails:new Set()},calls=used.entries.filter(e=>((e.operation||e.name)===name || !e.operation&&activeEffects.get(name)?.group===e.name) && (e.target?e.target===d.label:!e.skip));
        const handlerView=effectView(handler.effects,[],new Map(seen)),accesses=handlerView.accesses||new Set();
        if(calls.some(call=>(call.suspendedLoans||[]).some(region=>handlerView.entries.some(e=>e.name==='borrowMut'&&prune(e.args[0])===prune(region)))))throw new StaticTypeError('Effect handler accesses a parent reference during reborrow',calls.find(call=>call.suspendedLoans?.length)?.token);
        if(calls.some(call=>(call.loans||[]).some(owner=>accesses.has(owner))))throw new StaticTypeError('Effect handler accesses a variable while it is exclusively borrowed',calls.find(call=>call.loans?.length)?.token);
        if(!handler.handledArgs?.length || !calls.length || used.tails.size)effectView(handler.effects,excluded,seen,result);
        else for(const call of calls){if(activeEffects.get(name)?.grouped)handler.handledArgs.forEach((t,i)=>unify(t,call.args[i]));const replacements=new Map(handler.handledArgs.map((t,i)=>[prune(t),call.args[i]]));effectView(clone(handler.effects,replacements),excluded,seen,result);}
      }
      continue;
    }
    if(d.breakOutput)for(const entry of effectView(d.row).entries.filter(e=>e.name==='break'&&(e.target?e.target===d.label:!e.skip)))unify(d.breakOutput,entry.args[0]);
    if(d.yieldItem)for(const entry of effectView(d.row).entries.filter(e=>(e.operation||e.name)==='yield' && (e.target?e.target===d.label:!e.skip)))unify(d.yieldItem,entry.args[0]);
    if(d.blockLabel){
      const inner=effectView(d.row,[],new Map(seen));
      for(const owner of inner.accesses)result.accesses.add(owner);
      const entries=inner.entries.map(e=>{if(e.target!==d.blockLabel)return e;const {target,...plain}=e;return plain;});
      effectView(effects(entries),excluded,seen,result);for(const tail of inner.tails)result.tails.add(tail);
    } else if(d.excludeLoan){
      const inner=effectView(d.row,[],new Map(seen));
      if(d.loanOwner&&inner.accesses?.has(d.loanOwner))throw new StaticTypeError('A callback accesses an exclusively borrowed variable',d.token);
      for(const owner of inner.accesses||[])if(!d.loanOwner||owner!==d.loanOwner)result.accesses.add(owner);
      effectView(effects(inner.entries.filter(e=>!(e.name==='borrowMut'&&prune(e.args[0])===prune(d.excludeLoan))).map(e=>({...e,...(d.loanOwner?{loans:[...e.loans||[],d.loanOwner]}:{}),...(d.suspendedLoan?{suspendedLoans:[...e.suspendedLoans||[],d.suspendedLoan]}:{}),token:d.token}))),excluded,seen,result);for(const tail of inner.tails)result.tails.add(tail);
    } else if(d.mask){
      const inner=effectView(d.row,[],new Map(seen));
      for(const owner of inner.accesses)result.accesses.add(owner);
      const entries=inner.entries.map(e=>{const matches=(e.operation||e.name)===d.mask || !e.operation&&activeEffects.get(d.mask)?.group===e.name;return matches&&!e.target?{...e,...(d.target?{target:d.target}:{skip:(e.skip||0)+1})}:e;});
      effectView(effects(entries),excluded,seen,result);for(const tail of inner.tails)result.tails.add(tail);
    } else {
      const names=[...d.exclude||[],...fields?.keys()||[]],start=result.entries.length;
      effectView(d.row,names.length?[{names,label:d.label},...excluded]:excluded,seen,result);
      if(d.sourceToken)for(let i=start;i<result.entries.length;i++)result.entries[i].sourceToken=d.sourceToken;
    }
  }
  return result;
}
function mentionsLabel(type,label,seen=new Set()) {
  type=prune(type);if(seen.has(type))return false;seen.add(type);
  if(type.effects && effectView(type.effects).entries.some(e=>e.target===label))return true;
  return children(type).some(t=>mentionsLabel(t,label,seen));
}
function mentionsAccess(t,owner,seen=new Set()){
 t=prune(t);if(seen.has(t))return false;seen.add(t);
 if(t.effects&&effectView(t.effects).accesses?.has(owner))return true;
 return [...children(t),...t.captures||[]].some(t=>mentionsAccess(t,owner,seen));
}
function mergeEffects(a,b,token) {
  a=prune(a);b=prune(b);if(a===b)return;
  if(a.tag==='var'){a.link=b;return;}
  if(b.tag==='var'){b.link=a;return;}
  const av=effectView(a),bv=effectView(b);
  const rigidA=[...av.tails].filter(t=>t.tag==='rigid'),rigidB=[...bv.tails].filter(t=>t.tag==='rigid');
  if(rigidA.length||rigidB.length){
    const key=e=>e.name+'@'+(e.target||'')+'^'+(e.skip||0)+(e.operation||'');
    const onlyA=av.entries.filter(e=>!bv.entries.some(f=>key(e)===key(f))),onlyB=bv.entries.filter(e=>!av.entries.some(f=>key(e)===key(f)));
    const missingA=rigidA.filter(t=>!bv.tails.has(t)),missingB=rigidB.filter(t=>!av.tails.has(t));
    const flexA=[...av.tails].filter(t=>t.tag==='var'&&!bv.tails.has(t)),flexB=[...bv.tails].filter(t=>t.tag==='var'&&!av.tails.has(t));
    if((onlyA.length||missingA.length)&&!flexB.length||(onlyB.length||missingB.length)&&!flexA.length)
      throw new StaticTypeError('Universally quantified effect row cannot be specialized to a concrete or different effect row',token);
    for(const e of av.entries)for(const f of bv.entries)if(key(e)===key(f))e.args.forEach((t,i)=>unify(t,f.args[i],token));
    if(flexA.length&&(onlyB.length||missingB.length))flexA[0].link=effects(onlyB,missingB.map(row=>({row})));
    if(flexB.length&&(onlyA.length||missingA.length))flexB[0].link=effects(onlyA,missingA.map(row=>({row})));
    return;
  }
  if(!av.tails.size)for(const tail of bv.tails)if(tail.tag==='var')tail.link=effects([...av.entries]);
  if(!bv.tails.size)for(const tail of av.tails)if(tail.tag==='var')tail.link=effects([...bv.entries]);
  const combined=effects([], [{row:{...a}},{row:{...b}}]);if(a.weak||b.weak)combined.weak=true;
  Object.assign(a,combined);Object.assign(b,combined);
}
function effectChildren(t) {
  return t.tag==='effects' ? [...t.entries.flatMap(e=>e.args),...t.dependencies.flatMap(d=>[...(d.row?[d.row]:[]),...(d.handlers?[d.handlers]:[]),...(d.body?[d.body]:[]),...(d.yieldItem?[d.yieldItem]:[]),...(d.breakOutput?[d.breakOutput]:[]),...(d.borrowType?[d.borrowType]:[]),...(d.literalType?[d.literalType]:[])])] : [];
}
let unifying=false,pendingTraversalRows=null,deferredTraversals=null;
function inferTraversalTail(tail,entries,rows,token){
  if(unifying)(pendingTraversalRows??=[]).push({tail,entries,rows,token});
  else mergeEffects(tail,effects(entries,rows.map(row=>({row}))),token);
}
function finishTraversalRows(){
  // One stack unification can match several arguments with the same tail.
  // Gather their residual effects before closing that tail.
  while(pendingTraversalRows?.length||deferredTraversals?.length){
    if(!pendingTraversalRows?.length){
      const checks=deferredTraversals;deferredTraversals=null;
      for(const {actual,latent,bounds,token} of checks)checkTraversalEffects(actual,latent,bounds,token);
      continue;
    }
    const requests=pendingTraversalRows;pendingTraversalRows=null;
    const byTail=new Map();
    for(const {tail,entries,rows,token} of requests){
      const root=prune(tail),result=byTail.get(root)||{entries:[],rows:new Set(),token};
      result.entries.push(...entries);
      for(const row of rows)if(prune(row)!==root)result.rows.add(row);
      byTail.set(root,result);
    }
    for(const [tail,{entries,rows,token}] of byTail){
      const residual=effects(entries,[...rows].map(row=>({row})));
      if(prune(tail).tag==='var')mergeEffects(tail,residual,token);
      else checkEffectsAllowed(residual,tail,token,true);
    }
  }
}
function checkEffectsAllowed(actual,bound,token,inferTail=false) {
  const allowed=effectView(bound),used=effectView(actual),extra=[];
  const flexible=[...allowed.tails].filter(t=>t.tag==='var');
  const residual=[...used.tails].filter(t=>!allowed.tails.has(t));
  if(residual.some(t=>t.tag==='rigid')&&!flexible.length)throw new StaticTypeError('Universally quantified effect row is not allowed by annotation',token);
  if(used.tails.size && !allowed.tails.size)throw new StaticTypeError('Open effect row cannot satisfy a closed effect annotation',token);
  for(const e of used.entries) {
    const at=e.sourceToken||token;
    const candidates=allowed.entries.filter(x=>x.name===e.name && x.target===e.target && (x.skip||0)===(e.skip||0));
    if(!candidates.length && flexible.length){extra.push(e);continue;}
    if(!candidates.length)throw new StaticTypeError(`Effect ${e.name} is not allowed by annotation`,at);
    const candidate=candidates.length===1?candidates[0]:candidates.find(c=>{
      const vars=new Set([...e.args,...c.args].flatMap(t=>[...free(t)])),replacements=new Map([...vars].map(v=>[v,variable(v.sort)]));
      try{e.args.forEach((a,i)=>unify(clone(a,replacements),clone(c.args[i],replacements),token));return true;}catch(error){if(error instanceof StaticTypeError)return false;throw error;}
    });
    if(!candidate)throw new StaticTypeError(`Effect arguments for ${e.name} are not allowed by annotation`,at);
    e.args.forEach((a,i)=>unify(a,candidate.args[i],token));
  }
  if(inferTail){
    const tail=flexible.find(t=>!used.tails.has(t));
    if(tail)inferTraversalTail(tail,extra,residual,token);
    else if(residual.length&&!flexible.length)throw new StaticTypeError('Traversal effect row is not allowed by annotation',token);
  }
}
function checkEffectPromises(actual,expected,token,seen=new Set()) {
  actual=prune(actual);expected=prune(expected);
  if(seen.has(actual))return;seen.add(actual);
  if(actual.tag==='quote' && expected.tag==='quote'){
    unifyQuotationStack(actual,expected,'input',token);
    if(!isBottom(actual.output)&&!isBottom(expected.output))unifyQuotationStack(actual,expected,'output',token);
  }
  if(expected.effectBound && actual.effects)checkEffectsAllowed(actual.effects,expected.effectBound,token);
  if(actual.tag!==expected.tag)return;
  const aa=children(actual),bb=children(expected);
  if(aa.length===bb.length)aa.forEach((x,i)=>checkEffectPromises(x,bb[i],token,seen));
}
function free(t, found = new Set(), seen=new Set()) {
  t = prune(t);if(seen.has(t))return found;seen.add(t);
  if (t.tag === 'var') {if(!found.has(t)){found.add(t);if(t.relations)for(const r of t.relations)for(const x of r.args)free(x,found,seen);if(t.associated)for(const ts of t.associated.values())for(const x of ts)free(x,found,seen);if(t.eachItem)free(t.eachItem,found,seen);if(t.eachEffects)free(t.eachEffects,found,seen);for(const bound of t.eachEffectBounds||[])free(bound,found,seen);if(t.handlerAnswer)free(t.handlerAnswer,found,seen);if(t.handlerResidual)free(t.handlerResidual,found,seen);}}
  else for (const child of [...children(t),...t.borrowCaptures||[],...[...t.borrowFields?.values()||[]].flat(),...effectChildren(t),...(t.effects?[t.effects]:[]),...(t.dispatchType?[t.dispatchType]:[]),...(t.dispatchTypes||[])]) free(child, found,seen);
  return found;
}
function keepNativePrefix(t) {t=prune(t);if(t.tag==='var'||t.tag==='push'){t.keepNativePrefix=true;if(t.tag==='push')keepNativePrefix(t.rest);}}
// ! is covariant as a result, but an explicit non-returning promise must
// never be satisfied by a computation that can return, including nested quotes.
function checkNeverPromises(actual,expected,token) {
  actual=prune(actual);expected=prune(expected);
  if(actual.tag==='quote' && expected.tag==='quote' && isBottom(expected.output) && !isBottom(actual.output))
    throw new StaticTypeError('Function annotated ! may return normally',token);
  if(actual.tag!==expected.tag)return;
  const aa=children(actual),bb=children(expected);
  if(aa.length===bb.length)aa.forEach((x,i)=>checkNeverPromises(x,bb[i],token));
}
function weakEffects(t,seen=new Set()) {
  t=prune(t);if(seen.has(t))return;seen.add(t);
  if(t.tag==='effects')t.weak=true;
  for(const child of [...children(t),...effectChildren(t),...(t.effects?[t.effects]:[])])weakEffects(child,seen);
}
function occurs(v,t,seen=new Set()){t=prune(t);if(v===t)return true;if(seen.has(t))return false;seen.add(t);return children(t).some(x=>occurs(v,x,seen));}
function unifyQuotationStack(left,right,side,token) {
  try{unify(left[side],right[side],token);}
  catch(error){
    if(!(error instanceof StackShapeError)||error.kind)throw error;
    let actual=left,expected=right;
    let source=quotationSources.get(actual);
    if(!source){[actual,expected]=[expected,actual];source=quotationSources.get(actual);}
    if(!source)throw error;

    const produced=stackItems(actual[side]).length,required=stackItems(expected[side]).length;
    const exact=stackTail(actual[side])===stackTail(expected[side]);
    const last=resultToken(source.body);
    const caller=sourceName(token);
    const role=caller?`The block used by \`${caller}\``:'This block';
    const related=token?[{token,message:'This call determines the required stack for the block.'}]:[];
    let message,at;
    if(side==='output'){
      const closing=source.closingToken;
      at=closing&&closing.endCol>closing.col?closing:last||source;
      if(exact&&produced<required) {
        const where=last?.kind==='bind'?'after the binding':'before the end of the block';
        message=`Stack underflow: ${role} must leave ${valueCount(required)} on the stack, but it leaves ${produced}. Add an expression that leaves ${valueCount(required-produced)} ${where}.`;
      } else if(exact&&produced!==required) {
        message=`Stack shape mismatch: ${role} must leave ${valueCount(required)} on the stack, but it leaves ${produced}.`;
      } else message=`Stack shape mismatch: ${role} returns a different stack than expected.`;
      if(last?.kind==='bind') {
        const bindings=last.names.join(', ');
        const end=last.patterns.at(-1)||last;
        related.push({token:{...last,endLine:end.endLine,endCol:end.endCol},
          message:`This binding${bindings?' of '+bindings:''} takes ${valueCount(last.patterns.length)} off the stack.`});
      } else if(last&&last!==at)related.push({token:last,message:'This is the last term evaluated in the block.'});
    } else {
      at=source;
      message=stackTail(expected[side]).tag==='empty'&&produced>required
        ?`Stack underflow: ${role} needs ${exact?'':'at least '}${valueCount(produced)} on entry, but the caller supplies ${required}.`
        :`Stack shape mismatch: ${role} expects a different stack on entry.`;
    }
    message+=` Expected stack [${stackText(expected[side])}]. Block stack [${stackText(actual[side])}].`;
    throw new StackShapeError(message,at,{kind:'quotation',related});
  }
}

function checkReturnStack(actual,expected,at,annotation) {
  try{unify(actual,expected,at);}
  catch(error){
    if(!(error instanceof StackShapeError)||error.kind)throw error;
    const available=stackItems(actual).length,required=stackItems(expected).length;
    const message=available!==required&&stackTail(actual)===stackTail(expected)
      ?`The annotation requires ${valueCount(required)} on return, but the body leaves ${available}.`
      :'The function body returns a different stack than declared.';
    const related=annotation?[{token:annotation,message:'This annotation specifies the required return stack.'}]:[];
    throw new StackShapeError(`Stack shape mismatch: ${message} Declared stack [${stackText(expected)}]. Body stack [${stackText(actual)}].`,at,{kind:'return',related});
  }
}
function unify(a,b,token) {
  if(unifying)return unifyTypes(a,b,token);
  unifying=true;
  try{
    unifyTypes(a,b,token);
    finishTraversalRows();
  }finally{
    pendingTraversalRows=null;deferredTraversals=null;unifying=false;
  }
}
function unifyTypes(a, b, token) {
  a = prune(a); b = prune(b);
  if(!(a.tag==='adt'&&b.tag==='adt'&&a.name===b.name)){
    for(const [alias,other] of [[a,b],[b,a]])if(alias.tag==='adt'&&activeDataTypes.get(alias.name)?.aliasSyntax&&['quote','record','tuple','list','stream','adt'].includes(other.tag))alias.borrowCaptures=[...new Set([...alias.borrowCaptures||[],other])];
    a=visibleAlias(a,token);b=visibleAlias(b,token);}
  if (a === b) return;
  if((a.tag==='region'||b.tag==='region')&&a.tag!=='var'&&b.tag!=='var'){if(a.tag===b.tag&&a.id===b.id)return;throw new StaticTypeError('Borrow region cannot be specialized or escape its scope',token);}
  if(a.tag==='concat-row' && prune(a.base)===b)return unify(a.suffix,EMPTY,token);
  if(b.tag==='concat-row' && prune(b.base)===a)return unify(b.suffix,EMPTY,token);
  if(a.tag==='concat-row' && b.tag==='push') {
    const rest=row();unify(a.suffix,push(rest,b.item),token);return unify(concatRows(a.base,rest),b.rest,token);
  }
  if(b.tag==='concat-row' && a.tag==='push')return unify(b,a,token);
  if(a.tag==='concat-row' && b.tag==='empty'){unify(a.base,EMPTY,token);return unify(a.suffix,EMPTY,token);}
  if(b.tag==='concat-row' && a.tag==='empty')return unify(b,a,token);

  if(a.sort==='effect-row'||b.sort==='effect-row'||a.tag==='effects'||b.tag==='effects')return mergeEffects(a,b,token);
  if (a.tag === 'var') {
    if (sortOf(a) !== sortOf(b)) throw new StaticTypeError('Value/stack kind mismatch', token);
    if (occurs(a,b)) {
      if(b.tag==='push'&&stackTail(b)===a)
        throw new StackShapeError('Stack shape mismatch: this block changes the height of a stack that must keep the same shape.',token);
      throw new StaticTypeError('Infinite type or changing stack shape (loop/recursive stack effect)',token);
    }
    if(a.numericLiterals){
      if(b.tag==='var'&&(b.eachItem||b.associated)){unify(a,INT,token);unify(b,INT,token);return;}
      if(b.tag==='var')b.numericLiterals=[...new Set([...b.numericLiterals||[],...a.numericLiterals])];
      else if(b.tag!=='atom'||!['int','float','byte'].includes(b.name)){try{requireClass('num',b,token);}catch(error){if(!(error instanceof StaticTypeError))throw error;throw new StaticTypeError('Cannot unify integer literal with '+formatType(b)+'. '+error.message.split('Type error: ').at(-1),token);}}
      else if(b.name==='int'&&a.numericLiterals.some(n=>{try{const x=BigInt(n);return x< -9223372036854775808n||x>9223372036854775807n;}catch{return true;}}))throw new StaticTypeError('int literal is outside signed 64-bit range',token);
      else if(b.name==='byte'&&a.numericLiterals.some(n=>Number(n)<0||Number(n)>255))throw new StaticTypeError('byte literal is outside 0..255',token);
    }
    for(const c of a.classes||[])requireClass(c,b,token);
    if(a.handlerAnswer)requireHandlers(b,a.handlerAnswer,token,a.handlerResidual);
    if(a.associated)for(const [name,items] of a.associated)requireConstraint(name,[b,...items],token);
    if(a.eachItem)requireIterable(b,a.eachItem,token,a.eachEffects,a.eachEffectBounds);
    if(a.sort==='record-row')lacks(b,a.lacks||[],token);
    if(a.keepNativePrefix)keepNativePrefix(b);
    a.link = isBottom(b)?{tag:'bottom',flexible:true}:b;
    for(const r of a.relations||[])requireConstraint(r.name,r.args,token);return;
  }
  if (b.tag === 'var') return unify(b,a,token);
  mergeBorrowMetadata(a,b,token);
  if(a.tag==='bottom'||b.tag==='bottom') {
    if(sortOf(a)!=='row'||sortOf(b)!=='row')throw new StaticTypeError('Bottom is a return stack type',token);
    if(a.tag==='bottom' && a.flexible && b.tag!=='bottom')a.link=b;
    if(b.tag==='bottom' && b.flexible && a.tag!=='bottom')b.link=a;
    return;
  }
  if(a.tag==='continuation' && b.tag==='continuation' && isBottom(a.input)!==isBottom(b.input))
    throw new StaticTypeError('Cannot resume a non-returning effect',token);
  if(a.tag==='tuple' && b.tag==='tuple' || ['tuple-tail','tuple-end'].includes(a.tag) && ['tuple-tail','tuple-end'].includes(b.tag))return unifyTuples(a,b,token);
  if(['record-row','record-empty'].includes(a.tag) && ['record-row','record-empty'].includes(b.tag))return unifyRecords(a,b,token);
  if ((noKnownStackValues(a)&&b.tag==='push') || (a.tag==='push'&&noKnownStackValues(b))) {
    const [available,required]=noKnownStackValues(a)?[a,b]:[b,a];
    const remaining=available.tag==='empty'?'no values remain':'only the stack row that must be preserved remains';
    throw new StackShapeError(`Stack underflow: ${remaining}, but the other stack requires ${valueCount(stackItems(required).length)} [${stackText(required)}].`,token);
  }
  if (a.tag !== b.tag || (['atom','adt'].includes(a.tag) && a.name !== b.name) || (a.tag==='adt' && a.args.length!==b.args.length) || a.tag === 'rigid')
    throw new StaticTypeError(`Cannot unify ${formatType(a)} with ${formatType(b)}`, token);
  if(!checkingUniversalHandler && ['quote','continuation','stream'].includes(a.tag) && a.tag===b.tag){mergeEffects(a.effects??=variable('effect-row'),b.effects??=variable('effect-row'),token);}
  if(a.tag==='record'&&b.tag==='record'){a.moduleID??=b.moduleID;b.moduleID??=a.moduleID;}
  if(a.tag==='quote' && b.tag==='quote'){const captured=[...new Set([...(a.captures||[]),...(b.captures||[])])];if(captured.length){a.captures=captured;b.captures=captured;}}
  if(a.tag==='quote'&&b.tag==='quote'){
    unifyQuotationStack(a,b,'input',token);
    unifyQuotationStack(a,b,'output',token);
    return;
  }
  const aa=children(a), bb=children(b);
  aa.forEach((child,i)=>unify(child,bb[i],token));
}
const mergingBorrow=new WeakMap();
function mergeBorrowMetadata(a,b,token){
 if(a.borrowCaptures||b.borrowCaptures){const captures=[...new Set([...a.borrowCaptures||[],...b.borrowCaptures||[]])];a.borrowCaptures=captures;b.borrowCaptures=captures;}
 if(!a.borrowFields&&!b.borrowFields)return;
 if(mergingBorrow.get(a)?.has(b))return;
 if(!mergingBorrow.has(a))mergingBorrow.set(a,new Set());mergingBorrow.get(a).add(b);
 try{const fields=new Map(a.borrowFields);for(const [name,values] of b.borrowFields||[]){if(fields.has(name))values.forEach((t,i)=>unify(t,fields.get(name)[i],token));else fields.set(name,values);}a.borrowFields=fields;b.borrowFields=fields;}finally{mergingBorrow.get(a).delete(b);}
}
function cloneBorrow(t,replacements){return {...(t.borrowSyntax?{borrowSyntax:true}:{}),...(t.borrowCaptures?{borrowCaptures:t.borrowCaptures.map(v=>clone(v,replacements))}:{}),...(t.borrowFields?{borrowFields:new Map([...t.borrowFields].map(([n,ts])=>[n,ts.map(t=>clone(t,replacements))]))}:{})};}
function clone(t, replacements) {
  t=prune(t);
  if (replacements.has(t)) return replacements.get(t);
  if(t.tag==='concat-row')return concatRows(clone(t.base,replacements),clone(t.suffix,replacements));
  if(t.tag==='bottom')return BOTTOM;
  if(t.tag==='effects') {
    if(t.weak && replacements.preserveWeak)return t;
    const result=effects();if(t.accesses)result.accesses=new Set(t.accesses);if(t.weak)result.weak=true;replacements.set(t,result);
    result.entries=t.entries.map(e=>({...e,args:e.args.map(x=>clone(x,replacements))}));
    const typeKeys=['row','handlers','body','yieldItem','literalType','breakOutput','borrowType','excludeLoan','suspendedLoan'];
    result.dependencies=t.dependencies.map(d=>{
      const copy={...d};
      for(const key of typeKeys)if(d[key])copy[key]=clone(d[key],replacements);
      return copy;
    });return result;
  }
  if(['tuple','tuple-tail'].includes(t.tag))return {...t,items:t.items.map(x=>clone(x,replacements)),tail:clone(t.tail,replacements)};
  if(t.tag==='record')return {...t,row:clone(t.row,replacements)};
  if(t.tag==='record-row')return recordRow([...t.fields].map(([k,v])=>[k,clone(v,replacements)]),clone(t.tail,replacements));
  if(t.tag==='stream')return {tag:'stream',item:clone(t.item,replacements),effects:clone(t.effects,replacements),...(t.effectBound?{effectBound:clone(t.effectBound,replacements)}:{})};
  if(t.tag==='list') return list(clone(t.item,replacements));
  if(t.tag==='adt'){const result=adt(t.name,[]);replacements.set(t,result);result.args=t.args.map(a=>clone(a,replacements));Object.assign(result,cloneBorrow(t,replacements));return result;}
  if(['quote','continuation'].includes(t.tag)) {
    const result={tag:t.tag};replacements.set(t,result);
    if(quotationSources.has(t))quotationSources.set(result,quotationSources.get(t));
    const input=clone(t.input,replacements),output=clone(t.output,replacements);Object.assign(result,quote(input,output),{tag:t.tag});
    result.effects=clone(t.effects||effects(),replacements);if(t.effectBound)result.effectBound=clone(t.effectBound,replacements);
    if(t.bottomBase){let source=prune(t.input),target=prune(input),base=prune(t.bottomBase);while(source!==base && source.tag==='push' && target.tag==='push'){source=prune(source.rest);target=prune(target.rest);}if(source===base)result.bottomBase=target;}
    Object.assign(result,cloneBorrow(t,replacements));
    if(t.originalNever)result.originalNever=true;
    if(t.dispatchTypes)result.dispatchTypes=t.dispatchTypes.map(t=>clone(t,replacements));
    if(t.dispatchType)result.dispatchType=clone(t.dispatchType,replacements);
    if(t.captures)result.captures=t.captures.map(x=>clone(x,replacements));if(t.handledArgs)result.handledArgs=t.handledArgs.map(x=>clone(x,replacements));
    return result;
  }
  if(t.tag==='push') return {...push(clone(t.rest,replacements),clone(t.item,replacements)),...(t.keepNativePrefix?{keepNativePrefix:true}:{})};
  return t;
}
const mono = type => ({ type, vars: new Set() });
function sharedRows(t,found=new Set()) {
  t=prune(t);
  if(t.tag==='quote') {
    const tail=x=>{x=prune(x);while(x.tag==='push')x=prune(x.rest);return x;};
    const a=tail(t.input),b=tail(t.output);if(a===b && a.tag==='var')found.add(a);
  }
  for(const child of children(t))sharedRows(child,found);return found;
}
function generalize(type, excluded = new Set()) {
  if(type.effects)effectView(type.effects);
  if(type.tag==='quote' && isBottom(type.output) && !type.bottomBase)type.bottomBase=stackTail(type.input);
  return { type, vars: new Set([...free(type)].filter(v=>!excluded.has(v))) };
}
function defaultNumericLiterals(variables,token,preserve) {
  for(const candidate of variables) {
    const type=prune(candidate);
    if(type.tag==='var' && type.numericLiterals && !preserve?.has(type))unify(type,INT,token);
  }
}
function instantiate(scheme, rigid = false, bindings = null, preserveWeak = true) {
  const top=prune(scheme.type),fixedRows=new Set(top.tag==='quote'?[stackTail(top.input),stackTail(top.output)]:[]);
  const vars=new Set([...scheme.vars].map(prune).filter(v=>v.tag==='var'));
  const replacements=new Map([...vars].map(v=>[v, {...(rigid && (v.sort!=='effect-row'||v.explicitEffect) && (v.sort!=='row'||fixedRows.has(v)) ? {tag:'rigid',sort:v.sort,id:nextId++} : variable(v.sort)),...(v.explicitEffect?{explicitEffect:true}:{}),...(v.numericLiterals?{numericLiterals:[...v.numericLiterals]}:{}),...(v.keepNativePrefix?{keepNativePrefix:true}:{}),...(v.lacks?{lacks:new Set(v.lacks)}:{}),...(v.classes?{classes:new Set(v.classes)}:{})}]));
  for(const [v,fresh] of replacements){if(v.relations)fresh.relations=v.relations.map(r=>({...r,args:r.args.map(t=>clone(t,replacements))}));if(v.associated)fresh.associated=new Map([...v.associated].map(([n,ts])=>[n,ts.map(t=>clone(t,replacements))]));if(v.eachItem)fresh.eachItem=clone(v.eachItem,replacements);if(v.eachEffects)fresh.eachEffects=clone(v.eachEffects,replacements);if(v.eachEffectBounds)fresh.eachEffectBounds=v.eachEffectBounds.map(t=>clone(t,replacements));if(v.handlerAnswer)fresh.handlerAnswer=clone(v.handlerAnswer,replacements);if(v.handlerResidual)fresh.handlerResidual=clone(v.handlerResidual,replacements);}
  replacements.preserveWeak=preserveWeak;
  if(bindings)for(const [v,fresh] of replacements)bindings.set(v,fresh);
  return clone(scheme.type,replacements);
}
function envFree(env) {
  const result=new Set();
  for(const scheme of env.values()) for(const v of free(scheme.type)) if(!scheme.vars.has(v)) result.add(v);
  return result;
}

export function formatType(type,{names=null,variableNames=new Map(),showConstraints=true,defaultNumbers=true,showDefaultIntegers=false,showStackRows=false,hideStackTail=false}={}) {
  if(defaultNumbers)defaultNumericLiterals(free(type));
  const freeVariables=free(type);
  // Show effects removed from every use of an open input row. Keep these
  // optional effects out of the inference graph, so a pure callback still fits.
  const acceptedEffects=new WeakMap(),visibleEffectRows=new WeakMap(),visitedTypes=new Set();
  const sameArgs=(entry,other)=>other && entry.args.length===other.args.length &&
    entry.args.every((arg,i)=>sameType(arg,other.args[i]));
  const intersection=(a,b)=>new Map([...a].filter(([op,entry])=>sameArgs(entry,b?.get(op))));
  function inspect(t) {
    t=prune(t);if(visitedTypes.has(t))return;visitedTypes.add(t);
    if(t.tag==='quote' && t.effects) {
      const callbacks=[];
      for(let input=prune(t.input);input.tag==='push';input=prune(input.rest)){
        const callback=prune(input.item);
        if(callback.tag==='quote' && callback.effects){
          const tails=[...effectView(callback.effects).tails];
          if(tails.length)callbacks.push({callback,tails});
        }
      }
      const states=new Map(),seen=new Map(),sites=new Map();
      let nextSite=0;
      function handledHere(dependency,handlers) {
        if(sites.has(dependency))return sites.get(dependency);
        const found=new Map();
        const add=(operation,name,args)=>found.set(operation,{name,args,id:nextSite++});
        if(dependency.loop && dependency.exclude?.includes('cancel')){
          add('cancel','cancel',[]);add('break','break',[dependency.breakOutput||t.output]);
        }
        if(handlers?.tag==='record')for(const [field,callback] of flattenRecord(handlers.row).fields){
          const operation=handlerOperation(handlers,field),op=activeEffects.get(operation);
          const args=prune(callback).handledArgs||[];
          if(op && args.length===op.parameters.length && args.every(Boolean))add(operation,op.group||op.name,args);
        }
        sites.set(dependency,found);return found;
      }
      function scan(row,handled) {
        row=prune(row);
        const key=[...handled.values()].map(entry=>entry.id).sort((a,b)=>a-b).join(',');
        if(!seen.has(row))seen.set(row,new Set());
        if(seen.get(row).has(key))return;
        seen.get(row).add(key);
        if(row.tag==='var'||row.tag==='rigid'){
          states.set(row,states.has(row)?intersection(states.get(row),handled):handled);
          return;
        }
        for(const d of row.dependencies||[]) {
          const handlers=d.handlers && prune(d.handlers);
          if(d.handlerEffects){
            // Handler clauses execute outside their own handler.
            if(handlers?.tag==='record')for(const q of flattenRecord(handlers.row).fields.values()){
              const callback=prune(q);if(callback.effects)scan(callback.effects,handled);
            }
            continue;
          }
          if(!d.row||d.safetyOnly)continue;
          const added=handledHere(d,handlers);
          if(d.mask&&handled.has(d.mask)){
            const remaining=new Map(handled);remaining.delete(d.mask);scan(d.row,remaining);
          } else scan(d.row,added.size?new Map([...handled,...added]):handled);
        }
      }
      if(callbacks.length){
        const unhandled=new Map(),returned=new Set();
        // A returned quotation or stream can expose the row on a later call.
        function scanReturned(value){
          value=prune(value);if(returned.has(value))return;returned.add(value);
          if(value.effects)scan(value.effects,unhandled);
          for(const child of children(value))scanReturned(child);
        }
        scan(t.effects,unhandled);
        scanReturned(t.output);
      }
      for(const {callback,tails} of callbacks){
        const common=tails.slice(1).reduce((all,tail)=>intersection(all,states.get(tail)),states.get(tails[0])||new Map());
        const families=new Map();
        for(const entry of common.values()){
          const family=activeFamilies.get(entry.name);
          if(family?.operations.every(op=>sameArgs(entry,common.get(op.name))))families.set(entry.name,entry);
        }
        const earlier=acceptedEffects.get(callback);
        acceptedEffects.set(callback,earlier?intersection(earlier,families):families);
      }
    }
    for(const child of children(t))inspect(child);
  }
  inspect(type);
  const rowUses=new Map(),visits=new Map();
  function countRows(type) {
    const t=prune(type);
    // More than two occurrences already require an explicit row name.
    const count=visits.get(t)||0;
    if(count===3)return;
    visits.set(t,count+1);
    if((t.tag==='var'||t.tag==='rigid')&&t.sort==='row')rowUses.set(t,count+1);
    for(const child of children(t))countRows(child);
    if(t.effects)for(const effect of visibleEffects(t).entries)for(const arg of effect.args)countRows(arg);
  }
  if(!showStackRows){
    countRows(type);
    if(showConstraints)for(const v of freeVariables){
      for(const constraint of v.relations||[])for(const arg of constraint.args)countRows(arg);
      for(const args of v.associated?.values()||[])for(const arg of args)countRows(arg);
      if(v.eachItem)countRows(v.eachItem);
      for(const row of v.eachEffectBounds||v.eachEffects&&[v.eachEffects]||[])
        for(const entry of effectView(row).entries)for(const arg of entry.args)countRows(arg);
      if(v.handlerAnswer)countRows(v.handlerAnswer);
    }
  }
  const values=new Map(), rows=new Map(), recordRows=new Map(),tupleRows=new Map(),effectRows=new Map();
  const name=(v,names,prefix)=>{ if(!names.has(v)) names.set(v, `${prefix}${names.size || ''}`); return variableNames.get(v)||names.get(v); };
  // Keep row names stable and avoid reusing their identifiers for value types.
  const reserved=new Set([...visitedTypes,...freeVariables].flatMap(t=>
    (t.tag==='var'||t.tag==='rigid') ? ({'effect-row':["'e"],'record-row':["'r"],'tuple-row':["'t"]}[t.sort]||[]) : []));
  let nextValueName=0;
  const alphabetic=i=>{let text='';do{text=String.fromCharCode(97+i%26)+text;i=Math.floor(i/26)-1;}while(i>=0);return "'"+text;};
  function valueName(t){
    if(!values.has(t)){let candidate;do{candidate=alphabetic(nextValueName++);}while(reserved.has(candidate));values.set(t,candidate);}
    return variableNames.get(t)||values.get(t);
  }
  function render(t) {
    t=prune(t);
    if(showDefaultIntegers&&t.tag==='var'&&t.numericLiterals)return 'int';
    if(t.tag==='var'||t.tag==='rigid') return t.sort==='effect-row' ? name(t,effectRows,"'e") : t.sort==='tuple-row' ? name(t,tupleRows,"'t") : t.sort==='record-row' ? name(t,recordRows,"'r") : t.sort==='row' ? name(t,rows,'..s') : valueName(t);
    if(['record','record-row','record-empty'].includes(t.tag)) {
      const {fields,tail}=flattenRecord(t.tag==='record'?t.row:t);
      const parts=[...fields].sort(([a],[b])=>a<b?-1:a>b?1:0).map(([k,v])=>`${k}: ${render(v)}`);
      return `{${parts.join(', ')}${tail.tag==='record-empty' ? (parts.length?'':':') : ` | ${render(tail)}`}}`;
    }
    if(['tuple','tuple-tail','tuple-end'].includes(t.tag)) {
      const parts=(t.items||[]).map(render);let tail=prune(t.tail||TEND);
      while(tail.tag==='tuple-tail'){parts.push(...tail.items.map(render));tail=prune(tail.tail);}
      return `#(${parts.join(', ')}${tail.tag==='tuple-end'?'':` | ${render(tail)}`})`;
    }
    if(t.tag==='concat-row')return `${renderStack(t.base)} ++ ${renderStack(t.suffix)}`;
    if(t.tag==='bottom')return '!';
    if(t.tag==='region')return "'"+t.name;
    if(t.tag==='atom') return t.name;
    if(t.tag==='adt') return t.borrowSyntax ? `&${render(t.args[1])}` : t.args.length ? `(${t.name} ${t.args.map(render).join(' ')})` : t.name;
    if(t.tag==='stream')return `(stream ${render(t.item)} ${renderEffectRow(t,true)||'{}'})`;
  if(t.tag==='list') return `[${render(t.item)}]`;
    if(t.tag==='continuation')return `continuation { ${renderSignature(t)} }`;
    if(t.tag==='quote')return `{ ${renderSignature(t)} }`;
    return renderStack(t);
  }
  function visibleEffects(t) {
    if(visibleEffectRows.has(t))return visibleEffectRows.get(t);
    const view=effectView(t.effects),accepted=[...acceptedEffects.get(t)?.values()||[]]
      .filter(entry=>!view.entries.some(e=>e.name===entry.name&&!e.target&&!e.skip));
    const inputRegions=new Set(t.input?stackItems(t.input).filter(ref=>ref.borrowSyntax).map(ref=>prune(ref.args[0])):[]);
    const row={entries:[...view.entries,...accepted].filter(e=>e.name!=='borrowMut'||!inputRegions.has(prune(e.args[0]))),tails:view.tails};
    visibleEffectRows.set(t,row);return row;
  }
  function renderEffectRow(t,compact=false) {
    if(!t.effects)return '';
    const view=visibleEffects(t);
    const parts=[...new Set(view.entries.map(e=>[e.name+(e.target?'@'+e.target:(e.skip?'^'+e.skip:'')),...e.args.map(a=>sortOf(prune(a))==='row'?`(${renderStack(a)})`:render(a))].join(' ')))].sort();
    const tails=[...view.tails].map(render).sort();
    return parts.length||tails.length
      ? `{${parts.join(', ')}${tails.length?`${parts.length||!compact?' ':''}| ${tails.join(', ')}`:''}}`
      : '';
  }
  function renderStack(t,omit=null) {
    const items=[]; t=prune(t);if(t.tag==='bottom')return '!';
    while(t.tag==='push') { items.unshift(render(t.item)); t=prune(t.rest); }
    if(t===omit)return items.join(', ');
    if(t.tag!=='empty')items.unshift(render(t));
    return items.length ? items.join(', ') : '∅';
  }
  function renderSignature(t) {
    const input=stackTail(t.input),output=stackTail(t.output);
    const uses=(input===output?2:output.tag==='bottom'?1:0);
    const omit=!showStackRows&&rowUses.get(input)===uses?input:null;
    const before=renderStack(t.input,omit),after=renderStack(t.output,omit),effect=renderEffectRow(t);
    return [before,'->',after,effect&&'/ '+effect].filter(Boolean).join(' ');
  }
  const t=prune(type);
  const body=t.tag==='quote' ? renderSignature(t) : hideStackTail&&t.tag==='push' ? renderStack(t,stackTail(t)) : render(t);
  function renderStreem(v){
    const constraint=`streem ${render(v)} ${render(v.eachItem)}`;
    const rows=v.eachEffectBounds||v.eachEffects&&[v.eachEffects];
    return rows?rows.map(effects=>constraint+' '+(renderEffectRow({effects},true)||'{}')):[constraint];
  }
  const constraints=showConstraints?[...new Set([...freeVariables].flatMap(v=>[...(v.relations||[]).map(r=>r.name+' '+r.args.map(render).join(' ')),...[...v.associated||[]].map(([n,ts])=>`${n} ${render(v)} ${ts.map(render).join(' ')}`),...[...v.classes||[]].sort().map(c=>`${c} ${render(v)}`),...(v.eachItem?renderStreem(v):[]),...(v.handlerAnswer?[`handles ${render(v)} ${render(v.handlerAnswer)}`]:[])]))]:[];
  if(names)for(const group of [values,rows,recordRows,tupleRows,effectRows])for(const [v,n] of group)names.set(v,variableNames.get(v)||n);
  return showConstraints&&constraints.length?`${constraints.join(', ')} => ${body}`:body;
}

// Dispatch and specialization keys require the entire stack shape.
export function formatTypeKey(type,options) {
  return formatType(type,{...options,showStackRows:true});
}

function builtinSchemes() {
  const out=new Map();
  const add=(names,build)=>{ for(const name of names.split(' ')) {
    const type=build(),callbacks=[];let input=prune(type.input);
    while(input.tag==='push'){const item=prune(input.item);if(['quote','continuation'].includes(item.tag))callbacks.push(item);input=prune(input.rest);}
    if(name==='compose'){const result=prune(type.output).item;result.effects=effects([],callbacks.map(q=>({row:q.effects})));type.effects=effects();}
    else type.effects=effects([],callbacks.map(q=>({row:q.effects??=variable('effect-row')})));
    if(['vmap','vfilter','fold'].includes(name)){const c=name==='fold'?prune(prune(type.input).rest).rest.item:prune(type.input).rest.item,latent=variable('effect-row');requireIterable(c,variable(),null,latent);type.effects.dependencies.push({row:latent});}
    if(['while','vmap','vfilter','fold'].includes(name))type.effects=effects([],[{row:type.effects,exclude:['cancel','break'],loop:true,breakOutput:type.output}]);
    out.set(name,generalize(type));
  } };
  add('+ - * / % ^',()=>{const s=row();return quote(stack(s,INT,INT),push(s,INT));});
  add('< > <= >=',()=>{const s=row();return quote(stack(s,INT,INT),push(s,BOOL));});
  add('== /=',()=>{const s=row(),a=variable();return quote(stack(s,a,a),push(s,BOOL));});
  add('&& ||',()=>{const s=row();return quote(stack(s,BOOL,BOOL),push(s,BOOL));});
  add('not',()=>{const s=row();return quote(push(s,BOOL),push(s,BOOL));});
  add('dup',()=>{const s=row(),a=variable();return quote(push(s,a),stack(s,a,a));});
  add('drop',()=>{const s=row(),a=variable();return quote(push(s,a),s);});
  {const s=row(),a=variable();out.set('print',generalize(quote(push(s,a),s,effects([{name:'io',operation:'put',args:[]}]))));}
  add('nop',()=>{const s=row();return quote(s,s);});
  for(const [name,result] of [['int',INT],['float',FLOAT],['byte',BYTE]]){
    const s=row(),a=variable();requireClass('num',a);out.set(name,generalize(quote(push(s,a),push(s,result),effects([{name:'exn',args:[]}]))));
  }
  {const s=row();out.set('char',generalize(quote(push(s,INT),push(s,CHAR),effects([{name:'exn',args:[]}]))));}
  {const s=row(),c=variable(),k=variable(),latent=variable('effect-row');requireIterable(c,k,null,latent);requireClass('hash',k);const output=push(s,adt('dict',[k,INT]));out.set('counts',generalize(quote(push(s,c),output,effects([],[{row:latent,exclude:['cancel','break'],loop:true,breakOutput:output}]))));}
  {const s=row(),c=variable(),k=variable(),v=variable(),latent=variable('effect-row');requireIterable(c,tuple([k,v]),null,latent);requireClass('hash',k);const output=push(s,adt('dict',[k,v]));out.set('dict',generalize(quote(push(s,c),output,effects([],[{row:latent,exclude:['cancel','break'],loop:true,breakOutput:output}]))));}
  for(const kind of ['deque','heap']){
    const prefix=kind==='deque'?'q':'h';
    add('__empty'+kind[0].toUpperCase()+kind.slice(1),()=>{const s=row(),a=variable();return quote(s,push(s,adt(kind,[a])));});
    for(const suffix of (kind==='deque'?['push','pushFront','pop','popFront','popBack','peek','peekBack','length','isEmpty']:['push','pop','peek','length','isEmpty']))add(prefix+suffix,()=>{
      const s=row(),a=variable(),c=adt(kind,[a]);if(kind==='heap'&&['push','pop'].includes(suffix))requireClass('ord',a);
      return quote(suffix.startsWith('push')?stack(s,c,a):push(s,c),suffix.startsWith('push')?push(s,c):suffix.startsWith('pop')?stack(s,adt('option',[a]),c):push(s,suffix.startsWith('peek')?adt('option',[a]):suffix==='length'?INT:BOOL));
    });
  }
  for(const name of ['readRef','writeRef']){const s=row(),r=variable(),a=variable(),ref=adt('mutref',[r,a]);out.set(name,generalize(quote(name==='readRef'?push(s,ref):stack(s,ref,a),name==='readRef'?push(s,a):s,effects([{name:'borrowMut',args:[r]}]))));}
  add('vpush',()=>{const s=row(),a=variable();return quote(stack(s,list(a),a),push(s,list(a)));});
  for(const name of ['vpop','vpeek'])add(name,()=>{
    const s=row(),a=variable(),xs=list(a),result=push(s,adt('option',[a]));
    return quote(push(s,xs),name==='vpop'?push(result,xs):result);
  });
  add('__emptySet',()=>{const s=row(),a=variable();requireClass('hash',a);requireClass('eq',a);return quote(s,push(s,adt('set',[a])));});
  {const s=row(),a=variable();out.set('vreplicate',generalize(quote(stack(s,INT,a),push(s,list(a)),effects([{name:'exn',args:[]}]))));}
  {const s=row(),c=variable(),item=variable(),a=variable(),latent=variable('effect-row'),callback=variable('effect-row');requireIterable(c,item,null,latent);const output=push(s,list(a));out.set('vscan',generalize(quote(stack(s,c,a,quote(stack(EMPTY,a,item),push(EMPTY,a),callback)),output,effects([],[{row:latent,exclude:['cancel','break'],loop:true,breakOutput:output},{row:callback,exclude:['cancel','break'],loop:true,breakOutput:output}]))));}
  for(const name of ['sinsert','sremove','scontains','slength','sisEmpty'])add(name,()=>{
    const s=row(),a=variable(),set=adt('set',[a]);requireClass('hash',a);requireClass('eq',a);
    return quote(['sinsert','sremove','scontains'].includes(name)?stack(s,set,a):push(s,set),push(s,name==='scontains'||name==='sisEmpty'?BOOL:name==='slength'?INT:set));
  });
  add('values',()=>{const s=row(),k=variable(),v=variable();return quote(push(s,adt('dict',[k,v])),push(s,{tag:'stream',item:v,effects:effects()}));});
  for(const [name,item] of [['chars',CHAR],['bytes',BYTE]]) {
    add(name,()=>{const s=row();return quote(push(s,STRING),push(s,{tag:'stream',item,effects:effects()}));});
    add('v'+name,()=>{const s=row();return quote(push(s,STRING),push(s,list(item)));});
  }
  add('split',()=>{const s=row();return quote(stack(s,STRING,STRING),push(s,{tag:'stream',item:STRING,effects:effects()}));});
  add('toNum',()=>{const s=row();return quote(push(s,STRING),push(s,{tag:'adt',name:'option',args:[FLOAT]}));});
  for(const [name,type] of [['parseFloat',FLOAT],['parseInt',INT]]){const s=row();out.set(name,generalize(quote(push(s,STRING),push(s,type),effects([{name:'exn',args:[]}]))));}
  {const s=row(),c=variable(),latent=variable('effect-row');requireIterable(c,STRING,null,latent);
    out.set('join',generalize(quote(stack(s,c,STRING),push(s,STRING),effects([],[{row:latent,exclude:['cancel','break'],loop:true}]))));}
  for(const name of ['windows','chunks','chunkBy','groupBy']){
    const s=row(),source=variable(),item=variable(),key=variable(),latent=variable('effect-row'),callback=variable('effect-row');requireIterable(source,item,null,latent);
    if(name==='groupBy')requireClass('hash',key);
    const keyed=['chunkBy','groupBy'].includes(name),arg=keyed?quote(push(EMPTY,item),push(EMPTY,key),callback):INT;
    const result=name==='groupBy'?adt('dict',[key,list(item)]):{tag:'stream',item:name==='chunkBy'?tuple([key,{tag:'stream',item,effects:effects()}]):list(item),effects:effects([],[{row:latent},...(keyed?[{row:callback}]:[])])};
    if(name!=='groupBy')result.effects=effects([],[{row:result.effects,exclude:['cancel','break'],loop:true,breakOutput:EMPTY}]);
    const output=push(s,result),performed=name==='groupBy'?effects([],[{row:latent,exclude:['cancel','break'],loop:true,breakOutput:output},{row:callback,exclude:['cancel','break'],loop:true,breakOutput:output}]):keyed?effects():effects([{name:'exn',args:[]}]);
    out.set(name,generalize(quote(stack(s,source,arg),output,performed)));
  }
  for(const name of ['zip','vzip']){const s=row(),left=variable(),right=variable(),a=variable(),b=variable(),le=variable('effect-row'),re=variable('effect-row');requireIterable(left,a,null,le);requireIterable(right,b,null,re);const traversal=effects([],[{row:effects([],[{row:le},{row:re}]),exclude:['cancel','break'],loop:true,breakOutput:name==='zip'?EMPTY:push(s,list(tuple([a,b])))}]);const result=name==='zip'?{tag:'stream',item:tuple([a,b]),effects:traversal}:list(tuple([a,b]));out.set(name,generalize(quote(stack(s,left,right),push(s,result),name==='zip'?effects():traversal)));}
  add('show',()=>{const s=row(),a=variable();return quote(push(s,a),push(s,STRING));});
  add('swap',()=>{const s=row(),a=variable(),b=variable();return quote(stack(s,a,b),stack(s,b,a));});
  add('over',()=>{const s=row(),a=variable(),b=variable();return quote(stack(s,a,b),stack(s,a,b,a));});
  add('rot',()=>{const s=row(),a=variable(),b=variable(),c=variable();return quote(stack(s,a,b,c),stack(s,b,c,a));});
  add('resume',()=>{const s=row(),t=row();return quote(push(s,{tag:'continuation',input:s,output:t}),t);});
  add('call',()=>{const s=row(),t=row();return quote(push(s,quote(s,t)),t);});
  add('if',()=>{const s=row(),t=row(),q=quote(s,t);return quote(stack(s,BOOL,q,q),t);});
  add('when',()=>{const s=row();return quote(stack(s,BOOL,quote(s,s)),s);});
  add('while',()=>{const s=row(),t=row();s.keepNativePrefix=true;t.keepNativePrefix=true;return quote(stack(s,quote(s,push(t,BOOL)),quote(t,s)),t);});
  add('dip',()=>{const s=row(),t=row(),a=variable();return quote(stack(s,a,quote(s,t)),push(t,a));});
  add('compose',()=>{const r=row(),s=row(),t=row(),u=row();return quote(stack(r,quote(s,t),quote(t,u)),push(r,quote(s,u)));});
  {
    const s=row(),c=variable(),a=variable(),latent=variable('effect-row');requireIterable(c,a,null,latent);
    out.set('vector',generalize(quote(stack(s,c),stack(s,list(a)),effects([],[{row:latent,exclude:['cancel','break'],loop:true}]))));
  }
  {const s=row(),c=variable(),a=variable(),latent=variable('effect-row');requireIterable(c,a,null,latent);const output=push(s,adt('option',[a]));out.set('nth',generalize(quote(stack(s,c,INT),output,effects([],[{row:latent,exclude:['cancel','break'],loop:true,breakOutput:output}]))));}
  for(const name of combinationNames){
    const s=row(),c=variable(),a=variable(),latent=variable('effect-row');requireIterable(c,a,null,latent);
    const args=[c],deps=[{row:latent}];let item=list(a);
    if(name==='cartesianProduct'){const d=variable(),b=variable(),other=variable('effect-row');requireIterable(d,b,null,other);args.push(d);deps.push({row:other});item=tuple([a,b]);}
    else if(name!=='powerset')args.push(INT);
    const traversal=effects([],[{row:effects([],deps),exclude:['cancel','break'],loop:true,breakOutput:EMPTY}]);
    out.set(name,generalize(quote(stack(s,...args),push(s,{tag:'stream',item,effects:traversal}),effects(['powerset','cartesianProduct'].includes(name)?[]:[{name:'exn',args:[]}]))));
  }
  for(const name of ['reverse','sort','sortBy']) {
    const s=row(),c=variable(),a=variable(),key=name==='sortBy'?variable():a,latent=variable('effect-row');requireIterable(c,a,null,latent);
    const args=[c],dependencies=[{row:latent}];
    if(name==='sortBy'){const q=quote(stack(EMPTY,a),stack(EMPTY,key));args.push(q);dependencies.push({row:q.effects});}
    if(name!=='reverse')requireClass('ord',key);
    out.set(name,generalize(quote(stack(s,...args),push(s,list(a)),effects([],[{row:effects([],dependencies),exclude:['cancel','break'],loop:true}]))));
  }
  for(const name of ['max','min']){const s=row(),a=variable();requireClass('ord',a);out.set(name,generalize(quote(stack(s,a,a),push(s,a),effects())));}
  for(const name of ['maxi','mini','maxiBy','miniBy','all','any']){
    const s=row(),c=variable(),a=variable(),predicate=name==='all'||name==='any',key=name.endsWith('By')?variable():a,latent=variable('effect-row');requireIterable(c,a,null,latent);
    const args=[c],dependencies=[{row:latent}];if(!['maxi','mini'].includes(name)){const q=quote(stack(EMPTY,a),stack(EMPTY,predicate?BOOL:key));args.push(q);dependencies.push({row:q.effects});}
    if(!predicate)requireClass('ord',key);
    out.set(name,generalize(quote(stack(s,...args),push(s,predicate?BOOL:adt('option',[a])),effects([],[{row:effects([],dependencies),exclude:['cancel','break'],loop:true}]))));
  }
  for(const [name,mode] of transforms) {
    const s=row(),c=variable(),a=variable(),b=variable(),latent=variable('effect-row'),nested=variable('effect-row');requireIterable(c,a,null,latent);
    const inputs=[c],dependencies=[{row:latent}];let item=a;
    if(callbackTransform(mode)) {
      const q=quote(stack(EMPTY,a),stack(EMPTY,predicateTransform(mode)?BOOL:b));inputs.push(q);dependencies.push({row:q.effects});
      if(mode==='map')item=b;
      if(mode==='flatMap'){item=variable();requireIterable(b,item,null,nested);dependencies.push({row:nested});}
    } else if(mode==='flatten'){item=b;requireIterable(a,b,null,nested);dependencies.push({row:nested});}
    else inputs.push(INT);
    const traversal=effects([],[{row:effects([],dependencies),exclude:['cancel','break'],loop:true}]);
    const construction=effects(countTransform(mode)?[{name:'exn',args:[]}]:[]);
    const lazy=streamTransforms.has(name),result=lazy?{tag:'stream',item,effects:traversal}:list(item);
    out.set(name,generalize(quote(stack(s,...inputs),stack(s,result),lazy?construction:effects(construction.entries,[{row:effects([],dependencies),exclude:['cancel','break'],loop:true}]))));
  }
  out.set('each',eachEffect());
  add('vmap',()=>{const s=row(),a=variable(),b=variable(),c=variable();requireIterable(c,a);return quote(stack(s,c,quote(push(s,a),push(s,b))),push(s,list(b)));});
  add('vfilter',()=>{const s=row(),a=variable(),c=variable();requireIterable(c,a);return quote(stack(s,c,quote(push(s,a),push(s,BOOL))),push(s,list(a)));});
  add('fold',()=>{const s=row(),a=variable(),b=variable(),c=variable();s.keepNativePrefix=true;requireIterable(c,a);return quote(stack(s,c,b,quote(stack(s,b,a),push(s,b))),push(s,b));});
  add('cons',()=>{const s=row(),a=variable();return quote(stack(s,a,list(a)),push(s,list(a)));});
  add('Push ::',()=>{const s=row(),a=variable();return quote(stack(s,list(a),a),push(s,list(a)));});
  add('concat ++',()=>{const s=row(),a=variable();return quote(stack(s,list(a),list(a)),push(s,list(a)));});
  add('head',()=>{const s=row(),a=variable();return quote(push(s,list(a)),push(s,a));});
  add('tail',()=>{const s=row(),a=variable();return quote(push(s,list(a)),push(s,list(a)));});
  add('.. ..=',()=>{const s=row();return quote(stack(s,INT,INT),push(s,atom('range')));});
  add('range',()=>{const s=row();return quote(stack(s,INT,INT),push(s,list(INT)));});
  for(const scheme of out.values()){
    const seen=new Set(),walk=(type)=>{type=prune(type);if(seen.has(type))return;seen.add(type);const visit=(effect)=>{effect=prune(effect);for(const d of effect.dependencies||[]){if(d.loop&&!d.breakOutput)d.breakOutput=type.tag==='stream'?EMPTY:type.output||EMPTY;if(d.row)visit(d.row);}};if(type.effects)visit(type.effects);for(const child of children(type))walk(child);};walk(scheme.type);
  }
  return out;
}

export function missingOperands(nodes, found = []) {
  for(const node of nodes) {
    if(node.kind==='missing') found.push(node);
    else if(node.kind==='record')for(const f of node.fields) {if(f.body.length===1 && f.body[0].kind==='missing')found.push(f.body[0]);}
    else if(node.kind==='binary') {missingOperands(node.left,found);missingOperands(node.right,found);}
    else if(node.kind==='comparison-chain')node.operands.forEach(operand=>missingOperands(operand,found));
    else if(node.kind==='scope' && node.body.length===1) missingOperands(node.body,found);
  }
  return found;
}

const isMutableReference = type => type?.tag === 'adt' && type.name === 'mutref';
const indexUpdateExpansions=new WeakMap();
function stackItems(type) {
  const items=[];
  for(let t=prune(type);t.tag==='push';t=prune(t.rest))items.unshift(prune(t.item));
  return items;
}
function borrowScope(token,owner,reference,body) {
  return {...token,kind:'borrow',owner,reference,body};
}
function borrowEffects(type) {
  return stackItems(type.input).filter(isMutableReference).map(ref=>({name:'borrowMut',args:[prune(ref.args[0])]}));
}
export function ownedBorrowMethod(effect,method) {
  let input=effect.input;
  const args=[];
  for(let i=0;i<method.inputCount;i++){const arg=prune(input);args.unshift(prune(arg.item));input=arg.rest;}
  const [reference,...rest]=args,[region,receiver]=reference.args;
  const output=prune(effect.output);
  return {...effect,input:stack(input,receiver,...rest),
    output:method.name==='pop'?stack(output.rest,receiver,output.item):push(output,receiver),
    effects:effects([],[{row:effect.effects,excludeLoan:prune(region)}]),borrowedOriginal:effect,borrowedResultCount:method.name==='pop'?1:0};
}
function checkBorrowEscape(type,env,token) {
  const references=stackItems(type.input).filter(isMutableReference);
  for(const ref of references){
    const region=prune(ref.args[0]);
    const escapes=t=>containsRegion(t,region,prune);
    if(escapes(type.output)||references.some(other=>escapes(other.args[1]))||[...env.values()].some(s=>escapes(s.type)))
      throw new StaticTypeError('Borrowed capability escapes its function',token);
    if(effectView(type.effects).entries.some(e=>e.name!=='borrowMut'&&e.args.some(escapes)))
      throw new StaticTypeError('Borrowed capability escapes through an effect payload',token);
  }
}

class Inference {
  constructor(functions=builtinSchemes()) { this.effectSink=effects();this.functions=functions; this.globals=new Map(); this.cells=new Map(); this.bindings=new Map(); this.replacements=new Map();this.localFunctions=new Map();this.activeLoans=new Map();this.suspendedLoans=new Set();this.nextBorrowBinding=0; }
  borrowBinding() { return `@borrow${this.nextBorrowBinding++}`; }
  application(node) {
    const [head,...args]=node.body;
    if(!args.some(arg=>arg.kind==='borrow-argument'))return [...args,head];
    let body=[head];
    for(let i=args.length-1;i>=0;i--){
      const arg=args[i];
      if(arg.kind==='borrow-argument'){
        if(head.kind!=='word')throw new StaticTypeError('&variable requires a named function call',arg);
        const reference=this.borrowBinding();
        body=[borrowScope(arg,arg.owner,reference,[{...arg,kind:'word',value:reference},...body])];
      }else body.unshift(arg);
    }
    return body;
  }
  applyBorrowing(effect,current,node,env,bound,trace) {
    if(node.directBorrowCall)return this.apply(effect,current,node);
    const parameters=stackItems(effect.input);
    if(!parameters.some(isMutableReference))return this.apply(effect,current,node);
    requireStackDepth(current,parameters.length,node,effect.input);
    const owned=[],regions=new Set(),ordinary=[];
    let rest=current;
    for(let i=parameters.length-1;i>=0;i--){
      let argument;[rest,argument]=this.pop(rest,node);
      if(!isMutableReference(parameters[i])){ordinary.push(argument);continue;}
      argument=prune(argument);
      if(!isMutableReference(argument)){owned.unshift(i);continue;}
      const region=prune(argument.args[0]);
      if(regions.has(region))throw new StaticTypeError('Cannot pass the same mutable reference twice in one call',node);
      regions.add(region);
    }
    if(ordinary.some(arg=>[...regions].some(region=>containsRegion(arg,region,prune))))
      throw new StaticTypeError('An argument accesses the same mutable reference as a borrowed parameter',node);
    if(!owned.length)return this.apply(effect,current,node);
    const word=value=>({kind:'word',value,file:node.file,line:node.line,col:node.col});
    const bind=(names,mutable)=>({...node,kind:'bind',names,mutable,patterns:names.map(word)});
    const names=parameters.map(()=>this.borrowBinding());
    const references=new Map(owned.map(i=>[i,this.borrowBinding()]));
    const call=[...names.map((name,i)=>word(references.get(i)||name)),{...node,directBorrowCall:true}];
    const scoped=owned.reduceRight((body,i)=>[borrowScope(node,names[i],references.get(i),body)],call);
    const outputs=stackItems(effect.output).map(()=>this.borrowBinding());
    const body=[bind(names,names.map((_,i)=>references.has(i))),...scoped];
    if(!isBottom(effect.output)){
      if(outputs.length)body.push(bind(outputs,outputs.map(()=>false)));
      body.push(...owned.map(i=>word(names[i])),...outputs.map(word));
    }
    const effectStart=this.effectSink.dependencies.length;
    const output=this.sequence(body,current,new Map(env),bound);
    if(trace){
      trace.borrowCall=body;
      trace.effect=quote(current,output,effects([],this.effectSink.dependencies.slice(effectStart)));
    }
    return output;
  }
  block(nodes,input,env,bound) {
    const parent=this.effectSink;this.effectSink=effects();
    try {const output=this.sequence(nodes,input,env,bound);return quote(input,output,this.effectSink);} finally {this.effectSink=parent;}
  }
  labeledBlock(nodes,input,env,key,token) {
    if(!key)return this.block(nodes,input,env);
    const scope=new Map(env);scope.set(key,mono(atom('effect-label')));
    const type=this.block(nodes,input,scope);
    type.effects=effects([],[{row:type.effects,blockLabel:key}]);
    const escape=t=>mentionsLabel(t,key);
    const payloadEscape=effectView(type.effects).entries.some(e=>e.args.some(escape));
    if(escape(type.output)||payloadEscape||[...this.cells.values()].some(escape)||[...env.values()].some(s=>escape(s.type)))
      throw new StaticTypeError('Effect label escapes its block: '+(token?.labelName||key),token);
    return type;
  }
  localEffect(name,body,env,token) {
    const local=new Map(env),unknown=quote(row(),row(),effects());
    local.set(name,{...generalize(unknown),callable:true});
    const input=row(),candidate=this.block(body,input,new Map(local));
    local.set(name,{type:candidate,vars:sharedRows(candidate),callable:true});
    const checked=row();unify(candidate,this.block(body,checked,new Map(local)),token);
    checkBorrowEscape(candidate,env,token);
    const scheme=generalize(candidate,envFree(env));
    defaultNumericLiterals(scheme.vars,token);
    return {...scheme,callable:true};
  }
  declare(env,name,type,mutable,node) {
    if(this.constructors?.has(name))throw new StaticTypeError(`Cannot shadow constructor: ${name}`,node);
    if(env.locals.has(name)) throw new StaticTypeError(`Variable already declared: ${name}`,node);
    if(env===this.rootEnv && this.functions.has(name)) throw new StaticTypeError(`Global variable conflicts with function: ${name}`,node);
    env.locals.add(name);
    const excluded=envFree(env);
    for(const v of this.excluded || []) excluded.add(v);
    if(mutable)weakEffects(type);
    for(const v of free(type))if(v.numericLiterals||hasRelationEvidence(activeClasses.get('num'),[v]))excluded.add(v);
    env.set(name,mutable ? {...mono(type),mutable:true,cellKey:ownerIdentity(node,name)} : generalize(type,excluded));
  }
  indexUpdateBody(node,env) {
    if(!node.indexed||this.probingIndexUpdate)return node.body;
    const [owner,path]=node.body[0].body;
    const {cellKey}=env.get(owner.value);
    const [index,replacement]=path.fields.map(field=>field.body);
    const method=path.path[0].optional?'tryUpdateAt':'updateAt';
    const methods=this.definitions.methods;
    if(!methods.get(method)?.indexUpdate||!methods.get('at')?.specialIndex||!methods.get('setAt')?.specialIndex||
      env.has(method)||['at','setAt',method].some(name=>this.definitions.has(name)))return node.body;
    const detach=scheme=>{
      const bindings=new Map();
      const type=instantiate({type:scheme.type,vars:free(scheme.type)},false,bindings,false);
      return {...scheme,type,vars:new Set([...scheme.vars].map(v=>bindings.get(prune(v))).filter(Boolean))};
    };
    const detachedFunctions=new Map();
    const functions={
      has:name=>this.functions.has(name),
      get:name=>{
        if(!detachedFunctions.has(name))detachedFunctions.set(name,detach(this.functions.get(name)));
        return detachedFunctions.get(name);
      }
    };
    const trial=new Inference(functions);
    Object.assign(trial,{definitions:this.definitions,unavailable:this.unavailable,constructors:this.constructors,
      dataTypes:this.dataTypes,effects:this.effects,probingIndexUpdate:true});
    const scope=new Map([...env].map(([name,scheme])=>[name,detach(scheme)]));
    const item=variable(),input=push(EMPTY,item);
    try {
      const callback=trial.block(replacement,input,scope);
      if(isBottom(callback.output))return node.body;
      unify(callback.output,input,path);
      const effects=effectView(callback.effects);
      if(effects.accesses.has(cellKey)||mentionsAccess(callback.output,cellKey)||
        effects.entries.some(e=>e.args.some(arg=>mentionsAccess(arg,cellKey))))return node.body;
      // Row-valued effects can observe the surrounding stack.
      if(effects.tails.size||effects.entries.some(e=>['break','cancel'].includes(e.name)||e.args.some(a=>sortOf(prune(a))==='row')))return node.body;
    } catch(error) {
      if(error instanceof StaticTypeError)return node.body;
      throw error;
    }
    if(!indexUpdateExpansions.has(node))indexUpdateExpansions.set(node,
      [owner,{...path,kind:'scope',single:true,body:index},
        {...path,kind:'quote',body:replacement},{...path,kind:'word',value:method}]);
    return indexUpdateExpansions.get(node);
  }
  pop(current, token) {
    if(isBottom(current))return [BOTTOM,variable()];
    const rest=row(),item=variable();
    if(['empty','rigid'].includes(prune(current).tag))requireStackDepth(current,1,token);
    unify(current,push(rest,item),token); return [rest,item];
  }
  traceVariable(token,type) {
    if(!this.trace||!token||(token.sourceName||token.value).startsWith('@'))return;
    (this.trace.variableTypes??=new Map()).set(token,type);
  }
  apply(effect,current,token) {
    effect=prune(effect);
    checkNeverPromises(current,effect.input,token);
    checkEffectPromises(current,effect.input,token);
    const output=row();
    try{unify(effect,quote(current,output),token);}
    catch(error){
      if(error instanceof StackShapeError&&!error.kind)requireStackDepth(current,stackItems(effect.input).length,token,effect.input);
      throw error;
    }
    this.effectSink.dependencies.push({row:effect.effects,...(this.unavailable&&token?{sourceToken:token}:{})});
    return isBottom(output)?BOTTOM:output;
  }
  single(nodes,env,bound,token) {
    const result=this.sequence(nodes,EMPTY,new Map(env),bound),value=variable();
    if(isBottom(result))return BOTTOM;
    try { unify(result,push(EMPTY,value),token); }
    catch(error) { throw new StaticTypeError(`Binary operand must consume 0 and produce 1 value. ${error.message}`,token); }
    return value;
  }
  sequence(nodes,current,env,bound=new Map()) {
    const protectedBefore=activeProtected;
    try{return this.sequenceCore(nodes,current,env,bound);}finally{activeProtected=protectedBefore;}
  }
  sequenceCore(nodes,current,env,bound=new Map()) {
    const entry=current;
    env.locals ??= new Set();
    bound.references ??= new Map();
    let lastConsumer;
    try{for(const node of nodes) {
      if(isBottom(current))break;
      if(this.editorInitializers?.nodes===nodes)this.editorInitializers.recovery.initializer=node;
      activeProtected=envFree(env);
      const trace=this.trace ? {input:current,env:new Map(env)} : null;
      const trackStack=this.unavailable&& !['application','scope'].includes(node.kind);
      const before=trackStack?stackItems(current).length:0,tail=trackStack?stackTail(current):null;
      if(node.kind==='word'&&node.value==='borrowMut')throw new StaticTypeError('borrowMut is a protected capability effect and cannot be performed directly',node);
      if(node.kind==='word' && node.target && (!this.effects.has(node.value)||env.has(node.value)))throw new StaticTypeError('Only effect operations can have a target label; shadowed operations cannot be targeted',node);
      if(node.kind==='capture') {
        if(node.slots.length) {
          const count=Math.max(...node.slots.map(s=>s.index))+1,values=[];
          requireStackDepth(current,count,node.slots.find(s=>s.index===count-1));
          for(let i=0;i<count;i++){let value;[current,value]=this.pop(current,node.slots[0]);values.push(value);}
          for(const s of node.slots){bound.references.set(s,values[s.index]);if(s.capturedName)env.set(s.capturedName,mono(values[s.index]));}
          const removed=new Set(node.slots.filter(s=>!s.peek).map(s=>s.index));
          for(let i=count-1;i>=0;i--)if(!removed.has(i))current=push(current,values[i]);
        }
      } else if(node.kind==='reference') {
        if(!bound.references.has(node))throw new StaticTypeError('Stack reference binding may be skipped by a comparison chain',node);
        const type=bound.references.get(node);
        this.traceVariable(node,type);
        current=push(current,type);
      }
      else if(node.kind==='label') {
        const parent=this.effectSink,local=effects(),scope=new Map(env);scope.set(node.key,mono(atom('effect-label')));this.effectSink=local;
        try {current=this.sequence(node.body,current,scope,bound);}finally{this.effectSink=parent;}
        if(effectView(local).entries.some(e=>e.target===node.key))throw new StaticTypeError('Label does not handle the targeted effect: '+node.name,node);
        if(mentionsLabel(current,node.key)||[...this.cells.values()].some(t=>mentionsLabel(t,node.key))||[...env.values()].some(s=>s.type&&mentionsLabel(s.type,node.key)))throw new StaticTypeError('Effect label escapes its handler: '+node.name,node);
        parent.dependencies.push({row:local});if(trace)trace.labelEnv=scope;
      }
      else if(node.kind==='mask') {
        if(node.operation==='borrowMut')throw new StaticTypeError('Borrow effects cannot be masked',node);
        if(!this.effects.has(node.operation))throw new StaticTypeError('Unknown effect operation: '+node.operation,node);
        const parent=this.effectSink,local=effects();this.effectSink=local;
        try {current=this.sequence(node.body,current,new Map(env),bound);}finally{this.effectSink=parent;}
        parent.dependencies.push({row:local,mask:node.operation,target:node.target});
      }
      else if(node.kind==='application') {
        const body=this.application(node);if(trace)trace.application=body;
        current=this.sequence(body,current,env,bound);
      }
      else if(node.kind==='borrow-argument')throw new StaticTypeError('&variable is only allowed as a direct function argument',node);
      else if(node.kind==='literal'){const type=typeof node.value==='number'?((node.numericKind==='float'||!Number.isInteger(node.value))?FLOAT:{...variable(),numericLiterals:[node.numberSource??String(node.value)]}):this.value(node.value,node);current=push(current,type);if(typeof node.value==='number'&&node.numericKind!=='float'&&Number.isInteger(node.value))this.effectSink.dependencies.push({literalType:type});}
      else if(node.kind==='interpolation') {
        const values=[];for(const f of node.fields.filter(f=>f.empty)){let value;[current,value]=this.pop(current,node);values.unshift(value);}
        let index=0;const formatTypes=[],formatEffects=[];
        for(const f of node.fields){
          const value=f.empty?values[index++]:this.single(f.body,env,bound,node);
          if(isBottom(value)){current=BOTTOM;break;}
          const show=instantiate(this.functions.get('show'));unify(show,quote(push(EMPTY,value),push(EMPTY,STRING)),node);
          this.effectSink.dependencies.push({row:show.effects});formatTypes.push(value);formatEffects.push(show);
        }
        if(trace){trace.formatTypes=formatTypes;trace.formatEffects=formatEffects;}
        if(!isBottom(current))current=push(current,STRING);
      }
      else if(node.kind==='missing') {
        if(bound.has(node)) current=push(current,bound.get(node));
        else {const [rest,value]=this.pop(current,node);current=push(rest,value);}
      } else if(node.kind==='bind') {
        const values=[];
        requireStackDepth(current,node.patterns.length,node);
        for(let i=0;i<node.patterns.length;i++){let value;[current,value]=this.pop(current,node);values.unshift(value);}
        const matched=new Map();node.patterns.forEach((p,i)=>this.pattern(p,values[i],matched));
        const fields=node.names.map(name=>matched.get(name).type);
        this.excluded=new Set([...free(current),...free(entry)]);
        node.names.forEach((name,i)=>this.declare(env,name,fields[i],node.mutable[i],node));
        this.bindings.set(node,fields);
      } else if(node.kind==='local-function') {
        if(env.locals.has(node.name))throw new StaticTypeError(`Variable already declared: ${node.name}`,node);
        if(env===this.rootEnv && this.functions.has(node.name))throw new StaticTypeError(`Global variable conflicts with function: ${node.name}`,node);
        if(this.constructors?.has(node.name))throw new StaticTypeError(`Cannot shadow constructor: ${node.name}`,node);
        const scheme=this.localEffect(node.name,node.body,env,node);
        env.locals.add(node.name);env.set(node.name,scheme);
        if(trace)trace.localEnv=new Map(env);
      } else if(node.kind==='update') {
        const names=node.names||[node.name],bindings=names.map(name=>{
          if(!env.has(name))throw new StaticTypeError(`Unknown variable: ${name}`,node);
          const binding=env.get(name);if(this.activeLoans.has(binding.cellKey))throw new StaticTypeError('Mutable variable is exclusively borrowed: '+name,node);if(binding.cellKey)(this.effectSink.accesses??=new Set()).add(binding.cellKey);if(!binding.mutable)throw new StaticTypeError(`Cannot assign to immutable variable: ${name}`,node);return binding;
        });
        node.targetTokens?.forEach((token,i)=>this.traceVariable(token,bindings[i].type));
        const initial=[];if(node.fromStack)for(const name of names){let value;[current,value]=this.pop(current,node);initial.unshift(value);}
        const effectStart=this.effectSink.dependencies.length;
        const body=this.indexUpdateBody(node,env);
        const output=this.sequence(body,node.updating?current:stack(EMPTY,...initial),new Map(env),bound);
        if(trace){
          trace.updateEffects=effects([],this.effectSink.dependencies.slice(effectStart));
          if(body!==node.body)trace.updateBody=body;
        }
        if(isBottom(output))current=BOTTOM;
        else {
          const values=names.map(()=>variable());
          if(node.updating){
            current=output;
            for(let i=values.length-1;i>=0;i--)[current,values[i]]=this.pop(current,node);
          }else {
            try{unify(output,stack(EMPTY,...values),node);}catch(error){throw new StaticTypeError(`Assignment operand must consume 0 and produce ${names.length} value(s). ${error.message}`,node);}
          }
          values.forEach((value,i)=>{checkNeverPromises(value,bindings[i].type,node);checkEffectPromises(value,bindings[i].type,node);unify(bindings[i].type,value,node);});
        }
      } else if(node.kind==='borrow') {
        const binding=env.get(node.owner);if(!binding)throw new StaticTypeError('Unknown borrow target: '+node.owner,node);
        const source=prune(binding.type),reborrow=!binding.mutable&&source.tag==='adt'&&source.name==='mutref';
        if(!binding.mutable&&!reborrow)throw new StaticTypeError('& requires a mutable variable or mutable reference',node);
        if(binding.mutable&&isMutableReference(source))throw new StaticTypeError('A mutable reference cannot itself be stored in a borrowed variable',node);
        if(this.activeLoans.has(binding.cellKey)||reborrow&&this.suspendedLoans.has(prune(source.args[0])))throw new StaticTypeError('Borrow target is already exclusively borrowed: '+node.owner,node);
        const region=loanRegion(),scope=new Map(env),parent=this.effectSink;scope.locals=new Set(env.locals);
        if(binding.cellKey)(parent.accesses??=new Set()).add(binding.cellKey);
        scope.set(node.reference,mono(adt('mutref',[region,reborrow?source.args[1]:binding.type])));
        this.traceVariable(node.ownerToken,binding.type);
        this.traceVariable(node.referenceToken,scope.get(node.reference).type);
        const local=effects();this.effectSink=local;if(binding.cellKey)this.activeLoans.set(binding.cellKey,region);if(reborrow)this.suspendedLoans.add(prune(source.args[0]));
        try {
          current=this.sequence(node.body,current,scope,bound);
          const escapes=t=>containsRegion(t,region,prune);
          if(escapes(current)||[...env.values()].some(s=>escapes(s.type))||[...this.cells.values()].some(escapes))throw new StaticTypeError('Borrowed capability escapes its region',node);
          const payload=effectView(local).entries.some(e=>e.name!=='borrowMut'&&e.args.some(t=>escapes(t)||binding.cellKey&&mentionsAccess(t,binding.cellKey)));
          if(payload)throw new StaticTypeError('Borrowed capability escapes through an effect payload',node);
          if(trace){trace.borrowRegion=region;trace.borrowOwner=binding.cellKey;trace.borrowEnv=scope;}
        } finally {this.effectSink=parent;if(binding.cellKey)this.activeLoans.delete(binding.cellKey);if(reborrow)this.suspendedLoans.delete(prune(source.args[0]));}
        const parentRegion=reborrow?prune(source.args[0]):null;
        if(parentRegion)parent.dependencies.push({row:effects([{name:'borrowMut',args:[parentRegion]}])});
        parent.dependencies.push({row:local,excludeLoan:region,loanOwner:binding.cellKey,suspendedLoan:parentRegion,token:node});
      } else if(node.kind==='scope') {
        if(node.single){
          const value=this.single(node.body,env,bound,node);
          current=isBottom(value)?BOTTOM:push(current,value);
        }else current=this.sequence(node.body,current,new Map(env),bound);
      }
      else if(node.kind==='case') {
        const output=row();
        for(const branch of node.branches) {
          let trial=current;const args=[],local=new Map(env);
          for(const p of branch.patterns){let value;[trial,value]=this.pop(trial,p);args.unshift(value);}
          local.locals=new Set(patternNames(branch.patterns));
          branch.patterns.forEach((p,i)=>this.pattern(p,args[i],local));
          if(branch.guard){trial=this.sequence(branch.guard,trial,new Map(local));let flag;const at=this.unavailable?resultToken(branch.guard,branch.token):branch.token;[trial,flag]=this.pop(trial,at);unify(flag,BOOL,at);}
          unify(output,this.sequence(branch.body,trial,local),this.unavailable?resultToken(branch.body,branch.token):branch.token);
        }
        current=output;
      }
      else if(node.kind==='binary' || node.kind==='comparison-chain') {
        const holes=missingOperands([node]).filter(h=>!bound.has(h)),values=[];
        for(const hole of holes){let value;[current,value]=this.pop(current,node);values.unshift(value);}
        const bindings=new Map(bound);holes.forEach((h,i)=>bindings.set(h,values[i]));
        bindings.references=bound.references;
        if(trace)trace.operatorEffects=[];
        if(node.kind==='comparison-chain') {
          let left=this.single(node.operands[0],env,bindings,node);
          if(isBottom(left)){current=BOTTOM;if(trace){trace.output=current;this.trace.set(node,trace);}continue;}
          let guaranteed;
          for(let i=0;i<node.operators.length;i++) {
            const op=node.operators[i],right=this.single(node.operands[i+1],env,bindings,op);
            if(isBottom(right)){if(i===0)current=BOTTOM;break;}
            const effect=instantiate(this.functions.get(op.value));if(trace)trace.operatorEffects.push(effect);
            this.apply(effect,stack(EMPTY,left,right),op);
            left=right;
            if(i===0)guaranteed=new Set(bindings.references.keys());
          }
          // Captures in a short-circuited operand cannot supply references
          // after the chain, even when parentheses share a lexical clause.
          for(const key of bindings.references.keys())if(!guaranteed?.has(key))bindings.references.delete(key);
          if(!isBottom(current))current=push(current,BOOL);
        } else if(['&&','||'].includes(node.value)){
          const left=this.single(node.left,env,bindings,node),guaranteed=new Set(bindings.references.keys());
          if(isBottom(left)){current=BOTTOM;if(trace){trace.output=current;this.trace.set(node,trace);}continue;}
          if(node.value==='&&')unify(left,BOOL,node);
          else {const predicate=instantiate(this.functions.get('hasValue'));this.apply(predicate,stack(EMPTY,left),node);if(trace)trace.orElsePredicate=predicate;}
          const right=this.single(node.right,env,bindings,node);
          if(!isBottom(right))unify(right,left,node);
          if(node.value==='||'){const effect=instantiate(this.functions.get('||'));this.apply(effect,stack(EMPTY,left,left),node);if(trace)trace.operatorEffects.push(effect);}
          for(const key of bindings.references.keys())if(!guaranteed.has(key))bindings.references.delete(key);
          current=push(current,left);
        } else {
          const left=this.single(node.left,env,bindings,node),right=isBottom(left)?BOTTOM:this.single(node.right,env,bindings,node);
          if(isBottom(left)||isBottom(right)){current=BOTTOM;if(trace){trace.output=current;this.trace.set(node,trace);}continue;}
          const effect=instantiate(this.functions.get(node.value));if(trace)trace.operatorEffects.push(effect);
          const result=this.apply(effect,stack(EMPTY,left,right),node);
          const value=variable();unify(result,push(EMPTY,value),node);current=push(current,value);
        }
      } else if(node.kind==='record') {
        const holes=missingOperands([node]).filter(h=>!bound.has(h)),values=[];
        for(const h of holes){let value;[current,value]=this.pop(current,node);values.unshift(value);}
        const bindings=new Map(bound);bindings.references=bound.references;
        holes.forEach((h,i)=>bindings.set(h,values[i]));
        const fields=[];for(const f of node.fields){const value=this.single(f.body,env,bindings,node);if(isBottom(value)){current=BOTTOM;break;}fields.push([f.name,value]);}
        if(!isBottom(current))current=push(current,{...record(fields),...(node.moduleID?{moduleID:node.moduleID}:{})});
      } else if(node.kind==='field') {
        let value;[current,value]=this.pop(current,node);const item=variable();
        unify(value,record([[node.name,item]],variable('record-row')),node);current=push(current,item);
      } else if(node.kind==='tuple') {
        let result=prune(this.sequence(node.body,EMPTY,new Map(env),bound));const items=[];
        while(result.tag==='push'){items.unshift(result.item);result=prune(result.rest);}
        if(isBottom(result))current=BOTTOM;else {unify(result,EMPTY,node);current=push(current,tuple(items));}
      } else if(node.kind==='dict'){const key=variable(),value=variable();for(let j=0;j<node.fields.length;j+=2){unify(key,this.single(node.fields[j].body,env,bound,node),node);unify(value,this.single(node.fields[j+1].body,env,bound,node),node);}requireClass('hash',key,node);current=push(current,adt('dict',[key,value]));
      } else if(node.kind==='path-update') {
        let original;[current,original]=this.pop(current,node);
        const ambient=current,optional=node.path.some(part=>part.optional);
        const args=node.fields.slice(0,-1).map(f=>this.single(f.body,env,bound,node));
        if(args.some(isBottom)){current=BOTTOM;}else {
          const replace=(type,depth)=>{
            if(depth===node.path.length){
              if(!node.updating)return this.single(node.fields.at(-1).body,env,bound,node);
              const result=this.sequence(node.fields.at(-1).body,push(ambient,type),new Map(env));
              if(isBottom(result))return optional?type:BOTTOM;
              let item;[current,item]=this.pop(result,node);
              if(optional)unify(current,ambient,node);
              return item;
            }
            const part=node.path[depth],item=variable();
            if(part.kind==='field') {
              const tail=variable('record-row');unify(type,record([[part.name,item]],tail),node);
              const result=replace(item,depth+1);return isBottom(result)?BOTTOM:{...record([[part.name,result]],tail),...(prune(type).moduleID?{moduleID:prune(type).moduleID}:{})};
            }
            if(part.kind==='tuple-index') {
              const items=Array.from({length:part.index+1},()=>variable()),tail=variable('tuple-row');
              unify(type,tuple(items,tail),node);const result=replace(items[part.index],depth+1);return isBottom(result)?BOTTOM:tuple(items.map((item,i)=>i===part.index?result:item),tail);
            }
            const get=instantiate(this.functions.get('at'));
            unify(get,quote(stack(EMPTY,type,args[part.argument]),push(EMPTY,item)),node);
            const result=replace(item,depth+1),never=isBottom(result);
            this.effectSink.dependencies.push({row:get.effects,...(part.optional||node.defaulting?{exclude:['exn']}:{})});
            const setter=this.definitions.methods.get('setAt');
            const set=never?null:instantiate(this.functions.get('setAt'));
            const ownedSet=set&&setter?.borrowedReceiver?ownedBorrowMethod(set,setter):set;
            if(ownedSet){
              unify(ownedSet,quote(stack(EMPTY,type,args[part.argument],result),push(EMPTY,type)),node);
              this.effectSink.dependencies.push({row:ownedSet.effects});
            }
            if(trace){trace.indexPaths??=[];trace.indexPaths[depth]={get,set:ownedSet};}
            return never?BOTTOM:type;
          };
          const result=replace(original,0);
          if(optional&&node.updating&&!isBottom(result))unify(original,result,node);
          current=isBottom(result)?BOTTOM:push(current,result);
        }
      } else if(node.kind==='list-index') {
        if(node.optional && !isStandardOption({dataTypes:this.dataTypes,constructors:this.constructors}))throw new StaticTypeError('Optional indexing requires data option a = None | Some a',node);
        let value;[current,value]=this.pop(current,node);const item=variable();
        const indices=node.sliceMethod?node.fields.map(f=>this.single(f.body,env,bound,node)):[this.single(node.body,env,bound,node)];
        if(indices.some(isBottom))current=BOTTOM;
        else {
          const get=instantiate(this.functions.get(node.sliceMethod||'at'));unify(get,quote(stack(EMPTY,value,...indices),push(EMPTY,node.sliceMethod?value:item)),node);
          if(trace)trace.indexGet=get;
          this.effectSink.dependencies.push({row:get.effects,...(node.optional?{exclude:['exn']}:{})});
          current=push(current,node.sliceMethod?value:node.optional?adt('option',[item]):item);
        }
      } else if(node.kind==='tuple-index') {
        let value;[current,value]=this.pop(current,node);
        const items=Array.from({length:node.index+1},()=>variable());
        unify(value,tuple(items,variable('tuple-row')),node);current=push(current,items[node.index]);
      } else if(node.kind==='list') {
        let result=prune(this.sequence(node.body,EMPTY,new Map(env),bound));
        const item=variable();
        while(result.tag==='push'){unify(item,result.item,node);result=prune(result.rest);}
        if(isBottom(result))current=BOTTOM;else {unify(result,EMPTY,node);current=push(current,list(item));}
      } else if(node.kind==='quote') {
        const captured=[...envFree(env)].filter(v=>v.sort!=='row'),input=row(),type=this.labeledBlock(node.body,input,new Map(env),node.blockLabel,node);
        quotationSources.set(type,node);
        if(captured.length)type.captures=captured;
        current=push(current,type);
      } else if(!node.intrinsicReference&&env.has(node.value)) {
        const scheme=env.get(node.value),type=instantiate(scheme);
        if(this.activeLoans.has(scheme.cellKey))throw new StaticTypeError('Mutable variable is exclusively borrowed: '+node.value,node);
        if(scheme.cellKey)(this.effectSink.accesses??=new Set()).add(scheme.cellKey);
        this.effectSink.dependencies.push({borrowType:type});
        if(scheme.callable){if(trace)trace.effect=type;current=this.applyBorrowing(type,current,node,env,bound,trace);}
        else {
          this.traceVariable(node,type);
          current=push(current,type);
        }
        if(node.ephemeral){env.delete(node.value);env.locals?.delete(node.value);}
      }
      else if(node.value==='fromYield') {
        let body;[current,body]=this.pop(current,node);const expected=quote(EMPTY,row());unify(body,expected,node);
        const item=variable(),op=this.effects.get('yield');
        if(!op || op.inputCount!==1 || op.outputCount!==0 || op.never || op.parameters.length!==1)throw new StaticTypeError('fromYield requires effect yield a : a ->',node);
        const params=new Map(),signature=syntaxType(op.syntax,params);unify(prune(signature.input).item,item,node);
        const view=effectView(expected.effects);
        for(const entry of view.entries.filter(e=>(e.operation||e.name)==='yield' && (e.target?e.target===node.handlerLabel:!e.skip)))unify(item,entry.args[0],node);
        
        const result={tag:'stream',item,effects:effects([],[{row:expected.effects,exclude:['yield'],yieldItem:item,label:node.handlerLabel}])};
        if(trace)trace.bodyType=expected;
        current=push(current,result);
      }
      else if(node.value==='handle') {
        let handlers,body;[current,handlers]=this.pop(current,node);[current,body]=this.pop(current,node);
        const answer=row(),expectedBody=quote(EMPTY,answer);unify(body,expectedBody,node);
        const residual=effects([],[{row:expectedBody.effects,handlers,label:node.handlerLabel}]);
        const expectedHandlers=requireHandlers(handlers,answer,node,residual);
        this.effectSink.dependencies.push({row:residual},{handlers,handlerEffects:true,body:expectedBody.effects,label:node.handlerLabel});
        if(trace){trace.handlers=expectedHandlers;trace.bodyType=expectedBody;}
        current=concatRows(current,answer);
      }
      else if(this.unavailable?.has(node.value))throw new UnavailableType('Type unavailable for '+node.value,node);
      else if(this.functions.has(node.value)) {
        if(['maxi','mini','maxiBy','miniBy','nth','pop','peek','vpop','vpeek'].includes(node.value)&&!isStandardOption({dataTypes:this.dataTypes,constructors:this.constructors}))throw new StaticTypeError(node.value+' requires data option a = None | Some a',node);
        if(node.value==='toNum' && !isStandardOption({dataTypes:this.dataTypes,constructors:this.constructors}))throw new StaticTypeError('toNum requires data option a = None | Some a',node);
        if((['each','vmap','vfilter','fold','sortBy','maxiBy','miniBy','all','any','while','when','chunkBy','groupBy'].includes(node.value)||transforms.has(node.value))) {
          const adapt=(type)=>{type=prune(type);if(type.tag!=='quote'||!isBottom(type.output))return type;
            return {...type,output:row(),originalNever:true};
          };
          const top=prune(current);if(top.tag==='push'){current=push(top.rest,adapt(top.item));if(node.value==='while'){const rest=prune(top.rest);if(rest.tag==='push')current=push(push(rest.rest,adapt(rest.item)),prune(current).item);}}
          if(trace)trace.input=current;
        }
        if(node.value==='while') {
          const top=prune(current),rest=top.tag==='push'?prune(top.rest):null,condition=rest?.tag==='push'?prune(rest.item):null;
          if(condition?.tag==='quote' && effectView(condition.effects).entries.some(e=>(e.operation||e.name)==='cancel' && (e.target?e.target===node.handlerLabel:!e.skip)))unify(condition.output,push(condition.input,BOOL),node);
        }
        let effect=instantiate(this.functions.get(node.value));const before=current;
        const method=this.definitions?.methods.get(node.value);
        if(method?.borrowedReceiver){
          let argument=current;
          for(let i=0;i<method.inputCount;i++){
            let value;[argument,value]=this.pop(argument,node);
            if(i===method.inputCount-1&&!isMutableReference(prune(value)))effect=ownedBorrowMethod(effect,method);
          }
        }
        if(node.target)effect.effects=effects(effectView(effect.effects).entries.map(e=>({...e,target:node.target})));
        if(node.handlerLabel){for(const dependency of effect.effects?.dependencies||[])if(dependency.loop)dependency.label=node.handlerLabel;const output=prune(effect.output);if(output.tag==='push' && prune(output.item).tag==='stream')for(const d of prune(output.item).effects.dependencies||[])if(d.loop)d.label=node.handlerLabel;}
        if(trace)trace.effect=effect;
        current=this.definitions?.has(node.value)||method&&!effect.borrowedOriginal
          ?this.applyBorrowing(effect,current,node,env,bound,trace)
          :this.apply(effect,current,node);
        if(this.effects.has(node.value)&&!this.effects.get(node.value).rowParameters?.length)for(const v of free(effect.input))if(v.numericLiterals)unify(v,INT,node);
        if(['sort','sortBy','maxi','mini','maxiBy','miniBy','max','min','hpush','hpop'].includes(node.value)) {
          const input=prune(before),key=node.value==='hpush'?input.item:node.value==='hpop'?prune(input.item).args[0]:['sortBy','maxiBy','miniBy'].includes(node.value)?prune(prune(input.item).output).item:node.value==='sort'?prune(prune(current).item).item:['max','min'].includes(node.value)?prune(current).item:prune(prune(current).item).args[0];
          const comparison=instantiate(this.functions.get('<'));
          unify(comparison,quote(stack(EMPTY,key,key),stack(EMPTY,BOOL)),node);
          this.effectSink.dependencies.push(['max','min','hpush','hpop'].includes(node.value)?{row:comparison.effects}:{row:comparison.effects,exclude:['cancel','break'],loop:true,breakOutput:effect.output,label:node.handlerLabel});
          if(trace)trace.comparison=comparison;
        }
        if(node.value==='while') {
          const input=prune(before),rest=input.tag==='push'?prune(input.rest):null,condition=rest?.tag==='push'?prune(rest.item):null;
          if(condition?.tag==='quote' && isBottom(condition.output) && !effectView(condition.effects).entries.some(e=>['cancel','break'].includes(e.name))){current=BOTTOM;effect.output=BOTTOM;}
        }
      }
      else throw new StaticTypeError(`Unknown word: ${node.value}`,node);
      const observed=effectView(this.effectSink);
      if([...observed.accesses||[]].some(owner=>this.activeLoans.has(owner)))throw new StaticTypeError('A call accesses an exclusively borrowed variable',node);
      if(observed.entries.some(e=>e.name==='borrowMut'&&this.suspendedLoans.has(prune(e.args[0]))))throw new StaticTypeError('Parent mutable reference is suspended during reborrow',node);
      if(trace) { trace.output=current;this.trace.set(node,trace); }
      if(trackStack){
        const after=stackItems(current).length;
        if(tail===stackTail(current)&&before!==after)
          lastConsumer=after<before?{token:node,message:`This term reduced the stack from ${before} to ${after} values.`}:null;
      }
    }}catch(error){
      if(error instanceof StackShapeError&&error.kind==='input'&&!error.checkedConsumer){
        error.checkedConsumer=true;
        if(lastConsumer&&!error.related.length)error.related.push(lastConsumer);
      }
      throw error;
    }
    return current;
  }
  value(value,token) {
    if(this.hostTypes?.has(value))return instantiate(generalize(this.hostTypes.get(value)));
    if(value?.kind==='cell') {
      if(!this.cells.has(value)) {
        const type=variable(); this.cells.set(value,type);
        if(value.staticType) {
          for(const v of free(value.staticType)) if(!this.replacements.has(v)) this.replacements.set(v,variable(v.sort));
          unify(type,clone(value.staticType,this.replacements),token);
        }
        // Revalidate closures too: redefining a referenced function must not
        // invalidate the saved type of a mutable quotation.
        unify(type,this.value(value.value,token),token);
      }
      return this.cells.get(value);
    }
    if(value?.kind==='effect-label')return atom('effect-label');
    if(value?.kind==='stream') {
      if(value.mode==='dict-values'){const k=variable(),v=variable();unify(this.value(value.source,token),adt('dict',[k,v]),token);return {tag:'stream',item:v,effects:effects()};}
      if(value.mode==='snapshot'){const item=variable();for(const v of value.items)unify(item,this.value(v,token),token);return {tag:'stream',item,effects:effects()};}
      if(value.mode==='partition'){
        const item=variable(),key=variable(),latent=variable('effect-row'),deps=[{row:latent}];requireIterable(this.value(value.source,token),item,token,latent);
        if(value.operation==='chunkBy'){const block=this.value(value.block,token);unify(block,quote(push(EMPTY,item),push(EMPTY,key)),token);deps.push({row:block.effects});}
        return {tag:'stream',item:value.operation==='chunkBy'?tuple([key,{tag:'stream',item,effects:effects()}]):list(item),effects:effects([],[{row:effects([],deps),exclude:['cancel','break'],loop:true,breakOutput:EMPTY,label:value.label?.key}])};
      }
      if(value.mode==='zip'){const a=variable(),b=variable(),le=variable('effect-row'),re=variable('effect-row');requireIterable(this.value(value.left,token),a,token,le);requireIterable(this.value(value.right,token),b,token,re);return {tag:'stream',item:tuple([a,b]),effects:effects([],[{row:effects([],[{row:le},{row:re}]),exclude:['break','cancel'],breakOutput:EMPTY,loop:true,label:value.label?.key}])};}
      if(value.mode==='combinatorial'){
        const a=variable(),latent=variable('effect-row'),deps=[{row:latent}];requireIterable(this.value(value.source,token),a,token,latent);let item=list(a);
        if(value.operation==='cartesianProduct'){const b=variable(),other=variable('effect-row');requireIterable(this.value(value.right,token),b,token,other);deps.push({row:other});item=tuple([a,b]);}
        return {tag:'stream',item,effects:effects([],[{row:effects([],deps),exclude:['cancel','break'],loop:true,breakOutput:EMPTY}])};
      }
      if(value.mode==='split')return {tag:'stream',item:STRING,effects:effects()};
      if(value.mode==='chars'||value.mode==='bytes')return {tag:'stream',item:value.mode==='chars'?CHAR:BYTE,effects:effects()};
      if(value.mode==='fromYield') {const block=this.value(value.block,token),item=variable();unify(block,quote(EMPTY,row()),token);for(const e of effectView(block.effects).entries.filter(e=>(e.operation||e.name)==='yield' && (e.target?e.target===value.label?.key:!e.skip)))unify(item,e.args[0],token);return {tag:'stream',item,effects:effects([],[{row:block.effects,exclude:['yield'],label:value.label?.key}])};}
      const mode=value.mode,item=variable(),latent=variable('effect-row'),nested=variable('effect-row');requireIterable(this.value(value.source,token),item,token,latent);
      const deps=[{row:latent}];let result=item;
      if(callbackTransform(mode)) {const block=this.value(value.block,token),mapped=variable();unify(block,quote(stack(EMPTY,item),stack(EMPTY,predicateTransform(mode)?BOOL:mapped)),token);deps.push({row:block.effects});if(mode==='map')result=mapped;if(mode==='flatMap'){result=variable();requireIterable(mapped,result,token,nested);deps.push({row:nested});}}
      if(mode==='flatten'){result=variable();requireIterable(item,result,token,nested);deps.push({row:nested});}
      return {tag:'stream',item:result,effects:effects([],[{row:effects([],deps),exclude:['cancel','break'],breakOutput:EMPTY,label:value.label?.key}])};
    }
    if(value?.kind==='mutref')return adt('mutref',[value.region||loanRegion(),this.value(value.cell.value,token)]);
    if(value?.kind==='range')return atom('range');
    if(value?.kind==='tuple')return tuple(value.items.map(v=>this.value(v,token)));
    if(value?.kind==='set'){const item=variable();for(const [v] of dictEntries(value.data))unify(item,this.value(v,token),token);requireClass('hash',item,token);requireClass('eq',item,token);return adt('set',[item]);}
    if(['deque','heap'].includes(value?.kind)){const item=variable();for(const v of collectionItems(value))unify(item,this.value(v,token),token);return adt(value.kind,[item]);}
    if(value?.kind==='dict'){const key=variable(),item=variable();for(const [k,v] of dictEntries(value)){unify(key,this.value(k,token),token);unify(item,this.value(v,token),token);}return adt('dict',[key,item]);}
    if(value?.kind==='record')return {...record(Object.entries(value.fields).map(([k,v])=>[k,this.value(v,token)])),...(value.moduleID?{moduleID:value.moduleID}:{})};
    if(value?.kind==='scalar')return atom(value.type);
    if(typeof value==='number') return INT;
    if(typeof value==='boolean') return BOOL;
    if(typeof value==='string') return STRING;
    if(value?.kind==='adt') {
      const constructor=this.constructors.get(value.constructor);
      if(!constructor || constructor.typeName!==value.typeName || constructor.fields.length!==value.fields.length)
        throw new StaticTypeError(`Unknown or invalid constructor value: ${value.constructor}`,token);
      const {fields,result}=constructorTypes(constructor);
      fields.forEach((type,i)=>unify(type,this.value(value.fields[i],token),token));
      return result;
    }
    if(Array.isArray(value)){const item=variable();for(const x of value)unify(item,this.value(x,token),token);return list(item);}
    if(value?.kind==='local-function') {
      if(this.localFunctions.has(value))return this.localFunctions.get(value);
      const placeholder=quote(row(),row());this.localFunctions.set(value,placeholder);
      const env=new Map([...value.env].filter(([n])=>n!==value.name).map(([n,v])=>[n,this.scheme(v,token)]));
      const scheme=this.localEffect(value.name,value.body,env,token);unify(placeholder,scheme.type,token);return placeholder;
    }
    if(value?.kind==='closure') {
      const env=new Map([...value.env].map(([n,v])=>[n,this.scheme(v,token)]));
      const input=row(),parent=this.trace;
      if(this.quotations)this.trace=new Map();
      const type=this.labeledBlock(value.body,input,env,value.blockLabel,token||value.body[0]);
      if(this.quotations){this.quotations.set(value,{type,trace:this.trace});this.trace=parent;}
      return type;
    }
    throw new StaticTypeError('Unsupported host value',token);
  }
  pattern(pattern,type,env) {
    if(pattern.kind==='or-pattern') {
      const [left,right]=pattern.fields,other=new Map();
      this.pattern(left,type,env);
      this.pattern(right,type,other);
      for(const [name,binding] of other) {
        const shared=env.get(name);
        if(shared.mutable!==binding.mutable)throw new StaticTypeError('Or-pattern alternatives must agree on mutability',pattern);
        unify(shared.type,binding.type,pattern);
      }
    }
    else if(pattern.kind==='record-pattern') {
      const fields=pattern.fields.map(()=>variable());unify(type,record(pattern.keys.map((name,i)=>[name,fields[i]]),variable('record-row')),pattern);
      pattern.fields.forEach((p,i)=>this.pattern(p,fields[i],env));
    }
    else if(pattern.kind==='tuple-pattern') {
      const items=pattern.fields.map(()=>variable());unify(type,tuple(items),pattern);
      pattern.fields.forEach((p,i)=>this.pattern(p,items[i],env));
    }
    else if(pattern.kind==='literal')unify(type,typeof pattern.value==='number'?((pattern.numericKind==='float'||!Number.isInteger(pattern.value))?FLOAT:{...variable(),numericLiterals:[pattern.numberSource??String(pattern.value)]}):this.value(pattern.value,pattern),pattern);
    else if(pattern.kind==='concat-pattern') {
      const sequence=pattern.stringParts ? STRING : list(variable());
      unify(type,sequence,pattern);
      pattern.fields.forEach(p=>this.pattern(p,sequence,env));
    }
    else if(pattern.kind==='list-pattern' || pattern.kind==='push-pattern') {
      const item=variable();unify(type,list(item),pattern);
      pattern.fields.forEach((p,i)=>this.pattern(p,pattern.kind==='push-pattern' && i===0 ? list(item) : item,env));
    }
    else if(pattern.kind==='constructor') {
      const {fields,result}=constructorTypes(this.constructors.get(pattern.value));
      unify(type,result,pattern);
      pattern.fields.forEach((p,i)=>this.pattern(p,fields[i],env));
    } else if(pattern.value!=='_'){
      if(pattern.mutable)weakEffects(type);
      env.set(pattern.value,{...mono(type),...(pattern.mutable?{mutable:true,cellKey:ownerIdentity(pattern,pattern.value)}:{})});
      this.traceVariable(pattern,type);
    }
  }
  scheme(value,token) {
    const type=this.value(value,token),excluded=new Set();
    for(const t of this.cells.values()) for(const v of free(t)) excluded.add(v);
    return value?.kind==='cell' ? {...mono(type),mutable:true,cellKey:value} : {...generalize(type,excluded),...(value?.kind==='local-function'?{callable:true}:{})};
  }
}

function syntaxValue(syntax,parameters){const value=syntaxType(syntax,parameters);if(sortOf(prune(value))!=='value')throw new StaticTypeError('Stack row used as a value type');return value;}
function syntaxStack(nodes,parameters,base=row()){let result=base;for(const [i,node] of nodes.entries()){if(node.tag==='stack-row'){if(i)throw new StaticTypeError('Stack row must precede stack values');result=syntaxType(node,parameters);}else if(node.tag==='borrow-input')result=push(result,{...adt('mutref',[variable(),syntaxValue(node.item,parameters)]),borrowSyntax:true});else result=push(result,syntaxValue(node,parameters));}return result;}
function syntaxEffectRow(syntax,parameters,implicit=[]) {
  const result=effects([...implicit,...syntax.effects.map(e=>{
    const op=activeFamilies.get(e.name);if(!op)throw new StaticTypeError(`Unknown effect: ${e.name}`,e.token);
    if(e.args.length!==(op.parameters?.length||0))throw new StaticTypeError(`Effect ${e.name} requires ${op.parameters?.length||0} type arguments`,e.token);
    const args=e.args.map(t=>syntaxType(t,parameters));args.forEach((t,i)=>{if(sortOf(prune(t))!==(op.rowParameters?.includes(op.parameters[i])?'row':'value'))throw new StaticTypeError(`Wrong kind of argument for effect ${e.name}`,e.token);});return {name:e.name,args};
  })]);
  if(syntax.effectTail){
    if(!parameters.has(syntax.effectTail))parameters.set(syntax.effectTail,{...variable('effect-row'),explicitEffect:true});
    const tail=parameters.get(syntax.effectTail);if(sortOf(prune(tail))!=='effect-row')throw new StaticTypeError('Effect row parameter used as another kind of type');
    result.dependencies.push({row:tail});
  }
  return result;
}
function syntaxType(syntax,parameters) {
  if(syntax.tag==='effect-row')return syntaxEffectRow(syntax,parameters);
  if(syntax.tag==='stack-sequence')return syntaxStack(syntax.items,parameters,EMPTY);
  if(syntax.tag==='stack-row'){if(!parameters.has(syntax.name))parameters.set(syntax.name,row());const value=parameters.get(syntax.name);if(sortOf(prune(value))!=='row')throw new StaticTypeError('Stack row parameter used as another kind of type');value.keepNativePrefix=true;return value;}
  if(syntax.tag==='stream'){const block=syntaxType(syntax.block,parameters);return {tag:'stream',item:syntaxValue(syntax.item,parameters),effects:block.effects,effectBound:block.effectBound};}
  if(syntax.tag==='param') {
    if(!parameters.has(syntax.name))parameters.set(syntax.name,variable());
    const type=parameters.get(syntax.name);if(sortOf(prune(type))!=='value')throw new StaticTypeError('Record row parameter used as a value type');return type;
  }
  if(syntax.tag==='tuple') {
    let tail=TEND;
    if(syntax.tail){if(!parameters.has(syntax.tail))parameters.set(syntax.tail,variable('tuple-row'));tail=parameters.get(syntax.tail);if(sortOf(prune(tail))!=='tuple-row')throw new StaticTypeError('Tuple row parameter used as another kind of type');}
    return tuple(syntax.items.map(t=>syntaxValue(t,parameters)),tail);
  }
  if(syntax.tag==='record') {
    let tail=REMPTY;
    if(syntax.tail){if(!parameters.has(syntax.tail))parameters.set(syntax.tail,variable('record-row'));tail=parameters.get(syntax.tail);if(sortOf(prune(tail))!=='record-row')throw new StaticTypeError('Record row parameter used as a value type');}
    return record(syntax.fields.map(([k,v])=>[k,syntaxValue(v,parameters)]),tail);
  }
  if(syntax.tag==='atom')return atom(syntax.name);
  if(syntax.tag==='list')return list(syntaxValue(syntax.item,parameters));
  if(syntax.tag==='adt')return adt(syntax.name,syntax.args.map(t=>syntaxValue(t,parameters)));
  const s=row();
  const result={...quote(syntaxStack(syntax.input,parameters,s),syntax.never?BOTTOM:syntaxStack(syntax.output,parameters,s)),...(syntax.tag==='continuation'?{tag:'continuation'}:{})};
  if(syntax.effects) {
    result.effects=syntaxEffectRow(syntax,parameters,borrowEffects(result));
    result.effectBound=effects([...result.effects.entries],[...result.effects.dependencies]);
  }
  return result;
}
function constructorTypes(constructor) {
  const parameters=new Map(constructor.parameters.map(name=>[name,variable()]));
  const fields=constructor.fields.map(t=>syntaxValue(t,parameters)),result=adt(constructor.typeName,[...parameters.values()]);
  const visible=new Set(result.args.flatMap(t=>[...free(t)]));if(fields.some(t=>[...free(t)].some(v=>!visible.has(v))))result.borrowFields=new Map([[constructor.name,fields]]);
  return {fields,result};
}

// Declarations use : syntax. A single arrow separates input
// and output stacks; lowercase type names are universally quantified.
function annotation(source, token, dataTypes,extraParameters=[],sourceTokens=[]) {
  if(source.trim()==='!')return generalize(quote(row(),BOTTOM));
  const parts=source.split('=>');
  if(parts.length>2)throw new StaticTypeError('Invalid constraint annotation',token);
  const effectSource=parts.at(-1),parameters=new Map(extraParameters.map(n=>[n,variable()]));
  const typeWords = text => text.match(/\.\.|->|[&\[\]{}():,|#!/]|'?[A-Za-z_][A-Za-z0-9_']*/g)||[];
  const tokens=typeWords(effectSource);
  if(tokens.join('')!==effectSource.replace(/\s/g,'')) throw new StaticTypeError('Invalid type annotation',token);
  const start=sourceTokens.findIndex(t=>t.value==='=>')+1;
  const locations=sourceTokens.slice(start).flatMap(t=>typeWords(String(t.value)).map(()=>t));
  const parser=typeSyntax(tokens,dataTypes,null,(message,at)=>{throw new StaticTypeError(message,at||token);},locations);
  let depth=0,hasArrow=false;
  for(const t of tokens){if(t==='->' && depth===0)hasArrow=true;if(['(','[','{'].includes(t))depth++;if([')',']','}'].includes(t))depth--;}
  let result;
  if(hasArrow)result=parser.effect();
  else {const output=parser.types();if(output.length!==1)throw new StaticTypeError('Value annotation requires one type',token);result={tag:'quote',input:[],output};}
  if(!parser.done())throw new StaticTypeError('Unexpected type annotation token',token);
  let type;
  try{type=syntaxType(result,parameters);}
  catch(error){
    if(error instanceof StaticTypeError&&!error.token)error.token=token;
    throw error;
  }
  if(parts.length===2)for(const constraint of splitConstraints(parts[0])) {
    const c=classConstraint(constraint,n=>activeClasses.has(n)||n==='handles');
    if(!c)throw new StaticTypeError('Invalid class constraint',token);
    const cls=activeClasses.get(c.name),associatedCount=c.name==='streem'?1:(cls?.associated?.length||0),count=cls?classParameters(cls).length:1;
    const parser=typeSyntax(c.args,dataTypes,null,m=>{throw new StaticTypeError(m,token);}),syntax=parser.constraintArgs(c.name);if(!parser.done())throw new StaticTypeError('Invalid class constraint type',token);
    const args=syntax.map((t,i)=>{
      function check(t){if(t?.tag==='param'&&!parameters.has(t.name)){if(associatedCount&&i>=count&&t.name.startsWith("'"))parameters.set(t.name,variable());else throw new StaticTypeError('Constraint must name a type variable in the method effect',token);}else if(t&&typeof t==='object')for(const v of Object.values(t))if(Array.isArray(v))v.forEach(check);else if(v&&typeof v==='object')check(v);}
      check(t);return syntaxType(t,parameters);
    });
    if(c.name==='handles'&&args.length===2)requireHandlers(args[0],push(EMPTY,args[1]),token);
    else requireConstraint(c.name,args,token);
  }
  return {...generalize(type),parameters};
}

function clauseAnnotation(clauses,dataTypes) {
  return annotation(clauses.signature,clauses.signatureTokens?.[0]||clauses[0].token,dataTypes,[],clauses.signatureTokens);
}

function dependencies(clauses,definitions,globals) {
  const result=new Set(),seen=new Set();
  function valueDependencies(value) {
    if(!value || typeof value!=='object' || seen.has(value))return;
    seen.add(value);
    if(Array.isArray(value))value.forEach(valueDependencies);
    else if(['deque','heap'].includes(value.kind))collectionItems(value).forEach(valueDependencies);
    else if(value.kind==='tuple')value.items.forEach(valueDependencies);
    else if(value.kind==='adt')value.fields.forEach(valueDependencies);
    else if(value.kind==='cell')valueDependencies(value.value);
    else if(value.kind==='record')Object.values(value.fields).forEach(valueDependencies);
    else if(value.kind==='closure' || value.kind==='local-function')walk(value.body,new Set(value.kind==='local-function'?[value.name]:[]),value.env);
  }
  function walk(nodes,locals,captured=globals) {
    for(const n of nodes) {
      if(n.kind==='bind')n.names.forEach(x=>locals.add(x));
      else if(n.kind==='local-function'){locals.add(n.name);walk(n.body,new Set(locals),captured);}
      else if(n.kind==='word' && !locals.has(n.value)){
        if(captured.has(n.value))valueDependencies(captured.get(n.value));
        else if(definitions.has(n.value))result.add(n.value);
      }
      else if(['record','dict','path-update'].includes(n.kind))n.fields.forEach(f=>walk(f.body,new Set(locals),captured));
      else if(n.body)walk(n.body,new Set(locals),captured);
      else if(n.kind==='binary'){walk(n.left,new Set(locals),captured);walk(n.right,new Set(locals),captured);}
      else if(n.kind==='comparison-chain')n.operands.forEach(operand=>walk(operand,new Set(locals),captured));
      else if(n.kind==='case')for(const branch of n.branches) {
        const branchLocals=new Set([...locals,...patternNames(branch.patterns)]);
        if(branch.guard)walk(branch.guard,new Set(branchLocals),captured);
        walk(branch.body,branchLocals,captured);
      }
    }
  }
  for(const c of clauses) {
    if(c.guard)walk(c.guard,new Set(patternNames(c.patterns)));
    walk(c.body,new Set(patternNames(c.patterns)));
  }
  return result;
}
function components(definitions,globals) {
  let index=0;const ids=new Map(),low=new Map(),pending=[],active=new Set(),result=[];
  function visit(name) {
    ids.set(name,index);low.set(name,index++);pending.push(name);active.add(name);
    for(const dependency of dependencies(definitions.get(name),definitions,globals)) {
      if(!ids.has(dependency)){visit(dependency);low.set(name,Math.min(low.get(name),low.get(dependency)));}
      else if(active.has(dependency))low.set(name,Math.min(low.get(name),ids.get(dependency)));
    }
    if(low.get(name)===ids.get(name)){
      const group=[];let member;do{member=pending.pop();active.delete(member);group.push(member);}while(member!==name);result.push(group);
    }
  }
  for(const name of definitions.keys())if(!ids.has(name))visit(name);
  return result;
}

function prepare(definitions,globalValues,initialized=false,recovery=null) {
  definitions=withStandardFunctions(withOption(definitions));
  for(const [name,token] of definitions.publicFunctions||[])if(!recovery?.unavailable.has(name)&&definitions.has(name)&&typeof definitions.get(name).signature!=='string'){
    if(recovery)recovery.group=[name];
    throw new StaticTypeError('Exported function '+(token.sourceName||name)+' requires an explicit type annotation (:)',token);
  }

  const operators=installOperatorClasses(new Map(definitions.classes||[]),new Map(definitions.methods||[]));resolveInheritance(operators.classes,(message,t)=>{throw new StaticTypeError(message,t);});
  activeClasses=operators.classes;activeDataTypes=definitions.dataTypes||new Map();activeModuleEffects=definitions.moduleEffects||new Map();
  const inference=new Inference();
  inference.unavailable=recovery?.unavailable;
  inference.definitions=definitions;
  inference.classes=activeClasses;
  inference.effects=ioEffects(definitions.effects);activeEffects=inference.effects;activeFamilies=effectFamilies(activeEffects);
  for(const [name,op] of inference.effects){
    const params=new Map((op.rowParameters||[]).map(p=>[p,row()]));
    if(op.protected)for(const p of op.parameters||[])params.set(p,variable());
    if(op.grouped)for(const member of activeFamilies.get(op.group).operations)syntaxType(member.syntax,params);
    const type=syntaxType(op.syntax,params);
    const performed=[{name:op.group||name,...(op.grouped?{operation:name}:{}),args:(op.parameters||[]).map(n=>params.get(n))}];
    if(op.builtin&&op.group==='io'&&name==='read')performed.push({name:'exn',args:[]});
    type.effects=effects(performed);
    inference.functions.set(name,generalize(type));
  }
  for(const [name,m] of operators.methods) {
    if(m.specialEach){inference.functions.set(name,eachEffect());continue;}
    const associated=activeClasses.get(m.className).associated||[],parameters=[...classParameters(activeClasses.get(m.className)),...associated.map(a=>a.param)];
    const arguments_=parameters.join(' '),getter=m.indexUpdate?`, indexGet ${arguments_}`:'';
    const dataTypes=definitions.dataTypes||new Map();
    const methodTypes=m.collectionOperation&&name!=='push'&&!isStandardOption(definitions)
      ?new Map(dataTypes).set('option',{parameters:["'a"]}):dataTypes;
    const scheme=annotation(`${m.className} ${arguments_}${getter} => ${m.signature}`,m.token,methodTypes,parameters,m.signatureTokens);
    if(m.indexUpdate)unify(stackTail(prune(prune(scheme.type.input).item).input),EMPTY,m.token);
    if(!scheme.type.effectBound)scheme.type.effects=effects(m.borrowedReceiver?borrowEffects(scheme.type):[]);
    const input=[];let t=prune(scheme.type.input);while(t.tag==='push'){input.unshift(prune(t.item));t=prune(t.rest);}
    const dispatch=scheme.parameters.get(m.param);
    const index=input.findIndex(type=>type===dispatch||isMutableReference(type)&&prune(type.args[1])===dispatch);
    scheme.type.dispatchType=scheme.parameters.get(m.param);
    scheme.type.dispatchTypes=classParameters(activeClasses.get(m.className)).map(p=>scheme.parameters.get(p));
    m.inputCount=input.length;m.dispatchIndex=index;
    inference.functions.set(name,scheme);
  }
  inference.dataTypes=definitions.dataTypes;
  inference.constructors=definitions.constructors || new Map();
  for(const c of activeClasses.values())if(c.supers?.length)for(const instance of c.instances.values()){
    const params=new Map(),heads=instanceHeads(instance).map(h=>syntaxType(h,params));applyContext(instance.context,params,instance.token);
    const args=[...heads,...(c.associated||[]).map(a=>syntaxType(instance.associated.get(a.name),params))];
    const checked=instantiate(generalize(tuple(args)),true);requireConstraint(c.name,checked.items,instance.token);
  }

  for(const [name,constructor] of inference.constructors) {
    const {fields,result}=constructorTypes(constructor),s=row();
    inference.functions.set(name,generalize(quote(stack(s,...fields),push(s,result),effects())));
  }
  for(const name of globalValues.keys())if(inference.functions.has(name)||definitions.has(name))
    throw new StaticTypeError(`Global variable conflicts with function: ${name}`);
  // Reserve names for recursive closures stored in the REPL environment.
  for(const name of definitions.keys())inference.functions.set(name,generalize(quote(row(),row())));
  for(const [name,value] of globalValues)inference.globals.set(name,inference.scheme(value));
  const initializers=initialized ? [] : recovery?.initializers ?? definitions.initializers ?? [];
  inference.rootEnv=inference.globals;
  inference.globals.locals=new Set(globalValues.keys());
  const inferInitializers=env=>{
    if(recovery)inference.editorInitializers={nodes:initializers,recovery};
    try{unify(inference.sequence(initializers,EMPTY,env),EMPTY,recovery?resultToken(initializers):undefined);}
    finally{inference.editorInitializers=null;}
    if(recovery)recovery.initializer=null;
  };
  inferInitializers(inference.globals);
  const initialGlobals=new Map([...inference.globals].filter(([name])=>!globalValues.has(name)));
  const rebuild=()=>new Map([...globalValues].map(([name,value])=>[name,inference.scheme(value)]).concat([...initialGlobals]));
  for(const group of components(definitions,globalValues)) {
    if(recovery){
      if(group.some(name=>recovery.unavailable.has(name))){
        for(const name of group)recovery.unavailable.add(name);
        continue;
      }
      recovery.group=group;
    }
    inference.globals=rebuild();
    const borrowingSignatures=new Map();
    for(const name of group){
      const clauses=definitions.get(name),signature=clauses.signature;
      if(typeof signature==='string'&&signature.includes('&')){
        const declared=clauseAnnotation(clauses,definitions.dataTypes);
        if(borrowEffects(declared.type).length)borrowingSignatures.set(name,declared);
      }
    }
    function inferBody(name,effect) {
      for(const clause of definitions.get(name)) {
        const base=row(),args=clause.patterns.map(()=>variable()),env=new Map(inference.globals);
        if(borrowingSignatures.has(name))unify(stack(base,...args),instantiate(borrowingSignatures.get(name)).input,clause.token);
        env.locals=new Set(patternNames(clause.patterns));
        clause.patterns.forEach((p,i)=>inference.pattern(p,args[i],env));
        const parentSink=inference.effectSink;inference.effectSink=effects();
        let bodyInput=base;
        if(clause.guard){bodyInput=inference.sequence(clause.guard,base,new Map(env));let flag;const at=recovery?resultToken(clause.guard,clause.token):clause.token;[bodyInput,flag]=inference.pop(bodyInput,at);unify(flag,BOOL,at);}
        const output=inference.sequence(clause.body,bodyInput,env);
        unify(effect,quote(stack(base,...args),output,inference.effectSink),recovery?resultToken(clause.body,clause.token):clause.token);inference.effectSink=parentSink;
      }
    }
    const recursive=group.length>1 || dependencies(definitions.get(group[0]),definitions,globalValues).has(group[0]);
    if(recursive) {
      // Discover candidate effects without making recursive calls share the
      // caller's ambient row. Then validate EVERY body against those candidates,
      // allowing only common stack tails (never value types) to vary recursively.
      for(const name of group){const clauses=definitions.get(name),declared=typeof clauses.signature==='string'?clauseAnnotation(clauses,definitions.dataTypes):null;if(declared && !declared.type.effectBound)declared.type.effects=effects();inference.functions.set(name,declared && (borrowingSignatures.has(name)||isBottom(declared.type.output))?declared:generalize(quote(row(),row(),effects())));}
      const candidates=new Map();
      for(const name of group){const effect=quote(row(),row());inferBody(name,effect);candidates.set(name,effect);}
      function rowParameters(t,found=new Set()) {
        t=prune(t);
        if(t.tag==='quote') {
          const tail=x=>{x=prune(x);while(x.tag==='push')x=prune(x.rest);return x;};
          const a=tail(t.input),b=tail(t.output);
          if(a===b && a.tag==='var')found.add(a);
        }
        for(const child of children(t))rowParameters(child,found);
        return found;
      }
      for(const [name,type] of candidates)inference.functions.set(name,{type,vars:rowParameters(type)});
      for(let pass=0;pass<=group.length;pass++)for(const [name,type] of candidates)inferBody(name,type);
    } else inferBody(group[0],inference.functions.get(group[0]).type);
    const excluded=envFree(inference.globals);
    const published=new Map();
    for(const name of group) {
      const clauses=definitions.get(name),inferred=generalize(inference.functions.get(name).type,excluded);
      if(clauses.signature) {
        const declared=clauses.signature.each?eachEffect(clauses.signature.each):clauseAnnotation(clauses,definitions.dataTypes || new Map());
        // Class dispatch uses the method contract, so implementations must not
        // silently introduce effects absent from that contract.
        if(name.startsWith('__tc_') && !declared.type.effectBound)declared.type.effectBound=effects(borrowEffects(declared.type));
        checkNeverPromises(inferred.type,declared.type,clauses[0].token);
        if(isBottom(declared.type.output) && !isBottom(inferred.type.output))throw new StaticTypeError('Function annotated ! may return normally',clauses[0].token);
        const bindings=new Map(),checked=instantiate(declared,true,bindings);
        const actualBindings=new Map(),actual=instantiate(inferred,false,actualBindings);
        unify(actual.input,checked.input,clauses[0].token);
        const at=clauses.length===1?resultToken(clauses[0].body,clauses[0].token):clauses[0].token;
        checkReturnStack(actual.output,checked.output,at,clauses.signatureTokens?.[0]);
        checkBorrowEscape(actual,inference.globals,clauses[0].token);
        if(!checked.effectBound)checked.effects=actual.effects;
        const unresolvedLiterals=[...actualBindings.values()].map(prune).filter(v=>v.tag==='var' && v.numericLiterals);
        checkEffectPromises(actual,checked,clauses[0].token);
        // Effect payloads can constrain literals too. Recheck the promise if
        // matching a payload made a literal conversion effect visible.
        if(unresolvedLiterals.length) {
          defaultNumericLiterals(unresolvedLiterals,clauses[0].token);
          checkEffectPromises(actual,checked,clauses[0].token);
        }
        if(checked.effects!==actual.effects){checked.effects.dependencies??=[];checked.effects.dependencies.push({row:actual.effects,safetyOnly:true});}
        const skolems=new Set([...bindings.values()].filter(t=>t.tag==='rigid'));
        const escaped=(t,seen=new Set())=>{t=prune(t);if(skolems.has(t))return true;if(seen.has(t))return false;seen.add(t);return [...children(t),...effectChildren(t),...t.borrowCaptures||[],...[...t.borrowFields?.values()||[]].flat(),...(t.effects?[t.effects]:[])].some(t=>escaped(t,seen));};
        if([...inference.globals.values()].some(s=>escaped(s.type)))throw new StaticTypeError('Universally quantified parameter escapes into global state',clauses[0].token);
        const restore=new Map([...bindings].map(([v,fresh])=>[fresh,v]));
        published.set(name,{...declared,type:clone(checked,restore)});
      } else {
        checkBorrowEscape(inferred.type,inference.globals,clauses[0].token);
        defaultNumericLiterals(inferred.vars,clauses[0].token);
        published.set(name,inferred);
      }
    }
    for(const [name,scheme] of published)inference.functions.set(name,scheme);
    if(recovery)recovery.group=null;
  }
  // Recheck saved closures against the now-final function schemes. Earlier
  // passes may have cached cells while recursive names were placeholders.
  inference.cells=new Map();inference.localFunctions=new Map();inference.replacements=new Map();
  inference.globals=rebuild();
  if(initializers.length) {
    inference.trace=new Map();
    const env=new Map([...globalValues].map(([name,value])=>[name,inference.scheme(value)]));
    env.locals=new Set(globalValues.keys());inference.rootEnv=env;
    inferInitializers(env);
    for(const [name,scheme] of initialGlobals) unify(scheme.type,env.get(name).type);
  }
  return inference;
}

export function checkDefinitions(definitions,globals=new Map()) {
  const inference=prepare(definitions,globals);
  return definitionTypes(definitions,inference);
}
function definitionTypes(definitions,inference,unavailable=new Set()) {
  const names=[...inference.effects.keys(),...inference.constructors.keys(),...definitions.methods?.keys()||[],...definitions.keys()];
  return new Map(names.filter(name=>!unavailable.has(name)&&!name.startsWith('__tc_')).map(name=>[name,formatType(inference.functions.get(name).type)]));
}

function recoverDefinitions(definitions) {
  const recovery={unavailable:new Set(),initializers:definitions.initializers||[]};
  const failures=[];
  while(true){
    recovery.group=null;
    recovery.initializer=null;
    try{return {base:prepare(definitions,new Map(),false,recovery),failures,recovery};}
    catch(error){
      if(!(error instanceof StaticTypeError))throw error;
      const {group,initializer}=recovery;
      if(!(error instanceof UnavailableType))failures.push({error,group});
      // Retry from fresh inference state. Failed unification can mutate
      // shared types, including the types of mutable module bindings.
      if(group){for(const name of group)recovery.unavailable.add(name);}
      else if(initializer){
        const index=recovery.initializers.indexOf(initializer);
        for(const node of recovery.initializers.slice(index))if(node.kind==='bind') {
          for(const name of node.names)recovery.unavailable.add(name);
        }
        recovery.initializers=recovery.initializers.slice(0,index);
      }else return {base:null,failures,recovery};
    }
  }
}
export function checkExpression(nodes,definitions=new Map(),globals=new Map(),values=[],plan={},initialized=false) {
  const inference=prepare(definitions,globals,initialized),env=new Map(inference.globals);
  env.locals=new Set(env.keys());
  inference.rootEnv=env;
  inference.trace??=new Map();
  const input=stack(EMPTY,...values.map(v=>inference.value(v))),output=inference.sequence(nodes,input,env);
  if(true) {
    plan.dispatch=executionTypes(inference,definitions);plan.dispatch.numericOnly=![...definitions.methods?.values()||[]].some(m=>m.dispatchIndex<0&&!m.specialCast);
    plan.dispatch.validate([...(initialized?[]:definitions.initializers||[]),...nodes],inference.trace);
  }
  for(const type of [...inference.cells.values(),...[...env.values()].map(s=>s.type)])for(const v of free(type))if(v.numericLiterals)unify(v,INT);
  plan.cells=inference.cells;plan.bindings=inference.bindings;
  // Internal visitors and live continuations have no source-level body to
  // reconstruct. Their argument contract was checked at the call site.
  const opaque=(value,seen=new Set())=>{
    if(!value||typeof value!=='object'||seen.has(value))return false;seen.add(value);
    if(value.native||value.kind==='continuation')return true;
    const parts=Array.isArray(value)?value:value instanceof Map?[...value.values()]:Object.values(value);
    return parts.some(v=>opaque(v,seen));
  };
  plan.valueType=value=>opaque(value)?undefined:inference.value(value);
  return formatType(quote(input,output,inference.effectSink));
}
// Effect rows are unions in ordinary inference. At a specialized call site,
// a uniquely known operation signature also supplies expected argument types.
function specializeEffects(actual,expected,token) {
  const entries=effectView(expected).entries;
  for(const e of effectView(actual).entries) {
    const candidates=entries.filter(x=>x.name===e.name && x.target===e.target && (x.skip||0)===(e.skip||0));
    const distinct=new Map(candidates.map(x=>[x.args.map(t=>formatTypeKey(t,{defaultNumbers:false})).join(','),x]));
    if(distinct.size===1)e.args.forEach((a,i)=>unify(a,[...distinct.values()][0].args[i],token));
  }
}
// Runtime dictionaries are specialized from solved call-site types. Runtime
// arguments are used to reconnect stored closures to those types, never to
// guess an instance from a method result.
function integerLiteralInfo(definitions,node,type){
 type=visibleAlias(type,node);if(type.tag==='var'){unify(type,INT,node);type=prune(type);}
 if(type.tag==='atom'&&['int','float','byte'].includes(type.name))return {type:type.name};
 requireClass('num',type,node);
 try{const value=BigInt(node.numberSource??String(node.value));if(value< -9223372036854775808n||value>9223372036854775807n)throw new Error();}catch{throw new StaticTypeError('int literal is outside signed 64-bit range',node);}
 const effect=quote(stack(EMPTY,INT),stack(EMPTY,type),effects([{name:'exn',args:[]}]));effect.dispatchType=type;effect.dispatchTypes=[type];
 return {effect,conversion:castInfo(definitions,{...node,value:'fromInt'},effect)};
}
function castInfo(definitions,node,effect){
 const method=definitions.methods.get(node.value),c=definitions.classes.get(method.className),values=(effect.dispatchTypes||[effect.dispatchType]).map(t=>visibleAlias(t,node));
 const bindings=new Map(classParameters(c).map((p,i)=>[p,values[i]]));
 const args=c.intoClass?values:c.conversion.map(t=>syntaxType(t,bindings));
 for(let i=0;i<args.length;i++){let t=prune(args[i]);if(t.numericLiterals){unify(t,INT,node);t=prune(t);}args[i]=t;if(['var','rigid'].includes(t.tag))throw new StaticTypeError('Ambiguous conversion: '+node.value+'; add a type annotation for source and result',node);}
 const instance=lookupInstance(definitions.classes.get('into'),args),target=instance?.implementations.get('from');
 if(!target&&!builtinConversion(args))throw new StaticTypeError('No instance: into '+args.map(formatType).join(' '),node);
 return {target:target||node.value,destination:args[1].name,types:args};
}
function executionTypes(base,definitions) {
  const hostTypes=new WeakMap(),families=effectFamilies(base.effects);
  const activate=()=>{activeClasses=base.classes;activeDataTypes=definitions.dataTypes||new Map();activeModuleEffects=definitions.moduleEffects||new Map();activeEffects=base.effects;activeFamilies=families;};
  function fresh() {
    activate();const inf=new Inference(base.functions);
    Object.assign(inf,{definitions,unavailable:base.unavailable,globals:base.globals,constructors:base.constructors,dataTypes:base.dataTypes,effects:base.effects,trace:new Map(),quotations:new Map(),hostTypes});return inf;
  }
  function target(node,effect) {
    activate();const method=definitions.methods.get(node.value);if(method.specialCast)return castInfo(definitions,node,effect).target;let type=prune(effect?.dispatchType||variable());if(type.numericLiterals){unify(type,INT,node);type=prune(type);}
    if(type.tag==='var'||type.tag==='rigid')throw new StaticTypeError(`Ambiguous class method: ${node.value}; add a type annotation to determine ${method.className}`,node);
    const args=(effect.dispatchTypes||[type]).map(t=>{t=prune(t);if(t.numericLiterals){unify(t,INT,node);t=prune(t);}if(['var','rigid'].includes(t.tag))throw new StaticTypeError('Ambiguous class method: '+node.value+'; add a type annotation',node);return t;}),result=lookupInstance(definitions.classes.get(method.className),args)?.implementations.get(node.value);
    if(!result && (method.specialHash||method.specialShow||method.specialIndex||method.specialSlice||method.specialCast||method.specialBits||(method.collectionQuery||method.collectionOperation)&&builtinInstance(definitions.classes.get(method.className),type)))return node.value;
    if(!result && (operatorFallback(definitions.classes.get(method.className),type)||['eq','ord'].includes(method.className)&&builtinInstance(definitions.classes.get(method.className),type)))return node.value;
    if(!result)throw new StaticTypeError(`No instance: ${method.className} ${formatType(type)}`,node);
    return result;
  }
  const clauses=new WeakMap();
  function clause(c,effect) {
    const key=formatTypeKey(effect);if(clauses.get(c)?.has(key))return clauses.get(c).get(key);
    const trace=traceClause(c,effect);
    if(!clauses.has(c))clauses.set(c,new Map());clauses.get(c).set(key,trace);
    return trace;
  }
  function traceClause(c,effect) {
    const inf=fresh(),env=new Map(base.globals),args=[];
    effect=instantiate(generalize(effect));
    const signatureVariables=free(effect);
    let input=effect.input;
    for(let i=0;i<c.patterns.length;i++){let arg;[input,arg]=inf.pop(input,c.token);args.unshift(arg);}
    env.locals=new Set(patternNames(c.patterns));c.patterns.forEach((p,i)=>inf.pattern(p,args[i],env));
    if(c.guard){input=inf.sequence(c.guard,input,new Map(env));let flag;[input,flag]=inf.pop(input,c.token);unify(flag,BOOL,c.token);}
    const output=inf.sequence(c.body,input,env);unify(output,effect.output,c.token);specializeEffects(inf.effectSink,effect.effects,c.token);
    inf.trace.enclosingType=effect;
    inf.trace.signatureVariables=new Set([...signatureVariables].map(prune));
    return inf.trace;
  }
  function partialClause(c,clauses) {
    const inf=fresh(),env=new Map(base.globals),args=c.patterns.map(()=>variable());
    let input=row(),error;
    try{
      const declared=typeof clauses.signature==='string'?instantiate(clauseAnnotation(clauses,definitions.dataTypes),true):null;
      if(declared)unify(stack(input,...args),declared.input,c.token);
      env.locals=new Set(patternNames(c.patterns));
      c.patterns.forEach((p,i)=>inf.pattern(p,args[i],env));
      if(c.guard){
        input=inf.sequence(c.guard,input,new Map(env));
        const at=resultToken(c.guard,c.token);
        let flag;[input,flag]=inf.pop(input,at);unify(flag,BOOL,at);
      }
      const output=inf.sequence(c.body,input,env);
      if(declared)checkReturnStack(output,declared.output,resultToken(c.body,c.token),clauses.signatureTokens?.[0]);
    }catch(cause){
      if(!(cause instanceof StaticTypeError))throw cause;
      error=cause;
    }
    return {trace:inf.trace,error};
  }
  function observe(values,input) {
    let row=prune(input);
    for(let i=values.length-1;i>=0&&row.tag==='push';i--,row=prune(row.rest)) {
      const value=values[i];if(value?.native||value?.kind==='continuation')hostTypes.set(value,row.item);
    }
  }
  function argumentsPlan(values,input,token) {
    const inf=fresh();
    const actual=stack(EMPTY,...values.map(v=>v?.native||v?.kind==='continuation'?variable():inf.value(v,token)));
    unify(actual,input,token);return inf.quotations;
  }
  function local(value,effect) {
    const inf=fresh(),type=inf.value(value);unify(type,effect);return inf.trace;
  }
  function runtimeCall(node,values) {
    const inf=fresh(),method=definitions.methods?.get(node.value);
    let effect=instantiate(inf.functions.get(node.value));
    if(method?.borrowedReceiver&&values.at(-method.inputCount)?.kind!=='mutref')effect=ownedBorrowMethod(effect,method);
    const input=stack(EMPTY,...values.map(v=>v?.native||v?.kind==='continuation'?variable():inf.value(v,node)));
    unify(input,effect.input,node);return {input,effect};
  }
  function validate(nodes,trace,seen=new Set()) {
    for(const node of nodes) {
      const info=trace?.get(node);if(!info)continue;
      if(node.kind==='quote'||node.kind==='local-function')continue;
      if(info.borrowCall||info.application){validate(info.borrowCall||info.application,trace,seen);continue;}
      let name=node.value,callEffect=info.effect;
      if(node.kind==='literal'&&typeof node.value==='number'&&node.numericKind!=='float'&&Number.isInteger(node.value)){const literal=integerLiteralInfo(definitions,node,prune(info.output).item);if(literal.conversion){name=literal.conversion.target;callEffect=literal.effect;}}
      if(definitions.methods?.has(name)&&info.effect?.dispatchType){
        name=target(node,info.effect);
        if(name!==node.value)callEffect=callEffect.borrowedOriginal||callEffect;
      }
      if(definitions.has(name)&&callEffect) {
        const key=name+':'+formatTypeKey(callEffect);if(seen.has(key))continue;seen.add(key);
        for(const c of definitions.get(name))validate([...(c.guard||[]),...c.body],clause(c,callEffect),seen);
      }
      for(const value of Object.values(node)) {
        if(Array.isArray(value))for(const item of value)if(item&&typeof item==='object') {
          if(trace.has(item))validate([item],trace,seen);
          else for(const child of ['body','guard'])if(Array.isArray(item[child]))validate(item[child],trace,seen);
        }
      }
    }
  }
  return {activate,trace:base.trace,castInfo:(node,effect)=>{activate();return castInfo(definitions,node,effect);},target,clause,traceClause,partialClause,argumentsPlan,local,runtimeCall,validate,observe};
}
export function inferExpression(nodes,definitions=new Map(),globals=new Map(),initialized=false) {
  const inference=prepare(definitions,globals,initialized),input=row();
  const env=new Map(inference.globals);inference.rootEnv=env;
  env.locals=new Set(env.keys());
  inference.trace=new Map();const output=inference.sequence(nodes,input,env);
  for(const [node,info] of inference.trace)if(node.kind==='literal'&&typeof node.value==='number'&&node.numericKind!=='float'){const type=prune(info.output).item;if(prune(type).tag==='var'&&prune(type).numericLiterals)unify(type,INT,node);}
  return formatType(quote(input,output,inference.effectSink));
}

// Compiler-only access to solved effects. Source checking remains identical.
export function loweringTypes(definitions) {
  const base=prepare(definitions,new Map());
  function analyze(nodes,input,env,blockLabel=null) {
    activeClasses=base.classes;activeDataTypes=definitions.dataTypes||new Map();activeModuleEffects=definitions.moduleEffects||new Map();activeEffects=base.effects;activeFamilies=effectFamilies(activeEffects);
    const inference=new Inference(base.functions);
    inference.definitions=definitions;inference.globals=base.globals;inference.constructors=base.constructors;inference.dataTypes=base.dataTypes;
    inference.effects=base.effects;inference.trace=new Map();
    const type=blockLabel?inference.labeledBlock(nodes,input,env,blockLabel,nodes[0]):null;
    const output=type?type.output:inference.sequence(nodes,input,env);
    return {output,effects:type?type.effects:inference.effectSink,trace:inference.trace,env};
  }
  const execution=executionTypes(base,definitions);
  return {clause:execution.clause,trace:execution.trace,validate:execution.validate,globals:base.globals,functions:base.functions,analyze,pattern:(p,t,e)=>base.pattern(p,t,e)};
}

// Source-positioned instantiated function types for editor hovers. Reuse the
// checked clause analysis so surrounding arguments and results constrain calls.
export function occurrenceTypes(definitions,file,editor=null) {
  const result=new Map();
  const recover=()=>{
    const recovered=recoverDefinitions(definitions),base=recovered.base;
    const types=base&&definitionTypes(definitions,base,recovered.recovery.unavailable);
    return {recovered,types,info:base&&executionTypes(base,definitions)};
  };
  const analysis=editor&&(editor.analysis??=recover()),recovered=analysis?.recovered;
  if(recovered){
    editor.errors=recovered.failures.map(({error})=>error);
    if(!recovered.base)return result;
    editor.types=analysis.types;
  }
  const base=recovered?.base||prepare(definitions,new Map());
  const info=analysis?.info||executionTypes(base,definitions),deferred=new Map();
  info.activate();
  result.resolve=key=>{
    const render=deferred.get(key);
    if(render){deferred.delete(key);info.activate();render();}
  };
  const presentation=(fields,render)=>{
    if(!editor?.deferPresentation)return {...fields,type:render()};
    let type;
    return {...fields,get type(){if(render){info.activate();type=render();render=null;}return type;}};
  };
  result.substitutions=new Map();
  result.variables=new Map();
  result.localTypes=new Map();
  result.localSignatures=[];
  result.stacks=[];
  let nextStackSequence=0;
  const collect=(trace,nodes)=>{
    const variables=new Set(),seen=new Set();
    for(const t of trace.values()) {
      for(const type of [t.effect,t.output,...t.operatorEffects||[]])if(type)free(type,variables,seen);
    }
    for(const type of trace.variableTypes?.values()||[])free(type,variables,seen);
    // Explicitly quantified parameters remain generic in editor displays.
    defaultNumericLiterals(variables,undefined,trace.signatureVariables);
    for(const [node,t] of trace){
      const save=(token,effect,local)=>{
        if(!effect||token.file!==file)return;
        const key=`${token.line}:${token.col}`;
        const render=()=>{
          const actual=instantiate(generalize(effect),false,null,false);
          const actualNames=new Map();result.set(key,formatType(actual,{names:actualNames,defaultNumbers:false}));
          const scheme=local||base.functions.get(token.value);
          if(scheme){
            const originalNames=new Map(),bindings=new Map();
            const definition=formatType(scheme.type,{names:originalNames,defaultNumbers:!local});
            if(local)result.localTypes.set(key,definition);
            // A local scheme can share captured variables with the enclosing
            // clause. Compare detached types when computing hover substitutions.
            const generic=instantiate(local?{type:scheme.type,vars:free(scheme.type)}:scheme,false,bindings,!local);
            try{
              unify(generic,actual,token);
              const substitutions=[];
              for(const [variable,name] of originalNames){
                const replacement=bindings.get(variable);if(!replacement)continue;
                const type=formatType(prune(replacement),{variableNames:actualNames,showConstraints:false,defaultNumbers:false});
                if(type!==name)substitutions.push({variable:name,type});
              }
              result.substitutions.set(key,substitutions);
            }catch{} // Keep the occurrence type if no matching scheme is available.
          }
        };
        if(editor?.deferPresentation)deferred.set(key,render);
        else render();
      };
      const local=node.kind==='word'?t.env.get(node.value):null;
      save(node,t.effect,local?.callable?local:null);
      if(node.kind==='comparison-chain')node.operators.forEach((op,i)=>save(op,t.operatorEffects?.[i]));
      else if(t.operatorEffects?.length)save(node,t.operatorEffects[0]);
    }
    // Emit complete sequence terms, rather than the isolated operand stacks
    // used to check infix expressions or the arguments of a prefix call.
    const enclosingType=trace.enclosingType;
    let names;
    const namesForTrace=()=>{
      if(names)return names;
      names=new Map();
      if(enclosingType)formatType(enclosingType,{names,defaultNumbers:false});
      return names;
    };
    for(const [token,type] of trace.variableTypes||[]){
      if(token.file!==file)continue;
      result.variables.set(`${token.line}:${token.col}`,presentation({token},()=>formatType(push(EMPTY,type),{variableNames:namesForTrace(),defaultNumbers:false})));
    }
    for(const [token,t] of trace){
      if(token.file!==file||token.kind!=='local-function')continue;
      const scheme=t.localEnv?.get(token.name);
      if(!scheme)continue;
      const type=formatType(scheme.type,{defaultNumbers:false});
      result.localSignatures.push({token,type});
      const declarations=token.parameterized?token.body[0].branches.map(branch=>branch.token):[token];
      for(const declaration of declarations)result.localTypes.set(`${declaration.line}:${declaration.col}`,type);
    }
    const sequence=nodes=>{const id=nextStackSequence++;for(const node of nodes||[])visit(node,true,id);};
    const visit=(node,emit,sequenceID)=>{
      if(node.kind==='application')for(const child of node.body)visit(child,false);
      else if(node.body)sequence(node.body);
      if(node.guard)sequence(node.guard);
      for(const field of node.fields||[])sequence(field.body);
      for(const branch of node.branches||[]){sequence(branch.guard);sequence(branch.body);}
      for(const operand of node.operands||[])for(const child of operand)visit(child,false);
      for(const side of [node.left,node.right])for(const child of side||[])visit(child,false);
      const output=trace.get(node)?.output;
      if(emit&&output&&node.file===file&&!['capture','missing'].includes(node.kind)){
        const type=prune(output);
        // An unconstrained row alone has no known stack elements to display.
        result.stacks.push(presentation({node,sequence:sequenceID},()=>{
          if(['empty','var','rigid'].includes(type.tag)||isBottom(type))return null;
          const names=namesForTrace(),tail=stackTail(type),hideStackTail=['var','rigid'].includes(tail.tag)&&!names.has(tail);
          return formatType(output,{variableNames:names,showConstraints:false,defaultNumbers:false,hideStackTail});
        }));
      }
    };
    sequence(nodes);
  };
  collect(info.trace||new Map(),recovered?.recovery.initializers??definitions.initializers);
  for(const [name,clauses] of definitions){
    if(recovered?.recovery.unavailable.has(name))continue;
    if(!clauses.some(c=>c.token?.file===file))continue;
    const scheme=base.functions.get(name);if(!scheme)continue;
    for(const c of clauses)if(c.token?.file===file)collect(info.traceClause(c,instantiate(scheme)),[...c.guard||[],...c.body]);
  }
  if(recovered){
    const refinements=new Map();
    const failuresByName=new Map(recovered.failures.flatMap(({error,group})=>(group||[]).map(name=>[name,error])));
    for(const name of recovered.recovery.unavailable){
      const clauses=definitions.get(name);
      if(!clauses)continue;
      const failure=failuresByName.get(name);
      for(const c of clauses){
        const atDefinition=failure?.token===c.token;
        if(c.token?.file!==file&&!atDefinition)continue;
        const {trace,error}=info.partialClause(c,clauses);
        if(atDefinition&&error&&!(error instanceof UnavailableType)&&error.token)refinements.set(failure,error);
        if(c.token?.file===file){
          try{collect(trace,[...c.guard||[],...c.body]);}
          catch(cause){if(!(cause instanceof StaticTypeError))throw cause;}
        }
      }
    }
    editor.errors=recovered.failures.map(({error})=>refinements.get(error)||error);
  }
  return result;
}
export const typeIR={effectDescription:row=>{const view=effectView(row);return {entries:view.entries,tails:[...view.tails],accesses:view.accesses};},aliasRepresentation,syntaxType,integerLiteralInfo,castInfo,numericName:t=>{if(!t)return null;t=prune(t);return t.tag==='atom'?t.name:t.numericLiterals?'int':null;},specializeEffects,effectSnapshot:row=>effects(effectView(row).entries.map(e=>({...e,args:[...e.args]}))),iterableItem:type=>{const item=variable();requireIterable(type,item);return prune(item);},prune,clone,free,unify,instantiate,mono,generalize,quote,stack,EMPTY,BOTTOM,isBottom,checkNeverPromises,row,variable};
