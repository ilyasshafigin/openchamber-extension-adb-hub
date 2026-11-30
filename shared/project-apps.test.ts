import { describe, expect, mock, test } from 'bun:test';
import { HostRequestError } from '@openchamber/sdk';
import { PROJECT_APPS_PATH, parseProjectApps, saveProjectApp } from './project-apps';

const app = { label: '  New app  ', applicationId: 'com.example.newapp' };
const trimmedApp = { ...app, label: 'New app' };
const isCurrent = () => true;

function fakeHost(read: () => Promise<{ content: string }>) {
  return {
    readFile: mock((_path: string) => read()),
    writeFile: mock(async (_path: string, _content: string) => ({ written: true as const })),
  };
}

describe('Сохранение приложения проекта', () => {
  test('создаёт конфигурацию только при NOT_FOUND от SDK', async () => {
    const host = fakeHost(async () => { throw new HostRequestError('NOT_FOUND', 'missing'); });

    await expect(saveProjectApp(host, app, isCurrent)).resolves.toBe('added');

    expect(PROJECT_APPS_PATH).toBe('.openchamber/adb-hub.json');
    expect(host.readFile).toHaveBeenCalledTimes(1);
    expect(host.readFile).toHaveBeenCalledWith(PROJECT_APPS_PATH);
    expect(host.writeFile).toHaveBeenCalledTimes(1);
    expect(host.writeFile).toHaveBeenCalledWith(PROJECT_APPS_PATH, JSON.stringify({ apps: [trimmedApp] }, null, 2) + '\n');
  });

  test('отклоняет неизвестные ошибки чтения и не раскрывает их содержимое', async () => {
    for (const error of [
      Object.assign(new Error('secret'), { code: 'NOT_FOUND' }),
      new HostRequestError('HOST_UNAVAILABLE', 'secret'),
    ]) {
      const host = fakeHost(async () => { throw error; });

      await expect(saveProjectApp(host, app, isCurrent)).rejects.toThrow(/^Could not read the project apps configuration\.$/);

      expect(host.readFile).toHaveBeenCalledTimes(1);
      expect(host.writeFile).not.toHaveBeenCalled();
    }
  });

  test('не заменяет конфигурацию с неверным JSON или неизвестным полем', async () => {
    for (const content of ['{', '{"apps":[],"unknown":true}']) {
      const host = fakeHost(async () => ({ content }));

      await expect(saveProjectApp(host, app, isCurrent)).rejects.toThrow(/^(Invalid JSON|Unexpected configuration field)\.$/);

      expect(host.writeFile).not.toHaveBeenCalled();
    }
  });

  test('не перезаписывает метку существующего приложения', async () => {
    const host = fakeHost(async () => ({ content: JSON.stringify({ apps: [{ ...app, label: 'Original label' }] }) }));

    await expect(saveProjectApp(host, app, isCurrent)).resolves.toBe('already-present');

    expect(host.readFile).toHaveBeenCalledTimes(1);
    expect(host.writeFile).not.toHaveBeenCalled();
  });

  test('не читает конфигурацию, если проект уже сменился', async () => {
    const host = fakeHost(async () => ({ content: '{"apps":[]}' }));

    await expect(saveProjectApp(host, app, () => false)).rejects.toThrow('The project changed.');

    expect(host.readFile).not.toHaveBeenCalled();
    expect(host.writeFile).not.toHaveBeenCalled();
  });

  test('не записывает конфигурацию, если проект сменился во время чтения', async () => {
    let finishRead!: (result: { content: string }) => void;
    const read = new Promise<{ content: string }>(resolve => { finishRead = resolve; });
    const host = fakeHost(() => read);
    let current = true;

    const pending = saveProjectApp(host, app, () => current);
    expect(host.readFile).toHaveBeenCalledTimes(1);
    current = false;
    finishRead({ content: '{"apps":[]}' });

    await expect(pending).rejects.toThrow('The project changed.');
    expect(host.writeFile).not.toHaveBeenCalled();
  });

  test('добавляет приложение в конец, не меняя существующие записи и их порядок', async () => {
    const existing = [
      { label: '  Last  ', applicationId: 'com.example.last' },
      { label: 'First', applicationId: 'com.example.first' },
    ];
    const host = fakeHost(async () => ({ content: JSON.stringify({ apps: existing }) }));

    await expect(saveProjectApp(host, app, isCurrent)).resolves.toBe('added');

    expect(host.writeFile).toHaveBeenCalledTimes(1);
    expect(host.writeFile).toHaveBeenCalledWith(PROJECT_APPS_PATH, JSON.stringify({ apps: [...existing, trimmedApp] }, null, 2) + '\n');
  });

  test('не записывает конфигурацию, если добавление превышает лимит количества приложений', async () => {
    const apps = Array.from({ length: 500 }, (_, index) => ({ label: 'App', applicationId: `com.example.app${index}` }));
    const host = fakeHost(async () => ({ content: JSON.stringify({ apps }) }));

    await expect(saveProjectApp(host, app, isCurrent)).rejects.toThrow('Configuration exceeds 500 apps.');

    expect(host.writeFile).not.toHaveBeenCalled();
  });

  test('проверяет размер итогового JSON с отступами перед записью', async () => {
    const apps = Array.from({ length: 260 }, (_, index) => ({ label: 'A'.repeat(200), applicationId: `com.example.app${index}` }));
    const content = JSON.stringify({ apps });
    const host = fakeHost(async () => ({ content }));
    expect(parseProjectApps(content)).toHaveLength(apps.length);

    await expect(saveProjectApp(host, app, isCurrent)).rejects.toThrow('Configuration exceeds 64 KiB.');

    expect(host.writeFile).not.toHaveBeenCalled();
  });

  test('не записывает конфигурацию с недопустимой новой меткой', async () => {
    const host = fakeHost(async () => ({ content: '{"apps":[]}' }));

    await expect(saveProjectApp(host, { ...app, label: '  ' }, isCurrent)).rejects.toThrow('Invalid label at index 0.');

    expect(host.writeFile).not.toHaveBeenCalled();
  });

  test('сообщает об ошибке записи без исходного сообщения и не повторяет запись', async () => {
    const host = fakeHost(async () => ({ content: '{"apps":[]}' }));
    host.writeFile.mockRejectedValue(new HostRequestError('HOST_UNAVAILABLE', 'secret'));

    await expect(saveProjectApp(host, app, isCurrent)).rejects.toThrow(/^Could not write the project apps configuration\.$/);

    expect(host.writeFile).toHaveBeenCalledTimes(1);
  });
});
