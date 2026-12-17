import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ChangeEvent, ReactNode } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { ArrowLeft, Upload, CheckCircle2, XCircle, Search, AlertTriangle, FileSpreadsheet, Trash2, RotateCcw, Printer, Download, Pencil, Eye } from 'lucide-react'
import { toast } from 'sonner'
import { supabase } from '../../lib/supabase'
import { getRiderSession } from '../../lib/auth'
import { finalizeReconciliationBatch, writeReconciliationBatchChunks } from '../../lib/reconciliationBatchWrite'
import { fetchAllRows } from '../../lib/fetchAllRows'
import { DeliveryOrder, Rider, InternalTrip, Attendance } from '../../lib/types'
import { getRiders } from '../../lib/delivery'
import { riderOrderEarning, isRiderOrderCountable, orderDecisionState, orderDecisionReason, tripDecisionState, type OrderDecisionState } from '../../lib/duplicateVisitAccounting'
import { duplicateReasonLabel, formatCairoDateTime, formatMoney, getOperationalPeriod } from '../../lib/helpers'
import { findInvoiceEvidenceConflicts, isConfirmedAdminExclusion, preserveHumanDecision, selectVerifiedSystemInvoice } from '../../lib/reconciliationDecision'
import { compileReviewSearch, normalizeReviewSearch, pageBounds } from '../../lib/reconciliationSearch'
import OrderDetailsModal from '../../components/OrderDetailsModal'
import CycleSelector from '../../components/CycleSelector'

// Build-time review patches inject actions that use these icons in some workflows.
void Trash2
void Pencil

const isPayableOrder = isRiderOrderCountable
const ORDER_PAGE_SIZE = 35

function cairoToday(): string {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date())
  return ['year','month','day'].map(type => parts.find(part => part.type === type)?.value || '').join('-')
}

// Work date is the accounting boundary; fall back for legacy rows.
async function loadCycleRows<T>(table: string, fallbackColumn: string, from: string, to: string): Promise<T[]> {
  const [primary, legacy] = await Promise.all([
    fetchAllRows<T>({ table, filters: [{ column: 'work_date', operator: 'gte', value: from }, { column: 'work_date', operator: 'lte', value: to }], orderColumn: 'registered_at', ascending: false }),
    fetchAllRows<T>({ table, filters: [{ column: 'work_date', operator: 'is', value: null }, { column: fallbackColumn, operator: 'gte', value: from }, { column: fallbackColumn, operator: 'lte', value: to }], orderColumn: 'registered_at', ascending: false }),
  ])
  return [...primary, ...legacy].sort((a, b) => String((b as any).registered_at || '').localeCompare(String((a as any).registered_at || '')) || String((a as any).id).localeCompare(String((b as any).id)))
}

type FilterKey = 'all' | 'counted' | 'pending' | 'not_found' | 'failed' | 'duplicate' | 'multiplier' | 'customer_mismatch' | 'deleted' | 'previous_cycle'

// A delivery registration confirmed as already paid in the preceding cycle is
// audit history, not another current-cycle order or an unresolved invoice.
const isPreviousCycleResolved = (order: DeliveryOrder) =>
  String((order as any).final_count_status || '') === 'excluded_prior_cycle_counted' &&
  String((order as any).count_exclusion_reason || '') === 'already_counted_previous_cycle'

type BConnectRow = {
  invoice_number: string
  invoice_type: string
  branch_name: string
  customer_code: string
  customer_name: string
  phone: string
  address: string
  invoice_date: string
  invoice_amount: number
  gross_total: number
  net_total: number
  system_user: string
  close_time: string
  raw: Record<string, unknown>
}

type ReconciliationReport = {
  importedRows: number
  bconnectInvoices: number
  riderRegistered: number
  counted: number
  failedExcluded: number
  notFound: number
  duplicatesPending: number
  multiplierReview: number
  bconnectWithoutRider: number
  customerNameMismatches: number
}

type OrderEditForm = {
  invoice_number: string
  invoice_amount: string
  customer_code: string
  customer_name: string
  customer_phone: string
  notes: string
  edit_reason: string
}

type ReconciliationUploadLog = {
  id: string
  uploaded_at: string
  file_name: string | null
  match_date: string | null
  period_start: string | null
  period_end: string | null
  rows_count: number | null
  matched_count: number | null
  unmatched_count: number | null
  uploaded_by: string | null
  notes: string | null
  last_reconciliation_day?: string | null
}

const BRANCH_KEYS = ['branch_name', 'branch', 'المخزن', 'الفرع', 'فرع']
const INVOICE_KEYS = ['invoice_number', 'invoice_no', 'رقم الفاتورة', 'فاتورة', 'رقم', 'الرقم', 'رقم الفاتوره']
const TYPE_KEYS = ['invoice_type', 'type', 'النوع', 'نوع']
const CODE_KEYS = ['customer_code', 'code', 'كود العميل', 'الكود', 'كود', 'كود عميل']
const NAME_KEYS = ['customer_name', 'name', 'اسم العميل', 'العميل', 'عميل']
const PHONE_KEYS = ['phone', 'mobile', 'customer_phone', 'تليفون', 'هاتف', 'موبايل', 'رقم التليفون']
const ADDRESS_KEYS = ['address', 'customer_address', 'العنوان', 'عنوان', 'عنوان التوصيل', 'منطقة']
const DATE_KEYS = ['invoice_date', 'date', 'التاريخ', 'تاريخ']
const GROSS_AMOUNT_KEYS = ['gross_total', 'invoice_amount', 'invoice_value', 'ق.الفاتورة', 'قيمة الفاتورة', 'الإجمالي']
const NET_AMOUNT_KEYS = ['net_total', 'ق.الصافى', 'ق.الصافي', 'الصافي', 'ق.بعد الخصم', 'المطلوب']
const SYSTEM_USER_KEYS = ['system_user', 'user', 'المستخدم', 'الدكتور', 'البائع']
const CLOSE_TIME_KEYS = ['close_time', 'وقت الإقفال', 'وقت الاقفال', 'وقت الإغلاق', 'وقت الاغلاق']
function clean(value: unknown): string {
  return String(value ?? '').trim()
}

function normalizeArabicText(value: unknown): string {
  return clean(value)
    .replace(/[\u064B-\u065F\u0670]/g, '')
    .replace(/ـ/g, '')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/\s+/g, '')
    .toLowerCase()
}

function normalizeBranchName(value: unknown): string {
  const v = normalizeArabicText(value)
  if (!v) return ''
  if (v.includes('الشامي')) return 'الشامي'
  if (v.includes('شكري')) return 'شكري'
  if (v.includes('بسيسه')) return 'بسيسة'
  if (v.includes('زكريا')) return 'زكريا'
  if (v.includes('المنشيه')) return 'المنشية'
  return v.replace('الاداره', '').replace('الفرعيه', '').replace('فرع', '')
}

function isDeliveryInvoiceType(value: unknown): boolean {
  const v = normalizeArabicText(value)
  return v.includes('توصيلمنزلي') || v.includes('توصيلمنزلى') || v.includes('delivery')
}

function normalizeDigits(value: unknown): string {
  const arabicDigits = '٠١٢٣٤٥٦٧٨٩'
  const persianDigits = '۰۱۲۳۴۵۶۷۸۹'
  return clean(value).replace(/[٠-٩۰-۹]/g, d => {
    const ar = arabicDigits.indexOf(d)
    if (ar >= 0) return String(ar)
    const fa = persianDigits.indexOf(d)
    if (fa >= 0) return String(fa)
    return d
  })
}

function normalizeInvoice(value: unknown): string {
  const v = normalizeDigits(value)
  // يدعم أرقام Excel الرقمية مثل 21511 أو 21511.0، ويزيل أي مسافات أو رموز مخفية
  return v.replace(/\.0$/, '').replace(/[^0-9A-Za-z\u0600-\u06FF-]/g, '')
}

function first(row: Record<string, unknown>, keys: string[]): string {
  const normalizedMap = new Map<string, unknown>()
  Object.entries(row).forEach(([k, v]) => {
    normalizedMap.set(k.trim().toLowerCase(), v)
    normalizedMap.set(normalizeArabicText(k), v)
  })
  for (const key of keys) {
    const direct = row[key]
    if (clean(direct)) return clean(direct)
    const lowered = normalizedMap.get(key.trim().toLowerCase())
    if (clean(lowered)) return clean(lowered)
    const arabicNormalized = normalizedMap.get(normalizeArabicText(key))
    if (clean(arabicNormalized)) return clean(arabicNormalized)
  }
  return ''
}

function toNumber(value: unknown): number {
  const n = Number(String(value ?? '').replace(/,/g, '').replace(/[جنيهجم\s]/g, ''))
  return Number.isFinite(n) ? n : 0
}

function csvCell(value: unknown): string {
  const text = String(value ?? '').replace(/\r?\n/g, ' ').trim()
  return `"${text.replace(/"/g, '""')}"`
}

function downloadCsv(fileName: string, rows: Array<Record<string, unknown>>) {
  if (!rows.length) {
    toast.error('لا توجد بيانات للتصدير')
    return
  }
  const headers = Object.keys(rows[0])
  const csv = ['\ufeff' + headers.map(csvCell).join(','), ...rows.map(row => headers.map(h => csvCell(row[h])).join(','))].join('\n')
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = fileName
  a.click()
  URL.revokeObjectURL(url)
}

function parseBConnectRows(rows: Record<string, unknown>[]): BConnectRow[] {
  const out: BConnectRow[] = []
  const seen = new Map<string, BConnectRow>()

  for (const row of rows) {
    const invoiceType = first(row, TYPE_KEYS)
    // B-Connect type describes payment/accounting, not the actual delivery mode.
    // A delivery order may be recorded as cash, credit, or home-delivery.
    // Keep all invoice types as source evidence; match only verified app orders.

    const invoice = normalizeInvoice(first(row, INVOICE_KEYS))
    const branchName = first(row, BRANCH_KEYS)
    const dedupeKey = systemInvoiceKey(invoice, branchName)
    if (!invoice) continue

    const gross = toNumber(first(row, GROSS_AMOUNT_KEYS))
    const net = toNumber(first(row, NET_AMOUNT_KEYS)) || gross

    const parsed: BConnectRow = {
      invoice_number: invoice,
      invoice_type: invoiceType,
      branch_name: branchName,
      customer_code: first(row, CODE_KEYS),
      customer_name: first(row, NAME_KEYS),
      phone: first(row, PHONE_KEYS),
      address: first(row, ADDRESS_KEYS),
      invoice_date: first(row, DATE_KEYS),
      invoice_amount: net || gross,
      gross_total: gross,
      net_total: net,
      system_user: first(row, SYSTEM_USER_KEYS),
      close_time: first(row, CLOSE_TIME_KEYS),
      raw: row,
    }
    const previous = seen.get(dedupeKey)
    if (previous) {
      const conflicts = findInvoiceEvidenceConflicts([parsed], [previous], normalizeBranchName)
      if (conflicts.length) {
        throw new Error(`الملف يحتوي فاتورة مكررة ببيانات متعارضة: ${invoice} (${branchName || 'فرع غير محدد'}). راجع كود العميل وقيمة الفاتورة داخل الملف قبل رفعه.`)
      }
      continue // Exact/compatible repeats are one invoice, not extra sales.
    }
    seen.set(dedupeKey, parsed)
    out.push(parsed)
  }

  return out
}

function normalizeOrderInvoice(order: DeliveryOrder): string {
  return normalizeInvoice((order as any).invoice_number || (order as any).invoice_no)
}

function customerNamesDiffer(appName: unknown, systemName: unknown): boolean {
  const app = normalizeArabicText(appName)
  const system = normalizeArabicText(systemName)
  if (!app || !system) return false
  if (app === system || app.includes(system) || system.includes(app)) return false
  return true
}

function systemInvoiceKey(invoice: unknown, branch: unknown): string {
  return `${normalizeInvoice(invoice)}::${normalizeBranchName(branch)}`
}

