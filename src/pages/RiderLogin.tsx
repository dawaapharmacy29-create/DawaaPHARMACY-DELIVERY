import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Eye, EyeOff, AlertCircle, User } from 'lucide-react'
import { setRiderSession, validateStoredRiderSession } from '../lib/auth'
import { getOrCreateDeviceId, getDeviceLabel } from '../lib/deviceBinding'
import { supabase } from '../lib/supabase'
import { toast } from 'sonner'

export default function RiderLogin() {
  const navigate = useNavigate()
  const [username, setUsername] = useState('')
  const [pin, setPin] = useState('')
  const [showPin, setShowPin] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [checkingSession, setCheckingSession] = useState(true)

  useEffect(() => {
    let active = true
    void validateStoredRiderSession().then(session => {
      if (!active) return
      if (session?.rider_id) {
        navigate('/rider', { replace: true })
      }
      setCheckingSession(false)
    })
    return () => { active = false }
  }, [navigate])

  async function handleLogin(e: React.FormEvent) {
    e.preventDefault()
    if (!username.trim() || !pin.trim()) {
      setError('ادخل username والـ PIN')
      return
    }
    setLoading(true)
    setError('')
    try {
      // ─── RPC مباشر بدون Supabase Auth ───────────────────────────────
      // نحضّر device info
      const deviceId    = getOrCreateDeviceId()
      const deviceLabel = getDeviceLabel()
      // نحوّل username: عربي كما هو، لاتيني uppercase
      const rawUsername = username.trim()
      const cleanUname  = /[\u0600-\u06FF]/.test(rawUsername) ? rawUsername : rawUsername.toUpperCase()

      // نجرب الـ signature الجديدة مع device أولاً، ثم القديمة كـ fallback
      let data: any = null
      let rpcError: any = null;

      ({ data, error: rpcError } = await supabase.rpc('rider_pin_login', {
        p_username: cleanUname,
        p_pin: pin.trim(),
        p_ip: null,
        p_ua: typeof navigator !== 'undefined' ? navigator.userAgent : null,
        p_device_id: deviceId,
        p_device_label: deviceLabel,
      }))

      // Fallback: لو الـ RPC ما بتدعمش device params بعد
      if (rpcError && (rpcError.message?.includes('argument') || rpcError.message?.includes('parameter') || rpcError.code === 'PGRST202')) {
        ;({ data, error: rpcError } = await supabase.rpc('rider_pin_login', {
          p_username: cleanUname,
          p_pin: pin.trim(),
          p_ip: null,
          p_ua: typeof navigator !== 'undefined' ? navigator.userAgent : null,
        }))
      }


      if (rpcError) {
        setError(rpcError.message || 'حصلت مشكلة في الاتصال. كلم الأدمن.')
        return
      }

      // تعامل مع data كـ object أو array
      const result = Array.isArray(data) ? data[0] : data

      if (!result) {
        setError('حصلت مشكلة في الاتصال. كلم الأدمن.')
        return
      }

      if (result.success !== true) {
        const errMap: Record<string, string> = {
          username_not_found: 'username مش موجود أو الحساب غير نشط',
          account_not_found:  'الحساب مش مفعّل. كلم الأدمن.',
          wrong_pin:          `PIN غلط${result?.attempts_left !== undefined ? ` — باقيلك ${result.attempts_left} محاولة` : ''}`,
          account_locked:     'الحساب متقفل مؤقتاً بعد محاولات كتير. استنى 15 دقيقة.',
          pin_disabled:       'PIN غير مفعّل لهذا الحساب. كلم الأدمن.',
          account_inactive:   'الحساب غير نشط. كلم الأدمن.',
        }
        const rawErr = result?.error || ''
        const errorMsg = (rawErr && errMap[rawErr]) ? errMap[rawErr] : (result?.message || result?.error || 'اسم المستخدم أو كلمة السر مش صح')
        setError(errorMsg)
        return
      }
      if (!result.session_token) {
        setError('السيرفر لم يُنشئ جلسة آمنة. طبّق Migration 59 ثم حاول مرة أخرى.')
        return
      }

      // ─── تسجيل دخول ناجح ───────────────────────────────────────────
      setRiderSession({
        account_id: result.account_id,
        rider_id: result.rider_id,
        username: result.username || cleanUname,
        rider_name: result.rider_name,
        branch_id: result.branch_id,
        branch_name: result.branch_name,
        role: result.role || 'rider',
        must_change_pin: !!result.must_change_pin,
        session_token: result.session_token || '',
        expires_at: result.expires_at || result.session_expires_at
      })


      toast.success(`أهلاً ${result.rider_name} 👋`)
      navigate('/rider')
    } catch (err: any) {
      setError('حصلت مشكلة في تسجيل الدخول. كلم الأدمن.')
    } finally {
      setLoading(false)
    }
  }

  if (checkingSession) {
    return <div className="flex min-h-screen items-center justify-center bg-[#061827]" dir="rtl"><div className="text-center text-white"><div className="mx-auto h-10 w-10 animate-spin rounded-full border-4 border-teal-400 border-t-transparent"/><p className="mt-3 text-sm font-black">جاري استعادة جلسة الدليفري...</p></div></div>
  }

  // ===== LOGIN SCREEN =====
  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-gradient-to-b from-[#061827] to-[#0a2540] p-4" dir="rtl">
      <div className="w-full max-w-sm">
        {/* Logo */}
        <div className="mb-8 text-center">
          <img src="/logo.png" className="mx-auto h-20 w-20 rounded-3xl bg-white object-contain p-2 shadow-2xl" alt="دواء" />
          <h1 className="mt-4 text-3xl font-black text-white">دخول الدليفري</h1>
          <p className="mt-1 text-sm text-teal-200">صيدليات دواء — نظام إدارة الدليفري</p>
        </div>

        <div className="rounded-3xl bg-white p-8 shadow-2xl">
          <form onSubmit={handleLogin} className="space-y-5">
            {/* Username */}
            <div>
              <label className="mb-1 block text-sm font-black text-slate-700">Username</label>
              <div className="relative">
                <User size={18} className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400" />
                <input
                  type="text"
                  value={username}
                  onChange={e => setUsername(e.target.value)}
                  className="w-full rounded-2xl border-2 border-slate-200 py-3 pr-10 pl-4 font-bold focus:border-[#008E92] focus:outline-none"
                  placeholder="ادخل username"
                  autoCapitalize="none"
                  autoCorrect="off"
                  autoFocus
                />
              </div>
            </div>

            {/* PIN */}
            <div>
              <label className="mb-1 block text-sm font-black text-slate-700">PIN</label>
              <div className="relative">
                <input
                  type={showPin ? 'text' : 'password'}
                  value={pin}
                  onChange={e => setPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  className="w-full rounded-2xl border-2 border-slate-200 py-3 pr-4 pl-10 text-center text-2xl font-black tracking-[0.5em] focus:border-[#008E92] focus:outline-none"
                  inputMode="numeric"
                  maxLength={6}
                  placeholder="••••"
                />
                <button type="button" onClick={() => setShowPin(!showPin)}
                  className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400">
                  {showPin ? <EyeOff size={18} /> : <Eye size={18} />}
                </button>
              </div>
            </div>

            {/* Error */}
            {error && (
              <div className="flex items-center gap-2 rounded-xl bg-rose-50 p-3">
                <AlertCircle size={16} className="text-rose-500 flex-shrink-0" />
                <p className="text-sm font-bold text-rose-700">{error}</p>
              </div>
            )}

            {/* Submit */}
            <button
              type="submit"
              disabled={loading || !username.trim() || pin.length < 4}
              className="w-full rounded-2xl bg-[#008E92] py-4 text-lg font-black text-white shadow-lg hover:bg-[#05777B] disabled:opacity-50 transition-colors"
            >
              {loading ? (
                <span className="flex items-center justify-center gap-2">
                  <svg className="h-5 w-5 animate-spin" viewBox="0 0 24 24" fill="none">
                    <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"/>
                    <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8z"/>
                  </svg>
                  جاري الدخول...
                </span>
              ) : 'دخول'}
            </button>
          </form>

          <p className="mt-6 text-center text-xs text-slate-400">
            نسيت الـ PIN؟ كلم مسؤول الفرع
          </p>
        </div>
      </div>
    </div>
  )
}
