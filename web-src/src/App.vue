<template>
  <div class="min-h-screen flex flex-col font-sans overflow-hidden bg-gray-50" :data-theme="settings.theme">
    <div
      class="fixed inset-0 pointer-events-none z-[-1] transition-opacity duration-700"
      :class="settings.theme === 'original' ? 'opacity-0' : 'opacity-100'"
    >
      <div
        class="absolute top-[-10%] left-[-10%] w-[50vw] h-[50vh] rounded-full blur-[120px] opacity-20"
        :style="{ backgroundColor: settings.theme === 'noel' ? '#b92b3a' : '#60a5fa' }"
      ></div>
      <div
        class="absolute bottom-[-10%] right-[-10%] w-[50vw] h-[50vh] rounded-full blur-[120px] opacity-20"
        :style="{ backgroundColor: settings.theme === 'noel' ? '#d4a853' : '#6366f1' }"
      ></div>
    </div>

    <!-- 冬夜圣诞飘雪装饰层（仅装饰、不遮挡点击，遵循系统减弱动画设置） -->
    <div v-if="settings.theme === 'noel'" class="noel-snow-layer" aria-hidden="true">
      <span
        v-for="f in noelFlakes"
        :key="f.id"
        class="noel-flake"
        :style="{ left: f.left, fontSize: f.size, animationDuration: f.dur, animationDelay: f.delay, opacity: f.alpha }"
      >{{ f.glyph }}</span>
    </div>

    <!-- 顶部状态栏 -->
    <header class="bg-white border-b border-gray-200 px-4 py-2 flex flex-wrap items-center justify-between gap-3 shadow-sm z-10 shrink-0">
      <div class="flex items-center space-x-5 text-xs font-medium text-gray-600">
        <div class="flex items-center" :class="status?.online ? 'text-green-600' : 'text-red-500'">
          <span class="w-2 h-2 rounded-full mr-1.5" :class="status?.online ? 'bg-green-500' : 'bg-red-500'"></span>
          后端 {{ status?.online ? '在线' : '离线' }}
        </div>
        <div class="flex items-center" :class="status?.keyConfigured ? 'text-green-600' : 'text-amber-600'">
          <span class="w-2 h-2 rounded-full mr-1.5" :class="status?.keyConfigured ? 'bg-green-500' : 'bg-amber-500'"></span>
          Key {{ status?.keyConfigured ? '就绪' : '未配' }}
        </div>
        <div class="hidden sm:flex items-center font-mono text-gray-500">
          {{ settings.provider }} · {{ settings.proseModel }}
        </div>
      </div>

      <div class="flex items-center space-x-3 text-xs">
        <div class="flex items-center">
          <input type="checkbox" id="mockMode" v-model="settings.mock" class="h-4 w-4 text-blue-600 border-gray-300 rounded cursor-pointer" />
          <label for="mockMode" class="ml-1.5 text-gray-700 font-bold cursor-pointer">Mock 试跑</label>
        </div>
        <button @click="showSearch = true" class="text-gray-600 hover:text-gray-900 px-2 py-1 rounded hover:bg-gray-100">🔍 树检索</button>
        <button
          @click="showMemory = true"
          :disabled="!currentWorkId"
          class="text-gray-600 hover:text-gray-900 px-2 py-1 rounded hover:bg-gray-100 disabled:opacity-40"
        >
          🧠 记忆
        </button>
        <button @click="showTelemetry = true" class="text-gray-600 hover:text-gray-900 px-2 py-1 rounded hover:bg-gray-100">📡 遥测</button>
        <button @click="showSettings = true" class="text-gray-600 hover:text-gray-900 px-2 py-1 rounded hover:bg-gray-100">⚙️ 设置</button>
      </div>
    </header>

    <div class="flex flex-1 overflow-hidden">
      <!-- 左侧控制台 -->
      <aside class="w-full md:w-1/3 xl:w-1/4 bg-white border-r border-gray-200 p-5 flex flex-col overflow-y-auto shrink-0 shadow-[4px_0_15px_-3px_rgba(0,0,0,0.05)] backdrop-target">
        <h1 class="text-xl font-bold text-gray-900 mb-4 flex items-center justify-between">
          <span>✍️ YuAI</span>
          <span
            class="text-[11px] font-normal"
            :style="settings.theme === 'noel' ? { color: '#d4a853' } : null"
            :class="settings.theme === 'noel' ? '' : 'text-gray-400'"
          >
            {{ settings.theme === 'noel' ? '❄ 冬夜圣诞' : 'Open-Core' }}
          </span>
        </h1>

        <MainPanel
          :isBusy="apiIsBusy"
          :step="step"
          :hasWork="!!currentWorkId"
          :hasPlan="!!plan"
          :hasOutline="!!outline?.chapters?.length"
          :hasDrafts="chaptersData.some((d) => !!d)"
          :packs="packs"
          :presets="presets"
          @generate-plan="generatePlan"
          @generate-outline="generateOutline"
          @generate-blueprint="generateBlueprint"
          @generate-batches="generateAllArcBatches"
          @generate-all="generateAllChapters"
          @assemble="assembleBook"
          @download-book="downloadBook"
          @open-library="showLibrary = true"
          @open-preset-import="showPresetImport = true"
          @rebuild-pack="() => rebuildPack(settings.packId)"
        />

        <div v-if="error" class="mt-3 p-3 bg-red-50 text-red-700 text-xs rounded-md border border-red-200 break-words">
          {{ error }}
        </div>
        <div v-if="successMsg" class="mt-3 p-3 bg-green-50 text-green-700 text-xs rounded-md border border-green-200">
          {{ successMsg }}
        </div>
      </aside>

      <!-- 右侧主创作区 -->
      <main class="w-full md:w-2/3 xl:w-3/4 p-6 overflow-y-auto relative">
        <!-- 策划内联卡片 -->
        <div v-if="plan" class="bg-white rounded-lg shadow-sm border border-gray-200 p-5 mb-6 relative overflow-hidden">
          <div class="absolute top-0 left-0 w-1 h-full bg-blue-500"></div>
          <div class="flex justify-between items-start mb-4 pl-2 gap-3">
            <h2 class="text-xl font-bold text-gray-900 flex-grow">
              <input
                v-model="plan.title"
                class="border-b border-transparent hover:border-gray-300 focus:border-blue-500 focus:outline-none w-full bg-transparent"
              />
            </h2>
            <div class="flex items-center gap-2 shrink-0">
              <span class="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-blue-100 text-blue-800">
                {{ plan.series || '原创' }}
              </span>
              <button
                @click="savePlanOnly"
                :disabled="apiIsBusy"
                class="text-xs px-2.5 py-1 border border-gray-300 rounded bg-white hover:bg-gray-50 disabled:opacity-40"
              >
                保存策划
              </button>
            </div>
          </div>

          <div class="grid grid-cols-1 gap-3 text-sm text-gray-600 pl-2">
            <div class="flex items-center">
              <span class="font-semibold text-gray-700 w-24 shrink-0">Tags</span>
              <input v-model="planTagsStr" class="border-b border-transparent hover:border-gray-200 focus:border-blue-500 focus:outline-none w-full bg-transparent" />
            </div>
            <div class="flex items-start">
              <span class="font-semibold text-gray-700 w-24 shrink-0 mt-1">一句话前提</span>
              <textarea
                v-model="plan.premise"
                rows="2"
                class="w-full border border-transparent hover:border-gray-200 focus:border-blue-500 focus:outline-none bg-transparent rounded p-1 resize-y"
              ></textarea>
            </div>
            <div class="flex items-start">
              <span class="font-semibold text-gray-700 w-24 shrink-0 mt-1">核心冲突</span>
              <textarea
                v-model="plan.coreConflict"
                rows="2"
                class="w-full border border-transparent hover:border-gray-200 focus:border-blue-500 focus:outline-none bg-transparent rounded p-1 resize-y"
              ></textarea>
            </div>
          </div>
        </div>

        <!-- 大纲与正文工作台 -->
        <OutlineEditor
          v-if="outline"
          :outline="outline"
          :chaptersData="chaptersData"
          :chaptersMeta="chaptersMeta"
          :chaptersSwipes="chaptersSwipes"
          :currentChapterIndex="currentChapterIndex"
          :streamingAction="streamingAction"
          :thoughtChars="thoughtChars"
          :isBusy="apiIsBusy"
          @generate-chapter="generateSingleChapter"
          @polish-chapter="polishChapter"
          @save-prose="saveChapterProse"
          @switch-swipe="switchSwipe"
          @save-outline="saveOutlineOnly"
          @analyze-chapter="openChapterDiagnostics"
        />

        <!-- 空白欢迎态 -->
        <div v-if="!plan && !apiIsBusy" class="absolute inset-0 flex flex-col items-center justify-center text-gray-400 pointer-events-none">
          <div class="bg-white/60 backdrop-blur rounded-2xl p-8 flex flex-col items-center shadow-sm border border-gray-100">
            <svg class="w-16 h-16 mb-5 text-gray-300" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.2" d="M12 6.253v13m0-13C10.832 5.477 9.246 5 7.5 5S4.168 5.477 3 6.253v13C4.168 18.477 5.754 18 7.5 18s3.332.477 4.5 1.253m0-13C13.168 5.477 14.754 5 16.5 5c1.747 0 3.332.477 4.5 1.253v13C19.832 18.477 18.247 18 16.5 18c-1.746 0-3.332.477-4.5 1.253"></path>
            </svg>
            <p class="text-lg font-medium text-gray-500 mb-1.5">等待灵感注入</p>
            <p class="text-xs text-gray-400">在左侧选择作者包与预设，输入点题后生成策划，或从「作品库」载入已有作品。</p>
          </div>
        </div>
      </main>
    </div>

    <!-- 各类弹窗 -->
    <SettingsModal v-model="showSettings" @saved="refreshStatus" />
    <WorkLibrary
      v-if="showLibrary"
      @close="showLibrary = false"
      @load-work="(w) => { loadWork(w.meta.workId); }"
      @deleted="(id) => { refreshWorks(); if (currentWorkId === id) clearActiveWork('作品已删除'); }"
    />
    <AnalysisPanel v-model="showAnalysis" :data="analysisData" />
    <MemorySheetModal v-model="showMemory" :workId="currentWorkId" />
    <SearchModal v-model="showSearch" :packId="settings.packId" />
    <TelemetryModal v-model="showTelemetry" />
    <PresetImportModal v-model="showPresetImport" @imported="refreshPresets" />
  </div>
