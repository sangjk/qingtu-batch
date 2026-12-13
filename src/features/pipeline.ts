/**
 * pipeline.ts —— 轻图批处理 · 图像处理流水线纯逻辑（零依赖，浏览器 Canvas 实现）
 *
 * 设计原则（对应 TASK.md）：
 *   - 朴素：纯本地运算，无网络请求；动作按顺序执行，顺序决定结果。
 *   - 稳定：每个动作独立 try，单张失败不影响整体；输出前可校验。
 *   - 轻量：逐张处理及时释放，不常驻大对象。
 *   - 格式极全：输入交给浏览器 createImageBitmap 解码（JPEG/PNG/WebP/BMP/GIF 原生支持，
 *     TIFF 视 WebView 支持情况）；输出 JPEG/PNG/WebP。
 *   - 老老实实：原图只读（File → blob → bitmap），绝不写回原路径。
 *
 * 注意：本文件不含任何用户可见文案（文案全部在 i18n，组件层负责翻译）。
 */

export type ActionType = 'format' | 'resize' | 'watermark' | 'border' | 'adjust'

/** 单个流水线动作：type 决定行为，其余字段为该动作的参数（宽松，便于序列化） */
export interface BatchAction {
  id: string
  type: ActionType
  enabled: boolean
  [key: string]: unknown
}

/** 输出格式 */
export type OutFormat = 'jpeg' | 'png' | 'webp'

/** 处理结果 */
export interface RenderResult {
  blob: Blob
  mime: string
  ext: string
  width: number
  height: number
}

/** 占位符上下文（水印文字用） */
export interface PlaceholderCtx {
  fileName: string
  index: number
  date: string
}

/** 生成动作 id（不依赖 crypto，避免老 WebView 兼容问题） */
let _seq = 0
export function newActionId(): string {
  _seq += 1
  return `act_${Date.now().toString(36)}_${_seq}`
}

/** 各动作的默认参数（新建动作时用） */
export function defaultParams(type: ActionType): Record<string, unknown> {
  switch (type) {
    case 'format':
      return { format: 'jpeg', quality: 85, stripExif: true }
    case 'resize':
      return { mode: 'longEdge', value: 1920, keepRatio: true, fitMode: 'contain' }
    case 'watermark':
      return {
        kind: 'text',
        text: '{文件名}',
        position: 'bottom-right',
        opacity: 60,
        fontSize: 36,
        color: '#ffffff',
        tile: false,
        margin: 16,
      }
    case 'border':
      return { width: 12, color: '#ffffff', radius: 0, shadow: false }
    case 'adjust':
      return { autoRotate: true, gray: false, brightness: 0, contrast: 0 }
  }
}

/** 替换水印文字里的占位符 */
export function fillPlaceholders(tpl: string, ctx: PlaceholderCtx): string {
  return String(tpl ?? '')
    .replace(/\{文件名\}/g, ctx.fileName)
    .replace(/\{序号\}/g, String(ctx.index))
    .replace(/\{日期\}/g, ctx.date)
    .replace(/\{fileName\}/g, ctx.fileName)
    .replace(/\{index\}/g, String(ctx.index))
    .replace(/\{date\}/g, ctx.date)
}

/** 把任意来源解码为 ImageBitmap；失败抛出（由调用方记录原因） */
export async function decodeBitmap(file: Blob): Promise<ImageBitmap> {
  return await createImageBitmap(file)
}

/** 计算目标输出尺寸（裁剪与否由 fitMode 在绘制阶段决定） */
function computeSize(
  srcW: number,
  srcH: number,
  mode: string,
  value: number,
  keepRatio: boolean,
): { w: number; h: number } {
  const v = Math.max(1, Number(value) || 1)
  let tw = srcW
  let th = srcH
  switch (mode) {
    case 'width':
      tw = v
      th = keepRatio ? Math.max(1, Math.round((srcH / srcW) * v)) : srcH
      break
    case 'height':
      th = v
      tw = keepRatio ? Math.max(1, Math.round((srcW / srcH) * v)) : srcW
      break
    case 'percent': {
      const r = v / 100
      tw = Math.max(1, Math.round(srcW * r))
      th = Math.max(1, Math.round(srcH * r))
      break
    }
    case 'fixed':
      tw = v
      th = v
      break
    case 'longEdge':
    default: {
      if (srcW >= srcH) {
        tw = v
        th = Math.max(1, Math.round((srcH / srcW) * v))
      } else {
        th = v
        tw = Math.max(1, Math.round((srcW / srcH) * v))
      }
      break
    }
  }
  return { w: tw, h: th }
}

/** 画布 → Blob */
function canvasToBlob(canvas: HTMLCanvasElement, mime: string, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('canvas.toBlob returned null'))),
      mime,
      Math.min(1, Math.max(0, quality)),
    )
  })
}

