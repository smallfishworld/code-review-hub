import { useId, useRef, useSyncExternalStore } from 'react';
import { useI18n } from '../i18n';
import { createAppInstaller } from '../utils/appInstall';

const installer = createAppInstaller(window);

export function InstallApp() {
  const { t } = useI18n();
  const title = useId();
  const help = useRef<HTMLDialogElement>(null);
  const state = useSyncExternalStore(installer.subscribe, installer.state);
  if (state === 'hidden') return null;
  const canInstall = state === 'ready' || state === 'busy';
  const onClick = async () => {
    if (!canInstall) return help.current?.showModal();
    try {
      await installer.request();
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) help.current?.showModal();
    }
  };

  return (
    <>
      <button type="button" className="link small" aria-disabled={state === 'busy'} onClick={onClick}>
        {t(canInstall ? 'install.action' : 'install.help')}
      </button>
      <dialog ref={help} className="confirm" aria-labelledby={title}>
        <h2 id={title}>{t('install.help')}</h2>
        {state === 'insecure' && <p className="confirm-body">{t('install.insecure')}</p>}
        <p className="confirm-body">{t('install.menu')}</p>
        <div className="actions">
          <button type="button" className="primary" onClick={() => help.current?.close()}>
            {t('common.confirm')}
          </button>
        </div>
      </dialog>
    </>
  );
}
