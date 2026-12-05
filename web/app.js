const $ = (id) => document.getElementById(id);
const ACCESS_STORAGE_KEY = 'retenixa:access:' + location.origin;
let accessToken = '';
function consumeAccessToken() {
  const params = new URLSearchParams(location.hash.slice(1));
  if (!params.has('access_token')) return false;
  const candidate = params.get('access_token') || '';
  accessToken = /^[a-f0-9]{64}$/i.test(candidate) ? candidate : '';
  try {
    if (accessToken) sessionStorage.setItem(ACCESS_STORAGE_KEY, accessToken);
    else sessionStorage.removeItem(ACCESS_STORAGE_KEY);
  } catch {}
  params.delete('access_token');
  const routeHash = params.toString();
  history.replaceState(null, '', location.pathname + location.search + (routeHash ? '#' + routeHash : ''));
  return true;
}
if (!consumeAccessToken()) {
  try { accessToken = sessionStorage.getItem(ACCESS_STORAGE_KEY) || ''; } catch {}
}

const KINDS = {
  tasks: '任务',
  checkpoints: '检查点',
  knowledge: '知识',
  evidence: '证据',
};

const TASK_STATUS_ORDER = ['in_progress', 'blocked', 'completed', 'abandoned'];

const STATUS_OPTIONS = {
  tasks: ['in_progress', 'blocked', 'completed', 'abandoned'],
  knowledge: ['candidate', 'active', 'disputed', 'superseded', 'retracted'],
  evidence: ['available', 'purged'],
};

const LABELS = {
  in_progress: '进行中',
  blocked: '受阻',
  completed: '已完成',
  abandoned: '已放弃',
  candidate: '候选',
  active: '已接受',
  disputed: '有争议',
  superseded: '已替代',
  retracted: '已撤回',
  available: '可读取',
  purged: '正文已清除',
  missing: '记录缺失',
  unknown: '待核验',
  unchanged: '未变更',
  changed: '已有新版本',
  ownership_changed: '归属已变更',
  planned: '计划中',
  executed_unverified: '已执行待验证',
  verified: '已验证',
  failed: '失败',
  known: '已知',
  consistent_for_observed_files: '已观测文件一致',
  changed_during_observation: '观测期间有变化',
  agent_reported: '代理报告',
  service_observed: '服务观测',
  imported: '导入',
  caller_explicit: '显式引用',
};

const WARN_BADGES = new Set([
  'purged',
  'missing',
  'unknown',
  'disputed',
  'retracted',
  'failed',
  'blocked',
  'ownership_changed',
  'changed_during_observation',
]);

const FIELDS = {
  goal: '目标',
  scope: '范围',
  stage: '阶段',
  completion_conditions: '完成条件',
  progress: '进展',
  attempts: '尝试记录',
  verifications: '验证',
  unresolved_operations: '未结操作',
  blockers: '阻碍',
  next_steps: '下一步',
  no_references_reason: '无固定引用的原因',
  workspace: '保存时工作区',
  workspace_id: '工作区 ID',
  schema_version: '快照版本',
  description: '说明',
  state: '状态',
  artifacts: '产物',
  conditions: '适用条件',
  method: '方法',
  reason: '原因',
  result: '结果',
  verification_refs: '验证引用',
  evidence_ids: '证据 ID',
  host: '宿主',
  operation_id: '操作 ID',
  possible_side_effects: '可能影响',
  verification_method: '验证方式',
  observed_at: '观测时间',
  branch: '分支',
  head: '提交',
  base_commit: '基准提交',
  related_files: '相关文件',
  consistency: '一致性',
  value: '内容',
  path: '路径',
  sha256: 'SHA-256',
  source: '来源',
  observation: '观测内容',
  origin_observation_id: '来源观测 ID',
  purpose: '用途',
  selection: '采用方式',
  content_sha256: '内容 SHA-256',
  knowledge_id: '知识 ID',
  evidence_id: '证据 ID',
  source_revision: '来源版本',
  revision: '版本',
  path_prefix: '路径范围',
  claim: '知识正文',
  metadata: '元数据',
  acceptance_basis: '接受依据',
  rationale: '理由',
  agent_report: '代理报告',
  status: '状态',
  created_at: '保存时间',
  key: '知识标识',
  id: 'ID',
  replaces: '替代记录',
  replacement: '替代知识',
  evidence_refs: '证据引用',
  reported_by_workflow: '提交工作流',
  accepted_by_workflow: '接受工作流',
  search_tags: '检索标签',
  source_kind: '来源类型',
};

const ENUM_FIELDS = new Set([
  'state',
  'status',
  'source_kind',
  'selection',
  'consistency',
]);

const TIME_FIELDS = new Set(['observed_at', 'created_at']);

const projectNames = new Map();
let state = readRoute();
let listController;
let detailController;
let projectController;
let refreshController;
let activeListKey = '';
let loadedProjectId = null;
let nextCursor = null;
let projectCursor = null;
let projectBusy = false;
let projectSearchTimer;
let searchTimer;
let toastTimer;
let sourceReady = false;
let multipleProjects = false;
let currentDataDir = '';

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = String(text);
  return node;
}

function button(text, action, className = '') {
  const b = el('button', className, text);
  b.type = 'button';
  b.addEventListener('click', action);
  return b;
}

