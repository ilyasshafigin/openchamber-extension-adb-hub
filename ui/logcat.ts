import { mountButton } from '@openchamber/sdk/ui';
import type { HostClient } from '@openchamber/sdk';
import type { HubState } from '../shared/model';
import { LIMITS, TOPIC } from '../shared/logcat-protocol';
import type { Batch, Snapshot } from '../shared/logcat-protocol';
import { isBatch, isSnapshot, LogModel } from './logcat-model';
import { compileQuery, MAX_FAVORITES, MAX_QUERY_LENGTH, querySuggestions, readFavorites } from './logcat-query';
import { mountBackButton } from './back-button';

export class LogcatView {
  private readonly model = new LogModel();
  private readonly root = document.createElement('section');
  private readonly header = document.createElement('div');
  private readonly source = document.createElement('div');
  private readonly message = document.createElement('div');
  private readonly filter = document.createElement('input');
  private readonly suggestions = document.createElement('div');
  private readonly logs = document.createElement('div');
  private readonly counts = document.createElement('div');
  private readonly favorites = document.createElement('select');
  private readonly favoriteButton = document.createElement('button');
  private readonly controls = document.createElement('div');
  private readonly secondary = document.createElement('div');
  private unsubscribe: (() => void) | null = null;
  private alive = true;
  private busy = false;
  private pending: Batch[] | null = null;
  private pendingEntries = 0;
  private pendingChars = 0;
  private overflow = false;
  private notice = '';
  private error = false;
  private query = '';
  private saved: string[] = [];
  private storageReady = false;
  private storageBusy = false;
  private paused = false;
  private dirty = false;
  private paintedBoundary: { instanceId: string; runId: number; clearedThroughSeq: number } | null = null;
  private suggestionsList: ReturnType<typeof querySuggestions> = [];
  private suggestionIndex = -1;
  private dismissed = false;
  private target: HubState;

