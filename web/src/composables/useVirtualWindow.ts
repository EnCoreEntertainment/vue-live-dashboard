import { computed, onMounted, onUnmounted, ref, type Ref } from 'vue';
import { getVirtualRange } from '../lib/virtual';

export function useVirtualWindow(
  container: Ref<HTMLElement | null>,
  total: Ref<number>,
  rowHeight: number,
  overscan = 6,
) {
  const scrollTop = ref(0);
  const viewportHeight = ref(0);
  let observer: ResizeObserver | null = null;

  const measure = (): void => {
    const element = container.value;
    if (!element) return;
    viewportHeight.value = element.clientHeight;
    scrollTop.value = element.scrollTop;
  };

  const onScroll = (): void => {
    const element = container.value;
    if (element) scrollTop.value = element.scrollTop;
  };

  const reset = (): void => {
    const element = container.value;
    if (element) element.scrollTop = 0;
    scrollTop.value = 0;
  };

  const onWindowResize = (): void => measure();

  onMounted(() => {
    measure();
    const element = container.value;
    element?.addEventListener('scroll', onScroll, { passive: true });
    if (typeof ResizeObserver !== 'undefined' && element) {
      observer = new ResizeObserver(measure);
      observer.observe(element);
    } else if (typeof window !== 'undefined') {
      window.addEventListener('resize', onWindowResize);
    }
  });

  onUnmounted(() => {
    container.value?.removeEventListener('scroll', onScroll);
    observer?.disconnect();
    observer = null;
    if (typeof window !== 'undefined') {
      window.removeEventListener('resize', onWindowResize);
    }
  });

  const range = computed(() =>
    getVirtualRange({
      scrollTop: scrollTop.value,
      viewportHeight: viewportHeight.value || 560,
      rowHeight,
      total: total.value,
      overscan,
    }),
  );

  return { range, onScroll, measure, reset };
}