function setLoading(node, busy) {
  node.disabled = busy;
  node.classList.toggle('loading', busy);
  node.setAttribute('aria-busy', String(busy));
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function formatDate(value) {
  if (!value) return '尚无保存时间';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  return (
    `${d.getFullYear()}/${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ` +
    `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
  );
}

function formatRelativeDate(value) {
  if (!value) return '尚无保存时间';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  const diffMs = Date.now() - d.getTime();
  if (diffMs < -60_000) return formatDate(value);
  if (diffMs < 60_000) return '刚刚';
  if (diffMs < 3_600_000) return `${Math.floor(diffMs / 60_000)} 分钟前`;
  if (diffMs < 86_400_000) return `${Math.floor(diffMs / 3_600_000)} 小时前`;
  if (diffMs < 7 * 86_400_000) return `${Math.floor(diffMs / 86_400_000)} 天前`;
  const now = new Date();
  if (d.getFullYear() === now.getFullYear()) {
    return `${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }
  return `${d.getFullYear()}/${pad2(d.getMonth() + 1)}/${pad2(d.getDate())}`;
}

function formatDetailDate(value) {
  if (!value) return '尚无保存时间';
  const exact = formatDate(value);
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return exact;
  const diffMs = Date.now() - d.getTime();
  if (diffMs >= -60_000 && diffMs < 7 * 86_400_000) {
    return `${exact}（${formatRelativeDate(value)}）`;
  }
  return exact;
}

function timeNode(value) {
  const t = document.createElement('time');
  t.dateTime = String(value);
  t.title = formatDate(value);
  t.textContent = formatRelativeDate(value);
  return t;
}

function formatDataDirTail(fullPath) {
  if (!fullPath) return '';
  const cleaned = fullPath
    .replace(/\\/g, '/')
    .replace(/^\/\/\?\//, '')
    .replace(/\/+$/, '');
  const parts = cleaned.split('/').filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
  }
  return parts[0] || cleaned;
}

function isEmptyValue(value) {
  if (value === null || value === undefined || value === '') return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === 'object') return Object.keys(value).length === 0;
  return false;
}

function appendHighlighted(target, text, query) {
  const str = String(text ?? '');
  if (!query) {
    target.textContent = str;
    return;
  }
  const asciiLower = value => value.replace(/[A-Z]/g, ch => ch.toLowerCase());
  const lower = asciiLower(str);
  const needle = asciiLower(query);
  if (!needle) {
    target.textContent = str;
    return;
  }
  target.replaceChildren();
  let pos = 0;
  while (pos < str.length) {
    const idx = lower.indexOf(needle, pos);
    if (idx === -1) {
      target.append(document.createTextNode(str.slice(pos)));
      break;
    }
    if (idx > pos) {
      target.append(document.createTextNode(str.slice(pos, idx)));
    }
    target.append(el('mark', 'match', str.slice(idx, idx + query.length)));
    pos = idx + query.length;
  }
}

function readRoute() {
  const p = new URLSearchParams(location.hash.slice(1));
  return {
    project: p.get('project') || '',
    kind: KINDS[p.get('kind')] ? p.get('kind') : 'tasks',
    q: p.get('q') || '',
    status: p.get('status') || '',
    workspace: p.get('workspace') || '',
    history: p.get('history') === 'true',
    sort: p.get('sort') === 'id' ? 'id' : 'recent',
    id: p.get('id') || '',
    recordProject: p.get('recordProject') || p.get('project') || '',
    revision: p.get('revision') || '',
  };
}

function navigate(patch, replace = false) {
  clearTimeout(searchTimer);
  const next = { ...state, ...patch };
  const p = new URLSearchParams();
  for (const [key, value] of Object.entries(next)) {
    if (!value) continue;
    if (key === 'sort' && value === 'recent') continue;
    p.set(key, String(value));
  }
  const hash = '#' + p.toString();
  if (replace) {
    history.replaceState(null, '', hash);
    route();
  } else if (location.hash !== hash) {
    location.hash = hash;
  } else {
    route();
  }
}

function filtersKey(s) {
  return JSON.stringify([s.project, s.kind, s.q, s.status, s.workspace, s.history, s.sort]);
}

function url(path, query = {}) {
  const u = new URL(path, document.baseURI);
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null && value !== '') {
      u.searchParams.set(key, String(value));
    }
  }
  return u;
}

async function api(path, query = {}, signal) {
  const response = await fetch(url('api/v1/' + path, query), {
    signal,
    cache: 'no-store',
    headers: accessToken ? { Authorization: 'Bearer ' + accessToken } : {},
  });
  let body;
  try {
    body = await response.json();
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    throw new Error('服务返回了无法读取的响应');
  }
  if (!response.ok) {
    throw new Error(body.error || '请求失败：' + response.status);
  }
  return body;
}

function badge(value, customLabel) {
  const text = customLabel ?? (LABELS[value] || value);
  const cls = 'badge' + (WARN_BADGES.has(value) ? ' warn' : '');
  return el('span', cls, text);
}

function message(target, text, error = false) {
  target.replaceChildren(el('div', 'notice' + (error ? ' error' : ''), text));
}

function toast(text) {
  clearTimeout(toastTimer);
  $('toast').textContent = text;
  $('toast').hidden = false;
  toastTimer = setTimeout(() => {
    $('toast').hidden = true;
  }, 2600);
}

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('已复制');
  } catch {
    toast('浏览器未允许复制，请选中文本复制');
  }
}

function emptySelection() {
  return { id: '', recordProject: '', revision: '' };
}

function openRecord(item, kind = state.kind) {
  navigate({
    ...(kind !== state.kind ? { status: '', workspace: '', history: kind === 'knowledge' } : {}),
    id: item.id,
    recordProject: item.project_id,
    kind,
    revision: ['knowledge', 'evidence'].includes(kind) ? String(item.revision || '') : '',
  });
  if (innerWidth <= 900) window.scrollTo({ top: 0 });
}

function projectName(id) {
  return projectNames.get(id) || id;
}

