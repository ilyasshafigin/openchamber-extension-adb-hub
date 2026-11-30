import type { HostClient } from '@openchamber/sdk';
import { APK_CHUNK_BYTES, APK_MAX_BYTES, SCREENSHOT_MAX_BYTES, type DeviceScreenshot } from './protocol';

type Host = Pick<HostClient, 'serviceRequest'>;
type Progress = { phase: 'uploading'; sent: number; total: number } | { phase: 'installing' };

class RequestRejected extends Error {}
class CommitRejected extends Error {}
class InstallFailed extends Error {}

async function request(host: Host, method: 'GET' | 'POST', path: string, data: Record<string, unknown>): Promise<Record<string, unknown>> {
  const response = await host.serviceRequest(method === 'GET'
    ? { method, path, query: data as Record<string, string> }
    : { method, path, body: JSON.stringify(data) });
  if (response.status >= 400 && response.status < 500) throw new RequestRejected();
  if (response.status < 200 || response.status >= 300) throw new Error('ADB Hub request failed.');
  const value: unknown = JSON.parse(response.body);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid response.');
  return value as Record<string, unknown>;
}

const copyIdValid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

export async function takeScreenshot(host: Host, serial: string, isCurrent: () => boolean): Promise<DeviceScreenshot | null> {
  if (!isCurrent()) return null;
  try {
    const result = await request(host, 'POST', '/screenshot', { serial });
    if (!isCurrent()) return null;
    const png = result.pngBase64;
    if (typeof png !== 'string' || !png.length || png.length % 4 !== 0 || png.length > 4 * Math.ceil(SCREENSHOT_MAX_BYTES / 3)) throw new Error('Invalid screenshot.');
    const padding = png.endsWith('==') ? 2 : png.endsWith('=') ? 1 : 0;
    if (/[^A-Za-z0-9+/]/.test(png.slice(0, png.length - padding)) || png.length / 4 * 3 - padding > SCREENSHOT_MAX_BYTES) throw new Error('Invalid screenshot.');
    return { pngBase64: png, ...(copyIdValid(result.copyId) ? { copyId: result.copyId } : {}) };
  } catch {
    if (!isCurrent()) return null;
    throw new Error('Could not capture screenshot.');
  }
}

export async function copyScreenshot(host: Host, copyId: string, isCurrent: () => boolean): Promise<boolean> {
  if (!isCurrent()) return false;
  if (!copyIdValid(copyId)) throw new Error('Screenshot is unavailable. Take a new screenshot and try again.');
  try {
    const result = await request(host, 'POST', '/screenshot/copy', { copyId });
    if (!isCurrent()) return false;
    if (result.ok !== true) throw new Error('Invalid acknowledgement.');
    return true;
  } catch (error) {
    if (!isCurrent()) return false;
    if (error instanceof RequestRejected) throw new Error('Screenshot may have expired. Take a new screenshot and try again.');
    throw new Error('Could not copy screenshot. Take a new screenshot and try again.');
  }
}

export async function readApkUser(host: Host, serial: string, isCurrent: () => boolean): Promise<number | null> {
  if (!isCurrent()) return null;
  try {
    const result = await request(host, 'GET', '/apk/target', { serial });
    if (!isCurrent()) return null;
    if (!Number.isSafeInteger(result.userId) || (result.userId as number) < 0) throw new Error('Invalid user.');
    return result.userId as number;
  } catch {
    if (!isCurrent()) return null;
    throw new Error('Could not read the Android user.');
  }
}

export async function installApk(
  host: Host,
  file: Blob,
  target: { serial: string; userId: number },
  isCurrent: () => boolean,
  onProgress: (progress: Progress) => void,
): Promise<'installed' | 'abandoned'> {
  if (!isCurrent()) return 'abandoned';
  if (!file.size || file.size > APK_MAX_BYTES || !target.serial || !Number.isSafeInteger(target.userId) || target.userId < 0) throw new Error('Invalid APK or target.');
  let id: string | undefined;
  let committed = false;
  try {
    const started = await request(host, 'POST', '/apk/start', { serial: target.serial, userId: target.userId, size: file.size });
    if (typeof started.id !== 'string' || !started.id) throw new Error('Invalid job.');
    id = started.id;
    if (!isCurrent()) return 'abandoned';
    onProgress({ phase: 'uploading', sent: 0, total: file.size });
    for (let offset = 0; offset < file.size;) {
      if (!isCurrent()) return 'abandoned';
      const bytes = new Uint8Array(await file.slice(offset, offset + APK_CHUNK_BYTES).arrayBuffer());
      if (!isCurrent()) return 'abandoned';
      const base64 = btoa(String.fromCharCode(...bytes));
      const result = await request(host, 'POST', '/apk/chunk', { id, offset, base64 });
      if (!isCurrent()) return 'abandoned';
      if (result.offset !== offset + bytes.length) throw new Error('Invalid acknowledgement.');
      offset += bytes.length;
      onProgress({ phase: 'uploading', sent: offset, total: file.size });
    }
    if (!isCurrent()) return 'abandoned';
    onProgress({ phase: 'installing' });
    if (!isCurrent()) return 'abandoned';
    committed = true;
    try {
      await request(host, 'POST', '/apk/commit', { id });
    } catch (error) {
      if (error instanceof RequestRejected) {
        committed = false;
        throw new CommitRejected();
      }
      // The commit may have reached the service; reconcile only by status.
    }
    if (!isCurrent()) return 'abandoned';
    const deadline = Date.now() + 130_000;
    while (isCurrent() && Date.now() < deadline) {
      let status: Record<string, unknown>;
      try { status = await request(host, 'GET', '/apk/status', { id }); } catch { throw new Error('Installation status unavailable.'); }
      if (!isCurrent()) return 'abandoned';
      if (status.state === 'installed') return 'installed';
      if (status.state === 'failed') throw new InstallFailed();
      if (status.state !== 'installing' && status.state !== 'uploading') throw new Error('Invalid installation status.');
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    if (!isCurrent()) return 'abandoned';
    throw new Error('Installation status timed out.');
  } catch (error) {
    if (!isCurrent()) return 'abandoned';
    if (error instanceof CommitRejected) throw new Error('APK was invalid or rejected by ADB Hub.');
    if (error instanceof InstallFailed) throw new Error('APK installation failed.');
    throw new Error(committed ? 'Installation could not be confirmed. Check the device before trying again.' : 'Could not upload APK.');
  } finally {
    if (id && !committed) {
      try { await request(host, 'POST', '/apk/cancel', { id }); } catch { /* Best effort; the service also expires uploads. */ }
    }
  }
}
