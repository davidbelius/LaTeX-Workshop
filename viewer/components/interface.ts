export type PdfjsEventName
    = 'documentloaded'
    | 'pagesinit'
    | 'pagesloaded'
    | 'pagerendered'
    | 'scalechanged'
    | 'zoomin'
    | 'zoomout'
    | 'zoomreset'
    | 'scrollmodechanged'
    | 'spreadmodechanged'
    | 'pagenumberchanged'
    | 'rotationchanging'
    | 'sidebarviewchanged'

export type PDFViewport = {
    width: number,
    height: number,
    convertToViewportPoint(x: number, y: number): [number, number]
}

export type PDFRenderTask = {
    promise: Promise<void>,
    cancel(): void
}

export type PDFExplicitDestination = [unknown, { name?: string }, ...Array<number | null>]

export type PDFAnnotation = {
    dest?: string | PDFExplicitDestination,
    rect?: [number, number, number, number]
}

export type PDFPageProxy = {
    rotate: number,
    getAnnotations(options?: { intent: string }): Promise<PDFAnnotation[]>,
    getOperatorList(): Promise<{ fnArray: number[], argsArray: unknown[][] }>,
    getTextContent(): Promise<{ items: Array<{ str?: string, transform?: number[], width?: number, height?: number }> }>,
    getViewport(options: { scale: number, rotation?: number }): PDFViewport,
    render(options: { canvasContext: CanvasRenderingContext2D, viewport: PDFViewport }): PDFRenderTask
}

export type PDFDocumentProxy = {
    numPages: number,
    getDestination(name: string): Promise<PDFExplicitDestination | null>,
    getPage(pageNumber: number): Promise<PDFPageProxy>,
    getPageIndex(reference: unknown): Promise<number>
}

export type PDFTextItem = { str?: string, transform?: number[], width?: number, height?: number }

type PDFViewerPage = {
    viewport: {
        width: number,
        height: number,
        scale: number,
        rawDims: {
            pageHeight: number,
            pageWidth: number,
            pageX: number,
            pageY: number
        },
        rotation: number,
        convertToViewportPoint(x: number, y: number): [number, number]
    },
    canvas: HTMLCanvasElement | undefined,
    div: HTMLDivElement,
    getPagePoint(x: number, y: number): [number, number],
    get renderingState(): RenderingStates
}

export enum RenderingStates {
    INITIAL = 0,
    RUNNING = 1,
    PAUSED = 2,
    FINISHED = 3,
}

export type PDFViewerApplicationType = {
    eventBus: {
        on: (eventName: PdfjsEventName, listener: () => void) => void,
        off: (eventName: PdfjsEventName, listener: () => void) => void,
        dispatch: (eventName: string, payload: any) => void
    },
    findBar: {
        opened: boolean,
        open(): void
    },
    initializedPromise: Promise<void>,
    isViewerEmbedded: boolean,
    pdfDocument: PDFDocumentProxy | null,
    pdfViewer: {
        _currentScale: number,
        _getVisiblePages(): { first: number, last: number, views: { id: number, x: number, y: number, view: PDFViewerPage, percent: number }[], ids: Set<number> },
        _pages: PDFViewerPage[],
        currentPageNumber: number,
        currentScaleValue: string,
        scrollMode: number,
        spreadMode: number
    },
    pdfCursorTools: {
        switchTool(tool: 0 | 1): void
    },
    viewsManager: {
        isOpen: boolean,
        visibleView: number,
        switchView(view: number): void,
        open(): void,
        close(): void
    },
    secondaryToolbar: {
        close: () => void,
        isOpen: boolean
    },
    load(doc: any): void
}

export type PDFViewerApplicationOptionsType = {
    set(name: string, value: unknown): void,
    setAll(options: unknown): void
}
