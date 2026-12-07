import { HostRequestError, type GuestProject, type GuestProjectsSnapshot, type GuestRequest, type HostClient, type ToastRequest } from '@openchamber/sdk';
import { PACKAGES_CHANGED, PROJECT_APPS_CHANGED, SELECTION_CHANGED, readTransportSnapshot, type Action, type ActionConfirmation, type AdbRecovery, type AppDetails, type DestructiveAction, type Device, type PermissionChange, type PermissionSnapshot, type Target, type TransportSnapshot } from './protocol';
import { parseProjectApps, type ProjectApp } from './project-apps';

type Host = Pick<HostClient, 'onReady' | 'onDirectory' | 'onProjects' | 'listProjects' | 'listWorktrees' | 'onServiceEvent' | 'storage' | 'serviceRequest' | 'toast' | 'readFile'>;
type Notice = { tone: 'error' | 'info'; text: string };
export interface HubState {
  project: { id: string; name: string } | null;
  projectLoading: boolean;
  projectApps: ProjectApp[];
  projectAppsError: string | null;
  devices: Device[];
  packages: string[];
  packageInventoryReady: boolean;
  target: Target | null;
  selectedSerial: string | null;
  loadingDevices: boolean;
  loadingPackages: boolean;
  saving: boolean;
  running: Action | 'deep-link' | 'permission-settings' | 'permission-change' | null;
  adbRecovery: AdbRecovery | null;
  notice: Notice | null;
  targetAvailable: boolean;
}

const storageScope = { scope: 'device' } as const;
const initialState = (): HubState => ({
  project: null, projectLoading: true, projectApps: [], projectAppsError: null, devices: [], packages: [], packageInventoryReady: false, target: null, selectedSerial: null,
  loadingDevices: false, loadingPackages: false, saving: false, running: null, adbRecovery: null, notice: null, targetAvailable: false,
});
const storageKey = (id: string) => `target:${id}`;
const directoryKey = (directory: string) => directory.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
const sameTarget = (a: Target | null, b: Target | null) => a?.serial === b?.serial && a?.packageName === b?.packageName;
const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const readTarget = (value: unknown): Target | null => record(value) && typeof value.serial === 'string' && typeof value.packageName === 'string'
  ? { serial: value.serial, packageName: value.packageName } : null;
const online = (devices: Device[], serial: string | null) => devices.some(device => device.serial === serial && device.state === 'device');

export class HubModel {
  private state = initialState();
  private listeners = new Set<(state: HubState) => void>();
  private directory: string | null | undefined;
  private projects: GuestProjectsSnapshot | null = null;
  private deviceStorage = false;
  private started = false;
  private hostReady = false;
  private projectsSubscribed = false;
  private projectTimer: ReturnType<typeof setTimeout> | undefined;
  private context = 0;
  private resolution = 0;
  private storageRead = 0;
  private packageRead = 0;
  private discoveryRead = 0;
  private successfulDiscovery = 0;
  private projectAppsRead = 0;
  private targetVersion = 0;
  private confirmations = new WeakMap<ActionConfirmation, { context: number; action: DestructiveAction; projectId: string; target: Target; snapshot: TransportSnapshot }>();
  private permissionSnapshots = new WeakMap<PermissionSnapshot, { context: number; targetVersion: number; projectId: string; target: Target; userId: number; changes: { name: string; change: PermissionChange }[] }>();

  constructor(private readonly host: Host, private readonly projectWaitMs = 8000) {}

