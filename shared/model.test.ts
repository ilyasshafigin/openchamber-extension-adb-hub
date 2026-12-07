import { expect, test } from 'bun:test';
import { HostRequestError, requestedGuestCapabilities } from '@openchamber/sdk';
import type { GuestProjectsSnapshot, GuestRequest, GuestStorageOptions, HostReadyContext, JsonValue, ToastRequest } from '@openchamber/sdk';
import { parseManifestJson } from '@openchamber/sdk/schemas';
import manifest from '../package.json';
import { HubModel, type HubState } from './model';
import { PACKAGES_CHANGED, PROJECT_APPS_CHANGED, SELECTION_CHANGED, type Device } from './protocol';

const projects: GuestProjectsSnapshot = { kind: 'projects', state: 'ready', projects: [
  { id: 'market', name: 'Market', directory: '/projects/market' },
  { id: 'finance', name: 'Finance', directory: '/projects/finance' },
] };
const market = { serial: 'phone', packageName: 'com.example.market' };
const finance = { serial: 'emu', packageName: 'com.example.finance' };
const transport = { userId: 10, transportId: '7', generation: '123e4567-e89b-42d3-a456-426614174000' };

function setup(overrides: { onProjects?: ConstructorParameters<typeof HubModel>[0]['onProjects']; listWorktrees?: ConstructorParameters<typeof HubModel>[0]['listWorktrees']; readFile?: ConstructorParameters<typeof HubModel>[0]['readFile']; projectWaitMs?: number; actionError?: string; deepLinkError?: string; actionTarget?: () => Promise<unknown>; appDetails?: () => Promise<unknown>; permissions?: () => Promise<unknown>; permissionSettingsError?: string; permissionChangeError?: string; recovery?: () => Promise<void> } = {}) {
  const persisted = new Map<string, JsonValue>();
  const actions: unknown[] = [];
  const toasts: ToastRequest[] = [];
  const requests: GuestRequest[] = [];
  let devices: Device[] = [{ serial: 'phone', label: 'Phone', state: 'device' }, { serial: 'emu', label: 'Emulator', state: 'device' }];
  const eventListeners: ((event: { topic: string; data: JsonValue }) => void)[] = [];
  let beforeRead: (() => Promise<void>) | undefined;
  const fixture = (directory: string) => {
    let onDirectory: ((directory: string | null) => void) | undefined;
    const model = new HubModel({
      onReady(listener) { listener({ directory, features: { deviceStorage: true } } as HostReadyContext); return () => {}; },
      onDirectory(listener) { onDirectory = listener; return () => {}; },
      onProjects: overrides.onProjects ?? (async listener => { listener(projects); return () => {}; }),
      async listProjects() { return projects; },
      listWorktrees: overrides.listWorktrees ?? (async id => { return { kind: 'worktrees', projectId: id, state: 'ready', worktrees: id === 'market' ? [
        { directory: '/worktrees/market-topic', branch: 'topic', name: 'topic', status: 'ready' },
      ] : [] }; }),
      onServiceEvent(listener) { eventListeners.push(listener); return () => {}; },
      readFile: overrides.readFile ?? (async () => { throw new HostRequestError('NOT_FOUND', 'Not found'); }),
      async toast(notification) { toasts.push(notification); },
      storage: {
        async get(key, options) { expect(options).toEqual({ scope: 'device' }); await beforeRead?.(); return persisted.get(key); },
        async set(key, value, options?: GuestStorageOptions) { expect(options).toEqual({ scope: 'device' }); persisted.set(key, value); },
        async delete(key) { persisted.delete(key); },
        async keys() { return [...persisted.keys()]; },
      },
      async serviceRequest(request: GuestRequest) {
        requests.push(request);
        if (request.path.startsWith('/adb/')) {
          try { await overrides.recovery?.(); }
          catch (error) { return { status: 400, body: JSON.stringify({ message: (error as Error).message }) }; }
        }
        if (request.path === '/app-details') {
          try { return { status: 200, body: JSON.stringify(await overrides.appDetails?.()) }; }
          catch (error) { return { status: 400, body: JSON.stringify({ message: (error as Error).message }) }; }
        }
        if (request.path === '/permissions') {
          try { return { status: 200, body: JSON.stringify(await (overrides.permissions?.() ?? Promise.resolve({ userId: 10, permissions: [{ name: 'android.permission.CAMERA', status: 'granted' }] }))) }; }
          catch (error) { return { status: 400, body: JSON.stringify({ message: (error as Error).message }) }; }
        }
        if (request.path === '/permissions/settings' && overrides.permissionSettingsError) return { status: 400, body: JSON.stringify({ message: overrides.permissionSettingsError }) };
        if (request.path === '/permissions/change' && overrides.permissionChangeError) return { status: 400, body: JSON.stringify({ message: overrides.permissionChangeError }) };
        if (request.path === '/action-target') {
          try { return { status: 200, body: JSON.stringify(await (overrides.actionTarget?.() ?? Promise.resolve(transport))) }; }
          catch (error) { return { status: 400, body: JSON.stringify({ message: (error as Error).message }) }; }
        }
        if (request.path === '/actions') {
          actions.push(JSON.parse(request.body!));
          if (overrides.actionError) return { status: 400, body: JSON.stringify({ message: overrides.actionError }) };
        }
        if (request.path === '/deep-links/open' && overrides.deepLinkError) return { status: 400, body: JSON.stringify({ message: overrides.deepLinkError }) };
        if (request.path === '/selection-changed') for (const listener of eventListeners) listener({ topic: SELECTION_CHANGED, data: null });
        const payload = request.path === '/devices' ? { devices } : request.path === '/packages'
          ? { packages: [request.query?.serial === 'phone' ? market.packageName : finance.packageName] } : { ok: true };
        return { status: 200, body: JSON.stringify(payload), contentType: 'application/json' };
      },
    }, overrides.projectWaitMs);
    let state!: HubState;
    model.subscribe(next => { state = next; });
    model.start();
    return { model, state: () => state, switchTo: (path: string) => onDirectory?.(path) };
  };
  return { persisted, actions, toasts, requests, fixture, emit: (topic: string) => { for (const listener of eventListeners) listener({ topic, data: null }); }, setDevices: (next: Device[]) => { devices = next; }, beforeRead: (callback?: () => Promise<void>) => { beforeRead = callback; } };
}

