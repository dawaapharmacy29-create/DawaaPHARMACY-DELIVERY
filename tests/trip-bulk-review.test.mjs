// Run the real trip page and approval handler with simulated responses.
// No database connection, credentials or real trip decisions are used.
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import ts from 'typescript'

const compiled = new Map()
function load(path, imports={}, window={}) {
  if (!compiled.has(path)) {
    const {outputText} = ts.transpileModule(readFileSync(path, 'utf8'), {
      fileName:path, compilerOptions:{
        module:ts.ModuleKind.CommonJS, target:ts.ScriptTarget.ES2020, jsx:ts.JsxEmit.ReactJSX,
      },
    })
    compiled.set(path, new Function('exports','require','window',outputText))
  }
  const exports={}
  compiled.get(path)(exports,name=>{
    assert.ok(name in imports, 'Unexpected import '+name)
    return imports[name]
  },window)
  return exports
}
const review=load('src/lib/tripBulkReview.ts')
const row=(n,changes={})=>({
  id:'00000000-0000-4000-8000-'+String(n).padStart(12,'0'),
  status:'pending_approval', review_status:'pending', decision_state_v2:'pending',
  proof_image_url:'https://example.invalid/test/'+n, updated_at:'2026-12-24T19:43:22.123456+00:00',
  notes:'نوع المشوار بين الفروع', needs_review:false, bulk_review_reasons:[], ...changes,
})
const tick=()=>new Promise(resolve=>setImmediate(resolve))
const jsx=(type,props)=>({type,props})
function elements(tree,tag) {
  if (!tree || typeof tree!=='object') return []
  if (Array.isArray(tree)) return tree.flatMap(child=>elements(child,tag))
  return [...(tree.type===tag?[tree.props]:[]),...elements(tree.props.children,tag)]
}
const label=btn=>[btn.children].flat().filter(x=>typeof x!=='object').join('').trim()

async function page(rows,{fresh=rows,accept=true,partial=false}={}) {
  let index=0,first=true
  const hooks=[], effects=[], reads=[],writes=[],messages=[],dialogs=[]
  const react={
    useState(value) {
      const i=index++
      if(first) hooks[i]=typeof value==='function'?value():value
      return [hooks[i],v=>{hooks[i]=typeof v==='function'?v(hooks[i]):v}]
    },
    useRef(value) { return thisRef(value) },
    useMemo(fn){return fn()},
    useEffect(fn){if(first)effects.push(fn)},
  }
  function thisRef(value){return react.useState({current:value})[0]}
  const supabase={
    async rpc(name,params){
      assert.equal(name,'admin_trips_fast')
      reads.push(params)
      const list=reads.length===1?rows:fresh
      return {data:{success:true,rows:list,total_filtered:list.length,pending_counts:{ready:2,review:1}}}
    },
    from(table){
      assert.equal(table,'internal_trips')
      const write={}
      return {
        update(patch){write.patch=patch;writes.push(write);return this},
        in(key,ids){assert.equal(key,'id');write.ids=ids;return this},
        eq(key,value){write[key]=value;return this},
        is(key,value){write[key]=value;return this},
        or(filter){write.filter=filter;return this},
        async select(){
          return {data:write.ids.slice(0,partial?1:undefined).map(id=>({id,...write.patch}))}
        },
      }
    },
  }
  const toast=Object.fromEntries(['warning','success','error'].map(kind=>[kind,message=>messages.push({kind,message})]))
  const component=load('src/pages/admin/TripsFast.tsx',{
    react,'react/jsx-runtime':{jsx,jsxs:jsx},'lucide-react':{},sonner:{toast},
    'react-router-dom':{useSearchParams:()=>[new URLSearchParams()]},
    '../../lib/supabase':{supabase},'../../lib/delivery':{getRiders:async()=>[]},
    '../../lib/helpers':{getOperationalPeriod:()=>({start:'2026-11-26',end:'2026-12-25'})},
    '../../lib/tripBulkReview':review,
    '../../lib/duplicateVisitAccounting':load('src/lib/duplicateVisitAccounting.ts'),
    '../../lib/confirmedTripDecisions':load('src/lib/confirmedTripDecisions.ts'),
    '../../components/CycleSelector':{},'../../components/OperationsAdminTabs':{},
  },{confirm:message=>{dialogs.push(message);return accept}}).default
  function render(){index=0;const tree=component();first=false;return tree}
  function button(prefix){
    const btn=elements(render(),'button').find(b=>label(b).startsWith(prefix))
    assert.ok(btn,'Missing '+prefix)
    return btn
  }
  render()
  effects.forEach(fn=>fn())
  await tick()
  return {button,reads,writes,messages,dialogs,render,
    select(i){elements(render(),'button').filter(b=>b['aria-label']==='اختيار المشوار')[i].onClick()},
    async approve(){const btn=button('اعتماد الجاهز');assert.ok(!btn.disabled);btn.onClick();await tick()},
  }
}

