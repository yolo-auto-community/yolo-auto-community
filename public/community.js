// Community discussions, likes/dislikes, and live community chat (zero external deps, strict DOM textContent).

function reportContent(ui, kind, targetId, label) {
  const { modal, form, field, select, el, button, code, api, dismiss, notify } = ui;
  const reason = select([
    ['spam', 'Spam or disruptive flooding'],
    ['malicious_output', 'Abusive, harassing or malicious content'],
    ['privacy_violation', 'Privacy violation or sharing private credentials'],
    ['impersonation', 'Impersonation or deceptive claims'],
    ['other', 'Other policy violation'],
  ]);
  const details = Object.assign(el('textarea'), {
    rows: 3, maxLength: 500, placeholder: 'Optional factual details (max 500 characters)',
  });
  modal('Report community content', form(async () => {
    await api('/api/community/report', { kind, id: targetId, reason: reason.value, details: details.value.trim() });
    dismiss();
    notify('Report submitted to site moderation.');
  }, button('Submit report', 'ban', null, 'danger'),
  code(label), field('Reason', reason), field('Details', details)));
}

export function voteControls(ui, site, state, votePath, onUpdated) {
  const { el, icon, api, notify, num } = ui;
  const upCount = el('span', '', num(state.likes || 0));
  const downCount = el('span', '', num(state.dislikes || 0));
  const up = el('button', 'vote-btn vote-up', icon('thumbs-up'), upCount);
  const down = el('button', 'vote-btn vote-down', icon('thumbs-down'), downCount);
  up.type = down.type = 'button';
  up.title = 'Like';
  down.title = 'Dislike';
  up.setAttribute('aria-label', 'Like');
  down.setAttribute('aria-label', 'Dislike');

  function sync() {
    upCount.textContent = num(state.likes || 0);
    downCount.textContent = num(state.dislikes || 0);
    up.setAttribute('aria-pressed', String(state.myVote === 1));
    down.setAttribute('aria-pressed', String(state.myVote === -1));
  }

  let busy = false;
  async function cast(direction) {
    if (!site.user) {
      notify('Sign in to like or dislike.');
      location.href = '/login';
      return;
    }
    if (busy) return;
    busy = true;
    up.disabled = down.disabled = true;
    const next = state.myVote === direction ? 0 : direction;
    try {
      const res = await api(votePath, { vote: next });
      state.likes = res.likes;
      state.dislikes = res.dislikes;
      state.myVote = res.myVote;
      sync();
      onUpdated?.(res);
    } catch (error) {
      notify(error.message);
    } finally {
      busy = false;
      up.disabled = down.disabled = false;
    }
  }

  up.addEventListener('click', () => cast(1));
  down.addEventListener('click', () => cast(-1));
  sync();
  const group = el('div', 'vote-group', up, down);
  group.syncVotes = (likes, dislikes, myVote) => {
    state.likes = likes;
    state.dislikes = dislikes;
    if (myVote !== undefined) state.myVote = myVote;
    sync();
  };
  return group;
}

