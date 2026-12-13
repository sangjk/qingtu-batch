<script setup lang="ts">
/**
 * BatchPanel.vue —— 轻图批处理客户区（动作流水线式批量图片处理）
 * 单窗口三栏：左=动作列表(拖拽排序) / 中=预览与文件列表 / 右=参数面板
 */
import { ref, computed, watch, onBeforeUnmount } from 'vue'
import { t } from '../i18n'
import {
  type ActionType,
  type BatchAction,
  decodeBitmap,
  defaultParams,
  newActionId,
  renderPipeline,
  blobToBase64,
  outputName,
} from './pipeline'
import { saveBinaryFile } from '../tauri'

const props = defineProps<{ unlocked: boolean }>()
const emit = defineEmits<{ 'request-unlock': [] }>()

interface ImgItem {
  file: File
  name: string
  url: string
}
interface ResultItem {
  name: string
  ok: boolean
  detail: string
}

/** 免费额度：单次最多处理 1 张，超出需解锁（TASK.md 第 8 项） */
const FREE_LIMIT = 1

const images = ref<ImgItem[]>([])
const actions = ref<BatchAction[]>([
  { id: newActionId(), type: 'resize', enabled: true, ...defaultParams('resize') },
  { id: newActionId(), type: 'watermark', enabled: true, ...defaultParams('watermark') },
  { id: newActionId(), type: 'border', enabled: false, ...defaultParams('border') },
  { id: newActionId(), type: 'format', enabled: true, ...defaultParams('format') },
])
const selectedActionId = ref<string>(actions.value[0].id)
const selectedImageIndex = ref<number>(-1)
const previewCanvas = ref<HTMLCanvasElement | null>(null)
const fileInput = ref<HTMLInputElement | null>(null)
const folderInput = ref<HTMLInputElement | null>(null)
const wmImageInput = ref<HTMLInputElement | null>(null)

const processing = ref(false)
const progressCur = ref(0)
const progressTotal = ref(0)
const progressName = ref('')
const results = ref<ResultItem[]>([])
const notice = ref('')
const dragIndex = ref<number | null>(null)
const showReport = ref(false)

const current = computed<BatchAction | undefined>(() =>
  actions.value.find((a) => a.id === selectedActionId.value),
)
const selectedImage = computed<ImgItem | undefined>(() => images.value[selectedImageIndex.value])
const overLimit = computed(() => images.value.length > FREE_LIMIT && !props.unlocked)
const doneCount = computed(() => results.value.filter((r) => r.ok).length)
const failCount = computed(() => results.value.filter((r) => !r.ok).length)

const actionTypes: ActionType[] = ['resize', 'watermark', 'border', 'format', 'adjust']
const formatOptions = ['jpeg', 'png', 'webp']
const resizeModes = ['longEdge', 'width', 'height', 'percent', 'fixed']
const positions = [
  'top-left', 'top-center', 'top-right',
  'middle-left', 'middle-center', 'middle-right',
  'bottom-left', 'bottom-center', 'bottom-right',
]

// ── 参数读写助手（BatchAction 用索引签名，统一在此存取） ────────────────
function getP(key: string, def: unknown): unknown {
  const a = current.value
  return a && a[key] !== undefined ? a[key] : def
}
function setP(key: string, val: unknown): void {
  const a = current.value
  if (a) a[key] = val
}
function numVal(key: string, def: number): number {
  return Number(getP(key, def) ?? def)
}
function strVal(key: string, def: string): string {
  return String(getP(key, def) ?? def)
}
function boolVal(key: string, def: boolean): boolean {
  const v = getP(key, def)
  return typeof v === 'boolean' ? v : def
}
function onNum(e: Event, key: string): void {
  setP(key, Number((e.target as HTMLInputElement).value))
}
function onStr(e: Event, key: string): void {
  setP(key, (e.target as HTMLInputElement).value)
}
function onBool(e: Event, key: string): void {
  setP(key, (e.target as HTMLInputElement).checked)
}

