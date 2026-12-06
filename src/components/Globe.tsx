import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from "react"
import { ChevronLeft, ChevronRight, Minus, Pause, Play, Plus, X } from "lucide-react"
import { Dialog, Tooltip } from "radix-ui"

import {
  camera, clampLat, globeNodes, globeProfile, graticule, inkWidthWith, landPaths, layoutLabels,
  GLOBE_ZOOM, prepareRings, regionSpan, groupedRegionRows, paginateRegionRows, VIEW, wrapLon, zoomView, type GlobeView, type Placed, type Quality,
} from "@/lib/globe"
import { COARSE_WORLD_OUTLINES, WORLD_OUTLINES } from "@/lib/world"
import { MAP_DEFAULT_CENTER, MAP_DEFAULT_ZOOM, flatCamera, flatNodes, mapHitAreas, mapPaths, mapViewport, prepareMapRings, type FlatNode } from "@/lib/map"
import { globeFlowPaths, globeFlowPoint, globeFlowView, mapFlowPaths, prepareGlobeFlows } from "@/lib/map-flow"
import type { Node } from "@/lib/api"
import type { MapFlowCenter } from "@/lib/site-settings"
import { Button } from "@/components/ui/button"

/**
 * 列表页顶部的「节点地球」：正射投影的一颗地球，每个地点一枚信标、一条引线连到左右两摞
 * 地点标签上，旁边列出地区 2D 只显示可点击的节点标记，地图按可用区域铺开
 * 几何与排布在 `@/lib/globe` 与 `@/lib/map` 里
 *
 * 这一层负责 3D/2D 切换、重画、旋转、缩放、节点点击与地区筛选
 * 数据（节点 → 针的落点）只在节点列表变了时算一次
 *
 * 重画的节奏（这是它能不能在手机上呆着的关键，别随手改成每帧）：
 *   · 空闲时按档位的 `idleMs` 重画（medium 64ms ≈ 15fps，low 90ms ≈ 11fps），
 *     每帧只把经纬度往前推一点点，看起来是匀速自转，实际画的是 11~15 张/秒；
 *   · 拖拽时跟着指针事件走（指针多快就多快，一次事件一张）；
 *   · 钉住某个地区（点过侧栏）就不再自转，也不再重画
 *   · 手动暂停、2D 模式、滚出视口、标签页在后台、系统开了「减弱动态效果」，都停
 *
 * 拖动只接管**横向**（`touch-action: pan-y`）：竖着划是滚页面 上游把整个地球的
 * 触摸手势全部吃掉（`touch-action: none`），在手机上等于在一块 280px 高的区域里
 * 划不动页面 —— 地球是拿来看的，不值得挡住滚动
 */
/**
 * 标签的真实字宽（用户单位）：`canvas.measureText` 按 `.globe-label` 那一套字体量一次
 *
 * 为什么要真量：上游那套「半角 5.05 / 全角 8.6」的估法**偏小一成**，而判「这行字放不放得下」
 * 是拿它算的 —— 估小了就把长名字留在原地，溢出的半句话被 SVG 的视口**直接裁掉**，
 * 页面上什么都不报（见 references/svg-globe-port.md 第 2 条）真量之后：
 * 放得下的不再截、放不下的截到真放得下，两侧都不再有「半个字」
 *
 * 字体串与 index.css 的 `.globe-label` 必须一致（字号也在这里，改一处要改两处）
 * 量不出来（老浏览器 / 没有 canvas）返回 null，调用方退回估法
 */
const LABEL_FONT = '9.35px ui-monospace, SFMono-Regular, "IBM Plex Mono", monospace'
let labelCtx: CanvasRenderingContext2D | null | undefined
const MAP_MODE_KEY = "casurea:map_mode"
const MAP_SPIN_KEY = "casurea:map_spin"
type MapMode = "3d" | "2d"
type ZoomAnchor = { x: number; y: number }
type CameraMotion = { frame: number; target: number; zoom?: { anchor?: ZoomAnchor } }

function savedMode(): MapMode {
  try { return localStorage.getItem(MAP_MODE_KEY) === "2d" ? "2d" : "3d" } catch { return "3d" }
}

function savedRotation(): boolean {
  try { return localStorage.getItem(MAP_SPIN_KEY) !== "0" } catch { return true }
}

function saveMapPreference(key: string, value: string) {
  try { localStorage.setItem(key, value) } catch {
    // 浏览器不允许保存时，当前显示仍然生效
  }
}

function measureLabel(text: string): number | null {
  if (labelCtx === undefined) {
    try {
      labelCtx = document.createElement("canvas").getContext("2d")
      if (labelCtx) labelCtx.font = LABEL_FONT
    } catch {
      labelCtx = null
    }
  }
  if (!labelCtx) return null
  return labelCtx.measureText(text).width
}

/**
 * 画布的屏幕换算：与 `<svg preserveAspectRatio="xMidYMid meet">` 一致
 * 内容按短边等比缩放后在容器里居中，`pad` 是 viewBox 向左撑开的留白
 */
function paintTransform(rect: DOMRect, pad: number, w: number, h: number) {
  const vbW = w + pad * 2
  const vbH = h
  const raw = Math.min(rect.width / vbW, rect.height / vbH)
  const scale = raw > 0 && Number.isFinite(raw) ? raw : 1
  return { scale, offsetX: (rect.width - vbW * scale) / 2, offsetY: (rect.height - vbH * scale) / 2, pad }
}

function screenToUser(clientX: number, clientY: number, rect: DOMRect, transform: ReturnType<typeof paintTransform>) {
  return {
    x: (clientX - rect.left - transform.offsetX) / transform.scale - transform.pad,
    y: (clientY - rect.top - transform.offsetY) / transform.scale,
  }
}

const clampUnit = (value: number) => Math.max(-1, Math.min(1, value))

/**
 * 锚点缩放的正射投影逆解：给定锚点经纬度与缩放后的目标用户坐标，求新相机经纬
 *
 * 只平移视线（无滚转）恰好两个自由度、两个方程；取转动最小的候选解，
 * 避免地球突然翻到另一面 无解时调用方退回居中缩放
 */
function anchorCamera(anchor: [number, number], view: { lon: number; lat: number }, nextFrame: GlobeView, to: { x: number; y: number }) {
  const u = (to.x - nextFrame.cx) / nextFrame.r
  const v = (nextFrame.cy - to.y) / nextFrame.r
  if (1 - u * u - v * v <= 1e-6) return null
  const pLat = anchor[1] * Math.PI / 180
  const pLon = anchor[0] * Math.PI / 180
  const px = Math.cos(pLat) * Math.sin(pLon)
  const py = Math.sin(pLat)
  const pz = Math.cos(pLat) * Math.cos(pLon)
  const radius = Math.hypot(px, pz)
  if (radius < 1e-9) return null
  const lonRatio = u / radius
  if (Math.abs(lonRatio) > 1) return null
  const beta = Math.atan2(pz, px)
  const lonCandidates = [Math.acos(clampUnit(lonRatio)) - beta, -Math.acos(clampUnit(lonRatio)) - beta]
  const oldLat = view.lat * Math.PI / 180
  const oldLon = view.lon * Math.PI / 180
  const oldEx = Math.cos(oldLat) * Math.sin(oldLon)
  const oldEy = Math.sin(oldLat)
  const oldEz = Math.cos(oldLat) * Math.cos(oldLon)
  let best: { lon: number; lat: number; angle: number } | null = null
  for (const lon of lonCandidates) {
    const depth = px * Math.sin(lon) + pz * Math.cos(lon)
    const vertical = Math.hypot(py, depth)
    if (vertical < 1e-9) continue
    const latRatio = v / vertical
    if (Math.abs(latRatio) > 1) continue
    const gamma = Math.atan2(depth, py)
    for (const lat of [Math.acos(clampUnit(latRatio)) - gamma, -Math.acos(clampUnit(latRatio)) - gamma]) {
      const ex = Math.cos(lat) * Math.sin(lon)
      const ey = Math.sin(lat)
      const ez = Math.cos(lat) * Math.cos(lon)
      // 锚点必须落在可见半球
      if (px * ex + py * ey + pz * ez <= 0.02) continue
      const angle = Math.acos(clampUnit(oldEx * ex + oldEy * ey + oldEz * ez))
      if (!best || angle < best.angle) best = { lon, lat, angle }
    }
  }
  return best ? { lon: wrapLon(best.lon * 180 / Math.PI), lat: best.lat * 180 / Math.PI } : null
}

