// Execute the actual login handlers without a browser, network or live credentials.
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import ts from 'typescript'

function load(path, imports) {
  const source = readFileSync(path, 'utf8').replaceAll('import.meta.env.', '({}).')
  const { outputText } = ts.transpileModule(source, {
    fileName: path,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX,
    },
  })
  const exports = {}
  function resolve(name) {
    assert.ok(name in imports, 'Unexpected module in the login flow: ' + name)
    return imports[name]
  }
  new Function('exports', 'require', 'localStorage', 'navigator', outputText)(
    exports, resolve, imports.storage, { userAgent: 'test', onLine: true },
  )
  return exports
}

function elements(root, tag) {
  if (!root || typeof root !== 'object') return []
  if (Array.isArray(root)) return root.flatMap(item => elements(item, tag))
  if (root.props?.open === false) return []
  return [...(root.type === tag ? [root.props] : []), ...elements(root.props?.children, tag)]
}

function createApp() {
  const values = new Map()
  const calls = []
  const routes = []
  const notices = []
  let result
  let states = [], effects = [], first, cursor, component
  const jsx = (type, props) => ({ type, props })
  const imports = {
    storage: {
      setItem: (k, v) => values.set(k, v), getItem: k => values.get(k) ?? null,
      removeItem: k => values.delete(k),
    },
    react: {
      useState(initial) {
        const i = cursor++
        if (first) states[i] = typeof initial === 'function' ? initial() : initial
        return [states[i], value => { states[i] = typeof value === 'function' ? value(states[i]) : value }]
      },
      useEffect(fn) { if (first) effects.push(fn) },
      useMemo(fn) { return fn() },
    },
    'react/jsx-runtime': { jsx, jsxs: jsx },
    'react-router-dom': { useNavigate: () => path => routes.push(path) },
    'lucide-react': {},
    sonner: { toast: { success: message => notices.push(message) } },
    '../components/PwaInstallPrompt': {},
    './deviceBinding': { getOrCreateDeviceId: () => 'test-phone', getDeviceLabel: () => 'test' },
    './supabase': { supabase: { rpc: async (name, params) => { calls.push({ name, params }); return result } } },
  }
  imports['../lib/supabase'] = imports['./supabase']
  imports['./riderPin'] = imports['../lib/riderPin'] = load('src/lib/riderPin.ts', imports)
  imports['../lib/permissions'] = load('src/lib/permissions.ts', imports)
  const auth = imports['../lib/auth'] = load('src/lib/auth.ts', imports)
  function render() {
    cursor = 0
    const tree = component()
    first = false
    return tree
  }
  return {
    routes, notices, calls, auth, values, imports, render,
    reply(data) { result = { data } },
    async mount(page) {
      first = true
      states = []
      effects = []
      component = load('src/pages/' + page + '.tsx', imports).default
      render()
      effects.forEach(fn => fn())
      await new Promise(resolve => setImmediate(resolve))
    },
    async submit() {
      const fields = elements(render(), 'input')
      assert.equal(fields.length, 2)
      fields[0].onChange({ target: { value: 'مندوب تجريبي' } })
      fields[1].onChange({ target: { value: '٠١٢٣' } })
      await elements(render(), 'form')[0].onSubmit({ preventDefault() {} })
    },
  }
}

const rider = {
  success: true, role: 'rider', rider_id: 'r', account_id: 'a', rider_name: 'مندوب تجريبي',
  branch_id: 'b', session_token: 'test-session', must_change_pin: true,
}

for (const page of ['RiderLogin', 'Login']) {
  test(page + ' goes straight to the rider dashboard despite a stale rotation flag', async () => {
    const app = createApp()
    app.reply(rider)
    await app.mount(page)
    await app.submit()
    assert.deepEqual(app.routes, ['/rider'])
    assert.deepEqual(app.calls.map(call => call.name), ['rider_pin_login'])
    assert.equal(app.calls[0].params.p_pin, '0123')
    assert.equal(app.calls[0].params.p_device_id, 'test-phone')
    assert.equal(app.auth.restoreRiderSession().must_change_pin, false)
    assert.equal(app.auth.restoreRiderSession().session_token, rider.session_token)
  })
  test(page + ' does not admit an incomplete, rejected or unapproved session', async () => {
    for (const response of [{ ...rider, session_token: null }, { ...rider, rider_id: null },
      { success: false, error: 'wrong_pin' }, { success: false, error: 'device_not_approved' }]) {
      const app = createApp()
      app.reply(response)
      await app.mount(page)
      await app.submit()
      assert.equal(app.routes.length, 0)
      assert.equal(app.notices.length, 0)
      assert.equal(app.auth.restoreRiderSession(), null)
    }
  })
}

