var _destroyCurrent = null;

export async function navigate(name, params) {
    if (_destroyCurrent) {
        try { _destroyCurrent(); } catch(e) {}
        _destroyCurrent = null;
    }
    var app = document.getElementById('app');
    app.innerHTML = '';
    app.classList.remove('view-slide-in', 'view-slide-out');
    app.style.transition = '';
    app.style.opacity = '';
    var mod = await import('./views/' + name + '.js');
    var result = await mod.render(app, params || {});
    _destroyCurrent = (typeof result === 'function') ? result : null;
}
