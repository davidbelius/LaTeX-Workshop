import type {
    PDFDocumentProxy,
    PDFExplicitDestination,
    PDFPageProxy,
    PDFRenderTask,
    PDFViewerApplicationType,
    PDFViewport
} from './interface.js'
import {
    clamp,
    clampDestinationPreviewZoom,
    frameFigureRegion,
    getDefaultPreviewZoom,
    getDestinationPoint,
    getFigureCaptionBottom,
    getFigureRegion,
    getPageTextRegion,
    getPreviewTargetKind,
    MAX_ZOOM,
    ZOOM_STEP
} from './destination-preview-geometry.js'
import type { PDFOperatorMap, Point, PreviewTargetKind } from './destination-preview-geometry.js'

type PageSlot = { element: HTMLDivElement, width: number, height: number }
type PreviewState = { zoom: number, scrollLeft: number, scrollTop: number }

declare const pdfjsLib: { OPS: PDFOperatorMap }

const MIN_WIDTH = 280
const MIN_HEIGHT = 180
const DEFAULT_HEIGHT = 420
const MAX_RENDER_PIXELS = 8_000_000

async function resolveDestination(
    documentProxy: PDFDocumentProxy | null,
    rawDestination: string | PDFExplicitDestination
): Promise<PDFExplicitDestination> {
    if (typeof rawDestination !== 'string') {
        return rawDestination
    }
    const namedDestination = await documentProxy?.getDestination(rawDestination)
    if (namedDestination) {
        return namedDestination
    }
    let parsed: unknown
    try {
        parsed = JSON.parse(rawDestination)
    } catch {
        throw new Error('The destination could not be resolved')
    }
    if (!Array.isArray(parsed) || parsed.length < 2) {
        throw new Error('Invalid PDF destination')
    }
    return parsed as PDFExplicitDestination
}

/**
 * A modeless, self-contained view of the current PDF document.
 *
 * Page geometry comes from PDF.js page views, while canvases exist only for
 * pages intersecting an extended preview viewport. Closing the window aborts
 * its listeners and cancels every active PDF.js render task.
 */
class DestinationPreviewWindow {
    private readonly abortController = new AbortController()
    private readonly renderTasks = new Map<number, PDFRenderTask>()
    private readonly slots = new Map<number, PageSlot>()
    private readonly observedPages = new Set<number>()
    private readonly popup = document.createElement('div')
    private readonly viewport = document.createElement('div')
    private readonly title = document.createElement('span')
    private readonly zoomLabel = document.createElement('span')
    private observer?: IntersectionObserver
    private resizeObserver?: ResizeObserver
    private status?: HTMLDivElement
    private zoom = 1
    private defaultState?: PreviewState

    constructor(
        private readonly application: PDFViewerApplicationType,
        private readonly source: HTMLAnchorElement,
        anchor: { x: number, y: number },
        private readonly rawDestination: string | PDFExplicitDestination,
        private readonly onClose: () => void
    ) {
        this.popup.className = 'destination-preview'
        this.popup.tabIndex = -1
        this.popup.setAttribute('role', 'dialog')
        this.popup.setAttribute('aria-label', 'PDF destination preview')

        const header = document.createElement('div')
        header.className = 'destination-preview-header'
        this.title.className = 'destination-preview-title'
        this.title.textContent = 'Destination preview'
        const controls = document.createElement('div')
        controls.className = 'destination-preview-controls'
        const zoomOut = this.createButton('−', 'Zoom out preview', () => this.changeZoom(this.zoom - ZOOM_STEP))
        this.zoomLabel.className = 'destination-preview-zoom'
        this.zoomLabel.setAttribute('aria-live', 'polite')
        this.zoomLabel.textContent = '100%'
        const zoomIn = this.createButton('+', 'Zoom in preview', () => this.changeZoom(this.zoom + ZOOM_STEP))
        const close = this.createButton('×', 'Close destination preview', this.onClose)
        close.classList.add('destination-preview-close')
        controls.append(zoomOut, this.zoomLabel, zoomIn, close)
        header.append(this.title, controls)

        this.popup.append(header)
        this.showStatus('Loading destination…')

        this.registerMoving(header)
        for (const direction of ['n', 'e', 's', 'w', 'ne', 'nw', 'se', 'sw']) {
            this.registerResizeBorder(direction)
        }
        document.body.append(this.popup)
        this.position(anchor)
        this.popup.focus({ preventScroll: true })
    }