function versionLabel(kind, revision) {
  return kind === 'checkpoints' ? `第 ${revision} 次` : `版本 ${revision}`;
}

function setSourceIndicator(mode, label) {
  const dot = $('live-dot');
  dot.classList.remove('warn', 'error');
  if (mode === 'warn') dot.classList.add('warn');
  if (mode === 'error') dot.classList.add('error');
  $('source-state').textContent = label;
}

async function loadProjects(reset = true) {
  if (!sourceReady) return;
  if (reset) {
    projectController?.abort();
    projectController = new AbortController();
    projectCursor = null;
    $('projects').replaceChildren();
  } else if (projectBusy) {
    return;
  }
  const signal = projectController.signal;
  const searchVal = $('project-search').value.trim();
  projectBusy = true;
  setLoading($('more-projects'), true);
  try {
    const page = await api('projects', { q: searchVal, limit: 50, cursor: projectCursor }, signal);
    if (reset && !searchVal) {
      multipleProjects = page.items.length > 1 || Boolean(page.has_more);
    }
    for (const p of page.items) {
      projectNames.set(p.id, p.name);
      const b = button(
        '',
        () => navigate({ project: p.id, workspace: '', ...emptySelection() }),
        'project',
      );
      b.dataset.project = p.id;
      b.title = p.location || p.id;
      b.append(
        el('strong', '', p.name),
        el('small', '', p.location || p.id),
        el('small', '', `${p.task_count} 个任务 · ${p.workspace_count} 个工作区`),
      );
      $('projects').append(b);
    }
    if (reset && !page.items.length) {
      $('projects').append(el('div', 'empty', searchVal ? '没有匹配的项目' : '尚未登记项目'));
    }
    projectCursor = page.next_cursor;
    $('more-projects').hidden = !page.has_more;
    markSelected();
  } catch (e) {
    if (e.name !== 'AbortError') {
      message($('projects'), e.message, true);
      $('more-projects').hidden = true;
    }
  } finally {
    if (!signal.aborted) {
      projectBusy = false;
      setLoading($('more-projects'), false);
    }
  }
}

function syncProjectStatsActive() {
  for (const chip of document.querySelectorAll('#project-stats .stat-chip')) {
    const active = state.kind === 'tasks' && state.status === chip.dataset.status;
    chip.classList.toggle('active', active);
    chip.setAttribute('aria-pressed', String(active));
  }
}

function markSelected() {
  $('all-projects').classList.toggle('selected', !state.project);
  $('all-projects').setAttribute('aria-current', String(!state.project));
  for (const b of document.querySelectorAll('[data-project]')) {
    const selected = b.dataset.project === state.project;
    b.classList.toggle('selected', selected);
    b.setAttribute('aria-current', String(selected));
  }
  for (const b of document.querySelectorAll('[data-record]')) {
    const selected = b.dataset.record === `${state.recordProject}:${state.id}:${state.revision}`;
    b.classList.toggle('selected', selected);
    b.setAttribute('aria-current', String(selected));
  }
  syncProjectStatsActive();
}

function fillFilters() {
  $('query').value = state.q;
  $('status').replaceChildren(
    new Option('全部状态', ''),
    ...(STATUS_OPTIONS[state.kind] || []).map((s) => new Option(LABELS[s] || s, s)),
  );
  $('status').value = state.status;
  $('status').parentElement.hidden = !STATUS_OPTIONS[state.kind];
  $('workspace').parentElement.hidden = !state.project || state.kind === 'evidence';
  $('workspace').value = state.workspace;
  $('history-label').hidden = state.kind !== 'knowledge';
  $('history').checked = state.history;
  $('sort').value = state.sort;
  for (const b of document.querySelectorAll('[data-kind]')) {
    b.setAttribute('aria-current', String(b.dataset.kind === state.kind));
  }
  syncProjectStatsActive();
}

function renderProjectStats(statuses) {
  const host = $('project-stats');
  host.replaceChildren();
  const counts = new Map();
  let total = 0;
  for (const row of statuses || []) {
    const n = Number(row.count) || 0;
    if (n > 0) {
      counts.set(row.status, n);
      total += n;
    }
  }
  if (!total) {
    host.append(el('span', 'muted', '暂无任务'));
    host.hidden = false;
    return;
  }
  const ordered = [
    ...TASK_STATUS_ORDER.filter((s) => counts.has(s)),
    ...[...counts.keys()].filter((s) => !TASK_STATUS_ORDER.includes(s)),
  ];
  for (const status of ordered) {
    const count = counts.get(status);
    const cls = 'stat-chip' + (status === 'blocked' ? ' warn' : '');
    const chip = button(
      `${LABELS[status] || status} ${count}`,
      () => {
        const nextStatus = state.kind === 'tasks' && state.status === status ? '' : status;
        navigate({ kind: 'tasks', status: nextStatus, ...emptySelection() });
      },
      cls,
    );
    chip.dataset.status = status;
    chip.title = `筛选“${LABELS[status] || status}”状态的任务`;
    host.append(chip);
  }
  host.hidden = false;
  syncProjectStatsActive();
}

