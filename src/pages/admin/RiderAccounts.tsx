import { useEffect, useMemo, useState } from 'react'
import {
  RefreshCw, Search, Download, Eye, EyeOff,
  UserPlus, Edit3, Key, ToggleLeft, ToggleRight, ShieldCheck,
  Users, UserCheck, UserX, LockKeyhole
} from 'lucide-react'
import { toast } from 'sonner'
import { useLocation, useNavigate } from 'react-router-dom'
import { supabase } from '../../lib/supabase'
import { getRiderSession, resolveAdminLogin } from '../../lib/auth'
import { pinInput } from '../../lib/riderPin'
import Modal from '../../components/Modal'
import { CANONICAL_BRANCHES, canonicalBranchName } from '../../lib/branchUtils'
import TeamAdminTabs from '../../components/TeamAdminTabs'

type StaffAccountRow = {
  row_id: string
  account_id: string | null
  rider_id: string | null
  person_name: string
  rider_status: string | null
  branch_id: string | null
  branch_name: string | null
  username: string | null
  display_name: string | null
  role: string | null
  pin_enabled: boolean
  must_change_pin: boolean
  pin_changed_at: string | null
  last_login_at: string | null
  failed_attempts: number
  locked_until: string | null
  account_status: string | null
  account_created_at: string | null
  account_scope: 'rider' | 'manager' | 'staff'
  sort_order: number
}

type BranchOption = { id: string; name: string }

const ROLE_OPTIONS = [
  { value: 'rider', label: 'دليفري' },
  { value: 'branch_manager', label: 'مدير فرع' },
  { value: 'shift_manager', label: 'مسؤول شيفت' },
  { value: 'customer_service_manager', label: 'مديرة خدمة العملاء' },
  { value: 'operations_manager', label: 'مدير تشغيل' },
  { value: 'branches_manager', label: 'مدير فروع' },
  { value: 'general_manager', label: 'مدير عام' },
  { value: 'admin', label: 'أدمن' },
]

function roleLabel(role?: string | null) {
  return ROLE_OPTIONS.find(r => r.value === role)?.label || role || 'دليفري'
}

function roleTone(role?: string | null) {
  if (['general_manager', 'admin'].includes(String(role || ''))) return 'bg-purple-100 text-purple-700'
  if (['operations_manager', 'branches_manager'].includes(String(role || ''))) return 'bg-sky-100 text-sky-700'
  if (['branch_manager', 'shift_manager', 'customer_service_manager'].includes(String(role || ''))) return 'bg-amber-100 text-amber-700'
  return 'bg-emerald-100 text-emerald-700'
}

function generatePIN() {
  const value = new Uint16Array(1)
  do { crypto.getRandomValues(value) } while (value[0] >= 63000)
  return String(1000 + value[0] % 9000)
}

function generateUsername(name: string) {
  return name.trim().replace(/\s+/g, ' ')
}

function isEnabled(row: StaffAccountRow) {
  return row.account_status === 'active' && (row.role !== 'rider' || (row.rider_status === 'active' && row.pin_enabled))
}

function canBulkCreate(row: StaffAccountRow) {
  return row.account_scope === 'rider' && !!row.rider_id && row.rider_status === 'active' && !row.account_id
}

