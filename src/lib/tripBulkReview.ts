// The RPC evaluates proximity and evidence across the cycle before filtering.
// Missing review metadata must never turn a trip into an eligible approval.
type TripRow = Record<string, any>

const reasons: Record<string,string> = {
  duplicate: 'مشوار مكرر',
  reused_photo: 'نفس الإثبات مستخدم في مشوار آخر',
  missing_photo: 'بدون صورة إثبات',
  invalid_photo: 'رابط الإثبات غير صالح',
  missing_capture_time: 'وقت التقاط الصورة غير مسجّل',
  proof_exception: 'استثناء في الإثبات',
  upload_incomplete: 'لم يكتمل رفع الإثبات',
  proof_alert: 'الإثبات محتاج مراجعة',
  missing_shift: 'المشوار مش مربوط بشيفت',
  review_flag: 'عليه ملاحظة للمراجعة',
  multiplier: 'قيمة المشوار مختلفة',
  incomplete: 'بيانات المشوار ناقصة',
  decision_changed: 'راجع حالة الاعتماد',
}

function hasVersion(row:TripRow) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(row.id)
    && typeof row.updated_at==='string'
    && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(row.updated_at)
}

export function tripReviewReasons(row:TripRow):string[] {
  if (!Array.isArray(row.bulk_review_reasons)) return ['تعذر التحقق من التنبيهات. حدّث القائمة.']
  const flags = new Set<string>(row.bulk_review_reasons)
  if (!hasVersion(row)) flags.add('incomplete')
  if (row.duplicate_of) flags.add('duplicate')
  if (!String(row.proof_image_url || '').trim() || row.proof_image_deleted_at) flags.add('missing_photo')
  if (row.needs_review || row.review_reason?.trim()) flags.add(row.review_reason==='missing_shift'?'missing_shift':'review_flag')
  if (row.proximity_level==='critical'||row.proximity_level==='warning') flags.add('close_trip')
  if (row.status!=='pending_approval' || row.decision_state_v2!=='pending') flags.add('decision_changed')
  return [...flags].map(flag=>{
    if (flag==='close_trip') return row.proximity_minutes===0?'مشوار تاني لنفس المندوب في نفس الدقيقة':
      'مشوار تاني لنفس المندوب بفارق '+row.proximity_minutes+' د'
    if (flag==='review_flag' && row.review_reason?.trim()) return row.review_reason
    return reasons[flag] || 'تنبيه محتاج مراجعة'
  })
}

export function planTripApproval(rows:TripRow[], selected:ReadonlySet<string>) {
  const ready:TripRow[]=[]
  const held:TripRow[]=[]
  for (const row of rows) {
    if (row.decision_state_v2!=='pending' || (selected.size && !selected.has(row.id))) continue
    if (tripReviewReasons(row).length) held.push(row)
    else ready.push(row)
  }
  return {ready,held}
}

// Recheck the same page after confirmation. Never substitute a new row, even
// when another reviewer has changed the page order or the evidence has changed.
export function stillReady(planned:TripRow[], fresh:TripRow[]) {
  const versions = new Map(fresh.filter(row=>!tripReviewReasons(row).length).map(row=>[row.id,row.updated_at]))
  return planned.filter(row=>hasVersion(row) && versions.get(row.id)===row.updated_at)
}

// Pair IDs and timestamps so a write cannot accidentally match a different
// row's version. Only strictly typed UUIDs and ISO timestamps enter the filter.
export function tripVersionFilter(rows:TripRow[]) {
  if (!rows.length || !rows.every(hasVersion)) throw new Error('حدّث القائمة وراجع المشاوير من جديد.')
  return rows.map(row=>'and(id.eq.'+row.id+',updated_at.eq."'+row.updated_at+'")').join(',')
}