export function openEndpointDiscussion(ui, site, entry, onChange) {
  const { el, row, split, stack, text, code, tag, link, form, button, tool, note, notify, api, modal, date, id, num } = ui;
  const endpointPath = `/api/community/endpoints/${id(entry.id)}`;
  const voteState = { likes: entry.likes || 0, dislikes: entry.dislikes || 0, myVote: entry.myVote || 0 };
  const votes = voteControls(ui, site, voteState, `${endpointPath}/vote`, res => {
    entry.likes = res.likes;
    entry.dislikes = res.dislikes;
    entry.myVote = res.myVote;
    onChange?.(entry);
  });
  const countTag = tag(`${num(entry.commentCount || 0)} comments`);
  const list = el('div', 'comment-list', text('Loading comments...'));

  function renderComments(comments) {
    entry.commentCount = comments.length;
    countTag.textContent = `${num(comments.length)} ${comments.length === 1 ? 'comment' : 'comments'}`;
    onChange?.(entry);
    if (!comments.length) {
      list.replaceChildren(el('p', 'empty', 'No comments yet. Share how this GPU performs, speed, or tips for other members.'));
      return;
    }
    list.replaceChildren(...comments.map(c => {
      const cVotes = voteControls(ui, site, { likes: c.likes, dislikes: c.dislikes, myVote: c.myVote },
        `/api/community/comments/${id(c.id)}/vote`);
      const actions = row(cVotes);
      if (c.canDelete) {
        actions.append(tool('Delete comment', 'trash', async () => {
          await api(`/api/community/comments/${id(c.id)}`, undefined, 'DELETE');
          notify('Comment deleted.');
          await load();
        }, 'bad'));
      } else if (site.user) {
        actions.append(tool('Report comment', 'ban', () => reportContent(ui, 'comment', c.id, `${entry.model} comment by ${c.author}`), 'bad'));
      }
      return el('article', 'comment-card',
        split(
          row(el('strong', '', c.author), c.isOwner && tag('Host', 'ok'), c.verifiedPublisher && tag('Verified', 'ok')),
          el('span', 'comment-meta', date(c.createdAt) + ' UTC'),
        ),
        el('div', 'comment-body', c.body),
        split(el('span', '', ''), actions));
    }));
  }

  async function load() {
    try {
      const data = await api(`${endpointPath}/comments`);
      votes.syncVotes(data.likes, data.dislikes, data.myVote);
      entry.likes = data.likes;
      entry.dislikes = data.dislikes;
      entry.myVote = data.myVote;
      renderComments(data.comments);
    } catch (error) {
      list.replaceChildren(note(error.message, 'error'));
    }
  }

  let composer;
  if (site.user) {
    const inputArea = Object.assign(el('textarea'), {
      rows: 3, maxLength: 1000, required: true,
      placeholder: 'Leave a review, benchmark tok/s, or question for the GPU host...',
    });
    inputArea.setAttribute('aria-label', 'Comment');
    composer = form(async () => {
      await api(`${endpointPath}/comments`, { body: inputArea.value.trim() });
      inputArea.value = '';
      notify('Comment posted.');
      await load();
    }, button('Post comment', 'pg-send', null, 'primary'), inputArea);
  } else {
    composer = row(text('Sign in to comment or vote on community models.'), link('Sign in', '/login', 'button primary'));
  }

  const head = el('div', 'discussion-head stack',
    split(
      row(code(entry.model), text('by ', entry.publisher || 'Community'), entry.verifiedPublisher && tag('Verified', 'ok')),
      row(votes, countTag, link('Try in Playground', '/app#playground?model=' + id(entry.model), 'button', 'pg-message-square')),
    ));

  modal('Model discussion', stack(head, list, composer), 'wide');
  void load();
}