</template>

<script setup>
import { ref, onMounted } from 'vue'
import { useSettings } from './composables/useSettings'
import { useWorkbench } from './composables/useWorkbench'
import MainPanel from './components/MainPanel.vue'
import OutlineEditor from './components/OutlineEditor.vue'
import SettingsModal from './components/SettingsModal.vue'
import WorkLibrary from './components/WorkLibrary.vue'
import AnalysisPanel from './components/AnalysisPanel.vue'
import MemorySheetModal from './components/MemorySheetModal.vue'
import SearchModal from './components/SearchModal.vue'
import TelemetryModal from './components/TelemetryModal.vue'
import PresetImportModal from './components/PresetImportModal.vue'

const { settings } = useSettings()
const {
  status,
  packs,
  presets,
  step,
  currentWorkId,
  plan,
  outline,
  chaptersData,
  chaptersMeta,
  chaptersSwipes,
  currentChapterIndex,
  streamingAction,
  thoughtChars,
  planTagsStr,
  showAnalysis,
  analysisData,
  apiIsBusy,
  error,
  successMsg,
  bootstrap,
  refreshStatus,
  refreshPresets,
  refreshWorks,
  loadWork,
  clearActiveWork,
  generatePlan,
  savePlanOnly,
  generateOutline,
  saveOutlineOnly,
  generateBlueprint,
  generateAllArcBatches,
  generateSingleChapter,
  polishChapter,
  generateAllChapters,
  saveChapterProse,
  switchSwipe,
  assembleBook,
  downloadBook,
  rebuildPack,
  openChapterDiagnostics
} = useWorkbench()

const showSettings = ref(false)
const showLibrary = ref(false)
const showMemory = ref(false)
const showSearch = ref(false)
const showTelemetry = ref(false)
const showPresetImport = ref(false)

const noelFlakes = Array.from({ length: 18 }, (_, i) => ({
  id: i,
  glyph: i % 3 === 0 ? '❄' : '•',
  left: `${((i * 19 + 7) % 96) + 2}%`,
  size: `${10 + (i % 4) * 3}px`,
  dur: `${11 + (i % 6) * 2.5}s`,
  delay: `-${(i * 1.7) % 12}s`,
  alpha: 0.32 + (i % 4) * 0.14
}))

onMounted(() => {
  bootstrap().catch(() => {})
})
</script>
