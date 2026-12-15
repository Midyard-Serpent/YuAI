<template>
  <div class="relative w-full" ref="containerRef">
    <div class="relative flex items-center">
      <input
        type="text"
        :value="modelValue"
        @input="handleInput"
        @focus="openDropdown"
        @keydown.down.prevent="navigateOptions(1)"
        @keydown.up.prevent="navigateOptions(-1)"
        @keydown.enter.prevent="selectHighlighted"
        @keydown.esc="isOpen = false"
        :placeholder="placeholder || '输入或选择模型...'"
        class="w-full rounded-md border border-gray-300 pr-8 px-3 py-2 text-sm focus:ring-1 focus:ring-blue-500 focus:border-blue-500 outline-none transition-all shadow-2xs font-mono"
        :class="{ 'border-blue-500': isOpen }"
      />
      <button
        type="button"
        tabindex="-1"
        @click="toggleDropdown"
        class="absolute right-1.5 p-1 text-gray-400 hover:text-gray-600 rounded transition-transform"
        :class="{ 'rotate-180': isOpen }"
        title="展开/收起列表"
      >
        <svg class="w-4 h-4 fill-none stroke-current" viewBox="0 0 24 24" stroke-width="2">
          <path stroke-linecap="round" stroke-linejoin="round" d="M19 9l-7 7-7-7" />
        </svg>
      </button>
    </div>

    <transition
      enter-active-class="transition duration-100 ease-out"
      enter-from-class="transform scale-95 opacity-0 -translate-y-1"
      enter-to-class="transform scale-100 opacity-100 translate-y-0"
      leave-active-class="transition duration-75 ease-in"
      leave-from-class="transform scale-100 opacity-100 translate-y-0"
      leave-to-class="transform scale-95 opacity-0 -translate-y-1"
    >
      <div
        v-if="isOpen"
        class="absolute z-[120] left-0 right-0 mt-1 max-h-56 overflow-y-auto rounded-lg border border-gray-200 bg-white shadow-lg py-1 text-sm model-combobox-dropdown"
      >
        <div v-if="options.length > 5" class="px-3 py-1.5 text-[11px] text-gray-400 border-b border-gray-100 flex justify-between items-center bg-gray-50/50">
          <span>可用模型 ({{ filteredOptions.length }} / {{ options.length }})</span>
          <span v-if="filterText" class="text-blue-500">已过滤</span>
        </div>

        <div v-if="filteredOptions.length > 0">
          <div
            v-for="(opt, idx) in filteredOptions"
            :key="opt"
            @mouseenter="highlightIndex = idx"
            @mousedown.prevent="selectOption(opt)"
            class="px-3 py-2 cursor-pointer flex items-center justify-between text-xs transition-colors font-mono"
            :class="[
              highlightIndex === idx ? 'bg-blue-50 text-blue-700 combobox-option-active' : 'text-gray-800',
              modelValue === opt ? 'font-semibold combobox-option-selected' : ''
            ]"
          >
            <div class="flex items-center gap-2 truncate">
              <span class="text-xs opacity-70">{{ getModelIcon(opt) }}</span>
              <span class="truncate">{{ opt }}</span>
            </div>
            <span v-if="modelValue === opt" class="text-blue-600 text-xs shrink-0 ml-2">✓</span>
          </div>
        </div>

        <div v-else class="p-3 text-center text-xs text-gray-500">
          <div class="mb-1">无完全匹配的拉取模型</div>
          <div v-if="filterText" class="text-gray-400 text-[11px]">
            当前输入将作为自定义模型 ID：<span class="text-blue-600 font-semibold">{{ filterText }}</span>
          </div>
        </div>

        <div class="px-3 py-1 text-[10px] text-gray-400 border-t border-gray-100/60 flex justify-between items-center bg-gray-50/30">
          <span>按 ↑↓ 选择，Enter 确认</span>
          <span>支持直接键入私有模型</span>
        </div>
      </div>
    </transition>
  </div>
</template>

<script setup>
import { ref, computed, onMounted, onBeforeUnmount } from 'vue'

const props = defineProps({
  modelValue: { type: String, default: '' },
  options: { type: Array, default: () => [] },
  placeholder: { type: String, default: '' }
})

const emit = defineEmits(['update:modelValue', 'change'])

const isOpen = ref(false)
const filterText = ref('')
const highlightIndex = ref(0)
const containerRef = ref(null)

const filteredOptions = computed(() => {
  if (!filterText.value.trim()) return props.options
  const q = filterText.value.toLowerCase().trim()
  return props.options.filter((item) => item.toLowerCase().includes(q))
})

const getModelIcon = (name) => {
  const n = (name || '').toLowerCase()
  if (n.includes('claude')) return '🧠'
  if (n.includes('deepseek')) return '🐋'
  if (n.includes('gpt') || n.includes('o1') || n.includes('o3')) return '✨'
  if (n.includes('gemini')) return '💎'
  if (n.includes('qwen')) return '⚡'
  if (n.includes('llama')) return '🦙'
  return '🤖'
}

const openDropdown = () => {
  filterText.value = props.modelValue || ''
  isOpen.value = true
  highlightIndex.value = Math.max(0, filteredOptions.value.indexOf(props.modelValue))
}

const toggleDropdown = () => {
  if (isOpen.value) isOpen.value = false
  else openDropdown()
}

const handleInput = (e) => {
  const val = e.target.value
  filterText.value = val
  emit('update:modelValue', val)
  emit('change', val)
  isOpen.value = true
  highlightIndex.value = 0
}

const selectOption = (opt) => {
  emit('update:modelValue', opt)
  emit('change', opt)
  filterText.value = opt
  isOpen.value = false
}

const navigateOptions = (step) => {
  if (!isOpen.value) {
    isOpen.value = true
    return
  }
  const max = filteredOptions.value.length
  if (max === 0) return
  highlightIndex.value = (highlightIndex.value + step + max) % max
}

const selectHighlighted = () => {
  if (isOpen.value && filteredOptions.value[highlightIndex.value]) {
    selectOption(filteredOptions.value[highlightIndex.value])
  } else {
    isOpen.value = false
  }
}

const handleClickOutside = (e) => {
  if (containerRef.value && !containerRef.value.contains(e.target)) {
    isOpen.value = false
  }
}

onMounted(() => document.addEventListener('click', handleClickOutside))
onBeforeUnmount(() => document.removeEventListener('click', handleClickOutside))
</script>