function when(model: HubModel, predicate: (state: HubState) => boolean): Promise<HubState> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { unsubscribe(); reject(new Error('Expected state did not arrive')); }, 500);
    const unsubscribe = model.subscribe(state => {
      if (predicate(state)) queueMicrotask(() => { clearTimeout(timer); unsubscribe(); resolve(state); });
    });
  });
}

test('the SDK recognizes the permission required to read projects', () => {
  const parsed = parseManifestJson(JSON.stringify(manifest));
  if (!parsed.ok) throw new Error('Invalid extension manifest');
  expect(requestedGuestCapabilities(parsed.manifest.contributes)).toContain('sessions');
});

test('a rejected project subscription is retried when switching directories', async () => {
  let attempts = 0;
  const env = setup({ async onProjects(listener) {
    if (++attempts === 1) throw new Error('NOT_GRANTED');
    listener(projects);
    return () => {};
  } });
  env.persisted.set('target:finance', finance);
  const hub = env.fixture('/projects/market');
  expect((await when(hub.model, state => !state.projectLoading)).notice?.text).toContain('permissions');
  hub.switchTo('/projects/finance');
  expect((await when(hub.model, state => state.targetAvailable)).target).toEqual(finance);
  expect(attempts).toBe(2);
});

test('an unresolved project list leaves loading and can be refreshed', async () => {
  const env = setup({ projectWaitMs: 10, async onProjects(listener) {
    listener({ ...projects, state: 'loading', projects: [] });
    return () => {};
  } });
  env.persisted.set('target:market', market);
  const hub = env.fixture('/projects/market');
  expect((await when(hub.model, state => !state.projectLoading)).notice?.text).toContain('Click Refresh');
  await hub.model.refresh();
  expect((await when(hub.model, state => state.targetAvailable)).target).toEqual(market);
});

test('restores one selection per project and sends only the active worktree or project target', async () => {
  const env = setup();
  env.persisted.set('target:market', market);
  env.persisted.set('target:finance', finance);
  const hub = env.fixture('/worktrees/market-topic');
  expect((await when(hub.model, state => state.targetAvailable)).target).toEqual(market);
  await hub.model.run('restart');
  hub.switchTo('/projects/finance');
  expect(hub.state().target).toBeNull();
  expect((await when(hub.model, state => state.targetAvailable)).target).toEqual(finance);
  await hub.model.run('restart');
  hub.switchTo('/projects/market');
  expect((await when(hub.model, state => state.targetAvailable)).target).toEqual(market);
  expect(env.actions).toEqual([{ action: 'restart', ...market }, { action: 'restart', ...finance }]);
});

test('a project disappearing in the same directory resets state and invalidates pending actions and confirmations', async () => {
  let emit!: (snapshot: GuestProjectsSnapshot) => void;
  const env = setup({ async onProjects(listener) { emit = listener; listener(projects); return () => {}; } });
  env.persisted.set('target:market', market);
  const hub = env.fixture('/projects/market');
  await when(hub.model, state => state.targetAvailable);
  const confirmation = await hub.model.prepareDestructiveAction('uninstall');
  const delayed = Promise.withResolvers<void>();
  env.beforeRead(() => delayed.promise);
  const pending = hub.model.run('launch');
  emit({ ...projects, projects: [] });
  const removed = await when(hub.model, state => state.project === null);
  expect(removed).toMatchObject({ project: null, target: null, targetAvailable: false, devices: [], packages: [], running: null,
    projectLoading: false, notice: { tone: 'info', text: 'This folder is not a known project or worktree. Open an OpenChamber project or reopen the panel.' } });
  delayed.resolve();
  await pending;
  env.beforeRead();
  await hub.model.run('launch');
  emit(projects);
  await when(hub.model, state => state.targetAvailable);
  await hub.model.run('uninstall', confirmation!);
  expect(env.actions).toEqual([]);
  expect(env.persisted.get('target:market')).toEqual(market);
});

test('transient project and worktree failures do not prove a worktree disappeared', async () => {
  let emit!: (snapshot: GuestProjectsSnapshot) => void;
  let worktreeState: 'ready' | 'loading' | 'error' | 'rejected' = 'ready';
  let worktreeRemoved = false;
  let inventoryCalled: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  let calls = 0;
  const env = setup({
    async onProjects(listener) { emit = listener; listener(projects); return () => {}; },
    async listWorktrees(id) {
      if (++calls === 2) inventoryCalled?.resolve();
      if (worktreeState === 'rejected') throw new Error('unavailable');
      return { kind: 'worktrees', projectId: id, state: worktreeState, worktrees: worktreeState === 'ready' && !worktreeRemoved && id === 'market'
        ? [{ directory: '/worktrees/market-topic', branch: 'topic', name: 'topic', status: 'ready' }] : [] };
    },
  });
  env.persisted.set('target:market', market);
  const hub = env.fixture('/worktrees/market-topic');
  await when(hub.model, state => state.targetAvailable);
  emit({ ...projects, state: 'loading', projects: [] });
  expect(hub.state().project?.id).toBe('market');
  emit({ ...projects, state: 'error', projects: [] });
  expect(hub.state().project?.id).toBe('market');
  for (const state of ['loading', 'error', 'rejected'] as const) {
    worktreeState = state;
    const before = hub.state();
    calls = 0;
    inventoryCalled = Promise.withResolvers<void>();
    emit(projects);
    await inventoryCalled.promise;
    for (let i = 0; i < 4; i++) await Promise.resolve();
    expect(hub.state()).toBe(before);
    expect(hub.state().project?.id).toBe('market');
    expect(hub.state().target).toEqual(market);
  }
  worktreeState = 'ready';
  worktreeRemoved = true;
  emit(projects);
  await when(hub.model, state => state.project === null);
});

