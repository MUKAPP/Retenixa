window.__ModuleLoader__.load({
  id: '@retenixa/dsh-adapter',
  factory(require) {
    const React = require('react');
    const ui = require('@deepseek-ai/dsh-client-ui-primitives/client');
    const {Input, Button, DisclosureRow, InspectButton} = ui;
    const h = React.createElement;
    const toolLocale = 'retenixa-tools';
    const toolPrefix = 'mcp__retenixa__';
    const toolViews = {
      context_open: [ui.IconFolderOpenOutlineRegular, '打开项目记忆', 'Open project memory'],
      context_resume: [ui.IconBranchOutlineRegular, '恢复任务上下文', 'Resume task context'],
      task_list: [ui.IconChecklistOutlineRegular, '查询任务列表', 'List tasks'],
      task_create: [ui.IconPlusOutlineRegular, '创建任务', 'Create task'],
      task_claim: [ui.IconUserOutlineRegular, '认领任务', 'Claim task'],
      task_release: [ui.IconUsersOutlineRegular, '释放任务', 'Release task'],
      checkpoint_save: [ui.IconListPenOutlineRegular, '保存检查点', 'Save checkpoint'],
      memory_search: [ui.IconSearchOutlineRegular, '检索项目记忆', 'Search project memory'],
      memory_get: [ui.IconAgentPresetOutlineRegular, '读取记忆记录', 'Read memory records'],
      knowledge_write: [ui.IconEditOutlineRegular, '写入项目知识', 'Write project knowledge'],
      pending_requests: [ui.IconClockOutlineRegular, '列出待确认请求', 'List pending requests'],
      request_get: [ui.IconSearchOutlineRegular, '查询请求回执', 'Check request receipt'],
      retry_request: [ui.IconRefreshOutlineRegular, '确认或重试请求', 'Confirm or retry request'],
      contract_get: [ui.IconCodeOutlineRegular, '读取工具契约', 'Read tool contract'],
      system_doctor: [ui.IconCordisPluginOutlineRegular, '检查记忆服务', 'Check memory service'],
    };
    const toolLabels = {
      zh: {
        all: '全部', in_progress: '进行中', blocked: '已阻塞', completed: '已完成', abandoned: '已放弃',
        compact: '精简视图', standard: '标准视图', full: '完整视图',
        propose: '提出', accept: '接受', revise: '修订', dispute: '质疑', supersede: '替代', retract: '撤回',
        preparing: '准备中', failed: '执行失败', stopped: '已中断', input: '参数', output: '结果', inspect: '查看调用记录',
      },
      en: {
        all: 'All', in_progress: 'In progress', blocked: 'Blocked', completed: 'Completed', abandoned: 'Abandoned',
        compact: 'Compact view', standard: 'Standard view', full: 'Full view',
        propose: 'Propose', accept: 'Accept', revise: 'Revise', dispute: 'Dispute', supersede: 'Supersede', retract: 'Retract',
        preparing: 'Preparing', failed: 'Failed', stopped: 'Interrupted', input: 'Input', output: 'Output', inspect: 'Inspect call',
      },
    };
    for (const [name, [, zh, en]] of Object.entries(toolViews)) {
      toolLabels.zh[name] = zh;
      toolLabels.en[name] = en;
    }

    function toolSummary(name, args, t) {
      const label = value => Object.hasOwn(toolLabels.en, value) ? t(value) : value;
      switch (name) {
        case 'task_list': return label(args.text('status') || 'all');
        case 'task_create': return args.text('goal');
        case 'task_claim': case 'task_release': return args.text('task_id')?.slice(0, 8);
        case 'context_resume': case 'checkpoint_save': {
          const detail = name === 'context_resume' ? args.text('view') || 'standard' : args.text('target_status');
          return [args.text('task_id')?.slice(0, 8), label(detail)].filter(Boolean).join(' · ');
        }
        case 'memory_search': return args.text('query');
        case 'knowledge_write': return [label(args.text('op')), args.text('key')].filter(Boolean).join(' · ');
        case 'request_get': case 'retry_request': return args.text('request_id')?.slice(0, 8);
        default: return 'Retenixa';
      }
    }

    function toolDetail(label, text, failed = false) {
      if (!text) return null;
      let body = text;
      try { body = JSON.stringify(JSON.parse(text), null, 2); } catch { /* Plain text or incomplete JSON. */ }
      return h('div', {style: {
        display: 'grid', gridColumn: '1 / -1', gridTemplateColumns: 'subgrid', alignItems: 'baseline',
        padding: '12px 16px', maxHeight: 150, overflowY: 'auto',
      }},
        h('span', {style: {
          position: 'sticky', top: 0, alignSelf: 'start', color: 'var(--dsw-alias-label-caption, var(--dsw-alias-label-secondary))',
        }}, label),
        h('span', {style: {
          minWidth: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere',
          color: failed ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-label-secondary)',
        }}, body),
      );
    }

    function toolDetails(block, argsRaw, done, failed, t) {
      const input = toolDetail(t('input'), argsRaw);
      const output = done && toolDetail(t('output'), block.content.map(part =>
        part.type === 'text' ? part.text : JSON.stringify(part)).join('\n') || block.error?.code, failed);
      if (!input && !output) return null;
      return h('div', {style: {
        display: 'grid', gridTemplateColumns: 'max-content minmax(0, 1fr)', columnGap: 14,
        margin: '4px 0 4px 4px', border: '0.5px solid var(--dsw-alias-border-l1)',
        borderRadius: 'var(--dsw-radius-lg, 12px)', overflow: 'hidden',
        background: 'var(--dsw-alias-markdown-code-block, var(--dsw-alias-bg-layer-2))',
        font: 'var(--dsw-font-markdown-code-block-small, 12px/18px ui-monospace, monospace)',
      }}, input, input && output && h('div', {style: {
        gridColumn: '1 / -1', height: 0.5, background: 'var(--dsw-alias-border-l2)',
      }}), output);
    }

    function RetenixaToolRow({toolName, block, phase, useDisclosure, inspect, t}) {
      const {expanded, toggle} = useDisclosure();
      const name = toolName.slice(toolPrefix.length);
      const done = phase === 'result';
      const stopped = done && (block.error?.code === 'interrupted' || block.meta?.stopped === true);
      const failed = done && block.isError;
      const summary = stopped ? t('stopped') : failed ? t('failed') : phase === 'preparing' ? t('preparing') : toolSummary(name, block.args, t);
      const open = expanded && phase !== 'preparing';
      const argsRaw = done ? block.call?.argsRaw : block.argsRaw;
      return h('div', {'data-inspect-scope': true}, h(DisclosureRow, {
        icon: h(toolViews[name][0], {size: 14}), title: t(name), running: !done,
        expandable: phase !== 'preparing', open, onToggle: toggle, expandOnRowClick: true, keepContentWhenOpen: true,
        collapsedContent: summary && h(React.Fragment, null,
          h('span', {'data-shimmer-decoration': true, 'aria-hidden': true, style: {
            flex: 'none', width: 2, height: 2, borderRadius: 1, margin: '0 8px',
            background: 'var(--dsw-alias-label-caption)',
          }}),
          h('span', {style: {
            flex: '1 1 auto', minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
            fontSize: 'var(--dsh-content-font-size-secondary, 13px)',
            lineHeight: 'calc(24px + var(--dsh-content-font-delta, 0px))',
            color: stopped ? 'var(--dsw-alias-state-warn-primary)' : failed ? 'var(--dsw-alias-state-error-primary)' : undefined,
          }}, h(ui.TextShimmer, null, summary)),
        ),
      }, open && h('div', null,
        toolDetails(block, argsRaw, done, failed && !stopped, t),
        inspect && h(InspectButton, {label: t('inspect'), onClick: inspect}),
      )));
    }

    const PANEL_ID = 'retenixa';
    const VIEWER_BASE = './retenixa-ui/';
    const STATUS_URL = './retenixa-ui/_dsh-status';
    const HASH_STORAGE_KEY = 'retenixa:dsh-viewer-hash';
    const muted = {fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-secondary)'};
    const row = {display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 16, padding: '16px 0', borderBottom: '0.5px solid var(--dsw-alias-border-l2)'};
    const absolute = value => /^(?:[A-Za-z]:[\\/]|\/|\\\\)/.test(value);

    let lastViewerLocation = {dataDir: '', hash: ''};
    function readSavedLocation() {
      if (lastViewerLocation.dataDir && lastViewerLocation.hash) return lastViewerLocation;
      try {
        const raw = sessionStorage.getItem(HASH_STORAGE_KEY);
        if (!raw) return lastViewerLocation;
        const parsed = JSON.parse(raw);
        if (
          parsed &&
          typeof parsed.dataDir === 'string' &&
          parsed.dataDir &&
          typeof parsed.hash === 'string' &&
          parsed.hash.startsWith('#')
        ) {
          lastViewerLocation = {dataDir: parsed.dataDir, hash: parsed.hash};
          return lastViewerLocation;
        }
      } catch {
        // Ignore malformed legacy values or storage restrictions.
      }
      return lastViewerLocation;
    }
    function loadSavedHash(dataDir) {
      if (typeof dataDir !== 'string' || !dataDir) return '';
      const saved = readSavedLocation();
      return saved.dataDir === dataDir ? saved.hash : '';
    }
    function saveViewerHash(dataDir, hash) {
      const normalizedDir = typeof dataDir === 'string' ? dataDir : '';
      const normalizedHash = typeof hash === 'string' && hash.startsWith('#') ? hash : '';
      lastViewerLocation = normalizedDir && normalizedHash ? {dataDir: normalizedDir, hash: normalizedHash} : {dataDir: '', hash: ''};
      try {
        if (lastViewerLocation.dataDir && lastViewerLocation.hash) {
          sessionStorage.setItem(HASH_STORAGE_KEY, JSON.stringify(lastViewerLocation));
        } else {
          sessionStorage.removeItem(HASH_STORAGE_KEY);
        }
      } catch {
        // Ignore storage restrictions.
      }
    }
    function syncIframeTheme(iframe, isDark) {
      try {
        const root = iframe?.contentDocument?.documentElement;
        if (root) {
          const theme = isDark ? 'dark' : 'light';
          root.dataset.theme = theme;
          root.dataset.embedded = 'true';
          const brand = iframe.contentDocument.querySelector('.brand');
          if (brand) {
            const target = new URL(brand.href);
            target.searchParams.set('theme', theme);
            target.searchParams.set('embedded', '1');
            brand.href = target.href;
          }
        }
      } catch {
        // Ignore while frame is loading or inaccessible.
      }
    }

    function RetenixaSidebarIcon({size = 16}) {
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 16 16',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.35,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
        },
        h('path', {d: 'M5.5 4.5V3.6A1.6 1.6 0 0 1 7.1 2h4.8a1.6 1.6 0 0 1 1.6 1.6v5.3a1.6 1.6 0 0 1-1.6 1.6h-.4'}),
        h('rect', {x: 2.5, y: 4.5, width: 9, height: 9, rx: 1.6}),
        h('path', {d: 'M7.8 4.5v3.1l1.15-.85 1.15.85V4.5'}),
      );
    }

    function RetenixaViewerPage({form, openSettings, hasSettingsNav, useTheme}) {
      const isDark = useTheme(theme => theme.active.colorScheme === 'dark');
      const isDarkRef = React.useRef(isDark);
      React.useEffect(() => { isDarkRef.current = isDark; }, [isDark]);
      const subscribeForm = React.useCallback(listener => (form ? form.subscribe(listener) : () => {}), [form]);
      const readForm = React.useCallback(() => (form ? form.getSnapshot() : null), [form]);
      const formState = React.useSyncExternalStore(subscribeForm, readForm, readForm);
      const configKey =
        formState?.status === 'ready'
          ? JSON.stringify([formState.value?.command ?? '', formState.value?.dataDir ?? ''])
          : '';
      const formDataDir = formState?.status === 'ready' ? (formState.value?.dataDir ?? '') : '';

      const [view, setView] = React.useState({status: 'loading', message: ''});
      const [attempt, setAttempt] = React.useState(0);
      const [configRev, setConfigRev] = React.useState(0);
      const [frameRev, setFrameRev] = React.useState(0);
      const [iframeSrc, setIframeSrc] = React.useState(VIEWER_BASE);
      const iframeRef = React.useRef(null);
      const detachHashRef = React.useRef(null);
      const activeDataDirRef = React.useRef('');
      const prevConfigKeyRef = React.useRef('');

      React.useEffect(() => {
        if (!configKey) return;
        const prev = prevConfigKeyRef.current;
        prevConfigKeyRef.current = configKey;
        if (!prev) {
          if (activeDataDirRef.current && formDataDir !== activeDataDirRef.current) {
            setConfigRev(n => n + 1);
          }
          return;
        }
        if (prev === configKey) return;
        setConfigRev(n => n + 1);
      }, [configKey, formDataDir]);

      React.useEffect(() => {
        const controller = new AbortController();
        let active = true;
        setView({status: 'loading', message: ''});
        fetch(STATUS_URL, {cache: 'no-store', signal: controller.signal})
          .then(async response => {
            let body = null;
            try {
              body = await response.json();
            } catch {
              body = null;
            }
            if (!active) return;
            if (response.status === 404) {
              setView({
                status: 'error',
                message: 'Retenixa WebUI 代理尚未就绪。如果刚更新插件，请重启 DSH 使后端变更生效。',
              });
              return;
            }
            if (!response.ok) {
              setView({
                status: 'error',
                message: body?.message || body?.error || `无法连接 Retenixa 查看器（HTTP ${response.status}）。`,
              });
              return;
            }
            if (body?.ok === true && body.state === 'ready') {
              const currentDataDir = typeof body.dataDir === 'string' ? body.dataDir : '';
              activeDataDirRef.current = currentDataDir;
              setIframeSrc(`${VIEWER_BASE}?embedded=1&theme=${isDarkRef.current ? 'dark' : 'light'}${loadSavedHash(currentDataDir)}`);
              setFrameRev(n => n + 1);
              setView({status: 'ready', message: ''});
              return;
            }
            setView({
              status: body?.state === 'unconfigured' ? 'unconfigured' : 'error',
              message: body?.message || 'Retenixa 查看器未能启动，请检查插件设置。',
            });
          })
          .catch(error => {
            if (!active || error?.name === 'AbortError') return;
            setView({status: 'error', message: error?.message || '检查 Retenixa 查看器状态失败。'});
          });
        return () => {
          active = false;
          controller.abort();
        };
      }, [attempt, configRev]);

      React.useEffect(() => {
        if (view.status !== 'ready') return undefined;
        syncIframeTheme(iframeRef.current, isDark);
      }, [view.status, isDark]);

      React.useLayoutEffect(
        () => () => {
          detachHashRef.current?.();
          detachHashRef.current = null;
        },
        [],
      );

      const handleFrameLoad = React.useCallback(() => {
        const iframe = iframeRef.current;
        if (!iframe) return;
        syncIframeTheme(iframe, isDark);
        detachHashRef.current?.();
        detachHashRef.current = null;
        try {
          const win = iframe.contentWindow;
          if (!win) return;
          const boundDataDir = activeDataDirRef.current;
          const record = () => {
            try {
              saveViewerHash(boundDataDir, win.location.hash);
            } catch {
              // Ignore cross-origin or detached window errors.
            }
          };
          record();
          win.addEventListener('hashchange', record);
          detachHashRef.current = () => {
            record();
            try {
              win.removeEventListener('hashchange', record);
            } catch {
              // Ignore if window is already gone.
            }
          };
        } catch {
          // Ignore if frame window is inaccessible.
        }
      }, [isDark]);

      const isDarwin = typeof document !== 'undefined' && document.documentElement.dataset.platform === 'darwin';
      const containerStyle = {
        width: '100%',
        height: '100%',
        minWidth: 0,
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
        boxSizing: 'border-box',
        paddingTop: isDarwin ? 'var(--dsh-frame-top-clearance, 0px)' : 0,
        background: 'var(--dsw-alias-bg-base)',
        color: 'var(--dsw-alias-label-primary)',
      };

      if (view.status === 'ready') {
        return h(
          'div',
          {style: containerStyle},
          h('iframe', {
            key: frameRev,
            ref: iframeRef,
            title: 'Retenixa 项目记忆',
            src: iframeSrc,
            onLoad: handleFrameLoad,
            style: {flex: 1, width: '100%', height: '100%', border: 0, display: 'block', background: 'transparent'},
          }),
        );
      }

      const buttonStyle = primary => ({
        appearance: 'none',
        border: primary ? '1px solid transparent' : '1px solid var(--dsw-alias-border-l2)',
        borderRadius: 8,
        padding: '7px 14px',
        fontSize: 13,
        lineHeight: '20px',
        fontWeight: 500,
        cursor: 'pointer',
        background: primary ? 'var(--dsw-alias-brand-primary, var(--dsw-alias-label-primary))' : 'var(--dsw-alias-bg-layer)',
        color: primary ? 'var(--dsw-alias-bg-base)' : 'var(--dsw-alias-label-primary)',
      });

      const canOpenSettings = hasSettingsNav();
      return h(
        'div',
        {style: {...containerStyle, alignItems: 'center', justifyContent: 'center', paddingTop: 24, paddingRight: 24, paddingBottom: 24, paddingLeft: 24}},
        view.status === 'loading'
          ? h('p', {role: 'status', style: {margin: 0, fontSize: 13, color: 'var(--dsw-alias-label-secondary)'}}, '正在启动 Retenixa 查看器…')
          : h(
              'div',
              {
                style: {
                  width: 'min(460px, 100%)',
                  padding: 20,
                  borderRadius: 12,
                  border: '1px solid var(--dsw-alias-border-l2)',
                  background: 'var(--dsw-alias-bg-layer)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 12,
                },
              },
              h(
                'div',
                {style: {fontSize: 15, fontWeight: 600, lineHeight: '22px'}},
                view.status === 'unconfigured' ? '请先配置 Retenixa' : '无法打开 Retenixa 查看器',
              ),
              h('p', {style: {margin: 0, fontSize: 13, lineHeight: '20px', color: 'var(--dsw-alias-label-secondary)'}}, view.message),
              h(
                'div',
                {style: {display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 4}},
                canOpenSettings
                  ? h('button', {type: 'button', style: buttonStyle(true), onClick: openSettings}, '打开 Retenixa 设置')
                  : null,
                h(
                  'button',
                  {type: 'button', style: buttonStyle(!canOpenSettings), onClick: () => setAttempt(n => n + 1)},
                  '重试',
                ),
              ),
            ),
      );
    }

    function Settings({form}) {
      const subscribe = React.useCallback(listener => form.subscribe(listener), [form]);
      const read = React.useCallback(() => form.getSnapshot(), [form]);
      const state = React.useSyncExternalStore(subscribe, read, read);
      const [draft, setDraft] = React.useState(null);
      const [revision, setRevision] = React.useState();
      const [saving, setSaving] = React.useState(false);
      const [message, setMessage] = React.useState('');
      const base = {command: state.value?.command ?? '', dataDir: state.value?.dataDir ?? ''};
      const values = draft ?? base;
      const disabled = state.status !== 'ready' || !state.writable || saving;
      function edit(field, value) {
        if (draft === null) setRevision(state.revision);
        setDraft({...values, [field]: value});
        setMessage('');
      }
      async function save(event) {
        event.preventDefault();
        if (disabled || draft === null) return;
        if (!absolute(values.command) || !absolute(values.dataDir)) {
          setMessage('请填写可执行文件和共享数据目录的绝对路径。');
          return;
        }
        setSaving(true);
        setMessage('');
        try {
          const accepted = await form.mutate(Object.entries(values).map(([field, value]) => ({op: 'set', path: [field], value})), revision);
          if (accepted) { setDraft(null); setMessage('已保存，插件将使用新配置重新连接会话。'); }
          else setMessage('保存未被接受，配置可能已在其他页面更新。请重新载入后再保存。');
        } catch (error) {
          setMessage('保存失败：' + error.message);
        } finally { setSaving(false); }
      }
      const field = (key, title, hint, placeholder) => h('div', {key, style: row},
        h('div', {style: {flex: '1 1 240px'}},
          h('label', {htmlFor: 'retenixa-' + key, style: {fontSize: 13, fontWeight: 500, lineHeight: '20px'}}, title),
          h('div', {id: 'retenixa-' + key + '-hint', style: muted}, hint)),
        h('div', {style: {flex: '1 1 320px', minWidth: 0}}, h(Input, {
          id: 'retenixa-' + key, value: values[key], disabled,
          placeholder, 'aria-describedby': 'retenixa-' + key + '-hint',
          onChange: event => edit(key, event.target.value), style: {width: '100%'},
        })));
      return h('form', {onSubmit: save, 'aria-label': 'Retenixa 设置', style: {padding: '8px 0 24px', color: 'var(--dsw-alias-label-primary)'}},
        field('command', 'Retenixa 可执行文件', '选择已构建的 retenixa 可执行文件，所有项目共用。', 'D:/Tools/Retenixa/retenixa.exe'),
        field('dataDir', '共享数据目录', '默认为 %LOCALAPPDATA%/Retenixa；需要跨客户端共享记忆时，使用与其他 MCP 客户端相同的数据目录。', 'D:/Data/Retenixa'),
        state.status !== 'ready' ? h('p', {role: 'status', style: muted}, state.status === 'loading' ? '正在读取设置…' : '请启用下方的 Retenixa 组件后配置。') :
          !state.writable ? h('p', {style: muted}, '当前部署的设置为只读。') : null,
        h('div', {style: {display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16}},
          h(Button, {type: 'button', disabled: disabled || draft === null, onClick: () => {setDraft(null); setMessage('');}}, '重新载入'),
          h(Button, {type: 'submit', disabled: disabled || draft === null}, saving ? '保存中…' : '保存设置')),
        message ? h('p', {role: 'status', style: muted}, message) : null);
    }

    return {
      inject: ['slots', 'configForms', 'theme', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(toolLocale, toolLabels));
        ctx.slots.inject('tool.call.toolview', function* () {
          for (const name of Object.keys(toolViews)) {
            yield ctx.slots.register({name: 'tool.call.toolview', key: toolPrefix + name, locale: toolLocale}, RetenixaToolRow);
          }
        });
        const form = ctx.configForms.get('retenixa-dsh-adapter');
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config', key: '@retenixa/dsh-adapter',
        }, props => props?.view === 'summary' ? null : h(Settings, {form})));

        const openSettings = () => ctx.get?.('pluginNavigation')?.openBundle?.('@retenixa/dsh-adapter');
        const hasSettingsNav = () => typeof ctx.get?.('pluginNavigation')?.openBundle === 'function';
        const MainViewer = ({useTheme}) => h(RetenixaViewerPage, {form, openSettings, hasSettingsNav, useTheme});

        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 30,
          label: 'Retenixa',
        }, RetenixaSidebarIcon));

        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
        }, MainViewer));
      },
    };
  },
});
