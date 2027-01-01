import { useEffect, useState, type ReactNode } from 'react'
import { useNavigate } from 'react-router-dom'
import { useAuth } from '@/auth/authContext'
import { LazyFallback } from '@/components/LazyFallback'
import { forgetDeletion, isReturningToDelete } from './deletionReturn'

/**
 * Wraps the app shell. Does nothing except on the one page load described in
 * `./deletionReturn`, when it holds the shell back until the sign-in settles.
 */
export function ResumeDeletion({ children }: { children: ReactNode }) {
  const navigate = useNavigate()
  const { isLoading } = useAuth()
  const [returning] = useState(() => isReturningToDelete(window.location.search))

  useEffect(() => {
    if (!returning || isLoading) return
    forgetDeletion()
    // A sign-in that was cancelled or failed goes back too, to try again there.
    navigate('/delete-account', { replace: true })
  }, [returning, isLoading, navigate])

  return returning ? <LazyFallback /> : <>{children}</>
}