// ── 图片导入 ────────────────────────────────────────────────────────────
function addFiles(files: FileList | File[]): void {
  const arr = Array.from(files)
  for (const f of arr) {
    const isImg = f.type.startsWith('image/') || /\.(jpe?g|png|webp|bmp|tiff?|gif)$/i.test(f.name)
    if (!isImg) continue
    const dup = images.value.some(
      (it) => it.name === f.name && it.file.size === f.size && it.file.lastModified === f.lastModified,
    )
    if (dup) continue
    images.value.push({ file: f, name: f.name, url: URL.createObjectURL(f) })
  }
  if (selectedImageIndex.value < 0 && images.value.length) selectedImageIndex.value = 0
  notice.value = ''
}
function onFilesPicked(e: Event): void {
  const input = e.target as HTMLInputElement
  if (input.files) addFiles(input.files)
  input.value = ''
}
function removeImage(i: number): void {
  const it = images.value[i]
  if (!it) return
  URL.revokeObjectURL(it.url)
  images.value.splice(i, 1)
  if (selectedImageIndex.value === i) {
    selectedImageIndex.value = images.value.length ? Math.min(i, images.value.length - 1) : -1
  }
}
function clearAll(): void {
  images.value.forEach((it) => URL.revokeObjectURL(it.url))
  images.value = []
  selectedImageIndex.value = -1
  results.value = []
  notice.value = ''
  clearPreview()
}
function selectImage(i: number): void {
  selectedImageIndex.value = i
}

// ── 动作列表操作 ────────────────────────────────────────────────────────
function addAction(type: ActionType): void {
  if (!type) return
  const a: BatchAction = { id: newActionId(), type, enabled: true, ...defaultParams(type) }
  actions.value.push(a)
  selectedActionId.value = a.id
}
function onAddActionSelect(e: Event): void {
  addAction((e.target as HTMLSelectElement).value as ActionType)
  ;(e.target as HTMLSelectElement).value = ''
}
function removeAction(id: string): void {
  const i = actions.value.findIndex((a) => a.id === id)
  if (i < 0) return
  actions.value.splice(i, 1)
  if (selectedActionId.value === id && actions.value.length) {
    selectedActionId.value = actions.value[0].id
  }
}
function moveAction(from: number, to: number): void {
  if (from < 0 || to < 0 || from >= actions.value.length || to >= actions.value.length || from === to) return
  const arr = actions.value.slice()
  const [m] = arr.splice(from, 1)
  arr.splice(to, 0, m)
  actions.value = arr
}
function onDragStart(i: number): void {
  dragIndex.value = i
}
function onDrop(i: number): void {
  if (dragIndex.value !== null) moveAction(dragIndex.value, i)
  dragIndex.value = null
}
function selectAction(id: string): void {
  selectedActionId.value = id
}
function toggleAction(a: BatchAction, e: Event): void {
  a.enabled = (e.target as HTMLInputElement).checked
}

// ── 水印图片 ────────────────────────────────────────────────────────────
async function onWatermarkImage(e: Event): Promise<void> {
  const input = e.target as HTMLInputElement
  const f = input.files?.[0]
  input.value = ''
  if (!f) return
  try {
    const bmp = await decodeBitmap(f)
    setP('imageBitmap', bmp)
    setP('kind', 'image')
  } catch {
    notice.value = t('batch.wmImageFail')
  }
}

