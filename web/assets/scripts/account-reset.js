(() => {
    const statusBox = document.getElementById('reset-status');
    const form = document.getElementById('form-reset');

    function showStatus(msg, kind = 'info') {
        statusBox.textContent = msg;
        statusBox.className = `status-box ${kind === 'error' ? 'error' : kind === 'ok' ? 'ok' : ''}`;
        statusBox.classList.remove('hidden');
    }

    const hashParams = new URLSearchParams(window.location.hash.startsWith('#') ? window.location.hash.slice(1) : '');
    const queryParams = new URLSearchParams(window.location.search);
    const accessToken = hashParams.get('access_token') || '';
    const tokenHash = queryParams.get('token_hash') || '';

    if (window.location.hash) {
        history.replaceState(null, '', window.location.pathname + window.location.search);
    }

    if (!accessToken && !tokenHash) {
        showStatus('Reset link is missing or expired. Request a new reset email from /account.', 'error');
    }

    form.onsubmit = async event => {
        event.preventDefault();
        const newPassword = document.getElementById('new-password').value;
        const confirmPassword = document.getElementById('confirm-password').value;
        if (newPassword !== confirmPassword) {
            showStatus('Passwords do not match.', 'error');
            return;
        }
        const headers = { 'Content-Type': 'application/json' };
        if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
        const res = await fetch('/api/wisc/auth/reset-password', {
            method: 'POST',
            headers,
            body: JSON.stringify({
                new_password: newPassword,
                ...(tokenHash ? { token_hash: tokenHash } : {}),
            }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
            showStatus(data.error || 'Could not reset password.', 'error');
            return;
        }
        showStatus('Password updated. You can now sign in with your new password.', 'ok');
        form.classList.add('hidden');
    };
})();