test('restoring an older rider session does not open a PIN screen', async () => {
  const app = createApp()
  app.values.set('dawaa_rider_session', JSON.stringify(rider))
  app.reply({ ...rider, valid: true })
  await app.mount('RiderLogin')
  assert.deepEqual(app.routes, ['/rider'])
  assert.deepEqual(app.calls.map(call => call.name), ['rider_validate_session'])
  assert.equal(app.auth.restoreRiderSession().must_change_pin, false)
})

async function accounts() {
  const app = createApp()
  const { imports } = app
  imports['react-router-dom'].useLocation = () => ({ state: null })
  imports['../../lib/auth'] = app.auth
  imports['../../lib/riderPin'] = imports['./riderPin']
  imports['../../lib/supabase'] = imports['./supabase']
  imports['../../lib/branchUtils'] = load('src/lib/branchUtils.ts', imports)
  imports['../../components/Modal'] = { default: 'Modal', __esModule: true }
  imports['../../components/TeamAdminTabs'] = {}
  const row = { account_id: 'a', rider_id: 'r', person_name: 'مندوب تجريبي', username: 'old',
    role: 'rider', account_scope: 'rider', account_status: 'inactive', branch_id: 'b', rider_status: 'inactive' }
  imports['./supabase'].supabase.from = table => ({
    data: table === 'branches' ? [{ id: 'b', name: 'فرع الشامي' }] : [row],
    select() { return this }, order() { return this },
  })
  await app.mount('admin/RiderAccounts')
  function button(label) {
    const match = elements(app.render(), 'button').find(btn =>
      [btn.children].flat().filter(value => typeof value === 'string').join('').trim() === label)
    assert.ok(match, 'Missing action ' + label)
    return match
  }
  const fields = tag => elements(elements(app.render(), 'Modal')[0]?.children, tag)
  const fill = (field, value) => field.onChange({ target: { value } })
  return { ...app, button, fields, fill }
}

test('new rider gets one active account, an editable username and a PIN without rotation', async () => {
  const { button, fields, fill, calls, reply } = await accounts()
  button('إضافة دليفري جديد').onClick()
  fill(fields('input')[0], 'مندوب  جديد')
  assert.equal(fields('input')[1].value, 'مندوب جديد')
  assert.match(fields('input')[2].value, /^\d{4}$/)
  fill(fields('input')[1], 'old')
  assert.ok(button('إنشاء الحساب').disabled)
  fill(fields('input')[1], 'new')
  fill(fields('input')[0], 'مندوب جديد بالكامل')
  fill(fields('select')[0], 'b')
  fill(fields('input')[2], '٠١٢٣')
  reply({ success: true, rider_id: 'r2', account_id: 'a2', pin_changed: true })
  button('إنشاء الحساب').onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, 'admin_save_staff_account')
  const data = calls[0].params
  assert.equal(data.p_action, 'create')
  assert.equal(data.p_username, 'new')
  assert.equal(data.p_status, 'active')
  assert.equal(data.p_new_pin, '0123')
  assert.equal(data.p_force_change, false)
  button('إظهار الرقم').onClick()
  assert.ok(fields('b').some(field => field.children === '0123'))
})

test('profile editing and activation are separate from credential changes', async () => {
  const { button, fields, fill, calls, reply } = await accounts()
  reply({ success: true, rider_id: 'r', account_id: 'a', pin_changed: false })
  button('تعديل').onClick()
  assert.equal(fields('input').length, 2)
  fill(fields('input')[1], 'updated')
  button('حفظ التعديلات').onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls[0].params.p_username, 'updated')
  assert.equal(calls[0].params.p_status, 'inactive')
  button('تفعيل').onClick()
  assert.equal(fields('input').length, 0)
  button('تأكيد').onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls.map(call => call.params.p_action), ['edit_details', 'activate'])
  for (const { params } of calls) {
    assert.equal(params.p_new_pin, null)
    assert.equal(params.p_force_change, false)
  }
})
