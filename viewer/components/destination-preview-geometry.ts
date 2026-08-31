import type { PDFExplicitDestination, PDFViewport } from './interface.js'

export type Point = { x: number, y: number, fallback: boolean }
export type Region = { left: number, top: number, right: number, bottom: number }
export type PreviewTargetKind = 'equation' | 'figure' | 'section' | 'bibliography' | 'generic'
export type PDFOperatorMap = {
    save: number,
    restore: number,
    transform: number,
    paintImageXObject: number,
    paintInlineImageXObject: number,
    constructPath: number
}

const MIN_ZOOM = 0.5
export const MAX_ZOOM = 3
export const ZOOM_STEP = 0.25

type Matrix = [number, number, number, number, number, number]

export function clamp(value: number, min: number, max: number): number {
    return Math.max(min, Math.min(value, max))
}

function multiplyMatrix(left: Matrix, right: Matrix): Matrix {
    return [
        left[0] * right[0] + left[2] * right[1],
        left[1] * right[0] + left[3] * right[1],
        left[0] * right[2] + left[2] * right[3],
        left[1] * right[2] + left[3] * right[3],
        left[0] * right[4] + left[2] * right[5] + left[4],
        left[1] * right[4] + left[3] * right[5] + left[5]
    ]
}

function transformedRegion(matrix: Matrix, box: [number, number, number, number], viewport: PDFViewport): Region {
    const points = [
        [box[0], box[1]], [box[0], box[3]], [box[2], box[1]], [box[2], box[3]]
    ].map(([x, y]) => viewport.convertToViewportPoint(
        matrix[0] * x + matrix[2] * y + matrix[4],
        matrix[1] * x + matrix[3] * y + matrix[5]
    ))
    const xs = points.map(point => point[0])
    const ys = points.map(point => point[1])
    return { left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) }
}

export function getPreviewTargetKind(destination: string | PDFExplicitDestination): PreviewTargetKind {
    if (typeof destination !== 'string') {
        return 'generic'
    }
    const name = destination.toLowerCase()
    if (/^(equation|ams\.equation|eqn)(?:\.|$)/.test(name)) {
        return 'equation'
    }
    if (/^(figure|figure\.caption|subfigure)(?:\.|$)/.test(name)) {
        return 'figure'
    }
    if (/^(part|chapter|section|subsection|subsubsection|paragraph|subparagraph)(?:\.|$)/.test(name)) {
        return 'section'
    }
    if (/^cite(?:\.|$)/.test(name)) {
        return 'bibliography'
    }
    return 'generic'
}

export function getDefaultPreviewZoom(kind: PreviewTargetKind): number {
    switch (kind) {
        case 'figure': return 1.5
        case 'section': return 1.25
        case 'bibliography': return 1.75
        default: return 1
    }
}

export function getFigureRegion(
    operatorList: { fnArray: number[], argsArray: unknown[][] },
    viewport: PDFViewport,
    destination: Point,
    operators: PDFOperatorMap
): Region | undefined {
    let matrix: Matrix = [1, 0, 0, 1, 0, 0]
    const stack: Matrix[] = []
    const candidates: Region[] = []
    for (let index = 0; index < operatorList.fnArray.length; index++) {
        const operation = operatorList.fnArray[index]
        const args = operatorList.argsArray[index]
        if (operation === operators.save) {
            stack.push([...matrix])
        } else if (operation === operators.restore) {
            matrix = stack.pop() ?? [1, 0, 0, 1, 0, 0]
        } else if (operation === operators.transform && args.length >= 6) {
            matrix = multiplyMatrix(matrix, args.slice(0, 6).map(Number) as Matrix)
        } else {
            let box: [number, number, number, number] | undefined
            if (operation === operators.paintImageXObject || operation === operators.paintInlineImageXObject) {
                box = [0, 0, 1, 1]
            } else if (operation === operators.constructPath) {
                const bounds = args[2] as ArrayLike<number> | undefined
                if (bounds && (Array.isArray(bounds) || ArrayBuffer.isView(bounds)) && bounds.length === 4) {
                    box = Array.from(bounds, Number) as [number, number, number, number]
                }
            }
            if (box) {
                const region = transformedRegion(matrix, box, viewport)
                const width = region.right - region.left
                const height = region.bottom - region.top
                if (region.top < destination.y + 12 && destination.y - region.bottom < viewport.height * 0.6 &&
                    (width > viewport.width * 0.08 || height > viewport.height * 0.04)) {
                    candidates.push(region)
                }
            }
        }
    }
    if (candidates.length === 0) {
        return undefined
    }
    const region = candidates.reduce((union, candidate) => ({
        left: Math.min(union.left, candidate.left),
        top: Math.min(union.top, candidate.top),
        right: Math.max(union.right, candidate.right),
        bottom: Math.max(union.bottom, candidate.bottom)
    }))
    return region.right - region.left > viewport.width * 0.95 || region.bottom - region.top > viewport.height * 0.7
        ? undefined
        : region
}

