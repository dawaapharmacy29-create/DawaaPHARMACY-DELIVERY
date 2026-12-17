/** One effective accounting decision, mirrored by dawaa_*_decision_state_v2.
 * A raw count flag alone is never proof of an earned visit. */
export type OrderDecisionState = 'counted' | 'pending' | 'excluded' | 'failed' | 'deleted'
export type TripDecisionState = 'counted' | 'pending' | 'excluded'
const lower = (value: unknown) => String(value ?? '').toLowerCase()

export function orderDecisionState(order: Record<string, any>): OrderDecisionState {
  const status = lower(order.status)
  const final = lower(order.final_count_status)
  const match = lower(order.bconnect_match_status)
  const duplicateReview = lower(order.duplicate_review_status)
  const approvedReturn = status === 'returned' && duplicateReview === 'approved' && order.duplicate_reason === 'return'
  if (order.deleted_at || order.is_deleted === true) return 'deleted'
  if (status === 'failed') return 'failed'
  if (['cancelled', 'canceled'].includes(status) || (status === 'returned' && !approvedReturn)
    || order.not_countable || order.excluded_from_incentive || final.startsWith('excluded')
    || ['rejected','deleted_not_counted'].includes(final) || lower(order.approval_status) === 'rejected'
    || duplicateReview === 'rejected') return 'excluded'
  const manual = match === 'manually_approved' || ['counted_manual_approval','counted_multiplier_manual_approval'].includes(final)
  const finished = status === 'delivered' || approvedReturn || (status === 'registered' && manual)
  const verified = ['matched','cross_branch_matched','manually_approved','matched_customer_name_mismatch'].includes(match)
    || ['counted_manual_approval','counted_multiplier_manual_approval'].includes(final)
    || (final === 'counted_duplicate_visit_approved' && duplicateReview === 'approved')
  const duplicateAllowed = (!order.is_duplicate_invoice && !order.original_order_id) || duplicateReview === 'approved'
  const multiplierApproved = Number(order.order_multiplier ?? 1) < 1.5 || order.approval_status === 'approved'
    || ['counted_multiplier_manual_approval','counted_multiplier_invoice_approved'].includes(final)
    || (final === 'counted_manual_approval' && match === 'manually_approved')
  return order.is_countable === true && final.startsWith('counted') && !order.needs_review
    && finished && verified && duplicateReview !== 'pending' && duplicateAllowed && multiplierApproved
    ? 'counted' : 'pending'
}

export function isRiderOrderCountable(order: Record<string, any>): boolean {
  return orderDecisionState(order) === 'counted'
}

export function tripDecisionState(trip: Record<string, any>): TripDecisionState {
  const status = lower(trip.status ?? trip.review_status)
  if (['rejected','declined','cancelled','canceled'].includes(status) || trip.duplicate_of || lower(trip.review_status) === 'rejected') return 'excluded'
  if (status.startsWith('pending') || trip.needs_review || trip.proof_review_status === 'pending_upload' || trip.evidence_status === 'pending_upload') return 'pending'
  if (['approved','completed','countable'].includes(status) && trip.is_countable !== false
    && (trip.review_status === 'approved' || trip.approved_at || ['completed','countable'].includes(trip.status))) return 'counted'
  return trip.is_countable === false ? 'excluded' : 'pending'
}

export function orderDecisionReason(order: Record<string, any>): string {
  const state = orderDecisionState(order)
  if (state === 'counted') return 'تم التحقق من الأوردر واعتماده للاحتساب'
  if (state === 'deleted') return 'محذوف مع حفظ البيان'
  if (state === 'failed') return 'الأوردر فاشل ولا يحتسب'
  if (state === 'excluded') return 'مستبعد من المستحقات'
  if (lower(order.duplicate_review_status) === 'pending' || lower(order.final_count_status).includes('duplicate')) return 'تكرار يحتاج قرار الإدارة'
  if (lower(order.status) === 'registered') return 'لم يتم تأكيد التسليم بعد'
  if (!order.bconnect_match_status || ['pending','unmatched'].includes(lower(order.bconnect_match_status))) return 'بانتظار رفع/مطابقة فاتورة السيستم'
  if (Number(order.order_multiplier ?? 1) >= 1.5 && (order.approval_status !== 'approved' || order.needs_review)) return 'أوردر ×1.5 يحتاج اعتماد'
  if (order.needs_review || lower(order.bconnect_match_status).includes('mismatch')) return 'بيانات الأوردر تحتاج مراجعة'
  return 'بانتظار قرار المطابقة أو الاعتماد'
}

export function riderOrderEarning(order: Record<string, any>, riderRate: number): number {
  if (!isRiderOrderCountable(order)) return 0
  const saved = Number(order.order_earning)
  // Legacy rows default to zero, even when a rider has a non-zero agreed rate.
  if (Number.isFinite(saved) && saved > 0) return saved
  const rate = Number(order.order_rate) > 0 ? Number(order.order_rate) : Number(riderRate)
  const multiplier = Number(order.order_multiplier ?? 1)
  return Number.isFinite(rate) && rate > 0 && Number.isFinite(multiplier) && multiplier > 0
    ? rate * multiplier : 0
}

const normalizeInvoice = (value: unknown) => String(value ?? '').trim()
  .replace(/[٠-٩]/g, ch => String(ch.charCodeAt(0) - 0x660))
  .replace(/[۰-۹]/g, ch => String(ch.charCodeAt(0) - 0x6f0))
  .replace(/\.0$/, '').replace(/[^0-9A-Za-z-]/g, '')

export function deliveryCommercialInvoiceKey(order: Record<string, any>): string | null {
  const invoice = normalizeInvoice(order.invoice_number || order.invoice_no)
  const branch = String(order.branch_id || order.branch_name || order.branch || '').trim().toLowerCase()
  // This is only a delivery-screen estimate. Exact BConnect sale identity also
  // includes invoice date, which legacy delivery records do not reliably hold.
  return invoice && branch ? `${branch}|${invoice}` : null
}

/** A duplicate visit must never add a second copy of an invoice to summaries.
 * Figures derived from delivery registrations remain indicative, not BConnect sales. */
export function uniqueDeliveryInvoiceValue(orders: readonly Record<string, any>[]): number {
  const seen = new Set<string>()
  let total = 0
  for (const order of orders) {
    if (order.deleted_at || ['failed', 'cancelled', 'canceled'].includes(String(order.status || '').toLowerCase())) continue
    const key = deliveryCommercialInvoiceKey(order)
    // Unknown identities are not safe to present as confirmed commercial value.
    if (!key) continue
    if (seen.has(key)) continue
    seen.add(key)
    const amount = Number(order.matched_amount ?? order.invoice_amount ?? order.invoice_value ?? order.amount)
    if (Number.isFinite(amount)) total += amount
  }
  return total
}

