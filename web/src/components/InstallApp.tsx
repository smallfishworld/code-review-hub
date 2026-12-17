import { useSyncExternalStore } from 'react';
import { useI18n } from '../i18n';
import { createAppInstaller } from '../utils/appInstall';
import { useFlash } from './Toast';

const installer = createAppInstaller(window);

export function InstallApp({ settings = false }: { settings?: boolean }) {
  const { t } = useI18n();
  const flash = useFlash();
  const state = useSyncExternalStore(installer.subscribe, installer.state);
  const onClick = async () => {
    try {
      await installer.request();
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) {
        flash.fail(t('install.failed'));
      }
    }
  };

  const action = (state === 'ready' || state === 'busy') && (
    <button type="button" className={settings ? 'primary small' : 'link small'}
      disabled={state === 'busy'} onClick={onClick}>
      {t('install.action')}
    </button>
  );
  // Keep a native quick action on sign-in, never a dead button or a help dialog.
  if (!settings) return action;
  return (
    <section className="card install-guide" aria-labelledby="install-title">
      <div className="card-head">
        <h2 id="install-title">{t('install.help')}</h2>
        {action}
      </div>
      <p role="status">{t(state === 'hidden' ? 'install.installed'
        : state === 'insecure' ? 'install.insecure'
        : state === 'help' ? 'install.unavailable' : 'install.ready')}</p>
      <p className="muted small">{t('install.network')}</p>
      <p className="muted small">{t('install.menu')}</p>
    </section>
  );
}
