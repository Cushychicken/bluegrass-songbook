const password = document.getElementById('editor-password');
const toggle = document.getElementById('show-password');

toggle.hidden = false;
toggle.addEventListener('pointerdown', event => {
    if (document.activeElement === password) event.preventDefault();
});
toggle.addEventListener('click', () => {
    const showing = password.type === 'password';
    password.type = showing ? 'text' : 'password';
    toggle.setAttribute('aria-pressed', String(showing));
});
