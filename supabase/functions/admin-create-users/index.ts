// Creates student and staff sign-in accounts in bulk. Public sign-up is off, so this is the only way
// accounts are added from the app. Only the IT administrator, signed in with two-step verification, may call it.
// Every account gets the same starting password and must replace it at first sign-in.
import { createClient } from 'npm:@supabase/supabase-js@2'

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}
const EMAIL = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/
const MAX_USERS = 500

type Result = { email: string; status: 'created' | 'exists' | 'no_record' | 'parent' | 'invalid' | 'error'; message?: string }

function reply(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } })
}

function tokenClaims(token: string): Record<string, unknown> {
  try {
    const part = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')
    return JSON.parse(atob(part.padEnd(Math.ceil(part.length / 4) * 4, '=')))
  } catch {
    return {}
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })
  if (req.method !== 'POST') return reply({ error: 'Use POST.' }, 405)

  const url = Deno.env.get('SUPABASE_URL')!
  const authHeader = req.headers.get('Authorization') ?? ''
  const token = authHeader.replace(/^Bearer\s+/i, '')
  const caller = createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!, {
    global: { headers: { Authorization: authHeader } },
    auth: { persistSession: false },
  })

  // getUser checks the token with the auth server; only then are its claims trusted.
  const { data: userData } = await caller.auth.getUser(token)
  const user = userData?.user
  if (!user) return reply({ error: 'Your session has ended. Sign in again.' }, 401)
  const { data: profile } = await caller.from('profiles').select('role').eq('id', user.id).maybeSingle()
  if (profile?.role !== 'admin' || tokenClaims(token).aal !== 'aal2')
    return reply({ error: 'Only the IT administrator, signed in with two-step verification, can add users.' }, 403)

  let body: { emails?: unknown; password?: unknown }
  try {
    body = await req.json()
  } catch {
    return reply({ error: 'The request was not valid JSON.' }, 400)
  }
  const password = typeof body.password === 'string' ? body.password : ''
  if (password.length < 8 || password.length > 72)
    return reply({ error: 'The default password must be 8 to 72 characters.' }, 400)
  if (!Array.isArray(body.emails) || body.emails.length === 0)
    return reply({ error: 'Add at least one email address.' }, 400)
  const emails = [...new Set(body.emails.filter((e): e is string => typeof e === 'string').map((e) => e.trim().toLowerCase()))]
  if (emails.length > MAX_USERS) return reply({ error: `Add at most ${MAX_USERS} users at a time.` }, 400)

  const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } })
  const valid = emails.filter((e) => EMAIL.test(e))
  // shortcut: matches stored emails exactly in lower case (seed and imports store them lower case); use a lower() RPC if mixed-case records appear.
  const [students, staff, parents] = await Promise.all([
    admin.from('students').select('email').in('email', valid),
    admin.from('staff').select('email').in('email', valid),
    admin.from('consents').select('parent_email').in('parent_email', valid),
  ])
  const lookupError = students.error ?? staff.error ?? parents.error
  if (lookupError) return reply({ error: lookupError.message }, 500)
  const known = new Set([...(students.data ?? []), ...(staff.data ?? [])].map((r) => r.email.toLowerCase()))
  const parentEmails = new Set((parents.data ?? []).map((r) => r.parent_email.toLowerCase()))

  const results: Result[] = []
  for (const email of emails) {
    if (!EMAIL.test(email)) results.push({ email, status: 'invalid', message: 'Not an email address.' })
    else if (!known.has(email))
      results.push(
        parentEmails.has(email)
          ? { email, status: 'parent', message: 'Parents sign in with an email link, not a password.' }
          : { email, status: 'no_record', message: 'No student or staff record has this email.' },
      )
    else {
      const { data, error } = await admin.auth.admin.createUser({
        email,
        password,
        email_confirm: true,
        user_metadata: { must_change_password: true },
      })
      if (error)
        results.push(
          /already|registered|exists/i.test(error.message)
            ? { email, status: 'exists', message: 'Already has an account.' }
            : { email, status: 'error', message: error.message },
        )
      else {
        results.push({ email, status: 'created' })
        await admin.from('audit_log').insert({
          actor: user.id,
          actor_email: user.email,
          table_name: 'accounts',
          row_id: data.user.id,
          action: 'insert',
          new: { email, created_by: 'bulk add', must_change_password: true },
        })
      }
    }
  }
  return reply({ results })
})