    async show(destination: PDFExplicitDestination, initialState?: PreviewState): Promise<void> {
        const documentProxy = this.application.pdfDocument
        if (!documentProxy) {
            throw new Error('PDF document is not ready')
        }
        const pageNumber = await this.getPageNumber(documentProxy, destination)
        if (this.abortController.signal.aborted) {
            return
        }
        this.createDocumentStrip(documentProxy)
        this.title.textContent = `Destination preview · page ${pageNumber}`
        this.hideStatus()
        this.popup.append(this.viewport)
        this.observePages()
        await this.goToDestination(destination, this.rawDestination, true, initialState)
    }

    close(restoreFocus = true): void {
        this.abortController.abort()
        this.observer?.disconnect()
        this.resizeObserver?.disconnect()
        for (const task of this.renderTasks.values()) {
            task.cancel()
        }
        this.renderTasks.clear()
        for (const canvas of this.popup.querySelectorAll('canvas')) {
            canvas.width = 0
            canvas.height = 0
        }
        this.popup.remove()
        if (restoreFocus) {
            this.source.focus({ preventScroll: true })
        }
    }

    contains(target: Node): boolean {
        return this.popup.contains(target)
    }

    getState(): PreviewState | undefined {
        return this.viewport.isConnected
            ? { zoom: this.zoom, scrollLeft: this.viewport.scrollLeft, scrollTop: this.viewport.scrollTop }
            : undefined
    }

    resetToDefault(): void {
        if (this.defaultState) {
            this.applyState(this.defaultState)
        }
    }

    showError(error: unknown): void {
        if (this.abortController.signal.aborted) {
            return
        }
        this.showStatus(error instanceof Error ? error.message : 'The destination preview could not be opened')
    }

    private createDocumentStrip(documentProxy: PDFDocumentProxy): void {
        this.viewport.className = 'destination-preview-viewport'
        this.viewport.tabIndex = 0
        this.viewport.setAttribute('aria-label', 'Scrollable PDF destination')
        this.viewport.addEventListener('wheel', event => {
            event.stopPropagation()
            if (event.ctrlKey || event.metaKey) {
                event.preventDefault()
                this.changeZoom(this.zoom + (event.deltaY < 0 ? ZOOM_STEP : -ZOOM_STEP))
            }
        }, { passive: false, signal: this.abortController.signal })

        for (let pageNumber = 1; pageNumber <= documentProxy.numPages; pageNumber++) {
            const pageView = this.application.pdfViewer._pages[pageNumber - 1]
            if (!pageView) {
                continue
            }
            const element = document.createElement('div')
            element.className = 'destination-preview-page'
            element.dataset.pageNumber = `${pageNumber}`
            this.slots.set(pageNumber, {
                element,
                width: pageView.viewport.width / pageView.viewport.scale,
                height: pageView.viewport.height / pageView.viewport.scale
            })
            this.viewport.append(element)
            this.resizePage(this.slots.get(pageNumber)!)
        }
    }

    private observePages(): void {
        this.observer = new IntersectionObserver(entries => {
            for (const entry of entries) {
                const element = entry.target as HTMLDivElement
                const pageNumber = Number(element.dataset.pageNumber)
                if (entry.isIntersecting) {
                    this.observedPages.add(pageNumber)
                    void this.renderPage(pageNumber).catch(error => this.showPageError(pageNumber, error))
                } else {
                    this.observedPages.delete(pageNumber)
                    this.releasePage(pageNumber)
                }
            }
        }, { root: this.viewport, rootMargin: '100% 0px' })
        for (const slot of this.slots.values()) {
            this.observer.observe(slot.element)
        }

        let width = this.viewport.clientWidth
        let height = this.viewport.clientHeight
        this.resizeObserver = new ResizeObserver(() => {
            const nextWidth = this.viewport.clientWidth
            const nextHeight = this.viewport.clientHeight
            this.viewport.scrollLeft += (width - nextWidth) / 2
            this.viewport.scrollTop += (height - nextHeight) / 2
            width = nextWidth
            height = nextHeight
        })
        this.resizeObserver.observe(this.viewport)
    }

