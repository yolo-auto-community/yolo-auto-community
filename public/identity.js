const names = { google: 'Google', github: 'GitHub', discord: 'Discord' };
const portals = {
  google: 'https://console.cloud.google.com/auth/clients',
  github: 'https://github.com/settings/developers',
  discord: 'https://discord.com/developers/applications',
};
const errors = {
  oauth_failed: 'The provider could not complete sign-in. Try again.',
  invalid_state: 'This sign-in expired. Start again.',
  email_unverified: 'Use a verified email address with this provider.',
  email_in_use: 'This email is already registered. Use the original sign-in method.',
  signups_disabled: 'New accounts require an invitation.',
  oauth_signup_only: 'New signups require an enabled OAuth provider.',
  signup_rate_limited: 'Too many signups from this address recently. Try again later.',
  account_disabled: 'This account is disabled. Contact your administrator.',
  reauth_failed: 'OAuth re-authentication did not match your signed-in account. Try again.',
  invalid_invite: 'This invitation token is invalid or has expired.',
};

function passwordInput(ui, create) {
  return Object.assign(ui.input('password', create ? '12 to 128 characters' : ''), {
    autocomplete: create ? 'new-password' : 'current-password', minLength: 12, maxLength: 128,
  });
}

function mfaVerifyView(ui) {
  const { el, field, input, form, button, text, api } = ui;
  const code = Object.assign(input('text', '123456 or recovery code'), {
    autocomplete: 'one-time-code', spellcheck: false, maxLength: 32,
  });
  return el('div', 'auth stack',
    el('h1', '', 'Two-factor verification'),
    text('Enter the 6-digit code from your authenticator app or a single-use recovery code.'),
    form(async () => {
      await api('/auth/mfa/verify', { code: code.value.trim() });
      code.value = '';
      location.replace('/app');
    }, button('Verify and sign in', 'check', null, 'primary'), field('Authenticator or recovery code', code)),
    button('Cancel and sign out', 'logout', async () => {
      await api('/auth/logout', {});
      location.replace('/login');
    }));
}

