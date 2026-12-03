import assert from 'node:assert/strict'
import { it } from 'node:test'
import {
  THREAD_DELETE_CONFIRM_MS,
  activateThreadDelete,
  cancelThreadDelete,
} from '../app/utils/thread-delete-confirm.ts'

it('arms on the first click and submits only once on the second click', () => {
  const armed = activateThreadDelete(undefined, 'one', 100, true)
  assert.deepEqual(armed, {
    phase: 'armed',
    id: 'one',
    expiresAt: 100 + THREAD_DELETE_CONFIRM_MS,
  })
  const deleting = activateThreadDelete(armed, 'one', 200, true)
  assert.deepEqual(deleting, { phase: 'deleting', id: 'one' })
  assert.equal(activateThreadDelete(deleting, 'one', 210, true), deleting)
  assert.equal(activateThreadDelete(deleting, 'two', 220, true), deleting)
  assert.equal(cancelThreadDelete(deleting), deleting)
})

it('replaces confirmation when another thread is clicked', () => {
  const first = activateThreadDelete(undefined, 'one', 100, true)
  const second = activateThreadDelete(first, 'two', 200, true)
  assert.deepEqual(second, {
    phase: 'armed',
    id: 'two',
    expiresAt: 200 + THREAD_DELETE_CONFIRM_MS,
  })
  assert.equal(activateThreadDelete(second, 'one', 300, true).phase, 'armed')
})

it('treats an activation at or after the pointer timeout as a fresh first click', () => {
  const start = 100
  const armed = activateThreadDelete(undefined, 'one', start, true)
  const deadline = start + THREAD_DELETE_CONFIRM_MS
  assert.equal(activateThreadDelete(armed, 'one', deadline - 1, true).phase, 'deleting')
  assert.deepEqual(activateThreadDelete(armed, 'one', deadline, true), {
    phase: 'armed',
    id: 'one',
    expiresAt: deadline + THREAD_DELETE_CONFIRM_MS,
  })
})

it('keeps keyboard confirmation armed until canceled or activated again', () => {
  const armed = activateThreadDelete(undefined, 'one', 100, false)
  assert.deepEqual(activateThreadDelete(armed, 'one', 60_000, false), {
    phase: 'deleting',
    id: 'one',
  })
  const canceled = cancelThreadDelete(armed)
  assert.equal(canceled, undefined)
  assert.equal(activateThreadDelete(canceled, 'one', 60_000, false).phase, 'armed')
})
