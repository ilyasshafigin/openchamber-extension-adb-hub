import type { connectHost } from '@openchamber/sdk';
import { mountButton } from '@openchamber/sdk/ui';
import type { HubModel, HubState } from '../shared/model';
import type { AdbRecovery } from '../shared/protocol';
import { runWifi, wifiResponseIdentity } from './wifi';

type Options = {
  host: ReturnType<typeof connectHost>;
  model: HubModel;
  app: HTMLElement;
  getState: () => HubState | null;
  getContext: () => number;
  getSurface: () => string;
  getMode: () => string;
  isActionConfirmationBlocked: () => boolean;
  render: () => void;
  invoke: (action: () => Promise<void>) => void;
  element: <K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string) => HTMLElementTagNameMap[K];
  button: (parent: HTMLElement, label: string, onClick: () => void, disabled?: boolean, loading?: boolean, variant?: 'default' | 'outline' | 'destructive') => void;
};

export function createAdbConnection(options: Options) {
  const { host, model, app, getState, getContext, getSurface, getMode, isActionConfirmationBlocked, render, invoke, element, button } = options;
  let restartConfirmation = false;
  let wifiOpen = false;
  let wifiKind: 'pair' | 'connect' = 'pair';
  let wifiAddress = '';
  let wifiCode = '';
  let wifiMessage = '';
  let wifiBusy = false;
  let wifiVersion = 0;

  function closeWifi(): void {
    wifiVersion++;
    wifiOpen = false; wifiAddress = ''; wifiCode = ''; wifiMessage = ''; wifiKind = 'pair';
  }

  function submitWifi(): void {
    if (wifiBusy || recoveryBlocked(getState()) || restartConfirmation || !wifiOpen || getSurface() !== 'panel' || getMode() !== 'target') return;
    const kind = wifiKind;
    const address = wifiAddress.trim();
    const code = wifiCode;
    wifiCode = '';
    if (!address || (kind === 'pair' && !/^\d{6}$/.test(code))) {
      wifiMessage = 'Enter an IP address and port' + (kind === 'pair' ? ' and a six-digit pairing code.' : '.');
      render(); return;
    }
    const version = ++wifiVersion;
    const context = getContext();
    const project = getState()?.project?.id;
    wifiBusy = true; wifiMessage = ''; render();
    const current = () => wifiOpen && version === wifiVersion && getContext() === context && getState()?.project?.id === project && getSurface() === 'panel' && getMode() === 'target';
    void runWifi(kind, async () => {
      const response = await host.serviceRequest({ method: 'POST', path: `/adb/wifi/${kind}`, body: JSON.stringify(kind === 'pair' ? { address, code } : { address }) });
      return wifiResponseIdentity(response.status, response.body, kind);
    }, () => model.refreshWifiDevices(), current).then(outcome => {
      if (!current() || outcome === 'stale') return;
      if (typeof outcome === 'object') wifiMessage = outcome.error;
      else if (outcome === 'connected') wifiMessage = 'Connected over Wi-Fi.';
      else if (kind === 'pair' && (outcome === 'paired' || outcome === 'refresh-failed')) {
        wifiMessage = 'Paired, not connected yet. Connect by address using the IP and port on the main Wireless debugging screen.';
        wifiKind = 'connect'; wifiAddress = '';
      } else if (outcome === 'refresh-failed') wifiMessage = 'Could not verify the connection. Refresh and try again.';
      else if (outcome === 'not-connected') wifiMessage = 'Not connected yet. Check the address and try again.';
      else wifiMessage = 'Could not complete the Wi-Fi request. Check the details and try again.';
    }).finally(() => { wifiBusy = false; render(); });
  }

  function recoveryBlocked(current: HubState | null): boolean {
    return !current || wifiBusy || !!current.adbRecovery || current.projectLoading || current.loadingDevices || current.loadingPackages || current.saving || !!current.running || isActionConfirmationBlocked();
  }

  function wifiForm(parent: HTMLElement, current: HubState): void {
    const box = element('div', 'wifi');
    button(box, wifiOpen ? 'Close Wi-Fi' : 'Connect over Wi-Fi', () => {
      if (wifiOpen) closeWifi(); else { wifiOpen = true; wifiMessage = ''; }
      render();
    }, !wifiOpen && (!current.project || recoveryBlocked(current) || restartConfirmation));
    if (wifiOpen) {
      const form = element('form', 'wifi-form');
      form.append(element('p', 'device-recovery-hint', wifiKind === 'pair'
        ? 'Android 11+: open Wireless debugging → Pair device with pairing code. Enter the pairing IP and port and six-digit code.'
        : 'Enter the IP and port from the main Wireless debugging screen. This port differs from the pairing port.'));
      form.append(element('p', 'device-recovery-hint', 'The phone must be on the same Wi-Fi network and reachable from the OpenChamber host, not just this client.'));
      const field = (label: string, value: string, name: 'address' | 'code') => {
        const wrapper = element('label', 'wifi-field', label);
        const input = element('input', 'deep-links-input');
        input.value = value; input.autocomplete = 'off'; input.dataset.wifiField = name;
        input.placeholder = name === 'address' ? 'IP:port' : '000000';
        if (name === 'code') { input.type = 'password'; input.inputMode = 'numeric'; input.maxLength = 6; }
        input.disabled = wifiBusy;
        input.addEventListener('input', () => { if (name === 'address') wifiAddress = input.value; else wifiCode = input.value; });
        input.addEventListener('keydown', event => { if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); submitWifi(); } });
        wrapper.append(input); form.append(wrapper);
      };
      field('IP address and port', wifiAddress, 'address');
      if (wifiKind === 'pair') field('Pairing code', wifiCode, 'code');
      const actions = element('div', 'wifi-actions');
      button(actions, wifiKind === 'pair' ? 'Pair with code' : 'Connect', submitWifi, wifiBusy || recoveryBlocked(current) || restartConfirmation, wifiBusy, 'default');
      button(actions, wifiKind === 'pair' ? 'Connect by address' : 'Pair with code instead', () => {
        wifiKind = wifiKind === 'pair' ? 'connect' : 'pair'; wifiCode = ''; wifiAddress = ''; wifiMessage = ''; render();
      }, wifiBusy);
      form.append(actions);
      if (wifiMessage) { const message = element('p', 'device-recovery-hint', wifiMessage); message.setAttribute('role', 'status'); form.append(message); }
      form.addEventListener('submit', event => { event.preventDefault(); submitWifi(); });
      box.append(form);
    }
    parent.append(box);
  }

  function cancelRestart(): void {
    restartConfirmation = false;
    render();
    app.querySelector<HTMLElement>('.picker-heading-actions [data-focus-key="button:Restart ADB server"] button')?.focus({ preventScroll: true });
  }

  function recoverAdb(action: AdbRecovery): void {
    const current = getState();
    if (!current || recoveryBlocked(current)) return;
    if (action === 'reconnect-offline' && !current.devices.some((device) => device.state === 'offline')) return;
    invoke(() => model.recoverAdb(action));
  }

  function mountHeadingActions(headingActions: HTMLElement, current: HubState): void {
    const recoveryBusy = !!current.adbRecovery;
    const blockedRecovery = recoveryBlocked(current);
    button(headingActions, 'Refresh', () => invoke(() => model.refresh()), wifiBusy || current.projectLoading || current.loadingDevices || current.loadingPackages || current.saving || !!current.running || recoveryBusy, current.loadingDevices);
    button(headingActions, 'Restart ADB server', () => {
      if (recoveryBlocked(getState())) return;
      restartConfirmation = true; render();
      app.querySelector<HTMLElement>('.recovery-confirmation [data-focus-key="button:Cancel"] button')?.focus({ preventScroll: true });
    }, blockedRecovery || restartConfirmation, current.adbRecovery === 'restart-server', 'destructive');
  }

  function mountConfirmation(wrapper: HTMLElement, current: HubState): void {
    const blockedRecovery = recoveryBlocked(current);
    if (restartConfirmation) {
      const box = element('section', 'confirmation recovery-confirmation');
      box.setAttribute('role', 'group');
      box.setAttribute('aria-label', 'Confirm ADB server restart');
      box.append(element('h2', '', 'Restart ADB server?'));
      box.append(element('p', 'confirmation-hint', 'This restarts the ADB server on this host and may interrupt Logcat and other ADB tasks, including tasks outside OpenChamber.'));
      const buttons = element('div', 'confirmation-buttons');
      button(buttons, 'Cancel', cancelRestart);
      const confirmRoot = element('div'); confirmRoot.dataset.focusKey = 'button:Confirm ADB restart'; buttons.append(confirmRoot);
      mountButton(confirmRoot, { label: 'Restart ADB server', size: 'sm', variant: 'destructive', disabled: blockedRecovery, onClick: () => {
        if (!restartConfirmation || recoveryBlocked(getState())) return;
        restartConfirmation = false;
        recoverAdb('restart-server');
      } });
      box.append(buttons); wrapper.append(box);
    }
  }

  function mountDeviceControls(devices: HTMLElement, current: HubState): void {
    const blockedRecovery = recoveryBlocked(current);
    wifiForm(devices, current);
    if (current.devices.some((device) => device.state === 'offline')) {
      const recovery = element('div', 'device-recovery');
      button(recovery, 'Reconnect offline', () => recoverAdb('reconnect-offline'), blockedRecovery || restartConfirmation, current.adbRecovery === 'reconnect-offline');
      recovery.append(element('p', 'device-recovery-hint', 'Retries connections to all offline and unauthorized devices.'));
      devices.append(recovery);
    }
  }

  return {
    mountHeadingActions, mountConfirmation, mountDeviceControls, closeWifi,
    closeWifiIfOpen: () => { if (wifiOpen) closeWifi(); },
    closeWifiIfInactive: () => { if (wifiOpen && (getSurface() !== 'panel' || getMode() !== 'target')) closeWifi(); },
    resetRestart: () => { restartConfirmation = false; },
    cancelOnEscape: (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !restartConfirmation || getSurface() === 'status' || getMode() !== 'target') return false;
      event.preventDefault(); event.stopPropagation(); cancelRestart(); return true;
    },
  };
}
