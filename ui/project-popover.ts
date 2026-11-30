import type { HostClient, HostReadyContext } from '@openchamber/sdk';
import { mountButton } from '@openchamber/sdk/ui';
import { saveProjectApp } from '../shared/project-apps';

export function mountProjectPopover(host: HostClient, app: HTMLElement, ready: HostReadyContext): void {
  const data = ready.popover?.data;
  if (!ready.popover || !data || typeof data !== 'object' || Array.isArray(data) || data.kind !== 'add-project-app' || typeof data.directory !== 'string' || !data.directory || typeof data.applicationId !== 'string' || !data.applicationId || ready.directory !== data.directory) {
    void host.close().catch(() => {}); return;
  }
  const pinned = data.directory;
  const applicationId = data.applicationId;
  const popoverId = ready.popover.id;
  let current = true;
  let busy = false;
  const close = () => { current = false; void host.closePopover(popoverId).catch(() => {}); };
  host.onDirectory((directory) => { if (directory !== pinned) close(); });
  host.onReady((next) => { if (next.surface !== 'popover' || next.directory !== pinned) close(); });
  host.onPopoverClosed((event) => { if (event.id === popoverId) current = false; });
  window.addEventListener('pagehide', () => { current = false; }, { once: true });
  if (!current) return;
  const root = document.createElement('section'); root.className = 'project-popover';
  const title = document.createElement('h2'); title.textContent = 'Add to project';
  const name = document.createElement('p'); name.className = 'popover-package'; name.textContent = applicationId;
  const destination = document.createElement('p'); destination.className = 'popover-destination'; destination.textContent = `${pinned.replace(/\/$/, '')}/.openchamber/adb-hub.json`;
  const form = document.createElement('form');
  const label = document.createElement('label'); label.className = 'popover-label'; label.textContent = 'App name';
  const input = document.createElement('input'); input.className = 'popover-input'; input.value = applicationId; input.maxLength = 200; input.required = true; label.append(input);
  const message = document.createElement('p'); message.className = 'popover-message'; message.setAttribute('role', 'status');
  const actions = document.createElement('div'); actions.className = 'popover-actions';
  const cancel = document.createElement('div'); const cancelButton = mountButton(cancel, { label: 'Cancel', size: 'sm', variant: 'outline', onClick: () => { if (!busy) close(); } });
  const saveRoot = document.createElement('div');
  const save = mountButton(saveRoot, { label: 'Save', size: 'sm', onClick: () => saveApp() });
  actions.append(cancel, saveRoot); form.append(label, message, actions); root.append(title, name, destination, form); app.replaceChildren(root);
  const saveApp = () => {
    if (!current || busy || !input.value.trim()) return;
    busy = true; input.disabled = true; cancelButton.update({ disabled: true }); save.update({ disabled: true, loading: true }); message.textContent = '';
    void (async () => {
      try {
        const result = await saveProjectApp(host, { applicationId, label: input.value }, () => current);
        if (!current) return;
        let notified = true;
        if (result === 'added') {
          try {
            const response = await host.serviceRequest({ method: 'POST', path: '/project-apps-changed', body: '{}' });
            if (response.status < 200 || response.status >= 300) notified = false;
          } catch { notified = false; }
        }
        if (!current) return;
        await host.toast({ kind: notified ? 'success' : 'info', message: !notified ? 'App saved. Refresh ADB Hub to update the list.' : result === 'already-present' ? 'App is already in the project.' : 'App added to the project.' }).catch(() => {});
        close();
      } catch (error) {
        if (!current) return;
        message.textContent = error instanceof Error ? error.message : 'Could not save the app. Try again.';
        busy = false; input.disabled = false; cancelButton.update({ disabled: false }); save.update({ disabled: false, loading: false });
      }
    })();
  };
  input.addEventListener('keydown', (event) => { if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); saveApp(); } });
  form.addEventListener('submit', (event) => event.preventDefault());
  input.focus();
}
