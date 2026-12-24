export interface Started {
  target: Element
  cancelled: boolean
  finish(): void
}

/**
 * jsdom has no Web Animations. While this is installed every animation an
 * element starts is kept, and ends when a test says so.
 */
export function fakeAnimations(): { started: Started[]; remove(): void } {
  const started: Started[] = []
  Element.prototype.animate = function (this: Element) {
    let resolve!: () => void
    let reject!: (reason: unknown) => void
    const finished = new Promise<void>((res, rej) => {
      resolve = res
      reject = rej
    })
    finished.catch(() => undefined)
    const animation = {
      target: this,
      cancelled: false,
      finished,
      finish: () => resolve(),
      cancel() {
        animation.cancelled = true
        reject(new DOMException("cancelled", "AbortError"))
      },
    }
    started.push(animation)
    return animation as unknown as Animation
  }
  return { started, remove: () => void delete (Element.prototype as { animate?: unknown }).animate }
}
