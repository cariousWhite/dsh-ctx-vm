// Configuration for dsh-ctx-vm, rendered on the bundle's own page in Plugins →
// dsh-ctx-vm, between its description and its rows.
//
// The slot is `plugins.bundle.config`, keyed by the bundle package name. It is
// passed `{ view: 'page' }` only — no `form` — so this module resolves the entry
// through the `configForms` service. Both shapes are supported anyway: a real
// `ConfigForm` (subscribe/getSnapshot) and the `ConfigPageForm` wrapper
// (`{ state, mutate }`) the plugin manager builds for row pages, because DSH
// passes either one depending on the slot.
window.__ModuleLoader__.load({
  id: 'dsh-ctx-vm',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Volatile fields, in reading order: [path, label, kind, hint, options]. */
    const FIELDS = [
      [['fold', 'apply'], '启用折页', 'boolean', '唯一允许写入会话日志的开关'],
      [['fold', 'consolidateTokens'], 'Zone 1 巩固阈值', 'number', '目录超过此 token 数后并入折页'],
      [['zone', 'tailTurns'], '保护轮数', 'number', '最近 N 轮永不折叠'],
      [['zone', 'retainTokens'], '保护 token 下限', 'number', '最近内容至少保留这么多'],
      [['cadoc', 'minBatchTokens'], '最小折页批量', 'number', '低于此节省量不折页'],
      [['cadoc', 'absoluteRotCap'], '上下文腐化上限', 'number', 'token；超过即强制折页'],
      [['cadoc', 'contextWindowRatio'], '窗口占用比例', 'number', '0–1，与上限取较小值'],
      [['cadoc', 'residualTurns'], '预期剩余轮数', 'number', '0 = 自动，按会话累计请求数推算；正数则固定'],
      [['cadoc', 'cachePriceRatio'], '缓存读价格比', 'number', '缓存读价 / 新输入价'],
      [['objectify', 'enabled'], '工具结果外置', 'boolean', '大结果换成对象卡片'],
      [['objectify', 'minBytes'], '外置字节阈值', 'number', ''],
      [['objectify', 'exemptReadMaxBytes'], 'read 免外置上限', 'number', '首次 read 保持原文的字节数'],
      [['store', 'maxBytes'], '归档容量上限', 'number', '字节；0 关闭回收'],
      [['store', 'highWatermark'], '清理触发水位', 'number', '越过这个比例才回收，默认 0.9'],
      [['store', 'lowWatermark'], '清理目标水位', 'number', '回收把用量压回这个比例，默认 0.8'],
      [['dedupe', 'enabled'], '重复读拦截', 'boolean', '相同内容第二次读折叠成一行'],
      [['logging'], '日志级别', 'select', '', ['silent', 'error', 'info', 'debug']],
    ]

    /** The `configForms` service, captured in apply(). */
    let forms = null
    /** Re-resolver installed by apply(); the service may arrive after it runs. */
    let resolveFormsImpl = () => null
    /** Notified when the optional service arrives, is replaced, or goes away. */
    const listeners = new Set()
    const setForms = (value) => {
      forms = value
      for (const listener of listeners) listener()
    }
    const subscribeForms = (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }

    /** Namespace is the profile entry id, not the package name. */
    const NS = 'ctx-vm'
    const PKG = 'dsh-ctx-vm'

    const read = (value, path) => path.reduce((acc, key) => (acc === null || acc === undefined ? undefined : acc[key]), value)

    const style = {
      wrap: { display: 'flex', flexDirection: 'column', gap: '18px', maxWidth: '720px' },
      group: { display: 'flex', flexDirection: 'column', gap: '10px' },
      row: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '16px' },
      label: { display: 'flex', flexDirection: 'column', gap: '2px' },
      name: { fontSize: '13px' },
      hint: { fontSize: '11px', opacity: 0.6 },
      input: { width: '120px', padding: '4px 8px', fontSize: '13px' },
      note: { fontSize: '12px', opacity: 0.75, lineHeight: 1.5 },
      error: { fontSize: '12px', color: '#d9534f', lineHeight: 1.5 },
      ok: { fontSize: '12px', color: '#3c9a5f' },
      bar: { display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' },
      button: { padding: '5px 16px', fontSize: '13px', cursor: 'pointer' },
      link: { padding: '5px 12px', fontSize: '13px', cursor: 'pointer', background: 'none', border: 'none', opacity: 0.75 },
    }

    /** Which interface a form object exposes. */
    function shapeOf(value) {
      if (value === null || typeof value !== 'object') return 'none'
      if (typeof value.subscribe === 'function' && typeof value.getSnapshot === 'function') return 'store'
      if (typeof value.mutate === 'function' && value.state !== undefined) return 'page'
      return 'none'
    }

    function describeNamespaces() {
      try {
        const described = forms?.describe?.()
        const snapshot = typeof described?.getSnapshot === 'function' ? described.getSnapshot() : described
        const list = snapshot?.view?.namespaces ?? snapshot?.namespaces ?? []
        return list.map((row) => row.ns)
      } catch (error) {
        return [`读取失败：${String(error)}`]
      }
    }

    /** Reject values the schema would refuse, so a save is not sent to fail. */
    function validate(path, value) {
      if (value === undefined) return null
      const key = path.join('.')
      if (key === 'logging') return ['silent', 'error', 'info', 'debug'].includes(value) ? null : '取值不合法'
      if (key === 'fold.apply' || key === 'objectify.enabled' || key === 'dedupe.enabled') return null
      const parsed = Number(value)
      if (!Number.isFinite(parsed)) return '必须是数字'
      if (parsed < 0) return '不能为负数'
      if (key === 'cadoc.contextWindowRatio' && (parsed < 0.05 || parsed > 1)) return '必须在 0.05–1 之间'
      if (key === 'cadoc.cachePriceRatio' && (parsed <= 0 || parsed > 1)) return '必须在 0–1 之间'
      return null
    }

    function Field(props) {
      const { path, label, kind, hint, options, raw, stored, invalid, disabled, onChange } = props
      const key = path.join('.')
      const dirty = raw !== undefined
      // A staged raw value wins over the stored one, including for checkboxes:
      // reading `stored` here would leave the box stuck on its old value.
      const shown =
        kind === 'boolean'
          ? raw !== undefined
            ? raw === true
            : stored === true
          : raw !== undefined
            ? raw
            : stored === undefined
              ? ''
              : String(stored)

      let control
      if (kind === 'boolean') {
        control = h('input', {
          type: 'checkbox',
          checked: shown,
          disabled,
          onChange: (event) => onChange(path, event.target.checked),
        })
      } else if (kind === 'select') {
        control = h(
          'select',
          { style: style.input, value: shown, disabled, onChange: (event) => onChange(path, event.target.value) },
          (options ?? []).map((option) => h('option', { key: option, value: option }, option)),
        )
      } else {
        // The draft keeps the raw text so a half-typed number never snaps back.
        control = h('input', {
          type: 'text',
          inputMode: kind === 'number' ? 'decimal' : undefined,
          style: style.input,
          value: shown,
          disabled,
          onChange: (event) => onChange(path, event.target.value),
        })
      }

      return h(
        'div',
        { style: style.row, key },
        h(
          'div',
          { style: style.label },
          h('span', { style: { ...style.name, fontWeight: dirty ? 600 : 400 } }, label),
          hint ? h('span', { style: style.hint }, hint) : null,
          h('span', { style: style.hint }, key),
          invalid ? h('span', { style: style.error }, invalid) : null,
        ),
        control,
      )
    }

    /** Pure form: staged raw text, one save, values from the caller's snapshot. */
    function ConfigFormView(props) {
      const { snapshot, mutate } = props
      const [draft, setDraft] = React.useState({})
      const [status, setStatus] = React.useState(null)
      const [saving, setSaving] = React.useState(false)

      const onChange = (path, value) => {
        setStatus(null)
        setDraft((current) => ({ ...current, [path.join('.')]: value }))
      }

      const discard = () => {
        setDraft({})
        setStatus(null)
      }

      const value = snapshot?.value
      const ready = snapshot?.status === 'ready'
      const writable = snapshot?.writable !== false

      /** Draft entries parsed into path ops, plus the first validation error. */
      const entries = Object.entries(draft).map(([key, raw]) => {
        const path = key.split('.')
        const kind = FIELDS.find((field) => field[0].join('.') === key)?.[2] ?? 'number'
        let parsed
        if (kind === 'boolean' || kind === 'select') parsed = raw
        else if (typeof raw === 'string' && raw.trim() === '') parsed = undefined
        else parsed = kind === 'number' ? Number(raw) : raw
        return { key, path, parsed, error: validate(path, parsed) }
      })
      const firstError = entries.find((entry) => entry.error !== null)
      const dirty = entries.length > 0

      const ops = entries.map((entry) =>
        entry.parsed === undefined ? { op: 'unset', path: entry.path } : { op: 'set', path: entry.path, value: entry.parsed },
      )

      const save = async () => {
        if (!dirty || saving || firstError !== undefined || !writable) return
        setSaving(true)
        try {
          const accepted = await mutate(ops, snapshot?.revision)
          if (accepted === false) {
            setStatus({ ok: false, text: '保存被拒绝：数值不合法、配置只读，或已被外部修改（已同步最新值）' })
          } else {
            setDraft({})
            setStatus({ ok: true, text: '已保存，立即生效' })
          }
        } catch (error) {
          setStatus({ ok: false, text: `保存失败：${String(error)}` })
        } finally {
          setSaving(false)
        }
      }

      if (snapshot === undefined) {
        const namespaces = describeNamespaces()
        return h(
          'div',
          { style: style.wrap },
          h('p', { style: style.error }, `DSH 没有为 "${NS}" 提供配置命名空间，表单无法渲染。`),
          h('p', { style: style.note }, `当前可用的命名空间：${namespaces.length === 0 ? '（空）' : namespaces.join(', ')}`),
        )
      }

      if (snapshot.status === 'unavailable') {
        return h('p', { style: style.error }, `命名空间 "${NS}" 未暴露给本客户端。`)
      }

      if (!ready) return h('p', { style: style.note }, '正在读取配置…')

      const groups = new Map()
      for (const field of FIELDS) {
        const top = field[0][0]
        if (!groups.has(top)) groups.set(top, [])
        groups.get(top).push(field)
      }

      return h(
        'div',
        { style: style.wrap },
        writable ? null : h('p', { style: style.error }, '当前 profile 的配置文件不接受写入，控件已禁用。'),
        [...groups.entries()].map(([group, fields]) =>
          h(
            'div',
            { style: style.group, key: group },
            h('strong', { style: { fontSize: '13px' } }, group),
            fields.map(([path, label, kind, hint, options]) => {
              const key = path.join('.')
              const raw = draft[key]
              const stored = read(value, path)
              const parsedForCheck = raw === undefined ? stored : kind === 'boolean' ? raw : kind === 'select' ? raw : String(raw).trim() === '' ? undefined : Number(raw)
              return h(Field, {
                key,
                path,
                label,
                kind,
                hint,
                options,
                raw,
                stored,
                invalid: validate(path, parsedForCheck),
                disabled: !writable || saving,
                onChange,
              })
            }),
          ),
        ),
        h(
          'div',
          { style: style.bar },
          h(
            'button',
            { type: 'button', style: style.button, disabled: !dirty || saving || firstError !== undefined || !writable, onClick: save },
            saving ? '保存中…' : '保存',
          ),
          dirty
            ? h('button', { type: 'button', style: style.link, disabled: saving, onClick: discard }, '放弃改动')
            : null,
          status === null ? null : h('span', { style: status.ok ? style.ok : style.error }, status.text),
          dirty && status === null ? h('span', { style: style.hint }, '离开本页会丢弃未保存的改动') : null,
        ),
      )
    }

    /** A real `ConfigForm`: subscribe to the store. */
    function StorePage(props) {
      const form = props.form
      const subscribe = React.useCallback((listener) => form.subscribe(listener), [form])
      const getSnapshot = React.useCallback(() => form.getSnapshot(), [form])
      // `mutate` is a prototype method that reads `this`; passing it bare would
      // call it detached and throw. Bind it through the instance.
      const mutate = React.useCallback((ops, revision) => form.mutate(ops, revision), [form])
      const snapshot = React.useSyncExternalStore(subscribe, getSnapshot)
      return h(ConfigFormView, { snapshot, mutate })
    }

    /** A `ConfigPageForm`: the owner already re-renders with a fresh `state`. */
    function PagePage(props) {
      const form = props.form
      const mutate = React.useCallback((ops, revision) => form.mutate(ops, revision), [form])
      return h(ConfigFormView, { snapshot: form.state, mutate })
    }

    function BundleConfig(props) {
      // `apply()` runs before every optional service is guaranteed to exist, so
      // the store resolves on first read and caches what it finds.
      const service = React.useSyncExternalStore(subscribeForms, () => {
        if (forms === null) forms = resolveFormsImpl()
        return forms
      })
      const candidate = props?.form !== undefined ? props.form : (() => {
        try {
          return service?.get?.(NS)
        } catch {
          return undefined
        }
      })()
      const shape = shapeOf(candidate)
      if (shape === 'store') return h(StorePage, { form: candidate })
      if (shape === 'page') return h(PagePage, { form: candidate })
      return h(ConfigFormView, { snapshot: undefined, mutate: () => Promise.resolve(false) })
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        // The Client half runs on a *restricted* Cordis context. Its whole
        // surface is `get`, `on`, `provide` and `effect` — there is no
        // `ctx.inject`. Calling it threw on the first line of apply(), which
        // silently killed every registration below: the module still appeared in
        // the boot graph and in the bundle list, but neither the bundle-config
        // page nor the composer dock ever existed. Resolve the optional service
        // through `get` instead, and keep the value in the store the page reads.
        const resolveForms = () => {
          try {
            return ctx.get('configForms') ?? null
          } catch {
            return null
          }
        }
        setForms(resolveForms())
        resolveFormsImpl = resolveForms
        ctx.effect(() => () => setForms(null), 'ctx-vm: configForms')
        ctx.slots.inject('plugins.bundle.config', () =>
          ctx.slots.register({ name: 'plugins.bundle.config', key: PKG }, BundleConfig),
        )
        // No composer-dock cell: the slot renders its entries with empty props
        // (`renderSlot('conversation.composer.dock', {})`), so a cell has no way
        // to reach the transcript and would have to invent a client→host data
        // channel of its own. The fold receipt is already a command row in the
        // transcript, which needs none of that.
      },
    }
  },
})
