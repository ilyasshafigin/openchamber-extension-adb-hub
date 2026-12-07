import { connectHost } from '@openchamber/sdk';
import { applyHostReady, mountBanner, mountButton, mountSearchField } from '@openchamber/sdk/ui';
import { HubModel } from '../shared/model';
import type { HubState } from '../shared/model';
import type { Action, ActionConfirmation, DestructiveAction, PermissionSnapshot, PermissionChange, AppDetails, AdbRecovery } from '../shared/protocol';
import { mountProjectPopover } from './project-popover';
import { LogcatView } from './logcat';
import { DeviceToolsView } from './device-tools';
import { mountBackButton } from './back-button';
import { runWifi, wifiResponseIdentity } from './wifi';

const host = connectHost();
const model = new HubModel(host);
const app = document.querySelector<HTMLElement>('#app')!;
let state: HubState | null = null;
let surface = 'panel';
let deviceQuery = '';
let packageQuery = '';
let localError = '';
let lastHeight = 0;
let directory: string | null | undefined;
let projectId: string | null = null;
let contextVersion = 0;
let confirmedProjectId: string | null = null;
let mode: 'target' | 'logcat' | 'permissions' | 'device-tools' | 'app-details' = 'target';
let logcat: LogcatView | null = null;
let deviceTools: DeviceToolsView | null = null;
let deviceStorage = false;
let confirmation: ActionConfirmation | null = null;
let restartConfirmation = false;
let preparing = false;
let confirmationVersion = 0;
let rawDirectory: string | null = null;
let popoversAvailable = false;
let started = false;
let childInitialized = false;
let selectorOpen = false;
let selectorIndex = -1;
let deepLinkDraft = '';
let activePopover: { id: string; anchor: HTMLElement; applicationId: string; directory: string; version: number } | null = null;
let deferredRender = false;
let childDirectory: string | null = null;
let permissionTarget: { projectId: string; serial: string; packageName: string; context: number } | null = null;
let permissionSnapshot: PermissionSnapshot | null = null;
let permissionLoading = false;
let permissionChanging = false;
let permissionRequest = 0;
let permissionConfirmation: { snapshot: PermissionSnapshot; name: string; change: PermissionChange } | null = null;
let appDetails: AppDetails | null = null;
let appDetailsKey: string | null = null;
let appDetailsLoading = false;
let appDetailsRequest = 0;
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
  if (wifiBusy || recoveryBlocked(state) || restartConfirmation || !wifiOpen || surface !== 'panel' || mode !== 'target') return;
  const kind = wifiKind;
  const address = wifiAddress.trim();
  const code = wifiCode;
  wifiCode = '';
  if (!address || (kind === 'pair' && !/^\d{6}$/.test(code))) {
    wifiMessage = 'Enter an IP address and port' + (kind === 'pair' ? ' and a six-digit pairing code.' : '.');
    render(); return;
  }
  const version = ++wifiVersion;
  const context = contextVersion;
  const project = state?.project?.id;
  wifiBusy = true; wifiMessage = ''; render();
  const current = () => wifiOpen && version === wifiVersion && contextVersion === context && state?.project?.id === project && surface === 'panel' && mode === 'target';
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

function currentDetailsKey(current: HubState | null): string | null {
  if (!current?.project || !current.target) return null;
  return JSON.stringify([contextVersion, current.project.id, current.target.serial, current.target.packageName]);
}

function clearAppDetails(): void {
  appDetailsRequest++;
  appDetails = null; appDetailsKey = null; appDetailsLoading = false;
  if (mode === 'app-details') mode = 'target';
}

function statusDetailsEligible(current: HubState | null): boolean {
  const target = current?.target;
  return !!current?.project && !current.projectLoading && !!target && current.targetAvailable &&
    current.selectedSerial === target.serial && current.packageInventoryReady && !current.loadingDevices && !current.loadingPackages && !current.saving &&
    current.devices.some((device) => device.serial === target.serial && device.state === 'device') &&
    current.projectApps.some((app) => app.applicationId === target.packageName) && current.packages.includes(target.packageName);
}

function loadAppDetails(force = false): void {
  const key = currentDetailsKey(state);
  const eligibleSurface = surface === 'status' ? statusDetailsEligible(state) : surface === 'panel' && (mode === 'target' || mode === 'app-details');
  if (!eligibleSurface || !key || !allowed(state) || appDetailsLoading || (!force && appDetailsKey === key)) return;
  const request = ++appDetailsRequest;
  appDetailsKey = key; appDetailsLoading = true; appDetails = null;
  render();
  void model.readAppDetails().then((value) => {
    if (request === appDetailsRequest && currentDetailsKey(state) === key) appDetails = value;
  }).catch(() => {}).finally(() => {
    if (request !== appDetailsRequest || currentDetailsKey(state) !== key) return;
    appDetailsLoading = false;
    render();
  });
}

function closePermissions(): void {
  permissionRequest++;
  permissionTarget = null;
  permissionSnapshot = null;
  permissionConfirmation = null;
  permissionLoading = false;
  permissionChanging = false;
  if (mode === 'permissions') mode = 'target';
}

function permissionTargetMatches(current: HubState | null): boolean {
  return !!permissionTarget && !!current && current.project?.id === permissionTarget.projectId && current.target?.serial === permissionTarget.serial && current.target.packageName === permissionTarget.packageName && contextVersion === permissionTarget.context;
}

function loadPermissions(): void {
  if (mode !== 'permissions' || permissionLoading || !permissionTargetMatches(state) || !allowed(state)) return;
  const request = ++permissionRequest;
  permissionLoading = true;
  permissionChanging = false;
  permissionSnapshot = null;
  permissionConfirmation = null;
  render();
  void model.readPermissions().then((snapshot) => {
    if (request !== permissionRequest || mode !== 'permissions' || !permissionTargetMatches(state)) return;
    permissionSnapshot = snapshot;
  }).catch(() => {}).finally(() => {
    if (request !== permissionRequest || mode !== 'permissions' || !permissionTargetMatches(state)) return;
    permissionLoading = false;
    render();
  });
}

