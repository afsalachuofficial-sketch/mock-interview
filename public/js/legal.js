// Fills product name, support email and Grievance Officer on the legal pages.
// Defaults in the HTML stay if /api/config fails.
(function () {
  'use strict';

  function setText(selector, value) {
    if (typeof value !== 'string' || !value.trim()) return;
    var els = document.querySelectorAll(selector);
    for (var i = 0; i < els.length; i++) els[i].textContent = value.trim();
  }

  function setEmail(value) {
    if (typeof value !== 'string') return;
    var email = value.trim();
    // Accept only a plain address, so the href cannot become another scheme.
    if (!/^[^\s@<>"'()]+@[^\s@<>"'()]+\.[^\s@<>"'()]+$/.test(email)) return;
    var els = document.querySelectorAll('a.support-email');
    for (var i = 0; i < els.length; i++) {
      els[i].textContent = email;
      els[i].setAttribute('href', 'mailto:' + email);
    }
  }

  fetch('/api/config', { credentials: 'same-origin', headers: { Accept: 'application/json' } })
    .then(function (res) {
      if (!res.ok) throw new Error('config ' + res.status);
      return res.json();
    })
    .then(function (cfg) {
      if (!cfg || typeof cfg !== 'object') return;
      setText('.app-name', cfg.appName);
      setText('.grievance-officer', cfg.grievanceOfficer);
      setEmail(cfg.supportEmail);
    })
    .catch(function () {
      // Keep the default text.
    });
})();
