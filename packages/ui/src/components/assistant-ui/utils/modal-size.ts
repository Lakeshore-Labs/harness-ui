"use client";

import {
  type KeyboardEvent,
  type PointerEvent,
  type RefObject,
  useRef,
  useState,
} from "react";

export type ModalView = "thread" | "list";

type ModalSize = { readonly width: number; readonly height: number };

// Edited: which way a panel grows, 1 left and up, -1 right and down: the modal's is its top inline-start corner; a host
// whose panel opens another way (the orb's) says which.
export type Grows = { readonly x: 1 | -1; readonly y: 1 | -1 };

type ResizeDrag = {
  readonly pointerId: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly grows: Grows;
  last: ModalSize | null;
};

const SIZE_STORAGE_KEY = "aui-modal-size";
const MIN_SIZE: ModalSize = { width: 320, height: 400 };
// The trigger and its offsets sit below the modal, so the height leaves room for them.
const VIEWPORT_INSET: ModalSize = { width: 32, height: 96 };
const RESIZE_STEP = 16;

const clampSize = ({ width, height }: ModalSize, min: ModalSize): ModalSize => ({
  width: Math.round(
    Math.max(
      min.width,
      Math.min(width, window.innerWidth - VIEWPORT_INSET.width),
    ),
  ),
  height: Math.round(
    Math.max(
      min.height,
      Math.min(height, window.innerHeight - VIEWPORT_INSET.height),
    ),
  ),
});

const readStoredSize = (key: string, min: ModalSize): ModalSize | null => {
  if (typeof window === "undefined") return null;
  try {
    const stored: unknown = JSON.parse(
      window.localStorage.getItem(key) ?? "null",
    );
    if (typeof stored !== "object" || stored === null) return null;
    const { width, height } = stored as Record<string, unknown>;
    if (typeof width !== "number" || typeof height !== "number") return null;
    return clampSize({ width, height }, min);
  } catch {
    return null;
  }
};

const storeSize = (key: string, size: ModalSize | null) => {
  try {
    if (size) {
      window.localStorage.setItem(key, JSON.stringify(size));
    } else {
      window.localStorage.removeItem(key);
    }
  } catch {
    // Without storage the size lasts until the page reloads.
  }
};

const isRtl = (element: Element) =>
  getComputedStyle(element).direction === "rtl";

// Edited: a pane over the page until the pointer is released. A frame (a host's app) is its own document, and the pointer
// over it goes to it, whatever captured it here, so the resize would stop at its edge (the orb's shield, for its drags).
const shieldFrames = () => {
  const shield = document.createElement("div");
  shield.style.cssText = "position:fixed;inset:0;z-index:2147483000";
  document.body.append(shield);
  const released = new AbortController();
  for (const type of ["pointerup", "pointercancel"])
    window.addEventListener(
      type,
      () => {
        shield.remove();
        released.abort();
      },
      { capture: true, signal: released.signal },
    );
};

// Edited: where the size is kept, the least size and the way it grows are options, for a panel that isn't the modal.
export const useModalSize = (
  contentRef: RefObject<HTMLElement | null>,
  {
    storageKey = SIZE_STORAGE_KEY,
    min = MIN_SIZE,
    grows,
  }: { storageKey?: string; min?: ModalSize; grows?: Grows } = {},
) => {
  const [size, setSize] = useState(() => readStoredSize(storageKey, min));
  const growsFrom = (content: Element): Grows =>
    grows ?? { x: isRtl(content) ? -1 : 1, y: 1 };
  const dragRef = useRef<ResizeDrag | null>(null);

  const commitSize = (next: ModalSize | null) => {
    setSize(next);
    storeSize(storageKey, next);
  };

  const sizeFromPointer = (
    drag: ResizeDrag,
    event: PointerEvent<HTMLElement>,
  ) =>
    clampSize({
      width: drag.width - (event.clientX - drag.x) * drag.grows.x,
      height: drag.height - (event.clientY - drag.y) * drag.grows.y,
    }, min);

  const takeDrag = (event: PointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return null;
    dragRef.current = null;
    return drag;
  };

  const reset = () => {
    dragRef.current = null;
    commitSize(null);
  };

  return {
    size,
    reset,
    handleProps: {
      onPointerDown: (event: PointerEvent<HTMLElement>) => {
        const content = contentRef.current;
        if (event.button !== 0 || !content) return;
        const rect = content.getBoundingClientRect();
        dragRef.current = {
          pointerId: event.pointerId,
          x: event.clientX,
          y: event.clientY,
          width: rect.width,
          height: rect.height,
          grows: growsFrom(content),
          last: null,
        };
        event.currentTarget.setPointerCapture(event.pointerId);
        shieldFrames();
        event.preventDefault();
      },
      onPointerMove: (event: PointerEvent<HTMLElement>) => {
        const drag = dragRef.current;
        if (!drag || drag.pointerId !== event.pointerId) return;
        // Edited: released while this handle was gone (its panel hidden mid-drag), the drag is over.
        if (!event.buttons) {
          dragRef.current = null;
          return;
        }
        if (!drag.last && event.clientX === drag.x && event.clientY === drag.y)
          return;
        drag.last = sizeFromPointer(drag, event);
        setSize(drag.last);
      },
      onPointerUp: (event: PointerEvent<HTMLElement>) => {
        const drag = takeDrag(event);
        if (!drag) return;
        if (drag.last || event.clientX !== drag.x || event.clientY !== drag.y) {
          commitSize(sizeFromPointer(drag, event));
        }
      },
      onPointerCancel: (event: PointerEvent<HTMLElement>) => {
        const drag = takeDrag(event);
        if (drag?.last) commitSize(drag.last);
      },
      onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
        const content = contentRef.current;
        if (!content) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          reset();
          return;
        }
        const step = event.shiftKey ? RESIZE_STEP * 4 : RESIZE_STEP;
        const { x, y } = growsFrom(content);
        const changes: Record<string, readonly [number, number]> = {
          ArrowUp: [0, step * y],
          ArrowDown: [0, -step * y],
          ArrowLeft: [step * x, 0],
          ArrowRight: [-step * x, 0],
        };
        const change = changes[event.key];
        if (!change) return;
        event.preventDefault();
        const rect = content.getBoundingClientRect();
        commitSize(
          clampSize({
            width: rect.width + change[0],
            height: rect.height + change[1],
          }, min),
        );
      },
    },
  };
};