function openPermissions(): void {
  if (!allowed(state) || !state?.project || !state.target) return;
  resetConfirmation();
  permissionTarget = { projectId: state.project.id, serial: state.target.serial, packageName: state.target.packageName, context: contextVersion };
  mode = 'permissions';
  loadPermissions();
  app.querySelector<HTMLElement>('[data-focus-key="button:Back to target"] button')?.focus({ preventScroll: true });
}

function closeDeviceTools(): void {
  deviceTools?.dispose(); deviceTools = null;
  if (mode === 'device-tools') mode = 'target';
}

function openDeviceTools(): void {
  const current = state;
  const serial = current?.selectedSerial;
  if (!current?.project || current.projectLoading || !serial || current.loadingDevices || current.adbRecovery || !current.devices.some((item) => item.serial === serial && item.state === 'device')) return;
  resetConfirmation();
  const version = contextVersion;
  const project = current.project.id;
  const device = current.devices.find((item) => item.serial === serial);
  mode = 'device-tools';
  deviceTools = new DeviceToolsView(host, serial, device?.label || serial, () => mode === 'device-tools' && contextVersion === version && state?.project?.id === project && state.selectedSerial === serial && !!state.devices.find((item) => item.serial === serial && item.state === 'device'), () => {
    closeDeviceTools(); render(); app.querySelector<HTMLElement>('[data-focus-key="button:Device tools"] button')?.focus({ preventScroll: true });
  });
  render();
  app.querySelector<HTMLElement>('[data-tool-focus="Back to target"]')?.focus({ preventScroll: true });
}

function retirePopover(): void {
  const active = activePopover;
  if (!active) return;
  activePopover = null;
  void host.closePopover(active.id).catch(() => {}).finally(() => reconcilePopover(active));
  if (deferredRender) { deferredRender = false; render(); }
}

function reconcilePopover(active: NonNullable<typeof activePopover>): void {
  if (surface === 'panel' && rawDirectory === active.directory && contextVersion === active.version && state?.project && !state.projectLoading) {
    void model.reloadProjectApps().catch(() => {});
  }
}

function resetConfirmation(): void {
  confirmationVersion++;
  confirmation = null;
  preparing = false;
}

function allowed(current: HubState | null): boolean {
  return !!current?.project && !!current.target && current.targetAvailable && !current.projectLoading && !current.loadingDevices && !current.loadingPackages && !current.saving && !current.running && (surface === 'status' || !current.adbRecovery);
}

function matchesConfirmation(value: ActionConfirmation, current: HubState | null): boolean {
  return !!current && current.project?.id === value.projectId && current.target?.serial === value.target.serial && current.target.packageName === value.target.packageName;
}

function focusCancel(): void {
  app.querySelector<HTMLElement>('[data-focus-key="button:Cancel"] button')?.focus({ preventScroll: true });
}

function focusPermissionAction(name: string): void {
  const root = Array.from(app.querySelectorAll<HTMLElement>('[data-permission-action]')).find((item) => item.dataset.permissionAction === name);
  root?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
}

function prepare(action: DestructiveAction): void {
  if (preparing || !allowed(state)) return;
  restartConfirmation = false;
  const version = ++confirmationVersion;
  preparing = true;
  render();
  void model.prepareDestructiveAction(action).then((value) => {
    if (version !== confirmationVersion) return;
    preparing = false;
    if (value && value.action === action && matchesConfirmation(value, state) && allowed(state) && surface !== 'status' && mode === 'target') {
      confirmation = value;
      render();
      focusCancel();
    } else render();
  }).catch(() => {
    if (version !== confirmationVersion) return;
    preparing = false;
    localError = 'Could not prepare this action. Try again.';
    render();
  });
}

function leaveLogcat(): void {
  logcat?.dispose();
  logcat = null;
  mode = 'target';
  render();
  app.querySelector<HTMLElement>('[data-focus-key="button:Logcat"] button')?.focus({ preventScroll: true });
}

function clearSearch(): void {
  deviceQuery = '';
  packageQuery = '';
}