test('a mixed page of 30 approves only the six unflagged rows in one conditional request', async()=>{
  const rows=Array.from({length:30},(_,i)=>row(i,i<6?{}:i===6?{proof_image_url:null}:
    i<24?{needs_review:true,review_reason:'missing_shift'}:{bulk_review_reasons:['close_trip'],proximity_minutes:7}))
  const p=await page(rows)
  p.button('اختيار المستني').onClick()
  assert.match(label(p.button('اعتماد الجاهز')), /المختار.*6/)
  await p.approve()
  assert.equal(p.dialogs.length,1)
  assert.match(p.dialogs[0],/6.*24/)
  assert.equal(p.writes.length,1)
  const write=p.writes[0]
  assert.deepEqual(write.ids,rows.slice(0,6).map(r=>r.id))
  assert.equal(write.status,'pending_approval')
  assert.equal(write.duplicate_of,null)
  assert.equal(write.patch.status,'approved')
  assert.equal(write.patch.is_countable,true)
  assert.equal(write.filter.split('updated_at.eq.').length,7)
  assert.equal(elements(p.render(),'article').length,24)
  assert.equal(p.messages.at(-1).kind,'success')
})

test('manual subset never expands and a changed decision, new alert, or moved row is skipped',async()=>{
  const rows=[1,2,3,4,5,6].map(n=>row(n))
  const p=await page(rows,{fresh:[row(1),row(2,{updated_at:'2026-12-25T04:00:00+00:00'}),
    row(3,{bulk_review_reasons:['close_trip']}),row(4,{status:'approved',decision_state_v2:'counted'}),row(6),row(7)]})
  for(let i=0;i<5;i++)p.select(i)
  await p.approve()
  assert.deepEqual(p.writes[0].ids,[row(1).id])
  assert.equal(p.messages.at(-1).kind,'warning')
})

test('all flagged disables bulk approval, leaving the individual controls and reasons',async()=>{
  const rows=[row(1,{duplicate_of:'other'}),row(2,{proof_image_url:'  '}),row(3,{needs_review:true}),
    row(4,{bulk_review_reasons:['proof_exception']}),row(5,{bulk_review_reasons:undefined}),row(6,{updated_at:null})]
  const p=await page(rows)
  assert.equal(p.button('اعتماد الجاهز').disabled,true)
  assert.match(JSON.stringify(p.render()),/بدون صورة إثبات/)
  assert.ok(elements(p.render(),'button').some(b=>label(b)==='اعتماد'))
  assert.equal(p.writes.length,0)
})
test('cancel does nothing, and a partial database response never confirms the entire batch',async()=>{
  const rows=[row(1),row(2)]
  const cancelled=await page(rows,{accept:false})
  await cancelled.approve()
  assert.equal(cancelled.writes.length,0)
  const p=await page(rows,{partial:true})
  await p.approve()
  assert.equal(p.writes.length,1)
  assert.equal(p.messages.at(-1).kind,'warning')
  assert.equal(elements(p.render(),'article').length,1)
  assert.throws(()=>review.tripVersionFilter([row(3,{id:'malformed'})]))
})
