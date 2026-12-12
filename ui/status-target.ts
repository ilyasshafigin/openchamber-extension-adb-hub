import type { HubState } from '../shared/model';
import type { Action, AppDetails } from '../shared/protocol';

export function statusDetailsEligible(current: HubState | null): boolean {
  const target = current?.target;
  return !!current?.project && !current.projectLoading && !!target && current.targetAvailable &&
    current.selectedSerial === target.serial && current.packageInventoryReady && !current.loadingDevices && !current.loadingPackages && !current.saving &&
    current.devices.some((device) => device.serial === target.serial && device.state === 'device') &&
    current.projectApps.some((app) => app.applicationId === target.packageName) && current.packages.includes(target.packageName);
}

interface StatusTargetOptions {
  app: HTMLElement;
  getState: () => HubState | null;
  isStatus: () => boolean;
  allowed: (current: HubState | null) => boolean;
  render: () => void;
  select: (value: string, selector: HTMLElement) => void;
  run: (action: Action) => void;
  element: <K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string) => HTMLElementTagNameMap[K];
  button: (parent: HTMLElement, label: string, onClick: () => void, disabled?: boolean, loading?: boolean, variant?: 'default' | 'outline' | 'destructive') => void;
  quickActions: { action: Action; label: string }[];
}

export function createStatusTarget(options: StatusTargetOptions) {
  const { app, getState, isStatus, allowed, render, select, run, element, button, quickActions } = options;
  let selectorOpen = false;
  let selectorIndex = -1;

  function resetSelector(): void {
    selectorOpen = false;
    selectorIndex = -1;
  }

  function mount(parent: HTMLElement, current: HubState, details: AppDetails | null): void {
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
      const latest = getState();
      const ready = !!latest?.selectedSerial && latest.devices.some((item) => item.serial === latest.selectedSerial && item.state === 'device');
      if (!latest?.project || latest.projectLoading || !ready || !latest.packageInventoryReady || latest.loadingDevices || latest.loadingPackages || latest.saving || latest.running || !latest.projectApps.some((item) => item.applicationId === value) || !latest.packages.includes(value)) return;
      selectorOpen = false; selectorIndex = -1;
      select(value, selector);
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
    if (statusDetailsEligible(current) && details) {
      const parts = [details.versionName ? `Version ${details.versionName}` : '', details.versionCode ? `code ${details.versionCode}` : ''].filter(Boolean);
      if (parts.length) parent.append(element('p', 'status-version', parts.join(' · ')));
    }
    if (!current.projectApps.length) parent.append(element('p', 'status-help', 'No project apps configured. Open ADB Hub to choose a target.'));
    else if (!deviceReady) parent.append(element('p', 'status-help', 'Choose an available device in ADB Hub.'));
    else if (!inventoryReady) parent.append(element('p', 'status-help', current.loadingDevices || current.loadingPackages ? 'Checking installed apps…' : 'Check installed apps in ADB Hub.'));
    else if (!isProjectApp) parent.append(element('p', 'status-help', 'Choose a project app.'));
    const blocked = !allowed(current) || !inventoryReady || !isProjectApp || !selected || !current.packages.includes(selected);
    const actions = element('div', 'actions');
    for (const spec of quickActions) button(actions, spec.label, () => {
      const now = getState();
      const target = now?.target;
      if (!now || !target || !allowed(now) || now.selectedSerial !== target.serial || !now.packageInventoryReady || now.loadingDevices || now.loadingPackages || !now.devices.some((item) => item.serial === target.serial && item.state === 'device') || !now.projectApps.some((item) => item.applicationId === target.packageName) || !now.packages.includes(target.packageName)) return;
      run(spec.action);
    }, !!blocked, current.running === spec.action, spec.action === 'launch' ? 'default' : 'outline');
    parent.append(actions);
  }

  function outsideClick(event: MouseEvent): void {
    if (selectorOpen && isStatus() && event.target instanceof Node && event.target.isConnected && !app.querySelector('.status-selector')?.contains(event.target)) {
      selectorOpen = false; selectorIndex = -1; render();
    }
  }

  function highlightedId(): string | null {
    return selectorOpen && selectorIndex >= 0 ? `project-app-option-${selectorIndex}` : null;
  }

  return { mount, outsideClick, highlightedId, resetSelector };
}