async function projectMetadata(signal) {
  $('project-title').textContent = state.project ? projectName(state.project) : '全部项目';
  $('project-info').hidden = !state.project;
  $('project-metadata').replaceChildren();
  $('workspace').replaceChildren(new Option('全部工作区', ''));
  if (!state.project) {
    $('project-stats').replaceChildren();
    $('project-stats').hidden = true;
    loadedProjectId = '';
    return;
  }
  const p = await api('projects/' + encodeURIComponent(state.project), {}, signal);
  loadedProjectId = p.id;
  projectNames.set(p.id, p.name);
  $('project-title').textContent = p.name;
  renderProjectStats(p.task_statuses);

  if (p.merged_into) {
    const n = el('div', 'notice', `该项目已于 ${formatDate(p.merged_into.merged_at)} 合并，记录已移至目标项目。`);
    n.append(
      document.createElement('br'),
      button(
        '打开合并后的项目',
        () => navigate({ project: p.merged_into.target_project_id, workspace: '', ...emptySelection() }),
        'subtle',
      ),
    );
    $('project-metadata').append(n);
    $('project-info').open = true;
  }

  $('project-metadata').append(
    el('p', 'text-value', `登记时间：${formatDate(p.created_at)}`),
    el('p', 'text-value', `项目 ID：${p.id}`),
  );

  for (const l of p.locations || []) {
    const prefix = l.kind === 'git' ? 'Git 仓库：' : l.kind === 'path' ? '目录路径：' : '位置标识：';
    const block = el('div', 'project-meta-block');
    block.append(el('div', '', prefix + (l.path || l.identity_key)));
    $('project-metadata').append(block);
  }

  for (const w of p.workspaces || []) {
    const displayRoot = w.display_root || w.root;
    const label = w.label || displayRoot;
    const option = new Option(label, w.id);
    option.title = displayRoot;
    $('workspace').append(option);

    const block = el('div', 'project-meta-block');
    block.append(
      el('div', '', label),
      el('div', 'meta-line', displayRoot),
      el('div', 'meta-line', `工作区 ID：${w.id}`),
    );
    $('project-metadata').append(block);
  }
  $('workspace').value = state.workspace;
}

function recordElement(item) {
  const b = button('', () => openRecord(item), 'record');
  const revKey = ['knowledge', 'evidence'].includes(state.kind) ? item.revision : '';
  b.dataset.record = `${item.project_id}:${item.id}:${revKey}`;

  const titleEl = el('div', 'record-title');
  appendHighlighted(titleEl, item.title, state.q);
  b.append(titleEl);

  if (item.preview) {
    const previewEl = el('p', 'record-preview');
    appendHighlighted(previewEl, item.preview, state.q);
    b.append(previewEl);
  }

  const metaRow = el('div', 'record-meta');
  if (item.status) metaRow.append(badge(item.status));
  if (item.revision) metaRow.append(el('span', '', versionLabel(state.kind, item.revision)));
  if (item.saved_at) {
    metaRow.append(timeNode(item.saved_at));
  } else if (state.kind === 'tasks') {
    metaRow.append(el('span', '', '尚无检查点'));
  } else if (state.kind === 'evidence') {
    metaRow.append(el('span', '', '无观测时间'));
  }
  b.append(metaRow);

  if (!state.project && multipleProjects) {
    b.append(el('div', 'record-project', projectName(item.project_id)));
  }
  return b;
}

function renderEmptyDetail(listEmpty = false) {
  const root = $('detail');
  root.replaceChildren();
  const w = el('div', 'welcome');
  w.append(el('span', 'welcome-icon', '◎'));
  if (!listEmpty) {
    w.append(
      el('h2', '', '选择左侧记录查看完整内容'),
      el('p', '', '可查看正文、历史版本与保存时固定的依据。'),
    );
  } else if (state.q) {
    w.append(
      el('h2', '', `没有找到匹配的${KINDS[state.kind]}`),
      el('p', '', '可以缩短关键词、清除筛选条件，或切换到其他记忆类型。'),
    );
  } else if (state.status || state.workspace) {
    w.append(
      el('h2', '', `当前筛选条件下暂无${KINDS[state.kind]}`),
      el('p', '', '可以重置状态或工作区筛选查看全部记录。'),
    );
  } else {
    w.append(
      el('h2', '', `这里还没有${KINDS[state.kind]}`),
      el('p', '', '切换上方标签页或左侧项目浏览其他记忆。'),
    );
  }
  root.append(w);
}

async function loadRecords(reset = false) {
  const controller = listController;
  const signal = controller.signal;
  setLoading($('more'), true);
  try {
    const page = await api(
      'records',
      {
        kind: state.kind,
        project_id: state.project,
        q: state.q,
        status: state.status,
        workspace_id: state.workspace,
        history: state.history ? 'true' : '',
        sort: state.sort,
        limit: 50,
        cursor: reset ? null : nextCursor,
      },
      signal,
    );
    if (reset) $('records').replaceChildren();
    for (const item of page.items) {
      $('records').append(recordElement(item));
    }
    if (reset && !page.items.length) {
      const emptyText = state.q
        ? '没有匹配的记录，可以缩短关键词或切换类型。'
        : state.status || state.workspace
          ? '当前筛选条件下没有记录。'
          : `这里还没有${KINDS[state.kind]}。`;
      $('records').append(el('div', 'empty', emptyText));
    }
    nextCursor = page.next_cursor;
    $('more').hidden = !page.has_more;
    const shown = $('records').querySelectorAll('.record').length;
    const prefix = state.q ? '匹配 ' : `${KINDS[state.kind]} · `;
    $('count').textContent = `${prefix}${shown} 条${page.has_more ? ' · 还有更多' : ''}`;
    if (reset && !state.id) {
      renderEmptyDetail(page.items.length === 0);
    }
    markSelected();
  } catch (e) {
    if (e.name !== 'AbortError') {
      message($('records'), e.message, true);
      $('more').hidden = true;
      $('count').textContent = '';
      activeListKey = '';
    }
  } finally {
    if (!signal.aborted) setLoading($('more'), false);
  }
}

