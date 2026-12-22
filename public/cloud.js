const base = '/api/fleet/cloud';

export async function cloud(ui) {
  const { api, el, row, split, stack, text, code, heading, section, link, input, field, note, copy, id } = ui;
  const info = await api(base);
  const endpoint = new URLSearchParams(location.hash.split('?')[1]).get('endpoint');
  const limits = info.recommendedSafeguards || { maxHourlyUsd: 5, maxTotalUsd: 50, maxHours: 8 };
  const agentSha = info.release?.artifacts?.agent?.sha256 || '';
  const origin = location.origin.replaceAll("'", "'\\''");

  const name = Object.assign(input('text', 'inference-01', 'inference-01'), { maxLength: 63 });
  const size = input('text', 'gpu-h100x1-80gb', 'gpu-h100x1-80gb');
  const region = input('text', 'nyc2', 'nyc2');
  const image = input('text', 'gpu-h100x1-base', 'gpu-h100x1-base');
  const sshPub = input('text', '~/.ssh/id_ed25519.pub', '~/.ssh/id_ed25519.pub');
  const maxHourly = Object.assign(input('number', '', limits.maxHourlyUsd), { min: 0.1, max: 500, step: 0.5 });
  const maxTotal = Object.assign(input('number', '', limits.maxTotalUsd), { min: 1, max: 10000, step: 1 });
  const maxHours = Object.assign(input('number', '', limits.maxHours), { min: 1, max: 168 });

  const catalogPre = el('pre', '', 'DIGITALOCEAN_TOKEN="<your-local-token>" node agent.mjs cloud catalog');
  const provisionPre = el('pre', '');
  const managePre = el('pre', '');

  function update() {
    const n = (name.value.trim() || 'inference-01').replaceAll("'", "'\\''");
    const s = (size.value.trim() || 'gpu-h100x1-80gb').replaceAll("'", "'\\''");
    const r = (region.value.trim() || 'nyc2').replaceAll("'", "'\\''");
    const img = (image.value.trim() || 'gpu-h100x1-base').replaceAll("'", "'\\''");
    const pub = (sshPub.value.trim() || '~/.ssh/id_ed25519.pub').replaceAll("'", "'\\''");
    const mh = maxHourly.value || limits.maxHourlyUsd;
    const mt = maxTotal.value || limits.maxTotalUsd;
    const hrs = maxHours.value || limits.maxHours;
    provisionPre.textContent = [
      `DIGITALOCEAN_TOKEN="<your-local-token>" node agent.mjs cloud provision \\`,
      `  --name '${n}' --size '${s}' --region '${r}' --image '${img}' \\`,
      `  --ssh-key-pub '${pub}' \\`,
      `  --max-hourly-usd ${mh} --max-total-usd ${mt} --max-hours ${hrs} \\`,
      `  --confirm 'CREATE ${n}'`,
    ].join('\n');
    managePre.textContent = [
      '# Check local tracked Droplets and expiry times:',
      'node agent.mjs cloud status',
      '',
      '# Automatically destroy any Droplets past their local --max-hours ceiling:',
      'DIGITALOCEAN_TOKEN="<your-local-token>" node agent.mjs cloud reap',
      '',
      '# Destroy a specific Droplet immediately:',
      `DIGITALOCEAN_TOKEN="<your-local-token>" node agent.mjs cloud destroy --name '${n}' --confirm '${n}'`,
    ].join('\n');
  }

  for (const ctrl of [name, size, region, image, sshPub, maxHourly, maxTotal, maxHours]) {
    ctrl.addEventListener('input', update);
  }
  update();

  function terminal(label, pre) {
    return el('div', 'terminal', split(label, copy(pre, `Copy ${label}`)), pre);
  }

  const verifyPre = el('pre', '', agentSha
    ? `curl -fsS '${origin}/agent.mjs' -o agent.mjs && printf '%s  agent.mjs\\n' '${agentSha}' | sha256sum -c -`
    : `curl -fsS '${origin}/agent.mjs' -o agent.mjs`);

  const consoleLink = link('DigitalOcean console', 'https://cloud.digitalocean.com/droplets', '', 'external');
  consoleLink.target = '_blank';
  consoleLink.rel = 'noopener noreferrer';

  return stack(
    heading('Cloud GPUs (local agent)'),
    endpoint && link('Back to setup', '#fleet?setup=' + id(endpoint), 'back-link', 'nav-arrow-left'),
    note('Server-side DigitalOcean token custody has been removed. Keep DIGITALOCEAN_TOKEN strictly on your own machine and run agent.mjs cloud locally with mandatory spending ceilings and maximum rental duration.'),
    section('1. Verify agent.mjs locally',
      text('Download ', code(`agent.mjs v${info.release?.version || '1.1.0'}`), ' and check its SHA-256. Same-origin SHA-256 checks transfer integrity only; for supply-chain protection, download from the signed Git release and verify against the pinned offline Ed25519 public key:'),
      terminal('download and checksum verify', verifyPre)),
    section('2. Configure local spending safeguards & provision',
      el('div', 'fields',
        field('Droplet name', name),
        field('GPU size slug', size),
        field('Region', region),
        field('Image slug or ID (from catalog)', image),
        field('Local SSH public key path', sshPub),
        field('Hard hourly cap (USD/hr)', maxHourly),
        field('Hard total budget cap (USD)', maxTotal),
        field('Max rental duration (1-168 hours)', maxHours)),
      terminal('list available GPU tiers', catalogPre),
      terminal('provision with local spending caps', provisionPre)),
    section('3. Monitor, auto-reap expired rentals & destroy',
      text('While ', code('agent.mjs connect'), ' is running with ', code('DIGITALOCEAN_TOKEN'), ' set locally, it reconciles live ', code('yolo-local-*'), ' Droplets and automatically destroys expired rentals every 60 seconds. CLI flags can only tighten policy file limits, never exceed them.'),
      terminal('status, reap and destroy', managePre),
      row(consoleLink, link('Generate hardened GPU recipe', '#deploy' + (endpoint ? '?endpoint=' + id(endpoint) : ''), '', 'next'))),
  );
}
