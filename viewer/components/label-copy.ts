import type { PDFDocumentProxy, PDFExplicitDestination, PDFTextItem, PDFViewerApplicationType, PDFViewport } from './interface.js'
import { send } from './connection.js'
import { getDestinationPoint, getPreviewTargetKind } from './destination-preview-geometry.js'

type LabelDestination = { label: string, destination: string, number: string }
type ResolvedLabel = LabelDestination & { pageNumber: number, destinationValue: PDFExplicitDestination }

let application: PDFViewerApplicationType
let labels: LabelDestination[] = []
let generation = 0
let rebuildTimer: number | undefined

export function registerLabelCopy(pdfApplication: PDFViewerApplicationType): void {
    application = pdfApplication
    application.eventBus.on('pagesloaded', scheduleRebuild)
    application.eventBus.on('scalechanged', scheduleRebuild)
    application.eventBus.on('pagerendered', scheduleRebuild)
    scheduleRebuild()
}

export function setLabelDestinations(value: LabelDestination[]): void {
    labels = value
    scheduleRebuild()
}

function scheduleRebuild(): void {
    window.clearTimeout(rebuildTimer)
    rebuildTimer = window.setTimeout(() => void rebuild().catch(() => scheduleRebuild()), 100)
}

async function rebuild(): Promise<void> {
    const documentProxy = application?.pdfDocument
    if (!documentProxy) {
        return
    }
    const currentGeneration = ++generation
    const resolved = (await Promise.all(labels.map(label => resolveLabel(documentProxy, label))))
        .filter((label): label is ResolvedLabel => label !== undefined)
    if (currentGeneration !== generation) {
        return
    }
    for (const page of document.querySelectorAll('.page')) {
        const pageNumber = Number((page as HTMLElement).dataset.pageNumber)
        const pageLabels = resolved.filter(label => label.pageNumber === pageNumber)
        if (pageLabels.length > 0) {
            await addPageTargets(page as HTMLElement, pageNumber, pageLabels, currentGeneration)
        } else {
            page.querySelectorAll('.label-copy-target').forEach(target => target.remove())
        }
    }
}

async function resolveLabel(documentProxy: PDFDocumentProxy, label: LabelDestination): Promise<ResolvedLabel | undefined> {
    const destinationValue = await documentProxy.getDestination(label.destination)
    if (!destinationValue) {
        return
    }
    const pageNumber = await documentProxy.getPageIndex(destinationValue[0]) + 1
    return { ...label, pageNumber, destinationValue }
}

async function addPageTargets(pageElement: HTMLElement, pageNumber: number, labelsOnPage: ResolvedLabel[], currentGeneration: number): Promise<void> {
    const pageView = application.pdfViewer._pages[pageNumber - 1]
    const page = await application.pdfDocument?.getPage(pageNumber)
    if (!page || !pageView || currentGeneration !== generation) {
        return
    }
    const viewport = page.getViewport({ scale: pageView.viewport.scale, rotation: page.rotate })
    const textItems = (await page.getTextContent()).items
    const oldTargets = [...pageElement.querySelectorAll('.label-copy-target')]
    const newTargets: HTMLButtonElement[] = []
    for (const label of labelsOnPage) {
        const item = findLabelText(textItems, viewport, label)
        const region = item && textRegion(item, viewport)
        if (!region) {
            continue
        }
        const target = document.createElement('button')
        target.className = 'label-copy-target'
        target.type = 'button'
        target.dataset.label = label.label
        target.setAttribute('aria-label', `Right-click to copy LaTeX label: ${label.label}`)
        Object.assign(target.style, {
            left: `${region.left - 3}px`, top: `${region.top - 3}px`,
            width: `${region.right - region.left + 6}px`, height: `${region.bottom - region.top + 6}px`
        })
        target.addEventListener('contextmenu', event => {
            event.preventDefault()
            event.stopPropagation()
            void send({ type: 'copy_label', label: label.label, append: event.shiftKey })
        })
        pageElement.append(target)
        newTargets.push(target)
    }
    if (currentGeneration !== generation) {
        newTargets.forEach(target => target.remove())
        return
    }
    oldTargets.forEach(target => target.remove())
}

function findLabelText(items: PDFTextItem[], viewport: PDFViewport, label: ResolvedLabel): PDFTextItem | undefined {
    const number = label.number.trim()
    if (!number) {
        return
    }
    const escaped = number.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const kind = getPreviewTargetKind(label.destination)
    const pattern = kind === 'equation' ? new RegExp(`^\\(?${escaped}\\)?$`) :
        kind === 'figure' ? new RegExp(`^(?:fig(?:ure)?\\.?\\s*)?${escaped}(?:[.:\\s]|$)`, 'i') :
            new RegExp(`^(?:(?:[^\\s\\d]+)\\s+){0,3}${escaped}(?:[.:\\s]|$)`, 'i')
    const point = getDestinationPoint(label.destinationValue, viewport)
    return items.filter(item => item.str && item.transform && pattern.test(item.str.trim()))
        .sort((left, right) => matchPenalty(left, kind, number) - matchPenalty(right, kind, number) ||
            distance(left, viewport, point.y) - distance(right, viewport, point.y))[0]
}

function matchPenalty(item: PDFTextItem, kind: string, number: string): number {
    const text = item.str?.trim()
    if (kind === 'equation') {
        return text === `(${number})` ? 0 : 1
    }
    return text === number || text?.startsWith(`${number} `) ? 0 : 1
}

function distance(item: PDFTextItem, viewport: PDFViewport, y: number): number {
    return Math.abs(viewport.convertToViewportPoint(0, item.transform![5])[1] - y)
}

function textRegion(item: PDFTextItem, viewport: PDFViewport) {
    if (!item.transform || !item.width) {
        return
    }
    const [x1, y1] = viewport.convertToViewportPoint(item.transform[4], item.transform[5])
    const [x2, y2] = viewport.convertToViewportPoint(item.transform[4] + item.width, item.transform[5] + Math.max(item.height ?? 0, 8))
    return { left: Math.min(x1, x2), top: Math.min(y1, y2), right: Math.max(x1, x2), bottom: Math.max(y1, y2) }
}
