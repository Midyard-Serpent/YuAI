<template>
  <div class="fixed inset-0 z-50 flex overflow-hidden bg-gray-50">
    <aside class="w-1/3 max-w-sm bg-white border-r border-gray-200 flex flex-col h-full shadow-sm z-10 shrink-0">
      <div class="px-5 py-4 border-b border-gray-100 flex justify-between items-center bg-gray-50">
        <h2 class="text-lg font-bold text-gray-800">📚 作品库</h2>
        <button @click="$emit('close')" class="text-xs px-3 py-1.5 bg-white border border-gray-300 rounded hover:bg-gray-50 text-gray-700">
          返回工作台
        </button>
      </div>

      <div class="p-3 border-b border-gray-100">
        <input v-model="filterText" placeholder="按标题 / 系列过滤…" class="w-full rounded border border-gray-300 px-3 py-1.5 text-xs" />
      </div>

      <div class="flex-1 overflow-y-auto p-3 space-y-2.5">
        <div v-if="loading" class="text-center text-gray-400 py-8 text-sm">加载作品列表…</div>
        <div v-else-if="filteredWorks.length === 0" class="text-center text-gray-400 py-8 text-sm">暂无作品</div>

        <div
          v-else
          v-for="w in filteredWorks"
          :key="w.workId"
          @click="selectWork(w)"
          class="p-3.5 border rounded-lg cursor-pointer transition-all relative"
          :class="selectedDetail?.meta?.workId === w.workId ? 'border-blue-500 bg-blue-50/50' : 'border-gray-200 bg-white hover:border-blue-300'"
        >
          <div class="flex justify-between items-start gap-2">
            <h3 class="font-bold text-gray-800 text-sm line-clamp-2">{{ w.title || w.workId }}</h3>
            <button
              @click.stop="removeWork(w.workId)"
              class="text-xs text-gray-400 hover:text-red-500 shrink-0 px-1"
              title="删除作品"
            >
              删除
            </button>
          </div>
          <div class="flex flex-wrap items-center gap-1.5 text-xs text-gray-500 mt-1.5">
            <span class="px-1.5 py-0.5 bg-gray-100 rounded border border-gray-200">{{ w.series || '原创' }}</span>
            <span>{{ w.chaptersCompleted || 0 }}/{{ w.totalChapters || 0 }} 章</span>
            <span>{{ w.totalChars || 0 }} 字</span>
          </div>
        </div>
      </div>
    </aside>

    <main class="flex-1 bg-gray-50 flex flex-col h-full overflow-hidden">
      <div v-if="!selectedDetail" class="flex-1 flex items-center justify-center text-gray-400 text-sm">
        在左侧选择一部作品查看详情或加载到创作台
      </div>

      <div v-else class="flex-1 flex flex-col overflow-hidden">
        <div class="bg-white border-b border-gray-200 px-6 py-4 flex flex-wrap justify-between items-center gap-3 shrink-0 shadow-sm">
          <div>
            <h2 class="text-xl font-bold text-gray-900">{{ selectedDetail.meta?.title || selectedDetail.meta?.workId }}</h2>
            <div class="text-xs text-gray-500 mt-0.5">
              系列：{{ selectedDetail.meta?.series || '原创' }} · 作者包：{{ selectedDetail.meta?.packId }} · {{ selectedDetail.meta?.totalChars || 0 }} 字
            </div>
          </div>
          <div class="flex space-x-2">
            <button @click="downloadSelected" class="px-3.5 py-2 bg-white border border-gray-300 text-gray-800 text-xs font-medium rounded hover:bg-gray-50">
              ⬇ 下载作品.md
            </button>
            <button @click="loadToWorkbench" class="px-4 py-2 bg-blue-600 text-white text-xs font-medium rounded shadow-sm hover:bg-blue-700">
              载入到创作台
            </button>
          </div>
        </div>

        <div class="bg-gray-100 border-b border-gray-200 px-6 flex space-x-1 shrink-0 overflow-x-auto pt-1">
          <button @click="activeTab = 'plan'" class="px-3.5 py-2 text-xs font-medium border-b-2" :class="activeTab === 'plan' ? 'border-blue-500 text-blue-700 bg-white' : 'border-transparent text-gray-600'">
            策划
          </button>
          <button @click="activeTab = 'outline'" class="px-3.5 py-2 text-xs font-medium border-b-2" :class="activeTab === 'outline' ? 'border-blue-500 text-blue-700 bg-white' : 'border-transparent text-gray-600'">
            大纲
          </button>
          <button @click="loadBookTab" class="px-3.5 py-2 text-xs font-medium border-b-2" :class="activeTab === 'book' ? 'border-blue-500 text-blue-700 bg-white' : 'border-transparent text-gray-600'">
            汇总成文 (作品.md)
          </button>
          <button
            v-for="(ch, ci) in selectedDetail.chapters"
            :key="ci"
            @click="activeTab = `ch${ci}`"
            class="px-3.5 py-2 text-xs font-medium border-b-2 whitespace-nowrap"
            :class="activeTab === `ch${ci}` ? 'border-blue-500 text-blue-700 bg-white' : 'border-transparent text-gray-600'"
          >
            第{{ String(ci + 1).padStart(2, '0') }}章
          </button>
        </div>

        <div class="flex-1 overflow-y-auto p-6 bg-white">
          <pre v-if="activeTab === 'plan'" class="text-xs text-gray-800 bg-gray-50 p-4 rounded border border-gray-200 overflow-x-auto">{{ JSON.stringify(selectedDetail.plan, null, 2) }}</pre>
          <pre v-else-if="activeTab === 'outline'" class="text-xs text-gray-800 bg-gray-50 p-4 rounded border border-gray-200 overflow-x-auto">{{ JSON.stringify(selectedDetail.outline, null, 2) }}</pre>
          <pre v-else-if="activeTab === 'book'" class="text-sm font-serif leading-relaxed text-gray-800 whitespace-pre-wrap">{{ bookMarkdown || '加载中…' }}</pre>
          <div v-else-if="activeTab.startsWith('ch')" class="text-[15px] font-serif leading-relaxed text-gray-800 whitespace-pre-wrap">
            {{ selectedDetail.chapters[Number(activeTab.slice(2))]?.prose || '（本章尚未生成正文）' }}
          </div>
        </div>
      </div>
    </main>
  </div>
