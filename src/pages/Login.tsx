import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Eye, EyeOff, AlertCircle, User, Lock } from 'lucide-react'
import { clearRiderSession, getUserProfile, loginUnified, loginWithPin, resolveAdminLogin, setRiderSession } from '../lib/auth'
import { supabase } from '../lib/supabase'
import { useRiderResume } from '../hooks/useRiderResume'
import { toast } from 'sonner'
import { pinInput, normalizePin, friendlyRiderError } from '../lib/riderPin'
import { isManagerRole } from '../lib/permissions'
import PwaInstallPrompt from '../components/PwaInstallPrompt'

function normalizeUsername(value: string) {
  const trimmed = value.trim()
  // الأسماء العربية كما هي — اللاتينية → uppercase
  return /[\u0600-\u06FF]/.test(trimmed) ? trimmed : trimmed.toUpperCase()
}

export default function Login() {
  const navigate = useNavigate()
  const { checkingSession, canRetry, retry } = useRiderResume()
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [showPwd, setShowPwd] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  // Admins can use an email or a configured login alias.
  // Riders use username/PIN from rider_accounts.
  const adminEmail = resolveAdminLogin(username)
  const looksLikeAdmin = !!adminEmail

  const handleRiderLogin = async () => {
    const riderUsername = normalizeUsername(username)
    const pin = normalizePin(password)

    if (!/^\d{4,8}$/.test(pin)) {
      setError('اكتب الرقم السري من ٤ إلى ٨ أرقام')
      return
    }

    const result = await loginWithPin(riderUsername, pin)

    if (!result?.success || (!result.rider_id && !result.account_id)) {
      const errMsg = friendlyRiderError(result)
      setError(errMsg)
      // Never erase the durable device ID after a rejected login.
      // Erasing it makes the SAME phone appear as a new device on every retry,
      // requiring repeated manager approval. Keep the binding intact so an
      // administrator can approve this exact device once.
      if (result?.error === 'device_not_approved') {
        console.info('Device approval required; preserving existing device identity')
      }
      return
    }

    const role = result.role || 'rider'
    const manager = isManagerRole(role)

    setRiderSession({
      account_id: result.account_id,
      rider_id: result.rider_id || '',
      username: result.username || riderUsername,
      rider_name: result.rider_name || (result as any).display_name || riderUsername,
      branch_id: result.branch_id,
      branch_name: result.branch_name,
      role,
      must_change_pin: !!result.must_change_pin,
      session_token: result.session_token,
    })

    toast.success(`أهلاً ${result.rider_name || (result as any).display_name || riderUsername} 👋`)
    navigate(manager ? (role === 'branch_manager' ? '/admin/branch' : '/admin') : '/rider', { replace: true })
  }

  const handleManagerPinLogin = async () => {
    const pin = normalizePin(password)
    const managerUsername = username.trim()
    const result = await loginWithPin(managerUsername, pin)

    if (!result?.success || !result.account_id) {
      const message = friendlyRiderError(result)
      throw new Error(typeof message === 'string' ? message : 'تعذر التحقق من حساب الإدارة بالـ PIN')
    }

    const role = result.role || ''
    const managerRoles = ['branch_manager', 'operations_manager', 'branches_manager', 'admin', 'general_manager', 'shift_manager', 'customer_service_manager']
    if (!managerRoles.includes(role)) {
      throw new Error('الحساب ليس حساب إدارة')
    }

    await supabase.auth.signOut().catch(() => undefined)
    setRiderSession({
      account_id: result.account_id,
      rider_id: result.rider_id || '',
      username: result.username || managerUsername,
      rider_name: result.rider_name || (result as any).display_name || managerUsername,
      branch_id: result.branch_id,
      branch_name: result.branch_name,
      role,
      must_change_pin: !!result.must_change_pin,
      session_token: result.session_token,
    })

    toast.success(`أهلاً ${result.rider_name || (result as any).display_name || managerUsername} 👋`)
    navigate(role === 'branch_manager' ? '/admin/branch' : '/admin', { replace: true })
  }

  const handleAdminLogin = async () => {
    const loginName = resolveAdminLogin(username) || username.trim()
    const authData = await loginUnified(loginName, password.trim())
    const userId = authData.user?.id
    if (!userId) throw new Error('no user id')

    const profile = await getUserProfile(userId)
    if (!profile) {
      await supabase.auth.signOut()
      setError('الحساب موجود بس مش مربوط. كلم الإدارة.')
      return
    }
    if (profile.status !== 'active') {
      await supabase.auth.signOut()
      setError('الحساب متوقف. كلم الإدارة.')
      return
    }

    // مهم جدًا: نمسح جلسة الدليفري/PIN القديمة حتى لا تمنع دخول الإدارة.
    clearRiderSession()

    toast.success(`أهلاً ${profile.display_name}`)
    navigate(profile.role === 'rider' ? '/rider' : (profile.role === 'branch_manager' ? '/admin/branch' : '/admin'), { replace: true })
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (loading || checkingSession) return
    if (!username.trim() || !password.trim()) {
      setError('اكتب اسم المستخدم وكلمة السر الأول')
      return
    }

    setLoading(true)
    setError('')

    try {
      const pinCandidate = normalizePin(password)
      const shouldTryPinFirst = /^\d{4,6}$/.test(pinCandidate)

      if (looksLikeAdmin) {
        if (shouldTryPinFirst) {
          try {
            await handleAdminLogin()
          } catch {
            // على الموبايل الجديد قد لا تتوفر جلسة Supabase Auth أو قد يفشل مسار الإيميل.
            // في هذه الحالة نجرب نفس حساب الإدارة عبر rider_pin_login بشكل آمن.
            await handleManagerPinLogin()
          }
        } else {
          await handleAdminLogin()
        }
      } else {
        await handleRiderLogin()
      }
    } catch (err: any) {
      const msg = err?.message ?? ''
      if (msg.includes('PIN غير صحيح') || msg.includes('wrong_pin')) {
        setError('PIN غير صحيح')
      } else if (msg.includes('Invalid login') || msg.includes('invalid_credentials')) {
        setError('اسم المستخدم أو كلمة السر مش صح')
      } else if (msg.includes('Email not confirmed')) {
        setError('الإيميل محتاج تأكيد. كلم الإدارة.')
      } else if (msg.includes('User not found')) {
        setError('المستخدم مش موجود')
      } else {
        setError(msg || 'حصلت مشكلة في تسجيل الدخول. كلم الإدارة.')
      }
    } finally {
      setLoading(false)
    }
  }

  if (checkingSession) {
    return <div role="status" dir="rtl" className="flex min-h-screen items-center justify-center bg-[#061827] p-4 font-bold text-white">جاري استعادة جلسة الدليفري...</div>
  }

  return (
    <>
    <PwaInstallPrompt />
    <div className="min-h-screen bg-gradient-to-b from-[#061827] to-[#0a2540] p-4" dir="rtl">
      <div className="mx-auto flex min-h-screen max-w-6xl items-center justify-center">
        <div className="grid w-full overflow-hidden rounded-[2rem] bg-white shadow-2xl md:grid-cols-[0.95fr_1.05fr]">

          <div className="hidden bg-gradient-to-br from-[#051827] to-[#0E5A5F] p-8 text-white md:flex md:flex-col md:justify-between">
            <div>
              <img src="/logo.png" alt="صيدليات دواء"
                className="h-24 w-24 rounded-3xl bg-white object-contain p-2 shadow-xl" />
              <h1 className="mt-8 text-4xl font-black">Dawaa Delivery</h1>
              <p className="mt-3 max-w-md text-lg text-teal-50">
                دفتر دليفري إلكتروني ذكي — أوردرات، مشاوير، حوافز، مطابقة فواتير.
              </p>
            </div>
            <div className="rounded-3xl bg-white/10 p-4 text-sm text-teal-50">
              الدليفري يدخل باسم الدخول والرقم السري من الإدارة.<br />
              الإدارة: اكتب dr.moaz والـ PIN أو الإيميل وكلمة السر.
            </div>
          </div>

          <div className="p-6 sm:p-10">
            <div className="mb-8 text-center">
              <img src="/logo.png" alt="صيدليات دواء"
                className="mx-auto h-24 w-24 rounded-3xl object-contain shadow-sm" />
              <h2 className="mt-4 text-3xl font-black text-[#061827]">
                {looksLikeAdmin ? 'دخول الإدارة' : 'دخول الدليفري'}
              </h2>
              <p className="mt-2 font-bold text-slate-500">
                {looksLikeAdmin ? 'اكتب dr.moaz أو د معاذ والـ PIN أو الإيميل وكلمة السر' : 'اكتب اسم الدخول والرقم السري اللي استلمته من الإدارة'}
              </p>
            </div>

            {canRetry && (
              <div className="mb-4 rounded-2xl bg-amber-50 p-3 text-sm font-bold text-amber-950" role="status">
                تعذّر التحقق من جلسة المندوب المحفوظة. راجع الاتصال وحاول تاني.
                <button type="button" disabled={loading} onClick={retry} className="mt-2 block w-full rounded-xl bg-teal-700 p-3 text-white">
                  إعادة التحقق من الجلسة
                </button>
              </div>
            )}
            <form onSubmit={handleSubmit} className="space-y-5">
              <div>
                <label className="dawaa-label">
                  {looksLikeAdmin ? 'البريد الإلكتروني / اسم الإدارة' : 'اسم الدخول'}
                </label>
                <div className="relative">
                  <User size={16} className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400" />
                  <input
                    type="text"
                    value={username}
                    onChange={e => { setUsername(e.target.value); setError('') }}
                    className="dawaa-input pr-9 text-right"
                    placeholder={looksLikeAdmin ? 'مثال: dr.moaz أو د معاذ' : 'مثال: AHMD.ALBTL'}
                    disabled={loading}
                    autoCapitalize="none"
                    autoCorrect="off"
                  />
                </div>
              </div>

              <div>
                <label className="dawaa-label">
                  {looksLikeAdmin ? 'PIN أو كلمة السر' : 'الرقم السري (٤ إلى ٨ أرقام)'}
                </label>
                <div className="relative">
                  <Lock size={16} className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400" />
                  <input
                    type={showPwd ? 'text' : 'password'}
                    value={password}
                    onChange={e => {
                      const next = looksLikeAdmin ? e.target.value : pinInput(e.target.value)
                      setPassword(next)
                      setError('')
                    }}
                    className={`dawaa-input pr-9 pl-10 ${looksLikeAdmin ? 'text-right' : 'text-center text-2xl font-black tracking-[0.3em]'}`}
                    placeholder={looksLikeAdmin ? '••••••' : '••••'}
                    disabled={loading}
                    inputMode={looksLikeAdmin ? 'text' : 'numeric'}
                    autoComplete="current-password"
                  />
                  <button type="button" onClick={() => setShowPwd(!showPwd)}
                    className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600">
                    {showPwd ? <EyeOff size={16} /> : <Eye size={16} />}
                  </button>
                </div>
              </div>

              {error && (
                <div className="flex items-center gap-2 rounded-xl bg-rose-50 p-3">
                  <AlertCircle size={16} className="flex-shrink-0 text-rose-500" />
                  <p className="text-sm font-bold text-rose-700">{error}</p>
                </div>
              )}

              <button type="submit" disabled={loading}
                className="dawaa-btn-primary w-full bg-[#008E92] hover:bg-[#05777B] disabled:opacity-60">
                {loading
                  ? <span className="flex items-center justify-center gap-2">
                      <span className="h-4 w-4 animate-spin rounded-full border-2 border-white border-t-transparent" />
                      جاري الدخول...
                    </span>
                  : 'دخول 🚀'}
              </button>
            </form>

            <p className="mt-6 text-center text-xs font-bold text-slate-400">
              الدليفري يدخل بالرقم السري من الإدارة من غير تغيير. الإدارة تدخل بـ dr.moaz أو د معاذ أو الإيميل وكلمة السر.
            </p>
          </div>
        </div>
      </div>
    </div>
    </>
  )
}
