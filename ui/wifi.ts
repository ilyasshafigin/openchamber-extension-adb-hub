import type { Device } from '../shared/protocol';

export type WifiOutcome = 'connected' | 'paired' | 'not-connected' | 'refresh-failed' | 'stale' | 'failed' | { error: string };

const safeErrors = new Set([
  'Enter an IPv4 or bracketed IPv6 address with an explicit port (1–65535).',
  'Enter the six-digit pairing code shown on Android.',
  'Could not pair. Check the pairing address and code, and make sure both devices are on the same network.',
  'Could not connect. Check the connection address and make sure Wireless debugging is enabled and both devices are on the same network.',
  'Install or update Android SDK Platform Tools on the OpenChamber host.',
  'The ADB Wi-Fi command timed out. Check the address and network, then try again.',
  'ADB recovery is in progress.',
  'An ADB Wi-Fi operation is in progress.',
]);

export class WifiServiceError extends Error {}

export function wifiResponseIdentity(status: number, body: string, kind: 'pair' | 'connect'): string {
  let value: unknown;
  try { value = JSON.parse(body); } catch { throw new Error('Invalid response'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid response');
  const result = value as Record<string, unknown>;
  if (status < 200 || status >= 300) {
    if (status >= 400 && status < 500 && typeof result.message === 'string' && safeErrors.has(result.message)) throw new WifiServiceError(result.message);
    throw new Error('Request failed');
  }
  const identity = kind === 'pair' ? result.guid : result.serial;
  if (typeof identity !== 'string' || !identity) throw new Error('Invalid response');
  return identity;
}

export function wifiDeviceMatches(device: Device, kind: 'pair' | 'connect', identity: string): boolean {
  if (device.state !== 'device' || !identity) return false;
  if (kind === 'connect') return device.serial === identity;
  const suffix = '._adb-tls-connect._tcp';
  const serial = device.serial.endsWith('.') ? device.serial.slice(0, -1) : device.serial;
  return serial === `${identity}${suffix}`;
}

export async function runWifi(
  kind: 'pair' | 'connect',
  request: () => Promise<string>,
  refresh: () => Promise<Device[] | null>,
  current: () => boolean,
): Promise<WifiOutcome> {
  try {
    const identity = await request();
    if (!current()) return 'stale';
    if (!identity) return 'failed';
    const devices = await refresh();
    if (!current()) return 'stale';
    if (!devices) return 'refresh-failed';
    if (devices.some(device => wifiDeviceMatches(device, kind, identity))) return 'connected';
    return kind === 'pair' ? 'paired' : 'not-connected';
  } catch (error) {
    return !current() ? 'stale' : error instanceof WifiServiceError ? { error: error.message } : 'failed';
  }
}
