import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { restoreRiderSession, validateStoredRiderSession } from '../lib/auth'

function hasSavedRider() {
  const s = restoreRiderSession()
  return s?.role === 'rider' && !!s.session_token
}

// Both the general login and the PWA entry must validate the existing token.
// A connection error should offer a retry, never a second PIN request by itself.
export function useRiderResume() {
  const navigate = useNavigate()
  const [checkingSession, setChecking] = useState(hasSavedRider)
  const [canRetry, setCanRetry] = useState(false)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (!hasSavedRider()) {
      setChecking(false)
      return
    }
    let active = true
    const finish = () => {
      if (!active) return
      active = false
      setCanRetry(hasSavedRider())
      setChecking(false)
    }
    const timer = setTimeout(finish, 10000)
    void validateStoredRiderSession().then(session => {
      if (!active) return
      if (session?.rider_id && session.role === 'rider' &&
          session.session_token && session.session_token === restoreRiderSession()?.session_token) {
        active = false
        navigate('/rider', { replace: true })
      }
    }).catch(() => undefined).finally(() => {
      clearTimeout(timer)
      finish()
    })
    return () => { active = false; clearTimeout(timer) }
  }, [navigate, attempt])
  return {
    checkingSession,
    canRetry,
    retry: () => { setCanRetry(false); setChecking(true); setAttempt(previous => previous + 1) },
  }
}