function setDirectory(value: string | null): void {
  if (rawDirectory !== value) deepLinkDraft = '';
  rawDirectory = value;
  const next = value ? value.replace(/\\/g, '/').replace(/\/+$/, '') || '/' : null;
  if (directory !== undefined && directory !== next) {
    closeWifi();
    clearAppDetails();
    closePermissions();
    closeDeviceTools();
    resetConfirmation();
    restartConfirmation = false;
    clearSearch();
    projectId = null;
    contextVersion++;
  }
  directory = next;
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function button(parent: HTMLElement, label: string, onClick: () => void, disabled = false, loading = false, variant: 'default' | 'outline' | 'destructive' = 'outline'): void {
  const root = element('div');
  root.dataset.focusKey = `button:${label}`;
  parent.append(root);
  mountButton(root, { label, onClick, disabled, loading, size: 'sm', variant });
}

function invoke(action: () => Promise<void>): void {
  localError = '';
  void action().catch(() => {
    localError = 'Something went wrong. Try again.';
    render();
  });
}

function search(parent: HTMLElement, kind: 'device' | 'package'): void {
  const root = element('div', 'search');
  root.dataset.search = kind;
  parent.append(root);
  mountSearchField(root, {
    value: kind === 'device' ? deviceQuery : packageQuery,
    label: kind === 'device' ? 'Search devices' : 'Search apps',
    placeholder: kind === 'device' ? 'Search devices' : 'Search apps',
    onChange: (value) => {
      if (kind === 'device') deviceQuery = value;
      else packageQuery = value;
      render();
    },
  });
}

function option(parent: HTMLElement, title: string, detail: string, selected: boolean, disabled: boolean, onClick: () => void): void {
  const item = element('button', 'option');
  item.dataset.focusKey = `option:${title}:${detail}`;
  item.type = 'button';
  item.disabled = disabled;
  item.setAttribute('aria-pressed', String(selected));
  const content = element('span', 'option-content');
  content.append(element('span', 'option-title', title));
  if (detail) content.append(element('span', 'option-detail', detail));
  item.append(content);
  if (selected) item.append(element('span', 'check', '✓'));
  item.addEventListener('click', onClick);
  parent.append(item);
}

function openAddPopover(anchor: HTMLElement, applicationId: string): void {
  if (!popoversAvailable || !rawDirectory || surface !== 'panel' || !anchor.isConnected) return;
  const rect = anchor.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const id = `add-app-${Date.now()}-${Math.floor(Math.random() * 1000000)}`;
  activePopover = { id, anchor, applicationId, directory: rawDirectory, version: contextVersion };
  void host.openPopover({ id, anchor: { x: rect.x, y: rect.y, width: rect.width, height: rect.height }, width: 340, height: 320, side: 'bottom', focus: true, data: { kind: 'add-project-app', directory: rawDirectory, applicationId } }).catch(() => {
    if (activePopover?.id === id) activePopover = null;
    localError = 'Could not open Add to project on this host.'; render();
  });
}

function empty(parent: HTMLElement, text: string): void {
  parent.append(element('p', 'empty', text));
}

function recoveryBlocked(current: HubState | null): boolean {
  return !current || wifiBusy || !!current.adbRecovery || current.projectLoading || current.loadingDevices || current.loadingPackages || current.saving || !!current.running || preparing || !!confirmation;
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

function picker(parent: HTMLElement, current: HubState): void {
  const wrapper = element('section', 'picker');
  wrapper.setAttribute('aria-label', 'Choose target');
  const heading = element('div', 'section-heading');
  const label = element('div');
  label.append(element('h2', '', 'Choose a target'));
  label.append(element('p', '', 'Choose a device, then an installed app.'));
  heading.append(label);
  const recoveryBusy = !!current.adbRecovery;
  const blockedRecovery = recoveryBlocked(current);
  const headingActions = element('div', 'picker-heading-actions');
  button(headingActions, 'Refresh', () => invoke(() => model.refresh()), wifiBusy || current.projectLoading || current.loadingDevices || current.loadingPackages || current.saving || !!current.running || recoveryBusy, current.loadingDevices);
  button(headingActions, 'Restart ADB server', () => {
    if (recoveryBlocked(state)) return;
    restartConfirmation = true; render();
    app.querySelector<HTMLElement>('.recovery-confirmation [data-focus-key="button:Cancel"] button')?.focus({ preventScroll: true });
  }, blockedRecovery || restartConfirmation, current.adbRecovery === 'restart-server', 'destructive');
  heading.append(headingActions);
  wrapper.append(heading);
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
      if (!restartConfirmation || recoveryBlocked(state)) return;
      restartConfirmation = false;
      recoverAdb('restart-server');
    } });
    box.append(buttons); wrapper.append(box);
  }
  const grid = element('div', 'picker-grid');
  const devices = element('section', 'picker-column');
  devices.append(element('span', 'section-label', 'Device'));
  wifiForm(devices, current);
  if (current.devices.some((device) => device.state === 'offline')) {
    const recovery = element('div', 'device-recovery');
    button(recovery, 'Reconnect offline', () => recoverAdb('reconnect-offline'), blockedRecovery || restartConfirmation, current.adbRecovery === 'reconnect-offline');
    recovery.append(element('p', 'device-recovery-hint', 'Retries connections to all offline and unauthorized devices.'));
    devices.append(recovery);
  }
  if (current.devices.some((device) => device.state === 'unauthorized')) {
    devices.append(element('p', 'device-recovery-hint device-authorization-hint', 'Confirm the USB debugging prompt on your device.'));
  }
  search(devices, 'device');
  const deviceList = element('div', 'options');
  const query = deviceQuery.trim().toLocaleLowerCase();
  const filteredDevices = current.devices.filter((device) => `${device.label} ${device.serial} ${device.state}`.toLocaleLowerCase().includes(query));
  if (current.projectLoading) empty(deviceList, 'Loading project…');
  else if (!current.project) empty(deviceList, 'Open a project to choose a target.');
  else if (current.loadingDevices) empty(deviceList, 'Loading devices…');
  else if (!current.devices.length) empty(deviceList, 'No devices found. Connect a device and refresh.');
  else if (!filteredDevices.length) empty(deviceList, 'No devices match your search.');
  else for (const device of filteredDevices) {
    const ready = device.state === 'device';
    const detail = `${device.serial}${ready ? '' : ` · ${device.state}`}`;
    option(deviceList, device.label || device.serial, detail, current.selectedSerial === device.serial, !ready || current.saving || !!current.running || recoveryBusy, () => {
      packageQuery = '';
      invoke(() => model.selectDevice(device.serial));
    });
  }
  devices.append(deviceList);
  const packages = element('section', 'picker-column');
  packages.append(element('span', 'section-label', 'Installed app'));
  search(packages, 'package');
  const packageList = element('div', 'options');
  const packageFilter = packageQuery.trim().toLocaleLowerCase();
  const selectedDevice = current.devices.find((device) => device.serial === current.selectedSerial);
  const deviceReady = !!current.selectedSerial && selectedDevice?.state === 'device';
  const inventoryReady = deviceReady && current.packageInventoryReady && !current.loadingDevices && !current.loadingPackages;
  const installed = new Set(current.packages);
  const projectIds = new Set<string>();
  const projectApps = current.projectApps.filter((app) => {
    if (projectIds.has(app.applicationId)) return false;
    projectIds.add(app.applicationId);
    return true;
  });
  const matchesProject = projectApps.filter((app) => `${app.label} ${app.applicationId}`.toLocaleLowerCase().includes(packageFilter));
  const filteredPackages = [...installed].filter((name) => !projectIds.has(name) && name.toLocaleLowerCase().includes(packageFilter));
  if (current.projectAppsError) packages.append(element('p', 'project-apps-error', current.projectAppsError));
  const selectPackage = (name: string) => {
    invoke(() => model.selectPackage(name));
  };
  if (matchesProject.length) {
    packageList.append(element('div', 'options-heading', 'Project apps'));
    for (const app of matchesProject) {
      const available = inventoryReady && installed.has(app.applicationId);
      const status = available ? '' : inventoryReady ? 'Not installed' : !current.selectedSerial ? 'Choose a device' : current.loadingDevices || current.loadingPackages ? 'Checking…' : 'Availability unknown';
      const detail = `${app.applicationId}${status ? ` · ${status}` : ''}`;
      const selected = current.target?.serial === current.selectedSerial && current.target.packageName === app.applicationId;
      option(packageList, app.label, detail, selected, !available || current.saving || !!current.running || recoveryBusy, () => selectPackage(app.applicationId));
    }
  }
  if (inventoryReady && filteredPackages.length) {
    if (projectApps.length) packageList.append(element('div', 'options-heading', 'Other installed apps'));
    for (const name of filteredPackages) {
      const selected = current.target?.serial === current.selectedSerial && current.target.packageName === name;
      const row = element('div', 'installed-row');
      option(row, name, '', selected, current.saving || !!current.running || recoveryBusy, () => selectPackage(name));
      const add = element('button', 'add-project', 'Add');
      add.type = 'button'; add.setAttribute('aria-label', `Add ${name} to project`);
      add.title = popoversAvailable ? 'Add to project' : 'Add to project is unavailable on this host';
      add.dataset.addApp = name;
      add.dataset.focusKey = `add:${name}`;
      add.disabled = !popoversAvailable || !rawDirectory || !current.project || current.projectLoading || recoveryBusy;
      add.addEventListener('click', () => openAddPopover(add, name));
      row.append(add); packageList.append(row);
    }
  } else if (!matchesProject.length) {
    if (!current.project) empty(packageList, 'Open a project to choose an app.');
    else if (!current.selectedSerial) empty(packageList, 'Choose a device first.');
    else if (current.loadingDevices || current.loadingPackages) empty(packageList, 'Loading installed apps…');
    else if (!deviceReady) empty(packageList, 'This device is unavailable. Choose another device or refresh.');
    else if (!inventoryReady) empty(packageList, 'Installed apps are unavailable. Refresh to try again.');
    else if (!current.packages.length && !projectApps.length) empty(packageList, 'No installed apps found on this device.');
    else empty(packageList, 'No apps match your search.');
  }
  packages.append(packageList);
  grid.append(devices, packages);
  wrapper.append(grid);
  parent.append(wrapper);
}

