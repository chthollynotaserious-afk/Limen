/** 用 Web Animations API 让文字像从雾里浮出来。 */
export function surface(node: HTMLElement, delay: number = 0) {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  node.animate(
    [
      { opacity: 0, filter: 'blur(9px)', transform: 'translateY(12px)' },
      { opacity: 1, filter: 'blur(0)', transform: 'none' }
    ],
    { duration: 1400, delay, easing: 'cubic-bezier(.2,.7,.2,1)', fill: 'backwards' }
  );
}
