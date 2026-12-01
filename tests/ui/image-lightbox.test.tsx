// @vitest-environment jsdom
import React, { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ImageLightbox } from '../../src/web/ImageLightbox';

let root: Root | undefined;
let host: HTMLDivElement;
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function Gallery() {
  const [index, setIndex] = useState<number | null>(null);
  return <><button onClick={() => setIndex(0)}>Show image</button><ImageLightbox images={[
    { src: '/first.jpg', alt: 'First image', caption: 'First caption' },
    { src: '/second.jpg', alt: 'Second image', caption: 'Second caption' },
  ]} activeIndex={index} onChange={setIndex} /></>;
}

afterEach(async () => { if (root) await act(async () => root!.unmount()); root = undefined; host?.remove(); vi.unstubAllGlobals(); });

describe('image gallery', () => {
  it('opens at the selected image, navigates with arrows and controls, and returns focus on close', async () => {
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callback(0); return 1; });
    host = document.createElement('div'); document.body.append(host); root = createRoot(host);
    await act(async () => root!.render(<Gallery />));
    const trigger = host.querySelector<HTMLButtonElement>('button')!;
    trigger.focus(); await act(async () => trigger.click());
    expect(host.querySelector('[role="dialog"]')?.getAttribute('aria-modal')).toBe('true');
    expect(document.activeElement).toBe(host.querySelector('button[aria-label="Close image gallery"]'));
    expect(host.querySelector('.image-lightbox__count')?.textContent).toBe('1 of 2');
    expect(host.querySelector('.image-lightbox img')?.getAttribute('src')).toBe('/first.jpg');
    expect(host.querySelector('.image-lightbox figcaption')?.textContent).toBe('First caption');

    await act(async () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' })));
    expect(host.querySelector('.image-lightbox img')?.getAttribute('src')).toBe('/second.jpg');
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Previous image"]')!.click());
    expect(host.querySelector('.image-lightbox img')?.getAttribute('src')).toBe('/first.jpg');
    await act(async () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('keeps focus inside the modal when tabbing at either edge', async () => {
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callback(0); return 1; });
    host = document.createElement('div'); document.body.append(host); root = createRoot(host);
    await act(async () => root!.render(<Gallery />));
    await act(async () => host.querySelector<HTMLButtonElement>('button')!.click());
    const controls = [...host.querySelectorAll<HTMLButtonElement>('.image-lightbox button')];
    controls[0].focus();
    await act(async () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true })));
    expect(document.activeElement).toBe(controls.at(-1));
    controls.at(-1)!.focus();
    await act(async () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab' })));
    expect(document.activeElement).toBe(controls[0]);
  });
});
