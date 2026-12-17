import assert from 'node:assert/strict'
import test from 'node:test'
import { isRiderOrderCountable, riderOrderEarning, uniqueDeliveryInvoiceValue, orderDecisionState, tripDecisionState } from '../src/lib/duplicateVisitAccounting.ts'

const first = { id: 'first', invoice_number: '٨٩٠١', branch_id: 'branch-a', status: 'delivered',
  duplicate_review_status: 'approved', is_countable: true, not_countable: false, invoice_amount: 325,
  bconnect_match_status: 'matched', final_count_status: 'counted_duplicate_visit_approved', approval_status: 'approved', needs_review: false,
  order_earning: 0, order_rate: 0, order_multiplier: 1 }
const second = { ...first, id: 'second', invoice_number: '8901', is_duplicate_invoice: true,
  order_multiplier: 1.5, duplicate_reason: 'missing_item', duplicate_note: 'رجع تاني لصنف ناقص' }

test('two verified visits earn independent ×1 and ×1.5 credits, with one invoice amount', () => {
  assert.equal(isRiderOrderCountable(first), true)
  assert.equal(isRiderOrderCountable(second), true)
  assert.equal(riderOrderEarning(first, 12), 12)
  assert.equal(riderOrderEarning(second, 12), 18)
  assert.equal(uniqueDeliveryInvoiceValue([first, second]), 325)
})

test('changing the rider does not duplicate invoice sales, but changes credit ownership', () => {
  assert.equal(uniqueDeliveryInvoiceValue([first, { ...second, rider_id: 'rider-two' }]), 325)
  assert.equal(uniqueDeliveryInvoiceValue([first, { ...second, branch_id: 'branch-b' }]), 650)
})

test('rejected, pending, failed and excluded visits never earn a payout', () => {
  for (const patch of [{ duplicate_review_status: 'pending' }, { not_countable: true },
    { status: 'failed' }, { excluded_from_incentive: true }, { is_countable: false, final_count_status: 'pending_reconciliation' }]) {
    assert.equal(riderOrderEarning({ ...first, ...patch }, 12), 0)
  }
})

test('manager-verified return visit can earn credit but an ordinary return cannot', () => {
  assert.equal(riderOrderEarning({ ...second, status: 'returned', duplicate_reason: 'return' }, 12), 18)
  assert.equal(riderOrderEarning({ ...second, status: 'returned', duplicate_reason: 'return', duplicate_review_status: 'pending' }, 12), 0)
  assert.equal(riderOrderEarning({ ...second, status: 'returned', duplicate_reason: 'invoice_correction' }, 12), 0)
})

test('explicit positive earnings remain authoritative, but zero-default rows use rider rate', () => {
  assert.equal(riderOrderEarning({ ...second, order_earning: 22 }, 12), 22)
  assert.equal(riderOrderEarning({ ...second, order_earning: 0, order_rate: 15 }, 12), 22.5)
})

test('new registrations and unmatched deliveries never earn even with a stale true flag', () => {
  for (const status of ['registered','delivered']) {
    const row = {...first,status,final_count_status:'pending_reconciliation',bconnect_match_status:'pending'}
    assert.equal(orderDecisionState(row),'pending')
    assert.equal(riderOrderEarning(row,10),0)
  }
  assert.equal(orderDecisionState({...first,status:'registered'}),'pending')
  assert.equal(orderDecisionState({...first,needs_review:true}),'pending')
  assert.equal(orderDecisionState({...first,final_count_status:'excluded_invoice_not_found'}),'excluded')
  assert.equal(orderDecisionState({...first,is_deleted:true}),'deleted')
})
test('multiplier is paid only after approval; a confirmed legacy approval remains valid', () => {
  const row={...first,order_multiplier:1.5,final_count_status:'counted_multiplier_pending_value_review',approval_status:'pending'}
  assert.equal(orderDecisionState(row),'pending')
  assert.equal(orderDecisionState({...row,approval_status:'approved'}),'counted')
})
test('trip approval, exclusion and pending are disjoint', () => {
  const trip={status:'approved',review_status:'approved',is_countable:true,needs_review:false}
  assert.equal(tripDecisionState(trip),'counted')
  assert.equal(tripDecisionState({...trip,status:'pending_approval',review_status:'pending',is_countable:false}),'pending')
  assert.equal(tripDecisionState({...trip,status:'rejected'}),'excluded')
  assert.equal(tripDecisionState({...trip,duplicate_of:'another-trip'}),'excluded')
  assert.equal(tripDecisionState({...trip,needs_review:true}),'pending')
  assert.equal(tripDecisionState({...trip,is_countable:false}),'excluded')
})

