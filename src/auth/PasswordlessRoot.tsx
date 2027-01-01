/**
 * The store apps' auth bridge: the counterpart of `./Auth0Root`, loaded in its
 * place by `AppRoot` and reporting the same {@link AuthValue} upward. Renders
 * nothing but the sign-in dialog.
 */
import { useEffect, useState, useSyncExternalStore } from 'react'
import { settleReplacedAccount } from '@/sync/accountDeletion'
import type { SyncConfig } from './authConfig'
import type { AuthValue } from './authContext'
import { createPasswordlessClient } from './passwordlessClient'
import { SignInDialog } from './SignInDialog'

export default function PasswordlessRoot({
  config,
  onValue,
}: {
  config: SyncConfig
  onValue: (value: AuthValue) => void
}) {
  const [client] = useState(() => createPasswordlessClient(config, settleReplacedAccount))
  const session = useSyncExternalStore(client.subscribe, client.getSession)
  const [dialogOpen, setDialogOpen] = useState(false)

  const userId = session?.userId ?? null
  const email = session?.email ?? null
  const needsSignIn = session?.needsSignIn === true

  useEffect(() => {
    onValue({
      isConfigured: true,
      isLoading: false,
      isAuthenticated: userId !== null,
      userId,
      email,
      login: () => setDialogOpen(true),
      // Callers clear the account's rounds first, as they do in the browser.
      logout: client.signOut,
      endSession: async () => client.signOut(),
      needsSignIn,
      getToken: client.getToken,
    })
  }, [client, onValue, userId, email, needsSignIn])

  if (!dialogOpen) return null
  return (
    <SignInDialog
      initialEmail={email ?? ''}
      onClose={() => setDialogOpen(false)}
      onSend={client.sendCode}
      onVerify={client.verifyCode}
    />
  )
}
