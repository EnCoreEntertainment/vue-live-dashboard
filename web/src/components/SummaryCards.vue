<script setup lang="ts">
import { computed } from 'vue';
import type { Status } from '@live-dashboard/shared';
import { STATUS_LABELS } from '../lib/query';

const props = defineProps<{
  summary: Record<Status, number>;
  total: number;
}>();

const cards = computed(() => [
  { key: 'total', label: 'Всего записей', value: props.total, tone: 'tone-total' },
  { key: 'active', label: STATUS_LABELS.active, value: props.summary.active, tone: 'tone-active' },
  { key: 'pending', label: STATUS_LABELS.pending, value: props.summary.pending, tone: 'tone-pending' },
  { key: 'blocked', label: STATUS_LABELS.blocked, value: props.summary.blocked, tone: 'tone-blocked' },
  { key: 'done', label: STATUS_LABELS.done, value: props.summary.done, tone: 'tone-done' },
]);
</script>

<template>
  <section class="summary-grid" aria-label="Сводка по статусам">
    <article
      v-for="card in cards"
      :key="card.key"
      class="summary-card"
      :class="card.tone"
      :data-testid="`summary-${card.key}`"
    >
      <div class="summary-head">
        <span class="summary-dot"></span>
        <span class="summary-label">{{ card.label }}</span>
      </div>
      <div class="summary-value">{{ card.value.toLocaleString('ru-RU') }}</div>
    </article>
  </section>
</template>
