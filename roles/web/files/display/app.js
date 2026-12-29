'use strict';
// Overview for the display. Reads everything from VictoriaMetrics through
// nginx (/api/v1/query); there is no other server program behind this page.

const REFRESH_MS = 15000;
const HOME_AFTER_MS = 120000;   // back to the first tab when nobody touches the screen

// mountpoint "/" can appear twice on Raspberry Pi OS
const ROOT_DISK = '{mountpoint="/",fstype!="rootfs"}';

const QUERIES = {
  known: 'max by (cluster, node) (last_over_time(up{job="node-exporter"}[1d]))',
  up: 'max by (cluster, node) (up{job="node-exporter"})',
  temperature: 'max by (cluster, node) (node_thermal_zone_temp)',
  cpu: '100 * (1 - avg by (cluster, node) (rate(node_cpu_seconds_total{mode="idle"}[2m])))',
  memory: '100 * max by (cluster, node) (1 - node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes)',
  disk: `100 * max by (cluster, node) (1 - node_filesystem_avail_bytes${ROOT_DISK} / node_filesystem_size_bytes${ROOT_DISK})`,
  memoryTotal: 'max by (cluster, node) (node_memory_MemTotal_bytes)',
  diskTotal: `max by (cluster, node) (node_filesystem_size_bytes${ROOT_DISK})`,
  uptime: 'max by (cluster, node) (time() - node_boot_time_seconds)',
  apps: 'max by (cluster, name, health_status, sync_status) (argocd_app_info)',
  storageUsed: 'sum by (cluster) (longhorn_node_storage_usage_bytes)',
  storageTotal: 'sum by (cluster) (longhorn_node_storage_capacity_bytes)',
  volumes: 'count by (cluster, state) (longhorn_volume_robustness == 1)',
  alerts: 'ALERTS{alertstate="firing"}',
  alertsSince: 'ALERTS_FOR_STATE',
};

const state = {
  config: null,
  data: null,
  updated: null,     // time of the last successful refresh
  tab: null,         // cluster name or "alerts"
  node: null,        // open node on the detail page
  charts: null,      // data of the detail page
  touched: Date.now(),     // for the return to the first tab
  idleSince: Date.now(),   // for the calm page
  saverMinute: 0,
};

// --- Small helpers ----------------------------------------------------------

// Create an element. Text always goes in as text, never as HTML.
function el(tag, props = {}, ...children) {
  const element = Object.assign(document.createElement(tag), props);
  element.append(...children.filter((child) => child !== null && child !== undefined));
  return element;
}

const dot = (level) => el('i', { className: `dot ${level}` });
const named = (level, name) => el('div', { className: 'name' }, dot(level), el('span', { textContent: name }));
const percent = (value) => (value === undefined ? '–' : `${Math.round(value)}%`);
const byName = (a, b) => a.name.localeCompare(b.name, 'en', { numeric: true });

function bytes(value) {
  if (value === undefined) return '–';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) { value /= 1000; unit += 1; }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

