const endpointsPath = '/api/fleet/endpoints';
const workersPath = '/api/fleet/workers';
const profiles = { openai: 'OpenAI', qwen: 'Qwen', deepseek: 'DeepSeek' };
const filters = { term: '', visibility: '', status: '' };
const expanded = new Set();
const capacityHint = 'Capacity is the router scheduling cap. Your standalone worker independently enforces its own local YOLO_MAX_CONCURRENCY ceiling.';

export async function fleet(ui, site) {
  const { el, row, split, stack, text, code, tag, heading, icon, link, input, select, field, toggle, table,
    note, notify, api, button, tool, form, dialog, dismiss, modal, confirmAction, copy, refresh, render, keyForm, num, date, id } = ui;
  const [{ endpoints }, { workers }] = await Promise.all([api(endpointsPath), api(workersPath)]);
  const endpointPath = endpoint => `${endpointsPath}/${id(endpoint.id)}`;
  const workerPath = worker => `${workersPath}/${id(worker.id)}`;
  const setup = new URLSearchParams(location.hash.split('?')[1]).get('setup');
  const setupPath = endpoint => '#fleet?setup=' + id(endpoint.id);
  const tryModel = endpoint => link('Try', '#playground?model=' + id(endpoint.model), 'button', 'pg-message-square');
  const fields = (...controls) => el('div', 'fields', ...controls);
  const submit = label => button(label, 'check', null, 'primary');
  const capacityInput = value => Object.assign(input('number', '', value), { min: 1, max: 64 });

  function clearFilters() {
    filters.term = filters.visibility = filters.status = '';
  }

  async function save(path, data, message) {
    const source = dialog.open && dialog.firstElementChild;
    await api(path, data, 'PATCH');
    if (source && source === dialog.firstElementChild) dismiss();
    notify(message);
    await render();
  }

  function endpointForm(endpoint) {
    const upstream = input('text', 'Qwen/Qwen3-8B', endpoint?.upstream);
    const model = input('text', 'qwen3-8b', endpoint?.model);
    const revision = Object.assign(input('text', 'Optional 40-char HF commit SHA', endpoint?.revision ?? ''), {
      required: false, maxLength: 40, spellcheck: false,
    });
    model.maxLength = upstream.maxLength = 160;
    model.readOnly = upstream.readOnly = revision.readOnly = !!endpoint;
    let customized = false;
    model.oninput = () => { customized = !!model.value; };
    upstream.oninput = () => {
      if (!customized) model.value = upstream.value.trim().split('/').at(-1).toLowerCase();
    };
    const profile = select(Object.entries(profiles), endpoint?.profile);
    const context = Object.assign(input('number', '', endpoint?.context ?? 8192), { min: 128, max: 16777216 });
    const enabled = toggle('Enabled', endpoint?.enabled ?? true);

    const quotaName = Object.assign(input('text', 'Default', 'Default'), { maxLength: 60 });
    const visibility = select([['private', 'Private'], ['public', 'Public']], endpoint?.visibility ?? 'private');
    const dailyTokens = Object.assign(input('number', '', 100000), { min: 0, max: 1000000000000 });
    const rpm = Object.assign(input('number', '', 20), { min: 1, max: 1000000 });
    const conc = Object.assign(input('number', '', 2), { min: 1, max: 10000 });
    const audience = text();
    function describeAccess() {
      audience.textContent = visibility.value === 'private'
        ? 'Strictly private: only you and accounts you grant access to this quota profile. Site administrators cannot access private endpoints.'
        : 'Public quota profile: listed in the directory and open to signed-in accounts within these limits. You can add more private or public profiles anytime in Quotas & Access.';
    }
    visibility.onchange = describeAccess;
    describeAccess();

    const quotaBlock = !endpoint && el('div', 'stack',
      el('strong', '', 'Initial quota profile (you can add more profiles after creation)'),
      fields(field('Profile name', quotaName), field('Visibility', visibility)),
      audience,
      fields(field('Daily tokens / user', dailyTokens), field('Requests / min', rpm), field('Concurrent requests', conc)));

    const advanced = el('details', 'model-options', el('summary', '', 'Model format & context'),
      stack(fields(field('API format', profile), field('Max context tokens', context)),
        field('Pinned model revision (optional 40-char hex SHA)', revision), enabled));
    advanced.open = !!endpoint;
    context.oninvalid = () => { advanced.open = true; };
    const action = endpoint ? submit('Save changes') : button('Create endpoint', 'nav-arrow-right', null, 'primary continue');
    return form(async () => {
      if (endpoint) {
        return save(endpointPath(endpoint), {
          profile: profile.value, context: context.valueAsNumber, enabled: enabled.firstChild.checked,
        }, 'Endpoint saved.');
      }
      const payload = {
        model: model.value.trim(),
        upstream: upstream.value.trim(),
        profile: profile.value,
        context: context.valueAsNumber,
        visibility: visibility.value,
        enabled: enabled.firstChild.checked,
        quotaName: quotaName.value.trim() || 'Default',
        dailyTokens: dailyTokens.valueAsNumber,
        requestsPerMinute: rpm.valueAsNumber,
        concurrency: conc.valueAsNumber,
      };
      if (revision.value.trim()) payload.revision = revision.value.trim();
      const result = await api(endpointsPath, payload);
      clearFilters();
      location.hash = payload.enabled ? setupPath(result.endpoint) : '#fleet';
      if (!payload.enabled) await render();
    }, action,
    field('Model on your server', upstream),
    field('API model ID', model),
    !endpoint && text('Model IDs are permanent and permanently retired on deletion to prevent impersonation.'),
    quotaBlock,
    endpoint && text('Manage public/private visibility, additional quota profiles, and per-user grants in Quotas & Access.'),
    advanced);
  }

  function setupView(step, title, content, back) {
    const progress = el('ol', 'setup-progress', ...['Model', 'Worker', 'API key'].map((label, index) => {
      const number = el('span', '', index < step ? icon('check') : String(index + 1));
      const item = el('li', index < step ? 'complete' : '', number, label);
      if (index === step) item.setAttribute('aria-current', 'step');
      return item;
    }));
    progress.setAttribute('aria-label', 'Model setup');
    return el('div', 'model-setup', progress, heading(title), content,
      back && link('Back to fleet', '#fleet', 'back-link', 'nav-arrow-left'));
  }

  function connect(endpoint, group) {
    const ready = group.some(w => w.online && !w.draining);
    const label = split(code(endpoint.model), tag(endpoint.visibility === 'private' ? 'Private' : 'Public'));
    if (ready) {
      return setupView(2, 'Create an API key', stack(split(row(tag('Connected', 'ok'), text('Access limited to this model.')), tryModel(endpoint)),
        keyForm(null, endpoint)), true);
    }
    const actions = el('div', 'connect-actions');
    function choice(symbol, title, detail, href) {
      const node = href ? link(null, href) : button(null, null, () => pair(endpoint));
      node.className = 'connect-option';
      node.append(icon(symbol), el('span', '', el('strong', '', title), el('small', '', detail)), icon('next'));
      actions.append(node);
    }
    if (group.length) {
      const drained = group.every(w => w.draining);
      actions.append(split(text(drained ? 'All workers are draining.' : 'Waiting for a worker to connect.'),
        drained ? drainAll(endpoint, false) : button('Check connection', 'refresh', render, 'primary')));
    }
    choice('nav-server', group.length ? 'Pair another worker' : 'Pair an existing worker', 'Run standalone signed worker.mjs with your own local policy');
    const query = '?endpoint=' + id(endpoint.id);
    choice('nav-cpu', 'Hardened GPU recipe (Local agent)', 'Run from your machine with local SSH keys', '#deploy' + query);
    choice('nav-cloud', 'Rent a cloud GPU locally', 'DigitalOcean via local agent with hard spend caps', '#cloud' + query);
    return setupView(1, 'Connect a worker', stack(label, actions), true);
  }

  function access(endpoint) {
    return ui.manageQuotas(endpointPath(endpoint), endpoint.model, endpoint.context, true);
  }

  function terminal(label, value) {
    const block = el('pre', '', value);
    return el('div', 'terminal', split(label, copy(block, `Copy ${label}`)), block);
  }

  function pairing(endpoint, { worker, token }) {
    const release = site.release;
    const sha = release?.artifacts?.worker?.sha256 || '';
    const ver = release?.version || '1.0.0';
    const origin = location.origin.replaceAll("'", "'\\''");
    const safeModel = endpoint.upstream.replaceAll("'", "'\\''");
    const maxConc = Object.assign(input('number', '', worker.capacity), { min: 1, max: 64 });
    const maxRpm = Object.assign(input('number', '', 120), { min: 1, max: 100000 });
    const maxBytes = Object.assign(input('number', '', 4), { min: 1, max: 20 });
    const maxTokens = Object.assign(input('number', 'Optional token cap', ''), { required: false, min: 1, max: 1000000 });
    const allowTools = toggle('Allow tool definitions', true);
    const allowImages = toggle('Allow inline images', true);
    const cmdBlock = el('pre', '');
    function updateCmd() {
      const envParts = [
        `YOLO_SITE='${origin}'`,
        'YOLO_UPSTREAM=http://127.0.0.1:8000/v1',
        `YOLO_MODEL='${safeModel}'`,
        `YOLO_MAX_CONCURRENCY=${maxConc.value || worker.capacity}`,
        `YOLO_MAX_RPM=${maxRpm.value || 120}`,
        `YOLO_MAX_REQUEST_BYTES=${(Number(maxBytes.value) || 4) * 1024 * 1024}`,
        `YOLO_ALLOW_TOOLS=${allowTools.firstChild.checked}`,
        `YOLO_ALLOW_IMAGES=${allowImages.firstChild.checked}`,
      ];
      if (maxTokens.value) envParts.push(`YOLO_MAX_TOKENS=${maxTokens.value}`);
      cmdBlock.textContent = `(IFS= read -rsp 'Worker token: ' YOLO_WORKER_TOKEN && echo && export YOLO_WORKER_TOKEN && ${envParts.join(' ')} node worker.mjs)`;
    }
    for (const ctrl of [maxConc, maxRpm, maxBytes, maxTokens, allowTools.firstChild, allowImages.firstChild]) {
      ctrl.addEventListener('input', updateCmd);
      ctrl.addEventListener('change', updateCmd);
    }
    updateCmd();
    const verifyCmd = sha
      ? `curl -fsS '${origin}/worker.mjs' -o worker.mjs && printf '%s  worker.mjs\\n' '${sha}' | sha256sum -c -`
      : `curl -fsS '${origin}/worker.mjs' -o worker.mjs`;
    modal('Connect worker', stack(
      row(el('strong', '', worker.name), code(endpoint.model), tag(`connector v${ver}`),
        release?.signed ? tag(release.signatureValid ? 'Signed release' : 'Invalid signature', release.signatureValid ? 'ok' : 'bad') : tag('Verify SHA-256')),
      note('This token is shown only once. Save it securely before closing. Same-origin SHA-256 checks detect transfer corruption only; for supply-chain protection, download worker.mjs from the signed Git release tag and verify connector-manifest.json against the pinned offline Ed25519 public key.'),
      terminal('worker token', token),
      text('1. Download and verify ', code(`worker.mjs (v${ver})`), ' on the GPU host (Node.js 24+):'),
      terminal('download and checksum verify', verifyCmd),
      el('details', '', el('summary', '', 'Worker local resource policy (enforced on your GPU)'),
        stack(
          fields(field('Local max concurrency', maxConc), field('Local max RPM', maxRpm)),
          fields(field('Max request size (MiB)', maxBytes), field('Max output tokens (optional)', maxTokens)),
          row(allowTools, allowImages),
        )),
      text('2. Serve ', code(endpoint.upstream), ' locally. Run this in Bash next to worker.mjs, then paste the token at the hidden prompt:'),
      el('div', 'terminal', split('start command', copy(cmdBlock, 'Copy start command')), cmdBlock),
      text('Your worker verifies local ', code('/v1/models'), ' and independently enforces its own limits regardless of central router settings. Set ', code('YOLO_UPSTREAM_KEY'), ' for an authenticated upstream.'),
      worker.draining && note('This worker is draining. Resume it when it is ready for traffic.'),
      button('Done', 'check', dismiss, 'primary'),
    ), 'fleet-pair');
    const locationAtPairing = location.href;
    dialog.addEventListener('close', () => {
      if (location.href === locationAtPairing) render();
    }, { once: true });
  }

  function pair(endpoint) {
    const name = Object.assign(input('text', '', 'gpu-' + (workers.filter(w => w.endpointId === endpoint.id).length + 1)), { maxLength: 80 });
    const capacity = capacityInput(1);
    modal('Pair worker', form(async () => {
      const result = await api(workersPath, { endpointId: endpoint.id, name: name.value.trim(), capacity: capacity.valueAsNumber });
      pairing(endpoint, result);
    }, submit('Issue worker token'), code(endpoint.model),
    text('Use an existing GPU server running ', code(endpoint.upstream), ' with an OpenAI-compatible API and Node.js 24 or newer.'),
    field('Worker name', name), field('Capacity (1 to 64)', capacity), text(capacityHint)));
  }

  function rotate(endpoint, worker) {
    modal('Rotate worker token?', stack(code(endpoint.model),
      text(`The current token for ${worker.name} will stop working immediately. This disconnects the worker and interrupts any active requests.`),
      row(button('Rotate token', 'key', async () => {
        const result = await api(`${workerPath(worker)}/rotate`, {});
        pairing(endpoint, result);
      }, 'danger'), button('Cancel', null, dismiss))));
  }

  function changeCapacity(worker) {
    const capacity = capacityInput(worker.capacity);
    modal('Edit capacity', form(() => save(workerPath(worker), { capacity: capacity.valueAsNumber }, 'Capacity saved.'),
      submit('Save capacity'), stack(worker.name, code(worker.id)), field('Capacity (1 to 64)', capacity), text(capacityHint)));
  }

  function drainButton(worker) {
    return button(worker.draining ? 'Resume' : 'Drain', null, () => save(workerPath(worker),
      { draining: !worker.draining }, worker.draining ? 'Worker resumed.' : 'Worker draining. Active requests can finish.'));
  }

  function drainAll(endpoint, draining) {
    const label = draining ? 'Drain all' : 'Resume all';
    return button(label, null, () => modal(`${label} workers?`, stack(code(endpoint.model),
      text(draining ? 'All workers will stop accepting new requests. Active requests can finish.'
        : 'All workers, including individually drained workers, will accept requests again when connected and enabled.'),
      row(button(label, 'check', () => save(`${endpointPath(endpoint)}/drain`, { draining },
        draining ? 'Workers draining.' : 'Workers resumed.'), 'primary'), button('Cancel', null, dismiss)))));
  }

  function revoke(endpoint, worker) {
    if (!worker.draining || worker.active) {
      modal('Drain before revoking', stack(text(`Revoke ${worker.name} once it is draining and has no active requests.`),
        worker.draining ? button('Refresh status', 'refresh', () => { dismiss(); return render(); }) : drainButton(worker)));
      return;
    }
    confirmAction('Revoke worker?', `Disconnect ${worker.name} from ${endpoint.model} and permanently revoke its token?`,
      'Revoke worker', 'trash', () => api(workerPath(worker), undefined, 'DELETE'));
  }

  function workerTable(endpoint, group) {
    return table(['Worker', 'Connection', 'Active / capacity', 'Actions'], group.map(worker => {
      const lp = worker.localPolicy;
      const policyNote = lp ? `Local cap: ${lp.maxConcurrency}, ${Math.round(lp.maxRequestBytes / 1048576)} MiB, tools ${lp.allowTools ? 'on' : 'off'}, images ${lp.allowImages ? 'on' : 'off'}` : null;
      return [
        stack(el('strong', '', worker.name), text(`Added ${date(worker.createdAt)} UTC`), policyNote && text(policyNote)),
        row(worker.online ? tag('Connected', 'ok') : tag('Offline'),
          worker.online && worker.verifiedModel && tag('Name matched (self-reported)', 'ok'),
          worker.draining && tag('Draining', 'fleet-drain')),
        row(`${num(worker.active)} / ${num(lp ? Math.min(worker.capacity, lp.maxConcurrency) : worker.capacity)}`,
          tool(`Edit capacity for ${worker.name}`, 'edit', () => changeCapacity(worker))),
        row(drainButton(worker), tool(`Rotate token for ${worker.name}`, 'key', () => rotate(endpoint, worker)),
          tool(`Revoke ${worker.name}`, 'trash', () => revoke(endpoint, worker), 'bad')),
      ];
    }), 'No workers paired.', 'fleet-workers');
  }

  function showEndpoint(node, endpoint, group) {
    const remove = tool(`Delete ${endpoint.model}`, 'trash', () => {
      if (group.length) {
        modal('Revoke workers first', stack(code(endpoint.model), text('Drain the workers, wait for active requests to finish, then revoke every worker before deleting this endpoint.'),
          group.some(w => !w.draining) && drainAll(endpoint, true), button('Close', null, dismiss)));
        return;
      }
      confirmAction('Delete endpoint?', `Permanently remove ${endpoint.model} and its access grants? This model ID will be permanently retired and cannot be reclaimed.`,
        'Delete endpoint', 'trash', () => api(endpointPath(endpoint), undefined, 'DELETE'));
    }, 'bad');
    const online = group.filter(w => w.online && !w.draining).length;
    const draining = group.length && group.every(w => w.draining);
    const status = endpoint.suspended ? 'Suspended' : !endpoint.enabled ? 'Disabled' : online ? 'Online' : !group.length ? 'No workers' : draining ? 'Draining' : 'Offline';
    const name = el('span', '', endpoint.model);
    const open = button(name, 'nav-chevron-down', () => {
      panel.hidden = !panel.hidden;
      if (panel.hidden) expanded.delete(endpoint.id);
      else expanded.add(endpoint.id);
      open.setAttribute('aria-expanded', String(!panel.hidden));
    }, 'endpoint-toggle');
    const panel = el('div', 'endpoint-panel');
    panel.hidden = !expanded.has(endpoint.id);
    open.setAttribute('aria-expanded', String(!panel.hidden));
    const settings = tool(`Edit ${endpoint.model}`, 'edit', () => modal('Edit endpoint', endpointForm(endpoint)));
    const next = endpoint.enabled && !endpoint.suspended && (!online ? link(draining ? 'Manage' : 'Connect', setupPath(endpoint), 'button', 'next')
      : link('API key', setupPath(endpoint), 'button', 'key'));
    const quotaCount = (endpoint.quotas || []).length;
    const quotaLabel = quotaCount === 1 ? '1 quota profile' : `${quotaCount} quota profiles`;
    node.append(split(row(open, tag(status, status === 'Online' ? 'ok' : status === 'Suspended' ? 'bad' : draining ? 'fleet-drain' : ''),
      tag(endpoint.visibility === 'public' ? 'Public' : 'Private', 'fleet-visibility'),
      quotaCount > 0 && tag(quotaLabel)),
    row(group.length > 0 && text(online + ' / ' + group.length + ' ready'), endpoint.enabled && !endpoint.suspended && online > 0 && tryModel(endpoint), next, settings)), panel);
    if (endpoint.suspended) panel.append(note('Suspended by site moderation: ' + (endpoint.suspendedReason || 'Policy violation.'), 'error'));
    const quotaSummary = (endpoint.quotas || []).map(q => `${q.name} (${q.visibility}: ${num(q.dailyTokens)}/day)`).join(' · ');
    const meta = el('div', 'endpoint-meta', code(endpoint.upstream),
      endpoint.revision && code('rev:' + endpoint.revision.slice(0, 12)),
      text(profiles[endpoint.profile] + ' / ' + num(endpoint.context) + ' tokens'),
      quotaSummary && text(quotaSummary));
    panel.append(split(meta, row(copy(name, 'Copy model ID'), button('Quotas & Access', 'nav-users', () => access(endpoint)), remove)));
    if (group.length) panel.append(workerTable(endpoint, group));
    panel.append(row(button('Pair worker', 'plus', () => pair(endpoint)),
      group.length > 1 && group.some(w => !w.draining) && drainAll(endpoint, true),
      group.length > 1 && group.some(w => w.draining) && drainAll(endpoint, false)));
  }

  if (!endpoints.length || setup === 'new') {
    clearFilters();
    return setupView(0, endpoints.length ? 'Add a model' : 'Host your first model', endpointForm(), endpoints.length > 0);
  }
  const byEndpoint = new Map();
  let connected = 0;
  let active = 0;
  for (const worker of workers) {
    if (worker.online) connected++;
    active += worker.active;
    const group = byEndpoint.get(worker.endpointId);
    if (group) group.push(worker);
    else byEndpoint.set(worker.endpointId, [worker]);
  }
  const target = setup && endpoints.find(e => e.id === setup && e.enabled && !e.suspended);
  if (target) return connect(target, byEndpoint.get(target.id) ?? []);
  const title = heading('Fleet', refresh(), link('Add model', '#fleet?setup=new', 'button primary add-model', 'plus'));
  const summary = text(`${num(endpoints.length)} ${endpoints.length === 1 ? 'model' : 'models'}, ${connected} of ${workers.length} ${workers.length === 1 ? 'worker' : 'workers'} connected, ${active} active ${active === 1 ? 'request' : 'requests'}`);
  const groups = endpoints.map(endpoint => {
    const group = byEndpoint.get(endpoint.id) ?? [];
    const terms = [endpoint.model, endpoint.upstream, endpoint.id];
    for (const worker of group) terms.push(worker.name, worker.id);
    return { endpoint, group, node: el('section', 'fleet-unit'), search: terms.join('\n').toLowerCase() };
  });
  const term = input('search', 'Search your models or workers', filters.term);
  term.setAttribute('aria-label', term.placeholder);
  term.required = false;
  const visibility = select([['', 'All visibility'], ['private', 'Private'], ['public', 'Public']], filters.visibility);
  visibility.setAttribute('aria-label', 'Visibility');
  const status = select([['', 'All states'], ['online', 'Connected'], ['offline', 'Offline'], ['draining', 'Draining'],
    ['empty', 'No workers'], ['disabled', 'Disabled']], filters.status);
  status.setAttribute('aria-label', 'Endpoint or worker state');
  const reset = tool('Clear filters', 'x', () => {
    term.value = visibility.value = status.value = '';
    filter();
    term.focus();
  });
  const toolbar = el('div', 'fleet-filters', term, visibility, status, reset);
  const filterMenu = el('details', 'fleet-filter-menu', el('summary', '', icon('nav-sliders-horizontal'), 'Filters'), toolbar);
  filterMenu.open = !!(filters.term || filters.visibility || filters.status);
  const none = el('p', 'empty', 'No endpoints match these filters.');
  none.setAttribute('role', 'status');
  const list = el('div', 'fleet-list', ...groups.map(entry => entry.node), none);
  function matchesStatus(endpoint, group) {
    switch (filters.status) {
      case 'empty': return !group.length;
      case 'disabled': return !endpoint.enabled || endpoint.suspended;
      case 'online': return group.some(w => w.online);
      case 'offline': return group.some(w => !w.online);
      case 'draining': return group.some(w => w.draining);
      default: return true;
    }
  }
  function filter() {
    filters.term = term.value;
    filters.visibility = visibility.value;
    filters.status = status.value;
    const query = filters.term.trim().toLowerCase();
    reset.hidden = !query && !filters.visibility && !filters.status;
    let matched = false;
    for (const { endpoint, group, search, node } of groups) {
      const show = (!query || search.includes(query))
        && (!filters.visibility || endpoint.visibility === filters.visibility) && matchesStatus(endpoint, group);
      if (show && !node.hasChildNodes()) showEndpoint(node, endpoint, group);
      node.hidden = !show;
      if (show) matched = true;
    }
    none.hidden = matched;
  }
  toolbar.addEventListener('input', filter);
  filter();
  return stack(title, summary, filterMenu, list);
}