test('an absent owner is cleared even if another project worktree lookup fails', async () => {
  let emit!: (snapshot: GuestProjectsSnapshot) => void;
  let failFinance = false;
  const env = setup({
    async onProjects(listener) { emit = listener; listener(projects); return () => {}; },
    async listWorktrees(id) {
      if (id === 'finance' && failFinance) throw new Error('unavailable');
      return { kind: 'worktrees', projectId: id, state: 'ready', worktrees: id === 'market'
        ? [{ directory: '/worktrees/market-topic', branch: 'topic', name: 'topic', status: 'ready' }] : [] };
    },
  });
  env.persisted.set('target:market', market);
  const hub = env.fixture('/worktrees/market-topic');
  await when(hub.model, state => state.targetAvailable);
  failFinance = true;
  emit({ ...projects, projects: projects.projects.filter(project => project.id !== 'market') });
  const state = await when(hub.model, current => current.project === null);
  expect(state.target).toBeNull();
  expect(state.targetAvailable).toBe(false);
  expect(state.notice?.text).toBe('Could not read OpenChamber worktrees. Click Refresh to try again.');
  await hub.model.run('launch');
  expect(env.actions).toEqual([]);
});

test('an unbound folder reports incomplete worktrees and Refresh retries resolution', async () => {
  let fail = true;
  const env = setup({ async listWorktrees(id) {
    if (fail) throw new Error('unavailable');
    return { kind: 'worktrees', projectId: id, state: 'ready', worktrees: id === 'market'
      ? [{ directory: '/worktrees/market-topic', branch: 'topic', name: 'topic', status: 'ready' }] : [] };
  } });
  env.persisted.set('target:market', market);
  const hub = env.fixture('/worktrees/market-topic');
  expect((await when(hub.model, state => !state.projectLoading)).notice?.text).toBe('Could not read OpenChamber worktrees. Click Refresh to try again.');
  fail = false;
  await hub.model.refresh();
  expect((await when(hub.model, state => state.targetAvailable)).target).toEqual(market);
});

test('a different owner in the same directory never publishes the previous target', async () => {
  let emit!: (snapshot: GuestProjectsSnapshot) => void;
  let owner = 'market';
  const env = setup({
    async onProjects(listener) { emit = listener; listener(projects); return () => {}; },
    async listWorktrees(id) {
      return { kind: 'worktrees', projectId: id, state: 'ready', worktrees: id === owner
        ? [{ directory: '/worktrees/market-topic', branch: 'topic', name: 'topic', status: 'ready' }] : [] };
    },
  });
  env.persisted.set('target:market', market);
  env.persisted.set('target:finance', finance);
  const hub = env.fixture('/worktrees/market-topic');
  await when(hub.model, state => state.targetAvailable);
  const delayed = Promise.withResolvers<void>();
  env.beforeRead(() => delayed.promise);
  owner = 'finance';
  emit(projects);
  const state = await when(hub.model, current => current.project?.id === 'finance');
  expect(state.target).toBeNull();
  expect(state.targetAvailable).toBe(false);
  expect(state.devices).toEqual([]);
  await hub.model.run('launch');
  expect(env.actions).toEqual([]);
  delayed.resolve();
  env.beforeRead();
  expect((await when(hub.model, current => current.targetAvailable)).target).toEqual(finance);
});

test('project disappearance preserves an ongoing ADB recovery', async () => {
  let emit!: (snapshot: GuestProjectsSnapshot) => void;
  const delayed = Promise.withResolvers<void>();
  const env = setup({ async onProjects(listener) { emit = listener; listener(projects); return () => {}; }, recovery: () => delayed.promise });
  env.persisted.set('target:market', market);
  const hub = env.fixture('/projects/market');
  await when(hub.model, state => state.targetAvailable);
  const pending = hub.model.recoverAdb('restart-server');
  emit({ ...projects, projects: [] });
  const removed = await when(hub.model, state => state.project === null);
  expect(removed.adbRecovery).toBe('restart-server');
  delayed.resolve();
  await pending;
  expect(hub.state().adbRecovery).toBeNull();
});

test('reports command success through the host without an inline notice', async () => {
  const env = setup();
  env.persisted.set('target:market', market);
  const hub = env.fixture('/projects/market');
  await when(hub.model, state => state.targetAvailable);
  await hub.model.run('launch');
  expect(env.toasts).toEqual([{ kind: 'success', message: `Launched ${market.packageName}.` }]);
  expect(hub.state().notice).toBeNull();
});

test('Wi-Fi verification uses fresh discovery and does not reuse devices during recovery', async () => {
  const deferred = Promise.withResolvers<void>();
  const env = setup({ recovery: () => deferred.promise });
  env.persisted.set('target:market', market);
  const hub = env.fixture('/projects/market');
  await when(hub.model, state => state.targetAvailable);
  const devices = [{ serial: '192.0.2.1:5555', label: 'Wi-Fi', state: 'device' }];
  env.setDevices(devices);
  expect(await hub.model.refreshWifiDevices()).toEqual(devices);
  expect(hub.state().selectedSerial).toBe('phone');
  const pending = hub.model.recoverAdb('restart-server');
  expect(await hub.model.refreshWifiDevices()).toBeNull();
  deferred.resolve();
  await pending;
});

