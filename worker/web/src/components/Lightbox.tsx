import { useEffect, useRef } from "react";

export interface LightboxImage {
  src: string;
  alt: string;
  caption: string | null;
}

// One picture full size over the page: ← / → (keys or buttons) move between them, Escape, the ✕
// or a click beside the picture closes it.
export function Lightbox({ images, index, onIndex, onClose }: { images: LightboxImage[]; index: number; onIndex: (i: number) => void; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  const image = images[index];
  const many = images.length > 1;
  const step = (by: number) => onIndex((index + by + images.length) % images.length);

  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    if (!el.open) el.showModal();
    const handle = () => close.current();
    el.addEventListener("close", handle);
    return () => el.removeEventListener("close", handle);
  }, []);

  return (
    <dialog
      ref={dialog}
      className="lightbox"
      aria-label={image.caption ?? `Скріншот ${index + 1}`}
      onClick={(e) => e.target === e.currentTarget && dialog.current?.close()}
      onKeyDown={(e) => {
        if (!many) return;
        if (e.key === "ArrowLeft") step(-1);
        if (e.key === "ArrowRight") step(1);
      }}
    >
      <figure className="lightbox__figure" onClick={(e) => e.target === e.currentTarget && dialog.current?.close()}>
        <img className="lightbox__img" src={image.src} alt={image.alt} width={400} height={480} />
        <figcaption className="small muted">
          {image.caption}
          {many && <span className="lightbox__count"> {index + 1} / {images.length}</span>}
        </figcaption>
      </figure>
      <button type="button" className="icon-button lightbox__close" aria-label="Закрити" onClick={() => dialog.current?.close()}>
        <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
          <path d="M4 4l10 10M14 4L4 14" />
        </svg>
      </button>
      {many && (
        <>
          <button type="button" className="icon-button lightbox__nav lightbox__nav--prev" aria-label="Попередній" onClick={() => step(-1)}>
            ‹
          </button>
          <button type="button" className="icon-button lightbox__nav lightbox__nav--next" aria-label="Наступний" onClick={() => step(1)}>
            ›
          </button>
        </>
      )}
    </dialog>
  );
}
