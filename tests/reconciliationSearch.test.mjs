import test from 'node:test'
import assert from 'node:assert/strict'
import { compileReviewSearch, normalizeReviewSearch, pageBounds } from '../src/lib/reconciliationSearch.ts'
test('matches Western, Arabic and Persian digits and normalized names', () => {
  const fields = ['فاتورة 87957', 'أحمد  عَلي', '١٢٣٤٥'].map(normalizeReviewSearch)
  for (const query of ['٨٧٩٥٧','۸۷۹۵۷','احمد علي','12345']) assert.equal(compileReviewSearch(query)(fields), true)
  assert.equal(compileReviewSearch('87654')(fields), false)
})
test('wildcards preserve ordered matching within one field', () => {
  const fields = ['أحمد محمد علي','شكري','123456'].map(normalizeReviewSearch)
  assert.equal(compileReviewSearch('احمد*علي')(fields), true)
  assert.equal(compileReviewSearch('احمد*شكري')(fields), false)
  assert.equal(compileReviewSearch('123*56')(fields), true)
  assert.equal(compileReviewSearch('*')(fields), true)
})
test('pagination never loses matching rows and clamps after decisions', () => {
  const total=370,pageSize=35
  const seen=[]
  for(let i=0;i<Math.ceil(total/pageSize);i++){
    const bounds=pageBounds(total,i,pageSize)
    for(let j=bounds.start;j<bounds.end;j++) seen.push(j)
  }
  assert.deepEqual(seen,Array.from({length:total},(_,i)=>i))
  assert.deepEqual(pageBounds(2,10,35),{page:0,pages:1,start:0,end:2})
  assert.deepEqual(pageBounds(0,10,35),{page:0,pages:1,start:0,end:0})
})