async function route(force = false) {
  state = readRoute();
  markSelected();
  document.body.classList.toggle('reading', Boolean(state.id));
  fillFilters();
  if (!sourceReady) return;

  const key = filtersKey(state);
  const needList = force || key !== activeListKey || listController?.signal.aborted;
  const needProjectMeta = force || state.project !== loadedProjectId;

  if (needList) {
    listController?.abort();
    listController = new AbortController();
    activeListKey = key;
    nextCursor = null;
    $('more').hidden = true;
    $('count').textContent = '正在读取…';
    $('records').replaceChildren(el('div', 'empty', '正在读取记忆…'));
    if (needProjectMeta) {
      projectMetadata(listController.signal).catch((e) => {
        if (e.name !== 'AbortError') message($('project-metadata'), e.message, true);
      });
    }
    loadRecords(true);
  } else if (needProjectMeta) {
    projectMetadata(listController?.signal).catch((e) => {
      if (e.name !== 'AbortError') message($('project-metadata'), e.message, true);
    });
  }

  detailController?.abort();
  detailController = new AbortController();
  const signal = detailController.signal;
  if (!state.id) {
    renderEmptyDetail(false);
    return;
  }
  $('detail').replaceChildren(el('div', 'empty', '正在读取完整内容…'));
  try {
    const item = await api(
      `projects/${encodeURIComponent(state.recordProject)}/${state.kind}/${encodeURIComponent(state.id)}`,
      { revision: state.revision },
      signal,
    );
    renderDetail(item, signal);
    markSelected();
    $('detail').scrollTop = 0;
  } catch (e) {
    if (e.name !== 'AbortError') {
      $('detail').replaceChildren(button('← 返回列表', () => navigate(emptySelection()), 'back-to-list'));
      messageDetail(e.message);
    }
  }
}

function messageDetail(text) {
  $('detail').append(el('div', 'notice error', text));
}

function section(title, child) {
  const s = el('section', 'detail-section');
  s.append(el('h3', '', title));
  if (child) s.append(child);
  return s;
}

function meta(pairs) {
  const dl = el('dl', 'meta-grid');
  for (const [key, value] of pairs) {
    if (value === undefined) continue;
    dl.append(el('dt', '', key), el('dd', '', value === null || value === '' ? '—' : value));
  }
  return dl;
}

function formatLeafValue(key, value) {
  if (value === null || value === undefined) return { text: '—' };
  if (typeof value === 'boolean') return { text: value ? '是' : '否' };
  if (typeof value === 'string') {
    if (TIME_FIELDS.has(key)) {
      const formatted = formatDate(value);
      return { text: formatted, title: formatted !== value ? value : undefined };
    }
    if (ENUM_FIELDS.has(key) || (key === 'source' && LABELS[value])) {
      return { text: LABELS[value] || value };
    }
  }
  return { text: String(value) };
}

// 所有正文只进入 textContent；HTML、链接与命令均作为历史文本展示。
function tree(value, depth = 0, fieldKey = '') {
  if (value === null || typeof value !== 'object') {
    const formatted = formatLeafValue(fieldKey, value);
    const p = el('p', 'text-value', formatted.text);
    if (formatted.title) p.title = formatted.title;
    return p;
  }
  if (Array.isArray(value)) {
    const out = el('div');
    if (!value.length) {
      out.append(el('p', 'muted compact-empty', '无'));
      return out;
    }
    for (const item of value) {
      const entry = el('div', 'array-item');
      entry.append(tree(item, depth + 1));
      out.append(entry);
    }
    return out;
  }
  const out = el('div');
  const entries = Object.entries(value);
  if (!entries.length) {
    out.append(el('p', 'muted compact-empty', '无'));
    return out;
  }
  for (const [key, item] of entries) {
    const label = FIELDS[key] || key;
    if (item !== null && typeof item === 'object') {
      if (isEmptyValue(item)) {
        out.append(el('div', 'field-label', label), el('p', 'muted compact-empty', '无'));
        continue;
      }
      const d = el('details', 'tree');
      d.open = depth < 1;
      d.append(el('summary', '', label));
      const body = el('div', 'tree-body');
      let rendered = false;
      const render = () => {
        if (d.open && !rendered) {
          body.append(tree(item, depth + 1, key));
          rendered = true;
        }
      };
      d.addEventListener('toggle', render);
      d.append(body);
      render();
      out.append(d);
    } else {
      out.append(el('div', 'field-label', label), tree(item, depth + 1, key));
    }
  }
  return out;
}

function rawView(item) {
  const d = el('details', 'tree');
  d.append(el('summary', '', '完整原始 JSON'));
  let built = false;
  d.addEventListener('toggle', () => {
    if (d.open && !built) {
      const jsonText = JSON.stringify(item, null, 2);
      d.append(button('复制 JSON', () => copy(jsonText), 'subtle'), el('pre', 'raw', jsonText));
      built = true;
    }
  });
  return d;
}

function describeTaskChange(item) {
  const currentRev = item.current_task?.revision;
  const currentEpoch = item.current_task?.ownership_epoch;
  if (item.task_change === 'unchanged') {
    return '保存后任务未变更';
  }
  if (item.task_change === 'changed') {
    return currentRev !== undefined
      ? `保存后任务已更新（版本 ${item.task_revision} → ${currentRev}）`
      : '保存后任务已更新';
  }
  if (item.task_change === 'ownership_changed') {
    const parts = [];
    if (currentEpoch !== undefined && currentEpoch !== item.ownership_epoch) {
      parts.push(`代次 ${item.ownership_epoch} → ${currentEpoch}`);
    }
    if (currentRev !== undefined && currentRev !== item.task_revision) {
      parts.push(`版本 ${item.task_revision} → ${currentRev}`);
    }
    return parts.length
      ? `保存后任务归属已变更（${parts.join('，')}）`
      : '保存后任务归属已变更';
  }
  return LABELS[item.task_change] || item.task_change || '—';
}

