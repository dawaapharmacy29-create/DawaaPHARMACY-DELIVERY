import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Eye, EyeOff, AlertCircle, User } from 'lucide-react'
import { loginWithPin, setRiderSession } from '../lib/auth'
import { pinInput, friendlyRiderError } from '../lib/riderPin'
import { useRiderResume } from '../hooks/useRiderResume'
import { toast } from 'sonner'

export default function RiderLogin() {
  const navigate = useNavigate()
  const [username, setUsername] = useState('')
  const [pin, setPin] = useState('')
  const [showPin, setShowPin] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const { checkingSession, canRetry, retry } = useRiderResume()

  async function handleLogin(e: React.FormEvent) {
    e.preventDefault()
    if (loading || !username.trim()) return
    if (!/^\d{4,8}$/.test(pin)) {
      setError('اكتب الرقم السري من ٤ إلى ٨ أرقام')
      return
    }
    setLoading(true)
    setError('')
    try {
      const result = await loginWithPin(username, pin)
      if (!result?.success) {
        setError(friendlyRiderError(result))
        return
      }
      if ((result.role || 'rider') !== 'rider' || !result.rider_id) {
        setError('هذه الشاشة للدليفري فقط. استخدم صفحة دخول الإدارة.')
        return
      }
      setRiderSession({ ...result, username: result.username || username.trim() })
      toast.success(`أهلاً ${result.rider_name} 👋`)
      navigate('/rider', { replace: true })
    } catch {
      setError('تعذر حفظ جلسة الدخول. تأكد من السماح بتخزين بيانات الموقع وحاول مرة أخرى.')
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
          {canRetry && (
            <div className="mb-4 rounded-2xl bg-amber-50 p-3 text-sm font-bold text-amber-950" role="status">
              تعذّر التحقق من جلسة المندوب المحفوظة. راجع الاتصال وحاول تاني.
              <button type="button" disabled={loading} onClick={retry} className="mt-2 block w-full rounded-xl bg-teal-700 p-3 text-white">
                إعادة التحقق من الجلسة
              </button>
            </div>
          )}
          <form onSubmit={handleLogin} className="space-y-5">
            {/* Username */}
            <div>
              <label className="mb-1 block text-sm font-black text-slate-700">اسم الدخول</label>
              <div className="relative">
                <User size={18} className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400" />
                <input
                  type="text"
                  value={username}
                  onChange={e => setUsername(e.target.value)}
                  className="w-full rounded-2xl border-2 border-slate-200 py-3 pr-10 pl-4 font-bold focus:border-[#008E92] focus:outline-none"
                  placeholder="اكتب اسم الدخول"
                  autoCapitalize="none"
                  autoCorrect="off"
                  autoFocus
                />
              </div>
            </div>

            {/* PIN */}
            <div>
              <label className="mb-1 block text-sm font-black text-slate-700">الرقم السري</label>
              <div className="relative">
                <input
                  type={showPin ? 'text' : 'password'}
                  value={pin}
                  onChange={e => setPin(pinInput(e.target.value))}
                  className="w-full rounded-2xl border-2 border-slate-200 py-3 pr-4 pl-10 text-center text-2xl font-black tracking-[0.5em] focus:border-[#008E92] focus:outline-none"
                  inputMode="numeric"
                  autoComplete="current-password"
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
            استخدم الرقم السري اللي استلمته من الإدارة. لو نسيته كلم مسؤول الفرع.
          </p>
        </div>
      </div>
    </div>
  )
}