function cancelRestart(): void {
  restartConfirmation = false;
  render();
  app.querySelector<HTMLElement>('.picker-heading-actions [data-focus-key="button:Restart ADB server"] button')?.focus({ preventScroll: true });
}

function recoverAdb(action: AdbRecovery): void {
  const current = state;
  if (!current || recoveryBlocked(current)) return;
  if (action === 'reconnect-offline' && !current.devices.some((device) => device.state === 'offline')) return;
  invoke(() => model.recoverAdb(action));
}

const quickActions: { action: Action; label: string }[] = [{ action: 'launch', label: 'Launch' }, { action: 'stop', label: 'Force stop' }, { action: 'restart', label: 'Restart' }];

function target(parent: HTMLElement, current: HubState): void {
  const card = element('section', 'target');
  const top = element('div', 'target-top');
  const text = element('div', 'target-title');
  text.append(element('div', 'target-package', current.target?.packageName ?? (current.projectLoading ? 'Loading project…' : 'No target selected')));
  if (current.target && appDetails && appDetailsKey === currentDetailsKey(current)) {
    text.append(element('div', 'target-version', `Version ${appDetails.versionName ?? 'unknown'} · code ${appDetails.versionCode ?? 'unknown'}`));
  }
  const targetDevice = current.devices.find((device) => device.serial === current.target?.serial);
  text.append(element('div', 'target-device', current.target ? `${targetDevice?.label || current.target.serial}${targetDevice?.label && targetDevice.label !== current.target.serial ? ` · ${current.target.serial}` : ''}` : current.project ? 'Choose a device and an app to get started.' : 'Open a project to get started.'));
  top.append(text);
  const checking = current.loadingDevices || current.loadingPackages;
  if (current.target) {
    const availability = element('span', `availability ${checking ? '' : current.targetAvailable ? 'available' : 'unavailable'}`);
    availability.append(element('span', 'dot'), document.createTextNode(checking ? 'Checking…' : current.targetAvailable ? 'Available' : 'Unavailable'));
    top.append(availability);
  }
  card.append(top);
  parent.append(card);
  const actions = element('div', 'actions');
  card.append(element('div', 'section-label control-label', 'App control'));
  const blocked = !current.project || !current.target || !current.targetAvailable || current.projectLoading || checking || current.saving || !!current.running || !!current.adbRecovery;
  for (const spec of quickActions) button(actions, spec.label, () => invoke(() => model.run(spec.action)), blocked, current.running === spec.action, spec.action === 'launch' ? 'default' : 'outline');
  const logcatAction = element('div', 'target-logcat');
  button(logcatAction, 'Logcat', () => { resetConfirmation(); mode = 'logcat'; render(); }, !!current.adbRecovery);
  actions.append(logcatAction);
  card.append(actions);
  const data = element('section', 'app-data');
  data.append(element('div', 'section-label', 'App data'));
  const destructive = element('div', 'data-action-buttons');
  button(destructive, 'Clear data', () => prepare('clear-data'), blocked || preparing || !!confirmation);
  button(destructive, 'Uninstall', () => prepare('uninstall'), blocked || preparing || !!confirmation);
  data.append(destructive);
  if (preparing) data.append(element('p', 'confirmation-hint', 'Checking target…'));
  if (confirmation) {
    const value = confirmation;
    const box = element('section', 'confirmation');
    box.setAttribute('role', 'group');
    box.setAttribute('aria-label', value.action === 'clear-data' ? 'Confirm clear data' : 'Confirm uninstall');
    const heading = element('h2', '', value.action === 'clear-data' ? 'Clear app data?' : 'Uninstall app?');
    const consequence = element('p', 'confirmation-hint', value.action === 'clear-data' ? 'This removes the app’s data for this Android user.' : 'This removes the app and its data for this Android user.');
    const device = current.devices.find((item) => item.serial === value.target.serial);
    const deviceName = device?.label && device.label !== value.target.serial ? `${device.label} · ${value.target.serial}` : value.target.serial;
    const identity = element('p', 'confirmation-identity', `${value.target.packageName}\n${deviceName}\nAndroid user ${value.userId}`);
    const buttons = element('div', 'confirmation-buttons');
    button(buttons, 'Cancel', () => { resetConfirmation(); render(); app.querySelector<HTMLElement>(`[data-focus-key="button:${value.action === 'clear-data' ? 'Clear data' : 'Uninstall'}"] button`)?.focus({ preventScroll: true }); });
    const confirmRoot = element('div');
    confirmRoot.dataset.focusKey = 'button:Confirm action';
    buttons.append(confirmRoot);
    mountButton(confirmRoot, { label: value.action === 'clear-data' ? 'Clear data' : 'Uninstall', size: 'sm', variant: 'destructive', disabled: blocked || !matchesConfirmation(value, current), onClick: () => {
      if (confirmation !== value || !matchesConfirmation(value, state) || !allowed(state) || mode !== 'target' || surface === 'status') return;
      resetConfirmation();
      render();
      invoke(() => model.run(value.action, value));
    } });
    box.append(heading, consequence, identity, buttons);
    data.append(box);
  }
  card.append(data);
  if (current.saving) card.append(element('p', 'action-hint', 'Saving target…'));
  else if (current.target && !current.targetAvailable && !checking) card.append(element('p', 'action-hint', 'Target unavailable. Reconnect the device and refresh, or choose another target.'));
}

