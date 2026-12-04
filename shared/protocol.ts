export interface Device {
  serial: string;
  label: string;
  state: string;
}

export interface Target {
  serial: string;
  packageName: string;
}

export type DestructiveAction = 'clear-data' | 'uninstall';
export type Action = 'launch' | 'stop' | 'restart' | DestructiveAction;
export type AdbRecovery = 'restart-server' | 'reconnect-offline';

export interface ActionConfirmation {
  action: DestructiveAction;
  projectId: string;
  target: Target;
  userId: number;
}

export const SELECTION_CHANGED = 'selection-changed';
export const PACKAGES_CHANGED = 'packages-changed';
export const PROJECT_APPS_CHANGED = 'project-apps-changed';

export interface PermissionEntry {
  name: string;
  status: 'granted' | 'not-granted' | 'unknown';
  change?: PermissionChange;
}

export type PermissionChange = 'grant' | 'revoke';

export interface PermissionSnapshot {
  userId: number;
  permissions: PermissionEntry[];
}

export interface AppDetails {
  versionName: string | null;
  versionCode: string | null;
  minSdk: number | null;
  targetSdk: number | null;
  components: { activities: string[]; services: string[]; receivers: string[]; providers: string[] } | null;
}

export interface DeviceScreenshot {
  pngBase64: string;
  copyId?: string;
}

export const APK_MAX_BYTES = 128 * 1024 * 1024;
export const APK_CHUNK_BYTES = 45_000;
export const SCREENSHOT_MAX_BYTES = 5 * 1024 * 1024;

export type ApkJobStatus = { state: 'uploading' | 'installing' | 'installed' } | { state: 'failed'; message: string };