function renderDetail(item, signal) {
  const root = $('detail');
  root.replaceChildren();

  const toolbar = el('div', 'detail-toolbar');
  const left = el('div', 'detail-toolbar-left');
  left.append(
    button('← 返回列表', () => navigate(emptySelection()), 'back-to-list'),
    badge(item.kind, KINDS[item.kind]),
  );
  const actions = el('div', 'detail-toolbar-actions');
  actions.append(button('复制 ID', () => copy(item.id), 'subtle'));
  const bodyText =
    item.claim ??
    item.observation ??
    (item.snapshot ? JSON.stringify(item.snapshot, null, 2) : [item.goal, item.scope].filter(Boolean).join('\n\n'));
  actions.append(
    button(
      '复制正文',
      () => copy(typeof bodyText === 'string' ? bodyText : JSON.stringify(bodyText, null, 2)),
      'subtle',
    ),
  );
  toolbar.append(left, actions);

  const headingText = item.goal || item.key || item.snapshot?.goal || item.source?.source || '证据详情';
  root.append(
    toolbar,
    el('h2', '', headingText),
    el('p', 'detail-id', `${projectName(item.project_id)} · ${item.id}`),
  );

  if (item.availability && item.availability !== 'available') {
    root.append(
      el(
        'div',
        'notice',
        item.availability === 'unknown'
          ? '正文哈希核验异常，请核对来源。'
          : LABELS[item.availability] || item.availability,
      ),
    );
  }

  if (item.kind === 'tasks') {
    root.append(
      meta([
        ['状态', LABELS[item.status] || item.status],
        ['任务版本', `版本 ${item.revision}`],
        ['归属代次', `第 ${item.ownership_epoch} 代`],
        ['工作区', item.workspace_id],
        ['工作流', item.owner_workflow_id],
      ]),
    );
    if (item.parent_task_id) {
      const actionRow = el('div', 'detail-actions');
      actionRow.append(
        button(
          '查看父任务',
          () => openRecord({ id: item.parent_task_id, project_id: item.project_id }, 'tasks'),
          'subtle',
        ),
      );
      root.append(actionRow);
    }
    if (!isEmptyValue(item.scope)) {
      root.append(section('任务范围', tree(item.scope)));
    }
    const history = section('检查点历史');
    root.append(history);
    loadRelated(history, { kind: 'checkpoints', project_id: item.project_id, parent_id: item.id }, signal);
  } else if (item.kind === 'checkpoints') {
    const snapshot = item.snapshot || {};
    root.append(
      meta([
        ['检查点序号', `第 ${item.sequence} 次`],
        ['阶段', snapshot.stage || '—'],
        ['保存时间', formatDetailDate(item.created_at)],
        ['保存时任务版本', `版本 ${item.task_revision}`],
        ['任务后续变更', describeTaskChange(item)],
      ]),
    );
    const actionRow = el('div', 'detail-actions');
    actionRow.append(
      button(
        '查看所属任务',
        () => openRecord({ id: item.task_id, project_id: item.project_id }, 'tasks'),
        'subtle',
      ),
    );
    root.append(actionRow);

    const hasRefs = Boolean(item.knowledge_refs?.length || item.evidence_refs?.length);
    const order = [
      'scope',
      'progress',
      'next_steps',
      'blockers',
      'completion_conditions',
      'attempts',
      'verifications',
      'unresolved_operations',
      'workspace',
      'no_references_reason',
    ];
    const emptyLabels = [];
    for (const key of new Set([...order, ...Object.keys(snapshot)])) {
      if (!(key in snapshot)) continue;
      if (key === 'stage') continue;
      if (key === 'goal' && snapshot.goal === headingText) continue;
      if (key === 'schema_version' && snapshot.schema_version === 1) continue;
      if (key === 'no_references_reason' && !hasRefs) continue;
      const label = FIELDS[key] || key;
      if (isEmptyValue(snapshot[key])) {
        emptyLabels.push(label);
      } else {
        root.append(section(label, tree(snapshot[key], 0, key)));
      }
    }
    if (emptyLabels.length) {
      root.append(el('div', 'empty-fields', `无内容项：${emptyLabels.join(' · ')}`));
    }

    if (!isEmptyValue(item.service_observation)) {
      root.append(section('保存时的现场观测', tree(item.service_observation)));
    }

    if (!hasRefs) {
      const refSec = section('当时固定的依据');
      refSec.append(el('p', 'muted', '未固定知识或证据引用'));
      if (!isEmptyValue(snapshot.no_references_reason)) {
        refSec.append(el('div', 'field-label', '说明'), tree(snapshot.no_references_reason));
      }
      root.append(refSec);
    } else {
      root.append(
        referenceSection('当时固定的知识', item.knowledge_refs, 'knowledge', item.project_id),
        referenceSection('当时固定的证据', item.evidence_refs, 'evidence', item.project_id),
      );
    }
  } else if (item.kind === 'knowledge') {
    root.append(
      meta([
        ['查看的版本', `版本 ${item.revision}`],
        ['该版本状态', LABELS[item.status] || item.status],
        ['当前版本', `版本 ${item.current_revision}`],
        ['当前状态', LABELS[item.current_status] || item.current_status],
        ['保存时间', formatDetailDate(item.created_at)],
      ]),
    );
    if (item.revision !== item.current_revision) {
      root.append(el('div', 'notice', '正在阅读历史版本，当时的正文与当前状态分别保留。'));
      const actionRow = el('div', 'detail-actions');
      actionRow.append(
        button(
          `查看当前版本（版本 ${item.current_revision}）`,
          () => openRecord({ id: item.id, project_id: item.project_id, revision: item.current_revision }, 'knowledge'),
          'subtle',
        ),
      );
      root.append(actionRow);
    }
    root.append(
      section('知识正文', tree(item.claim)),
      section('适用范围', tree(item.scope)),
      section('来源与版本元数据', tree(item.metadata)),
    );
    const history = section('版本历史');
    root.append(history);
    loadRelated(
      history,
      { kind: 'knowledge', project_id: item.project_id, parent_id: item.id, history: true },
      signal,
      { id: item.id, revision: item.revision },
    );
  } else if (item.kind === 'evidence') {
    root.append(
      meta([
        ['版本', `版本 ${item.revision}`],
        ['观测时间', item.source?.observed_at ? formatDetailDate(item.source.observed_at) : '—'],
        ['来源类型', LABELS[item.source?.source_kind] || item.source?.source_kind || '—'],
        ['内容哈希', item.content_hash],
        ['来源观测 ID', item.origin_observation_id],
      ]),
      section('观测内容', tree(item.observation)),
      section('来源详情', tree(item.source)),
    );
    const history = section('版本历史');
    root.append(history);
    loadRelated(
      history,
      { kind: 'evidence', project_id: item.project_id, parent_id: item.id },
      signal,
      { id: item.id, revision: item.revision },
    );
  }

  root.append(rawView(item));
}