function deepLinks(parent: HTMLElement, current: HubState): void {
  const section = element('section', 'deep-links');
  section.append(element('h2', '', 'Deep Links'));
  const description = element('p', 'deep-links-hint', 'Open a link in the current app.');
  section.append(description);
  const form = element('form', 'deep-links-form');
  const fieldRoot = element('div', 'deep-links-field'); fieldRoot.dataset.search = 'deep-link';
  const field = element('input', 'deep-links-input');
  field.type = 'text'; field.placeholder = 'https://… or app://…'; field.autocomplete = 'off';
  field.setAttribute('aria-label', 'Deep link'); field.value = deepLinkDraft;
  fieldRoot.append(field);
  const submitRoot = element('div');
  const openLink = () => {
    if (!allowed(state) || !deepLinkDraft.trim()) return;
    invoke(() => model.openDeepLink(deepLinkDraft));
  };
  const submit = mountButton(submitRoot, { label: 'Open in app', size: 'sm', variant: 'outline', disabled: !allowed(current) || !deepLinkDraft.trim(), loading: current.running === 'deep-link', onClick: openLink });
  field.addEventListener('input', () => { deepLinkDraft = field.value; submit.update({ disabled: !allowed(state) || !deepLinkDraft.trim() }); });
  field.addEventListener('keydown', (event) => { if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); openLink(); } });
  form.addEventListener('submit', (event) => event.preventDefault());
  form.append(fieldRoot, submitRoot); section.append(form); parent.append(section);
}

function permissionsEntry(parent: HTMLElement, current: HubState): void {
  const section = element('div', 'permissions-entry');
  const content = element('div', 'permissions-entry-copy');
  content.append(element('div', 'permissions-entry-title', 'Permissions'), element('div', 'permissions-entry-hint', 'Review access for this app'));
  section.append(content);
  button(section, 'View', openPermissions, !allowed(current));
  parent.append(section);
}

function appDetailsEntry(parent: HTMLElement, current: HubState): void {
  const section = element('div', 'permissions-entry');
  const content = element('div', 'permissions-entry-copy');
  content.append(element('div', 'permissions-entry-title', 'App details'), element('div', 'permissions-entry-hint', 'Version, SDK and components'));
  section.append(content);
  button(section, 'App details', () => {
    if (!allowed(state)) return;
    resetConfirmation(); mode = 'app-details'; render();
    app.querySelector<HTMLElement>('[data-focus-key="button:Back to target"] button')?.focus({ preventScroll: true });
    loadAppDetails();
  }, !allowed(current));
  parent.append(section);
}

function appDetailsPage(parent: HTMLElement, current: HubState): void {
  const page = element('section', 'app-details-page');
  const header = element('div', 'permissions-header');
  mountBackButton(header, () => { mode = 'target'; render(); app.querySelector<HTMLElement>('[data-focus-key="button:App details"] button')?.focus({ preventScroll: true }); });
  header.append(element('h1', '', 'App details')); page.append(header);
  const source = element('div', 'permissions-source');
  source.append(element('strong', '', current.target?.packageName ?? 'No target selected'));
  if (current.target) {
    const device = current.devices.find((item) => item.serial === current.target?.serial);
    source.append(element('div', 'permissions-subtitle', device?.label && device.label !== current.target.serial ? `${device.label} · ${current.target.serial}` : current.target.serial));
  }
  page.append(source);
  const controls = element('div', 'permissions-actions');
  button(controls, 'Refresh', () => loadAppDetails(true), appDetailsLoading || !allowed(current), appDetailsLoading);
  page.append(controls);
  if (appDetailsLoading) page.append(element('p', 'permissions-empty', 'Loading app details…'));
  else if (!appDetails) page.append(element('p', 'permissions-empty', 'App details are unavailable. Try Refresh.'));
  else {
    const info = element('div', 'app-details-info');
    const rows: [string, string][] = [
      ['Version', appDetails.versionName ?? 'Unavailable'], ['Version code', appDetails.versionCode ?? 'Unavailable'],
      ['Minimum SDK', appDetails.minSdk === null ? 'Unavailable' : String(appDetails.minSdk)],
      ['Target SDK', appDetails.targetSdk === null ? 'Unavailable' : String(appDetails.targetSdk)],
    ];
    for (const [label, value] of rows) {
      const row = element('div', 'app-details-info-row'); row.append(element('span', '', label), element('span', '', value)); info.append(row);
    }
    page.append(info);
    if (!appDetails.components) page.append(element('p', 'permissions-empty', 'Component information is unavailable on this device.'));
    else for (const [label, items] of Object.entries(appDetails.components)) {
      const group = element('section', 'app-details-group');
      const title = label.charAt(0).toUpperCase() + label.slice(1);
      group.append(element('h2', '', title));
      if (!items.length) group.append(element('p', 'app-details-empty', 'None reported.'));
      else {
        const list = element('ul', 'app-details-list');
        for (const item of items) list.append(element('li', '', item));
        group.append(list);
      }
      page.append(group);
    }
  }
  parent.append(page);
}

