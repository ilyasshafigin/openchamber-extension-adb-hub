import { mountButton } from '@openchamber/sdk/ui';
import type { HubModel, HubState } from '../shared/model';
import type { PermissionSnapshot, PermissionChange } from '../shared/protocol';
import { mountBackButton } from './back-button';

type Target = { projectId: string; serial: string; packageName: string; context: number };
type Dependencies = {
  model: Pick<HubModel, 'readPermissions' | 'changePermission' | 'openPermissionSettings'>;
  app: HTMLElement;
  getState: () => HubState | null;
  getContext: () => number;
  isActive: () => boolean;
  allowed: (state: HubState | null) => boolean;
  render: () => void;
  onBack: () => void;
  invoke: (action: () => Promise<void>) => void;
  element: <K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string) => HTMLElementTagNameMap[K];
  button: (parent: HTMLElement, label: string, onClick: () => void, disabled?: boolean, loading?: boolean) => void;
};

export function createPermissionsView({ model, app, getState, getContext, isActive, allowed, render, onBack, invoke, element, button }: Dependencies) {
  let permissionTarget: Target | null = null;
  let permissionSnapshot: PermissionSnapshot | null = null;
  let permissionLoading = false;
  let permissionChanging = false;
  let permissionRequest = 0;
  let permissionConfirmation: { snapshot: PermissionSnapshot; name: string; change: PermissionChange } | null = null;

  function closePermissions(): void {
    permissionRequest++;
    permissionTarget = null;
    permissionSnapshot = null;
    permissionConfirmation = null;
    permissionLoading = false;
    permissionChanging = false;
  }

  function permissionTargetMatches(current: HubState | null): boolean {
    return !!permissionTarget && !!current && current.project?.id === permissionTarget.projectId && current.target?.serial === permissionTarget.serial && current.target.packageName === permissionTarget.packageName && getContext() === permissionTarget.context;
  }

  function isSimulator(current: HubState | null): boolean {
    return !!permissionTarget && !!current?.devices.some((device) => device.serial === permissionTarget?.serial && device.simulator === true);
  }

  function invalidate(): void {
    permissionRequest++;
    permissionSnapshot = null;
    permissionConfirmation = null;
    permissionLoading = false;
    permissionChanging = false;
  }

  function loadPermissions(): void {
    if (!isActive() || permissionLoading || !permissionTargetMatches(getState()) || !allowed(getState())) return;
    if (isSimulator(getState())) { render(); return; }
    const request = ++permissionRequest;
    permissionLoading = true;
    permissionChanging = false;
    permissionSnapshot = null;
    permissionConfirmation = null;
    render();
    void model.readPermissions().then((snapshot) => {
      if (request !== permissionRequest || !isActive() || !permissionTargetMatches(getState())) return;
      permissionSnapshot = snapshot;
    }).catch(() => {}).finally(() => {
      if (request !== permissionRequest || !isActive() || !permissionTargetMatches(getState())) return;
      permissionLoading = false;
      render();
    });
  }

  function focusPermissionAction(name: string): void {
    const root = Array.from(app.querySelectorAll<HTMLElement>('[data-permission-action]')).find((item) => item.dataset.permissionAction === name);
    root?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
  }

  function permissionsPage(parent: HTMLElement, current: HubState): void {
    const page = element('section', 'permissions-page');
    const header = element('div', 'permissions-header');
    mountBackButton(header, () => { onBack(); render(); app.querySelector<HTMLElement>('[data-focus-key="button:View"] button')?.focus({ preventScroll: true }); });
    header.append(element('h1', '', 'Permissions'));
    page.append(header);
    const target = permissionTarget;
    if (target) {
      const device = current.devices.find((item) => item.serial === target.serial);
      const source = element('div', 'permissions-source');
      source.append(element('strong', '', target.packageName));
      source.append(element('div', 'permissions-subtitle', device?.label && device.label !== target.serial ? `${device.label} · ${target.serial}` : target.serial));
      if (permissionSnapshot) source.append(element('div', 'permissions-subtitle', `Android user ${permissionSnapshot.userId}`));
      page.append(source);
    }
    const simulator = isSimulator(current);
    if (!simulator) {
      const actions = element('div', 'permissions-actions');
      button(actions, 'Reload', loadPermissions, permissionLoading || !allowed(current), permissionLoading);
      button(actions, 'Open system settings', () => {
        const snapshot = permissionSnapshot;
        if (!snapshot || permissionLoading || !permissionTargetMatches(getState()) || !allowed(getState())) return;
        invoke(() => model.openPermissionSettings(snapshot));
      }, permissionLoading || !permissionSnapshot || !allowed(current));
      page.append(actions);
    }
    if (!simulator) page.append(element('p', 'permissions-note', 'Unknown means the status could not be determined; it does not mean access was denied. Other system controls may also affect access.'));
    const results = element('div', 'permissions-results');
    results.setAttribute('aria-label', 'App permissions');
    if (simulator) results.append(element('p', 'permissions-empty', 'Permissions are unavailable via ADB on Android Simulator.'));
    else if (permissionLoading) results.append(element('p', 'permissions-empty', permissionChanging ? 'Updating permission…' : 'Loading permissions…'));
    else if (!permissionSnapshot) results.append(element('p', 'permissions-empty', 'Could not load permissions. Try Reload.'));
    else if (!permissionSnapshot.permissions.length) results.append(element('p', 'permissions-empty', 'No permissions found for this app.'));
    else for (const permission of permissionSnapshot.permissions) {
      const row = element('div', 'permission-row');
      row.append(element('span', 'permission-name', permission.name));
      const rowEnd = element('div', 'permission-end');
      const change = permission.change;
      if (change && ((change === 'grant' && permission.status === 'not-granted') || (change === 'revoke' && permission.status === 'granted'))) {
        const snapshot = permissionSnapshot;
        button(rowEnd, change === 'grant' ? 'Grant' : 'Revoke', () => {
          if (permissionSnapshot !== snapshot || !permissionTargetMatches(getState()) || !allowed(getState()) || permissionLoading) return;
          permissionConfirmation = { snapshot, name: permission.name, change };
          render(); app.querySelector<HTMLElement>('[data-focus-key="button:Cancel"] button')?.focus({ preventScroll: true });
        }, !allowed(current) || permissionLoading || !!permissionConfirmation);
        const actionRoot = rowEnd.lastElementChild;
        if (actionRoot instanceof HTMLElement) actionRoot.dataset.permissionAction = permission.name;
      }
      rowEnd.append(element('span', `permission-status ${permission.status}`, permission.status === 'granted' ? 'Granted' : permission.status === 'not-granted' ? 'Not granted' : 'Unknown'));
      row.append(rowEnd);
      results.append(row);
      if (permissionConfirmation?.snapshot === permissionSnapshot && permissionConfirmation.name === permission.name && target) {
        const pending = permissionConfirmation;
        const box = element('section', 'confirmation'); box.setAttribute('role', 'group'); box.setAttribute('aria-label', `Confirm ${pending.change} permission`);
        box.append(element('h2', '', pending.change === 'grant' ? 'Grant permission?' : 'Revoke permission?'));
        box.append(element('p', 'confirmation-hint', pending.change === 'revoke' ? 'Revoking this permission may stop the app.' : 'This grants the permission to this app.'));
        box.append(element('p', 'confirmation-identity', `${target.packageName}\n${target.serial}\nAndroid user ${pending.snapshot.userId}\n${pending.name}`));
        const actions = element('div', 'confirmation-buttons');
        button(actions, 'Cancel', () => { permissionConfirmation = null; render(); focusPermissionAction(pending.name); });
        const confirmRoot = element('div'); confirmRoot.dataset.focusKey = 'button:Confirm permission'; actions.append(confirmRoot);
        mountButton(confirmRoot, { label: pending.change === 'grant' ? 'Grant' : 'Revoke', size: 'sm', variant: 'destructive', disabled: !allowed(current) || permissionLoading, onClick: () => {
          if (permissionConfirmation !== pending || permissionSnapshot !== pending.snapshot || !permissionTargetMatches(getState()) || !allowed(getState()) || permissionLoading) return;
          const version = ++permissionRequest;
          permissionConfirmation = null; permissionLoading = true; permissionChanging = true; render();
          void model.changePermission(pending.snapshot, pending.name, pending.change).catch(() => {}).finally(() => {
            if (version !== permissionRequest || !isActive() || !permissionTargetMatches(getState())) return;
            permissionLoading = false; permissionChanging = false;
            if (allowed(getState())) loadPermissions(); else { permissionSnapshot = null; render(); }
          });
        } });
        box.append(actions); results.append(box);
      }
    }
    page.append(results); parent.append(page);
  }

  return {
    open(target: Target): void { permissionTarget = target; },
    close: closePermissions,
    invalidate,
    matches: permissionTargetMatches,
    load: loadPermissions,
    mount: permissionsPage,
    cancelConfirmation(event: KeyboardEvent): boolean {
      if (event.key !== 'Escape' || !permissionConfirmation || !isActive()) return false;
      const name = permissionConfirmation.name;
      event.preventDefault(); event.stopPropagation(); permissionConfirmation = null; render(); focusPermissionAction(name);
      return true;
    },
  };
}