function referenceSection(title, refs, kind, project) {
  const s = section(title);
  if (!refs?.length) {
    s.append(el('p', 'muted', '未固定此类引用'));
    return s;
  }
  for (const ref of refs) {
    const r = el('div', 'reference');
    const header = el('div', 'reference-header');
    header.append(el('div', 'detail-id', `${ref.object_id} · 版本 ${ref.revision}`));
    const badges = el('div', 'reference-badges');
    badges.append(badge(ref.availability));
    if (ref.current_change) badges.append(badge(ref.current_change));
    header.append(badges);
    r.append(header);

    if (kind === 'knowledge' && ref.current_revision && ref.current_revision !== ref.revision) {
      r.append(
        el(
          'p',
          'text-value',
          `已固定版本 ${ref.revision}，当前最新为版本 ${ref.current_revision}`,
        ),
      );
    }
    if (ref.ref?.purpose) {
      r.append(el('p', 'text-value', ref.ref.purpose));
    }

    const actionRow = el('div', 'reference-actions');
    if (ref.availability !== 'missing') {
      actionRow.append(
        button(
          '阅读当时版本',
          () => openRecord({ id: ref.object_id, project_id: project, revision: ref.revision }, kind),
          'subtle',
        ),
      );
    }
    if (
      kind === 'knowledge' &&
      ref.current_revision &&
      ref.current_revision !== ref.revision &&
      ref.current_change !== 'missing'
    ) {
      actionRow.append(
        button(
          `查看当前版本（版本 ${ref.current_revision}）`,
          () => openRecord({ id: ref.object_id, project_id: project, revision: ref.current_revision }, kind),
          'subtle',
        ),
      );
    }
    if (actionRow.childElementCount) r.append(actionRow);
    r.append(rawView(ref));
    s.append(r);
  }
  return s;
}

async function loadRelated(target, query, signal, currentMatch = null) {
  const list = el('div');
  target.append(list);
  const more = button('加载更多', load, 'load-more');
  more.hidden = true;
  target.append(more);
  let cursor = null;
  let errorNotice;

  async function load() {
    errorNotice?.remove();
    errorNotice = null;
    more.textContent = '加载更多';
    setLoading(more, true);
    try {
      const page = await api('records', { ...query, limit: 50, cursor }, signal);
      for (const item of page.items) {
        const isCurrent =
          currentMatch &&
          item.id === currentMatch.id &&
          Number(item.revision) === Number(currentMatch.revision);
        const b = button(
          '',
          () => openRecord(item, query.kind),
          'version' + (isCurrent ? ' current' : ''),
        );
        const header = el('div', 'version-header');
        const titleRow = el('div', 'version-title');
        titleRow.append(el('strong', '', versionLabel(query.kind, item.revision)));
        if (item.status) titleRow.append(badge(item.status));
        if (isCurrent) titleRow.append(el('span', 'pill', '当前查看'));
        header.append(titleRow);
        if (item.saved_at) {
          const ts = timeNode(item.saved_at);
          ts.className = 'muted';
          header.append(ts);
        }
        b.append(header);
        if (item.preview) {
          b.append(el('div', 'version-preview', item.preview));
        }
        list.append(b);
      }
      if (!cursor && !page.items.length) {
        list.append(el('p', 'muted', '暂无记录'));
      }
      cursor = page.next_cursor;
      more.hidden = !page.has_more;
    } catch (e) {
      if (e.name !== 'AbortError') {
        errorNotice = el('p', 'notice error', e.message);
        list.append(errorNotice);
        more.textContent = '重试';
        more.hidden = false;
      }
    } finally {
      if (!signal.aborted) setLoading(more, false);
    }
  }

  await load();
}

function createThemeIcon(isDark) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.5');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  if (isDark) {
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', 'M13.2 9.9A5.5 5.5 0 0 1 6.1 2.8a5.6 5.6 0 1 0 7.1 7.1Z');
    svg.append(path);
  } else {
    const circle = document.createElementNS(ns, 'circle');
    circle.setAttribute('cx', '8');
    circle.setAttribute('cy', '8');
    circle.setAttribute('r', '3');
    svg.append(circle);
    for (const [x1, y1, x2, y2] of [
      [8, 1.5, 8, 3],
      [8, 13, 8, 14.5],
      [1.5, 8, 3, 8],
      [13, 8, 14.5, 8],
      [3.4, 3.4, 4.5, 4.5],
      [11.5, 11.5, 12.6, 12.6],
      [12.6, 3.4, 11.5, 4.5],
      [4.5, 11.5, 3.4, 12.6],
    ]) {
      const line = document.createElementNS(ns, 'line');
      line.setAttribute('x1', String(x1));
      line.setAttribute('y1', String(y1));
      line.setAttribute('x2', String(x2));
      line.setAttribute('y2', String(y2));
      svg.append(line);
    }
  }
  return svg;
}

