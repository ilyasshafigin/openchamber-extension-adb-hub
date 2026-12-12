import type { HostClient } from '@openchamber/sdk';
import { mountButton } from '@openchamber/sdk/ui';
import { ApkTargetChanged, copyScreenshot, installApk, readApkTarget, takeScreenshot } from '../shared/device-tools';
import { APK_MAX_BYTES, type DeviceScreenshot, type TransportSnapshot } from '../shared/protocol';
import { mountBackButton } from './back-button';

type Phase = 'idle' | 'screenshot' | 'checking' | 'uploading' | 'confirming' | 'installing' | 'cancelling';
const replaceApkLabel = 'Choose another APK';

export class DeviceToolsView {
  private root = document.createElement('section');
  private alive = true;
  private epoch = 0;
  private phase: Phase = 'idle';
  private screenshot: DeviceScreenshot | null = null;
  private copying = false;
  private screenshotError = '';
  private file: File | null = null;
  private apkTarget: TransportSnapshot | null = null;
  private message = '';
  private error = false;
  private sent = 0;
  private total = 0;
  private replacementResolver: ((replace: boolean) => void) | null = null;

  constructor(private host: HostClient, private serial: string, private deviceLabel: string, private current: () => boolean, private isSimulator: () => boolean, private back: () => void) {
    this.root.className = 'device-tools';
    this.paint();
  }

