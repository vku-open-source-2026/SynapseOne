// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
// Apply the saved theme and language before first paint (mirrors src/lib/theme.jsx and src/lib/i18n.jsx).
// A file, not an inline <script>: production CSP is `script-src 'self'`.
(function () {
  var root = document.documentElement;
  var key = 'synapseone.theme';
  var valid = function (value) { return value === 'light' || value === 'dark' || value === 'system'; };
  var readCookie = function () {
    var parts = document.cookie ? document.cookie.split(';') : [];
    for (var i = 0; i < parts.length; i++) {
      var pair = parts[i].trim();
      if (pair.indexOf(key + '=') !== 0) continue;
      try { return decodeURIComponent(pair.slice(key.length + 1)); } catch (e) { return null; }
    }
    return null;
  };
  var cookieDomain = '';
  var host = window.location.hostname || '';
  if (host === 'synapseone.space' || host.slice(-17) === '.synapseone.space') cookieDomain = '; Domain=.synapseone.space';
  var secure = window.location.protocol === 'https:' ? '; Secure' : '';
  var writeCookie = function (value) {
    document.cookie = key + '=' + encodeURIComponent(value) + '; Path=/; Max-Age=31536000; SameSite=Lax' + cookieDomain + secure;
  };
  var saved = null;
  var bridged = readCookie();
  try { saved = localStorage.getItem(key); } catch (e) {}
  // The parent-domain cookie wins when present so apex/cloud stay in sync.
  var choice = valid(bridged) ? bridged : (valid(saved) ? saved : 'light');
  try { localStorage.setItem(key, choice); } catch (e) {}
  writeCookie(choice);
  var dark = choice === 'dark' || (choice === 'system' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  root.classList.toggle('dark', dark);
  root.style.colorScheme = dark ? 'dark' : 'light';
  var themeMeta = document.querySelector('meta[name="theme-color"]');
  if (themeMeta) themeMeta.setAttribute('content', dark ? '#0b1220' : '#f6f7fb');
  try { var lang = localStorage.getItem('synapseone.lang'); if (lang === 'vi' || lang === 'en') root.lang = lang; } catch (e) {}
})();
