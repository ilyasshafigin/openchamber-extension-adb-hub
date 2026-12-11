import { describe, expect, test } from 'bun:test';
import type { HostClient } from '@openchamber/sdk';
import { ApkTargetChanged, copyScreenshot, installApk, readApkTarget, takeScreenshot } from './device-tools';
import { ANDROID_USER_CHANGED, APK_CHUNK_BYTES, APK_MAX_BYTES, SCREENSHOT_MAX_BYTES, TRANSPORT_BUSY, TRANSPORT_TARGET_CHANGED, TRANSPORT_UPDATE_REQUIRED } from './protocol';

type Request = Parameters<HostClient['serviceRequest']>[0];
function fakeHost(handler: (request: Request) => unknown | Promise<unknown>) {
  const calls: Request[] = [];
  const host = { serviceRequest: async (request: Request) => {
    calls.push(request);
    return { status: 200, body: JSON.stringify(await handler(request)) };
  } } as Pick<HostClient, 'serviceRequest'>;
  return { host, calls };
}
const current = () => true;
const snapshot = { userId: 10, transportId: '9223372036854775807', generation: '123e4567-e89b-42d3-a456-426614174000' };
const target = { serial: 'device-1', snapshot };

describe('Снимок экрана и пользователь APK', () => {
  test('возвращает только корректный ограниченный base64 и проверяет область', async () => {
    const fake = fakeHost(() => ({ pngBase64: 'iVBORw==' }));
    expect(await takeScreenshot(fake.host, target.serial, current)).toEqual({ pngBase64: 'iVBORw==' });
    expect(await takeScreenshot(fake.host, target.serial, () => false)).toBeNull();
    expect(fake.calls).toHaveLength(1);
    const largeBase64 = 'A'.repeat(4 * 1024 * 1024);
    expect(await takeScreenshot(fakeHost(() => ({ pngBase64: largeBase64 })).host, target.serial, current)).toEqual({ pngBase64: largeBase64 });
    for (const pngBase64 of ['bad!', 'AA=A', 'A'.repeat(4 * Math.ceil(SCREENSHOT_MAX_BYTES / 3))]) {
      await expect(takeScreenshot(fakeHost(() => ({ pngBase64 })).host, target.serial, current)).rejects.toThrow('Could not capture screenshot.');
    }
  });

  test('копирует только подтверждённый актуальный снимок по безопасному идентификатору', async () => {
    const copyId = '123e4567-e89b-42d3-a456-426614174000';
    const fake = fakeHost(request => request.path === '/screenshot' ? { pngBase64: 'iVBORw==', copyId } : { ok: true });
    expect(await takeScreenshot(fake.host, target.serial, current)).toEqual({ pngBase64: 'iVBORw==', copyId });
    expect(await copyScreenshot(fake.host, copyId, current)).toBe(true);
    expect(fake.calls[1]).toMatchObject({ method: 'POST', path: '/screenshot/copy', body: JSON.stringify({ copyId }) });
    expect(await takeScreenshot(fakeHost(() => ({ pngBase64: 'iVBORw==', copyId: '../secret' })).host, target.serial, current)).toEqual({ pngBase64: 'iVBORw==' });
    await expect(copyScreenshot(fake.host, '../secret', current)).rejects.toThrow('Take a new screenshot');
    await expect(copyScreenshot(fakeHost(() => ({ ok: false })).host, copyId, current)).rejects.toThrow('Could not copy screenshot');
    const expired = { serviceRequest: async () => ({ status: 404, body: '{"message":"secret"}' }) } as Pick<HostClient, 'serviceRequest'>;
    await expect(copyScreenshot(expired, copyId, current)).rejects.toThrow('expired');
    let active = true;
    expect(await copyScreenshot(fakeHost(() => { active = false; return { ok: true }; }).host, copyId, () => active)).toBe(false);
    expect(await copyScreenshot(fake.host, copyId, () => false)).toBe(false);
  });

  test('проверяет весь снимок цели и не возвращает устаревший результат', async () => {
    let active = true;
    const fake = fakeHost(() => { active = false; return snapshot; });
    expect(await readApkTarget(fake.host, target.serial, () => active)).toBeNull();
    expect(await readApkTarget(fakeHost(() => snapshot).host, target.serial, current)).toEqual(snapshot);
    for (const invalid of [{ userId: 10 }, { ...snapshot, userId: -1 }, { ...snapshot, transportId: '9223372036854775808' }, { ...snapshot, generation: 'old' }, { ...snapshot, extra: true }]) {
      await expect(readApkTarget(fakeHost(() => invalid).host, target.serial, current)).rejects.toThrow('Could not read the Android user.');
    }
    const oldAdb = { serviceRequest: async () => ({ status: 400, body: JSON.stringify({ message: TRANSPORT_UPDATE_REQUIRED }) }) } as Pick<HostClient, 'serviceRequest'>;
    await expect(readApkTarget(oldAdb, target.serial, current)).rejects.toThrow(TRANSPORT_UPDATE_REQUIRED);
  });
});

