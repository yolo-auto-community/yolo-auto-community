const deployBase = '/api/fleet/deploy';
const agentsBase = '/api/fleet/agents';

export async function deployments(ui) {
  const { el, row, split, stack, text, code, tag, heading, section, link, input, select, field, toggle,
    table, note, notify, api, button, tool, form, dismiss, modal, confirmAction, copy, refresh, render, date, id } = ui;
  const [info, { endpoints }, { agents }] = await Promise.all([
    api(deployBase), api('/api/fleet/endpoints'), api(agentsBase),
  ]);
  const query = new URLSearchParams(location.hash.split('?')[1]);
  const selected = endpoints.find(e => e.id === query.get('endpoint'));
  const agentSha = info.release?.artifacts?.agent?.sha256 || '';
  const origin = location.origin.replaceAll("'", "'\\''");

  function terminal(label, value) {
    const block = el('pre', '', value);
    return el('div', 'terminal', split(label, copy(block, `Copy ${label}`)), block);
  }

  function showAgentPairing(agent, token) {
    const verifyCmd = agentSha
      ? `curl -fsS '${origin}/agent.mjs' -o agent.mjs && printf '%s  agent.mjs\\n' '${agentSha}' | sha256sum -c -`
      : `curl -fsS '${origin}/agent.mjs' -o agent.mjs`;
    const policyJson = JSON.stringify({
      allowRemoteDeploy: false,
      allowRemoteUndeploy: false,
      allowCloudStatus: true,
      allowCloudProvision: false,
      maxHourlyUsd: 5,
      maxTotalUsd: 50,
      maxHours: 8,
      allowedHosts: [],
    }, null, 2);
    const startCmd = `(IFS= read -rsp 'Agent token: ' YOLO_AGENT_TOKEN && echo && export YOLO_AGENT_TOKEN && YOLO_SITE='${origin}' node agent.mjs connect --policy policy.json)`;
    modal('Connect local management agent', stack(
      row(el('strong', '', agent.name), tag(`agent v${info.release?.version || '1.1.0'}`)),
      note('This agent token is shown once. Your SSH private keys and DigitalOcean API tokens stay strictly on your machine. Same-origin SHA-256 checks detect transfer corruption only; for supply-chain protection, verify agent.mjs against the pinned offline Ed25519 release key.'),
      terminal('agent token', token),
      text('1. Download and verify ', code('agent.mjs'), ' on your own machine (Node.js 24+):'),
      terminal('download and verify', verifyCmd),
      text('2. Save your local deny-by-default ', code('policy.json'), ':'),
      terminal('policy.json', policyJson),
      text('3. Connect outbound to the site:'),
      terminal('start agent', startCmd),
      button('Done', 'check', async () => { dismiss(); await render(); }, 'primary'),
    ), 'fleet-pair');
  }

  function createAgent() {
    const name = Object.assign(input('text', 'My workstation'), { maxLength: 80 });
    modal('Pair local management agent', form(async () => {
      const result = await api(agentsBase, { name: name.value.trim() });
      showAgentPairing(result.agent, result.token);
    }, button('Issue agent token', 'key', null, 'primary'),
    text('A local agent connects outbound from your machine and enforces your local policy. The central site never receives your SSH keys or cloud credentials.'),
    field('Agent name', name)));
  }

  function recipeGenerator() {
    if (!endpoints.length) {
      return stack(text('Create an endpoint with a public Hugging Face upstream first.'),
        link('Create a model endpoint', '#fleet?setup=new', 'button primary', 'next'));
    }
    const model = select(endpoints.map(e => [e.id, `${e.model} (${e.upstream})`]), selected?.id);
    const revision = Object.assign(input('text', '40-character lowercase hex Hugging Face commit SHA', selected?.revision ?? ''), {
      maxLength: 40, spellcheck: false, pattern: '[0-9a-f]{40}',
    });
    const gpu = Object.assign(input('number', '', 0), { min: 0, max: 15 });
    const tp = select([1, 2, 4, 8].map(n => [n, n]), 1);
    const memory = Object.assign(input('number', '', 85), { min: 10, max: 95 });
    const memoryGb = Object.assign(input('number', '', 64), { min: 4, max: 2048 });
    const capacity = Object.assign(input('number', '', 4), { min: 1, max: 64 });
    const allowTools = toggle('Allow tool definitions on worker', true);
    const allowImages = toggle('Allow inline images on worker', true);
    const output = stack();
    model.onchange = () => {
      const ep = endpoints.find(e => e.id === model.value);
      if (ep?.revision) revision.value = ep.revision;
    };

    return stack(
      form(async () => {
        const res = await api(`${deployBase}/recipe`, {
          endpointId: model.value,
          revision: revision.value.trim(),
          gpu: gpu.valueAsNumber,
          tp: Number(tp.value),
          memory: memory.valueAsNumber,
          memoryGb: memoryGb.valueAsNumber,
          capacity: capacity.valueAsNumber,
          allowTools: allowTools.firstChild.checked,
          allowImages: allowImages.firstChild.checked,
        });
        const ep = endpoints.find(e => e.id === model.value);
        const localCmd = [
          `YOLO_WORKER_TOKEN='<token-from-fleet>' node agent.mjs deploy \\`,
          `  --id '${res.deploymentId}' --upstream '${res.upstream}' --revision '${res.revision}' \\`,
          `  --site '${origin}' --gpu ${gpu.valueAsNumber} --tp ${Number(tp.value)} \\`,
          `  --memory ${memory.valueAsNumber} --memory-gb ${memoryGb.valueAsNumber} \\`,
          `  --capacity ${capacity.valueAsNumber} --context ${ep?.context ?? 8192} \\`,
          `  --allow-tools ${allowTools.firstChild.checked} --allow-images ${allowImages.firstChild.checked} \\`,
          `  --host <GPU_PUBLIC_IPV4> --user ubuntu --host-key '<ssh-ed25519 ...>' --ssh-key ~/.ssh/id_ed25519`,
        ].join('\n');
        const localUndeployCmd = `node agent.mjs undeploy --id '${res.deploymentId}' --host <GPU_PUBLIC_IPV4> --user ubuntu --host-key '<ssh-ed25519 ...>' --ssh-key ~/.ssh/id_ed25519`;
        output.replaceChildren(
          note(`Hardened offline-inference parameters prepared for ${res.model} (${res.upstream} @ ${res.revision.slice(0, 12)}). Run agent.mjs deploy locally: agent.mjs builds the hardened container recipe locally from your verified worker.mjs (never executing website-served bash scripts over SSH).`),
          terminal('deploy locally via agent.mjs (SSH key and recipe stay local)', localCmd),
          terminal('undeploy locally via agent.mjs', localUndeployCmd),
          el('details', '', el('summary', '', `Read-only audit preview of generated deploy recipe (${res.deploymentId})`), terminal(`deploy-${res.deploymentId}.sh (read-only preview)`, res.deployScript)),
          el('details', '', el('summary', '', `Read-only audit preview of undeploy recipe (${res.deploymentId})`), terminal('undeploy script (read-only preview)', res.undeployScript)),
        );
      }, button('Generate hardened recipe', 'check', null, 'primary'),
      field('Endpoint', model),
      field('Pinned Hugging Face commit SHA (required)', revision),
      el('div', 'fields', field('First GPU (0-15)', gpu), field('GPUs (tensor parallel)', tp),
        field('Static VRAM (%)', memory), field('Container RAM limit (GiB)', memoryGb),
        field('Max concurrent requests', capacity)),
      row(allowTools, allowImages)),
      output,
    );
  }

  const agentRows = agents.map(a => {
    const p = a.policy;
    const summary = p
      ? `deploy=${p.allowRemoteDeploy ? 'on' : 'off'}, cloud=${p.allowCloudProvision ? 'on' : 'off'}, cap=$${p.maxHourlyUsd}/hr / $${p.maxTotalUsd} / ${p.maxHours}h`
      : 'Connect agent to view local policy';
    return [
      stack(el('strong', '', a.name), text(`Created ${date(a.createdAt)} UTC`), text(summary)),
      a.online ? tag(`Online (v${a.version})`, 'ok') : tag('Offline'),
      row(
        a.online && button('Status', 'refresh', async () => {
          const res = await api(`${agentsBase}/${id(a.id)}/action`, { action: 'status', params: {} });
          modal(`${a.name} status`, terminal('agent status', JSON.stringify(res.result, null, 2)));
        }),
        tool(`Rotate token for ${a.name}`, 'key', () => confirmAction('Rotate agent token?',
          `Disconnect ${a.name} and issue a replacement token?`, 'Rotate token', 'key', async () => {
            const res = await api(`${agentsBase}/${id(a.id)}/rotate`, {});
            showAgentPairing(res.agent, res.token);
          })),
        tool(`Revoke ${a.name}`, 'trash', () => confirmAction('Revoke local agent?',
          `Permanently disconnect ${a.name} and revoke its token?`, 'Revoke agent', 'trash',
          () => api(`${agentsBase}/${id(a.id)}`, undefined, 'DELETE')), 'bad'),
      ),
    ];
  });

  return stack(
    heading('Local agent & GPU deploy', refresh(), button('Pair local agent', 'plus', createAgent, 'primary')),
    selected && split(code(selected.model), link('Back to setup', '#fleet?setup=' + id(selected.id), 'back-link', 'nav-arrow-left')),
    note('Zero centralized credential custody: this website never stores your SSH private keys or DigitalOcean API tokens. Run agent.mjs locally on your own computer so your credentials never leave your machine.'),
    section('Paired local agents', table(['Agent & local policy', 'Status', 'Actions'], agentRows, 'No local management agents paired yet.')),
    section('Hardened SGLang deployment recipe',
      text('Pinned images: ', code(info.image), ' and ', code(info.nodeImage), '.'),
      recipeGenerator()),
    link('Rent a cloud GPU locally (DigitalOcean)', '#cloud' + (selected ? '?endpoint=' + id(selected.id) : ''), '', 'next'),
  );
}
