/** 让文字像从雾里浮出来。 */
export function surface(delay = 0) {
  return (node: HTMLElement) => {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const animation = node.animate(
      [
        { opacity: 0, filter: 'blur(9px)', transform: 'translateY(12px)' },
        { opacity: 1, filter: 'blur(0)', transform: 'none' }
      ],
      { duration: 1400, delay, easing: 'cubic-bezier(.2,.7,.2,1)', fill: 'backwards' }
    );
    return () => animation.cancel();
  };
}

export function focusOnEntry(node: HTMLElement) {
  node.focus({ preventScroll: true });
}