  subscribe(listener: (state: HubState) => void): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => { this.listeners.delete(listener); };
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.host.onServiceEvent(({ topic }) => {
      if (topic === SELECTION_CHANGED && !this.state.saving) void this.restore();
      if (topic === PACKAGES_CHANGED) void this.refresh();
      if (topic === PROJECT_APPS_CHANGED) void this.reloadProjectApps();
    });
    this.host.onDirectory(directory => this.onDirectory(directory));
    this.host.onReady(ready => {
      this.hostReady = true;
      this.deviceStorage = ready.features?.deviceStorage === true;
      this.onDirectory(ready.directory);
      this.observeProjects();
    });
  }

  private observeProjects(): void {
    if (!this.hostReady || !this.directory || this.projectsSubscribed) return;
    this.projectsSubscribed = true;
    void this.host.onProjects(projects => {
      this.projects = projects;
      void this.resolveProject();
    }).catch(() => {
      this.projectsSubscribed = false;
      if (this.directory) this.projectUnavailable('Could not read OpenChamber projects. Check ADB Hub permissions in Settings → Extensions, then click Refresh.');
    });
  }

  private projectUnavailable(text: string): void {
    this.update({ projectLoading: false, notice: { tone: 'error', text } });
  }

  private update(patch: Partial<HubState>): void {
    if ('target' in patch && !sameTarget(this.state.target, patch.target ?? null)) this.targetVersion++;
    this.state = { ...this.state, ...patch };
    if (!this.state.projectLoading) {
      clearTimeout(this.projectTimer);
      this.projectTimer = undefined;
    } else if (this.projectTimer === undefined) {
      this.projectTimer = setTimeout(() => {
        this.projectUnavailable('OpenChamber did not finish loading projects. Click Refresh to try again.');
      }, this.projectWaitMs);
    }
    for (const listener of this.listeners) listener(this.state);
  }

  private onDirectory(directory: string | null): void {
    const next = directory ? directoryKey(directory) : null;
    if (next === this.directory) return;
    this.directory = next;
    this.context++;
    this.update({ ...initialState(), adbRecovery: this.state.adbRecovery, projectLoading: next !== null });
    this.observeProjects();
    void this.resolveProject();
  }

  private async resolveProject(): Promise<void> {
    const { directory, projects, context } = this;
    const request = ++this.resolution;
    if (!directory || !projects || projects.state === 'loading') return;
    try {
      if (projects.state === 'error') throw new Error('Could not read OpenChamber projects. Click Refresh to try again.');
      let project: GuestProject | undefined = projects.projects.find(item => directoryKey(item.directory) === directory);
      let worktreesIncomplete = false;
      if (!project) {
        const worktrees = await Promise.allSettled(projects.projects.map(item => this.host.listWorktrees(item.id)));
        worktreesIncomplete = worktrees.some(result => result.status === 'rejected' || result.value.state !== 'ready');
        const matches = projects.projects.filter((_, index) => {
          const result = worktrees[index];
          return result?.status === 'fulfilled' && result.value.worktrees.some(tree =>
            tree.status === 'ready' && directoryKey(tree.directory) === directory);
        });
        if (matches.length === 1) project = matches[0];
      }
      if (context !== this.context || request !== this.resolution) return;
      if (!project) {
        const currentProjectMissing = this.state.project && !projects.projects.some(item => item.id === this.state.project?.id);
        if (worktreesIncomplete && this.state.project && !currentProjectMissing) return;
        const notice: Notice = worktreesIncomplete
          ? { tone: 'error', text: 'Could not read OpenChamber worktrees. Click Refresh to try again.' }
          : { tone: 'info', text: 'This folder is not a known project or worktree. Open an OpenChamber project or reopen the panel.' };
        if (this.state.project) {
          this.context++;
          this.update({ ...initialState(), adbRecovery: this.state.adbRecovery, projectLoading: false, notice });
          return;
        }
        this.update({ projectLoading: false, notice });
        return;
      }
      if (this.state.project?.id === project.id) {
        if (this.state.project.name !== project.name) this.update({ project });
        return;
      }
      if (this.state.project) {
        this.context++;
        this.update({ ...initialState(), adbRecovery: this.state.adbRecovery, project, projectLoading: false, notice: null });
      } else {
        this.update({ project, projectLoading: false, notice: null });
      }
      void this.reloadProjectApps();
      if (!this.deviceStorage) {
        this.update({ notice: { tone: 'error', text: 'This OpenChamber host does not support local target storage.' } });
        return;
      }
      await this.restore(true);
    } catch (error) {
      if (context === this.context && request === this.resolution) this.fail(error, { projectLoading: false });
    }
  }

  private async restore(discover = false): Promise<void> {
    if (!this.deviceStorage || !this.state.project) return;
    const { context } = this;
    const request = ++this.storageRead;
    try {
      const target = readTarget(await this.host.storage.get(storageKey(this.state.project.id), storageScope));
      if (context !== this.context || request !== this.storageRead) return;
      const changed = !sameTarget(this.state.target, target);
      if (changed) this.update({ target, selectedSerial: target?.serial ?? null, targetAvailable: false, packages: [], packageInventoryReady: false, notice: null });
      if (changed || discover) await this.refresh(!discover);
    } catch (error) {
      if (context === this.context && request === this.storageRead) this.fail(error, { targetAvailable: false });
    }
  }

  async reloadProjectApps(): Promise<void> {
    const { context } = this;
    const projectId = this.state.project?.id;
    if (!projectId) return;
    const request = ++this.projectAppsRead;
    try {
      const { content } = await this.host.readFile('.openchamber/adb-hub.json');
      const projectApps = parseProjectApps(content);
      if (context === this.context && request === this.projectAppsRead && this.state.project?.id === projectId) {
        this.update({ projectApps, projectAppsError: null });
      }
    } catch (error) {
      if (context !== this.context || request !== this.projectAppsRead || this.state.project?.id !== projectId) return;
      const missing = error instanceof HostRequestError && error.code === 'NOT_FOUND';
      this.update({ projectApps: [], projectAppsError: missing ? null : `Could not load .openchamber/adb-hub.json: ${error instanceof Error ? error.message : 'Unknown error.'}` });
    }
  }

  async refresh(reloadProjectApps = true): Promise<void> {
    if (this.state.adbRecovery) return;
    if (!this.state.project) {
      if (!this.directory || this.state.projectLoading) return;
      this.update({ projectLoading: true, notice: null });
      if (!this.projectsSubscribed) { this.observeProjects(); return; }
      const { context, projects } = this;
      try {
        const latest = await this.host.listProjects();
        if (context !== this.context || this.projects !== projects) return;
        this.projects = latest;
        await this.resolveProject();
      } catch {
        if (context === this.context && this.projects === projects) this.projectUnavailable('Could not read OpenChamber projects. Click Refresh to try again.');
      }
      return;
    }
    if (reloadProjectApps) void this.reloadProjectApps();
    if (!this.deviceStorage || this.state.loadingDevices || this.state.saving) return;
    const { context } = this;
    const discovery = ++this.discoveryRead;
    this.packageRead++;
    this.update({ loadingDevices: true, loadingPackages: false, packages: [], packageInventoryReady: false, targetAvailable: false, notice: null });
    try {
      const response = await this.request({ method: 'GET', path: '/devices' });
      if (context !== this.context || discovery !== this.discoveryRead) return;
      const devices = response.devices as Device[];
      this.successfulDiscovery = discovery;
      const available = devices.filter(device => device.state === 'device');
      const selectedSerial = this.state.selectedSerial ?? this.state.target?.serial ?? (available.length === 1 ? available[0].serial : null);
      this.update({ devices, selectedSerial, loadingDevices: false });
      const target = this.state.target;
      if (selectedSerial && online(devices, selectedSerial)) await this.loadPackages(selectedSerial);
      if (context === this.context && discovery === this.discoveryRead && target && target.serial !== selectedSerial && online(devices, target.serial)) {
        const response = await this.request({ method: 'GET', path: '/packages', query: { serial: target.serial } });
        if (context === this.context && discovery === this.discoveryRead && sameTarget(this.state.target, target)) {
          this.update({ targetAvailable: (response.packages as string[]).includes(target.packageName) });
        }
      }
    } catch (error) {
      if (context === this.context && discovery === this.discoveryRead) this.fail(error, this.state.loadingDevices ? { devices: [], loadingDevices: false } : {});
    }
  }

  async refreshWifiDevices(): Promise<Device[] | null> {
    const context = this.context;
    const previous = this.successfulDiscovery;
    await this.refresh();
    return context === this.context && this.successfulDiscovery !== previous && this.successfulDiscovery === this.discoveryRead
      ? this.state.devices : null;
  }

  async recoverAdb(action: AdbRecovery): Promise<void> {
    if ((action !== 'restart-server' && action !== 'reconnect-offline') || this.state.adbRecovery || this.state.loadingDevices || this.state.loadingPackages || this.state.saving || this.state.running || this.state.projectLoading) return;
    this.discoveryRead++;
    this.packageRead++;
    this.update({ adbRecovery: action, packages: [], packageInventoryReady: false, targetAvailable: false, notice: null });
    let success = false;
    try {
      await this.request({ method: 'POST', path: `/adb/${action}`, body: '{}' });
      success = true;
    } catch (error) {
      this.fail(error, { devices: [] });
    } finally {
      this.update({ adbRecovery: null });
    }
    if (success) await this.refresh();
  }

  async selectDevice(serial: string): Promise<void> {
    if (!this.state.project || this.state.loadingDevices || this.state.saving || this.state.running || !online(this.state.devices, serial)) return;
    this.update({ selectedSerial: serial, packages: [], packageInventoryReady: false, notice: null });
    await this.loadPackages(serial);
  }

  private async loadPackages(serial: string): Promise<void> {
    const { context } = this;
    const request = ++this.packageRead;
    this.update({ loadingPackages: true, packageInventoryReady: false });
    try {
      const response = await this.request({ method: 'GET', path: '/packages', query: { serial } });
      if (context !== this.context || request !== this.packageRead) return;
      const packages = response.packages as string[];
      const { target } = this.state;
      this.update({ packages, loadingPackages: false, packageInventoryReady: true, ...(target?.serial === serial ? { targetAvailable: packages.includes(target.packageName) } : {}) });
    } catch (error) {
      if (context === this.context && request === this.packageRead) {
        this.fail(error, { loadingPackages: false, packageInventoryReady: false, ...(this.state.target?.serial === serial ? { targetAvailable: false } : {}) });
      }
    }
  }

  async selectPackage(packageName: string): Promise<void> {
    const { project, selectedSerial, packages, loadingPackages, saving, running } = this.state;
    if (!project || !this.deviceStorage || !selectedSerial || loadingPackages || saving || running || !packages.includes(packageName)) return;
    const target = { serial: selectedSerial, packageName };
    if (sameTarget(target, this.state.target)) return;
    const { context } = this;
    this.storageRead++;
    this.update({ saving: true, notice: null });
    try {
      await this.host.storage.set(storageKey(project.id), target, storageScope);
      if (context === this.context) this.update({ target, targetAvailable: true, saving: false });
      // Other open frames reload their own profile's selection; no target leaves storage in the event.
      void this.request({ method: 'POST', path: '/selection-changed' }).catch(() => {});
    } catch (error) {
      if (context === this.context) this.fail(error, { saving: false });
    }
  }

  async prepareDestructiveAction(action: DestructiveAction): Promise<ActionConfirmation | null> {
    const { project, target, targetAvailable, saving, running } = this.state;
    if (!project || !target || !targetAvailable || saving || running) return null;
    const { context } = this;
    const snapshot = { ...target };
    try {
      const response = await this.request({ method: 'GET', path: '/action-target', query: snapshot });
      if (context !== this.context || this.state.project?.id !== project.id || !sameTarget(this.state.target, snapshot) || !this.state.targetAvailable) return null;
      const transport = readTransportSnapshot(response);
      if (!transport) throw new Error('Could not verify the ADB target. Try again.');
      const confirmation: ActionConfirmation = { action, projectId: project.id, target: { ...snapshot }, ...transport };
      this.confirmations.set(confirmation, { context, action, projectId: project.id, target: snapshot, snapshot: transport });
      return confirmation;
    } catch (error) {
      if (context === this.context && this.state.project?.id === project.id && sameTarget(this.state.target, snapshot)) {
        await this.notify({ kind: 'error', message: error instanceof Error ? error.message : 'Could not determine the Android user. Try again.' });
      }
      return null;
    }
  }

  async run(action: Action, confirmation?: ActionConfirmation): Promise<void> {
    const { project, target, targetAvailable, saving, running } = this.state;
    if (!project || !target || !targetAvailable || saving || running) return;
    const { context } = this;
    const destructive = action === 'clear-data' || action === 'uninstall';
    const issued = confirmation && this.confirmations.get(confirmation);
    if (destructive && (!confirmation || !issued || issued.context !== context || issued.action !== action ||
      issued.projectId !== project.id || confirmation.action !== action || confirmation.projectId !== project.id ||
      !sameTarget(issued.target, target) || !sameTarget(confirmation.target, target) ||
      confirmation.userId !== issued.snapshot.userId || confirmation.transportId !== issued.snapshot.transportId ||
      confirmation.generation !== issued.snapshot.generation)) return;
    if (destructive && confirmation) this.confirmations.delete(confirmation);
    this.update({ running: action, notice: null });
    try {
      const saved = readTarget(await this.host.storage.get(storageKey(project.id), storageScope));
      if (context !== this.context) return;
      if (!sameTarget(saved, target) || !sameTarget(this.state.target, target)) {
        await this.restore();
        if (context === this.context) await this.notify({ kind: 'info', message: 'The target changed. Check it before running the action again.' });
        return;
      }
      await this.request({ method: 'POST', path: '/actions', body: JSON.stringify({ action, ...target, ...(destructive ? { snapshot: issued!.snapshot } : {}) }) });
      if (context === this.context && sameTarget(this.state.target, target)) {
        if (action === 'uninstall') this.update({ targetAvailable: false });
        const result = { launch: 'Launched', stop: 'Stopped', restart: 'Restarted', 'clear-data': 'Cleared data for', uninstall: 'Uninstalled' }[action];
        await this.notify({ kind: 'success', message: `${result} ${target.packageName}${destructive ? ` for Android user ${issued!.snapshot.userId}` : ''}.` });
      }
    } catch (error) {
      if (context === this.context && sameTarget(this.state.target, target)) {
        const noLongerAvailable = error instanceof Error && /^(Device is not ready|Package is not installed)/.test(error.message);
        if (noLongerAvailable) this.update({ targetAvailable: false });
        await this.notify({ kind: 'error', message: error instanceof Error ? error.message : 'Could not run the command. Try again.' });
      }
    } finally {
      if (context === this.context) this.update({ running: null });
    }
  }

  async readAppDetails(): Promise<AppDetails | null> {
    const { project, target, targetAvailable, loadingDevices, loadingPackages, saving, running } = this.state;
    if (!project || !target || !targetAvailable || loadingDevices || loadingPackages || saving || running) return null;
    const { context, targetVersion } = this;
    const snapshot = { ...target };
    const current = () => context === this.context && targetVersion === this.targetVersion && this.state.project?.id === project.id &&
      sameTarget(this.state.target, snapshot) && this.state.targetAvailable && !this.state.loadingDevices &&
      !this.state.loadingPackages && !this.state.saving && !this.state.running;
    try {
      const response = await this.request({ method: 'GET', path: '/app-details', query: snapshot });
      if (!current()) return null;
      const text = (value: unknown): value is string | null => value === null || (typeof value === 'string' && value.length > 0 && value.length <= 1024);
      const sdk = (value: unknown): value is number | null => value === null || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 10000);
      const list = (value: unknown): value is string[] => Array.isArray(value) && value.length <= 10000 && value.every(item => typeof item === 'string' && item.length > 0 && item.length <= 1024);
      const components = response.components;
      if (!text(response.versionName) || !text(response.versionCode) || !sdk(response.minSdk) || !sdk(response.targetSdk) ||
        !(components === null || (record(components) && list(components.activities) && list(components.services) && list(components.receivers) && list(components.providers)))) return null;
      return { versionName: response.versionName, versionCode: response.versionCode, minSdk: response.minSdk, targetSdk: response.targetSdk,
        components: components === null ? null : { activities: [...components.activities as string[]], services: [...components.services as string[]], receivers: [...components.receivers as string[]], providers: [...components.providers as string[]] } };
    } catch {
      return null;
    }
  }

  async readPermissions(): Promise<PermissionSnapshot | null> {
    const { project, target, targetAvailable, loadingDevices, loadingPackages, saving, running } = this.state;
    if (!project || !target || !targetAvailable || loadingDevices || loadingPackages || saving || running) return null;
    const { context, targetVersion } = this;
    const targetSnapshot = { ...target };
    const current = () => context === this.context && targetVersion === this.targetVersion && this.state.project?.id === project.id &&
      sameTarget(this.state.target, targetSnapshot) && this.state.targetAvailable && !this.state.loadingDevices &&
      !this.state.loadingPackages && !this.state.saving && !this.state.running;
    try {
      const response = await this.request({ method: 'GET', path: '/permissions', query: targetSnapshot });
      if (!current()) return null;
      if (typeof response.userId !== 'number' || !Number.isSafeInteger(response.userId) || response.userId < 0 ||
        !Array.isArray(response.permissions) || !response.permissions.every((entry: unknown) => record(entry) &&
          typeof entry.name === 'string' && entry.name.length > 0 &&
          (entry.status === 'granted' || entry.status === 'not-granted' || entry.status === 'unknown'))) {
        throw new Error('Invalid permissions response');
      }
      const snapshot: PermissionSnapshot = { userId: response.userId, permissions: response.permissions.map(entry => ({
        name: entry.name, status: entry.status,
        ...((entry.status === 'granted' && entry.change === 'revoke') || (entry.status === 'not-granted' && entry.change === 'grant') ? { change: entry.change } : {}),
      })) };
      const changes = snapshot.permissions.flatMap(entry => entry.change ? [{ name: entry.name, change: entry.change }] : []);
      this.permissionSnapshots.set(snapshot, { context, targetVersion, projectId: project.id, target: targetSnapshot, userId: snapshot.userId, changes });
      return snapshot;
    } catch {
      if (current()) await this.notify({ kind: 'error', message: 'Could not load permissions. Check the target and try again.' });
      return null;
    }
  }

  async openPermissionSettings(snapshot: PermissionSnapshot): Promise<void> {
    const { project, target, targetAvailable, loadingDevices, loadingPackages, saving, running } = this.state;
    const issued = snapshot && this.permissionSnapshots.get(snapshot);
    if (!project || !target || !targetAvailable || loadingDevices || loadingPackages || saving || running || !issued ||
      issued.context !== this.context || issued.targetVersion !== this.targetVersion || issued.projectId !== project.id ||
      !sameTarget(issued.target, target) || snapshot.userId !== issued.userId) return;
    const { context, targetVersion } = issued;
    this.update({ running: 'permission-settings', notice: null });
    try {
      const saved = readTarget(await this.host.storage.get(storageKey(project.id), storageScope));
      if (context !== this.context || this.state.project?.id !== project.id || targetVersion !== this.targetVersion) return;
      if (!sameTarget(saved, issued.target) || !sameTarget(this.state.target, issued.target)) {
        await this.restore();
        if (context === this.context) await this.notify({ kind: 'info', message: 'The target changed. Check it before opening permission settings again.' });
        return;
      }
      if (!this.state.targetAvailable || this.state.loadingDevices || this.state.loadingPackages) return;
      await this.request({ method: 'POST', path: '/permissions/settings', body: JSON.stringify({ ...issued.target, userId: issued.userId }) });
      if (context === this.context && targetVersion === this.targetVersion && this.state.project?.id === project.id && sameTarget(this.state.target, issued.target)) {
        await this.notify({ kind: 'success', message: `Opened permission settings for ${issued.target.packageName}.` });
      }
    } catch {
      if (context === this.context && targetVersion === this.targetVersion && this.state.project?.id === project.id && sameTarget(this.state.target, issued.target)) {
        await this.notify({ kind: 'error', message: 'Could not open permission settings. Check the target and try again.' });
      }
    } finally {
      if (context === this.context) this.update({ running: null });
    }
  }

  async changePermission(snapshot: PermissionSnapshot, permission: string, change: PermissionChange): Promise<void> {
    const { project, target, targetAvailable, loadingDevices, loadingPackages, saving, running } = this.state;
    const issued = snapshot && this.permissionSnapshots.get(snapshot);
    if (!project || !target || !targetAvailable || loadingDevices || loadingPackages || saving || running || !issued ||
      issued.context !== this.context || issued.targetVersion !== this.targetVersion || issued.projectId !== project.id ||
      !sameTarget(issued.target, target) || snapshot.userId !== issued.userId ||
      !issued.changes.some(entry => entry.name === permission && entry.change === change)) return;
    const { context, targetVersion } = issued;
    this.update({ running: 'permission-change', notice: null });
    try {
      const saved = readTarget(await this.host.storage.get(storageKey(project.id), storageScope));
      if (context !== this.context || this.state.project?.id !== project.id || targetVersion !== this.targetVersion) return;
      if (!sameTarget(saved, issued.target) || !sameTarget(this.state.target, issued.target)) {
        await this.restore();
        if (context === this.context) await this.notify({ kind: 'info', message: 'The target changed. Check it and reload permissions before trying again.' });
        return;
      }
      if (!this.state.targetAvailable || this.state.loadingDevices || this.state.loadingPackages) return;
      await this.request({ method: 'POST', path: '/permissions/change', body: JSON.stringify({ ...issued.target, userId: issued.userId, permission, change }) });
      if (context === this.context && targetVersion === this.targetVersion && this.state.project?.id === project.id && sameTarget(this.state.target, issued.target)) {
        await this.notify({ kind: 'success', message: 'Permission changed. Reload permissions to see the current status.' });
      }
    } catch {
      if (context === this.context && targetVersion === this.targetVersion && this.state.project?.id === project.id && sameTarget(this.state.target, issued.target)) {
        await this.notify({ kind: 'error', message: 'Could not change permission. Reload permissions and try again.' });
      }
    } finally {
      if (context === this.context) this.update({ running: null });
    }
  }

  async openDeepLink(url: string): Promise<void> {
    const { project, target, targetAvailable, saving, running } = this.state;
    if (!project || !target || !targetAvailable || saving || running) return;
    if (!url.trim() || url.length > 4096) {
      await this.notify({ kind: 'error', message: 'Enter a link of at most 4096 characters.' });
      return;
    }
    const { context } = this;
    const snapshot = { ...target };
    this.update({ running: 'deep-link', notice: null });
    try {
      const saved = readTarget(await this.host.storage.get(storageKey(project.id), storageScope));
      if (context !== this.context || this.state.project?.id !== project.id) return;
      if (!sameTarget(saved, snapshot) || !sameTarget(this.state.target, snapshot)) {
        await this.restore();
        if (context === this.context) await this.notify({ kind: 'info', message: 'The target changed. Check it before opening the link again.' });
        return;
      }
      if (!this.state.targetAvailable) return;
      await this.request({ method: 'POST', path: '/deep-links/open', body: JSON.stringify({ ...snapshot, url }) });
      if (context === this.context && this.state.project?.id === project.id && sameTarget(this.state.target, snapshot)) {
        await this.notify({ kind: 'success', message: `Opened link in ${snapshot.packageName}.` });
      }
    } catch (error) {
      if (context === this.context && this.state.project?.id === project.id && sameTarget(this.state.target, snapshot)) {
        const message = error instanceof Error ? error.message : '';
        const unavailable = /^(Device is not ready|Package is not installed)/.test(message);
        if (unavailable) this.update({ targetAvailable: false });
        await this.notify({ kind: 'error', message: unavailable ? 'Device or package is no longer available. Refresh and try again.' : 'Could not open the link. Check the link and target, then try again.' });
      }
    } finally {
      if (context === this.context) this.update({ running: null });
    }
  }

  private async notify(toast: ToastRequest): Promise<void> {
    await this.host.toast(toast).catch(() => {});
  }

  private fail(error: unknown, patch: Partial<HubState>): void {
    this.update({ ...patch, notice: { tone: 'error', text: error instanceof Error ? error.message : 'Something went wrong. Try again.' } });
  }

  private async request(request: GuestRequest): Promise<Record<string, unknown>> {
    const response = await this.host.serviceRequest(request);
    let value: unknown;
    try { value = JSON.parse(response.body); } catch { throw new Error('ADB Hub did not respond. Try again.'); }
    if (response.status < 200 || response.status >= 300 || !record(value)) {
      throw new Error(record(value) && typeof value.message === 'string' ? value.message : 'ADB Hub did not respond. Try again.');
    }
    return value;
  }
}