export async function communityChat(ui, site, lifetime) {
  const { el, row, split, stack, text, code, tag, heading, icon, link, select, button, tool, note, notify, api, date, id } = ui;
  const params = new URLSearchParams(location.hash.split('?')[1]);
  let activeChannel = ['lounge', 'gpu-share', 'benchmarks'].includes(params.get('channel')) ? params.get('channel') : 'lounge';
  let channels = [
    { id: 'lounge', name: '#lounge', description: 'Hang out, talk models, and welcome new GPU hosts.' },
    { id: 'gpu-share', name: '#gpu-share', description: 'Share live endpoints, request models, and coordinate GPUs.' },
    { id: 'benchmarks', name: '#benchmarks', description: 'Tokens/sec, quantization recipes, SGLang flags, and hardware tips.' },
  ];
  const canModerate = !!(site.user?.admin && (site.user.mfaEnabled || site.user.email === 'local@operator.invalid'));
  const messageMap = new Map();
  let source;

  const statusTag = tag('Connecting...');
  const channelTitle = el('h2', '', '#' + activeChannel);
  const channelDesc = text('');
  const channelList = el('div', 'chat-channels');
  const feed = el('div', 'chat-feed');
  feed.setAttribute('role', 'log');
  feed.setAttribute('aria-live', 'polite');
  const emptyNotice = el('p', 'empty', 'No messages in this channel yet. Say hi or share a live GPU endpoint!');

  const publicModels = (site.catalog || []).filter(m => m.visibility === 'public' && !m.paused);
  const modelPicker = select([
    ['', 'No model attached'],
    ...publicModels.map(m => [m.model, `${m.model}${m.source === 'community' ? (m.online ? ' (online)' : ' (offline)') : ' (operator)'}`]),
  ], '');
  modelPicker.setAttribute('aria-label', 'Tag a public model');

  const draft = Object.assign(el('textarea'), {
    rows: 2, maxLength: 1000, placeholder: 'Chat with the community, share your GPU rig, or ask for a model...',
  });
  draft.setAttribute('aria-label', 'Chat message');
  const sendBtn = button('Send', 'pg-send', sendMessage, 'primary');

  function scrollBottom(force = false) {
    const nearBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 120;
    if (force || nearBottom) feed.scrollTop = feed.scrollHeight;
  }

  function renderMessageNode(msg) {
    const canDelete = msg.canDelete ?? (site.user && (msg.authorId === site.user.id || canModerate));
    const voteState = { likes: msg.likes || 0, dislikes: msg.dislikes || 0, myVote: msg.myVote || 0 };
    const votes = voteControls(ui, site, voteState, `/api/community/chat/${id(msg.id)}/vote`);
    const actions = row(votes);
    if (canDelete) {
      actions.append(tool('Delete message', 'trash', async () => {
        await api(`/api/community/chat/${id(msg.id)}`, undefined, 'DELETE');
        removeMessage(msg.id);
        notify('Message deleted.');
      }, 'bad'));
    } else if (site.user) {
      actions.append(tool('Report message', 'ban', () => reportContent(ui, 'chat', msg.id, `#${msg.channel} message by ${msg.author}`), 'bad'));
    }
    let chip = null;
    if (msg.modelRef) {
      const cat = (site.catalog || []).find(c => c.model === msg.modelRef);
      const liveHint = cat?.source === 'community' ? (cat.online ? ' - online' : ' - offline') : '';
      chip = link(el('span', '', msg.modelRef + liveHint), '#playground?model=' + id(msg.modelRef), 'chat-model-chip', 'pg-message-square');
      chip.title = 'Open ' + msg.modelRef + ' in Playground';
    }
    const node = el('article', 'chat-msg',
      split(
        row(
          el('strong', '', msg.author),
          msg.admin && tag('Super admin', 'admin-label'),
          msg.verifiedPublisher && tag('Verified', 'ok'),
        ),
        el('span', 'chat-meta', date(msg.createdAt) + ' UTC'),
      ),
      el('div', 'chat-msg-body', msg.body),
      chip,
      split(el('span', '', ''), actions),
    );
    node.dataset.msgId = String(msg.id);
    return { node, votes };
  }

  function appendMessage(msg, forceScroll = false) {
    if (messageMap.has(msg.id)) {
      if (forceScroll) scrollBottom(true);
      return;
    }
    emptyNotice.remove();
    const item = renderMessageNode(msg);
    messageMap.set(msg.id, item);
    feed.append(item.node);
    scrollBottom(forceScroll);
  }

  function removeMessage(msgId) {
    const item = messageMap.get(msgId);
    if (!item) return;
    item.node.remove();
    messageMap.delete(msgId);
    if (!messageMap.size) feed.replaceChildren(emptyNotice);
  }

  function closeStream() {
    if (source) {
      source.close();
      source = undefined;
    }
  }

  function connectStream(channel, lastId) {
    closeStream();
    if (lifetime.aborted) return;
    const url = `/api/community/stream?channel=${id(channel)}${lastId ? '&after=' + lastId : ''}`;
    const es = new EventSource(url);
    source = es;
    statusTag.className = 'tag';
    statusTag.textContent = 'Connecting...';
    es.addEventListener('ready', () => {
      if (source !== es) return;
      statusTag.className = 'tag ok';
      statusTag.textContent = 'Live';
    });
    es.addEventListener('message', event => {
      if (source !== es) return;
      try {
        const msg = JSON.parse(event.data);
        if (msg.channel === activeChannel) appendMessage(msg);
      } catch {}
    });
    es.addEventListener('vote', event => {
      if (source !== es) return;
      try {
        const data = JSON.parse(event.data);
        messageMap.get(data.messageId)?.votes.syncVotes(data.likes, data.dislikes);
      } catch {}
    });
    es.addEventListener('delete', event => {
      if (source !== es) return;
      try {
        const data = JSON.parse(event.data);
        removeMessage(data.messageId);
      } catch {}
    });
    es.onerror = () => {
      if (source !== es) return;
      statusTag.className = 'tag';
      statusTag.textContent = 'Reconnecting...';
    };
  }

  function drawChannels() {
    channelList.replaceChildren(
      el('strong', '', 'Channels'),
      ...channels.map(ch => {
        const btn = el('button', 'chat-channel-btn', icon('hash'), ch.id);
        btn.type = 'button';
        btn.setAttribute('aria-pressed', String(ch.id === activeChannel));
        btn.addEventListener('click', () => {
          if (activeChannel === ch.id) return;
          activeChannel = ch.id;
          history.replaceState(null, '', '#community?channel=' + id(ch.id));
          void loadChannel(ch.id);
        });
        return btn;
      }),
    );
  }

  async function loadChannel(channel) {
    closeStream();
    messageMap.clear();
    drawChannels();
    const meta = channels.find(c => c.id === channel);
    channelTitle.textContent = meta ? meta.name : '#' + channel;
    channelDesc.textContent = meta ? meta.description : '';
    feed.replaceChildren(text('Loading messages...'));
    try {
      const data = await api(`/api/community/chat?channel=${id(channel)}&limit=80`);
      if (lifetime.aborted || activeChannel !== channel) return;
      if (Array.isArray(data.channels)) {
        channels = data.channels;
        drawChannels();
      }
      feed.replaceChildren();
      if (!data.messages.length) {
        feed.replaceChildren(emptyNotice);
      } else {
        for (const msg of data.messages) appendMessage(msg, true);
      }
      const lastId = data.messages.length ? data.messages[data.messages.length - 1].id : 0;
      connectStream(channel, lastId);
    } catch (error) {
      if (!lifetime.aborted) feed.replaceChildren(note(error.message, 'error'));
    }
  }

  async function sendMessage() {
    const body = draft.value.trim();
    if (!body) return;
    const payload = { channel: activeChannel, body };
    if (modelPicker.value) payload.modelRef = modelPicker.value;
    const res = await api('/api/community/chat', payload);
    draft.value = '';
    modelPicker.value = '';
    appendMessage(res.message, true);
    draft.focus();
  }

  draft.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      sendBtn.click();
    }
  });

  lifetime.addEventListener('abort', closeStream, { once: true });

  const composer = el('div', 'chat-composer',
    draft,
    el('div', 'chat-composer-bar',
      row(el('span', 'muted', 'Tag model:'), modelPicker),
      row(text('Enter to send, Shift+Enter for newline'), sendBtn),
    ),
  );

  const panel = el('div', 'chat-panel',
    split(stack(channelTitle, channelDesc), statusTag),
    feed,
    composer,
  );

  await loadChannel(activeChannel);

  const liveGpus = (site.catalog || []).filter(m => m.source === 'community' && m.online > 0 && !m.paused);
  const gpuCard = el('div', 'chat-online-gpus',
    el('strong', '', `Online GPUs (${liveGpus.length})`),
    ...(liveGpus.length
      ? liveGpus.slice(0, 8).map(m =>
          link(
            el('span', 'chat-gpu-row',
              el('span', 'chat-gpu-name', m.model),
              el('small', 'muted', `${m.publisher || 'Community'} · ${m.likes === 1 ? '1 like' : `${m.likes || 0} likes`}`),
            ),
            '#playground?model=' + id(m.model),
            'chat-gpu-link',
          ))
      : [el('p', 'chat-meta', 'No community GPUs online right now.'), link('Host your GPU', '#fleet?setup=new', 'button', 'plus')]),
  );

  const sidebar = el('div', 'chat-sidebar', channelList, gpuCard);

  return stack(
    heading('Community chat', link('Model directory', '/', 'button', 'nav-globe'), link('Host a model', '#fleet?setup=new', 'button primary', 'plus')),
    text('Talk with other GPU hosts, share public models for people to test, and trade inference benchmarks. Remember: never share API keys, worker tokens, or private prompts in chat.'),
    el('div', 'chat-shell', sidebar, panel),
  );
}
