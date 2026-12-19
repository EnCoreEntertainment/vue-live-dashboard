<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { Item, SortField, SortOrder } from '@live-dashboard/shared';
import { useVirtualWindow } from '../composables/useVirtualWindow';
import {
  STATUS_LABELS,
  formatAmount,
  formatTime,
  shortItemId,
} from '../lib/query';

const ROW_HEIGHT = 48;
const OVERSCAN = 6;

const props = defineProps<{
  items: Item[];
  highlighted: Set<string>;
  sort: SortField;
  order: SortOrder;
  loading: boolean;
  reloadKey: number;
}>();

const emit = defineEmits<{
  sort: [field: SortField];
}>();

const viewport = ref<HTMLElement | null>(null);
const total = computed(() => props.items.length);
const { range, reset } = useVirtualWindow(viewport, total, ROW_HEIGHT, OVERSCAN);

const visibleItems = computed(() => {
  return props.items.slice(range.value.start, range.value.end);
});

watch(
  () => props.reloadKey,
  () => {
    reset();
  },
);

function sortMark(field: SortField): string {
  if (props.sort !== field) return '↕';
  return props.order === 'asc' ? '↑' : '↓';
}

function sortClass(field: SortField): Record<string, boolean> {
  return { active: props.sort === field };
}

function onSort(field: SortField): void {
  emit('sort', field);
}
</script>

<template>
  <div class="table-shell">
    <div v-if="loading" class="loading-bar" aria-hidden="true"></div>

    <div class="table-head" role="row">
      <button type="button" class="th" :class="sortClass('id')" @click="onSort('id')">
        ID <span class="sort-mark">{{ sortMark('id') }}</span>
      </button>
      <button type="button" class="th" :class="sortClass('name')" @click="onSort('name')">
        Название <span class="sort-mark">{{ sortMark('name') }}</span>
      </button>
      <button type="button" class="th" :class="sortClass('status')" @click="onSort('status')">
        Статус <span class="sort-mark">{{ sortMark('status') }}</span>
      </button>
      <button
        type="button"
        class="th th-amount col-amount"
        :class="sortClass('amount')"
        @click="onSort('amount')"
      >
        Сумма <span class="sort-mark">{{ sortMark('amount') }}</span>
      </button>
      <button type="button" class="th" :class="sortClass('updatedAt')" @click="onSort('updatedAt')">
        Обновлено <span class="sort-mark">{{ sortMark('updatedAt') }}</span>
      </button>
    </div>

    <div ref="viewport" class="table-viewport" role="rowgroup" data-testid="table-body">
      <div class="table-spacer" :style="{ height: `${range.totalHeight}px` }">
        <div class="table-window" :style="{ transform: `translateY(${range.offset}px)` }">
          <div
            v-for="item in visibleItems"
            :key="item.id"
            class="tr"
            :class="{ 'is-flash': highlighted.has(item.id) }"
            :data-item-id="item.id"
            :data-version="item.version"
            role="row"
          >
            <div class="td td-id mono">{{ shortItemId(item.id) }}</div>
            <div class="td td-name" :title="item.name">{{ item.name }}</div>
            <div class="td td-status">
              <span class="badge" :class="`badge-${item.status}`" :data-status="item.status">
                {{ STATUS_LABELS[item.status] }}
              </span>
            </div>
            <div class="td td-amount mono col-amount">{{ formatAmount(item.amount) }}</div>
            <div class="td td-updated">
              <span class="mono">{{ formatTime(item.updatedAt) }}</span>
              <span class="version">v{{ item.version }}</span>
            </div>
          </div>
        </div>
      </div>

      <div v-if="!items.length && !loading" class="table-empty">
        <span class="table-empty-icon">∅</span>
        <span>Ничего не найдено — попробуйте изменить фильтр или поиск</span>
      </div>
      <div v-if="!items.length && loading" class="table-empty">Загрузка данных…</div>
    </div>
  </div>
</template>
