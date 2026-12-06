import { geoEquirectangular, geoOrthographic, geoPath, type GeoProjection } from "d3-geo"
import { feature } from "topojson-client"
import type { MultiLineString as LineGeometry, Position } from "geojson"
import type { GeometryCollection, MultiLineString, MultiPolygon, Topology } from "topojson-specification"
// Natural Earth 公共领域数据，离线构建为 TopoJSON（land/coast/borders/countries，249 个 ISO 两字母码）
import data from "./map-geography.json" with { type: "json" }
import type { GlobeView } from "./globe.ts"
import type { FlatCamera } from "./map.ts"

type MapGeography = Topology<{
  land: MultiPolygon
  coast: MultiLineString
  borders: MultiLineString
  countries: GeometryCollection
}>

const topology = data as MapGeography
const { land, coast, borders, countries } = topology.objects
const countryShapes = new Map(feature(topology, countries).features.map(({ id, geometry }) => [String(id), geometry]))
const landShape = feature(topology, land)

function seamsRemoved(shape: LineGeometry): LineGeometry {
  const coordinates: Position[][] = []
  for (const line of shape.coordinates) {
    let start = 0
    for (let i = 1; i < line.length; i++) {
      const [lon, lat] = line[i - 1]
      const [nextLon, nextLat] = line[i]
      // 日界线与南极底边是闭合多边形的人工封口，不是岸线或国界
      const dateLine = Math.abs(lon) >= 179.999 && Math.abs(nextLon) >= 179.999
      const southPole = lat === -90 && nextLat === -90
      if (!dateLine && !southPole) continue
      if (i - start > 1) coordinates.push(line.slice(start, i))
      start = i
    }
    if (line.length - start > 1) coordinates.push(line.slice(start))
  }
  return { type: "MultiLineString", coordinates }
}

const coastShape = seamsRemoved(feature(topology, coast).geometry)
const borderShape = seamsRemoved(feature(topology, borders).geometry)

export type GeographyPaths = { land: string; coast: string; borders: string; highlights: { code: string; d: string }[] }

function drawPaths(projection: GeoProjection, activeCodes: ReadonlySet<string>): GeographyPaths {
  const path = geoPath(projection).digits(2)
  const highlights: { code: string; d: string }[] = []
  for (const code of activeCodes) {
    const shape = countryShapes.get(code)
    const d = shape && path(shape)
    if (d) highlights.push({ code, d })
  }
  return { land: path(landShape) ?? "", coast: path(coastShape) ?? "", borders: path(borderShape) ?? "", highlights }
}

export function globeGeographyPaths(lon: number, lat: number, { cx, cy, r }: GlobeView, activeCodes: ReadonlySet<string>): GeographyPaths {
  return drawPaths(geoOrthographic().translate([cx, cy]).scale(r).rotate([-lon, -lat]).clipAngle(90).precision(0.35), activeCodes)
}

export function flatGeographyPaths(cam: FlatCamera, activeCodes: ReadonlySet<string>): GeographyPaths {
  const { bounds: b, clip } = cam
  const worldWidth = b.w * cam.zoom / 100
  const scale = worldWidth / (2 * Math.PI)
  const centerX = b.x + b.w / 2
  // 与原实现一致按经度副本平铺：低倍率时一幅世界铺不满整个画布
  const first = Math.ceil((clip.x - centerX) / worldWidth - 0.5)
  const last = Math.floor((clip.x + clip.w - centerX) / worldWidth + 0.5)
  const out: GeographyPaths = { land: "", coast: "", borders: "", highlights: [] }
  const highlightParts = new Map<string, string[]>()
  for (let copy = first; copy <= last; copy++) {
    const projection = geoEquirectangular()
      .translate([centerX + copy * worldWidth, b.y + b.h / 2])
      .scale(scale)
      .rotate([-cam.lon, 0]).center([0, cam.lat])
      .clipExtent([[clip.x, clip.y], [clip.x + clip.w, clip.y + clip.h]]).precision(0)
    const part = drawPaths(projection, activeCodes)
    out.land += part.land
    out.coast += part.coast
    out.borders += part.borders
    for (const { code, d } of part.highlights) {
      const parts = highlightParts.get(code) ?? []
      parts.push(d)
      highlightParts.set(code, parts)
    }
  }
  out.highlights = [...highlightParts].map(([code, parts]) => ({ code, d: parts.join("") }))
  return out
}