// ── 实时预览 ────────────────────────────────────────────────────────────
let previewToken = 0
function clearPreview(): void {
  const cv = previewCanvas.value
  if (!cv) return
  const x = cv.getContext('2d')
  if (x) x.clearRect(0, 0, cv.width, cv.height)
}
async function refreshPreview(): Promise<void> {
  const token = ++previewToken
  const item = selectedImage.value
  const cv = previewCanvas.value
  if (!item || !cv) {
    clearPreview()
    return
  }
  try {
    const bmp = await decodeBitmap(item.file)
    if (token !== previewToken) {
      bmp.close?.()
      return
    }
    const result = await renderPipeline(bmp, actions.value, {
      fileName: item.name.replace(/\.[^.]+$/, ''),
      index: selectedImageIndex.value + 1,
      date: new Date().toLocaleDateString(),
    })
    if (token !== previewToken) return
    const view = await createImageBitmap(result.blob)
    cv.width = view.width
    cv.height = view.height
    const x = cv.getContext('2d')
    if (x) {
      x.clearRect(0, 0, cv.width, cv.height)
      x.drawImage(view, 0, 0)
    }
    view.close?.()
  } catch {
    clearPreview()
  }
}
watch([selectedImageIndex, () => actions.value.map((a) => ({ ...a }))], () => {
  void refreshPreview()
}, { deep: true })

// ── 批量处理 ────────────────────────────────────────────────────────────
async function startBatch(): Promise<void> {
  if (processing.value || !images.value.length) return
  if (overLimit.value) {
    notice.value = t('batch.needUnlock')
    return
  }
  processing.value = true
  results.value = []
  notice.value = ''
  progressTotal.value = images.value.length
  const usedNames = new Set<string>()

  for (let i = 0; i < images.value.length; i += 1) {
    const item = images.value[i]
    progressCur.value = i + 1
    progressName.value = item.name
    try {
      const bmp = await decodeBitmap(item.file)
      const result = await renderPipeline(bmp, actions.value, {
        fileName: item.name.replace(/\.[^.]+$/, ''),
        index: i + 1,
        date: new Date().toLocaleDateString(),
      })
      // 校验：产物能重新解码才算成功（生成后校验可打开）
      const check = await createImageBitmap(result.blob)
      check.close?.()
      // 输出不覆盖：同名追加 -2 / -3 …
      let name = outputName(item.name, result.ext, '')
      let n = 2
      while (usedNames.has(name.toLowerCase())) {
        name = outputName(item.name, result.ext, `-${n}`)
        n += 1
      }
      usedNames.add(name.toLowerCase())
      const base64 = await blobToBase64(result.blob)
      const saved = await saveBinaryFile(name, base64)
      if (saved) {
        results.value.push({ name, ok: true, detail: saved })
      } else {
        results.value.push({ name: item.name, ok: false, detail: t('batch.failSave') })
      }
    } catch (e) {
      results.value.push({
        name: item.name,
        ok: false,
        detail: e instanceof Error ? e.message : String(e),
      })
    }
    // 让出主线程，避免批量处理卡死 UI（踩坑 #36）
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
  }

  processing.value = false
  progressName.value = ''
  showReport.value = true
}

function goUnlock(): void {
  emit('request-unlock')
}

onBeforeUnmount(() => {
  images.value.forEach((it) => URL.revokeObjectURL(it.url))
  previewToken += 1
})
</script>