/** 九宫格定位 → 绘制起点 */
function anchorPoint(
  pos: string,
  cw: number,
  ch: number,
  tw: number,
  th: number,
  margin: number,
): { x: number; y: number } {
  const m = Math.max(0, Number(margin) || 0)
  const xs: Record<string, number> = {
    left: m,
    center: (cw - tw) / 2,
    right: cw - tw - m,
  }
  const ys: Record<string, number> = {
    top: m,
    middle: (ch - th) / 2,
    bottom: ch - th - m,
  }
  const parts = String(pos || 'bottom-right').split('-')
  const ax = parts[0] === 'top' || parts[0] === 'bottom' ? 'right' : parts[0]
  const ay = parts[0] === 'top' || parts[0] === 'bottom' ? parts[0] : parts[1] || 'bottom'
  return {
    x: Math.max(0, xs[ax] ?? xs.right),
    y: Math.max(0, ys[ay] ?? ys.bottom),
  }
}

/** 圆角矩形路径 */
function roundRectPath(
  x: CanvasRenderingContext2D,
  px: number,
  py: number,
  w: number,
  h: number,
  r: number,
): void {
  const rr = Math.max(0, Math.min(r, Math.floor(Math.min(w, h) / 2)))
  x.beginPath()
  x.moveTo(px + rr, py)
  x.lineTo(px + w - rr, py)
  x.quadraticCurveTo(px + w, py, px + w, py + rr)
  x.lineTo(px + w, py + h - rr)
  x.quadraticCurveTo(px + w, py + h, px + w - rr, py + h)
  x.lineTo(px + rr, py + h)
  x.quadraticCurveTo(px, py + h, px, py + h - rr)
  x.lineTo(px, py + rr)
  x.quadraticCurveTo(px, py, px + rr, py)
  x.closePath()
}