function deviceToolsEntry(parent: HTMLElement, current: HubState): void {
  const device = current.devices.find((item) => item.serial === current.selectedSerial);
  const enabled = !!current.project && !current.projectLoading && !current.loadingDevices && !current.adbRecovery && device?.state === 'device';
  const section = element('div', 'permissions-entry');
  const content = element('div', 'permissions-entry-copy');
  content.append(element('div', 'permissions-entry-title', 'Device tools'), element('div', 'permissions-entry-hint', enabled ? 'Screenshot and APK installation' : 'Choose an available device'));
  section.append(content);
  button(section, 'Device tools', openDeviceTools, !enabled);
  parent.append(section);
}

function permissionsPage(parent: HTMLElement, current: HubState): void {
  const page = element('section', 'permissions-page');
  const header = element('div', 'permissions-header');
  mountBackButton(header, () => { closePermissions(); render(); app.querySelector<HTMLElement>('[data-focus-key="button:View"] button')?.focus({ preventScroll: true }); });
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
  const actions = element('div', 'permissions-actions');
  button(actions, 'Reload', loadPermissions, permissionLoading || !allowed(current), permissionLoading);
  button(actions, 'Open system settings', () => {
    const snapshot = permissionSnapshot;
    if (!snapshot || permissionLoading || !permissionTargetMatches(state) || !allowed(state)) return;
    invoke(() => model.openPermissionSettings(snapshot));
  }, permissionLoading || !permissionSnapshot || !allowed(current));
  page.append(actions);
  const note = element('p', 'permissions-note', 'Unknown means the status could not be determined; it does not mean access was denied. Other system controls may also affect access.');
  page.append(note);
  const results = element('div', 'permissions-results');
  results.setAttribute('aria-label', 'App permissions');
  if (permissionLoading) results.append(element('p', 'permissions-empty', permissionChanging ? 'Updating permission…' : 'Loading permissions…'));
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
        if (permissionSnapshot !== snapshot || !permissionTargetMatches(state) || !allowed(state) || permissionLoading) return;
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
        if (permissionConfirmation !== pending || permissionSnapshot !== pending.snapshot || !permissionTargetMatches(state) || !allowed(state) || permissionLoading) return;
        const version = ++permissionRequest;
        permissionConfirmation = null; permissionLoading = true; permissionChanging = true; render();
        void model.changePermission(pending.snapshot, pending.name, pending.change).catch(() => {}).finally(() => {
          if (version !== permissionRequest || mode !== 'permissions' || !permissionTargetMatches(state)) return;
          permissionLoading = false; permissionChanging = false;
          if (allowed(state)) loadPermissions(); else { permissionSnapshot = null; render(); }
        });
      } });
      box.append(actions); results.append(box);
    }
  }
  page.append(results); parent.append(page);
}