    private async renderPage(pageNumber: number, force = false): Promise<void> {
        const documentProxy = this.application.pdfDocument
        const slot = this.slots.get(pageNumber)
        if (!documentProxy || !slot || slot.element.querySelector('canvas') || this.renderTasks.has(pageNumber)) {
            return
        }
        const page = await documentProxy.getPage(pageNumber)
        if (this.abortController.signal.aborted || !slot.element.isConnected || !force && !this.observedPages.has(pageNumber)) {
            return
        }
        const cssViewport = page.getViewport({ scale: 1, rotation: page.rotate })
        const preferredScale = Math.min(2.5, Math.max(1, window.devicePixelRatio * 1.25))
        const scale = clamp(Math.sqrt(MAX_RENDER_PIXELS / (cssViewport.width * cssViewport.height)), 0.5, preferredScale)
        const renderViewport = page.getViewport({ scale, rotation: page.rotate })
        const canvas = document.createElement('canvas')
        canvas.width = Math.max(1, Math.ceil(renderViewport.width))
        canvas.height = Math.max(1, Math.ceil(renderViewport.height))
        const context = canvas.getContext('2d', { alpha: false })
        if (!context) {
            throw new Error('Canvas rendering is unavailable')
        }
        const task = page.render({ canvasContext: context, viewport: renderViewport })
        this.renderTasks.set(pageNumber, task)
        try {
            await task.promise
        } finally {
            if (this.renderTasks.get(pageNumber) === task) {
                this.renderTasks.delete(pageNumber)
            }
        }
        if (this.abortController.signal.aborted || !slot.element.isConnected || !force && !this.observedPages.has(pageNumber)) {
            canvas.width = 0
            canvas.height = 0
            return
        }
        canvas.style.width = '100%'
        canvas.style.height = '100%'
        const viewerCanvas = document.querySelector<HTMLCanvasElement>('.pdfViewer .canvasWrapper canvas')
        canvas.style.filter = viewerCanvas ? getComputedStyle(viewerCanvas).filter : ''
        slot.element.replaceChildren(canvas)
        try {
            await this.addLinks(slot, page, cssViewport, canvas)
        } catch {
            // A page remains useful when its optional annotation layer fails.
        }
    }

    private releasePage(pageNumber: number): void {
        this.renderTasks.get(pageNumber)?.cancel()
        this.renderTasks.delete(pageNumber)
        const slot = this.slots.get(pageNumber)
        for (const canvas of slot?.element.querySelectorAll('canvas') ?? []) {
            canvas.width = 0
            canvas.height = 0
        }
        slot?.element.replaceChildren()
    }

    private showPageError(pageNumber: number, error: unknown): void {
        if (this.abortController.signal.aborted || error instanceof Error && error.name === 'RenderingCancelledException') {
            return
        }
        const slot = this.slots.get(pageNumber)
        if (slot) {
            slot.element.textContent = `Page ${pageNumber} could not be rendered`
            slot.element.title = error instanceof Error ? error.message : ''
        }
    }

    private async addLinks(slot: PageSlot, page: PDFPageProxy, viewport: PDFViewport, canvas: HTMLCanvasElement): Promise<void> {
        const annotations = await page.getAnnotations({ intent: 'display' })
        if (this.abortController.signal.aborted || !slot.element.contains(canvas)) {
            return
        }
        for (const annotation of annotations) {
            if (!annotation.dest || !annotation.rect) {
                continue
            }
            const [x1, y1] = viewport.convertToViewportPoint(annotation.rect[0], annotation.rect[1])
            const [x2, y2] = viewport.convertToViewportPoint(annotation.rect[2], annotation.rect[3])
            const link = document.createElement('button')
            link.className = 'destination-preview-link'
            link.type = 'button'
            link.setAttribute('aria-label', 'Follow reference in preview')
            link.style.left = `${Math.min(x1, x2) / viewport.width * 100}%`
            link.style.top = `${Math.min(y1, y2) / viewport.height * 100}%`
            link.style.width = `${Math.abs(x2 - x1) / viewport.width * 100}%`
            link.style.height = `${Math.abs(y2 - y1) / viewport.height * 100}%`
            link.addEventListener('click', event => {
                event.stopPropagation()
                void resolveDestination(this.application.pdfDocument, annotation.dest!)
                    .then(destination => this.goToDestination(destination, annotation.dest!))
                    .catch(error => this.showError(error))
            }, { signal: this.abortController.signal })
            slot.element.append(link)
        }
    }