  constructor(private readonly host: HostClient, target: HubState, back: () => void, storageAvailable: boolean) {
    this.target = target;
    this.root.className = 'logcat';
    this.root.setAttribute('aria-label', 'Logcat');
    this.header.className = 'logcat-header';
    const title = document.createElement('div');
    title.className = 'logcat-title';
    mountBackButton(title, back);
    const heading = document.createElement('h1'); heading.textContent = 'Logcat';
    title.append(heading);
    this.source.className = 'logcat-source';
    this.controls.className = 'logcat-actions';
    this.message.className = 'logcat-message'; this.message.setAttribute('role', 'status');
    this.header.append(title, this.source, this.controls, this.message);

    const filterArea = document.createElement('div'); filterArea.className = 'logcat-filter';
    const filterWrap = document.createElement('div'); filterWrap.className = 'logcat-filter-wrap';
    this.filter.className = 'logcat-input'; this.filter.type = 'text'; this.filter.autocomplete = 'off';
    this.filter.spellcheck = false; this.filter.maxLength = MAX_QUERY_LENGTH;
    this.filter.placeholder = 'Filter logs'; this.filter.setAttribute('aria-label', 'Filter logs');
    this.filter.setAttribute('role', 'combobox'); this.filter.setAttribute('aria-autocomplete', 'list');
    this.filter.setAttribute('aria-expanded', 'false'); this.filter.setAttribute('aria-controls', 'logcat-suggestions');
    this.suggestions.id = 'logcat-suggestions'; this.suggestions.className = 'logcat-suggestions';
    this.suggestions.setAttribute('role', 'listbox'); this.suggestions.setAttribute('aria-label', 'Filter suggestions');
    this.suggestions.hidden = true; filterWrap.append(this.filter, this.suggestions);
    const tools = document.createElement('details'); tools.className = 'logcat-tools';
    const summary = document.createElement('summary'); summary.textContent = 'More';
    const toolBody = document.createElement('div'); toolBody.className = 'logcat-tool-body';
    this.secondary.className = 'logcat-secondary';
    this.favorites.setAttribute('aria-label', 'Favorite filters'); this.favorites.className = 'logcat-select';
    this.favoriteButton.type = 'button'; this.favoriteButton.className = 'logcat-favorite';
    toolBody.append(this.secondary, this.favorites, this.favoriteButton);
    const hint = document.createElement('p'); hint.className = 'logcat-hint';
    hint.textContent = 'Try tag:, -message:, process:, level: or is:. Combine with & or |.';
    toolBody.append(hint); tools.append(summary, toolBody);
    filterArea.append(filterWrap, tools);
    this.counts.className = 'logcat-counts';
    this.logs.className = 'logcat-entries'; this.logs.tabIndex = 0; this.logs.setAttribute('aria-label', 'Logcat entries');
    this.root.append(this.header, filterArea, this.counts, this.logs);

    this.filter.addEventListener('input', () => { this.query = this.filter.value; this.dismissed = false; this.updateSuggestions(); this.paintRows(true); this.paintFavorites(); });
    this.filter.addEventListener('focus', () => { this.dismissed = false; this.updateSuggestions(); });
    this.filter.addEventListener('click', () => { this.dismissed = false; this.updateSuggestions(); });
    this.filter.addEventListener('keyup', (event) => { if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) this.updateSuggestions(); });
    this.filter.addEventListener('blur', () => this.closeSuggestions());
    this.filter.addEventListener('keydown', (event) => this.suggestionKey(event));
    this.favorites.addEventListener('change', () => {
      const selected = this.saved[Number(this.favorites.value) - 1];
      if (selected !== undefined) { this.query = selected; this.filter.value = selected; this.paintRows(true); this.paintFavorites(); }
    });
    this.favoriteButton.addEventListener('click', () => void this.toggleFavorite());
    this.logs.addEventListener('mouseup', () => { if (this.dirty && !this.paused && !this.selection()) this.paintRows(); });
    this.unsubscribe = host.onServiceEvent(({ topic, data }) => {
      if (topic !== TOPIC || !isBatch(data)) return;
      if (this.pending) { this.enqueue(data); return; }
      if (this.model.batch(data)) void this.sync();
      else this.paint();
    });
    void this.sync();
    if (storageAvailable) void host.storage.get('logcat-favorite-queries', { scope: 'device' }).then((value) => {
      if (!this.alive) return;
      this.saved = readFavorites(value); this.storageReady = true; this.paintFavorites();
    }).catch(() => { if (this.alive) { this.notice = 'Favorites are unavailable.'; this.paint(); } });
    this.paint();
  }

  mount(parent: HTMLElement): void { parent.replaceChildren(this.root); }
  dispose(): void { this.alive = false; this.unsubscribe?.(); this.unsubscribe = null; this.root.remove(); }
  updateTarget(target: HubState): void { this.target = target; this.paintHeader(); }
  reconnect(): void { void this.sync(); }

  private enqueue(batch: Batch): void {
    const size = JSON.stringify(batch).length;
    if (!this.pending || this.pendingEntries + batch.entries.length > LIMITS.pendingEntries || this.pendingChars + size > LIMITS.pendingChars || this.pending.length >= LIMITS.pendingEntries) { this.overflow = true; return; }
    this.pending.push(batch); this.pendingEntries += batch.entries.length; this.pendingChars += size;
  }

  private async request(path: string, body?: object): Promise<Snapshot> {
    const response = await this.host.serviceRequest({ method: body ? 'POST' : 'GET', path: `/logcat/${path}`, ...(body ? { body: JSON.stringify(body) } : {}) });
    let value: unknown;
    try { value = JSON.parse(response.body); } catch { throw new Error('Could not read Logcat state. Try again.'); }
    if (response.status < 200 || response.status >= 300) {
      const message = typeof value === 'object' && value !== null && 'message' in value && typeof value.message === 'string' ? value.message : 'Logcat request failed. Try again.';
      throw new Error(message);
    }
    if (!isSnapshot(value)) throw new Error('Could not read Logcat state. Try again.');
    return value;
  }

  private async sync(path = 'state', body?: object, retries = 1): Promise<void> {
    if (this.busy || !this.alive) return;
    this.busy = true; this.notice = ''; this.error = false;
    this.pending = []; this.pendingEntries = 0; this.pendingChars = 0; this.overflow = false;
    this.paintHeader();
    let retry = false;
    try {
      const snapshot = await this.request(path, body);
      if (!this.alive) return;
      this.model.snapshot(snapshot);
      for (const batch of this.pending ?? []) {
        if (batch.state.instanceId !== snapshot.state.instanceId) { retry = true; continue; }
        retry = this.model.batch(batch) || retry;
      }
      retry ||= this.overflow;
    } catch (error) {
      if (!this.alive) return;
      this.error = true; this.notice = error instanceof Error ? error.message : 'Logcat request failed. Try again.';
      retry = path !== 'state';
    } finally {
      this.pending = null; this.busy = false;
      if (this.alive) this.paint();
    }
    if (retry && this.alive && retries > 0) {
      const saved = this.notice;
      await this.sync('state', undefined, retries - 1);
      if (saved && this.alive) { this.notice = saved; this.error = true; this.paintHeader(); }
    } else if (retry && this.alive) {
      this.notice = 'Some events were missed. Reopen Logcat to refresh.'; this.error = true; this.paintHeader();
    }
  }

  private makeButton(label: string, onClick: () => void, disabled = false, primary = false): HTMLElement {
    const root = document.createElement('div');
    root.dataset.logcatControl = label;
    mountButton(root, { label, size: 'sm', variant: primary ? 'default' : 'outline', disabled, onClick });
    return root;
  }

  private paintHeader(): void {
    if (!this.alive) return;
    const focused = document.activeElement instanceof HTMLElement ? document.activeElement.closest<HTMLElement>('[data-logcat-control]')?.dataset.logcatControl : undefined;
    const state = this.model.state;
    const active = state && ['starting', 'running', 'stopping'].includes(state.status);
    const current = this.target;
    const valid = !!current.project && !current.projectLoading && !!current.target && current.targetAvailable && !current.loadingDevices && !current.loadingPackages && !current.saving;
    const source = state?.serial && state.packageName ? `${state.packageName} · ${state.serial}` : 'No capture source';
    const status = !state ? (this.error ? 'Unavailable' : 'Loading capture…') : state.status === 'running' ? (state.pids.length ? 'Capturing' : 'Waiting for process') : ({ starting: 'Starting…', stopping: 'Stopping…', idle: 'Stopped', error: 'Error' } as const)[state.status];
    this.source.replaceChildren();
    const title = document.createElement('strong'); title.textContent = source; title.title = source;
    const label = document.createElement('span'); label.className = `logcat-state${active ? ' live' : ''}`; label.textContent = status;
    this.source.append(title, label);
    if (active && (!current.project || current.projectLoading || !current.target || state?.serial !== current.target.serial || state.packageName !== current.target.packageName)) {
      const mismatch = document.createElement('div'); mismatch.className = 'logcat-mismatch';
      mismatch.textContent = current.project && !current.projectLoading && current.target
        ? `Current target: ${current.target.packageName} · ${current.target.serial}`
        : 'Current target is unavailable. Capture continues on the source above.';
      this.source.append(mismatch);
    } else if (!active && valid && current.target && (state?.serial !== current.target.serial || state.packageName !== current.target.packageName)) {
      const nextTarget = document.createElement('div'); nextTarget.className = 'logcat-next-target';
      nextTarget.textContent = `Start will capture: ${current.target.packageName} · ${current.target.serial}`;
      this.source.append(nextTarget);
    }
    const start = this.makeButton('Start', () => {
      const now = this.target;
      if (!now.project || now.projectLoading || !now.target || !now.targetAvailable || now.loadingDevices || now.loadingPackages || now.saving) return;
      void this.sync('start', { serial: now.target.serial, packageName: now.target.packageName });
    }, this.busy || !state || !!active || state.status === 'error' || !valid, true);
    const stop = this.makeButton('Stop', () => {
      const shown = this.model.state;
      if (shown && shown.runId > 0 && ['starting', 'running', 'error'].includes(shown.status)) void this.sync('stop', { instanceId: shown.instanceId, runId: shown.runId });
    }, this.busy || !state || state.runId === 0 || !['starting', 'running', 'error'].includes(state.status));
    const pause = this.makeButton(this.paused ? 'Resume scrolling' : 'Pause scrolling', () => { this.paused = !this.paused; this.paintHeader(); if (!this.paused) this.paintRows(true); });
    const clear = this.makeButton('Clear buffer', () => {
      const shown = this.model.state;
      if (shown) void this.sync('clear', { instanceId: shown.instanceId, runId: shown.runId });
    }, this.busy || !state);
    const copy = this.makeButton('Copy selection', () => void this.copySelection());
    copy.addEventListener('mousedown', (event) => event.preventDefault());
    this.controls.replaceChildren(start, stop);
    if (!state && this.error) this.controls.append(this.makeButton('Retry', () => void this.sync(), this.busy));
    this.secondary.replaceChildren(pause, clear, copy);
    if (focused) {
      const wrapper = [...Array.from(this.controls.children), ...Array.from(this.secondary.children)].find((node) => (node as HTMLElement).dataset.logcatControl === focused);
      const button = wrapper?.querySelector('button');
      if (button && !button.disabled) button.focus({ preventScroll: true });
    }
    const normalMessages = ['Capture has not started.', 'Capture started.', 'Capture stopped.', 'Stopping capture…', 'Waiting for app processes…'];
    const stateMessage = state?.message && !normalMessages.includes(state.message) ? state.message : '';
    this.message.textContent = this.notice || stateMessage || (!valid && !active ? 'Choose an available target before starting capture.' : '');
    this.message.classList.toggle('error', this.error || state?.status === 'error');
  }

  private selection(): Selection | null {
    const selected = window.getSelection();
    return selected && !selected.isCollapsed && selected.rangeCount && this.logs.contains(selected.getRangeAt(0).commonAncestorContainer) ? selected : null;
  }
  private async copySelection(): Promise<void> {
    const text = this.selection()?.toString();
    if (!text) { this.notice = 'Select text in the log area.'; this.error = true; this.paintHeader(); return; }
    if (text.length > LIMITS.clipboardChars) { this.notice = 'Selection exceeds 32,000 characters. Select a smaller fragment.'; this.error = true; this.paintHeader(); return; }
    try { await this.host.writeClipboard(text); this.notice = 'Selection copied.'; this.error = false; }
    catch { this.notice = 'Could not copy selection.'; this.error = true; }
    this.paintHeader();
  }

  private paint(): void { this.paintHeader(); this.paintFavorites(); this.paintRows(); }
  private paintRows(force = false): void {
    if (!this.alive) return;
    const state = this.model.state;
    const boundaryChanged = !!state && (!this.paintedBoundary || this.paintedBoundary.instanceId !== state.instanceId || this.paintedBoundary.runId !== state.runId || this.paintedBoundary.clearedThroughSeq !== state.clearedThroughSeq);
    const matches = this.model.entries.filter(compileQuery(this.query));
    this.counts.textContent = `${matches.length} entries · showing last ${Math.min(matches.length, 500)}${this.paused ? ' · scrolling paused' : ''}${this.model.omitted ? ` · ${this.model.omitted} omitted from snapshot` : ''}`;
    if (!force && !boundaryChanged && (this.paused || this.selection())) { this.dirty = true; return; }
    this.dirty = false;
    const fragment = document.createDocumentFragment();
    if (!matches.length) { const empty = document.createElement('p'); empty.className = 'logcat-empty'; empty.textContent = this.model.entries.length ? 'No entries match this filter.' : 'Entries appear here after capture starts. Logs remain local and may contain personal data.'; fragment.append(empty); }
    for (const entry of matches.slice(-500)) {
      const row = document.createElement('div'); row.className = `logcat-line level-${entry.level}`;
      for (const text of [entry.time, entry.level, entry.tag, entry.text + (entry.truncated ? ' … [truncated]' : '')]) { const part = document.createElement('span'); part.textContent = text; row.append(part); }
      fragment.append(row);
    }
    const scroll = this.logs.scrollTop;
    this.logs.replaceChildren(fragment);
    this.paintedBoundary = state ? { instanceId: state.instanceId, runId: state.runId, clearedThroughSeq: state.clearedThroughSeq } : null;
    this.logs.scrollTop = this.paused ? scroll : this.logs.scrollHeight;
  }

  private closeSuggestions(): void { this.suggestions.hidden = true; this.filter.setAttribute('aria-expanded', 'false'); this.filter.removeAttribute('aria-activedescendant'); this.suggestionIndex = -1; }
  private updateSuggestions(): void {
    if (document.activeElement !== this.filter || this.dismissed) { this.closeSuggestions(); return; }
    this.suggestionsList = querySuggestions(this.filter.value, this.filter.selectionStart ?? this.filter.value.length, this.model.entries);
    this.suggestionIndex = -1; this.suggestions.replaceChildren();
    this.suggestionsList.forEach((item, index) => {
      const option = document.createElement('div'); option.id = `logcat-option-${index}`; option.className = 'logcat-suggestion'; option.setAttribute('role', 'option'); option.setAttribute('aria-selected', 'false'); option.textContent = item.label;
      option.addEventListener('pointerdown', (event) => { event.preventDefault(); this.applySuggestion(index); }); this.suggestions.append(option);
    });
    this.suggestions.hidden = !this.suggestionsList.length; this.filter.setAttribute('aria-expanded', String(!!this.suggestionsList.length));
  }
  private applySuggestion(index: number): void {
    const item = this.suggestionsList[index]; if (!item) return;
    this.query = this.filter.value = item.query; this.filter.focus(); this.filter.setSelectionRange(item.caret, item.caret);
    this.dismissed = true; this.closeSuggestions(); this.paintRows(true); this.paintFavorites();
  }
  private suggestionKey(event: KeyboardEvent): void {
    if (event.key === 'Escape') { if (!this.suggestions.hidden) { event.preventDefault(); event.stopPropagation(); } this.dismissed = true; this.closeSuggestions(); return; }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (this.suggestions.hidden) { this.dismissed = false; this.updateSuggestions(); }
      if (!this.suggestionsList.length || this.suggestions.hidden) return;
      event.preventDefault(); this.suggestionIndex = this.suggestionIndex < 0 ? (event.key === 'ArrowDown' ? 0 : this.suggestionsList.length - 1) : (this.suggestionIndex + (event.key === 'ArrowDown' ? 1 : -1) + this.suggestionsList.length) % this.suggestionsList.length;
      Array.from(this.suggestions.children).forEach((node, index) => node.setAttribute('aria-selected', String(index === this.suggestionIndex)));
      this.filter.setAttribute('aria-activedescendant', `logcat-option-${this.suggestionIndex}`);
      this.suggestions.children[this.suggestionIndex]?.scrollIntoView({ block: 'nearest' });
    } else if (event.key === 'Enter' && !this.suggestions.hidden && this.suggestionIndex >= 0) { event.preventDefault(); this.applySuggestion(this.suggestionIndex); }
  }
  private paintFavorites(): void {
    const starred = this.saved.includes(this.query.trim());
    this.favorites.replaceChildren(new Option('Favorite filters', ''), ...this.saved.map((value, index) => new Option(value, String(index + 1))));
    this.favorites.value = starred ? String(this.saved.indexOf(this.query.trim()) + 1) : '';
    this.favorites.disabled = !this.storageReady || this.storageBusy || !this.saved.length;
    this.favoriteButton.disabled = !this.storageReady || this.storageBusy || !this.query.trim();
    this.favoriteButton.textContent = starred ? '★' : '☆'; this.favoriteButton.setAttribute('aria-pressed', String(starred));
    this.favoriteButton.setAttribute('aria-label', starred ? 'Remove filter from favorites' : 'Save filter to favorites');
  }
  private async toggleFavorite(): Promise<void> {
    const value = this.query.trim(); if (!value || !this.storageReady || this.storageBusy) return;
    const next = this.saved.includes(value) ? this.saved.filter((item) => item !== value) : [...this.saved, value];
    if (next.length > MAX_FAVORITES) { this.notice = `You can save up to ${MAX_FAVORITES} favorites.`; this.error = true; this.paintHeader(); return; }
    this.storageBusy = true; this.paintFavorites();
    try { await this.host.storage.set('logcat-favorite-queries', next, { scope: 'device' }); if (this.alive) this.saved = next; }
    catch { if (this.alive) { this.notice = 'Could not save favorites. Try again.'; this.error = true; } }
    finally { this.storageBusy = false; if (this.alive) { this.paintFavorites(); this.paintHeader(); } }
  }
}