export function Globe({ nodes, flowCenter: flowTarget, region, regionGroup, onRegion, onOpen, onWarm }: {
  /** 当前分组里的节点（与概览卡片、下面的列表同一批） */
  nodes: Node[]
  flowCenter: MapFlowCenter | null
  /** 选中的地区键（null = 全部） */
  region: string | null
  regionGroup: string | null
  onRegion: (key: string | null, group: string | null) => void
  onOpen: (id: number) => void
  /** 指针已经落到某台机器上：提前把详情那块 chunk 取回来（见 App 的 warmDetail） */
  onWarm: () => void
}) {
  const narrow = useNarrow()
  /**
   * ★ 窄屏（≤720px）**不再降档** 2026-10-07 站长看过手机上的 low 档之后说「地球太简陋了」——
   * 那一档只有 104 个点的粗岸线（一格 60° 的网、不画扫掠、不画引线），确实就是一张草图
   * 现在跟桌面同档：detailed 岸线（79 环 / 1483 点，但每帧只投影**正面那一半**，约 500 点）、
   * 30° 经纬网与地点引线 代价是手机上每帧多做约 4 倍的点与路径字符串 ——
   * **真机若发烫或掉帧，回退就是下面那个开关改回 `true`（一行）**，别犹豫
   */
  const NARROW_LOW_TIER = false
  const quality: Quality = narrow && NARROW_LOW_TIER ? "low" : "medium"
  const profile = useMemo(() => globeProfile(quality), [quality])
  const prep = useMemo(
    () => prepareRings(profile.land === "coarse" ? COARSE_WORLD_OUTLINES : WORLD_OUTLINES),
    [profile],
  )
  const flatPrep = useMemo(() => prepareMapRings(WORLD_OUTLINES), [])
  const points = useMemo(() => globeNodes(nodes), [nodes])
  const labelCount = points.length
  const pointByKey = useMemo(() => new Map(points.map((point) => [point.key, point])), [points])
  const nodeById = useMemo(() => new Map(nodes.map((node) => [node.id, node])), [nodes])
  const flowNode = flowTarget?.kind === "node" ? nodeById.get(flowTarget.id) : undefined
  const manualCenter = useMemo(() => flowTarget?.kind === "coordinates" ? { key: `coordinates:${flowTarget.location.join(",")}`, ll: flowTarget.location } : undefined, [flowTarget])
  const flowPoint = manualCenter ?? (flowNode && points.find((point) => point.nodeIds.includes(flowNode.id)))
  const centerOnline = manualCenter !== undefined || !!flowNode?.online
  const globeFlows = useMemo(() => flowPoint ? prepareGlobeFlows(points, flowPoint, centerOnline) : [], [points, flowPoint, centerOnline])
  const rows = useMemo(() => groupedRegionRows(nodes).flatMap(({ group, rows }) => rows.map((row) => ({ ...row, group }))), [nodes])
  const sideBySide = useSyncExternalStore((notify) => subscribe(SIDE_BY_SIDE, notify), () => SIDE_BY_SIDE.matches)
  const regionHost = useRef<HTMLDivElement>(null)
  const [regionLayout, setRegionLayout] = useState({ height: sideBySide ? 180 : 236, columns: narrow ? 2 : 3, rowHeight: sideBySide ? 20 : 32, rowGap: 6, groupHeight: 30, groupGap: 10, pagerHeight: sideBySide ? 40 : 48 })
  useEffect(() => {
    const el = regionHost.current
    if (!el || typeof ResizeObserver !== "function") return
    const observer = new ResizeObserver(() => {
      const list = el.querySelector<HTMLElement>(".globe-regions")
      const title = el.querySelector<HTMLElement>(".globe-side-title")
      const all = el.querySelector<HTMLElement>(".globe-reg-all")
      const groups = el.querySelector<HTMLElement>(".globe-region-groups")
      const grid = el.querySelector<HTMLElement>(".globe-region-grid")
      const heading = el.querySelector<HTMLElement>(".globe-region-group-title")
      if (!list || !title || !all || !groups) return
      const rowHeight = all.getBoundingClientRect().height
      const groupHeight = heading ? heading.getBoundingClientRect().height + parseFloat(getComputedStyle(heading).marginBottom) : 30
      const headerHeight = title.getBoundingClientRect().height + rowHeight + 2 * parseFloat(getComputedStyle(list).rowGap)
      const next = {
        height: sideBySide ? Math.max(groupHeight + rowHeight, Math.floor(el.clientHeight - headerHeight - 4)) : 236,
        columns: narrow ? 2 : 3,
        rowHeight,
        rowGap: grid ? parseFloat(getComputedStyle(grid).rowGap) : 6,
        groupHeight,
        groupGap: parseFloat(getComputedStyle(groups).rowGap),
        pagerHeight: sideBySide ? 40 : 48,
      }
      setRegionLayout((previous) => JSON.stringify(previous) === JSON.stringify(next) ? previous : next)
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [sideBySide, narrow])
  const pagination = useMemo(() => {
    const complete = paginateRegionRows(rows, regionLayout)
    // 桌面侧栏高度由地图决定，多页时先为分页按钮留出空间，再计算可见条目
    return sideBySide && complete.pages.length > 1
      ? paginateRegionRows(rows, { ...regionLayout, height: regionLayout.height - regionLayout.pagerHeight })
      : complete
  }, [rows, regionLayout, sideBySide])
  const regionPageKey = JSON.stringify([regionLayout, rows.map((row) => [row.group, row.region.key])])
  const regionPages = pagination.pages.length
  const nextRegionPage = Math.max(0, pagination.pages.findIndex((page) => page.some((row) => row.region.key === region && (regionGroup === null || row.group === regionGroup))))
  const [regionPagination, setRegionPagination] = useState({ key: regionPageKey, page: nextRegionPage })
  if (regionPagination.key !== regionPageKey) setRegionPagination({ key: regionPageKey, page: nextRegionPage })
  const regionPage = regionPagination.key === regionPageKey ? Math.min(regionPagination.page, regionPages - 1) : nextRegionPage
  const pageRows = pagination.pages[regionPage]
  const pageGroups = [...new Set(pageRows.map((row) => row.group))].map((group) => ({ group, rows: pageRows.filter((row) => row.group === group) }))
  // 窄屏预留最高一页的高度与 4px 行内绘制/焦点余量，末页不跳动且不裁切
  const regionListHeight = Math.max(32, ...pagination.heights) + 4
  // 「全部节点」的悬停说明列出无法定位的节点台数
  const unplaced = nodes.length - rows.reduce((sum, row) => sum + row.count, 0)

  // 初始视角与上游一致：东经 80°、北纬 30°（亚洲那一面，机器最密的地方）
  const [view, setView] = useState({ lon: 80, lat: 30 })
  const [flatView, setFlatView] = useState(MAP_DEFAULT_CENTER)
  const [mode, setMode] = useState<MapMode>(savedMode)
  const [rotating, setRotating] = useState(savedRotation)
  // 点过侧栏的地区就钉住：不再自转（否则刚飞过去又转走了）
  const [pinned, setPinned] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [hoveredKey, setHoveredKey] = useState<string | null>(null)
  const [focusedKey, setFocusedKey] = useState<string | null>(null)
  const [choiceKey, setChoiceKey] = useState<string | null>(null)
  const [dialogOffset, setDialogOffset] = useState({ x: 0, y: 0 })
  const [dialogDragging, setDialogDragging] = useState(false)
  const [inView, setInView] = useState(true)
  const [globeZoom, setGlobeZoom] = useState<number>(GLOBE_ZOOM.default)
  const [mapZoom, setMapZoom] = useState<number>(MAP_DEFAULT_ZOOM)
  const zoom = mode === "3d" ? globeZoom : mapZoom
  const setZoom = mode === "3d" ? setGlobeZoom : setMapZoom
  const defaultZoom = mode === "3d" ? GLOBE_ZOOM.default : MAP_DEFAULT_ZOOM
  // 缩放期间先停自转：锚点缩放要改相机经度，和每帧自转会互相覆盖
  const [zooming, setZooming] = useState(false)
  const [zoomHint, setZoomHint] = useState(false)
  const zoomRef = useRef(zoom)
  const cameraMotion = useRef<CameraMotion | null>(null)
  const overviewZoom = useRef<number | null>(null)
  const cancelMotion = () => {
    if (cameraMotion.current) cancelAnimationFrame(cameraMotion.current.frame)
    cameraMotion.current = null
  }
  const flowMaskId = useId()
  const beaconGlowId = useId()
  const shadeId = useId()
  const choiceId = useId()
  const regionListId = useId()
  // 画布实际像素尺寸：3D 用来计算标签留白，2D 用来适配完整地图
  const [box, setBox] = useState<{ w: number; h: number } | null>(null)
  const viewport = useMemo(() => mapViewport(box?.w, box?.h), [box])
  // 无流向中心时也保留与流向相同的上下留白，避免默认球径超出画布被裁
  const globeFrameFor = useCallback((percent: number) => globeFlowView(zoomView(percent, labelCount)), [labelCount])
  const globeFrame = useMemo(() => globeFrameFor(globeZoom), [globeFrameFor, globeZoom])
  const frame = mode === "2d"
    ? { w: viewport.w, h: viewport.h, cx: viewport.w / 2, cy: viewport.bounds.y + viewport.bounds.h / 2, r: viewport.bounds.w / 2 }
    : globeFrame
  const mapBounds = viewport.bounds
  // 放大后的世界超出画布时才允许纬向平移，直到可见边缘抵达极点
  const flatLatLimitAt = (percent: number) => Math.max(0, 90 * (1 - viewport.h / (mapBounds.h * percent / 100)))
  const flatLatLimit = flatLatLimitAt(mapZoom)
  const flatLat = Math.max(-flatLatLimit, Math.min(flatLatLimit, flatView.lat))
  const flat = flatCamera(flatView.lon, flatLat, mapZoom, mapBounds, viewport)
  const flatPoints = mode === "2d" ? flatNodes(points, flat) : []
  const flatPins = flatPoints.filter((p) => p.visible)
  const reduced = useReducedMotion()
  const pageVisible = useSyncExternalStore(subscribeVisibility, () => !document.hidden)
  // 标签左右侧的记忆：跨帧保留，圆心附近 ±18 的机器才不会左右闪布局函数就地写它
  const sides = useRef(new Map<string, "L" | "R">())
  const host = useRef<HTMLDivElement>(null)
  const controls = useRef<HTMLDivElement>(null)
  const zoomingTimer = useRef<number | null>(null)
  const hintTimer = useRef<number | null>(null)
  // 多指跟踪：双指按下即进入缩放，抬起一指回到单指拖动
  const pointers = useRef(new Map<number, { x: number; y: number }>())
  const pinch = useRef<{ distance: number } | null>(null)
  const zoomAtRef = useRef<(value: number, client?: { x: number; y: number }) => void>(() => {})
  const wheelZoom = useRef<(factor: number, client: { x: number; y: number }) => void>(() => {})
  const flashHintRef = useRef<() => void>(() => {})
  const choiceHost = useRef<HTMLDivElement>(null)
  const dialogDrag = useRef<{ id: number; x: number; y: number; startX: number; startY: number } | null>(null)
  // 触摸抬手后浏览器还会补一次 click，可能落到刚弹出的列表上
  const choiceOpenedAt = useRef(0)
  const returnFocus = useRef<SVGCircleElement | null>(null)
  const drag = useRef<{
    id: number; x: number; y: number; lon: number; lat: number; moved: boolean
    /** 按下时的指针类型：触摸抖动比鼠标大，点击阈值要分开 */
    type: string
    /** pointerdown 那一刻压在谁身上（见 endDrag 的注释：click 的 target 不能再信） */
    pressed: string | null
    target: SVGCircleElement | null
  } | null>(null)

  // 名字、状态与成员始终取当前数据，避免选择列表保存旧节点快照
  const hasPin = (key: string) => mode === "2d" ? flatPins.some((p) => p.key === key) : pointByKey.has(key)
  const hovering = hoveredKey !== null && hasPin(hoveredKey)
  const focusing = focusedKey !== null && hasPin(focusedKey)
  const choicePoint = choiceKey ? pointByKey.get(choiceKey) : undefined
  const choiceMembers = choicePoint?.nodeIds.flatMap((id) => {
    const node = nodeById.get(id)
    return node ? [node] : []
  }) ?? []
  const choosing = choiceMembers.length > 1
  // 成员删除或筛选改变时取消失效交互，之后同一地区重新出现也不会自动重开窗口
  if (hoveredKey && !hovering) setHoveredKey(null)
  if (focusedKey && !focusing) setFocusedKey(null)
  if (choiceKey && !choosing) setChoiceKey(null)

  useEffect(() => {
    const el = host.current
    if (!el || typeof ResizeObserver !== "function") return
    const ro = new ResizeObserver(() => {
      const r = el.getBoundingClientRect()
      setBox((prev) => prev?.w === r.width && prev.h === r.height ? prev : { w: r.width, h: r.height })
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // 滚出视口就别再转了：列表很长时它一直在屏幕外空转，白烧 CPU
  useEffect(() => {
    const el = host.current
    if (!el || !pageVisible || typeof IntersectionObserver !== "function") return
    // 展开时可能同时收到折叠和展开两次通知 以当前画布位置为准，避免停在旧的不可见状态
    const margin = 120
    const sync = () => {
      const rect = el.getBoundingClientRect()
      setInView(rect.width > 0 && rect.height > 0
        && rect.bottom >= -margin && rect.top <= window.innerHeight + margin
        && rect.right >= -margin && rect.left <= window.innerWidth + margin)
    }
    const io = new IntersectionObserver(sync, { rootMargin: `${margin}px` })
    sync()
    io.observe(el)
    return () => io.disconnect()
  }, [pageVisible, rotating])

  const located = pinned && region !== null
  const rotationOn = rotating && !located
  const spinning = mode === "3d" && rotating && inView && pageVisible && !dragging && !zooming && !located && !reduced && !hovering && !focusing && !choosing
  const flowPlaying = inView && pageVisible && !reduced && !dragging && !choosing

  useEffect(() => {
    if (!spinning) return
    let raf = 0
    let last = performance.now()
    const tick = (now: number) => {
      raf = requestAnimationFrame(tick)
      // 按档位的节奏重画，不是每帧：地球一转就要把整块岸线重算一遍
      if (now - last < profile.idleMs) return
      // 极慢帧最多推进 1 秒，避免主线程长时间阻塞后突然跳过一大截
      const dt = Math.min(1000, now - last)
      last = now
      setView((v) => ({ ...v, lon: wrapLon(v.lon + dt * 0.0075) }))
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [spinning, profile.idleMs])

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button) return
    cancelMotion()
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
    // 第二根手指落下即进入双指缩放：先放开单指拖拽，避免缩放时地图跟着跑
    if (pointers.current.size === 2) {
      drag.current = null
      setDragging(false)
      const [first, second] = [...pointers.current.values()]
      pinch.current = { distance: Math.hypot(first.x - second.x, first.y - second.y) }
      try {
        e.currentTarget.setPointerCapture(e.pointerId)
      } catch {
        // 指针已经没了：后续 move/up 仍会派发
      }
      return
    }
    if (pointers.current.size > 2 || drag.current) return
    // ★ 命中要在这里认下来，不能等 click：下面 `setPointerCapture` 之后，浏览器把 click 的
    // target 改写成"抓着指针的那个元素"（也就是这个容器），于是 `closest('[data-node]')`
    // 永远返回空 —— 点针开机器会静默失效（实测过一次，页面什么都不报）
    const pressed = (e.target as Element).closest?.<SVGCircleElement>("[data-node]") ?? null
    // 触屏随后生成的兼容 mousedown 会在选择窗口打开后清掉焦点；仅命中信标时抑制它
    // pointerup/cancel 仍负责点击与拖拽，地图空白区域仍可正常滚动页面
    if (pressed && e.pointerType === "touch") e.preventDefault()
    drag.current = {
      id: e.pointerId, x: e.clientX, y: e.clientY, lon: mode === "3d" ? view.lon : flatView.lon, lat: mode === "3d" ? view.lat : flatLat, moved: false, type: e.pointerType,
      pressed: pressed?.dataset.pinKey ?? null, target: pressed,
    }
    setDragging(true)
    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {
      // 指针已经没了（触屏上很常见）：照常走后面的 move/up，不影响拖拽
    }
  }

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const tracked = pointers.current.get(e.pointerId)
    if (tracked) {
      tracked.x = e.clientX
      tracked.y = e.clientY
    }
    const pinchState = pinch.current
    if (pinchState && pointers.current.size >= 2) {
      const [first, second] = [...pointers.current.values()]
      const distance = Math.hypot(first.x - second.x, first.y - second.y)
      if (distance > 0 && pinchState.distance > 0) {
        e.preventDefault()
        const ratio = distance / pinchState.distance
        // 双指间距变化按比例走，锚点是两指中点
        if (ratio !== 1) {
          overviewZoom.current = null
          holdRotation()
          zoomAtRef.current(zoomRef.current * ratio, { x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 })
        }
        pinchState.distance = distance
      }
      return
    }
    const d = drag.current
    if (!d || e.pointerId !== d.id) return
    const dx = e.clientX - d.x
    const dy = e.clientY - d.y
    // 鼠标 3px、触摸 10px：手指点一下的抖动比鼠标大得多，阈值太小会被判成拖拽
    const tapLimit = d.type === "touch" ? 10 : 3
    if (!d.moved && Math.abs(dx) < tapLimit && Math.abs(dy) < tapLimit) return
    d.moved = true
    setHoveredKey(null)
    setFocusedKey(null)
    if (document.activeElement instanceof SVGElement) document.activeElement.blur()
    e.preventDefault()
    // 系数与上游同（0.48 度/像素横向、0.36 纵向）；纬度夹在 ±78
    if (mode === "3d") setView({ lon: wrapLon(d.lon - dx * 0.48), lat: clampLat(d.lat + dy * 0.36) })
    else {
      const transform = e.currentTarget.querySelector("svg")?.getScreenCTM()
      const scaleX = transform?.a && Number.isFinite(transform.a) ? transform.a : 1
      const scaleY = transform?.d && Number.isFinite(transform.d) ? transform.d : 1
      const pixelsPerLongitude = scaleX * mapBounds.w / 360 * zoom / 100
      const pixelsPerLatitude = scaleY * mapBounds.h / 180 * zoom / 100
      setFlatView({ lon: wrapLon(d.lon - dx / pixelsPerLongitude), lat: Math.max(-flatLatLimit, Math.min(flatLatLimit, d.lat + dy / pixelsPerLatitude)) })
    }
  }

  /** 指针离场：双指少一根时退回单指拖拽，并就地重建基点，免得下一次 move 跳一截 */
  const releasePointer = (e: React.PointerEvent<HTMLDivElement>) => {
    pointers.current.delete(e.pointerId)
    const pinchState = pinch.current
    if (!pinchState) return
    if (pointers.current.size >= 2) {
      const [first, second] = [...pointers.current.values()]
      pinchState.distance = Math.hypot(first.x - second.x, first.y - second.y)
      return
    }
    pinch.current = null
    const remaining = [...pointers.current.entries()][0]
    if (!remaining || drag.current) return
    const [id, at] = remaining
    drag.current = {
      id, x: at.x, y: at.y, lon: mode === "3d" ? view.lon : flatView.lon, lat: mode === "3d" ? view.lat : flatLat,
      moved: true, type: "touch", pressed: null, target: null,
    }
    setDragging(true)
  }

  /**
   * 收尾 `open` 为假是手势被浏览器接管（手机上竖着划滚页面走的是 pointercancel）；
   * 触摸只要位移没超过点击阈值，仍按轻点处理，否则竖向抖一下就会点不动
   */
  const endDrag = (e: React.PointerEvent<HTMLDivElement>, open: boolean) => {
    const d = drag.current
    if (!d || e.pointerId !== d.id) return
    drag.current = null
    setDragging(false)
    try {
      e.currentTarget.releasePointerCapture(e.pointerId)
    } catch {
      // 同上：没抓着就没什么可放的
    }
    // 先释放 capture，再打开选择窗口，避免把窗口里的下一次操作当成地图拖拽
    if (d.pressed !== null && !d.moved && (open || d.type === "touch")) activatePoint(d.pressed, d.target)
  }

  /** 节点选择窗口：标题栏作拖拽手柄，位移限制在视口内 */
  const startDialogDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button || (e.target as Element).closest("button")) return
    dialogDrag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, startX: dialogOffset.x, startY: dialogOffset.y }
    setDialogDragging(true)
    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {
      // 指针已经没了：后续 move/up 仍会派发
    }
  }

  const moveDialogDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dialogDrag.current
    if (!drag || drag.id !== e.pointerId) return
    e.preventDefault()
    const rect = choiceHost.current?.getBoundingClientRect()
    const limitX = rect ? Math.max(0, (window.innerWidth - rect.width) / 2 - 12) : Number.POSITIVE_INFINITY
    const limitY = rect ? Math.max(0, (window.innerHeight - rect.height) / 2 - 12) : Number.POSITIVE_INFINITY
    setDialogOffset({
      x: Math.max(-limitX, Math.min(limitX, drag.startX + e.clientX - drag.x)),
      y: Math.max(-limitY, Math.min(limitY, drag.startY + e.clientY - drag.y)),
    })
  }

  const endDialogDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dialogDrag.current?.id !== e.pointerId) return
    dialogDrag.current = null
    setDialogDragging(false)
    try {
      e.currentTarget.releasePointerCapture(e.pointerId)
    } catch {
      // 同指针捕获：没抓着就没什么可放的
    }
  }

  const activatePoint = (key: string, target: SVGCircleElement | null) => {
    const point = pointByKey.get(key)
    if (!point) return
    const members = point.nodeIds.filter((id) => nodeById.has(id))
    if (!members.length) return
    onWarm()
    setHoveredKey(null)
    if (members.length === 1) onOpen(members[0])
    else {
      returnFocus.current = target
      // 每次打开都从居中开始，不会停在上一次拖到的位置
      setDialogOffset({ x: 0, y: 0 })
      choiceOpenedAt.current = performance.now()
      setChoiceKey(key)
    }
  }

  const hoverPoint = (key: string, open: boolean) => {
    setHoveredKey((current) => open ? key : current === key ? null : current)
  }

  // 按地区跨度算缩放：尽量让该国/该城市铺满画布，超过上限时由 800% 兜住
  const regionFitZoom = (span: { lon: number; lat: number }) => {
    const margin = 0.8
    const radius = VIEW.r * GLOBE_ZOOM.baseScale
    const sin = (span: number) => Math.sin(span * Math.PI / 360)
    const byLon = mode === "2d"
      ? margin * viewport.w * 360 / (mapBounds.w * span.lon) * 100
      : margin * frame.w / (2 * radius * sin(span.lon)) * 100
    const byLat = mode === "2d"
      ? margin * viewport.h * 180 / (mapBounds.h * span.lat) * 100
      : margin * frame.h / (2 * radius * sin(span.lat)) * 100
    return Math.min(byLon, byLat)
  }

  const pick = (key: string | null, aim?: [number, number], group: string | null = null) => {
    // 再点一次同一个地区、或点「全部」= 取消筛选并放它继续自转（上游同此）
    if (!key || (key === region && group === regionGroup)) {
      onRegion(null, null)
      setPinned(false)
      const target = overviewZoom.current ?? zoomRef.current
      overviewZoom.current = null
      if (mode === "2d") travelTo(MAP_DEFAULT_CENTER, target)
      else { setFlatView(MAP_DEFAULT_CENTER); travelTo(view, target) }
      return
    }
    onRegion(key, group)
    if (aim) {
      const center = { lon: wrapLon(aim[0]), lat: aim[1] }
      const current = cameraMotion.current?.target ?? zoomRef.current
      const row = rows.find((item) => item.region.key === key)
      const fit = row ? regionFitZoom(regionSpan(row.region, rows)) : GLOBE_ZOOM.max
      // 按地区跨度铺满画布；取消选中时恢复到选中前的倍率
      const target = Math.max(GLOBE_ZOOM.min, Math.min(GLOBE_ZOOM.max, Math.round(fit)))
      if (overviewZoom.current === null) overviewZoom.current = current
      if (mode === "3d") setFlatView(center)
      else setView({ ...center, lat: clampLat(center.lat) })
      travelToRegion(center, target)
      setPinned(true)
    }
  }

  const chooseMode = (next: MapMode) => {
    if (next === mode) return
    cancelMotion()
    overviewZoom.current = null
    zoomRef.current = next === "3d" ? globeZoom : mapZoom
    setHoveredKey(null)
    setFocusedKey(null)
    setMode(next)
    saveMapPreference(MAP_MODE_KEY, next)
  }
  const toggleRotation = () => {
    cancelMotion()
    const next = !rotationOn
    setRotating(next)
    if (next) {
      setPinned(false)
      setHoveredKey(null)
      setFocusedKey(null)
    }
    saveMapPreference(MAP_SPIN_KEY, next ? "1" : "0")
  }

  /**
   * 画布留白 ★ 这不是装饰，是**防裁**：
   *
   * SVG 根元素的视口就是它的裁切框，`preserveAspectRatio="xMidYMid meet"` 只在
   * **容器比画布宽**（桌面那种 830px 宽的格子）时才会在两侧留下空白 —— 那时标签可以
   * 溢到 viewBox 外面去，上游正是靠这块空白吸收长名字的窄屏（手机上 390 宽、画布
   * 460）是"按宽度贴合"的，两侧一个像素的空白都没有，于是比 126 个用户单位还长的名字
   * 会被直接裁掉 —— 屏幕上只看到半句话，页面什么都不会报
   *
   * 所以这里量出容器实际比例、算出每侧还剩多少余量，不够就把 viewBox 往两边撑开
   * （最多各 36，其余长名字省略）缩放后按新圆盘与标签位置重新计算
   */
  // 真量函数：一次量不出来（老浏览器）就整个退回估法，别每帧都试
  const measured = useMemo(() => {
    const probe = measureLabel("W")
    return probe === null ? undefined : (text: string) => measureLabel(text) as number
  }, [])
  const inkWidth = useMemo(() => points.length
    ? Math.max(0, ...points.map((point) => inkWidthWith(measured, `${point.code} · ${point.region.label}`)))
    : 0, [points, measured])
  // 给定一帧画布尺寸算出视图框；缩放时要预判新半径下的留白是否变化
  const globeCanvasAt = useCallback((frameValue: GlobeView) => {
    const plain = { pad: 0, room: Number.POSITIVE_INFINITY, viewBox: `0 0 ${frameValue.w} ${frameValue.h}` }
    if (!box || !points.length) return plain
    const scale = Math.min(box.w / frameValue.w, box.h / frameValue.h)
    // 一侧还剩多少余量（用户单位）：宽屏是"容器比画布宽"留下的空白，窄屏约等于 0
    // 窄屏只按标签宽度预留两侧空间，避免高度与 pad 相互反馈
    const room = narrow ? 0 : (box.w / scale - frameValue.w) / 2
    // 撑开最多 36：再长宁可截字（见 labelMax），也不能让地球被挤小一圈 ——
    // 460 的画布撑到 532 已经让圆盘小 13%，再多就不是"复刻"那个地球了
    // 标签距边缘的余量会跟随圆盘半径变化；默认是上游的 123
    const labelEdge = frameValue.cx - frameValue.r - 15
    const pad = Math.max(0, Math.min(36, inkWidth + 6 - (labelEdge + room)))
    return {
      pad,
      room,
      viewBox: pad ? `${-pad.toFixed(1)} 0 ${(frameValue.w + pad * 2).toFixed(1)} ${frameValue.h}` : `0 0 ${frameValue.w} ${frameValue.h}`,
    }
  }, [box, points.length, inkWidth, narrow])
  const globeCanvas = useMemo(() => globeCanvasAt(globeFrame), [globeCanvasAt, globeFrame])
  const canvas = mode === "2d"
    ? { pad: 0, room: Number.POSITIVE_INFINITY, viewBox: `0 0 ${viewport.w} ${viewport.h}` }
    : globeCanvas
  // 两种模式共用理想画布高度，桌面端的实际高度还受视口上限约束
  const sharedHeight = Math.max(260, (box?.w ?? 0) / 2 + 24)
  // 手机画布仍按原始 VIEW 半径布局，独立于显示倍率和默认球体大小
  const mobileHeight = useMemo(() => {
    if (!narrow || !box) return 180
    const base = globeFrameFor(100 / GLOBE_ZOOM.baseScale)
    const { pad } = globeCanvasAt(base)
    const fittedHeight = box.w * base.h / (base.w + pad * 2)
    return Math.max(box.w / 2 + 8, Math.min(250 * base.h / VIEW.h, fittedHeight))
  }, [narrow, box, globeFrameFor, globeCanvasAt])
  const pixelScale = box && box.w > 0 && box.h > 0
    ? Math.max((frame.w + canvas.pad * 2) / box.w, frame.h / box.h)
    : 1
  // 核心、光晕、命中区域随实际投影缩放，最多放大到原始尺寸的 1.5 倍
  const projectionScale = mode === "3d" ? globeFrame.r / VIEW.r : mapZoom / 100
  const markerScale = pixelScale * Math.min(1.5, projectionScale)
  /**
   * 标签至画布边缘的距离加上留白，就是这一行最多能有多宽 ——
   * ★ 是 `max(room, pad)`，**不是** `room + pad`（这里踩过一次，`clipped` 那条护栏当时
   * 因为正则写错静默失效，一直没报）：
   *
   *   · 容器比画布**高**（桌面）：缩放由高度定死，撑开 viewBox 只改坐标框、不改缩放，
   *     但两侧的余量会**正好少掉 pad** —— 撑开的 pad 是从余量里拿的，两者相加等于
   *     把同一段空白算两遍 可用的就是 `123 + room`
   *   · 容器比画布**宽**（手机按宽度贴合）：`room = 0`，撑开的 pad 让整个画布（含标签）
   *     等比缩小，标签反而多出 pad 的余量 —— 可用的是 `123 + pad`
   *
   * 取 max 两种情况都对；再用 -6 留一点墨迹余量（描边是 3，见 inkWidthWith）
   */
  const labelMax = frame.cx - frame.r - 15 + Math.max(canvas.room, canvas.pad) - 6

  // ★ 每一帧在这里算一遍：岸线（几百个点）、经纬网和节点标记
  // 这些函数都是纯的（标签左右侧的记忆那个 Map 由调用方持有），没有副作用
  const cam = camera(view.lon, view.lat, frame)
  const land = mode === "3d" ? landPaths(cam, prep) : mapPaths(flat, flatPrep)
  const wires = mode === "3d" ? graticule(cam, profile, null) : []
  // ★ 这里读 ref 是有意的，也是这套排布必须的：那两个字是**跨帧记忆**——
  // 圆心附近 ±18 的机器（正在转到中缝上的那几台）如果每帧重新判左右，标签会在两摞之间
  // 来回跳 读它是幂等的：同一帧算多少次结果都一样，只是把"上一帧选的那一侧"记下来
  // eslint-disable-next-line react/refs -- 跨帧记忆，见上
  const placed = mode === "3d" ? layoutLabels(cam, points, sides.current, labelMax, frame.cx, measured)
    : flatPins
  const globeCenter = mode === "3d" && flowPoint ? globeFlowPoint(cam, flowPoint.ll) : null
  const manualFlatCenter = mode === "2d" && manualCenter ? flat.at(...manualCenter.ll) : null
  const flatFlowCenter = manualCenter && manualFlatCenter
    ? { key: manualCenter.key, px: manualFlatCenter.x, py: manualFlatCenter.y, visible: manualFlatCenter.visible }
    : flowPoint && flatPoints.find((point) => point.key === flowPoint.key)
  const flowCenter = globeCenter
    ? { px: globeCenter.x, py: globeCenter.y }
    : flatFlowCenter?.visible ? flatFlowCenter : null
  const flowCenterBack = globeCenter !== null && globeCenter.k <= 0.02
  const flowPaths = mode === "3d" ? globeFlowPaths(globeFlows, cam)
    : flatFlowCenter ? mapFlowPaths(flatPoints, flatFlowCenter, centerOnline, markerScale) : []
  // 不同城市的信标仍保留真实位置；重叠点击区按最近中心分开，不再被上层的针盖住
  const hitAreas = mapHitAreas(placed, 9 * markerScale)
  const aim = region ? rows.find((row) => row.region.key === region)?.aim : undefined
  const projectedAim = aim ? (mode === "3d" ? cam.at(aim[0], aim[1]) : flat.at(aim[0], aim[1])) : null
  const marker = projectedAim && (!("visible" in projectedAim) || projectedAim.visible) ? projectedAim : null
  const flatHome = aim ? { lon: wrapLon(aim[0]), lat: 0 } : MAP_DEFAULT_CENTER
  const zoomResetDisabled = Math.abs(zoom - defaultZoom) < 0.05 && (mode === "3d" || (flatView.lon === flatHome.lon && flatLat === flatHome.lat))

  /**
   * 带锚点的缩放：给了 `client` 时，鼠标或两指中点下方的地物尽量保持原位
   * 3D 把锚点换算成一转相机，2D 直接反解相机中心；锚点落在圆盘外或缩放后出盘，退回居中缩放
   */
  const applyZoom = (rawZoom: number, client?: { x: number; y: number }) => {
    // 保留两位小数：触控板单次滚动的增量很小，取整会被吃掉
    const next = Math.max(GLOBE_ZOOM.min, Math.min(GLOBE_ZOOM.max, Math.round(rawZoom * 100) / 100))
    const current = zoomRef.current
    if (next === current) return
    const rect = host.current?.getBoundingClientRect()
    if (client && rect && rect.width > 0 && rect.height > 0) {
      if (mode === "2d") {
        const at = screenToUser(client.x, client.y, rect, paintTransform(rect, 0, viewport.w, viewport.h))
        const scale0 = current / 100
        const scale1 = next / 100
        const midX = mapBounds.x + mapBounds.w / 2
        const midY = mapBounds.y + mapBounds.h / 2
        // 锚点当前的经纬度，以及缩放后把它摆回屏幕原处所需的相机中心
        const anchorLon = flatView.lon + (at.x - midX) * 360 / (mapBounds.w * scale0)
        const anchorLat = flatLat - (at.y - midY) * 180 / (mapBounds.h * scale0)
        const lon = anchorLon - (at.x - midX) * 360 / (mapBounds.w * scale1)
        const lat = anchorLat + (at.y - midY) * 180 / (mapBounds.h * scale1)
        const limit = flatLatLimitAt(next)
        setFlatView({ lon: wrapLon(lon), lat: Math.max(-limit, Math.min(limit, lat)) })
      } else {
        const from = screenToUser(client.x, client.y, rect, paintTransform(rect, canvas.pad, frame.w, frame.h))
        const nextFrame = globeFrameFor(next)
        const nextCanvas = globeCanvasAt(nextFrame)
        const to = screenToUser(client.x, client.y, rect, paintTransform(rect, nextCanvas.pad, nextFrame.w, nextFrame.h))
        // 反解出仍把锚点留在屏幕原处的相机；纬度超出拖拽范围就放弃锚定，退回居中缩放
        const nextView = anchorCamera(cam.lonLat({ ...from, k: 1 }), view, nextFrame, to)
        if (nextView && Math.abs(nextView.lat) <= 78) setView({ lon: nextView.lon, lat: nextView.lat })
      }
    }
    zoomRef.current = next
    setZoom(next)
  }

  const holdRotation = () => {
    // 缩放会改写相机，先停一会儿自转，手松开再恢复
    setZooming(true)
    if (zoomingTimer.current !== null) window.clearTimeout(zoomingTimer.current)
    zoomingTimer.current = window.setTimeout(() => {
      zoomingTimer.current = null
      setZooming(false)
    }, 700)
  }

  // 经纬度、投影、节点和流线共用每一帧相机参数；滚轮连发从当前画面续接到累计倍率
  const tweenCamera = (target: number, duration: number, draw: (progress: number) => void) => {
    cancelMotion()
    holdRotation()
    if (reduced) { draw(1); return }
    const started = performance.now()
    const motion = { frame: 0, target }
    cameraMotion.current = motion
    const tick = (now: number) => {
      const t = REDUCE.matches ? 1 : Math.max(0, Math.min(1, (now - started) / duration))
      draw(t)
      if (t < 1) motion.frame = requestAnimationFrame(tick)
      else cameraMotion.current = null
    }
    motion.frame = requestAnimationFrame(tick)
  }
  const smoothZoom = (value: number, client?: ZoomAnchor) => {
    overviewZoom.current = null
    const target = Math.max(GLOBE_ZOOM.min, Math.min(GLOBE_ZOOM.max, value))
    holdRotation()
    const current = cameraMotion.current
    if (current?.zoom && !reduced) {
      current.target = target
      current.zoom.anchor = client
      return
    }
    cancelMotion()
    if (reduced || zoomRef.current === target) { applyZoom(target, client); return }
    const motion = { frame: 0, target, zoom: { anchor: client } }
    cameraMotion.current = motion
    let last = performance.now()
    const tick = (now: number) => {
      // 连续滚轮只改目的倍率，不重启帧循环 按经过时间追近，60/120Hz 的速度一致
      const remaining = Math.log(zoomRef.current / motion.target)
      const done = Math.abs(remaining) < 0.001 || REDUCE.matches
      const decay = Math.exp(-Math.max(0, now - last) / 44)
      zoomAtRef.current(done ? motion.target : motion.target * Math.exp(remaining * decay), motion.zoom.anchor)
      last = now
      if (done) cameraMotion.current = null
      else motion.frame = requestAnimationFrame(tick)
    }
    motion.frame = requestAnimationFrame(tick)
  }
  const travelTo = (center: { lon: number; lat: number }, target: number) => {
    const from = mode === "3d" ? view : { lon: flatView.lon, lat: flatLat }
    const fromZoom = zoomRef.current
    const delta = wrapLon(center.lon - from.lon)
    const limit = flatLatLimitAt(target)
    const latitude = mode === "3d" ? clampLat(center.lat) : Math.max(-limit, Math.min(limit, center.lat))
    tweenCamera(target, 280 + Math.min(260, Math.hypot(delta, latitude - from.lat) * 2), (t) => {
      const progress = t * t * (3 - 2 * t)
      applyZoom(fromZoom * (target / fromZoom) ** progress)
      const position = { lon: wrapLon(from.lon + delta * progress), lat: from.lat + (latitude - from.lat) * progress }
      if (mode === "3d") setView(position)
      else setFlatView(position)
    })
  }
  const travelToRegion = (center: { lon: number; lat: number }, target: number) => {
    const from = mode === "3d" ? view : { lon: flatView.lon, lat: flatLat }
    const fromZoom = zoomRef.current
    const delta = wrapLon(center.lon - from.lon)
    const limit = flatLatLimitAt(target)
    const latitude = mode === "3d" ? clampLat(center.lat) : Math.max(-limit, Math.min(limit, center.lat))
    const middle = Math.max(GLOBE_ZOOM.min, Math.min(GLOBE_ZOOM.max, regionFitZoom({
      lon: Math.max(2, Math.abs(delta) * 1.15),
      lat: Math.max(1.5, Math.abs(latitude - from.lat) * 1.15),
    })))
    if (fromZoom <= middle * 1.15 || target <= middle * 1.15) { travelTo(center, target); return }
    const duration = 480 + Math.min(260, Math.hypot(delta, latitude - from.lat) * 1.4)
    tweenCamera(target, duration, (t) => {
      const ease = (value: number) => value * value * (3 - 2 * value)
      const zoom = t < 0.5
        ? fromZoom * (middle / fromZoom) ** ease(t * 2)
        : middle * (target / middle) ** ease((t - 0.5) * 2)
      applyZoom(zoom)
      const position = { lon: wrapLon(from.lon + delta * ease(t)), lat: from.lat + (latitude - from.lat) * ease(t) }
      if (mode === "3d") setView(position)
      else setFlatView(position)
    })
  }

  const flashHint = () => {
    setZoomHint(true)
    if (hintTimer.current !== null) window.clearTimeout(hintTimer.current)
    hintTimer.current = window.setTimeout(() => {
      hintTimer.current = null
      setZoomHint(false)
    }, 1400)
  }

  useLayoutEffect(() => {
    zoomAtRef.current = applyZoom
    wheelZoom.current = (factor, client) => smoothZoom((cameraMotion.current?.target ?? zoomRef.current) * factor, client)
    flashHintRef.current = flashHint
  })

  // 只接管 Ctrl/Cmd + 滚轮：普通滚轮照常滚页面，这里只闪一下操作提示
  useEffect(() => {
    const el = host.current
    if (!el) return
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault()
        event.stopPropagation()
        const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 400 : 1
        const delta = event.deltaY * unit
        if (!delta) return
        wheelZoom.current(Math.exp(-delta * 0.0015), { x: event.clientX, y: event.clientY })
        return
      }
      if (event.deltaX || event.deltaY) flashHintRef.current()
    }
    el.addEventListener("wheel", onWheel, { passive: false })
    return () => el.removeEventListener("wheel", onWheel)
  }, [])

  // 双指一落下就锁住浏览器手势（pan-y 会把两指动作判成滚动并取消指针）；单指竖向滚动不受影响
  useEffect(() => {
    const el = host.current
    if (!el) return
    const block = (event: TouchEvent) => {
      if (event.touches.length >= 2) event.preventDefault()
    }
    el.addEventListener("touchstart", block, { passive: false })
    el.addEventListener("touchmove", block, { passive: false })
    return () => {
      el.removeEventListener("touchstart", block)
      el.removeEventListener("touchmove", block)
    }
  }, [])

  useEffect(() => () => {
    cancelMotion()
    if (zoomingTimer.current !== null) window.clearTimeout(zoomingTimer.current)
    if (hintTimer.current !== null) window.clearTimeout(hintTimer.current)
  }, [])

  return (
    <Tooltip.Provider delayDuration={0}>
    <section className="globe-panel corner-squircle" aria-label="节点地图" data-map-mode={mode} data-map-spin={rotating ? "true" : "false"} data-map-spinning={spinning ? "true" : "false"} data-marker-pulse={inView && pageVisible && !reduced ? "true" : "false"} data-map-flow-playing={flowPoint ? flowPlaying : undefined} data-map-flow-origin={flowPoint ? flowTarget?.kind : undefined} data-map-flow-longitude={flowPoint?.ll[0]} data-map-flow-latitude={flowPoint?.ll[1]}>
      <div className="globe-main" style={{ "--globe-shared-height": `${sharedHeight}px`, "--globe-mobile-height": `${mobileHeight}px` } as CSSProperties}>
        <div
          ref={host}
          className="globe-atlas"
          data-drag={dragging ? "true" : "false"}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={(e) => { releasePointer(e); endDrag(e, true) }}
          onPointerCancel={(e) => { releasePointer(e); endDrag(e, false) }}
          onLostPointerCapture={(e) => { releasePointer(e); endDrag(e, false) }}
        >
          {/* 装饰层单独隐藏，信标提供有名称的键盘入口与多节点选择 */}
          <svg data-map-canvas data-camera-longitude={mode === "2d" ? flat.lon : view.lon} data-camera-latitude={mode === "2d" ? flatLat : view.lat} data-camera-cx={frame.cx} data-camera-cy={frame.cy} data-camera-r={frame.r} viewBox={canvas.viewBox} preserveAspectRatio="xMidYMid meet" role="group" aria-label="地图节点" focusable="false">
            <defs>
              {/* 中央保留与 2D 相同的底色，只在球缘叠加柔和暗影 */}
              <radialGradient id={shadeId} cx="38%" cy="36%" r="68%">
                <stop offset="0%" stopColor="var(--globe-rim)" stopOpacity="0" />
                <stop offset="70%" stopColor="var(--globe-rim)" stopOpacity="0" />
                <stop offset="100%" stopColor="var(--globe-rim)" stopOpacity="1" />
              </radialGradient>
              <rect data-map-bounds x={flat.overlayBounds.x} y={flat.overlayBounds.y} width={flat.overlayBounds.w} height={flat.overlayBounds.h} />
              {(["online", "offline"] as const).map((state) => (
                <radialGradient key={state} id={`${beaconGlowId}-${state}`}>
                  <stop offset="0%" stopColor={`var(--globe-pin-${state})`} stopOpacity="0.55" />
                  <stop offset="38%" stopColor={`var(--globe-pin-${state})`} stopOpacity="0.38" />
                  <stop offset="66%" stopColor={`var(--globe-pin-${state})`} stopOpacity="0.14" />
                  <stop offset="100%" stopColor={`var(--globe-pin-${state})`} stopOpacity="0" />
                </radialGradient>
              ))}
            </defs>
            <g aria-hidden="true">
            {mode === "3d" && <>
              <circle className="globe-ocean" cx={frame.cx} cy={frame.cy} r={frame.r} />
            </>}
            {land.fill && <path className="globe-land" d={land.fill} />}
            {land.stroke && <path className="globe-coast" d={land.stroke} />}
            {wires.map((wire, i) => (
              <path
                key={i}
                className="globe-wire"
                d={wire.d}
                strokeWidth={wire.width}
              />
            ))}
            {mode === "3d" && <circle className="globe-disk" style={{ fill: `url(#${shadeId})` }} cx={frame.cx} cy={frame.cy} r={frame.r} />}
            </g>
            {flowPaths.length > 0 && (
              <g aria-hidden="true">
                {flowPaths.map((path, index) => (
                  <g key={path.key} className="globe-flow-route" data-map-flow-route={path.key} data-active={path.active}>
                    {path.front !== undefined && <defs>
                      <mask id={`${flowMaskId}-${index}`} maskUnits="userSpaceOnUse" x={0} y={0} width={frame.w} height={frame.h}>
                        <path d={path.front} fill="none" stroke="white" strokeWidth={6 * pixelScale} strokeLinecap="round" strokeLinejoin="round" />
                      </mask>
                    </defs>}
                    {path.back && <path className="globe-flow-track globe-flow-back" d={path.back} />}
                    <path className="globe-flow-track" d={path.front ?? path.d} />
                    {path.active && <>
                      {path.back && <path className="globe-flow-pulse globe-flow-pulse-back" d={path.d} pathLength={100} style={{ animationDelay: `${path.delay}s` }} />}
                      <path className="globe-flow-pulse" d={path.d} pathLength={100} mask={path.front !== undefined ? `url(#${flowMaskId}-${index})` : undefined} style={{ animationDelay: `${path.delay}s` }} />
                    </>}
                  </g>
                ))}
              </g>
            )}
            {/* 2D 标记按圆心选择唯一位置；圆环、光晕和点击区可跨过内部接缝 */}
            <g>
              {flowCenter && (
                <circle className="globe-flow-center" data-map-flow-center data-back={flowCenterBack} cx={flowCenter.px} cy={flowCenter.py} r={8.7 * markerScale} aria-hidden="true" />
              )}
              {marker && (
                <g className="globe-selected" aria-hidden="true">
                  <circle className="globe-selected-ring" cx={marker.x} cy={marker.y} r={7} />
                  <circle className="globe-selected-core" cx={marker.x} cy={marker.y} r={2.4} />
                </g>
              )}
              {placed.map((p, index) => (
                <Pin
                  key={p.key}
                  p={p}
                  hitArea={hitAreas[index]}
                  members={p.nodeIds.flatMap((id) => { const node = nodeById.get(id); return node ? [node] : [] })}
                  markerScale={markerScale}
                  glowId={beaconGlowId}
                  active={hoveredKey === p.key || focusedKey === p.key}
                  tabIndex={focusedKey === p.key || !focusedKey && index === 0 ? 0 : -1}
                  tooltipOpen={hoveredKey === p.key && !dragging && !choosing}
                  choiceId={choiceId}
                  choosing={choiceKey === p.key && choosing}
                  onHover={hoverPoint}
                  onFocus={setFocusedKey}
                  onActivate={activatePoint}
                  onWarm={onWarm}
                />
              ))}
            </g>
          </svg>
          <div className="globe-zoom-hint" data-visible={zoomHint ? "true" : "false"} aria-hidden="true">按住 Ctrl 滚动滚轮缩放</div>
        </div>
        <div ref={controls} className="globe-toolbar">
          <div className="globe-map-controls" role="group" aria-label="地图显示方式">
            <Button variant="ghost" size="sm" className="globe-mode-button" data-map-control="mode-3d" aria-label="3D 地球" title="3D 地球" aria-pressed={mode === "3d"} onClick={() => chooseMode("3d")}>3D<span className="globe-mode-label">地球</span></Button>
            <Button variant="ghost" size="sm" className="globe-mode-button" data-map-control="mode-2d" aria-label="2D 地图" title="2D 地图" aria-pressed={mode === "2d"} onClick={() => chooseMode("2d")}>2D<span className="globe-mode-label">地图</span></Button>
            <Button variant="ghost" size="sm" className="globe-spin-button" data-map-control="spin" disabled={mode === "2d" || reduced} aria-label={mode === "2d" ? "静态地图" : rotationOn ? "暂停旋转" : "开始旋转"} aria-pressed={mode === "3d" && rotationOn} title={mode === "2d" ? "2D 地图保持静止" : reduced ? "系统已开启减弱动态效果" : rotationOn ? "暂停地球自动旋转" : "开始地球自动旋转"} onClick={toggleRotation}>
              {mode === "2d" || rotationOn ? <Pause /> : <Play />}<span className="globe-spin-label">{mode === "2d" ? "静态地图" : rotationOn ? "暂停旋转" : "开始旋转"}</span>
            </Button>
          </div>
          <div className="globe-controls" role="group" aria-label="地图缩放">
            <Button variant="ghost" size="icon-sm" className="globe-zoom-button" aria-label="缩小地球" title="缩小地球" disabled={zoom <= GLOBE_ZOOM.min} onClick={() => smoothZoom(Math.round((cameraMotion.current?.target ?? zoomRef.current) / 1.25))}>
              <Minus />
            </Button>
            <Button variant="ghost" size="icon-sm" className="globe-zoom-button" aria-label="放大地球" title="放大地球" disabled={zoom >= GLOBE_ZOOM.max} onClick={() => smoothZoom(Math.round((cameraMotion.current?.target ?? zoomRef.current) * 1.25))}>
              <Plus />
            </Button>
            <output className="tnum" aria-label={`当前缩放 ${Math.round(zoom)}%`}>{Math.round(zoom)}%</output>
            <Button variant="ghost" size="sm" className="globe-zoom-reset" aria-label="重置地球缩放" title="恢复默认缩放比例" disabled={zoomResetDisabled} onClick={() => {
              overviewZoom.current = null
              if (mode === "2d") travelTo(flatHome, defaultZoom)
              else smoothZoom(defaultZoom)
            }}>重置</Button>
          </div>
        </div>
      </div>

      <Dialog.Root open={choosing} modal={false} onOpenChange={(open) => { if (!open) setChoiceKey(null) }}>
        <Dialog.Portal>
          <Dialog.Content
            ref={choiceHost}
            id={choiceId}
            className="globe-node-dialog corner-squircle"
            data-map-node-dialog
            data-dragging={dialogDragging ? "true" : "false"}
            style={{ "--dialog-x": `${dialogOffset.x}px`, "--dialog-y": `${dialogOffset.y}px` } as CSSProperties}
            onInteractOutside={(event) => event.preventDefault()}
            onPointerDownOutside={(event) => event.preventDefault()}
            onOpenAutoFocus={(event) => {
              event.preventDefault()
              choiceHost.current?.querySelector<HTMLButtonElement>("[data-map-node-option]")?.focus()
            }}
            onCloseAutoFocus={(event) => {
              event.preventDefault()
              if (!host.current?.isConnected) return
              if (returnFocus.current?.isConnected) returnFocus.current.focus({ preventScroll: true })
              else controls.current?.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true })
            }}
          >
            <div className="globe-node-heading" onPointerDown={startDialogDrag} onPointerMove={moveDialogDrag} onPointerUp={endDialogDrag} onPointerCancel={endDialogDrag}>
              <div>
                <Dialog.Title>选择节点</Dialog.Title>
                <Dialog.Description>{choicePoint?.region.label} · {choiceMembers.length} 台节点，选择要查看的详情</Dialog.Description>
              </div>
              <Dialog.Close asChild><Button variant="ghost" size="icon-sm" aria-label="关闭节点选择" data-map-node-close><X /></Button></Dialog.Close>
            </div>
            <ul className="globe-node-options">
              {choiceMembers.map((node) => (
                <li key={node.id}>
                  <button type="button" data-map-node-option={node.id} data-online={node.online ? "1" : "0"} onPointerEnter={onWarm} onFocus={onWarm} onClick={() => {
                    // 刚弹出时的合成 click 不算选择，挡掉触摸抬起误触列表
                    if (performance.now() - choiceOpenedAt.current < 350) return
                    if (!nodeById.has(node.id) || !choicePoint?.nodeIds.includes(node.id)) return
                    setChoiceKey(null)
                    onWarm()
                    onOpen(node.id)
                  }}>
                    <span className="globe-node-name" data-map-node-name>{node.name}</span>
                    <span className="globe-node-status">{node.online ? "在线" : "离线"}</span>
                    <ChevronRight aria-hidden="true" size={16} />
                  </button>
                </li>
              ))}
            </ul>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <aside className="globe-side">
        <div ref={regionHost} className="globe-side-inner" style={{ "--globe-region-list-height": `${regionListHeight}px` } as CSSProperties}>
          <div id={regionListId} className="globe-regions" data-region-page={regionPage + 1} data-region-pages={regionPages} data-region-total={rows.length}>
            <h2 className="globe-side-title">
              <span>地区分布</span>
              {located && <span className="globe-side-status">已定位</span>}
              <span className="globe-side-count">{rows.length}</span>
            </h2>
            <button
              type="button"
              className="globe-reg globe-reg-all"
              aria-pressed={!region}
              onClick={() => pick(null)}
              title={unplaced > 0 ? `共 ${nodes.length} 台，其中 ${unplaced} 台认不出国家（不上地球与地区列表）` : `共 ${nodes.length} 台`}
            >
              <span>全部节点</span>
              <b>{nodes.length}</b>
            </button>
            <div className="globe-region-groups">
              {pageGroups.map(({ group, rows }) => (
                <section className="globe-region-group" key={group} aria-label={group || "未分组"}>
                  <h3 className="globe-region-group-title" title={group || "未分组"}>{group || "未分组"}</h3>
                  <div className="globe-region-grid">
                    {rows.map((row) => (
                      <button
                        key={row.region.key}
                        type="button"
                        className="globe-reg"
                        data-region-code={row.region.code}
                        data-region-key={row.region.key}
                        data-region-group={group}
                        aria-pressed={region === row.region.key && (regionGroup === null || regionGroup === group)}
                        onClick={() => pick(row.region.key, row.aim, group)}
                        title={`${group || "未分组"} · ${row.region.label} · ${row.region.code} · ${row.count} 台${row.offline > 0 ? ` · ${row.offline} 台离线` : ""}`}
                      >
                        <span>
                          <RegionFlag code={row.region.code} />
                          {row.region.label}
                        </span>
                        <b>
                          {row.count}
                          {row.offline > 0 && <i className="globe-reg-dot" aria-hidden="true" />}
                        </b>
                      </button>
                    ))}
                  </div>
                </section>
              ))}
              {rows.length === 0 && <p className="text-xs text-muted-foreground">暂无可定位的地区</p>}
            </div>
          </div>
          {regionPages > 1 && <nav className="globe-region-pager" aria-label="地区分页">
            <Button type="button" variant="ghost" size="icon-sm" aria-label="上一页地区" aria-controls={regionListId} disabled={regionPage === 0} onClick={() => setRegionPagination({ key: regionPageKey, page: regionPage - 1 })}>
              <ChevronLeft aria-hidden="true" />
            </Button>
            <span className="tnum" aria-live="polite" aria-atomic="true">{regionPage + 1} / {regionPages} 页</span>
            <Button type="button" variant="ghost" size="icon-sm" aria-label="下一页地区" aria-controls={regionListId} disabled={regionPage === regionPages - 1} onClick={() => setRegionPagination({ key: regionPageKey, page: regionPage + 1 })}>
              <ChevronRight aria-hidden="true" />
            </Button>
          </nav>}
        </div>
      </aside>
    </section>
    </Tooltip.Provider>
  )
}