    private async goToDestination(
        destination: PDFExplicitDestination,
        rawDestination: string | PDFExplicitDestination,
        setDefault = false,
        initialState?: PreviewState
    ): Promise<void> {
        this.hideStatus()
        const documentProxy = this.application.pdfDocument
        if (!documentProxy) {
            return
        }
        const pageNumber = await this.getPageNumber(documentProxy, destination)
        const page = await documentProxy.getPage(pageNumber)
        const slot = this.slots.get(pageNumber)
        if (!slot || this.abortController.signal.aborted) {
            return
        }
        this.title.textContent = `Destination preview · page ${pageNumber}`
        const pageViewport = page.getViewport({ scale: 1, rotation: page.rotate })
        const point = getDestinationPoint(destination, pageViewport)
        const kind = getPreviewTargetKind(rawDestination)
        this.zoom = getDefaultPreviewZoom(kind)
        let figureRegion = kind === 'figure'
            ? await page.getOperatorList().then(operatorList => getFigureRegion(operatorList, pageViewport, point, pdfjsLib.OPS)).catch(() => undefined)
            : undefined
        const textContent = kind === 'equation' || kind === 'bibliography' || kind === 'figure'
            ? await page.getTextContent().catch(() => undefined)
            : undefined
        const textRegion = textContent ? getPageTextRegion(textContent, pageViewport) : undefined
        if (this.abortController.signal.aborted) {
            return
        }
        if (figureRegion) {
            const captionBottom = textContent ? getFigureCaptionBottom(textContent, pageViewport, figureRegion) : undefined
            figureRegion = frameFigureRegion(figureRegion, point, pageViewport, captionBottom)
            this.zoom = clampDestinationPreviewZoom(Math.min(
                MAX_ZOOM,
                this.viewport.clientWidth * 0.9 / Math.max(1, figureRegion.right - figureRegion.left),
                this.viewport.clientHeight * 0.82 / Math.max(1, figureRegion.bottom - figureRegion.top)
            ))
        } else if (kind === 'equation' && textRegion) {
            this.zoom = clampDestinationPreviewZoom(Math.min(
                1.75,
                this.viewport.clientWidth * 0.94 / Math.max(1, textRegion.right - textRegion.left)
            ))
        }
        this.resizePages()
        const visibleWidth = this.viewport.clientWidth / this.zoom
        const visibleHeight = this.viewport.clientHeight / this.zoom
        const focus = figureRegion
            ? { x: (figureRegion.left + figureRegion.right) / 2, y: (figureRegion.top + figureRegion.bottom) / 2, fallback: false }
            : (kind === 'equation' || kind === 'bibliography') && textRegion
                ? { x: (textRegion.left + textRegion.right) / 2, y: point.y, fallback: point.fallback }
                : this.getTargetFocus(point, kind, visibleHeight)
        const left = clamp(focus.x - visibleWidth / 2, 0, Math.max(0, slot.width - visibleWidth))
        const desiredTop = focus.fallback ? 0 : focus.y - visibleHeight * 0.3
        const top = clamp(desiredTop, 0, Math.max(0, slot.height - visibleHeight))
        this.viewport.scrollLeft = left * this.zoom
        this.viewport.scrollTop = slot.element.offsetTop + top * this.zoom
        this.updateZoomLabel()
        if (setDefault) {
            this.defaultState = this.getState()
            if (initialState) {
                this.applyState(initialState)
            }
        }
        await this.renderPage(pageNumber, true)
    }

    private getTargetFocus(point: Point, kind: PreviewTargetKind, visibleHeight: number): Point {
        if (point.fallback) {
            return point
        }
        if (kind === 'figure') {
            return { ...point, y: point.y - visibleHeight * 0.35 }
        }
        if (kind === 'section') {
            return { ...point, y: point.y + visibleHeight * 0.2 }
        }
        return point
    }

    private async getPageNumber(documentProxy: PDFDocumentProxy, destination: PDFExplicitDestination): Promise<number> {
        const pageIndex = typeof destination[0] === 'number'
            ? destination[0]
            : await documentProxy.getPageIndex(destination[0])
        return pageIndex + 1
    }

