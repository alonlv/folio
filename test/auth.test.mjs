import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import express from 'express'
import { installAuth } from '../server/auth.mjs'

async function start(t, env) {
  const app = express()
  await installAuth(app, env)
  const server = app.listen(0, '127.0.0.1')
  await new Promise(resolve => server.once('listening', resolve))
  t.after(() => server.close())
  const request = globalThis.fetch
  return (path, options = {}) => request('http://127.0.0.1:' + server.address().port + '/api/auth/' + path,
    { redirect: 'manual', ...options })
}

for (const env of [{}, { GOOGLE_AUTH_ENABLED: 'false' }, { GOOGLE_AUTH_ENABLED: 'false', APP_ORIGIN: 'invalid' }]) {
  test('optional auth ignores missing or invalid settings ' + JSON.stringify(env), async t => {
    const request = await start(t, env)
    assert.deepEqual(await (await request('session')).json(), { enabled: false })
    assert.equal((await request('google')).status, 404)
    assert.equal((await request('google/callback')).status, 404)
    assert.equal((await request('logout', { method: 'POST' })).status, 404)
  })
}

test('credentials required only when enabled', async () => {
  await assert.rejects(installAuth(express(), { GOOGLE_AUTH_ENABLED: 'true' }), /GOOGLE_CLIENT_ID/)
})

test('Google login, verified session and logout using a local OIDC fixture', async t => {
  const origin = 'https://folio.example'
  const request = await start(t, {
    GOOGLE_AUTH_ENABLED: 'true', GOOGLE_CLIENT_ID: 'test-id', GOOGLE_CLIENT_SECRET: 'test-secret', APP_ORIGIN: origin,
  })
  const login = await request('google')
  const params = new URL(login.headers.get('location')).searchParams
  assert.equal(params.get('redirect_uri'), origin + '/api/auth/google/callback')
  assert.equal(params.get('code_challenge_method'), 'S256')
  const pending = login.headers.get('set-cookie').split(';')[0]
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')
  const now = Math.floor(Date.now() / 1000)
  const header = encode({ alg: 'RS256', kid: 'test' })
  const body = encode({ iss: 'https://accounts.google.com', sub: '123', email_verified: true,
    email: 'user@example.com', nonce: params.get('nonce'), aud: 'test-id', iat: now, exp: now + 300 })
  const data = header + '.' + body
  const token = data + '.' + sign('sha256', Buffer.from(data), privateKey).toString('base64url')
  t.mock.method(globalThis, 'fetch', async url => {
    if (String(url) === 'https://www.googleapis.com/oauth2/v3/certs') {
      return Response.json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'test' }] })
    }
    assert.equal(String(url), 'https://oauth2.googleapis.com/token')
    return Response.json({ access_token: 'fixture', token_type: 'Bearer', id_token: token })
  })
  const callback = state => request('google/callback?code=fixture&state=' + state, { headers: { cookie: pending } })
  assert.equal((await callback('wrong')).status, 400)
  const response = await callback(params.get('state'))
  assert.equal(response.status, 200)
  const session = response.headers.getSetCookie().find(value => value.startsWith('__Host-folio-session='))
  assert.match(session, /HttpOnly; Secure; SameSite=Lax/)
  const cookie = session.split(';')[0]
  const user = async () => (await (await request('session', { headers: { cookie } })).json()).user
  assert.deepEqual(await user(), { id: '123', email: 'user@example.com' })
  assert.equal((await request('logout', { method: 'POST', headers: { origin, cookie } })).status, 204)
  assert.equal(await user(), null)
})
