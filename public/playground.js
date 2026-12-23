const completionPath = '/v1/chat/completions';
const browserPath = '/api/app/playground';
const maxPreview = 256 * 1024;

// Only the body crosses the chat boundary. Neither credentials nor cookies belong in diagnostics.
function request(path, token, signal, body, keyId) {
  const headers = new Headers();
  if (token) headers.set('authorization', 'Bearer ' + token);
  if (keyId) headers.set('x-playground-key-id', keyId);
  if (body) headers.set('content-type', 'application/json');
  return fetch(path, {
    mode: 'same-origin', credentials: token ? 'omit' : 'same-origin', redirect: 'error',
    referrerPolicy: 'strict-origin', cache: 'no-store', method: body ? 'POST' : 'GET', body, headers, signal,
  });
}

function requestError(response, error) {
  const wait = response.headers.get('retry-after');
  const message = error?.message || 'The request failed.';
  return new Error('HTTP ' + response.status + ': ' + message + (wait ? ' Retry in ' + wait + 's.' : ''));
}

// The router emits one JSON object per SSE data line. A read can split either a line or a UTF-8 character.
export async function readCompletion(response, onEvent, onRaw) {
  if (!response.ok || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
    const raw = await response.text();
    onRaw(raw);
    const data = JSON.parse(raw);
    if (!response.ok) throw requestError(response, data.error);
    if (data.error) throw new Error(data.error.message);
    onEvent(data);
    return;
  }
  let rest = '';
  let finished = false;
  for await (const value of response.body.pipeThrough(new TextDecoderStream())) {
    onRaw(value);
    if (finished) continue;
    rest += value;
    let start = 0;
    for (let end; (end = rest.indexOf('\n', start)) >= 0; start = end + 1) {
      if (!rest.startsWith('data:', start)) continue;
      const line = rest.slice(start + 5, end).trim();
      if (line === '[DONE]') {
        // Consume the router's final newline and HTTP EOF without cancelling the fetch.
        finished = true;
        break;
      }
      const event = JSON.parse(line);
      if (event.error) throw new Error(event.error.message);
      onEvent(event);
    }
    rest = rest.slice(start);
  }
  if (!finished) throw new Error('The stream closed before [DONE].');
}

