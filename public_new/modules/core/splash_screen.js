let _splashConnTimer = null;
let _verifyingTecnicoPass = false;
let _verifyPassTimer = null;

function clearSplashConnTimer() {
    if (_splashConnTimer) {
        clearTimeout(_splashConnTimer);
        _splashConnTimer = null;
    }
}
window.clearSplashConnTimer = clearSplashConnTimer;

function showTecnicoError(msg) {
    const errEl = document.getElementById('tecnicoError');
    if (errEl) {
        errEl.textContent = msg;
        errEl.style.display = 'block';
    } else {
        alert(msg);
    }
}

function clearTecnicoError() {
    const errEl = document.getElementById('tecnicoError');
    if (errEl) {
        errEl.textContent = '';
        errEl.style.display = 'none';
    }
}

function showSplashStep(step, detail) {
    const splashConnecting = document.getElementById('splashConnecting');
    const splashInitial = document.getElementById('splashInitial');
    const splashTecnico = document.getElementById('splashTecnico');
    const splashMusico = document.getElementById('splashMusico');
    const splashSetup = document.getElementById('splashSetup');
    const tecnicoPass = document.getElementById('tecnicoPass');

    if (splashConnecting) splashConnecting.style.display = 'none';
    if (splashInitial) splashInitial.style.display = 'none';
    if (splashTecnico) splashTecnico.style.display = 'none';
    if (splashMusico) splashMusico.style.display = 'none';
    if (splashSetup) splashSetup.style.display = 'none';

    if (step === 'connecting' || step === 'offline') {
        if (!splashConnecting) return;
        splashConnecting.style.display = 'flex';
        const msgEl = document.getElementById('splashConnMsg');
        const detailEl = document.getElementById('splashConnDetail');
        const spinnerEl = document.getElementById('splashConnSpinner');
        const retryBtn = document.getElementById('splashRetryBtn');
        const hostLabel = detail || (window.location && window.location.host) || '';

        if (step === 'offline') {
            if (msgEl) msgEl.textContent = 'SEM CONEXÃO COM O SERVIDOR';
            if (detailEl) {
                detailEl.textContent = hostLabel
                    ? `Tentando reconectar em ${hostLabel}...`
                    : 'Tentando reconectar automaticamente...';
            }
            if (spinnerEl) spinnerEl.classList.add('is-offline');
            if (retryBtn) retryBtn.style.display = 'block';
        } else {
            if (msgEl) msgEl.textContent = 'CONECTANDO AO SERVIDOR...';
            if (detailEl) detailEl.textContent = hostLabel;
            if (spinnerEl) spinnerEl.classList.remove('is-offline');
            if (retryBtn) retryBtn.style.display = 'none';
        }
        return;
    }

    if (step === 'initial') {
        if (splashInitial) splashInitial.style.display = 'flex';
    } else if (step === 'tecnico') {
        const isConnected = typeof socket !== 'undefined' && socket.connected;
        const status = (typeof window !== 'undefined' && window.envStatus) || 'unknown';
        if (!isConnected || status === 'unknown') {
            showSplashStep(isConnected ? 'connecting' : 'offline');
            return;
        }
        if (status === 'read_error') {
            showSplashStep('offline', 'Erro ao ler configuração do servidor');
            return;
        }
        if (status !== 'complete') {
            if (typeof window.showSetupScreen === 'function') {
                window.showSetupScreen();
                return;
            }
        }
        clearTecnicoError();
        if (splashTecnico) splashTecnico.style.display = 'flex';
        if (tecnicoPass) {
            tecnicoPass.value = '';
            setTimeout(() => tecnicoPass.focus(), 150);
        }
    } else if (step === 'musico') {
        const isConnected = typeof socket !== 'undefined' && socket.connected;
        const status = (typeof window !== 'undefined' && window.envStatus) || 'unknown';
        if (!isConnected || status === 'unknown') {
            showSplashStep(isConnected ? 'connecting' : 'offline');
            return;
        }
        if (splashMusico) splashMusico.style.display = 'flex';
    } else if (step === 'setup') {
        if (typeof window.showSetupScreen === 'function') {
            window.showSetupScreen();
        }
    }
}

window.updateSplashConnectionState = function (state, detail) {
    const splash = document.getElementById('splashScreen');
    if (!splash || splash.style.display === 'none') return;
    if (state === 'offline') {
        clearSplashConnTimer();
        showSplashStep('offline', detail);
    } else if (state === 'connecting') {
        if (window.envStatus === 'unknown') {
            showSplashStep('connecting', detail);
        }
    }
};

window.retryServerConnection = function () {
    showSplashStep('connecting');
    clearSplashConnTimer();
    _splashConnTimer = setTimeout(() => {
        const splash = document.getElementById('splashScreen');
        if (splash && splash.style.display !== 'none' && window.envStatus === 'unknown') {
            showSplashStep('offline');
        }
    }, 4000);

    if (typeof socket !== 'undefined') {
        if (socket.connected) {
            socket.emit('checkSetupStatus', {});
        } else if (typeof socket.connect === 'function') {
            socket.connect();
        }
    }
};

