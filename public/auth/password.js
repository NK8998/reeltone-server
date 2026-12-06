const toggle = document.querySelector('.password-toggle');
const password = toggle && document.getElementById(toggle.getAttribute('aria-controls'));

if (password instanceof HTMLInputElement) {
  toggle.hidden = false;
  toggle.addEventListener('click', () => {
    const show = password.type === 'password';
    password.type = show ? 'text' : 'password';
    toggle.textContent = show ? 'Hide password' : 'Show password';
  });
}