function statusTarget(parent: HTMLElement, current: HubState): void {
  const serial = current.selectedSerial;
  const device = current.devices.find((item) => item.serial === serial);
  const deviceReady = !!serial && device?.state === 'device';
  const inventoryReady = deviceReady && current.packageInventoryReady && !current.loadingDevices && !current.loadingPackages;
  const selected = current.target?.serial === serial ? current.target.packageName : null;
  const isProjectApp = !!selected && current.projectApps.some((item) => item.applicationId === selected);
  const selector = element('div', 'status-selector');
  const trigger = element('button', 'status-trigger');
  trigger.type = 'button'; trigger.dataset.focusKey = 'project-app-select';
  trigger.setAttribute('role', 'combobox');
  trigger.setAttribute('aria-label', 'Project app'); trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', String(selectorOpen)); trigger.setAttribute('aria-controls', 'project-app-list');
  const selectedApp = current.projectApps.find((item) => item.applicationId === selected);
  trigger.append(element('span', 'status-trigger-label', selectedApp?.label ?? 'Choose project app'), element('span', 'status-chevron', selectorOpen ? '▴' : '▾'));
  trigger.title = selectedApp?.label ?? 'Choose project app';
  trigger.disabled = !current.project || current.projectLoading || !current.projectApps.length || current.saving || !!current.running;
  if (trigger.disabled && selectorOpen) { selectorOpen = false; selectorIndex = -1; trigger.setAttribute('aria-expanded', 'false'); trigger.lastElementChild!.textContent = '▾'; }
  selector.append(trigger);
  const seen = new Set<string>();
  const choices: { id: string; label: string; disabled: boolean; detail: string }[] = [];
  for (const item of current.projectApps) {
    if (seen.has(item.applicationId)) continue;
    seen.add(item.applicationId);
    const installed = inventoryReady && current.packages.includes(item.applicationId);
    const status = installed ? '' : inventoryReady ? ' · Not installed' : ' · Availability unknown';
    choices.push({ id: item.applicationId, label: item.label, detail: `${item.applicationId}${status}`, disabled: !installed });
  }
  const choose = (value: string) => {
    const latest = state;
    const ready = !!latest?.selectedSerial && latest.devices.some((item) => item.serial === latest.selectedSerial && item.state === 'device');
    if (!latest?.project || latest.projectLoading || !ready || !latest.packageInventoryReady || latest.loadingDevices || latest.loadingPackages || latest.saving || latest.running || !latest.projectApps.some((item) => item.applicationId === value) || !latest.packages.includes(value)) return;
    const restoreFocus = selector.contains(document.activeElement);
    selectorOpen = false; selectorIndex = -1;
    render();
    if (restoreFocus) app.querySelector<HTMLButtonElement>('[data-focus-key="project-app-select"]')?.focus({ preventScroll: true });
    localError = '';
    void model.selectPackage(value).catch(() => {
      localError = 'Something went wrong. Try again.';
      render();
    }).finally(() => {
      if (restoreFocus && surface === 'status' && document.activeElement === document.body) {
        app.querySelector<HTMLButtonElement>('[data-focus-key="project-app-select"]:not(:disabled)')?.focus({ preventScroll: true });
      }
    });
  };
  trigger.addEventListener('click', (event) => { event.stopPropagation(); selectorOpen = !selectorOpen; selectorIndex = choices.findIndex((item) => item.id === selected && !item.disabled); render(); });
  trigger.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && selectorOpen) { event.preventDefault(); event.stopPropagation(); selectorOpen = false; selectorIndex = -1; render(); return; }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault(); selectorOpen = true;
      const enabled = choices.map((item, index) => item.disabled ? -1 : index).filter((index) => index >= 0);
      if (enabled.length) {
        const position = enabled.indexOf(selectorIndex);
        selectorIndex = enabled[position < 0 ? (event.key === 'ArrowDown' ? 0 : enabled.length - 1) : (position + (event.key === 'ArrowDown' ? 1 : -1) + enabled.length) % enabled.length]!;
      }
      render(); return;
    }
    if (event.key === 'Enter' && selectorOpen && selectorIndex >= 0) { event.preventDefault(); const choice = choices[selectorIndex]; if (choice && !choice.disabled) choose(choice.id); }
  });
  if (selectorOpen && !trigger.disabled) {
    const list = element('div', 'status-options'); list.id = 'project-app-list'; list.setAttribute('role', 'listbox'); list.setAttribute('aria-label', 'Project apps');
    choices.forEach((item, index) => {
      const choice = element('button', 'status-option'); choice.type = 'button'; choice.id = `project-app-option-${index}`;
      choice.setAttribute('role', 'option'); choice.setAttribute('aria-selected', String(item.id === selected)); choice.disabled = item.disabled; choice.tabIndex = -1;
      if (index === selectorIndex) choice.classList.add('highlighted');
      const content = element('span', 'status-option-content'); content.append(element('span', 'status-option-label', item.label), element('span', 'status-option-detail', item.detail));
      choice.append(content); if (item.id === selected) choice.append(element('span', 'check', '✓'));
      choice.addEventListener('click', (event) => { event.stopPropagation(); choose(item.id); }); list.append(choice);
    });
    if (selectorIndex >= 0) trigger.setAttribute('aria-activedescendant', `project-app-option-${selectorIndex}`);
    selector.append(list);
  }
  parent.append(selector);
  const deviceText = serial ? `${device?.label && device.label !== serial ? `${device.label} · ` : ''}${serial}` : 'No device selected';
  parent.append(element('p', 'status-device', deviceText));
  if (statusDetailsEligible(current) && appDetails && appDetailsKey === currentDetailsKey(current)) {
    const parts = [appDetails.versionName ? `Version ${appDetails.versionName}` : '', appDetails.versionCode ? `code ${appDetails.versionCode}` : ''].filter(Boolean);
    if (parts.length) parent.append(element('p', 'status-version', parts.join(' · ')));
  }
  if (!current.projectApps.length) parent.append(element('p', 'status-help', 'No project apps configured. Open ADB Hub to choose a target.'));
  else if (!deviceReady) parent.append(element('p', 'status-help', 'Choose an available device in ADB Hub.'));
  else if (!inventoryReady) parent.append(element('p', 'status-help', current.loadingDevices || current.loadingPackages ? 'Checking installed apps…' : 'Check installed apps in ADB Hub.'));
  else if (!isProjectApp) parent.append(element('p', 'status-help', 'Choose a project app.'));
  const blocked = !allowed(current) || !inventoryReady || !isProjectApp || !selected || !current.packages.includes(selected);
  const actions = element('div', 'actions');
  for (const spec of quickActions) button(actions, spec.label, () => {
    const now = state;
    const target = now?.target;
    if (!now || !target || !allowed(now) || now.selectedSerial !== target.serial || !now.packageInventoryReady || now.loadingDevices || now.loadingPackages || !now.devices.some((item) => item.serial === target.serial && item.state === 'device') || !now.projectApps.some((item) => item.applicationId === target.packageName) || !now.packages.includes(target.packageName)) return;
    invoke(() => model.run(spec.action));
  }, !!blocked, current.running === spec.action, spec.action === 'launch' ? 'default' : 'outline');
  parent.append(actions);
}

function render(): void {
  if (!state) return;
  if (wifiOpen && (surface !== 'panel' || mode !== 'target')) closeWifi();
  if (activePopover && !activePopover.anchor.isConnected) retirePopover();
  if (surface !== 'status' && mode === 'logcat') {
    if (!logcat) {
      logcat = new LogcatView(host, state, leaveLogcat, deviceStorage);
      logcat.mount(app);
    } else logcat.updateTarget(state);
    return;
  }
  if (surface !== 'status' && mode === 'device-tools' && deviceTools) {
    deviceTools.mount(app);
    return;
  }
  const focused = document.activeElement instanceof HTMLElement && app.contains(document.activeElement) ? document.activeElement : null;
  const active = focused instanceof HTMLInputElement ? focused : null;
  const searchKind = active?.closest<HTMLElement>('[data-search]')?.dataset.search;
  const wifiField = active?.dataset.wifiField;
  const focusKey = focused?.closest<HTMLElement>('[data-focus-key]')?.dataset.focusKey;
  const selectionStart = active?.selectionStart ?? null;
  const selectionEnd = active?.selectionEnd ?? null;
  const current = state;
  const compact = surface === 'status';
  const page = element('div', compact ? 'status' : 'panel');
  if (!compact && (mode === 'permissions' || mode === 'app-details')) {
    if (mode === 'permissions') permissionsPage(page, current);
    else appDetailsPage(page, current);
    app.replaceChildren(page);
    if (focusKey) {
      const wrapper = Array.from(app.querySelectorAll<HTMLElement>('[data-focus-key]')).find((node) => node.dataset.focusKey === focusKey);
      const next = wrapper?.querySelector<HTMLButtonElement>('button');
      if (next && !next.disabled) next.focus({ preventScroll: true });
    }
    return;
  }
  if (compact) statusTarget(page, current);
  else target(page, current);
  const notice = localError ? { tone: 'error' as const, text: localError } : current.notice;
  if (notice) {
    const root = element('div', 'notice');
    root.setAttribute('role', notice.tone === 'error' ? 'alert' : 'status');
    page.append(root);
    mountBanner(root, { tone: notice.tone, title: notice.text });
  }
  if (!compact) { appDetailsEntry(page, current); permissionsEntry(page, current); deviceToolsEntry(page, current); deepLinks(page, current); picker(page, current); }
  if (activePopover) retirePopover();
  app.replaceChildren(page);
  if (wifiField) {
    const next = app.querySelector<HTMLInputElement>(`[data-wifi-field="${wifiField}"]`);
    if (next && !next.disabled) {
      next.focus({ preventScroll: true });
      if (selectionStart !== null && selectionEnd !== null) next.setSelectionRange(selectionStart, selectionEnd);
    }
  } else if (searchKind) {
    const next = app.querySelector<HTMLInputElement>(`[data-search="${searchKind}"] input`);
    if (next) {
      next.focus({ preventScroll: true });
      if (selectionStart !== null && selectionEnd !== null) next.setSelectionRange(selectionStart, selectionEnd);
    }
  } else if (focusKey) {
    const wrapper = Array.from(app.querySelectorAll<HTMLElement>('[data-focus-key]')).find((node) => node.dataset.focusKey === focusKey);
    const next = wrapper?.matches('button, summary, select') ? wrapper : wrapper?.querySelector<HTMLElement>('button');
    if (next && !((next instanceof HTMLButtonElement || next instanceof HTMLSelectElement) && next.disabled)) next.focus({ preventScroll: true });
    else if (!next && focusKey.startsWith('add:')) app.querySelector<HTMLInputElement>('[data-search="package"] input')?.focus({ preventScroll: true });
  }
  if (compact && selectorOpen && selectorIndex >= 0) app.querySelector<HTMLElement>(`#project-app-option-${selectorIndex}`)?.scrollIntoView({ block: 'nearest' });
  measure();
  if (!activePopover) loadAppDetails();
}