export async function playground(ui, site, initialKey, lifetime) {
  const { el, icon, row, split, stack, text, code, tag, heading, link, input, select, field, toggle,
    note, notify, api, button, tool, copy, num, reportModel, voteControls, openEndpointDiscussion } = ui;
  const params = new URLSearchParams(location.hash.split('?')[1]);
  const preferred = params.get('model');
  const { keys } = site.user ? await api('/api/app/keys') : { keys: [] };
  if (lifetime.aborted) return;
  const activeKeys = keys.filter(k => k.revokedAt === null);
  const accountChoices = site.user ? [['account', 'Signed-in account'],
    ...activeKeys.map(k => [k.id, `${k.name} (${k.prefix}, ${k.trustScope || 'all'})`])] : [];
  const access = select([...accountChoices, ['token', 'Paste API key']],
    initialKey?.secret || !site.user ? 'token' : initialKey?.id ?? 'account');
  const model = select([]);
  const state = row();
  const consentBanner = el('div');
  const credential = Object.assign(input('password', 'API key', initialKey?.secret ?? ''), {
    autocomplete: 'off', spellcheck: false, maxLength: 128, autocapitalize: 'none',
  });
  credential.setAttribute('aria-label', 'Bearer API key');
  initialKey = undefined;
  const keyError = el('div');
  const check = button('Check key', 'key', () => checkKey('/v1/models'));
  const usageCheck = button('Usage', 'usage', () => checkKey('/v1/usage'));
  const keyResult = el('pre');
  const keyDetails = el('details', 'pg-details', el('summary', '', 'Key response'),
    el('div', 'terminal', split('JSON', copy(keyResult, 'Copy key response')), keyResult));
  const clearToken = tool('Clear API key', 'x', () => { credential.value = ''; credentialChanged(); credential.focus(); });
  const tokenLine = el('div', 'pg-token', credential, check, usageCheck, clearToken);
  const source = el('div', 'pg-source', field('Model', model), field('Access', access));
  const system = Object.assign(el('textarea'), { rows: 2, placeholder: 'Optional system prompt', autocomplete: 'off' });
  const temperature = Object.assign(input('number', 'Model default'), { required: false, min: 0, max: 2, step: 0.1 });
  const limit = Object.assign(input('number', '', 512), { min: 1, step: 1 });
  const topP = Object.assign(input('number', 'Model default'), { required: false, min: 0, max: 1, step: 0.01 });
  const effort = select([['', 'Model default'], ...['none', 'minimal', 'low', 'medium', 'high', 'xhigh'].map(item => [item, item])]);
  const streaming = toggle('Stream', true);
  const settings = el('details', 'pg-settings', el('summary', '', icon('nav-sliders-horizontal'), 'Parameters'),
    stack(field('System prompt', system), el('div', 'pg-options', field('Max tokens', limit), field('Temperature', temperature),
      field('Top P', topP), field('Reasoning', effort))));
  const log = el('div', 'pg-log');
  log.setAttribute('role', 'log');
  log.setAttribute('aria-label', 'Conversation');
  const empty = el('div', 'pg-empty', icon('pg-message-square'), text('No messages yet.'));
  const prompt = Object.assign(el('textarea', 'pg-prompt'), { placeholder: 'Message the model', rows: 2, autocomplete: 'off' });
  prompt.setAttribute('aria-label', 'Message');
  const editor = Object.assign(el('textarea', 'pg-json'), { rows: 10, spellcheck: false, autocomplete: 'off' });
  editor.setAttribute('aria-label', 'Request JSON');
  const diagnostics = el('details', 'pg-details', el('summary', '', 'Request and response'));
  const rawRequest = el('pre');
  const rawResponse = el('pre');
  const rawInfo = el('div', 'muted');
  const rawBlock = (title, target) => el('div', 'terminal', split(title, copy(target, 'Copy ' + title)), target);
  diagnostics.append(stack(rawInfo, rawBlock('Request', rawRequest), rawBlock('Response', rawResponse)));
  const stats = el('div', 'pg-stats');
  stats.setAttribute('role', 'status');
  const warning = el('div');
  const newChat = button('New chat', 'plus', reset);
  const retry = button('Retry', 'pg-rotate-ccw', () => submit(true));
  const stop = button('Stop', 'pg-square', () => pending?.abort(), 'danger');
  const send = button('Send', 'pg-send', null, 'primary');
  send.type = 'button';
  send.addEventListener('click', () => submit(false));
  const modeChat = button('Chat', 'pg-message-square', () => setMode(false));
  const modeRaw = button('JSON', 'pg-braces', () => setMode(true));
  const modes = el('div', 'segmented', modeChat, modeRaw);
  const actionRow = split(row(streaming, retry), row(stop, send));
  const composer = el('div', 'pg-composer', prompt, editor, actionRow);
  const intro = site.user ? null : row(link('Sign in', '/login', 'button'),
    site.signups && link('Create account', '/signup'), text('or use a bearer key.'));
  const privacy = text('Messages go directly to the selected host and count toward usage. Never send secrets to untrusted community GPUs.');
  const page = el('div', 'playground', heading('Playground', modes, newChat), intro, source, tokenLine, keyError, keyDetails, state,
    consentBanner, settings, log, composer, warning, stats, diagnostics, privacy);
  let catalog = [];
  let pending;
  let checking;
  let raw = false;
  let retryText = '';
  let history = [];
  let lastRequest = '';
  let lastRaw = '';

  function needsConsent() {
    if (access.value === 'token' || !site.user) return false;
    const selected = catalog.find(entry => entry.model === model.value);
    if (!selected || selected.source !== 'community') return false;
    if (selected.ownerId && selected.ownerId === site.user.id) return false;
    if (site.user.communityConsentAt != null) return false;
    return !(site.consentedPublishers || []).includes(selected.ownerId);
  }

  function updateControls() {
    const busy = !!pending;
    for (const item of [access, credential, clearToken, model, modeChat, modeRaw, newChat, system, limit, temperature, topP, effort,
      streaming.firstChild, editor, prompt]) item.disabled = busy;
    check.disabled = usageCheck.disabled = busy || !!checking || !credential.value.trim();
    model.disabled = busy || !catalog.length;
    send.hidden = busy;
    send.disabled = !model.value || !model.selectedOptions[0] || !!checking || !draft().trim() || needsConsent();
    stop.hidden = !busy;
    retry.hidden = busy || !retryText || raw;
    log.setAttribute('aria-busy', String(busy));
  }

  function draft() {
    return raw ? editor.value : prompt.value;
  }

  function reset() {
    history = [];
    retryText = lastRequest = lastRaw = '';
    prompt.value = editor.value = system.value = '';
    log.replaceChildren(empty);
    warning.replaceChildren();
    stats.replaceChildren();
    rawRequest.textContent = rawResponse.textContent = rawInfo.textContent = '';
    diagnostics.open = false;
    diagnostics.hidden = true;
    if (raw && model.value) editor.value = JSON.stringify(chatBody('Hello'), null, 2);
    updateControls();
  }

  function setMode(json) {
    if (raw !== json && json) editor.value = JSON.stringify(chatBody(prompt.value.trim() || 'Hello'), null, 2);
    raw = json;
    modeChat.setAttribute('aria-pressed', String(!raw));
    modeRaw.setAttribute('aria-pressed', String(raw));
    prompt.hidden = streaming.hidden = settings.hidden = raw;
    editor.hidden = !raw;
    updateControls();
  }

  function showModels(entries, wanted) {
    catalog = entries;
    model.replaceChildren(...entries.map(entry => new Option(entry.model, entry.model)));
    const hasWanted = wanted && entries.some(entry => entry.model === wanted);
    if (hasWanted) model.value = wanted;
    else if (wanted && entries.length) {
      model.prepend(new Option('Select an accessible model', ''));
      model.value = '';
    } else if (!entries.length) model.add(new Option('No models available', ''));
    else model.value = (entries.find(entry => entry.available > 0) ?? entries[0]).model;
    selectModel();
  }

  function selectModel() {
    reset();
    consentBanner.replaceChildren();
    const selected = catalog.find(entry => entry.model === model.value);
    if (!selected) {
      if (catalog.length) state.replaceChildren(text('The previous model is not accessible with this credential.'));
      else if (access.value === 'token') state.replaceChildren();
      else state.replaceChildren(text('No accessible models.'), link('Directory', '/'), link('Host a model', '#fleet'));
      return;
    }
    const context = selected.context;
    const info = selected.source === 'community' ? (selected.available ? tag('Online', 'ok')
      : selected.online ? tag('No free slots') : tag('Offline')) : tag(selected.source === 'operator' ? 'Operator' : 'Key verified', 'ok');
    const trust = selected.source === 'community'
      ? row(tag('Community host'), text('Host: ', selected.publisher || 'Community'),
        selected.verifiedPublisher && tag('Verified', 'ok'))
      : selected.source === 'operator' ? tag('Trusted operator', 'ok') : null;
    const quotaTag = selected.quota
      ? tag(selected.quota.dailyTokens == null
        ? `${selected.quota.name} (unrestricted)`
        : `${selected.quota.name}: ${num(selected.quota.dailyTokens)}/day, ${num(selected.quota.requestsPerMinute)} RPM`)
      : null;
    const social = selected.source === 'community' && selected.id && voteControls && openEndpointDiscussion
      ? (() => {
          const votes = voteControls(ui, site, selected, `/api/community/endpoints/${encodeURIComponent(selected.id)}/vote`);
          const cBtn = el('button', 'comment-btn', icon('message-circle'), el('span', '', num(selected.commentCount || 0)));
          cBtn.type = 'button';
          cBtn.title = 'Comments';
          cBtn.addEventListener('click', () => openEndpointDiscussion(ui, site, selected, updated => {
            votes.syncVotes(updated.likes, updated.dislikes, updated.myVote);
            cBtn.lastChild.textContent = num(updated.commentCount || 0);
          }));
          return row(votes, cBtn);
        })()
      : null;
    const reportBtn = site.user && selected.source === 'community' && reportModel
      ? button('Report', 'ban', () => reportModel(selected.model), 'bad') : null;
    state.replaceChildren(info, trust, quotaTag, social, text(num(context) + ' context'),
      link('API docs', '/docs?model=' + encodeURIComponent(model.value), '', 'next'), reportBtn);
    if (selected.profile === 'qwen') state.append(text('Qwen uses fixed sampling settings.'));
    if (selected.model === 'demo/laptop' && site.preview) state.append(text('Demo: random sentences, not an AI model.'));
    if (needsConsent()) {
      const hostName = selected.publisher || 'this community host';
      consentBanner.replaceChildren(stack(
        note(`Community privacy notice: ${selected.model} is operated by ${hostName}. This host receives your full prompts, system prompts, images, code and tool definitions and may log them. Community model identities are self-reported by the host.`),
        row(
          button(`Allow host ${hostName}`, 'check', async () => {
            await api('/api/app/consent', { accepted: true, publisherId: selected.ownerId });
            site.consentedPublishers = [...new Set([...(site.consentedPublishers || []), selected.ownerId])];
            consentBanner.replaceChildren();
            notify(`Allowed community host ${hostName}.`);
            updateControls();
          }, 'primary'),
          link('Manage host consent in Account', '#account'),
        ),
      ));
    }
    updateControls();
  }

  function credentialChanged() {
    checking?.abort();
    checking = undefined;
    keyError.replaceChildren();
    keyDetails.hidden = true;
    keyDetails.open = false;
    keyResult.textContent = '';
    const pasted = access.value === 'token';
    tokenLine.hidden = !pasted;
    if (!pasted) credential.value = '';
    const key = activeKeys.find(k => k.id === access.value);
    const entries = pasted || (!key && access.value !== 'account') ? []
      : site.catalog.filter(entry => {
          if (key?.endpointId && key.endpointId !== entry.id) return false;
          if (key?.trustScope === 'operator' && entry.source !== 'operator') return false;
          if (key?.trustScope === 'community' && entry.source !== 'community') return false;
          return true;
        });
    showModels(entries, key?.endpointId ? null : preferred);
  }

  async function checkKey(path) {
    const token = credential.value.trim();
    if (!token || pending || checking) return;
    const controller = checking = new AbortController();
    keyError.replaceChildren();
    updateControls();
    try {
      const response = await request(path, token, AbortSignal.any([lifetime, controller.signal, AbortSignal.timeout(15000)]));
      const result = await response.json();
      if (controller.signal.aborted || lifetime.aborted) return;
      keyDetails.hidden = false;
      keyDetails.querySelector('summary').textContent = 'GET ' + path + ' / HTTP ' + response.status;
      keyResult.textContent = JSON.stringify(result, null, 2);
      if (!response.ok) throw requestError(response, result.error);
      if (path === '/v1/usage') {
        keyDetails.open = true;
        return;
      }
      showModels(result.data.map(m => ({
        model: m.id, context: m.context_length, source: m.trust_tier || m.owned_by,
        publisher: m.publisher, verifiedPublisher: m.verified_publisher,
        quota: m.quota ? {
          name: m.quota.name, visibility: m.quota.visibility,
          dailyTokens: m.quota.daily_tokens, requestsPerMinute: m.quota.requests_per_minute,
          concurrency: m.quota.concurrency, context: m.quota.context,
        } : null,
      })), model.value || preferred);
      if (!result.data.length) state.replaceChildren(text('Key valid, but no models are available.'));
    } catch (error) {
      if (controller.signal.aborted || lifetime.aborted) return;
      showModels([]);
      keyError.replaceChildren(note(error.message, 'error'));
    } finally {
      if (checking === controller) checking = undefined;
      updateControls();
    }
  }

  function chatBody(content) {
    const messages = system.value.trim() ? [{ role: 'system', content: system.value.trim() }, ...history] : [...history];
    messages.push({ role: 'user', content });
    const body = { model: model.value, messages, max_tokens: limit.valueAsNumber, stream: streaming.firstChild.checked };
    if (body.stream) body.stream_options = { include_usage: true };
    if (temperature.value) body.temperature = temperature.valueAsNumber;
    if (topP.value) body.top_p = topP.valueAsNumber;
    if (effort.value) body.reasoning_effort = effort.value;
    return body;
  }

  function message(author, value, role) {
    const body = el('div', 'pg-text', value);
    const entry = el('div', 'pg-message', split(el('strong', '', author), copy(body, 'Copy message')), body);
    entry.dataset.role = role;
    log.append(entry);
    return entry;
  }

  function showRaw() {
    if (!diagnostics.open) return;
    rawRequest.textContent = lastRequest;
    rawResponse.textContent = lastRaw;
  }

  async function submit(repeat) {
    if (pending || !model.value || checking || needsConsent()) return;
    const promptText = repeat ? retryText : draft().trim();
    if (!promptText) return;
    warning.replaceChildren();
    let body;
    if (raw) {
      try { body = JSON.parse(promptText); }
      catch { warning.append(note('Invalid JSON request.', 'error')); return; }
      if (body?.model !== model.value) {
        warning.append(note('The request model must match the selected model.', 'error'));
        return;
      }
    } else {
      for (const control of [limit, temperature, topP]) {
        if (!control.checkValidity()) { settings.open = true; control.reportValidity(); return; }
      }
      if (repeat) {
        if (log.lastChild?.dataset.complete) history.splice(-2);
        log.lastChild?.remove();
        log.lastChild?.remove();
      }
      body = chatBody(promptText);
      if (!repeat) prompt.value = '';
    }
    const controller = pending = new AbortController();
    const signal = AbortSignal.any([controller.signal, lifetime]);
    const token = access.value === 'token' ? credential.value.trim() : null;
    const keyId = access.value !== 'token' && access.value !== 'account' ? access.value : null;
    const path = access.value === 'token' ? completionPath : browserPath;
    const json = raw ? promptText : JSON.stringify(body);
    lastRequest = raw ? promptText : JSON.stringify(body, null, 2);
    lastRaw = '';
    if (raw) {
      log.replaceChildren();
      history = [];
      retryText = '';
    } else {
      empty.remove();
      message('You', promptText, 'user');
      retryText = promptText;
    }
    const reply = message(model.value, 'Waiting for response...', 'assistant');
    const content = reply.querySelector('.pg-text');
    const reasoning = el('div', 'pg-text');
    const reasonBlock = el('details', '', el('summary', '', 'Reasoning'), reasoning);
    const started = performance.now();
    let status, first, usage, finish;
    let hasText = false;
    let tools = false;
    let frame;
    let pinned = true;
    function paint() {
      frame = undefined;
      if (pinned) log.scrollTop = log.scrollHeight;
      showRaw();
    }
    function update(event) {
      const choice = event.choices?.[0];
      const part = choice?.delta ?? choice?.message;
      const thought = part?.reasoning_content || part?.reasoning;
      const piece = part?.content || part?.refusal;
      if (event.usage) usage = event.usage;
      if (choice?.finish_reason) finish = choice.finish_reason;
      if (part?.tool_calls || part?.function_call) tools = true;
      if (thought || piece || tools) first ??= performance.now() - started;
      if (thought) {
        if (!reasonBlock.parentNode) reply.insertBefore(reasonBlock, content);
        reasoning.append(thought);
      }
      if (piece) {
        if (!hasText) content.replaceChildren();
        hasText = true;
        content.append(piece);
      }
      frame ??= requestAnimationFrame(paint);
    }
    log.onscroll = () => { pinned = log.scrollHeight - log.scrollTop - log.clientHeight < 40; };
    diagnostics.hidden = false;
    rawInfo.textContent = 'POST ' + path;
    stats.replaceChildren(text('Sending...'));
    updateControls();
    paint();
    try {
      const response = await request(path, token, signal, json, keyId);
      status = response.status;
      const requestId = response.headers.get('x-request-id');
      rawInfo.textContent = 'POST ' + path + (requestId ? ' / ' + requestId : '');
      await readCompletion(response, update, chunk => {
        const remaining = maxPreview - lastRaw.length;
        if (remaining > 0) lastRaw += chunk.length > remaining ? chunk.slice(0, remaining) + '\n[Preview truncated]' : chunk;
      });
      signal.throwIfAborted();
      if (!hasText) content.textContent = tools ? 'Tool call returned.' : 'No text returned.';
      if (tools) diagnostics.open = true;
      if (!raw && hasText && !tools) {
        history.push({ role: 'user', content: promptText }, { role: 'assistant', content: content.textContent });
        reply.dataset.complete = 'true';
      }
      stats.replaceChildren(tag('HTTP ' + status, 'ok'));
    } catch (error) {
      if (lifetime.aborted) return;
      const stopped = controller.signal.aborted;
      if (!hasText) content.textContent = stopped ? 'Stopped.' : 'Request failed.';
      if (!stopped) warning.replaceChildren(note(error.message, 'error'));
      stats.replaceChildren(stopped ? tag('Stopped') : tag(status && status !== 200 ? 'HTTP ' + status : 'Failed', 'bad'));
    } finally {
      pending = undefined;
      cancelAnimationFrame(frame);
      if (!lifetime.aborted) {
        stats.append(text(num(Math.round(performance.now() - started)) + ' ms total'));
        if (first != null && body.stream) stats.append(text(num(Math.round(first)) + ' ms to first token'));
        if (usage) stats.append(text(num(usage.prompt_tokens) + ' in / ' + num(usage.completion_tokens) + ' out / ' + num(usage.total_tokens) + ' total tokens'));
        if (finish) stats.append(code(finish));
        updateControls();
        paint();
        if (!raw) prompt.focus({ preventScroll: true });
      }
    }
  }

  model.onchange = selectModel;
  access.onchange = credentialChanged;
  credential.oninput = credentialChanged;
  credential.onkeydown = event => { if (event.key === 'Enter') check.click(); };
  prompt.oninput = editor.oninput = updateControls;
  prompt.onkeydown = event => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      send.click();
    }
  };
  diagnostics.ontoggle = showRaw;
  lifetime.addEventListener('abort', () => { credential.value = ''; }, { once: true });
  setMode(false);
  credentialChanged();
  if (credential.value) await checkKey('/v1/models');
  return page;
}