export function login(ui, site, signup) {
  const { el, link, field, input, form, button, note, api, id, text } = ui;
  const setup = location.pathname === '/setup';
  if (site.mfaPending || new URLSearchParams(location.search).get('mfa') === '1') {
    return mfaVerifyView(ui);
  }
  if (setup && !site.setup) return ui.stack(ui.heading('Setup closed'), link('Sign in', '/login'));
  const page = el('div', 'auth stack', el('h1', '', setup ? 'Create site administrator' : signup ? 'Create a free account' : 'Sign in to Yolo Auto Community'));
  const error = new URLSearchParams(location.search).get('error');
  if (error) page.append(note(Object.hasOwn(errors, error) ? errors[error] : errors.oauth_failed, 'error'));
  const closed = !setup && signup && !site.signups;
  const oauthOnly = !setup && signup && site.signups && site.oauthOnly;
  const presetInvite = new URLSearchParams(location.search).get('invite') || '';
  if (closed) {
    page.append(note('Public registration is closed. Register with a 24-hour invitation token from an administrator, or redeem a one-time onboarding code below.'));
    const invite = Object.assign(input('password', 'Invitation token', presetInvite), { autocomplete: 'one-time-code', autocapitalize: 'none' });
    const handle = Object.assign(input('text', '@handle'), {
      name: 'handle', autocomplete: 'username', autocapitalize: 'none', spellcheck: false, maxLength: 33,
    });
    const password = passwordInput(ui, true);
    password.name = 'password';
    page.append(form(async () => {
      const res = await api('/auth/signup', {
        handle: handle.value.trim(), password: password.value, invite: invite.value.trim(),
      });
      password.value = '';
      invite.value = '';
      location.replace(res.mfaRequired ? '/login?mfa=1' : '/app');
    }, button('Create invited account', 'plus', null, 'primary'),
    field('Registration invite token', invite),
    field('Handle', handle), text('3 to 32 letters, numbers, underscores or hyphens. Start with a letter or number.'),
    field('Password', password)));
  } else {
    if (!oauthOnly) {
      const handle = Object.assign(input('text', '@handle'), {
        name: 'handle', autocomplete: 'username', autocapitalize: 'none', spellcheck: false, maxLength: 33,
      });
      const password = passwordInput(ui, signup);
      password.name = 'password';
      const code = setup && Object.assign(input('password'), { autocomplete: 'one-time-code' });
      page.append(form(async () => {
        const res = await api(setup ? '/auth/setup' : signup ? '/auth/signup' : '/auth/login', {
          handle: handle.value.trim(), password: password.value,
          ...(setup && { code: code.value.trim() }),
          ...(!setup && signup && presetInvite && { invite: presetInvite }),
        });
        password.value = '';
        if (setup) code.value = '';
        if (res.mfaRequired) location.replace('/login?mfa=1');
        else location.replace(setup ? '/app#account' : '/app');
      }, button(setup ? 'Create administrator' : signup ? 'Create account' : 'Sign in', signup ? 'plus' : 'signin', null, 'primary'),
      setup && field('One-time setup code', code),
      field('Handle', handle), signup && text('3 to 32 letters, numbers, underscores or hyphens. Start with a letter or number.'),
      field('Password', password)));
      if (setup) {
        page.append(note('After creating the first administrator, enroll authenticator MFA in Account before using Administration.'));
        return page;
      }
    } else {
      page.append(note('New password signups are disabled on this server. Sign up using an OAuth provider below.'));
    }
    if (site.oauth.length && !oauthOnly) page.append(el('div', 'divider', 'or'));
    for (const provider of site.oauth) {
      page.append(link(`Continue with ${names[provider]}`, `/auth/user/${id(provider)}/start`, 'button', 'external'));
    }
  }
  const token = Object.assign(input('password'), { autocomplete: 'one-time-code', autocapitalize: 'none' });
  const redeem = form(async () => {
    const res = await api('/auth/code', { code: token.value.trim() });
    token.value = '';
    location.replace(res.mfaRequired ? '/login?mfa=1' : '/app');
  }, button('Sign in with code', 'key'), field('One-time invite or recovery code', token), text('Codes are single-use and expire after 15 minutes.'));
  page.append(el('details', '', el('summary', '', 'Use a one-time onboarding or recovery code'), redeem));
  if (signup) {
    page.append(text('By creating an account, you agree to the ', link('Terms', '/terms'), ' and ', link('Privacy notice', '/privacy'), '.'));
    page.append(link('Already registered? Sign in', '/login'));
  } else if (site.signups) {
    page.append(link('Create a free account', '/signup'));
  } else {
    page.append(link('Have an invite token? Register', '/signup'));
  }
  return page;
}

export function reauthModal(ui, site, onSuccess) {
  const { modal, form, field, input, button, link, stack, text, api, dismiss, id } = ui;
  const useMfa = site.user.mfaEnabled;
  if (!useMfa && !site.user.hasPassword) {
    if (site.user.oauthProvider && names[site.user.oauthProvider]) {
      modal('Confirm your identity', stack(
        text('Re-authentication is required for sensitive security changes (valid for 10 minutes). Confirm with your OAuth provider or enroll MFA in Account.'),
        link(`Re-authenticate with ${names[site.user.oauthProvider]}`, `/auth/user/${id(site.user.oauthProvider)}/reauth`, 'button primary', 'external'),
      ));
      return;
    }
    modal('Credentials required', stack(
      text('Set a permanent handle and password in Account or enroll authenticator MFA before performing sensitive account changes.'),
      button('Close', null, dismiss),
    ));
    return;
  }
  const control = useMfa
    ? Object.assign(input('text', '6-digit authenticator or recovery code'), { autocomplete: 'one-time-code', maxLength: 32 })
    : passwordInput(ui, false);
  modal('Confirm your identity', form(async () => {
    await api('/api/app/reauth', useMfa ? { code: control.value.trim() } : { password: control.value });
    control.value = '';
    dismiss();
    await onSuccess();
  }, button('Confirm', 'check', null, 'primary'),
  text('Re-authentication is required for sensitive security changes (valid for 10 minutes).'),
  field(useMfa ? 'Authenticator or recovery code' : 'Current password', control)));
}