test('recovery preserves selection, suppresses duplicate discovery, and refreshes after success', async () => {
  const deferred = Promise.withResolvers<void>();
  const env = setup({ recovery: () => deferred.promise });
  env.persisted.set('target:market', market);
  const hub = env.fixture('/projects/market');
  await when(hub.model, state => state.targetAvailable);
  const before = env.requests.length;
  const pending = hub.model.recoverAdb('restart-server');
  expect(hub.state().adbRecovery).toBe('restart-server');
  expect(hub.state().targetAvailable).toBe(false);
  await hub.model.refresh();
  await hub.model.recoverAdb('reconnect-offline');
  expect(env.requests.slice(before)).toEqual([{ method: 'POST', path: '/adb/restart-server', body: '{}' }]);
  deferred.resolve();
  await pending;
  expect(hub.state().adbRecovery).toBeNull();
  expect(hub.state().targetAvailable).toBe(true);
  expect(hub.state().target).toEqual(market);
  expect(env.persisted.get('target:market')).toEqual(market);
  expect(env.requests.slice(before).map(request => request.path)).toEqual(['/adb/restart-server', '/devices', '/packages']);
});

test('partial recovery failure leaves target unavailable and keeps the saved selection', async () => {
  const env = setup({ recovery: async () => { throw new Error('ADB server stopped, but could not be started.'); } });
  env.persisted.set('target:market', market);
  const hub = env.fixture('/projects/market');
  await when(hub.model, state => state.targetAvailable);
  const before = env.requests.length;
  await hub.model.recoverAdb('restart-server');
  expect(hub.state().notice?.text).toBe('ADB server stopped, but could not be started.');
  expect(hub.state().targetAvailable).toBe(false);
  expect(hub.state().target).toEqual(market);
  expect(env.persisted.get('target:market')).toEqual(market);
  expect(env.requests.slice(before).map(request => request.path)).toEqual(['/adb/restart-server']);
});

test('recovery works without a target or devices', async () => {
  const env = setup();
  env.setDevices([]);
  const hub = env.fixture('/projects/market');
  await when(hub.model, state => env.requests.some(request => request.path === '/devices') && !state.loadingDevices);
  await hub.model.recoverAdb('restart-server');
  expect(env.requests.some(request => request.path === '/adb/restart-server')).toBe(true);
  expect(hub.state().target).toBeNull();
  expect(hub.state().devices).toEqual([]);
});

test('recovery stays busy across project changes and rescans the new project', async () => {
  const deferred = Promise.withResolvers<void>();
  const env = setup({ recovery: () => deferred.promise });
  env.persisted.set('target:market', market);
  env.persisted.set('target:finance', finance);
  const hub = env.fixture('/projects/market');
  await when(hub.model, state => state.targetAvailable);
  const pending = hub.model.recoverAdb('reconnect-offline');
  hub.switchTo('/projects/finance');
  await when(hub.model, state => state.project?.id === 'finance' && state.target?.serial === 'emu');
  expect(hub.state().adbRecovery).toBe('reconnect-offline');
  deferred.resolve();
  await pending;
  expect(hub.state().target).toEqual(finance);
  expect(hub.state().targetAvailable).toBe(true);
});

test('reconnect retains offline devices while pending and rescans afterward', async () => {
  const deferred = Promise.withResolvers<void>();
  const env = setup({ recovery: () => deferred.promise });
  const offline: Device = { serial: 'offline-phone', label: 'Offline phone', state: 'offline' };
  env.setDevices([offline]);
  const hub = env.fixture('/projects/market');
  await when(hub.model, state => state.devices.some(device => device.state === 'offline') && !state.loadingDevices);
  const pending = hub.model.recoverAdb('reconnect-offline');
  expect(hub.state().adbRecovery).toBe('reconnect-offline');
  expect(hub.state().devices).toEqual([offline]);
  env.setDevices([]);
  deferred.resolve();
  await pending;
  expect(hub.state().devices).toEqual([]);
  expect(env.requests.slice(-2).map(request => request.path)).toEqual(['/adb/reconnect-offline', '/devices']);
});

test('destructive actions require an issued matching confirmation and retain storage preflight', async () => {
  const env = setup();
  env.persisted.set('target:market', market);
  const hub = env.fixture('/projects/market');
  await when(hub.model, state => state.targetAvailable);
  await hub.model.run('clear-data');
  const confirmation = await hub.model.prepareDestructiveAction('clear-data');
  expect(confirmation).toEqual({ action: 'clear-data', projectId: 'market', target: market, ...transport });
  expect(env.requests.find(request => request.path === '/action-target')).toMatchObject({ method: 'GET', query: market });
  await hub.model.run('uninstall', confirmation!);
  await hub.model.run('clear-data', { ...confirmation! });
  confirmation!.transportId = '8';
  await hub.model.run('clear-data', confirmation!);
  confirmation!.transportId = transport.transportId;
  expect(env.actions).toEqual([]);
  await hub.model.run('clear-data', confirmation!);
  expect(env.actions).toEqual([{ action: 'clear-data', ...market, snapshot: transport }]);
  expect(env.requests.filter(request => request.path === '/action-target')).toHaveLength(1);
  expect(env.toasts).toEqual([{ kind: 'success', message: `Cleared data for ${market.packageName} for Android user 10.` }]);
  await hub.model.run('clear-data', confirmation!);
  expect(env.actions).toHaveLength(1);
  const next = await hub.model.prepareDestructiveAction('uninstall');
  env.persisted.set('target:market', finance);
  await hub.model.run('uninstall', next!);
  expect(env.actions).toHaveLength(1);
});

test('uninstall marks the current target unavailable without changing persisted selection', async () => {
  const env = setup();
  env.persisted.set('target:market', market);
  const hub = env.fixture('/projects/market');
  await when(hub.model, state => state.targetAvailable);
  const confirmation = await hub.model.prepareDestructiveAction('uninstall');
  await hub.model.run('uninstall', confirmation!);
  expect(env.actions).toEqual([{ action: 'uninstall', ...market, snapshot: transport }]);
  expect(env.toasts).toEqual([{ kind: 'success', message: `Uninstalled ${market.packageName} for Android user 10.` }]);
  expect(hub.state().targetAvailable).toBe(false);
  expect(env.persisted.get('target:market')).toEqual(market);
});

