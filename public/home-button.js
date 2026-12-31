// Externalised from index.html so the production Content-Security-Policy
// (script-src 'self') does not block it: inline scripts and inline event
// handlers are refused under that policy, which silently disabled the
// "Smart Scout Home" button on /hire and the process.env shim.
window.process = window.process || {};
window.process.env = window.process.env || {};
if (!window.process.env.API_KEY) window.process.env.API_KEY = '';

(function () {
  var button = document.getElementById('smart-scout-home');
  if (!button) return;
  button.addEventListener('click', function () {
    window.location.assign('/');
  });
  function sync() {
    button.style.display =
      window.location.pathname.replace(/\/$/, '') === '/hire' ? 'block' : 'none';
  }
  sync();
  window.addEventListener('popstate', sync);
})();
