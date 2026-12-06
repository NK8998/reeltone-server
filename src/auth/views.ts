import type { Profile } from './accounts.js';

export function escape(value: string) {
  return value.replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]!);
}

type PageOptions = { description?: string; error?: string };

export function page(title: string, content: string, { description, error }: PageOptions = {}) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="robots" content="noindex">
  <meta name="theme-color" content="#f8f9f7">
  <title>${escape(title)} · ReelTone</title>
  <link rel="icon" href="/auth-assets/reel_favicon.png" type="image/png">
  <link rel="stylesheet" href="/auth-assets/auth.css">
  <script src="/auth-assets/password.js" defer></script>
</head>
<body>
  <main class="auth-layout">
    <div class="auth-panel">
      <header class="auth-header">
        <a class="brand" href="/" aria-label="ReelTone account home">
          <img class="brand-mark" src="/auth-assets/reel_favicon.png" alt="" width="40" height="40">
          <img class="brand-wordmark" src="/auth-assets/reel_logo_wide_no_icon.png" alt="ReelTone">
        </a>
      </header>
      <section class="auth-content" aria-labelledby="page-title">
        <div class="page-heading">
          <h1 id="page-title">${escape(title)}</h1>
          ${description ? `<p>${escape(description)}</p>` : ''}
        </div>
        ${error ? `<p class="notice notice-error" role="alert">${escape(error)}</p>` : ''}
        ${content}
      </section>
    </div>
    <div class="auth-artwork" aria-hidden="true"></div>
  </main>
</body>
</html>`;
}

export function hidden(name: string, value: string) {
  return `<input type="hidden" name="${escape(name)}" value="${escape(value)}">`;
}

export function form(action: string, csrf: string, fields: string, button: string, secondary = false) {
  return `<form method="post" action="${escape(action)}" class="${secondary ? 'provider-form' : 'auth-form'}">
  ${hidden('csrf', csrf)}${fields}<button class="button${secondary ? ' button-secondary' : ''}" type="submit">${escape(button)}</button></form>`;
}

export function emailInput(value = '') {
  return `<label>Email<input type="email" autocomplete="email" name="email" value="${escape(value)}" maxlength="254" required></label>`;
}

export function passwordInput(existing = false) {
  return `<div class="password-field">
  <label for="password">${existing ? 'Password' : 'New password'}</label>
  <div class="password-control">
    <input id="password" type="password" name="password" autocomplete="${existing ? 'current-password' : 'new-password'}"
      ${existing ? '' : 'minlength="15" aria-describedby="password-note" '}maxlength="512" required>
    <button class="password-toggle" type="button" aria-controls="password" hidden>Show password</button>
  </div>
  ${existing ? '' : '<p class="field-note" id="password-note">Use at least 15 characters.</p>'}
</div>`;
}

export function profileInputs(profile?: Partial<Profile>) {
  return `<label>Username<input name="username" autocomplete="username" maxlength="30" minlength="3" aria-describedby="username-note"
    pattern="[A-Za-z0-9_]{3,30}" value="${escape(profile?.username ?? '')}" required>
    <span class="field-note" id="username-note">3–30 letters, numbers, or underscores.</span></label>
  <div class="field-pair">
    <label>First name <span class="optional">Optional</span>
      <input name="firstName" autocomplete="given-name" maxlength="100" value="${escape(profile?.firstName ?? '')}"></label>
    <label>Last name <span class="optional">Optional</span>
      <input name="lastName" autocomplete="family-name" maxlength="100" value="${escape(profile?.lastName ?? '')}"></label>
  </div>
  <label>Profile picture URL <span class="optional">Optional</span>
    <input name="picture" type="url" maxlength="2048" placeholder="https://…" value="${escape(profile?.picture ?? '')}"></label>`;
}

export const codeInput = `<label>Email verification code
  <input class="verification-code" name="code" autocomplete="one-time-code" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" required></label>`;
