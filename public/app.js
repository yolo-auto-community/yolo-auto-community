import { login, identity, passwordForm, setPasswordForm, mfaSection, reauthModal } from './identity.js';
import { fleet } from './fleet.js';
import { deployments } from './deploy.js';
import { cloud } from './cloud.js';
import { gateway } from './gateway.js';
import { playground } from './playground.js';
import { communityChat, openEndpointDiscussion, voteControls } from './community.js';

const main = document.querySelector('main');
const dialog = document.querySelector('dialog');
const tabs = document.querySelector('#tabs');
const menu = document.querySelector('#menu');
const inWorkspace = ['/app', '/admin'].includes(location.pathname);
function setMenu(open) {
  menu.setAttribute('aria-expanded', String(open));
  tabs.classList.toggle('expanded', open);
}
menu.addEventListener('click', () => setMenu(menu.getAttribute('aria-expanded') !== 'true'));
tabs.addEventListener('click', event => {
  if (event.target.closest('a')) setMenu(false);
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && tabs.classList.contains('expanded')) {
    setMenu(false);
    menu.focus();
  }
});
const route = location.pathname;
const query = new URLSearchParams(location.search);
const base = `${location.origin}/v1`;
const accountName = user => user.handle ? '@' + user.handle : user.email === 'local@operator.invalid' ? 'Local operator' : user.email;
const fmt = new Intl.NumberFormat('en-US');
const num = n => fmt.format(n);
const date = ms => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const id = encodeURIComponent;
let site;
let revision = 0;
let nextKey;
let pageController;
let noticeTimer;

// All dynamic content is inserted as text or DOM nodes, never markup.
function el(tag, cls, ...children) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  for (const child of children) if (child != null && child !== false) node.append(child);
  return node;
}

function svg(tag, attrs) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  return node;
}

function icon(name) {
  const node = svg('svg', { viewBox: '0 0 24 24', class: 'icon', 'aria-hidden': true });
  node.append(svg('use', { href: `#${name}` }));
  return node;
}

const row = (...nodes) => el('div', 'row', ...nodes);
const split = (...nodes) => el('div', 'split', ...nodes.map(node => typeof node === 'string' ? el('span', '', node) : node));
const stack = (...nodes) => el('div', 'stack', ...nodes);
const text = (...nodes) => el('p', '', ...nodes);
const code = value => el('code', '', value);
const tag = (value, cls = '') => el('span', `tag ${cls}`, value);
const heading = (title, ...actions) => split(el('h1', '', title), row(...actions));
const section = (title, ...nodes) => el('section', '', el('h2', '', title), ...nodes);
const empty = message => el('p', 'empty', message);

function link(label, href, cls, symbol) {
  const a = el('a', cls, label, symbol && icon(symbol));
  a.href = href;
  return a;
}

function navLink(label, href, active) {
  const a = link(label, href);
  if (active) a.setAttribute('aria-current', 'page');
  return a;
}

function input(type, placeholder = '', value = '') {
  return Object.assign(el('input'), { type, placeholder, value, required: true });
}

function select(options, value) {
  const node = el('select');
  for (const [key, label] of options) node.add(new Option(label, key));
  if (value != null) node.value = value;
  return node;
}

const field = (title, control) => el('label', 'field', title, control);
function toggle(label, checked) {
  const control = Object.assign(el('input'), { type: 'checkbox', checked });
  return el('label', 'toggle', control, label);
}

function table(columns, rows, noData, cls = '') {
  if (!rows.length) return empty(noData);
  const header = el('tr', '', ...columns.map(c => el('th', '', c)));
  const body = rows.map(cells => el('tr', '', ...cells.map(c => el('td', '', c))));
  return el('div', 'scroll', el('table', cls, el('thead', '', header), el('tbody', '', ...body)));
}

function note(message, cls = '') {
  const node = el('p', `note ${cls}`, message);
  node.setAttribute('role', cls === 'error' ? 'alert' : 'status');
  return node;
}

function notify(message) {
  const notice = document.querySelector('#notice');
  clearTimeout(noticeTimer);
  notice.textContent = message;
  noticeTimer = setTimeout(() => notice.replaceChildren(), 3500);
}

