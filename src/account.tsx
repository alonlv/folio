import { useEffect, useState } from 'react'
import { usePreferences } from './preferences'

type Session = { enabled: boolean; user?: { email: string } | null }

export function Account() {
  const { t } = usePreferences()
  const [session, setSession] = useState<Session>()
  const [error, setError] = useState(false)

  useEffect(() => {
    let controller: AbortController
    async function refresh() {
      controller?.abort()
      controller = new AbortController()
      try {
        const response = await fetch('/api/auth/session', { signal: controller.signal })
        if (response.ok) setSession(await response.json())
      } catch {
        // Settings and local PDF tools also work without a backend.
      }
    }
    void refresh()
    window.addEventListener('focus', refresh)
    return () => {
      controller.abort()
      window.removeEventListener('focus', refresh)
    }
  }, [])

  async function logout() {
    try {
      const response = await fetch('/api/auth/logout', { method: 'POST' })
      if (!response.ok) throw new Error()
      setSession({ enabled: true })
      setError(false)
    } catch {
      setError(true)
    }
  }

  if (!session?.enabled) return null
  return <div className="field">
    {t('Account')}
    {session.user ? <>
      <bdi style={{ overflowWrap: 'anywhere' }}>{session.user.email}</bdi>
      <button className="button secondary" type="button" onClick={logout}>{t('Sign out')}</button>
      {error && <span role="alert">{t('Could not sign out. Please try again.')}</span>}
    </> : <a className="button secondary" href="/api/auth/google" target="_blank" rel="noopener noreferrer">
      {t('Sign in with Google')}
    </a>}
  </div>
}