/**
 * 柔光信标的原始尺寸：核心 6.4px、外圈 11.52px（含描边）、光晕 15.04px，随投影缩放
 * 在线绿芯绿圈，离线红芯红圈带短横，部分离线绿芯红圈；核心常亮且不描黑边
 * 3D 每个地点带引线及标签，2D 每个地点只有一个标记和命中区域
 */
function Pin({ p, hitArea, members, markerScale, glowId, active, tabIndex, tooltipOpen, choiceId, choosing, onHover, onFocus, onActivate, onWarm }: {
  p: Placed | FlatNode
  hitArea: string
  members: Node[]
  markerScale: number
  glowId: string
  active: boolean
  tabIndex: number
  tooltipOpen: boolean
  choiceId: string
  choosing: boolean
  onHover: (key: string, open: boolean) => void
  onFocus: (key: string | null) => void
  onActivate: (key: string, target: SVGCircleElement | null) => void
  onWarm: () => void
}) {
  const hitClipId = useId()
  const cx = p.px
  const cy = p.py
  const labels = "labels" in p ? p.labels : []
  const state = p.offlineCount === 0 ? "online" : p.offlineCount === p.count ? "offline" : "mixed"
  const title = p.count > 1
    ? `${p.name}：在线 ${p.count - p.offlineCount} 台，离线 ${p.offlineCount} 台`
    : `${p.name} · ${state === "online" ? "在线" : "离线"}`
  return (
    <Tooltip.Root open={tooltipOpen} onOpenChange={(open) => onHover(p.key, open)}>
    <g>
      <defs><clipPath id={hitClipId} clipPathUnits="userSpaceOnUse"><polygon points={hitArea} /></clipPath></defs>
      {labels.map((label) => <path key={label.key} className="globe-stem" aria-hidden="true" data-label-node={label.id} data-pin-key={p.key} d={`M ${cx} ${cy} L ${label.lx.toFixed(1)} ${label.ly.toFixed(1)}`} />)}
      <g className="globe-beacon" aria-hidden="true" data-marker-active={active ? "true" : "false"} data-marker-state={state} transform={`translate(${cx} ${cy}) scale(${markerScale})`}>
        <g className="globe-beacon-shape">
        <circle className="globe-pin-halo" cx={0} cy={0} r={7.52} fill={`url(#${glowId}-${state === "online" ? "online" : "offline"})`} />
        <circle className="globe-pin-ring" cx={0} cy={0} r={5.44} />
        <circle className={state === "mixed" ? "globe-pin globe-pin-core" : "globe-pin"} data-marker-state={state} data-marker-x={cx} data-marker-y={cy} cx={0} cy={0} r={3.2} />
        {state === "offline"
          ? <path className="globe-pin-detail" d="M -1.376 0 L 1.376 0" />
          : <circle className="globe-pin-highlight" cx={-0.768} cy={-0.864} r={0.384} />}
        </g>
      </g>
      {labels.map((label) => <text key={label.key} className="globe-label" aria-hidden="true" data-label-node={label.id} data-pin-key={p.key} x={label.lx + (label.end ? -3 : 3)} y={label.ly + 3} textAnchor={label.end ? "end" : "start"}>
        {label.label}
      </text>)}
      <Tooltip.Trigger asChild>
        <circle className="hit" cx={cx} cy={cy} r={9 * markerScale} clipPath={`url(#${hitClipId})`} fill="transparent" data-node={p.id} data-pin-key={p.key} data-index={p.index} data-region={p.region.key} data-online={p.online ? "1" : "0"} data-count={p.count} data-offline-count={p.offlineCount} data-marker-state={state} role="button" tabIndex={tabIndex} focusable="true" aria-label={title} aria-haspopup={p.count > 1 ? "dialog" : undefined} aria-expanded={p.count > 1 ? choosing : undefined} aria-controls={choosing ? choiceId : undefined}
          onPointerEnter={(event) => {
            // 相邻信标直接切换，避免旧 Tooltip 的缓冲区阻止新信标打开提示
            if (event.pointerType !== "touch") onHover(p.key, true)
          }}
          onFocus={(event) => {
            onFocus(p.key)
            onWarm()
            // pointercancel 后 Radix 的按下状态可能未复位，键盘焦点仍应显示成员提示
            if (event.currentTarget.matches(":focus-visible")) onHover(p.key, true)
          }} onBlur={() => onFocus(null)}
          onKeyDown={(event) => {
            if (["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp", "Home", "End"].includes(event.key)) {
              const pins = [...event.currentTarget.closest("svg")!.querySelectorAll<SVGCircleElement>("circle[data-pin-key]")]
              const current = pins.indexOf(event.currentTarget)
              const forward = event.key === "ArrowRight" || event.key === "ArrowDown"
              const next = event.key === "Home" ? 0 : event.key === "End" ? pins.length - 1 : (current + (forward ? 1 : -1) + pins.length) % pins.length
              event.preventDefault()
              pins[next]?.focus()
              return
            }
            if (event.key !== "Enter" && event.key !== " ") return
            event.preventDefault()
            if (!event.repeat) onActivate(p.key, event.currentTarget)
          }}
          onClick={(event) => {
            // 读屏的合成激活没有 pointerdown/up；真实鼠标/触摸仍由 endDrag 分流
            if (event.detail === 0) onActivate(p.key, event.currentTarget)
          }}
        />
      </Tooltip.Trigger>
    </g>
    <Tooltip.Portal>
      <Tooltip.Content className="globe-node-tooltip" data-map-tooltip={p.key} side="top" sideOffset={12} collisionPadding={12} aria-label={`${title}${members.map((node) => `${node.name}，${node.online ? "在线" : "离线"}`).join("；")}`} onPointerDown={(event) => event.stopPropagation()}>
        <div className="globe-node-tooltip-heading">{p.count > 1 ? `${p.region.label} · ${members.length} 台节点` : "节点"}</div>
        <ul>
          {members.map((node) => <li key={node.id} data-map-tooltip-member={node.id} data-online={node.online ? "1" : "0"}>
            <span className="globe-node-name" data-map-node-name>{node.name}</span>
            <span className="globe-node-status">{node.online ? "在线" : "离线"}</span>
          </li>)}
        </ul>
      </Tooltip.Content>
    </Tooltip.Portal>
    </Tooltip.Root>
  )
}

