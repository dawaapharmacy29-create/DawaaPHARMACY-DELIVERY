import { orderDecisionState, tripDecisionState } from './duplicateVisitAccounting.ts'

const text = (value: unknown) => String(value ?? '').trim().toLowerCase()
const finalOperationalStatus = new Set(['delivered', 'failed', 'cancelled', 'canceled'])

/** Financial review and operational completion are separate, independently visible facts. */
export function getCycleClosingReadiness(orders: readonly Record<string, any>[], trips: readonly Record<string, any>[]) {
  const pendingOrders = orders.filter(order => orderDecisionState(order) === 'pending')
  const pendingDuplicateOrders = pendingOrders.filter(order =>
    Boolean(order.is_duplicate_invoice || order.original_order_id)
    || text(order.final_count_status).includes('duplicate')
    || text(order.duplicate_review_status) === 'pending'
  )
  const pendingTrips = trips.filter(trip => tripDecisionState(trip) === 'pending')
  const operationalOpen = orders.filter(order =>
    orderDecisionState(order) !== 'deleted' && !finalOperationalStatus.has(text(order.status))
  )
  const missingPhotoTrips = trips.filter(trip =>
    !trip.duplicate_of && !String(trip.proof_image_path || trip.proof_image_url || '').trim()
  )
  const unverifiedMissingPhotoTrips = missingPhotoTrips.filter(trip =>
    tripDecisionState(trip) === 'counted'
    && text(trip.review_status) !== 'approved' && !trip.approved_at
  )
  return {
    unverifiedMissingPhotoTrips: unverifiedMissingPhotoTrips.length,
    pendingNonDuplicateOrders: pendingOrders.length - pendingDuplicateOrders.length,
    pendingDuplicateOrders: pendingDuplicateOrders.length,
    pendingTrips: pendingTrips.length,
    operationalOpen: operationalOpen.length,
    missingPhotoTrips: missingPhotoTrips.length,
  }
}