function duration(seconds) {
  if (seconds === undefined) return '–';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours} h` : `${Math.floor(hours / 24)} days`;
}

const time = (date) => date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

// "ok", "warning" or "critical" for a value, with the limits from the inventory
function level(kind, value) {
  const limits = state.config.limits;
  if (value >= limits[`${kind}_critical`]) return 'critical';
  if (value >= limits[`${kind}_warning`]) return 'warning';
  return 'ok';
}

const worst = (levels) => ['critical', 'warning', 'ok'].find((item) => levels.includes(item)) || '';

// --- Data -------------------------------------------------------------------

async function getJson(url) {
  const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw new Error(`${url}: ${response.status}`);
  return response.json();
}

async function query(expression) {
  const answer = await getJson(`/api/v1/query?query=${encodeURIComponent(expression)}`);
  return answer.data.result.map((item) => ({ ...item.metric, value: Number(item.value[1]) }));
}

async function loadCharts(node) {
  const end = Math.floor(Date.now() / 1000);
  const start = end - 86400;
  const selector = `{cluster="${node.cluster}",node="${node.name}"}`;
  const range = async (expression) => {
    const answer = await getJson(`/api/v1/query_range?start=${start}&end=${end}&step=300&query=${encodeURIComponent(expression)}`);
    return (answer.data.result[0]?.values || []).map(([at, value]) => [(at - start) / 86400, Number(value)]);
  };
  const [temperature, cpu] = await Promise.all([
    range(`max(avg_over_time(node_thermal_zone_temp${selector}[5m]))`),
    range(`100 * (1 - avg(rate(node_cpu_seconds_total{cluster="${node.cluster}",node="${node.name}",mode="idle"}[5m])))`),
  ]);
  return { temperature, cpu };
}

// Turn the separate query results into one object per cluster.
function combine(results) {
  const clusters = {};
  for (const name of [...state.config.clusters, state.config.standalone]) {
    clusters[name] = { name, nodes: [], apps: [], alerts: [], volumes: {} };
  }

  const online = new Set(results.up.filter((row) => row.value === 1).map((row) => `${row.cluster}/${row.node}`));
  const nodes = {};
  for (const row of results.known) {
    if (!clusters[row.cluster]) continue;
    if (row.cluster === state.config.standalone && !state.config.standaloneNodes.includes(row.node)) continue;
    const key = `${row.cluster}/${row.node}`;
    nodes[key] = { key, cluster: row.cluster, name: row.node, online: online.has(key) };
    clusters[row.cluster].nodes.push(nodes[key]);
  }
  for (const field of ['temperature', 'cpu', 'memory', 'disk', 'memoryTotal', 'diskTotal', 'uptime']) {
    for (const row of results[field]) {
      const node = nodes[`${row.cluster}/${row.node}`];
      if (node) node[field] = row.value;
    }
  }

  for (const row of results.apps) {
    let status = 'critical';
    if (row.health_status === 'Healthy') status = row.sync_status === 'Synced' ? 'ok' : 'warning';
    if (['Progressing', 'Suspended'].includes(row.health_status)) status = 'warning';
    clusters[row.cluster]?.apps.push({ name: row.name, status });
  }
  for (const row of results.storageUsed) if (clusters[row.cluster]) clusters[row.cluster].storageUsed = row.value;
  for (const row of results.storageTotal) if (clusters[row.cluster]) clusters[row.cluster].storageTotal = row.value;
  for (const row of results.volumes) if (clusters[row.cluster]) clusters[row.cluster].volumes[row.state] = row.value;

  const id = (row) => [row.alertname, row.cluster, row.subject].join('|');
  const since = Object.fromEntries(results.alertsSince.map((row) => [id(row), row.value]));
  const alerts = results.alerts.map((row) => ({
    title: row.title || row.alertname,
    subject: row.subject || '',
    cluster: row.cluster,
    severity: row.severity === 'critical' ? 'critical' : 'warning',
    since: since[id(row)],
  }));
  alerts.sort((a, b) => a.severity.localeCompare(b.severity) || (b.since || 0) - (a.since || 0));
  for (const alert of alerts) clusters[alert.cluster]?.alerts.push(alert);

  for (const cluster of Object.values(clusters)) {
    cluster.nodes.sort(byName);
    // Problems first, so they are always visible
    const order = { critical: 0, warning: 1, ok: 2 };
    cluster.apps.sort((a, b) => order[a.status] - order[b.status] || byName(a, b));
    cluster.silent = !cluster.nodes.some((node) => node.online);
    cluster.level = !cluster.nodes.length ? '' : worst([
      cluster.silent ? 'critical' : 'ok',
      ...cluster.nodes.map((node) => (node.online ? 'ok' : 'critical')),
      ...cluster.apps.map((app) => app.status),
      ...cluster.alerts.map((alert) => alert.severity),
    ]);
  }
  return { clusters, alerts };
}

async function refresh() {
  try {
    const config = await getJson('config.json');
    if (state.config && config.revision !== state.config.revision) return location.reload();
    state.config = config;
    document.body.classList.toggle('rotated', config.rotation === 180);

    const names = Object.keys(QUERIES);
    const rows = await Promise.all(names.map((name) => query(QUERIES[name])));
    state.data = combine(Object.fromEntries(names.map((name, index) => [name, rows[index]])));
    if (state.node) state.charts = await loadCharts(state.node);
    state.updated = new Date();
    document.getElementById('banner').hidden = true;
  } catch (error) {
    console.error(error);
    const banner = document.getElementById('banner');
    banner.textContent = `No connection to the database.${state.updated ? ` Last update at ${time(state.updated)}.` : ''}`;
    banner.hidden = false;
  }
  if (state.data) render();
}

// --- Parts of the page ------------------------------------------------------

function meter(label, kind, value) {
  const className = value === undefined ? '' : level(kind, value);
  const fill = el('i');
  fill.style.width = `${Math.min(100, Math.max(0, value || 0))}%`;
  return el('div', { className: 'meter' },
    el('div', {}, el('label', { textContent: label }), el('span', { textContent: percent(value) })),
    el('div', { className: `bar ${className}` }, fill));
}

function temperature(value) {
  if (value === undefined) return el('div', { className: 'temp', textContent: '–' });
  return el('div', { className: `temp text-${level('temperature', value)}` },
    String(Math.round(value)), el('small', { textContent: ' °C' }));
}

function nodeLevel(node) {
  if (!node.online) return 'critical';
  return worst(state.data.clusters[node.cluster].alerts
    .filter((alert) => alert.subject === node.name).map((alert) => alert.severity)) || 'ok';
}

function nodeRow(node) {
  const row = el('button', { className: 'node', onclick: () => openNode(node) }, named(nodeLevel(node), node.name));
  if (!node.online) {
    row.append(el('div', { className: 'offline', textContent: 'No connection' }));
  } else {
    row.append(temperature(node.temperature), meter('CPU', 'cpu', node.cpu),
      meter('RAM', 'memory', node.memory), meter('Disk', 'disk', node.disk));
  }
  return row;
}

function panel(title, note, content, grow = true) {
  return el('section', { className: `panel ${grow ? 'grow' : ''}` },
    el('h2', {}, title, el('span', { textContent: note })), content);
}

const empty = (text) => el('div', { className: 'empty', textContent: text });

function nodesPanel(cluster) {
  const online = cluster.nodes.filter((node) => node.online).length;
  return panel('Nodes', cluster.nodes.length ? `${online} of ${cluster.nodes.length} online` : '',
    cluster.nodes.length
      ? el('div', { className: 'scroll nodes' }, ...cluster.nodes.map(nodeRow))
      : empty('No metrics received yet'));
}

function appsPanel(cluster) {
  const healthy = cluster.apps.filter((app) => app.status === 'ok').length;
  return panel('Apps', cluster.apps.length ? `${healthy} of ${cluster.apps.length} healthy` : '',
    cluster.apps.length
      ? el('div', { className: 'scroll apps' }, ...cluster.apps.map((app) => named(app.status, app.name)))
      : empty('No data'));
}

function storagePanel(cluster) {
  const { storageUsed: used, storageTotal: total, volumes } = cluster;
  if (!total) return panel('Storage', '', empty('No data'), false);
  const share = 100 * (used || 0) / total;
  const fill = el('i');
  fill.style.width = `${share}%`;
  const broken = (volumes.degraded || 0) + (volumes.faulted || 0);
  return panel('Storage', percent(share), el('div', { className: 'storage' },
    el('div', {}, el('strong', { textContent: bytes(used) }), ` of ${bytes(total)} used`),
    el('div', { className: `bar ${level('disk', share)}` }, fill),
    broken
      ? el('div', { className: `text-${volumes.faulted ? 'critical' : 'warning'}`, textContent: `${broken} volume${broken > 1 ? 's' : ''} not healthy` })
      : el('div', { className: 'muted', textContent: `${volumes.healthy || 0} volumes healthy` })), false);
}

function chart(title, unit, points, max) {
  const now = points.length ? `${Math.round(points[points.length - 1][1])}${unit}` : '';
  if (points.length < 2) return panel(title, now, empty('No history yet'));
  const top = Math.max(max, ...points.map((point) => point[1]));
  const y = (value) => 100 - 100 * value / top;
  // A gap in the measurements becomes a gap in the line.
  const path = points.map(([x, value], index) => {
    const gap = index === 0 || x - points[index - 1][0] > 0.008;
    return `${gap ? 'M' : 'L'}${(x * 100).toFixed(2)} ${y(value).toFixed(2)}`;
  }).join('');
  const holder = el('div', { className: 'chart' });
  const lines = [0, 50, 100].map((at) => `<line x1="0" x2="100" y1="${at}" y2="${at}"/>`).join('');
  // Only numbers go into this markup.
  holder.innerHTML = `<svg viewBox="0 0 100 100" preserveAspectRatio="none">${lines}<path d="${path}"/></svg>`;
  for (const [share, value] of [[0, top], [0.5, top / 2], [1, 0]]) {
    const label = el('span', { className: 'y', textContent: String(Math.round(value)) });
    label.style.top = `calc(8px + (100% - 32px) * ${share})`;
    holder.append(label);
  }
  const hours = [24, 18, 12, 6, 0].map((ago) => el('span', { textContent: time(new Date(Date.now() - ago * 3600000)) }));
  holder.append(el('div', { className: 'x' }, ...hours));
  return panel(title, now, holder);
}

const stat = (label, value) => el('div', { className: 'stat' }, el('label', { textContent: label }), value);

// --- Pages ------------------------------------------------------------------

function clusterPage(view, cluster) {
  const standalone = cluster.name === state.config.standalone;
  view.className = standalone ? '' : 'cluster';
  view.append(nodesPanel(cluster));
  if (!standalone) view.append(el('div', { className: 'side' }, appsPanel(cluster), storagePanel(cluster)));
}

function alertsPage(view) {
  const { alerts } = state.data;
  view.append(panel('Alerts', '', alerts.length
    ? el('div', { className: 'scroll' }, ...alerts.map((alert) => el('div', { className: 'alert' },
      dot(alert.severity),
      el('div', {}, alert.title, el('p', { className: 'muted', textContent: [alert.subject, alert.cluster].filter((part, index, all) => part && all.indexOf(part) === index).join(' · ') })),
      el('span', { className: 'muted', textContent: alert.since ? duration(Date.now() / 1000 - alert.since) : '' }))))
    : empty('No alerts. Everything works.')));
}

function nodePage(view) {
  const node = state.data.clusters[state.node.cluster].nodes.find((item) => item.key === state.node.key) || state.node;
  view.className = 'detail';
  view.append(
    el('div', { className: 'top' },
      el('button', { className: 'back', textContent: '‹ Back', onclick: () => openTab(state.tab) }),
      named(nodeLevel(node), node.name),
      stat('Memory', `${percent(node.memory)} of ${bytes(node.memoryTotal)}`),
      stat('Disk', `${percent(node.disk)} of ${bytes(node.diskTotal)}`),
      stat('Running for', duration(node.uptime))),
    state.charts ? chart('CPU temperature, 24 hours', ' °C', state.charts.temperature, 90) : panel('CPU temperature, 24 hours', '', empty('Loading…')),
    state.charts ? chart('CPU load, 24 hours', '%', state.charts.cpu, 100) : panel('CPU load, 24 hours', '', empty('Loading…')));
}

function render() {
  const { clusters, alerts } = state.data;
  const standalone = state.config.standalone;
  if (!state.tab || (state.tab !== 'alerts' && !clusters[state.tab])) {
    state.tab = state.config.clusters[0] || standalone;
  }

  const tab = (name, ...content) => el('button',
    { className: name === state.tab ? 'active' : '', onclick: () => openTab(name) }, ...content);
  document.getElementById('tabs').replaceChildren(
    ...state.config.clusters.map((name) => tab(name, dot(clusters[name].level), name)),
    tab(standalone, dot(clusters[standalone].level), 'Other Pis'),
    tab('alerts', 'Alerts', el('span', { className: 'count', textContent: String(alerts.length) })));

  // Keep the scroll position when the page is drawn again.
  const scrolled = [...document.querySelectorAll('.scroll')].map((item) => item.scrollTop);
  const view = document.getElementById('view');
  view.className = '';
  view.replaceChildren();
  if (state.node) nodePage(view);
  else if (state.tab === 'alerts') alertsPage(view);
  else clusterPage(view, clusters[state.tab]);
  document.querySelectorAll('.scroll').forEach((item, index) => { item.scrollTop = scrolled[index] || 0; });
}

function openTab(name) {
  Object.assign(state, { tab: name, node: null, charts: null });
  document.querySelectorAll('.scroll').forEach((item) => { item.scrollTop = 0; });
  render();
}

function openNode(node) {
  Object.assign(state, { node, charts: null });
  render();
  loadCharts(node).then((charts) => {
    if (state.node?.key !== node.key) return;
    state.charts = charts;
    render();
  }).catch(console.error);
}

// --- Calm page against burn-in ---------------------------------------------
// The brightness itself is set by the service display-dimmer on the Raspberry Pi,
// after the same time (kiosk_dim_after).

const saver = document.getElementById('saver');

function drawSaver() {
  const { clusters, alerts } = state.data;
  const row = (...items) => el('div', { className: 'row' }, ...items);
  const names = state.config.clusters.map((name) => named(clusters[name].level, name));
  const { standalone } = state.config;
  if (clusters[standalone].nodes.length) names.push(named(clusters[standalone].level, 'Other Pis'));
  const offline = !document.getElementById('banner').hidden;
  const now = new Date();
  const date = now.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' });
  const block = el('div', {}, el('strong', { textContent: time(now) }), row(date), row(...names));
  if (offline) block.append(row(named('critical', 'No connection to the database')));
  else if (alerts.length) block.append(row(named(alerts[0].severity, `${alerts.length} alert${alerts.length > 1 ? 's' : ''}`)));
  saver.replaceChildren(block);
  // Another place every minute, so no pixel shows the same thing for long
  block.style.left = `${Math.random() * Math.max(0, saver.clientWidth - block.offsetWidth - 20) + 10}px`;
  block.style.top = `${Math.random() * Math.max(0, saver.clientHeight - block.offsetHeight - 20) + 10}px`;
}

function updateSaver() {
  const after = state.config?.saverAfter;
  if (!after || !state.data || Date.now() - state.idleSince < after * 1000) return;
  const minute = Math.floor(Date.now() / 60000);
  if (saver.hidden || minute !== state.saverMinute) {
    saver.hidden = false;
    state.saverMinute = minute;
    drawSaver();
  }
}

// The touch that wakes the display does nothing else.
function wake() { saver.hidden = true; }
saver.addEventListener('click', wake);
saver.addEventListener('pointerup', () => setTimeout(wake, 300));   // after a swipe there is no click

// --- Start ------------------------------------------------------------------

function tick() {
  document.getElementById('clock').textContent = time(new Date());
  if (state.data && Date.now() - state.touched > HOME_AFTER_MS) {
    state.touched = Date.now();
    openTab(null);
  }
  updateSaver();
}

document.addEventListener('pointerdown', () => { state.touched = state.idleSince = Date.now(); });
document.addEventListener('contextmenu', (event) => event.preventDefault());
setInterval(tick, 1000);
tick();

// Wait for the answer before planning the next round, so slow answers never pile up.
(async function loop() {
  await refresh();
  setTimeout(loop, REFRESH_MS);
}());
