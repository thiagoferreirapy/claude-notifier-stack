import { loadTheme, getPref, TOKEN_KEY, USER_KEY } from './lib.js';
import { navigate } from './routes.js';

window.addEventListener('auth:expired', function() {
    navigate('auth');
});

(async function init() {
    await loadTheme();

    var jwt      = await getPref(TOKEN_KEY);
    var userJson = await getPref(USER_KEY);

    if (jwt && userJson) {
        try {
            var user = JSON.parse(userJson);
            await navigate('home', { user: user });
            return;
        } catch(e) { /* corrupted cache — fall through to auth */ }
    }
    await navigate('auth');
})();
