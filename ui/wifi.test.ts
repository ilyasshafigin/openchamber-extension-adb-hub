import { expect, test } from 'bun:test';
import { runWifi, wifiDeviceMatches, wifiResponseIdentity } from './wifi';
import type { Device } from '../shared/protocol';

const device = (serial: string, state = 'device'): Device => ({ serial, state, label: serial });

test('matches only the exact online Wi-Fi transport', () => {
  expect(wifiDeviceMatches(device('adb-guid._adb-tls-connect._tcp.'), 'pair', 'adb-guid')).toBe(true);
  expect(wifiDeviceMatches(device('adb-guid-2._adb-tls-connect._tcp'), 'pair', 'adb-guid')).toBe(false);
  expect(wifiDeviceMatches(device('adb-guid'), 'pair', 'adb-guid')).toBe(false);
  expect(wifiDeviceMatches(device('adb-guid._adb-tls-connect._tcp', 'offline'), 'pair', 'adb-guid')).toBe(false);
  expect(wifiDeviceMatches(device('192.0.2.1:5555'), 'connect', '192.0.2.1:5555')).toBe(true);
  expect(wifiDeviceMatches(device('usb'), 'connect', '192.0.2.1:5555')).toBe(false);
});

test('acknowledgement requires fresh matching devices', async () => {
  const request = async () => 'guid';
  expect(await runWifi('pair', request, async () => [device('usb')], () => true)).toBe('paired');
  expect(await runWifi('pair', request, async () => [device('guid._adb-tls-connect._tcp')], () => true)).toBe('connected');
  expect(await runWifi('pair', request, async () => null, () => true)).toBe('refresh-failed');
  expect(await runWifi('connect', async () => 'ip:12', async () => [device('usb')], () => true)).toBe('not-connected');
});

test('failure and stale context never report success or refresh after stale acknowledgement', async () => {
  let refreshes = 0;
  expect(await runWifi('pair', async () => { throw new Error('secret'); }, async () => [], () => true)).toBe('failed');
  expect(await runWifi('pair', async () => 'guid', async () => { refreshes++; return []; }, () => false)).toBe('stale');
  expect(refreshes).toBe(0);
  let current = true;
  expect(await runWifi('pair', async () => 'guid', async () => { current = false; return [device('guid._adb-tls-connect._tcp')]; }, () => current)).toBe('stale');
});

test('only known static service errors are surfaced; malformed and arbitrary responses stay generic', async () => {
  const message = 'Enter an IPv4 or bracketed IPv6 address with an explicit port (1–65535).';
  const request = (status: number, body: string) => async () => wifiResponseIdentity(status, body, 'pair');
  const refresh = async () => [];
  expect(await runWifi('pair', request(400, JSON.stringify({ message })), refresh, () => true)).toEqual({ error: message });
  expect(await runWifi('pair', request(400, JSON.stringify({ message: 'secret 123456' })), refresh, () => true)).toBe('failed');
  expect(await runWifi('pair', request(500, JSON.stringify({ message })), refresh, () => true)).toBe('failed');
  expect(await runWifi('pair', request(400, '{'), refresh, () => true)).toBe('failed');
  expect(await runWifi('pair', request(200, '{}'), refresh, () => true)).toBe('failed');
  expect(await runWifi('pair', request(400, JSON.stringify({ message })), refresh, () => false)).toBe('stale');
});