test('worktree changes invalidate issued and pending confirmations even for the same target', async () => {
  const delayed = Promise.withResolvers<unknown>();
  let calls = 0;
  const env = setup({ actionTarget: () => ++calls === 1 ? Promise.resolve({ ...transport, userId: 0 }) : delayed.promise });
  env.persisted.set('target:market', market);
  const hub = env.fixture('/projects/market');
  await when(hub.model, state => state.targetAvailable);
  const confirmation = await hub.model.prepareDestructiveAction('uninstall');
  const pending = hub.model.prepareDestructiveAction('clear-data');
  hub.switchTo('/worktrees/market-topic');
  await when(hub.model, state => state.targetAvailable);
  delayed.resolve({ ...transport, userId: 0 });
  expect(await pending).toBeNull();
  await hub.model.run('uninstall', confirmation!);
  expect(env.actions).toEqual([]);
});

test('target resolution errors and invalid users fail safely with a toast', async () => {
  for (const actionTarget of [async () => { throw new Error('No active user'); }, async () => ({ userId: -1 })]) {
    const env = setup({ actionTarget });
    env.persisted.set('target:market', market);
    const hub = env.fixture('/projects/market');
    await when(hub.model, state => state.targetAvailable);
    expect(await hub.model.prepareDestructiveAction('uninstall')).toBeNull();
    expect(env.toasts[0]?.kind).toBe('error');
    expect(env.actions).toEqual([]);
  }
});

test('package change events refresh both open surfaces', async () => {
  const env = setup();
  env.persisted.set('target:market', market);
  const panel = env.fixture('/projects/market');
  const status = env.fixture('/projects/market');
  await when(panel.model, state => state.targetAvailable);
  await when(status.model, state => state.targetAvailable);
  const before = env.requests.filter(request => request.path === '/devices').length;
  env.emit(PACKAGES_CHANGED);
  await when(panel.model, state => state.targetAvailable);
  await when(status.model, state => state.targetAvailable);
  expect(env.requests.filter(request => request.path === '/devices')).toHaveLength(before + 2);
});

test('reports command failure through the host and still marks a missing device unavailable', async () => {
  const message = 'Device is not ready.';
  const env = setup({ actionError: message });
  env.persisted.set('target:market', market);
  const hub = env.fixture('/projects/market');
  await when(hub.model, state => state.targetAvailable);
  await hub.model.run('restart');
  expect(env.toasts).toEqual([{ kind: 'error', message }]);
  expect(hub.state().notice).toBeNull();
  expect(hub.state().targetAvailable).toBe(false);
});

test('one frame saves a target while the other restores it without changing a different project', async () => {
  const env = setup();
  const panel = env.fixture('/projects/market');
  const status = env.fixture('/projects/market');
  const unrelated = env.fixture('/projects/finance');
  await when(panel.model, state => state.devices.length === 2);
  await when(status.model, state => state.devices.length === 2);
  await when(unrelated.model, state => state.devices.length === 2);
  await panel.model.selectDevice('phone');
  await panel.model.selectPackage(market.packageName);
  expect((await when(status.model, state => state.targetAvailable)).target).toEqual(market);
  expect(unrelated.state().target).toBeNull();
  expect([...env.persisted.entries()]).toEqual([['target:market', market]]);
});

test('retains a disconnected target without substituting another online device', async () => {
  const env = setup();
  env.persisted.set('target:market', market);
  env.setDevices([{ serial: 'emu', label: 'Emulator', state: 'device' }]);
  const hub = env.fixture('/projects/market');
  const state = await when(hub.model, state => state.devices.length === 1);
  expect(state.selectedSerial).toBe('phone');
  expect(state.target).toEqual(market);
  expect(state.targetAvailable).toBe(false);
  await hub.model.run('restart');
  expect(env.actions).toEqual([]);
});

test('a switch during an asynchronous preflight never sends an action for the previous project', async () => {
  const env = setup();
  env.persisted.set('target:market', market);
  const hub = env.fixture('/projects/market');
  await when(hub.model, state => state.targetAvailable);
  const { promise, resolve } = Promise.withResolvers<void>();
  env.beforeRead(() => promise);
  const pending = hub.model.run('restart');
  hub.switchTo('/projects/finance');
  resolve();
  await pending;
  expect(env.actions).toEqual([]);
});

test('считывает ограниченные сведения только выбранной цели без уведомлений об ошибках', async () => {
  const details = { versionName: '1.2', versionCode: '42', minSdk: 24, targetSdk: 35, components: { activities: ['a.Activity'], services: [], receivers: [], providers: [] } };
  let response: unknown = details;
  const env = setup({ appDetails: async () => response });
  env.persisted.set('target:market', market);
  const hub = env.fixture('/projects/market');
  expect(await hub.model.readAppDetails()).toBeNull();
  await when(hub.model, state => state.targetAvailable);
  expect(await hub.model.readAppDetails()).toEqual(details);
  expect(env.requests.find(request => request.path === '/app-details')).toMatchObject({ method: 'GET', query: market });
  const nullableDetails = { ...details, components: null, minSdk: null, versionName: null };
  response = nullableDetails;
  expect(await hub.model.readAppDetails()).toEqual(nullableDetails);
  for (const invalid of [{ ...details, minSdk: -1 }, { ...details, versionCode: 'x'.repeat(1025) }, { ...details, components: { ...details.components, services: [''] } }, { ...details, components: {} }]) {
    response = invalid;
    expect(await hub.model.readAppDetails()).toBeNull();
  }
  expect(env.toasts).toEqual([]);
});