describe('Установка APK', () => {
  test('передаёт последовательные порции байтов, затем один commit и опрашивает тот же job', async () => {
    const chunks: number[] = [];
    const progress: unknown[] = [];
    const fake = fakeHost(request => {
      if (request.path === '/apk/target') return snapshot;
      const body = request.body ? JSON.parse(request.body) : {};
      if (request.path === '/apk/start') { expect(body).toEqual({ ...target, size: APK_CHUNK_BYTES + 17 }); return { id: 'job' }; }
      if (request.path === '/apk/chunk') {
        expect(body.id).toBe('job');
        const bytes = atob(body.base64);
        expect(body.offset).toBe(chunks.reduce((a, b) => a + b, 0));
        expect(bytes.length).toBeLessThanOrEqual(APK_CHUNK_BYTES);
        chunks.push(bytes.length);
        return { offset: body.offset + bytes.length };
      }
      if (request.path === '/apk/commit') { expect(body).toEqual({ id: 'job' }); expect(progress.at(-1)).toEqual({ phase: 'installing' }); return { state: 'installing' }; }
      expect(request.query).toEqual({ id: 'job' });
      return { state: 'installed' };
    });
    const selected = await readApkTarget(fake.host, target.serial, current);
    expect(await installApk(fake.host, new Blob([new Uint8Array(APK_CHUNK_BYTES + 17)]), { serial: target.serial, snapshot: selected! }, current, p => progress.push(p))).toBe('installed');
    expect(chunks).toEqual([APK_CHUNK_BYTES, 17]);
    expect(fake.calls.map(call => call.path)).toEqual(['/apk/target', '/apk/start', '/apk/chunk', '/apk/chunk', '/apk/commit', '/apk/status']);
    expect(progress).toEqual([{ phase: 'uploading', sent: 0, total: APK_CHUNK_BYTES + 17 }, { phase: 'uploading', sent: APK_CHUNK_BYTES, total: APK_CHUNK_BYTES + 17 }, { phase: 'uploading', sent: APK_CHUNK_BYTES + 17, total: APK_CHUNK_BYTES + 17 }, { phase: 'installing' }]);
  });

  test('не отправляет commit, если область сменилась в обработчике installing', async () => {
    let active = true;
    const fake = fakeHost(request => request.path === '/apk/start' ? { id: 'job' } : request.path === '/apk/chunk' ? { offset: 1 } : { ok: true });
    expect(await installApk(fake.host, new Blob(['x']), target, () => active, progress => {
      if (progress.phase === 'installing') active = false;
    })).toBe('abandoned');
    expect(fake.calls.map(call => call.path)).toEqual(['/apk/start', '/apk/chunk', '/apk/cancel']);
  });

  test('подтверждение повторно использует загруженный APK и тот же job', async () => {
    const commits: unknown[] = [];
    const fake = fakeHost(request => {
      if (request.path === '/apk/start') return { id: 'job' };
      if (request.path === '/apk/chunk') return { offset: 1 };
      if (request.path === '/apk/commit') { commits.push(JSON.parse(request.body!)); return { state: 'installing' }; }
      return { state: commits.length === 1 ? 'replacement-required' : 'installed' };
    });
    const result = await installApk(fake.host, new Blob(['x']), target, current, () => {}, async () => {
      expect(commits).toEqual([{ id: 'job' }]);
      return true;
    });
    expect(result).toBe('installed');
    expect(commits).toEqual([{ id: 'job' }, { id: 'job', replace: true }]);
    expect(fake.calls.map(call => call.path)).toEqual(['/apk/start', '/apk/chunk', '/apk/commit', '/apk/status', '/apk/commit', '/apk/status']);
  });

  test('отказ или смена области при подтверждении отменяет staged APK без замены', async () => {
    for (const accepted of [false, true]) {
      let active = true;
      const fake = fakeHost(request => {
        if (request.path === '/apk/start') return { id: 'job' };
        if (request.path === '/apk/chunk') return { offset: 1 };
        if (request.path === '/apk/status') return { state: 'replacement-required' };
        return { ok: true };
      });
      expect(await installApk(fake.host, new Blob(['x']), target, () => active, () => {}, async () => {
        if (accepted) active = false;
        return accepted;
      })).toBe('abandoned');
      expect(fake.calls.map(call => call.path)).toEqual(['/apk/start', '/apk/chunk', '/apk/commit', '/apk/status', '/apk/cancel']);
    }
  });

  test('не повторяет замену и не спрашивает снова после потери ответа commit', async () => {
    let confirmations = 0;
    const fake = fakeHost(request => {
      if (request.path === '/apk/start') return { id: 'job' };
      if (request.path === '/apk/chunk') return { offset: 1 };
      if (request.path === '/apk/commit' && JSON.parse(request.body!).replace) throw new Error('connection lost');
      if (request.path === '/apk/status') return { state: 'replacement-required' };
      return { ok: true };
    });
    await expect(installApk(fake.host, new Blob(['x']), target, current, () => {}, async () => {
      confirmations++;
      return true;
    })).rejects.toThrow('Installation could not be confirmed.');
    expect(confirmations).toBe(1);
    expect(fake.calls.map(call => call.path)).toEqual(['/apk/start', '/apk/chunk', '/apk/commit', '/apk/status', '/apk/commit', '/apk/status']);
  });

  test('отклоняет размер и неверное подтверждение смещения, отменяет загрузку', async () => {
    const fake = fakeHost(request => request.path === '/apk/start' ? { id: 'job' } : request.path === '/apk/chunk' ? { offset: 0 } : { ok: true });
    await expect(installApk(fake.host, new Blob(), target, current, () => {})).rejects.toThrow('Invalid APK');
    await expect(installApk(fake.host, { size: APK_MAX_BYTES + 1 } as Blob, target, current, () => {})).rejects.toThrow('Invalid APK');
    await expect(installApk(fake.host, new Blob(['x']), target, current, () => {})).rejects.toThrow('Could not upload APK.');
    expect(fake.calls.map(call => call.path)).toEqual(['/apk/start', '/apk/chunk', '/apk/cancel']);
  });

  test('при смене области после загрузки отменяет job без commit', async () => {
    let active = true;
    const fake = fakeHost(request => {
      if (request.path === '/apk/start') return { id: 'job' };
      if (request.path === '/apk/chunk') { active = false; return { offset: 1 }; }
      return { ok: true };
    });
    expect(await installApk(fake.host, new Blob(['x']), target, () => active, () => {})).toBe('abandoned');
    expect(fake.calls.map(call => call.path)).toEqual(['/apk/start', '/apk/chunk', '/apk/cancel']);
  });

  test('после потери ответа commit проверяет статус без повторной установки', async () => {
    const fake = fakeHost(request => {
      if (request.path === '/apk/start') return { id: 'job' };
      if (request.path === '/apk/chunk') return { offset: 1 };
      if (request.path === '/apk/commit') throw new Error('secret');
      return { state: 'installed' };
    });
    expect(await installApk(fake.host, new Blob(['x']), target, current, () => {})).toBe('installed');
    expect(fake.calls.map(call => call.path)).toEqual(['/apk/start', '/apk/chunk', '/apk/commit', '/apk/status']);
  });

  test('при HTTP 400 на commit сообщает об отклонении и отменяет загрузку без опроса', async () => {
    const calls: Request[] = [];
    const host = { serviceRequest: async (request: Request) => {
      calls.push(request);
      if (request.path === '/apk/commit') return { status: 400, body: '{"message":"secret"}' };
      const body = request.path === '/apk/start' ? { id: 'job' } : request.path === '/apk/chunk' ? { offset: 1 } : { ok: true };
      return { status: 200, body: JSON.stringify(body) };
    } } as Pick<HostClient, 'serviceRequest'>;
    await expect(installApk(host, new Blob(['x']), target, current, () => {})).rejects.toThrow('APK was invalid or rejected by ADB Hub.');
    expect(calls.map(call => call.path)).toEqual(['/apk/start', '/apk/chunk', '/apk/commit', '/apk/cancel']);
  });

  test('отличает подтверждённую ошибку установки от неизвестного результата', async () => {
    const fake = fakeHost(request => {
      if (request.path === '/apk/start') return { id: 'job' };
      if (request.path === '/apk/chunk') return { offset: 1 };
      if (request.path === '/apk/commit') return { state: 'installing' };
      return { state: 'failed', message: 'secret' };
    });
    await expect(installApk(fake.host, new Blob(['x']), target, current, () => {})).rejects.toThrow('APK installation failed.');
    expect(fake.calls.map(call => call.path)).toEqual(['/apk/start', '/apk/chunk', '/apk/commit', '/apk/status']);
  });

  test('только при подтверждённой смене цели сообщает UI, что нужно сбросить снимок, и не запрашивает новый', async () => {
    for (const [path, state, message, changed] of [
      ['/apk/start', null, TRANSPORT_TARGET_CHANGED, true],
      ['/apk/commit', null, TRANSPORT_TARGET_CHANGED, true],
      ['/apk/status', 'failed', TRANSPORT_TARGET_CHANGED, true],
      ['/apk/status', 'failed', ANDROID_USER_CHANGED, true],
      ['/apk/commit', null, TRANSPORT_BUSY, false],
      ['/apk/status', 'failed', 'Installation failed', false],
      ['/apk/status', 'outcome-unknown', TRANSPORT_TARGET_CHANGED, false],
    ] as const) {
      const calls: string[] = [];
      const host = { serviceRequest: async (request: Request) => {
        calls.push(request.path);
        if (request.path === path) return { status: state ? 200 : 400, body: JSON.stringify(state ? { state, message } : { message }) };
        const body = request.path === '/apk/start' ? { id: 'job' } : request.path === '/apk/chunk' ? { offset: 1 } : { ok: true };
        return { status: 200, body: JSON.stringify(body) };
      } } as Pick<HostClient, 'serviceRequest'>;
      const error = await installApk(host, new Blob(['x']), target, current, () => {}).catch((error: unknown) => error);
      expect(error).toBeInstanceOf(Error);
      expect(error instanceof ApkTargetChanged).toBe(changed);
      expect(calls).not.toContain('/apk/target');
    }
  });

  test('показывает неизвестный результат без диагностики и не повторяет commit', async () => {
    const fake = fakeHost(request => {
      if (request.path === '/apk/start') return { id: 'job' };
      if (request.path === '/apk/chunk') return { offset: 1 };
      if (request.path === '/apk/commit') return { state: 'installing' };
      return { state: 'outcome-unknown', message: 'private adb diagnostics' };
    });
    await expect(installApk(fake.host, new Blob(['x']), target, current, () => {}))
      .rejects.toThrow('Installation could not be confirmed. Check the device before trying again.');
    expect(fake.calls.map(call => call.path)).toEqual(['/apk/start', '/apk/chunk', '/apk/commit', '/apk/status']);
  });

  test('после commit не отменяет установку при смене области', async () => {
    let active = true;
    const fake = fakeHost(request => {
      if (request.path === '/apk/start') return { id: 'job' };
      if (request.path === '/apk/chunk') return { offset: 1 };
      active = false;
      return { state: 'installing' };
    });
    expect(await installApk(fake.host, new Blob(['x']), target, () => active, () => {})).toBe('abandoned');
    expect(fake.calls.map(call => call.path)).toEqual(['/apk/start', '/apk/chunk', '/apk/commit']);
  });
});
