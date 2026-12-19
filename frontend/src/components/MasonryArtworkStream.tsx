import React, {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { useVirtualizer } from "@tanstack/react-virtual"
import {
  AlertCircle,
  AlertTriangle,
  Archive,
  CheckSquare,
  Columns2,
  Copy,
  Download,
  FolderKanban,
  FolderPlus,
  Grid2X2,
  Image as ImageIcon,
  ImagePlus,
  LayoutGrid,
  LayoutList,
  Loader2,
  Maximize2,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Square,
  Star,
  Trash2,
  X,
} from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import {
  gsap,
  prefersReducedMotion,
  STUDIO_EASE,
  useGSAP,
} from "@/lib/motion"
import {
  computeRecordAspectRatio,
  formatDurationSeconds,
  formatStateLabel,
  formatUnixTime,
  getOriginalImageUrl,
  getThumbUrl,
  groupRecordsByDateBucket,
  PROJECT_COLOR_MAP,
} from "@/lib/studio-utils"
import { cn } from "@/lib/utils"
import type {
  ProjectFolder,
  RecordCounts,
  SavedImage,
  TaskRecord,
} from "@/types"

export type StreamDisplayMode = "masonry" | "showcase" | "list"

/**
 * Isolated per-card 1-second timer mounted ONLY on active (pending/running) tasks.
 * Prevents the entire gallery stream from re-rendering every second.
 */
export const LiveElapsedTimer = memo(function LiveElapsedTimer({
  createTime,
  className,
}: {
  createTime?: number
  className?: string
}) {
  const [elapsedSec, setElapsedSec] = useState<number>(() => {
    const now = Math.floor(Date.now() / 1000)
    return Math.max(1, now - (createTime || now))
  })

  useEffect(() => {
    const update = () => {
      const now = Math.floor(Date.now() / 1000)
      setElapsedSec(Math.max(1, now - (createTime || now)))
    }
    update()
    const timer = window.setInterval(update, 1000)
    return () => window.clearInterval(timer)
  }, [createTime])

  return <span className={className}>{formatDurationSeconds(elapsedSec)}</span>
})

/**
 * Zero-GSAP pure CSS smooth image loader with thumbnail-to-original fallback.
 * Avoids mounting hundreds of GSAP contexts during fast virtual scrolling.
 */
const ArtworkImage = memo(function ArtworkImage({
  src,
  fallbackSrc,
  alt,
  className,
  onClick,
}: {
  src: string
  fallbackSrc?: string
  alt: string
  className?: string
  onClick?: (e: React.MouseEvent<HTMLImageElement>) => void
}) {
  const [activeSrc, setActiveSrc] = useState<string>(src)
  const [loaded, setLoaded] = useState<boolean>(false)
  const imgRef = useRef<HTMLImageElement | null>(null)

  useEffect(() => {
    setActiveSrc(src)
    const el = imgRef.current
    if (el && el.complete && el.naturalWidth > 0 && el.getAttribute("src") === src) {
      setLoaded(true)
    } else {
      setLoaded(false)
    }
  }, [src])

  return (
    <img
      ref={imgRef}
      src={activeSrc}
      alt={alt}
      loading="lazy"
      decoding="async"
      onClick={onClick}
      onLoad={() => setLoaded(true)}
      onError={() => {
        if (fallbackSrc && activeSrc !== fallbackSrc) {
          setActiveSrc(fallbackSrc)
        } else {
          setLoaded(true)
        }
      }}
      className={cn(
        "transition-opacity duration-300 ease-out",
        loaded ? "opacity-100" : "opacity-0",
        className
      )}
    />
  )
})

function parseAspectHeightOverWidth(aspectStr: string): number {
  const parts = aspectStr.split("/")
  if (parts.length === 2) {
    const w = parseFloat(parts[0])
    const h = parseFloat(parts[1])
    if (w > 0 && h > 0) return h / w
  }
  return 1
}

function estimateCardPixelHeight(
  rec: TaskRecord,
  colWidth: number,
  displayMode: StreamDisplayMode
): number {
  if (displayMode === "list") {
    return 184
  }
  const images = rec.images || []
  const isSucceeded = rec.state === "succeeded" && images.length > 0
  let hRatio = parseAspectHeightOverWidth(computeRecordAspectRatio(rec))

  if (isSucceeded) {
    if (images.length > 1) {
      const rows = Math.ceil(images.length / 2)
      const first = images[0]
      const cellRatio =
        first?.width && first?.height && first.width > 0 && first.height > 0
          ? first.height / first.width
          : hRatio
      hRatio = rows * 0.5 * cellRatio
    } else if (
      images[0]?.width &&
      images[0]?.height &&
      images[0].width > 0 &&
      images[0].height > 0
    ) {
      hRatio = images[0].height / images[0].width
    }
  } else {
    hRatio = Math.max(0.68, hRatio)
  }

  const clampedRatio = Math.max(0.45, Math.min(2.35, hRatio))
  const mediaH = Math.max(180, Math.round(colWidth * clampedRatio))
  if (displayMode === "showcase") {
    const warningExtra = rec.warning_msg ? 42 : 0
    return mediaH + 92 + warningExtra
  }
  return mediaH
}

interface ArtworkCardProps {
  rec: TaskRecord
  displayMode: StreamDisplayMode
  thumbWidth: 480 | 720
  project?: ProjectFolder
  selectMode: boolean
  isChecked: boolean
  isRefreshing: boolean
  isConfirmingDelete: boolean
  onToggleSelect: (id: string) => void
  onOpenLightbox: (
    rec: TaskRecord,
    imgIdx: number,
    openCompare?: boolean
  ) => void
  onUseGeneratedAsRef: (img: SavedImage, rec: TaskRecord) => void
  onReuseRecord: (rec: TaskRecord, includeRefs: boolean) => void
  onRetryRecord: (rec: TaskRecord) => void
  onDownloadMissingLocal: (rec: TaskRecord) => void
  onDeleteSingle: (rec: TaskRecord) => void
  onRequestConfirmDelete: (id: string | null) => void
  onToggleStar: (rec: TaskRecord) => void
  onRefreshSingle: (id: string) => void
  onCancelPolling: (id: string) => void
  onCopyText: (text: string, msg?: string) => void
  onAnimateStar: (btn: HTMLElement) => void
}

const ArtworkCard = memo(function ArtworkCard({
  rec,
  displayMode,
  thumbWidth,
  project: proj,
  selectMode,
  isChecked,
  isRefreshing,
  isConfirmingDelete,
  onToggleSelect,
  onOpenLightbox,
  onUseGeneratedAsRef,
  onReuseRecord,
  onRetryRecord,
  onDownloadMissingLocal,
  onDeleteSingle,
  onRequestConfirmDelete,
  onToggleStar,
  onRefreshSingle,
  onCancelPolling,
  onCopyText,
  onAnimateStar,
}: ArtworkCardProps) {
  const images = rec.images || []
  const isPending = rec.state === "pending" || rec.state === "running"
  const isSucceeded = rec.state === "succeeded" && images.length > 0
  const isFailed =
    rec.state === "error" ||
    rec.state === "failed" ||
    rec.state === "timeout" ||
    rec.state === "canceled"

  const aspectRatio = computeRecordAspectRatio(rec)
  const pct = Math.max(
    14,
    rec.progress || (rec.state === "running" ? 56 : 22)
  )
  const hasRefCompare = Boolean(
    rec.ref_items?.some((ri) => ri.local_ref || ri.remote_url)
  )
  const missingLocal =
    isSucceeded && images.some((i) => !i.local_file && i.remote_url)

  // LIST INSPECTOR MODE
  if (displayMode === "list") {
    const firstImg = images[0]
    const listThumbSrc = firstImg
      ? getThumbUrl(firstImg.local_file, firstImg.remote_url, 480)
      : ""
    const listOrigSrc = firstImg
      ? getOriginalImageUrl(firstImg.local_file, firstImg.remote_url)
      : ""

    return (
      <div
        data-record-id={rec.id}
        onClick={selectMode ? () => onToggleSelect(rec.id) : undefined}
        className={cn(
          "apple-surface isolate group flex flex-col sm:flex-row gap-4 rounded-3xl p-4 transition-shadow duration-200",
          selectMode && "cursor-pointer",
          isChecked && "ring-2 ring-primary"
        )}
      >
        <div className="relative h-44 sm:h-36 sm:w-52 shrink-0 overflow-hidden rounded-2xl bg-foreground/[0.035] flex items-center justify-center">
          {isSucceeded && firstImg ? (
            <ArtworkImage
              src={listThumbSrc}
              fallbackSrc={listOrigSrc}
              alt={rec.prompt}
              onClick={(e) => {
                if (selectMode) return
                e.stopPropagation()
                onOpenLightbox(rec, 0)
              }}
              className={cn(
                "h-full w-full object-contain cursor-zoom-in",
                rec.background === "transparent" && "bg-checkerboard"
              )}
            />
          ) : isPending ? (
            <div className="developing-canvas flex h-full w-full flex-col items-center justify-center p-3 text-center">
              <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
              <span className="mt-1.5 text-[11px] font-medium text-foreground">
                {formatStateLabel(rec.state, rec.progress)}
              </span>
              <LiveElapsedTimer
                createTime={rec.create_time}
                className="font-mono text-[10px] text-muted-foreground tabular-nums"
              />
            </div>
          ) : (
            <div className="flex flex-col items-center justify-center p-3 text-center">
              <AlertCircle className="h-4 w-4 text-destructive" />
              <span className="mt-1 text-[11px] text-destructive">
                {formatStateLabel(rec.state)}
              </span>
            </div>
          )}
        </div>

        <div className="flex flex-1 flex-col justify-between min-w-0 py-0.5">
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 flex-wrap">
                <Badge
                  variant={
                    isSucceeded
                      ? "success"
                      : isPending
                      ? "warning"
                      : "destructive"
                  }
                  className="text-[10px]"
                >
                  {formatStateLabel(rec.state, rec.progress)}
                </Badge>
                <Badge variant="secondary" className="font-mono text-[10px]">
                  {rec.model}
                </Badge>
                {rec.size && (
                  <Badge variant="outline" className="font-mono text-[10px]">
                    {rec.size}
                  </Badge>
                )}
                {proj && (
                  <Badge variant="secondary" className="gap-1.5 text-[10px]">
                    <span
                      className={cn(
                        "h-1.5 w-1.5 rounded-full",
                        PROJECT_COLOR_MAP[proj.color || "amber"]?.dot
                      )}
                    />
                    {proj.name}
                  </Badge>
                )}
              </div>
              <span className="font-mono text-[11px] text-muted-foreground">
                {formatUnixTime(rec.create_time)}
              </span>
            </div>

            <p className="text-xs text-foreground leading-relaxed line-clamp-3">
              {rec.prompt}
            </p>
            {rec.error_msg && (
              <p className="text-[11px] text-destructive">{rec.error_msg}</p>
            )}
          </div>

          <div className="flex items-center justify-between pt-3 mt-1">
            <div className="flex items-center gap-1.5 flex-wrap">
              {isSucceeded && firstImg && (
                <>
                  <Button
                    type="button"
                    variant="secondary"
                    size="xs"
                    onClick={() => onOpenLightbox(rec, 0)}
                  >
                    <Maximize2 className="h-3 w-3" />
                    检视
                  </Button>
                  {hasRefCompare && (
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      onClick={() => onOpenLightbox(rec, 0, true)}
                    >
                      <Columns2 className="h-3 w-3" />
                      对比
                    </Button>
                  )}
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => onUseGeneratedAsRef(firstImg, rec)}
                  >
                    <ImagePlus className="h-3 w-3" />
                    设为参考
                  </Button>
                </>
              )}
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => onReuseRecord(rec, true)}
              >
                <RotateCcw className="h-3 w-3" />
                复用
              </Button>
              {isFailed && (
                <Button
                  type="button"
                  variant="secondary"
                  size="xs"
                  onClick={() => onRetryRecord(rec)}
                >
                  重试
                </Button>
              )}
            </div>

            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={(e) => {
                  onAnimateStar(e.currentTarget)
                  onToggleStar(rec)
                }}
                className={cn(
                  "p-1.5 rounded-full transition-colors cursor-pointer",
                  rec.starred
                    ? "text-amber-400"
                    : "text-muted-foreground hover:text-foreground"
                )}
                title={rec.starred ? "取消收藏" : "收藏"}
              >
                <Star
                  className={cn("h-4 w-4", rec.starred && "fill-amber-400")}
                />
              </button>
              <button
                type="button"
                onClick={() => onDeleteSingle(rec)}
                className="p-1.5 rounded-full text-muted-foreground hover:text-destructive transition-colors cursor-pointer"
                title="删除"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        </div>
      </div>
    )
  }

  // MASONRY & SHOWCASE MODE
  const singleAspect =
    isSucceeded && images.length === 1 && images[0]?.width && images[0]?.height
      ? `${images[0].width} / ${images[0].height}`
      : aspectRatio

  return (
    <article
      data-record-id={rec.id}
      onClick={selectMode ? () => onToggleSelect(rec.id) : undefined}
      className={cn(
        "group relative isolate overflow-hidden rounded-2xl transition-shadow duration-300",
        displayMode === "masonry"
          ? "bg-foreground/[0.03] hover:shadow-[0_16px_40px_-12px_rgba(0,0,0,0.16)] dark:hover:shadow-[0_20px_48px_-12px_rgba(0,0,0,0.55)]"
          : "apple-surface",
        selectMode && "cursor-pointer",
        isChecked && "ring-2 ring-primary"
      )}
    >
      <div
        style={!isSucceeded || images.length === 1 ? { aspectRatio: singleAspect } : undefined}
        className={cn(
          "relative w-full overflow-hidden",
          rec.background === "transparent" && isSucceeded
            ? "bg-checkerboard"
            : "bg-foreground/[0.03]"
        )}
      >
        {/* Quiet Floating Top Badges */}
        <div
          onClick={(e) => e.stopPropagation()}
          className="pointer-events-none absolute inset-x-3 top-3 z-10 flex items-start justify-between gap-2"
        >
          <div className="pointer-events-auto flex items-center gap-1.5">
            {(selectMode || isChecked) && (
              <button
                type="button"
                onClick={() => onToggleSelect(rec.id)}
                className="flex h-7 w-7 items-center justify-center rounded-full bg-black/60 text-white backdrop-blur-xl cursor-pointer"
                aria-label="选择作品"
              >
                {isChecked ? (
                  <CheckSquare className="h-3.5 w-3.5 text-white" />
                ) : (
                  <Square className="h-3.5 w-3.5 text-white/80" />
                )}
              </button>
            )}

            {proj && (
              <span className="inline-flex items-center gap-1.5 rounded-full bg-black/55 px-2.5 py-0.5 text-[10px] font-medium text-white backdrop-blur-xl">
                <span
                  className={cn(
                    "h-1.5 w-1.5 rounded-full",
                    PROJECT_COLOR_MAP[proj.color || "amber"]?.dot
                  )}
                />
                {proj.name}
              </span>
            )}

            {rec.ref_items && rec.ref_items.length > 0 && (
              <div
                className="hidden sm:flex items-center -space-x-1.5 rounded-full bg-black/50 p-0.5 pr-2 backdrop-blur-xl opacity-0 group-hover:opacity-100 transition-opacity duration-200"
                title={`${rec.ref_items.length} 张参考图`}
              >
                {rec.ref_items.slice(0, 3).map((ri, rIdx) => {
                  const rSrc = ri.local_ref
                    ? getThumbUrl(ri.local_ref, ri.remote_url, 160)
                    : ri.remote_url
                  if (!rSrc) return null
                  return (
                    <img
                      key={rIdx}
                      src={rSrc}
                      alt=""
                      loading="lazy"
                      decoding="async"
                      className="h-5 w-5 rounded-full border border-white/25 object-cover"
                    />
                  )
                })}
                <span className="pl-2 text-[9px] text-white/90">参考</span>
              </div>
            )}
          </div>

          {!selectMode && (
            <div className="pointer-events-auto flex items-center gap-1">
              <button
                type="button"
                onClick={(e) => {
                  onAnimateStar(e.currentTarget)
                  onToggleStar(rec)
                }}
                className={cn(
                  "flex h-7 w-7 items-center justify-center rounded-full backdrop-blur-xl transition-opacity duration-200 cursor-pointer",
                  rec.starred
                    ? "bg-black/60 text-amber-400 opacity-100"
                    : "bg-black/45 text-white/85 opacity-0 group-hover:opacity-100 hover:text-amber-400"
                )}
                title={rec.starred ? "取消收藏" : "收藏"}
              >
                <Star
                  className={cn("h-3.5 w-3.5", rec.starred && "fill-amber-400")}
                />
              </button>
            </div>
          )}
        </div>

        {isSucceeded ? (
          <div
            className={cn(
              "w-full h-full",
              images.length > 1 ? "grid grid-cols-2 gap-0.5" : "block"
            )}
          >
            {images.map((img, idx) => {
              const thumbSrc = getThumbUrl(
                img.local_file,
                img.remote_url,
                thumbWidth
              )
              const origSrc = getOriginalImageUrl(
                img.local_file,
                img.remote_url
              )
              const dlHref = img.local_file
                ? `${origSrc}?download=1`
                : img.remote_url
              const cellAspect =
                images.length > 1 && img.width && img.height
                  ? `${img.width} / ${img.height}`
                  : undefined

              return (
                <div
                  key={idx}
                  style={cellAspect ? { aspectRatio: cellAspect } : undefined}
                  className="relative w-full h-full overflow-hidden"
                >
                  <ArtworkImage
                    src={thumbSrc}
                    fallbackSrc={origSrc}
                    alt={rec.prompt}
                    onClick={(e) => {
                      if (selectMode) return
                      e.stopPropagation()
                      onOpenLightbox(rec, idx)
                    }}
                    className="block w-full h-full object-cover transition-transform duration-500 ease-out group-hover:scale-[1.015] cursor-zoom-in"
                  />

                  {/* Subtle Frosted Hover Actions */}
                  {!selectMode && (
                    <div
                      onClick={(e) => e.stopPropagation()}
                      className="pointer-events-none absolute inset-x-0 bottom-0 flex flex-col justify-end bg-gradient-to-t from-black/80 via-black/35 to-transparent p-3.5 pt-14 opacity-0 transition-opacity duration-200 group-hover:opacity-100"
                    >
                      {displayMode === "masonry" && (
                        <div className="mb-2.5 space-y-0.5">
                          <p className="text-[11px] text-white/95 line-clamp-2 leading-snug">
                            {rec.prompt}
                          </p>
                          <div className="flex items-center gap-1.5 font-mono text-[10px] text-white/65">
                            <span>{rec.model.replace("gpt-image-", "")}</span>
                            {img.width && img.height && (
                              <>
                                <span>·</span>
                                <span>
                                  {img.width}×{img.height}
                                </span>
                              </>
                            )}
                          </div>
                        </div>
                      )}

                      <div className="pointer-events-auto flex items-center justify-between gap-1">
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => onOpenLightbox(rec, idx)}
                            className="inline-flex h-7 items-center gap-1 rounded-full bg-white/18 hover:bg-white/28 backdrop-blur-xl px-2.5 text-[11px] font-medium text-white transition-colors cursor-pointer"
                          >
                            <Maximize2 className="h-3 w-3" />
                            <span>检视</span>
                          </button>

                          {hasRefCompare && (
                            <button
                              type="button"
                              onClick={() => onOpenLightbox(rec, idx, true)}
                              className="inline-flex h-7 items-center gap-1 rounded-full bg-white/18 hover:bg-white/28 backdrop-blur-xl px-2.5 text-[11px] font-medium text-white transition-colors cursor-pointer"
                            >
                              <Columns2 className="h-3 w-3" />
                              <span>对比</span>
                            </button>
                          )}

                          <button
                            type="button"
                            onClick={() => onUseGeneratedAsRef(img, rec)}
                            className="inline-flex h-7 w-7 items-center justify-center rounded-full bg-white/18 hover:bg-white/28 backdrop-blur-xl text-white transition-colors cursor-pointer"
                            title="设为参考图"
                            aria-label="设为参考图"
                          >
                            <ImagePlus className="h-3.5 w-3.5" />
                          </button>

                          <button
                            type="button"
                            onClick={() => onReuseRecord(rec, true)}
                            className="inline-flex h-7 w-7 items-center justify-center rounded-full bg-white/18 hover:bg-white/28 backdrop-blur-xl text-white transition-colors cursor-pointer"
                            title="复用参数与提示词"
                            aria-label="复用参数与提示词"
                          >
                            <RotateCcw className="h-3.5 w-3.5" />
                          </button>
                        </div>

                        <div className="flex items-center gap-1">
                          {isConfirmingDelete ? (
                            <button
                              type="button"
                              onClick={() => {
                                onDeleteSingle(rec)
                                onRequestConfirmDelete(null)
                              }}
                              className="rounded-full bg-destructive px-2.5 py-1 text-[10px] font-medium text-white cursor-pointer"
                            >
                              确认
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => onRequestConfirmDelete(rec.id)}
                              className="inline-flex h-7 w-7 items-center justify-center rounded-full bg-black/45 hover:bg-destructive text-white/80 hover:text-white transition-colors cursor-pointer"
                              title="删除"
                              aria-label="删除"
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          )}

                          <a
                            href={dlHref}
                            download={img.local_file || `duomi_${rec.id}.png`}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex h-7 w-7 items-center justify-center rounded-full bg-white text-zinc-950 hover:bg-white/90 transition-colors"
                            title="下载原图"
                            aria-label="下载原图"
                          >
                            <Download className="h-3.5 w-3.5" />
                          </a>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        ) : isPending ? (
          /* Pearl-Neutral Developing Frame with Isolated Per-Card 1s Timer */
          <div className="developing-canvas flex h-full min-h-[210px] w-full flex-col items-center justify-between p-4 text-center">
            <div className="w-full flex items-center justify-between text-[10px] font-mono text-muted-foreground">
              <span>{rec.model.replace("gpt-image-", "")}</span>
              <span>{rec.size || "auto"}</span>
            </div>

            <div className="space-y-2.5 my-4 z-10">
              <div className="mx-auto flex h-9 w-9 items-center justify-center rounded-full bg-foreground/[0.06] text-foreground">
                <Loader2 className="h-4 w-4 animate-spin" />
              </div>
              <div>
                <p className="text-xs font-medium text-foreground">
                  {formatStateLabel(rec.state, rec.progress)}
                </p>
                <p className="mt-0.5 font-mono text-[10px] text-muted-foreground tabular-nums">
                  <LiveElapsedTimer createTime={rec.create_time} />
                </p>
              </div>
              <div className="mx-auto h-1 w-32 overflow-hidden rounded-full bg-foreground/[0.08]">
                <div
                  className="h-full rounded-full bg-foreground/75 transition-all duration-500"
                  style={{ width: `${pct}%` }}
                />
              </div>
            </div>

            <div className="w-full flex items-center justify-between gap-2 z-10">
              <p className="text-[11px] text-muted-foreground truncate text-left flex-1">
                {rec.prompt}
              </p>
              {!selectMode && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation()
                    onCancelPolling(rec.id)
                  }}
                  className="shrink-0 rounded-full bg-foreground/[0.06] px-2.5 py-0.5 text-[10px] text-muted-foreground hover:text-destructive cursor-pointer"
                >
                  停止
                </button>
              )}
            </div>
          </div>
        ) : (
          /* Minimalist Error Frame */
          <div className="flex h-full min-h-[200px] w-full flex-col items-center justify-center p-5 text-center space-y-2.5 bg-destructive/[0.04]">
            <AlertCircle className="h-5 w-5 text-destructive" />
            <div className="space-y-1">
              <p className="text-xs font-medium text-destructive">
                {formatStateLabel(rec.state)}
              </p>
              <p className="text-[11px] text-muted-foreground line-clamp-3 max-w-xs leading-relaxed">
                {rec.error_msg || "生成未完成"}
              </p>
            </div>
            {!selectMode && (
              <div className="flex items-center gap-1.5 pt-1">
                <Button
                  type="button"
                  variant="secondary"
                  size="xs"
                  onClick={(e) => {
                    e.stopPropagation()
                    onRetryRecord(rec)
                  }}
                >
                  <RotateCcw className="h-3 w-3" />
                  重试
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={(e) => {
                    e.stopPropagation()
                    onDeleteSingle(rec)
                  }}
                >
                  移除
                </Button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Borderless Showcase Caption */}
      {displayMode === "showcase" && (
        <div className="p-3.5 space-y-2">
          {rec.warning_msg && (
            <div className="flex items-start gap-1.5 rounded-xl bg-amber-500/10 px-2.5 py-1.5 text-[10px] text-amber-600 dark:text-amber-400">
              <AlertTriangle className="h-3 w-3 shrink-0 mt-0.5" />
              <span>{rec.warning_msg}</span>
            </div>
          )}
          <p className="text-xs text-foreground line-clamp-2 leading-relaxed">
            {rec.prompt}
          </p>
          <div className="flex items-center justify-between text-[10px] font-mono text-muted-foreground pt-0.5">
            <span>
              {rec.model.replace("gpt-image-", "")} · {rec.size || "auto"}
            </span>
            <div className="flex items-center gap-1.5">
              {missingLocal && (
                <button
                  type="button"
                  onClick={() => onDownloadMissingLocal(rec)}
                  className="text-foreground hover:underline cursor-pointer"
                >
                  补下原图
                </button>
              )}
              <button
                type="button"
                onClick={() => onRefreshSingle(rec.id)}
                className="hover:text-foreground cursor-pointer"
                title="同步状态"
              >
                <RefreshCw
                  className={cn("h-3 w-3", isRefreshing && "animate-spin")}
                />
              </button>
              <button
                type="button"
                onClick={() => onCopyText(rec.id, "已复制任务 ID")}
                className="hover:text-foreground cursor-pointer"
                title="复制任务 ID"
              >
                <Copy className="h-3 w-3" />
              </button>
            </div>
          </div>
        </div>
      )}
    </article>
  )
})

interface VirtualizedArtworkSectionProps {
  items: TaskRecord[]
  scrollElement: HTMLDivElement | null
  stackContainerRef: React.RefObject<HTMLDivElement | null>
  containerWidth: number
  lanes: number
  displayMode: StreamDisplayMode
  projectMap: Record<string, ProjectFolder>
  selectMode: boolean
  selectedIds: Record<string, boolean>
  refreshingIds: Record<string, boolean>
  confirmDeleteId: string | null
  onToggleSelect: (id: string) => void
  onOpenLightbox: (
    rec: TaskRecord,
    imgIdx: number,
    openCompare?: boolean
  ) => void
  onUseGeneratedAsRef: (img: SavedImage, rec: TaskRecord) => void
  onReuseRecord: (rec: TaskRecord, includeRefs: boolean) => void
  onRetryRecord: (rec: TaskRecord) => void
  onDownloadMissingLocal: (rec: TaskRecord) => void
  onDeleteSingle: (rec: TaskRecord) => void
  onRequestConfirmDelete: (id: string | null) => void
  onToggleStar: (rec: TaskRecord) => void
  onRefreshSingle: (id: string) => void
  onCancelPolling: (id: string) => void
  onCopyText: (text: string, msg?: string) => void
  onAnimateStar: (btn: HTMLElement) => void
}

const LANE_GAP = 20

const VirtualizedArtworkSection = memo(function VirtualizedArtworkSection({
  items,
  scrollElement,
  stackContainerRef,
  containerWidth,
  lanes,
  displayMode,
  projectMap,
  selectMode,
  selectedIds,
  refreshingIds,
  confirmDeleteId,
  onToggleSelect,
  onOpenLightbox,
  onUseGeneratedAsRef,
  onReuseRecord,
  onRetryRecord,
  onDownloadMissingLocal,
  onDeleteSingle,
  onRequestConfirmDelete,
  onToggleStar,
  onRefreshSingle,
  onCancelPolling,
  onCopyText,
  onAnimateStar,
}: VirtualizedArtworkSectionProps) {
  const listRef = useRef<HTMLDivElement | null>(null)
  const [scrollMargin, setScrollMargin] = useState<number>(0)

  const effectiveLanes = displayMode === "list" ? 1 : Math.max(1, lanes)
  const verticalGap = displayMode === "list" ? 16 : LANE_GAP
  const colWidth = useMemo(() => {
    if (displayMode === "list") return Math.max(300, containerWidth)
    return Math.max(
      160,
      (containerWidth - (effectiveLanes - 1) * LANE_GAP) / effectiveLanes
    )
  }, [containerWidth, displayMode, effectiveLanes])

  const thumbWidth: 480 | 720 =
    displayMode === "list" ? 480 : effectiveLanes <= 2 ? 720 : 480

  const syncScrollMargin = useCallback(() => {
    const listEl = listRef.current
    if (!listEl || !scrollElement) return
    const listRect = listEl.getBoundingClientRect()
    const scrollRect = scrollElement.getBoundingClientRect()
    const nextMargin = Math.max(
      0,
      Math.round(listRect.top - scrollRect.top + scrollElement.scrollTop)
    )
    setScrollMargin((prev) => (Math.abs(prev - nextMargin) >= 2 ? nextMargin : prev))
  }, [scrollElement])

  useLayoutEffect(() => {
    syncScrollMargin()
    if (typeof ResizeObserver === "undefined") return
    const ro = new ResizeObserver(() => syncScrollMargin())
    if (scrollElement) ro.observe(scrollElement)
    if (stackContainerRef.current) ro.observe(stackContainerRef.current)
    return () => ro.disconnect()
  }, [syncScrollMargin, scrollElement, stackContainerRef, containerWidth, effectiveLanes, displayMode, items.length])

  const estimateSize = useCallback(
    (index: number) => {
      const rec = items[index]
      if (!rec) return 260
      return estimateCardPixelHeight(rec, colWidth, displayMode)
    },
    [items, colWidth, displayMode]
  )

  const getItemKey = useCallback(
    (index: number) => items[index]?.id ?? index,
    [items]
  )

  const virtualizer = useVirtualizer<HTMLDivElement, HTMLDivElement>({
    count: items.length,
    getScrollElement: () => scrollElement,
    estimateSize,
    getItemKey,
    lanes: effectiveLanes,
    laneAssignmentMode: "estimate",
    gap: verticalGap,
    overscan: 6,
    scrollMargin,
  })

  const colWidthBucket = Math.round(colWidth / 12)

  // Force clean re-measure whenever column layout or width changes
  useEffect(() => {
    virtualizer.measure()
  }, [virtualizer, effectiveLanes, displayMode, colWidthBucket])

  const virtualItems = virtualizer.getVirtualItems()
  const totalHeight = virtualizer.getTotalSize()
  const activeScrollMargin = virtualizer.options.scrollMargin

  return (
    <div
      ref={listRef}
      style={{
        height: `${totalHeight}px`,
        position: "relative",
        width: "100%",
      }}
    >
      {virtualItems.map((vItem) => {
        const rec = items[vItem.index]
        if (!rec) return null

        const laneStyle: React.CSSProperties =
          effectiveLanes === 1
            ? {
                position: "absolute",
                top: 0,
                left: 0,
                width: "100%",
                transform: `translate3d(0, ${vItem.start - activeScrollMargin}px, 0)`,
              }
            : {
                position: "absolute",
                top: 0,
                width: `calc((100% - ${(effectiveLanes - 1) * LANE_GAP}px) / ${effectiveLanes})`,
                left: `calc(${vItem.lane} * ((100% - ${(effectiveLanes - 1) * LANE_GAP}px) / ${effectiveLanes} + ${LANE_GAP}px))`,
                transform: `translate3d(0, ${vItem.start - activeScrollMargin}px, 0)`,
              }

        return (
          <div
            key={vItem.key}
            data-index={vItem.index}
            ref={virtualizer.measureElement}
            style={laneStyle}
          >
            <ArtworkCard
              rec={rec}
              displayMode={displayMode}
              thumbWidth={thumbWidth}
              project={rec.project_id ? projectMap[rec.project_id] : undefined}
              selectMode={selectMode}
              isChecked={Boolean(selectedIds[rec.id])}
              isRefreshing={Boolean(refreshingIds[rec.id])}
              isConfirmingDelete={confirmDeleteId === rec.id}
              onToggleSelect={onToggleSelect}
              onOpenLightbox={onOpenLightbox}
              onUseGeneratedAsRef={onUseGeneratedAsRef}
              onReuseRecord={onReuseRecord}
              onRetryRecord={onRetryRecord}
              onDownloadMissingLocal={onDownloadMissingLocal}
              onDeleteSingle={onDeleteSingle}
              onRequestConfirmDelete={onRequestConfirmDelete}
              onToggleStar={onToggleStar}
              onRefreshSingle={onRefreshSingle}
              onCancelPolling={onCancelPolling}
              onCopyText={onCopyText}
              onAnimateStar={onAnimateStar}
            />
          </div>
        )
      })}
    </div>
  )
})

interface MasonryArtworkStreamProps {
  mode: "imagine" | "gallery"
  embeddedScroll?: boolean
  scrollContainerRef?: React.RefObject<HTMLDivElement | null>
  onSelectModeChange?: (selecting: boolean) => void

  records: TaskRecord[]
  serverCounts?: RecordCounts
  serverModels?: string[]
  totalMatched?: number
  hasMore?: boolean
  isLoadingMore?: boolean
  isFetchingRecords?: boolean
  onLoadMore?: () => void

  statusFilter?: string
  onChangeStatusFilter?: (next: string) => void
  projectFilter?: string
  onChangeProjectFilter?: (next: string) => void
  modelFilter?: string
  onChangeModelFilter?: (next: string) => void
  searchQuery?: string
  onChangeSearchQuery?: (next: string) => void

  projects: ProjectFolder[]
  onCreateProject: (name: string, color: string) => void
  onDeleteProject: (id: string) => void
  onAssignProject: (ids: string[], projectId: string) => void
  onBatchStar: (ids: string[], starred: boolean) => void

  refreshingIds: Record<string, boolean>
  onRefreshAll: () => void
  onRefreshSingle: (id: string) => void
  onCancelPolling: (id: string) => void
  onToggleStar: (rec: TaskRecord) => void
  onOpenLightbox: (
    rec: TaskRecord,
    imgIdx: number,
    openCompare?: boolean
  ) => void
  onUseGeneratedAsRef: (img: SavedImage, rec: TaskRecord) => void
  onReuseRecord: (rec: TaskRecord, includeRefs: boolean) => void
  onRetryRecord: (rec: TaskRecord) => void
  onDownloadMissingLocal: (rec: TaskRecord) => void
  onDeleteSingle: (rec: TaskRecord) => void
  onBatchDelete: (ids: string[]) => void
  onClearFailed: () => void
  onOpenImportTask: () => void
  onCopyText: (text: string, msg?: string) => void
}

export const MasonryArtworkStream: React.FC<MasonryArtworkStreamProps> = memo(
  function MasonryArtworkStream({
    mode,
    embeddedScroll = true,
    scrollContainerRef,
    onSelectModeChange,
    records,
    serverCounts,
    serverModels,
    totalMatched,
    hasMore = false,
    isLoadingMore = false,
    isFetchingRecords = false,
    onLoadMore,
    statusFilter: controlledStatus,
    onChangeStatusFilter,
    projectFilter: controlledProject,
    onChangeProjectFilter,
    modelFilter: controlledModel,
    onChangeModelFilter,
    searchQuery: controlledSearch,
    onChangeSearchQuery,
    projects,
    onCreateProject,
    onDeleteProject,
    onAssignProject,
    onBatchStar,
    refreshingIds,
    onRefreshAll,
    onRefreshSingle,
    onCancelPolling,
    onToggleStar,
    onOpenLightbox,
    onUseGeneratedAsRef,
    onReuseRecord,
    onRetryRecord,
    onDownloadMissingLocal,
    onDeleteSingle,
    onBatchDelete,
    onClearFailed,
    onOpenImportTask,
    onCopyText,
  }) {
    const [internalStatus, setInternalStatus] = useState<string>("all")
    const [internalProject, setInternalProject] = useState<string>("all")
    const [internalModel, setInternalModel] = useState<string>("all")
    const [internalSearch, setInternalSearch] = useState<string>("")

    const statusFilter = controlledStatus ?? internalStatus
    const projectFilter = controlledProject ?? internalProject
    const modelFilter = controlledModel ?? internalModel
    const searchQuery = controlledSearch ?? internalSearch

    const setStatusFilter = useCallback(
      (next: string) => {
        if (onChangeStatusFilter) onChangeStatusFilter(next)
        else setInternalStatus(next)
      },
      [onChangeStatusFilter]
    )
    const setProjectFilter = useCallback(
      (next: string) => {
        if (onChangeProjectFilter) onChangeProjectFilter(next)
        else setInternalProject(next)
      },
      [onChangeProjectFilter]
    )
    const setModelFilter = useCallback(
      (next: string) => {
        if (onChangeModelFilter) onChangeModelFilter(next)
        else setInternalModel(next)
      },
      [onChangeModelFilter]
    )
    const setSearchQuery = useCallback(
      (next: string) => {
        if (onChangeSearchQuery) onChangeSearchQuery(next)
        else setInternalSearch(next)
      },
      [onChangeSearchQuery]
    )

    const [displayMode, setDisplayMode] = useState<StreamDisplayMode>(() => {
      const saved = localStorage.getItem("duomi_stream_mode") as StreamDisplayMode
      return saved || "masonry"
    })
    const [columnCount, setColumnCount] = useState<number>(() => {
      const saved = Number(localStorage.getItem("duomi_masonry_cols"))
      return saved >= 2 && saved <= 6 ? saved : 4
    })
    const [groupByDate, setGroupByDate] = useState<boolean>(true)

    const [selectMode, setSelectMode] = useState<boolean>(false)
    const [selectedIds, setSelectedIds] = useState<Record<string, boolean>>({})
    const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
    const [confirmBatchDelete, setConfirmBatchDelete] = useState<boolean>(false)
    const [confirmClearFailed, setConfirmClearFailed] = useState<boolean>(false)

    const [newProjOpen, setNewProjOpen] = useState(false)
    const [newProjName, setNewProjName] = useState("")
    const [newProjColor, setNewProjColor] = useState("amber")

    const streamRootRef = useRef<HTMLDivElement | null>(null)
    const streamBodyRef = useRef<HTMLDivElement | null>(null)
    const sectionsStackRef = useRef<HTMLDivElement | null>(null)
    const loadMoreSentinelRef = useRef<HTMLDivElement | null>(null)
    const statusPillRef = useRef<HTMLDivElement | null>(null)
    const statusBtnRefs = useRef<Record<string, HTMLButtonElement | null>>({})
    const statusPillInitRef = useRef<boolean>(false)
    const batchDockRef = useRef<HTMLDivElement | null>(null)

    const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(
      null
    )

    const resolveScrollElement = useCallback(
      () =>
        embeddedScroll
          ? streamBodyRef.current
          : scrollContainerRef?.current ?? null,
      [embeddedScroll, scrollContainerRef]
    )
    useLayoutEffect(() => {
      setScrollElement(resolveScrollElement())
    }, [resolveScrollElement])
    // On the first commit a parent's ref (scrollContainerRef) is attached only after this child's layout
    // effects have run, so it reads null there and the virtualizer renders no cards. Resolve again once
    // the whole commit is done.
    useEffect(() => {
      setScrollElement(resolveScrollElement())
    }, [resolveScrollElement])

    useEffect(() => {
      onSelectModeChange?.(selectMode)
    }, [selectMode, onSelectModeChange])

    useEffect(() => {
      return () => {
        onSelectModeChange?.(false)
      }
    }, [onSelectModeChange])

    const { contextSafe } = useGSAP({ scope: streamRootRef })

    const animateStarPop = useCallback(
      (btn: HTMLElement) => {
        contextSafe(() => {
          if (prefersReducedMotion()) return
          gsap.fromTo(
            btn,
            { scale: 1.15 },
            {
              scale: 1,
              duration: 0.28,
              ease: STUDIO_EASE.out,
              clearProps: "transform",
            }
          )
        })()
      },
      [contextSafe]
    )

    useEffect(() => {
      localStorage.setItem("duomi_stream_mode", displayMode)
    }, [displayMode])

    useEffect(() => {
      localStorage.setItem("duomi_masonry_cols", String(columnCount))
    }, [columnCount])

    const distinctModels = useMemo(() => {
      if (serverModels && serverModels.length > 0) return serverModels
      const set = new Set<string>()
      for (const r of records) {
        if (r.model) set.add(r.model)
      }
      return Array.from(set)
    }, [records, serverModels])

    const counts = useMemo(() => {
      if (serverCounts) {
        return {
          all: serverCounts.all,
          active: serverCounts.active,
          succeeded: serverCounts.succeeded,
          starred: serverCounts.starred,
          withRefs: serverCounts.with_refs,
          failed: serverCounts.failed,
          byProject: serverCounts.by_project || {},
        }
      }
      let active = 0
      let succeeded = 0
      let starred = 0
      let withRefs = 0
      let failed = 0
      const byProject: Record<string, number> = {}
      for (const r of records) {
        if (r.state === "pending" || r.state === "running") active++
        else if (r.state === "succeeded") succeeded++
        else failed++
        if (r.starred) starred++
        if (r.ref_count > 0) withRefs++
        if (r.project_id) {
          byProject[r.project_id] = (byProject[r.project_id] || 0) + 1
        }
      }
      return {
        all: records.length,
        active,
        succeeded,
        starred,
        withRefs,
        failed,
        byProject,
      }
    }, [records, serverCounts])

    const projectMap = useMemo(() => {
      const map: Record<string, ProjectFolder> = {}
      for (const p of projects) map[p.id] = p
      return map
    }, [projects])

    // Client-side filter still guards instant optimistic SSE inserts before server page refetch
    const filteredRecords = useMemo(() => {
      const q = searchQuery.trim().toLowerCase()
      return records.filter((r) => {
        if (
          statusFilter === "active" &&
          r.state !== "pending" &&
          r.state !== "running"
        ) {
          return false
        }
        if (statusFilter === "succeeded" && r.state !== "succeeded") return false
        if (statusFilter === "starred" && !r.starred) return false
        if (
          statusFilter === "with_refs" &&
          !(r.ref_count > 0 || (r.ref_items?.length ?? 0) > 0)
        ) {
          return false
        }
        if (
          statusFilter === "failed" &&
          r.state !== "error" &&
          r.state !== "failed" &&
          r.state !== "timeout" &&
          r.state !== "canceled"
        ) {
          return false
        }
        if (projectFilter === "unassigned" && r.project_id) return false
        if (
          projectFilter !== "all" &&
          projectFilter !== "unassigned" &&
          r.project_id !== projectFilter
        ) {
          return false
        }
        if (modelFilter !== "all" && r.model !== modelFilter) return false
        if (q) {
          // Must match the server's QueryRecords search text, or server hits get hidden here.
          const hay = `${r.id} ${r.model} ${r.prompt} ${r.size || ""} ${
            r.note || ""
          } ${(r.tags || []).join(" ")}`.toLowerCase()
          return hay.includes(q)
        }
        return true
      })
    }, [records, statusFilter, projectFilter, modelFilter, searchQuery])

    const dateGroups = useMemo(
      () =>
        groupByDate
          ? groupRecordsByDateBucket(filteredRecords)
          : [{ label: "全部", items: filteredRecords }],
      [filteredRecords, groupByDate]
    )

    const selectedIdList = useMemo(
      () => Object.keys(selectedIds).filter((id) => selectedIds[id]),
      [selectedIds]
    )

    const toggleSelect = useCallback((id: string) => {
      setSelectedIds((prev) => ({ ...prev, [id]: !prev[id] }))
    }, [])

    const clearSelection = useCallback(() => {
      setSelectedIds({})
      setConfirmBatchDelete(false)
    }, [])

    // 1. Liquid Apple Segmented Pill glide for status filter
    useGSAP(
      () => {
        const pill = statusPillRef.current
        if (!pill) return
        const activeBtn = statusBtnRefs.current[statusFilter]
        if (!activeBtn || activeBtn.offsetWidth === 0) {
          gsap.to(pill, { autoAlpha: 0, duration: 0.16, overwrite: "auto" })
          return
        }
        const targetX = activeBtn.offsetLeft
        const targetW = activeBtn.offsetWidth

        if (!statusPillInitRef.current || prefersReducedMotion()) {
          statusPillInitRef.current = true
          gsap.set(pill, { x: targetX, width: targetW, autoAlpha: 1 })
          return
        }
        gsap.to(pill, {
          x: targetX,
          width: targetW,
          autoAlpha: 1,
          duration: 0.34,
          ease: STUDIO_EASE.expo,
          overwrite: "auto",
        })
      },
      {
        scope: streamRootRef,
        dependencies: [
          statusFilter,
          counts.all,
          counts.active,
          counts.succeeded,
          counts.starred,
          counts.failed,
        ],
      }
    )

    // 2. Floating Batch Action Dock calm entrance
    useGSAP(
      () => {
        if (!selectMode || !batchDockRef.current || prefersReducedMotion())
          return
        gsap.fromTo(
          batchDockRef.current,
          { autoAlpha: 0, y: 14, scale: 0.97 },
          {
            autoAlpha: 1,
            y: 0,
            scale: 1,
            duration: 0.32,
            ease: STUDIO_EASE.expo,
            clearProps: "transform,visibility",
          }
        )
      },
      { scope: streamRootRef, dependencies: [selectMode] }
    )

    // Measure inner content width for exact masonry column estimation
    const [containerWidth, setContainerWidth] = useState<number>(() =>
      typeof window !== "undefined"
        ? Math.min(Math.max(window.innerWidth - 64, 320), 1520)
        : 1280
    )

    const isEmptyStream = filteredRecords.length === 0

    useLayoutEffect(() => {
      const el = sectionsStackRef.current || streamBodyRef.current
      if (!el) return
      const syncWidth = () => {
        const w = el.clientWidth
        if (w > 0) {
          setContainerWidth((prev) => (Math.abs(prev - w) >= 4 ? w : prev))
        }
      }
      syncWidth()
      if (typeof ResizeObserver === "undefined") return
      const ro = new ResizeObserver(() => syncWidth())
      ro.observe(el)
      return () => ro.disconnect()
    }, [isEmptyStream])

    // Auto-trigger next page via IntersectionObserver near bottom
    useEffect(() => {
      if (!hasMore || !onLoadMore || isLoadingMore) return
      const sentinel = loadMoreSentinelRef.current
      if (!sentinel || typeof IntersectionObserver === "undefined") return
      const io = new IntersectionObserver(
        (entries) => {
          if (entries.some((e) => e.isIntersecting)) {
            onLoadMore()
          }
        },
        {
          root: scrollElement,
          rootMargin: "640px 0px",
        }
      )
      io.observe(sentinel)
      return () => io.disconnect()
    }, [hasMore, onLoadMore, isLoadingMore, scrollElement, filteredRecords.length])

    const effectiveCols = useMemo(() => {
      if (containerWidth < 520) return 1
      if (containerWidth < 800) return Math.min(columnCount, 2)
      if (containerWidth < 1060) return Math.min(columnCount, 3)
      if (containerWidth < 1320) return Math.min(columnCount, 4)
      return columnCount
    }, [containerWidth, columnCount])

    const tonalControlPill =
      "h-8 rounded-full bg-foreground/[0.045] dark:bg-white/[0.055] text-xs text-muted-foreground hover:text-foreground transition-colors"

    const isGalleryTwoPane = embeddedScroll && mode === "gallery"
    const isSplitRightPane = embeddedScroll && mode === "imagine"

    return (
      <div
        ref={streamRootRef}
        className={cn(
          isGalleryTwoPane
            ? "studio-container flex h-full gap-8 overflow-hidden"
            : embeddedScroll
            ? "flex h-full w-full overflow-hidden"
            : "w-full"
        )}
      >
        {/* Borderless Floating Album Column in Gallery View */}
        {mode === "gallery" && (
          <aside className="hidden lg:flex w-52 shrink-0 flex-col justify-between py-5 select-none">
            <div className="space-y-6 overflow-y-auto studio-scroll">
              <div>
                <h2 className="px-3 text-[11px] font-medium text-muted-foreground">
                  视图
                </h2>
                <div className="mt-1.5 space-y-0.5">
                  {[
                    { id: "all", label: "全部作品", count: counts.all },
                    { id: "starred", label: "收藏", count: counts.starred },
                    { id: "with_refs", label: "参考生图", count: counts.withRefs },
                    { id: "active", label: "生成中", count: counts.active },
                    { id: "failed", label: "异常", count: counts.failed },
                  ].map((v) => (
                    <button
                      key={v.id}
                      type="button"
                      onClick={() => {
                        setStatusFilter(v.id)
                        setProjectFilter("all")
                      }}
                      className={cn(
                        "flex w-full items-center justify-between rounded-full px-3 py-2 text-xs font-medium transition-colors cursor-pointer",
                        statusFilter === v.id && projectFilter === "all"
                          ? "bg-foreground/[0.07] dark:bg-white/[0.1] text-foreground"
                          : "text-muted-foreground hover:bg-foreground/[0.04] hover:text-foreground"
                      )}
                    >
                      <span>{v.label}</span>
                      <span className="font-mono text-[10px] opacity-65 tabular-nums">
                        {v.count}
                      </span>
                    </button>
                  ))}
                </div>
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between px-3">
                  <span className="text-[11px] font-medium text-muted-foreground">
                    画册
                  </span>
                  <Popover open={newProjOpen} onOpenChange={setNewProjOpen}>
                    <PopoverTrigger asChild>
                      <button
                        type="button"
                        className="rounded-full p-1 text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground cursor-pointer"
                        title="新建画册"
                      >
                        <FolderPlus className="h-3.5 w-3.5" />
                      </button>
                    </PopoverTrigger>
                    <PopoverContent className="w-60 space-y-2.5">
                      <p className="text-xs font-medium">新建画册</p>
                      <Input
                        value={newProjName}
                        onChange={(e) => setNewProjName(e.target.value)}
                        placeholder="画册名称"
                        className="h-8 text-xs"
                      />
                      <div className="flex items-center gap-1.5">
                        {Object.entries(PROJECT_COLOR_MAP).map(
                          ([cKey, cVal]) => (
                            <button
                              key={cKey}
                              type="button"
                              onClick={() => setNewProjColor(cKey)}
                              className={cn(
                                "h-5 w-5 rounded-full transition-transform cursor-pointer",
                                cVal.dot,
                                newProjColor === cKey &&
                                  "ring-2 ring-offset-2 ring-offset-popover ring-foreground scale-110"
                              )}
                              title={cVal.label}
                            />
                          )
                        )}
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        className="w-full h-8"
                        onClick={() => {
                          if (!newProjName.trim()) return
                          onCreateProject(newProjName.trim(), newProjColor)
                          setNewProjName("")
                          setNewProjOpen(false)
                        }}
                      >
                        创建
                      </Button>
                    </PopoverContent>
                  </Popover>
                </div>

                <div className="space-y-0.5">
                  {projects.length === 0 ? (
                    <p className="px-3 py-2 text-[11px] text-muted-foreground/75">
                      暂无画册
                    </p>
                  ) : (
                    projects.map((p) => {
                      const active = projectFilter === p.id
                      return (
                        <div
                          key={p.id}
                          className={cn(
                            "group flex items-center justify-between rounded-full px-3 py-2 text-xs transition-colors",
                            active
                              ? "bg-foreground/[0.07] dark:bg-white/[0.1] text-foreground font-medium"
                              : "text-muted-foreground hover:bg-foreground/[0.04] hover:text-foreground"
                          )}
                        >
                          <button
                            type="button"
                            onClick={() => {
                              setProjectFilter(p.id)
                              setStatusFilter("all")
                            }}
                            className="flex flex-1 items-center gap-2 text-left truncate cursor-pointer"
                          >
                            <span
                              className={cn(
                                "h-2 w-2 rounded-full shrink-0",
                                PROJECT_COLOR_MAP[p.color || "amber"]?.dot
                              )}
                            />
                            <span className="truncate">{p.name}</span>
                          </button>
                          <div className="flex items-center gap-1">
                            <span className="font-mono text-[10px] opacity-65">
                              {counts.byProject[p.id] || 0}
                            </span>
                            <button
                              type="button"
                              onClick={() => {
                                if (projectFilter === p.id) {
                                  setProjectFilter("all")
                                }
                                onDeleteProject(p.id)
                              }}
                              className="opacity-0 group-hover:opacity-100 p-0.5 text-muted-foreground hover:text-destructive cursor-pointer"
                              title="移除画册"
                            >
                              <X className="h-3 w-3" />
                            </button>
                          </div>
                        </div>
                      )
                    })
                  )}
                </div>
              </div>
            </div>

            {/* Quiet Album ZIP Export */}
            <div className="pt-3">
              {projectFilter !== "all" && projectFilter !== "unassigned" ? (
                <Button
                  asChild
                  variant="secondary"
                  size="sm"
                  className="w-full text-xs"
                >
                  <a
                    href={`/api/records/export-zip?project_id=${encodeURIComponent(
                      projectFilter
                    )}`}
                    download
                  >
                    <Archive className="h-3.5 w-3.5" />
                    导出画册 ZIP
                  </a>
                </Button>
              ) : (
                counts.succeeded > 0 && (
                  <Button
                    asChild
                    variant="secondary"
                    size="sm"
                    className="w-full text-xs"
                  >
                    <a href="/api/records/export-zip" download>
                      <Archive className="h-3.5 w-3.5" />
                      导出全部 ZIP
                    </a>
                  </Button>
                )
              )}
            </div>
          </aside>
        )}

        {/* Main Stream Column */}
        <div
          className={cn(
            "flex flex-col relative min-w-0",
            embeddedScroll ? "flex-1 h-full overflow-hidden" : "w-full"
          )}
        >
          {/* High-Occlusion Sticky Filter Bar — Plumb-line Aligned */}
          <div
            className={cn(
              "z-30 w-full",
              !embeddedScroll
                ? "sticky top-0 studio-sticky-bar"
                : isSplitRightPane
                ? "shrink-0 studio-sticky-bar"
                : "shrink-0"
            )}
          >
            <div
              className={cn(
                "flex flex-wrap items-center justify-between gap-2.5 py-3",
                !embeddedScroll
                  ? "studio-container"
                  : isSplitRightPane
                  ? "px-6"
                  : ""
              )}
            >
              {/* Left: Segmented Status Filter Pill */}
              <div className="flex items-center gap-2 overflow-x-auto">
                <div className="relative flex items-center rounded-full bg-foreground/[0.045] dark:bg-white/[0.055] p-1 shrink-0">
                  <div
                    ref={statusPillRef}
                    style={{ opacity: 0, visibility: "hidden" }}
                    className="pointer-events-none absolute top-1 bottom-1 left-0 rounded-full bg-card shadow-[0_1px_4px_rgba(0,0,0,0.08)] dark:bg-white/[0.15]"
                  />
                  {[
                    { id: "all", label: "全部", c: counts.all },
                    { id: "active", label: "生成中", c: counts.active },
                    { id: "succeeded", label: "已完成", c: counts.succeeded },
                    { id: "starred", label: "收藏", c: counts.starred },
                    { id: "failed", label: "异常", c: counts.failed },
                  ].map((tab) => (
                    <button
                      key={tab.id}
                      ref={(el) => {
                        statusBtnRefs.current[tab.id] = el
                      }}
                      type="button"
                      onClick={() => setStatusFilter(tab.id)}
                      className={cn(
                        "relative z-10 inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium transition-colors cursor-pointer shrink-0",
                        statusFilter === tab.id
                          ? "text-foreground"
                          : "text-muted-foreground hover:text-foreground"
                      )}
                    >
                      <span>{tab.label}</span>
                      {tab.c > 0 && (
                        <span className="font-mono text-[10px] opacity-60 tabular-nums">
                          {tab.c}
                        </span>
                      )}
                    </button>
                  ))}
                </div>
              </div>

              {/* Right: Quiet Tonal Controls */}
              <div className="flex flex-wrap items-center gap-1.5 ml-auto">
                <div className="relative w-36 sm:w-48">
                  <Search className="pointer-events-none absolute left-3 top-2.25 h-3.5 w-3.5 text-muted-foreground/75" />
                  <Input
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="搜索"
                    className="h-8 rounded-full pl-8 text-xs"
                  />
                </div>

                {distinctModels.length > 1 && (
                  <select
                    value={modelFilter}
                    onChange={(e) => setModelFilter(e.target.value)}
                    className={cn(
                      tonalControlPill,
                      "px-3 focus:outline-none cursor-pointer"
                    )}
                  >
                    <option value="all">全部模型</option>
                    {distinctModels.map((m) => (
                      <option key={m} value={m}>
                        {m.replace("gpt-image-", "")}
                      </option>
                    ))}
                  </select>
                )}

                {displayMode !== "list" && (
                  <div
                    className={cn(
                      "hidden lg:flex items-center gap-2 px-3",
                      tonalControlPill
                    )}
                    title="调节列数"
                  >
                    <span className="text-[11px] font-mono tabular-nums">
                      {columnCount}列
                    </span>
                    <input
                      type="range"
                      min={2}
                      max={6}
                      step={1}
                      value={columnCount}
                      onChange={(e) => setColumnCount(Number(e.target.value))}
                      className="w-16 studio-slider"
                    />
                  </div>
                )}

                {/* Monochrome Segmented View Switcher */}
                <div className="inline-flex items-center rounded-full bg-foreground/[0.045] dark:bg-white/[0.055] p-1">
                  {(
                    [
                      { m: "masonry", icon: LayoutGrid, tip: "纯享瀑布流" },
                      { m: "showcase", icon: Grid2X2, tip: "卡片视图" },
                      { m: "list", icon: LayoutList, tip: "列表视图" },
                    ] as const
                  ).map(({ m, icon: Icon, tip }) => (
                    <Tooltip key={m}>
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          onClick={() => setDisplayMode(m)}
                          className={cn(
                            "flex h-6 w-7 items-center justify-center rounded-full transition-all cursor-pointer",
                            displayMode === m
                              ? "bg-card text-foreground shadow-2xs dark:bg-white/[0.16]"
                              : "text-muted-foreground hover:text-foreground"
                          )}
                        >
                          <Icon className="h-3.5 w-3.5" />
                        </button>
                      </TooltipTrigger>
                      <TooltipContent>{tip}</TooltipContent>
                    </Tooltip>
                  ))}
                </div>

                <button
                  type="button"
                  onClick={() => setGroupByDate((v) => !v)}
                  className={cn(
                    "hidden sm:inline-flex h-8 items-center rounded-full px-3 text-xs font-medium transition-colors cursor-pointer",
                    groupByDate
                      ? "bg-foreground/[0.09] dark:bg-white/[0.12] text-foreground"
                      : tonalControlPill
                  )}
                >
                  时间轴
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setSelectMode((v) => !v)
                    if (selectMode) clearSelection()
                  }}
                  className={cn(
                    "inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-xs font-medium transition-colors cursor-pointer",
                    selectMode
                      ? "bg-primary text-primary-foreground"
                      : tonalControlPill
                  )}
                >
                  <span>多选</span>
                </button>

                {counts.failed > 0 &&
                  !selectMode &&
                  (confirmClearFailed ? (
                    <div className="inline-flex h-8 items-center gap-1.5 rounded-full bg-destructive/10 px-3 text-xs">
                      <span className="text-destructive">
                        清理 {counts.failed} 条？
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          onClearFailed()
                          setConfirmClearFailed(false)
                        }}
                        className="font-medium text-destructive underline cursor-pointer"
                      >
                        确认
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmClearFailed(false)}
                        className="text-muted-foreground cursor-pointer"
                      >
                        取消
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmClearFailed(true)}
                      className={cn(
                        "inline-flex items-center gap-1 px-3 hover:text-destructive cursor-pointer",
                        tonalControlPill
                      )}
                    >
                      <Trash2 className="h-3 w-3" />
                      <span className="hidden md:inline">清异常</span>
                    </button>
                  ))}

                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      onClick={onOpenImportTask}
                      className={cn(
                        "inline-flex w-8 items-center justify-center cursor-pointer",
                        tonalControlPill
                      )}
                    >
                      <Plus className="h-3.5 w-3.5" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent>查询或导入任务 ID</TooltipContent>
                </Tooltip>

                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      onClick={onRefreshAll}
                      className={cn(
                        "inline-flex w-8 items-center justify-center cursor-pointer",
                        tonalControlPill
                      )}
                    >
                      <RefreshCw
                        className={cn(
                          "h-3.5 w-3.5",
                          isFetchingRecords && "animate-spin"
                        )}
                      />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent>刷新</TooltipContent>
                </Tooltip>
              </div>
            </div>
          </div>

          {/* Virtualized Artwork Stream Body — Plumb-line Aligned */}
          <div
            ref={streamBodyRef}
            className={cn(
              "relative z-0",
              !embeddedScroll
                ? "studio-container py-5 pb-32"
                : isSplitRightPane
                ? "px-6 py-5 pb-28 flex-1 overflow-y-auto studio-scroll"
                : "py-4 pb-28 flex-1 overflow-y-auto studio-scroll"
            )}
          >
            {filteredRecords.length === 0 ? (
              <div className="mx-auto my-20 flex max-w-sm flex-col items-center justify-center text-center select-none">
                <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-foreground/[0.045] text-muted-foreground/70 mb-4">
                  {isFetchingRecords ? (
                    <Loader2 className="h-5 w-5 animate-spin" />
                  ) : (
                    <ImageIcon className="h-5 w-5" />
                  )}
                </div>
                <p className="text-sm font-medium text-foreground">
                  {isFetchingRecords ? "正在加载作品…" : "暂无作品"}
                </p>
                <p className="mt-1 text-xs text-muted-foreground">
                  输入画面描述，或拖入参考图开始创作
                </p>
              </div>
            ) : (
              <div ref={sectionsStackRef} className="space-y-10">
                {dateGroups.map((group) => (
                  <section key={group.label} className="space-y-4">
                    {groupByDate && (
                      <div className="flex items-center justify-between">
                        <h3 className="text-[13px] font-medium tracking-tight text-muted-foreground">
                          {group.label}
                        </h3>
                        <span className="font-mono text-[10px] text-muted-foreground/60 tabular-nums">
                          {group.items.length}
                        </span>
                      </div>
                    )}

                    <VirtualizedArtworkSection
                      items={group.items}
                      scrollElement={scrollElement}
                      stackContainerRef={sectionsStackRef}
                      containerWidth={containerWidth}
                      lanes={effectiveCols}
                      displayMode={displayMode}
                      projectMap={projectMap}
                      selectMode={selectMode}
                      selectedIds={selectedIds}
                      refreshingIds={refreshingIds}
                      confirmDeleteId={confirmDeleteId}
                      onToggleSelect={toggleSelect}
                      onOpenLightbox={onOpenLightbox}
                      onUseGeneratedAsRef={onUseGeneratedAsRef}
                      onReuseRecord={onReuseRecord}
                      onRetryRecord={onRetryRecord}
                      onDownloadMissingLocal={onDownloadMissingLocal}
                      onDeleteSingle={onDeleteSingle}
                      onRequestConfirmDelete={setConfirmDeleteId}
                      onToggleStar={onToggleStar}
                      onRefreshSingle={onRefreshSingle}
                      onCancelPolling={onCancelPolling}
                      onCopyText={onCopyText}
                      onAnimateStar={animateStarPop}
                    />
                  </section>
                ))}

                {/* Infinite Scroll Sentinel & Pagination Status */}
                <div
                  ref={loadMoreSentinelRef}
                  className="flex items-center justify-center pt-4 pb-2"
                >
                  {hasMore ? (
                    <button
                      type="button"
                      disabled={isLoadingMore}
                      onClick={() => onLoadMore?.()}
                      className="inline-flex h-8 items-center gap-2 rounded-full bg-foreground/[0.045] hover:bg-foreground/[0.08] px-4 text-xs font-medium text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
                    >
                      {isLoadingMore && (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      )}
                      <span>
                        {isLoadingMore
                          ? "正在加载更多作品…"
                          : `加载更多（已显示 ${filteredRecords.length}${
                              totalMatched ? ` / ${totalMatched}` : ""
                            }）`}
                      </span>
                    </button>
                  ) : (
                    filteredRecords.length > 20 && (
                      <span className="font-mono text-[11px] text-muted-foreground/55 tabular-nums">
                        已全部加载 · 共 {filteredRecords.length} 件作品
                      </span>
                    )
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Frosted Apple Capsule Batch Action Dock */}
          {selectMode && (
            <div
              ref={batchDockRef}
              className="fixed bottom-20 md:bottom-6 left-1/2 z-40 -translate-x-1/2 studio-floating-popover flex flex-wrap items-center gap-2 rounded-full px-4 py-2 text-xs"
            >
              <span className="font-medium text-foreground tabular-nums pl-1">
                已选 {selectedIdList.length} 项
              </span>
              <button
                type="button"
                onClick={() => {
                  const next: Record<string, boolean> = {}
                  for (const r of filteredRecords) next[r.id] = true
                  setSelectedIds(next)
                }}
                className="rounded-full popover-tile-interactive px-2.5 py-1 text-[11px] font-medium text-foreground cursor-pointer"
              >
                全选 ({filteredRecords.length})
              </button>

              {selectedIdList.length > 0 && (
                <>
                  <Popover>
                    <PopoverTrigger asChild>
                      <Button
                        type="button"
                        variant="secondary"
                        size="xs"
                        className="h-7"
                      >
                        <FolderKanban className="h-3.5 w-3.5" />
                        移入画册
                      </Button>
                    </PopoverTrigger>
                    <PopoverContent
                      preferredSide="top"
                      className="w-48 space-y-1"
                    >
                      <button
                        type="button"
                        onClick={() => {
                          onAssignProject(selectedIdList, "")
                          clearSelection()
                        }}
                        className="flex w-full items-center rounded-xl px-2.5 py-1.5 text-xs hover:bg-[var(--tile-bg)] cursor-pointer"
                      >
                        移出画册
                      </button>
                      {projects.map((p) => (
                        <button
                          key={p.id}
                          type="button"
                          onClick={() => {
                            onAssignProject(selectedIdList, p.id)
                            clearSelection()
                          }}
                          className="flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-xs hover:bg-[var(--tile-bg)] cursor-pointer"
                        >
                          <span
                            className={cn(
                              "h-2 w-2 rounded-full",
                              PROJECT_COLOR_MAP[p.color || "amber"]?.dot
                            )}
                          />
                          <span className="truncate">{p.name}</span>
                        </button>
                      ))}
                    </PopoverContent>
                  </Popover>

                  <Button
                    type="button"
                    variant="secondary"
                    size="xs"
                    className="h-7"
                    onClick={() => {
                      onBatchStar(selectedIdList, true)
                      clearSelection()
                    }}
                  >
                    <Star className="h-3.5 w-3.5" />
                    收藏
                  </Button>

                  <Button asChild variant="secondary" size="xs" className="h-7">
                    <a
                      href={`/api/records/export-zip?ids=${encodeURIComponent(
                        selectedIdList.join(",")
                      )}`}
                      download
                    >
                      <Archive className="h-3.5 w-3.5" />
                      导出 ZIP
                    </a>
                  </Button>

                  {confirmBatchDelete ? (
                    <div className="inline-flex items-center gap-1.5 rounded-full bg-destructive px-3 py-1 text-white">
                      <span>确认删除？</span>
                      <button
                        type="button"
                        onClick={() => {
                          onBatchDelete(selectedIdList)
                          clearSelection()
                        }}
                        className="underline font-medium cursor-pointer"
                      >
                        是
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmBatchDelete(false)}
                        className="opacity-80 cursor-pointer"
                      >
                        否
                      </button>
                    </div>
                  ) : (
                    <Button
                      type="button"
                      variant="destructive"
                      size="xs"
                      className="h-7"
                      onClick={() => setConfirmBatchDelete(true)}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      删除
                    </Button>
                  )}
                </>
              )}

              <button
                type="button"
                onClick={() => {
                  setSelectMode(false)
                  clearSelection()
                }}
                className="rounded-full p-1 text-muted-foreground hover:text-foreground cursor-pointer"
                title="退出多选"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          )}
        </div>
      </div>
    )
  }
)