function measure(): void {
  if (surface !== 'status') return;
  requestAnimationFrame(() => {
    const height = Math.max(24, Math.min(480, Math.ceil(app.scrollHeight)));
    if (height !== lastHeight) {
      lastHeight = height;
      void host.setHeight(height).catch(() => {});
    }
  });
}

app.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && restartConfirmation && surface !== 'status' && mode === 'target') {
    event.preventDefault(); event.stopPropagation(); cancelRestart(); return;
  }
  if (event.key === 'Escape' && permissionConfirmation && mode === 'permissions') {
    const name = permissionConfirmation.name;
    event.preventDefault(); event.stopPropagation(); permissionConfirmation = null; render(); focusPermissionAction(name); return;
  }
  if (event.key === 'Escape' && confirmation && surface !== 'status' && mode === 'target') {
    const key = confirmation.action === 'clear-data' ? 'Clear data' : 'Uninstall';
    event.preventDefault(); event.stopPropagation(); resetConfirmation(); render();
    app.querySelector<HTMLElement>(`[data-focus-key="button:${key}"] button`)?.focus({ preventScroll: true });
  }
});
document.addEventListener('click', (event) => {
  if (selectorOpen && surface === 'status' && event.target instanceof Node && event.target.isConnected && !app.querySelector('.status-selector')?.contains(event.target)) {
    selectorOpen = false; selectorIndex = -1; render();
  }
});

host.onReady((ready) => {
  applyHostReady(ready, document.documentElement);
  const previousSurface = surface;
  surface = ready.surface;
  if (surface === 'popover') {
    if (wifiOpen) closeWifi();
    if (!childInitialized) { childInitialized = true; childDirectory = ready.directory; mountProjectPopover(host, app, ready); }
    else if (ready.directory !== childDirectory) void host.close().catch(() => {});
    return;
  }
  setDirectory(ready.directory);
  popoversAvailable = ready.features?.popovers === true;
  if (surface === 'status') { resetConfirmation(); restartConfirmation = false; closePermissions(); closeDeviceTools(); if (previousSurface !== 'status') clearAppDetails(); }
  deviceStorage = ready.features?.deviceStorage === true;
  if (surface === 'status' && logcat) { logcat.dispose(); logcat = null; mode = 'target'; }
  else logcat?.reconnect();
  lastHeight = 0;
  if (!started) {
    started = true;
    model.subscribe((next) => {
      if (state && state.project?.id !== next.project?.id && wifiOpen) closeWifi();
      if (mode === 'permissions' && !permissionTargetMatches(next)) closePermissions();
      if (state && (state.project?.id !== next.project?.id || state.target?.serial !== next.target?.serial || state.target?.packageName !== next.target?.packageName)) deepLinkDraft = '';
      if (confirmation && !matchesConfirmation(confirmation, next)) resetConfirmation();
      if (preparing && state && (state.project?.id !== next.project?.id || state.target?.serial !== next.target?.serial || state.target?.packageName !== next.target?.packageName)) resetConfirmation();
      if (next.project && next.project.id !== confirmedProjectId) {
        if (confirmedProjectId !== null && mode === 'logcat') { logcat?.dispose(); logcat = null; mode = 'target'; }
        confirmedProjectId = next.project.id;
      }
      if (next.project && projectId !== next.project.id) {
        if (projectId !== null) { closeWifi(); clearSearch(); contextVersion++; }
        projectId = next.project.id;
      }
      const sameContext = state?.project?.id === next.project?.id && state?.target?.serial === next.target?.serial && state?.target?.packageName === next.target?.packageName;
      if (!sameContext || !next.targetAvailable) clearAppDetails();
      state = next;
      if (mode === 'device-tools' && !deviceTools?.isCurrent()) closeDeviceTools();
      if (activePopover && sameContext) deferredRender = true;
      else render();
    });
    model.start();
  } else render();
});
host.onDirectory((next) => { if (surface !== 'popover') setDirectory(next); });
host.onPopoverClosed((event) => {
  const active = activePopover;
  if (!active || active.id !== event.id) return;
  activePopover = null;
  reconcilePopover(active);
  if (deferredRender) { deferredRender = false; render(); }
  if (event.reason === 'closed' || event.reason === 'escape') {
    const anchor = active.anchor.isConnected ? active.anchor : Array.from(app.querySelectorAll<HTMLElement>('[data-add-app]')).find((node) => node.dataset.addApp === active.applicationId);
    anchor?.focus({ preventScroll: true });
  }
});
app.addEventListener('scroll', retirePopover, true);
window.addEventListener('resize', retirePopover);
if (typeof ResizeObserver !== 'undefined') new ResizeObserver(measure).observe(app);