function activeTheme() {
  const explicit = document.documentElement.dataset.theme;
  if (explicit === 'dark' || explicit === 'light') return explicit;
  return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function syncThemeButton() {
  const isDark = activeTheme() === 'dark';
  const btn = $('theme');
  btn.replaceChildren(createThemeIcon(isDark), el('span', '', isDark ? '深色' : '浅色'));
  btn.setAttribute('aria-pressed', String(isDark));
  btn.setAttribute('aria-label', isDark ? '切换到浅色主题（当前为深色）' : '切换到深色主题（当前为浅色）');
  btn.title = isDark ? '当前为深色主题，点击切换到浅色' : '当前为浅色主题，点击切换到深色';
}

async function refresh() {
  refreshController?.abort();
  const controller = new AbortController();
  refreshController = controller;
  const {signal} = controller;
  clearTimeout(searchTimer);
  clearTimeout(projectSearchTimer);
  listController?.abort();
  detailController?.abort();
  projectController?.abort();
  loadedProjectId = null;
  setLoading($('refresh'), true);
  $('global-message').hidden = true;
  try {
    const source = await api('source', {}, signal);
    if (signal.aborted) return;
    sourceReady = source.state === 'ready';
    currentDataDir = source.data_dir || '';
    $('data-dir').textContent = formatDataDirTail(currentDataDir);
    $('data-dir').title = currentDataDir;
    $('data-dir-row').hidden = !currentDataDir;

    if (!sourceReady) {
      setSourceIndicator('warn', '尚无记忆数据库');
      $('global-message').hidden = false;
      message(
        $('global-message'),
        '此数据目录尚无记忆数据库。请使用已经保存过记忆的数据目录，然后刷新。',
      );
      $('projects').replaceChildren();
      $('records').replaceChildren();
      $('detail').replaceChildren();
      $('count').textContent = '';
      $('more').hidden = true;
      $('more-projects').hidden = true;
      return;
    }

    setSourceIndicator('ready', '本地连接 · 只读');
    await loadProjects(true);
    if (signal.aborted) return;
    await route(true);
  } catch (e) {
    if (signal.aborted || e.name === 'AbortError') return;
    sourceReady = false;
    setSourceIndicator('error', '连接不可用');
    $('global-message').hidden = false;
    message($('global-message'), e.message, true);
  } finally {
    if (refreshController === controller) setLoading($('refresh'), false);
  }
}

$('all-projects').addEventListener('click', () => {
  navigate({ project: '', workspace: '', ...emptySelection() });
});

$('project-search').addEventListener('input', () => {
  clearTimeout(projectSearchTimer);
  projectController?.abort();
  projectSearchTimer = setTimeout(() => loadProjects(true), 220);
});

$('more-projects').addEventListener('click', () => loadProjects(false));

$('copy-data-dir').addEventListener('click', () => {
  if (currentDataDir) copy(currentDataDir);
});

for (const b of document.querySelectorAll('[data-kind]')) {
  b.addEventListener('click', () => {
    navigate({ kind: b.dataset.kind, status: '', workspace: '', history: false, ...emptySelection() });
  });
}

$('query').addEventListener('input', () => {
  clearTimeout(searchTimer);
  listController?.abort();
  searchTimer = setTimeout(() => navigate({ q: $('query').value, ...emptySelection() }, true), 250);
});

$('filters').addEventListener('submit', (e) => {
  e.preventDefault();
  navigate({ q: $('query').value, ...emptySelection() }, true);
});

$('status').addEventListener('change', () => {
  navigate({ status: $('status').value, ...emptySelection() });
});

$('workspace').addEventListener('change', () => {
  navigate({ workspace: $('workspace').value, ...emptySelection() });
});

$('history').addEventListener('change', () => {
  navigate({ history: $('history').checked, ...emptySelection() });
});

$('sort').addEventListener('change', () => {
  navigate({ sort: $('sort').value, ...emptySelection() });
});

$('more').addEventListener('click', () => loadRecords(false));
$('refresh').addEventListener('click', refresh);

syncThemeButton();

const darkMedia = matchMedia('(prefers-color-scheme: dark)');
if (darkMedia.addEventListener) {
  darkMedia.addEventListener('change', syncThemeButton);
}
if (typeof MutationObserver === 'function') {
  new MutationObserver(() => syncThemeButton()).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme'],
  });
}

$('theme').addEventListener('click', () => {
  const next = activeTheme() === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  try {
    localStorage.setItem('retenixa-theme', next);
  } catch {
    // Ignore storage restrictions.
  }
  syncThemeButton();
});

document.querySelector('.skip')?.addEventListener('click', event => {
  event.preventDefault();
  if (state.id && matchMedia('(max-width: 900px)').matches) navigate(emptySelection(), true);
  $('records').focus();
  $('records').scrollIntoView({block: 'start'});
});

const brand = document.querySelector('.brand');
if (brand) brand.href = location.pathname + location.search;

window.addEventListener('hashchange', () => {
  clearTimeout(searchTimer);
  if (consumeAccessToken()) refresh();
  else route();
});

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && state.id) {
    navigate(emptySelection());
    $('records').focus();
  }
});

refresh();
