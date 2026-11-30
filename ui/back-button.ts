import { mountButton } from '@openchamber/sdk/ui';

export function mountBackButton(parent: HTMLElement, onClick: () => void): void {
  const root = document.createElement('div');
  root.className = 'back-button';
  root.dataset.focusKey = 'button:Back to target';
  parent.append(root);
  mountButton(root, { label: '←', variant: 'ghost', size: 'sm', onClick });
  const button = root.querySelector('button');
  if (button) {
    button.setAttribute('aria-label', 'Back to target');
    button.title = 'Back to target';
    button.dataset.toolFocus = 'Back to target';
  }
}
