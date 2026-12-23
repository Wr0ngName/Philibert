<script setup lang="ts">
/**
 * The panel of a submenu, beside the menu row it is placed in (its parent
 * element, which must be positioned).
 *
 * It opens on the row's left, on its right when the left has no room, and is
 * moved up or down as far as it takes to stay whole inside the window.
 */
import { onMounted, onUnmounted, ref } from 'vue';

interface Props {
  /** The edge it shares with its row when there is room: tops level, or bottoms. */
  align?: 'top' | 'bottom';
}

const props = withDefaults(defineProps<Props>(), { align: 'top' });

/** Space between the panel and its row. */
const GAP = 4;
/** Space kept between the panel and the window's edges. */
const MARGIN = 8;

const panelRef = ref<HTMLElement | null>(null);
/** Where it stands, from its row's top left corner. */
const offset = ref({ left: 0, top: 0 });

/** The nearest to `wanted` that keeps `size` inside a window `available` long. */
function clamp(wanted: number, size: number, available: number): number {
  return Math.max(MARGIN, Math.min(wanted, available - size - MARGIN));
}

function place(): void {
  const panel = panelRef.value;
  if (!panel?.parentElement) return;
  const row = panel.parentElement.getBoundingClientRect();
  const { offsetWidth: width, offsetHeight: height } = panel;

  const onLeft = row.left - GAP - width;
  const left = onLeft >= MARGIN ? onLeft : clamp(row.right + GAP, width, window.innerWidth);
  const top = clamp(props.align === 'top' ? row.top : row.bottom - height, height, window.innerHeight);
  offset.value = { left: left - row.left, top: top - row.top };
}

// What it shows can change while it is open, and its height with it.
let sizeObserver: ResizeObserver | null = null;

onMounted(() => {
  place();
  sizeObserver = new ResizeObserver(place);
  if (panelRef.value) sizeObserver.observe(panelRef.value);
  window.addEventListener('resize', place);
});

onUnmounted(() => {
  sizeObserver?.disconnect();
  window.removeEventListener('resize', place);
});
</script>

<template>
  <div
    ref="panelRef"
    class="absolute z-50 max-h-[calc(100vh-1rem)] overflow-y-auto rounded-lg shadow-lg border border-surface-200 dark:border-surface-700 bg-white dark:bg-surface-800 py-1"
    :style="{ left: `${offset.left}px`, top: `${offset.top}px` }"
  >
    <slot />
  </div>
</template>