export function getFigureCaptionBottom(
    textContent: { items: Array<{ str?: string, transform?: number[], width?: number, height?: number }> },
    viewport: PDFViewport,
    graphicRegion: Region
): number | undefined {
    const items = textContent.items.flatMap(item => {
        if (!item.str?.trim() || !item.transform || item.transform.length < 6) {
            return []
        }
        const [x, y] = viewport.convertToViewportPoint(item.transform[4], item.transform[5])
        return [{ text: item.str, x, y }]
    })
    const captions = items.filter(({ text, x, y }) =>
        /^\s*fig(?:ure)?\.?\s*\d+/i.test(text) &&
        x >= graphicRegion.left - 36 && x <= graphicRegion.right &&
        y >= graphicRegion.top && y <= graphicRegion.bottom + viewport.height * 0.35)
    if (captions.length === 0) {
        return undefined
    }
    const captionTop = captions.reduce((closest, item) =>
        Math.abs(item.y - graphicRegion.bottom) < Math.abs(closest - graphicRegion.bottom) ? item.y : closest,
    captions[0].y)
    const linePositions = items
        .filter(({ x, y }) => x >= graphicRegion.left - 36 && x <= graphicRegion.right + 36 &&
            y >= captionTop - 2 && y <= captionTop + 72)
        .map(({ y }) => y)
        .sort((left, right) => left - right)
        .reduce<number[]>((lines, y) => {
            if (lines.length === 0 || y - lines[lines.length - 1] > 2) {
                lines.push(y)
            }
            return lines
        }, [])
    let lastLine = captionTop
    for (const line of linePositions) {
        if (line - lastLine > 16) {
            break
        }
        lastLine = Math.max(lastLine, line)
    }
    return Math.min(viewport.height, lastLine + 12)
}

export function frameFigureRegion(region: Region, destination: Point, viewport: PDFViewport, captionBottom?: number): Region {
    const height = region.bottom - region.top
    const captionRoom = Math.max(48, height * 0.15)
    return {
        left: region.left,
        top: clamp(region.top - height * 0.2, 0, destination.y - 16),
        right: region.right,
        bottom: Math.min(viewport.height, Math.max(region.bottom + captionRoom, destination.y + captionRoom, captionBottom ?? 0))
    }
}

export function getPageTextRegion(
    textContent: { items: Array<{ str?: string, transform?: number[], width?: number, height?: number }> },
    viewport: PDFViewport
): Region | undefined {
    const regions = textContent.items.flatMap(item => {
        if (!item.transform || item.transform.length < 6 || !item.width || item.width <= 0) {
            return []
        }
        const [x1, y1] = viewport.convertToViewportPoint(item.transform[4], item.transform[5])
        const [x2, y2] = viewport.convertToViewportPoint(
            item.transform[4] + item.width,
            item.transform[5] + Math.max(1, item.height ?? 0)
        )
        return [{ left: Math.min(x1, x2), top: Math.min(y1, y2), right: Math.max(x1, x2), bottom: Math.max(y1, y2) }]
    })
    return regions.length === 0 ? undefined : regions.reduce((union, region) => ({
        left: Math.min(union.left, region.left),
        top: Math.min(union.top, region.top),
        right: Math.max(union.right, region.right),
        bottom: Math.max(union.bottom, region.bottom)
    }))
}

export function clampDestinationPreviewZoom(zoom: number): number {
    return clamp(Math.round(zoom / ZOOM_STEP) * ZOOM_STEP, MIN_ZOOM, MAX_ZOOM)
}

export function getDestinationPoint(destination: PDFExplicitDestination, viewport: PDFViewport): Point {
    const values = destination.slice(2)
    switch (destination[1]?.name) {
        case 'XYZ': {
            const x = values[0] ?? 0
            const y = values[1]
            if (typeof x === 'number' && typeof y === 'number') {
                const [viewportX, viewportY] = viewport.convertToViewportPoint(x, y)
                return { x: viewportX, y: viewportY, fallback: false }
            }
            break
        }
        case 'FitH':
        case 'FitBH': {
            const y = values[0]
            if (typeof y === 'number') {
                return { x: viewport.width / 2, y: viewport.convertToViewportPoint(0, y)[1], fallback: false }
            }
            break
        }
        case 'FitV':
        case 'FitBV': {
            const x = values[0]
            if (typeof x === 'number') {
                return { x: viewport.convertToViewportPoint(x, 0)[0], y: viewport.height / 4, fallback: false }
            }
            break
        }
        case 'FitR': {
            const [left, bottom, right, top] = values
            if ([left, bottom, right, top].every(value => typeof value === 'number')) {
                const [x1, y1] = viewport.convertToViewportPoint(left as number, bottom as number)
                const [x2, y2] = viewport.convertToViewportPoint(right as number, top as number)
                return { x: (x1 + x2) / 2, y: (y1 + y2) / 2, fallback: false }
            }
            break
        }
        default:
            break
    }
    return { x: viewport.width / 2, y: 0, fallback: true }
}