/** 执行完整流水线：bitmap → 各动作依次处理 → 输出 Blob */
export async function renderPipeline(
  bitmap: ImageBitmap,
  actions: BatchAction[],
  ctx: PlaceholderCtx,
): Promise<RenderResult> {
  // 第一遍：确定输出格式（最后一个启用的 format 动作生效）
  let outFormat: OutFormat = 'jpeg'
  let quality = 85
  for (const a of actions) {
    if (a.enabled && a.type === 'format') {
      outFormat = (a.format as OutFormat) || 'jpeg'
      quality = Number(a.quality ?? 85)
    }
  }
  // 含 alpha 的圆角边框不能被 JPG/WebP 吞掉透明区：强制 PNG（踩坑 #37）
  const needAlpha =
    (outFormat === 'png') ||
    actions.some((a) => a.enabled && a.type === 'border' && Number(a.radius ?? 0) > 0)
  const mime = needAlpha ? 'image/png' : `image/${outFormat}`
  const ext = needAlpha ? 'png' : outFormat

  // 工作画布
  let work = document.createElement('canvas')
  work.width = Math.max(1, bitmap.width)
  work.height = Math.max(1, bitmap.height)
  const initialCtx = work.getContext('2d')
  if (!initialCtx) throw new Error('getContext failed')
  let wctx: CanvasRenderingContext2D = initialCtx
  wctx.drawImage(bitmap, 0, 0)
  bitmap.close?.()

  for (const a of actions) {
    if (!a.enabled) continue
    try {
      switch (a.type) {
        case 'adjust': {
          const gray = !!a.gray
          const br = Number(a.brightness ?? 0)
          const ct = Number(a.contrast ?? 0)
          // autoRotate：createImageBitmap 默认按 EXIF 方向解码，此开关仅作为显式语义保留
          if (gray || br !== 0 || ct !== 0) {
            const c = document.createElement('canvas')
            c.width = work.width
            c.height = work.height
            const x = c.getContext('2d')!
            const filters: string[] = []
            if (gray) filters.push('grayscale(1)')
            if (br !== 0) filters.push(`brightness(${(100 + br) / 100})`)
            if (ct !== 0) filters.push(`contrast(${(100 + ct) / 100})`)
            x.filter = filters.join(' ') || 'none'
            x.drawImage(work, 0, 0)
            x.filter = 'none'
            work = c
            wctx = x
          }
          break
        }
        case 'resize': {
          const fitMode = String(a.fitMode ?? 'contain')
          const { w: nw, h: nh } = computeSize(
            work.width,
            work.height,
            String(a.mode ?? 'longEdge'),
            Number(a.value ?? 1920),
            !!a.keepRatio,
          )
          const c = document.createElement('canvas')
          c.width = nw
          c.height = nh
          const x = c.getContext('2d')!
          x.imageSmoothingQuality = 'high'
          if (fitMode === 'cover') {
            // 居中裁剪填满：按目标宽高比从源图中心裁一块，再缩放到目标尺寸
            const targetRatio = nw / nh
            let sx = 0
            let sy = 0
            let sw = work.width
            let sh = work.height
            if (work.width / work.height > targetRatio) {
              sw = Math.max(1, Math.round(work.height * targetRatio))
              sx = Math.floor((work.width - sw) / 2)
            } else {
              sh = Math.max(1, Math.round(work.width / targetRatio))
              sy = Math.floor((work.height - sh) / 2)
            }
            x.drawImage(work, sx, sy, sw, sh, 0, 0, nw, nh)
          } else {
            x.drawImage(work, 0, 0, nw, nh)
          }
          work = c
          wctx = x
          break
        }
        case 'border': {
          const bw = Math.max(0, Number(a.width ?? 0))
          const color = String(a.color ?? '#ffffff')
          const radius = Math.max(0, Number(a.radius ?? 0))
          const shadow = !!a.shadow
          const pad = shadow ? Math.max(8, Math.round(bw * 0.8)) : 0
          const cw = work.width + bw * 2 + pad * 2
          const ch = work.height + bw * 2 + pad * 2
          const c = document.createElement('canvas')
          c.width = cw
          c.height = ch
          const x = c.getContext('2d')!
          if (shadow) {
            x.shadowColor = 'rgba(0,0,0,0.35)'
            x.shadowBlur = pad * 1.5
            x.shadowOffsetY = Math.max(2, Math.round(pad / 2))
          }
          roundRectPath(x, pad, pad, work.width + bw * 2, work.height + bw * 2, radius + bw)
          x.fillStyle = color
          x.fill()
          x.shadowColor = 'transparent'
          x.shadowBlur = 0
          x.shadowOffsetY = 0
          if (radius > 0) {
            x.save()
            roundRectPath(x, pad + bw, pad + bw, work.width, work.height, radius)
            x.clip()
            x.drawImage(work, pad + bw, pad + bw)
            x.restore()
          } else {
            x.drawImage(work, pad + bw, pad + bw)
          }
          work = c
          wctx = x
          break
        }
        case 'watermark': {
          const opacity = Math.min(100, Math.max(0, Number(a.opacity ?? 60))) / 100
          const tile = !!a.tile
          const pos = String(a.position ?? 'bottom-right')
          const margin = Number(a.margin ?? 16)
          wctx.save()
          wctx.globalAlpha = opacity
          if (a.kind === 'image' && a.imageBitmap instanceof ImageBitmap) {
            const bmp = a.imageBitmap as ImageBitmap
            if (tile) {
              const sx = Math.max(1, bmp.width)
              const sy = Math.max(1, bmp.height)
              for (let y = 0; y < work.height; y += sy) {
                for (let x = 0; x < work.width; x += sx) wctx.drawImage(bmp, x, y)
              }
            } else {
              const p = anchorPoint(pos, work.width, work.height, bmp.width, bmp.height, margin)
              wctx.drawImage(bmp, p.x, p.y)
            }
          } else {
            const text = fillPlaceholders(String(a.text ?? ''), ctx)
            const fontSize = Math.max(8, Number(a.fontSize ?? 36))
            wctx.font = `bold ${fontSize}px sans-serif`
            wctx.fillStyle = String(a.color ?? '#ffffff')
            wctx.textBaseline = 'top'
            const tw = wctx.measureText(text).width
            const th = fontSize * 1.2
            if (tile) {
              const stepX = Math.max(1, tw + fontSize)
              const stepY = Math.max(1, th + fontSize)
              for (let y = 0; y < work.height; y += stepY) {
                for (let x = 0; x < work.width; x += stepX) {
                  wctx.save()
                  wctx.translate(x, y)
                  wctx.rotate(-Math.PI / 9)
                  wctx.fillText(text, 0, 0)
                  wctx.restore()
                }
              }
            } else {
              const p = anchorPoint(pos, work.width, work.height, tw, th, margin)
              wctx.fillText(text, p.x, p.y)
            }
          }
          wctx.restore()
          break
        }
        case 'format':
          break
      }
    } catch {
      // 单动作失败不中断：保留上一步画布内容继续（稳定原则）
    }
  }

  const blob = await canvasToBlob(work, mime, quality / 100)
  return { blob, mime, ext, width: work.width, height: work.height }
}

/** Blob → base64（去掉 dataURL 头） */
export async function blobToBase64(blob: Blob): Promise<string> {
  return await new Promise((resolve, reject) => {
    const fr = new FileReader()
    fr.onload = () => {
      const s = String(fr.result || '')
      const i = s.indexOf(',')
      resolve(i >= 0 ? s.slice(i + 1) : s)
    }
    fr.onerror = () => reject(new Error('FileReader failed'))
    fr.readAsDataURL(blob)
  })
}

/** 输出文件名：原名_处理.扩展名（不覆盖原图；同名加序号在组件层处理） */
export function outputName(original: string, ext: string, suffix: string): string {
  const dot = original.lastIndexOf('.')
  const stem = dot > 0 ? original.slice(0, dot) : original
  return `${stem}_处理${suffix}.${ext}`
}
