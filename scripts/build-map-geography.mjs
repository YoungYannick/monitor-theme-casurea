// 重建 src/lib/map-geography.json（Natural Earth 国界 TopoJSON）的离线构建脚本
// 用法：运行 scripts/build-map-geography.bat（自动下载固定版本数据、在临时目录安装
// 构建期工具、重建并清理；构建期工具不进入本项目依赖）
// 数据源：Natural Earth v5.1.2 的 1:10m Admin 0 Map Units（公有领域，数据层版本 5.1.1）
// 处理：国家码归一到 COUNTRY_LL → 小岛/飞地面积过滤与环向统一 → 拓扑化后按权重 0.04
// 抽稀（微型国家/飞地防塌缩）→ 派生 land/coast/borders/countries 四层 → quantize(360001)
// 日常开发不需要运行；只有更新边界数据或调整精度时才重新生成
// 特殊地区：KOS→XK、CLP→CP 按单元码；AC/TA/IC/EA/DG 按地理包围盒从 SH/ES/IO 复制多边形；
// 盒内多边形豁免面积过滤；新增码无对应单元时一次报全缺失清单
import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
import { COUNTRY_LL } from '../src/lib/world.ts'

const [input, output, toolsDir] = process.argv.slice(2)
if (!input || !output || !toolsDir) throw new Error('Usage: node tools/build_map_geography.mjs <map-units.geojson> <output.json> <tools-directory>')
const require = createRequire(resolve(toolsDir, 'package.json'))
const { geoArea } = await import(pathToFileURL(require.resolve('d3-geo')).href)
const { topology } = require('topojson-server')
const { feature, meshArcs, mergeArcs, quantize } = require('topojson-client')
const { presimplify, simplify } = require('topojson-simplify')
const supported = new Set(Object.keys(COUNTRY_LL))
const hemisphere = 2 * Math.PI
// 小岛/飞地面积过滤：除每国最大主多边形外，面积小于该值的岛屿多边形被丢弃
// 单位为平方度（已换算成球面面积），1 平方度≈12392km²：0.09≈1115km²、0.01≈124km²、0.001≈12km²
// 调小可保留更多小岛（体积与耗时略增），0=不过滤；特殊地区包围盒内的多边形不受此限制
const islandArea = 0.01 * (Math.PI / 180) ** 2
// 边界抽稀权重（Visvalingam 有效面积阈值）：低于该值的边界点被丢弃，越大越省、越小越细腻
// 想提高高倍缩放下的边界细腻度可降到 0.02/0.01，0=完全不抽稀；文件体积与每帧投影耗时随之上升
const simplifyWeight = 0.04

function area(ring) {
  const measured = geoArea({ type: 'Polygon', coordinates: [ring] })
  return Math.min(measured, 4 * Math.PI - measured)
}

// 特殊地区：有独立单元的先用单元码确定（CLP 的 ISO_A2_EH=FR，会被母国码抢先，必须提前）；
// 无独立单元的按下面的地理包围盒从母国单元复制多边形
function codeOf({ ISO_A2, ISO_A2_EH, ADM0_A3, GU_A3 }) {
  if (ADM0_A3 === 'UMI') return 'UM'
  if (ADM0_A3 === 'KOS') return 'XK'
  if (ADM0_A3 === 'CLP') return 'CP'
  return [ISO_A2, ISO_A2_EH].find((code) => supported.has(code)) ?? GU_A3
}

// 地理包围盒 [西, 南, 东, 北]，按真实单元质心校准；from 是 codeOf 之后的母国码
const SPECIAL_BOXES = [
  { code: 'AC', from: 'SH', box: [-14.8, -8.5, -13.9, -7.4] },
  { code: 'TA', from: 'SH', box: [-13.2, -38.2, -11.8, -36.5] },
  { code: 'IC', from: 'ES', box: [-18.5, 27.4, -13.3, 29.5] },
  { code: 'EA', from: 'ES', box: [-5.7, 35.0, -2.3, 36.1] },
  { code: 'DG', from: 'IO', box: [71.9, -7.7, 72.7, -6.9] },
]

function centroidOf(polygon) {
  const ring = polygon[0]
  let lon = 0, lat = 0
  for (const point of ring) { lon += point[0]; lat += point[1] }
  return [lon / ring.length, lat / ring.length]
}

function inSpecialBox(polygon, parentCode) {
  const [lon, lat] = centroidOf(polygon)
  return SPECIAL_BOXES.some(({ from, box: [west, south, east, north] }) =>
    from === parentCode && lon >= west && lon <= east && lat >= south && lat <= north)
}

function windPolygon(rings) {
  return rings.map((ring, index) => {
    const clockwise = geoArea({ type: 'Polygon', coordinates: [ring] }) < hemisphere
    return clockwise === (index === 0) ? ring : ring.slice().reverse()
  })
}