async function api(path, body, method = body ? 'POST' : 'GET') {
  const response = await fetch(path, {
    method, mode: 'same-origin', redirect: 'error', cache: 'no-store',
    // Firefox sends Origin: null on writes under the document's no-referrer policy.
    referrerPolicy: 'strict-origin',
    headers: body && { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  if (response.status === 401 && path.startsWith('/api/')) {
    location.replace('/login');
    throw new Error('Please sign in again.');
  }
  const data = await response.json();
  if (!response.ok) {
    const err = new Error(data.error?.message || `Request failed (${response.status}).`);
    err.code = data.error?.code;
    err.status = response.status;
    throw err;
  }
  return data;
}

async function withReauth(task) {
  try {
    return await task();
  } catch (error) {
    if (error?.code === 'reauth_required') {
      return new Promise((resolve, reject) => {
        reauthModal(ui, site, async () => {
          try { resolve(await task()); } catch (e) { reject(e); }
        });
      });
    }
    throw error;
  }
}

async function run(button, task) {
  if (button.disabled) return;
  button.disabled = true;
  const inDialog = dialog.contains(button);
  const host = inDialog ? dialog : main;
  host.querySelector('.action-error')?.remove();
  if (inDialog) dialog.inert = true;
  try {
    await task();
  } catch (error) {
    if (button.isConnected) {
      const warning = note(error.message, 'error');
      warning.classList.add('action-error');
      host.prepend(warning);
      warning.scrollIntoView({ block: 'nearest' });
    }
  } finally {
    button.disabled = false;
    if (inDialog) dialog.inert = false;
  }
}

function button(label, symbol, action, cls = '') {
  const node = el('button', cls, symbol && icon(symbol), label);
  node.type = action ? 'button' : 'submit';
  if (action) node.addEventListener('click', () => run(node, action));
  return node;
}

function tool(title, symbol, action, cls = '') {
  const node = button(null, symbol, action, `tool ${cls}`);
  node.title = title;
  node.setAttribute('aria-label', title);
  return node;
}

function form(action, submit, ...content) {
  const node = el('form', 'stack', ...content, submit);
  node.method = 'post';
  node.addEventListener('submit', event => {
    event.preventDefault();
    run(submit, action);
  });
  return node;
}

const dismiss = () => dialog.close();
dialog.addEventListener('close', () => {
  if (!dialog.open) dialog.replaceChildren();
});
dialog.addEventListener('cancel', event => {
  if (dialog.inert) event.preventDefault();
});

function modal(title, content, cls = '') {
  const h = el('h2', '', title);
  h.id = 'dialog-title';
  dialog.className = cls;
  dialog.replaceChildren(split(h, tool('Close', 'x', dismiss)), content);
  dialog.inert = false;
  if (!dialog.open) dialog.showModal();
  dialog.scrollTop = 0;
  dialog.querySelector('input:not([disabled]), select, textarea')?.focus();
}

function confirmAction(title, detail, label, symbol, task) {
  modal(title, stack(text(detail), row(button(label, symbol, async () => {
    await task();
    dismiss();
    await render();
  }, 'danger'), button('Cancel', null, dismiss))));
}

function copy(target, label = 'Copy') {
  const control = tool(label, 'copy', async () => {
    const value = target.matches('textarea,input') ? target.value : target.textContent;
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      if (target.select) target.select();
      else {
        const range = document.createRange();
        range.selectNodeContents(target);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
      }
      notify('Clipboard unavailable. Text selected for copying.');
      return;
    }
    control.replaceChildren(icon('check'));
    control.title = 'Copied';
    setTimeout(() => {
      control.replaceChildren(icon('copy'));
      control.title = label;
    }, 1600);
  });
  return control;
}

function secret(title, value, detail) {
  const output = Object.assign(el('textarea'), { value, readOnly: true, rows: 3, spellcheck: false });
  output.setAttribute('aria-label', title);
  modal(title, stack(text(detail), row(output, copy(output, `Copy ${title}`)), button('Done', 'check', dismiss, 'primary')));
  output.select();
}

function endpoint() {
  const address = code(base);
  return row(address, copy(address, 'Copy API base URL'));
}

function reportModel(modelName) {
  const reason = select([
    ['impersonation', 'Model impersonation or wrong model served'],
    ['privacy_violation', 'Privacy violation or deceptive disclosures'],
    ['malicious_output', 'Malicious or abusive responses'],
    ['spam', 'Spam or broken endpoint'],
    ['other', 'Other policy violation'],
  ]);
  const details = Object.assign(el('textarea'), { rows: 4, maxLength: 500, placeholder: 'Optional factual details (max 500 characters)' });
  modal('Report community model', form(async () => {
    await api('/api/app/reports', { model: modelName, reason: reason.value, details: details.value.trim() });
    dismiss();
    notify('Abuse report submitted to site moderation.');
  }, button('Submit report', 'ban', null, 'danger'),
  code(modelName),
  field('Reason', reason),
  field('Details', details)));
}

function emergencyBanner() {
  const e = site?.emergency;
  if (!e || (!e.inferencePaused && !e.communityPaused && !e.readOnlyMode)) return null;
  const parts = [];
  if (e.inferencePaused) parts.push('All inference is paused');
  else if (e.communityPaused) parts.push('Community inference workers are paused');
  if (e.readOnlyMode) parts.push('Read-only mode active');
  const suffix = e.reason ? ': ' + e.reason : '.';
  return note(parts.join(' / ') + suffix, 'error');
}

function navigation() {
  const global = document.querySelector('#global');
  const identityEl = document.querySelector('#identity');
  const pages = site.user && !inWorkspace ? [['Workspace', '/app']] : [];
  pages.push(['Directory', '/']);
  if (!inWorkspace || !site.user) {
    pages.push(['Community', '/app#community']);
    pages.push(['Playground', '/app#playground']);
  }
  pages.push(['API docs', '/docs']);
  menu.hidden = !inWorkspace || !site.user;
  document.body.classList.toggle('workspace', !menu.hidden);
  global.replaceChildren(...pages.map(([label, href]) => navLink(label, href, href === route || href === route + location.hash.split('?')[0])));
  if (site.user) {
    const account = link(el('span', '', accountName(site.user)), '/app#account', 'email', 'profile');
    account.title = accountName(site.user);
    account.setAttribute('aria-label', account.title);
    identityEl.replaceChildren(...(site.user.admin ? [tag('Super admin', 'admin-label')] : []), account, tool('Sign out', 'logout', async () => {
      await api('/auth/logout', {});
      location.replace('/login');
    }));
  } else {
    identityEl.replaceChildren(link('Sign in', '/login'));
    if (site.signups) identityEl.append(link('Sign up free', '/signup', 'button primary', 'next'));
  }
}

function directory() {
  const term = input('search', 'Search model IDs or publishers');
  term.required = false;
  term.setAttribute('aria-label', 'Search model IDs or publishers');
  const status = select([['all', 'All models'], ['online', 'Online workers'], ['operator', 'Operator (trusted)'], ['community', 'Community hosts']]);
  status.setAttribute('aria-label', 'Model filter');
  const sortBy = select([['online', 'Sort: Online first'], ['likes', 'Sort: Most liked'], ['comments', 'Sort: Most discussed'], ['name', 'Sort: Name']]);
  sortBy.setAttribute('aria-label', 'Sort models');
  const results = el('div');
  const signIn = site.signups ? '/signup' : '/login';
  const host = link('Host a model', site.user ? '/app#fleet' : signIn, 'button primary', 'plus');
  const chatLink = link('Community chat', site.user ? '/app#community' : signIn, 'button', 'message-circle');
  function draw() {
    const q = term.value.toLowerCase().trim();
    const filtered = site.catalog.filter(entry =>
      (entry.model.toLowerCase().includes(q) || (entry.publisher || '').toLowerCase().includes(q))
      && (status.value === 'all' || entry.source === status.value || (status.value === 'online' && entry.online > 0)));
    filtered.sort((a, b) => {
      if (sortBy.value === 'likes') return ((b.likes || 0) - (b.dislikes || 0)) - ((a.likes || 0) - (a.dislikes || 0)) || a.model.localeCompare(b.model);
      if (sortBy.value === 'comments') return (b.commentCount || 0) - (a.commentCount || 0) || a.model.localeCompare(b.model);
      if (sortBy.value === 'online') return Number(!!b.available || b.source === 'operator') - Number(!!a.available || a.source === 'operator') || ((b.likes || 0) - (a.likes || 0)) || a.model.localeCompare(b.model);
      return a.model.localeCompare(b.model);
    });
    const rows = filtered.map(entry => {
      const model = code(entry.model);
      const state = entry.paused ? tag('Paused', 'bad')
        : entry.source === 'operator' ? tag('Operator', 'ok')
        : !entry.online ? tag('Offline')
        : entry.available ? tag('Online', 'ok') : tag('No free slots');
      const publisher = entry.source === 'operator'
        ? row(tag('Trusted operator', 'ok'))
        : row(el('span', '', entry.publisher || 'Community'), entry.verifiedPublisher && tag('Verified', 'ok'));
      const play = '/app#playground?model=' + id(entry.model);
      let communityCell = el('span', 'muted', 'Operator');
      if (entry.source === 'community' && entry.id) {
        const votes = voteControls(ui, site, entry, `/api/community/endpoints/${id(entry.id)}/vote`);
        const commentCount = el('span', '', num(entry.commentCount || 0));
        const commentBtn = el('button', 'comment-btn', icon('message-circle'), commentCount);
        commentBtn.type = 'button';
        commentBtn.title = `Comments for ${entry.model}`;
        commentBtn.setAttribute('aria-label', `Comments for ${entry.model}`);
        commentBtn.addEventListener('click', () => openEndpointDiscussion(ui, site, entry, updated => {
          votes.syncVotes(updated.likes, updated.dislikes, updated.myVote);
          commentCount.textContent = num(updated.commentCount || 0);
        }));
        communityCell = row(votes, commentBtn);
      }
      const actions = row(link('Try', play, '', 'pg-message-square'),
        site.user && entry.source === 'community' && tool(`Report ${entry.model}`, 'ban', () => reportModel(entry.model), 'bad'));
      return [row(model, copy(model, 'Copy ' + entry.model)), publisher, state,
        communityCell,
        entry.visibility === 'private' ? 'Shared privately' : 'Public',
        num(entry.context), entry.online ?? 'N/A', actions];
    });
    results.replaceChildren(table(['Model ID', 'Host / trust tier', 'Status', 'Community', 'Access', 'Context', 'Workers', 'Actions'], rows,
      site.catalog.length ? 'No matching models.' : 'No endpoints published yet.'));
  }
  term.oninput = status.onchange = sortBy.onchange = draw;
  draw();
  return stack(emergencyBanner(), heading('Model directory', refresh(), chatLink, host), split(row(term, status, sortBy), endpoint()), results,
    el('div', 'columns', section('Trust tiers & privacy',
      text('Operator models run on site-operator infrastructure. Community models run on third-party member hardware: the selected host receives your full prompts, system prompts, images, code and tool definitions. Community model names are self-reported by hosts without cryptographic weight attestation. Explicit per-host consent is required before sending data to community hosts.'),
      row(link('Privacy notice', '/privacy'), link('Terms', '/terms'), link('API docs', '/docs', '', 'next'),
        link('API keys', site.user ? '/app#keys' : signIn, '', 'key'))),
    section('Shared limits', limits(site.plans.find(p => p.id === (site.user?.plan ?? 'free'))))));
}

function modelList(models) {
  if (!models.length) return empty('No models available.');
  return el('ul', 'models', ...models.map(model => {
    const name = code(model);
    return el('li', 'split', name, copy(name, `Copy ${model}`));
  }));
}

function commandBuilder(models) {
  const selectModel = select(models.map(name => [name, name]));
  if (models.includes(query.get('model'))) selectModel.value = query.get('model');
  const prompt = input('text', 'Message', 'Hello');
  const fields = el('div', 'fields', field('Model', selectModel), field('User message', prompt));
  const sample = el('pre');
  const options = [['models', 'GET /models'], ['usage', 'GET /usage']];
  if (models.length) options.unshift(['chat/completions', 'POST /chat/completions']);
  const path = select(options);
  const update = () => {
    fields.hidden = path.value !== 'chat/completions';
    const lines = [`curl '${base}/${path.value}'`, '  -H "Authorization: Bearer $YOLO_API_KEY"'];
    if (!fields.hidden) {
      const data = JSON.stringify({ model: selectModel.value, messages: [{ role: 'user', content: prompt.value }] }, null, 2);
      lines.push("  -H 'Content-Type: application/json'", `  -d '${data.replaceAll("'", "'\\''")}'`);
    }
    sample.textContent = lines.join(' \\\n');
  };
  path.onchange = selectModel.onchange = prompt.oninput = update;
  update();
  return stack(field('Endpoint', path), fields, el('div', 'terminal', split(el('span', '', 'cURL'), copy(sample, 'Copy command')), sample));
}

async function docs() {
  const models = site.models;
  const chosen = models.includes(query.get('model')) ? '?model=' + id(query.get('model')) : '';
  return stack(emergencyBanner(), heading('API reference', link('Playground', '/app#playground' + chosen, 'button', 'pg-message-square'), endpoint()),
    el('div', 'columns', stack(section('First request',
      text('Create an ', link('API key', site.user ? '/app#keys' : '/login'), '. Unscoped keys default to trusted operator models only unless you explicitly opt into community models after accepting community privacy consent. Set it as YOLO_API_KEY in your shell or secret manager.'),
      commandBuilder(models)), section('Endpoints', table(['Method', 'Path', 'Result'], [
        ['POST', code('/v1/chat/completions'), 'Chat completion. Set stream to true for server-sent events.'],
        ['GET', code('/v1/models'), 'Models available to this key, including trust_tier, publisher and privacy_notice.'],
        ['GET', code('/v1/usage'), 'Usage for the account.'],
      ]))), stack(section('Authentication & trust tiers',
      text('Send this HTTP header with every request:'), code('Authorization: Bearer <API key>'),
      text('For third-party community models, accept consent in Account or pass header ', code('X-Yolo-Community-Consent: accept'), ' with a community-permitted key.')),
      section(site.user ? 'Your models' : 'Public models', modelList(models)),
      section('Limits', limits(site.plans.find(p => p.id === (site.user?.plan ?? 'free'))),
        text('Daily tokens reset at 00:00 UTC. Model context may be smaller. Community worker usage reports are independently bounded by the router.')),
      section('Errors', text('401: invalid key. 403: consent or trust-scope required. 404: model unavailable. 429: per-account or global rate limit. 503: paused or no worker available.')))),
    section('Hosting', text('Public models appear in the directory with your publisher identity. Private models are strictly limited to you and invited accounts (not site administrators). Run worker.mjs or agent.mjs locally without uploading SSH or cloud credentials.'),
      row(link('Manage endpoints', '/app#fleet', '', 'next'), link('Local agent & GPU deploy', '/app#deploy', '', 'next'))));
}

function termsPage() {
  return stack(heading('Terms of Service & Disclaimer'),
    section('As-is software, zero author liability',
      text('This software is released under the MIT No Attribution (MIT-0) license strictly "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED. The software authors and contributors do not operate this server, do not control any host or user, and accept zero liability for any damages, losses, cloud bills, hardware issues, data exposure, security incidents, or user content arising from using or operating this software.')),
    section('Independent operator responsibility',
      text('Whoever operates this hosted instance is solely responsible for operating the service, setting acceptable-use and moderation policies, handling abuse reports, and complying with applicable laws. Use this instance and any connected community GPU entirely at your own risk.')),
    section('Community hosting responsibilities',
      text('Model hosts operate their own hardware and cloud accounts. This site never stores member SSH private keys or cloud API tokens. Hosts are solely responsible for their own hardware, power, cloud spending limits, container isolation, and compliance with upstream model licenses.')),
    section('Acceptable use & community conduct',
      text('Do not impersonate models, tamper with usage reporting, abuse registration or rate limits, post secrets in community chat or comments, or engage in unlawful or abusive conduct. Site administrators may remove chat messages or comments, suspend endpoints, disable accounts, or pause inference at any time.')));
}

function privacyPage() {
  return stack(heading('Privacy Notice'),
    section('What the central router stores',
      text('The central router stores account identifiers, scrypt password hashes, OAuth subject mappings, MFA secrets (encrypted), hashed API/worker/agent tokens, community comments, votes and chat messages (chat messages pruned after 90 days), aggregate token usage counters (recent request logs pruned after 30 days), and security audit events (pruned after 90 days). It does not store AI chat prompts or completions in the application database.')),
    section('Third-party community hosts',
      text('When you send a request to a community-hosted model, the GPU owner receives the full prompt payload, including system prompts, inline images, source code, and tool definitions. Community hosts are independent third parties and may log or retain data. Never send confidential data to untrusted community hosts.')),
    section('Private endpoints & account deletion',
      text('Private endpoints are accessible only to the owner and explicitly invited accounts; site administrators cannot access or route private endpoints. You can permanently delete your account at any time in Account settings (your credentials, tokens, endpoints, and profile are removed immediately; historical anonymized audit and aggregate usage rows are retained until scheduled pruning).')));
}

function limits(plan) {
  return el('dl', '', ...[
    ['Daily tokens', plan.dailyTokens], ['Requests / min', plan.requestsPerMinute],
    ['Concurrent requests', plan.concurrency], ['Context tokens', plan.context],
  ].map(([key, value]) => split(el('dt', '', key), el('dd', '', num(value)))));
}

function refresh() {
  return tool('Refresh', 'refresh', () => render());
}

function metrics(values) {
  return el('dl', 'metrics', ...values.map(([label, value]) => el('div', '', el('dt', '', label), el('dd', '', num(value)))));
}

function totals(label, rows, noData) {
  return table([label, 'Requests', 'Unmetered', 'Uncached input', 'Cached input', 'Output', 'Total tokens'],
    rows.map(([name, t]) => [name, ...[t.requests, t.unmetered, t.inputTokens, t.cacheHitTokens, t.outputTokens, t.totalTokens].map(num)]), noData, 'numbers');
}

function chart(history) {
  const records = new Map(history.map(t => [t.date, t]));
  const now = Date.now();
  const days = Array.from({ length: 30 }, (_, i) => {
    const day = date(now - (29 - i) * 86400000).slice(0, 10);
    return { date: day, totalTokens: 0, requests: 0, ...records.get(day) };
  });
  const plot = el('div', 'plot');
  const caption = el('span', 'muted');
  const mode = row();
  const options = [['totalTokens', 'Tokens'], ['requests', 'Requests']];
  function draw(key) {
    for (const [i, control] of Array.from(mode.children).entries()) {
      control.setAttribute('aria-pressed', options[i][0] === key);
    }
    const peak = Math.max(...days.map(t => t[key]));
    const description = `Peak: ${num(peak)}`;
    caption.textContent = description;
    plot.replaceChildren();
    for (const day of days) {
      const label = `${day.date}: ${num(day[key])}`;
      const bar = svg('svg', { viewBox: '0 0 12 100', preserveAspectRatio: 'none', 'aria-hidden': true });
      const height = day[key] ? Math.max(1, 100 * day[key] / peak) : 0;
      bar.append(svg('rect', { x: 0, y: 100 - height, height, width: 12 }));
      const item = el('div', 'bar', bar);
      item.title = label;
      item.onpointerenter = () => { caption.textContent = label; };
      item.onpointerleave = () => { caption.textContent = description; };
      plot.append(item);
    }
    if (!peak) plot.append(el('span', 'quiet', key === 'requests' ? 'No requests' : 'No tokens recorded'));
  }
  mode.className = 'segmented';
  for (const [key, label] of options) mode.append(button(label, null, () => draw(key)));
  draw('totalTokens');
  return el('section', 'chart', split(el('h2', '', 'Last 30 days'), mode), plot,
    split(days[0].date, caption, days.at(-1).date));
}

function usageView(data, plan) {
  const { day, week, all } = data;
  const usage = stack(metrics([['Tokens today', day.totalTokens], ['Requests today', day.requests],
    ['Unmetered today', day.unmetered], ['Active requests', data.active]]));
  const quota = el('progress');
  quota.max = Math.max(1, plan.dailyTokens);
  quota.value = day.totalTokens;
  quota.setAttribute('aria-label', 'Daily token usage');
  const allowance = section(`${plan.name} plan`, split('Daily tokens', `${num(day.totalTokens)} / ${num(plan.dailyTokens)}`),
    quota, text(day.totalTokens >= plan.dailyTokens ? 'Daily limit reached. New requests are blocked.' : `${num(plan.dailyTokens - day.totalTokens)} tokens remaining`),
    text('Resets at 00:00 UTC'));
  usage.append(el('div', 'columns', chart(data.history), allowance));
  usage.append(section('Token accounting', totals('Period (UTC)', [['Today', day], ['This week', week], ['All time', all]]),
    text('Unmetered requests have no reported usage. Community worker token reports are independently bounded by the router.')),
  section('By model, all time', totals('Model', data.byModel.map(t => [code(t.model), t]), 'No model activity.')),
  el('details', '', el('summary', '', 'Daily history'), totals('Day (UTC)', data.history.map(t => [t.date, t]), 'No recorded history.')));
  usage.append(section('Recent requests', table(['Time (UTC)', 'Model', 'HTTP status', 'Tokens'], data.recent.map(t => [
    date(t.createdAt), code(t.model), tag(t.status, t.status < 400 ? 'ok' : 'bad'), t.totalTokens == null ? 'Unmetered' : num(t.totalTokens),
  ]), 'No requests yet.')));
  return usage;
}

async function usagePage() {
  const [{ plan }, data] = await Promise.all([api('/api/app/me'), api('/api/app/usage')]);
  return stack(heading('Usage', refresh()), usageView(data, plan));
}

function openPlayground(key, model, secretValue) {
  nextKey = { id: key.id, secret: secretValue };
  if (dialog.open) dismiss();
  location.hash = 'playground' + (model ? '?model=' + id(model) : '');
}

function testKey(model, secretValue) {
  const output = el('div', 'stack');
  output.setAttribute('aria-live', 'polite');
  const send = button('Test key', 'nav-activity', async () => {
    const cancel = new AbortController();
    const stop = () => cancel.abort();
    dialog.addEventListener('close', stop, { once: true });
    output.replaceChildren(text('Waiting for ' + model + '...'));
    try {
      const response = await fetch('/v1/chat/completions', {
        method: 'POST', redirect: 'error', credentials: 'omit', signal: AbortSignal.any([cancel.signal, AbortSignal.timeout(30000)]),
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + secretValue },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Hello' }], max_tokens: 64 }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error?.message || 'Test request failed.');
      output.replaceChildren(split(code(model), tag('HTTP ' + response.status, 'ok')),
        text(data.choices[0].message.content || 'No text returned.'));
    } catch (error) {
      if (!cancel.signal.aborted) output.replaceChildren(note(error.message, 'error'));
    } finally {
      dialog.removeEventListener('close', stop);
    }
  });
  send.title = 'Send "Hello" to ' + model + ' (up to 64 tokens)';
  return stack(row(send, link('API example', '/docs?model=' + id(model), '', 'next')), output);
}

function keyForm(endpoints, target) {
  const name = input('text', 'Project or environment', target?.model);
  name.maxLength = 80;
  const scope = target ? null : select([['', 'All models in selected trust tier'], ...endpoints.map(e => [e.id, e.model])]);
  const trustScope = target ? null : select([
    ['operator', 'Trusted operator models only (recommended default)'],
    ['all', 'Operator and community models (requires community consent)'],
    ['community', 'Community models only (requires community consent)'],
  ], 'operator');
  if (scope && trustScope) {
    scope.onchange = () => { trustScope.disabled = !!scope.value; };
  }
  return form(async () => {
    const endpointId = target?.id ?? (scope.value || null);
    const body = { name: name.value.trim(), endpointId };
    if (!endpointId && trustScope) body.trustScope = trustScope.value;
    const result = await api('/api/app/keys', body);
    secret('API key', result.secret, 'This key is shown only once. Store it in a secret manager.');
    const selected = target ?? endpoints.find(endpoint => endpoint.id === scope.value);
    if (target) history.replaceState(null, '', '#fleet');
    if (selected) dialog.append(testKey(selected.model, result.secret));
    dialog.append(button('Open Playground', 'pg-message-square', () => openPlayground(result.key, selected?.model, result.secret)));
    await render();
  }, button('Create API key', 'key', null, 'primary'), field('Key name', name),
  scope ? field('Endpoint scope', scope) : split('Model access', code(target.model)),
  trustScope ? field('Trust tier', trustScope) : null,
  !target && !site.user.communityConsentAt ? text('Unscoped keys that can reach any community host require global community consent in ', link('Account', '#account'), '. Scoped keys for a single community model work with per-host consent.') : null);
}

async function keyPage() {
  const { keys, endpoints } = await api('/api/app/keys');
  function create() {
    modal('Create API key', keyForm(endpoints));
  }
  const rows = keys.map(key => [
    key.name,
    code(key.prefix),
    key.endpointId ? code(endpoints.find(e => e.id === key.endpointId)?.model ?? 'Unavailable') : (key.trustScope === 'operator' ? 'Operator only' : key.trustScope === 'community' ? 'Community only' : 'All models'),
    date(key.createdAt),
    key.revokedAt ? `Revoked ${date(key.revokedAt)}` : tag('Active', 'ok'),
    !key.revokedAt && row(button('Test', 'pg-message-square', () => openPlayground(key)),
      tool(`Revoke ${key.name}`, 'ban', () => confirmAction('Revoke key?',
        `${key.name} (${key.prefix}) will stop working. This cannot be undone.`, 'Revoke key', 'ban',
        () => api(`/api/app/keys/${id(key.id)}`, { revoked: true }, 'PATCH')), 'bad')),
  ]);
  return stack(heading('API keys', button('Create key', 'plus', create, 'primary')),
    table(['Name', 'Prefix', 'Scope / trust tier', 'Created (UTC)', 'Status (UTC)', 'Actions'], rows, 'No API keys yet.'),
    split(endpoint(), link('API reference', '/docs', '', 'next')));
}

async function accountPage() {
  const [{ user, plan }, consentData, mfaView] = await Promise.all([
    api('/api/app/me'), api('/api/app/consent'), mfaSection(ui, site),
  ]);
  const reauthParam = new URLSearchParams(location.hash.split('?')[1]).get('reauth');
  const reauthNotice = reauthParam === 'ok'
    ? note('Re-authentication succeeded (valid for 10 minutes).')
    : reauthParam === 'failed'
      ? note('OAuth re-authentication failed or did not match your signed-in account.', 'error')
      : null;
  const consented = user.communityConsentAt != null;
  const hostRows = (consentData.publishers || []).map(p => [
    el('strong', '', p.publisher),
    code(p.publisherId),
    date(p.consentedAt),
    button('Revoke', 'ban', async () => {
      await api('/api/app/consent', { accepted: false, publisherId: p.publisherId });
      notify(`Revoked consent for ${p.publisher}.`);
      await render();
    }, 'bad'),
  ]);

  const consentSection = section('Community model privacy consent',
    text('Third-party community GPU hosts receive your full prompts, system prompts, inline images, source code and tool definitions. Prefer granting per-host consent in Playground rather than enabling global consent for all hosts.'),
    table(['Allowed community host', 'Publisher ID', 'Allowed at (UTC)', 'Actions'], hostRows, 'No individual community hosts allowed yet.'),
    split('Global community consent (all hosts / unscoped community keys)', consented ? tag('Accepted', 'ok') : tag('Not accepted')),
    row(button(consented ? 'Withdraw global consent' : 'Accept global community consent', consented ? 'ban' : 'check', async () => {
      await api('/api/app/consent', { accepted: !consented });
      notify(consented ? 'Global community consent withdrawn.' : 'Global community consent accepted.');
      await render();
    }, consented ? 'bad' : 'primary')));

  const handleInput = Object.assign(input('text', 'public-handle', user.publisherHandle), {
    autocomplete: 'off', autocapitalize: 'none', spellcheck: false, maxLength: 33,
  });
  const profileSection = user.email !== 'local@operator.invalid' ? section('Public publisher handle',
    text('Shown publicly on community models you host and used when sharing private endpoints. Your personal OAuth email is never shown to other users.'),
    form(async () => {
      await api('/api/app/profile', { handle: handleInput.value.trim() }, 'PATCH');
      notify('Public publisher handle updated.');
      await render();
    }, button('Save public handle', 'check'), field('Public @handle', handleInput))) : null;

  const sessionsSection = section('Sessions',
    text('Sign out all other browsers and devices while keeping your current session active.'),
    row(button('Sign out other sessions', 'logout', async () => {
      await api('/api/app/sessions/revoke', {});
      notify('All other sessions signed out.');
    })));

  const deleteSection = user.email !== 'local@operator.invalid' ? section('Delete account',
    text('Permanently delete your account, disconnect all workers and local agents, revoke all API keys, remove private shares, and permanently retire your model IDs.'),
    row(button('Delete account', 'trash', () => {
      const confirmInput = Object.assign(input('text', 'DELETE'), { autocomplete: 'off' });
      modal('Permanently delete account?', form(async () => {
        await withReauth(() => api('/api/app/account', { confirm: confirmInput.value.trim() }, 'DELETE'));
        location.replace('/login');
      }, button('Delete my account', 'trash', null, 'danger'),
      note('This cannot be undone. All your endpoints, workers, agents and keys will stop working immediately.'),
      field('Type DELETE to confirm', confirmInput)));
    }, 'bad'))) : null;

  return stack(heading('Account'),
    reauthNotice,
    el('div', 'columns', section('Identity', split(user.handle ? 'Sign-in handle' : 'Account', accountName(user)),
      split('Public handle', '@' + user.publisherHandle),
      split('Account ID', code(user.id)),
      split('Role', user.admin ? 'Super admin' : 'Member'),
      split('Publisher badge', user.verifiedPublisher ? tag('Verified publisher', 'ok') : 'Standard'),
      split('Access', user.enabled ? tag('Enabled', 'ok') : tag('Disabled', 'bad'))),
    section(plan.name + ' limits', limits(plan))),
    setPasswordForm(ui, site),
    profileSection,
    mfaView,
    consentSection,
    sessionsSection,
    user.hasPassword && passwordForm(ui, site),
    deleteSection);
}

const planName = key => site.plans.find(plan => plan.id === key)?.name ?? key;
const inviteSecret = (user, inviteCode) => secret('Onboarding invite code', inviteCode,
  `For unclaimed invited account ${user.email} only. Single-use, expires in 15 minutes. Once claimed, administrators can never issue login codes for this account.`);
const userPath = user => `/api/admin/users/${id(user.id)}`;
let search = '';
let offset = 0;

function createInviteLink() {
  const noteInput = Object.assign(input('text', 'Optional note (e.g. invitee name)'), { required: false, maxLength: 120 });
  modal('Create registration invite', form(async () => {
    const data = await api('/api/admin/invitations', { note: noteInput.value.trim() });
    const inviteUrl = `${location.origin}/signup?invite=${encodeURIComponent(data.token)}`;
    secret('Registration invite URL', inviteUrl,
      `Single-use self-service registration link (expires ${date(data.expiresAt)} UTC). Allows the recipient to choose their own @handle and password even when public signups are closed.`);
  }, button('Generate invite link', 'key', null, 'primary'),
  text('Recommended for inviting new members: they choose their own permanent handle and password directly at /signup.'),
  field('Optional note', noteInput)));
}

function addUser() {
  const email = input('email');
  modal('Invite new account', form(async () => {
    const data = await api('/api/admin/users', { email: email.value.trim() });
    inviteSecret(data.user, data.code);
    search = data.user.email;
    offset = 0;
    await render();
  }, button('Create invitation', 'plus', null, 'primary'),
  text('Creates a new unclaimed account and issues a one-time onboarding invite code. Administrators cannot issue codes for existing claimed accounts.'),
  field('Email', email)));
}

function editUser(user) {
  const choose = select(site.plans.map(plan => [plan.id, plan.name]), user.plan);
  modal('Assign plan', form(async () => {
    await api(userPath(user), { plan: choose.value }, 'PATCH');
    dismiss();
    await render();
    notify('Assigned plan saved.');
  }, button('Save plan', 'check', null, 'primary'), text(user.email), field('Assigned plan', choose),
  text('All access is free. Limits are visible in the account dashboard.')));
}

function userActions(user) {
  const actions = row(tool(`Usage for ${user.email}`, 'usage', async () => {
    const data = await api(`${userPath(user)}/usage`);
    if (actions.isConnected) modal(accountName(user), usageView(data, site.plans.find(plan => plan.id === user.plan)), 'wide');
  }), tool(`Assign plan for ${user.email}`, 'edit', () => editUser(user)));
  if (user.enabled) {
    const verifyLabel = user.verifiedPublisher ? 'Remove verified badge' : 'Verify publisher';
    actions.append(tool(`${verifyLabel} for ${accountName(user)}`, 'check', () => {
      confirmAction(verifyLabel + '?', `${accountName(user)} will ${user.verifiedPublisher ? 'no longer' : 'now'} display the Verified Publisher badge in the directory.`,
        verifyLabel, 'check', () => api(userPath(user), { verifiedPublisher: !user.verifiedPublisher }, 'PATCH'));
    }));
  }
  if (user.id !== site.user.id && user.enabled && !user.email.endsWith('@operator.invalid')) {
    const action = user.admin ? 'Remove admin' : 'Grant admin';
    actions.append(tool(action + ' for ' + accountName(user), 'signin', () => {
      confirmAction(action + '?', accountName(user) + (user.admin ? ' will lose administrator privileges.'
        : ' will gain super-administrator privileges (they must enroll MFA before using admin controls).'), action, 'check',
      () => withReauth(() => api(userPath(user), { admin: !user.admin }, 'PATCH')));
    }));
  }
  if (!user.admin && (!user.enabled || user.canDisable)) {
    const label = user.enabled ? 'Disable' : 'Enable';
    actions.append(tool(`${label} ${user.email}`, user.enabled ? 'ban' : 'check', () => {
      confirmAction(`${label} account?`, user.email, `${label} account`, user.enabled ? 'ban' : 'check',
        () => api(userPath(user), { enabled: !user.enabled }, 'PATCH'));
    }, user.enabled ? 'bad' : ''));
  }
  return actions;
}

async function usersPage() {
  const [{ users, total }, stats] = await Promise.all([
    api(`/api/admin/users?${new URLSearchParams({ q: search, offset })}`), api('/api/admin/stats'),
  ]);
  const term = input('search', 'Search accounts', search);
  term.required = false;
  term.setAttribute('aria-label', 'Search accounts');
  const submit = button(null, 'search');
  submit.title = 'Search accounts';
  submit.setAttribute('aria-label', submit.title);
  function go(to) {
    offset = to;
    return render();
  }
  const find = form(() => {
    search = term.value.trim();
    return go(0);
  }, submit, term);
  find.className = 'row search';
  const prev = tool('Previous page', 'prev', () => go(offset - 50));
  const next = tool('Next page', 'next', () => go(offset + 50));
  prev.disabled = offset === 0;
  next.disabled = offset + users.length >= total;
  const rows = users.map(user => [
    stack(row(el('span', '', accountName(user)), user.verifiedPublisher && tag('Verified', 'ok')), code(user.id)),
    row(el('span', '', user.admin ? 'Super admin' : 'Member'), user.mfaEnabled ? tag('MFA', 'ok') : tag('No MFA')),
    planName(user.plan),
    user.enabled ? tag('Enabled', 'ok') : tag('Disabled', 'bad'),
    userActions(user),
  ]);
  return stack(heading('Accounts', refresh(), button('Create invite link', 'key', createInviteLink), button('Invite account', 'plus', addUser, 'primary')),
    metrics([['Accounts', stats.users], ['Active requests', stats.active], ['Open reports', stats.openReports], ['Errors today', stats.errors]]),
    totals('Period (UTC)', [['Today', stats.day]]), split(find, row(
      text(total ? `${offset + 1} to ${offset + users.length} of ${num(total)}` : '0 accounts'), prev, next)),
    table(['Account', 'Role & MFA', 'Effective plan', 'Access', 'Actions'], rows, 'No matching accounts.'));
}

async function moderationPage() {
  const [{ reports }, { endpoints }] = await Promise.all([
    api('/api/admin/reports'), api('/api/admin/moderation/endpoints'),
  ]);

  function resolveReport(report, status, suspendEndpoint = false) {
    const resolution = Object.assign(input('text', 'Moderation note / reason'), { maxLength: 240 });
    modal(suspendEndpoint ? 'Resolve report & suspend endpoint' : status === 'resolved' ? 'Resolve report' : 'Dismiss report',
      form(async () => {
        await api(`/api/admin/reports/${id(report.id)}`, { status, resolution: resolution.value.trim(), suspendEndpoint }, 'PATCH');
        dismiss();
        notify('Report updated.');
        await render();
      }, button('Save', 'check', null, suspendEndpoint ? 'danger' : 'primary'),
      code(report.model), text(`Reason: ${report.reason}`), report.details && text(report.details),
      field('Resolution note', resolution)));
  }

  function suspendDialog(ep) {
    const reason = Object.assign(input('text', 'Reason for suspension (3-240 chars)', ep.suspendedReason), {
      maxLength: 240, required: !ep.suspended,
    });
    modal(ep.suspended ? `Unsuspend ${ep.model}?` : `Suspend ${ep.model}?`,
      form(async () => {
        await api(`/api/admin/moderation/endpoints/${id(ep.id)}/suspend`, {
          suspended: !ep.suspended, reason: reason.value.trim(),
        });
        dismiss();
        notify(ep.suspended ? 'Endpoint unsuspended.' : 'Endpoint suspended and workers disconnected.');
        await render();
      }, button(ep.suspended ? 'Unsuspend' : 'Suspend endpoint', ep.suspended ? 'check' : 'ban', null, ep.suspended ? 'primary' : 'danger'),
      text(ep.suspended
        ? 'Restores routing eligibility for this endpoint. The owner retains full control over their workers.'
        : 'Immediately blocks inference and disconnects connected workers for this endpoint.'),
      !ep.suspended && field('Suspension reason', reason)));
  }

  const reportRows = reports.map(r => [
    date(r.createdAt),
    stack(code(r.model), text('Reported by ', r.reporter)),
    stack(tag(r.reason), r.details && text(r.details)),
    r.status === 'open' ? tag('Open', 'bad') : tag(r.status),
    r.status === 'open' ? row(
      r.endpointId && button('Suspend', 'ban', () => resolveReport(r, 'resolved', true), 'bad'),
      button('Resolve', 'check', () => resolveReport(r, 'resolved', false)),
      button('Dismiss', 'x', () => resolveReport(r, 'dismissed', false)),
    ) : text(r.resolution || '-'),
  ]);

  const endpointRows = endpoints.map(ep => [
    stack(code(ep.model), text('Upstream: ', ep.upstream)),
    row(el('span', '', ep.owner), ep.verifiedPublisher && tag('Verified', 'ok')),
    row(ep.suspended ? tag('Suspended', 'bad') : ep.enabled ? tag('Active', 'ok') : tag('Disabled'),
      ep.openReports > 0 && tag(`${ep.openReports} open`, 'bad')),
    text(`${ep.online} online`),
    button(ep.suspended ? 'Unsuspend' : 'Suspend', ep.suspended ? 'check' : 'ban', () => suspendDialog(ep), ep.suspended ? '' : 'bad'),
  ]);

  return stack(heading('Moderation', refresh()),
    note('Moderation shows public and reported community endpoints only. Site administrators cannot view un-reported private endpoints, run inference on private endpoints, or attach workers to member endpoints.'),
    section('Abuse reports', table(['Time (UTC)', 'Model', 'Report', 'Status', 'Actions'], reportRows, 'No abuse reports.')),
    section('Public & reported community endpoints', table(['Model', 'Publisher', 'Status', 'Workers', 'Actions'], endpointRows, 'No public or reported endpoints.')));
}

let eventQuery = '';
async function eventPage() {
  const { events } = await api(`/api/admin/stats?${new URLSearchParams({ q: eventQuery, limit: 100 })}`);
  const term = input('search', 'Filter security events (action, target, actor)', eventQuery);
  term.required = false;
  const searchForm = form(() => { eventQuery = term.value.trim(); return render(); }, button(null, 'search'), term);
  searchForm.className = 'row search';
  return stack(heading('Security events', refresh()), searchForm,
    table(['Time (UTC)', 'Action', 'Target', 'Details', 'IP'],
      events.map(item => [date(item.time), item.action, code(item.target), item.details ? code(item.details) : '-', item.ip || '-']),
      'No events recorded.'));
}

function editModel({ providers, models }, model) {
  const name = input('text', '', model?.id);
  name.readOnly = !!model;
  const upstream = input('text', '', model?.upstream);
  const provider = select(providers.map(p => [p, p]), model?.provider);
  provider.required = true;
  const profile = select([['openai', 'OpenAI'], ['qwen', 'Qwen'], ['deepseek', 'DeepSeek']], model?.profile);
  const context = input('number', '', model?.context);
  context.min = 1;
  const enabled = toggle('Enabled', model?.enabled ?? true);
  const plans = site.plans.map(plan => toggle(plan.name, !!model?.plans.includes(plan.id)));
  const access = el('fieldset', '', el('legend', '', 'Restrict to plans'), row(...plans), text('No selection allows all plans.'));
  modal(model ? 'Edit model' : 'Add model', form(async () => {
    const data = {
      id: name.value.trim(), provider: provider.value, upstream: upstream.value.trim(), profile: profile.value,
      context: Number(context.value), enabled: enabled.firstChild.checked,
      plans: site.plans.filter((_, i) => plans[i].firstChild.checked).map(plan => plan.id),
    };
    if (!model && models.some(existing => existing.id === data.id)) {
      throw new Error('This ID is already in use. Edit the existing model or choose another ID.');
    }
    await api('/api/admin/models', data, 'PUT');
    dismiss();
    await render();
    notify('Model saved.');
  }, button('Save model', 'check', null, 'primary'), field('Public model ID', name), field('Upstream model', upstream),
  el('div', 'fields', field('Provider', provider), field('Profile', profile)), field('Context tokens', context), access, enabled));
}

function providerEditor(provider) {
  const name = input('text', 'lab', provider?.id);
  const url = input('url', 'https://provider.example/v1', provider?.url);
  name.readOnly = url.readOnly = !!provider;
  const key = Object.assign(input('password'), { required: false, autocomplete: 'new-password' });
  modal(provider ? 'Replace provider key' : 'Add trusted provider', form(async () => {
    await withReauth(() => api('/api/admin/providers', { id: name.value.trim(), url: url.value.trim(), key: key.value.trim() }, 'PUT'));
    key.value = '';
    dismiss();
    await render();
    notify('Provider saved.');
  }, button('Save provider', 'check', null, 'primary'), field('Provider ID', name), field('API base URL', url),
  field('Bearer key (optional)', key), provider && note('Leaving the key blank removes upstream authentication.')));
}

async function policies() {
  const [{ providers }, stats] = await Promise.all([api('/api/admin/providers'), api('/api/admin/stats')]);
  const gl = stats.globalLimits;
  const em = stats.emergency;

  const providerRows = providers.map(provider => [code(provider.id), code(provider.url),
    provider.credential ? tag('Configured', 'ok') : tag('No key'), provider.managed ? row(
      tool('Replace key for ' + provider.id, 'edit', () => providerEditor(provider)),
      tool('Remove ' + provider.id, 'trash', () => confirmAction('Remove provider?', provider.id, 'Remove', 'trash',
        () => withReauth(() => api('/api/admin/providers/' + id(provider.id), undefined, 'DELETE'))), 'bad'))
      : provider.id === 'local' ? link('Router', '#router') : 'Environment']);

  const rows = site.plans.map(plan => [plan.name, num(plan.dailyTokens), num(plan.concurrency), num(plan.requestsPerMinute),
    num(plan.context), tool('Edit limits for ' + plan.name, 'edit', () => {
      const daily = input('number', '', plan.dailyTokens);
      const rpm = input('number', '', plan.requestsPerMinute);
      const slots = input('number', '', plan.concurrency);
      const context = input('number', '', plan.context);
      daily.min = 0;
      rpm.min = slots.min = 1;
      context.min = 128;
      modal(plan.name + ' limits', form(async () => {
        await api('/api/admin/limits', { id: plan.id, dailyTokens: daily.valueAsNumber, concurrency: slots.valueAsNumber,
          requestsPerMinute: rpm.valueAsNumber, context: context.valueAsNumber }, 'PUT');
        dismiss();
        await render();
      }, button('Save limits', 'check', null, 'primary'), field('Daily tokens', daily), field('Concurrent requests', slots),
      field('Requests per minute', rpm), field('Context tokens', context), note('Applies immediately to every account in this group.')));
    })]);

  const gConc = Object.assign(input('number', '', gl.concurrency), { min: 1, max: 100000 });
  const gRpm = Object.assign(input('number', '', gl.requestsPerMinute), { min: 1, max: 1000000 });
  const gIp = Object.assign(input('number', '', gl.maxSignupsPerIpHour), { min: 1, max: 10000 });
  const gGlob = Object.assign(input('number', '', gl.maxSignupsGlobalHour), { min: 1, max: 100000 });
  const globalForm = form(async () => {
    await api('/api/admin/global-limits', {
      concurrency: gConc.valueAsNumber,
      requestsPerMinute: gRpm.valueAsNumber,
      maxSignupsPerIpHour: gIp.valueAsNumber,
      maxSignupsGlobalHour: gGlob.valueAsNumber,
    }, 'PUT');
    notify('Global limits updated.');
    await render();
  }, button('Save global limits', 'check'),
  el('div', 'fields',
    field('Global max concurrent requests', gConc),
    field('Global max requests / minute', gRpm),
    field('Max signups per IP / hour', gIp),
    field('Max signups globally / hour', gGlob)));

  const pauseAll = toggle('Emergency pause: halt all inference', em.inferencePaused);
  const pauseComm = toggle('Pause community inference & disconnect all community workers', em.communityPaused);
  const readOnly = toggle('Read-only mode (block new keys, endpoints and workers for members)', em.readOnlyMode);
  const emReason = Object.assign(input('text', 'Reason displayed to users', em.reason), { required: false, maxLength: 240 });
  const emergencyForm = form(async () => {
    await withReauth(() => api('/api/admin/emergency', {
      inferencePaused: pauseAll.firstChild.checked,
      communityPaused: pauseComm.firstChild.checked,
      readOnlyMode: readOnly.firstChild.checked,
      reason: emReason.value.trim(),
    }, 'PUT'));
    notify('Emergency controls updated.');
    await render();
  }, button('Apply emergency controls', 'nav-shield', null, 'danger'),
  pauseAll, pauseComm, readOnly, field('Public notice reason', emReason));

  return stack(heading('Settings', button('Add provider', 'plus', () => providerEditor(), 'primary')),
    stats.vault?.adjacentWarning && note('Vault key warning: the database encryption key is currently stored next to SQLite. In production, provide VAULT_MASTER_KEY via systemd LoadCredential or set VAULT_KEY_FILE outside the database directory.'),
    section('Emergency shutdown controls', emergencyForm),
    section('Global DoS & signup abuse limits', globalForm),
    section('Trusted upstreams', table(['ID', 'API base URL', 'Authentication', 'Actions'], providerRows)),
    section('Free usage limits', table(['Group', 'Daily tokens', 'Concurrency', 'Requests / min', 'Context', 'Actions'], rows)));
}

async function modelPage() {
  const config = await api('/api/admin/models');
  const { models, providers } = config;
  const add = button('Add model', 'plus', () => editModel(config), 'primary');
  add.disabled = !providers.length;
  const rows = models.map(model => {
    const edit = tool(`Edit ${model.id}`, 'edit', () => editModel(config, model));
    const remove = tool(`Delete ${model.id}`, 'trash', () => confirmAction('Delete model?',
      `Remove ${model.id} from the API? This model ID will be permanently retired.`, 'Delete model', 'trash',
      () => api(`/api/admin/models/${id(model.id)}`, undefined, 'DELETE')), 'bad');
    const enabled = toggle(model.enabled ? 'Enabled' : 'Disabled', model.enabled);
    const control = enabled.firstChild;
    control.setAttribute('aria-label', `Enable ${model.id}`);
    control.addEventListener('change', () => run(control, async () => {
      try {
        await api('/api/admin/models', { ...model, enabled: control.checked }, 'PUT');
      } catch (error) {
        control.checked = model.enabled;
        throw error;
      }
      await render();
    }));
    return [code(model.id), stack(model.provider, code(model.upstream)), model.profile, num(model.context),
      model.plans.length ? model.plans.map(planName).join(', ') : 'All', enabled, row(edit, remove)];
  });
  return stack(heading('Models', refresh(), add), !providers.length && note('Configure a provider on the server to add models.'),
    table(['Model ID', 'Upstream', 'Profile', 'Context', 'Plans', 'Access', 'Actions'], rows, 'No models configured.'));
}

const ui = { el, icon, row, split, stack, text, code, tag, heading, section, empty, link, input, select, field,
  toggle, table, note, notify, api, withReauth, run, button, tool, form, dismiss, modal, confirmAction, copy, secret, endpoint,
  refresh, render, metrics, num, date, id, dialog, keyForm, reportModel, voteControls, openEndpointDiscussion };
function playgroundPage() {
  const key = nextKey;
  nextKey = undefined;
  return playground(ui, site, key, pageController.signal);
}
function communityPage() {
  return communityChat(ui, site, pageController.signal);
}

const workspaceViews = [
  ['community', 'Community chat', 'message-circle', communityPage],
  ['fleet', 'Fleet', 'nav-layers', fleet], ['deploy', 'Local agent', 'nav-server', deployments],
  ['cloud', 'Cloud GPUs', 'nav-cloud', cloud],
  ['playground', 'Playground', 'pg-message-square', playgroundPage],
  ['keys', 'API keys', 'key', keyPage], ['usage', 'Usage', 'usage', usagePage],
];
const adminViews = [
  ['router', 'SGLang router', 'nav-network', gateway], ['models', 'Operator models', 'nav-cpu', modelPage],
  ['accounts', 'Accounts', 'nav-users', usersPage], ['moderation', 'Moderation', 'ban', moderationPage],
  ['identity', 'Sign-in', 'signin', identity], ['settings', 'Settings', 'nav-sliders-horizontal', policies],
  ['events', 'Events', 'nav-activity', eventPage],
];

async function workspace() {
  const current = location.hash.slice(1).split('?')[0];
  const adminPage = site.user.admin && route === '/admin' && adminViews.find(([key]) => key === current);
  const selected = adminPage || workspaceViews.find(([key]) => key === current) || workspaceViews[0];
  function item([key, label, symbol], prefix = '') {
    const a = navLink(label, prefix + '#' + key, key === selected[0] && current !== 'account');
    a.prepend(icon(symbol));
    return a;
  }
  const group = (title, items) => el('div', 'nav-group', el('strong', '', title), ...items.map(view => item(view)));
  const admin = el('details', 'admin-nav', el('summary', '', icon('nav-shield'), 'Administration', icon('nav-chevron-down')));
  if (site.user.admin) {
    admin.open = !!adminPage || !!tabs.querySelector('.admin-nav[open]');
    admin.append(...adminViews.map(view => item(view, '/admin')));
  }
  const resources = el('div', 'mobile-resources', link('Directory', '/'), link('API docs', '/docs'));
  tabs.replaceChildren(
    group('Community', workspaceViews.slice(0, 1)),
    group('Hosting', workspaceViews.slice(1, 4)),
    group('API', workspaceViews.slice(4)),
    ...(site.user.admin ? [admin] : []), resources);
  if (adminPage && site.mfaSetupRequired) {
    return stack(heading('Administrator MFA required'),
      note('Enroll authenticator MFA below to unlock Administration controls.'),
      await mfaSection(ui, site));
  }
  const banner = emergencyBanner();
  const content = await (current === 'account' ? accountPage() : selected[3](ui, site));
  return banner ? stack(banner, content) : content;
}

function view() {
  switch (route) {
    case '/setup': case '/login': case '/signup': return login(ui, site, route !== '/login');
    case '/': return directory();
    case '/terms': return termsPage();
    case '/privacy': return privacyPage();
    case '/app': return site.user ? workspace() : playgroundPage();
    case '/admin': return site.user.admin ? workspace() : stack(heading('Administrator access required'), link('Workspace', '/app'));
    default: return docs();
  }
}

async function render() {
  const turn = ++revision;
  pageController?.abort();
  pageController = new AbortController();
  const play = inWorkspace && location.hash.split('?')[0] === '#playground';
  if (!play) nextKey = undefined;
  main.setAttribute('aria-busy', 'true');
  try {
    const result = await api('/api/site');
    if (turn !== revision) return;
    site = result;
    if (site.mfaPending && !['/login', '/signup', '/setup'].includes(route)) return location.replace('/login?mfa=1');
    if (!site.user && inWorkspace && !(play && route === '/app')) return location.replace('/login');
    if (site.user && ['/login', '/signup'].includes(route)) return location.replace('/app');
    navigation();
    const page = await view();
    if (turn !== revision) return;
    main.replaceChildren(page);
    document.title = `${main.querySelector('h1')?.textContent || 'Yolo Auto Community'} | Yolo Auto Community`;
  } catch (error) {
    if (turn === revision) main.replaceChildren(note(error.message, 'error'), button('Retry', 'refresh', render));
  } finally {
    if (turn === revision) main.removeAttribute('aria-busy');
  }
}

document.querySelector('.skip').addEventListener('click', event => {
  event.preventDefault();
  main.focus();
});
window.addEventListener('hashchange', () => {
  if (dialog.open && !dialog.inert) dismiss();
  render();
  window.scrollTo(0, 0);
});
window.addEventListener('pagehide', () => {
  nextKey = undefined;
  pageController?.abort();
});
window.addEventListener('pageshow', event => {
  if (event.persisted) location.reload();
});
render();
