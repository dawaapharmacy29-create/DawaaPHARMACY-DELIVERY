import { test } from 'node:test'
import assert from 'node:assert/strict'
import { getCycleClosingReadiness } from './cycleClosingReadiness.ts'

const counted = { status:'delivered', is_countable:true, final_count_status:'counted', bconnect_match_status:'matched', needs_review:false }
const trip = { status:'approved', review_status:'approved', is_countable:true, needs_review:false }

test('manager-approved registered order stays visible operationally but does not block financial reconciliation', () => {
  const result = getCycleClosingReadiness([{ ...counted, status:'registered', bconnect_match_status:'manually_approved', final_count_status:'counted_manual_approval' }], [])
  assert.equal(result.pendingNonDuplicateOrders, 0)
  assert.equal(result.operationalOpen, 1)
})

test('only unresolved duplicate decisions block; reviewed duplicate and missing-photo approval remain visible', () => {
  const reviewed = { ...counted, is_duplicate_invoice:true, duplicate_review_status:'approved', final_count_status:'counted_duplicate_visit_approved' }
  const pending = { ...counted, is_duplicate_invoice:true, duplicate_review_status:'pending', final_count_status:'pending_duplicate_review' }
  const result = getCycleClosingReadiness([reviewed, pending], [trip])
  assert.equal(result.pendingDuplicateOrders, 1)
  assert.equal(result.pendingNonDuplicateOrders, 0)
  assert.equal(result.pendingTrips, 0)
  assert.equal(result.missingPhotoTrips, 1)
})

test('genuinely pending orders and trips stay blocking and are not double-counted', () => {
  const result = getCycleClosingReadiness([
    { ...counted, final_count_status:'pending_reconciliation', bconnect_match_status:'pending' },
    { ...counted, status:'failed' },
    { ...counted, is_deleted:true },
  ], [{ status:'pending_approval', review_status:'pending', is_countable:false }])
  assert.equal(result.pendingNonDuplicateOrders, 1)
  assert.equal(result.pendingDuplicateOrders, 0)
  assert.equal(result.pendingTrips, 1)
})


test('a legacy completed trip without proof or explicit approval remains a blocker', () => {
  const result = getCycleClosingReadiness([], [
    { status:'completed', is_countable:true },
    { status:'completed', is_countable:true, approved_at:'2026-12-25T12:00:00Z' },
    { status:'pending_approval', review_status:'pending' },
  ])
  assert.equal(result.unverifiedMissingPhotoTrips, 1)
  assert.equal(result.pendingTrips, 1)
})
