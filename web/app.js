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
  try {
    accessToken = sessionStorage.getItem(ACCESS_STORAGE_KEY) || '';
  } catch {}
}

const KIND_KEYS = ['tasks', 'checkpoints', 'knowledge', 'evidence'];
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

const BADGE_TONE = {
  in_progress: 'info',
  planned: 'info',
  executed_unverified: 'info',
  changed: 'info',
  completed: 'success',
  active: 'success',
  available: 'success',
  verified: 'success',
  consistent_for_observed_files: 'success',
  unchanged: 'success',
  blocked: 'warn',
  disputed: 'warn',
  unknown: 'warn',
  changed_during_observation: 'warn',
  failed: 'danger',
  retracted: 'danger',
  missing: 'danger',
  purged: 'danger',
  ownership_changed: 'danger',
  abandoned: 'neutral',
  candidate: 'neutral',
  superseded: 'neutral',
  agent_reported: 'neutral',
  service_observed: 'neutral',
  imported: 'neutral',
  caller_explicit: 'neutral',
  known: 'neutral',
};

const FIELDS = {
  goal: '目标',
  scope: '范围',
  stage: '阶段',
  completion_conditions: '完成条件',
  progress: '进展',
  attempts: '尝试记录',
  verifications: '验证',
  unresolved_operations: '未结操作',
  blockers: '阻塞项',
  next_steps: '下一步计划',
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
  verification_method: '核验方式',
  observed_at: '观测时间',
  branch: '分支',
  head: 'HEAD 提交',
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
  path_prefix: '路径前缀',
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

const ENUM_FIELDS = new Set(['state', 'status', 'source_kind', 'selection', 'consistency']);
const TIME_FIELDS = new Set(['observed_at', 'created_at']);

const projectNames = new Map();
const projectButtons = new Map();
const recordButtons = new Map();
let selectedProject;
let selectedRecord;
let state = readRoute();
let listController;
let detailController;
let projectController;
let refreshController;
let activeListKey = '';
let loadedProjectId = null;
let currentProjectMeta = null;
let globalSummary = { counts: null, task_statuses: [] };
let nextCursor = null;
let projectCursor = null;
let projectBusy = false;
let projectSearchTimer;
let searchTimer;
let toastHideTimer;
let toastCleanupTimer;
let sourceReady = false;
let multipleProjects = false;
let currentDataDir = '';
let detailHasContent = false;
let matchCursor = -1;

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

function svgIcon(kind) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.5');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');

  const add = (tag, attrs) => {
    const node = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    svg.append(node);
  };

  if (kind === 'sun') {
    add('circle', { cx: 8, cy: 8, r: 3 });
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
      add('line', { x1, y1, x2, y2 });
    }
  } else if (kind === 'moon') {
    add('path', { d: 'M13.2 9.9A5.5 5.5 0 0 1 6.1 2.8a5.6 5.6 0 1 0 7.1 7.1Z' });
  } else if (kind === 'warn') {
    add('path', { d: 'M8 2.2 14.2 13H1.8Z' });
    add('line', { x1: 8, y1: 6.2, x2: 8, y2: 9.2 });
    add('line', { x1: 8, y1: 11.2, x2: 8.01, y2: 11.2 });
  } else if (kind === 'info') {
    add('circle', { cx: 8, cy: 8, r: 5.8 });
    add('line', { x1: 8, y1: 7.4, x2: 8, y2: 11 });
    add('line', { x1: 8, y1: 5.2, x2: 8.01, y2: 5.2 });
  } else if (kind === 'copy') {
    add('rect', { x: 5.5, y: 5.5, width: 8, height: 8, rx: 1.5 });
    add('path', { d: 'M3.5 10.5H3a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1h6.5a1 1 0 0 1 1 1v.5' });
  }
  return svg;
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
  const asciiLower = (value) => value.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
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