export async function mfaSection(ui, site) {
  const { api, section, stack, row, split, text, code, tag, field, input, form, button, copy, modal, dismiss, note, notify, render } = ui;
  const state = await api('/api/app/mfa');

  function showRecoveryCodes(codes) {
    const output = Object.assign(ui.el('textarea'), { value: codes.join('\n'), readOnly: true, rows: 10, spellcheck: false });
    modal('Save recovery codes', stack(
      note('Each recovery code works once. Store them offline now; they will not be shown again.'),
      row(output, copy(output, 'Copy recovery codes')),
      button('Done', 'check', async () => { dismiss(); await render(); }, 'primary'),
    ));
  }

  async function startEnroll() {
    const { secret, uri } = await ui.withReauth(() => api('/api/app/mfa/enroll', {}));
    const secretEl = code(secret);
    const uriEl = code(uri);
    const verifyCode = Object.assign(input('text', '123456'), {
      autocomplete: 'one-time-code', inputMode: 'numeric', maxLength: 10,
    });
    modal('Enroll authenticator MFA', form(async () => {
      const result = await ui.withReauth(() => api('/api/app/mfa/confirm', { code: verifyCode.value.trim() }));
      verifyCode.value = '';
      notify('Multi-factor authentication enabled.');
      showRecoveryCodes(result.recoveryCodes);
    }, button('Verify and enable MFA', 'check', null, 'primary'),
    text('Add this TOTP secret to an authenticator app (6 digits, 30-second interval, SHA-1):'),
    row(secretEl, copy(secretEl, 'Copy secret')),
    ui.el('details', '', ui.el('summary', '', 'otpauth:// URI'), row(uriEl, copy(uriEl, 'Copy URI'))),
    field('Enter 6-digit code from app', verifyCode)));
  }

  function regenRecovery() {
    const verifyCode = Object.assign(input('text', '6-digit authenticator code'), { autocomplete: 'one-time-code', maxLength: 10 });
    modal('Regenerate recovery codes', form(async () => {
      const result = await api('/api/app/mfa/recovery', { code: verifyCode.value.trim() });
      notify('Recovery codes replaced.');
      showRecoveryCodes(result.recoveryCodes);
    }, button('Regenerate codes', 'key', null, 'primary'),
    text('This invalidates all unused previous recovery codes.'),
    field('Current 6-digit authenticator code', verifyCode)));
  }

  function disableMfa() {
    const verifyCode = Object.assign(input('text', '6-digit or recovery code'), { autocomplete: 'one-time-code', maxLength: 32 });
    modal('Disable MFA?', form(async () => {
      await api('/api/app/mfa/disable', { code: verifyCode.value.trim() });
      dismiss();
      notify('Multi-factor authentication disabled.');
      await render();
    }, button('Disable MFA', 'ban', null, 'danger'),
    text('Disabling MFA lowers account protection for your hosted models and API keys.'),
    field('Authenticator or recovery code', verifyCode)));
  }

  const actions = row();
  if (!state.enabled) {
    actions.append(button('Enroll authenticator MFA', 'nav-lock-keyhole', startEnroll, 'primary'));
  } else {
    actions.append(button('Regenerate recovery codes', 'key', () => ui.withReauth(regenRecovery)));
    if (!state.required) {
      actions.append(button('Disable MFA', 'ban', () => ui.withReauth(disableMfa), 'bad'));
    }
  }

  return section('Multi-factor authentication',
    split('Status', state.enabled ? tag('Enabled', 'ok') : tag(state.required ? 'Required for admin' : 'Not enabled', state.required ? 'bad' : '')),
    state.enabled ? split('Unused recovery codes', String(state.recoveryRemaining)) : null,
    state.required && !state.enabled ? note('Super administrators must enroll authenticator MFA before accessing Administration controls.') : null,
    state.required && state.enabled ? text('MFA is mandatory for super administrators and cannot be disabled here.') : null,
    actions);
}

export function passwordForm(ui, site) {
  if (!site.user.hasPassword) return null;
  const { section, text, field, form, button, api, notify } = ui;
  const current = passwordInput(ui, false);
  const next = passwordInput(ui, true);
  return section('Change password', form(async () => {
    await api('/api/app/password', { currentPassword: current.value, newPassword: next.value });
    current.value = next.value = '';
    notify('Password changed. Other sessions signed out.');
  }, button('Change password', 'key'), field('Current password', current), field('New password', next),
  text('Changing your password signs out other sessions and cancels unused login codes.')));
}