const source = JSON.parse(readFileSync(input, 'utf8'))
const features = source.features.map(({ properties, geometry }) => {
  const polygons = geometry.type === 'MultiPolygon' ? geometry.coordinates : [geometry.coordinates]
  const ranked = polygons.map((polygon) => ({ polygon, area: area(polygon[0]) }))
    .sort((a, b) => b.area - a.area)
  const id = codeOf(properties)
  return {
    type: 'Feature',
    id,
    geometry: {
      type: 'MultiPolygon',
      // 特殊地区包围盒内的多边形豁免面积过滤（休达/阿森松等本身面积就小于阈值）
      coordinates: ranked.filter((shape, i) => i === 0 || shape.area >= islandArea || inSpecialBox(shape.polygon, id))
        .map(({ polygon }) => windPolygon(polygon)),
    },
  }
})

// 从母国单元复制包围盒内的多边形，生成特殊地区 feature；母国保留完整（属地随母国高亮），
// 特殊地区同时可单独高亮
for (const { code, from, box: [west, south, east, north] } of SPECIAL_BOXES) {
  if (!supported.has(code)) continue
  const parent = features.find((f) => f.id === from)
  if (!parent) throw new Error(`Missing parent unit ${from} for ${code}`)
  const polygons = parent.geometry.coordinates.filter((polygon) => {
    const [lon, lat] = centroidOf(polygon)
    return lon >= west && lon <= east && lat >= south && lat <= north
  })
  if (!polygons.length) throw new Error(`No polygons matched for ${code} in ${from}`)
  features.push({ type: 'Feature', id: code, geometry: { type: 'MultiPolygon', coordinates: polygons } })
}

// Simplify shared boundaries once, then reuse the same edges in the base map and every fill.
const weighted = presimplify(topology({ units: { type: 'FeatureCollection', features } }))
for (const { arcs } of weighted.objects.units.geometries) {
  for (const polygon of arcs) {
    for (const ring of polygon) {
      // Microstates and enclaves can collapse to a single point or a shared chord.
      const points = ring.flatMap((arc) => weighted.arcs[arc < 0 ? ~arc : arc])
      const key = ([x, y]) => `${x},${y}`
      const kept = new Set(points.filter((point) => point[2] >= simplifyWeight).map(key))
      if (kept.size >= 3) continue
      for (const point of points.sort((a, b) => b[2] - a[2])) {
        if (kept.has(key(point))) continue
        kept.add(key(point))
        point[2] = Infinity
        if (kept.size >= 3) break
      }
    }
  }
}
const simplified = simplify(weighted, simplifyWeight)
const units = simplified.objects.units
const byCode = Map.groupBy(units.geometries, (unit) => unit.id)
const land = mergeArcs(simplified, units.geometries)
const coast = meshArcs(simplified, units, (a, b) => a === b)
// 同一主权国家的内部边界不描为国界（大陆与香港/澳门的共享边剔除；分别点亮不受影响）
const SOVEREIGN_GROUPS = [['CN', 'HK', 'MO']]
const sameSovereign = (a, b) => SOVEREIGN_GROUPS.some((group) => group.includes(a) && group.includes(b))
const borders = meshArcs(simplified, units, (a, b) => a !== b && a.id !== b.id && !sameSovereign(a.id, b.id))
const missing = [...supported].filter((code) => !byCode.has(code))
if (missing.length) throw new Error(`Missing geography for: ${missing.join(', ')}`)
const countries = [...supported].sort().map((code) => ({ ...mergeArcs(simplified, byCode.get(code)), id: code }))
const objects = { land, coast, borders, countries: { type: 'GeometryCollection', geometries: countries } }
// 坐标量化到 360000×180000 网格（约 0.001° 分辨率，远小于屏幕像素，不是视觉瓶颈）
// 网格调大更精细、文件更大；去掉这步则保留原始浮点坐标，只做格式转换不做量化
const result = quantize({ ...simplified, objects }, 360001)
for (const shape of [land, ...countries]) {
  const { geometry } = feature(result, shape)
  geometry.coordinates.forEach((polygon, i) => polygon.forEach((ring, j) => {
    const clockwise = geoArea({ type: 'Polygon', coordinates: [ring] }) < hemisphere
    if (clockwise !== (j === 0)) shape.arcs[i][j] = shape.arcs[i][j].slice().reverse().map((arc) => ~arc)
  }))
  const measured = geoArea(feature(result, shape).geometry)
  if (!(measured > 0 && measured < hemisphere)) throw new Error(`Invalid geography for ${shape.id ?? 'land'}`)
}
writeFileSync(output, JSON.stringify(result) + '\n')
