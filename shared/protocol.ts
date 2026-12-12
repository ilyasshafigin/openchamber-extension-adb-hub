export interface Device {
  serial: string;
  label: string;
  state: string;
  simulator?: true;
}

export interface Target {
  serial: string;
  packageName: string;
}

export type DestructiveAction = 'clear-data' | 'uninstall';
export type Action = 'launch' | 'stop' | 'restart' | DestructiveAction;
export type AdbRecovery = 'restart-server' | 'reconnect-offline';

export interface TransportSnapshot {
  userId: number;
  transportId: string;
  generation: string;
}

export function isTransportId(value: unknown): value is string {
  // The adb -t CLI parses a signed 64-bit value. Keep the decimal ID lossless.
  return typeof value === 'string' && /^[1-9][0-9]{0,18}$/.test(value) &&
    (value.length < 19 || value <= '9223372036854775807');
}

export function readTransportSnapshot(value: unknown): TransportSnapshot | null {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 3 ||
    !Object.hasOwn(value, 'userId') || !Object.hasOwn(value, 'transportId') || !Object.hasOwn(value, 'generation')) return null;
  const { userId, transportId, generation } = value as Record<string, unknown>;
  if (typeof userId !== 'number' || !Number.isSafeInteger(userId) || userId < 0 || !isTransportId(transportId) ||
    typeof generation !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(generation)) return null;
  return { userId, transportId, generation };
}

export const TRANSPORT_UPDATE_REQUIRED = 'Update Android SDK Platform Tools on the OpenChamber host: this ADB does not report transport IDs.';
export const TRANSPORT_TARGET_CHANGED = 'The ADB target has changed. Select it again and retry.';
export const TRANSPORT_BUSY = 'A protected ADB operation is already in progress.';
export const ANDROID_USER_CHANGED = 'The current Android user has changed.';

export interface ActionConfirmation extends TransportSnapshot {
  action: DestructiveAction;
  projectId: string;
  target: Target;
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

export type ApkJobStatus = { state: 'uploading' | 'installing' | 'replacement-required' | 'installed' | 'outcome-unknown' } | { state: 'failed'; message: string };