</template>

<script setup>
import { ref, computed, onMounted } from 'vue'
import { useApi } from '../composables/useApi'

const emit = defineEmits(['close', 'load-work', 'deleted'])
const { get, del } = useApi()

const works = ref([])
const loading = ref(true)
const filterText = ref('')
const selectedDetail = ref(null)
const activeTab = ref('plan')
const bookMarkdown = ref('')

const filteredWorks = computed(() => {
  const q = filterText.value.trim().toLowerCase()
  if (!q) return works.value
  return works.value.filter((w) => (`${w.title || ''} ${w.series || ''} ${w.workId}`).toLowerCase().includes(q))
})

async function fetchList() {
  loading.value = true
  try {
    works.value = (await get('/works')) || []
  } finally {
    loading.value = false
  }
}

onMounted(fetchList)

async function selectWork(w) {
  bookMarkdown.value = ''
  activeTab.value = 'plan'
  selectedDetail.value = await get(`/works/${encodeURIComponent(w.workId)}`)
}

async function loadBookTab() {
  activeTab.value = 'book'
  if (!selectedDetail.value || bookMarkdown.value) return
  const res = await get(`/works/${encodeURIComponent(selectedDetail.value.meta.workId)}/book?assemble=1`)
  bookMarkdown.value = res.markdown || ''
}

function downloadSelected() {
  if (!selectedDetail.value) return
  window.open(`/api/works/${encodeURIComponent(selectedDetail.value.meta.workId)}/book?download=1&assemble=1`, '_blank')
}

async function removeWork(workId) {
  if (!confirm('确认删除该作品目录及所有章节检查点？')) return
  await del(`/works/${encodeURIComponent(workId)}`)
  if (selectedDetail.value?.meta?.workId === workId) selectedDetail.value = null
  await fetchList()
  emit('deleted', workId)
}

function loadToWorkbench() {
  if (!selectedDetail.value) return
  emit('load-work', selectedDetail.value)
  emit('close')
}
</script>