/** 地区那一行的旗子：与卡片上那面是同一套文件（`public/flags/<CC>.svg`）取不到就不占位 */
function RegionFlag({ code }: { code: string }) {
  const [missing, setMissing] = useState(false)
  if (!code || missing) return null
  return (
    <img
      className="globe-reg-flag"
      src={`/flags/${code}.svg`}
      alt=""
      width={16}
      height={12}
      loading="lazy"
      onError={() => setMissing(true)}
    />
  )
}

const NARROW = matchMedia("(max-width: 720px)")
const SIDE_BY_SIDE = matchMedia("(min-width: 900px)")
const REDUCE = matchMedia("(prefers-reduced-motion: reduce)")

function subscribe(query: MediaQueryList, notify: () => void) {
  query.addEventListener("change", notify)
  return () => query.removeEventListener("change", notify)
}

function subscribeVisibility(notify: () => void) {
  document.addEventListener("visibilitychange", notify)
  return () => document.removeEventListener("visibilitychange", notify)
}

/** 窄屏（≤720px）走 low 档与上游不同的是：上游在这个宽度上干脆不画地球 */
function useNarrow(): boolean {
  return useSyncExternalStore((notify) => subscribe(NARROW, notify), () => NARROW.matches)
}

/** 系统开了「减弱动态效果」就不自转（跟着系统设的改变，不是只在挂载时读一次） */
function useReducedMotion(): boolean {
  return useSyncExternalStore((notify) => subscribe(REDUCE, notify), () => REDUCE.matches)
}