function checkTecnicoPass() {
    if (_verifyingTecnicoPass) return;
    const tecnicoPass = document.getElementById('tecnicoPass');
    const pass = tecnicoPass ? tecnicoPass.value.trim() : '';

    if (typeof socket === 'undefined' || !socket.connected) {
        showTecnicoError('Sem conexão com o servidor');
        return;
    }
    if (pass.length !== 4) {
        showTecnicoError('Digite a senha de 4 dígitos');
        if (tecnicoPass) tecnicoPass.focus();
        return;
    }

    clearTecnicoError();
    _verifyingTecnicoPass = true;
    if (_verifyPassTimer) clearTimeout(_verifyPassTimer);
    _verifyPassTimer = setTimeout(() => {
        if (_verifyingTecnicoPass) {
            _verifyingTecnicoPass = false;
            showTecnicoError('Servidor não respondeu — tente novamente');
        }
    }, 5000);

    socket.emit('verifyTecnicoPassword', { password: pass });
}

window.onVerifyTecnicoPasswordResult = function (data) {
    _verifyingTecnicoPass = false;
    if (_verifyPassTimer) {
        clearTimeout(_verifyPassTimer);
        _verifyPassTimer = null;
    }
    const tecnicoPass = document.getElementById('tecnicoPass');

    if (data && data.valid) {
        clearTecnicoError();
        localStorage.setItem('01v96_role', 'technician');
        const splash = document.getElementById('splashScreen');
        if (splash) {
            splash.style.pointerEvents = 'none';
            splash.style.transition = 'opacity 0.4s ease, transform 0.4s ease';
            splash.style.opacity = '0';
            splash.style.transform = 'scale(1.1)';
            setTimeout(() => {
                splash.style.display = 'none';
            }, 400);
        }
    } else if (data && data.not_configured) {
        showTecnicoError(data.error || 'SENHA NÃO CONFIGURADA — faça a configuração inicial primeiro.');
        if (tecnicoPass) {
            tecnicoPass.value = '';
            tecnicoPass.focus();
        }
    } else {
        showTecnicoError((data && data.error) || 'SENHA INCORRETA!');
        if (tecnicoPass) {
            tecnicoPass.value = '';
            tecnicoPass.focus();
        }
    }
};

function enterMusicianMode(foneId) {
    musicianMode = true;
    activeMix = foneId;
    localStorage.setItem('01v96_role', 'musician');
    localStorage.setItem('01v96_mix', foneId);
    socket.emit('set_active_view', { view: 'techMix' });

    // Força layout mobile em memória temporariamente para o modo músico
    layoutMode = 'mobile';
    document.body.classList.remove('layout-desktop');
    document.body.classList.remove('is-handheld');

    const savedMeters = localStorage.getItem('01v96_musician_meters') === 'true';
    window.showMetersInMusicianMode = savedMeters;
    const mBtn = document.getElementById('musicianMetersBtn');
    if (mBtn) {
        if (savedMeters) {
            mBtn.textContent = 'OCULTAR NÍVEIS';
            mBtn.classList.add('active');
        } else {
            mBtn.textContent = 'MOSTRAR NÍVEIS';
            mBtn.classList.remove('active');
        }
    }

    window.showVolumeGeral = true;
    const vgBtn = document.getElementById('volumeGeralBtn');
    if (vgBtn) {
        vgBtn.classList.add('active');
    }

    // Fecha a splash (se estiver visível)
    const splash = document.getElementById('splashScreen');
    if (splash.style.display !== 'none') {
        splash.style.transition = 'opacity 0.2s ease, transform 0.2s ease';
        splash.style.opacity = '0';
        splash.style.transform = 'scale(1.1)';
        splash.style.pointerEvents = 'none';
        setTimeout(() => splash.style.display = 'none', 300);
    }

    // Garante que a sidebar esteja visível (agora adaptada pelo initUI)
    const side = document.querySelector('.sidebar');
    if (side) side.style.display = 'flex';

    // Re-inicializa os faders focados no AUX (MIX)
    initUI();
}

function musicoAlert(foneId) {
    enterMusicianMode(foneId);
}

function clearRole() {
    localStorage.removeItem('01v96_role');
    localStorage.removeItem('01v96_mix');
}

// Inicializa eventos e auto-login ao carregar
document.addEventListener('DOMContentLoaded', () => {
    const tecnicoPass = document.getElementById('tecnicoPass');
    if (tecnicoPass) {
        tecnicoPass.addEventListener('input', (e) => {
            clearTecnicoError();
            if (e.target.value.length === 4) checkTecnicoPass();
        });
        tecnicoPass.addEventListener('keypress', (e) => {
            if (e.key === 'Enter') checkTecnicoPass();
        });
    }

    const splash = document.getElementById('splashScreen');
    if (splash && splash.style.display !== 'none') {
        if (window.envStatus === 'unknown') {
            showSplashStep('connecting');
            clearSplashConnTimer();
            _splashConnTimer = setTimeout(() => {
                if (splash.style.display !== 'none' && window.envStatus === 'unknown') {
                    showSplashStep('offline');
                }
            }, 4000);
        }
    }
});
