export const THREAD_DELETE_CONFIRM_MS = 4000

export type ThreadDeleteState =
  { phase: 'armed'; id: string; expiresAt?: number } | { phase: 'deleting'; id: string } | undefined

export function activateThreadDelete(
  state: ThreadDeleteState,
  id: string,
  now: number,
  timed: boolean,
): NonNullable<ThreadDeleteState> {
  if (state?.phase === 'deleting') return state
  if (state?.id === id && (state.expiresAt === undefined || now < state.expiresAt)) {
    return { phase: 'deleting', id }
  }
  return { phase: 'armed', id, expiresAt: timed ? now + THREAD_DELETE_CONFIRM_MS : undefined }
}

export function cancelThreadDelete(state: ThreadDeleteState): ThreadDeleteState {
  return state?.phase === 'armed' ? undefined : state
}
