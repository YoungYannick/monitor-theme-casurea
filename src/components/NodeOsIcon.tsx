import { Monitor } from "lucide-react"

import type { Node } from "@/lib/api"
import { osName } from "@/lib/format"
import { osIconKeyOf, osIconPaths } from "@/lib/os-icons"

/** 单色系统图标：16px 灰阶纯展示，定位类由调用方经 className 传入 */
export function NodeOsIcon({ node, className = "" }: { node: Node; className?: string }) {
  const key = osIconKeyOf(node.os, node.kernel)
  if (key === null) return null
  const name = osName(node.os).trim() || node.os
  return (
    <span
      data-node-os=""
      role="img"
      aria-label={`操作系统：${name}`}
      title={name}
      className={`inline-flex shrink-0 items-center text-muted-foreground ${className}`}
    >
      {key === "generic" ? (
        <Monitor aria-hidden className="size-4" />
      ) : (
        <svg aria-hidden className="size-4 fill-current" viewBox="0 0 24 24"><path d={osIconPaths[key]} /></svg>
      )}
    </span>
  )
}