function textEl(tag, className, text, query = '') {
  const node = el(tag, className);
  appendHighlighted(node, text, query);
  return node;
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

function badge(value, customLabel, customTone) {
  const text = customLabel ?? (LABELS[value] || value);
  const tone = customTone ?? BADGE_TONE[value] ?? 'neutral';
  return el('span', `badge ${tone}`, text);
}

function message(target, text, error = false) {
  target.replaceChildren(el('div', 'notice' + (error ? ' error' : ''), text));
}

function toast(text) {
  clearTimeout(toastHideTimer);
  clearTimeout(toastCleanupTimer);
  const node = $('toast');
  node.textContent = text;
  node.hidden = false;
  requestAnimationFrame(() => node.classList.add('visible'));
  toastHideTimer = setTimeout(() => {
    node.classList.remove('visible');
    toastCleanupTimer = setTimeout(() => {
      node.hidden = true;
    }, 200);
  }, 2400);
}

async function copy(text, label = '') {
  try {
    await navigator.clipboard.writeText(String(text));
    toast(label ? `已复制${label}` : '已复制');
  } catch {
    toast('浏览器未允许复制，请手动选中复制');
  }
}

function emptySelection() {
  return { id: '', recordProject: '', revision: '' };
}

function openRecord(item, kind = state.kind) {
  const switchingKind = kind !== state.kind;
  navigate({
    ...(switchingKind ? { status: '', workspace: kind === 'evidence' ? '' : state.workspace, history: false } : {}),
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
  return kind === 'checkpoints' ? `第 ${revision} 次` : `v${revision}`;
}

function setSourceIndicator(mode, label) {
  const dot = $('live-dot');
  dot.classList.remove('warn', 'error');
  if (mode === 'warn') dot.classList.add('warn');
  if (mode === 'error') dot.classList.add('error');
  $('source-state').textContent = label;
}

function updateSummaryUI() {
  const active = state.project ? currentProjectMeta : globalSummary;
  const counts = active?.counts || globalSummary?.counts;
  for (const kind of KIND_KEYS) {
    const pill = document.querySelector(`[data-kind-count="${kind}"]`);
    if (!pill) continue;
    const raw = counts ? counts[kind] : null;
    if (raw === null || raw === undefined) {
      pill.hidden = true;
      pill.textContent = '';
    } else {
      pill.textContent = String(raw);
      pill.hidden = false;
    }
  }
  const totalProjects = globalSummary?.counts?.projects;
  if (totalProjects !== null && totalProjects !== undefined) {
    $('all-projects-count').textContent = String(totalProjects);
    $('all-projects-count').hidden = false;
  } else {
    $('all-projects-count').hidden = true;
  }
  renderProjectStats(active?.task_statuses || [], Boolean(state.project));
}

function closeMobileSidebar() {
  document.body.classList.remove('sidebar-open');
  $('sidebar-backdrop').hidden = true;
}

function isCompactViewport() {
  return matchMedia('(max-width: 768px)').matches;
}

function toggleSidebar() {
  if (isCompactViewport()) {
    const nextOpen = !document.body.classList.contains('sidebar-open');
    document.body.classList.toggle('sidebar-open', nextOpen);
    $('sidebar-backdrop').hidden = !nextOpen;
    return;
  }
  const collapsed = document.documentElement.dataset.sidebar === 'collapsed';
  if (collapsed) {
    delete document.documentElement.dataset.sidebar;
  } else {
    document.documentElement.dataset.sidebar = 'collapsed';
  }
  try {
    localStorage.setItem('retenixa-sidebar', collapsed ? 'open' : 'collapsed');
  } catch {}
}

async function loadProjects(reset = true) {
  if (!sourceReady) return;
  if (reset) {
    projectController?.abort();
    projectController = new AbortController();
    projectCursor = null;
  } else if (projectBusy) {
    return;
  }
  const signal = projectController.signal;
  const searchVal = $('project-search').value.trim();
  $('project-search-clear').hidden = !searchVal;
  projectBusy = true;
  setLoading($('more-projects'), true);
  try {
    const page = await api('projects', { q: searchVal, limit: 50, cursor: projectCursor }, signal);
    if (reset) {
      projectButtons.clear();
      $('projects').replaceChildren();
    }
    if (reset && !searchVal) {
      multipleProjects = page.items.length > 1 || Boolean(page.has_more);
    }
    for (const p of page.items) {
      projectNames.set(p.id, p.name);
      if (projectButtons.has(p.id)) continue;
      const b = button(
        '',
        () => {
          closeMobileSidebar();
          navigate({ project: p.id, workspace: '', ...emptySelection() });
        },
        'project',
      );
      b.dataset.project = p.id;
      projectButtons.set(p.id, b);
      b.title = p.location || p.id;
      b.append(
        el('strong', '', p.name),
        el('small', '', p.location || p.id),
        el('small', '', `${p.task_count} 任务 · ${p.workspace_count} 工作区`),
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
      projectButtons.clear();
      selectedProject = null;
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

function selectButton(previous, next) {
  if (previous !== next) {
    previous?.classList.remove('selected');
    previous?.removeAttribute('aria-current');
    next?.classList.add('selected');
    next?.setAttribute('aria-current', 'true');
  }
  return next;
}

function markSelected() {
  const all = $('all-projects');
  all.classList.toggle('selected', !state.project);
  all.setAttribute('aria-current', String(!state.project));
  selectedProject = selectButton(selectedProject, projectButtons.get(state.project));
  const key = `${state.recordProject}:${state.id}:${state.revision}`;
  selectedRecord = selectButton(selectedRecord, recordButtons.get(key));
  syncProjectStatsActive();
}

function hasActiveFilters() {
  return Boolean(state.q || state.status || state.workspace || (state.kind === 'knowledge' && state.history));
}

function fillFilters() {
  $('query').value = state.q;
  $('query-clear').hidden = !state.q;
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
  $('reset-filters').hidden = !hasActiveFilters();
  for (const b of document.querySelectorAll('[data-kind]')) {
    b.setAttribute('aria-current', String(b.dataset.kind === state.kind));
  }
  syncProjectStatsActive();
}

function renderProjectStats(statuses, showEmpty) {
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
    if (showEmpty) {
      host.append(el('span', 'muted', '暂无任务'));
      host.hidden = false;
    } else {
      host.hidden = true;
    }
    return;
  }
  const ordered = [
    ...TASK_STATUS_ORDER.filter((s) => counts.has(s)),
    ...[...counts.keys()].filter((s) => !TASK_STATUS_ORDER.includes(s)),
  ];
  for (const status of ordered) {
    const count = counts.get(status);
    const tone = BADGE_TONE[status] || 'neutral';
    const chip = button(
      '',
      () => {
        const nextStatus = state.kind === 'tasks' && state.status === status ? '' : status;
        navigate({ kind: 'tasks', status: nextStatus, ...emptySelection() });
      },
      `stat-chip ${tone}`,
    );
    chip.dataset.status = status;
    chip.title = `筛选“${LABELS[status] || status}”状态的任务`;
    chip.append(el('span', 'dot'), el('span', '', `${LABELS[status] || status} ${count}`));
    host.append(chip);
  }
  host.hidden = false;
  syncProjectStatsActive();
}

function setProjectInfoOpen(open) {
  $('project-info-panel').hidden = !open;
  $('project-info-toggle').setAttribute('aria-expanded', String(open));
}

function metaBlock(title, lines, copyValue = '', copyLabel = '') {
  const block = el('div', 'project-meta-block');
  const head = el('div', 'project-meta-head');
  head.append(el('span', '', title));
  if (copyValue) {
    head.append(button('复制', () => copy(copyValue, copyLabel || title), 'icon-btn'));
  }
  block.append(head);
  for (const line of lines) {
    block.append(el('div', 'meta-line', line));
  }
  return block;
}

async function projectMetadata(signal) {
  $('project-title').textContent = state.project ? projectName(state.project) : '全部项目';
  $('project-info-toggle').hidden = !state.project;
  setProjectInfoOpen(false);
  $('project-metadata').replaceChildren();
  $('workspace').replaceChildren(new Option('全部工作区', ''));
  if (!state.project) {
    setProjectInfoOpen(false);
    loadedProjectId = '';
    currentProjectMeta = null;
    updateSummaryUI();
    return;
  }
  const p = await api('projects/' + encodeURIComponent(state.project), {}, signal);
  loadedProjectId = p.id;
  currentProjectMeta = p;
  projectNames.set(p.id, p.name);
  $('project-title').textContent = p.name;
  updateSummaryUI();

  if (p.merged_into) {
    const n = el('div', 'callout warn');
    n.append(
      el('div', 'callout-title', '该项目已合并'),
      el('div', 'callout-body', `于 ${formatDate(p.merged_into.merged_at)} 合并，所有记忆记录已迁移至目标项目。`),
    );
    const actions = el('div', 'detail-actions');
    actions.append(
      button(
        '打开目标项目',
        () => navigate({ project: p.merged_into.target_project_id, workspace: '', ...emptySelection() }),
        'subtle',
      ),
    );
    n.append(actions);
    $('project-metadata').append(n);
    setProjectInfoOpen(true);
  }

  const grid = el('div', 'project-info-grid');
  grid.append(
    metaBlock('项目标识', [`ID: ${p.id}`, `登记时间: ${formatDate(p.created_at)}`], p.id, '项目 ID'),
  );

  for (const l of p.locations || []) {
    const title = l.kind === 'git' ? 'Git 仓库' : l.kind === 'path' ? '目录路径' : '位置标识';
    const locValue = l.path || l.identity_key;
    grid.append(metaBlock(title, [locValue], locValue, '项目路径'));
  }

  for (const w of p.workspaces || []) {
    const displayRoot = w.display_root || w.root;
    const label = w.label || displayRoot;
    const option = new Option(label, w.id);
    option.title = displayRoot;
    $('workspace').append(option);
    grid.append(metaBlock(label, [displayRoot, `工作区 ID: ${w.id}`], displayRoot, '工作区路径'));
  }

  $('project-metadata').append(grid);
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
    let previewText = item.preview;
    if (state.q) {
      const asciiLower = (v) => v.replace(/[A-Z]/g, (c) => c.toLowerCase());
      const idx = asciiLower(previewText).indexOf(asciiLower(state.q));
      if (idx > 24) {
        previewText = '…' + previewText.slice(idx - 16);
      }
    }
    const previewEl = el('p', 'record-preview');
    appendHighlighted(previewEl, previewText, state.q);
    b.append(previewEl);
  }

  const metaRow = el('div', 'record-meta');
  if (item.status) metaRow.append(badge(item.status));
  if (item.revision) metaRow.append(el('span', 'tabular', versionLabel(state.kind, item.revision)));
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
  root.classList.remove('is-loading');
  root.replaceChildren();
  detailHasContent = false;
  const w = el('div', 'welcome');
  w.append(el('span', 'welcome-icon', '◎'));
  if (!listEmpty) {
    w.append(
      el('h2', '', '选择左侧记录查看详情'),
      el('p', '', '可查看结构化快照、版本历史与保存时固定的知识及证据引用。'),
    );
  } else if (state.q) {
    w.append(
      el('h2', '', `没有找到匹配的${KINDS[state.kind]}`),
      el('p', '', '可缩短关键词、重置筛选或切换到其他记忆类型。'),
      button('重置筛选', resetAllFilters, 'subtle'),
    );
  } else if (hasActiveFilters()) {
    w.append(
      el('h2', '', `当前筛选条件下暂无${KINDS[state.kind]}`),
      el('p', '', '可重置状态或工作区筛选查看全部记录。'),
      button('重置筛选', resetAllFilters, 'subtle'),
    );
  } else {
    w.append(
      el('h2', '', `暂无${KINDS[state.kind]}`),
      el('p', '', '切换上方标签页或左侧项目浏览其他记忆。'),
    );
  }
  root.append(w);
}

function resetAllFilters() {
  navigate({ q: '', status: '', workspace: '', history: false, ...emptySelection() });
}

async function loadRecords(reset = false) {
  const controller = listController;
  const signal = controller.signal;
  setLoading($('more'), true);
  $('more').textContent = '加载更多';
  $('records').querySelector('.records-load-error')?.remove();
  if (reset) {
    $('list-progress').hidden = false;
    $('records').classList.add('is-loading');
  }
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
    if (reset) {
      recordButtons.clear();
      $('records').replaceChildren();
    }
    for (const item of page.items) {
      const row = recordElement(item);
      if (recordButtons.has(row.dataset.record)) continue;
      recordButtons.set(row.dataset.record, row);
      $('records').append(row);
    }
    if (reset && !page.items.length) {
      const box = el('div', 'empty');
      if (state.q) {
        box.append(el('span', '', '没有匹配的记录，可缩短关键词或切换类型。'));
        box.append(button('清空搜索', () => navigate({ q: '', ...emptySelection() }), 'subtle'));
      } else if (hasActiveFilters()) {
        box.append(el('span', '', '当前筛选条件下没有记录。'));
        box.append(button('重置筛选', resetAllFilters, 'subtle'));
      } else {
        box.append(el('span', '', `暂无${KINDS[state.kind]}记录。`));
      }
      $('records').append(box);
    }
    nextCursor = page.next_cursor;
    $('more').hidden = !page.has_more;
    const shown = recordButtons.size;
    const prefix = state.q ? '匹配 ' : `${KINDS[state.kind]} · `;
    $('count').textContent = `${prefix}${shown} 条${page.has_more ? ' · 还有更多' : ''}`;
    if (reset && !state.id) {
      renderEmptyDetail(page.items.length === 0);
    }
    markSelected();
  } catch (e) {
    if (e.name !== 'AbortError') {
      if (reset) {
        recordButtons.clear();
        selectedRecord = null;
        message($('records'), e.message, true);
        $('more').hidden = true;
        $('count').textContent = '';
        activeListKey = '';
      } else {
        $('records').append(el('p', 'notice error records-load-error', e.message));
        $('more').textContent = '重试';
        $('more').hidden = false;
      }
    }
  } finally {
    if (!signal.aborted) {
      setLoading($('more'), false);
      $('list-progress').hidden = true;
      $('records').classList.remove('is-loading');
    }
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
    $('count').textContent = '读取中…';
    if (!recordButtons.size) {
      $('records').replaceChildren(el('div', 'empty', '正在读取记忆…'));
    }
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
    if (!needList) renderEmptyDetail(false);
    return;
  }

  if (detailHasContent) {
    $('detail').classList.add('is-loading');
  } else {
    $('detail').replaceChildren(el('div', 'empty', '正在读取详情…'));
  }

  try {
    const item = await api(
      `projects/${encodeURIComponent(state.recordProject)}/${state.kind}/${encodeURIComponent(state.id)}`,
      { revision: state.revision },
      signal,
    );
    $('detail').classList.remove('is-loading');
    renderDetail(item, signal);
    detailHasContent = true;
    $('detail').scrollTop = 0;
  } catch (e) {
    if (e.name !== 'AbortError') {
      $('detail').classList.remove('is-loading');
      detailHasContent = false;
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

function meta(cells) {
  const dl = el('dl', 'meta-grid');
  for (const [key, value] of cells) {
    if (value === undefined) continue;
    const cell = el('div', 'meta-cell');
    cell.append(el('dt', '', key));
    const dd = el('dd', '');
    if (value instanceof Node) {
      dd.append(value);
    } else {
      dd.textContent = value === null || value === '' ? '—' : String(value);
    }
    cell.append(dd);
    dl.append(cell);
  }
  return dl;
}

function copyableValue(text, label) {
  const wrap = el('span', 'kv-inline');
  wrap.append(el('span', 'mono', text));
  const btn = button('复制', () => copy(text, label), 'icon-btn');
  wrap.append(btn);
  return wrap;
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

// 所有正文只进入 textContent / textNode；HTML、链接与命令均作为纯文本展示。
function tree(value, depth = 0, fieldKey = '') {
  if (value === null || typeof value !== 'object') {
    const formatted = formatLeafValue(fieldKey, value);
    const p = textEl('p', 'text-value', formatted.text, state.q);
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

function rawView(item, title = '完整原始 JSON') {
  const d = el('details', 'tree raw-wrap');
  d.append(el('summary', '', title));
  let built = false;
  d.addEventListener('toggle', () => {
    if (d.open && !built) {
      const jsonText = JSON.stringify(item, null, 2);
      const actions = el('div', 'raw-actions');
      actions.append(button('复制 JSON', () => copy(jsonText, ' JSON'), 'subtle'));
      d.append(actions, el('pre', 'raw', jsonText));
      built = true;
    }
  });
  return d;
}

function callout(tone, title, bodyTextOrNode) {
  const box = el('div', `callout ${tone}`);
  const titleRow = el('div', 'callout-title');
  titleRow.append(svgIcon(tone === 'info' ? 'info' : 'warn'), el('span', '', title));
  box.append(titleRow);
  if (typeof bodyTextOrNode === 'string') {
    box.append(textEl('div', 'callout-body', bodyTextOrNode, state.q));
  } else if (bodyTextOrNode instanceof Node) {
    box.append(bodyTextOrNode);
  }
  return box;
}

function jumpBar(label, statusValue, titleText, actionLabel, onClick) {
  const bar = el('div', 'jump-bar');
  const main = el('div', 'jump-bar-main');
  main.append(el('span', 'jump-bar-label', label));
  if (statusValue) main.append(badge(statusValue));
  main.append(textEl('span', 'jump-bar-title', titleText, state.q));
  bar.append(main, button(actionLabel, onClick, 'subtle'));
  return bar;
}

function describeTaskChangeNode(item) {
  const currentRev = item.current_task?.revision;
  const currentEpoch = item.current_task?.ownership_epoch;
  const wrap = el('span', 'kv-inline');
  if (item.task_change === 'unchanged') {
    wrap.append(badge('unchanged', '保存后未变更'));
  } else if (item.task_change === 'changed') {
    const label = currentRev !== undefined ? `已更新 (v${item.task_revision} → v${currentRev})` : '保存后已更新';
    wrap.append(badge('changed', label));
  } else if (item.task_change === 'ownership_changed') {
    const parts = [];
    if (currentEpoch !== undefined && currentEpoch !== item.ownership_epoch) {
      parts.push(`代次 ${item.ownership_epoch} → ${currentEpoch}`);
    }
    if (currentRev !== undefined && currentRev !== item.task_revision) {
      parts.push(`v${item.task_revision} → v${currentRev}`);
    }
    wrap.append(badge('ownership_changed', parts.length ? `归属变更 (${parts.join('，')})` : '归属已变更'));
  } else {
    wrap.append(el('span', '', LABELS[item.task_change] || item.task_change || '—'));
  }
  return wrap;
}

function observedText(obs) {
  if (!obs || typeof obs !== 'object') return { text: '—', known: false };
  if (obs.state === 'known') return { text: String(obs.value ?? ''), known: true };
  return { text: obs.reason ? `未知（${obs.reason}）` : '未知', known: false };
}

function renderWorkspaceObservation(ws, projectId, serviceObs) {
  const wrap = el('div');
  const strip = el('div', 'ws-strip');
  if (ws.consistency) {
    strip.append(el('span', 'ws-kv', '一致性：'), badge(ws.consistency));
  }
  if (ws.observed_at) {
    const t = el('span', 'ws-kv');
    t.append(el('span', 'muted', '观测时间：'), el('span', 'tabular', formatDetailDate(ws.observed_at)));
    strip.append(t);
  }
  const branch = observedText(ws.branch);
  const head = observedText(ws.head);
  const base = observedText(ws.base_commit);

  const addKv = (label, obsObj, isHash = false) => {
    const item = el('span', 'ws-kv');
    item.append(el('span', 'muted', `${label}：`));
    if (obsObj.known && isHash) {
      const short = obsObj.text.slice(0, 10);
      const code = el('span', 'mono', short);
      code.title = obsObj.text;
      item.append(code, button('复制', () => copy(obsObj.text, label), 'icon-btn'));
    } else {
      item.append(el('span', obsObj.known ? 'mono' : 'muted', obsObj.text));
    }
    strip.append(item);
  };
  addKv('分支', branch);
  addKv('HEAD', head, true);
  addKv('基准提交', base, true);
  wrap.append(strip);

  if (Array.isArray(ws.related_files) && ws.related_files.length) {
    const tableWrap = el('div', 'file-table-wrap');
    const table = el('table', 'file-table');
    const thead = el('thead');
    const hrow = el('tr');
    hrow.append(el('th', '', '相关文件'), el('th', '', 'SHA-256'), el('th', '', '观测时间'));
    thead.append(hrow);
    table.append(thead);

    const tbody = el('tbody');
    for (const f of ws.related_files) {
      const tr = el('tr');
      const pathTd = el('td', 'mono');
      appendHighlighted(pathTd, f.path, state.q);

      const shaTd = el('td', '');
      const shaObs = observedText(f.sha256);
      if (shaObs.known) {
        const span = el('span', 'mono', shaObs.text.slice(0, 12));
        span.title = shaObs.text;
        shaTd.append(span);
      } else {
        shaTd.append(el('span', 'muted', shaObs.text));
      }

      const timeTd = el('td', 'muted tabular', f.observed_at ? formatDate(f.observed_at) : '—');
      tr.append(pathTd, shaTd, timeTd);
      tbody.append(tr);
    }
    table.append(tbody);
    tableWrap.append(table);
    wrap.append(tableWrap);
  }

  if (!isEmptyValue(serviceObs)) {
    const d = el('details', 'tree');
    d.append(el('summary', '', '服务现场观测明细'));
    const body = el('div', 'tree-body');
    body.append(tree(serviceObs));
    d.append(body);
    wrap.append(d);
  }

  const sec = section('保存时工作区与现场观测', wrap);
  if (ws.workspace_id) {
    sec.firstElementChild.textContent = `保存时工作区与现场观测 · ${ws.workspace_id.slice(0, 8)}`;
  }
  return sec;
}

function renderProgressList(items) {
  const stack = el('div', 'card-stack');
  for (const p of items) {
    const card = el('div', 'item-card');
    const head = el('div', 'item-card-head');
    head.append(textEl('div', 'item-card-title', p.description, state.q));
    if (p.state) head.append(badge(p.state));
    card.append(head);
    if (Array.isArray(p.artifacts) && p.artifacts.length) {
      const chips = el('div', 'chip-list');
      for (const art of p.artifacts) {
        chips.append(textEl('span', 'tag mono', art, state.q));
      }
      card.append(chips);
    }
    stack.append(card);
  }
  return stack;
}

function renderAttemptList(items) {
  const stack = el('div', 'card-stack');
  for (const a of items) {
    const card = el('div', 'item-card' + (a.state === 'failed' ? ' state-failed' : ''));
    const head = el('div', 'item-card-head');
    head.append(textEl('div', 'item-card-title', a.goal, state.q));
    if (a.state) head.append(badge(a.state));
    card.append(head);

    if (a.method) {
      card.append(textEl('div', 'item-card-body', `做法：${a.method}`, state.q));
    }
    if (a.result) {
      card.append(textEl('div', 'item-card-sub', `结果：${a.result}`, state.q));
    }
    const reasonObs = observedText(a.reason);
    if (reasonObs.text !== '—') {
      card.append(textEl('div', 'item-card-sub', `原因：${reasonObs.text}`, state.q));
    }
    if (Array.isArray(a.conditions) && a.conditions.length) {
      const chips = el('div', 'chip-list');
      for (const cond of a.conditions) {
        chips.append(textEl('span', 'tag', cond, state.q));
      }
      card.append(chips);
    }
    stack.append(card);
  }
  return stack;
}

function renderVerificationList(items, projectId) {
  const stack = el('div', 'card-stack');
  for (const v of items) {
    const card = el('div', 'item-card' + (v.state === 'failed' ? ' state-failed' : ''));
    const head = el('div', 'item-card-head');
    head.append(textEl('div', 'item-card-title', v.description, state.q));
    if (v.state) head.append(badge(v.state));
    card.append(head);

    if (v.result) {
      card.append(textEl('div', 'item-card-body', v.result, state.q));
    }
    if (Array.isArray(v.evidence_ids) && v.evidence_ids.length) {
      const chips = el('div', 'chip-list');
      for (const evId of v.evidence_ids) {
        const chip = button(
          `证据 ${evId.slice(0, 8)}…`,
          () => openRecord({ id: evId, project_id: projectId }, 'evidence'),
          'tag tag-link mono',
        );
        chip.title = `查看证据 ${evId}`;
        chips.append(chip);
      }
      card.append(chips);
    }
    stack.append(card);
  }
  return stack;
}

function renderUnresolvedList(items) {
  const stack = el('div', 'card-stack');
  for (const op of items) {
    const card = el('div', 'item-card');
    const head = el('div', 'item-card-head');
    head.append(textEl('div', 'item-card-title', `${op.host || '未知宿主'} · ${op.operation_id}`, state.q));
    if (op.state) head.append(badge(op.state));
    card.append(head);

    if (op.description) {
      card.append(textEl('div', 'item-card-body', op.description, state.q));
    }
    if (op.verification_method) {
      card.append(textEl('div', 'item-card-sub', `核验方式：${op.verification_method}`, state.q));
    }
    if (Array.isArray(op.possible_side_effects) && op.possible_side_effects.length) {
      const chips = el('div', 'chip-list');
      for (const eff of op.possible_side_effects) {
        chips.append(textEl('span', 'tag', `潜在影响：${eff}`, state.q));
      }
      card.append(chips);
    }
    stack.append(card);
  }
  return stack;
}

function renderStepList(items) {
  const ol = el('ol', 'step-list');
  items.forEach((step, idx) => {
    const li = el('li', 'step-item');
    li.append(el('span', 'step-num', String(idx + 1)));
    li.append(textEl('span', '', step, state.q));
    ol.append(li);
  });
  return ol;
}

function renderKnowledgeScope(item) {
  const scope = item.scope || {};
  const chips = el('div', 'chip-list');
  if (scope.workspace_id) {
    const wsText = item.workspace_label
      ? `工作区：${item.workspace_label}`
      : `工作区 ID：${scope.workspace_id}`;
    const tag = el('span', 'tag', wsText);
    if (item.workspace_display_root) tag.title = item.workspace_display_root;
    chips.append(tag);
  }
  if (scope.path_prefix) {
    chips.append(textEl('span', 'tag mono', `路径前缀：${scope.path_prefix}`, state.q));
  }
  if (Array.isArray(scope.conditions)) {
    for (const c of scope.conditions) {
      chips.append(textEl('span', 'tag', `条件：${c}`, state.q));
    }
  }
  if (!chips.childElementCount) {
    return el('p', 'muted compact-empty', '全局适用（未限定工作区、路径前缀或运行条件）');
  }
  return chips;
}

function renderKnowledgeMetadata(metaObj, projectId) {
  if (isEmptyValue(metaObj)) {
    return el('p', 'muted compact-empty', '无额外元数据');
  }
  const wrap = el('div', 'card-stack');
  const handled = new Set();

  if (metaObj.acceptance_basis && typeof metaObj.acceptance_basis === 'object') {
    handled.add('acceptance_basis');
    const ab = metaObj.acceptance_basis;
    const card = el('div', 'detail-card');
    card.append(el('div', 'item-card-title', '接受依据'));
    if (ab.rationale) card.append(textEl('div', 'item-card-body', `理由：${ab.rationale}`, state.q));
    if (ab.agent_report) card.append(textEl('div', 'item-card-sub', `代理报告：${ab.agent_report}`, state.q));
    if (Array.isArray(ab.evidence_refs) && ab.evidence_refs.length) {
      const chips = el('div', 'chip-list');
      for (const ref of ab.evidence_refs) {
        const evId = typeof ref === 'string' ? ref : ref.evidence_id;
        const evRev = typeof ref === 'object' ? ref.source_revision : undefined;
        if (!evId) continue;
        const btn = button(
          evRev ? `证据 ${evId.slice(0, 8)}… (v${evRev})` : `证据 ${evId.slice(0, 8)}…`,
          () => openRecord({ id: evId, project_id: projectId, revision: evRev }, 'evidence'),
          'tag tag-link mono',
        );
        chips.append(btn);
      }
      card.append(chips);
    }
    wrap.append(card);
  }

  for (const key of ['reason', 'rationale', 'reported_by_workflow', 'accepted_by_workflow']) {
    if (metaObj[key] !== undefined && metaObj[key] !== null && metaObj[key] !== '') {
      handled.add(key);
      wrap.append(el('div', 'field-label', FIELDS[key] || key), textEl('p', 'text-value', String(metaObj[key]), state.q));
    }
  }

  if (Array.isArray(metaObj.search_tags) && metaObj.search_tags.length) {
    handled.add('search_tags');
    wrap.append(el('div', 'field-label', '检索标签'));
    const chips = el('div', 'chip-list');
    for (const tag of metaObj.search_tags) {
      chips.append(textEl('span', 'tag', String(tag), state.q));
    }
    wrap.append(chips);
  }

  for (const relKey of ['replaces', 'replacement']) {
    if (metaObj[relKey] && typeof metaObj[relKey] === 'object') {
      handled.add(relKey);
      const rel = metaObj[relKey];
      const kid = rel.knowledge_id || rel.id;
      const rev = rel.revision;
      if (kid) {
        wrap.append(
          jumpBar(
            FIELDS[relKey] || relKey,
            '',
            rev ? `${kid} (v${rev})` : kid,
            '查看知识',
            () => openRecord({ id: kid, project_id: projectId, revision: rev }, 'knowledge'),
          ),
        );
      }
    }
  }

  if (Array.isArray(metaObj.evidence_refs) && metaObj.evidence_refs.length) {
    handled.add('evidence_refs');
    wrap.append(el('div', 'field-label', '关联证据引用'));
    const chips = el('div', 'chip-list');
    for (const ref of metaObj.evidence_refs) {
      const evId = typeof ref === 'string' ? ref : ref.evidence_id;
      const evRev = typeof ref === 'object' ? ref.source_revision : undefined;
      if (!evId) continue;
      chips.append(
        button(
          evRev ? `证据 ${evId.slice(0, 8)}… (v${evRev})` : `证据 ${evId.slice(0, 8)}…`,
          () => openRecord({ id: evId, project_id: projectId, revision: evRev }, 'evidence'),
          'tag tag-link mono',
        ),
      );
    }
    wrap.append(chips);
  }

  const rest = {};
  for (const [k, v] of Object.entries(metaObj)) {
    if (!handled.has(k)) rest[k] = v;
  }
  if (!isEmptyValue(rest)) {
    wrap.append(tree(rest));
  }
  return wrap;
}

function setupDetailSearchBar(stickyHead) {
  matchCursor = -1;
  if (!state.q) return;
  const marks = [...$('detail').querySelectorAll('mark.match')];
  if (!marks.length) return;

  const bar = el('div', 'detail-search-bar');
  const info = el('span', 'tabular', `匹配 “${state.q}” · 共 ${marks.length} 处`);
  const nextBtn = button('下一处', () => {
    if (!marks.length) return;
    if (matchCursor >= 0 && marks[matchCursor]) {
      marks[matchCursor].classList.remove('current');
    }
    matchCursor = (matchCursor + 1) % marks.length;
    const target = marks[matchCursor];
    target.classList.add('current');
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    target.scrollIntoView({ block: 'center', behavior: reduced ? 'auto' : 'smooth' });
    info.textContent = `匹配 “${state.q}” · 第 ${matchCursor + 1} / ${marks.length} 处`;
  }, 'subtle');
  bar.append(info, nextBtn);
  stickyHead.append(bar);
}

function renderDetail(item, signal) {
  const root = $('detail');
  root.replaceChildren();

  const stickyHead = el('div', 'detail-sticky');
  const toolbar = el('div', 'detail-toolbar');
  const left = el('div', 'detail-toolbar-left');
  left.append(
    button('← 返回列表', () => navigate(emptySelection()), 'back-to-list'),
    badge(item.kind, KINDS[item.kind]),
  );
  if (item.status) left.append(badge(item.status));

  const actions = el('div', 'detail-toolbar-actions');
  actions.append(button('复制 ID', () => copy(item.id, ' ID'), 'subtle'));

  const bodyText =
    item.claim ??
    item.observation ??
    (item.snapshot ? JSON.stringify(item.snapshot, null, 2) : [item.goal, item.scope].filter(Boolean).join('\n\n'));
  actions.append(
    button(
      '复制正文',
      () => copy(typeof bodyText === 'string' ? bodyText : JSON.stringify(bodyText, null, 2), '正文'),
      'subtle',
    ),
  );
  const shareUrl = `${location.origin}${location.pathname}${location.search}${location.hash}`;
  actions.append(button('复制链接', () => copy(shareUrl, '链接'), 'subtle'));
  toolbar.append(left, actions);
  stickyHead.append(toolbar);

  const headingText = item.goal || item.key || item.snapshot?.goal || item.source?.source || '证据详情';
  const header = el('div', 'detail-header');
  header.append(
    textEl('h2', '', headingText, state.q),
    el('p', 'detail-id', `${projectName(item.project_id)} · ${item.id}`),
  );
  root.append(stickyHead, header);

  if (item.availability && item.availability !== 'available') {
    root.append(
      callout(
        item.availability === 'purged' ? 'danger' : 'warn',
        item.availability === 'unknown' ? '正文哈希核验异常' : LABELS[item.availability] || item.availability,
        item.availability === 'unknown' ? '正文内容哈希与存储指纹不一致，请核对数据来源。' : '该版本正文已被清除，仅保留元数据与历史引用关系。',
      ),
    );
  }

  if (item.kind === 'tasks') {
    const wsNode = item.workspace_label
      ? (() => {
          const s = el('span', '', item.workspace_label);
          if (item.workspace_display_root) s.title = item.workspace_display_root;
          return s;
        })()
      : item.workspace_id;

    root.append(
      meta([
        ['状态', badge(item.status)],
        ['任务版本', `v${item.revision}`],
        ['归属代次', `第 ${item.ownership_epoch} 代`],
        ['工作区', wsNode],
        ['当前工作流', item.owner_workflow_id ? copyableValue(item.owner_workflow_id, '工作流 ID') : '未绑定'],
      ]),
    );

    if (item.parent_task_id) {
      root.append(
        jumpBar(
          '父任务',
          item.parent_task?.status || '',
          item.parent_task?.goal || item.parent_task_id,
          '查看父任务',
          () => openRecord({ id: item.parent_task_id, project_id: item.project_id }, 'tasks'),
        ),
      );
    }

    if (item.latest_checkpoint) {
      const cp = item.latest_checkpoint;
      const card = el('div', 'detail-card');
      const head = el('div', 'detail-card-head');
      const titleGroup = el('div', 'kv-inline');
      titleGroup.append(el('strong', '', `最新检查点 · 第 ${cp.sequence} 次`));
      if (cp.stage) titleGroup.append(badge('in_progress', cp.stage, 'info'));
      head.append(titleGroup, el('span', 'muted tabular', formatDetailDate(cp.created_at)));
      card.append(head);

      if (Array.isArray(cp.blockers) && cp.blockers.length) {
        card.append(textEl('div', 'item-card-sub', `阻塞：${cp.blockers.join('；')}`, state.q));
      }
      if (Array.isArray(cp.next_steps) && cp.next_steps.length) {
        card.append(textEl('div', 'item-card-sub', `下一步：${cp.next_steps[0]}`, state.q));
      }
      const rowActions = el('div', 'reference-actions');
      rowActions.append(
        button(
          '打开此检查点',
          () => openRecord({ id: cp.id, project_id: item.project_id }, 'checkpoints'),
          'subtle',
        ),
      );
      card.append(rowActions);
      root.append(section('最近进度速览', card));
    }

    if (!isEmptyValue(item.scope)) {
      const scopeNode = typeof item.scope === 'string'
        ? textEl('div', 'reading-prose', item.scope, state.q)
        : tree(item.scope);
      root.append(section('任务范围', scopeNode));
    }

    if (Array.isArray(item.child_tasks) && item.child_tasks.length) {
      const stack = el('div', 'card-stack');
      for (const child of item.child_tasks) {
        const row = button(
          '',
          () => openRecord({ id: child.id, project_id: item.project_id }, 'tasks'),
          'subtask-row',
        );
        const leftPart = el('div', 'jump-bar-main');
        leftPart.append(badge(child.status), textEl('span', 'subtask-title', child.goal, state.q));
        row.append(leftPart, el('span', 'muted tabular', `v${child.revision}`));
        stack.append(row);
      }
      root.append(section(`子任务 (${item.child_tasks.length})`, stack));
    }

    const history = section('检查点历史');
    root.append(history);
    loadRelated(history, { kind: 'checkpoints', project_id: item.project_id, parent_id: item.id }, signal);
  } else if (item.kind === 'checkpoints') {
    const snapshot = item.snapshot || {};
    root.append(
      meta([
        ['检查点序号', `第 ${item.sequence} 次`],
        ['阶段', snapshot.stage ? badge('in_progress', snapshot.stage, 'info') : '—'],
        ['保存时间', formatDetailDate(item.created_at)],
        ['保存时任务版本', `v${item.task_revision}`],
        ['任务后续变更', describeTaskChangeNode(item)],
      ]),
    );

    root.append(
      jumpBar(
        '所属任务',
        item.current_task?.status || '',
        item.current_task?.goal || item.task_id,
        '查看所属任务',
        () => openRecord({ id: item.task_id, project_id: item.project_id }, 'tasks'),
      ),
    );

    if (Array.isArray(snapshot.blockers) && snapshot.blockers.length) {
      const ul = el('ul', 'callout-list');
      for (const b of snapshot.blockers) {
        ul.append(textEl('li', '', b, state.q));
      }
      root.append(callout('danger', `阻塞项 (${snapshot.blockers.length})`, ul));
    }

    const hasRefs = Boolean(item.knowledge_refs?.length || item.evidence_refs?.length);
    const orderedKeys = [
      'unresolved_operations',
      'next_steps',
      'progress',
      'attempts',
      'verifications',
      'completion_conditions',
      'scope',
      'workspace',
      'no_references_reason',
    ];
    const emptyLabels = [];

    for (const key of new Set([...orderedKeys, ...Object.keys(snapshot)])) {
      if (!(key in snapshot)) continue;
      if (key === 'stage' || key === 'blockers') continue;
      if (key === 'goal' && snapshot.goal === headingText) continue;
      if (key === 'schema_version' && snapshot.schema_version === 1) continue;
      if (key === 'no_references_reason' && !hasRefs) continue;

      const label = FIELDS[key] || key;
      const val = snapshot[key];
      if (isEmptyValue(val)) {
        emptyLabels.push(label);
        continue;
      }

      if (key === 'unresolved_operations' && Array.isArray(val)) {
        root.append(section(`${label} (${val.length})`, renderUnresolvedList(val)));
      } else if (key === 'next_steps' && Array.isArray(val)) {
        root.append(section(`${label} (${val.length})`, renderStepList(val)));
      } else if (key === 'progress' && Array.isArray(val)) {
        root.append(section(`${label} (${val.length})`, renderProgressList(val)));
      } else if (key === 'attempts' && Array.isArray(val)) {
        root.append(section(`${label} (${val.length})`, renderAttemptList(val)));
      } else if (key === 'verifications' && Array.isArray(val)) {
        root.append(section(`${label} (${val.length})`, renderVerificationList(val, item.project_id)));
      } else if (key === 'completion_conditions' && Array.isArray(val)) {
        root.append(section(`${label} (${val.length})`, renderStepList(val)));
      } else if (key === 'scope' && typeof val === 'string') {
        root.append(section(label, textEl('div', 'reading-prose', val, state.q)));
      } else if (key === 'workspace' && typeof val === 'object') {
        root.append(renderWorkspaceObservation(val, item.project_id, item.service_observation));
      } else {
        root.append(section(label, tree(val, 0, key)));
      }
    }

    if (!snapshot.workspace && !isEmptyValue(item.service_observation)) {
      root.append(section('保存时现场观测', tree(item.service_observation)));
    }

    if (emptyLabels.length) {
      root.append(el('div', 'empty-fields', `未填写项：${emptyLabels.join(' · ')}`));
    }

    if (!hasRefs) {
      const refSec = section('当时固定的依据');
      refSec.append(el('p', 'muted compact-empty', '保存此检查点时未固定知识或证据引用。'));
      if (!isEmptyValue(snapshot.no_references_reason)) {
        refSec.append(
          el('div', 'field-label', '说明'),
          textEl('div', 'reading-prose', String(snapshot.no_references_reason), state.q),
        );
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
        ['查看版本', `v${item.revision}`],
        ['该版本状态', badge(item.status)],
        ['当前最新版本', `v${item.current_revision}`],
        ['当前状态', badge(item.current_status)],
        ['保存时间', formatDetailDate(item.created_at)],
      ]),
    );

    if (item.revision !== item.current_revision) {
      const box = callout(
        'info',
        '正在阅读历史版本',
        `当前显示的是 v${item.revision} 保存时的正文快照；最新记录已更新至 v${item.current_revision}。`,
      );
      const actionRow = el('div', 'reference-actions');
      actionRow.append(
        button(
          `查看当前版本 (v${item.current_revision})`,
          () => openRecord({ id: item.id, project_id: item.project_id, revision: item.current_revision }, 'knowledge'),
          'subtle',
        ),
      );
      box.append(actionRow);
      root.append(box);
    }

    root.append(
      section(
        '知识正文',
        item.claim !== null && item.claim !== undefined
          ? textEl('div', 'reading-prose', item.claim, state.q)
          : el('p', 'muted compact-empty', '正文已清除'),
      ),
      section('适用范围', renderKnowledgeScope(item)),
      section('来源与接受依据', renderKnowledgeMetadata(item.metadata, item.project_id)),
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
        ['版本', `v${item.revision}`],
        ['观测时间', item.source?.observed_at ? formatDetailDate(item.source.observed_at) : '—'],
        ['来源类型', LABELS[item.source?.source_kind] || item.source?.source_kind || '—'],
        ['内容哈希', item.content_hash ? copyableValue(item.content_hash, '内容哈希') : '—'],
        ['来源观测 ID', item.origin_observation_id ? copyableValue(item.origin_observation_id, '观测 ID') : '—'],
      ]),
      section(
        '观测内容',
        item.observation !== null && item.observation !== undefined
          ? textEl('pre', 'code-block', item.observation, state.q)
          : el('p', 'muted compact-empty', '正文已清除'),
      ),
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
  setupDetailSearchBar(stickyHead);
}

function referenceSection(title, refs, kind, project) {
  const s = section(`${title}${refs?.length ? ` (${refs.length})` : ''}`);
  if (!refs?.length) {
    s.append(el('p', 'muted compact-empty', '未固定此类引用'));
    return s;
  }
  for (const ref of refs) {
    const r = el('div', 'reference');
    const header = el('div', 'reference-header');
    const left = el('div');
    const displayTitle =
      kind === 'knowledge'
        ? ref.knowledge_key || ref.object_id
        : ref.source_title || ref.object_id;
    left.append(
      textEl('div', 'reference-title', `${displayTitle} · v${ref.revision}`, state.q),
      el('div', 'reference-id', ref.object_id),
    );
    const badges = el('div', 'reference-badges');
    badges.append(badge(ref.availability));
    if (ref.current_change) badges.append(badge(ref.current_change));
    if (kind === 'evidence' && ref.source_kind) badges.append(badge(ref.source_kind));
    header.append(left, badges);
    r.append(header);

    if (kind === 'knowledge' && ref.current_revision && ref.current_revision !== ref.revision) {
      r.append(
        el(
          'p',
          'text-value muted',
          `已固定 v${ref.revision}，当前最新为 v${ref.current_revision}`,
        ),
      );
    }
    if (kind === 'evidence' && ref.observed_at) {
      r.append(el('p', 'text-value muted tabular', `观测时间：${formatDate(ref.observed_at)}`));
    }
    if (ref.ref?.purpose) {
      r.append(textEl('p', 'text-value', `用途：${ref.ref.purpose}`, state.q));
    }

    const actionRow = el('div', 'reference-actions');
    if (ref.availability !== 'missing') {
      actionRow.append(
        button(
          kind === 'knowledge' ? '阅读当时版本' : '查看证据详情',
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
          `查看当前版本 (v${ref.current_revision})`,
          () => openRecord({ id: ref.object_id, project_id: project, revision: ref.current_revision }, kind),
          'subtle',
        ),
      );
    }
    if (actionRow.childElementCount) r.append(actionRow);
    r.append(rawView(ref, '引用原始数据'));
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
        titleRow.append(el('strong', 'tabular', versionLabel(query.kind, item.revision)));
        if (item.status) titleRow.append(badge(item.status));
        if (isCurrent) titleRow.append(el('span', 'pill', '当前查看'));
        header.append(titleRow);
        if (item.saved_at) {
          const ts = timeNode(item.saved_at);
          ts.className = 'muted tabular';
          header.append(ts);
        }
        b.append(header);
        if (item.preview) {
          b.append(textEl('div', 'version-preview', item.preview, state.q));
        }
        list.append(b);
      }
      if (!cursor && !page.items.length) {
        list.append(el('p', 'muted compact-empty', '暂无记录'));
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

function activeTheme() {
  const explicit = document.documentElement.dataset.theme;
  if (explicit === 'dark' || explicit === 'light') return explicit;
  return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function syncThemeButton() {
  const isDark = activeTheme() === 'dark';
  const btn = $('theme');
  btn.replaceChildren(svgIcon(isDark ? 'moon' : 'sun'), el('span', '', isDark ? '深色' : '浅色'));
  btn.setAttribute('aria-pressed', String(isDark));
  btn.setAttribute('aria-label', isDark ? '切换到浅色主题（当前为深色）' : '切换到深色主题（当前为浅色）');
  btn.title = isDark ? '当前为深色主题，点击切换到浅色' : '当前为浅色主题，点击切换到深色';
}

async function refresh() {
  refreshController?.abort();
  const controller = new AbortController();
  refreshController = controller;
  const { signal } = controller;
  clearTimeout(searchTimer);
  clearTimeout(projectSearchTimer);
  listController?.abort();
  detailController?.abort();
  projectController?.abort();
  loadedProjectId = null;
  currentProjectMeta = null;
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
      globalSummary = { counts: null, task_statuses: [] };
      updateSummaryUI();
      setSourceIndicator('warn', '尚无记忆数据库');
      $('global-message').hidden = false;
      message(
        $('global-message'),
        '此数据目录尚无记忆数据库。请确认数据目录路径后点击刷新。',
      );
      projectButtons.clear();
      recordButtons.clear();
      selectedProject = selectedRecord = null;
      $('projects').replaceChildren();
      $('records').replaceChildren();
      $('detail').replaceChildren();
      detailHasContent = false;
      $('count').textContent = '';
      $('more').hidden = true;
      $('more-projects').hidden = true;
      return;
    }

    globalSummary = {
      counts: source.counts || null,
      task_statuses: source.task_statuses || [],
    };
    updateSummaryUI();
    setSourceIndicator('ready', '已连接 · 只读');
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

function setupSplitter() {
  const splitter = $('splitter');
  const workspace = $('workspace-split');
  let dragging = false;

  const applyWidth = (px) => {
    const max = Math.max(260, Math.min(640, workspace.clientWidth - 280));
    const clamped = Math.round(Math.max(240, Math.min(max, px)));
    document.documentElement.style.setProperty('--list-width', `${clamped}px`);
    return clamped;
  };

  splitter.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    dragging = true;
    splitter.classList.add('dragging');
    splitter.setPointerCapture(e.pointerId);
  });

  splitter.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const rect = workspace.getBoundingClientRect();
    applyWidth(e.clientX - rect.left);
  });

  const endDrag = (e) => {
    if (!dragging) return;
    dragging = false;
    splitter.classList.remove('dragging');
    try {
      splitter.releasePointerCapture(e.pointerId);
    } catch {}
    const current = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--list-width'));
    if (Number.isFinite(current)) {
      try {
        localStorage.setItem('retenixa-list-width', String(Math.round(current)));
      } catch {}
    }
  };

  splitter.addEventListener('pointerup', endDrag);
  splitter.addEventListener('pointercancel', endDrag);

  splitter.addEventListener('dblclick', () => {
    document.documentElement.style.removeProperty('--list-width');
    try {
      localStorage.removeItem('retenixa-list-width');
    } catch {}
  });

  splitter.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      const current = $('record-panel').getBoundingClientRect().width;
      const next = applyWidth(current + (e.key === 'ArrowRight' ? 20 : -20));
      try {
        localStorage.setItem('retenixa-list-width', String(next));
      } catch {}
    } else if (e.key === 'Home') {
      e.preventDefault();
      document.documentElement.style.removeProperty('--list-width');
      try {
        localStorage.removeItem('retenixa-list-width');
      } catch {}
    }
  });
}

function stepRecordSelection(delta) {
  const list = $('records');
  let target;
  if (selectedRecord) {
    target = delta > 0 ? selectedRecord.nextElementSibling : selectedRecord.previousElementSibling;
  } else {
    target = delta > 0 ? list.firstElementChild : list.lastElementChild;
    if (target?.classList.contains('records-load-error')) target = target.previousElementSibling;
  }
  if (!target?.classList.contains('record')) return;
  target.click();
  target.scrollIntoView({ block: 'nearest', behavior: 'auto' });
}

function isTypingElement(target) {
  if (!target) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

function toggleShortcutDialog(force) {
  const dialog = $('shortcut-dialog');
  const nextHidden = force !== undefined ? !force : !dialog.hidden;
  dialog.hidden = nextHidden;
  if (!nextHidden) $('shortcut-close').focus();
}

$('all-projects').addEventListener('click', () => {
  closeMobileSidebar();
  navigate({ project: '', workspace: '', ...emptySelection() });
});

$('sidebar-close').addEventListener('click', () => {
  if (isCompactViewport()) closeMobileSidebar();
  else toggleSidebar();
});
$('sidebar-toggle').addEventListener('click', toggleSidebar);
$('sidebar-backdrop').addEventListener('click', closeMobileSidebar);

$('project-search').addEventListener('input', () => {
  $('project-search-clear').hidden = !$('project-search').value.trim();
  clearTimeout(projectSearchTimer);
  projectController?.abort();
  projectSearchTimer = setTimeout(() => loadProjects(true), 220);
});

$('project-search-clear').addEventListener('click', () => {
  $('project-search').value = '';
  $('project-search-clear').hidden = true;
  loadProjects(true);
  $('project-search').focus();
});

$('more-projects').addEventListener('click', () => loadProjects(false));

$('copy-data-dir').addEventListener('click', () => {
  if (currentDataDir) copy(currentDataDir, '数据目录路径');
});

$('project-info-toggle').addEventListener('click', () => {
  setProjectInfoOpen($('project-info-panel').hidden);
});

for (const b of document.querySelectorAll('[data-kind]')) {
  b.addEventListener('click', () => {
    const nextKind = b.dataset.kind;
    navigate({
      kind: nextKind,
      status: '',
      workspace: nextKind === 'evidence' ? '' : state.workspace,
      history: false,
      ...emptySelection(),
    });
  });
}

$('query').addEventListener('input', () => {
  $('query-clear').hidden = !$('query').value;
  clearTimeout(searchTimer);
  listController?.abort();
  searchTimer = setTimeout(() => navigate({ q: $('query').value, ...emptySelection() }, true), 250);
});

$('query-clear').addEventListener('click', () => {
  $('query').value = '';
  $('query-clear').hidden = true;
  navigate({ q: '', ...emptySelection() }, true);
  $('query').focus();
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

$('reset-filters').addEventListener('click', resetAllFilters);
$('more').addEventListener('click', () => loadRecords(false));
$('refresh').addEventListener('click', refresh);

$('shortcuts-btn').addEventListener('click', () => toggleShortcutDialog());
$('shortcut-close').addEventListener('click', () => toggleShortcutDialog(false));
$('shortcut-dialog').addEventListener('click', (e) => {
  if (e.target === $('shortcut-dialog')) toggleShortcutDialog(false);
});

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
  } catch {}
  syncThemeButton();
});

document.querySelector('.skip')?.addEventListener('click', (event) => {
  event.preventDefault();
  if (state.id && matchMedia('(max-width: 900px)').matches) navigate(emptySelection(), true);
  $('records').focus();
  $('records').scrollIntoView({ block: 'start' });
});

const brand = document.querySelector('.brand');
if (brand) brand.href = location.pathname + location.search;

window.addEventListener('hashchange', () => {
  clearTimeout(searchTimer);
  if (consumeAccessToken()) refresh();
  else route();
});

window.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    $('query').focus();
    $('query').select();
    return;
  }

  if (e.key === 'Escape') {
    if (!$('shortcut-dialog').hidden) {
      toggleShortcutDialog(false);
      return;
    }
    if (document.body.classList.contains('sidebar-open')) {
      closeMobileSidebar();
      return;
    }
    if (document.activeElement === $('query') || document.activeElement === $('project-search')) {
      document.activeElement.blur();
      return;
    }
    if (state.id) {
      navigate(emptySelection());
      $('records').focus();
    }
    return;
  }

  if (e.ctrlKey || e.metaKey || e.altKey || isTypingElement(document.activeElement)) return;
  if (!$('shortcut-dialog').hidden) return;

  if (e.key === '/') {
    e.preventDefault();
    $('query').focus();
    $('query').select();
  } else if (e.key === 'ArrowDown' || e.key === 'j') {
    e.preventDefault();
    stepRecordSelection(1);
  } else if (e.key === 'ArrowUp' || e.key === 'k') {
    e.preventDefault();
    stepRecordSelection(-1);
  } else if (e.key === '[') {
    e.preventDefault();
    toggleSidebar();
  } else if (e.key === 'r') {
    e.preventDefault();
    refresh();
  } else if (e.key === '?') {
    e.preventDefault();
    toggleShortcutDialog(true);
  } else if (e.key >= '1' && e.key <= '4') {
    const nextKind = KIND_KEYS[Number(e.key) - 1];
    if (nextKind && nextKind !== state.kind) {
      e.preventDefault();
      navigate({
        kind: nextKind,
        status: '',
        workspace: nextKind === 'evidence' ? '' : state.workspace,
        history: false,
        ...emptySelection(),
      });
    }
  }
});

setupSplitter();
refresh();
