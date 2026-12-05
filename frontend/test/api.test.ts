import { afterEach, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { createApi } from '../src/lib/api.ts'

const publicApi = createApi(null, () => {})
const api = createApi('signed-in-token', () => {}, 'manager-1')
const originalFetch = globalThis.fetch
const values = new Map<string, string>()
const storage: Storage = {
  get length() { return values.size },
  clear() { values.clear() },
  getItem(key) { return values.get(key) ?? null },
  setItem(key, value) { values.set(key, String(value)) },
  removeItem(key) { values.delete(key) },
  key(index) { return [...values.keys()][index] ?? null },
}
Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true })
beforeEach(() => values.clear())
afterEach(() => { globalThis.fetch = originalFetch })

const dto = { attendeeCount: 1, isEvent: false, roomId: 'room-1', title: 'Test booking', purpose: 'Test request', startTime: '2026-11-16T02:00:00Z', endTime: '2026-11-16T03:00:00Z' }

test('preserves the API booking error so the form can explain the rejection', async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({ message: 'You already have a pending request for this time slot' }), { status: 409 })
  assert.deepEqual(await api.apiCreateBooking(dto), { ok: false, status: 409, message: 'You already have a pending request for this time slot' })
})

test('asks for a real sign-in when the booking session is rejected', async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({ message: 'Unauthorized' }), { status: 401 })
  let expired = false
  const result = await createApi('rejected-token', () => { expired = true }).apiCreateBooking(dto)
  assert.equal(expired, true)
  assert.ok(!result.ok)
  assert.match(result.message, /sign in again/i)
})

test('registration conflict cannot produce or persist a local session', async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({ message: 'Email or student code is already registered' }), { status: 409 })
  const result = await publicApi.apiRegister({ fullName: 'Test User', email: 'test@example.com', password: 'SyntheticTest123!', studentCode: '1234567 / 12345678' })
  assert.deepEqual(result, { ok: false, status: 409, message: 'Email or student code is already registered' })
  assert.equal(localStorage.getItem('tne_access_token'), null)
  assert.equal(localStorage.getItem('tne_current_user'), null)
})

test('invalid login cannot fall back to a cached user', async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({ message: 'Invalid email or password' }), { status: 401 })
  assert.deepEqual(await publicApi.apiLogin('test@example.com', 'WrongPassword123!'), { ok: false, status: 401, message: 'Invalid email or password' })
  assert.equal(localStorage.getItem('tne_access_token'), null)
})

test('a malformed authentication response cannot establish a session', async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({ user: { id: 'user-1', role: 'USER' } }), { status: 200 })
  const result = await publicApi.apiLogin('test@example.com', 'SyntheticTest123!')
  assert.equal(result.ok, false)
  assert.equal(localStorage.getItem('tne_access_token'), null)
})

test('an empty server calendar is authoritative and distinct from a failed request', async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({ bookings: [], blocks: [] }), { status: 200 })
  assert.deepEqual(await publicApi.apiGetCalendar(dto.startTime, dto.endTime), { ok: true, data: { bookings: [], blocks: [], users: [] } })
  globalThis.fetch = async () => new Response('{}', { status: 503 })
  assert.equal((await publicApi.apiGetCalendar(dto.startTime, dto.endTime)).ok, false)
})

test('sends personal mode explicitly and maps the server booking', async () => {
  let body: Record<string, unknown> = {}
  globalThis.fetch = async (_url, options) => {
    body = JSON.parse(String(options?.body))
    return new Response(JSON.stringify({ id: 'saved-booking', roomId: 'room-1', userId: 'manager-1', status: 'PENDING', kind: 'STUDENT', isEvent: false }), { status: 201 })
  }
  const result = await api.apiCreateBooking(dto)
  assert.ok(result.ok)
  const booking = result.data
  assert.equal(body.isEvent, false)
  assert.equal(booking.id, 'saved-booking')
  assert.equal(booking.status, 'PENDING')
  assert.equal(booking.kind, 'STUDENT')
  assert.equal(booking.isMine, true)
  assert.equal(booking.passCode, null)
})

test('renews an expired access token once and retries the request with the new one', async () => {
  const seen: Array<string | undefined> = []
  globalThis.fetch = async (_url, options) => {
    const auth = (options?.headers as Record<string, string>).Authorization
    seen.push(auth)
    return auth === 'Bearer fresh-token'
      ? new Response(JSON.stringify({ id: 'saved-booking', roomId: 'room-1', userId: 'u', status: 'PENDING', kind: 'STUDENT', isEvent: false }), { status: 201 })
      : new Response(JSON.stringify({ message: 'Unauthorized' }), { status: 401 })
  }
  let expired = false
  let renewals = 0
  const result = await createApi('stale-token', () => { expired = true }, 'u', async () => { renewals++; return 'fresh-token' }).apiCreateBooking(dto)
  assert.ok(result.ok)
  assert.equal(renewals, 1)
  assert.equal(expired, false)
  assert.deepEqual(seen, ['Bearer stale-token', 'Bearer fresh-token'])
})

test('signs out when the session cannot be renewed', async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({ message: 'Unauthorized' }), { status: 401 })
  let expired = false
  const result = await createApi('stale-token', () => { expired = true }, 'u', async () => null).apiCreateBooking(dto)
  assert.equal(expired, true)
  assert.equal(result.ok, false)
})

test('sends cookies with every request so the refresh cookie reaches the auth routes', async () => {
  const calls: Array<{ url: string; credentials?: RequestCredentials }> = []
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), credentials: options?.credentials })
    return new Response(JSON.stringify({ accessToken: 'a', expiresIn: 900, user: { id: 'u', email: 'u@example.com', fullName: 'U', role: 'USER' } }), { status: 200 })
  }
  assert.ok((await publicApi.apiRefresh()).ok)
  await publicApi.apiLogout()
  assert.deepEqual(calls, [
    { url: '/api/v1/auth/refresh', credentials: 'include' },
    { url: '/api/v1/auth/logout', credentials: 'include' },
  ])
})
