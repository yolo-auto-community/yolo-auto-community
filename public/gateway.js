const base = '/api/admin/gateway';
const policyNames = { cache_aware: 'Cache aware', round_robin: 'Round robin', random: 'Random', power_of_two: 'Power of two' };
const labels = { concurrency: 'Concurrent requests', queueSize: 'Queue capacity', queueTimeout: 'Queue timeout (seconds)',
  requestTimeout: 'Request timeout (seconds)', balanceThreshold: 'Cache imbalance threshold' };

export async function gateway(ui) {
  const { el, heading, stack, row, split, tag, text, code, field, input, select, section, button, tool, form,
    modal, dismiss, table, note, notify, render, api, confirmAction, num } = ui;
  const data = await api(base);
  const { mode, settings, workers, revision, busy, error } = data;
  const managed = mode === 'managed';
  const load = workers.reduce((n, worker) => n + (worker.actual?.load || 0), 0);
  const ready = workers.filter(worker => worker.actual?.healthy).length;
  const blocked = busy || !!error;

  async function change(path, body, message) {
    const call = () => api(`${base}/${path}`, { revision, ...body });
    const result = path === 'apply' ? await ui.withReauth(call) : await call();
    if (result.warning) {
      modal('Routing not confirmed', stack(note(result.warning, 'error'), button('Refresh status', 'refresh', async () => {
        dismiss();
        await render();
      }, 'primary')));
      return;
    }
    dismiss();
    notify(message);
    await render();
  }

  function settingsForm() {
    const connection = select([['managed', 'Managed on this VM'], ['external', 'Existing loopback gateway']], mode);
    connection.disabled = !!mode;
    const policy = select(data.policies.map(name => [name, policyNames[name]]), settings.policy);
    const controls = Object.entries(data.limits).map(([key, [min, max]]) => [key,
      Object.assign(input('number', '', settings[key]), { min, max, step: 1 })]);
    const options = el('div', 'fields', field('Routing policy', policy),
      ...controls.map(([key, control]) => field(labels[key], control)));
    const admin = input('password');
    const inference = input('password');
    const warning = note('');
    const hint = text('');
    const confirm = input('text', 'APPLY');
    confirm.autocomplete = 'off';
    confirm.pattern = 'APPLY';
    const submit = button('Apply gateway', 'check', null, 'primary');
    function update() {
      const local = connection.value === 'managed';
      options.hidden = !local;
      for (const key of [admin, inference]) {
        Object.assign(key, { minLength: 16, maxLength: 512, autocomplete: 'new-password', required: !local && !mode,
          placeholder: mode ? 'Keep current key' : local ? 'Generate securely' : 'Existing key' });
      }
      warning.textContent = local ? (mode
        ? `Changing settings or keys restarts SGLang and may interrupt ${num(load)} active requests. Unsaved registrations will be lost.`
        : 'Requires yolo-auto-community-gateway.service on this VM. Applying replaces the local inference provider.')
        : 'Only connect a trusted gateway at 127.0.0.1:30000. Its operator controls routing policy and restarts.';
      hint.textContent = 'Management and inference keys must differ. Trusted workers can receive the inference key.';
    }
    connection.addEventListener('change', update);
    update();
    return form(async () => {
      const local = connection.value === 'managed';
      const body = { mode: connection.value, confirm: confirm.value, admin: admin.value || undefined,
        inference: inference.value || undefined, settings: local ? { policy: policy.value,
          ...Object.fromEntries(controls.map(([key, control]) => [key, control.valueAsNumber])) } : undefined };
      submit.textContent = 'Applying gateway...';
      try {
        await change('apply', body, 'Gateway connected');
      } finally {
        admin.value = inference.value = confirm.value = '';
        submit.textContent = 'Apply gateway';
      }
    }, submit, field('Connection', connection), options,
    el('div', 'fields', field('Management key', admin), field('Inference key', inference)), hint, warning,
    field('Type APPLY to confirm', confirm));
  }

  function edit(worker) {
    const adopting = worker?.state === 'Unmanaged';
    const url = input('url', 'http://127.0.0.1:8000', worker?.url);
    url.readOnly = !!worker;
    const model = input('text', 'Exact upstream model ID', worker?.model);
    model.readOnly = !!worker && !worker.drained;
    const weight = Object.assign(input('number', '', worker?.weight ?? 1), { min: 0.001, max: 10000, step: 'any' });
    const title = adopting ? 'Adopt worker' : worker ? 'Edit worker' : 'Register worker';
    modal(title, form(() => change('workers', { action: 'save', url: url.value.trim(), model: model.value.trim(),
      weight: weight.valueAsNumber }, worker?.drained ? 'Saved while drained' : 'Worker registered'),
    button(title, 'check', null, 'primary'), field('HTTPS or loopback origin', url), field('Model', model),
    field('Relative capacity', weight), text('Capacity weights affect cache-aware load balancing.'),
    note('Trusted workers only. This server can receive prompts and the inference key. Periodic health checks are off.')));
  }

  function workerActions(worker) {
    const { url, drained, state, actual } = worker;
    const adopt = state === 'Unmanaged';
    const drain = !drained || !!actual;
    const label = drain ? 'Drain' : 'Resume';
    const controls = row(adopt ? button('Adopt', 'plus', () => edit(worker))
      : tool(`Edit ${url}`, 'edit', () => edit(worker)),
    !adopt && button(label, null, () => modal(`${label} worker?`, stack(text(url),
      text(drain ? 'Stops new routing. Verify in-flight work on the worker before shutting it down.'
        : 'Restores routing to this trusted worker.'),
      button(label, drain ? 'ban' : 'check', () => change('workers', { action: drain ? 'drain' : 'resume', url },
        drain ? 'Removed from routing' : 'Worker resumed'), drain ? 'danger' : 'primary')))),
    drained && !actual && tool(`Remove ${url}`, 'trash', () => confirmAction('Remove worker?',
      `Forget ${url}. This does not shut down the server.`, 'Remove', 'trash',
      () => api(base + '/workers', { revision, action: 'remove', url })), 'bad'));
    for (const control of controls.children) control.disabled = blocked;
    return controls;
  }

  const refresh = button('Refresh', 'refresh', render);
  if (!mode) return stack(heading('SGLang gateway', refresh),
    el('div', 'columns', section('Connect gateway', settingsForm()), section('Management',
      row(tag('Not connected'), code(data.origin)), text('Provider: local'),
      text('Metrics: 127.0.0.1:29000'), text('Periodic worker health checks: off'))));

  const add = button('Register worker', 'plus', () => edit(), 'primary');
  const sync = button('Sync workers', 'refresh', () => change('sync', {}, 'Saved workers synchronized'));
  const configure = button(managed ? 'Gateway settings' : 'Update keys', 'edit', () => modal('Gateway settings', settingsForm(), 'wide'));
  const disconnect = button('Disconnect', 'ban', () => confirmAction('Disconnect gateway?',
    `${managed ? 'Stop the managed gateway and ' : ''}Restore the original local provider and forget the saved credentials.`,
    'Disconnect', 'ban', () => ui.withReauth(() => api(base + '/disconnect', { revision, confirm: 'DISCONNECT' }))), 'bad');
  add.disabled = blocked;
  sync.disabled = busy;
  configure.disabled = busy;
  disconnect.disabled = busy || workers.some(worker => worker.state !== 'Unmanaged');
  const details = el('dl', '', ...[ ['Connection', managed ? 'Managed on this VM' : 'External'],
    ['Management', code(data.origin)], ['Provider', code('local')], ['Keys', 'Stored securely'],
    ...(managed ? [['Metrics', code('127.0.0.1:29000')], ['Routing policy', policyNames[settings.policy]],
      ...Object.entries(labels).map(([key, title]) => [title, num(settings[key])])] : [])
  ].map(([title, value]) => split(el('dt', '', title), el('dd', '', value))));
  return stack(heading('SGLang gateway', refresh, configure),
    busy && note('A gateway operation is running. Refresh for the latest status.'),
    error && note(error, 'error'),
    split(row(tag(error ? 'Unavailable' : 'Connected', error ? 'bad' : 'ok'),
      !error && text(`${ready} routable`, ' / ', `${num(load)} active requests`)), row(sync, add)),
    section('Trusted workers', table(['Model / origin', 'State', 'Capacity', 'Load', 'Actions'], workers.map(worker => {
      const { model, url, state, weight, actual } = worker;
      return [stack(model, code(url), actual && code(actual.id), actual && actual.model !== model && text('Live: ' + actual.model)),
        stack(tag(state, state === 'Routable' ? 'ok' : state === 'Drained' ? '' : 'bad'),
          actual && !actual.probesOff && text('Health probes enabled'), actual && !actual.healthy && text('Not routable')),
        stack(String(weight), actual && actual.weight !== weight && text('Live: ' + actual.weight)),
        actual ? num(actual.load) : '-', workerActions(worker)];
    }), 'No registered workers.'), text('Routing status comes from SGLang. Saved workers use no periodic health probes.')),
    section('Configuration', details, row(disconnect, disconnect.disabled && text('Drain and remove saved workers before disconnecting.'))));
}