test('сведения не возвращаются после смены контекста или цели туда и обратно', async () => {
  for (const change of ['worktree', 'target']) {
    const delayed = Promise.withResolvers<unknown>();
    const env = setup({ appDetails: () => delayed.promise });
    env.persisted.set('target:market', market);
    const hub = env.fixture('/projects/market');
    await when(hub.model, state => state.targetAvailable);
    const pending = hub.model.readAppDetails();
    if (change === 'worktree') {
      hub.switchTo('/worktrees/market-topic');
      await when(hub.model, state => state.targetAvailable);
    } else {
      await hub.model.selectDevice('emu');
      await hub.model.selectPackage(finance.packageName);
      await hub.model.selectDevice('phone');
      await hub.model.selectPackage(market.packageName);
    }
    delayed.resolve({ versionName: null, versionCode: null, minSdk: null, targetSdk: null, components: null });
    expect(await pending).toBeNull();
    expect(env.toasts).toEqual([]);
  }
});

test('reads a typed permission snapshot and opens settings for its numeric user', async () => {
  const env = setup();
  env.persisted.set('target:market', market);
  const hub = env.fixture('/projects/market');
  await when(hub.model, state => state.targetAvailable);
  const snapshot = await hub.model.readPermissions();
  expect(snapshot).toEqual({ userId: 10, permissions: [{ name: 'android.permission.CAMERA', status: 'granted' }] });
  expect(env.requests.find(request => request.path === '/permissions')).toMatchObject({ method: 'GET', query: market });
  await hub.model.openPermissionSettings(snapshot!);
  const request = env.requests.find(item => item.path === '/permissions/settings');
  expect(request?.method).toBe('POST');
  expect(JSON.parse(request!.body!)).toEqual({ ...market, userId: 10 });
  expect(hub.state().running).toBeNull();
});

test('permission reads reject malformed responses and sanitize errors', async () => {
  for (const permissions of [async () => ({ userId: '10', permissions: [] }), async () => ({ userId: 0, permissions: [{ name: 'x', status: 'other' }] }), async () => { throw new Error('private service details'); }]) {
    const env = setup({ permissions });
    env.persisted.set('target:market', market);
    const hub = env.fixture('/projects/market');
    await when(hub.model, state => state.targetAvailable);
    expect(await hub.model.readPermissions()).toBeNull();
    expect(env.toasts[0]?.kind).toBe('error');
    expect(JSON.stringify(env.toasts)).not.toContain('private service details');
  }
});

test('permission changes retain only matching capabilities and use issued entries, not mutable snapshots', async () => {
  const env = setup({ permissions: async () => ({ userId: 10, permissions: [
    { name: 'camera', status: 'granted', change: 'revoke' },
    { name: 'location', status: 'not-granted', change: 'grant' },
    { name: 'invalid', status: 'granted', change: 'grant' },
    { name: 'unknown', status: 'unknown', change: 'revoke' },
    { name: 'other', status: 'not-granted', change: 'GRANT' },
  ] }) });
  env.persisted.set('target:market', market);
  const hub = env.fixture('/projects/market');
  await when(hub.model, state => state.targetAvailable);
  const snapshot = (await hub.model.readPermissions())!;
  expect(snapshot.permissions).toEqual([
    { name: 'camera', status: 'granted', change: 'revoke' }, { name: 'location', status: 'not-granted', change: 'grant' },
    { name: 'invalid', status: 'granted' }, { name: 'unknown', status: 'unknown' }, { name: 'other', status: 'not-granted' },
  ]);
  snapshot.permissions.push({ name: 'forged', status: 'not-granted', change: 'grant' });
  await hub.model.changePermission({ ...snapshot }, 'camera', 'revoke');
  await hub.model.changePermission(snapshot, 'forged', 'grant');
  await hub.model.changePermission(snapshot, 'invalid', 'grant');
  await hub.model.changePermission(snapshot, 'camera', 'grant');
  await hub.model.changePermission(snapshot, 'camera', 'revoke');
  await hub.model.changePermission(snapshot, 'location', 'grant');
  const requests = env.requests.filter(request => request.path === '/permissions/change');
  expect(requests.map(request => JSON.parse(request.body!))).toEqual([
    { ...market, userId: 10, permission: 'camera', change: 'revoke' },
    { ...market, userId: 10, permission: 'location', change: 'grant' },
  ]);
  expect(snapshot.permissions[0]?.status).toBe('granted');
  expect(env.toasts.map(toast => toast.kind)).toEqual(['success', 'success']);
});

test('permission change preflight enforces target scope and the action mutex', async () => {
  const env = setup({ permissions: async () => ({ userId: 10, permissions: [{ name: 'camera', status: 'granted', change: 'revoke' }] }) });
  env.persisted.set('target:market', market);
  const hub = env.fixture('/projects/market');
  await when(hub.model, state => state.targetAvailable);
  const snapshot = (await hub.model.readPermissions())!;
  const delayed = Promise.withResolvers<void>();
  env.beforeRead(() => delayed.promise);
  const pending = hub.model.changePermission(snapshot, 'camera', 'revoke');
  expect(hub.state().running).toBe('permission-change');
  await hub.model.run('launch');
  await hub.model.changePermission(snapshot, 'camera', 'revoke');
  hub.switchTo('/worktrees/market-topic');
  delayed.resolve();
  await pending;
  env.beforeRead();
  await when(hub.model, state => state.targetAvailable);
  await hub.model.changePermission(snapshot, 'camera', 'revoke');
  expect(env.actions).toEqual([]);
  expect(env.requests.filter(request => request.path === '/permissions/change')).toEqual([]);
  const next = (await hub.model.readPermissions())!;
  env.persisted.set('target:market', finance);
  await hub.model.changePermission(next, 'camera', 'revoke');
  expect(env.requests.filter(request => request.path === '/permissions/change')).toEqual([]);
  expect(hub.state().target).toEqual(finance);
});