  isCurrent(): boolean { return this.alive && this.current(); }
  refresh(): void { this.paint(); }
  mount(parent: HTMLElement): void { if (this.root.parentElement !== parent) parent.replaceChildren(this.root); }
  dispose(): void { this.alive = false; this.epoch++; this.resolveReplacement(false); this.file = null; this.screenshot = null; this.root.remove(); }
  private active(version: number): boolean { return this.isCurrent() && this.epoch === version; }
  private element<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
    const node = document.createElement(tag); node.className = className; node.textContent = text; return node;
  }
  private button(parent: HTMLElement, label: string, action: () => void, disabled = false, primary = false): void {
    const root = this.element('div'); parent.append(root);
    mountButton(root, { label, size: 'sm', variant: primary ? 'default' : 'outline', disabled, onClick: action });
    const node = root.querySelector('button'); if (node) node.dataset.toolFocus = label;
  }

  private resolveReplacement(replace: boolean): void {
    const resolve = this.replacementResolver;
    if (!resolve) return;
    this.replacementResolver = null;
    const confirmed = replace && this.isCurrent();
    if (this.isCurrent()) { this.phase = confirmed ? 'installing' : 'cancelling'; this.paint(); }
    resolve(confirmed);
  }

  private async capture(): Promise<void> {
    if (this.phase !== 'idle' || !this.isCurrent()) return;
    const version = ++this.epoch; this.phase = 'screenshot'; this.screenshot = null; this.screenshotError = ''; this.paint();
    try { const result = await takeScreenshot(this.host, this.serial, () => this.active(version)); if (this.active(version)) this.screenshot = result; }
    catch (error) { if (this.active(version)) this.screenshotError = error instanceof Error ? error.message : 'Could not capture screenshot.'; }
    finally { if (this.active(version)) { this.phase = 'idle'; this.paint(); } }
  }

  private async copy(): Promise<void> {
    const screenshot = this.screenshot;
    if (!screenshot?.copyId || this.copying || !this.isCurrent()) return;
    this.copying = true; this.screenshotError = ''; this.paint();
    const current = () => this.isCurrent() && this.screenshot === screenshot;
    try {
      const copied = await copyScreenshot(this.host, screenshot.copyId, current);
      if (!current()) return;
      if (!copied) this.screenshotError = 'Could not copy the image. Capture a new screenshot and try again.';
      else await this.host.toast({ kind: 'success', message: 'Screenshot copied.' }).catch(() => {});
    } catch {
      if (current()) this.screenshotError = 'Could not copy the image. Capture a new screenshot and try again.';
    } finally {
      this.copying = false;
      if (this.isCurrent()) this.paint();
    }
  }

  private async choose(file: File | null): Promise<void> {
    if (this.phase !== 'idle' || !this.isCurrent()) return;
    const version = ++this.epoch; this.file = null; this.apkTarget = null; this.message = ''; this.error = false;
    if (!file) { this.paint(); return; }
    if (!file.name.toLowerCase().endsWith('.apk') || file.size <= 0 || file.size > APK_MAX_BYTES) {
      this.error = true; this.message = 'Choose an APK file up to 128 MiB.'; this.paint(); return;
    }
    this.file = file; this.phase = 'checking'; this.paint();
    try { const target = await readApkTarget(this.host, this.serial, () => this.active(version)); if (this.active(version)) this.apkTarget = target; }
    catch (error) { if (this.active(version)) { this.error = true; this.message = error instanceof Error ? error.message : 'Could not check Android user.'; } }
    finally { if (this.active(version)) { this.phase = 'idle'; this.paint(); } }
  }

  private async install(): Promise<void> {
    if (this.phase !== 'idle' || !this.file || !this.apkTarget || !this.isCurrent()) return;
    const version = ++this.epoch; const file = this.file; const snapshot = this.apkTarget;
    this.phase = 'uploading'; this.sent = 0; this.total = file.size; this.error = false; this.message = ''; this.paint();
    try {
      const result = await installApk(this.host, file, { serial: this.serial, snapshot }, () => this.active(version), (progress) => {
        if (!this.active(version)) return;
        this.phase = progress.phase;
        if (progress.phase === 'uploading') { this.sent = progress.sent; this.total = progress.total; }
        this.paint();
      }, () => {
        if (!this.active(version)) return Promise.resolve(false);
        return new Promise<boolean>((resolve) => {
          this.replacementResolver = resolve;
          this.phase = 'confirming';
          this.paint();
        });
      });
      if (this.active(version) && result === 'installed') { this.message = 'APK installed.'; this.file = null; this.apkTarget = null; }
    } catch (error) {
      if (this.active(version)) {
        this.error = true;
        if (error instanceof ApkTargetChanged) {
          this.apkTarget = null;
          this.message = `The installation target changed. Click “${replaceApkLabel}” and select the APK again.`;
        } else this.message = error instanceof Error ? error.message : 'Could not install APK.';
      }
    } finally {
      if (this.active(version)) { this.phase = 'idle'; this.paint(); }
      else if (this.isCurrent() && (this.phase as Phase) === 'cancelling') { this.phase = 'idle'; this.message = 'Upload cancelled.'; this.paint(); }
    }
  }

  private paint(restoreFocus?: string): void {
    if (!this.isCurrent()) return;
    const focus = restoreFocus ?? (document.activeElement instanceof HTMLElement && this.root.contains(document.activeElement) ? document.activeElement.dataset.toolFocus : undefined);
    const header = this.element('div', 'permissions-header');
    mountBackButton(header, this.back);
    header.append(this.element('h1', '', 'Device tools'));
    const device = this.element('p', 'device-tools-target', this.deviceLabel !== this.serial ? `${this.deviceLabel} · ${this.serial}` : this.serial);
    const screenshot = this.element('section', 'device-tool-section');
    screenshot.append(this.element('h2', '', 'Screenshot'));
    screenshot.append(this.element('p', 'device-tool-hint', 'Capture the current device screen. The preview stays in this panel.'));
    const screenshotControls = this.element('div', 'device-tool-actions screenshot-actions');
    this.button(screenshotControls, this.phase === 'screenshot' ? 'Capturing…' : 'Capture screenshot', () => void this.capture(), this.phase !== 'idle');
    if (this.screenshot) {
      const previewControls = this.element('div', 'screenshot-preview-actions');
      if (this.screenshot.copyId) this.button(previewControls, this.copying ? 'Copying…' : 'Copy PNG', () => void this.copy(), this.copying);
      this.button(previewControls, 'Clear', () => {
        this.screenshot = null;
        this.screenshotError = '';
        this.paint('Capture screenshot');
      }, this.copying || this.phase !== 'idle');
      screenshotControls.append(previewControls);
    }
    screenshot.append(screenshotControls);
    if (this.screenshotError) { const message = this.element('p', 'device-tool-message error', this.screenshotError); message.setAttribute('role', 'status'); screenshot.append(message); }
    if (this.screenshot) {
      const image = this.element('img', 'screenshot-preview'); image.src = `data:image/png;base64,${this.screenshot.pngBase64}`; image.alt = `Screenshot from ${this.deviceLabel}`;
      screenshot.append(image);
    }
    const install = this.element('section', 'device-tool-section');
    install.append(this.element('h2', '', 'Install APK'));
    install.append(this.element('p', 'device-tool-hint', 'Choose a local APK.'));
    if (this.isSimulator()) install.append(this.element('p', 'device-tool-message', 'On Android Simulator, installing an APK replaces the currently installed third-party app, even if the package IDs differ.'));
    const label = this.element('label', 'apk-file-label', this.file ? replaceApkLabel : 'Choose APK');
    const input = this.element('input', 'apk-file'); input.type = 'file'; input.accept = '.apk,application/vnd.android.package-archive'; input.disabled = this.phase !== 'idle';
    input.setAttribute('aria-label', this.file ? replaceApkLabel : 'Choose APK');
    input.addEventListener('change', () => void this.choose(input.files?.[0] ?? null)); label.append(input); install.append(label);
    if (this.file) {
      install.append(this.element('p', 'apk-file-detail', `${this.file.name} · ${(this.file.size / 1024 / 1024).toFixed(2)} MiB`));
      install.append(this.element('p', 'apk-file-detail', `${this.serial} · ${this.apkTarget === null ? (this.phase === 'checking' ? 'Checking Android user…' : 'Android user unavailable') : `Android user ${this.apkTarget.userId}`}`));
      if (this.phase === 'idle') this.button(install, 'Remove file', () => { this.epoch++; this.file = null; this.apkTarget = null; this.message = ''; this.paint(); });
    }
    const controls = this.element('div', 'device-tool-actions');
    if (this.phase === 'confirming') {
      const warning = this.element('p', 'device-tool-message', 'An app with the same package ID is already installed.');
      warning.setAttribute('role', 'status'); install.append(warning);
      this.button(controls, 'Replace installed app', () => this.resolveReplacement(true), false, true);
      this.button(controls, 'Cancel', () => this.resolveReplacement(false));
    } else this.button(controls, 'Install', () => void this.install(), this.phase !== 'idle' || !this.file || !this.apkTarget, true);
    if (this.phase === 'uploading') this.button(controls, 'Cancel upload', () => { this.epoch++; this.phase = 'cancelling'; this.paint(); });
    install.append(controls);
    if (this.phase === 'uploading') {
      const progress = this.element('progress', 'apk-progress'); progress.max = this.total || 1; progress.value = this.sent; progress.setAttribute('aria-label', 'APK upload progress'); install.append(progress);
      install.append(this.element('p', 'device-tool-hint', `Uploading ${Math.round(this.sent / (this.total || 1) * 100)}%`));
    } else if (this.phase === 'cancelling') install.append(this.element('p', 'device-tool-hint', 'Stopping upload…'));
    else if (this.phase === 'installing') install.append(this.element('p', 'device-tool-hint', 'Installing… This cannot be undone by leaving this panel.'));
    if (this.message) { const message = this.element('p', this.error ? 'device-tool-message error' : 'device-tool-message', this.message); message.setAttribute('role', 'status'); install.append(message); }
    this.root.replaceChildren(header, device, screenshot, install);
    if (focus) this.root.querySelector<HTMLElement>(`[data-tool-focus="${focus}"]`)?.focus({ preventScroll: true });
  }
}
