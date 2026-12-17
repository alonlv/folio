import { randomBytes } from 'node:crypto'

const callbackPath = '/api/auth/google/callback'
const randomId = () => randomBytes(32).toString('base64url')

// Single-instance, short-lived storage. Never retain Google access or refresh tokens.
function store(ttl) {
  const entries = new Map()
  setInterval(() => {
    for (const [key, item] of entries) if (item.until <= Date.now()) entries.delete(key)
  }, 60000).unref()
  return {
    put(value) {
      if (entries.size >= 10000) return
      const key = randomId()
      entries.set(key, { value, until: Date.now() + ttl })
      return key
    },
    get(key) {
      const item = entries.get(key)
      if (item && item.until > Date.now()) return item.value
    },
    remove(key) { entries.delete(key) },
  }
}

export async function installAuth(app, env = process.env) {
  app.use('/api/auth', (_req, res, next) => {
    res.set('Cache-Control', 'no-store')
    next()
  })
  if (env.GOOGLE_AUTH_ENABLED?.trim().toLowerCase() !== 'true') {
    app.get('/api/auth/session', (_req, res) => res.json({ enabled: false }))
    return
  }

  for (const key of ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'APP_ORIGIN']) {
    if (!env[key]?.trim()) throw new Error(key + ' is required when GOOGLE_AUTH_ENABLED=true')
  }
  const url = new URL(env.APP_ORIGIN)
  const secure = url.protocol === 'https:'
  if (url.origin !== env.APP_ORIGIN.replace(/\/$/, '') ||
      (!secure && !(url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)))) {
    throw new Error('APP_ORIGIN must be an HTTPS origin or a local HTTP origin')
  }
  const oidc = await import('openid-client')
  const { parse } = await import('cookie')
  const config = new oidc.Configuration({
    issuer: 'https://accounts.google.com',
    authorization_endpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
    token_endpoint: 'https://oauth2.googleapis.com/token',
    jwks_uri: 'https://www.googleapis.com/oauth2/v3/certs',
  }, env.GOOGLE_CLIENT_ID, env.GOOGLE_CLIENT_SECRET)
  oidc.enableNonRepudiationChecks(config)
  const cookie = { httpOnly: true, secure, sameSite: 'lax', path: '/' }
  const prefix = secure ? '__Host-folio-' : 'folio-'
  const flow = prefix + 'login'
  const session = prefix + 'session'
  const read = (req, name) => parse(req.headers.cookie ?? '')[name]
  const loginTTL = 10 * 60_000
  const sessionTTL = 8 * 3600_000
  const logins = store(loginTTL)
  const sessions = store(sessionTTL)

  app.get('/api/auth/session', (req, res) => {
    res.json({ enabled: true, user: sessions.get(read(req, session)) ?? null })
  })

  app.get('/api/auth/google', async (req, res) => {
    if (req.get('sec-fetch-site') === 'cross-site') return res.sendStatus(403)
    const verifier = oidc.randomPKCECodeVerifier()
    const state = oidc.randomState()
    const nonce = oidc.randomNonce()
    const redirect = oidc.buildAuthorizationUrl(config, {
      redirect_uri: url.origin + callbackPath, scope: 'openid email', state, nonce,
      code_challenge: await oidc.calculatePKCECodeChallenge(verifier), code_challenge_method: 'S256',
    })
    logins.remove(read(req, flow))
    const key = logins.put({ state, nonce, verifier })
    if (!key) return res.sendStatus(503)
    res.cookie(flow, key, { ...cookie, maxAge: loginTTL }).redirect(redirect.href)
  })

  app.get(callbackPath, async (req, res) => {
    const key = read(req, flow)
    const login = logins.get(key)
    const failed = () => res.status(400).type('text').send('Sign-in did not finish. Close this tab and try again in Folio.')
    if (!login || req.query.state !== login.state) return failed()
    logins.remove(key)
    res.clearCookie(flow, cookie)
    try {
      const callback = new URL(url.origin + callbackPath)
      callback.search = new URL(req.originalUrl, url.origin).search
      const tokens = await oidc.authorizationCodeGrant(config, callback, {
        pkceCodeVerifier: login.verifier, expectedState: login.state, expectedNonce: login.nonce,
      })
      const claims = tokens.claims()
      if (!claims?.sub || claims.email_verified !== true || typeof claims.email !== 'string') return failed()
      sessions.remove(read(req, session))
      const id = sessions.put({ id: claims.sub, email: claims.email })
      if (!id) return res.sendStatus(503)
      res.cookie(session, id, { ...cookie, maxAge: sessionTTL })
      res.type('html').send('<!doctype html><title>Folio</title><p>Signed in. You can close this tab and return to Folio.</p><script src="/auth-complete.js"></script>')
    } catch {
      failed()
    }
  })

  app.post('/api/auth/logout', (req, res) => {
    if (req.get('origin') !== url.origin) return res.sendStatus(403)
    sessions.remove(read(req, session))
    logins.remove(read(req, flow))
    res.clearCookie(flow, cookie).clearCookie(session, cookie).sendStatus(204)
  })
}