<template>
  <div class="relative flex flex-col h-full w-full min-w-full text-slate-700 dark:text-slate-200">
    <div class="flex flex-1 min-h-0">
      <!-- 左栏：动作流水线 -->
      <div class="w-56 shrink-0 flex flex-col border-r border-slate-200 dark:border-slate-700 pr-3">
        <div class="text-xs font-semibold mb-2 text-slate-600 dark:text-slate-300">
          {{ t('batch.pipeline') }}
        </div>
        <div class="flex-1 min-h-0 overflow-auto space-y-1">
          <div
            v-for="(a, i) in actions"
            :key="a.id"
            draggable="true"
            class="flex items-center gap-1.5 px-1.5 py-1.5 rounded border text-xs cursor-pointer"
            :class="[
              selectedActionId === a.id
                ? 'border-sky-400 bg-sky-50 dark:bg-sky-900/30'
                : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800',
              dragIndex === i ? 'opacity-40' : '',
            ]"
            @click="selectAction(a.id)"
            @dragstart="onDragStart(i)"
            @dragover.prevent
            @drop.prevent="onDrop(i)"
            @dragend="dragIndex = null"
          >
            <span class="cursor-grab text-slate-400 select-none" :title="t('batch.dragHint')">⠿</span>
            <input
              type="checkbox"
              class="accent-sky-600"
              :checked="a.enabled"
              @change="toggleAction(a, $event)"
              @click.stop
            />
            <span class="flex-1 truncate">{{ t('act.' + a.type) }}</span>
            <button
              class="px-0.5 text-[10px] text-slate-400 hover:text-sky-600 disabled:opacity-30"
              :disabled="i === 0"
              :title="t('batch.moveUp')"
              @click.stop="moveAction(i, i - 1)"
            >▲</button>
            <button
              class="px-0.5 text-[10px] text-slate-400 hover:text-sky-600 disabled:opacity-30"
              :disabled="i === actions.length - 1"
              :title="t('batch.moveDown')"
              @click.stop="moveAction(i, i + 1)"
            >▼</button>
            <button
              class="px-0.5 text-[11px] text-slate-400 hover:text-red-600"
              :title="t('batch.removeAction')"
              @click.stop="removeAction(a.id)"
            >✕</button>
          </div>

          <select
            class="w-full mt-1 text-xs rounded border border-dashed border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 px-1 py-1.5 text-slate-500 dark:text-slate-400"
            :value="''"
            @change="onAddActionSelect"
          >
            <option value="" disabled>+ {{ t('batch.addAction') }}</option>
            <option v-for="tp in actionTypes" :key="tp" :value="tp">{{ t('act.' + tp) }}</option>
          </select>
        </div>

        <div class="pt-2 space-y-1 border-t border-slate-200 dark:border-slate-700 mt-2">
          <button
            class="w-full text-xs py-1.5 rounded bg-slate-100 dark:bg-slate-700 hover:bg-slate-200 dark:hover:bg-slate-600"
            @click="fileInput?.click()"
          >{{ t('batch.addImages') }}</button>
          <button
            class="w-full text-xs py-1.5 rounded bg-slate-100 dark:bg-slate-700 hover:bg-slate-200 dark:hover:bg-slate-600"
            @click="folderInput?.click()"
          >{{ t('batch.addFolder') }}</button>
          <input
            ref="fileInput"
            type="file"
            multiple
            accept="image/*,.bmp,.tif,.tiff"
            class="hidden"
            @change="onFilesPicked"
          />
          <input
            ref="folderInput"
            type="file"
            webkitdirectory
            directory
            class="hidden"
            @change="onFilesPicked"
          />
        </div>
      </div>

      <!-- 中栏：预览 + 文件列表 -->
      <div class="flex-1 min-w-0 flex flex-col px-3 gap-2">
        <div class="text-xs text-slate-500 dark:text-slate-400">{{ t('batch.preview') }}</div>
        <div class="flex-1 min-h-0 flex items-center justify-center rounded-lg bg-slate-100 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-700 overflow-hidden">
          <canvas ref="previewCanvas" class="max-w-full max-h-full object-contain" />
          <div v-if="!selectedImage" class="text-sm text-slate-400 dark:text-slate-500 px-4 text-center">
            {{ t('batch.previewEmpty') }}
          </div>
        </div>
        <div class="h-36 shrink-0 overflow-auto rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800">
          <div
            v-for="(it, i) in images"
            :key="it.url"
            class="flex items-center gap-2 px-2 py-1 text-xs cursor-pointer border-b border-slate-100 dark:border-slate-700"
            :class="i === selectedImageIndex
              ? 'bg-sky-50 dark:bg-sky-900/30 text-sky-700 dark:text-sky-300'
              : 'hover:bg-slate-50 dark:hover:bg-slate-700/40'"
            @click="selectImage(i)"
          >
            <img :src="it.url" class="w-8 h-8 object-cover rounded border border-slate-200 dark:border-slate-600" :alt="it.name" />
            <span class="flex-1 truncate">{{ it.name }}</span>
            <button class="px-1 text-slate-400 hover:text-red-600" @click.stop="removeImage(i)">✕</button>
          </div>
          <div v-if="!images.length" class="p-3 text-center text-xs text-slate-400">
            {{ t('batch.listEmpty') }}
          </div>
        </div>
      </div>

      <!-- 右栏：参数面板 -->
      <div class="w-60 shrink-0 border-l border-slate-200 dark:border-slate-700 pl-3 overflow-auto space-y-3">
        <template v-if="current">
          <div class="text-sm font-semibold text-slate-700 dark:text-slate-200">
            {{ t('act.' + current.type) }}
          </div>

          <!-- 调整尺寸 -->
          <template v-if="current.type === 'resize'">
            <label class="block text-xs">{{ t('p.mode') }}
              <select class="mt-1 w-full text-xs rounded border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-700 px-1 py-1"
                :value="strVal('mode', 'longEdge')" @change="onStr($event, 'mode')">
                <option v-for="m in resizeModes" :key="m" :value="m">{{ t('mode.' + m) }}</option>
              </select>
            </label>
            <label class="block text-xs">{{ t('p.value') }}
              <input type="number" min="1" class="mt-1 w-full text-xs rounded border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-700 px-2 py-1"
                :value="numVal('value', 1920)" @input="onNum($event, 'value')" />
            </label>
            <label class="flex items-center gap-2 text-xs">
              <input type="checkbox" class="accent-sky-600" :checked="boolVal('keepRatio', true)" @change="onBool($event, 'keepRatio')" />
              {{ t('p.keepRatio') }}
            </label>
            <label class="block text-xs">{{ t('p.fitMode') }}
              <select class="mt-1 w-full text-xs rounded border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-700 px-1 py-1"
                :value="strVal('fitMode', 'contain')" @change="onStr($event, 'fitMode')">
                <option value="contain">{{ t('fit.contain') }}</option>
                <option value="cover">{{ t('fit.cover') }}</option>
              </select>
            </label>
          </template>

          <!-- 批量水印 -->
          <template v-else-if="current.type === 'watermark'">
            <label class="block text-xs">{{ t('p.wmKind') }}
              <select class="mt-1 w-full text-xs rounded border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-700 px-1 py-1"
                :value="strVal('kind', 'text')" @change="onStr($event, 'kind')">
                <option value="text">{{ t('wm.text') }}</option>
                <option value="image">{{ t('wm.image') }}</option>
              </select>
            </label>
            <template v-if="strVal('kind', 'text') === 'text'">
              <label class="block text-xs">{{ t('p.wmText') }}
                <textarea rows="2" class="mt-1 w-full text-xs rounded border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-700 px-2 py-1 resize-none"
                  :value="strVal('text', '')" @input="onStr($event, 'text')"></textarea>
              </label>
              <label class="block text-xs">{{ t('p.wmFont') }}
                <input type="number" min="8" class="mt-1 w-full text-xs rounded border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-700 px-2 py-1"
                  :value="numVal('fontSize', 36)" @input="onNum($event, 'fontSize')" />
              </label>
              <label class="block text-xs">{{ t('p.wmColor') }}
                <input type="color" class="mt-1 w-full h-8 rounded border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-700"
                  :value="strVal('color', '#ffffff')" @input="onStr($event, 'color')" />
              </label>
            </template>
            <template v-else>
              <button class="w-full text-xs py-1.5 rounded border border-slate-300 dark:border-slate-600 hover:border-sky-500"
                @click="wmImageInput?.click()">{{ t('p.wmPickImage') }}</button>
              <input ref="wmImageInput" type="file" accept="image/*" class="hidden" @change="onWatermarkImage" />
            </template>
            <label class="block text-xs">{{ t('p.wmPosition') }}
              <select class="mt-1 w-full text-xs rounded border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-700 px-1 py-1"
                :value="strVal('position', 'bottom-right')" @change="onStr($event, 'position')">
                <option v-for="p in positions" :key="p" :value="p">{{ t('pos.' + p) }}</option>
              </select>
            </label>
            <label class="block text-xs">{{ t('p.opacity') }} ({{ numVal('opacity', 60) }}%)
              <input type="range" min="0" max="100" class="w-full mt-1 accent-sky-600"
                :value="numVal('opacity', 60)" @input="onNum($event, 'opacity')" />
            </label>
            <label class="flex items-center gap-2 text-xs">
              <input type="checkbox" class="accent-sky-600" :checked="boolVal('tile', false)" @change="onBool($event, 'tile')" />
              {{ t('p.tile') }}
            </label>
          </template>

          <!-- 批量边框 -->
          <template v-else-if="current.type === 'border'">
            <label class="block text-xs">{{ t('p.borderWidth') }}
              <input type="number" min="0" class="mt-1 w-full text-xs rounded border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-700 px-2 py-1"
                :value="numVal('width', 12)" @input="onNum($event, 'width')" />
            </label>
            <label class="block text-xs">{{ t('p.borderColor') }}
              <input type="color" class="mt-1 w-full h-8 rounded border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-700"
                :value="strVal('color', '#ffffff')" @input="onStr($event, 'color')" />
            </label>
            <label class="block text-xs">{{ t('p.radius') }}
              <input type="number" min="0" class="mt-1 w-full text-xs rounded border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-700 px-2 py-1"
                :value="numVal('radius', 0)" @input="onNum($event, 'radius')" />
            </label>
            <label class="flex items-center gap-2 text-xs">
              <input type="checkbox" class="accent-sky-600" :checked="boolVal('shadow', false)" @change="onBool($event, 'shadow')" />
              {{ t('p.shadow') }}
            </label>
          </template>

          <!-- 格式转换与压缩 -->
          <template v-else-if="current.type === 'format'">
            <label class="block text-xs">{{ t('p.format') }}
              <select class="mt-1 w-full text-xs rounded border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-700 px-1 py-1"
                :value="strVal('format', 'jpeg')" @change="onStr($event, 'format')">
                <option v-for="f in formatOptions" :key="f" :value="f">{{ f.toUpperCase() }}</option>
              </select>
            </label>
            <label class="block text-xs">{{ t('p.quality') }} ({{ numVal('quality', 85) }}%)
              <input type="range" min="50" max="100" class="w-full mt-1 accent-sky-600"
                :value="numVal('quality', 85)" @input="onNum($event, 'quality')" />
            </label>
            <label class="flex items-center gap-2 text-xs">
              <input type="checkbox" class="accent-sky-600" :checked="boolVal('stripExif', true)" @change="onBool($event, 'stripExif')" />
              {{ t('p.stripExif') }}
            </label>
          </template>

          <!-- 色彩与方向 -->
          <template v-else-if="current.type === 'adjust'">
            <label class="flex items-center gap-2 text-xs">
              <input type="checkbox" class="accent-sky-600" :checked="boolVal('autoRotate', true)" @change="onBool($event, 'autoRotate')" />
              {{ t('p.autoRotate') }}
            </label>
            <label class="flex items-center gap-2 text-xs">
              <input type="checkbox" class="accent-sky-600" :checked="boolVal('gray', false)" @change="onBool($event, 'gray')" />
              {{ t('p.gray') }}
            </label>
            <label class="block text-xs">{{ t('p.brightness') }} ({{ numVal('brightness', 0) }}%)
              <input type="range" min="-80" max="80" class="w-full mt-1 accent-sky-600"
                :value="numVal('brightness', 0)" @input="onNum($event, 'brightness')" />
            </label>
            <label class="block text-xs">{{ t('p.contrast') }} ({{ numVal('contrast', 0) }}%)
              <input type="range" min="-80" max="80" class="w-full mt-1 accent-sky-600"
                :value="numVal('contrast', 0)" @input="onNum($event, 'contrast')" />
            </label>
          </template>
        </template>
        <div v-else class="text-xs text-slate-400">{{ t('p.noAction') }}</div>
      </div>
    </div>

    <!-- 底部操作条 -->
    <div class="px-3 py-2 border-t border-slate-200 dark:border-slate-700 flex items-center gap-3 shrink-0">
      <button
        class="px-4 py-1.5 text-sm rounded text-white bg-sky-600 hover:bg-sky-700 disabled:opacity-50"
        :disabled="processing || !images.length"
        @click="startBatch"
      >{{ t('batch.start') }}</button>
      <button
        class="px-3 py-1.5 text-sm rounded border border-slate-300 dark:border-slate-600 hover:bg-slate-100 dark:hover:bg-slate-700"
        :disabled="processing"
        @click="clearAll"
      >{{ t('batch.clear') }}</button>
      <button
        v-if="results.length && !processing"
        class="px-3 py-1.5 text-sm rounded border border-slate-300 dark:border-slate-600 hover:bg-slate-100 dark:hover:bg-slate-700"
        @click="showReport = true"
      >{{ t('batch.report') }}</button>
      <span class="text-xs text-slate-500 dark:text-slate-400">{{ t('batch.selected') }}：{{ images.length }}</span>
      <span v-if="overLimit" class="text-xs text-amber-600 dark:text-amber-400">{{ t('batch.overLimit') }}</span>
      <span v-if="processing" class="text-xs text-sky-600 dark:text-sky-400 truncate">
        {{ t('batch.progress') }} {{ progressCur }}/{{ progressTotal }}：{{ progressName }}
      </span>
      <span v-else-if="results.length" class="text-xs text-slate-500 dark:text-slate-400">
        {{ t('batch.summary') }}：{{ t('batch.ok') }} {{ doneCount }} / {{ t('batch.fail') }} {{ failCount }}
      </span>
    </div>

    <!-- 通知条 -->
    <div
      v-if="notice"
      class="px-3 py-1.5 text-xs bg-amber-50 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300 border-t border-amber-200 dark:border-amber-800 shrink-0"
    >
      {{ notice }}
      <button v-if="overLimit" class="ml-2 underline" @click="goUnlock">{{ t('batch.goUnlock') }}</button>
    </div>

    <!-- 汇总报告弹层 -->
    <div
      v-if="showReport"
      class="absolute inset-0 z-20 bg-black/40 flex items-center justify-center p-6"
      @click.self="showReport = false"
    >
      <div class="w-full max-w-lg max-h-[80%] flex flex-col rounded-lg bg-white dark:bg-slate-800 shadow-xl border border-slate-200 dark:border-slate-600">
        <div class="px-4 py-3 border-b border-slate-200 dark:border-slate-700 font-semibold text-slate-700 dark:text-slate-200">
          {{ t('batch.reportTitle') }}
        </div>
        <div class="flex-1 overflow-auto px-4 py-2 text-xs space-y-1">
          <div
            v-for="(r, i) in results"
            :key="i"
            class="flex gap-2"
            :class="r.ok ? 'text-slate-700 dark:text-slate-200' : 'text-red-600 dark:text-red-400'"
          >
            <span>{{ r.ok ? '✓' : '✗' }}</span>
            <span class="w-40 shrink-0 truncate">{{ r.name }}</span>
            <span class="flex-1 break-all">{{ r.detail }}</span>
          </div>
        </div>
        <div class="px-4 py-2 border-t border-slate-200 dark:border-slate-700 text-right">
          <button class="px-3 py-1 text-xs rounded bg-sky-600 text-white hover:bg-sky-700" @click="showReport = false">
            {{ t('common.close') }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>