export function setPasswordForm(ui, site) {
  if (site.user.hasPassword || site.user.oauthProvider || site.user.email === 'local@operator.invalid') return null;
  const { section, note, text, field, input, form, button, api, notify, render, withReauth } = ui;
  const handle = Object.assign(input('text', '@handle', site.user.publisherHandle), {
    autocomplete: 'username', autocapitalize: 'none', spellcheck: false, maxLength: 33,
  });
  const next = passwordInput(ui, true);
  return section('Set permanent handle and password',
    note('This invited account does not have sign-in credentials yet. Choose a handle and password now so you can sign back in after this 7-day session expires.'),
    form(async () => {
      await withReauth(() => api('/api/app/password/set', { handle: handle.value.trim(), password: next.value }));
      next.value = '';
      notify('Handle and password saved.');
      await render();
    }, button('Save handle and password', 'key', null, 'primary'),
    field('Sign-in and public handle', handle),
    field('Password', next),
    text('3 to 32 letters, numbers, underscores or hyphens. Passwords must be 12 to 128 characters.')));
}

const root = '/api/admin/identity';

function providerSettings(ui, provider) {
  const { api, el, row, stack, split, code, copy, field, input, toggle, form, button, tag, tool,
    link, confirmAction, render, notify, withReauth } = ui;
  const { name, enabled, source, clientId, callback } = provider;
  const label = names[name];
  const path = `${root}/${name}`;
  const address = code(callback);
  const client = Object.assign(input('text', '', clientId), { autocomplete: 'off', autocapitalize: 'none', spellcheck: false });
  const secret = Object.assign(input('password', clientId ? 'Leave blank to keep existing secret' : ''), {
    autocomplete: 'new-password', required: !clientId,
  });
  const access = toggle(`Enable ${label} sign-in`, enabled || !clientId);
  const portal = link(`${label} developer console`, portals[name], '', 'external');
  portal.target = '_blank';
  portal.rel = 'noopener noreferrer';
  const remove = source === 'web' && tool(`Remove ${label} credentials`, 'trash', () => confirmAction(
    `Remove ${label} credentials?`, `${label} sign-in will be disabled. Existing sessions will stay active.`,
    'Remove credentials', 'trash', () => withReauth(() => api(path, undefined, 'DELETE'))), 'bad');
  const status = source === 'none' ? 'Not configured' : enabled ? 'Enabled' : 'Disabled';
  return el('section', '', split(el('h2', '', label), row(source === 'environment' && tag('Environment'),
    tag(status, enabled ? 'ok' : ''), remove)),
  split(stack(el('span', 'muted', 'Callback URL'), row(address, copy(address, `Copy ${label} callback URL`))), portal),
  form(async () => {
    const data = { enabled: access.firstChild.checked, clientId: client.value.trim() };
    if (secret.value) data.clientSecret = secret.value;
    await withReauth(() => api(path, data, 'PUT'));
    secret.value = '';
    await render();
    notify(`${label} settings saved.`);
  }, button(`Save ${label}`, 'check'), el('div', 'fields', field('Client ID', client), field('Client secret', secret)), access));
}

export async function identity(ui) {
  const { api, heading, stack, section, toggle, form, button, text, notify, render, refresh } = ui;
  const settings = await api(root);
  const open = toggle('Allow free signup', settings.signups);
  const oauthOnly = toggle('Require OAuth for new signups (disable handle/password registration)', settings.oauthOnly);
  return stack(heading('Identity', refresh()),
    section('Registration', form(async () => {
      await api(root, { signups: open.firstChild.checked, oauthOnly: oauthOnly.firstChild.checked }, 'PATCH');
      await render();
      notify('Registration settings saved.');
    }, button('Save registration', 'check'), open, oauthOnly,
    text('When closed, existing accounts can still sign in. New accounts require an invitation. Per-IP and global hourly signup caps are enforced in Settings.'))),
    ...settings.providers.map(provider => providerSettings(ui, provider)));
}