export default function Reconciliation() {
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const period = useMemo(() => getOperationalPeriod(), [])
  const selectedFrom = searchParams.get('from') || period.start
  const selectedTo = searchParams.get('to') || period.end
  const todayOnly = searchParams.get('date') === 'today'
  const [orders, setOrders] = useState<DeliveryOrder[]>([])
  const [incompleteData, setIncompleteData] = useState(false)
  const loadSequenceRef = useRef(0)
  const decisionRevisionRef = useRef(0)
  const [trips, setTrips] = useState<InternalTrip[]>([])
  const [attendanceRows, setAttendanceRows] = useState<Attendance[]>([])
  const [riderActions, setRiderActions] = useState<any[]>([])
  const [riders, setRiders] = useState<Rider[]>([])
  const [loading, setLoading] = useState(true)
  const [filter, setFilter] = useState<FilterKey>('all')
  const [searchTerm, setSearchTerm] = useState('')
  const [requestedPage, setRequestedPage] = useState(0)
  const detailsRequestRef = useRef(0)
  const [detailsLoading, setDetailsLoading] = useState(false)
  const [selectedOrderIds, setSelectedOrderIds] = useState<string[]>([])
  const [bulkApproving, setBulkApproving] = useState(false)
  const [reviewedApprovalMode, setReviewedApprovalMode] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [report, setReport] = useState<ReconciliationReport | null>(null)
  const [latestUploadLog, setLatestUploadLog] = useState<ReconciliationUploadLog | null>(null)
  const [missingFromRiders, setMissingFromRiders] = useState<BConnectRow[]>([])
  const [, setLastBatchId] = useState<string | null>(null)
  const [editingOrder, setEditingOrder] = useState<DeliveryOrder | null>(null)
  const [detailsOrder, setDetailsOrder] = useState<DeliveryOrder | null>(null)
  const [editForm, setEditForm] = useState<OrderEditForm>({
    invoice_number: '',
    invoice_amount: '',
    customer_code: '',
    customer_name: '',
    customer_phone: '',
    notes: '',
    edit_reason: '',
  })
  const activeDrillFilters = useMemo(() => {
    const out: Record<string, string> = {}
    ;['status', 'review_status', 'branch', 'rider_id', 'multiplier', 'countable', 'date', 'from', 'to', 'issue'].forEach(key => {
      const value = searchParams.get(key)
      if (value) out[key] = value
    })
    return out
  }, [searchParams])
  const hasDrillFilters = Object.keys(activeDrillFilters).length > 0
  const selectedBranchParam = searchParams.get('branch')
  const selectedBranch = selectedBranchParam ? normalizeBranchName(selectedBranchParam) : 'all'
  const selectedRider = searchParams.get('rider_id') || 'all'

  useEffect(() => {
    const incoming = searchParams.get('filter') as FilterKey | null
    if (incoming && ['all','counted','pending','not_found','failed','duplicate','multiplier','customer_mismatch','deleted','previous_cycle'].includes(incoming)) setFilter(incoming)
    const q = searchParams.get('q')
    if (q) setSearchTerm(q)
  }, [searchParams])

  useEffect(() => {
    void loadAll()
  }, [selectedFrom, selectedTo, todayOnly])
  useEffect(() => { setReport(null); setMissingFromRiders([]); setSelectedOrderIds([]); detailsRequestRef.current += 1; setDetailsLoading(false); setDetailsOrder(null) }, [selectedFrom, selectedTo, todayOnly])
  useEffect(() => { setRequestedPage(0); setSelectedOrderIds([]) }, [filter, searchTerm, searchParams, selectedFrom, selectedTo, todayOnly])

  function applyMainFilter(nextFilter: FilterKey) {
    setFilter(nextFilter)
    const next = new URLSearchParams()
    ;['date', 'from', 'to', 'branch', 'rider_id'].forEach(key => {
      const value = searchParams.get(key)
      if (value) next.set(key, value)
    })
    if (nextFilter !== 'all') next.set('filter', nextFilter)
    if (searchTerm.trim()) next.set('q', searchTerm.trim())
    setSearchParams(next, { replace: true })
  }

  function clearAllFilters() {
    setFilter('all')
    setSearchTerm('')
    setSearchParams({}, { replace: true })
  }

  function openDuplicateQueue(mode: 'pending' | 'excluded' | 'all') {
    const next = new URLSearchParams(searchParams)
    next.set('filter', 'duplicate')
    next.delete('status')
    next.delete('countable')
    next.delete('issue')
    if (mode === 'pending') next.set('review_status', 'pending')
    else next.delete('review_status')
    if (mode === 'excluded') next.set('countable', 'false')
    setFilter('duplicate')
    setSearchParams(next, { replace: true })
  }

  function applyScopeFilter(key: 'branch' | 'rider_id', value: string) {
    const next = new URLSearchParams(searchParams)
    if (value === 'all') next.delete(key)
    else next.set(key, value)
    if (key === 'branch') next.delete('rider_id')
    setSearchParams(next, { replace: true })
  }

  function handleCycleApply(from: string, to: string) {
    const next = new URLSearchParams(searchParams)
    next.set('from', from)
    next.set('to', to)
    next.delete('date')
    setSearchParams(next)
  }

  async function loadAll() {
    const requestId = ++loadSequenceRef.current
    const revisionAtStart = decisionRevisionRef.current
    try {
      setLoading(true)
      const fromDate = todayOnly ? cairoToday() : selectedFrom
      const toDate = todayOnly ? cairoToday() : selectedTo
      setIncompleteData(false)
      // Upload history is independent of the list and must not block search.
      setLatestUploadLog(null)
      void Promise.resolve(supabase.from('reconciliation_upload_history').select('*')
        .eq('period_start', selectedFrom).eq('period_end', selectedTo)
        .order('uploaded_at', { ascending: false }).limit(1).maybeSingle()).then(result => {
        if (requestId === loadSequenceRef.current && !result.error) setLatestUploadLog((result.data ?? null) as ReconciliationUploadLog | null)
      }).catch(error => console.warn('Unable to load upload history', error))
      const [snapshot, ridersRes] = await Promise.allSettled([
        supabase.rpc('admin_reconciliation_cycle_snapshot_v1', { p_from: fromDate, p_to: toDate }),
        getRiders(),
      ])
      if (requestId !== loadSequenceRef.current || revisionAtStart !== decisionRevisionRef.current) return
      if (ridersRes.status !== 'fulfilled' || !ridersRes.value.length) throw new Error('تعذر تحميل المندوبين')
      setRiders(ridersRes.value)
      const result = snapshot.status === 'fulfilled' && !snapshot.value.error ? snapshot.value.data : null
      const data = Array.isArray(result) ? result[0] : result
      if (!data?.success || !Array.isArray(data.orders) || !Array.isArray(data.trips) ||
          !Array.isArray(data.attendance) || !Array.isArray(data.actions)) {
        // Compatibility fallback; never treat a partial snapshot as a complete cycle.
        const [ordersRows, tripRows, attendance, actions] = await Promise.all([
          loadCycleRows<DeliveryOrder>('delivery_orders', 'delivery_date', fromDate, toDate),
          loadCycleRows<InternalTrip>('internal_trips', 'trip_date', fromDate, toDate),
          fetchAllRows<Attendance>({ table: 'attendance', filters: [
            { column: 'work_date', operator: 'gte', value: fromDate },
            { column: 'work_date', operator: 'lte', value: toDate },
          ], orderColumn: 'work_date', ascending: false }),
          fetchAllRows<any>({ table: 'rider_shift_actions', filters: [
            { column: 'shift_date', operator: 'gte', value: fromDate },
            { column: 'shift_date', operator: 'lte', value: toDate },
          ], orderColumn: 'incident_at', ascending: false }),
        ])
        if (requestId !== loadSequenceRef.current || revisionAtStart !== decisionRevisionRef.current) return
        setOrders(ordersRows); setTrips(tripRows); setAttendanceRows(attendance); setRiderActions(actions)
      } else {
        setOrders(data.orders as DeliveryOrder[]); setTrips(data.trips as InternalTrip[])
        setAttendanceRows(data.attendance as Attendance[]); setRiderActions(data.actions)
      }

    } catch (error) {
      console.error(error)
      if (requestId === loadSequenceRef.current) {
        setIncompleteData(true); setOrders([]); setTrips([]); setAttendanceRows([]); setRiderActions([])
        toast.error('فشل تحميل بيانات المطابقة')
      }
    } finally {
      if (requestId === loadSequenceRef.current) setLoading(false)
    }
  }

  async function updateOrderWithConfirmation(orderId: string, patch: Record<string, unknown>, expectedUpdatedAt?: string | null): Promise<DeliveryOrder> {
    if (expectedUpdatedAt === undefined) {
      const snapshot = orders.find(order => order.id === orderId)
      if (!snapshot) throw new Error('الأوردر غير موجود في القائمة الحالية؛ حدّث البيانات أولًا.')
      expectedUpdatedAt = snapshot.updated_at ?? null
    }
    let query = supabase.from('delivery_orders').update(patch).eq('id', orderId)
    if (expectedUpdatedAt !== undefined) {
      query = expectedUpdatedAt === null ? query.is('updated_at', null) : query.eq('updated_at', expectedUpdatedAt)
    }
    const { data, error } = await query.select('*').maybeSingle()
    let saved = data
    if (error) {
      // The database can commit before a network timeout. Verify once, read-only;
      // never resend a potentially completed approval or administrative edit.
      const check = await supabase.from('delivery_orders').select('*').eq('id', orderId).maybeSingle()
      if (!check.error && check.data && Object.entries(patch).filter(([key]) => key !== 'updated_at').every(([key, value]) =>
        value === null ? (check.data as any)[key] === null : String((check.data as any)[key] ?? '') === String(value))) {
        saved = check.data
      } else {
        throw new Error('لم نتمكن من تأكيد نتيجة الحفظ. راجع سجل الأوردر قبل إعادة القرار.')
      }
    }
    if (!saved) throw new Error('لم يتم تحديث الأوردر. قد تكون الصلاحيات أو حالة السجل تغيرت.')
    decisionRevisionRef.current += 1
    setOrders(prev => prev.map(order => order.id === orderId ? saved as DeliveryOrder : order))
    setDetailsOrder(prev => prev?.id === orderId ? saved as DeliveryOrder : prev)
    return saved as DeliveryOrder
  }

  const riderMap = useMemo(() => new Map(riders.map(r => [r.id, r])), [riders])
  const branchOptions = useMemo(() => {
    const branches = new Map<string, string>()
    const riderLookup = new Map(riders.map(rider => [rider.id, rider]))
    orders.forEach(order => {
      const rider = riderLookup.get(order.rider_id)
      const raw = String((order as any).branch_name || rider?.branch_name || '')
      const key = normalizeBranchName(raw)
      if (key && !branches.has(key)) branches.set(key, raw || key)
    })
    riders.forEach(rider => {
      const raw = String(rider.branch_name || '')
      const key = normalizeBranchName(raw)
      if (key && !branches.has(key)) branches.set(key, raw || key)
    })
    return [...branches.entries()].sort((a, b) => a[1].localeCompare(b[1], 'ar'))
  }, [orders, riders])
  const riderOptions = useMemo(() => riders
    .filter(rider => selectedBranch === 'all' || normalizeBranchName(rider.branch_name || '') === selectedBranch)
    .sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'ar')), [riders, selectedBranch])
  const duplicateInvoiceSet = useMemo(() => {
    const counts = new Map<string, number>()
    orders.forEach(o => {
      const inv = normalizeOrderInvoice(o)
      const branch = normalizeBranchName((o as any).branch_name || riderMap.get(o.rider_id)?.branch_name)
      if (inv && branch) {
        const key = systemInvoiceKey(inv, branch)
        counts.set(key, (counts.get(key) ?? 0) + 1)
      }
    })
    return new Set([...counts.entries()].filter(([, count]) => count > 1).map(([inv]) => inv))
  }, [orders, riders])

  const orderDuplicateKey = useCallback((order: DeliveryOrder) => systemInvoiceKey(
    normalizeOrderInvoice(order),
    (order as any).branch_name || riderMap.get(order.rider_id)?.branch_name,
  ), [riderMap])
  const isOrderDuplicate = useCallback((order: DeliveryOrder) => Boolean(
    order.is_duplicate_invoice || duplicateInvoiceSet.has(orderDuplicateKey(order)),
  ), [duplicateInvoiceSet, orderDuplicateKey])

  const duplicateGroups = useMemo(() => {
    const groups = new Map<string, DeliveryOrder[]>()
    orders.forEach(order => {
      const inv = normalizeOrderInvoice(order)
      const branch = normalizeBranchName((order as any).branch_name || riderMap.get(order.rider_id)?.branch_name)
      if (!inv || !branch) return
      const key = systemInvoiceKey(inv, branch)
      const current = groups.get(key) || []
      current.push(order)
      groups.set(key, current)
    })
    groups.forEach(group => group.sort((a, b) => {
      const aTime = new Date((a as any).registered_at || (a as any).created_at || 0).getTime()
      const bTime = new Date((b as any).registered_at || (b as any).created_at || 0).getTime()
      return aTime - bTime
    }))
    return groups
  }, [orders, riders])

  const duplicatePendingTotal = orders.filter(order =>
    !(order as any).deleted_at &&
    String((order as any).final_count_status || '') === 'pending_duplicate_review'
  ).length
  const duplicateExcludedTotal = orders.filter(order =>
    !(order as any).deleted_at &&
    String((order as any).final_count_status || '') === 'excluded_duplicate_already_counted'
  ).length

  const searchIndex = useMemo(() => new Map(orders.map(order => {
    const rider = riderMap.get(order.rider_id)
    return [order.id, [normalizeOrderInvoice(order), order.customer_name_snapshot, (order as any).customer_name,
      order.customer_phone_snapshot, (order as any).customer_phone, order.customer_code_snapshot,
      (order as any).customer_code, (order as any).invoice_no, order.invoice_number, (order as any).order_no,
      rider?.name, rider?.username, (order as any).rider_name, (order as any).driver_name,
      (order as any).branch_name].map(normalizeReviewSearch)] as const
  })), [orders, riderMap])
  const matchesSearchQuery = useMemo(() => compileReviewSearch(searchTerm), [searchTerm])
  const filteredOrders = useMemo(() => orders.filter(order => {
    if (!matchesSearchQuery(searchIndex.get(order.id) || [])) return false
    if (isPreviousCycleResolved(order) && filter !== 'previous_cycle') return false
    const inv = normalizeOrderInvoice(order)
    const isFailed = order.status === 'failed'
    const decisionState = orderDecisionState(order)
    const isDeleted = decisionState === 'deleted'
    const isDuplicate = isOrderDuplicate(order)
    const isMultiplier = (order.order_multiplier ?? 1) >= 1.5
    const branchName = String((order as any).branch_name || '')
    const reviewStatus = String((order as any).review_status || (order as any).duplicate_review_status || '')
    const issue = activeDrillFilters.issue
    const matchesDrill =
      (!activeDrillFilters.status || String(order.status || '') === activeDrillFilters.status) &&
      (!activeDrillFilters.review_status || reviewStatus === activeDrillFilters.review_status || (activeDrillFilters.review_status === 'pending' && reviewStatus.startsWith('pending'))) &&
      (!activeDrillFilters.branch || branchName === activeDrillFilters.branch || normalizeBranchName(branchName) === normalizeBranchName(activeDrillFilters.branch)) &&
      (!activeDrillFilters.rider_id || order.rider_id === activeDrillFilters.rider_id) &&
      (!activeDrillFilters.multiplier || Number(order.order_multiplier || 1) >= Number(activeDrillFilters.multiplier)) &&
      (!activeDrillFilters.countable || String(isPayableOrder(order)) === activeDrillFilters.countable) &&
      (!issue ||
        (issue === 'missing_branch' && !order.branch_id && !branchName) ||
        (issue === 'missing_rider' && !order.rider_id) ||
        (issue === 'missing_invoice' && !inv) ||
        (issue === 'duplicate' && isDuplicate) ||
        (issue === 'failed' && isFailed))
    const matchesFilter =
      (filter === 'all' && !isDeleted) ||
      (filter === 'counted' && decisionState === 'counted') ||
      (filter === 'pending' && decisionState === 'pending') ||
      (filter === 'not_found' && decisionState === 'excluded') ||
      (filter === 'failed' && decisionState === 'failed') ||
      (filter === 'duplicate' && isDuplicate && !isDeleted) ||
      (filter === 'multiplier' && isMultiplier && !isDeleted) ||
      (filter === 'customer_mismatch' && String((order as any).bconnect_match_status) === 'matched_customer_name_mismatch' && !isDeleted) ||
      (filter === 'deleted' && isDeleted)
      || (filter === 'previous_cycle' && isPreviousCycleResolved(order))
    return matchesFilter && matchesDrill
  }), [orders, filter, activeDrillFilters, isOrderDuplicate, searchIndex, matchesSearchQuery])

  const displayedOrders = useMemo(() => {
    const rows = [...filteredOrders]
    if (filter !== 'duplicate') return rows
    const priority = (order: DeliveryOrder) => {
      const status = String((order as any).final_count_status || '')
      if (status === 'pending_duplicate_review') return 0
      if (status === 'excluded_duplicate_already_counted') return 1
      if (isPayableOrder(order)) return 2
      return 3
    }
    return rows.sort((a, b) => {
      const p = priority(a) - priority(b)
      if (p !== 0) return p
      const ai = normalizeOrderInvoice(a)
      const bi = normalizeOrderInvoice(b)
      const byInvoice = ai.localeCompare(bi, 'ar', { numeric: true })
      if (byInvoice !== 0) return byInvoice
      return new Date((a as any).registered_at || 0).getTime() - new Date((b as any).registered_at || 0).getTime()
    })
  }, [filteredOrders, filter])

  // Review mode requires explicit selection and preserves special approval workflows.
  const isBulkApprovalEligible = (order: DeliveryOrder) =>
    order.status === 'delivered' &&
    !(order as any).deleted_at &&
    orderDecisionState(order) === 'pending' &&
    !isConfirmedAdminExclusion(order as any) &&
    !isPreviousCycleResolved(order) &&
    Number(order.order_earning ?? 0) === 0 &&
    !isOrderDuplicate(order) &&
    Number(order.order_multiplier ?? 1) === 1 &&
    (reviewedApprovalMode || (!order.needs_review && order.bconnect_match_status === 'matched')) &&
    Boolean(normalizeOrderInvoice(order)) &&
    Boolean(normalizeBranchName((order as any).branch_name || riderMap.get(order.rider_id)?.branch_name))

  const pagination = pageBounds(displayedOrders.length, requestedPage, ORDER_PAGE_SIZE)
  const visibleOrders = useMemo(() => displayedOrders.slice(pagination.start, pagination.end), [displayedOrders, pagination.start, pagination.end])
  // Bulk selection remains across all filtered results, not just the visible page.
  const selectableIds = useMemo(() => displayedOrders.filter(isBulkApprovalEligible).map(order => order.id), [displayedOrders, reviewedApprovalMode, isOrderDuplicate, riderMap])
  const selectableIdSet = useMemo(() => new Set(selectableIds), [selectableIds])
  const selectedEligibleIds = selectedOrderIds.filter(id => selectableIdSet.has(id))
  const selectedEligibleIdSet = new Set(selectedEligibleIds)


  async function approveSelectedOrders() {
    if (incompleteData) { toast.error('البيانات غير مكتملة؛ حدّث الصفحة قبل الاعتماد'); return }
    if (bulkApproving || uploading || !selectedEligibleIds.length) return
    const reason = reviewedApprovalMode
      ? window.prompt('اكتب سبب اعتماد الفواتير التي راجعتها يدويًا')?.trim()
      : 'اعتماد جماعي من الإدارة بعد مطابقة BConnect'
    if (!reason) return
    const invoices = displayedOrders.filter(order => selectedEligibleIds.includes(order.id)).map(normalizeOrderInvoice)
    if (!window.confirm(`تأكيد اعتماد ${invoices.length} أوردر؟\nالفواتير: ${invoices.join('، ')}\nالسبب: ${reason}`)) return
    setBulkApproving(true)
    const approved: string[] = []
    const failed: string[] = []
    try {
      for (const id of selectedEligibleIds) {
        const order = orders.find(row => row.id === id)
        if (!order || !isBulkApprovalEligible(order)) {
          failed.push(id)
          continue
        }
        try {
          await updateOrderWithConfirmation(id, {
            bconnect_match_status: 'manually_approved',
            is_countable: true,
            final_count_status: 'counted_manual_approval',
            count_exclusion_reason: null,
            needs_review: false,
            approval_status: 'approved',
            review_status: 'approved',
            review_reason: null,
            reconciliation_status: 'manually_approved',
            reconciliation_notes: reason,
            updated_at: new Date().toISOString(),
          }, (order as DeliveryOrder & { updated_at?: string }).updated_at ?? null)
          approved.push(id)
        } catch (error) {
          console.error('Bulk approval failed for order', id, error)
          failed.push(id)
        }
      }
      setSelectedOrderIds(failed)
      if (approved.length) toast.success(`تم اعتماد ${approved.length} أوردر وتأكيد حفظها`)
      if (failed.length) toast.error(`تعذر تأكيد ${failed.length} أوردر؛ راجعها منفردة قبل إعادة المحاولة`)
    } finally {
      setBulkApproving(false)
    }
  }

  async function exportFilteredOrdersXlsx() {
    if (incompleteData) { toast.error('البيانات غير مكتملة؛ حدّث الصفحة قبل التصدير'); return }
    if (!filteredOrders.length) {
      toast.error('لا توجد أوردرات ظاهرة لتصديرها')
      return
    }

    const filterLabels: Record<FilterKey, string> = {
      all: 'الكل',
      counted: 'المحتسبة',
      pending: 'بانتظار الاعتماد',
      not_found: 'غير الموجودة',
      failed: 'الفاشلة',
      duplicate: 'المكررة',
      multiplier: 'مضاعف_1.5',
      customer_mismatch: 'اختلاف_اسم_العميل',
      deleted: 'المحذوفة',
      previous_cycle: 'محسومة_بالدورة_السابقة',
    }

    const rows = filteredOrders.map(order => {
      const rider = riderMap.get(order.rider_id)
      const finalStatus = String((order as any).final_count_status || '')
      const reviewStatus = String((order as any).review_status || (order as any).duplicate_review_status || '')
      return {
        'رقم الفاتورة': normalizeOrderInvoice(order),
        'تاريخ الأوردر': String((order as any).delivery_date || (order as any).work_date || '').slice(0, 10),
        'وقت التسجيل': (order as any).registered_at ? new Date((order as any).registered_at).toLocaleString('ar-EG') : '',
        'الدليفري': rider?.name || (order as any).rider_name || '',
        'اسم المستخدم': rider?.username || '',
        'الفرع': (order as any).branch_name || rider?.branch_name || '',
        'اسم العميل': order.customer_name_snapshot || (order as any).customer_name || '',
        'كود العميل': (order as any).customer_code_snapshot || (order as any).customer_code || '',
        'رقم الهاتف': order.customer_phone_snapshot || (order as any).customer_phone || '',
        'العنوان': (order as any).delivery_address || (order as any).customer_address || '',
        'قيمة الفاتورة': Number(order.invoice_amount || (order as any).invoice_value || 0),
        'حالة الأوردر': order.status || '',
        'حالة المطابقة': order.bconnect_match_status || '',
        'حالة الاحتساب النهائية': finalStatus,
        'حالة المراجعة': reviewStatus,
        'محتسب': isPayableOrder(order) ? 'نعم' : 'لا',
        'معامل الأوردر': Number(order.order_multiplier || 1),
        'قيمة احتساب الأوردر': riderOrderEarning(order, Number(rider?.order_rate || 0)),
        'مكرر': isOrderDuplicate(order) ? 'نعم' : 'لا',
        'فاشل': order.status === 'failed' ? 'نعم' : 'لا',
        'غير موجود في B-Connect': order.bconnect_match_status === 'invoice_not_found' ? 'نعم' : 'لا',
        'سبب الاستبعاد': (order as any).count_exclusion_reason || '',
        'ملاحظات المطابقة': (order as any).reconciliation_notes || '',
        'دكتور التحضير': (order as any).preparing_doctor_name || '',
        'محذوف': (order as any).deleted_at ? 'نعم' : 'لا',
        'سبب الحذف': (order as any).deletion_reason || '',
        'معرف الأوردر': order.id,
      }
    })

    const XLSX = await import('xlsx').catch(() => null)
    if (!XLSX) { toast.error('تعذر تحميل محرك Excel'); return }
    const worksheet = XLSX.utils.json_to_sheet(rows)
    worksheet['!cols'] = [
      { wch: 15 }, { wch: 14 }, { wch: 22 }, { wch: 20 }, { wch: 18 }, { wch: 16 },
      { wch: 25 }, { wch: 14 }, { wch: 16 }, { wch: 30 }, { wch: 14 }, { wch: 16 },
      { wch: 22 }, { wch: 24 }, { wch: 18 }, { wch: 12 }, { wch: 14 }, { wch: 18 },
      { wch: 12 }, { wch: 10 }, { wch: 22 }, { wch: 24 }, { wch: 35 }, { wch: 20 },
      { wch: 12 }, { wch: 24 }, { wch: 38 },
    ]
    worksheet['!autofilter'] = { ref: worksheet['!ref'] || 'A1:A1' }

    const workbook = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(workbook, worksheet, 'الأوردرات المفلترة')

    const summarySheet = XLSX.utils.aoa_to_sheet([
      ['تقرير المطابقة المفلتر'],
      ['الفترة من', selectedFrom],
      ['الفترة إلى', selectedTo],
      ['الفلتر', filterLabels[filter]],
      ['كلمة البحث', searchTerm || '—'],
      ['عدد الأوردرات', filteredOrders.length],
      ['تاريخ التصدير', new Date().toLocaleString('ar-EG')],
    ])
    summarySheet['!cols'] = [{ wch: 22 }, { wch: 35 }]
    XLSX.utils.book_append_sheet(workbook, summarySheet, 'ملخص التصدير')

    const safeLabel = filterLabels[filter].replace(/\s+/g, '_')
    const fileName = 'مطابقة_الأوردرات_' + safeLabel + '_' + selectedFrom + '_' + selectedTo + '.xlsx'
    XLSX.writeFile(workbook, fileName)
    toast.success('تم تصدير ' + filteredOrders.length + ' أوردر إلى Excel')
  }

  async function readImportFile(file: File): Promise<Record<string, unknown>[]> {
    const buffer = await file.arrayBuffer()
    const XLSX = await import('xlsx')
    const workbook = XLSX.read(buffer, { type: 'array', cellDates: false })
    const sheet = workbook.Sheets[workbook.SheetNames[0]]
    const matrix = XLSX.utils.sheet_to_json<any[]>(sheet, { header: 1, defval: '', raw: false })

    // ملفات B-Connect غالباً أول صف فيها عنوان التقرير، والصف الثاني هو الهيدر:
    // المخزن، الرقم، النوع، الكود، العميل... لذلك لا نعتبر أول صف هو الهيدر تلقائياً.
    let headerIndex = -1
    for (let i = 0; i < Math.min(matrix.length, 15); i++) {
      const cells = (matrix[i] || []).map(clean)
      const normalizedCells = cells.map(normalizeArabicText)
      const hasInvoice = cells.includes('الرقم') || normalizedCells.includes('الرقم') || normalizedCells.includes('رقمالفاتوره')
      const hasType = cells.includes('النوع') || normalizedCells.includes('النوع')
      const hasCustomer = cells.includes('العميل') || normalizedCells.includes('العميل')
      const hasBranch = cells.includes('المخزن') || normalizedCells.includes('المخزن') || normalizedCells.includes('الفرع')
      if (hasInvoice && hasType && hasCustomer && hasBranch) {
        headerIndex = i
        break
      }
    }

    // fallback على صيغة ملف السيستم الظاهرة عندك: العنوان في الصف الأول والهيدر في الصف الثاني
    if (headerIndex < 0 && matrix.length > 1) headerIndex = 1
    if (headerIndex < 0) headerIndex = 0

    const headers = (matrix[headerIndex] || []).map((h: unknown, idx: number) => clean(h) || `column_${idx + 1}`)
    return matrix.slice(headerIndex + 1)
      .filter(row => (row || []).some((cell: unknown) => clean(cell)))
      .map(row => {
        const out: Record<string, unknown> = {}
        const duplicateCounts = new Map<string, number>()
        headers.forEach((h: string, idx: number) => {
          const value = row?.[idx] ?? ''
          const count = duplicateCounts.get(h) ?? 0
          duplicateCounts.set(h, count + 1)

          // ملفات B-Connect فيها عمودان بنفس الاسم "النوع":
          // الأول هو نوع الفاتورة (كاش/توصيل منزلى)، والثاني هو حالة الفاتورة (تم حفظها/معلقة).
          // كان العمود الثاني يكتب فوق الأول، فيضيع نوع الفاتورة الأصلي.
          if (count === 0) {
            out[h] = value
          } else {
            out[`${h}.${count}`] = value
          }
        })
        return out
      })
  }

  async function handleFileUpload(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    if (!file) return

    try {
      setUploading(true)
      const rows = await readImportFile(file)
      const uploadedInvoices = parseBConnectRows(rows)

      if (!uploadedInvoices.length) {
        toast.error('لم يتم قراءة أي فاتورة صالحة من الملف. تأكد أن الملف يحتوي أعمدة: المخزن، الرقم، النوع، الكود، العميل.')
        console.warn('Reconciliation import parsed rows but no delivery invoices found', { sample: rows.slice(0, 5) })
        return
      }

      // Read the entire cycle before creating a batch. A changed source invoice
      // is a correction proposal, never a silent replacement on re-upload.
      const existingInvoices = await fetchAllRows<{
        invoice_number: string
        branch_name: string
        customer_code: string | null
        net_total: number | null
        gross_total: number | null
      }>({
        table: 'monthly_system_invoices',
        select: 'id,invoice_number,branch_name,customer_code,net_total,gross_total',
        filters: [
          { column: 'period_start', operator: 'eq', value: selectedFrom },
          { column: 'period_end', operator: 'eq', value: selectedTo },
        ],
        orderColumn: 'id',
      })
      const conflicts = findInvoiceEvidenceConflicts(uploadedInvoices, existingInvoices, normalizeBranchName)
      if (conflicts.length) {
        downloadCsv(`bconnect-invoice-conflicts-${selectedFrom}-${selectedTo}.csv`, conflicts.map(conflict => ({
          'رقم الفاتورة': conflict.invoiceNumber,
          'الفرع': conflict.branch,
          'سبب التعارض': conflict.reasons.join('، '),
          'القيمة المسجلة': conflict.previousAmount ?? '',
          'القيمة المرفوعة': conflict.incomingAmount ?? '',
        })))
        toast.error(`تم إيقاف الرفع: ${conflicts.length} فاتورة تتعارض مع بيانات مسجلة. نزلنا تقريرًا بالمراجعات المطلوبة؛ لم تُحفظ دفعة جديدة.`)
        return
      }

      console.info('Reconciliation import sample invoices', uploadedInvoices.slice(0, 10).map(r => r.invoice_number))

      const { data: batchData, error: batchError } = await supabase.rpc('save_monthly_invoice_import_batch_v2', {
        p_session_token: getRiderSession().session_token,
        p_period_start: selectedFrom,
        p_period_end: selectedTo,
        p_file_name: file.name,
        p_total_rows: rows.length,
        p_delivery_rows: uploadedInvoices.length
      })
      if (batchError) throw batchError
      const batchId = (Array.isArray(batchData) ? batchData[0] : batchData) as string
      setLastBatchId(batchId)

      if (batchId && uploadedInvoices.length) {
        await writeReconciliationBatchChunks(supabase.rpc.bind(supabase) as any, {
          token: getRiderSession().session_token,
          batchId,
          kind: 'invoice',
          rows: uploadedInvoices.map(row => ({
            batch_id: batchId,
            period_start: selectedFrom,
            period_end: selectedTo,
            invoice_number: row.invoice_number,
            invoice_type: row.invoice_type,
            branch_name: row.branch_name,
            normalized_branch_name: normalizeBranchName(row.branch_name),
            customer_code: row.customer_code,
            customer_name: row.customer_name,
            customer_phone: row.phone,
            delivery_address: row.address,
            invoice_date_text: row.invoice_date,
            gross_total: row.gross_total,
            net_total: row.net_total || row.invoice_amount,
            system_user_name: row.system_user,
            close_time_text: row.close_time,
            raw_json: row.raw,
          })),
        })
      }

      const accumulatedRows = await fetchAllRows<any>({
        table: 'monthly_system_invoices',
        filters: [
          { column: 'period_start', operator: 'eq', value: selectedFrom },
          { column: 'period_end', operator: 'eq', value: selectedTo },
        ],
        orderColumn: 'id',
      })

      const bconnect: BConnectRow[] = (accumulatedRows || []).map((row: any) => ({
        invoice_number: normalizeInvoice(row.invoice_number),
        invoice_type: row.invoice_type || '',
        branch_name: row.branch_name || '',
        customer_code: row.customer_code || '',
        customer_name: row.customer_name || '',
        phone: row.customer_phone || '',
        address: row.delivery_address || '',
        invoice_date: row.invoice_date_text || '',
        invoice_amount: Number(row.net_total ?? row.gross_total ?? 0),
        gross_total: Number(row.gross_total || 0),
        net_total: Number(row.net_total || 0),
        system_user: row.system_user_name || '',
        close_time: row.close_time_text || '',
        raw: row.raw_json || row,
      }))

      const candidatesByInvoice = new Map<string, BConnectRow[]>()
      bconnect.forEach(row => {
        const list = candidatesByInvoice.get(row.invoice_number) || []
        list.push(row)
        candidatesByInvoice.set(row.invoice_number, list)
      })
      const findSystemMatch = (order: DeliveryOrder) => {
        const invoice = normalizeOrderInvoice(order)
        if (!invoice) return null
        const candidates = candidatesByInvoice.get(invoice) || []
        return selectVerifiedSystemInvoice({
          branch_name: (order as any).branch_name || '',
          customer_code: (order as any).customer_code || (order as any).customer_code_snapshot,
          phone: (order as any).customer_phone || (order as any).customer_phone_snapshot,
          invoice_amount: Number((order as any).invoice_amount ?? (order as any).invoice_value ?? 0),
        }, candidates, normalizeBranchName)
      }
      // Always reconcile a fresh, complete cycle, even when the screen shows one day.
      const currentOrders = (await loadCycleRows<DeliveryOrder>('delivery_orders','delivery_date',selectedFrom,selectedTo))
        .filter(order => orderDecisionState(order) !== 'deleted' && !isPreviousCycleResolved(order))
      const cycleDuplicates = new Map<string, number>()
      for (const order of currentOrders) {
        const key = systemInvoiceKey(normalizeOrderInvoice(order), (order as any).branch_name)
        if (normalizeOrderInvoice(order)) cycleDuplicates.set(key, (cycleDuplicates.get(key) || 0) + 1)
      }

      const orderInvoices = new Set(currentOrders
        .filter(order => Boolean(normalizeOrderInvoice(order)))
        .map(order => systemInvoiceKey(normalizeOrderInvoice(order), (order as any).branch_name)))
      const updates: { order: DeliveryOrder; patch: Record<string, unknown> }[] = []
      let counted = 0
      let matchedEvidenceTotal = 0
      let failedExcluded = 0
      let notFound = 0
      let duplicatesPending = 0
      let multiplierReview = 0
      let customerNameMismatches = 0
      const resultRows: any[] = []

      for (const order of currentOrders) {
        const inv = normalizeOrderInvoice(order)
        const isFailed = order.status === 'failed'
        const isDuplicate = Boolean(order.is_duplicate_invoice || (cycleDuplicates.get(systemInvoiceKey(inv, (order as any).branch_name)) || 0) > 1)
        const isMultiplier = (order.order_multiplier ?? 1) >= 1.5
        const match = findSystemMatch(order)
        if (match) matchedEvidenceTotal++
        const nameMismatch = Boolean(match && customerNamesDiffer((order as any).customer_name || order.customer_name_snapshot, match.customer_name))
        let reconciliationStatus = 'needs_manual_review'
        let differenceReason = ''

        let patch: Record<string, unknown> = {
          updated_at: new Date().toISOString(),
        }

        // An import is evidence, not an administrative decision. Preserve explicit
        // exclusions and approvals across repeated or partial B-Connect uploads.
        const adminExcluded = isConfirmedAdminExclusion(order as any)
          const duplicateDecisionFinal = ['approved', 'rejected'].includes(String((order as any).duplicate_review_status || ''))

        if (preserveHumanDecision(order as any) || isPayableOrder(order)) {
          reconciliationStatus = adminExcluded ? 'admin_excluded' : duplicateDecisionFinal ? 'duplicate_manager_decision_saved' : 'manual_override'
          differenceReason = adminExcluded ? 'استبعاد مؤكد بواسطة الإدارة' : duplicateDecisionFinal ? 'قرار الزيارة المحفوظ لا يُلغيه إعادة استيراد الفواتير' : 'قرار احتساب مؤكد محفوظ'
          patch = {}
        } else if (isFailed) {
          reconciliationStatus = match ? 'matched_failed_excluded' : 'app_only_failed'
          differenceReason = 'أوردر فاشل لا يحتسب'
          failedExcluded++
          patch = {
            ...patch,
            bconnect_match_status: match ? 'matched' : 'pending',
            is_countable: false,
            final_count_status: 'excluded_failed',
            count_exclusion_reason: 'failed_order',
            order_earning: 0,
          }
        } else if (!match) {
          reconciliationStatus = 'pending_source_coverage'
          differenceReason = 'لم تظهر الفاتورة في الملفات المرفوعة حتى الآن؛ لا يُعد ذلك رفضًا'
          notFound++
          // An absent invoice is only incomplete evidence. The report below
          // records it; previous count, earning and review states remain intact.
          patch = {}
        } else if (isDuplicate) {
          reconciliationStatus = 'duplicate_in_app'
          differenceReason = 'رقم فاتورة مكرر في التطبيق ويحتاج مراجعة'
          duplicatesPending++
          patch = {
            ...patch,
            bconnect_match_status: 'matched',
            matched_at: new Date().toISOString(),
            matched_amount: match.invoice_amount,
            is_countable: false,
            final_count_status: 'pending_duplicate_review',
            needs_review: true,
            review_status: 'pending',
            count_exclusion_reason: 'duplicate_requires_admin_approval',
            reconciliation_notes: 'الفاتورة موجودة في ملف السيستم لكنها مكررة وتحتاج اعتماد إداري',
          }
        } else {
          const branchDiffers = normalizeBranchName((order as any).branch_name || '') !== normalizeBranchName(match.branch_name || '')
          const matchStatus = nameMismatch ? 'matched_customer_name_mismatch' : branchDiffers ? 'cross_branch_matched' : 'matched'
          const otherReview = Boolean(order.needs_review && order.review_reason && !['multiplier_order','pending_reconciliation','invoice_not_found_in_bconnect'].includes(String(order.review_reason)))
          const requiresReview = isMultiplier || nameMismatch || otherReview
          reconciliationStatus = requiresReview ? 'needs_manual_review' : matchStatus
          differenceReason = nameMismatch ? 'رقم الفاتورة مطابق لكن اسم العميل مختلف ويحتاج مراجعة'
            : isMultiplier ? 'مطابقة الفاتورة مع انتظار اعتماد ×1.5'
            : otherReview ? 'مطابقة الفاتورة مع وجود سبب مراجعة سابق' : ''
          if (nameMismatch) customerNameMismatches++
          if (isMultiplier) multiplierReview++
          patch = {
            ...patch,
            bconnect_match_status: matchStatus,
            matched_at: new Date().toISOString(),
            matched_amount: match.invoice_amount,
            is_countable: !requiresReview,
            final_count_status: isMultiplier ? 'pending_multiplier_review' : requiresReview ? 'pending_reconciliation' : 'counted',
            needs_review: requiresReview,
            review_reason: isMultiplier ? 'multiplier_order' : nameMismatch ? 'customer_name_mismatch' : otherReview ? order.review_reason : null,
            review_status: requiresReview ? 'pending' : 'auto_approved_invoice',
            approval_status: requiresReview ? 'pending' : (order as any).approval_status || 'pending',
            count_exclusion_reason: null,
            reconciliation_status: reconciliationStatus,
            reconciliation_notes: [differenceReason || 'مطابقة مع ملف السيستم', match.invoice_date ? 'تاريخ الفاتورة: ' + match.invoice_date : '', branchDiffers ? 'مصدر الفاتورة: ' + match.branch_name : ''].filter(Boolean).join(' — '),
          }
        }

        const projected = { ...order, ...patch }
        const effectiveState = orderDecisionState(projected)
        if (effectiveState === 'counted') counted++

        resultRows.push({
          batch_id: batchId,
          period_start: selectedFrom,
          period_end: selectedTo,
          invoice_number: inv || null,
          rider_id: order.rider_id,
          rider_name: (order as any).rider_name || riderMap.get(order.rider_id)?.name || null,
          app_order_id: order.id,
          match_status: reconciliationStatus,
          difference_reason: differenceReason || null,
          app_amount: Number((order as any).invoice_amount ?? (order as any).invoice_value ?? 0),
          system_amount: match?.invoice_amount ?? null,
          app_customer_code: (order as any).customer_code || (order as any).customer_code_snapshot || null,
          system_customer_code: match?.customer_code ?? null,
          app_customer_name: (order as any).customer_name || (order as any).customer_name_snapshot || null,
          system_customer_name: match?.customer_name ?? null,
          app_branch_name: (order as any).branch_name || null,
          system_branch_name: match?.branch_name ?? null,
          is_countable: effectiveState === 'counted',
          needs_review: effectiveState === 'pending',
          raw_json: { order, system: match || null },
        })

        if (Object.keys(patch).length) updates.push({ order, patch })
      }

      // Cash/credit invoices ARE valid proof when a delivery order matches.
      // Without a matching delivery order they are not evidence of a missing
      // delivery, unlike B-Connect invoices explicitly marked home delivery.
      const bconnectOnly = bconnect.filter(row =>
        isDeliveryInvoiceType(row.invoice_type)
        && !orderInvoices.has(systemInvoiceKey(row.invoice_number, row.branch_name)))
      resultRows.push(...bconnectOnly.map(row => ({
        batch_id: batchId,
        period_start: selectedFrom,
        period_end: selectedTo,
        invoice_number: row.invoice_number,
        rider_id: null,
        rider_name: null,
        app_order_id: null,
        match_status: 'system_only',
        difference_reason: 'موجودة في ملف السيستم وغير مسجلة في التطبيق',
        app_amount: null,
        system_amount: row.invoice_amount,
        app_customer_code: null,
        system_customer_code: row.customer_code,
        app_customer_name: null,
        system_customer_name: row.customer_name,
        app_branch_name: null,
        system_branch_name: row.branch_name,
        is_countable: false,
        needs_review: true,
        raw_json: { system: row },
      })))

      if (batchId && resultRows.length) {
        // Results are immutable snapshots by batch. Never delete an earlier
        // cycle snapshot before a potentially partial multi-chunk insert.
        await writeReconciliationBatchChunks(supabase.rpc.bind(supabase) as any, {
          token: getRiderSession().session_token,
          batchId,
          kind: 'result',
          rows: resultRows,
        })
        // Readers select the latest completed batch. An interrupted upload
        // remains 'started' and must not replace the last completed snapshot.
        await finalizeReconciliationBatch(supabase.rpc.bind(supabase) as any, {
          token: getRiderSession().session_token,
          batchId,
          expectedResults: resultRows.length,
        })
        // Do not archive on a partial B-Connect upload. Production's archive RPC
        // invokes the legacy precise reconciliation, which can turn absent
        // invoices into exclusions before file coverage has been verified.
        // Monthly archive must be a separate, explicit, coverage-verified action.
      }

      // A failed or interrupted batch must never change rider count/earnings.
      // Apply computed order projections only after the immutable source and
      // result snapshot have both been persisted and the batch finalized.
      let unconfirmedUpdates = 0
      // Bound concurrency and compare the exact read version. Re-import must not
      // overwrite a manager's decision made while the file was being processed.
      for (let index = 0; index < updates.length; index += 20) {
        const updateResults = await Promise.all(updates.slice(index, index + 20).map(async ({ order, patch }) => {
          let query = supabase.from('delivery_orders').update(patch).eq('id', order.id)
          query = order.updated_at ? query.eq('updated_at', order.updated_at) : query.is('updated_at', null)
          return query.select('id')
        }))
        unconfirmedUpdates += updateResults.filter(result => result.error || result.data?.length !== 1).length
      }
      if (unconfirmedUpdates) {
        await loadAll()
        toast.warning(`تم حفظ دليل المطابقة، لكن لم نؤكد تحديث ${unconfirmedUpdates} أوردر بسبب تغيّر السجلات أو الاتصال. راجع الحالات المحدثة قبل أي قرار؛ لا تعِد رفع الملف تلقائيًا.`)
        return
      }

      setMissingFromRiders(bconnectOnly.slice(0, 300))
      try {
        const matchedCount = matchedEvidenceTotal
        const unmatchedCount = notFound + duplicatesPending + bconnectOnly.length
        await supabase.from('reconciliation_upload_log').insert({
          file_name: file.name,
          period_start: selectedFrom,
          period_end: selectedTo,
          match_date: selectedTo,
          rows_count: rows.length,
          matched_count: matchedCount,
          unmatched_count: unmatchedCount,
          uploaded_by: 'admin',
          notes: `الملف الحالي: ${uploadedInvoices.length} | إجمالي فواتير الدورة بعد الدمج: ${bconnect.length} | Rider orders: ${currentOrders.length} | اختلاف اسم العميل: ${customerNameMismatches} | Failed excluded: ${failedExcluded} | 1.5 review: ${multiplierReview}`,
        })
      } catch (logError) {
        console.warn('Reconciliation upload log was not saved, reconciliation succeeded', logError)
      }
      setReport({
        importedRows: rows.length,
        bconnectInvoices: bconnect.length,
        riderRegistered: currentOrders.length,
        counted,
        failedExcluded,
        notFound,
        duplicatesPending,
        multiplierReview,
        bconnectWithoutRider: bconnectOnly.length,
        customerNameMismatches,
      })
      toast.success(`تم دمج ${uploadedInvoices.length} فاتورة مع الدورة. الإجمالي التراكمي الآن ${bconnect.length} فاتورة، والمطابقة أُعيدت على كل الدورة.`)
      await loadAll()
    } catch (error: any) {
      console.error(error)
      toast.error('فشل رفع/مطابقة الملف: ' + (error?.message ?? ''))
    } finally {
      setUploading(false)
      event.target.value = ''
    }
  }

  async function openOrderDetails(order: DeliveryOrder) {
    const seq = ++detailsRequestRef.current
    setDetailsLoading(true)
    try {
      const { data, error } = await supabase.from('delivery_orders').select('*').eq('id', order.id).maybeSingle()
      if (seq !== detailsRequestRef.current) return
      if (error || !data) throw error || new Error('لم يتم العثور على الأوردر')
      setDetailsOrder(data as DeliveryOrder)
    } catch {
      if (seq === detailsRequestRef.current) toast.error('تعذر تحميل تفاصيل الأوردر؛ حاول مرة أخرى')
    } finally { if (seq === detailsRequestRef.current) setDetailsLoading(false) }
  }

  function openEditOrder(order: DeliveryOrder) {
    setEditingOrder(order)
    setEditForm({
      invoice_number: normalizeOrderInvoice(order),
      invoice_amount: String(order.invoice_amount || (order as any).invoice_value || ''),
      customer_code: String((order as any).customer_code_snapshot || (order as any).customer_code || ''),
      customer_name: String(order.customer_name_snapshot || (order as any).customer_name || ''),
      customer_phone: String(order.customer_phone_snapshot || (order as any).customer_phone || ''),
      notes: String(order.notes || ''),
      edit_reason: '',
    })
  }

  async function handleSaveOrderEdit() {
    if (!editingOrder) return
    if (import.meta.env.VITE_DELIVERY_VISIT_GATEWAY_V1_ENABLED === 'true') {
      toast.error('تعديل الفاتورة من المطابقة متوقف أثناء تفعيل الحماية. استخدم تصحيح مدير الفرع المعتمد.')
      return
    }
    const reason = editForm.edit_reason.trim()
    if (reason.length < 5) {
      toast.error('اكتب سبب تعديل واضح عشان نحفظ سجل المراجعة')
      return
    }

    const invoiceNumber = normalizeInvoice(editForm.invoice_number)
    if (!invoiceNumber) {
      toast.error('رقم الفاتورة مطلوب')
      return
    }

    const amount = toNumber(editForm.invoice_amount)
    const oldInvoice = normalizeOrderInvoice(editingOrder)
    const oldCode = String((editingOrder as any).customer_code_snapshot || (editingOrder as any).customer_code || '')
    const oldName = String(editingOrder.customer_name_snapshot || (editingOrder as any).customer_name || '')
    const oldPhone = String(editingOrder.customer_phone_snapshot || (editingOrder as any).customer_phone || '')

    const changes = [
      oldInvoice !== invoiceNumber ? `رقم الفاتورة: ${oldInvoice || '—'} ← ${invoiceNumber}` : '',
      String(editingOrder.invoice_amount || (editingOrder as any).invoice_value || '') !== String(amount || '') ? `قيمة الفاتورة: ${editingOrder.invoice_amount || (editingOrder as any).invoice_value || '—'} ← ${amount || '—'}` : '',
      oldCode !== editForm.customer_code.trim() ? `كود العميل: ${oldCode || '—'} ← ${editForm.customer_code.trim() || '—'}` : '',
      oldName !== editForm.customer_name.trim() ? `العميل: ${oldName || '—'} ← ${editForm.customer_name.trim() || '—'}` : '',
      oldPhone !== editForm.customer_phone.trim() ? `التليفون: ${oldPhone || '—'} ← ${editForm.customer_phone.trim() || '—'}` : '',
    ].filter(Boolean)

    try {
      if (!changes.length && String((editingOrder as any).notes || '') === editForm.notes.trim()) { toast.info('لا توجد تغييرات'); return }
      const previousNotes = String(editingOrder.reconciliation_notes || '')
      const editNote = `تعديل إداري (${new Date().toLocaleString('ar-EG')}): ${reason}${changes.length ? ' — ' + changes.join(' | ') : ''}`

      await updateOrderWithConfirmation(editingOrder.id, {
        invoice_number: invoiceNumber,
        // Legacy screens read invoice_no while reconciliation reads invoice_number.
        // An administrative correction must never leave two different identities.
        invoice_no: invoiceNumber,
        invoice_amount: amount,
        invoice_value: amount,
        customer_code: editForm.customer_code.trim() || null,
        customer_code_snapshot: editForm.customer_code.trim() || null,
        customer_name: editForm.customer_name.trim() || null,
        customer_name_snapshot: editForm.customer_name.trim() || null,
        customer_phone: editForm.customer_phone.trim() || null,
        customer_phone_snapshot: editForm.customer_phone.trim() || null,
        notes: editForm.notes.trim() || null,
        // A note edit must not erase a previously verified financial decision.
        ...(changes.length ? {
          bconnect_match_status: 'pending', bconnect_invoice_id: null,
          is_countable: false, final_count_status: 'pending_reconciliation',
          approval_status: 'pending', review_status: 'pending', needs_review: true,
          review_reason: 'admin_data_edit', reconciliation_status: 'pending_reconciliation',
          count_exclusion_reason: null, matched_at: null, matched_amount: 0,
        } : {}),
        reconciliation_notes: previousNotes ? `${previousNotes}\n${editNote}` : editNote,
        updated_at: new Date().toISOString(),
      }, editingOrder.updated_at ?? null)

      // نحاول نحفظ سجل تعديل مستقل لو الجدول موجود، ولو فشل لا نعطل التعديل الأساسي.
      try {
        if (oldInvoice !== invoiceNumber) {
          const { error: historyError } = await supabase.from('delivery_order_invoice_edit_history').insert({
            order_id: editingOrder.id,
            old_invoice_number: oldInvoice,
            new_invoice_number: invoiceNumber,
            reason: [reason, ...changes].join(' | '),
            edited_by_name: 'مدير الفرع',
            rider_id: editingOrder.rider_id,
            rider_name: (editingOrder as any).rider_name || null,
            branch_id: editingOrder.branch_id,
            branch_name: (editingOrder as any).branch_name || null,
          } as any)
          if (historyError) throw historyError
        }
      } catch (auditError) {
        console.warn('Order edit history was not saved, main order update succeeded', auditError)
        toast.warning('حُفظ التعديل وملاحظته، لكن تعذر سجل تعديل رقم الفاتورة المستقل')
      }

      toast.success(changes.length ? 'تم تعديل بيانات الأوردر وإرجاعه للمطابقة' : 'تم تحديث الملاحظات بدون تغيير الاحتساب')
      setEditingOrder(null)
    } catch (error: any) {
      console.error(error)
      toast.error('فشل تعديل الأوردر: ' + (error?.message ?? ''))
    }
  }

  async function handleManualMatch(orderId: string) {
    try {
      const order = orders.find(o => o.id === orderId)
      if (!order || orderDecisionState(order) === 'deleted' || order.status !== 'delivered') {
        toast.error('اعتماد الأوردر يتطلب تأكيد التسليم أولًا')
        return
      }
      if (isPreviousCycleResolved(order)) { toast.error('سبق احتساب هذه الفاتورة في دورة سابقة'); return }
      if (isOrderDuplicate(order) && (!order.duplicate_reason || order.duplicate_review_status !== 'approved')) {
        toast.error('الأوردر مكرر؛ استخدم قرار التكرار أولًا')
        return
      }
      const isMultiplier = Number(order.order_multiplier ?? 1) >= 1.5
      const reason = window.prompt(isMultiplier ? 'اكتب سبب اعتماد الأوردر ومعامل ×1.5 بعد مراجعة الفاتورة' : 'اكتب سبب الاعتماد اليدوي بعد مراجعة الفاتورة')?.trim()
      if (!reason || reason.length < 5) { toast.warning('يلزم سبب واضح للاعتماد اليدوي'); return }
      if (!window.confirm(`تأكيد اعتماد فاتورة ${normalizeOrderInvoice(order)} ${isMultiplier ? 'بمعامل ×1.5' : 'بمعامل ×1'}؟\nالسبب: ${reason}`)) return
      const previousNotes = String(order.reconciliation_notes || '').trim()
      const patch = {
        bconnect_match_status: 'manually_approved',
        is_countable: true,
        final_count_status: isMultiplier ? 'counted_multiplier_manual_approval' : 'counted_manual_approval',
        count_exclusion_reason: null,
        not_countable: false, excluded_from_incentive: false,
        needs_review: false, review_reason: null,
        approval_status: 'approved', review_status: 'approved', reconciliation_status: 'manually_approved',
        reconciliation_notes: [previousNotes, 'اعتماد يدوي: ' + reason].filter(Boolean).join('\n'),
        updated_at: new Date().toISOString(),
      }
      const saved = await updateOrderWithConfirmation(orderId, patch, order.updated_at ?? null)
      if (!isPayableOrder(saved)) throw new Error('تم حفظ القرار لكن الأوردر ما زال غير مؤهل؛ راجع حالته')
      toast.success('تم الاعتماد وتأكيد الاحتساب')
    } catch (error: any) {
      console.error(error)
      toast.error('فشل المطابقة اليدوية: ' + (error?.message ?? ''))
    }
  }

  async function handleMarkNotFound(orderId: string) {
    const selectedOrder = orders.find(order => order.id === orderId)
    if (!selectedOrder || orderDecisionState(selectedOrder) === 'deleted' || isPreviousCycleResolved(selectedOrder)) return false
    const invoice = normalizeOrderInvoice(selectedOrder)
    const reason = window.prompt('اكتب سبب الاستبعاد الإداري بعد التحقق من الفاتورة')?.trim()
    if (!reason || reason.length < 5) { toast.warning('يلزم سبب واضح للاستبعاد'); return false }
    if (!window.confirm(
      `تأكيد قرار إداري باستبعاد الأوردر صاحب الفاتورة ${invoice} من مستحقات الدليفري؟\n\nغياب الفاتورة من ملف B-Connect وحده ليس دليل رفض. تأكد من اكتمال الملفات ومراجعة الفروع قبل الاعتماد.`,
    )) return false
    try {
      const updatedAt = new Date().toISOString()
      const previousNotes = String((selectedOrder as any)?.reconciliation_notes || '').trim()
      const decisionNote = `استبعاد مؤكد يدويًا بواسطة الإدارة — ${reason} — ${new Date(updatedAt).toLocaleString('ar-EG', { timeZone: 'Africa/Cairo' })}`
      const patch = {
        bconnect_match_status: 'invoice_not_found',
        is_countable: false,
        final_count_status: 'excluded_invoice_not_found',
        count_exclusion_reason: 'marked_not_found_by_admin',
        needs_review: false,
        approval_status: 'rejected', review_status: 'rejected', review_reason: reason, not_countable: true,
        reconciliation_status: 'admin_excluded',
        reconciliation_notes: previousNotes ? `${previousNotes}\n${decisionNote}` : decisionNote,
        updated_at: updatedAt,
      } as const

      await updateOrderWithConfirmation(orderId, patch)

      toast.success('تم استبعاد الفاتورة من الحساب بدون إعادة تحميل الصفحة')
      return true
    } catch (error: any) {
      console.error(error)
      toast.error('فشل التحديث: ' + (error?.message ?? ''))
      return false
    }
  }


  async function handleSoftDelete(order: DeliveryOrder) {
    const reason = window.prompt(`سبب حذف الفاتورة ${normalizeOrderInvoice(order)}؟`)
    if (!reason || reason.trim().length < 5) {
      toast.error('لازم تكتب سبب حذف واضح')
      return
    }
    try {
      await updateOrderWithConfirmation(order.id, {
        deleted_at: new Date().toISOString(),
        is_deleted: true,
        deleted_by_name: 'مدير الفرع',
        deletion_reason: reason.trim(),
        is_countable: false,
        final_count_status: 'deleted_not_counted',
        count_exclusion_reason: 'soft_deleted_by_manager',
        updated_at: new Date().toISOString(),
      })
      toast.success('تم حذف الأوردر من الحساب مع حفظ البيان')
    } catch (error: any) {
      console.error(error)
      toast.error('فشل حذف الأوردر: ' + (error?.message ?? ''))
    }
  }

  async function handleRestore(order: DeliveryOrder) {
    const reason = window.prompt(`سبب استعادة الفاتورة ${normalizeOrderInvoice(order)}؟`)
    if (!reason || reason.trim().length < 5) {
      toast.error('لازم تكتب سبب الاستعادة')
      return
    }
    try {
      await updateOrderWithConfirmation(order.id, {
        deleted_at: null,
        is_deleted: false,
        restored_at: new Date().toISOString(),
        restored_by_name: 'مدير الفرع',
        restore_reason: reason.trim(),
        final_count_status: 'pending_reconciliation',
        count_exclusion_reason: null, is_countable: false, not_countable: false, excluded_from_incentive: false,
        approval_status: 'pending', review_status: 'pending', needs_review: true, review_reason: 'restored_for_review',
        bconnect_match_status: 'pending', reconciliation_status: 'pending_reconciliation',
        updated_at: new Date().toISOString(),
      })
      toast.success('تمت استعادة الأوردر للمراجعة')
    } catch (error: any) {
      console.error(error)
      toast.error('فشل الاستعادة: ' + (error?.message ?? ''))
    }
  }

  async function handleReassign(order: DeliveryOrder) {
    const usernameOrName = window.prompt('اكتب اسم أو username المندوب الجديد')
    if (!usernameOrName?.trim()) return
    const target = riders.find(r =>
      r.name?.trim() === usernameOrName.trim() ||
      r.username?.trim().toUpperCase() === usernameOrName.trim().toUpperCase()
    )
    if (!target) {
      toast.error('لم أجد المندوب. اكتب الاسم أو username كما هو في صفحة الدليفري')
      return
    }
    if (target.id === order.rider_id) { toast.warning('الأوردر مسجل بالفعل على هذا المندوب'); return }
    const reason = window.prompt(`سبب تحويل الفاتورة ${normalizeOrderInvoice(order)} إلى ${target.name}؟`)
    if (!reason || reason.trim().length < 5) {
      toast.error('لازم تكتب سبب التحويل')
      return
    }
    try {
      await updateOrderWithConfirmation(order.id, {
        reassigned_from_rider_id: order.rider_id,
        reassigned_to_rider_id: target.id,
        reassignment_reason: reason.trim(),
        reassigned_by_name: 'مدير الفرع',
        reassigned_at: new Date().toISOString(),
        rider_id: target.id,
        rider_name: target.name,
        branch_id: target.branch_id,
        branch_name: target.branch_name,
        final_count_status: 'pending_reconciliation',
        is_countable: false, approval_status: 'pending', review_status: 'pending', needs_review: true,
        review_reason: 'reassigned_for_review', reconciliation_status: 'pending_reconciliation',
        updated_at: new Date().toISOString(),
      })
      toast.success('تم تحويل الأوردر للمندوب الجديد')
    } catch (error: any) {
      console.error(error)
      toast.error('فشل التحويل: ' + (error?.message ?? ''))
    }
  }

  function buildRiderSummaryRows() {
    return riders.map(rider => {
      const riderOrders = orders.filter(o => o.rider_id === rider.id && orderDecisionState(o) !== 'deleted' && !isPreviousCycleResolved(o))
      const normal = riderOrders.filter(o => isPayableOrder(o) && (o.order_multiplier ?? 1) < 1.5).length
      const multiplier = riderOrders.filter(o => isPayableOrder(o) && (o.order_multiplier ?? 1) >= 1.5).length
      const failed = riderOrders.filter(o => o.status === 'failed').length
      const wrongAfterReview = riderOrders.filter(o => orderDecisionState(o) === 'excluded').length
      const notFound = riderOrders.filter(o => o.bconnect_match_status === 'invoice_not_found' || String((o as any).final_count_status || '').includes('not_found')).length
      const duplicates = riderOrders.filter(isOrderDuplicate).length
      const pending = riderOrders.filter(o => orderDecisionState(o) === 'pending').length
      const reviewOrders = riderOrders.filter(o => o.status === 'delivered' && orderDecisionState(o) === 'pending')
      const reviewUnits = reviewOrders.reduce((sum, o) => sum + Number(o.order_multiplier || 1), 0)
      const reviewAmount = reviewOrders.reduce((sum, o) => {
        const saved = Number(o.order_earning)
        const fallback = Number(o.order_rate || rider.order_rate || 0) * Number(o.order_multiplier || 1)
        return sum + (Number.isFinite(saved) && saved > 0 ? saved : fallback)
      }, 0)
      const deleted = orders.filter(o => o.rider_id === rider.id && orderDecisionState(o) === 'deleted').length
      const approvedTrips = trips.filter(t => t.rider_id === rider.id && tripDecisionState(t) === 'counted').length
      const pendingTrips = trips.filter(t => t.rider_id === rider.id && tripDecisionState(t) === 'pending').length
      const allTrips = trips.filter(t => t.rider_id === rider.id).length
      const riderAttendance = attendanceRows.filter(a => a.rider_id === rider.id)
      const attendanceDays = new Set(riderAttendance.filter(a => a.check_in_at).map(a => a.work_date)).size
      const attendanceMinutes = riderAttendance.reduce((sum, a: any) => {
        if (typeof a.total_minutes === 'number' && a.total_minutes > 0) return sum + a.total_minutes
        if (a.check_in_at && a.check_out_at) {
          return sum + Math.max(0, Math.round((new Date(a.check_out_at).getTime() - new Date(a.check_in_at).getTime()) / 60000))
        }
        return sum
      }, 0)
      const permissions = riderActions.filter(a => a.rider_id === rider.id && ['permission','early_leave','late_permission','absence','leave'].includes(String(a.action_type || a.final_action_type || ''))).length
      const approvedDeductions = riderActions.filter(a => a.rider_id === rider.id && a.review_status === 'approved' && ['deduction','deduction_request'].includes(String(a.final_action_type || a.action_type || '')))
      const approvedRewards = riderActions.filter(a => a.rider_id === rider.id && a.review_status === 'approved' && ['reward','reward_request'].includes(String(a.final_action_type || a.action_type || '')))
      const deductionsAmount = approvedDeductions.reduce((sum, a) => sum + Number(a.final_amount ?? a.requested_amount ?? 0), 0)
      const rewardsAmount = approvedRewards.reduce((sum, a) => sum + Number(a.final_amount ?? a.requested_amount ?? 0), 0)
      const incentiveBase = Number((rider as any).monthly_incentive_base ?? (rider as any).monthly_bonus_base ?? 0)
      const incentiveAfterDeductions = Math.max(0, incentiveBase - deductionsAmount) + rewardsAmount
      const deductionDetails = approvedDeductions.map(a => `${String(a.shift_date || a.incident_at || '').slice(0,10)}: ${Number(a.final_amount ?? a.requested_amount ?? 0)} ج - ${a.summary || a.general_manager_note || 'خصم'}`)
      const rewardDetails = approvedRewards.map(a => `${String(a.shift_date || a.incident_at || '').slice(0,10)}: ${Number(a.final_amount ?? a.requested_amount ?? 0)} ج - ${a.summary || a.general_manager_note || 'مكافأة'}`)
      const countedUnits = normal + (multiplier * 1.5)
      const riskScore = failed + notFound + duplicates + deleted + pendingTrips + wrongAfterReview
      return {
        rider, normal, multiplier, countedUnits, failed, wrongAfterReview, notFound, duplicates, pending, reviewUnits, reviewAmount, deleted,
        approvedTrips, pendingTrips, allTrips, riskScore, totalOrders: riderOrders.length,
        attendanceDays, attendanceHours: Math.round((attendanceMinutes / 60) * 100) / 100, permissions,
        deductionsAmount, rewardsAmount, incentiveBase, incentiveAfterDeductions, deductionDetails, rewardDetails,
      }
    }).filter(row => row.totalOrders || row.allTrips || row.deleted || row.attendanceDays || row.deductionsAmount || row.rewardsAmount)
  }

  async function loadStyledXlsx(): Promise<any> {
    const win = window as any
    if (win.XLSX?.style_version) return win.XLSX

    return await new Promise((resolve, reject) => {
      const existing = document.querySelector('script[data-dawaa-xlsx-style="1"]') as HTMLScriptElement | null
      if (existing) {
        if (win.XLSX?.style_version) return resolve(win.XLSX)
        existing.addEventListener('load', () => resolve(win.XLSX), { once: true })
        existing.addEventListener('error', () => reject(new Error('تعذر تحميل محرك Excel المصمم')), { once: true })
        return
      }

      const script = document.createElement('script')
      script.src = 'https://cdn.jsdelivr.net/npm/xlsx-js-style@1.2.0/dist/xlsx.min.js'
      script.async = true
      script.dataset.dawaaXlsxStyle = '1'
      script.onload = () => win.XLSX?.style_version ? resolve(win.XLSX) : reject(new Error('محرك Excel المصمم لم يبدأ بشكل صحيح'))
      script.onerror = () => reject(new Error('تعذر تحميل محرك Excel المصمم'))
      document.head.appendChild(script)
    })
  }

  async function exportRiderCycleApprovalXlsx() {
    if (incompleteData) { toast.error('البيانات غير مكتملة؛ حدّث الصفحة قبل التصدير'); return }
    try {
      const SX = await loadStyledXlsx().catch(error => {
        console.warn('Styled Excel unavailable, exporting a compatible workbook', error)
        toast.warning('التنسيق المتقدم غير متاح حاليًا؛ سيتم تصدير ملف Excel كامل بدون ألوان مخصصة')
        return import('xlsx')
      })
      const activeSummary = buildRiderSummaryRows()
      const summaryByRider = new Map(activeSummary.map(row => [row.rider.id, row]))

      const rows = riders
        .map(rider => {
          const existing = summaryByRider.get(rider.id)
          const normal = Number(existing?.normal || 0)
          const multiplier = Number(existing?.multiplier || 0)
          const totalOrders = Number(existing?.totalOrders || 0)
          const approvedOrders = normal + multiplier
          const approvedOrderUnits = Number(existing?.countedUnits || 0)
          const allTrips = Number(existing?.allTrips || 0)
          const approvedTrips = Number(existing?.approvedTrips || 0)
          return { rider, totalOrders, normal, multiplier, approvedOrders, approvedOrderUnits, allTrips, approvedTrips }
        })
        .sort((a, b) => {
          const branchA = String((a.rider as any).branch_name || '')
          const branchB = String((b.rider as any).branch_name || '')
          const byBranch = branchA.localeCompare(branchB, 'ar')
          return byBranch !== 0 ? byBranch : String(a.rider.name || '').localeCompare(String(b.rider.name || ''), 'ar')
        })

      if (!rows.length) {
        toast.error('لا يوجد مندوبون لتصدير تقرير الدورة')
        return
      }

      const total = rows.reduce((acc, row) => ({
        totalOrders: acc.totalOrders + row.totalOrders,
        normal: acc.normal + row.normal,
        multiplier: acc.multiplier + row.multiplier,
        approvedOrders: acc.approvedOrders + row.approvedOrders,
        approvedOrderUnits: acc.approvedOrderUnits + row.approvedOrderUnits,
        allTrips: acc.allTrips + row.allTrips,
        approvedTrips: acc.approvedTrips + row.approvedTrips,
      }), { totalOrders: 0, normal: 0, multiplier: 0, approvedOrders: 0, approvedOrderUnits: 0, allTrips: 0, approvedTrips: 0 })

      const tripApprovalRate = total.allTrips ? total.approvedTrips / total.allTrips : 0
      const title = 'صيدليات دواء — تقرير اعتماد الدليفري'
      const cycleText = 'الدورة: ' + selectedFrom + ' إلى ' + selectedTo
      const generatedText = 'تاريخ التصدير: ' + new Date().toLocaleString('ar-EG')
      const headers = ['م','اسم الدليفري','الفرع','عدد الأوردرات','أوردرات معتمدة ×1','أوردرات معتمدة ×1.5','عدد الأوردرات المعتمدة فعليًا','إجمالي وحدات الأوردرات المعتمدة','عدد المشاوير','إجمالي المشاوير المعتمدة']

      const dataRows = rows.map((row, index) => [
        index + 1, row.rider.name || '', (row.rider as any).branch_name || '', row.totalOrders,
        row.normal, row.multiplier, row.approvedOrders, row.approvedOrderUnits, row.allTrips, row.approvedTrips,
      ])

      const totalRowNumber = 11 + dataRows.length
      const noteRowNumber = totalRowNumber + 2
      const sheetData = [
        [title], [cycleText], [generatedText], [],
        ['عدد المناديب','', 'الأوردرات المعتمدة فعليًا','', 'وحدات الأوردرات بعد ×1.5','', 'المشاوير المعتمدة','', 'نسبة اعتماد المشاوير',''],
        [rows.length,'', total.approvedOrders,'', total.approvedOrderUnits,'', total.approvedTrips,'', tripApprovalRate,''],
        [], ['ملخص المناديب للدورة'], [], headers,
        ...dataRows,
        ['', 'الإجمالي العام', '', total.totalOrders, total.normal, total.multiplier, total.approvedOrders, total.approvedOrderUnits, total.allTrips, total.approvedTrips],
        [],
        ['ملاحظة: إجمالي وحدات الأوردرات المعتمدة = أوردر ×1 بوحدة واحدة + أوردر ×1.5 بوحدة ونصف. المشاوير المعتمدة تشمل القرارات المؤكدة فقط؛ تستبعد المعلقة والمكررة والمرفوضة.'],
      ]

      const ws = SX.utils.aoa_to_sheet(sheetData)
      ws['!merges'] = [
        SX.utils.decode_range('A1:J1'), SX.utils.decode_range('A2:J2'), SX.utils.decode_range('A3:J3'),
        SX.utils.decode_range('A5:B5'), SX.utils.decode_range('A6:B6'), SX.utils.decode_range('C5:D5'), SX.utils.decode_range('C6:D6'),
        SX.utils.decode_range('E5:F5'), SX.utils.decode_range('E6:F6'), SX.utils.decode_range('G5:H5'), SX.utils.decode_range('G6:H6'),
        SX.utils.decode_range('I5:J5'), SX.utils.decode_range('I6:J6'), SX.utils.decode_range('A8:J8'),
        SX.utils.decode_range('A' + noteRowNumber + ':J' + noteRowNumber),
      ]
      ws['!cols'] = [{wch:6},{wch:24},{wch:17},{wch:16},{wch:20},{wch:22},{wch:28},{wch:30},{wch:17},{wch:25}]
      ws['!rows'] = [{hpt:34},{hpt:25},{hpt:22},{hpt:8},{hpt:23},{hpt:32},{hpt:8},{hpt:25},{hpt:8},{hpt:38}]
      ws['!autofilter'] = { ref: 'A10:J' + (totalRowNumber - 1) }
      ws['!margins'] = { left:0.25, right:0.25, top:0.35, bottom:0.35, header:0.15, footer:0.15 }

      const border = {
        top: { style:'thin', color:{ rgb:'D8E4E2' } }, bottom: { style:'thin', color:{ rgb:'D8E4E2' } },
        left: { style:'thin', color:{ rgb:'D8E4E2' } }, right: { style:'thin', color:{ rgb:'D8E4E2' } },
      }
      const center = { horizontal:'center', vertical:'center', wrapText:true }
      const titleStyle = { fill:{fgColor:{rgb:'073B3A'}}, font:{bold:true,color:{rgb:'FFFFFF'},sz:20}, alignment:center }
      const cycleStyle = { fill:{fgColor:{rgb:'0F766E'}}, font:{bold:true,color:{rgb:'FFFFFF'},sz:12}, alignment:center }
      const dateStyle = { fill:{fgColor:{rgb:'CCFBF1'}}, font:{bold:true,color:{rgb:'134E4A'},sz:10}, alignment:center }
      const kpiLabel = { fill:{fgColor:{rgb:'F0FDFA'}}, font:{bold:true,color:{rgb:'115E59'},sz:10}, alignment:center, border }
      const kpiValue = { fill:{fgColor:{rgb:'FFFFFF'}}, font:{bold:true,color:{rgb:'0F766E'},sz:18}, alignment:center, border }
      const sectionStyle = { fill:{fgColor:{rgb:'E6FFFB'}}, font:{bold:true,color:{rgb:'134E4A'},sz:13}, alignment:{horizontal:'right',vertical:'center'} }
      const headerStyle = { fill:{fgColor:{rgb:'0F766E'}}, font:{bold:true,color:{rgb:'FFFFFF'},sz:10}, alignment:center, border }
      const totalStyle = { fill:{fgColor:{rgb:'064E3B'}}, font:{bold:true,color:{rgb:'FFFFFF'},sz:11}, alignment:center, border }
      const noteStyle = { fill:{fgColor:{rgb:'FFFBEB'}}, font:{bold:true,color:{rgb:'92400E'},sz:10}, alignment:{horizontal:'right',vertical:'center',wrapText:true}, border:{top:{style:'thin',color:{rgb:'F59E0B'}},bottom:{style:'thin',color:{rgb:'F59E0B'}},left:{style:'thin',color:{rgb:'F59E0B'}},right:{style:'thin',color:{rgb:'F59E0B'}}} }

      const ensure = (addr: string) => { if (!ws[addr]) ws[addr] = { t:'s', v:'' }; return ws[addr] }
      const styleRange = (ref: string, style: any) => {
        const rg = SX.utils.decode_range(ref)
        for (let r = rg.s.r; r <= rg.e.r; r += 1) for (let c = rg.s.c; c <= rg.e.c; c += 1) ensure(SX.utils.encode_cell({r,c})).s = style
      }

      styleRange('A1:J1', titleStyle); styleRange('A2:J2', cycleStyle); styleRange('A3:J3', dateStyle)
      ;['A5:B5','C5:D5','E5:F5','G5:H5','I5:J5'].forEach(ref => styleRange(ref, kpiLabel))
      ;['A6:B6','C6:D6','E6:F6','G6:H6','I6:J6'].forEach(ref => styleRange(ref, kpiValue))
      styleRange('A8:J8', sectionStyle); styleRange('A10:J10', headerStyle)
      ensure('I6').z = '0.0%'

      const maxUnits = Math.max(...rows.map(r => r.approvedOrderUnits), 1)
      const maxTrips = Math.max(...rows.map(r => r.approvedTrips), 1)
      const heat = (value: number, max: number) => {
        const ratio = max ? value / max : 0
        if (ratio >= 0.80) return '99F6E4'
        if (ratio >= 0.60) return 'CCFBF1'
        if (ratio >= 0.40) return 'D1FAE5'
        if (ratio >= 0.20) return 'ECFDF5'
        return 'FFFFFF'
      }

      rows.forEach((row, idx) => {
        const excelRow = 11 + idx
        const altFill = idx % 2 === 0 ? 'FFFFFF' : 'F8FAFC'
        for (let c = 0; c < 10; c += 1) {
          const cell = ensure(SX.utils.encode_cell({ r: excelRow - 1, c }))
          cell.s = { fill:{fgColor:{rgb:altFill}}, font:{color:{rgb:'1E293B'},sz:10}, alignment:center, border:{bottom:{style:'hair',color:{rgb:'E2E8F0'}}} }
        }
        ensure('B' + excelRow).s.alignment = { horizontal:'right', vertical:'center' }
        const branch = String((row.rider as any).branch_name || '')
        ensure('C' + excelRow).s = branch.includes('الشامي')
          ? { fill:{fgColor:{rgb:'ECFEFF'}}, font:{bold:true,color:{rgb:'155E75'}}, alignment:center, border }
          : { fill:{fgColor:{rgb:'F5F3FF'}}, font:{bold:true,color:{rgb:'5B21B6'}}, alignment:center, border }
        ensure('F' + excelRow).s = { ...ensure('F' + excelRow).s, font:{bold:true,color:{rgb:'B45309'}}, alignment:center }
        ensure('G' + excelRow).s = { ...ensure('G' + excelRow).s, font:{bold:true,color:{rgb:'047857'}}, alignment:center }
        ensure('H' + excelRow).s = { ...ensure('H' + excelRow).s, fill:{fgColor:{rgb:heat(row.approvedOrderUnits,maxUnits)}}, font:{bold:true,color:{rgb:'047857'}}, alignment:center, border }
        ensure('J' + excelRow).s = { ...ensure('J' + excelRow).s, fill:{fgColor:{rgb:heat(row.approvedTrips,maxTrips)}}, font:{bold:true,color:{rgb:'047857'}}, alignment:center, border }
        ;['D','E','F','G','I','J'].forEach(col => ensure(col + excelRow).z = '#,##0')
        ensure('H' + excelRow).z = '#,##0.0'
      })

      styleRange('A' + totalRowNumber + ':J' + totalRowNumber, totalStyle)
      ;['D','E','F','G','I','J'].forEach(col => ensure(col + totalRowNumber).z = '#,##0')
      ensure('H' + totalRowNumber).z = '#,##0.0'
      styleRange('A' + noteRowNumber + ':J' + noteRowNumber, noteStyle)

      const wb = SX.utils.book_new()
      wb.Props = { Title:title, Subject:cycleText, Author:'Dawaa Pharmacy Delivery', CreatedDate:new Date() }
      SX.utils.book_append_sheet(wb, ws, 'اعتماد الدليفري')

      // Payroll sheet uses the actual per-rider rates stored in the app. Pending,
      // failed and rejected work stays visible for review but earns no amount.
      const payrollHeaders = ['م', 'اسم الدليفري', 'الفرع', 'إجمالي الأوردرات', 'مقبول ×1', 'مقبول ×1.5', 'وحدات محتسبة', 'معلق', 'فاشل', 'مرفوض/مستبعد', 'سعر الأوردر', 'مستحق الأوردرات', 'إجمالي المشاوير', 'مشاوير معتمدة', 'مشاوير معلقة', 'سعر المشوار', 'مستحق المشاوير', 'إجمالي المستحق المؤكد', 'وحدات تحت المراجعة', 'قيمة تقديرية معلقة']
      const payrollRows = rows.map((row, index) => {
        const summary = summaryByRider.get(row.rider.id)
        const orderRate = Number(row.rider.order_rate || 0)
        const tripRate = Number(row.rider.trip_rate || 0)
        const orderAmount = orders.filter(o => o.rider_id === row.rider.id && isPayableOrder(o))
          .reduce((sum, order) => sum + riderOrderEarning(order as any, orderRate), 0)
        const tripAmount = trips.filter(t => t.rider_id === row.rider.id && tripDecisionState(t) === 'counted')
          .reduce((sum, trip) => {
            const saved = Number(trip.trip_earning)
            const fallback = Number(trip.trip_rate || tripRate) * Number(trip.trip_multiplier || 1)
            return sum + (Number.isFinite(saved) && saved > 0 ? saved : fallback)
          }, 0)
        return [index + 1, row.rider.name || '', row.rider.branch_name || '', row.totalOrders,
          row.normal, row.multiplier, row.approvedOrderUnits, summary?.pending || 0,
          summary?.failed || 0, summary?.wrongAfterReview || 0,
          orderRate, orderAmount, row.allTrips, row.approvedTrips, summary?.pendingTrips || 0,
          tripRate, tripAmount, orderAmount + tripAmount, summary?.reviewUnits || 0, summary?.reviewAmount || 0]
      })
      const payrollTotals = payrollHeaders.map((_, column) =>
        column === 1 ? 'الإجمالي' : [3, 4, 5, 6, 7, 8, 9, 11, 12, 13, 14, 16, 17, 18, 19].includes(column)
          ? payrollRows.reduce((sum, row) => sum + Number(row[column] || 0), 0) : '',
      )
      const payrollSheet = SX.utils.aoa_to_sheet([
        ['صيدليات دواء — مستحقات الدليفري للدورة'],
        [cycleText],
        ['الأسعار من ملف المندوب؛ الأوردرات ذات المراجعة المفتوحة تظهر في آخر عمودين، خارج المستحق المؤكد حتى اعتمادها.'],
        [], payrollHeaders, ...payrollRows, payrollTotals,
      ])
      payrollSheet['!merges'] = [SX.utils.decode_range('A1:T1'), SX.utils.decode_range('A2:T2'), SX.utils.decode_range('A3:T3')]
      payrollSheet['!cols'] = payrollHeaders.map((_, idx) => ({ wch: idx === 1 ? 25 : idx === 2 ? 17 : 19 }))
      payrollSheet['!autofilter'] = { ref: `A5:T${5 + payrollRows.length}` }
      const payrollEnd = 6 + payrollRows.length
      for (let column = 0; column < payrollHeaders.length; column += 1) {
        const head = SX.utils.encode_cell({ r: 4, c: column })
        if (payrollSheet[head]) payrollSheet[head].s = headerStyle
        const end = SX.utils.encode_cell({ r: payrollEnd - 1, c: column })
        if (payrollSheet[end]) payrollSheet[end].s = totalStyle
        for (let idx = 0; idx < payrollRows.length; idx += 1) {
          const addr = SX.utils.encode_cell({ r: idx + 5, c: column })
          if (payrollSheet[addr]) payrollSheet[addr].s = { alignment:center, fill:{fgColor:{rgb:idx % 2 ? 'F8FAFC' : 'FFFFFF'}}, border }
        }
      }
      ;['A1:T1','A2:T2'].forEach((ref, index) => {
        const area = SX.utils.decode_range(ref)
        for (let col = area.s.c; col <= area.e.c; col += 1) {
          const addr = SX.utils.encode_cell({r:area.s.r,c:col})
          if (!payrollSheet[addr]) payrollSheet[addr] = {t:'s',v:''}
          payrollSheet[addr].s = index ? cycleStyle : titleStyle
        }
      })
      SX.utils.book_append_sheet(wb, payrollSheet, 'مستحقات المرتبات')

      const orderAuditRows = orders.map(order => {
        const rider = riderMap.get(order.rider_id)
        const counted = isPayableOrder(order)
        const amount = counted ? riderOrderEarning(order as any, Number(rider?.order_rate || 0)) : 0
        return [order.id, rider?.name || order.rider_id, (order as any).branch_name || rider?.branch_name || '',
          normalizeOrderInvoice(order), order.delivery_date, order.registered_at, order.status,
          (order as any).final_count_status || '', order.duplicate_review_status || '',
          Number(order.order_multiplier || 1), counted ? 'نعم' : 'لا', amount,
          counted ? 'محتسب' : (order as any).count_exclusion_reason || order.review_reason || 'معلق / غير محتسب']
      })
      const tripAuditRows = trips.map(trip => {
        const rider = riderMap.get(trip.rider_id)
        const counted = tripDecisionState(trip) === 'counted'
        const saved = Number(trip.trip_earning)
        const rate = Number(trip.trip_rate || rider?.trip_rate || 0)
        const amount = counted ? (Number.isFinite(saved) && saved > 0 ? saved : rate * Number(trip.trip_multiplier || 1)) : 0
        return [trip.id, rider?.name || trip.rider_id, rider?.branch_name || '', trip.trip_date,
          trip.registered_at, trip.from_label, trip.to_label, trip.status, trip.needs_review ? 'نعم' : 'لا',
          counted ? 'نعم' : 'لا', amount, trip.rejection_reason || trip.review_reason || trip.notes || '']
      })
      const addAuditSheet = (name: string, headers: string[], entries: (string | number | null | undefined)[][]) => {
        const sheet = SX.utils.aoa_to_sheet([headers, ...entries])
        sheet['!cols'] = headers.map((header, index) => ({ wch: index === 0 ? 38 : Math.max(15, Math.min(30, header.length * 1.7)) }))
        sheet['!autofilter'] = { ref: `A1:${SX.utils.encode_col(headers.length - 1)}${entries.length + 1}` }
        headers.forEach((_, index) => {
          const addr = SX.utils.encode_cell({ r: 0, c: index })
          sheet[addr].s = headerStyle
        })
        SX.utils.book_append_sheet(wb, sheet, name)
      }
      addAuditSheet('تفاصيل الأوردرات', ['معرف الأوردر', 'الدليفري', 'الفرع', 'الفاتورة', 'تاريخ التسليم', 'وقت التسجيل', 'حالة الأوردر', 'قرار الحساب', 'قرار التكرار', 'المعامل', 'محتسب؟', 'مستحق جنيه', 'سبب عدم الاحتساب'], orderAuditRows)
      addAuditSheet('تفاصيل المشاوير', ['معرف المشوار', 'الدليفري', 'الفرع', 'تاريخ المشوار', 'وقت التسجيل', 'من', 'إلى', 'الحالة', 'مراجعة؟', 'محتسب؟', 'مستحق جنيه', 'ملاحظات'], tripAuditRows)

      const cairoDay = (value: string | null | undefined) => {
        if (!value) return ''
        const date = new Date(value)
        return Number.isNaN(date.getTime()) ? '' : new Intl.DateTimeFormat('sv-SE', {
          timeZone:'Africa/Cairo', year:'numeric', month:'2-digit', day:'2-digit',
        }).format(date)
      }
      const auditWarnings: string[][] = []
      orders.forEach(order => {
        const registeredDay = cairoDay(order.registered_at)
        if (registeredDay && (registeredDay < selectedFrom || registeredDay > selectedTo)) {
          auditWarnings.push(['اختلاف تاريخ الدورة - أوردر', order.id, `تاريخ التنفيذ ${order.delivery_date}، لكن التسجيل ${registeredDay}`])
        }
      })
      trips.forEach(trip => {
        const registeredDay = cairoDay(trip.registered_at)
        if (registeredDay && (registeredDay < selectedFrom || registeredDay > selectedTo)) {
          auditWarnings.push(['اختلاف تاريخ الدورة - مشوار', trip.id, `تاريخ المشوار ${trip.trip_date}، لكن التسجيل ${registeredDay}`])
        }
      })
      rows.forEach(row => {
        if (row.approvedOrderUnits > 0 && Number(row.rider.order_rate || 0) <= 0) auditWarnings.push(['سعر الأوردر غير محدد', row.rider.id, row.rider.name])
        if (row.approvedTrips > 0 && Number(row.rider.trip_rate || 0) <= 0) auditWarnings.push(['سعر المشوار غير محدد', row.rider.id, row.rider.name])
        const pendingValue = Number(summaryByRider.get(row.rider.id)?.reviewAmount || 0)
        if (pendingValue > 0) auditWarnings.push(['مستحقات قيد المراجعة', row.rider.id, `${row.rider.name}: ${pendingValue.toFixed(2)} جنيه تقديريًا، غير داخل المستحق المؤكد`])
      })
      addAuditSheet('تنبيهات المراجعة', ['نوع التنبيه', 'معرف السجل', 'تفاصيل'], auditWarnings.length ? auditWarnings : [['لا توجد تناقضات ظاهرة في السجلات المحملة', '', '']])

      const notes = SX.utils.aoa_to_sheet([
        ['البند','التعريف'],
        ['الدورة','26 من الشهر السابق إلى 25 من الشهر الحالي.'],
        ['أوردرات معتمدة ×1','الأوردرات الصحيحة المعتمدة بمعامل 1.'],
        ['أوردرات معتمدة ×1.5','الأوردرات المعتمدة التي تستحق معامل 1.5.'],
        ['عدد الأوردرات المعتمدة فعليًا','عدد الأوردرات المقبولة بدون تأثير الوزن.'],
        ['إجمالي وحدات الأوردرات المعتمدة','×1 + (×1.5 × 1.5)، وهو الرقم المرجعي لحساب الوحدات.'],
        ['إجمالي المشاوير المعتمدة','المشاوير المعتمدة فعليًا بعد استبعاد المعلقة والمكررة والمرفوضة.'],
      ])
      notes['!cols'] = [{wch:34},{wch:85}]
      const notesRange = SX.utils.decode_range('A1:B7')
      for (let r = notesRange.s.r; r <= notesRange.e.r; r += 1) for (let c = 0; c <= 1; c += 1) {
        const addr = SX.utils.encode_cell({r,c}); if (!notes[addr]) notes[addr] = {t:'s',v:''}
        notes[addr].s = r === 0 ? headerStyle : { fill:{fgColor:{rgb:r % 2 ? 'FFFFFF' : 'F8FAFC'}}, font:{color:{rgb:'334155'}}, alignment:{horizontal:c===0?'center':'right',vertical:'center',wrapText:true}, border }
      }
      SX.utils.book_append_sheet(wb, notes, 'تعريف الأعمدة')

      const fileName = 'تقرير_اعتماد_الدليفري_' + selectedFrom + '_' + selectedTo + '.xlsx'
      SX.writeFile(wb, fileName, { compression:true, cellStyles:true })
      if (auditWarnings.length) toast.warning(`تم تصدير التقرير مع ${auditWarnings.length} تنبيهًا للمراجعة. لا تعتمد المرتبات قبل حلها.`)
      else toast.success('تم تصدير Excel: ' + total.approvedOrderUnits + ' وحدة أوردر · ' + total.approvedTrips + ' مشوار معتمد')
    } catch (error: any) {
      console.error(error)
      toast.error(error?.message || 'تعذر تصدير ملف Excel المصمم')
    }
  }

  function printMonthlyReport() {
    if (incompleteData) { toast.error('البيانات غير مكتملة؛ حدّث الصفحة قبل التصدير'); return }
    const rowsByRider = buildRiderSummaryRows()
    const nowText = new Date().toLocaleString('ar-EG')
    const html = `
      <html dir="rtl"><head><title>تقرير الدليفري الشهري</title>
      <style>
        @page{size:A4 landscape;margin:12mm} body{font-family:Arial,Tahoma,sans-serif;padding:14px;color:#061827} h1,h2{text-align:center;margin:6px 0}
        table{width:100%;border-collapse:collapse;margin-top:14px} th,td{border:1px solid #cbd5e1;padding:6px;text-align:center;font-size:11px;vertical-align:top}
        th{background:#008E92;color:white}.note{margin-top:14px;padding:10px;border:1px solid #f59e0b;background:#fffbeb;font-weight:bold}
        .danger{color:#b91c1c;font-weight:bold}.ok{color:#047857;font-weight:bold}.muted{color:#64748b}.details{text-align:right;font-size:10px;line-height:1.6}
      </style></head><body>
      <h1>تقرير الدليفري الشهري النهائي</h1>
      <h2>الدورة: ${selectedFrom} إلى ${selectedTo} — تم التصدير: ${nowText}</h2>
      <table><thead><tr>
        <th>المندوب</th><th>الفرع</th><th>حضور أيام</th><th>ساعات حضور</th><th>أذونات</th><th>حافز البداية</th><th>خصومات</th><th>مكافآت</th><th>حافز بعد القرار</th>
        <th>أوردرات إجمالي</th><th>أوردرات ×1</th><th>أوردرات ×1.5</th><th>وحدات الأوردرات</th><th>مشاوير</th><th>فاشلة/خاطئة</th><th>مكررة/مراجعة</th><th>محذوفة</th><th>تفاصيل الخصم/المكافأة</th>
      </tr></thead>
      <tbody>${rowsByRider.map(row => `<tr>
        <td><b>${row.rider.name}</b><br/><span class="muted">${row.rider.username || ''}</span></td>
        <td>${(row.rider as any).branch_name || ''}</td>
        <td>${row.attendanceDays}</td><td>${row.attendanceHours}</td><td>${row.permissions}</td>
        <td>${row.incentiveBase}</td><td class="danger">${row.deductionsAmount}</td><td class="ok">${row.rewardsAmount}</td><td class="ok">${row.incentiveAfterDeductions}</td>
        <td>${row.totalOrders}</td><td>${row.normal}</td><td>${row.multiplier}</td><td class="ok">${row.countedUnits}</td><td>${row.allTrips}</td>
        <td class="danger">${row.failed + row.wrongAfterReview}</td><td>${row.duplicates + row.pending}</td><td>${row.deleted}</td>
        <td class="details">${[...row.deductionDetails, ...row.rewardDetails].join('<br/>') || '—'}</td>
      </tr>`).join('')}</tbody></table>
      <div class="note">ملاحظات مهمة: الدورة تبدأ يوم 26 وتنتهي بنهاية يوم 25. الأوردر الفاشل أو الخاطئ لا يحتسب. أوردر ×1.5 يحتاج موافقة مدير. الحافز المعروض = حافز البداية - الخصومات المعتمدة + المكافآت المعتمدة، ولا يمثل راتبًا نهائيًا إلا بعد اعتماد الإدارة.</div>
      </body></html>`
    const w = window.open('', '_blank')
    if (!w) { toast.error('المتصفح منع فتح نافذة التقرير'); return }
    w.document.write(html)
    w.document.close()
    w.focus()
    w.print()
  }


  const scopedOrders = useMemo(() => orders.filter(order => {
    if (isPreviousCycleResolved(order)) return false
    const rider = riderMap.get(order.rider_id)
    const branch = normalizeBranchName((order as any).branch_name || rider?.branch_name || '')
    return (selectedBranch === 'all' || branch === selectedBranch) &&
      (selectedRider === 'all' || order.rider_id === selectedRider)
  }), [orders, riderMap, selectedBranch, selectedRider])
  const { deletedTotal, previousCycleTotal, countedTotal, failedTotal, notFoundTotal, duplicateTotal, multiplierTotal, pendingTotal, riskTotal } = useMemo(() => {
  const activeOrders = scopedOrders.filter(o => orderDecisionState(o) !== 'deleted')
  const deletedTotal = scopedOrders.filter(o => orderDecisionState(o) === 'deleted').length
  const previousCycleTotal = orders.filter(o => isPreviousCycleResolved(o) &&
    (selectedBranch === 'all' || normalizeBranchName((o as any).branch_name || '') === selectedBranch) &&
    (selectedRider === 'all' || o.rider_id === selectedRider)).length
  const countedTotal = activeOrders.filter(isPayableOrder).length
  const failedTotal = activeOrders.filter(o => o.status === 'failed').length
  const notFoundTotal = activeOrders.filter(o => orderDecisionState(o) === 'excluded').length
  const duplicateTotal = activeOrders.filter(isOrderDuplicate).length
  const multiplierTotal = activeOrders.filter(o => (o.order_multiplier ?? 1) >= 1.5).length
  const pendingTotal = activeOrders.filter(o => orderDecisionState(o) === 'pending').length
  const riskTotal = scopedOrders.filter(o => ['failed','excluded','deleted'].includes(orderDecisionState(o)) || isOrderDuplicate(o)).length
  return { deletedTotal, previousCycleTotal, countedTotal, failedTotal, notFoundTotal, duplicateTotal, multiplierTotal, pendingTotal, riskTotal }
  }, [scopedOrders, orders, selectedBranch, selectedRider, isOrderDuplicate])
  const riderSummaryRows = useMemo(() => buildRiderSummaryRows().filter(row =>
    (selectedBranch === 'all' || normalizeBranchName(row.rider.branch_name || '') === selectedBranch) &&
    (selectedRider === 'all' || row.rider.id === selectedRider)
  ), [orders, trips, riders, attendanceRows, riderActions, isOrderDuplicate, selectedBranch, selectedRider])

  if (loading) return <div className="min-h-screen bg-[#F3F7F8] p-8 text-center text-lg font-bold">جاري التحميل...</div>

  function exportSummaryCsv() {
    if (incompleteData) { toast.error('البيانات غير مكتملة؛ حدّث الصفحة قبل التصدير'); return }
    downloadCsv(`delivery-summary-${selectedFrom}-${selectedTo}.csv`, riderSummaryRows.map(row => ({
      period_start: selectedFrom,
      period_end: selectedTo,
      rider_name: row.rider.name,
      username: row.rider.username,
      normal_counted_orders: row.normal,
      multiplier_1_5_orders: row.multiplier,
      counted_order_units: row.countedUnits,
      approved_trips: row.approvedTrips,
      pending_trips: row.pendingTrips,
      failed_orders: row.failed,
      not_found_in_bconnect: row.notFound,
      duplicate_or_review_orders: row.duplicates,
      deleted_orders: row.deleted,
      risk_score: row.riskScore,
      attendance_days: row.attendanceDays,
      attendance_hours: row.attendanceHours,
      permissions_count: row.permissions,
      incentive_base: row.incentiveBase,
      deductions_amount: row.deductionsAmount,
      rewards_amount: row.rewardsAmount,
      incentive_after_deductions: row.incentiveAfterDeductions,
      deduction_details: row.deductionDetails.join(' | '),
      reward_details: row.rewardDetails.join(' | '),
      total_registered_orders: row.totalOrders,
    })))
  }

  function exportOrdersCsv() {
    if (incompleteData) { toast.error('البيانات غير مكتملة؛ حدّث الصفحة قبل التصدير'); return }
    downloadCsv(`delivery-orders-audit-${selectedFrom}-${selectedTo}.csv`, filteredOrders.map(order => ({
      invoice_number: normalizeOrderInvoice(order),
      rider_name: riderMap.get(order.rider_id)?.name || (order as any).rider_name || '',
      customer_code: (order as any).customer_code_snapshot || (order as any).customer_code || '',
      customer_name: order.customer_name_snapshot || (order as any).customer_name || '',
      customer_phone: order.customer_phone_snapshot || (order as any).customer_phone || '',
      customer_address: order.customer_address_snapshot || (order as any).customer_address || '',
      invoice_amount: order.invoice_amount || (order as any).invoice_value || 0,
      order_status: order.status,
      bconnect_status: order.bconnect_match_status || '',
      final_count_status: (order as any).final_count_status || '',
      is_countable: isPayableOrder(order) ? 'yes' : 'no',
      multiplier: order.order_multiplier || 1,
      multiplier_reason: order.multiplier_reason || '',
      duplicate: order.is_duplicate_invoice ? 'yes' : 'no',
      duplicate_reason: order.duplicate_reason || '',
      preparing_doctor_name: (order as any).preparing_doctor_name || '',
      failed_reason: order.failed_reason || '',
      deletion_reason: (order as any).deletion_reason || '',
      registered_at: order.registered_at,
    })))
  }

  function exportMissingBconnectCsv() {
    downloadCsv(`bconnect-without-rider-${selectedFrom}-${selectedTo}.csv`, missingFromRiders.map(row => ({
      invoice_number: row.invoice_number,
      customer_code: row.customer_code,
      customer_name: row.customer_name,
      phone: row.phone,
      address: row.address,
      invoice_amount: row.invoice_amount,
    })))
  }

  return (
    <div className="min-h-screen bg-[#F3F7F8] pb-12" dir="rtl">
      <header className="bg-gradient-to-l from-[#061827] to-[#008E92] p-4 text-white">
        <div className="flex items-center gap-4">
          <button onClick={() => navigate('/admin')} className="rounded-full bg-white/20 p-2 hover:bg-white/30"><ArrowLeft size={24} /></button>
          <div>
            <h1 className="text-2xl font-black">مطابقة بي كونكت وحساب الدليفري</h1>
            <p className="text-sm text-white/80">{todayOnly ? 'عرض يوم ' + cairoToday() : 'الدورة المحددة: ' + selectedFrom + ' إلى ' + selectedTo} — الفاشل لا يحتسب، والتكرار يحتاج مراجعة</p>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-7xl space-y-4 p-4">
        <CycleSelector from={selectedFrom} to={selectedTo} onApply={handleCycleApply} />
        {incompleteData && <div role="alert" className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm font-bold text-amber-900">البيانات غير مكتملة؛ لا تعتمد الإجماليات أو تصدر المرتبات قبل التحديث.</div>}

        <div className="grid grid-cols-2 gap-3 md:grid-cols-6">
          <Kpi label="تسجيلات الدليفري" value={scopedOrders.length} />
          <Kpi label="محتسبة بعد المطابقة" value={countedTotal} tone="green" />
          <Kpi label="فاشلة لا تحتسب" value={failedTotal} tone="red" />
          <Kpi label="مستبعد من المستحقات" value={notFoundTotal} tone="red" />
          <Kpi label="فواتير مكررة" value={duplicateTotal} tone="amber" />
          <Kpi label="أوردرات ×1.5" value={multiplierTotal} tone="blue" />
          <Kpi label="محذوفة محفوظة" value={deletedTotal} tone="amber" />
          <Kpi label="قيد المراجعة" value={pendingTotal} tone="blue" />
          <Kpi label="مؤشر مخاطر" value={riskTotal} tone="red" />
        </div>

        <div className="rounded-3xl border border-teal-100 bg-white p-5 shadow-sm">
          <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
            <div>
              <h2 className="text-xl font-black text-[#061827]">سجل آخر مطابقة</h2>
              <p className="mt-1 text-sm font-bold text-slate-500">آخر ملف B-Connect تم رفعه ومراجعته داخل النظام.</p>
            </div>
            <span className="rounded-full bg-teal-50 px-4 py-2 text-xs font-black text-teal-700">
              {latestUploadLog?.uploaded_at ? new Date(latestUploadLog.uploaded_at).toLocaleString('ar-EG') : 'لا يوجد سجل رفع بعد'}
            </span>
          </div>
          {latestUploadLog ? (
            <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <Info label="آخر ملف" value={latestUploadLog.file_name || 'ملف مطابقة'} />
              <Info label="رقم مسلسل الملف" value={latestUploadLog.id || '—'} />
              <Info label="الفترة" value={`${latestUploadLog.period_start || '—'} إلى ${latestUploadLog.period_end || '—'}`} />
              <Info label="آخر يوم تمت مطابقته" value={latestUploadLog.last_reconciliation_day || latestUploadLog.match_date || '—'} />
              <Info label="عدد الصفوف" value={String(latestUploadLog.rows_count ?? 0)} />
              <Info label="فواتير مطابقة" value={String(latestUploadLog.matched_count ?? 0)} />
              <Info label="فواتير غير مطابقة" value={String(latestUploadLog.unmatched_count ?? 0)} />
              <Info label="من رفع الملف" value={latestUploadLog.uploaded_by || '—'} />
            </div>
          ) : (
            <div className="mt-4 rounded-2xl border border-dashed border-slate-200 bg-slate-50 p-4 text-sm font-bold text-slate-500">
              لم يتم العثور على سجل مطابقة سابق. عند رفع ملف جديد سيتم حفظ السجل تلقائيًا في reconciliation_upload_log.
            </div>
          )}
        </div>

        <div className="flex flex-wrap justify-end gap-2">
          <button onClick={exportRiderCycleApprovalXlsx} className="flex items-center gap-2 rounded-2xl bg-teal-700 px-5 py-3 font-black text-white shadow-lg ring-2 ring-teal-200 transition hover:bg-teal-800" title="تقرير Excel مصمم للدورة: أوردرات ×1 و×1.5 والمشاوير المعتمدة">
            <FileSpreadsheet size={19} /> Excel اعتماد الدورة — مصمم
          </button>
          <button onClick={printMonthlyReport} className="flex items-center gap-2 rounded-2xl bg-[#061827] px-5 py-3 font-black text-white shadow-sm hover:bg-[#0b2a42]">
            <Printer size={18} /> تصدير تقرير نهاية الدورة PDF
          </button>
          <button onClick={exportSummaryCsv} className="flex items-center gap-2 rounded-2xl bg-emerald-600 px-5 py-3 font-black text-white shadow-sm hover:bg-emerald-700">
            <Download size={18} /> CSV ملخص المندوبين
          </button>
          <button onClick={exportOrdersCsv} className="flex items-center gap-2 rounded-2xl bg-blue-600 px-5 py-3 font-black text-white shadow-sm hover:bg-blue-700">
            <Download size={18} /> CSV تفاصيل الفواتير
          </button>
          {missingFromRiders.length > 0 && (
            <button onClick={exportMissingBconnectCsv} className="flex items-center gap-2 rounded-2xl bg-amber-500 px-5 py-3 font-black text-white shadow-sm hover:bg-amber-600">
              <Download size={18} /> CSV فواتير غير مسجلة
            </button>
          )}
        </div>

        <div className="rounded-3xl bg-white p-5 shadow-sm">
          <h2 className="mb-3 text-xl font-black text-[#061827]">ملخص المندوبين للدورة الحالية</h2>
          <div className="overflow-auto">
            <table className="min-w-full text-sm">
              <thead className="bg-slate-50 text-slate-600">
                <tr>
                  <th className="p-2 text-right">المندوب</th>
                  <th className="p-2">1</th>
                  <th className="p-2">×1.5</th>
                  <th className="p-2">وحدات</th>
                  <th className="p-2">فاشل</th>
                  <th className="p-2">غير موجود</th>
                  <th className="p-2">مكرر</th>
                  <th className="p-2">مشاوير معلقة</th>
                  <th className="p-2">مخاطر</th>
                  <th className="p-2">ملف الأداء</th>
                </tr>
              </thead>
              <tbody>
                {riderSummaryRows.map(row => (
                  <tr key={row.rider.id} className="border-t">
                    <td className="p-2 font-black">{row.rider.name}</td>
                    <td className="p-2 text-center">{row.normal}</td>
                    <td className="p-2 text-center">{row.multiplier}</td>
                    <td className="p-2 text-center font-black text-emerald-700">{row.countedUnits}</td>
                    <td className="p-2 text-center text-rose-700">{row.failed}</td>
                    <td className="p-2 text-center text-rose-700">{row.notFound}</td>
                    <td className="p-2 text-center text-amber-700">{row.duplicates}</td>
                    <td className="p-2 text-center text-blue-700">{row.pendingTrips}</td>
                    <td className={`p-2 text-center font-black ${row.riskScore > 5 ? 'text-rose-700' : row.riskScore > 0 ? 'text-amber-700' : 'text-emerald-700'}`}>{row.riskScore}</td>
                    <td className="p-2 text-center">
                      <button type="button" onClick={() => navigate(`/admin/riders/${row.rider.id}/performance?from=${encodeURIComponent(selectedFrom)}&to=${encodeURIComponent(selectedTo)}`)} className="rounded-xl border border-slate-200 px-3 py-2 text-xs font-black text-slate-700 hover:bg-slate-50">
                        ملف الأداء
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <div className="dawaa-card p-6">
          <h2 className="mb-4 flex items-center gap-2 text-xl font-black"><FileSpreadsheet size={22} /> رفع ملف فواتير السيستم للدورة</h2>
          <div className="flex flex-col gap-4 sm:flex-row sm:items-center">
            <input type="file" accept=".csv,.xlsx,.xls" onChange={handleFileUpload} disabled={uploading} className="flex-1 rounded-xl border bg-white p-3" />
            <button disabled={uploading} className="dawaa-btn-primary bg-[#008E92] hover:bg-[#05777B] flex items-center justify-center gap-2">
              <Upload size={20} /> {uploading ? 'جاري المطابقة...' : 'رفع ومطابقة'}
            </button>
          </div>
          <p className="mt-3 text-sm font-bold text-slate-500">بعد الرفع سيحدد النظام: الفواتير الصحيحة، الفاشلة، غير الموجودة في ملف السيستم، المكررة، وأوردرات ×1.5 للمراجعة.</p>
        </div>

        {report && (
          <div className="rounded-3xl border border-teal-200 bg-teal-50 p-5">
            <h3 className="mb-3 text-lg font-black text-teal-800">نتيجة آخر مطابقة</h3>
            <div className="grid grid-cols-2 gap-2 md:grid-cols-5">
              <Kpi label="فواتير السيستم المتاحة للمطابقة" value={report.bconnectInvoices} />
              <Kpi label="المظبوط المحتسب" value={report.counted} tone="green" />
              <Kpi label="بانتظار استكمال ملفات السيستم" value={report.notFound} tone="amber" />
              <Kpi label="فاشل مستبعد" value={report.failedExcluded} tone="red" />
              <Kpi label="فواتير لم يسجلها دليفري" value={report.bconnectWithoutRider} tone="amber" />
            </div>
          </div>
        )}

        <section className="rounded-3xl border border-slate-200 bg-white p-5 shadow-sm">
          <div className="mb-4 flex flex-col gap-2 md:flex-row md:items-end md:justify-between">
            <div>
              <h2 className="text-xl font-black text-[#061827]">مركز قرار الدورة</h2>
              <p className="mt-1 text-sm font-bold text-slate-500">ابدأ بالحالات التي تحتاج قرارًا إداريًا، ثم راجع المستبعدات للتأكد قبل قفل الدورة.</p>
            </div>
            <span className="rounded-full bg-slate-100 px-4 py-2 text-xs font-black text-slate-600">الأولوية: المعلق ← غير الموجود ← الفاشل ← المستبعد</span>
          </div>
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <button type="button" onClick={() => openDuplicateQueue('pending')} className="rounded-2xl border border-amber-200 bg-amber-50 p-4 text-right transition hover:-translate-y-0.5 hover:shadow-md">
              <p className="text-3xl font-black text-amber-700">{duplicatePendingTotal}</p>
              <p className="mt-1 font-black text-amber-900">مكرر يحتاج قرار الآن</p>
              <p className="mt-1 text-xs font-bold text-amber-700">يظهر أولًا داخل فلتر المكرر مع مقارنة التسجيلات.</p>
            </button>
            <button type="button" onClick={() => applyMainFilter('not_found')} className="rounded-2xl border border-rose-200 bg-rose-50 p-4 text-right transition hover:-translate-y-0.5 hover:shadow-md">
              <p className="text-3xl font-black text-rose-700">{notFoundTotal}</p>
              <p className="mt-1 font-black text-rose-900">استبعاد مؤكد بواسطة الإدارة</p>
              <p className="mt-1 text-xs font-bold text-rose-700">راجع الرقم/التاريخ أو اعتمد يدويًا لو عندك إثبات.</p>
            </button>
            <button type="button" onClick={() => applyMainFilter('failed')} className="rounded-2xl border border-slate-200 bg-slate-50 p-4 text-right transition hover:-translate-y-0.5 hover:shadow-md">
              <p className="text-3xl font-black text-slate-700">{failedTotal}</p>
              <p className="mt-1 font-black text-slate-900">فاشل ومستبعد</p>
              <p className="mt-1 text-xs font-bold text-slate-600">راجع فقط الحالات التي تشير الملاحظة فيها إلى أن مندوبًا آخر نفذها.</p>
            </button>
            <button type="button" onClick={() => openDuplicateQueue('excluded')} className="rounded-2xl border border-blue-200 bg-blue-50 p-4 text-right transition hover:-translate-y-0.5 hover:shadow-md">
              <p className="text-3xl font-black text-blue-700">{duplicateExcludedTotal}</p>
              <p className="mt-1 font-black text-blue-900">مكرر مستبعد بالفعل</p>
              <p className="mt-1 text-xs font-bold text-blue-700">للمراجعة النهائية فقط قبل قفل الدورة.</p>
            </button>
          </div>
        </section>

        {hasDrillFilters && (
          <div className="rounded-3xl border border-emerald-100 bg-emerald-50 p-4">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-black text-emerald-800">فلاتر نشطة:</span>
              {Object.entries(activeDrillFilters).map(([key, value]) => (
                <span key={key} className="rounded-full bg-white px-3 py-1 text-xs font-black text-emerald-700 shadow-sm">{key}: {value}</span>
              ))}
              <button type="button" onClick={clearAllFilters} className="cursor-pointer rounded-full bg-[#008E92] px-4 py-2 text-xs font-black text-white transition hover:-translate-y-0.5 hover:shadow-lg">
                مسح الفلاتر
              </button>
            </div>
          </div>
        )}

        <div className="rounded-3xl border border-slate-200 bg-white p-4 shadow-sm">
          <div className="grid gap-3 md:grid-cols-2">
            <label className="space-y-2">
              <span className="block text-sm font-black text-slate-700">فلتر الفرع</span>
              <select value={selectedBranch} onChange={event => applyScopeFilter('branch', event.target.value)} className="dawaa-input w-full bg-white">
                <option value="all">كل الفروع</option>
                {branchOptions.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
              </select>
            </label>
            <label className="space-y-2">
              <span className="block text-sm font-black text-slate-700">فلتر الدليفري</span>
              <select value={selectedRider} onChange={event => applyScopeFilter('rider_id', event.target.value)} className="dawaa-input w-full bg-white">
                <option value="all">كل مناديب الدليفري</option>
                {riderOptions.map(rider => <option key={rider.id} value={rider.id}>{rider.name}{rider.branch_name ? ` — ${rider.branch_name}` : ''}</option>)}
              </select>
            </label>
          </div>
          {(selectedBranch !== 'all' || selectedRider !== 'all') && (
            <div className="mt-3 flex items-center justify-between gap-3 rounded-2xl bg-teal-50 px-4 py-3">
              <span className="text-sm font-black text-teal-800">النتائج الحالية: {scopedOrders.length} أوردر</span>
              <button type="button" onClick={() => { const next = new URLSearchParams(searchParams); next.delete('branch'); next.delete('rider_id'); setSearchParams(next, { replace: true }) }} className="rounded-xl bg-white px-3 py-2 text-xs font-black text-teal-700 shadow-sm">عرض الكل</button>
            </div>
          )}
        </div>

        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex flex-wrap gap-2">
            <FilterButton active={filter === 'all'} onClick={() => applyMainFilter('all')}>الكل ({scopedOrders.length})</FilterButton>
            <FilterButton active={filter === 'counted'} onClick={() => applyMainFilter('counted')}>محتسبة ({countedTotal})</FilterButton>
            <FilterButton active={filter === 'pending'} onClick={() => applyMainFilter('pending')}>تحتاج قرار ({pendingTotal})</FilterButton>
            <FilterButton active={filter === 'failed'} onClick={() => applyMainFilter('failed')}>فاشلة ({failedTotal})</FilterButton>
            <FilterButton active={filter === 'not_found'} onClick={() => applyMainFilter('not_found')}>مستبعدة ({notFoundTotal})</FilterButton>
            <FilterButton active={filter === 'duplicate'} onClick={() => openDuplicateQueue('all')}>مكررة — الكل ({duplicateTotal})</FilterButton>
            <FilterButton active={filter === 'multiplier'} onClick={() => applyMainFilter('multiplier')}>×1.5 ({multiplierTotal})</FilterButton>
            <FilterButton active={filter === 'deleted'} onClick={() => applyMainFilter('deleted')}>محذوفة ({deletedTotal})</FilterButton>
            <FilterButton active={filter === 'previous_cycle'} onClick={() => applyMainFilter('previous_cycle')}>محسومة بالدورة السابقة ({previousCycleTotal})</FilterButton>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <label className="flex cursor-pointer items-center gap-2 rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm font-bold">
              <input type="checkbox" checked={selectableIds.length > 0 && selectedEligibleIds.length === selectableIds.length} onChange={event => setSelectedOrderIds(event.target.checked ? selectableIds : [])} disabled={bulkApproving || selectableIds.length === 0} />
              {reviewedApprovalMode ? `تحديد كل نتائج البحث المؤهلة (${selectableIds.length})` : `تحديد كل النتائج المؤهلة (${selectableIds.length})`}
            </label>
            <button type="button" disabled={bulkApproving} aria-pressed={reviewedApprovalMode}
              onClick={() => { setSelectedOrderIds([]); setReviewedApprovalMode(value => !value) }}
              className="rounded-xl border border-teal-300 bg-white px-4 py-2 text-sm font-black text-teal-800">
              {reviewedApprovalMode ? 'العودة للمطابق تلقائيًا' : 'اختيار فواتير راجعتها يدويًا'}
            </button>
            <button type="button" onClick={() => void approveSelectedOrders()} disabled={!selectedEligibleIds.length || bulkApproving} className="flex items-center gap-2 rounded-xl bg-emerald-700 px-4 py-2 text-sm font-black text-white disabled:cursor-not-allowed disabled:opacity-50">
              <CheckCircle2 size={17} /> {bulkApproving ? 'جارٍ اعتماد القرارات...' : `اعتماد المحدد (${selectedEligibleIds.length})`}
            </button>
            <button
              type="button"
              onClick={exportFilteredOrdersXlsx}
              disabled={filteredOrders.length === 0}
              className="flex items-center gap-2 rounded-2xl bg-emerald-600 px-4 py-3 text-sm font-black text-white shadow-sm transition hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-50"
              title="تصدير كل الأوردرات بعد تطبيق الفلتر والبحث، وليس الصفحة فقط"
            >
              <FileSpreadsheet size={18} /> تصدير كل النتائج Excel ({filteredOrders.length})
            </button>
            <div className="relative">
              <Search className="absolute right-3 top-3 text-slate-400" size={20} />
              <input value={searchTerm} onChange={e => { setSearchTerm(e.target.value); setRequestedPage(0) }} placeholder="بحث برقم الفاتورة أو العميل أو الدليفري" className="dawaa-input pr-10" />
            </div>
          </div>
        </div>

        {displayedOrders.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border bg-white px-4 py-3 text-sm font-bold">
            <span>عرض {pagination.start + 1}–{pagination.end} من {displayedOrders.length.toLocaleString('ar-EG')} نتيجة</span>
            <div className="flex items-center gap-2">
              <button type="button" disabled={pagination.page === 0} onClick={() => setRequestedPage(pagination.page - 1)} className="rounded-lg border px-3 py-2 disabled:opacity-40">السابق</button>
              <span>صفحة {pagination.page + 1} من {pagination.pages}</span>
              <button type="button" disabled={pagination.page + 1 >= pagination.pages} onClick={() => setRequestedPage(pagination.page + 1)} className="rounded-lg border px-3 py-2 disabled:opacity-40">التالي</button>
            </div>
          </div>
        )}
        {displayedOrders.length === 0 ? (
          <div className="rounded-3xl border border-dashed p-8 text-center font-bold text-slate-500">مفيش نتائج</div>
        ) : (
          <div className="space-y-3">
            {visibleOrders.map(order => {
              const rider = riderMap.get(order.rider_id)
              const inv = normalizeOrderInvoice(order)
              const decisionState = orderDecisionState(order)
              const isCounted = decisionState === 'counted'
              return (
                <div key={order.id} className="rounded-2xl bg-white p-4 shadow-sm">
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                    <div className="flex-1">
                      <div className="mb-2 flex flex-wrap items-center gap-2">
                        {isBulkApprovalEligible(order) && <label className="flex items-center gap-1 text-xs font-bold text-emerald-700"><input type="checkbox" checked={selectedEligibleIdSet.has(order.id)} disabled={bulkApproving} onChange={event => setSelectedOrderIds(previous => event.target.checked ? [...new Set([...previous, order.id])] : previous.filter(id => id !== order.id))} /> تحديد</label>}
                        <span className="text-lg font-black">فاتورة {inv}</span>
                        <StatusPill state={decisionState} />
                        {(order.order_multiplier ?? 1) >= 1.5 && <span className="rounded-full bg-blue-100 px-2 py-1 text-xs font-black text-blue-700">{isCounted ? '×1.5 معتمد' : '×1.5 مراجعة'}</span>}
                        {isOrderDuplicate(order) && <span className="rounded-full bg-amber-100 px-2 py-1 text-xs font-black text-amber-700">مكرر</span>}
                        {(order as any).deleted_at && <span className="rounded-full bg-slate-200 px-2 py-1 text-xs font-black text-slate-700">محذوف محفوظ</span>}
                        {String(order.bconnect_match_status || '') === 'invoice_found_non_delivery_type' && <span className="rounded-full bg-violet-100 px-3 py-1 text-xs font-black text-violet-700">رقم موجود — نوع الفاتورة يحتاج مراجعة</span>}
                      </div>
                      <div className="grid grid-cols-2 gap-2 text-sm md:grid-cols-4">
                        <Info label="الدليفري" value={rider?.name || (order as any).rider_name || 'غير محدد'} />
                        <Info label="العميل" value={order.customer_name_snapshot || (order as any).customer_name || 'غير محدد'} />
                        <Info label="كود العميل" value={(order as any).customer_code_snapshot || (order as any).customer_code || '—'} />
                        <Info label="التليفون" value={order.customer_phone_snapshot || (order as any).customer_phone || '—'} />
                        <Info label="قيمة الفاتورة" value={formatMoney((order as any).matched_amount || order.invoice_amount || (order as any).invoice_value || 0)} />
                         <Info label="مستحق المندوب المؤكد" value={formatMoney(riderOrderEarning(order, Number(rider?.order_rate || 0)))} />
                         <Info label="حالة التنفيذ" value={friendlyReason(order.status)} />
                         <Info label="وقت التسليم (القاهرة)" value={order.delivered_at ? formatCairoDateTime(order.delivered_at) : 'لم يتم التسليم'} />
                        <Info label="تاريخ ووقت التسجيل (القاهرة)" value={formatCairoDateTime((order as any).registered_at || (order as any).created_at)} />
                        {!isOrderDuplicate(order) && (
                          <>
                            <Info label="حالة المطابقة" value={friendlyReason(order.bconnect_match_status || 'pending')} />
                            <Info label="سبب القرار" value={(order as any).count_exclusion_reason ? friendlyReason((order as any).count_exclusion_reason) : orderDecisionReason(order)} />
                            <Info label="دكتور التحضير" value={(order as any).preparing_doctor_name || '—'} />
                          </>
                        )}
                      </div>
                      {isOrderDuplicate(order) && (
                        <div className="mt-3">
                          <DuplicateDecisionPanel order={order} siblings={duplicateGroups.get(orderDuplicateKey(order)) || [order]} riderMap={riderMap} />
                          {order.id === (duplicateGroups.get(orderDuplicateKey(order)) || [order])[0]?.id && <InlineDuplicateDecision
                            siblings={duplicateGroups.get(orderDuplicateKey(order)) || [order]}
                            onRefresh={async ids => {
                              const { data, error } = await supabase.from('delivery_orders').select('*').in('id', ids)
                              if (error || !data || data.length !== ids.length) throw error || new Error('تعذر تأكيد حالة التسجيلين')
                              decisionRevisionRef.current += 1
                              const byId = new Map(data.map(item => [item.id, item as DeliveryOrder]))
                              setOrders(current => current.map(item => byId.get(item.id) || item))
                            }}
                          />}
                        </div>
                      )}
                      {(order as any).reconciliation_notes && <p className="mt-2 rounded-lg bg-slate-50 p-2 text-sm font-bold text-slate-600">{(order as any).reconciliation_notes}</p>}
                      {(order as any).deletion_reason && <p className="mt-2 rounded-lg bg-slate-100 p-2 text-sm font-bold text-slate-700">سبب الحذف: {(order as any).deletion_reason}</p>}
                      {(order as any).reassignment_reason && <p className="mt-2 rounded-lg bg-blue-50 p-2 text-sm font-bold text-blue-700">سبب التحويل: {(order as any).reassignment_reason}</p>}
                    </div>
                    <div className="flex flex-wrap gap-2 sm:flex-col">
                      {decisionState !== 'deleted' ? (
                        <>
                          <button onClick={() => void openOrderDetails(order)} disabled={detailsLoading} className="flex items-center gap-2 rounded-xl bg-slate-900 px-4 py-2 font-black text-white hover:bg-slate-800"><Eye size={18} /> عرض التفاصيل</button>
                          <button onClick={() => openEditOrder(order)} className="flex items-center gap-2 rounded-xl bg-amber-100 px-4 py-2 font-black text-amber-800 hover:bg-amber-200"><Pencil size={18} /> تعديل البيانات</button>
                          {!isCounted && order.status === 'delivered' && !isPreviousCycleResolved(order) && <button onClick={() => handleManualMatch(order.id)} disabled={bulkApproving || uploading} className="flex items-center gap-2 rounded-xl bg-emerald-500 px-4 py-2 font-black text-white hover:bg-emerald-600 disabled:opacity-40"><CheckCircle2 size={18} /> {decisionState === 'excluded' ? 'إعادة اعتماد بعد مراجعة' : 'اعتماد يدوي'}</button>}
                          {decisionState !== 'excluded' && decisionState !== 'failed' && !isPreviousCycleResolved(order) && <button onClick={() => handleMarkNotFound(order.id)} disabled={bulkApproving || uploading} className="flex items-center gap-2 rounded-xl bg-rose-100 px-4 py-2 font-black text-rose-700 hover:bg-rose-200 disabled:opacity-40"><XCircle size={18} /> استبعاد</button>}
                          <button onClick={() => handleReassign(order)} className="flex items-center gap-2 rounded-xl bg-blue-100 px-4 py-2 font-black text-blue-700 hover:bg-blue-200">🔁 تحويل لمندوب</button>
                          <button onClick={() => handleSoftDelete(order)} className="flex items-center gap-2 rounded-xl bg-slate-100 px-4 py-2 font-black text-slate-700 hover:bg-slate-200"><Trash2 size={18} /> حذف مع حفظ البيان</button>
                        </>
                      ) : (
                        <>
                          <button onClick={() => void openOrderDetails(order)} disabled={detailsLoading} className="flex items-center gap-2 rounded-xl bg-slate-900 px-4 py-2 font-black text-white hover:bg-slate-800"><Eye size={18} /> عرض التفاصيل</button>
                          <button onClick={() => handleRestore(order)} className="flex items-center gap-2 rounded-xl bg-emerald-100 px-4 py-2 font-black text-emerald-700 hover:bg-emerald-200"><RotateCcw size={18} /> استعادة</button>
                        </>
                      )}
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
        )}

        {pagination.pages > 1 && <div className="flex items-center justify-center gap-3 rounded-2xl bg-white p-3 font-bold">
          <button type="button" disabled={pagination.page === 0} onClick={() => setRequestedPage(pagination.page - 1)} className="rounded-lg border px-3 py-2 disabled:opacity-40">السابق</button>
          <span>صفحة {pagination.page + 1} من {pagination.pages}</span>
          <button type="button" disabled={pagination.page + 1 >= pagination.pages} onClick={() => setRequestedPage(pagination.page + 1)} className="rounded-lg border px-3 py-2 disabled:opacity-40">التالي</button>
        </div>}

        {missingFromRiders.length > 0 && (
          <div className="rounded-3xl bg-white p-5 shadow-sm">
            <h3 className="mb-3 flex items-center gap-2 text-lg font-black text-amber-700"><AlertTriangle size={20} /> فواتير موجودة في بي كونكت ولم يسجلها أي دليفري</h3>
            <div className="max-h-72 overflow-auto text-sm">
              {missingFromRiders.map(row => <div key={row.invoice_number} className="grid grid-cols-4 gap-2 border-b py-2"><span>{row.invoice_number}</span><span>{row.customer_code}</span><span>{row.customer_name}</span><span>{row.phone}</span></div>)}
            </div>
          </div>
        )}

        {detailsOrder && (
          <OrderDetailsModal
            order={detailsOrder}
            riderName={riderMap.get(detailsOrder.rider_id)?.name || (detailsOrder as any).rider_name || '—'}
            invoiceNumber={normalizeOrderInvoice(detailsOrder)}
            onClose={() => setDetailsOrder(null)}
            onEdit={() => {
              openEditOrder(detailsOrder)
              setDetailsOrder(null)
            }}
            onApprove={() => {
              void handleManualMatch(detailsOrder.id)
              setDetailsOrder(null)
            }}
            onReject={() => {
              void handleMarkNotFound(detailsOrder.id).then(confirmed => {
                if (confirmed) setDetailsOrder(null)
              })
            }}
          />
        )}

        {editingOrder && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4">
            <div className="w-full max-w-3xl rounded-3xl bg-white p-5 shadow-2xl" dir="rtl">
              <div className="mb-4 flex items-start justify-between gap-3">
                <div>
                  <h3 className="text-xl font-black text-slate-900">تعديل بيانات الأوردر</h3>
                  <p className="mt-1 text-sm font-bold text-slate-500">استخدمها لو الدليفري كتب كود العميل مكان رقم الفاتورة أو أخطأ في بيانات العميل.</p>
                </div>
                <button onClick={() => setEditingOrder(null)} className="rounded-full bg-slate-100 px-3 py-2 font-black text-slate-600 hover:bg-slate-200">إغلاق</button>
              </div>

              <div className="grid gap-3 md:grid-cols-2">
                <EditField label="رقم الفاتورة الصحيح" value={editForm.invoice_number} onChange={value => setEditForm(prev => ({ ...prev, invoice_number: value }))} autoFocus />
                <EditField label="قيمة الفاتورة" value={editForm.invoice_amount} onChange={value => setEditForm(prev => ({ ...prev, invoice_amount: value }))} />
                <EditField label="كود العميل" value={editForm.customer_code} onChange={value => setEditForm(prev => ({ ...prev, customer_code: value }))} />
                <EditField label="اسم العميل" value={editForm.customer_name} onChange={value => setEditForm(prev => ({ ...prev, customer_name: value }))} />
                <EditField label="تليفون العميل" value={editForm.customer_phone} onChange={value => setEditForm(prev => ({ ...prev, customer_phone: value }))} />
                <EditField label="ملاحظات الأوردر" value={editForm.notes} onChange={value => setEditForm(prev => ({ ...prev, notes: value }))} />
              </div>

              <div className="mt-3">
                <label className="mb-1 block text-sm font-black text-slate-700">سبب التعديل — إجباري</label>
                <textarea
                  value={editForm.edit_reason}
                  onChange={e => setEditForm(prev => ({ ...prev, edit_reason: e.target.value }))}
                  placeholder="مثال: الدليفري كتب كود العميل مكان رقم الفاتورة، وتم التصحيح بعد مراجعة الريسيت"
                  className="dawaa-input min-h-[92px] w-full"
                />
              </div>

              <div className="mt-4 rounded-2xl border border-amber-200 bg-amber-50 p-3 text-sm font-bold text-amber-800">
                بعد الحفظ سيتم إرجاع الأوردر إلى حالة "قيد المطابقة"، وبعدها ارفع ملف السيستم مرة أخرى أو اعتمده يدويًا إذا تأكدت من صحته.
              </div>

              <div className="mt-5 flex flex-col gap-2 sm:flex-row">
                <button onClick={handleSaveOrderEdit} className="flex flex-1 items-center justify-center gap-2 rounded-2xl bg-emerald-600 px-4 py-3 font-black text-white hover:bg-emerald-700">
                  <CheckCircle2 size={18} /> حفظ التعديل وإعادة المطابقة
                </button>
                <button onClick={() => setEditingOrder(null)} className="rounded-2xl bg-slate-100 px-4 py-3 font-black text-slate-700 hover:bg-slate-200">إلغاء</button>
              </div>
            </div>
          </div>
        )}
      </main>
    </div>
  )
}

function Kpi({ label, value, tone = 'default' }: { label: string; value: number | string; tone?: 'default' | 'green' | 'red' | 'amber' | 'blue' }) {
  const cls = tone === 'green' ? 'text-emerald-700 bg-emerald-50' : tone === 'red' ? 'text-rose-700 bg-rose-50' : tone === 'amber' ? 'text-amber-700 bg-amber-50' : tone === 'blue' ? 'text-blue-700 bg-blue-50' : 'text-slate-800 bg-white'
  return <div className={`rounded-2xl p-4 text-center shadow-sm ${cls}`}><p className="text-2xl font-black">{value}</p><p className="text-xs font-bold">{label}</p></div>
}

function EditField({ label, value, onChange, autoFocus = false }: { label: string; value: string; onChange: (value: string) => void; autoFocus?: boolean }) {
  return (
    <label className="block">
      <span className="mb-1 block text-sm font-black text-slate-700">{label}</span>
      <input
        value={value}
        onChange={e => onChange(e.target.value)}
        autoFocus={autoFocus}
        className="dawaa-input w-full"
      />
    </label>
  )
}

function FilterButton({ active, onClick, children }: { active: boolean; onClick: () => void; children: ReactNode }) {
  return <button onClick={onClick} className={`rounded-full px-4 py-2 text-sm font-black ${active ? 'bg-[#008E92] text-white' : 'bg-white text-slate-700'}`}>{children}</button>
}

function Info({ label, value }: { label: string; value: string }) {
  return <div><p className="text-slate-500">{label}</p><p className="font-bold">{value}</p></div>
}

function friendlyReason(value: unknown) {
  const raw = String(value || '').trim()
  const map: Record<string, string> = {
    pending: 'بانتظار المطابقة',
    matched: 'مطابقة صحيحة',
    cross_branch_matched: 'مطابقة مع فرع آخر',
    manually_approved: 'معتمد يدويًا',
    matched_customer_name_mismatch: 'اختلاف اسم العميل يحتاج مراجعة',
    registered: 'مسجل ولم يتم التسليم',
    delivered: 'تم التسليم',
    failed: 'فشل التسليم',
    returned: 'مرتجع',
    second_visit: 'زيارة ثانية للعميل',
    preparation_error: 'خطأ تجهيز / إعادة توصيل',
    return: 'مرتجع / إعادة حركة',
    invoice_correction: 'تصحيح رقم فاتورة',
    duplicate_extra_unapproved: 'تسجيل إضافي لنفس الفاتورة بدون اعتماد',
    other: 'سبب آخر',
    failed_order: 'الأوردر فاشل',
    invoice_not_found_in_bconnect: 'رقم الفاتورة غير موجود في ملف المبيعات',
    duplicate_requires_admin_approval: 'تكرار يحتاج قرار إداري',
    marked_not_found_by_admin: 'مستبعد يدويًا بواسطة الإدارة',
  }
  return map[raw] || raw || 'غير مسجل'
}

function DuplicateDecisionPanel({
  order,
  siblings,
  riderMap,
}: {
  order: DeliveryOrder
  siblings: DeliveryOrder[]
  riderMap: Map<string, Rider>
}) {
  const currentId = order.id
  const others = siblings.filter(item => item.id !== currentId)
  const countedOther = others.find(isPayableOrder)
  const failedOther = others.find(item => item.status === 'failed' || String((item as any).final_count_status || '') === 'excluded_failed')
  const currentDelivered = order.status === 'delivered'
  const currentPending = String((order as any).final_count_status || '') === 'pending_duplicate_review'

  let decisionTitle = 'راجع التسجيلات قبل القرار'
  let decisionText = 'نفس رقم الفاتورة مسجل أكثر من مرة. قارن التنفيذ الفعلي والمندوب والوقت والسبب.'
  let decisionClass = 'border-amber-200 bg-amber-50 text-amber-900'
  if (currentPending && failedOther && currentDelivered && !countedOther) {
    decisionTitle = 'مرشح قوي للاعتماد'
    decisionText = 'يوجد تسجيل آخر لنفس الفاتورة فاشل وغير محتسب، بينما هذا التسجيل منفذ. راجع المندوب والوقت ثم اعتمد إذا كانت إعادة التوصيل صحيحة.'
    decisionClass = 'border-emerald-200 bg-emerald-50 text-emerald-900'
  } else if (countedOther) {
    decisionTitle = 'مرشح للاستبعاد'
    decisionText = 'يوجد تسجيل آخر لنفس رقم الفاتورة محتسب بالفعل. لا تعتمد هذا التسجيل إلا لو ثبت أنها زيارة/توصيلة مستقلة فعلًا.'
    decisionClass = 'border-rose-200 bg-rose-50 text-rose-900'
  }

  return (
    <div className="mt-3 rounded-2xl border border-amber-200 bg-white p-3 shadow-sm">
      <div className={`mb-3 rounded-xl border p-3 ${decisionClass}`}>
        <p className="font-black">{decisionTitle}</p>
        <p className="mt-1 text-xs font-bold leading-6">{decisionText}</p>
      </div>
      <div className="mb-2 flex items-center justify-between gap-2">
        <p className="text-sm font-black text-slate-800">مقارنة تسجيلات نفس الفاتورة ({siblings.length})</p>
        <span className="text-xs font-bold text-slate-500">التسجيل الحالي مميز بإطار أغمق</span>
      </div>
      <div className="grid gap-2 lg:grid-cols-2">
        {siblings.map(item => {
          const isCurrent = item.id === currentId
          const rider = riderMap.get(item.rider_id)
          const counted = isPayableOrder(item)
          const finalStatus = String((item as any).final_count_status || '')
          const registeredAt = (item as any).registered_at || (item as any).created_at
          const duplicateNote = String((item as any).duplicate_note || '').trim()
          return (
            <div key={item.id} className={`rounded-xl border p-3 text-sm ${isCurrent ? 'border-slate-700 bg-slate-50' : 'border-slate-200 bg-white'}`}>
              <div className="mb-2 flex flex-wrap items-center gap-2">
                <span className="font-black text-slate-900">{isCurrent ? 'هذا التسجيل' : 'التسجيل الآخر'}</span>
                <span className={`rounded-full px-2 py-1 font-black ${counted ? 'bg-emerald-100 text-emerald-700' : item.status === 'failed' ? 'bg-rose-100 text-rose-700' : 'bg-amber-100 text-amber-700'}`}>
                  {counted ? 'محتسب' : item.status === 'failed' ? 'فاشل' : 'غير محتسب'}
                </span>
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <Info label="المندوب" value={rider?.name || (item as any).rider_name || 'غير محدد'} />
                <Info label="تاريخ ووقت التسجيل (القاهرة)" value={formatCairoDateTime(registeredAt)} />
              </div>
              <div className="mt-3 rounded-lg border border-amber-200 bg-amber-50 p-3">
                <p className="text-xs font-black text-amber-800">سبب التكرار</p>
                <p className="mt-1 font-black text-slate-950">{duplicateReasonLabel((item as any).duplicate_reason)}</p>
                <p className="mt-2 text-xs font-black text-amber-800">ملاحظة المندوب</p>
                <p className="mt-1 whitespace-pre-wrap break-words font-bold text-slate-800">{duplicateNote || 'لا توجد ملاحظة إضافية'}</p>
              </div>
              <details className="mt-3 text-xs text-slate-600">
                <summary className="cursor-pointer font-bold text-teal-800">تفاصيل إضافية عند الحاجة</summary>
                <div className="mt-2 grid grid-cols-2 gap-2 rounded-lg bg-slate-100 p-3">
                  <Info label="حالة التنفيذ" value={item.status || '—'} />
                  <Info label="النتيجة المالية" value={finalStatus || '—'} />
                  <Info label="وقت التسليم" value={formatCairoDateTime((item as any).delivered_at)} />
                  <Info label="سبب الفشل" value={friendlyReason((item as any).failed_reason)} />
                </div>
              </details>
            </div>
          )
        })}
      </div>
    </div>
  )
}

type InlinePairChoice = 'first' | 'second' | 'both' | 'none'
const INLINE_DUAL_VISIT_ENABLED = import.meta.env.VITE_DELIVERY_DUAL_DUPLICATE_APPROVAL_V1_ENABLED === 'true'
const DUPLICATE_REASON_OPTIONS = [
  { value: 'second_visit', label: 'زيارة ثانية بطلب العميل' },
  { value: 'preparation_error', label: 'استكمال صنف ناقص أو خطأ تجهيز' },
  { value: 'return', label: 'زيارة منفصلة لمرتجع' },
  { value: 'other', label: 'سبب آخر موضح بالملاحظة' },
]
const DUPLICATE_REJECTION_OPTIONS = [
  'تسجيل مكرر لنفس الزيارة',
  'لم تتم زيارة ثانية فعلية',
  'الزيارة غير مثبتة',
  'بيانات الفاتورة غير صحيحة',
]

// Reuse the same atomic pair gateway as the dedicated duplicate page. An
// invoice is never marked payable here by toggling is_countable directly.
function InlineDuplicateDecision({
  siblings,
  onRefresh,
}: {
  siblings: DeliveryOrder[]
  onRefresh: (ids: string[]) => Promise<void>
}) {
  const ordered = [...siblings].sort((a, b) => {
    const at = new Date((a as any).registered_at || (a as any).created_at || 0).getTime()
    const bt = new Date((b as any).registered_at || (b as any).created_at || 0).getTime()
    return at - bt || a.id.localeCompare(b.id)
  })
  const [choice, setChoice] = useState<InlinePairChoice | ''>('')
  const [reason, setReason] = useState('second_visit')
  const [visitNote, setVisitNote] = useState('')
  const [rejectReason, setRejectReason] = useState(DUPLICATE_REJECTION_OPTIONS[0])
  const [managerNote, setManagerNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [uncertain, setUncertain] = useState(false)
  const savingRef = useRef(false)
  // The reconciliation queue also contains legacy pairs where neither record
  // has yet been flagged as a duplicate. Allow those to enter this workflow;
  // the second registration's evidence is captured before the atomic review.
  const pending = ordered.length === 2 && ordered.every(order =>
    ['pending', 'not_required'].includes(String(order.duplicate_review_status || 'not_required')),
  )
  const [first, second] = ordered
  if (!pending || !first || !second) return null

  const needsVisitEvidence = Boolean(
    !second.is_duplicate_invoice ||
    !String(second.duplicate_reason || '').trim() ||
    String(second.duplicate_review_status || 'not_required') !== 'pending' ||
    String(second.duplicate_note || '').trim().length < 5,
  )

  async function confirmCommitted(ids: string[], selected: InlinePairChoice): Promise<boolean> {
    const { data, error } = await supabase.from('delivery_orders')
      .select('id,duplicate_review_status,not_countable,is_countable,needs_review')
      .in('id', ids)
    if (error || data?.length !== 2) return false
    return data.every(row => {
      const index = ids.indexOf(String(row.id))
      const approve = selected === 'both' || (selected === 'first' && index === 0) || (selected === 'second' && index === 1)
      return row.duplicate_review_status === (approve ? 'approved' : 'rejected') &&
        (approve ? row.not_countable !== true : row.not_countable === true) &&
        row.needs_review === false && (selected !== 'both' || row.is_countable === true)
    })
  }

  async function submit() {
    if (!choice || busy || uncertain || savingRef.current) return
    if (choice === 'both' && !INLINE_DUAL_VISIT_ENABLED) {
      toast.error('اعتماد الزيارتين ينتظر تفعيل ضمانات الحسابات على Production')
      return
    }
    if (needsVisitEvidence && visitNote.trim().length < 5) {
      toast.error('اكتب سبب الزيارة الثانية وملاحظة من 5 أحرف على الأقل')
      return
    }
    if (choice === 'both' && managerNote.trim().length < 10) {
      toast.error('سبب اعتماد زيارتين مستقلتين مطلوب (10 أحرف على الأقل)')
      return
    }
    if (choice !== 'both' && rejectReason.trim().length < 5) return
    const firstBranch = String(first.branch_id || normalizeBranchName((first as any).branch_name))
    const secondBranch = String(second.branch_id || normalizeBranchName((second as any).branch_name))
    if (!firstBranch || firstBranch !== secondBranch ||
      normalizeOrderInvoice(first) !== normalizeOrderInvoice(second)) {
      toast.error('هوية الفاتورة أو الفرع غير متطابقة؛ لا يمكن الاعتماد الجماعي')
      return
    }
    if (!window.confirm(`تأكيد قرار فاتورة ${normalizeOrderInvoice(first)}؟\n${choice === 'both' ? 'سيتم احتساب زيارتين فقط إذا أكد النظام تسليمهما ومطابقتهما لـ BConnect.' : 'سيُحفظ قرار الاعتماد أو الرفض لكل تسجيل مع سبب الرفض.'}\nهذا القرار نهائي ويُسجل للمراجعة.`)) return
    const ids = [first.id, second.id]
    savingRef.current = true
    setBusy(true)
    try {
      // Older registrations can lack the duplicate metadata. Complete only
      // the second visit's evidence, using a conditional write. A failed pair
      // decision then remains pending and cannot silently award earnings.
      if (needsVisitEvidence) {
        const previousStatus = String(second.duplicate_review_status || 'not_required')
        const { data, error } = await supabase.from('delivery_orders')
          .update({
            is_duplicate_invoice: true,
            duplicate_reason: String(second.duplicate_reason || '').trim() || reason,
            duplicate_note: String(second.duplicate_note || '').trim().length >= 5 ? second.duplicate_note : visitNote.trim(),
            original_order_id: first.id,
            duplicate_review_status: 'pending',
          }).eq('id', second.id).eq('duplicate_review_status', previousStatus).select('id').maybeSingle()
        if (error || !data) throw error || new Error('تغيّر التسجيل أثناء استكمال سبب التكرار')
      }
      const { data, error } = await supabase.rpc('review_duplicate_invoice_pair_v1', {
        p_token: getRiderSession().session_token || '',
        p_first_order_id: first.id,
        p_second_order_id: second.id,
        p_choice: choice,
        p_rejection_reason: choice === 'both' ? null : rejectReason.trim(),
        p_manager_note: managerNote.trim() || null,
      })
      if (error || !(data as any)?.first_status || !(data as any)?.second_status) throw error || new Error('تعذر تأكيد قرار التسجيلين')
      await onRefresh(ids)
      toast.success('تم حفظ القرار للتسجيلين وتحديث الاحتساب من نفس الصفحة')
    } catch (error) {
      console.error('Inline duplicate decision failed', error)
      // The RPC response can fail after a database commit. Read first; never
      // automatically retry a financial write on an ambiguous result.
      let committed = false
      try { committed = await confirmCommitted(ids, choice) } catch { /* read-only check failed */ }
      if (committed) {
        try { await onRefresh(ids) } catch { /* committed states remain in DB */ }
        toast.success('القرار محفوظ بالفعل للتسجيلين وتم التحقق منه')
      } else {
        setUncertain(true)
        toast.error('لم نتأكد من نتيجة القرار. حدّث القائمة وراجع التسجيلين قبل أي محاولة أخرى.')
      }
    } finally {
      savingRef.current = false
      setBusy(false)
    }
  }

  return (
    <div className="mt-3 rounded-2xl border border-emerald-200 bg-emerald-50 p-4">
      <h4 className="mb-2 font-black text-emerald-900">اتخاذ قرار التسجيلين من هنا مباشرة</h4>
      <p className="mb-3 text-xs font-bold text-slate-600">القرار يحفظ في قاعدة البيانات بنفس ضوابط صفحة الأوردرات المكررة، ولا يُنشئ فاتورة بيع إضافية.</p>
      <div className="grid gap-2 sm:grid-cols-2">
        {([
          ['first', `اعتماد الأول (${formatCairoDateTime((first as any).registered_at)}) ورفض الثاني`],
          ['second', `اعتماد الثاني (${formatCairoDateTime((second as any).registered_at)}) ورفض الأول`],
          ['both', 'اعتماد الزيارتين المستقلتين'],
          ['none', 'رفض التسجيلين'],
        ] as [InlinePairChoice, string][]).map(([value, label]) => (
          <label key={value} className={`flex cursor-pointer items-center gap-2 rounded-xl border p-3 text-sm font-bold ${choice === value ? 'border-emerald-600 bg-white' : 'border-emerald-100 bg-white/60'} ${value === 'both' && !INLINE_DUAL_VISIT_ENABLED ? 'opacity-60' : ''}`}>
            <input type="radio" name={`inline-decision-${first.id}`} checked={choice === value} disabled={busy || uncertain || (value === 'both' && !INLINE_DUAL_VISIT_ENABLED)} onChange={() => setChoice(value)} />
            {label}
          </label>
        ))}
      </div>
      {needsVisitEvidence && (
        <div className="mt-3 grid gap-2 sm:grid-cols-2">
          <label className="text-sm font-bold">سبب التكرار الناقص
            <select value={reason} onChange={e => setReason(e.target.value)} disabled={busy} className="mt-1 w-full rounded-xl border border-emerald-200 bg-white p-2.5">
              {DUPLICATE_REASON_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </label>
          <label className="text-sm font-bold">ملاحظة الزيارة الثانية (مطلوبة)
            <textarea value={visitNote} onChange={e => setVisitNote(e.target.value)} disabled={busy} rows={2} maxLength={1000} placeholder="ماذا حدث في الزيارة الثانية؟" className="mt-1 w-full rounded-xl border border-emerald-200 bg-white p-2.5" />
          </label>
        </div>
      )}
      {choice && choice !== 'both' && (
        <label className="mt-3 block text-sm font-bold">سبب رفض التسجيل غير المستحق
          <select value={rejectReason} onChange={e => setRejectReason(e.target.value)} disabled={busy} className="mt-1 w-full rounded-xl border border-emerald-200 bg-white p-2.5">
            {DUPLICATE_REJECTION_OPTIONS.map(s => <option key={s} value={s}>{s}</option>)}
          </select>
        </label>
      )}
      {choice === 'both' && <div className="mt-3 flex flex-wrap gap-2">{[
        'تسليم على زيارتين مستقلتين بسبب صنف ناقص',
        'العميل أجّل الاستلام وطلب زيارة ثانية منفصلة',
        'زيارة ثانية مستقلة لاستلام مرتجع',
      ].map(note => <button type="button" key={note} onClick={() => setManagerNote(note)} className="rounded-lg bg-white px-3 py-2 text-xs font-bold text-emerald-800">{note}</button>)}</div>}
      <label className="mt-3 block text-sm font-bold">ملاحظة الإدارة {choice === 'both' ? '(إلزامية)' : '(اختيارية)'}
        <textarea value={managerNote} onChange={e => setManagerNote(e.target.value)} disabled={busy} rows={2} maxLength={1000} className="mt-1 w-full rounded-xl border border-emerald-200 bg-white p-2.5" />
      </label>
      <button type="button" onClick={() => void submit()} disabled={busy || uncertain || !choice || (needsVisitEvidence && visitNote.trim().length < 5) || (choice === 'both' && (!INLINE_DUAL_VISIT_ENABLED || managerNote.trim().length < 10))} className="mt-3 rounded-xl bg-emerald-700 px-5 py-3 text-sm font-black text-white disabled:cursor-not-allowed disabled:opacity-50">
        {busy ? 'جاري حفظ القرار والتحقق...' : 'تأكيد وحفظ القرار هنا'}
      </button>
      {uncertain && <p className="mt-2 text-sm font-bold text-rose-800">نتيجة الحفظ غير مؤكدة؛ حدّث الصفحة قبل إعادة القرار.</p>}
    </div>
  )
}

function StatusPill({ state }: { state: OrderDecisionState }) {
  if (state === 'failed') return <span className="rounded-full bg-rose-100 px-2 py-1 text-xs font-black text-rose-700">فاشل لا يحتسب</span>
  if (state === 'excluded') return <span className="rounded-full bg-rose-100 px-2 py-1 text-xs font-black text-rose-700">مستبعد</span>
  if (state === 'deleted') return <span className="rounded-full bg-slate-200 px-2 py-1 text-xs font-black text-slate-700">محذوف محفوظ</span>
  if (state === 'counted') return <span className="rounded-full bg-emerald-100 px-2 py-1 text-xs font-black text-emerald-700">محتسب</span>
  return <span className="rounded-full bg-amber-100 px-2 py-1 text-xs font-black text-amber-700">تحت المراجعة</span>
}

