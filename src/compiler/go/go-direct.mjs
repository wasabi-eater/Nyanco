import {createTypedIR} from '../typed-ir.mjs';
import {collectionOperations} from '../../runtime/collections.mjs';
import {lookupInstance} from '../../types/class-relations.mjs';
import {collectionQueryType,collectionOperationTarget} from '../../types/operator-classes.mjs';
import {withStandardFunctions} from '../../runtime/builtin-functions.mjs';
import {combinationNames} from '../../runtime/combinatorics.mjs';
import {vectorOwnership} from '../ownership.mjs';
import {transforms,streamTransforms,countTransform,callbackTransform} from '../../runtime/iteration.mjs';
import {withOption} from '../../runtime/builtin-option.mjs';
import {ioEffects} from '../../runtime/builtin-effects.mjs';
import {instanceKey} from '../../types/type-names.mjs';
import {readFileSync} from 'node:fs';
import {parseExpression} from '../../frontend/language.mjs';
import {checkExpression,formatType,formatTypeKey,missingOperands,ownedBorrowMethod,StaticTypeError} from '../../types/types.mjs';

import {T,tuple,neverValues,StoppedEmission,items,effectParts,copyEnv,freshTypes} from '../native-types.mjs';

const str=JSON.stringify;
const lit=(v,type='int',source=null)=>v?.kind==='scalar'?`Char(${v.value.codePointAt(0)})`:typeof v==='string'?str(v):typeof v==='boolean'?String(v):`${type==='float'?'float64':type==='byte'?'uint8':'int64'}(${source??v})`;
export function transpileDirect(program,{expression='main',showStack=false,entryNodes=null,optimizeVectors=true,onIR=null,noSourcePaths=false}={}) {
  const location=n=>str(n?`${noSourcePaths?'':n.file+':'}${n.line}:${n.col}`:'<empty>');
  const definitions=withStandardFunctions(withOption(Object.assign(new Map(program.definitions),{...program.definitions,effects:ioEffects(program.definitions.effects)}))),entry=entryNodes||parseExpression(definitions.moduleTokens?.(expression,'<entry>')||expression,'<entry>',program.definitions.constructors);
  checkExpression(entry,definitions);
  const vectorReuse=optimizeVectors?vectorOwnership(definitions,entry):new WeakSet();
  const types=createTypedIR(definitions,{ownership:optimizeVectors}),hashFunctions=[],hashNames=new Map(),comparisonNames=new Map(),showNames=new Map(),functions=[],specializations=new Map(),sites=[],siteKeys=new Map(),invocations=[],invKeys=new Map();
  const nodeIds=new Map();let next=0;
  const nodeID=n=>{if(!nodeIds.has(n))nodeIds.set(n,nodeIds.size);return nodeIds.get(n);};
  const returns=n=>n?`(${Array(n).fill('any').join(',')})`:'';
  const params=n=>Array.from({length:n},(_,i)=>`a${i} any`).join(',');
  const args=n=>Array.from({length:n},(_,i)=>`a${i}`);
  const typedDispatch=[...definitions.methods?.values()||[]].some(m=>m.dispatchIndex<0&&!m.specialCast);
  const latent=effect=>typedDispatch?T.effectSnapshot(effect.effects):undefined;
  const keyOf=(input,output,effect)=>formatTypeKey(T.quote(tuple(input),tuple(output),effect&&latent(effect)));
  const finish=(ctx,values)=>ctx.lines.push(values.never?'panic("Non-returning computation returned")':`return ${values.join(',')}`);
  const failReturn=n=>n?`return ${Array(n).fill('nil').join(',')}`:'return';
  function context() {
    const ctx={lines:[]};
    ctx.value=expr=>{const name=`v${next++}`;ctx.lines.push(`${name}:=any(${expr}); _=${name}`);return name;};
    ctx.call=(fn,inputs,count)=>{
      if(!count){ctx.lines.push(`${fn}(${inputs.join(',')})`);return [];}
      const names=Array.from({length:count},()=>`v${next++}`);
      ctx.lines.push(`${names.join(',')}:=${fn}(${inputs.join(',')});${names.map(n=>`_=${n}`).join(';')}`);return names;
    };
    return ctx;
  }
  function pattern(p) {
    if(p.kind==='record-pattern')return `recordPattern([]string{${p.keys.map(str).join(',')}}${p.fields.length?','+p.fields.map(pattern).join(','):''})`;
    if(p.kind==='tuple-pattern')return `tuplePattern(${p.fields.map(pattern).join(',')})`;
    if(p.kind==='literal')return `literalPattern(${lit(p.value,p.numericKind==='float'?'float':'int',p.numberSource)})`;
    if(p.kind==='word')return `${p.mutable?"mutablePattern":"variablePattern"}(${str(p.value)})`;
    if(p.kind==='concat-pattern' && p.stringParts){
      const {prefix,suffix}=p.stringParts;
      const middle=p.rest<0?'nil':pattern(p.fields[p.rest]);
      return `stringConcatPattern(${str(prefix)},${str(suffix)},${middle})`;
    }
    const fields=p.fields.map(pattern).join(',');
    if(p.kind==='or-pattern')return `orPattern(${fields})`;
    if(p.kind==='concat-pattern')return `concatPattern(${p.rest},[]int{${p.fields.map((part,i)=>i===p.rest?-1:part.fields.length)}},${fields})`;
    if(p.kind==='constructor')return `constructorPattern(${str(p.value)}${fields?','+fields:''})`;
    return `${p.kind==='push-pattern'?'pushPattern':'listPattern'}(${fields})`;
  }
  function registerSite(node,env,body=node.body) {
    const key=nodeID(node)+':'+[...env].map(([n,s])=>n+'='+(s.callable?'function:':'value:')+formatTypeKey(s.type)).join(';');
    if(siteKeys.has(key))return siteKeys.get(key);
    if(sites.length>500)throw new Error('Native quotation specialization limit exceeded');
    const id=sites.length;sites.push({id,body,env:copyEnv(env),node});siteKeys.set(key,id);return id;
  }
  function invocation(effect) {
    const {input,output}=effectParts(effect),key=keyOf(input,output,effect);
    if(!invKeys.has(key)) {
      if(invocations.length>500)throw new Error('Native call specialization limit exceeded');
      const value={name:`invoke${invocations.length}`,input,output,effects:latent(effect),handlers:new Map()};invocations.push(value);invKeys.set(key,value);
    }
    return invKeys.get(key);
  }
  function invoke(ctx,q,values,effect,at) {
    const inv=invocation(effect),inputs=values.splice(values.length-inv.input.length);
    values.push(...ctx.call(`m.${inv.name}`,[q,at,...inputs],inv.output.length));
  }
  function named(name,effect) {
    const {input,output}=effectParts(effect),key=name+':'+keyOf(input,output,effect);
    if(specializations.has(key))return specializations.get(key);
    if(functions.length>1000)throw new Error('Native function specialization limit exceeded');
    const id=functions.length,fn=`fn${id}`;functions.push('');specializations.set(key,{fn,input,output});
    const lines=[`func(m *Machine) ${fn}(${params(input.length)}) ${returns(output.length)} {`];
    for(const clause of definitions.get(name)) {
      const arity=clause.patterns.length,env=copyEnv(types.globals),signature=freshTypes(input,output,latent(effect));
      const ins=items(signature.input),outs=items(signature.output);
      env.locals=new Set();
      clause.patterns.forEach((p,i)=>types.pattern(p,ins[ins.length-arity+i],env));
      const remaining=arity?ins.slice(0,-arity):ins;
      const guard=clause.guard?types.analyze(clause.guard,tuple(remaining),new Map(env)):null;
      const bodyInput=guard?items(guard.output).slice(0,-1):remaining;
      const analysis=types.analyze(clause.body,tuple(bodyInput),env);
      T.unify(analysis.output,tuple(outs),clause.token);if(typedDispatch)T.specializeEffects(analysis.effects,signature.effects,clause.token);
      const ctx=context(),actual=args(input.length),argValues=arity?actual.slice(-arity):[];
      lines.push(`{ e:=m.globals.clone();if matches([]Pattern{${clause.patterns.map(pattern)}},[]any{${argValues}},e){`);
      let bodyValues=arity?actual.slice(0,-arity):actual;
      if(guard) {
        ctx.lines.push('g:=e.clone();_ = g');
        bodyValues=emit(clause.guard,[...bodyValues],'g',new Map(),guard.trace,ctx);
        if(bodyValues.never){finish(ctx,bodyValues);lines.push(...ctx.lines,'} }');continue;}
        ctx.lines.push(`if boolean(${bodyValues.pop()},${location(clause.token)}) {`);
      }
      const values=emit(clause.body,bodyValues,'e',new Map(),analysis.trace,ctx);
      types.describe(analysis.trace,{kind:'function',name,signature:key,patterns:clause.patterns},ins,outs);
      if(guard)types.describe(guard.trace,{kind:'guard',name,signature:key});
      finish(ctx,values);if(guard)ctx.lines.push('}');lines.push(...ctx.lines,'} }');
    }
    lines.push(`fail(${location(definitions.get(name)[0].token)},${str('No matching pattern for '+name)});${failReturn(output.length)}`,'}');
    functions[id]=lines.join('\n');return specializations.get(key);
  }
  function binaryCall(op,a,b,effect,ctx) {
    const m=definitions.methods?.get(op.value);
    if(m) {
      const input=items(T.prune(effect).input),type=T.prune(input.at(-2));
      const target=definitions.classes.get(m.className).instances.get(instanceKey(type))?.implementations.get(op.value);
      if(target){const spec=named(target,effect);return ctx.call(`m.${spec.fn}`,[a,b],1)[0];}
    }
    if(['==','/=','<','<=','>','>='].includes(op.value)){
      const type=T.prune(items(T.prune(effect).input).at(-2)),order=!['==','/='].includes(op.value),value=`${comparisonFunction(type,order)}(m,${a},${b})`;
      return ctx.value(order?`${value}${op.value}0`:op.value==='/='?`!${value}`:value);
    }
    return ctx.value(['.&.','.|.','.<<.','.>>.'].includes(op.value)?`m.bitOperation(${str(op.value)},${a},${b},${location(op)})`:`binary(${str(op.value)},${a},${b},${location(op)})`);
  }
  function emit(nodes,values,env,holes,trace,ctx) {
    holes.references ??= new Map();
    ctx.lines.push(`m.enter(${location(nodes[0])})`);
    for(const instruction of types.instructions(nodes,trace,{local:env!=='m.globals'})) {
      const n=instruction.source;
      if(n.kind==='capture') {
        const snapshot=[...values];
        for(const s of n.slots){const value=snapshot[snapshot.length-1-s.index];holes.references.set(s,value);if(s.capturedName)ctx.lines.push(`${env}.declare(${str(s.capturedName)},${value},false,${location(s)})`);}
        const removed=[...new Set(n.slots.filter(s=>!s.peek).map(s=>s.index))].sort((a,b)=>a-b);
        for(const index of removed)values.splice(snapshot.length-1-index,1);
        continue;
      }
      const at=location(n),info=instruction.typing&&{...instruction.typing,ownership:instruction.ownership};if(!info)break;ctx.lines.push(`m.tick(${at})`);
      const child=(body,initial=[],bound=holes)=>{
        const e=`e${next++}`;ctx.lines.push(`${e}:=${env}.clone();_=${e}`);
        const result=emit(body,initial,e,bound,trace,ctx);if(result.never)throw new StoppedEmission();return result;
      };
      try {
      if(n.kind==='reference')values.push(holes.references.get(n));
      else if(n.kind==='literal'){
        const literal=typeof n.value==='number'&&n.numericKind!=='float'&&Number.isInteger(n.value)?T.integerLiteralInfo(definitions,n,T.prune(info.output).item):null;
        if(literal?.conversion){const value=ctx.value(lit(n.value,'int',n.numberSource));if(literal.conversion.target==='fromInt')values.push(ctx.value(`m.numericCast(${value},${str(literal.conversion.destination)},${location(n)})`));else{const spec=named(literal.conversion.target,literal.effect);values.push(...ctx.call(`m.${spec.fn}`,[value],1));}}
        else values.push(ctx.value(lit(n.value,literal?.type||T.numericName(T.prune(info.output).item)||(n.numericKind==='float'?'float':'int'),n.numberSource)));
      }
      else if(n.kind==='interpolation') {
        const count=n.fields.filter(f=>f.empty).length,arguments_=count?values.splice(-count):[];let index=0;
        const parts=[str(n.chunks[0])];
        for(let i=0;i<n.fields.length;i++){
          const f=n.fields[i],value=f.empty?arguments_[index++]:child(f.body)[0];
          parts.push(`stringValue(${shown(value,info.formatTypes[i],ctx,at,true)},${at})`,str(n.chunks[i+1]));
        }
        values.push(ctx.value(parts.join('+')));
      }
      else if(n.kind==='missing'){if(holes.has(n))values.push(holes.get(n));}
      else if(n.kind==='label') {const local=`labelEnv${next++}`;ctx.lines.push(`${local}:=${env}.clone();${local}.declare(${str(n.key)},&EffectLabel{},false,${at})`);values=emit(n.body,values,local,holes,trace,ctx);}
      else if(n.kind==='borrow'){
        const inner=context(),e=`loanEnv${next++}`,ref=`loanRef${next++}`,returned=`loanResult${next++}`;
        inner.lines.push(`${e}:=${env}.clone();${ref}:=beginBorrow(${env}.values[${str(n.owner)}],${at});defer ${ref}.close();${e}.declare(${str(n.reference)},${ref},false,${at})`);
        const output=emit(n.body,[...values],e,holes,trace,inner);
        ctx.lines.push(`${returned}:=func() []any{${inner.lines.join(';')};${output.never?'panic("Non-returning borrow returned")':`return []any{${output}}`}}();_=${returned}`);
        values=items(info.output).map((_,i)=>ctx.value(`${returned}[${i}]`));
      }
      else if(n.kind==='mask') {
        const inner=context(),result=emit(n.body,[...values],env,holes,trace,inner),returned=`masked${next++}`;
        ctx.lines.push(`${returned}:=m.mask(func(m *Machine) []any {${inner.lines.join(';')};return []any{${result.never?'':result}}},${str(n.operation)},${n.target?`labelTarget(${env}.read(${str(n.target)}),${at})`:'nil'},${at});_=${returned}`);
        values=items(info.output).map((_,i)=>ctx.value(`${returned}[${i}]`));
      }
      else if(n.kind==='application')values=emit(info.application,values,env,holes,trace,ctx);
      else if(info.borrowCall){
        const local=`loanEnv${next++}`;
        ctx.lines.push(`${local}:=${env}.clone();_=${local}`);
        values=emit(info.borrowCall,values,local,holes,trace,ctx);
      }
      else if(n.kind==='scope'){
        if(n.single)values.push(child(n.body)[0]);
        else values=child(n.body,values);
      }
      else if(n.kind==='record') {
        const missing=missingOperands([n]).filter(h=>!holes.has(h)),bindings=new Map(holes),vs=missing.length?values.splice(-missing.length):[];
        bindings.references=holes.references;missing.forEach((h,i)=>bindings.set(h,vs[i]));
        const fields=n.fields.map(f=>`${str(f.name)}:${child(f.body,[],bindings)[0]}`);
        values.push(ctx.value(`&Record{map[string]any{${fields.join(',')}}}`));
      }
      else if(n.kind==='dict'){const pairs=[];for(let j=0;j<n.fields.length;j+=2){const k=child(n.fields[j].body,[],holes)[0],v=child(n.fields[j+1].body,[],holes)[0];pairs.push(`[2]any{${k},${v}}`);}values.push(ctx.value(`makeDict([][2]any{${pairs.join(',')}},${hasher(T.prune(info.output).item.args[0])})`));}
      else if(n.kind==='tuple')values.push(ctx.value(`&Tuple{[]any{${child(n.body,[],holes).join(',')}}}`));
      else if(n.kind==='path-update') {
        const original=values.pop(),args=n.fields.slice(0,-1).map(f=>child(f.body,[],holes)[0]);
        const path=n.path.map((p,depth)=>{
          if(p.kind==='field')return `UpdatePart{kind:"field",name:${str(p.name)}}`;
          if(p.kind==='tuple-index')return `UpdatePart{kind:"tuple",index:float64(${p.index})}`;
          const methods=info.indexPaths[depth],get=context();
          const read=indexCall('at',['v','i'],methods.get,get,at);
          const fields=[`kind:"list"`,`optional:${!!p.optional}`,`index:${args[p.argument]}`,
            `get:func(m *Machine,v,i any) any{${get.lines.join(';')};return ${read}}`];
          if(methods.set){
            const set=context(),reuse=depth===0&&optimizeVectors&&(info.ownership?.mode==='move'||vectorReuse.has(n));
            const write=indexCall('setAt',['v','i','x'],methods.set,set,at,reuse);
            fields.push(`set:func(m *Machine,v,i,x any) any{${set.lines.join(';')};return ${write}}`);
          }
          return `UpdatePart{${fields.join(',')}}`;
        });
        const pathValue=`path${next++}`;ctx.lines.push(`${pathValue}:=[]UpdatePart{${path}}`);
        if(n.defaulting||n.path.some(p=>p.optional)){
          const inner=context(),e=`e${next++}`;inner.lines.push(`${e}:=${env}.clone();_=${e}`);
          const ambient=n.updating?values.map(value=>ctx.value(value)):[];
          const result=emit(n.fields.at(-1).body,n.updating?[...values,'old']:[],e,n.updating?new Map():holes,trace,inner);
          if(result.never)inner.lines.push('return nil');
          else {
            const replacement=result.pop();
            if(ambient.length)inner.lines.push(`${ambient}=${result}`);
            inner.lines.push(`return ${replacement}`);
          }
          if(n.updating)values=ambient;
          values.push(ctx.value(`m.modifyUpdate(${original},${pathValue},func(old any) any{${inner.lines.join(';')}},${!!n.defaulting},${at})`));
          continue;
        }
        const old=n.updating?ctx.value(`m.readUpdatePath(${original},${pathValue},${at})`):null;
        const result=child(n.fields.at(-1).body,n.updating?[...values,old]:[],n.updating?new Map():holes);
        const replacement=result.pop();
        if(n.updating)values=result;
        values.push(ctx.value(`m.copyUpdate(${original},${pathValue},${replacement},${at},${(optimizeVectors&&(info.ownership?.mode==='move'||vectorReuse.has(n)))})`));
      }
      else if(n.kind==='list-index'){
        if(n.sliceMethod){const xs=values.pop(),args=[xs,...n.fields.map(f=>child(f.body,[],holes)[0])];values.push(sliceCall(n.sliceMethod,args,info.indexGet,ctx,at));continue;}
        const xs=values.pop(),index=child(n.body,[],holes)[0];
        if(!n.optional)values.push(indexCall('at',[xs,index],info.indexGet,ctx,at));
        else {const inner=context(),value=indexCall('at',[xs,index],info.indexGet,inner,at);
          values.push(ctx.value(`m.handle(func(m *Machine) []any {${inner.lines.join(';')};return []any{&ADT{"option","Some",[]any{${value}}}}},map[string]EffectHandler{"exn":func(_ []any,_ *Continuation) []any{return []any{&ADT{"option","None",nil}}}},${at})[0]`));}
      }
      else if(n.kind==='tuple-index')values.push(ctx.value(`tupleIndex(${values.pop()},${n.index},${location(n)})`));
      else if(n.kind==='field')values.push(ctx.value(`recordField(${values.pop()},${str(n.name)},${location(n)})`));
      else if(n.kind==='list')values.push(ctx.value(`[]any{${child(n.body,[],holes).join(',')}}`));
      else if(n.kind==='quote') {
        const id=registerSite(n,info.env);
        values.push(ctx.value(`&Quote{${id},${env}.clone()}`));
      } else if(n.kind==='local-function') {
        const id=registerSite(n,info.localEnv),captured=`e${next++}`;
        ctx.lines.push(`${captured}:=${env}.clone()`);
        const q=ctx.value(`&Quote{${id},${captured}}`);
        ctx.lines.push(`${captured}.declare(${str(n.name)},${q},false,${at});${env}.declare(${str(n.name)},${q},false,${at})`);
      } else if(n.kind==='bind') {
        const vs=values.splice(values.length-n.patterns.length),matched=`e${next++}`;
        ctx.lines.push(`${matched}:=fresh();if !matches([]Pattern{${n.patterns.map(pattern)}},[]any{${vs}},${matched}) {fail(${at},"Assignment pattern did not match")}`);
        n.names.forEach((name,i)=>ctx.lines.push(`${env}.declare(${str(name)},${matched}.read(${str(name)}),${n.mutable[i]},${at})`));
      } else if(n.kind==='case') {
        const original=[...values],outputs=items(info.output).map(()=>`v${next++}`),matched=`matched${next++}`;
        outputs.forEach(v=>ctx.lines.push(`var ${v} any;_=${v}`));ctx.lines.push(`${matched}:=false`);
        for(const branch of n.branches) {
          const count=branch.patterns.length,e=`e${next++}`,args=count?original.slice(-count):[];
          let trial=count?original.slice(0,-count):[...original];
          ctx.lines.push(`if !${matched} {${e}:=${env}.clone();_=${e};if matches([]Pattern{${branch.patterns.map(pattern)}},[]any{${args}},${e}) {`);
          if(branch.guard) {
            const g=`e${next++}`;ctx.lines.push(`${g}:=${e}.clone();_=${g}`);
            trial=emit(branch.guard,trial,g,new Map(),trace,ctx);
            if(trial.never){ctx.lines.push('} }');continue;}
            ctx.lines.push(`if boolean(${trial.pop()},${location(branch.token)}) {`);
          }
          const result=emit(branch.body,trial,e,new Map(),trace,ctx);
          if(outputs.length && !result.never)ctx.lines.push(`${outputs}=${result}`);
          ctx.lines.push(`${matched}=true`);
          if(branch.guard)ctx.lines.push('}');ctx.lines.push('} }');
        }
        ctx.lines.push(`if !${matched} {fail(${at},"No matching case branch")}`);
        values=outputs;
      } else if(n.kind==='update') {
        const names=n.names||[n.name];
        const result=child(info.updateBody||n.body,n.updating?values:n.fromStack?values.splice(-names.length):[]);
        const replacements=result.splice(-names.length);
        if(n.updating)values=result;
        names.forEach((name,i)=>ctx.lines.push(`${env}.update(${str(name)},${replacements[i]},${at})`));
      } else if(n.kind==='binary' || n.kind==='comparison-chain') {
        const missing=missingOperands([n]).filter(h=>!holes.has(h)),bindings=new Map(holes),vs=missing.length?values.splice(-missing.length):[];
        bindings.references=holes.references;
        missing.forEach((h,i)=>bindings.set(h,vs[i]));
        if(n.kind==='comparison-chain') {
          let left=child(n.operands[0],[],bindings)[0];
          const result=ctx.value('true');let closed=false;
          for(let i=0;i<n.operators.length;i++) {
            const op=n.operators[i];let right;
            try{right=child(n.operands[i+1],[],bindings)[0];}
            catch(error){if(!(error instanceof StoppedEmission)||i===0)throw error;for(let j=0;j<i;j++)ctx.lines.push('}');closed=true;break;}

            ctx.lines.push(`${result}=${binaryCall(op,left,right,info.operatorEffects[i],ctx)}`);
            if(i<n.operators.length-1)ctx.lines.push(`if boolean(${result},${location(op)}) {`);
            left=right;
          }
          if(!closed)for(let i=1;i<n.operators.length;i++)ctx.lines.push('}');
          values.push(result);continue;
        }
        if(['&&','||'].includes(n.value)){
          const a=child(n.left,[],bindings)[0],result=ctx.value(a);let condition=a;
          if(n.value==='||'){const type=T.prune(info.orElsePredicate.dispatchType),target=definitions.classes.get('orElse').instances.get(instanceKey(type))?.implementations.get('hasValue');if(!target)throw new StaticTypeError('Ambiguous orElse instance',n);const spec=named(target,info.orElsePredicate);condition=ctx.call(`m.${spec.fn}`,[a],1)[0];}
          ctx.lines.push(`if ${n.value==='||'?'!':''}boolean(${condition},${at}) {`);
          try{const b=child(n.right,[],bindings)[0];const selected=n.value==='||'?binaryCall(n,a,b,info.operatorEffects[0],ctx):b;ctx.lines.push(`${result}=${selected}`);}catch(error){if(!(error instanceof StoppedEmission))throw error;}
          ctx.lines.push('}');values.push(result);continue;
        }
        const a=child(n.left,[],bindings)[0],b=child(n.right,[],bindings)[0];
        values.push(binaryCall(n,a,b,info.operatorEffects[0],ctx));
      } else if(!n.intrinsicReference&&info.env.has(n.value)) {
        const value=ctx.value(`${env}.read(${str(n.value)})`);
        if(info.env.get(n.value).callable)invoke(ctx,value,values,info.effect,at);
        else values.push(value);
        if(n.ephemeral)ctx.lines.push(`delete(${env}.values,${str(n.value)});delete(${env}.locals,${str(n.value)})`);
      }
      else if(definitions.methods?.get(n.value)?.borrowedReceiver){
        const method=definitions.methods.get(n.value),effect=info.effect;
        const args=values.splice(-method.inputCount),type=T.prune(effect.dispatchType);
        const target=lookupInstance(definitions.classes.get(method.className),[type])?.implementations.get(n.value);
        if(target){
          if(effect.borrowedOriginal)values.push(...callOwnedMethod(target,args,effect,ctx,at));
          else {
            const spec=named(target,effect);
            values.push(...ctx.call(`m.${spec.fn}`,args,spec.output.length));
          }
        }else{
          const ref=effect.borrowedOriginal?null:args[0];
          const owned=ref?ownedBorrowMethod(effect,method):effect;
          if(ref)args[0]=ctx.value(`readBorrow(${ref},${at})`);
          if(method.indexUpdate){
            const spec=named('__tc_'+n.value,owned);
            args.splice(0,args.length,...ctx.call(`m.${spec.fn}`,args,spec.output.length));
          }else {
            builtin(n,{...info,effect:owned,input:owned.input,output:owned.output},args,ctx,env,at);
            if(n.value==='pop')args.reverse();
          }
          if(ref)ctx.lines.push(`writeBorrow(${ref},${args.shift()},${at})`);
          values.push(...args);
        }
      }
      else if(definitions.methods?.get(n.value)?.indexUpdate) {
        const type=T.prune(info.effect.dispatchType);
        const target=lookupInstance(definitions.classes.get('indexSet'),[type])?.implementations.get(n.value)||'__tc_'+n.value;
        const spec=named(target,info.effect),args=values.splice(-spec.input.length);
        values.push(...ctx.call(`m.${spec.fn}`,args,spec.output.length));
      }
      else if(definitions.methods?.has(n.value) && !definitions.methods.get(n.value).specialEach && !definitions.methods.get(n.value).specialHash && !definitions.methods.get(n.value).specialShow && !definitions.methods.get(n.value).specialIndex && !definitions.methods.get(n.value).specialSlice && !definitions.methods.get(n.value).specialCast && !definitions.methods.get(n.value).specialBits) {
        const m=definitions.methods.get(n.value),input=items(T.prune(info.effect).input);
        let type=T.prune(info.effect.dispatchType||input[input.length-m.inputCount+m.dispatchIndex]);if(type.numericLiterals){T.unify(type,{tag:'atom',name:'int'},n);type=T.prune(type);}
        const target=lookupInstance(definitions.classes.get(m.className),(info.effect.dispatchTypes||[type]).map(t=>{t=T.prune(t);if(t.numericLiterals){T.unify(t,{tag:'atom',name:'int'},n);t=T.prune(t);}return t;}))?.implementations.get(n.value);
        if(!target&&(m.collectionQuery||m.collectionOperation))builtin(n,info,values,ctx,env,at);
        else{
          if(!target)throw new StaticTypeError(`Ambiguous or unresolved class method: ${n.value}; add a type annotation`,n);
          const spec=named(target,info.effect),vs=values.splice(values.length-spec.input.length);
          values.push(...ctx.call(`m.${spec.fn}`,vs,spec.output.length));
        }
      }
      else if(definitions.has(n.value)) {
        const spec=named(n.value,info.effect),vs=values.splice(values.length-spec.input.length);
        values.push(...ctx.call(`m.${spec.fn}`,vs,spec.output.length));
      } else if(definitions.constructors?.has(n.value)) {
        const c=definitions.constructors.get(n.value),vs=c.fields.length?values.splice(-c.fields.length):[];
        values.push(ctx.value(`&ADT{${str(c.typeName)},${str(c.name)},[]any{${vs}}}`));
      } else if(definitions.effects?.has(n.value)) {
        const op=definitions.effects.get(n.value),args=op.syntax.input[0]?.tag==='stack-row'?values.splice(0):op.inputCount?values.splice(-op.inputCount):[];
        if(op.builtin&&op.group==='io'&&n.value==='read'){
          values.push(ctx.value(`m.readEffect(${at},${n.target?`labelTarget(${env}.read(${str(n.target)}),${at})`:"nil"})`));
          continue;
        }
        const result=`effect${next++}`;ctx.lines.push(`${result}:=m.performRoute(${str(n.value)},[]any{${args}},${at},${!!op.never},${n.target?`labelTarget(${env}.read(${str(n.target)}),${at})`:"nil"},0);_=${result}`);
        for(let i=0;i<(op.syntax.output[0]?.tag==='stack-row'?items(info.effect.output).length:op.outputCount);i++)values.push(ctx.value(`${result}[${i}]`));
      } else builtin(n,info,values,ctx,env,at);
      if(T.isBottom(info.output)){ctx.lines.push('panic("Non-returning computation returned")');return neverValues();}
      } catch(error){if(error instanceof StoppedEmission)return neverValues();throw error;}
    }
    ctx.lines.push('m.depth--');return values;
  }
  function walker(ctx,value,type,at) {
    type=T.prune(type);
    if(type.tag==='stream')return `${value}.(*Stream).walk`;
    if(type.tag==='var')return ctx.value(`&Stream{func(m *Machine,visit func(any)){m.walkUnresolved(${value},visit,${at})}}`)+'.(*Stream).walk';
    const name=`walk${next++}`;
    ctx.lines.push(`${name}:=func(m *Machine,visit func(any)){`);
    if(type.tag==='list')ctx.lines.push(`for _,x:=range list(${value},${at}){visit(x)}`);
    else if(type.tag==='adt'&&['deque','heap'].includes(type.name))ctx.lines.push(`for _,item:=range ${value}.(*Collection).values(){visit(item)}`);
    else if(type.tag==='adt'&&type.name==='dict')ctx.lines.push(`${value}.(*Dict).walk(func(k,v any){visit(&Tuple{[]any{k,v}})})`);
    else if(type.tag==='atom' && type.name==='range')ctx.lines.push(`r:=${value}.(*Range);for i:=0;i<r.count();i++{m.tick(${at});visit(r.start+int64(i)*r.step())}`);
    else {
      const instance=definitions.classes?.get('streem')?.instances.get(instanceKey(type)),target=instance?.implementations.get('each');
      if(!target)throw new Error('No native each instance for '+formatType(type));
      const item=T.variable(),callback=T.quote(T.stack(T.EMPTY,item),T.EMPTY),effect=T.quote(T.stack(T.EMPTY,type,callback),T.EMPTY);
      const spec=named(target,effect);
      ctx.lines.push(`m.${spec.fn}(${value},&NativeVisitor{visit})`);
    }
    ctx.lines.push('}');return name;
  }
  function transformedStream(name,mode,source,sourceType,arg,argType,label,ctx,at) {
    const walk=walker(ctx,source,sourceType,at),inner=context();let count=null;
    if(countTransform(mode))count=ctx.value(`m.iterationCount(${arg},${str(name)},${at})`);
    if(callbackTransform(mode)) {
      const mapped=['item'];invoke(inner,arg,mapped,T.prune(argType),at);
      if(T.prune(argType).originalNever)inner.lines.push('panic("Non-returning callback returned")');
      else if(mode==='map')inner.lines.push(`visit(${mapped[0]})`);
      else if(mode==='flatMap') {const nestedType=T.prune(T.prune(argType).output).item,nested=walker(inner,mapped[0],nestedType,at);inner.lines.push(`${nested}(m,visit)`);}
      else if(mode==='filter')inner.lines.push(`if boolean(${mapped[0]},${at}){visit(item)}`);
      else if(mode==='takeWhile')inner.lines.push(`if !boolean(${mapped[0]},${at}){stop()};visit(item)`);
      else inner.lines.push(`if !boolean(${mapped[0]},${at}){skipping=false;visit(item)}`);
    } else if(mode==='flatten') {const nested=walker(inner,'item',T.iterableItem(sourceType),at);inner.lines.push(`${nested}(m,visit)`);}
    else if(mode==='skip')inner.lines.push('if remaining>0{remaining--;return};visit(item)');
    else inner.lines.push('visit(item);remaining--;if remaining==0{stop()}');
    const prefix=mode==='skipWhile'?'if !skipping{visit(item);return};':'';
    const state=count?`remaining:=${count}.(float64);${mode==='take'?'if remaining==0{return};':''}`:mode==='skipWhile'?'skipping:=true;':'';
    return ctx.value(`&Stream{func(m *Machine,visit func(any)){iterationBoundary(func(stop func()){${state}m.loop(func(m *Machine){${walk}(m,func(item any){${prefix}${inner.lines.join(';')}})},${at},${streamTransforms.has(name)?label:'nil'},${!streamTransforms.has(name)})})}}`);
  }
  function indexCall(name,args,effect,ctx,at,reuse=false){
    const inputs=items(T.prune(effect).input),type=T.prune(effect.dispatchType||inputs.at(name==='at'?-2:-3));
    const target=lookupInstance(definitions.classes.get(name==='at'?'indexGet':'indexSet'),[type])?.implementations.get(name);
    if(target){
      if(effect.borrowedOriginal)return callOwnedMethod(target,args,effect,ctx,at)[0];
      const spec=named(target,effect);return ctx.call(`m.${spec.fn}`,args,1)[0];
    }
    return ctx.value(name==='at'?`m.listIndex(${args},${at})`:`m.indexSetOwned(${args},${at},${reuse})`);
  }
  function callOwnedMethod(target,args,effect,ctx,at){
    const original=effect.borrowedOriginal;
    const input=items(original.input).slice(-args.length);
    const output=effect.borrowedResultCount?items(original.output).slice(-effect.borrowedResultCount):[];
    const spec=named(target,T.quote(tuple(input),tuple(output),original.effects));
    const cell=`loanCell${next++}`,ref=`loanRef${next++}`;
    const call=`m.${spec.fn}(${[ref,...args.slice(1)]})`;
    const bindings=output.length?`item:=${call};`:`${call};`;
    const values=output.length?`${cell}.value,item`:`${cell}.value`,result=`loanResult${next++}`;
    ctx.lines.push(`${result}:=func() []any{${cell}:=&Cell{value:${args[0]}};${ref}:=beginBorrow(${cell},${at});defer ${ref}.close();${bindings}return []any{${values}}}()`);
    return [ctx.value(`${result}[0]`),...output.map((_,i)=>ctx.value(`${result}[${i+1}]`))];
  }
  function sliceCall(name,args,effect,ctx,at){
    const type=T.prune(effect.dispatchType),target=definitions.classes.get('slice').instances.get(instanceKey(type))?.implementations.get(name);
    if(target){const spec=named(target,effect);return ctx.call(`m.${spec.fn}`,args,1)[0];}
    return ctx.value(`m.sliceVector(${args[0]},${name==='sliceTo'?'int64(0)':args[1]},${name==='sliceFrom'?'int64(0)':args.at(-1)},${name==='sliceFrom'},${at})`);
  }
  function comparisonFunction(type,order=false){
    type=T.prune(type);const key=(order?'ord:':'eq:')+formatTypeKey(type);if(comparisonNames.has(key))return comparisonNames.get(key);
    const index=hashFunctions.length,name=`compareType${index}`,ret=order?'int':'bool';hashFunctions.push('');comparisonNames.set(key,name);
    const c=definitions.classes.get(order?'ord':'eq'),instance=c?.instances.get(instanceKey(type)),ctx=context();
    const custom=op=>{const target=instance?.implementations.get(op);if(!target)return null;const effect=T.instantiate(types.functions.get(target));T.unify(effect.input,T.stack(T.EMPTY,type,type));const spec=named(target,effect);return ctx.call(`m.${spec.fn}`,['a','b'],1)[0];};
    if(instance?.implementations.get(order?'<':'==')){
      if(order){ctx.lines.push(`if ${custom('<')}.(bool){return -1}`);ctx.lines.push(`if ${custom('>')}.(bool){return 1};return 0`);}else ctx.lines.push(`return ${custom('==')}.(bool)`);
    }else if(type.tag==='list'){
      const compare=comparisonFunction(type.item,order);ctx.lines.push(`xs,ys:=a.([]any),b.([]any)`);
      if(order)ctx.lines.push(`for i:=0;i<len(xs)&&i<len(ys);i++{if n:=${compare}(m,xs[i],ys[i]);n!=0{return n}};return compareSize(len(xs),len(ys))`);
      else ctx.lines.push(`if len(xs)!=len(ys){return false};for i:=range xs{if !${compare}(m,xs[i],ys[i]){return false}};return true`);
    }else if(type.tag==='tuple'){
      const ts=[...type.items];let tail=T.prune(type.tail);while(tail.tag==='tuple-tail'){ts.push(...tail.items);tail=T.prune(tail.tail);}
      ctx.lines.push('xs,ys:=a.(*Tuple).items,b.(*Tuple).items;_=xs;_=ys');
      if(!order)ctx.lines.push('if len(xs)!=len(ys){return false}');
      ts.forEach((t,i)=>ctx.lines.push(order?`if n:=${comparisonFunction(t,true)}(m,xs[${i}],ys[${i}]);n!=0{return n}`:`if !${comparisonFunction(t)}(m,xs[${i}],ys[${i}]){return false}`));ctx.lines.push(order?'return 0':'return true');
    }else if(type.tag==='record'){
      const fields=new Map();let row=T.prune(type.row);while(row.tag==='record-row'){for(const [k,v] of row.fields)fields.set(k,v);row=T.prune(row.tail);}
      const cases=[...fields].map(([k,v])=>`case ${str(k)}:${order?`if n:=${comparisonFunction(v,true)}(m,x.fields[k],y.fields[k]);n!=0{return n}`:`if !${comparisonFunction(v)}(m,x.fields[k],y.fields[k]){return false}`}`).join(';');
      ctx.lines.push(`x,y:=a.(*Record),b.(*Record);if len(x.fields)!=len(y.fields){${order?'return compareSize(len(x.fields),len(y.fields))':'return false'}};keys:=[]string{};for k:=range x.fields{keys=append(keys,k)};sort.Strings(keys);for _,k:=range keys{if _,ok:=y.fields[k];!ok{${order?'return -1':'return false'}};switch k{${cases?cases+';':''}default:${order?'if n:=compareScalar(x.fields[k],y.fields[k]);n!=0{return n}':'if !equal(x.fields[k],y.fields[k]){return false}'}}};return ${order?'0':'true'}`);
    }else if(type.tag==='adt'&&['option','result'].includes(type.name)){
      const cases=type.name==='option'?[['Some',type.args[0]]]:[['Ok',type.args[0]],['Err',type.args[1]]];
      ctx.lines.push(`x,y:=a.(*ADT),b.(*ADT);if x.constructor!=y.constructor{${order?'return compareSize(constructorRank(x.constructor),constructorRank(y.constructor))':'return false'}};switch x.constructor{${cases.map(([name,t])=>`case ${str(name)}:return ${comparisonFunction(t,order)}(m,x.fields[0],y.fields[0])`).join(';')}};return ${order?'0':'true'}`);
    }else if(type.tag==='adt'&&type.name==='dict'){
      const kc=comparisonFunction(type.args[0],order),vc=comparisonFunction(type.args[1],order);
      ctx.lines.push('x,y:=a.(*Dict),b.(*Dict);xs,ys:=[][2]any{},[][2]any{};x.walk(func(k,v any){xs=append(xs,[2]any{k,v})});y.walk(func(k,v any){ys=append(ys,[2]any{k,v})})');
      if(order)ctx.lines.push(`sort.Slice(xs,func(i,j int)bool{return ${kc}(m,xs[i][0],xs[j][0])<0});sort.Slice(ys,func(i,j int)bool{return ${kc}(m,ys[i][0],ys[j][0])<0});for i:=0;i<len(xs)&&i<len(ys);i++{if n:=${kc}(m,xs[i][0],ys[i][0]);n!=0{return n};if n:=${vc}(m,xs[i][1],ys[i][1]);n!=0{return n}};return compareSize(len(xs),len(ys))`);
      else ctx.lines.push(`if len(xs)!=len(ys){return false};for _,p:=range xs{found:=-1;for j,q:=range ys{if ${kc}(m,p[0],q[0]){found=j;break}};if found<0||!${vc}(m,p[1],ys[found][1]){return false};ys=append(ys[:found],ys[found+1:]...)};return true`);
    }else ctx.lines.push(order?'return compareScalar(a,b)':'return equal(a,b)');
    hashFunctions[index]=`func ${name}(m *Machine,a,b any) ${ret} {${ctx.lines.join(';')}}`;return name;
  }
  function hashFunction(type){
    type=T.prune(type);const key=formatTypeKey(type);if(hashNames.has(key))return hashNames.get(key);
    const name=`hashType${hashFunctions.length}`,index=hashFunctions.length;hashFunctions.push('');hashNames.set(key,name);
    const ctx=context(),target=definitions.classes.get('hash')?.instances.get(instanceKey(type))?.implementations.get('hash');
    if(target){const effect=T.instantiate(types.functions.get(target));T.unify(effect.input,T.stack(T.EMPTY,type));const spec=named(target,effect),result=ctx.call(`m.${spec.fn}`,['value'],1)[0];ctx.lines.push(`return hashAny(${result})`);}
    else if(type.tag==='list')ctx.lines.push(`h:=hashText("vector");for _,item:=range value.([]any){h=hashMix(h,${hashFunction(type.item)}(m,item))};return h`);
    else if(type.tag==='tuple'){
      const ts=[...type.items];let tail=T.prune(type.tail);while(tail.tag==='tuple-tail'){ts.push(...tail.items);tail=T.prune(tail.tail);}
      ctx.lines.push(`h:=hashText("tuple");items:=value.(*Tuple).items;_ = items;${ts.map((t,i)=>`h=hashMix(h,${hashFunction(t)}(m,items[${i}]))`).join(';')};return h`);
    }else if(type.tag==='record'){
      const fields=new Map();let row=T.prune(type.row);while(row.tag==='record-row'){for(const [k,v] of row.fields)fields.set(k,v);row=T.prune(row.rest||row.tail);}
      const cases=[...fields].map(([k,v])=>`case ${str(k)}:h=hashMix(h,${hashFunction(v)}(m,r.fields[k]))`).join(';');
      ctx.lines.push(`r:=value.(*Record);h:=hashText("record");keys:=[]string{};for k:=range r.fields{keys=append(keys,k)};sort.Strings(keys);for _,k:=range keys{h=hashMix(h,hashText(k));switch k{${cases?cases+';':''}default:h=hashMix(h,hashAny(r.fields[k]))}};return h`);
    }else if(type.tag==='adt'&&type.name==='dict')ctx.lines.push(`d:=value.(*Dict);sum:=uint32(0);d.walk(func(k,v any){sum+=hashMix(${hashFunction(type.args[0])}(m,k),${hashFunction(type.args[1])}(m,v))});return hashMix(hashMix(hashText("dict"),uint32(d.size)),sum)`);
    else if(type.tag==='adt'&&['option','result'].includes(type.name)){
      const cases=type.name==='option'?`case "Some":h=hashMix(h,${hashFunction(type.args[0])}(m,a.fields[0]))`:`case "Ok":h=hashMix(h,${hashFunction(type.args[0])}(m,a.fields[0]));case "Err":h=hashMix(h,${hashFunction(type.args[1])}(m,a.fields[0]))`;
      ctx.lines.push(`a:=value.(*ADT);h:=hashText(a.name+":"+a.constructor);switch a.constructor{${cases}};return h`);
    }else ctx.lines.push('return hashAny(value)');
    hashFunctions[index]=`func ${name}(m *Machine,value any) uint32 {${ctx.lines.join(';')}}`;return name;
  }
  const hasher=type=>`func(key any)uint32{return ${hashFunction(type)}(m,key)}`;
  function showFunction(type){
    type=T.prune(type);const key=formatTypeKey(type);if(showNames.has(key))return showNames.get(key);
    const index=hashFunctions.length,name=`showType${index}`;hashFunctions.push('');showNames.set(key,name);const ctx=context();
    const target=definitions.classes.get('show')?.instances.get(instanceKey(type))?.implementations.get('show');
    if(target){const effect=T.instantiate(types.functions.get(target));T.unify(effect.input,T.stack(T.EMPTY,type));const spec=named(target,effect),value=ctx.call(`m.${spec.fn}`,['value'],1)[0];ctx.lines.push(`return ${value}.(string)`);}
    else if(type.tag==='list')ctx.lines.push(`parts:=[]string{};for _,v:=range value.([]any){parts=append(parts,${showFunction(type.item)}(m,v))};return "["+strings.Join(parts,", ")+"]"`);
    else if(type.tag==='tuple'){
      const ts=[...type.items];let tail=T.prune(type.tail);while(tail.tag==='tuple-tail'){ts.push(...tail.items);tail=T.prune(tail.tail);}
      ctx.lines.push(`items:=value.(*Tuple).items;_=items;return "#("+strings.Join([]string{${ts.map((t,i)=>`${showFunction(t)}(m,items[${i}])`).join(',')}},", ")+")"`);
    }else if(type.tag==='record'){
      const fields=new Map();let row=T.prune(type.row);while(row.tag==='record-row'){for(const [k,v] of row.fields)fields.set(k,v);row=T.prune(row.tail);}
      const cases=[...fields].map(([k,v])=>`case ${str(k)}:shown=${showFunction(v)}(m,r.fields[k])`).join(';');
      ctx.lines.push(`r:=value.(*Record);if len(r.fields)==0{return "{:}"};parts,keys:=[]string{},[]string{};for k:=range r.fields{keys=append(keys,k)};sort.Strings(keys);for _,k:=range keys{shown:="";switch k{${cases?cases+';':''}default:shown=text(r.fields[k])};parts=append(parts,k+": "+shown)};return "{"+strings.Join(parts,", ")+"}"`);
    }else if(type.tag==='adt'&&type.name==='dict')ctx.lines.push(`d:=value.(*Dict);if d.size==0{return "[:]"};parts:=[]string{};for _,p:=range d.entries(){parts=append(parts,${showFunction(type.args[0])}(m,p[0])+": "+${showFunction(type.args[1])}(m,p[1]))};return "["+strings.Join(parts,", ")+"]"`);
    else if(type.tag==='adt'&&type.name==='mutref')ctx.lines.push('return "<mutref>"');
    else if(type.tag==='adt'&&['deque','heap'].includes(type.name))ctx.lines.push(`c:=value.(*Collection);parts:=[]string{};for _,item:=range c.values(){parts=append(parts,${showFunction(type.args[0])}(m,item))};return c.kind+" ["+strings.Join(parts,", ")+"]"`);
    else if(type.tag==='adt'){
      const constructors=[...definitions.constructors.values()].filter(c=>c.typeName===type.name);
      const cases=constructors.map(c=>{const display=c.token.sourceName||c.name,bindings=new Map(c.parameters.map((p,i)=>[p,type.args[i]]));return `case ${str(c.name)}:return ${c.fields.length?str('('+display+' ')+'+strings.Join([]string{'+c.fields.map((t,i)=>`${showFunction(T.syntaxType(t,bindings))}(m,a.fields[${i}])`).join(',')+'}," ")+")"':str(display)}`;});
      ctx.lines.push(`a:=value.(*ADT);switch a.constructor{${cases.join(';')}};return text(value)`);
    }else ctx.lines.push('return text(value)');
    hashFunctions[index]=`func ${name}(m *Machine,value any) string {${ctx.lines.join(';')}}`;return name;
  }
  function shown(value,type,ctx,at,rawString=false) {
    type=T.prune(type);
    const target=definitions.classes.get('show')?.instances.get(instanceKey(type))?.implementations.get('show');
    if(target){const effect=T.instantiate(types.functions.get('show'));T.unify(effect.input,T.stack(T.EMPTY,type));const spec=named(target,effect);return ctx.call(`m.${spec.fn}`,[value],1)[0];}
    if(rawString&&type.tag==='atom'&&type.name==='string')return ctx.value(`outputText(${value})`);
    return ctx.value(`${showFunction(type)}(m,${value})`);
  }
  function builtin(n,info,v,ctx,env,at) {
    const method=definitions.methods.get(n.value);
    const operation=method?.collectionOperation&&collectionOperationTarget(T.prune(info.effect.dispatchType),n.value);
    if(method?.collectionOperation&&(!operation||operation==='sinsert'))
      throw new StaticTypeError('Unsupported by the Go backend: '+n.value+' '+formatType(info.effect.dispatchType),n);
    const name=operation||n.value,pop=()=>v.pop(),topTypes=items(info.input),label=n.handlerLabel?`${env}.read(${str(n.handlerLabel)}).(*EffectLabel)`:'nil';
    const call=(q,t,values=v)=>invoke(ctx,q,values,T.prune(t),at);
    const returnedBreak=(result)=>{ctx.lines.push(`_=${result}`);if(v.length)ctx.lines.push(`if ${result}!=nil{${v}=${v.map((_,i)=>`${result}[${i}]`)}}`);};
    if(definitions.methods.get(name)?.collectionQuery){
      const types=items(info.effect.input),kind=collectionQueryType(T.prune(types.at(-1)),name),source=pop();
      if(!kind||kind==='set')throw new StaticTypeError('Unsupported by the Go backend: '+name+' '+formatType(types.at(-1)),n);
      if(name!=='in'){
        const size={vector:`len(list(${source},${at}))`,dict:`${source}.(*Dict).size`,deque:`${source}.(*Collection).size`,heap:`len(${source}.(*Collection).items)`,string:`len(stringValue(${source},${at}))`}[kind];
        v.push(ctx.value(kind==='range'?`${source}.(*Range).empty()`:name==='length'?`int64(${size})`:`${size}==0`));
        return;
      }
      const item=pop();
      if(kind==='string')v.push(ctx.value(`strings.ContainsRune(stringValue(${source},${at}),rune(${item}.(Char)))`));
      else if(kind==='range')v.push(ctx.value(`${source}.(*Range).contains(${item}.(int64))`));
      else if(kind==='dict')v.push(ctx.value(`${source}.(*Dict).contains(${item})`));
      else{
        const values=kind==='vector'?`list(${source},${at})`:`${source}.(*Collection).values()`;
        const eq=comparisonFunction(types.at(-2));
        v.push(ctx.value(`containsElement(m,${values},${item},${eq})`));
      }
      return;
    }
    if(name==='vpeek'||name==='vpop'){
      const source=pop();
      if(name==='vpeek')v.push(ctx.value(`vectorPeek(${source},${at})`));
      else v.push(...ctx.call('vectorPop',[source,at],2));
      return;
    }
    if(['windows','chunks','chunkBy','groupBy'].includes(name)){
      const arg=pop(),source=pop(),walk=walker(ctx,source,topTypes.at(-2),at),keyed=['chunkBy','groupBy'].includes(name),inner=context();
      let key='nil',count='int64(0)';
      if(keyed){const vs=['item'];invoke(inner,arg,vs,T.prune(topTypes.at(-1)),at);inner.lines.push(T.prune(topTypes.at(-1)).originalNever?'panic("Non-returning callback returned")':`return ${vs[0]}`);key=`func(item any)any{${inner.lines.join(';')}}`;}
      else count=ctx.value(`m.partitionCount(${arg},${str(name)},${at})`)+'.(int64)';
      if(name==='groupBy'){const result=ctx.value(`newDict(${hasher(T.prune(info.output).item.args[0])})`),br=`breakResult${next++}`;ctx.lines.push(`${br}:=m.loop(func(m *Machine){m.groupItems(${walk},${key},${result}.(*Dict))},${at},${label})`);v.push(result);returnedBreak(br);}
      else v.push(ctx.value(`&Stream{func(m *Machine,visit func(any)){m.loop(func(m *Machine){m.partitionItems(${walk},${key},${count},${str(name)},visit,${at})},${at},${label})}}`));
      return;
    }
    if(name==='nth'){
      const index=pop(),source=pop(),walk=walker(ctx,source,topTypes.at(-2),at),result=ctx.value('optionValue(nil,false)'),count=`remaining${next++}`,br=`breakResult${next++}`;
      ctx.lines.push(`${count}:=${index}.(int64);var ${br} []any;if ${count}>=0{iterationBoundary(func(stop func()){${br}=m.loop(func(m *Machine){${walk}(m,func(item any){if ${count}==0{${result}=optionValue(item,true);stop()};${count}--})},${at},${label})})}`);v.push(result);returnedBreak(br);return;
    }
    if(name==='zip'||name==='vzip'){
      const right=pop(),left=pop(),lw=walker(ctx,left,topTypes.at(-2),at),rw=walker(ctx,right,topTypes.at(-1),at);
      const body=`m.walkZip(${lw},${rw},visit,${at})`;
      if(name==='zip')v.push(ctx.value(`&Stream{func(m *Machine,visit func(any)){m.loop(func(m *Machine){${body}},${at},${label})}}`));
      else{const result=`zip${next++}`,br=`breakResult${next++}`;ctx.lines.push(`${result}:=[]any{};${br}:=m.loop(func(m *Machine){m.walkZip(${lw},${rw},func(item any){${result}=append(${result},item)},${at})},${at},${label})`);v.push(ctx.value(result));returnedBreak(br);}return;
    }
    if(transforms.has(name)) {
      const mode=transforms.get(name),arg=mode==='flatten'?null:pop(),source=pop(),sourceType=topTypes.at(mode==='flatten'?-1:-2),argType=mode==='flatten'?null:topTypes.at(-1);
      const stream=transformedStream(name,mode,source,sourceType,arg,argType,label,ctx,at);
      if(streamTransforms.has(name))v.push(stream);
      else {const result=`collected${next++}`,br=`breakResult${next++}`;ctx.lines.push(`${result}:=[]any{};${br}:=m.loop(func(m *Machine){${stream}.(*Stream).walk(m,func(item any){${result}=append(${result},item)})},${at},${label})`);v.push(ctx.value(result));returnedBreak(br);}
      return;
    }
    if(['sliceBetween','sliceFrom','sliceTo'].includes(name)){const args=v.splice(-(name==='sliceBetween'?3:2));v.push(sliceCall(name,args,info.effect,ctx,at));return;}
    if(['at','setAt'].includes(name)){const args=v.splice(-(name==='at'?2:3));v.push(indexCall(name,args,info.effect,ctx,at));return;}
    if(combinationNames.has(name)){
      const arg=name==='powerset'?null:pop(),source=pop(),walk=walker(ctx,source,topTypes.at(arg?-2:-1),at),rows=`choices${next++}`;
      let count='float64(0)',other='nil',extra='';
      if(name==='cartesianProduct'){const rightWalk=walker(ctx,arg,topTypes.at(-1),at);other=`other${next++}`;extra=`${other}:=[]any{};m.loop(func(m *Machine){${rightWalk}(m,func(v any){${other}=append(${other},v)})},${at},nil);`;}
      else if(arg){const checked=ctx.value(`m.iterationCount(${arg},${str(name)},${at})`);count=`number(${checked},${at})`;}
      v.push(ctx.value(`&Stream{func(m *Machine,visit func(any)){${rows}:=[]any{};m.loop(func(m *Machine){${walk}(m,func(v any){${rows}=append(${rows},v)})},${at},nil);${extra}m.combinations(${rows},${other},${count},${str(name)},visit,${at})}}`));return;
    }
    if(name==='hash'){const value=pop(),type=T.prune(topTypes.at(-1)),target=definitions.classes.get('hash')?.instances.get(instanceKey(type))?.implementations.get('hash');if(target){const effect=T.instantiate(types.functions.get(target));T.unify(effect.input,T.stack(T.EMPTY,type));const spec=named(target,effect);v.push(ctx.call(`m.${spec.fn}`,[value],1)[0]);}else v.push(ctx.value(`int64(${hashFunction(type)}(m,${value}))`));return;}
    if(Object.hasOwn(collectionOperations,name)){
      if(name==='__emptyDeque'||name==='__emptyHeap'){v.push(ctx.value(`&Collection{kind:${str(name==='__emptyDeque'?'deque':'heap')}}`));return;}
      const pushing=['qpush','qpushFront','hpush'].includes(name),value=pushing?pop():'nil',source=pop();
      let less='nil';if(name==='hpush'||name==='hpop'){const item=pushing?topTypes.at(-1):T.prune(topTypes.at(-1)).args[0],cmp=comparisonFunction(item,true);less=`func(a,b any)bool{return ${cmp}(m,a,b)<0}`;}
      const [container,item]=ctx.call('m.collectionOp',[str(name==='qpopFront'?'qpop':name),source,value,less,String(optimizeVectors&&info.ownership?.mode==='move')],2);
      if(name.startsWith('qpop')||name==='hpop')v.push(item,container);
      else v.push(container);
      return;
    }
    if(name==='readRef'){const ref=pop();v.push(ctx.value(`readBorrow(${ref},${at})`));return;}
    if(name==='writeRef'){const value=pop(),ref=pop();ctx.lines.push(`writeBorrow(${ref},${value},${at})`);return;}
    if(name==='values'){const source=pop();v.push(ctx.value(`&Stream{func(m *Machine,visit func(any)){${source}.(*Dict).walk(func(_ any,value any){visit(value)})}}`));return;}
    if(name==='split') {
      const separator=pop(),source=pop();v.push(ctx.value(`&Stream{func(m *Machine,visit func(any)){m.walkSplit(${source},${separator},visit,${at})}}`));return;
    }
    if(name==='join') {
      const separator=pop(),source=pop(),walk=walker(ctx,source,topTypes.at(-2),at),parts=`parts${next++}`,br=`breakResult${next++}`;
      ctx.lines.push(`${parts}:=[]string{};${br}:=m.loop(func(m *Machine){${walk}(m,func(item any){${parts}=append(${parts},stringValue(item,${at}))})},${at},${label})`);
      v.push(ctx.value(`strings.Join(${parts},stringValue(${separator},${at}))`));returnedBreak(br);return;
    }
    if(definitions.methods?.get(name)?.specialCast){
      const value=pop(),conversion=T.castInfo(definitions,n,info.effect),target=conversion.target;
      if(target!==name){const spec=named(target,info.effect);v.push(...ctx.call(`m.${spec.fn}`,[value],1));}
      else v.push(ctx.value(`m.numericCast(${value},${str(conversion.destination)},${at})`));return;
    }
    if(name==='vbytes'||name==='vchars'){
      v.push(ctx.value(`${name}(${pop()},${at})`));return;
    }
    if(name==='bytes'||name==='chars'){
      const source=pop(),walk=name==='chars'?'walkChars':'walkBytes';
      v.push(ctx.value(`&Stream{func(_ *Machine,visit func(any)){${walk}(${source},visit,${at})}}`));return;
    }
    if(name==='parseInt'){v.push(ctx.value(`m.parseInteger(${pop()},${at})`));return;}
    if(name==='toNum'||name==='parseFloat'){v.push(ctx.value(`m.parseNumber(${pop()},${name==='toNum'},${at})`));return;}
    if(name==='fromYield') {
      const q=pop(),inv=invocation(info.bodyType),body=context();body.call(`m.${inv.name}`,[q,at],inv.output.length);
      v.push(ctx.value(`&Stream{func(m *Machine,visit func(any)){m.handle(func(m *Machine) []any {${body.lines.join(';')};return nil},map[string]EffectHandler{"yield":func(args []any,k *Continuation) []any {visit(args[0]);return resumeContinuation(k,nil,${at})}},${at},${label})}}`));return;
    }
    if(['reverse','sort','sortBy'].includes(name)) {
      const q=name==='sortBy'?pop():null,source=pop(),walk=walker(ctx,source,topTypes.at(q?-2:-1),at),rows=`sorted${next++}`,result=`collected${next++}`,br=`breakResult${next++}`;
      ctx.lines.push(`${rows}:=[]SortItem{};${br}:=m.loop(func(m *Machine){${walk}(m,func(item any){`);
      const keyCtx=context();let key='item';
      if(q){const values=['item'];invoke(keyCtx,q,values,topTypes.at(-1),at);key=values[0];}
      ctx.lines.push(...keyCtx.lines,`${rows}=append(${rows},SortItem{item,${key}})`, `})},${at},${label})`);
      if(name==='reverse')ctx.lines.push(`for i,j:=0,len(${rows})-1;i<j;i,j=i+1,j-1{${rows}[i],${rows}[j]=${rows}[j],${rows}[i]}`);
      else {
        const cmp=context(),less=binaryCall({...n,value:'<'},'a','b',info.comparison,cmp);
        ctx.lines.push(`if ${br}==nil{${br}=m.loop(func(m *Machine){stableSort(&${rows},func(a,b any) bool {m.tick(${at});${cmp.lines.join(';')};return boolean(${less},${at})})},${at},${label})}`);
      }
      ctx.lines.push(`${result}:=[]any{};for _,item:=range ${rows}{${result}=append(${result},item.value)}`);v.push(ctx.value(result));returnedBreak(br);return;
    }
    if(name==='max'||name==='min'){
      const b=pop(),a=pop(),less=binaryCall({...n,value:'<'},b,a,info.comparison,ctx),result=ctx.value(name==='max'?b:a);
      ctx.lines.push(`if boolean(${less},${at}){${result}=${name==='max'?a:b}}`);v.push(result);return;
    }
    if(['maxi','mini','maxiBy','miniBy','all','any'].includes(name)){
      const predicate=name==='all'||name==='any',q=['maxi','mini'].includes(name)?null:pop(),source=pop(),walk=walker(ctx,source,topTypes.at(q?-2:-1),at),result=ctx.value(predicate?String(name==='all'):'nil'),found=`found${next++}`,bestKey=`key${next++}`,br=`breakResult${next++}`;
      if(!predicate)ctx.lines.push(`${found}:=false;_=${found};var ${bestKey} any;_=${bestKey}`);
      ctx.lines.push(`var ${br} []any;iterationBoundary(func(stop func()){${br}=m.loop(func(m *Machine){${walk}(m,func(item any){`);
      const inner=context();let key='item';if(q){const values=['item'];invoke(inner,q,values,topTypes.at(-1),at);key=values[0]||'nil';}
      ctx.lines.push(...inner.lines);
      if(predicate)ctx.lines.push(`${result}=boolean(${key},${at});if ${name==='all'?'!':''}boolean(${result},${at}){stop()}`);
      else{
        const cmp=context(),less=binaryCall({...n,value:'<'},key,bestKey,info.comparison,cmp),replace=name.startsWith('maxi')?'!':'';
        ctx.lines.push(`if !${found}{${result}=item;${bestKey}=${key};${found}=true}else{`,...cmp.lines,`if ${replace}boolean(${less},${at}){${result}=item;${bestKey}=${key}}}`);
      }
      ctx.lines.push(`})},${at},${label})})`);
      v.push(predicate?result:ctx.value(`optionValue(${result},${found})`));returnedBreak(br);return;
    }
    if(['xor','testBit','setBit','clearBit'].includes(name)){
      const b=pop(),a=pop(),m=definitions.methods.get(name),target=definitions.classes.get(m.className).instances.get(instanceKey(T.prune(topTypes.at(-2))))?.implementations.get(name);
      if(target){const spec=named(target,info.effect);v.push(...ctx.call(`m.${spec.fn}`,[a,b],1));}
      else v.push(ctx.value(`m.bitOperation(${str(name)},${a},${b},${at})`));return;
    }
    if(name==='counts'){
      const source=pop(),walk=walker(ctx,source,topTypes.at(-1),at),result=ctx.value(`newDict(${hasher(T.prune(info.output).item.args[0])})`),br=`breakResult${next++}`;
      ctx.lines.push(`${br}:=m.loop(func(m *Machine){${walk}(m,func(key any){value,found:=${result}.(*Dict).get(key);count:=int64(0);if found{count=value.(int64)};${result}=${result}.(*Dict).set(key,count+1)})},${at},${label})`);v.push(result);returnedBreak(br);return;
    }
    if(name==='dict'){
      const source=pop(),walk=walker(ctx,source,topTypes.at(-1),at),result=ctx.value(`newDict(${hasher(T.prune(info.output).item.args[0])})`),br=`breakResult${next++}`;
      ctx.lines.push(`${br}:=m.loop(func(m *Machine){${walk}(m,func(item any){pair:=item.(*Tuple).items;${result}=${result}.(*Dict).set(pair[0],pair[1])})},${at},${label})`);v.push(result);returnedBreak(br);return;
    }
    if(name==='vector') {
      const source=pop(),walk=walker(ctx,source,topTypes.at(-1),at),result=`collected${next++}`,br=`breakResult${next++}`;
      ctx.lines.push(`${result}:=[]any{};${br}:=m.loop(func(m *Machine){${walk}(m,func(item any){${result}=append(${result},item)})},${at},${label})`);v.push(ctx.value(result));returnedBreak(br);return;
    }
    if(['+','-','*','/','%','^','<','>','<=','>=','==','/=','&&','||','.&.','.|.','.<<.','.>>.','cons','vpush','push','Push','::','concat','++','range','..','..='].includes(name)) {
      const b=pop(),a=pop();if(['==','/=','<','<=','>','>='].includes(name)){v.push(binaryCall(n,a,b,info.effect,ctx));return;}v.push(ctx.value((optimizeVectors&&(info.ownership?.mode==='move'||vectorReuse.has(n)))&&T.prune(topTypes.at(-2)).tag==='list'&&['vpush','push','Push','::','concat','++'].includes(name)?`vectorAppend(${a},${b},${['concat','++'].includes(name)},${at})`:`binary(${str(name==='vpush'?'push':name)},${a},${b},${at})`));
    } else if(['not','head','tail'].includes(name))v.push(ctx.value(`unary(${str(name)},${pop()},${at})`));
    else if(name==='nop'){}
    else if(name==='dup')v.push(v.at(-1));
    else if(name==='drop')pop();
    else if(name==='swap'){const b=pop(),a=pop();v.push(b,a);}
    else if(name==='over')v.push(v.at(-2));
    else if(name==='rot'){const [a,b,c]=v.splice(-3);v.push(b,c,a);}
    else if(name==='show')v.push(shown(pop(),topTypes.at(-1),ctx,at));
    else if(name==='print')ctx.lines.push(`m.perform("put",[]any{outputText(${pop()})},${at},false)`);
    else if(name==='handle') {
      const handlers=pop(),body=pop(),inv=invocation(info.bodyType),entries=[];
      const pack=(receiver,inv,args)=>{
        const names=Array.from({length:inv.output.length},(_,i)=>`r${i}`),call=`${receiver}.${inv.name}(${args})`;
        return `${names.length?`${names.join(',')}:=`:''}${call};return []any{${names.join(',')}}`;
      };
      for(const [name,type] of info.handlers){
        const handler=invocation(type),count=effectParts(type).input.length-1;
        entries.push(`${str(name)}:func(args []any,k *Continuation) []any {${pack('m',handler,[`recordField(${handlers},${str(type.handlerField||name)},${at})`,at,...Array.from({length:count},(_,i)=>`args[${i}]`),'k'].join(','))}}`);
      }
      const result=`results${next++}`;
      ctx.lines.push(`${result}:=m.handle(func(child *Machine) []any {${pack('child',inv,`${body},${at}`)}},map[string]EffectHandler{${entries.join(',')}},${at},${label});_=${result}`);
      const count=items(info.output).length-v.length;
      for(let i=0;i<count;i++)v.push(ctx.value(`${result}[${i}]`));
    }
    else if(name==='resume') {
      const k=pop(),type=T.prune(topTypes.at(-1)),parts=effectParts(type),args=parts.input.length?v.splice(-parts.input.length):[],result=`results${next++}`;
      ctx.lines.push(`${result}:=resumeContinuation(${k},[]any{${args}},${at});_=${result}`);
      for(let i=0;i<parts.output.length;i++)v.push(ctx.value(`${result}[${i}]`));
    }
    else if(name==='call'){const q=pop();call(q,topTypes.at(-1));}
    else if(name==='dip'){const q=pop(),x=pop();call(q,topTypes.at(-1));v.push(x);}
    else if(name==='if'||name==='when') {
      const no=name==='if'?pop():null,yes=pop(),condition=pop(),type=topTypes.at(name==='if'?-2:-1),original=[...v];
      const outCount=items(info.output).length;
      const outputs=Array.from({length:outCount},()=>`v${next++}`);
      outputs.forEach(x=>ctx.lines.push(`var ${x} any;_=${x}`));
      ctx.lines.push(`if boolean(${condition},${at}) {`);call(yes,type);if(outputs.length && !T.isBottom(T.prune(type).output))ctx.lines.push(`${outputs}=${v}`);
      ctx.lines.push('} else {');v.splice(0,v.length,...original);if(no)call(no,topTypes.at(-1));if(outputs.length && (!no || !T.isBottom(T.prune(topTypes.at(-1)).output)))ctx.lines.push(`${outputs}=${v}`);
      ctx.lines.push('}');v.splice(0,v.length,...outputs);
    } else if(name==='while') {
      const body=pop(),condition=pop(),bodyType=T.prune(topTypes.at(-1)),conditionType=T.prune(topTypes.at(-2));
      if(T.isBottom(conditionType.output)){call(condition,conditionType);return;}
      const breakResult=`breakResult${next++}`,state=v.map(x=>ctx.value(x));v.splice(0,v.length,...state);
      ctx.lines.push(`for {m.tick(${at})`);call(condition,conditionType);const flag=pop();
      // The final condition can change the number of carried values.
      const finals=v.map(()=>`v${next++}`);
      const beforeLoop=ctx.lines.findLastIndex(line=>line===`for {m.tick(${at})`);
      ctx.lines.splice(beforeLoop,0,...finals.map((x,i)=>`var ${x} any${state.length===finals.length?'='+state[i]:''};_=${x}`),`${breakResult}:=m.loop(func(m *Machine){`);
      if(state.length===finals.length && finals.length)ctx.lines.splice(beforeLoop+finals.length+2,0,`${finals}=${state}`);
      if(finals.length)ctx.lines.push(`${finals}=${v}`);
      ctx.lines.push(`if !boolean(${flag},${at}) {break}`);call(body,bodyType);
      if(T.isBottom(bodyType.output))ctx.lines.push('panic("Non-returning loop body returned")');else if(state.length)ctx.lines.push(`${state}=${v}`);ctx.lines.push('}');ctx.lines.push(`},${at},${label});_=${breakResult}`);if(finals.length)ctx.lines.push(`if ${breakResult}!=nil{${finals}=${finals.map((_,i)=>`${breakResult}[${i}]`)}}`);v.splice(0,v.length,...finals);
    } else if(['each','vmap','vfilter','fold'].includes(name)) {
      const containerType=T.prune(topTypes.at(name==='fold'?-3:-2));


      const q=pop(),qType=T.prune(topTypes.at(-1)),acc=name==='fold'?pop():null,xs=pop();
      const state=v.map(x=>ctx.value(x)),accName=acc?ctx.value(acc):null;
      const breakResult=`breakResult${next++}`,result=`list${next++}`,x=`item${next++}`;
      if(['vmap','vfilter'].includes(name))ctx.lines.push(`${result}:=[]any{}`);
      const walk=walker(ctx,xs,containerType,at);ctx.lines.push(`${breakResult}:=m.loop(func(m *Machine){`);
      ctx.lines.push(`${walk}(m,func(${x} any){`);
      v.splice(0,v.length,...state);if(accName)v.push(accName);v.push(x);call(q,qType);
      if(T.isBottom(qType.output))ctx.lines.push('panic("Non-returning callback returned")');else {
      if(name==='vmap')ctx.lines.push(`${result}=append(${result},${pop()})`);
      if(name==='vfilter')ctx.lines.push(`if boolean(${pop()},${at}) {${result}=append(${result},${x})}`);
      if(accName)ctx.lines.push(`${accName}=${pop()}`);
      if(state.length)ctx.lines.push(`${state}=${v}`);}
      ctx.lines.push('})');ctx.lines.push(`},${at},${label})`);
      v.splice(0,v.length,...state);if(accName)v.push(accName);if(['vmap','vfilter'].includes(name))v.push(ctx.value(result));ctx.lines.push(`_=${breakResult}`);if(v.length)ctx.lines.push(`if ${breakResult}!=nil{${v}=${v.map((_,i)=>`${breakResult}[${i}]`)}}`);
    } else if(name==='compose') {
      const portable=type=>{const {input,output}=effectParts(T.prune(type)),tail=T.row();return T.mono(T.quote(T.stack(tail,...input),T.stack(tail,...output)));};
      const b=pop(),a=pop(),captured=new Map([['__a',portable(topTypes.at(-2))],['__b',portable(topTypes.at(-1))]]);
      const body=['__a','call','__b','call'].map(value=>({...n,kind:'word',value}));
      const id=registerSite(n,captured,body),e=`e${next++}`;
      ctx.lines.push(`${e}:=fresh();${e}.declare("__a",${a},false,${at});${e}.declare("__b",${b},false,${at})`);
      v.push(ctx.value(`&Quote{${id},${e}}`));
    } else throw new Error(`Unsupported native builtin: ${name}`);
  }
  const init=definitions.initializers||[],initialEnv=new Map();initialEnv.locals=new Set();
  const initial=types.analyze(init,T.EMPTY,initialEnv),initialCtx=context();
  emit(init,[],'m.globals',new Map(),initial.trace,initialCtx);
  types.describe(initial.trace,{kind:'initialization'});
  const entryEnv=new Map(types.globals),analysis=types.analyze(entry,T.EMPTY,entryEnv),mainCtx=context();
  const results=emit(entry,[],'m.globals',new Map(),analysis.trace,mainCtx);
  types.describe(analysis.trace,{kind:'entry',expression});
  // Discover only reachable quotation arities, then compile compatible bodies.
  let changed=true;
  while(changed) {
    changed=false;
    for(const inv of invocations)for(const site of sites) {
      if(inv.handlers.has(site.id))continue;
      inv.handlers.set(site.id,null);changed=true;
      const signature=freshTypes(inv.input,inv.output,inv.effects),env=copyEnv(site.env);
      let typed;
      try {typed=types.analyze(site.body,signature.input,env,site.node.blockLabel);if(T.isBottom(signature.output)&&!T.isBottom(typed.output))continue;T.checkNeverPromises(typed.output,signature.output,site.node);T.unify(typed.output,signature.output,site.node);if(typedDispatch){T.specializeEffects(typed.effects,signature.effects,site.node);types.validate(site.body,typed.trace);}}
      catch(error){if(error instanceof StaticTypeError)continue;throw error;}
      const ctx=context(),vs=emit(site.body,args(inv.input.length),'e',new Map(),typed.trace,ctx);
      types.describe(typed.trace,{kind:'quotation',site:site.id,signature:keyOf(inv.input,inv.output)},inv.input,inv.output);
      if(site.node.blockLabel) {
        const result=`labelResult${next++}`;
        inv.handlers.set(site.id,`${result}:=m.labelBlock(func(m *Machine,label *EffectLabel) []any {
e:=e.clone();e.declare(${str(site.node.blockLabel)},label,false,loc)
${ctx.lines.join('\n')}
${vs.never?'panic("Non-returning computation returned")':`return []any{${vs}}`}
},loc)
_=${result}
${inv.output.never?'panic("Non-returning computation returned")':`return ${inv.output.map((_,i)=>`${result}[${i}]`).join(',')}`}`);
      } else {finish(ctx,vs);inv.handlers.set(site.id,ctx.lines.join('\n'));}
    }
  }
  if(typedDispatch)for(const inv of invocations)if(![...inv.handlers.values()].some(Boolean))
    throw new StaticTypeError('Ambiguous or unsupported quotation specialization; add a type annotation');
  const dispatch=invocations.map(inv=>`func(m *Machine) ${inv.name}(value any,loc string${inv.input.length?','+params(inv.input.length):''}) ${returns(inv.output.length)} {
${inv.input.length===1 && inv.output.length===0?'if visitor,ok:=value.(*NativeVisitor);ok{visitor.visit(a0);return}':''}
q:=quotation(value,loc); e:=q.env.clone();_ = e
switch q.id {${[...inv.handlers].filter(([,body])=>body).map(([id,body])=>`case ${id}:\n${body}`).join('\n')}}
fail(loc,"Unsupported quotation specialization");${failReturn(inv.output.length)}
}`);
  const main=`func main(){defer func(){if err:=recover();err!=nil {fmt.Fprintln(os.Stderr,"Error:",err);os.Exit(1)}}()
m:=&Machine{globals:fresh(),budget:new(int)}
${initialCtx.lines.join('\n')}
${mainCtx.lines.join('\n')}
${showStack?`fmt.Println(text([]any{${results}}))`:''}
}`;
  if(onIR)onIR(types.serialize());
  return readFileSync(new URL('./go-direct-runtime.go.txt',import.meta.url),'utf8')+'\n'+readFileSync(new URL('./go-effects-runtime.go.txt',import.meta.url),'utf8')+'\n'+hashFunctions.join('\n\n')+'\n'+functions.join('\n\n')+'\n'+dispatch.join('\n\n')+'\n'+main+'\n';
}
