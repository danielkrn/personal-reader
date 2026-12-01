import { useEffect, useRef } from 'react';
import Icon from './Icon';
import './image-lightbox.css';

export type LightboxImage = { src: string; alt?: string | null; caption?: string | null };

/** A small controlled gallery overlay. The caller owns thumbnail and article rendering. */
export function ImageLightbox({ images, activeIndex, onChange }: {
  images: LightboxImage[];
  activeIndex: number | null;
  onChange: (index: number | null) => void;
}) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const wasOpen = useRef(false);
  const open = activeIndex !== null && activeIndex >= 0 && activeIndex < images.length;
  const image = open ? images[activeIndex] : null;

  useEffect(() => {
    if (open && !wasOpen.current) {
      triggerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      requestAnimationFrame(() => closeRef.current?.focus());
    } else if (!open && wasOpen.current) {
      triggerRef.current?.focus();
      triggerRef.current = null;
    }
    wasOpen.current = open;
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); onChange(null); }
      else if (event.key === 'ArrowLeft' && images.length > 1) { event.preventDefault(); onChange((activeIndex! + images.length - 1) % images.length); }
      else if (event.key === 'ArrowRight' && images.length > 1) { event.preventDefault(); onChange((activeIndex! + 1) % images.length); }
      else if (event.key === 'Tab') {
        const controls = Array.from(document.querySelectorAll<HTMLElement>('.image-lightbox button:not(:disabled)'));
        if (controls.length < 2) { event.preventDefault(); closeRef.current?.focus(); return; }
        const first = controls[0]; const last = controls.at(-1)!;
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, activeIndex, images.length, onChange]);

  if (!open || !image) return null;
  const move = (delta: number) => onChange((activeIndex! + delta + images.length) % images.length);
  return <div className="image-lightbox" role="dialog" aria-modal="true" aria-label="Image gallery" onMouseDown={(event) => { if (event.target === event.currentTarget) onChange(null); }}>
    <div className="image-lightbox__toolbar">
      <span className="image-lightbox__count" aria-live="polite">{activeIndex! + 1} of {images.length}</span>
      <button ref={closeRef} type="button" className="image-lightbox__button image-lightbox__close" aria-label="Close image gallery" onClick={() => onChange(null)}><Icon name="x" /></button>
    </div>
    <div className="image-lightbox__stage">
      {images.length > 1 && <button type="button" className="image-lightbox__button image-lightbox__previous" aria-label="Previous image" onClick={() => move(-1)}><Icon name="chevron-left" /></button>}
      <figure className="image-lightbox__figure">
        <img key={image.src} src={image.src} alt={image.alt ?? ''} />
        {image.caption && <figcaption>{image.caption}</figcaption>}
      </figure>
      {images.length > 1 && <button type="button" className="image-lightbox__button image-lightbox__next" aria-label="Next image" onClick={() => move(1)}><Icon name="chevron-right" /></button>}
    </div>
  </div>;
}