    private changeZoom(zoom: number): void {
        const nextZoom = clampDestinationPreviewZoom(zoom)
        if (nextZoom === this.zoom) {
            return
        }
        const contentX = (this.viewport.scrollLeft + this.viewport.clientWidth / 2) / this.zoom
        const contentY = (this.viewport.scrollTop + this.viewport.clientHeight / 2) / this.zoom
        this.zoom = nextZoom
        this.resizePages()
        this.viewport.scrollLeft = contentX * this.zoom - this.viewport.clientWidth / 2
        this.viewport.scrollTop = contentY * this.zoom - this.viewport.clientHeight / 2
        this.updateZoomLabel()
    }

    private applyState(state: PreviewState): void {
        this.zoom = clampDestinationPreviewZoom(state.zoom)
        this.resizePages()
        this.viewport.scrollLeft = state.scrollLeft
        this.viewport.scrollTop = state.scrollTop
        this.updateZoomLabel()
    }

    private updateZoomLabel(): void {
        this.zoomLabel.textContent = `${Math.round(this.zoom * 100)}%`
    }

    private resizePages(): void {
        for (const slot of this.slots.values()) {
            this.resizePage(slot)
        }
    }

    private resizePage(slot: PageSlot): void {
        slot.element.style.width = `${slot.width * this.zoom}px`
        slot.element.style.height = `${slot.height * this.zoom}px`
    }

    private showStatus(message: string): void {
        this.status ??= document.createElement('div')
        this.status.className = 'destination-preview-status'
        this.status.setAttribute('role', 'status')
        this.status.textContent = message
        this.popup.append(this.status)
    }

    private hideStatus(): void {
        this.status?.remove()
    }

    private createButton(text: string, label: string, action: () => void): HTMLButtonElement {
        const button = document.createElement('button')
        button.className = 'destination-preview-button'
        button.type = 'button'
        button.setAttribute('aria-label', label)
        button.textContent = text
        button.addEventListener('click', action, { signal: this.abortController.signal })
        return button
    }

    private position(anchor: { x: number, y: number }): void {
        const viewerWidth = document.querySelector<HTMLElement>('#viewerContainer')?.clientWidth ?? window.innerWidth
        const width = clamp(viewerWidth * 0.92, MIN_WIDTH, window.innerWidth - 16)
        const height = clamp(DEFAULT_HEIGHT, MIN_HEIGHT, window.innerHeight - 16)
        this.popup.style.width = `${width}px`
        this.popup.style.height = `${height}px`
        const left = anchor.x + 12 + width <= window.innerWidth ? anchor.x + 12 : anchor.x - width - 12
        this.popup.style.left = `${clamp(left, 8, window.innerWidth - width - 8)}px`
        this.popup.style.top = `${clamp(anchor.y + 8, 8, window.innerHeight - height - 8)}px`
    }

    private registerMoving(header: HTMLDivElement): void {
        header.addEventListener('pointerdown', event => {
            if (event.button !== 0 || event.target instanceof Element && event.target.closest('button')) {
                return
            }
            this.trackPointer(header, event, (dx, dy) => {
                this.popup.style.left = `${clamp(this.popup.offsetLeft + dx, 0, window.innerWidth - 48)}px`
                this.popup.style.top = `${clamp(this.popup.offsetTop + dy, 0, window.innerHeight - 32)}px`
            })
        }, { signal: this.abortController.signal })
    }

    private registerResizeBorder(direction: string): void {
        const border = document.createElement('div')
        border.className = `destination-preview-resize-border destination-preview-resize-${direction}`
        border.setAttribute('aria-hidden', 'true')
        border.addEventListener('pointerdown', event => {
            if (event.button !== 0) {
                return
            }
            this.trackPointer(border, event, (dx, dy) => this.resize(direction, dx, dy))
        }, { signal: this.abortController.signal })
        this.popup.append(border)
    }

    private trackPointer(element: HTMLElement, event: PointerEvent, update: (dx: number, dy: number) => void): void {
        event.preventDefault()
        event.stopPropagation()
        let x = event.clientX
        let y = event.clientY
        element.setPointerCapture(event.pointerId)
        const move = (moveEvent: PointerEvent) => {
            update(moveEvent.clientX - x, moveEvent.clientY - y)
            x = moveEvent.clientX
            y = moveEvent.clientY
        }
        const stop = () => {
            element.removeEventListener('pointermove', move)
            element.removeEventListener('pointerup', stop)
            element.removeEventListener('pointercancel', stop)
        }
        element.addEventListener('pointermove', move)
        element.addEventListener('pointerup', stop)
        element.addEventListener('pointercancel', stop)
    }