test('permission change failure is generic and asks to reload', async () => {
  const env = setup({ permissionChangeError: 'private service details', permissions: async () => ({ userId: 10, permissions: [{ name: 'camera', status: 'granted', change: 'revoke' }] }) });
  env.persisted.set('target:market', market);
  const hub = env.fixture('/projects/market');
  await when(hub.model, state => state.targetAvailable);
  await hub.model.changePermission((await hub.model.readPermissions())!, 'camera', 'revoke');
  expect(env.toasts).toEqual([{ kind: 'error', message: 'Could not change permission. Reload permissions and try again.' }]);
  expect(hub.state().running).toBeNull();
});

test('permission reads and issued snapshots are invalidated by worktree or target switches', async () => {
  for (const destination of ['/projects/finance', '/worktrees/market-topic']) {
    const delayed = Promise.withResolvers<unknown>();
    let calls = 0;
    const env = setup({ permissions: () => ++calls === 1 ? Promise.resolve({ userId: 10, permissions: [] }) : delayed.promise });
    env.persisted.set('target:market', market);
    env.persisted.set('target:finance', finance);
    const hub = env.fixture('/projects/market');
    await when(hub.model, state => state.targetAvailable);
    const issued = await hub.model.readPermissions();
    const pending = hub.model.readPermissions();
    hub.switchTo(destination);
    await when(hub.model, state => state.targetAvailable);
    delayed.resolve({ userId: 10, permissions: [] });
    expect(await pending).toBeNull();
    await hub.model.openPermissionSettings(issued!);
    expect(env.requests.filter(request => request.path === '/permissions/settings')).toEqual([]);
  }
});

test('permission settings preflight blocks changed persisted targets and rejects forged snapshots', async () => {
  const env = setup();
  env.persisted.set('target:market', market);
  const hub = env.fixture('/projects/market');
  await when(hub.model, state => state.targetAvailable);
  const snapshot = await hub.model.readPermissions();
  await hub.model.openPermissionSettings({ ...snapshot! });
  env.persisted.set('target:market', finance);
  await hub.model.openPermissionSettings(snapshot!);
  expect(env.requests.filter(request => request.path === '/permissions/settings')).toEqual([]);
  expect(hub.state().target).toEqual(finance);
});

test('switching targets away and back invalidates both a pending read and an issued snapshot', async () => {
  const delayed = Promise.withResolvers<unknown>();
  let calls = 0;
  const env = setup({ permissions: () => ++calls === 1 ? Promise.resolve({ userId: 10, permissions: [] }) : delayed.promise });
  env.persisted.set('target:market', market);
  const hub = env.fixture('/projects/market');
  await when(hub.model, state => state.targetAvailable);
  const snapshot = await hub.model.readPermissions();
  const pending = hub.model.readPermissions();
  await hub.model.selectDevice('emu');
  await hub.model.selectPackage(finance.packageName);
  await hub.model.selectDevice('phone');
  await hub.model.selectPackage(market.packageName);
  delayed.resolve({ userId: 10, permissions: [] });
  expect(await pending).toBeNull();
  await hub.model.openPermissionSettings(snapshot!);
  expect(env.requests.filter(request => request.path === '/permissions/settings')).toEqual([]);
});

test('permission settings preflight drops a worktree switch and sanitizes errors', async () => {
  const env = setup({ permissionSettingsError: 'private service details' });
  env.persisted.set('target:market', market);
  const hub = env.fixture('/projects/market');
  await when(hub.model, state => state.targetAvailable);
  const snapshot = await hub.model.readPermissions();
  await hub.model.openPermissionSettings(snapshot!);
  expect(env.toasts[0]?.kind).toBe('error');
  expect(JSON.stringify(env.toasts)).not.toContain('private service details');
  const delayed = Promise.withResolvers<void>();
  env.beforeRead(() => delayed.promise);
  const pending = hub.model.openPermissionSettings(snapshot!);
  expect(hub.state().running).toBe('permission-settings');
  hub.switchTo('/worktrees/market-topic');
  delayed.resolve();
  await pending;
  expect(env.requests.filter(request => request.path === '/permissions/settings')).toHaveLength(1);
});

test('sends the original deep link for the fixed target without retaining it', async () => {
  const env = setup();
  env.persisted.set('target:market', market);
  const hub = env.fixture('/projects/market');
  await when(hub.model, state => state.targetAvailable);
  const link = ' \ufeffexample://private/path?token=secret  ';
  await hub.model.openDeepLink(link);
  const request = env.requests.find(item => item.path === '/deep-links/open');
  expect(request?.method).toBe('POST');
  expect(JSON.parse(request!.body!)).toEqual({ ...market, url: link });
  expect(env.toasts).toEqual([{ kind: 'success', message: `Opened link in ${market.packageName}.` }]);
  expect(JSON.stringify(hub.state())).not.toContain(link);
  expect(hub.state().running).toBeNull();
});

test('deep links do not expose service errors or invalid input', async () => {
  const link = 'example://private?token=secret';
  const env = setup({ deepLinkError: `Failed to open ${link}` });
  env.persisted.set('target:market', market);
  const hub = env.fixture('/projects/market');
  await when(hub.model, state => state.targetAvailable);
  await hub.model.openDeepLink(link);
  await hub.model.openDeepLink('x'.repeat(4097));
  await hub.model.openDeepLink(' \ufeff ');
  expect(env.toasts.map(toast => toast.kind)).toEqual(['error', 'error', 'error']);
  expect(JSON.stringify(env.toasts)).not.toContain(link);
  expect(env.requests.filter(request => request.path === '/deep-links/open')).toHaveLength(1);
});

