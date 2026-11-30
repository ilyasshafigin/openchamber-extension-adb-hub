import { HostRequestError, type HostClient } from '@openchamber/sdk';

export type ProjectApp = { label: string; applicationId: string };

export const PROJECT_APPS_PATH = '.openchamber/adb-hub.json';

const applicationIdPattern = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)+$/;

export function parseProjectApps(content: string): ProjectApp[] {
  if (content.length > 64 * 1024) throw new Error('Configuration exceeds 64 KiB.');
  let value: unknown;
  try { value = JSON.parse(content); } catch { throw new Error('Invalid JSON.'); }
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Array.isArray((value as { apps?: unknown }).apps)) {
    throw new Error('Expected an object with an apps array.');
  }
  if (Object.keys(value).some(key => key !== 'apps')) throw new Error('Unexpected configuration field.');
  const apps = (value as { apps: unknown[] }).apps;
  if (apps.length > 500) throw new Error('Configuration exceeds 500 apps.');
  const ids = new Set<string>();
  return apps.map((app, index) => {
    if (!app || typeof app !== 'object' || Array.isArray(app)) throw new Error(`Invalid app at index ${index}.`);
    if (Object.keys(app).some(key => key !== 'label' && key !== 'applicationId')) throw new Error(`Unexpected app field at index ${index}.`);
    const { label, applicationId } = app as Record<string, unknown>;
    if (typeof label !== 'string' || !label.trim() || label.length > 200 || /[\x00-\x1f\x7f]/.test(label)) {
      throw new Error(`Invalid label at index ${index}.`);
    }
    if (typeof applicationId !== 'string' || applicationId.length > 255 || !applicationIdPattern.test(applicationId)) {
      throw new Error(`Invalid applicationId at index ${index}.`);
    }
    if (ids.has(applicationId)) throw new Error(`Duplicate applicationId at index ${index}.`);
    ids.add(applicationId);
    return { label, applicationId };
  });
}

export async function saveProjectApp(
  host: Pick<HostClient, 'readFile' | 'writeFile'>,
  app: ProjectApp,
  isCurrent: () => boolean,
): Promise<'added' | 'already-present'> {
  const checkScope = () => {
    if (!isCurrent()) throw new Error('The project changed. Reopen Add to project and try again.');
  };

  let content: string;
  checkScope();
  try {
    ({ content } = await host.readFile(PROJECT_APPS_PATH));
  } catch (error) {
    if (!(error instanceof HostRequestError && error.code === 'NOT_FOUND')) {
      throw new Error('Could not read the project apps configuration.');
    }
    content = '{"apps":[]}';
  }

  const apps = parseProjectApps(content);
  if (apps.some(({ applicationId }) => applicationId === app.applicationId)) return 'already-present';

  const nextContent = JSON.stringify({ apps: [...apps, { ...app, label: app.label.trim() }] }, null, 2) + '\n';
  parseProjectApps(nextContent);
  checkScope();
  try {
    await host.writeFile(PROJECT_APPS_PATH, nextContent);
  } catch {
    throw new Error('Could not write the project apps configuration.');
  }
  return 'added';
}