    private resize(direction: string, dx: number, dy: number): void {
        if (direction.includes('e')) {
            this.popup.style.width = `${clamp(this.popup.offsetWidth + dx, MIN_WIDTH, window.innerWidth - this.popup.offsetLeft - 8)}px`
        }
        if (direction.includes('s')) {
            this.popup.style.height = `${clamp(this.popup.offsetHeight + dy, MIN_HEIGHT, window.innerHeight - this.popup.offsetTop - 8)}px`
        }
        if (direction.includes('w')) {
            const right = this.popup.offsetLeft + this.popup.offsetWidth
            const width = clamp(this.popup.offsetWidth - dx, MIN_WIDTH, right - 8)
            this.popup.style.width = `${width}px`
            this.popup.style.left = `${right - width}px`
        }
        if (direction.includes('n')) {
            const bottom = this.popup.offsetTop + this.popup.offsetHeight
            const height = clamp(this.popup.offsetHeight - dy, MIN_HEIGHT, bottom - 8)
            this.popup.style.height = `${height}px`
            this.popup.style.top = `${bottom - height}px`
        }
    }
}

class DestinationPreviewController {
    private preview?: DestinationPreviewWindow
    private request = 0
    private readonly states = new Map<string, PreviewState>()
    private activeDestinationKey?: string

    constructor(private readonly application: PDFViewerApplicationType) {
        document.addEventListener('contextmenu', event => this.onContextMenu(event), true)
        document.addEventListener('pointerdown', event => {
            if (event.button !== 0) {
                return
            }
            const target = event.target instanceof Element ? event.target : undefined
            if (this.preview && target?.closest('#viewerContainer') && !this.preview.contains(target)) {
                this.close()
            }
        }, true)
        document.addEventListener('keydown', event => {
            if (event.key === 'Escape' && this.preview) {
                event.preventDefault()
                event.stopPropagation()
                this.close()
            }
        }, true)
    }

    reset(): void {
        this.close(false)
        this.states.clear()
    }

    private onContextMenu(event: MouseEvent): void {
        const target = event.target instanceof Element ? event.target : undefined
        const link = target?.closest<HTMLAnchorElement>('[data-internal-link] a[href^="#"], a[data-internal-link][href^="#"]')
        if (!link?.hash) {
            return
        }
        let rawDestination: string
        try {
            rawDestination = decodeURIComponent(link.hash.slice(1))
        } catch {
            return
        }
        event.preventDefault()
        event.stopPropagation()
        const destinationKey = `hash:${rawDestination}`
        if (this.preview && destinationKey === this.activeDestinationKey) {
            this.preview.resetToDefault()
            return
        }
        this.close(false)
        const request = ++this.request
        const rect = link.getBoundingClientRect()
        const anchor = { x: event.clientX || rect.right, y: event.clientY || rect.bottom }
        const preview = new DestinationPreviewWindow(this.application, link, anchor, rawDestination, () => this.close())
        this.preview = preview
        this.activeDestinationKey = destinationKey
        void resolveDestination(this.application.pdfDocument, rawDestination).then(destination => {
            if (request === this.request) {
                void preview.show(destination, this.states.get(destinationKey)).catch(error => preview.showError(error))
            }
        }).catch(error => {
            if (request === this.request) {
                preview.showError(error)
            }
        })
    }

    private close(restoreFocus = true): void {
        this.request++
        const preview = this.preview
        const destinationKey = this.activeDestinationKey
        this.preview = undefined
        this.activeDestinationKey = undefined
        if (preview) {
            const state = preview.getState()
            if (state && destinationKey) {
                this.states.set(destinationKey, state)
            }
            preview.close(restoreFocus)
        }
    }
}

let controller: DestinationPreviewController | undefined

export function registerDestinationPreview(application: PDFViewerApplicationType): void {
    controller ??= new DestinationPreviewController(application)
}

export function resetDestinationPreview(): void {
    controller?.reset()
}