test('bounds deep links by raw length without trimming boundary whitespace', async () => {
  const env = setup();
  env.persisted.set('target:market', market);
  const hub = env.fixture('/projects/market');
  await when(hub.model, state => state.targetAvailable);
  const atLimit = ` ${'x'.repeat(4094)}\ufeff`;
  await hub.model.openDeepLink(atLimit);
  await hub.model.openDeepLink(`${atLimit} `);
  const requests = env.requests.filter(request => request.path === '/deep-links/open');
  expect(requests).toHaveLength(1);
  expect(JSON.parse(requests[0]!.body!).url).toBe(atLimit);
  expect(env.toasts.map(toast => toast.kind)).toEqual(['success', 'error']);
});

test('deep links and commands are mutually exclusive and a changed project or worktree drops preflight', async () => {
  for (const destination of ['/projects/finance', '/worktrees/market-topic']) {
    const env = setup();
    env.persisted.set('target:market', market);
    const hub = env.fixture('/projects/market');
    await when(hub.model, state => state.targetAvailable);
    const { promise, resolve } = Promise.withResolvers<void>();
    env.beforeRead(() => promise);
    const pending = hub.model.openDeepLink('example://path');
    expect(hub.state().running).toBe('deep-link');
    await hub.model.run('launch');
    hub.switchTo(destination);
    resolve();
    await pending;
    expect(env.actions).toEqual([]);
    expect(env.requests.filter(request => request.path === '/deep-links/open')).toEqual([]);
  }
});

test('deep link preflight rejects a changed persisted target', async () => {
  const env = setup();
  env.persisted.set('target:market', market);
  const hub = env.fixture('/projects/market');
  await when(hub.model, state => state.targetAvailable);
  env.persisted.set('target:market', finance);
  await hub.model.openDeepLink('example://path');
  expect(env.requests.filter(request => request.path === '/deep-links/open')).toEqual([]);
  expect(hub.state().target).toEqual(finance);
});

test('project apps events and explicit reload only reload configuration', async () => {
  let reads = 0;
  const env = setup({ async readFile() {
    reads++;
    return { content: JSON.stringify({ apps: [{ label: `Read ${reads}`, applicationId: 'a.b' }] }) };
  } });
  env.persisted.set('target:market', market);
  const hub = env.fixture('/projects/market');
  await when(hub.model, state => state.targetAvailable && state.projectApps.length === 1);
  const before = env.requests.length;
  const packages = hub.state().packages;
  env.emit(PROJECT_APPS_CHANGED);
  await when(hub.model, state => state.projectApps[0]?.label === 'Read 2');
  await hub.model.reloadProjectApps();
  expect(hub.state().projectApps[0]?.label).toBe('Read 3');
  expect(hub.state().target).toEqual(market);
  expect(hub.state().targetAvailable).toBe(true);
  expect(hub.state().packages).toEqual(packages);
  expect(env.requests).toHaveLength(before);
});

test('loads project apps in file order without changing the installed package selection', async () => {
  const apps = [{ label: 'Example App', applicationId: 'com.example.app' }, { label: 'Example Tools', applicationId: 'com.example.tools' }];
  const env = setup({ async readFile(path) { expect(path).toBe('.openchamber/adb-hub.json'); return { content: JSON.stringify({ apps }) }; } });
  const hub = env.fixture('/projects/market');
  expect((await when(hub.model, state => state.projectApps.length === 2)).projectApps).toEqual(apps);
  await when(hub.model, state => state.devices.length === 2);
  await hub.model.selectDevice('phone');
  expect(hub.state().packageInventoryReady).toBe(true);
  await hub.model.selectPackage(apps[0]!.applicationId);
  expect(hub.state().target).toBeNull();
});

test('missing configuration is normal and errors do not block package discovery', async () => {
  const missing = setup().fixture('/projects/market');
  await when(missing.model, state => state.devices.length === 2);
  expect(missing.state().projectAppsError).toBeNull();
  for (const content of ['{', JSON.stringify({ apps: [{ label: ' ', applicationId: 'a.b' }] }), JSON.stringify({ apps: [{ label: 'A', applicationId: 'a.b' }, { label: 'B', applicationId: 'a.b' }] }), JSON.stringify({ apps: [{ label: 'A', applicationId: 'a;bad' }] })]) {
    const hub = setup({ async readFile() { return { content }; } }).fixture('/projects/market');
    expect((await when(hub.model, state => state.projectAppsError !== null)).projectApps).toEqual([]);
    await when(hub.model, state => state.devices.length === 2);
    await hub.model.selectDevice('phone');
    expect(hub.state().packageInventoryReady).toBe(true);
  }
  const denied = setup({ async readFile() { throw new HostRequestError('NOT_GRANTED', 'Permission denied'); } }).fixture('/projects/market');
  expect((await when(denied.model, state => state.projectAppsError !== null)).projectAppsError).toContain('Permission denied');
});

test('ignores late config responses after switching worktrees and reloads on refresh', async () => {
  const delayed = Promise.withResolvers<{ content: string }>();
  let calls = 0;
  const env = setup({ async readFile() {
    calls++;
    if (calls === 1) return delayed.promise;
    return { content: JSON.stringify({ apps: [{ label: `Read ${calls}`, applicationId: 'a.b' }] }) };
  } });
  const hub = env.fixture('/projects/market');
  await when(hub.model, state => state.devices.length === 2);
  hub.switchTo('/worktrees/market-topic');
  await when(hub.model, state => state.projectApps[0]?.label === 'Read 2');
  delayed.resolve({ content: JSON.stringify({ apps: [{ label: 'Stale', applicationId: 'a.b' }] }) });
  await Promise.resolve();
  expect(hub.state().projectApps[0]?.label).toBe('Read 2');
  await when(hub.model, state => !state.loadingDevices);
  await hub.model.refresh();
  expect((await when(hub.model, state => state.projectApps[0]?.label === 'Read 3')).projectAppsError).toBeNull();
});
