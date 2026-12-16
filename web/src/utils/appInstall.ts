interface InstallPrompt extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

export function createAppInstaller(browser: Window) {
  const nav = browser.navigator as Navigator & { install?: () => Promise<unknown>; standalone?: boolean };
  const standalone = browser.matchMedia('(display-mode: standalone)');
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((fn) => fn());
  let deferred: InstallPrompt | undefined;
  let installed = false;
  let busy = false;

  function state() {
    if (installed || standalone.matches || nav.standalone) return 'hidden';
    if (!browser.isSecureContext) return 'insecure';
    if (busy) return 'busy';
    return typeof nav.install === 'function' || deferred ? 'ready' : 'help';
  }

  // Keep the one-shot event across login and client-side route changes.
  browser.addEventListener('beforeinstallprompt', (event) => {
    if (!browser.isSecureContext || typeof (event as InstallPrompt).prompt !== 'function') return;
    if (listeners.size && !standalone.matches) event.preventDefault();
    deferred = event as InstallPrompt;
    installed = false;
    notify();
  });
  browser.addEventListener('appinstalled', () => {
    installed = true;
    deferred = undefined;
    notify();
  });
  standalone.addEventListener('change', notify);

  return {
    state,
    subscribe(fn: () => void) {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
    async request() {
      if (state() !== 'ready') return;
      busy = true;
      const event = deferred;
      deferred = undefined;
      notify();
      try {
        // Invoke in the user's click, before any await, to retain activation.
        if (typeof nav.install === 'function') {
          await nav.install();
          installed = true;
        } else if (event) {
          await event.prompt();
          await event.userChoice;
        }
      } finally {
        busy = false;
        notify();
      }
    },
  };
}