function formatDateTime(dt?: string | null) {
  if (!dt) return '—'
  return new Date(dt).toLocaleString('ar-EG', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}

function csvCell(value: unknown) {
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

export default function RiderAccounts() {
  const [rows, setRows] = useState<StaffAccountRow[]>([])
  const [branches, setBranches] = useState<BranchOption[]>([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [bulkLoading, setBulkLoading] = useState(false)

  const location = useLocation()
  const navigate = useNavigate()
  const [focusRider, setFocusRider] = useState<string | null>(location.state?.focusRider || null)
  const [search, setSearch] = useState('')
  const [filterBranch, setFilterBranch] = useState('all')
  const [filterRole, setFilterRole] = useState('all')
  const [filterStatus, setFilterStatus] = useState('all')
  const [showPins, setShowPins] = useState(false)
  const [generatedPins, setGeneratedPins] = useState<Record<string, string>>({})

  const [modalType, setModalType] = useState<'create_rider' | 'create_staff' | 'create_for_row' | 'edit' | 'reset_pin' | 'status' | null>(null)
  const [selected, setSelected] = useState<StaffAccountRow | null>(null)
  const [formName, setFormName] = useState('')
  const [formUsername, setFormUsername] = useState('')
  const [formRole, setFormRole] = useState('rider')
  const [formBranchId, setFormBranchId] = useState('')
  const [formPin, setFormPin] = useState('')
  const [formStatus, setFormStatus] = useState('active')
  const [autoUsername, setAutoUsername] = useState(false)
  const [formError, setFormError] = useState('')
  const [receipt, setReceipt] = useState<{ id: string; name: string; username: string; active: boolean; rider: boolean } | null>(null)
  const [revealNewPin, setRevealNewPin] = useState(false)
  const editing = modalType === 'edit'
  const creating = modalType === 'create_staff' || modalType === 'create_rider'
  const duplicate = (creating || editing || modalType === 'create_for_row') && formUsername.trim()
    ? rows.find(row => row.account_id && row.account_id !== selected?.account_id && row.username?.trim().toLowerCase() === formUsername.trim().toLowerCase())
    : undefined

  function closeForm() {
    if (saving) return
    setModalType(null)
    setSelected(null)
    setFormPin('')
    setFormError('')
  }


  useEffect(() => { void loadAll() }, [])

  useEffect(() => {
    if (location.state?.newRider && !loading) {
      navigate(location.pathname, { replace: true, state: null })
      openCreateStaff(true)
    }
  }, [location.state, loading, navigate, location.pathname])

  async function loadAll() {
    setLoading(true)
    try {
      const { data, error } = await supabase
        .from('staff_accounts_full_view')
        .select('*')
        .order('sort_order', { ascending: true })
        .order('person_name', { ascending: true })

      if (error) throw error
      setRows((data || []) as StaffAccountRow[])

      const { data: branchRows } = await supabase
        .from('branches')
        .select('id,name,display_name')
        .order('name')

      setBranches((branchRows || [])
        .map((b: any) => ({
          id: b.id,
          name: canonicalBranchName(b.display_name || b.name) || b.display_name || b.name || 'فرع غير محدد',
        }))
        .filter((b: any) => CANONICAL_BRANCHES.includes(b.name))
        .filter((b: any, idx: number, arr: any[]) => arr.findIndex(x => x.name === b.name) === idx)
      )
    } catch (e: any) {
      console.error(e)
      toast.error('تعذر تحميل الحسابات. اضغط تحديث وحاول تاني.')
    } finally {
      setLoading(false)
    }
  }

  function openCreateStaff(rider = false) {
    setSelected(null)
    setFormName('')
    setAutoUsername(true)
    setFormUsername('')
    setFormRole(rider ? 'rider' : 'branch_manager')
    setFormBranchId('')
    setFormPin(generatePIN())
    setFormStatus('active')
    setModalType(rider ? 'create_rider' : 'create_staff')
  }

  function openCreateForRow(row: StaffAccountRow) {
    setSelected(row)
    setFormName(row.person_name)
    setFormUsername(row.username || generateUsername(row.person_name))
    setAutoUsername(false)
    setFormRole(row.role || 'rider')
    setFormBranchId(row.branch_id || '')
    setFormPin(generatePIN())
    setFormStatus(row.rider_status === 'active' ? 'active' : 'inactive')
    setModalType('create_for_row')
  }

  function openEdit(row: StaffAccountRow) {
    setSelected(row)
    setFormName(row.role === 'rider' ? row.person_name : row.display_name || row.person_name)
    setFormUsername(row.username || row.person_name)
    setAutoUsername(false)
    setFormRole(row.role || 'rider')
    setFormBranchId(row.branch_id || '')
    setFormPin('')
    setFormStatus(row.account_status || 'active')
    setModalType('edit')
  }

  function openResetPin(row: StaffAccountRow) {
    openEdit(row)
    setFormPin(generatePIN())
    setModalType('reset_pin')
  }

  function openStatus(row: StaffAccountRow) {
    openEdit(row)
    setFormStatus(isEnabled(row) ? 'inactive' : 'active')
    setModalType('status')
  }

  async function saveAccount(options?: { resetOnly?: boolean; statusOnly?: boolean }) {
    if (saving || bulkLoading) return
    setFormError('')
    const action = options?.statusOnly ? (formStatus === 'active' ? 'activate' : 'deactivate')
      : options?.resetOnly ? 'reset' : !selected?.account_id ? 'create'
        : formRole !== selected.role ? 'edit' : 'edit_details'
    const scoped = !!(options?.statusOnly || options?.resetOnly)
    const pin = action === 'create' || action === 'reset' ? pinInput(formPin) : ''
    const role = scoped ? selected?.role || 'rider' : formRole
    const username = scoped ? selected?.username || '' : formUsername.trim()
    const displayName = scoped ? selected?.person_name || selected?.display_name : formName.trim()
    if (!scoped && !displayName) return setFormError('اكتب اسم الموظف بالكامل.')
    if (!scoped && duplicate) return setFormError('اسم الدخول مستخدم بالفعل.')
    if (!scoped && role === 'rider' && !formBranchId) return setFormError('اختر الفرع.')
    if (!scoped && role === 'rider' && username !== selected?.username && resolveAdminLogin(username)) {
      return setFormError('اسم الدخول مخصص للإدارة. استخدم اسم الدليفري بالكامل من غير بريد إلكتروني.')
    }
    if (!username) return setFormError('اكتب اسم الدخول.')
    if ((pin || action === 'create' || action === 'reset') && pin.length !== 4) {
      return setFormError('اكتب الرقم السري من ٤ أرقام بالضبط.')
    }
    if (role === 'rider' && !selected?.rider_id && modalType !== 'create_rider') {
      return setFormError('استخدم إضافة دليفري جديد أو اختر ملف الدليفري من الجدول.')
    }

    setSaving(true)
    try {
      const { data, error } = await supabase.rpc('admin_save_staff_account', {
        p_action: action,
        p_admin_token: getRiderSession().session_token,
        p_account_id: selected?.account_id || null,
        p_rider_id: selected?.rider_id || null,
        p_display_name: displayName || username,
        p_username: username,
        p_role: role,
        p_branch_id: scoped ? selected?.branch_id || null : formBranchId || null,
        p_new_pin: pin || null,
        p_status: options?.resetOnly ? selected?.account_status : formStatus,
        p_force_change: role !== 'rider' && !!pin,
        p_reason: options?.resetOnly ? 'إعادة تعيين PIN من صفحة كل الحسابات'
          : options?.statusOnly ? 'تعديل حالة الحساب من صفحة كل الحسابات'
          : 'حفظ حساب من صفحة كل الحسابات',
      })

      if (error) throw error
      const result: any = Array.isArray(data) ? data[0] : data
      if (result?.success !== true || !result.account_id || (role === 'rider' && !result.rider_id) ||
          (selected?.account_id && result.account_id !== selected.account_id) ||
          (selected?.rider_id && result.rider_id !== selected.rider_id) || result.pin_changed !== !!pin) throw new Error(result?.message || 'لم يتم تأكيد حفظ الحساب. حدّث الصفحة وراجع البيانات.')

      if (pin) {
        setGeneratedPins(prev => ({ ...prev, [result.account_id]: pin }))
        setShowPins(false)
        setRevealNewPin(false)
        setReceipt({ id: result.account_id, name: displayName || username, username: result.username || username,
          active: result.status ? result.status === 'active' : formStatus === 'active', rider: role === 'rider' })
      } else {
        toast.success(action === 'activate' ? 'تم تفعيل الحساب بنفس الرقم السري'
          : action === 'deactivate' ? 'تم إيقاف الحساب' : 'اتحفظت البيانات والرقم السري زي ما هو.')
      }
      setModalType(null)
      setSelected(null)
      setFormPin('')
      if (action === 'create' || editing) {
        setSearch('')
        setFilterRole('all')
        setFilterBranch('all')
        setFilterStatus('all')
        setFocusRider(result.rider_id || null)
        if (!result.rider_id) setSearch(result.username || username)
      }
      await loadAll()
    } catch (e: any) {
      setFormError(e?.message || 'تعذر حفظ الحساب. راجع الاتصال وحاول تاني.')
    } finally {
      setSaving(false)
    }
  }

  async function bulkCreateRiderAccounts() {
    const missing = filtered.filter(canBulkCreate)
    if (!missing.length) {
      toast.info('كل الدليفري الظاهرين لديهم حسابات')
      return
    }

    setBulkLoading(true)
    let done = 0
    let firstFailure = ''
    const pins: Record<string, string> = {}

    for (const row of missing) {
      const pin = generatePIN()
      try {
        const username = generateUsername(row.person_name)
        if (!username || resolveAdminLogin(username) || !row.branch_id) throw new Error('راجع اسم الدخول والفرع من زر إنشاء.')
        const { data, error } = await supabase.rpc('admin_save_staff_account', {
          p_action: 'create',
          p_admin_token: getRiderSession().session_token,
          p_account_id: null,
          p_rider_id: row.rider_id,
          p_display_name: row.person_name,
          p_username: username,
          p_role: 'rider',
          p_branch_id: row.branch_id || null,
          p_new_pin: pin,
          p_status: 'active',
          p_force_change: false,
          p_reason: 'إنشاء حسابات دليفري تلقائي من صفحة كل الحسابات',
        })
        if (error) throw error
        const result: any = Array.isArray(data) ? data[0] : data
        if (result?.success !== true || !result.account_id || result.rider_id !== row.rider_id || !result.pin_changed) {
          throw new Error(result?.message || 'لم يتم تأكيد إنشاء الحساب')
        }
        if (result?.account_id) pins[String(result.account_id)] = pin
        if (row.rider_id) pins[String(row.rider_id)] = pin
        done++
      } catch (e) {
        if (!firstFailure) firstFailure = row.person_name + ' — ' + (e instanceof Error ? e.message : 'تعذر الحفظ')
      }
    }

    setGeneratedPins(prev => ({ ...prev, ...pins }))
    setBulkLoading(false)
    if (done) toast.success(`تم إنشاء ${done} حساب دليفري`)
    if (firstFailure) toast.error(`لم يتم إنشاء ${missing.length - done} حساب. ${firstFailure}`)
    await loadAll()
  }

  const filtered = useMemo(() => rows.filter(r => {
    if (focusRider && r.rider_id !== focusRider) return false
    const role = r.role || 'rider'
    if (filterBranch !== 'all' && r.branch_id !== filterBranch && canonicalBranchName(r.branch_name) !== filterBranch) return false
    if (filterRole !== 'all' && role !== filterRole) return false
    if (filterStatus === 'active' && !isEnabled(r)) return false
    if (filterStatus === 'inactive' && (!r.account_id || isEnabled(r))) return false
    if (filterStatus === 'no_account' && r.account_id) return false
    if (search.trim()) {
      const s = search.trim().toLowerCase()
      const haystack = [
        r.person_name,
        r.display_name,
        r.username,
        r.branch_name,
        roleLabel(role),
        r.account_scope,
      ].join(' ').toLowerCase()
      if (!haystack.includes(s)) return false
    }
    return true
  }), [rows, search, filterBranch, filterRole, filterStatus, focusRider])

  const stats = {
    totalPeople: rows.length,
    accounts: rows.filter(r => r.account_id).length,
    managers: rows.filter(r => ['admin','general_manager','operations_manager','branches_manager','branch_manager','shift_manager'].includes(String(r.role || ''))).length,
    riders: rows.filter(r => r.account_scope === 'rider').length,
    noAccount: rows.filter(r => !r.account_id).length,
    active: rows.filter(isEnabled).length,
  }

  function exportAccounts() {
    downloadCsv(`dawaa-all-accounts-${new Date().toISOString().slice(0,10)}.csv`, filtered.map(r => ({
      الاسم: r.person_name,
      Username: r.username || '',
      الدور: roleLabel(r.role),
      الفرع: r.branch_name || '',
      الحالة: !r.account_id ? 'بدون حساب' : isEnabled(r) ? 'نشط' : 'غير نشط',
      نوع_الحساب: r.account_scope === 'rider' ? 'دليفري' : 'إدارة/موظف',
      آخر_دخول: formatDateTime(r.last_login_at),
      ...(showPins ? { الرقم_السري_الجديد: generatedPins[String(r.account_id || r.rider_id || r.row_id)] || '' } : {}),
    })))
  }

  function accountActions(row: StaffAccountRow) {
    const active = isEnabled(row)
    const actionStyle = 'inline-flex min-h-10 flex-1 items-center justify-center gap-1 whitespace-nowrap rounded-xl px-2 text-xs font-bold disabled:opacity-50'
    if (!row.account_id) return (
      <button disabled={bulkLoading} onClick={() => openCreateForRow(row)} className={actionStyle + ' bg-teal-50 text-teal-800'}>
        <UserPlus size={15} /> إنشاء حساب
      </button>
    )
    return (
      <div className="flex flex-wrap gap-2">
        <button disabled={bulkLoading} onClick={() => openEdit(row)} className={actionStyle + ' bg-sky-50 text-sky-800'}>
          <Edit3 size={15} /> تعديل
        </button>
        <button disabled={bulkLoading} onClick={() => openResetPin(row)} className={actionStyle + ' bg-amber-50 text-amber-800'}>
          <Key size={15} /> رقم سري جديد
        </button>
        <button disabled={bulkLoading} onClick={() => openStatus(row)} className={actionStyle + (active ? ' bg-rose-50 text-rose-700' : ' bg-emerald-50 text-emerald-700')}>
          {active ? <ToggleRight size={17} /> : <ToggleLeft size={17} />} {active ? 'إيقاف' : 'تفعيل'}
        </button>
      </div>
    )
  }

  const errorNotice = formError && <p role="alert" className="rounded-xl bg-rose-50 p-3 text-sm font-bold text-rose-800">{formError}</p>
  const pinField = (
    <div className="block text-sm font-bold text-slate-700">
      الرقم السري (٤ أرقام)
      <div className="mt-1 flex gap-2">
        <input aria-label="الرقم السري" inputMode="numeric" dir="ltr" autoComplete="off" value={formPin}
          onChange={e => { setFormPin(pinInput(e.target.value)); setFormError('') }}
          className="min-w-0 flex-1 rounded-xl border-2 border-slate-200 p-3 text-center font-mono text-xl font-black" placeholder="٤ أرقام" />
        <button type="button" onClick={() => { setFormPin(generatePIN()); setFormError('') }} className="rounded-xl bg-teal-50 px-3 text-xs font-black text-teal-800">اقتراح رقم</button>
      </div>
    </div>
  )

  return (
    <div className="min-h-screen bg-[#F3F7F8]" dir="rtl">
      <main className="mx-auto max-w-7xl space-y-4 p-4">
        <TeamAdminTabs />
        <section className="rounded-[2rem] border border-slate-200 bg-white p-5 shadow-sm">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <p className="text-xs font-black text-[#008E92]">الفريق والأداء</p>
              <h1 className="mt-1 text-xl font-black text-[#061827]">الحسابات والأجهزة</h1>
              <p className="mt-1 text-sm font-bold text-slate-500">ابحث باسم الموظف أو اسم الدخول، واختار الإجراء جنب اسمه.</p>
            </div>
            <button onClick={() => void loadAll()} disabled={loading} className="inline-flex items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 px-4 py-2 text-xs font-black text-slate-600 hover:text-[#008E92] disabled:opacity-50">
              <RefreshCw size={16} className={loading ? 'animate-spin' : ''} /> تحديث
            </button>
          </div>
        </section>
        <section className="grid grid-cols-2 gap-2 lg:grid-cols-6">
          {[
            { label: 'إجمالي الأشخاص', val: stats.totalPeople, icon: <Users size={18}/>, tone: 'text-[#008E92]' },
            { label: 'حسابات موجودة', val: stats.accounts, icon: <UserCheck size={18}/>, tone: 'text-emerald-600' },
            { label: 'إدارة ومديرين', val: stats.managers, icon: <ShieldCheck size={18}/>, tone: 'text-purple-600' },
            { label: 'دليفري', val: stats.riders, icon: <Users size={18}/>, tone: 'text-sky-600' },
            { label: 'بدون حساب', val: stats.noAccount, icon: <UserX size={18}/>, tone: 'text-amber-600' },
            { label: 'نشط', val: stats.active, icon: <LockKeyhole size={18}/>, tone: 'text-emerald-600' },
          ].map(s => (
            <div key={s.label} className="rounded-2xl bg-white p-3 shadow-sm">
              <div className="mb-2 flex items-center justify-between text-slate-400">{s.icon}<span className={`text-2xl font-black ${s.tone}`}>{s.val}</span></div>
              <p className="text-xs font-black text-slate-500">{s.label}</p>
            </div>
          ))}
        </section>

        <section className="rounded-3xl border border-amber-200 bg-amber-50 p-3 text-xs font-bold leading-6 text-amber-800">
          الدليفري بيدخل من أول مرة بالرقم اللي استلمه. تعديل البيانات والتفعيل بيحافظوا على الرقم السري.
          {showPins && <strong className="block">التصدير هيشمل الأرقام الجديدة الظاهرة حاليًا.</strong>}
        </section>

        {focusRider && (
          <button onClick={() => setFocusRider(null)} className="rounded-xl bg-teal-50 px-4 py-2 text-sm font-bold text-teal-800">
            عرض كل الحسابات
          </button>
        )}
        <section className="flex flex-wrap gap-2">
          <button onClick={() => openCreateStaff(true)} className="flex items-center gap-2 rounded-xl bg-[#061827] px-4 py-2 text-sm font-black text-white">
            <UserPlus size={14} /> إضافة دليفري جديد
          </button>
          <button onClick={() => openCreateStaff()} className="flex items-center gap-2 rounded-xl bg-[#008E92] px-4 py-2 text-sm font-black text-white hover:bg-[#05777B]">
            <UserPlus size={14} />
            إضافة حساب مدير/موظف
          </button>
          <button onClick={() => void bulkCreateRiderAccounts()} disabled={loading || saving || bulkLoading || !filtered.some(canBulkCreate)}
            className="flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-2 text-sm font-black text-emerald-700 disabled:opacity-50">
            <UserPlus size={14} />
            {bulkLoading ? 'جاري الإنشاء...' : 'إنشاء حسابات الدليفري الناقصة'}
          </button>
          <button onClick={exportAccounts} className="flex items-center gap-2 rounded-xl border border-slate-200 bg-white px-4 py-2 text-sm font-bold text-slate-600">
            <Download size={14} />
            تصدير CSV
          </button>
          {Object.keys(generatedPins).length > 0 && <button onClick={() => setShowPins(!showPins)} className="flex items-center gap-2 rounded-xl border border-slate-200 bg-white px-4 py-2 text-sm font-bold text-slate-600">
            {showPins ? <EyeOff size={14} /> : <Eye size={14} />}
            {showPins ? 'إخفاء الأرقام الجديدة' : 'إظهار الأرقام الجديدة'}
          </button>}
        </section>

        <section className="grid gap-2 lg:grid-cols-4">
          <div className="relative lg:col-span-1">
            <Search size={14} className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400" />
            <input value={search} onChange={e => { setFocusRider(null); setSearch(e.target.value) }} placeholder="بحث بالاسم أو اسم الدخول أو الدور" className="w-full rounded-xl border border-slate-200 bg-white py-2 pr-8 pl-3 text-sm focus:border-[#008E92] focus:outline-none" />
          </div>
          <select value={filterBranch} onChange={e => setFilterBranch(e.target.value)} className="rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm font-bold">
            <option value="all">كل الفروع</option>
            {branches.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
          <select value={filterRole} onChange={e => setFilterRole(e.target.value)} className="rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm font-bold">
            <option value="all">كل الأدوار</option>
            {ROLE_OPTIONS.map(r => <option key={r.value} value={r.value}>{r.label}</option>)}
          </select>
          <select value={filterStatus} onChange={e => setFilterStatus(e.target.value)} className="rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm font-bold">
            <option value="all">كل الحالات</option>
            <option value="active">نشط</option>
            <option value="inactive">غير نشط</option>
            <option value="no_account">بدون حساب</option>
          </select>
        </section>

        {loading ? (
          <div className="rounded-2xl bg-white p-8 text-center font-black text-slate-400">جاري تحميل كل الحسابات...</div>
        ) : filtered.length === 0 ? (
          <div className="rounded-2xl bg-white p-8 text-center font-black text-slate-400">لا توجد نتائج</div>
        ) : (
          <section className="overflow-hidden rounded-2xl bg-white shadow-sm">
            <div className="overflow-x-auto">
              <div className="divide-y divide-slate-100 lg:hidden">
                {filtered.map(row => (
                  <article key={row.row_id} className="space-y-3 p-4">
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <p className="font-black text-[#061827]">{row.person_name}</p>
                        <p className="text-xs font-bold text-slate-500">{roleLabel(row.role)} · {row.branch_name || 'كل الفروع'}</p>
                      </div>
                      <span className={isEnabled(row) ? 'text-sm font-bold text-emerald-700' : 'text-sm font-bold text-slate-500'}>
                        {!row.account_id ? 'بدون حساب' : isEnabled(row) ? 'نشط' : 'غير نشط'}
                      </span>
                    </div>
                    {row.account_id && <p className="text-sm text-slate-600">اسم الدخول <b dir="auto">{row.username}</b>
                      {showPins && generatedPins[row.account_id] && <> · الرقم السري <b dir="ltr">{generatedPins[row.account_id]}</b></>}
                    </p>}
                    {accountActions(row)}
                  </article>
                ))}
              </div>
              <table className="hidden w-full min-w-[980px] text-sm lg:table">
                <thead className="bg-[#061827] text-right text-white">
                  <tr>
                    <th className="px-4 py-3 font-black">الاسم</th>
                    <th className="px-4 py-3 font-black">اسم الدخول</th>
                    <th className="px-4 py-3 font-black">الدور</th>
                    <th className="px-4 py-3 font-black">الرقم السري</th>
                    <th className="px-4 py-3 font-black">الفرع</th>
                    <th className="px-4 py-3 font-black text-center">الحالة</th>
                    <th className="px-4 py-3 font-black text-center">آخر دخول</th>
                    <th className="px-4 py-3 font-black text-center">إجراءات</th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.map(r => {
                    const pinKey = String(r.account_id || r.rider_id || r.row_id)
                    return (
                      <tr key={r.row_id} className="border-b border-slate-50 hover:bg-slate-50">
                        <td className="px-4 py-3">
                          <p className="font-black text-[#061827]">{r.person_name}</p>
                          <p className="text-xs font-bold text-slate-400">{r.account_scope === 'rider' ? 'دليفري' : 'إدارة/موظف'}</p>
                        </td>
                        <td className="px-4 py-3 font-mono text-xs font-bold text-slate-600">{r.username || '—'}</td>
                        <td className="px-4 py-3">
                          <span className={`rounded-full px-2 py-1 text-xs font-black ${roleTone(r.role)}`}>{roleLabel(r.role)}</span>
                        </td>
                        <td className="px-4 py-3 text-center font-mono font-black text-[#008E92]">
                          {r.account_id ? (showPins ? (generatedPins[pinKey] || 'PIN مشفر') : '••••') : '—'}
                        </td>
                        <td className="px-4 py-3 text-xs font-bold text-slate-500">{r.branch_name || 'كل الفروع / غير محدد'}</td>
                        <td className="px-4 py-3 text-center">
                          {!r.account_id ? (
                            <span className="rounded-full bg-amber-100 px-2 py-1 text-xs font-black text-amber-700">بدون حساب</span>
                          ) : isEnabled(r) ? (
                            <span className="rounded-full bg-emerald-100 px-2 py-1 text-xs font-black text-emerald-700">نشط</span>
                          ) : (
                            <span className="rounded-full bg-slate-100 px-2 py-1 text-xs font-black text-slate-500">غير نشط</span>
                          )}
                        </td>
                        <td className="px-4 py-3 text-center text-xs font-bold text-slate-400">{formatDateTime(r.last_login_at)}</td>
                        <td className="px-4 py-3">
                          {accountActions(r)}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          </section>
        )}
      </main>

      <Modal
        open={['create_rider','create_staff','create_for_row','edit'].includes(String(modalType))}
        title={modalType === 'create_rider' ? 'إضافة دليفري جديد' : modalType === 'edit' ? `تعديل حساب — ${selected?.person_name}` : modalType === 'create_for_row' ? `إنشاء حساب — ${selected?.person_name}` : 'إضافة حساب مدير/موظف'}
        onClose={closeForm}
      >
        <div className="space-y-4" dir="rtl">
          {(creating || editing) && (
            <label className="block text-sm font-black text-slate-700">
              {formRole === 'rider' ? 'اسم الدليفري بالكامل' : 'اسم الموظف'}
              <input value={formName} onChange={e => {
                setFormName(e.target.value)
                if (autoUsername) setFormUsername(generateUsername(e.target.value))
                setFormError('')
              }} className="mt-1 w-full rounded-xl border-2 border-slate-200 p-3 font-black focus:border-[#008E92] focus:outline-none" placeholder="الاسم بالكامل" />
            </label>
          )}
          <div>
            <label className="block text-sm font-black text-slate-700">
              اسم الدخول
              <input value={formUsername} onChange={e => {
                setAutoUsername(false)
                setFormUsername(e.target.value.replace(/\s+/g, ' '))
                setFormError('')
              }} autoComplete="off" autoCapitalize="none" className="mt-1 w-full rounded-xl border-2 border-slate-200 p-3 font-black focus:border-[#008E92] focus:outline-none" placeholder="اسم الدخول" />
            </label>
            {duplicate ? <p role="alert" className="mt-1 text-sm font-bold text-rose-700">اسم الدخول مستخدم بالفعل. اختار اسم مختلف.</p>
              : creating && <p className="mt-1 text-xs text-slate-500">اقترحنا اسم الدخول من اسم الموظف. تقدر تعدّله هنا.</p>}
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block text-sm font-black text-slate-700">
              الفرع
              <select value={formBranchId} onChange={e => { setFormBranchId(e.target.value); setFormError('') }} className="mt-1 w-full rounded-xl border-2 border-slate-200 p-3 font-black focus:border-[#008E92] focus:outline-none">
                <option value="">{formRole === 'rider' ? 'اختر الفرع' : 'كل الفروع / غير محدد'}</option>
                {branches.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
              </select>
            </label>
            {(modalType === 'create_staff' || editing) && (
              <label className="block text-sm font-black text-slate-700">
                الدور
                <select value={formRole} onChange={e => setFormRole(e.target.value)} className="mt-1 w-full rounded-xl border-2 border-slate-200 p-3 font-black focus:border-[#008E92] focus:outline-none">
                  {ROLE_OPTIONS.filter(r => r.value !== 'rider' || selected?.rider_id).map(r => <option key={r.value} value={r.value}>{r.label}</option>)}
                </select>
              </label>
            )}
            {!editing && (
              <label className="block text-sm font-black text-slate-700">
                حالة الحساب
                <select value={formStatus} onChange={e => setFormStatus(e.target.value)} className="mt-1 w-full rounded-xl border-2 border-slate-200 p-3 font-black focus:border-[#008E92] focus:outline-none">
                  <option value="active">نشط</option>
                  <option value="inactive">غير نشط</option>
                </select>
              </label>
            )}
          </div>
          {editing ? (
            <p className="rounded-xl bg-teal-50 p-3 text-sm font-bold text-teal-900">تعديل البيانات بيحافظ على الرقم السري. لو محتاج تغيّره، استخدم «رقم سري جديد» جنب اسم الموظف.</p>
          ) : pinField}
          {modalType === 'create_rider' && (
            <p className="text-sm font-bold text-slate-600">الحفظ بينشئ الملف والحساب مع بعض. الدليفري يدخل بالرقم ده مباشرة. اضبط الأجر والمواعيد من بيانات الفريق.</p>
          )}
          {errorNotice}
          <button onClick={() => void saveAccount()} disabled={saving || bulkLoading || !!duplicate} className="w-full rounded-xl bg-[#008E92] py-3 font-black text-white disabled:opacity-50">
            {saving ? 'جاري الحفظ...' : editing ? 'حفظ التعديلات' : 'إنشاء الحساب'}
          </button>
        </div>
      </Modal>

      <Modal open={!!receipt} title="تم حفظ بيانات الدخول" size="sm" onClose={() => setReceipt(null)}>
        {receipt && (
          <div dir="rtl" className="space-y-4">
            <div className="rounded-2xl bg-slate-50 p-4">
              <p className="text-lg font-black text-[#061827]">{receipt.name}</p>
              <div className="mt-3 flex flex-wrap justify-between gap-2"><span>اسم الدخول</span><b dir="auto">{receipt.username}</b></div>
              <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                <span>الرقم السري</span>
                <b dir="ltr" className="font-mono text-lg tracking-widest">{revealNewPin ? generatedPins[receipt.id] : '••••'}</b>
                <button type="button" onClick={() => setRevealNewPin(!revealNewPin)} className="rounded-xl border border-teal-200 bg-white px-3 py-2 text-xs font-bold text-teal-800">
                  {revealNewPin ? 'إخفاء الرقم' : 'إظهار الرقم'}
                </button>
              </div>
            </div>
            <p className="text-sm font-bold text-slate-700">{!receipt.active ? 'الحساب غير نشط. فعّله لما يكون الموظف جاهز للدخول.'
              : receipt.rider ? 'سلّم البيانات للدليفري بشكل خاص. هيدخل بالرقم ده من غير ما يغيّره.' : 'سلّم بيانات الدخول للموظف بشكل خاص.'}</p>
            <button type="button" onClick={() => setReceipt(null)} className="w-full rounded-xl bg-[#008E92] py-3 font-black text-white">تم</button>
          </div>
        )}
      </Modal>

      <Modal
        open={modalType === 'reset_pin'}
        title={`رقم سري جديد — ${selected?.person_name}`}
        onClose={closeForm}
      >
        <div className="space-y-4" dir="rtl">
          <p className="rounded-xl bg-amber-50 p-3 text-sm font-bold text-amber-800">اكتب ٤ أرقام. الرقم الجديد هيحل محل القديم، وحالة الحساب هتفضل زي ما هي.</p>
          {pinField}
          {errorNotice}
          <button onClick={() => void saveAccount({ resetOnly: true })} disabled={saving || bulkLoading} className="w-full rounded-xl bg-amber-500 py-3 font-black text-white disabled:opacity-50">
            تأكيد تغيير الرقم السري
          </button>
        </div>
      </Modal>

      <Modal
        open={modalType === 'status'}
        title={`${formStatus === 'active' ? 'تفعيل' : 'إيقاف'} الحساب`}
        onClose={closeForm}
      >
        <div className="space-y-4" dir="rtl">
          <p className="text-sm font-bold text-slate-600">هل تريد {formStatus === 'active' ? 'تفعيل' : 'إيقاف'} حساب <b>{selected?.person_name}</b>؟</p>
          {selected?.role === 'rider' && formStatus === 'active' && (
            <p className="rounded-xl bg-teal-50 p-3 text-sm font-bold text-teal-800">
              {selected.rider_status !== 'active' ? 'هيتم تنشيط ملف الدليفري وحساب الدخول معًا.' : 'هيتم تفعيل حساب الدخول.'} الرقم السري والجهاز المعتمد هيفضلوا زي ما هم.
            </p>
          )}
          {errorNotice}
          <button onClick={() => void saveAccount({ statusOnly: true })} disabled={saving || bulkLoading} className={`w-full rounded-xl py-3 font-black text-white disabled:opacity-50 ${formStatus === 'active' ? 'bg-emerald-600' : 'bg-rose-600'}`}>
            تأكيد
          </button>
        </div>
      </Modal>
    </div>
  )
}
